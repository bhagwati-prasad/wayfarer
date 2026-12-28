// Tests for src/modules/account.js: every documented function of `client.account` against the MSW
// handlers of src/mock/handlers/account.js — happy paths, local validation, problem documents mapped
// to SdkError subclasses, events, slice transitions, the client preferences mirror (store, i18n,
// storage through fake timers), telemetry consent, access gating, session changes, answers that
// come back out of order, requests that must never be cached or shared, and destroy().
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { http, HttpResponse, delay, getResponse } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_GUEST } from '../helpers/ctx.js';
import { createAccountModule } from '../../src/modules/account.js';
import { createHandlers } from '../../src/mock/handlers/account.js';
import { createMockDb } from '../../src/mock/db.js';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  NotFoundError,
  RateLimitError,
  UnprocessableError,
  ValidationError,
} from '../../src/errors/index.js';
import userFixture from '../../src/mock/fixtures/account/user.json';
import preferencesFixture from '../../src/mock/fixtures/account/preferences.json';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const PASSWORD = 'Passw0rd!';
const OTP = '123456';
const GSTIN = '07AAACW1234K1ZF';
const FAKE = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] };

/** The customer of the mock backend, signed in by default. */
const USER = Object.freeze(JSON.parse(JSON.stringify(userFixture)));
const OTHER = Object.freeze({
  id: 'usr_2',
  email: 'priya@example.com',
  verified: { email: true, phone: false },
  providers: [],
  createdAt: '2026-02-02T00:00:00Z',
});
const ADDRESS = Object.freeze({
  line1: '221B MG Road',
  city: 'Bengaluru',
  state: 'KA',
  postalCode: '560001',
  countryCode: 'IN',
});
const INITIAL = {
  user: null,
  preferences: null,
  addresses: null,
  billingProfiles: null,
  notifications: {
    items: [],
    cursor: null,
    hasMore: false,
    total: null,
    unread: null,
    unreadOnly: false,
    loaded: false,
  },
  consents: null,
  sessions: null,
  mfa: null,
};

/** Contexts built by a test, destroyed afterwards. */
const open = [];
/** Every request that reached the mock backend in the current test. */
const seen = [];
let pending = [];

function record({ request }) {
  const entry = {
    method: request.method,
    url: request.url.replace(BASE, ''),
    headers: Object.fromEntries(request.headers),
    body: undefined,
  };
  seen.push(entry);
  pending.push(
    request
      .clone()
      .text()
      .then((text) => {
        entry.body = text ? JSON.parse(text) : undefined;
      })
  );
}

beforeEach(() => {
  seen.length = 0;
  pending = [];
  server.events.on('request:start', record);
});

afterEach(() => {
  server.events.removeListener('request:start', record);
  while (open.length) open.pop().destroy();
  vi.useRealTimers();
});

/** The requests seen so far, bodies parsed. */
async function requests() {
  await Promise.all(pending);
  return seen;
}

/** `METHOD path?query` of every request seen so far. */
const calls = () => seen.map((r) => `${r.method} ${r.url}`);

/**
 * A `fetch` that hands each request straight to `handlers`, without the socket layer under the
 * MSW server: Node's HTTP client keeps timers of its own there, which fake timers would count. The
 * tests that assert `vi.getTimerCount()` use it, so that only the SDK's own timers are counted.
 * @param {import('msw').HttpHandler[]} handlers
 * @returns {typeof fetch}
 */
function inProcessFetch(handlers) {
  return async (input, init) => {
    const request = new Request(input, init);
    record({ request });
    const response = await getResponse(handlers, request);
    if (!response) throw new TypeError(`No mock handler for ${request.method} ${request.url}`);
    return response;
  };
}

/**
 * A module on a fresh context, talking to a fresh mock backend (through the MSW server, or in
 * process with `inProcess: true`).
 * @param {{ backend?: object, authenticated?: boolean, user?: object|null, guest?: boolean, config?: object, inProcess?: boolean }} [options]
 */
function setup(options = {}) {
  const { backend, authenticated = true, user = USER, inProcess = false, ...rest } = options;
  const db = createMockDb({ now: () => NOW });
  const handlers = createHandlers({ db, now: () => NOW, ...(backend || {}) });
  if (inProcess) rest.fetch = inProcessFetch(handlers);
  else server.use(...handlers);
  const t = createTestContext({ now: NOW, ...rest });
  open.push(t);
  if (authenticated) t.authenticateAs(user);
  const account = createAccountModule(t.ctx);
  return { ...t, account, db, state: () => t.store.get('account') };
}

/** Run `fn`, returning what it rejects with (fails when it resolves). */
async function rejection(fn) {
  let rejected = false;
  let error;
  try {
    await fn();
  } catch (e) {
    rejected = true;
    error = e;
  }
  expect(rejected, 'expected a rejection').toBe(true);
  return error;
}

/** Wait (a few milliseconds at most) until `condition()` holds. */
async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await delay(2);
  expect(condition()).toBe(true);
}

/** A handler that holds `GET path` until `release()` is called, then answers `{ data }`. */
function gated(path, data) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  server.use(
    http.get(`${BASE}${path}`, async () => {
      await gate;
      return HttpResponse.json({ data });
    })
  );
  return release;
}

/** A promise and the function that resolves it: what a handler awaits to hold its answer back. */
function gate() {
  let open;
  const closed = new Promise((resolve) => {
    open = resolve;
  });
  return { closed, open };
}

/** Answer `METHOD path` once with a bare JSON body. */
function answer(method, path, body, status = 200) {
  server.use(http[method](`${BASE}${path}`, () => HttpResponse.json(body, { status })));
}

const paths = (error) => error.issues.map((i) => `${i.path}:${i.code}`);

/** Expect a `ValidationError` raised before any request. */
async function expectInvalid(fn, expected) {
  const before = seen.length;
  const error = await rejection(fn);
  expect(error).toBeInstanceOf(ValidationError);
  expect(paths(error)).toEqual(expected);
  for (const i of error.issues) expect(i.message).toBe(`validation.${i.code}`);
  expect(seen.length).toBe(before);
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

describe('createAccountModule', () => {
  it('registers a memory-only, secret slice seeded with the signed-in user', async () => {
    const t = setup();
    expect(t.state()).toEqual({ ...INITIAL, user: USER });
    expect(t.store.snapshot().slices).not.toHaveProperty('account');
    await t.store.persist.flush();
    expect(t.storage.keys().filter((k) => k.includes('account'))).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it('starts empty for an anonymous visitor and exposes the documented API', () => {
    const t = setup({ authenticated: false });
    expect(t.state()).toEqual(INITIAL);
    const shape = (o) =>
      Object.fromEntries(
        Object.entries(o).map(([k, v]) => [k, typeof v === 'function' ? 'fn' : shape(v)])
      );
    expect(shape(t.account)).toEqual({
      me: 'fn',
      update: 'fn',
      changeEmail: 'fn',
      changePhone: 'fn',
      verifyChange: 'fn',
      changePassword: 'fn',
      requestPasswordReset: 'fn',
      resetPassword: 'fn',
      preferences: { get: 'fn', set: 'fn' },
      addresses: { list: 'fn', create: 'fn', update: 'fn', remove: 'fn', setDefault: 'fn' },
      billingProfiles: { list: 'fn', create: 'fn', remove: 'fn' },
      notifications: {
        list: 'fn',
        markRead: 'fn',
        unreadCount: 'fn',
        registerPush: 'fn',
        unregisterPush: 'fn',
      },
      sessions: { list: 'fn', revoke: 'fn', revokeOthers: 'fn' },
      mfa: { status: 'fn', enable: 'fn', confirm: 'fn', disable: 'fn', recoveryCodes: 'fn' },
      providers: { list: 'fn', link: 'fn', unlink: 'fn' },
      consents: { get: 'fn', set: 'fn' },
      exportData: 'fn',
      exportStatus: 'fn',
      delete: 'fn',
      destroy: 'fn',
    });
  });

  it('starts from the session as it is, whatever an earlier module left in the slice', async () => {
    const t = setup();
    await t.account.addresses.list();
    await t.account.consents.get();
    t.account.destroy();
    // `auth` writes `account.user` on its own; the lists of the previous user are still there.
    t.authenticateAs(OTHER);
    expect(t.state().addresses).toHaveLength(2);

    const next = createAccountModule(t.ctx);
    expect(t.state()).toEqual({ ...INITIAL, user: OTHER });
    next.destroy();
    t.auth.clearTokens();
    const anonymous = createAccountModule(t.ctx);
    expect(t.state()).toEqual(INITIAL);
    anonymous.destroy();
  });
});

// ── access ───────────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  const GATED = [
    ['account.me', (a) => a.me()],
    ['account.update', (a) => a.update({ firstName: 'A' })],
    ['account.changeEmail', (a) => a.changeEmail({ email: 'a@b.example' })],
    ['account.changePhone', (a) => a.changePhone({ phone: '+919000000001' })],
    ['account.verifyChange', (a) => a.verifyChange({ challengeId: 'c', code: OTP })],
    ['account.changePassword', (a) => a.changePassword({ current: 'a', next: 'N3wPassword' })],
    ['account.preferences.get', (a) => a.preferences.get()],
    ['account.preferences.set', (a) => a.preferences.set({ currency: 'USD' })],
    ['account.addresses.list', (a) => a.addresses.list()],
    ['account.addresses.create', (a) => a.addresses.create(ADDRESS)],
    ['account.addresses.update', (a) => a.addresses.update('x', { city: 'Pune' })],
    ['account.addresses.remove', (a) => a.addresses.remove('x')],
    ['account.addresses.setDefault', (a) => a.addresses.setDefault('x')],
    ['account.billingProfiles.list', (a) => a.billingProfiles.list()],
    ['account.billingProfiles.create', (a) => a.billingProfiles.create({})],
    ['account.billingProfiles.remove', (a) => a.billingProfiles.remove('x')],
    ['account.notifications.list', (a) => a.notifications.list()],
    ['account.notifications.markRead', (a) => a.notifications.markRead('all')],
    ['account.notifications.unreadCount', (a) => a.notifications.unreadCount()],
    ['account.notifications.registerPush', (a) => a.notifications.registerPush({})],
    ['account.notifications.unregisterPush', (a) => a.notifications.unregisterPush('t')],
    ['account.sessions.list', (a) => a.sessions.list()],
    ['account.sessions.revoke', (a) => a.sessions.revoke('x')],
    ['account.sessions.revokeOthers', (a) => a.sessions.revokeOthers()],
    ['account.mfa.status', (a) => a.mfa.status()],
    ['account.mfa.enable', (a) => a.mfa.enable({ method: 'totp' })],
    ['account.mfa.confirm', (a) => a.mfa.confirm({ challengeId: 'c', code: OTP })],
    ['account.mfa.disable', (a) => a.mfa.disable({ code: OTP })],
    ['account.mfa.recoveryCodes', (a) => a.mfa.recoveryCodes()],
    ['account.providers.list', (a) => a.providers.list()],
    ['account.providers.link', (a) => a.providers.link('apple', { idToken: 'x' })],
    ['account.providers.unlink', (a) => a.providers.unlink('apple')],
    ['account.consents.get', (a) => a.consents.get()],
    ['account.consents.set', (a) => a.consents.set({ marketing: true })],
    ['account.exportData', (a) => a.exportData()],
    ['account.exportStatus', (a) => a.exportStatus('exp_1')],
    ['account.delete', (a) => a.delete({ password: PASSWORD })],
  ];

  it("resolves every account function to 'auth' in the default policy", () => {
    const t = setup();
    for (const [key] of GATED) expect(t.access.levelOf(key)).toBe('auth');
    // Documented guest-ok, but the default policy has no rule of their own for them.
    expect(t.access.levelOf('account.requestPasswordReset')).toBe('auth');
    expect(t.access.levelOf('account.resetPassword')).toBe('auth');
    expect(t.access.levelOf('account.destroy')).toBe('open');
  });

  it('rejects an anonymous caller with AuthError and auth:required before any request', async () => {
    const t = setup({ authenticated: false });
    for (const [key, invoke] of GATED) {
      const error = await rejection(() => invoke(t.account));
      expect(error, key).toBeInstanceOf(AuthError);
      expect(error.reason).toBe('unauthenticated');
      expect(error.key).toBe(key);
    }
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(GATED.map(([key]) => key));
    expect(calls()).toEqual([]);
    expect(t.state()).toEqual(INITIAL);
  });

  it('rejects a guest session too: the account needs a login', async () => {
    const t = setup({ authenticated: false, guest: true });
    expect(t.auth.isGuest()).toBe(true);
    const error = await rejection(() => t.account.me());
    expect(error).toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required')).toHaveLength(1);
    expect(calls()).toEqual([]);
  });

  it('lets an anonymous visitor reset a password, without credentials', async () => {
    const t = setup({ authenticated: false });
    await t.account.requestPasswordReset({ identifier: ' rohan.sharma@example.com ' });
    const token = [...t.db.collection('account.challenges').values()].pop().id;
    await t.account.resetPassword({ token, password: 'Fr3shPassword' });
    expect(t.db.collection('account.credentials').get('me').password).toBe('Fr3shPassword');
    expect(t.emitted('auth:required')).toEqual([]);
    expect(t.emitted('auth:guest')).toEqual([]);
    const sent = await requests();
    expect(sent.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /v1/auth/password/forgot',
      'POST /v1/auth/password/reset',
    ]);
    expect(sent[0].body).toEqual({ identifier: 'rohan.sharma@example.com' });
    expect(sent[1].body).toEqual({ token, password: 'Fr3shPassword' });
    for (const r of sent) {
      expect(r.headers).not.toHaveProperty('authorization');
      expect(r.headers).not.toHaveProperty('x-guest-token');
    }
  });

  it('follows an explicit policy rule for the reset functions', async () => {
    const strict = setup({
      authenticated: false,
      config: { access: { rules: { 'account.requestPasswordReset': 'auth' } } },
    });
    const error = await rejection(() =>
      strict.account.requestPasswordReset({ identifier: 'rohan.sharma@example.com' })
    );
    expect(error).toBeInstanceOf(AuthError);
    expect(strict.emitted('auth:required').map((e) => e.payload.key)).toEqual([
      'account.requestPasswordReset',
    ]);
    expect(calls()).toEqual([]);

    // 'guest' creates a guest session first, then lets the call through.
    answer('post', '/v1/sessions/guest', TEST_GUEST);
    const guest = setup({
      authenticated: false,
      config: { access: { rules: { 'account.requestPasswordReset': 'guest' } } },
    });
    await guest.account.requestPasswordReset({ identifier: 'rohan.sharma@example.com' });
    expect(guest.auth.isGuest()).toBe(true);
    expect(guest.emitted('auth:guest')).toHaveLength(1);
    expect(calls()).toEqual(['POST /v1/sessions/guest', 'POST /v1/auth/password/forgot']);
    // Credential-free all the same.
    expect((await requests())[1].headers).not.toHaveProperty('x-guest-token');
  });
});

// ── profile ──────────────────────────────────────────────────────────────────────────────────────

describe('me', () => {
  it('answers the known user without a request and refetches with fresh', async () => {
    const t = setup({ user: { ...USER, firstName: 'Stale' } });
    const known = await t.account.me();
    expect(known.firstName).toBe('Stale');
    expect(calls()).toEqual([]);

    const fresh = await t.account.me({ fresh: true });
    expect(fresh).toEqual(USER);
    expect(calls()).toEqual(['GET /v1/me']);
    expect(t.state().user).toEqual(USER);
    expect(t.store.get('session').user).toEqual(USER);
    expect((await requests())[0].headers.authorization).toBe('Bearer acc_test');

    // What is returned is a copy: changing it never reaches the store.
    fresh.firstName = 'Mutated';
    fresh.verified.email = false;
    expect((await t.account.me()).firstName).toBe('Rohan');
    expect(t.state().user.verified.email).toBe(true);
    expect(calls()).toHaveLength(1);
  });

  it('fetches when the session carries no user, and forwards opts', async () => {
    const t = setup({ user: null });
    expect(t.state().user).toBeNull();
    const user = await t.account.me(
      {},
      { headers: { 'X-Trace': 'abc' }, query: { expand: 'tier' } }
    );
    expect(user.id).toBe('usr_1');
    const sent = await requests();
    expect(sent[0].url).toBe('/v1/me?expand=tier');
    expect(sent[0].headers['x-trace']).toBe('abc');
    expect(t.emitted('http:request')[0].payload.tag).toBe('account');
    expect(await t.account.me({}, { tag: 'mine' })).toEqual(user);
  });

  it('maps problem documents and malformed answers to SdkError subclasses', async () => {
    const t = setup();
    const failed = await rejection(() =>
      t.account.me({ fresh: true }, { headers: { 'X-Mock-Scenario': 'server-error' } })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', retryable: true });
    expect(failed.problem.type).toBe('https://api.ota.com/problems/internal-error');
    expect(failed.requestId).toBeTruthy();

    const limited = await rejection(() =>
      t.account.me({ fresh: true }, { headers: { 'X-Mock-Scenario': 'rate-limited' } })
    );
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryAfterMs).toBe(1000);

    answer('get', '/v1/me', { data: { email: 'no-id@example.com' } });
    const malformed = await rejection(() => t.account.me({ fresh: true }));
    expect(malformed).toBeInstanceOf(ApiError);
    expect(malformed).toMatchObject({ code: 'INVALID_RESPONSE', status: 502 });
    expect(t.state().user).toEqual(USER);

    await expectInvalid(() => t.account.me('fresh'), ['options:type']);
  });

  it('accepts a bare (not enveloped) user and one nested under `user`', async () => {
    const t = setup();
    answer('get', '/v1/me', { ...USER, firstName: 'Bare', providers: [{ provider: 'apple' }] });
    const bare = await t.account.me({ fresh: true });
    expect(bare).toMatchObject({ firstName: 'Bare', providers: ['apple'] });
    answer('get', '/v1/me', { data: { user: { id: 7, email: 'n@example.com' } } });
    const nested = await t.account.me({ fresh: true });
    expect(nested).toEqual({
      id: '7',
      email: 'n@example.com',
      verified: { email: false, phone: false },
      providers: [],
    });
  });
});

describe('a user stored by auth', () => {
  const RAW = Object.freeze({ id: 'usr_1', email: 'rohan.sharma@example.com' });
  const SHAPED = { ...RAW, verified: { email: false, phone: false }, providers: [] };

  it('is read in the documented shape, however the backend sent it at login', async () => {
    const t = setup({ user: RAW });
    expect(t.state().user).toEqual(SHAPED);
    // The same user signs in again: `auth` writes its own copy into `account.user`.
    t.authenticateAs({ ...RAW, firstName: 'Rohan' });
    expect(t.state().user).toEqual({ ...SHAPED, firstName: 'Rohan' });
    expect(await t.account.me()).toEqual({ ...SHAPED, firstName: 'Rohan' });
    expect(calls()).toEqual([]);
  });

  it('never breaks a call that derives from it', async () => {
    const t = setup({ user: RAW });
    t.authenticateAs({ ...RAW });
    server.use(
      http.post(`${BASE}/v1/me/providers/facebook`, () => new HttpResponse(null, { status: 204 })),
      http.delete(`${BASE}/v1/me/providers/facebook`, () => new HttpResponse(null, { status: 204 }))
    );
    expect(await t.account.providers.link('facebook', { idToken: 'tok' })).toEqual(['facebook']);
    expect(t.state().user).toEqual({ ...SHAPED, providers: ['facebook'] });
    expect(await t.account.providers.unlink('facebook')).toEqual([]);
    await expectInvalid(() => t.account.changeEmail({ email: RAW.email }), ['email:same']);
  });

  it('is put into shape when a token refresh carries it', async () => {
    const t = setup();
    server.use(
      http.post(/\/auth\/refresh$/, () =>
        HttpResponse.json({ accessToken: 'acc_2', user: { ...RAW, firstName: 'Fresh' } })
      )
    );
    await t.auth.refresh();
    expect(t.state().user).toEqual({ ...SHAPED, firstName: 'Fresh' });
  });
});

describe('update', () => {
  it('patches the profile, stores it and emits account:updated', async () => {
    const t = setup();
    const user = await t.account.update({
      ...USER,
      firstName: '  Rohan K ',
      dob: null,
      nationality: 'in',
      avatarUrl: 'https://cdn.example/a.png',
    });
    expect(user).toMatchObject({
      id: 'usr_1',
      firstName: 'Rohan K',
      nationality: 'IN',
      avatarUrl: 'https://cdn.example/a.png',
    });
    expect(user).not.toHaveProperty('dob');
    const sent = await requests();
    expect(calls()).toEqual(['PATCH /v1/me']);
    // Server-owned fields and the unchanged identifiers of the echoed user are not sent.
    expect(sent[0].body).toEqual({
      firstName: 'Rohan K',
      lastName: 'Sharma',
      dob: null,
      gender: 'M',
      nationality: 'IN',
      avatarUrl: 'https://cdn.example/a.png',
    });
    expect(t.state().user).toEqual(user);
    expect(t.store.get('session').user).toEqual(user);
    const events = t.emitted('account:updated');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      type: 'account:updated',
      reason: 'profile',
      changed: ['firstName', 'lastName', 'dob', 'gender', 'nationality', 'avatarUrl'],
      user,
    });
    expect(typeof events[0].payload.at).toBe('number');
    expect(t.db.collection('account.users').get('me').firstName).toBe('Rohan K');
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.update(), ['patch:type']);
    await expectInvalid(() => t.account.update([]), ['patch:type']);
    await expectInvalid(() => t.account.update({}), ['patch:required']);
    await expectInvalid(() => t.account.update({ id: 'x', tier: 'gold' }), ['patch:required']);
    await expectInvalid(() => t.account.update({ email: USER.email }), ['patch:required']);
    await expectInvalid(
      () => t.account.update({ email: 'new@example.com', phone: '+919000000001' }),
      ['email:readonly', 'phone:readonly']
    );
    await expectInvalid(
      () =>
        t.account.update({
          firstName: ' ',
          lastName: 'x'.repeat(101),
          dob: '2026-12-15',
          gender: 'Q',
          nationality: 'IND',
          avatarUrl: 5,
        }),
      [
        'firstName:required',
        'lastName:maxLength',
        'dob:past',
        'gender:enum',
        'nationality:country',
        'avatarUrl:type',
      ]
    );
    await expectInvalid(
      () => t.account.update({ firstName: 7, dob: '1988-02-30' }),
      ['firstName:type', 'dob:date']
    );
    expect(t.emitted('account:updated')).toEqual([]);
    expect(t.state().user).toEqual(USER);
  });

  it('treats identifiers as read-only while the user is unknown', async () => {
    const t = setup({ user: null });
    await expectInvalid(() => t.account.update({ email: USER.email }), ['email:readonly']);
  });

  it('takes an undefined member as not given', async () => {
    const t = setup();
    await expectInvalid(() => t.account.update({ firstName: undefined }), ['patch:required']);
    await t.account.update({ firstName: 'Ro', lastName: undefined, dob: undefined });
    expect((await requests()).at(-1).body).toEqual({ firstName: 'Ro' });
    expect(t.emitted('account:updated')[0].payload.changed).toEqual(['firstName']);
    expect(t.state().user.lastName).toBe('Sharma');
  });

  it('does not put an older read of the profile over an update made meanwhile', async () => {
    const t = setup();
    const release = gated('/v1/me', { ...USER, firstName: 'Stale' });
    const reading = t.account.me({ fresh: true });
    await until(() => t.http.inflight('account') === 1);
    const updated = await t.account.update({ firstName: 'Rohan K' });
    release();
    // The caller gets what the backend answered; the store keeps the later word.
    expect((await reading).firstName).toBe('Stale');
    expect(t.state().user).toEqual(updated);
    expect(t.store.get('session').user).toEqual(updated);
  });

  it('maps a 422 of the backend to UnprocessableError and keeps the state', async () => {
    const t = setup();
    server.use(
      http.patch(`${BASE}/v1/me`, () =>
        HttpResponse.json(
          {
            type: 'https://api.ota.com/problems/validation-failed',
            title: 'Validation failed',
            status: 422,
            detail: 'firstName is not allowed',
            code: 'VALIDATION_FAILED',
            requestId: 'req_1',
            errors: [
              {
                code: 'denied',
                detail: 'firstName is not allowed',
                source: { pointer: '/firstName' },
              },
            ],
          },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } }
        )
      )
    );
    const error = await rejection(() => t.account.update({ firstName: 'Admin' }));
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error.issues).toHaveLength(1);
    expect(Object.keys(error.fieldErrors)).toHaveLength(1);
    expect(t.state().user).toEqual(USER);
    expect(t.emitted('account:updated')).toEqual([]);
  });
});

describe('changeEmail / changePhone / verifyChange', () => {
  it('changes the e-mail after the one-time code and emits account:updated', async () => {
    const t = setup();
    const challenge = await t.account.changeEmail({ email: ' rohan@new.example ' });
    expect(challenge).toEqual({
      challengeId: 'chl_1',
      expiresAt: '2026-12-14T10:10:00Z',
      sentTo: 'r***@new.example',
      resendAfterMs: 30000,
    });
    expect((await requests())[0].body).toEqual({ email: 'rohan@new.example' });
    expect(t.state().user.email).toBe(USER.email);
    expect(t.emitted('account:updated')).toEqual([]);

    const user = await t.account.verifyChange({
      challengeId: challenge.challengeId,
      code: ' 123 456 ',
    });
    expect(user.email).toBe('rohan@new.example');
    expect((await requests())[1].body).toEqual({ challengeId: 'chl_1', code: OTP });
    expect(t.state().user.email).toBe('rohan@new.example');
    expect(t.store.get('session').user.email).toBe('rohan@new.example');
    expect(t.emitted('account:updated').map((e) => e.payload)).toMatchObject([
      { reason: 'identifier', changed: ['email'], user },
    ]);
    expect(calls()).toEqual(['POST /v1/me/email', 'POST /v1/me/verify']);
  });

  it('changes the phone from a Phone object or an E.164 string', async () => {
    const t = setup();
    const challenge = await t.account.changePhone({
      phone: { countryCode: '91', number: '9000000001' },
    });
    expect(challenge.sentTo).toBe('***0001');
    expect((await requests())[0].body).toEqual({
      phone: { countryCode: '91', number: '9000000001' },
    });
    const user = await t.account.verifyChange({ challengeId: challenge.challengeId, code: 123456 });
    expect(user.phone).toEqual({ countryCode: '91', number: '9000000001' });
    expect(t.emitted('account:updated')[0].payload.changed).toEqual(['phone']);

    const second = await t.account.changePhone({ phone: ' +44 7911 123456 ' });
    expect((await requests()).at(-1).body).toEqual({ phone: '+44 7911 123456' });
    expect(second.challengeId).toBe('chl_2');
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.changeEmail(), ['input:type']);
    await expectInvalid(() => t.account.changeEmail({}), ['email:required']);
    await expectInvalid(() => t.account.changeEmail({ email: 'nope' }), ['email:email']);
    await expectInvalid(
      () => t.account.changeEmail({ email: 'ROHAN.SHARMA@example.com' }),
      ['email:same']
    );
    await expectInvalid(() => t.account.changePhone({}), ['phone:required']);
    await expectInvalid(() => t.account.changePhone({ phone: '12345' }), ['phone:phone']);
    await expectInvalid(() => t.account.changePhone({ phone: 919811012345 }), ['phone:phone']);
    await expectInvalid(() => t.account.changePhone({ phone: '+91 98110 12345' }), ['phone:same']);
    await expectInvalid(
      () => t.account.verifyChange({}),
      ['challengeId:required', 'code:required']
    );
    await expectInvalid(
      () => t.account.verifyChange({ challengeId: 'chl_1', code: '12' }),
      ['code:format']
    );
    await expectInvalid(
      () => t.account.verifyChange({ challengeId: ' ', code: 'has space!' }),
      ['challengeId:required', 'code:format']
    );
  });

  it('maps the failures of the backend', async () => {
    const t = setup();
    const taken = await rejection(() => t.account.changeEmail({ email: 'taken@example.com' }));
    expect(taken).toBeInstanceOf(ConflictError);
    expect(taken.details.field).toBe('email');

    const { challengeId } = await t.account.changeEmail({ email: 'rohan@new.example' });
    const wrong = await rejection(() => t.account.verifyChange({ challengeId, code: '000000' }));
    expect(wrong).toBeInstanceOf(AuthError);
    expect(wrong).toMatchObject({ reason: 'otp_invalid', status: 403, code: 'OTP_INVALID' });
    // A refused code is no session problem: nothing was refreshed or retried.
    expect(calls().filter((c) => c.includes('auth/refresh'))).toEqual([]);
    expect(calls().filter((c) => c === 'POST /v1/me/verify')).toHaveLength(1);

    const unknown = await rejection(() =>
      t.account.verifyChange({ challengeId: 'chl_nope', code: OTP })
    );
    expect(unknown).toBeInstanceOf(NotFoundError);
    expect(t.state().user).toEqual(USER);
    expect(t.emitted('account:updated')).toEqual([]);

    answer('post', '/v1/me/email', { data: { sentTo: 'x' } }, 202);
    const malformed = await rejection(() => t.account.changeEmail({ email: 'b@new.example' }));
    expect(malformed).toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});

// ── passwords ────────────────────────────────────────────────────────────────────────────────────

describe('changePassword', () => {
  it('changes the password and resolves with nothing', async () => {
    const t = setup();
    const result = await t.account.changePassword({ current: PASSWORD, next: 'N3w Password ' });
    expect(result).toBeUndefined();
    const sent = await requests();
    expect(calls()).toEqual(['POST /v1/me/password']);
    // Passwords travel exactly as typed.
    expect(sent[0].body).toEqual({ current: PASSWORD, next: 'N3w Password ' });
    expect(t.db.collection('account.credentials').get('me').password).toBe('N3w Password ');
    expect(JSON.stringify(t.store.getState())).not.toContain('N3w Password');
  });

  it('applies the client policy before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.changePassword(), ['input:type']);
    await expectInvalid(() => t.account.changePassword({}), ['current:required', 'next:required']);
    await expectInvalid(
      () => t.account.changePassword({ current: PASSWORD, next: 'sh0rt' }),
      ['next:minLength']
    );
    await expectInvalid(
      () => t.account.changePassword({ current: PASSWORD, next: 'x1'.repeat(65) }),
      ['next:maxLength']
    );
    await expectInvalid(
      () => t.account.changePassword({ current: PASSWORD, next: '         ' }),
      ['next:password_blank']
    );
    await expectInvalid(
      () => t.account.changePassword({ current: PASSWORD, next: PASSWORD }),
      ['next:same']
    );
    const error = await rejection(() => t.account.changePassword({ current: 5, next: 'abc' }));
    expect(error.issues[1].params).toEqual({ min: 8 });
  });

  it("rejects a wrong current password with AuthError{reason:'invalid_credentials'}", async () => {
    const t = setup();
    const error = await rejection(() =>
      t.account.changePassword({ current: 'not-it', next: 'N3wPassword' })
    );
    expect(error).toBeInstanceOf(AuthError);
    expect(error).toMatchObject({ reason: 'invalid_credentials', code: 'INVALID_CREDENTIALS' });
    expect(error.problem.detail).toBe('The current password is not correct');
    expect(calls()).toEqual(['POST /v1/me/password']);
    expect(t.auth.isAuthenticated()).toBe(true);
    expect(t.emitted('auth:expired')).toEqual([]);
  });

  it('maps the policy of the backend to UnprocessableError with field errors', async () => {
    const t = setup();
    const error = await rejection(() =>
      t.account.changePassword({ current: PASSWORD, next: 'onlyletters' })
    );
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error.status).toBe(422);
    expect(error.issues).toEqual([
      {
        code: 'policy',
        detail: 'The password must contain a letter and a digit',
        source: { pointer: '/next' },
      },
    ]);
    expect(Object.values(error.fieldErrors)).toEqual([
      ['The password must contain a letter and a digit'],
    ]);
  });
});

describe('requests that carry a secret', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  it('never derive an idempotency key from their body', async () => {
    const t = setup();
    const attempt = { current: 'not-it', next: 'N3wPassword' };
    await rejection(() => t.account.changePassword(attempt, { idempotencyKey: true }));
    await rejection(() => t.account.changePassword(attempt, { idempotencyKey: true }));
    await rejection(() =>
      t.account.resetPassword(
        { token: 'rst_nope', password: 'Fr3shPassword' },
        { idempotencyKey: true }
      )
    );
    await rejection(() =>
      t.account.verifyChange({ challengeId: 'chl_nope', code: OTP }, { idempotencyKey: true })
    );
    const keys = (await requests()).map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(4);
    // A key derived from the payload would be the same for the same password; these are random.
    for (const key of keys) expect(key).toMatch(UUID);
    expect(new Set(keys).size).toBe(4);

    // A key the caller chose is sent as it is.
    await rejection(() => t.account.changePassword(attempt, { idempotencyKey: 'mine-1' }));
    expect((await requests()).at(-1).headers['idempotency-key']).toBe('mine-1');
  });

  it('leave the derived key to requests without one', async () => {
    const t = setup();
    const derived = async () => {
      await t.account.addresses.create(ADDRESS, { idempotencyKey: true });
      return (await requests()).at(-1).headers['idempotency-key'];
    };
    const first = await derived();
    expect(first).toBeTruthy();
    expect(first).not.toMatch(UUID);
    expect(await derived()).toBe(first);
  });
});

describe('requestPasswordReset / resetPassword', () => {
  it('takes a phone number the way people type it', async () => {
    const t = setup({ authenticated: false });
    const challenges = t.db.collection('account.challenges');
    const before = challenges.size;
    // No dial code: still the number of the account.
    await t.account.requestPasswordReset({ identifier: ' 98110 12345 ' });
    expect((await requests()).at(-1).body).toEqual({ identifier: '98110 12345' });
    expect(challenges.size).toBe(before + 1);
    await t.account.requestPasswordReset({ identifier: '+91 (98110) 12345' });
    expect(challenges.size).toBe(before + 2);
    await expectInvalid(
      () => t.account.requestPasswordReset({ identifier: '12345' }),
      ['identifier:format']
    );
    await expectInvalid(
      () => t.account.requestPasswordReset({ identifier: '98110 12345 ext 4' }),
      ['identifier:format']
    );
  });

  it('works for a signed-in user as well, still without credentials', async () => {
    const t = setup();
    await t.account.requestPasswordReset(
      { identifier: '+91 98110 12345' },
      { headers: { 'X-A': '1' } }
    );
    const sent = await requests();
    expect(sent[0].body).toEqual({ identifier: '+91 98110 12345' });
    expect(sent[0].headers).not.toHaveProperty('authorization');
    expect(sent[0].headers['x-a']).toBe('1');
    expect(t.emitted('http:request')[0].payload.tag).toBe('account.public');
    expect(
      await t.account.resetPassword({ token: 'rst_demo', password: 'Fr3shPassword' })
    ).toBeUndefined();
    expect(t.auth.isAuthenticated()).toBe(true);
  });

  it('validates before any request', async () => {
    const t = setup({ authenticated: false });
    await expectInvalid(() => t.account.requestPasswordReset(), ['input:type']);
    await expectInvalid(() => t.account.requestPasswordReset({}), ['identifier:required']);
    await expectInvalid(
      () => t.account.requestPasswordReset({ identifier: 'rohan' }),
      ['identifier:format']
    );
    await expectInvalid(() => t.account.resetPassword({}), ['token:required', 'password:required']);
    await expectInvalid(
      () => t.account.resetPassword({ token: 'rst_demo', password: 'short' }),
      ['password:minLength']
    );
  });

  it('maps a dead token to AuthError without touching the session', async () => {
    const t = setup({ authenticated: false });
    const invalid = await rejection(() =>
      t.account.resetPassword({ token: 'rst_nope', password: 'Fr3shPassword' })
    );
    expect(invalid).toBeInstanceOf(AuthError);
    expect(invalid.reason).toBe('otp_invalid');
    await t.account.resetPassword({ token: 'rst_demo', password: 'Fr3shPassword' });
    const spent = await rejection(() =>
      t.account.resetPassword({ token: 'rst_demo', password: 'Fr3shPassword2' })
    );
    expect(spent.reason).toBe('otp_expired');
    expect(t.emitted('auth:required')).toEqual([]);
    expect(t.emitted('auth:expired')).toEqual([]);

    // Even a 401 of these routes never starts a session refresh.
    server.use(
      http.post(`${BASE}/v1/auth/password/reset`, () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Nope', status: 401, code: 'OTP_INVALID' },
          { status: 401, headers: { 'Content-Type': 'application/problem+json' } }
        )
      )
    );
    const signedIn = setup();
    const refused = await rejection(() =>
      signedIn.account.resetPassword({ token: 'rst_x', password: 'Fr3shPassword' })
    );
    expect(refused).toBeInstanceOf(AuthError);
    expect(calls().filter((c) => c.includes('auth/refresh'))).toEqual([]);
    expect(signedIn.auth.isAuthenticated()).toBe(true);
  });
});

// ── preferences ──────────────────────────────────────────────────────────────────────────────────

describe('preferences', () => {
  it('fetches once, then answers from the store until fresh', async () => {
    const t = setup();
    const first = await t.account.preferences.get();
    expect(first).toEqual(preferencesFixture);
    expect(t.state().preferences).toEqual(preferencesFixture);
    first.notifications.email = false;
    expect((await t.account.preferences.get()).notifications.email).toBe(true);
    expect(calls()).toEqual(['GET /v1/me/preferences']);

    t.db.collection('account.preferences').get('me').currency = 'EUR';
    expect((await t.account.preferences.get()).currency).toBe('INR');
    expect((await t.account.preferences.get({ fresh: true })).currency).toBe('EUR');
    expect(t.state().preferences.currency).toBe('EUR');
    expect(calls()).toHaveLength(2);
    // Reading the server copy never touches the client preferences.
    expect(t.store.get('prefs').currency).toBeNull();
    expect(t.emitted('prefs:change')).toEqual([]);
    await expectInvalid(() => t.account.preferences.get(true), ['options:type']);
  });

  it('saves a patch and mirrors it into prefs, i18n and storage', async () => {
    vi.useFakeTimers(FAKE);
    const t = setup({ inProcess: true });
    const before = t.store.get('prefs');
    expect(before).toMatchObject({ locale: null, currency: null, homeAirport: null, hour12: null });
    expect(t.ctx.i18n.getLocale()).toBe('en');

    const saved = await t.account.preferences.set({
      locale: 'hi_in',
      currency: 'usd',
      homeAirport: ' bom ',
      hour12: true,
      seatPref: 'window',
      notifications: { push: true },
    });
    expect(saved).toMatchObject({
      locale: 'hi-IN',
      currency: 'USD',
      homeAirport: 'BOM',
      hour12: true,
      seatPref: 'window',
      mealPref: 'VGML',
      notifications: { email: true, sms: true, push: true, whatsapp: true, marketing: false },
    });
    const sent = await requests();
    expect(calls()).toEqual(['PATCH /v1/me/preferences']);
    expect(sent[0].body).toEqual({
      locale: 'hi-IN',
      currency: 'USD',
      homeAirport: 'BOM',
      hour12: true,
      seatPref: 'window',
      notifications: { push: true },
    });
    expect(t.state().preferences).toEqual(saved);

    // client preferences
    expect(t.store.get('prefs')).toEqual({
      ...before,
      locale: 'hi-IN',
      currency: 'USD',
      homeAirport: 'BOM',
      hour12: true,
    });
    expect(t.ctx.i18n.getLocale()).toBe('hi-IN');
    const changes = t.emitted('prefs:change');
    expect(changes).toHaveLength(1);
    expect(changes[0].payload).toMatchObject({
      type: 'prefs:change',
      changed: ['locale', 'currency', 'homeAirport', 'hour12'],
      previous: before,
      prefs: t.store.get('prefs'),
    });
    expect(t.emitted('account:updated').map((e) => e.payload)).toMatchObject([
      {
        reason: 'preferences',
        changed: ['locale', 'currency', 'homeAirport', 'hour12', 'seatPref', 'notifications'],
        preferences: saved,
      },
    ]);
    // prefs:change comes first, account:updated second.
    const order = t.emitted().map((e) => e.type);
    expect(order.indexOf('prefs:change')).toBeLessThan(order.indexOf('account:updated'));

    // storage `prefs`: written by the store after its debounce (a tracked timer).
    expect(t.storage.get('state:prefs')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(250);
    expect(t.storage.get('state:prefs').d).toMatchObject({
      locale: 'hi-IN',
      currency: 'USD',
      homeAirport: 'BOM',
      hour12: true,
    });
    expect(vi.getTimerCount()).toBe(0);

    // The next request already speaks the new locale and currency.
    await t.account.preferences.get({ fresh: true });
    const next = (await requests()).at(-1);
    expect(next.headers['accept-language']).toBe('hi-IN');
    expect(next.headers['x-currency']).toBe('USD');
  });

  it('keeps a real client in step: one prefs:change, getPrefs() and i18n follow', async () => {
    server.use(...createHandlers({ now: () => NOW }));
    const client = createTestClient({ modules: { account: createAccountModule }, isolate: true });
    open.push(client);
    client.auth.setTokens({ accessToken: 'acc_test', user: USER });
    const changes = [];
    client.on('prefs:change', (e) => changes.push(e.changed));
    await client.account.preferences.set({ locale: 'fr_fr', currency: 'eur', mealPref: 'AVML' });
    expect(changes).toEqual([['locale', 'currency']]);
    expect(client.getPrefs()).toMatchObject({ locale: 'fr-FR', currency: 'EUR' });
    expect(client.i18n.getLocale()).toBe('fr-FR');
    expect(client.store.get('account').preferences).toMatchObject({ mealPref: 'AVML' });
    // The other way round stays the client's own business: no request, no account event.
    const before = calls().length;
    client.setCurrency('USD');
    expect(changes).toEqual([['locale', 'currency'], ['currency']]);
    expect(calls()).toHaveLength(before);
    expect(client.store.get('account').preferences.currency).toBe('EUR');
  });

  it('emits prefs:change only for client preferences that really changed', async () => {
    const t = setup({ config: { locale: 'en-IN', currency: 'INR' } });
    await t.account.preferences.set({ seatPref: 'aisle', mealPref: null });
    expect(t.emitted('prefs:change')).toEqual([]);
    expect(t.emitted('account:updated')).toHaveLength(1);
    expect(t.state().preferences).not.toHaveProperty('mealPref');

    await t.account.preferences.set({ locale: 'en-in', currency: 'inr' });
    expect(t.emitted('prefs:change')).toEqual([]);
    expect(t.emitted('account:updated')).toHaveLength(2);

    await t.account.preferences.set({ homeAirport: 'del', hour12: false });
    await t.account.preferences.set({ homeAirport: null, hour12: null });
    expect(t.emitted('prefs:change').map((e) => e.payload.changed)).toEqual([
      ['homeAirport', 'hour12'],
      ['homeAirport', 'hour12'],
    ]);
    expect(t.store.get('prefs')).toMatchObject({
      homeAirport: null,
      hour12: null,
      locale: 'en-IN',
    });
    expect(t.ctx.i18n.getLocale()).toBe('en-IN');
  });

  it('applies what the backend saved, not what was asked', async () => {
    const t = setup();
    answer('patch', '/v1/me/preferences', {
      data: { ...preferencesFixture, locale: 'en-GB', currency: 'GBP' },
    });
    await t.account.preferences.set({ locale: 'en-AU', currency: 'AUD' });
    expect(t.store.get('prefs')).toMatchObject({ locale: 'en-GB', currency: 'GBP' });
    expect(t.ctx.i18n.getLocale()).toBe('en-GB');
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.preferences.set(), ['patch:type']);
    await expectInvalid(() => t.account.preferences.set({}), ['patch:required']);
    await expectInvalid(
      () => t.account.preferences.set({ currency: undefined }),
      ['patch:required']
    );
    await expectInvalid(
      () =>
        t.account.preferences.set({
          locale: 'english language',
          currency: 'RUPEE',
          homeAirport: 'DELHI',
          seatPref: 4,
          mealPref: 'x'.repeat(201),
          hour12: 'yes',
          notifications: { email: 'on', push: true },
        }),
      [
        'locale:locale',
        'currency:currency',
        'homeAirport:iata',
        'seatPref:type',
        'mealPref:maxLength',
        'hour12:type',
        'notifications.email:type',
      ]
    );
    await expectInvalid(
      () => t.account.preferences.set({ locale: null, currency: null, notifications: [] }),
      ['locale:locale', 'currency:currency', 'notifications:type']
    );
    expect(t.emitted('prefs:change')).toEqual([]);
    expect(t.emitted('account:updated')).toEqual([]);
  });

  it('lets the client follow the choice made last when two answers cross', async () => {
    const t = setup();
    const hold = gate();
    server.use(
      http.patch(`${BASE}/v1/me/preferences`, async ({ request }) => {
        const body = await request.json();
        if (body.currency === 'USD') await hold.closed;
        return HttpResponse.json({ data: { ...preferencesFixture, ...body } });
      })
    );
    const first = t.account.preferences.set({ currency: 'USD', homeAirport: 'BOM' });
    await until(() => seen.length === 1);
    await t.account.preferences.set({ currency: 'EUR' });
    expect(t.store.get('prefs').currency).toBe('EUR');
    hold.open();
    await first;
    // The late answer of the first call does not flip the currency back, yet what only it
    // decided (the home airport) is applied.
    expect(t.store.get('prefs')).toMatchObject({ currency: 'EUR', homeAirport: 'BOM' });
    expect(t.state().preferences).toMatchObject({ currency: 'EUR', homeAirport: 'BOM' });
    expect(t.emitted('prefs:change').map((e) => e.payload.changed)).toEqual([
      ['currency'],
      ['homeAirport'],
    ]);
    expect(t.emitted('account:updated')).toHaveLength(2);

    // In order, the later answer simply replaces the earlier one.
    await t.account.preferences.set({ currency: 'GBP' });
    expect(t.state().preferences.currency).toBe('GBP');
    expect(t.store.get('prefs').currency).toBe('GBP');
  });

  it('keeps the client preferences when the backend fails', async () => {
    const t = setup();
    const error = await rejection(() =>
      t.account.preferences.set(
        { currency: 'USD' },
        { headers: { 'X-Mock-Scenario': 'unavailable' } }
      )
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    expect(t.store.get('prefs').currency).toBeNull();
    expect(t.emitted('prefs:change')).toEqual([]);
    expect(t.state().preferences).toBeNull();
  });
});

// ── addresses ────────────────────────────────────────────────────────────────────────────────────

describe('addresses', () => {
  it('lists, creates, updates, makes default and removes, mirroring the store', async () => {
    const t = setup();
    const list = await t.account.addresses.list();
    expect(list.map((a) => a.id)).toEqual(['adr_home', 'adr_office']);
    expect(t.state().addresses).toEqual(list);
    list[0].city = 'Mutated';
    expect(t.state().addresses[0].city).toBe('New Delhi');

    const created = await t.account.addresses.create({
      ...ADDRESS,
      countryCode: 'in',
      label: 'Parents',
      isDefault: true,
      id: 'adr_x',
      updatedAt: 'never',
    });
    expect(created).toMatchObject({
      id: 'adr_1',
      countryCode: 'IN',
      label: 'Parents',
      isDefault: true,
    });
    expect((await requests()).at(-1).body).toEqual({
      ...ADDRESS,
      countryCode: 'IN',
      label: 'Parents',
      isDefault: true,
    });
    const flags = () => t.state().addresses.map((a) => `${a.id}:${a.isDefault}`);
    expect(flags()).toEqual(['adr_home:false', 'adr_office:false', 'adr_1:true']);

    const updated = await t.account.addresses.update('adr_office', {
      line2: 'Tower B',
      state: null,
    });
    expect(updated).toMatchObject({ id: 'adr_office', line2: 'Tower B' });
    expect(updated).not.toHaveProperty('state');
    expect(t.state().addresses[1]).toEqual(updated);

    const promoted = await t.account.addresses.setDefault('adr_office');
    expect(promoted).toMatchObject({ id: 'adr_office', isDefault: true });
    expect(flags()).toEqual(['adr_home:false', 'adr_office:true', 'adr_1:false']);

    expect(await t.account.addresses.remove('adr_1')).toBeUndefined();
    expect(t.state().addresses.map((a) => a.id)).toEqual(['adr_home', 'adr_office']);
    expect(calls()).toEqual([
      'GET /v1/me/addresses',
      'POST /v1/me/addresses',
      'PATCH /v1/me/addresses/adr_office',
      'POST /v1/me/addresses/adr_office/default',
      'DELETE /v1/me/addresses/adr_1',
    ]);
    expect(await t.account.addresses.list()).toEqual(
      [...t.db.collection('account.addresses').values()].map((a) => ({ ...a }))
    );
  });

  it('leaves a list that was never fetched unknown', async () => {
    const t = setup();
    const created = await t.account.addresses.create(ADDRESS);
    await t.account.addresses.update(created.id, { city: 'Mysuru' });
    await t.account.addresses.setDefault(created.id);
    await t.account.addresses.remove(created.id);
    expect(t.state().addresses).toBeNull();
  });

  it('validates before any request', async () => {
    const t = setup();
    await t.account.addresses.list();
    await expectInvalid(() => t.account.addresses.create(), ['address:type']);
    await expectInvalid(
      () => t.account.addresses.create({ line1: '1 Main St', line2: 9, isDefault: 'yes' }),
      [
        'city:required',
        'postalCode:required',
        'countryCode:required',
        'line2:type',
        'isDefault:type',
      ]
    );
    await expectInvalid(
      () => t.account.addresses.create({ ...ADDRESS, countryCode: 'IND', label: 'x'.repeat(201) }),
      ['label:maxLength', 'countryCode:country']
    );
    const postal = await rejection(() =>
      t.account.addresses.create({ ...ADDRESS, postalCode: '5600' })
    );
    expect(paths(postal)).toEqual(['postalCode:postalCode']);
    expect(postal.issues[0].params).toEqual({ country: 'IN' });

    await expectInvalid(() => t.account.addresses.update('', { city: 'Pune' }), ['id:required']);
    await expectInvalid(() => t.account.addresses.update('adr_home'), ['patch:type']);
    await expectInvalid(
      () => t.account.addresses.update('adr_home', { id: 'x' }),
      ['patch:required']
    );
    await expectInvalid(
      () => t.account.addresses.update('adr_home', { city: null }),
      ['city:required']
    );
    // A patched postal code is checked against the country of the cached address.
    await expectInvalid(
      () => t.account.addresses.update('adr_home', { postalCode: 'SW1A 1AA' }),
      ['postalCode:postalCode']
    );
    await expectInvalid(() => t.account.addresses.remove(), ['id:required']);
    await expectInvalid(() => t.account.addresses.setDefault(' '), ['id:required']);
  });

  it('never lets an id rewrite the path of a request', async () => {
    const t = setup();
    const list = await t.account.addresses.list();
    for (const id of ['.', '..', ' .. ']) {
      await expectInvalid(() => t.account.addresses.update(id, { city: 'Pune' }), ['id:format']);
      await expectInvalid(() => t.account.addresses.remove(id), ['id:format']);
      await expectInvalid(() => t.account.addresses.setDefault(id), ['id:format']);
      await expectInvalid(() => t.account.billingProfiles.remove(id), ['id:format']);
      await expectInvalid(() => t.account.sessions.revoke(id), ['id:format']);
      await expectInvalid(() => t.account.exportStatus(id), ['requestId:format']);
    }
    // `PATCH /v1/me/addresses/..` is `PATCH /v1/me/`: the profile was never reached.
    expect(t.db.collection('account.users').get('me')).not.toHaveProperty('city');
    expect(t.state().addresses).toEqual(list);
    // Anything else is encoded into its own segment.
    expect(await rejection(() => t.account.addresses.remove('../me'))).toBeInstanceOf(
      NotFoundError
    );
    expect(calls().at(-1)).toBe('DELETE /v1/me/addresses/..%2Fme');
  });

  it('takes an undefined member of a patch as not given', async () => {
    const t = setup();
    await expectInvalid(
      () => t.account.addresses.update('adr_home', { city: undefined }),
      ['patch:required']
    );
    await t.account.addresses.update('adr_home', { line2: 'Gate 3', city: undefined });
    expect((await requests()).at(-1).body).toEqual({ line2: 'Gate 3' });
  });

  it('stores a list that comes back late with the writes made meanwhile on top', async () => {
    const t = setup();
    // Read by the backend before the address was created, answered after.
    let release = gated('/v1/me/addresses', [{ ...ADDRESS, id: 'adr_old', isDefault: true }]);
    let listing = t.account.addresses.list();
    await until(() => t.http.inflight('account') === 1);
    const created = await t.account.addresses.create({ ...ADDRESS, isDefault: true });
    // Nothing is cached yet, so there was nowhere to put it.
    expect(t.state().addresses).toBeNull();
    release();
    expect((await listing).map((a) => a.id)).toEqual(['adr_old']);
    expect(t.state().addresses.map((a) => `${a.id}:${a.isDefault}`)).toEqual([
      'adr_old:false',
      `${created.id}:true`,
    ]);

    // The same for a removal: the late list does not bring the address back.
    release = gated('/v1/me/addresses', [
      { ...ADDRESS, id: 'adr_old' },
      { ...ADDRESS, id: created.id, isDefault: true },
    ]);
    listing = t.account.addresses.list();
    await until(() => t.http.inflight('account') === 1);
    await t.account.addresses.remove(created.id);
    release();
    await listing;
    expect(t.state().addresses.map((a) => a.id)).toEqual(['adr_old']);

    // A list asked for after the write is taken as it is.
    answer('get', '/v1/me/addresses', { data: [{ ...ADDRESS, id: 'adr_new' }] });
    await t.account.addresses.list();
    expect(t.state().addresses.map((a) => a.id)).toEqual(['adr_new']);
  });

  it('maps the failures of the backend and keeps the store', async () => {
    const t = setup({ backend: { maxAddresses: 2 } });
    const list = await t.account.addresses.list();
    expect(await rejection(() => t.account.addresses.create(ADDRESS))).toBeInstanceOf(
      ConflictError
    );
    expect(
      await rejection(() => t.account.addresses.update('adr_nope', { city: 'Pune' }))
    ).toBeInstanceOf(NotFoundError);
    expect(await rejection(() => t.account.addresses.remove('adr_nope'))).toBeInstanceOf(
      NotFoundError
    );
    expect(await rejection(() => t.account.addresses.setDefault('adr_nope'))).toBeInstanceOf(
      NotFoundError
    );
    expect(t.state().addresses).toEqual(list);
    answer('get', '/v1/me/addresses', { data: { rows: [] } });
    expect(await rejection(() => t.account.addresses.list())).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('accepts a Page and a default answer without a body', async () => {
    const t = setup();
    answer('get', '/v1/me/addresses', {
      data: { items: [{ ...ADDRESS, id: 1 }, { ...ADDRESS, id: 1 }, { line1: 'no id' }, null] },
    });
    const list = await t.account.addresses.list();
    expect(list).toEqual([{ ...ADDRESS, id: '1', isDefault: false }]);
    server.use(
      http.post(`${BASE}/v1/me/addresses/1/default`, () => new HttpResponse(null, { status: 204 }))
    );
    expect(await t.account.addresses.setDefault('1')).toEqual({
      ...ADDRESS,
      id: '1',
      isDefault: true,
    });
    expect(t.state().addresses[0].isDefault).toBe(true);
    server.use(
      http.post(`${BASE}/v1/me/addresses/9/default`, () => new HttpResponse(null, { status: 204 }))
    );
    expect(await rejection(() => t.account.addresses.setDefault('9'))).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
});

// ── billing profiles ─────────────────────────────────────────────────────────────────────────────

describe('billingProfiles', () => {
  it('lists, creates and removes GST profiles', async () => {
    const t = setup();
    const list = await t.account.billingProfiles.list();
    expect(list.map((p) => p.id)).toEqual(['bil_acme']);
    expect(t.state().billingProfiles).toEqual(list);

    const created = await t.account.billingProfiles.create({
      gst: ` ${GSTIN.toLowerCase()} `,
      company: ' Wander Works LLP ',
      address: { ...ADDRESS, countryCode: 'in' },
      email: 'billing@wander.example',
      id: 'bil_x',
    });
    expect(created).toMatchObject({ id: 'bil_1', gst: GSTIN, company: 'Wander Works LLP' });
    expect((await requests()).at(-1).body).toEqual({
      gst: GSTIN,
      company: 'Wander Works LLP',
      address: { ...ADDRESS, countryCode: 'IN' },
      email: 'billing@wander.example',
    });
    expect(t.state().billingProfiles.map((p) => p.id)).toEqual(['bil_acme', 'bil_1']);

    expect(await t.account.billingProfiles.remove('bil_acme')).toBeUndefined();
    expect(t.state().billingProfiles).toEqual([created]);
    expect(calls()).toEqual([
      'GET /v1/me/billing-profiles',
      'POST /v1/me/billing-profiles',
      'DELETE /v1/me/billing-profiles/bil_acme',
    ]);
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.billingProfiles.create(), ['profile:type']);
    await expectInvalid(
      () => t.account.billingProfiles.create({}),
      ['company:required', 'address:required', 'gst:required']
    );
    await expectInvalid(
      () =>
        t.account.billingProfiles.create({
          gst: '27AAPFU0939F1ZX',
          company: 'Acme',
          address: { city: 'Pune', countryCode: 'IN' },
          email: 'nope',
        }),
      ['address.line1:required', 'address.postalCode:required', 'gst:gstin', 'email:email']
    );
    await expectInvalid(
      () =>
        t.account.billingProfiles.create({
          gst: 'GB 12',
          company: 'x'.repeat(201),
          address: { line1: '1 Strand', city: 'London', postalCode: 'WC2N 5DN', countryCode: 'GB' },
        }),
      ['company:maxLength', 'gst:format']
    );
    await expectInvalid(() => t.account.billingProfiles.remove(null), ['id:required']);
    expect(t.state().billingProfiles).toBeNull();
  });

  it('accepts a foreign tax id and maps the failures of the backend', async () => {
    const t = setup();
    const foreign = await t.account.billingProfiles.create({
      gst: 'gb123456789',
      company: 'Wander UK Ltd',
      address: { line1: '1 Strand', city: 'London', postalCode: 'WC2N 5DN', countryCode: 'GB' },
    });
    expect(foreign.gst).toBe('GB123456789');
    // Created before the list was fetched: the list stays unknown.
    expect(t.state().billingProfiles).toBeNull();

    const duplicate = await rejection(() =>
      t.account.billingProfiles.create({
        gst: '27AAPFU0939F1ZV',
        company: 'Acme again',
        address: ADDRESS,
      })
    );
    expect(duplicate).toBeInstanceOf(ConflictError);
    expect(duplicate.details.existingId).toBe('bil_acme');
    expect(await rejection(() => t.account.billingProfiles.remove('bil_nope'))).toBeInstanceOf(
      NotFoundError
    );
  });
});

// ── notifications ────────────────────────────────────────────────────────────────────────────────

describe('notifications', () => {
  it('lists the inbox as a Page and keeps it in the store', async () => {
    const t = setup();
    const page = await t.account.notifications.list();
    expect(page.items.map((n) => n.id)).toEqual(['ntf_5', 'ntf_4', 'ntf_3', 'ntf_2', 'ntf_1']);
    expect(page).toMatchObject({ hasMore: false, total: 5, unread: 3 });
    expect(page).not.toHaveProperty('cursor');
    expect(calls()).toEqual(['GET /v1/me/notifications']);
    expect(t.state().notifications).toEqual({
      items: page.items,
      cursor: null,
      hasMore: false,
      total: 5,
      unread: 3,
      unreadOnly: false,
      loaded: true,
    });
  });

  it('appends pages of one view and replaces the view when it changes', async () => {
    const t = setup();
    const first = await t.account.notifications.list({ limit: 2 });
    expect(first).toMatchObject({ hasMore: true, cursor: 'o_2', total: 5 });
    const second = await t.account.notifications.list({ limit: 2, cursor: first.cursor });
    expect(second.items.map((n) => n.id)).toEqual(['ntf_3', 'ntf_2']);
    expect(t.state().notifications).toMatchObject({ cursor: 'o_4', hasMore: true, loaded: true });
    expect(t.state().notifications.items.map((n) => n.id)).toEqual([
      'ntf_5',
      'ntf_4',
      'ntf_3',
      'ntf_2',
    ]);
    // The same page again adds nothing twice.
    await t.account.notifications.list({ limit: 2, cursor: first.cursor });
    expect(t.state().notifications.items).toHaveLength(4);

    const unread = await t.account.notifications.list(
      { unreadOnly: true },
      { query: { lang: 'en' } }
    );
    expect(unread.items.map((n) => n.id)).toEqual(['ntf_5', 'ntf_4', 'ntf_3']);
    expect(t.state().notifications).toMatchObject({ unreadOnly: true, total: 3, unread: 3 });
    expect(t.state().notifications.items).toHaveLength(3);
    expect(calls()).toEqual([
      'GET /v1/me/notifications?limit=2',
      'GET /v1/me/notifications?cursor=o_2&limit=2',
      'GET /v1/me/notifications?cursor=o_2&limit=2',
      'GET /v1/me/notifications?lang=en&unreadOnly=true',
    ]);
    // A cursor of the other view starts over instead of mixing the two.
    await t.account.notifications.list({ limit: 2, cursor: 'o_2' });
    expect(t.state().notifications.items.map((n) => n.id)).toEqual(['ntf_3', 'ntf_2']);
    expect(t.state().notifications.unreadOnly).toBe(false);
  });

  it('marks notifications read and keeps the unread count in step', async () => {
    const t = setup();
    await t.account.notifications.list();
    expect(await t.account.notifications.markRead(['ntf_5', 'ntf_5', 'ntf_2'])).toBeUndefined();
    expect((await requests()).at(-1).body).toEqual({ ids: ['ntf_5', 'ntf_2'] });
    const flags = () => t.state().notifications.items.map((n) => `${n.id}:${n.read}`);
    expect(flags()).toEqual([
      'ntf_5:true',
      'ntf_4:false',
      'ntf_3:false',
      'ntf_2:true',
      'ntf_1:true',
    ]);
    expect(t.state().notifications.unread).toBe(2);

    await t.account.notifications.markRead('ntf_4');
    expect((await requests()).at(-1).body).toEqual({ ids: ['ntf_4'] });
    expect(t.state().notifications.unread).toBe(1);

    await t.account.notifications.markRead('all');
    expect((await requests()).at(-1).body).toEqual({ all: true });
    expect(t.state().notifications.items.every((n) => n.read)).toBe(true);
    expect(t.state().notifications.unread).toBe(0);
  });

  it('counts by itself when the backend reports no unread number', async () => {
    const t = setup();
    await t.account.notifications.list();
    server.use(
      http.post(`${BASE}/v1/me/notifications/read`, () => new HttpResponse(null, { status: 204 }))
    );
    await t.account.notifications.markRead(['ntf_5', 'ntf_1']);
    expect(t.state().notifications.unread).toBe(2);
    await t.account.notifications.markRead('all');
    expect(t.state().notifications.unread).toBe(0);
  });

  it('reads the unread count for the badge', async () => {
    const t = setup();
    expect(await t.account.notifications.unreadCount()).toBe(3);
    expect(calls()).toEqual(['GET /v1/me/notifications?unreadOnly=true&limit=1']);
    // Only the count is stored: the cached inbox is not replaced by the one-row page.
    expect(t.state().notifications).toMatchObject({ unread: 3, loaded: false, items: [] });

    await t.account.notifications.markRead('all');
    expect(await t.account.notifications.unreadCount({ query: { a: 1 } })).toBe(0);
    expect(calls().at(-1)).toBe('GET /v1/me/notifications?a=1&unreadOnly=true&limit=1');

    answer('get', '/v1/me/notifications', {
      data: [{ id: 'n1', read: false }],
      meta: { total: 4 },
    });
    expect(await t.account.notifications.unreadCount()).toBe(4);
    answer('get', '/v1/me/notifications', { items: [{ id: 'n1', readAt: null }], hasMore: false });
    expect(await t.account.notifications.unreadCount()).toBe(1);
    answer('get', '/v1/me/notifications', { data: [{ id: 'n1' }], meta: { hasMore: true } });
    expect(await rejection(() => t.account.notifications.unreadCount())).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
    expect(t.state().notifications.unread).toBe(1);
  });

  it('keeps the view asked for last, whichever answer arrives last', async () => {
    const t = setup();
    const hold = gate();
    server.use(
      http.get(`${BASE}/v1/me/notifications`, async ({ request }) => {
        const unreadOnly = new URL(request.url).searchParams.get('unreadOnly') === 'true';
        if (unreadOnly) await hold.closed;
        const all = [
          { id: 'n_2', title: 'Two', read: false, createdAt: '2026-12-14T08:00:00Z' },
          { id: 'n_1', title: 'One', read: true, createdAt: '2026-12-13T08:00:00Z' },
        ];
        const data = unreadOnly ? all.slice(0, 1) : all;
        return HttpResponse.json({ data, meta: { hasMore: false, total: data.length, unread: 1 } });
      })
    );
    const older = t.account.notifications.list({ unreadOnly: true });
    await until(() => seen.length === 1);
    await t.account.notifications.list();
    hold.open();
    // The caller of the older read gets its page; the store keeps the view asked for last.
    expect((await older).items.map((n) => n.id)).toEqual(['n_2']);
    expect(t.state().notifications).toMatchObject({ unreadOnly: false, total: 2, unread: 1 });
    expect(t.state().notifications.items.map((n) => n.id)).toEqual(['n_2', 'n_1']);
  });

  it('does not let a count asked for before a read mark bring the badge back', async () => {
    const t = setup();
    await t.account.notifications.list();
    expect(t.state().notifications.unread).toBe(3);
    const hold = gate();
    server.use(
      http.get(`${BASE}/v1/me/notifications`, async () => {
        await hold.closed;
        return HttpResponse.json({ data: [], meta: { hasMore: true, total: 3, unread: 3 } });
      })
    );
    const counting = t.account.notifications.unreadCount();
    await until(() => t.http.inflight('account') === 1);
    await t.account.notifications.markRead('all');
    expect(t.state().notifications.unread).toBe(0);
    hold.open();
    // What the backend counted then is what the caller gets, not what the store keeps.
    expect(await counting).toBe(3);
    expect(t.state().notifications.unread).toBe(0);
    expect(t.state().notifications.items.every((n) => n.read)).toBe(true);
  });

  it('keeps a page and a count apart: the badge poll never drops a page asked for earlier', async () => {
    const t = setup();
    const hold = gate();
    server.use(
      http.get(`${BASE}/v1/me/notifications`, async ({ request }) => {
        const badge = new URL(request.url).searchParams.get('limit') === '1';
        if (!badge) await hold.closed;
        return HttpResponse.json({
          data: [{ id: 'n_1', title: 'One', read: false, createdAt: '2026-12-13T08:00:00Z' }],
          meta: { hasMore: false, total: 1, unread: badge ? 7 : 1 },
        });
      })
    );
    const page = t.account.notifications.list();
    await until(() => seen.length === 1);
    expect(await t.account.notifications.unreadCount()).toBe(7);
    hold.open();
    await page;
    // The page is stored; its own (older) count does not replace the one read later.
    expect(t.state().notifications).toMatchObject({ loaded: true, total: 1, unread: 7 });
    expect(t.state().notifications.items.map((n) => n.id)).toEqual(['n_1']);
  });

  it('registers and unregisters a push token, never in the URL', async () => {
    const t = setup();
    expect(
      await t.account.notifications.registerPush({ token: ' fcm-token-1 ', platform: 'Android' })
    ).toBeUndefined();
    expect((await requests()).at(-1).body).toEqual({ token: 'fcm-token-1', platform: 'android' });
    expect([...t.db.collection('account.pushTokens').keys()]).toEqual(['fcm-token-1']);

    expect(await t.account.notifications.unregisterPush('fcm-token-1')).toBeUndefined();
    const sent = (await requests()).at(-1);
    expect(`${sent.method} ${sent.url}`).toBe('DELETE /v1/me/push-tokens');
    expect(sent.body).toEqual({ token: 'fcm-token-1' });
    expect(sent.headers.authorization).toBe('Bearer acc_test');
    expect(t.db.collection('account.pushTokens').size).toBe(0);
    expect(t.emitted('http:request').at(-1).payload.tag).toBe('account');
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.notifications.list('unread'), ['options:type']);
    await expectInvalid(
      () => t.account.notifications.list({ unreadOnly: 'yes', cursor: {}, limit: 0 }),
      ['unreadOnly:type', 'cursor:type', 'limit:range']
    );
    await expectInvalid(() => t.account.notifications.list({ limit: 101 }), ['limit:range']);
    await expectInvalid(() => t.account.notifications.markRead(), ['ids:type']);
    await expectInvalid(() => t.account.notifications.markRead([]), ['ids:required']);
    await expectInvalid(() => t.account.notifications.markRead(['ntf_1', '']), ['ids:type']);
    await expectInvalid(() => t.account.notifications.registerPush(), ['input:type']);
    await expectInvalid(
      () => t.account.notifications.registerPush({ platform: 'web push' }),
      ['token:required', 'platform:format']
    );
    await expectInvalid(
      () => t.account.notifications.registerPush({ token: 't' }),
      ['platform:required']
    );
    await expectInvalid(() => t.account.notifications.unregisterPush(' '), ['token:required']);
  });
});

// ── sessions ─────────────────────────────────────────────────────────────────────────────────────

describe('sessions', () => {
  it('lists devices, revokes one and revokes the others', async () => {
    const t = setup();
    const list = await t.account.sessions.list();
    expect(list.map((s) => `${s.id}:${s.current}`)).toEqual([
      'ses_current:true',
      'ses_phone:false',
      'ses_tablet:false',
    ]);
    expect(t.state().sessions).toEqual(list);

    expect(await t.account.sessions.revoke('ses_tablet')).toBeUndefined();
    expect(t.state().sessions.map((s) => s.id)).toEqual(['ses_current', 'ses_phone']);
    expect(await rejection(() => t.account.sessions.revoke('ses_tablet'))).toBeInstanceOf(
      NotFoundError
    );

    expect(await t.account.sessions.revokeOthers()).toBeUndefined();
    expect(t.state().sessions.map((s) => s.id)).toEqual(['ses_current']);
    expect(calls()).toEqual([
      'GET /v1/me/sessions',
      'DELETE /v1/me/sessions/ses_tablet',
      'DELETE /v1/me/sessions/ses_tablet',
      'POST /v1/me/sessions/revoke-others',
    ]);
    await expectInvalid(() => t.account.sessions.revoke(''), ['id:required']);
  });

  it('reduces the cached list itself when the backend answers no list', async () => {
    const t = setup();
    await t.account.sessions.revokeOthers();
    expect(t.state().sessions).toEqual([expect.objectContaining({ id: 'ses_current' })]);

    const other = setup();
    await other.account.sessions.list();
    server.use(
      http.post(`${BASE}/v1/me/sessions/revoke-others`, () =>
        HttpResponse.json({ data: { revoked: 2 } })
      )
    );
    await other.account.sessions.revokeOthers();
    expect(other.state().sessions.map((s) => s.id)).toEqual(['ses_current']);
  });
});

// ── MFA ──────────────────────────────────────────────────────────────────────────────────────────

describe('mfa', () => {
  it('enrols an authenticator app without ever storing a secret', async () => {
    const t = setup();
    expect(await t.account.mfa.status()).toEqual({ enabled: false, methods: [] });
    expect(t.state().mfa).toEqual({ enabled: false, methods: [], pending: null });

    const started = await t.account.mfa.enable({ method: 'totp' });
    expect(started).toMatchObject({ challengeId: 'chl_1', secret: 'JBSWY3DPEHPK3PXP' });
    expect(started.qr).toMatch(/^otpauth:\/\/totp\//);
    expect((await requests()).at(-1).body).toEqual({ method: 'totp' });
    expect(t.state().mfa).toEqual({
      enabled: false,
      methods: [],
      pending: { challengeId: 'chl_1', method: 'totp' },
    });

    const confirmed = await t.account.mfa.confirm({ challengeId: started.challengeId, code: OTP });
    expect(Object.keys(confirmed)).toEqual(['recoveryCodes']);
    expect(confirmed.recoveryCodes).toHaveLength(8);
    expect(t.state().mfa).toEqual({ enabled: true, methods: ['totp'], pending: null });

    const codes = await t.account.mfa.recoveryCodes();
    expect(codes).toEqual(confirmed);
    expect((await requests()).at(-1).body).toEqual({ regenerate: false });
    const fresh = await t.account.mfa.recoveryCodes({ regenerate: true });
    expect((await requests()).at(-1).body).toEqual({ regenerate: true });
    expect(fresh.recoveryCodes).not.toEqual(codes.recoveryCodes);

    const everything = JSON.stringify(t.store.getState());
    for (const secret of [
      'JBSWY3DPEHPK3PXP',
      'otpauth',
      ...confirmed.recoveryCodes,
      ...fresh.recoveryCodes,
    ]) {
      expect(everything).not.toContain(secret);
    }

    expect(await t.account.mfa.disable({ code: fresh.recoveryCodes[0] })).toEqual({
      enabled: false,
      methods: [],
    });
    expect(t.state().mfa).toEqual({ enabled: false, methods: [], pending: null });
    expect(calls()).toEqual([
      'GET /v1/me/mfa',
      'POST /v1/me/mfa/enable',
      'POST /v1/me/mfa/confirm',
      'POST /v1/me/mfa/recovery-codes',
      'POST /v1/me/mfa/recovery-codes',
      'POST /v1/me/mfa/disable',
    ]);
  });

  it('works without a prior status call and derives the state from the enrolment', async () => {
    const t = setup();
    const sms = await t.account.mfa.enable({ method: 'sms' });
    expect(sms).not.toHaveProperty('secret');
    expect(t.state().mfa.pending).toEqual({ challengeId: sms.challengeId, method: 'sms' });
    server.use(
      http.post(`${BASE}/v1/me/mfa/confirm`, () =>
        HttpResponse.json({ data: { recoveryCodes: ['aaaa-bbbb'] } })
      )
    );
    expect(await t.account.mfa.confirm({ challengeId: sms.challengeId, code: OTP })).toEqual({
      recoveryCodes: ['aaaa-bbbb'],
    });
    expect(t.state().mfa).toEqual({ enabled: true, methods: ['sms'], pending: null });
    server.use(
      http.post(`${BASE}/v1/me/mfa/disable`, () => new HttpResponse(null, { status: 204 }))
    );
    expect(await t.account.mfa.disable({ code: 654321 })).toEqual({ enabled: false, methods: [] });
    expect(t.state().mfa.enabled).toBe(false);
  });

  it('is on once the backend confirmed, even when the answer carries no recovery codes', async () => {
    const t = setup();
    const { challengeId } = await t.account.mfa.enable({ method: 'sms' });
    server.use(
      http.post(`${BASE}/v1/me/mfa/confirm`, () => new HttpResponse(null, { status: 204 }))
    );
    const error = await rejection(() => t.account.mfa.confirm({ challengeId, code: OTP }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
    // Not stuck on the pending enrolment: the store says what the backend did.
    expect(t.state().mfa).toEqual({ enabled: true, methods: ['sms'], pending: null });
  });

  it('stops waiting for a challenge the backend no longer knows', async () => {
    const clock = { ms: NOW };
    const t = setup({ backend: { now: () => clock.ms } });
    const { challengeId } = await t.account.mfa.enable({ method: 'totp' });
    // A wrong code leaves the challenge alive, and the enrolment pending.
    await rejection(() => t.account.mfa.confirm({ challengeId, code: '000000' }));
    expect(t.state().mfa.pending).toEqual({ challengeId, method: 'totp' });

    clock.ms += 11 * 60 * 1000;
    const expired = await rejection(() => t.account.mfa.confirm({ challengeId, code: OTP }));
    expect(expired).toBeInstanceOf(AuthError);
    expect(expired.reason).toBe('otp_expired');
    expect(t.state().mfa).toEqual({ enabled: false, methods: [], pending: null });

    // The same when the challenge is unknown altogether.
    const again = await t.account.mfa.enable({ method: 'totp' });
    t.db.collection('account.challenges').delete(again.challengeId);
    expect(
      await rejection(() => t.account.mfa.confirm({ challengeId: again.challengeId, code: OTP }))
    ).toBeInstanceOf(NotFoundError);
    expect(t.state().mfa.pending).toBeNull();
  });

  it('keeps an enrolment under way across a status read', async () => {
    const t = setup();
    const { challengeId } = await t.account.mfa.enable({ method: 'totp' });
    expect(await t.account.mfa.status()).toEqual({ enabled: false, methods: [] });
    expect(t.state().mfa.pending).toEqual({ challengeId, method: 'totp' });
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.mfa.enable(), ['input:type']);
    await expectInvalid(() => t.account.mfa.enable({}), ['method:required']);
    await expectInvalid(() => t.account.mfa.enable({ method: 'carrier-pigeon' }), ['method:enum']);
    await expectInvalid(() => t.account.mfa.confirm({}), ['challengeId:required', 'code:required']);
    await expectInvalid(
      () => t.account.mfa.confirm({ challengeId: 'chl_1', code: '1' }),
      ['code:format']
    );
    await expectInvalid(() => t.account.mfa.disable({}), ['code:required']);
    await expectInvalid(() => t.account.mfa.disable({ code: '!!' }), ['code:format']);
    await expectInvalid(
      () => t.account.mfa.recoveryCodes({ regenerate: 'yes' }),
      ['regenerate:type']
    );
    await expectInvalid(() => t.account.mfa.recoveryCodes(true), ['options:type']);
    expect(t.state().mfa).toBeNull();
  });

  it('maps the failures of the backend', async () => {
    const t = setup({ backend: { mfa: { enabled: true, methods: ['totp'] } } });
    expect(await t.account.mfa.status()).toEqual({ enabled: true, methods: ['totp'] });
    expect(await rejection(() => t.account.mfa.enable({ method: 'totp' }))).toBeInstanceOf(
      ConflictError
    );
    const { challengeId } = await t.account.mfa.enable({ method: 'email' });
    const wrong = await rejection(() => t.account.mfa.confirm({ challengeId, code: '000000' }));
    expect(wrong).toBeInstanceOf(AuthError);
    expect(wrong.reason).toBe('otp_invalid');
    expect(
      await rejection(() => t.account.mfa.confirm({ challengeId: 'chl_nope', code: OTP }))
    ).toBeInstanceOf(NotFoundError);
    const refused = await rejection(() => t.account.mfa.disable({ code: 'wrong-code' }));
    expect(refused).toMatchObject({ reason: 'otp_invalid', status: 403 });
    // Still on, the enrolment still pending.
    expect(t.state().mfa).toEqual({
      enabled: true,
      methods: ['totp'],
      pending: { challengeId, method: 'email' },
    });
    answer('get', '/v1/me/mfa', { data: { on: true } });
    expect(await rejection(() => t.account.mfa.status())).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
});

// ── providers ────────────────────────────────────────────────────────────────────────────────────

describe('providers', () => {
  it('lists, links and unlinks, mirroring user.providers', async () => {
    const t = setup({ user: { ...USER, providers: [] } });
    expect(await t.account.providers.list()).toEqual(['google']);
    expect(t.state().user.providers).toEqual(['google']);
    expect(t.store.get('session').user.providers).toEqual(['google']);

    const linked = await t.account.providers.link('Apple', {
      code: 'auth-code',
      redirectUri: 'https://ota.example/callback',
      nonce: 'n-1',
    });
    expect(linked).toEqual(['google', 'apple']);
    const sent = (await requests()).at(-1);
    expect(`${sent.method} ${sent.url}`).toBe('POST /v1/me/providers/apple');
    expect(sent.body).toEqual({
      code: 'auth-code',
      redirectUri: 'https://ota.example/callback',
      nonce: 'n-1',
    });
    expect(t.state().user.providers).toEqual(['google', 'apple']);

    expect(await t.account.providers.unlink('google')).toEqual(['apple']);
    expect(t.state().user.providers).toEqual(['apple']);
    expect(calls().at(-1)).toBe('DELETE /v1/me/providers/google');
    // Documented as a state change only: no account:updated.
    expect(t.emitted('account:updated')).toEqual([]);
  });

  it('lets whichever of the profile and the provider list was asked for last decide', async () => {
    const t = setup();
    // The profile is read first and answered last: its providers are the older ones.
    let release = gated('/v1/me', { ...USER, firstName: 'Late', providers: ['google'] });
    const profile = t.account.me({ fresh: true });
    await until(() => t.http.inflight('account') === 1);
    answer('get', '/v1/me/providers', { data: ['google', 'apple'] });
    await t.account.providers.list();
    release();
    await profile;
    expect(t.state().user).toMatchObject({ firstName: 'Late', providers: ['google', 'apple'] });

    // The other way round: an older provider list does not replace those of a newer profile.
    release = gated('/v1/me/providers', ['google']);
    const listing = t.account.providers.list();
    await until(() => t.http.inflight('account') === 1);
    answer('get', '/v1/me', { data: { ...USER, providers: ['facebook'] } });
    await t.account.me({ fresh: true });
    release();
    expect(await listing).toEqual(['google']);
    expect(t.state().user.providers).toEqual(['facebook']);
  });

  it('derives the list when the backend answers none, and skips the store without a user', async () => {
    const t = setup({ user: null });
    server.use(
      http.post(`${BASE}/v1/me/providers/facebook`, () => new HttpResponse(null, { status: 204 })),
      http.delete(`${BASE}/v1/me/providers/facebook`, () => new HttpResponse(null, { status: 204 }))
    );
    expect(await t.account.providers.link('facebook', { idToken: 'tok' })).toEqual(['facebook']);
    expect(t.state().user).toBeNull();
    await t.account.me();
    expect(await t.account.providers.link('facebook', { idToken: 'tok' })).toEqual([
      'google',
      'facebook',
    ]);
    expect(await t.account.providers.unlink('facebook')).toEqual(['google']);
    expect(t.state().user.providers).toEqual(['google']);
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(
      () => t.account.providers.link('', { idToken: 'x' }),
      ['provider:required']
    );
    await expectInvalid(
      () => t.account.providers.link('my space', { idToken: 'x' }),
      ['provider:format']
    );
    await expectInvalid(() => t.account.providers.link('apple'), ['input:type']);
    await expectInvalid(() => t.account.providers.link('apple', {}), ['code:required']);
    await expectInvalid(
      () => t.account.providers.link('apple', { code: 'abc' }),
      ['redirectUri:required']
    );
    await expectInvalid(
      () => t.account.providers.link('apple', { idToken: 'x', redirectUri: '/callback' }),
      ['redirectUri:url']
    );
    await expectInvalid(() => t.account.providers.unlink(), ['provider:required']);
  });

  it('maps the failures of the backend', async () => {
    const t = setup();
    expect(
      await rejection(() => t.account.providers.link('google', { idToken: 'x' }))
    ).toBeInstanceOf(ConflictError);
    const refused = await rejection(() =>
      t.account.providers.link('apple', { idToken: 'invalid' })
    );
    expect(refused).toBeInstanceOf(AuthError);
    expect(refused.reason).toBe('invalid_credentials');
    expect(
      await rejection(() => t.account.providers.link('myspace', { idToken: 'x' }))
    ).toBeInstanceOf(UnprocessableError);
    expect(await rejection(() => t.account.providers.unlink('apple'))).toBeInstanceOf(
      NotFoundError
    );
    expect(t.state().user.providers).toEqual(['google']);
  });
});

// ── consents ─────────────────────────────────────────────────────────────────────────────────────

describe('consents', () => {
  it('reads the consent records into the store', async () => {
    const t = setup();
    const consents = await t.account.consents.get();
    expect(consents.map((c) => `${c.type}:${c.granted}`)).toEqual([
      'terms:true',
      'marketing:false',
      'analytics:true',
      'personalization:true',
    ]);
    expect(t.state().consents).toEqual(consents);
    // Reading never changes the telemetry consent.
    expect(t.ctx.telemetry.consent).toBe(true);
  });

  it('records decisions and hands the analytics one to telemetry', async () => {
    const t = setup();
    expect(t.ctx.telemetry.consent).toBe(true);
    const consents = await t.account.consents.set({
      analytics: false,
      marketing: true,
      terms: 2027,
    });
    expect((await requests()).at(-1)).toMatchObject({
      method: 'PUT',
      url: '/v1/me/consents',
      body: { marketing: true, analytics: false, terms: '2027' },
    });
    const byType = Object.fromEntries(consents.map((c) => [c.type, c]));
    expect(byType.analytics).toEqual({
      type: 'analytics',
      granted: false,
      version: '2026-01',
      at: '2026-12-14T10:00:00Z',
    });
    expect(byType.terms).toMatchObject({ granted: true, version: '2027' });
    expect(t.state().consents).toEqual(consents);
    expect(t.ctx.telemetry.consent).toBe(false);
    expect(t.ctx.telemetry.track('anything')).toBe(false);

    // A decision that does not concern analytics leaves telemetry alone.
    await t.account.consents.set({ personalization: false });
    expect(t.ctx.telemetry.consent).toBe(false);
    await t.account.consents.set({ analytics: true });
    expect(t.ctx.telemetry.consent).toBe(true);
    expect(t.emitted('account:updated')).toEqual([]);
  });

  it('accepts a map of consents and applies what the backend recorded', async () => {
    const t = setup();
    answer('put', '/v1/me/consents', {
      data: { analytics: { granted: false, version: '3' }, marketing: true },
    });
    const consents = await t.account.consents.set({ analytics: true });
    expect(consents).toEqual([
      { type: 'analytics', granted: false, version: '3' },
      { type: 'marketing', granted: true },
    ]);
    expect(t.ctx.telemetry.consent).toBe(false);
  });

  it('validates before any request, leaving telemetry alone', async () => {
    const t = setup();
    await expectInvalid(() => t.account.consents.set(), ['input:type']);
    await expectInvalid(() => t.account.consents.set({}), ['input:required']);
    await expectInvalid(() => t.account.consents.set({ cookies: true }), ['input:required']);
    await expectInvalid(
      () => t.account.consents.set({ analytics: 'no', marketing: 0, terms: ' ' }),
      ['marketing:type', 'analytics:type', 'terms:required']
    );
    expect(t.ctx.telemetry.consent).toBe(true);
  });

  it('stops telemetry at once on a withdrawal, whatever becomes of the request', async () => {
    const t = setup();
    const failing = { headers: { 'X-Mock-Scenario': 'server-error' } };
    let during;
    const watch = () => {
      during = t.ctx.telemetry.consent;
    };
    server.events.on('request:start', watch);
    const error = await rejection(() => t.account.consents.set({ analytics: false }, failing));
    server.events.removeListener('request:start', watch);
    expect(error).toBeInstanceOf(ApiError);
    // Already off when the request left, and off for good although the backend failed.
    expect(during).toBe(false);
    expect(t.ctx.telemetry.consent).toBe(false);
    expect(t.ctx.telemetry.track('anything')).toBe(false);
    expect(t.state().consents).toBeNull();

    // A grant counts once the backend recorded it, not before.
    expect(
      await rejection(() => t.account.consents.set({ analytics: true }, failing))
    ).toBeInstanceOf(ApiError);
    expect(t.ctx.telemetry.consent).toBe(false);
    await t.account.consents.set({ analytics: true });
    expect(t.ctx.telemetry.consent).toBe(true);
  });

  it('does not let a grant that comes back late undo a withdrawal made meanwhile', async () => {
    const t = setup({ backend: { consents: [{ type: 'analytics', granted: false }] } });
    t.ctx.telemetry.setConsent(false);
    const hold = gate();
    server.use(
      http.put(`${BASE}/v1/me/consents`, async ({ request }) => {
        const body = await request.json();
        if (body.analytics === true) await hold.closed;
        return HttpResponse.json({ data: [{ type: 'analytics', granted: body.analytics }] });
      })
    );
    const granting = t.account.consents.set({ analytics: true });
    await until(() => seen.length === 1);
    await t.account.consents.set({ analytics: false });
    hold.open();
    // The caller of the grant gets what the backend recorded for it then.
    expect(await granting).toEqual([{ type: 'analytics', granted: true }]);
    expect(t.ctx.telemetry.consent).toBe(false);
    expect(t.state().consents).toEqual([{ type: 'analytics', granted: false }]);
  });
});

// ── data export / deletion ───────────────────────────────────────────────────────────────────────

describe('exportData / exportStatus', () => {
  it('requests an export and follows it until the download link', async () => {
    const t = setup();
    const request = await t.account.exportData();
    expect(request).toEqual({ requestId: 'exp_1', eta: '2026-12-14T10:15:00Z', status: 'queued' });
    expect(await t.account.exportStatus(request.requestId)).toEqual({
      status: 'processing',
      eta: '2026-12-14T10:15:00Z',
    });
    expect(await t.account.exportStatus(request.requestId)).toEqual({
      status: 'ready',
      url: 'https://downloads.ota.com/exports/exp_1.zip',
      expiresAt: '2026-12-15T10:15:00Z',
    });
    expect(calls()).toEqual([
      'POST /v1/me/export',
      'GET /v1/me/export/exp_1',
      'GET /v1/me/export/exp_1',
    ]);
    // Nothing of it is kept in the store.
    expect(t.state()).toEqual({ ...INITIAL, user: USER });
  });

  it('validates the id and maps the failures of the backend', async () => {
    const t = setup();
    await expectInvalid(() => t.account.exportStatus(), ['requestId:required']);
    expect(await rejection(() => t.account.exportStatus('exp_nope'))).toBeInstanceOf(NotFoundError);
    expect(await t.account.exportStatus('exp/1 2').catch((e) => e)).toBeInstanceOf(NotFoundError);
    expect(calls().at(-1)).toBe('GET /v1/me/export/exp%2F1%202');
    answer('post', '/v1/me/export', { data: { id: 42 } }, 202);
    expect(await t.account.exportData()).toEqual({ requestId: '42', eta: null });
    answer('post', '/v1/me/export', { data: {} }, 202);
    expect(await rejection(() => t.account.exportData())).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
    answer('get', '/v1/me/export/exp_1', { data: { url: 'x' } });
    expect(await rejection(() => t.account.exportStatus('exp_1'))).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
});

describe('delete', () => {
  /** `POST /v1/auth/logout` belongs to the auth routes: answered inline. */
  function logoutRoute() {
    server.use(http.post(`${BASE}/v1/auth/logout`, () => new HttpResponse(null, { status: 204 })));
  }

  it('deletes the account, then signs out through auth.logout()', async () => {
    logoutRoute();
    const t = setup();
    await t.account.addresses.list();
    await t.account.preferences.get();
    expect(
      await t.account.delete({ password: PASSWORD, reason: '  Moving abroad ' })
    ).toBeUndefined();

    const sent = await requests();
    expect(calls().slice(-2)).toEqual(['POST /v1/me/delete', 'POST /v1/auth/logout']);
    expect(sent.at(-2).body).toEqual({ password: PASSWORD, reason: 'Moving abroad' });
    expect(sent.at(-1).headers.authorization).toBe('Bearer acc_test');
    expect(t.db.collection('account.meta').get('deleted')).toBe(true);

    expect(t.auth.isAuthenticated()).toBe(false);
    expect(t.auth.getUser()).toBeNull();
    expect(t.store.get('session')).toMatchObject({ status: 'anonymous', user: null });
    expect(t.state()).toEqual(INITIAL);
    expect(t.emitted('auth:logout').map((e) => e.payload.reason)).toEqual(['logout']);
    // Signed out for good: the account functions are gated again.
    expect(await rejection(() => t.account.me())).toBeInstanceOf(AuthError);
  });

  it('accepts a one-time challenge instead of the password', async () => {
    logoutRoute();
    const t = setup();
    await t.account.delete({ otpChallenge: { challengeId: 'chl_9', code: ' 123456 ' } });
    expect((await requests()).at(-2).body).toEqual({
      otpChallenge: { challengeId: 'chl_9', code: OTP },
    });
    expect(t.auth.isAuthenticated()).toBe(false);

    const other = setup();
    await other.account.delete({ otpChallenge: 'chl_verified' });
    expect((await requests()).at(-2).body).toEqual({ otpChallenge: 'chl_verified' });
  });

  it('stays signed in when the backend refuses', async () => {
    const t = setup();
    const wrong = await rejection(() => t.account.delete({ password: 'not-it' }));
    expect(wrong).toBeInstanceOf(AuthError);
    expect(wrong.reason).toBe('invalid_credentials');
    const missing = await rejection(() => t.account.delete());
    expect(missing).toBeInstanceOf(UnprocessableError);
    expect(t.auth.isAuthenticated()).toBe(true);
    expect(t.state().user).toEqual(USER);
    expect(t.emitted('auth:logout')).toEqual([]);
    expect(calls()).toEqual(['POST /v1/me/delete', 'POST /v1/me/delete']);
  });

  it('leaves the session of somebody who signed in meanwhile alone', async () => {
    const t = setup();
    const hold = gate();
    server.use(
      http.post(`${BASE}/v1/me/delete`, async () => {
        await hold.closed;
        return new HttpResponse(null, { status: 204 });
      })
    );
    // Not abortable through the tag of the module, so it outlives the change of user.
    const deleting = t.account.delete({ password: PASSWORD }, { tag: 'elsewhere' });
    await until(() => t.http.inflight('elsewhere') === 1);
    t.authenticateAs(OTHER);
    hold.open();
    await deleting;
    expect(t.auth.isAuthenticated()).toBe(true);
    expect(t.auth.getUser().id).toBe('usr_2');
    expect(t.emitted('auth:logout')).toEqual([]);
    expect(calls()).toEqual(['POST /v1/me/delete']);
    expect(t.state()).toEqual({ ...INITIAL, user: OTHER });
  });

  it('validates before any request', async () => {
    const t = setup();
    await expectInvalid(() => t.account.delete('now'), ['input:type']);
    await expectInvalid(
      () => t.account.delete({ password: '', otpChallenge: true, reason: 7 }),
      ['password:required', 'otpChallenge:type', 'reason:type']
    );
    await expectInvalid(
      () => t.account.delete({ otpChallenge: { code: '!' }, reason: 'x'.repeat(501) }),
      ['otpChallenge.challengeId:required', 'otpChallenge.code:format', 'reason:maxLength']
    );
    expect(t.auth.isAuthenticated()).toBe(true);
  });
});

// ── session changes ──────────────────────────────────────────────────────────────────────────────

describe('session changes', () => {
  it('drops the data of the previous user and aborts what is in flight', async () => {
    const t = setup();
    await t.account.addresses.list();
    await t.account.preferences.get();
    await t.account.mfa.status();
    const release = gated('/v1/me/sessions', [{ id: 'ses_old', current: true }]);
    const inflight = rejection(() => t.account.sessions.list());
    await until(() => t.http.inflight('account') === 1);

    t.authenticateAs(OTHER);
    release();
    expect(await inflight).toBeInstanceOf(AbortError);
    expect(t.state()).toEqual({ ...INITIAL, user: OTHER });
    expect(t.http.inflight('account')).toBe(0);
  });

  it('keeps everything when the same user signs in again', async () => {
    const t = setup();
    const addresses = await t.account.addresses.list();
    t.authenticateAs(USER, { accessToken: 'acc_rotated' });
    expect(t.state().addresses).toEqual(addresses);
    expect(t.state().user).toEqual(USER);
  });

  it('never stores an answer that arrives for a previous user', async () => {
    const t = setup();
    // Not abortable through the tag of the module: only the generation check protects the store.
    const release = gated('/v1/me/consents', [{ type: 'terms', granted: true }]);
    const slow = t.account.consents.get({ tag: 'elsewhere' });
    await until(() => t.http.inflight('elsewhere') === 1);
    t.authenticateAs(OTHER);
    release();
    expect(await slow).toEqual([{ type: 'terms', granted: true }]);
    expect(t.state().consents).toBeNull();
    expect(t.state().user).toEqual(OTHER);
  });

  it('never answers the next user with a request of the previous one', async () => {
    const t = setup();
    const hold = gate();
    const tokens = [];
    server.use(
      http.get(`${BASE}/v1/me/addresses`, async ({ request }) => {
        const token = request.headers.get('authorization');
        tokens.push(token);
        if (token === 'Bearer acc_test') await hold.closed;
        const id = token === 'Bearer acc_test' ? 'adr_previous' : 'adr_next';
        return HttpResponse.json({ data: [{ ...ADDRESS, id }] });
      })
    );
    // Not abortable through the tag of the module: still in flight when the next user signs in.
    const previous = t.account.addresses.list({ tag: 'elsewhere' });
    await until(() => tokens.length === 1);
    t.authenticateAs(OTHER, { accessToken: 'acc_other' });
    // The identical GET of the next user is a request of its own, with its own credentials.
    const next = await t.account.addresses.list({ dedupe: true });
    expect(next.map((a) => a.id)).toEqual(['adr_next']);
    expect(tokens).toEqual(['Bearer acc_test', 'Bearer acc_other']);
    hold.open();
    expect((await previous).map((a) => a.id)).toEqual(['adr_previous']);
    expect(t.state().addresses.map((a) => a.id)).toEqual(['adr_next']);
  });

  it('never lets an answer into the HTTP cache, whatever the caller asks', async () => {
    const t = setup();
    const cached = () => t.storage.keys().filter((k) => k.startsWith('cache:'));
    const opts = { cache: { ttlMs: 60000 } };
    await t.account.me({ fresh: true }, opts);
    await t.account.addresses.list(opts);
    await t.account.preferences.get({}, opts);
    await t.account.notifications.list({}, opts);
    await t.account.exportStatus((await t.account.exportData(opts)).requestId, opts);
    expect(cached()).toEqual([]);
    // Each read went to the backend again.
    await t.account.addresses.list(opts);
    expect(calls().filter((c) => c === 'GET /v1/me/addresses')).toHaveLength(2);
    // The control: the same option does cache a request made past the module.
    await t.http.get('/v1/me/addresses', opts);
    expect(cached()).toHaveLength(1);
  });

  it('empties the slice when the session ends', async () => {
    const t = setup();
    await t.account.addresses.list();
    t.auth.clearTokens();
    expect(t.state()).toEqual(INITIAL);

    const expired = setup();
    await expired.account.consents.get();
    server.use(
      // The refresh route belongs to the auth backend: answered inline, wherever it is mounted.
      http.post(/\/auth\/refresh$/, () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Gone', status: 401, code: 'SESSION_EXPIRED' },
          { status: 401, headers: { 'Content-Type': 'application/problem+json' } }
        )
      )
    );
    await expired.auth.refresh().catch(() => {});
    expect(expired.emitted('auth:expired')).toHaveLength(1);
    expect(expired.state()).toEqual(INITIAL);
  });

  it('keeps session.user on the latest profile across a token refresh', async () => {
    const t = setup();
    const updated = await t.account.update({ firstName: 'Rohan K' });
    expect(t.store.get('session').user).toEqual(updated);

    // The refresh route belongs to the auth backend: answered inline, wherever it is mounted.
    server.use(http.post(/\/auth\/refresh$/, () => HttpResponse.json({ accessToken: 'acc_2' })));
    await t.auth.refresh();
    expect(t.auth.getAccessToken()).toBe('acc_2');
    // `auth` only knows the user of the login; the module puts the updated one back.
    expect(t.auth.getUser().firstName).toBe('Rohan');
    expect(t.store.get('session').user).toEqual(updated);
    expect(t.state().user).toEqual(updated);

    // A refresh that does carry a user is the backend's word: both copies take it.
    const fromServer = { ...USER, firstName: 'Server' };
    server.use(
      http.post(/\/auth\/refresh$/, () =>
        HttpResponse.json({ accessToken: 'acc_3', user: fromServer })
      )
    );
    await t.auth.refresh();
    expect(t.store.get('session').user).toEqual(fromServer);
    expect(t.state().user).toEqual(fromServer);
    expect(await t.account.me()).toEqual(fromServer);
  });

  it('signs a visitor in later: the slice follows', async () => {
    const t = setup({ authenticated: false });
    expect(t.state()).toEqual(INITIAL);
    t.authenticateAs(USER);
    expect(t.state()).toEqual({ ...INITIAL, user: USER });
    expect(await t.account.me()).toEqual(USER);
    expect(calls()).toEqual([]);
  });
});

// ── answers out of order ─────────────────────────────────────────────────────────────────────────

describe('answers out of order', () => {
  /**
   * A backend that serves the requests in the order they were sent (as one customer's requests
   * are) but hands each answer out only when the test says so, in any order.
   * @param {import('msw').HttpHandler[]} handlers
   */
  function heldBackend(handlers) {
    let queue = Promise.resolve();
    const held = [];
    const fetch = (input, init) => {
      const request = new Request(input, init);
      const served = (queue = queue.then(() => getResponse(handlers, request)));
      // Whoever is handed the answer handles a failure; the queue itself must not stop on one.
      queue = served.catch(() => undefined);
      return new Promise((resolve, reject) => {
        held.push(() => served.then(resolve, reject));
      });
    };
    return { fetch, held };
  }

  /** A small seeded generator, so that every run walks the same interleavings. */
  function seeded(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
  }

  const turn = () => new Promise((resolve) => setImmediate(resolve));
  async function settled(condition) {
    for (let i = 0; i < 2000 && !condition(); i++) await turn();
    expect(condition()).toBe(true);
  }

  it('leaves the slice as the backend is, whichever way the answers cross', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const random = seeded(seed * 104729);
      const pick = (list) => list[Math.floor(random() * list.length)];
      const db = createMockDb({ now: () => NOW });
      const backend = heldBackend(createHandlers({ db, now: () => NOW }));
      const t = createTestContext({ now: NOW, fetch: backend.fetch });
      t.authenticateAs(USER);
      const account = createAccountModule(t.ctx);
      const trace = [];
      let running = 0;
      /** Start a call and wait until its request is with the backend. */
      const start = async (label, call) => {
        const before = backend.held.length;
        running += 1;
        trace.push(`> ${label}`);
        const done = () => {
          running -= 1;
          trace.push(`< ${label}`);
        };
        call().then(done, done);
        await settled(() => backend.held.length === before + 1);
      };
      /** Hand out one of the answers held back, and wait until its call is through. */
      const release = async () => {
        const before = running;
        backend.held.splice(Math.floor(random() * backend.held.length), 1)[0]();
        await settled(() => running === before - 1);
      };

      for (const read of [
        () => account.addresses.list(),
        () => account.notifications.list(),
        () => account.preferences.get(),
      ]) {
        await start('load', read);
        await release();
      }
      for (let step = 0; step < 26; step++) {
        if (backend.held.length > 0 && random() < 0.45) {
          await release();
          continue;
        }
        const r = random();
        if (r < 0.12) await start('addresses.list', () => account.addresses.list());
        else if (r < 0.26) {
          await start('addresses.create', () =>
            account.addresses.create({ ...ADDRESS, city: `C${step}` })
          );
        } else if (r < 0.42) {
          const id = pick(['adr_home', 'adr_office', 'adr_1', 'adr_2']);
          await start(`addresses.update ${id}`, () =>
            account.addresses.update(id, { city: `U${step}` })
          );
        } else if (r < 0.54) {
          // The default only ever moves between two addresses that are never removed: which one
          // the backend promotes after removing the default is its own business.
          const id = pick(['adr_home', 'adr_office']);
          await start(`addresses.setDefault ${id}`, () => account.addresses.setDefault(id));
        } else if (r < 0.62) {
          const id = pick(['adr_1', 'adr_2', 'adr_3']);
          await start(`addresses.remove ${id}`, () => account.addresses.remove(id));
        } else if (r < 0.7) {
          const unreadOnly = random() < 0.5;
          await start(`notifications.list ${unreadOnly}`, () =>
            account.notifications.list(unreadOnly ? { unreadOnly } : {})
          );
        } else if (r < 0.76) {
          await start('notifications.unreadCount', () => account.notifications.unreadCount());
        } else if (r < 0.84) {
          const ids = random() < 0.25 ? 'all' : [pick(['ntf_5', 'ntf_4', 'ntf_3'])];
          await start(`notifications.markRead ${ids}`, () => account.notifications.markRead(ids));
        } else if (r < 0.93) {
          const patch = pick([
            { currency: pick(['USD', 'EUR', 'GBP']) },
            { seatPref: pick(['aisle', 'window']) },
            { currency: pick(['AUD', 'CAD']), homeAirport: pick(['BOM', 'BLR']) },
          ]);
          await start(`preferences.set ${JSON.stringify(patch)}`, () =>
            account.preferences.set(patch)
          );
        } else if (r < 0.97) {
          const patch = pick([
            { firstName: pick(['A', 'B', 'C']) },
            { lastName: pick(['X', 'Y']) },
          ]);
          await start(`update ${JSON.stringify(patch)}`, () => account.update(patch));
        } else {
          await start('preferences.get', () => account.preferences.get({ fresh: true }));
        }
      }
      while (backend.held.length > 0) await release();
      await settled(() => running === 0);

      const state = t.store.get('account');
      const where = `seed ${seed}:\n${trace.join('\n')}`;
      const byId = (rows) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
      const inbox = db.collection('account.notifications');
      const customer = db.collection('account.users').get('me');
      // (The order of the addresses is that of the answers: the backend's own shows on a list.)
      expect(byId(state.addresses), where).toEqual(
        byId([...db.collection('account.addresses').values()])
      );
      expect(state.preferences, where).toEqual(db.collection('account.preferences').get('me'));
      expect(t.store.get('prefs').currency ?? 'INR', where).toBe(state.preferences.currency);
      expect(state.user, where).toMatchObject({
        firstName: customer.firstName,
        lastName: customer.lastName,
      });
      expect(state.notifications.unread, where).toBe(
        [...inbox.values()].filter((n) => !n.read).length
      );
      for (const n of state.notifications.items) expect(n.read, where).toBe(inbox.get(n.id).read);
      account.destroy();
      t.destroy();
    }
  });

  it('keeps the default flag and the record of the call made last', async () => {
    const t = setup();
    await t.account.addresses.list();
    const hold = gate();
    server.use(
      http.post(`${BASE}/v1/me/addresses/adr_office/default`, async () => {
        await hold.closed;
        return HttpResponse.json({ data: { ...ADDRESS, id: 'adr_office', isDefault: true } });
      })
    );
    const first = t.account.addresses.setDefault('adr_office');
    await until(() => seen.length === 2);
    await t.account.addresses.setDefault('adr_home');
    hold.open();
    // The caller of the first call gets the answer as it was; the slice keeps the later choice.
    expect((await first).isDefault).toBe(true);
    expect(t.state().addresses.map((a) => `${a.id}:${a.isDefault}`)).toEqual([
      'adr_home:true',
      'adr_office:false',
    ]);

    // An update that comes back after the removal of its address does not bring it back.
    const created = await t.account.addresses.create(ADDRESS);
    const held = gate();
    server.use(
      http.patch(`${BASE}/v1/me/addresses/${created.id}`, async () => {
        await held.closed;
        return HttpResponse.json({ data: { ...created, city: 'Late' } });
      })
    );
    const updating = t.account.addresses.update(created.id, { city: 'Late' });
    await until(() => calls().at(-1) === `PATCH /v1/me/addresses/${created.id}`);
    await t.account.addresses.remove(created.id);
    held.open();
    expect((await updating).city).toBe('Late');
    expect(t.state().addresses.map((a) => a.id)).toEqual(['adr_home', 'adr_office']);
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('destroy', () => {
  it('removes its listeners, leaves no timer and refuses further work', async () => {
    vi.useFakeTimers(FAKE);
    const before = createTestContext({ now: NOW });
    open.push(before);
    const baseline = before.events.listenerCount('auth:login');

    const t = setup({ inProcess: true });
    expect(t.events.listenerCount('auth:login')).toBe(baseline + 1);
    expect(t.events.listenerCount('auth:refreshed')).toBe(
      before.events.listenerCount('auth:refreshed') + 1
    );
    const addresses = await t.account.addresses.list();
    await t.account.notifications.unreadCount();
    await t.account.consents.set({ marketing: true });
    // The module itself never arms a timer: its requests are settled, nothing is pending.
    expect(vi.getTimerCount()).toBe(0);

    t.account.destroy();
    t.account.destroy();
    for (const event of ['auth:login', 'auth:logout', 'auth:expired', 'auth:refreshed']) {
      expect(t.events.listenerCount(event)).toBe(before.events.listenerCount(event));
    }
    expect(await rejection(() => t.account.me())).toBeInstanceOf(AbortError);
    expect(await rejection(() => t.account.addresses.list())).toBeInstanceOf(AbortError);
    expect(await rejection(() => t.account.preferences.set({ currency: 'USD' }))).toBeInstanceOf(
      AbortError
    );
    expect(
      await rejection(() => t.account.requestPasswordReset({ identifier: 'a@b.example' }))
    ).toMatchObject({ reason: 'destroyed' });
    // Another user signs in: `auth` itself writes `account.user`, but the module no longer
    // listens, so the lists of the previous user are not dropped by it any more.
    t.authenticateAs(OTHER);
    expect(t.state().user).toEqual(OTHER);
    expect(t.state().addresses).toEqual(addresses);
    expect(t.state().notifications.unread).toBe(3);
    expect(calls()).toHaveLength(3);

    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts what is in flight and keeps late answers out of the store', async () => {
    const t = setup({ authenticated: false });
    t.authenticateAs(USER);
    const release = gated('/v1/me/addresses', [{ ...ADDRESS, id: 'adr_late' }]);
    let releaseReset;
    const resetGate = new Promise((resolve) => {
      releaseReset = resolve;
    });
    server.use(
      http.post(`${BASE}/v1/auth/password/forgot`, async () => {
        await resetGate;
        return new HttpResponse(null, { status: 204 });
      })
    );
    const list = rejection(() => t.account.addresses.list());
    const reset = rejection(() => t.account.requestPasswordReset({ identifier: 'a@b.example' }));
    await until(() => t.http.inflight('account') === 1 && t.http.inflight('account.public') === 1);
    t.account.destroy();
    release();
    releaseReset();
    expect(await list).toBeInstanceOf(AbortError);
    expect(await reset).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.state().addresses).toBeNull();
  });

  it('can always be called, whatever the session', () => {
    const t = setup({ authenticated: false });
    expect(() => t.account.destroy()).not.toThrow();
    expect(t.emitted('auth:required')).toEqual([]);
  });
});
