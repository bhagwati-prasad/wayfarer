// Tests for src/mock/handlers/account.js: every route of the in-memory account backend answers with
// the shapes of src/types.js ({ data, meta? } envelopes or 204 on success, RFC 9457 problem
// documents on failure), the account is stateful and shared through options.db, the fixtures are
// consistent with the SDK's own validation rules, and the documented error scenarios can be
// selected. Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in
// between).
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/account.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { isEmail, isGstin, isPhone, isPostalCode } from '../../src/utils/validation.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const MINUTE_MS = 60 * 1000;
const FIXTURES = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../src/mock/fixtures/account'
);
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const PASSWORD = 'Passw0rd!';
const OTP = '123456';
const GSTIN = '07AAACW1234K1ZF';

const ADDRESS = Object.freeze({
  line1: '221B MG Road',
  city: 'Bengaluru',
  state: 'KA',
  postalCode: '560001',
  countryCode: 'IN',
});

/**
 * One request against the mock backend.
 * @param {string} method @param {string} path
 * @param {{ body?: unknown, headers?: Record<string, string>, auth?: boolean, base?: string }} [options]
 */
async function call(method, path, options = {}) {
  const { body, headers = {}, auth = true, base = BASE } = options;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(auth ? { Authorization: 'Bearer acc_test' } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

// ── shape checks ─────────────────────────────────────────────────────────────────────────────────

function expectUser(user) {
  expect(typeof user.id).toBe('string');
  expect(isEmail(user.email)).toBe(true);
  expect(isPhone(user.phone)).toBe(true);
  expect(typeof user.verified.email).toBe('boolean');
  expect(typeof user.verified.phone).toBe('boolean');
  expect(Array.isArray(user.providers)).toBe(true);
  for (const p of user.providers) expect(typeof p).toBe('string');
  expect(user.createdAt).toMatch(ISO);
}

function expectPreferences(prefs) {
  expect(typeof prefs.locale).toBe('string');
  expect(prefs.currency).toMatch(/^[A-Z]{3}$/);
  for (const channel of ['email', 'sms', 'push', 'marketing']) {
    expect(typeof prefs.notifications[channel]).toBe('boolean');
  }
}

function expectAddress(address) {
  expect(typeof address.id).toBe('string');
  expect(typeof address.line1).toBe('string');
  expect(typeof address.city).toBe('string');
  expect(address.countryCode).toMatch(/^[A-Z]{2}$/);
  expect(isPostalCode(address.postalCode, address.countryCode)).toBe(true);
  expect(typeof address.isDefault).toBe('boolean');
}

function expectBillingProfile(profile) {
  expect(typeof profile.id).toBe('string');
  expect(isGstin(profile.gst)).toBe(true);
  expect(typeof profile.company).toBe('string');
  expect(typeof profile.address.line1).toBe('string');
  expect(profile.address.countryCode).toMatch(/^[A-Z]{2}$/);
}

function expectNotification(n) {
  expect(typeof n.id).toBe('string');
  expect(typeof n.type).toBe('string');
  expect(typeof n.title).toBe('string');
  expect(typeof n.read).toBe('boolean');
  expect(n.createdAt).toMatch(ISO);
}

function expectSession(s) {
  expect(typeof s.id).toBe('string');
  expect(typeof s.device).toBe('string');
  expect(typeof s.ip).toBe('string');
  expect(s.lastSeen).toMatch(ISO);
  expect(typeof s.current).toBe('boolean');
}

function expectConsent(c) {
  expect(['terms', 'marketing', 'analytics', 'personalization']).toContain(c.type);
  expect(typeof c.granted).toBe('boolean');
  expect(typeof c.version).toBe('string');
  expect(c.at).toMatch(ISO);
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  expect(res.json).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    status,
    code,
  });
  expect(typeof res.json.title).toBe('string');
  expect(typeof res.json.detail).toBe('string');
  expect(typeof res.json.requestId).toBe('string');
  expect(res.headers.get('x-request-id')).toBe(res.json.requestId);
}

const pointers = (res) =>
  res.json.errors.map((e) => `${e.source.pointer ?? e.source.parameter}:${e.code}`);

/** The backend of one test: its db, its clock and its handlers behind the MSW server. */
let db;
let clock;

function mount(options = {}) {
  clock = { ms: NOW };
  db = createMockDb({ now: () => clock.ms });
  server.use(...createHandlers({ db, now: () => clock.ms, ...options }));
}

beforeEach(() => mount());

// ── registration ─────────────────────────────────────────────────────────────────────────────────

describe('route table', () => {
  it('registers one handler per distinct account.* route, and nothing else', () => {
    const table = createEndpoints().all();
    const wanted = new Set(
      Object.keys(table)
        .filter((key) => key.startsWith('account.'))
        .map((key) => `${table[key].method} ${BASE}${table[key].path.replace(/\{(\w+)\}/g, ':$1')}`)
    );
    const got = createHandlers().map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(got).size).toBe(got.length);
    expect(new Set(got)).toEqual(wanted);
    expect(handlers.map((h) => `${h.info.method} ${h.info.path}`).sort()).toEqual([...got].sort());
  });

  it('follows baseUrl and endpoint overrides', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://mock.example.test/',
        endpoints: {
          'account.me': '/api/profile',
          'account.sessions.revoke': { method: 'POST', path: '/api/devices/{id}/revoke' },
          'account.notifications.unreadCount': '/api/inbox/count',
        },
      })
    );
    const me = await call('GET', '/api/profile', { base: 'https://mock.example.test' });
    expect(me.status).toBe(200);
    expectUser(me.json.data);
    const revoke = await call('POST', '/api/devices/ses_phone/revoke', {
      base: 'https://mock.example.test',
    });
    expect(revoke.status).toBe(204);
    // Two keys that no longer share a route get a handler each.
    const count = await call('GET', '/api/inbox/count?unreadOnly=true&limit=1', {
      base: 'https://mock.example.test',
    });
    expect(count.json.meta.unread).toBe(3);
    const list = await call('GET', '/v1/me/notifications', { base: 'https://mock.example.test' });
    expect(list.json.data).toHaveLength(5);
  });
});

describe('fixtures', () => {
  it('match the shapes the SDK documents and its own validation rules', () => {
    expectUser(fixture('user.json'));
    expectPreferences(fixture('preferences.json'));
    const addresses = fixture('addresses.json');
    addresses.forEach(expectAddress);
    expect(addresses.filter((a) => a.isDefault)).toHaveLength(1);
    fixture('billing-profiles.json').forEach(expectBillingProfile);
    const inbox = fixture('notifications.json');
    inbox.forEach(expectNotification);
    expect(inbox.map((n) => n.createdAt)).toEqual(
      [...inbox.map((n) => n.createdAt)].sort().reverse()
    );
    const sessions = fixture('sessions.json');
    sessions.forEach(expectSession);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    fixture('consents.json').forEach(expectConsent);
  });
});

// ── access ───────────────────────────────────────────────────────────────────────────────────────

describe('authentication', () => {
  it('answers 401 on every /v1/me route without credentials', async () => {
    const table = createEndpoints().all();
    const keys = Object.keys(table).filter(
      (key) => key.startsWith('account.') && table[key].path.startsWith('/v1/me')
    );
    expect(keys.length).toBeGreaterThan(30);
    for (const key of keys) {
      const path = table[key].path.replace('{id}', 'x').replace('{p}', 'google');
      const res = await call(table[key].method, path, { auth: false, body: undefined });
      expectProblem(res, 401, 'UNAUTHENTICATED');
      expect(res.json.reason).toBe('unauthenticated');
    }
  });

  it('lets anonymous callers through with requireAuth: false, and always on the reset routes', async () => {
    const forgot = await call('POST', '/v1/auth/password/forgot', {
      auth: false,
      body: { identifier: 'nobody@example.com' },
    });
    expect(forgot.status).toBe(202);
    mount({ requireAuth: false });
    const me = await call('GET', '/v1/me', { auth: false });
    expect(me.status).toBe(200);
  });
});

// ── profile ──────────────────────────────────────────────────────────────────────────────────────

describe('profile', () => {
  it('reads and patches the user, statefully', async () => {
    const me = await call('GET', '/v1/me');
    expect(me.status).toBe(200);
    expectUser(me.json.data);
    expect(me.json.data).toEqual(fixture('user.json'));

    const patched = await call('PATCH', '/v1/me', {
      body: { firstName: 'Rohan K', dob: null, nationality: 'in', id: 'usr_hacked', tier: 'gold' },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.data).toMatchObject({
      id: 'usr_1',
      firstName: 'Rohan K',
      nationality: 'IN',
      tier: 'silver',
    });
    expect(patched.json.data).not.toHaveProperty('dob');
    const again = await call('GET', '/v1/me');
    expect(again.json.data).toEqual(patched.json.data);
  });

  it('refuses identifiers and invalid fields with 422', async () => {
    const res = await call('PATCH', '/v1/me', {
      body: { email: 'new@example.com', firstName: ' ', dob: '2031-01-01', gender: 'Q' },
    });
    expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(pointers(res)).toEqual([
      '/email:readonly',
      '/firstName:required',
      '/dob:past',
      '/gender:enum',
    ]);
    // The unchanged identifiers of a whole-user echo are fine.
    const echo = await call('PATCH', '/v1/me', {
      body: { ...fixture('user.json'), lastName: 'Sharma-Rao' },
    });
    expect(echo.status).toBe(200);
    expect(echo.json.data.lastName).toBe('Sharma-Rao');
    expectProblem(await call('PATCH', '/v1/me', { body: '[1]' }), 422, 'VALIDATION_FAILED');
  });

  it('changes the e-mail only after the one-time code', async () => {
    const started = await call('POST', '/v1/me/email', { body: { email: 'rohan@new.example' } });
    expect(started.status).toBe(202);
    expect(started.json.data).toMatchObject({ sentTo: 'r***@new.example', resendAfterMs: 30000 });
    expect(started.json.data.expiresAt).toBe('2026-12-14T10:10:00Z');
    const { challengeId } = started.json.data;
    expect((await call('GET', '/v1/me')).json.data.email).toBe('rohan.sharma@example.com');

    const wrong = await call('POST', '/v1/me/verify', { body: { challengeId, code: '000000' } });
    expectProblem(wrong, 403, 'OTP_INVALID');
    expect(wrong.json.reason).toBe('otp_invalid');

    const verified = await call('POST', '/v1/me/verify', { body: { challengeId, code: OTP } });
    expect(verified.status).toBe(200);
    expect(verified.json.data.email).toBe('rohan@new.example');
    expect(verified.json.data.verified.email).toBe(true);

    expectProblem(
      await call('POST', '/v1/me/verify', { body: { challengeId, code: OTP } }),
      403,
      'OTP_EXPIRED'
    );
  });

  it('answers the documented e-mail / verification failures', async () => {
    expect(
      pointers(await call('POST', '/v1/me/email', { body: { email: 'not-an-address' } }))
    ).toEqual(['/email:email']);
    expect(pointers(await call('POST', '/v1/me/email', { body: {} }))).toEqual(['/email:required']);
    expect(
      pointers(await call('POST', '/v1/me/email', { body: { email: 'Rohan.Sharma@example.com' } }))
    ).toEqual(['/email:same']);
    const taken = await call('POST', '/v1/me/email', { body: { email: 'taken@example.com' } });
    expectProblem(taken, 409, 'CONFLICT');
    expect(taken.json.field).toBe('email');

    expectProblem(
      await call('POST', '/v1/me/verify', { body: { challengeId: 'chl_nope', code: OTP } }),
      404,
      'NOT_FOUND'
    );
    expect(pointers(await call('POST', '/v1/me/verify', { body: {} }))).toEqual([
      '/challengeId:required',
      '/code:required',
    ]);

    const started = await call('POST', '/v1/me/email', { body: { email: 'late@example.com' } });
    clock.ms = NOW + 11 * MINUTE_MS;
    expectProblem(
      await call('POST', '/v1/me/verify', {
        body: { challengeId: started.json.data.challengeId, code: OTP },
      }),
      403,
      'OTP_EXPIRED'
    );
  });

  it('changes the phone from an object or an E.164 string', async () => {
    const started = await call('POST', '/v1/me/phone', {
      body: { phone: { countryCode: '91', number: '9000000001' } },
    });
    expect(started.status).toBe(202);
    expect(started.json.data.sentTo).toBe('***0001');
    const verified = await call('POST', '/v1/me/verify', {
      body: { challengeId: started.json.data.challengeId, code: OTP },
    });
    expect(verified.json.data.phone).toEqual({ countryCode: '91', number: '9000000001' });
    expect(verified.json.data.verified.phone).toBe(true);

    // However the client wrote it, the stored `Phone` is digits only (src/types.js).
    const loose = await call('POST', '/v1/me/phone', {
      body: { phone: { countryCode: '+91', number: '90000 00002', type: 'mobile' } },
    });
    const tidy = await call('POST', '/v1/me/verify', {
      body: { challengeId: loose.json.data.challengeId, code: OTP },
    });
    expect(tidy.json.data.phone).toEqual({
      countryCode: '91',
      number: '9000000002',
      type: 'mobile',
    });
    expect(isPhone(tidy.json.data.phone)).toBe(true);

    const second = await call('POST', '/v1/me/phone', { body: { phone: '+44 7911 123456' } });
    const done = await call('POST', '/v1/me/verify', {
      body: { challengeId: second.json.data.challengeId, code: 123456 },
    });
    expect(done.json.data.phone).toEqual({
      countryCode: '44',
      number: '7911123456',
      type: 'mobile',
    });

    expect(pointers(await call('POST', '/v1/me/phone', { body: { phone: '12' } }))).toEqual([
      '/phone:phone',
    ]);
    expect(pointers(await call('POST', '/v1/me/phone', { body: {} }))).toEqual(['/phone:required']);
    expect(
      pointers(await call('POST', '/v1/me/phone', { body: { phone: '+447911123456' } }))
    ).toEqual(['/phone:same']);
    expectProblem(
      await call('POST', '/v1/me/phone', { body: { phone: '+919999999999' } }),
      409,
      'CONFLICT'
    );
  });
});

// ── passwords ────────────────────────────────────────────────────────────────────────────────────

describe('passwords', () => {
  it('changes the password when the current one is right and the new one passes the policy', async () => {
    const wrong = await call('POST', '/v1/me/password', {
      body: { current: 'nope', next: 'N3wPassword' },
    });
    expectProblem(wrong, 403, 'INVALID_CREDENTIALS');
    expect(wrong.json.reason).toBe('invalid_credentials');

    const policy = [
      [{ current: PASSWORD, next: 'sh0rt' }, '/next:minLength'],
      [{ current: PASSWORD, next: 'onlyletters' }, '/next:policy'],
      [{ current: PASSWORD, next: PASSWORD }, '/next:same'],
      [{ current: PASSWORD }, '/next:required'],
      [{ next: 'N3wPassword' }, '/current:required'],
    ];
    for (const [body, pointer] of policy) {
      const res = await call('POST', '/v1/me/password', { body });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(pointers(res)).toEqual([pointer]);
    }

    const ok = await call('POST', '/v1/me/password', {
      body: { current: PASSWORD, next: 'N3wPassword' },
    });
    expect(ok.status).toBe(204);
    expect(ok.json).toBeUndefined();
    // Stateful: the old password stopped working.
    expectProblem(
      await call('POST', '/v1/me/password', { body: { current: PASSWORD, next: 'An0therOne' } }),
      403,
      'INVALID_CREDENTIALS'
    );
  });

  it('resets a forgotten password with a one-time token, without credentials', async () => {
    const challenges = db.collection('account.challenges');
    const before = challenges.size;
    const unknown = await call('POST', '/v1/auth/password/forgot', {
      auth: false,
      body: { identifier: 'someone.else@example.com' },
    });
    expect(unknown.status).toBe(202);
    expect(unknown.json.data).toEqual({ accepted: true });
    expect(challenges.size).toBe(before);

    const known = await call('POST', '/v1/auth/password/forgot', {
      auth: false,
      body: { identifier: 'ROHAN.SHARMA@example.com' },
    });
    expect(known.json).toEqual(unknown.json);
    expect(challenges.size).toBe(before + 1);
    const token = [...challenges.values()].filter((c) => c.kind === 'reset').pop().id;

    expect(
      pointers(
        await call('POST', '/v1/auth/password/reset', {
          auth: false,
          body: { token, password: 'weak' },
        })
      )
    ).toEqual(['/password:minLength']);
    const reset = await call('POST', '/v1/auth/password/reset', {
      auth: false,
      body: { token, password: 'Fr3shPassword' },
    });
    expect(reset.status).toBe(204);
    expect(db.collection('account.credentials').get('me').password).toBe('Fr3shPassword');

    expectProblem(
      await call('POST', '/v1/auth/password/reset', {
        auth: false,
        body: { token, password: 'Fr3shPassword2' },
      }),
      403,
      'OTP_EXPIRED'
    );
    expectProblem(
      await call('POST', '/v1/auth/password/reset', {
        auth: false,
        body: { token: 'rst_nope', password: 'Fr3shPassword2' },
      }),
      403,
      'OTP_INVALID'
    );
    expect(
      pointers(await call('POST', '/v1/auth/password/reset', { auth: false, body: {} }))
    ).toEqual(['/token:required']);
    expect(
      pointers(await call('POST', '/v1/auth/password/forgot', { auth: false, body: {} }))
    ).toEqual(['/identifier:required']);
  });

  it('knows the account by its phone number with or without the dial code', async () => {
    const challenges = db.collection('account.challenges');
    const forgot = (identifier) =>
      call('POST', '/v1/auth/password/forgot', { auth: false, body: { identifier } });
    const before = challenges.size;
    for (const identifier of ['98110 12345', '098110-12345', '+91 (98110) 12345']) {
      expect((await forgot(identifier)).status).toBe(202);
    }
    expect(challenges.size).toBe(before + 3);
    // Not the number of the account, too short to tell, or no number at all: the same answer,
    // but no token.
    for (const identifier of ['98110 12346', '12345', '0000000', 'usr 9811012345']) {
      expect((await forgot(identifier)).json.data).toEqual({ accepted: true });
    }
    expect(challenges.size).toBe(before + 3);
  });

  it('accepts the phone as identifier, expires tokens and seeds rst_demo', async () => {
    await call('POST', '/v1/auth/password/forgot', {
      auth: false,
      body: { identifier: '+91 98110 12345' },
    });
    const token = [...db.collection('account.challenges').values()].pop().id;
    expect(token).toMatch(/^rst_\d+$/);
    clock.ms = NOW + 11 * MINUTE_MS;
    expectProblem(
      await call('POST', '/v1/auth/password/reset', {
        auth: false,
        body: { token, password: 'Fr3shPassword' },
      }),
      403,
      'OTP_EXPIRED'
    );
    const demo = await call('POST', '/v1/auth/password/reset', {
      auth: false,
      body: { token: 'rst_demo', password: 'Fr3shPassword' },
    });
    expect(demo.status).toBe(204);
  });
});

// ── preferences ──────────────────────────────────────────────────────────────────────────────────

describe('preferences', () => {
  it('reads and merges preferences', async () => {
    const got = await call('GET', '/v1/me/preferences');
    expect(got.status).toBe(200);
    expectPreferences(got.json.data);
    expect(got.json.data).toEqual(fixture('preferences.json'));

    const set = await call('PATCH', '/v1/me/preferences', {
      body: {
        currency: 'usd',
        homeAirport: 'bom',
        seatPref: null,
        hour12: true,
        notifications: { push: true },
      },
    });
    expect(set.status).toBe(200);
    expectPreferences(set.json.data);
    expect(set.json.data).toMatchObject({
      locale: 'en-IN',
      currency: 'USD',
      homeAirport: 'BOM',
      hour12: true,
      notifications: { email: true, sms: true, push: true, whatsapp: true, marketing: false },
    });
    expect(set.json.data).not.toHaveProperty('seatPref');
    expect((await call('GET', '/v1/me/preferences')).json.data).toEqual(set.json.data);
  });

  it('refuses malformed preferences with 422', async () => {
    const res = await call('PATCH', '/v1/me/preferences', {
      body: {
        locale: 'english',
        currency: 'RUPEE',
        homeAirport: 'DELHI',
        hour12: 'yes',
        notifications: { email: 'on' },
      },
    });
    expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(pointers(res)).toEqual([
      '/locale:pattern',
      '/currency:pattern',
      '/homeAirport:pattern',
      '/hour12:type',
      '/notifications/email:type',
    ]);
  });
});

// ── addresses ────────────────────────────────────────────────────────────────────────────────────

describe('addresses', () => {
  it('lists, creates, updates, removes and keeps exactly one default', async () => {
    const list = await call('GET', '/v1/me/addresses');
    expect(list.status).toBe(200);
    list.json.data.forEach(expectAddress);
    expect(list.json.data.map((a) => a.id)).toEqual(['adr_home', 'adr_office']);

    const created = await call('POST', '/v1/me/addresses', {
      body: { ...ADDRESS, countryCode: 'in', label: 'Parents', isDefault: true, id: 'adr_x' },
    });
    expect(created.status).toBe(201);
    expectAddress(created.json.data);
    expect(created.json.data).toMatchObject({ id: 'adr_1', countryCode: 'IN', isDefault: true });
    expect(created.json.data.updatedAt).toBe('2026-12-14T10:00:00Z');
    const defaults = async () =>
      (await call('GET', '/v1/me/addresses')).json.data.filter((a) => a.isDefault).map((a) => a.id);
    expect(await defaults()).toEqual(['adr_1']);

    const updated = await call('PATCH', '/v1/me/addresses/adr_office', {
      body: { line2: 'Tower B', state: null, postalCode: '400 051'.replace(' ', '') },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.data).toMatchObject({ id: 'adr_office', line2: 'Tower B' });
    expect(updated.json.data).not.toHaveProperty('state');

    const promoted = await call('POST', '/v1/me/addresses/adr_office/default');
    expect(promoted.status).toBe(200);
    expect(promoted.json.data).toMatchObject({ id: 'adr_office', isDefault: true });
    expect(await defaults()).toEqual(['adr_office']);

    // Removing the default promotes the first one left.
    expect((await call('DELETE', '/v1/me/addresses/adr_office')).status).toBe(204);
    expect(await defaults()).toEqual(['adr_home']);
    expect((await call('GET', '/v1/me/addresses')).json.data.map((a) => a.id)).toEqual([
      'adr_home',
      'adr_1',
    ]);
  });

  it('answers 404, 422 and the 409 of the limit', async () => {
    expectProblem(await call('PATCH', '/v1/me/addresses/adr_nope', { body: {} }), 404, 'NOT_FOUND');
    expectProblem(await call('DELETE', '/v1/me/addresses/adr_nope'), 404, 'NOT_FOUND');
    expectProblem(await call('POST', '/v1/me/addresses/adr_nope/default'), 404, 'NOT_FOUND');

    const invalid = await call('POST', '/v1/me/addresses', {
      body: { line1: '1 Main St', countryCode: 'IND', postalCode: '12', isDefault: 'yes' },
    });
    expectProblem(invalid, 422, 'VALIDATION_FAILED');
    expect(pointers(invalid)).toEqual([
      '/city:required',
      '/countryCode:pattern',
      '/postalCode:pattern',
      '/isDefault:type',
    ]);
    // A patch checks the postal code against the country already on the record.
    expect(
      pointers(
        await call('PATCH', '/v1/me/addresses/adr_home', { body: { postalCode: 'SW1A 1AA' } })
      )
    ).toEqual(['/postalCode:pattern']);
    expect(
      pointers(await call('PATCH', '/v1/me/addresses/adr_home', { body: { city: null } }))
    ).toEqual(['/city:required']);

    mount({ maxAddresses: 2 });
    const full = await call('POST', '/v1/me/addresses', { body: ADDRESS });
    expectProblem(full, 409, 'CONFLICT');
    expect(full.json.limit).toBe(2);
  });

  it('makes the first address of an empty book the default', async () => {
    mount({ addresses: [] });
    expect((await call('GET', '/v1/me/addresses')).json.data).toEqual([]);
    const created = await call('POST', '/v1/me/addresses', { body: ADDRESS });
    expect(created.json.data.isDefault).toBe(true);
  });
});

// ── billing profiles ─────────────────────────────────────────────────────────────────────────────

describe('billing profiles', () => {
  it('lists, creates and removes GST profiles', async () => {
    const list = await call('GET', '/v1/me/billing-profiles');
    expect(list.status).toBe(200);
    list.json.data.forEach(expectBillingProfile);
    expect(list.json.data).toHaveLength(1);

    const created = await call('POST', '/v1/me/billing-profiles', {
      body: {
        gst: GSTIN.toLowerCase(),
        company: 'Wander Works LLP',
        address: { ...ADDRESS, countryCode: 'in' },
        email: 'billing@wander.example',
      },
    });
    expect(created.status).toBe(201);
    expectBillingProfile(created.json.data);
    expect(created.json.data).toMatchObject({
      id: 'bil_1',
      gst: GSTIN,
      company: 'Wander Works LLP',
      email: 'billing@wander.example',
      address: { countryCode: 'IN' },
    });
    expect((await call('GET', '/v1/me/billing-profiles')).json.data).toHaveLength(2);

    expect((await call('DELETE', '/v1/me/billing-profiles/bil_acme')).status).toBe(204);
    expect((await call('GET', '/v1/me/billing-profiles')).json.data.map((p) => p.id)).toEqual([
      'bil_1',
    ]);
    expectProblem(await call('DELETE', '/v1/me/billing-profiles/bil_acme'), 404, 'NOT_FOUND');
  });

  it('refuses invalid and duplicate profiles', async () => {
    const invalid = await call('POST', '/v1/me/billing-profiles', {
      body: { gst: '27AAPFU0939F1ZX', address: { city: 'Pune' }, email: 'nope' },
    });
    expectProblem(invalid, 422, 'VALIDATION_FAILED');
    expect(pointers(invalid)).toEqual([
      '/company:required',
      '/address/line1:required',
      '/address/postalCode:required',
      '/address/countryCode:required',
      '/gst:gstin',
      '/email:email',
    ]);
    expect(pointers(await call('POST', '/v1/me/billing-profiles', { body: {} }))).toEqual([
      '/company:required',
      '/address:required',
      '/gst:required',
    ]);
    const duplicate = await call('POST', '/v1/me/billing-profiles', {
      body: { gst: '27AAPFU0939F1ZV', company: 'Acme again', address: ADDRESS },
    });
    expectProblem(duplicate, 409, 'CONFLICT');
    expect(duplicate.json.existingId).toBe('bil_acme');
    // Outside India the number is a foreign tax id, not a GSTIN.
    const foreign = await call('POST', '/v1/me/billing-profiles', {
      body: {
        gst: 'GB123456789',
        company: 'Wander UK Ltd',
        address: { line1: '1 Strand', city: 'London', postalCode: 'WC2N 5DN', countryCode: 'GB' },
      },
    });
    expect(foreign.status).toBe(201);
  });
});

// ── notifications ────────────────────────────────────────────────────────────────────────────────

describe('notifications', () => {
  it('lists the inbox newest first with counts in meta', async () => {
    const res = await call('GET', '/v1/me/notifications');
    expect(res.status).toBe(200);
    res.json.data.forEach(expectNotification);
    expect(res.json.data.map((n) => n.id)).toEqual(['ntf_5', 'ntf_4', 'ntf_3', 'ntf_2', 'ntf_1']);
    expect(res.json.meta).toEqual({ hasMore: false, total: 5, unread: 3 });

    const unread = await call('GET', '/v1/me/notifications?unreadOnly=true');
    expect(unread.json.data.map((n) => n.id)).toEqual(['ntf_5', 'ntf_4', 'ntf_3']);
    expect(unread.json.meta).toEqual({ hasMore: false, total: 3, unread: 3 });
  });

  it('pages with limit and an opaque cursor', async () => {
    const first = await call('GET', '/v1/me/notifications?limit=2');
    expect(first.json.data.map((n) => n.id)).toEqual(['ntf_5', 'ntf_4']);
    expect(first.json.meta).toEqual({ hasMore: true, total: 5, unread: 3, cursor: 'o_2' });
    const second = await call(
      'GET',
      `/v1/me/notifications?limit=2&cursor=${first.json.meta.cursor}`
    );
    expect(second.json.data.map((n) => n.id)).toEqual(['ntf_3', 'ntf_2']);
    const last = await call(
      'GET',
      `/v1/me/notifications?limit=2&cursor=${second.json.meta.cursor}`
    );
    expect(last.json.data.map((n) => n.id)).toEqual(['ntf_1']);
    expect(last.json.meta).toEqual({ hasMore: false, total: 5, unread: 3 });

    // What `account.notifications.unreadCount` asks for: one unread row and the counts.
    const badge = await call('GET', '/v1/me/notifications?unreadOnly=true&limit=1');
    expect(badge.json.data).toHaveLength(1);
    expect(badge.json.meta).toMatchObject({ total: 3, unread: 3, hasMore: true });

    mount({ pageSize: 3 });
    expect((await call('GET', '/v1/me/notifications')).json.data).toHaveLength(3);

    const badCursor = await call('GET', '/v1/me/notifications?cursor=zzz');
    expectProblem(badCursor, 422, 'VALIDATION_FAILED');
    expect(pointers(badCursor)).toEqual(['cursor:invalid']);
    expect(pointers(await call('GET', '/v1/me/notifications?limit=0'))).toEqual(['limit:range']);
  });

  it('marks notifications read by id or all at once', async () => {
    const some = await call('POST', '/v1/me/notifications/read', {
      body: { ids: ['ntf_5', 'ntf_2', 'ntf_unknown'] },
    });
    expect(some.status).toBe(200);
    expect(some.json.data).toEqual({ updated: 1, unread: 2 });
    expect(
      (await call('GET', '/v1/me/notifications?unreadOnly=true')).json.data.map((n) => n.id)
    ).toEqual(['ntf_4', 'ntf_3']);

    const all = await call('POST', '/v1/me/notifications/read', { body: { all: true } });
    expect(all.json.data).toEqual({ updated: 2, unread: 0 });
    expect((await call('GET', '/v1/me/notifications')).json.meta.unread).toBe(0);

    for (const body of [{}, { ids: [] }, { ids: 'ntf_5' }, { ids: [''] }]) {
      const res = await call('POST', '/v1/me/notifications/read', { body });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(pointers(res)).toEqual(['/ids:required']);
    }
  });

  it('registers and unregisters push tokens', async () => {
    const registered = await call('POST', '/v1/me/push-tokens', {
      body: { token: ' fcm-token-1 ', platform: 'Android' },
    });
    expect(registered.status).toBe(201);
    expect(registered.json.data).toEqual({
      token: 'fcm-token-1',
      platform: 'android',
      registeredAt: '2026-12-14T10:00:00Z',
    });
    expect([...db.collection('account.pushTokens').keys()]).toEqual(['fcm-token-1']);

    expect(pointers(await call('POST', '/v1/me/push-tokens', { body: {} }))).toEqual([
      '/token:required',
      '/platform:required',
    ]);
    expect(pointers(await call('DELETE', '/v1/me/push-tokens'))).toEqual(['/token:required']);

    const removed = await call('DELETE', '/v1/me/push-tokens', { body: { token: 'fcm-token-1' } });
    expect(removed.status).toBe(204);
    expect(db.collection('account.pushTokens').size).toBe(0);
    // Idempotent, and the token may travel as a query parameter too.
    expect((await call('DELETE', '/v1/me/push-tokens?token=fcm-token-1')).status).toBe(204);
  });
});

// ── sessions ─────────────────────────────────────────────────────────────────────────────────────

describe('sessions', () => {
  it('lists devices, revokes one and revokes all the others', async () => {
    const list = await call('GET', '/v1/me/sessions');
    expect(list.status).toBe(200);
    list.json.data.forEach(expectSession);
    expect(list.json.data.map((s) => s.id)).toEqual(['ses_current', 'ses_phone', 'ses_tablet']);

    expect((await call('DELETE', '/v1/me/sessions/ses_tablet')).status).toBe(204);
    expectProblem(await call('DELETE', '/v1/me/sessions/ses_tablet'), 404, 'NOT_FOUND');
    expect((await call('GET', '/v1/me/sessions')).json.data).toHaveLength(2);

    const others = await call('POST', '/v1/me/sessions/revoke-others');
    expect(others.status).toBe(200);
    expect(others.json.meta).toEqual({ revoked: 1 });
    expect(others.json.data.map((s) => s.id)).toEqual(['ses_current']);
    others.json.data.forEach(expectSession);
    expect((await call('GET', '/v1/me/sessions')).json.data.map((s) => s.id)).toEqual([
      'ses_current',
    ]);
  });
});

// ── MFA ──────────────────────────────────────────────────────────────────────────────────────────

describe('MFA', () => {
  it('enrols an authenticator app, hands out recovery codes and turns off again', async () => {
    expect((await call('GET', '/v1/me/mfa')).json.data).toEqual({ enabled: false, methods: [] });
    expectProblem(await call('POST', '/v1/me/mfa/recovery-codes', { body: {} }), 409, 'CONFLICT');
    expectProblem(
      await call('POST', '/v1/me/mfa/disable', { body: { code: OTP } }),
      409,
      'CONFLICT'
    );

    const started = await call('POST', '/v1/me/mfa/enable', { body: { method: 'totp' } });
    expect(started.status).toBe(201);
    expect(started.json.data).toMatchObject({ method: 'totp', secret: 'JBSWY3DPEHPK3PXP' });
    expect(started.json.data.qr).toMatch(/^otpauth:\/\/totp\/Wayfarer%3A.*secret=JBSWY3DPEHPK3PXP/);
    expect(started.json.data.expiresAt).toMatch(ISO);
    const { challengeId } = started.json.data;
    // Nothing is on until the code was confirmed.
    expect((await call('GET', '/v1/me/mfa')).json.data.enabled).toBe(false);

    expectProblem(
      await call('POST', '/v1/me/mfa/confirm', { body: { challengeId, code: '999999' } }),
      403,
      'OTP_INVALID'
    );
    const confirmed = await call('POST', '/v1/me/mfa/confirm', {
      body: { challengeId, code: OTP },
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.data).toMatchObject({ enabled: true, methods: ['totp'] });
    const codes = confirmed.json.data.recoveryCodes;
    expect(codes).toHaveLength(8);
    expect(new Set(codes).size).toBe(8);
    for (const code of codes) expect(code).toMatch(/^[A-Za-z0-9-]{4,64}$/);
    expect((await call('GET', '/v1/me/mfa')).json.data).toEqual({
      enabled: true,
      methods: ['totp'],
    });

    expectProblem(
      await call('POST', '/v1/me/mfa/confirm', { body: { challengeId, code: OTP } }),
      403,
      'OTP_EXPIRED'
    );
    expectProblem(
      await call('POST', '/v1/me/mfa/enable', { body: { method: 'totp' } }),
      409,
      'CONFLICT'
    );

    const same = await call('POST', '/v1/me/mfa/recovery-codes', { body: { regenerate: false } });
    expect(same.json.data.recoveryCodes).toEqual(codes);
    const fresh = await call('POST', '/v1/me/mfa/recovery-codes', { body: { regenerate: true } });
    expect(fresh.json.data.recoveryCodes).toHaveLength(8);
    expect(fresh.json.data.recoveryCodes.some((c) => codes.includes(c))).toBe(false);
    expect(
      pointers(await call('POST', '/v1/me/mfa/recovery-codes', { body: { regenerate: 'yes' } }))
    ).toEqual(['/regenerate:type']);

    // A superseded recovery code no longer works; a current one does.
    expectProblem(
      await call('POST', '/v1/me/mfa/disable', { body: { code: codes[0] } }),
      403,
      'OTP_INVALID'
    );
    const off = await call('POST', '/v1/me/mfa/disable', {
      body: { code: fresh.json.data.recoveryCodes[0] },
    });
    expect(off.json.data).toEqual({ enabled: false, methods: [] });
    expect((await call('GET', '/v1/me/mfa')).json.data).toEqual({ enabled: false, methods: [] });
  });

  it('enrols SMS and e-mail by sending a code, and validates its input', async () => {
    const sms = await call('POST', '/v1/me/mfa/enable', { body: { method: 'sms' } });
    expect(sms.json.data).toMatchObject({ method: 'sms', sentTo: '***2345' });
    expect(sms.json.data).not.toHaveProperty('secret');
    const email = await call('POST', '/v1/me/mfa/enable', { body: { method: 'email' } });
    expect(email.json.data.sentTo).toBe('r***@example.com');
    await call('POST', '/v1/me/mfa/confirm', {
      body: { challengeId: sms.json.data.challengeId, code: OTP },
    });
    const both = await call('POST', '/v1/me/mfa/confirm', {
      body: { challengeId: email.json.data.challengeId, code: OTP },
    });
    expect(both.json.data.methods).toEqual(['sms', 'email']);

    expect(
      pointers(await call('POST', '/v1/me/mfa/enable', { body: { method: 'carrier' } }))
    ).toEqual(['/method:enum']);
    expect(pointers(await call('POST', '/v1/me/mfa/confirm', { body: {} }))).toEqual([
      '/challengeId:required',
      '/code:required',
    ]);
    expect(pointers(await call('POST', '/v1/me/mfa/disable', { body: {} }))).toEqual([
      '/code:required',
    ]);
    expectProblem(
      await call('POST', '/v1/me/mfa/confirm', { body: { challengeId: 'chl_nope', code: OTP } }),
      404,
      'NOT_FOUND'
    );
    const off = await call('POST', '/v1/me/mfa/disable', { body: { code: OTP } });
    expect(off.json.data).toEqual({ enabled: false, methods: [] });
  });

  it('starts enabled when seeded so, and needs a phone for SMS', async () => {
    const user = { ...fixture('user.json') };
    delete user.phone;
    mount({ mfa: { enabled: true }, user, otpCode: '424242' });
    expect((await call('GET', '/v1/me/mfa')).json.data).toEqual({
      enabled: true,
      methods: ['totp'],
    });
    expectProblem(
      await call('POST', '/v1/me/mfa/enable', { body: { method: 'sms' } }),
      409,
      'CONFLICT'
    );
    expectProblem(
      await call('POST', '/v1/me/mfa/disable', { body: { code: OTP } }),
      403,
      'OTP_INVALID'
    );
    expect((await call('POST', '/v1/me/mfa/disable', { body: { code: '424242' } })).status).toBe(
      200
    );
  });
});

// ── providers ────────────────────────────────────────────────────────────────────────────────────

describe('providers', () => {
  it('lists, links and unlinks social logins', async () => {
    expect((await call('GET', '/v1/me/providers')).json.data).toEqual(['google']);

    const linked = await call('POST', '/v1/me/providers/apple', { body: { idToken: 'eyJ.apple' } });
    expect(linked.status).toBe(201);
    expect(linked.json.data).toEqual(['google', 'apple']);
    expect((await call('GET', '/v1/me')).json.data.providers).toEqual(['google', 'apple']);

    const unlinked = await call('DELETE', '/v1/me/providers/google');
    expect(unlinked.status).toBe(200);
    expect(unlinked.json.data).toEqual(['apple']);
    expectProblem(await call('DELETE', '/v1/me/providers/google'), 404, 'NOT_FOUND');
  });

  it('answers the documented link failures', async () => {
    const unknown = await call('POST', '/v1/me/providers/myspace', { body: { idToken: 'x' } });
    expectProblem(unknown, 422, 'VALIDATION_FAILED');
    expect(pointers(unknown)).toEqual(['p:enum']);
    expect(pointers(await call('POST', '/v1/me/providers/apple', { body: {} }))).toEqual([
      '/code:required',
    ]);
    expect(
      pointers(await call('POST', '/v1/me/providers/apple', { body: { code: 'abc' } }))
    ).toEqual(['/redirectUri:required']);
    const refused = await call('POST', '/v1/me/providers/apple', {
      body: { code: 'invalid', redirectUri: 'https://ota.example/cb' },
    });
    expectProblem(refused, 403, 'INVALID_CREDENTIALS');
    const duplicate = await call('POST', '/v1/me/providers/google', {
      body: { code: 'abc', redirectUri: 'https://ota.example/cb' },
    });
    expectProblem(duplicate, 409, 'CONFLICT');
    expect(duplicate.json.provider).toBe('google');

    mount({ providers: ['github'] });
    expect(
      (await call('POST', '/v1/me/providers/github', { body: { idToken: 'x' } })).json.data
    ).toEqual(['google', 'github']);
  });
});

// ── consents ─────────────────────────────────────────────────────────────────────────────────────

describe('consents', () => {
  it('reads and records consents with policy version and timestamp', async () => {
    const got = await call('GET', '/v1/me/consents');
    expect(got.status).toBe(200);
    got.json.data.forEach(expectConsent);
    expect(got.json.data).toEqual(fixture('consents.json'));

    clock.ms = NOW + MINUTE_MS;
    const set = await call('PUT', '/v1/me/consents', {
      body: { marketing: true, analytics: false, terms: '2027-01' },
    });
    expect(set.status).toBe(200);
    set.json.data.forEach(expectConsent);
    const byType = Object.fromEntries(set.json.data.map((c) => [c.type, c]));
    expect(byType.marketing).toEqual({
      type: 'marketing',
      granted: true,
      version: '2026-01',
      at: '2026-12-14T10:01:00Z',
    });
    expect(byType.analytics.granted).toBe(false);
    expect(byType.terms).toMatchObject({ granted: true, version: '2027-01' });
    // Untouched records keep their original timestamp.
    expect(byType.personalization.at).toBe('2025-03-02T09:15:00Z');
    expect((await call('GET', '/v1/me/consents')).json.data).toEqual(set.json.data);
  });

  it('refuses malformed consents with 422', async () => {
    const res = await call('PUT', '/v1/me/consents', {
      body: { marketing: 'yes', terms: '', cookies: true },
    });
    expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(pointers(res)).toEqual(['/cookies:unknown', '/marketing:type', '/terms:required']);
    expect(pointers(await call('PUT', '/v1/me/consents', { body: {} }))).toEqual([':required']);

    mount({ policyVersion: '2027-03' });
    const set = await call('PUT', '/v1/me/consents', { body: { personalization: false } });
    expect(set.json.data.find((c) => c.type === 'personalization').version).toBe('2027-03');
  });
});

// ── data export / deletion ───────────────────────────────────────────────────────────────────────

describe('data export', () => {
  it('queues an export and reports it ready after the configured reads', async () => {
    const requested = await call('POST', '/v1/me/export');
    expect(requested.status).toBe(202);
    expect(requested.json.data).toEqual({
      requestId: 'exp_1',
      eta: '2026-12-14T10:15:00Z',
      status: 'queued',
    });
    // One export at a time: asking again answers the pending one.
    const again = await call('POST', '/v1/me/export');
    expect(again.status).toBe(200);
    expect(again.json.data).toMatchObject({ requestId: 'exp_1', status: 'processing' });

    const first = await call('GET', '/v1/me/export/exp_1');
    expect(first.json.data).toEqual({ status: 'processing', eta: '2026-12-14T10:15:00Z' });
    const second = await call('GET', '/v1/me/export/exp_1');
    expect(second.json.data).toEqual({
      status: 'ready',
      url: 'https://downloads.ota.com/exports/exp_1.zip',
      expiresAt: '2026-12-15T10:15:00Z',
    });
    expect((await call('POST', '/v1/me/export')).json.data.requestId).toBe('exp_2');
    expectProblem(await call('GET', '/v1/me/export/exp_nope'), 404, 'NOT_FOUND');
  });

  it('is ready at once with exportPolls: 0', async () => {
    mount({ exportPolls: 0 });
    const { requestId } = (await call('POST', '/v1/me/export')).json.data;
    expect((await call('GET', `/v1/me/export/${requestId}`)).json.data.status).toBe('ready');
  });
});

describe('account deletion', () => {
  it('needs the password or a one-time challenge, then closes the account', async () => {
    const missing = await call('POST', '/v1/me/delete', { body: {} });
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(pointers(missing)).toEqual(['/password:required']);
    expectProblem(
      await call('POST', '/v1/me/delete', { body: { password: 'nope' } }),
      403,
      'INVALID_CREDENTIALS'
    );
    expectProblem(
      await call('POST', '/v1/me/delete', {
        body: { otpChallenge: { challengeId: 'chl_9', code: '000000' } },
      }),
      403,
      'OTP_INVALID'
    );
    expect(
      pointers(await call('POST', '/v1/me/delete', { body: { otpChallenge: { code: OTP } } }))
    ).toEqual(['/otpChallenge:required']);
    expect((await call('GET', '/v1/me')).status).toBe(200);

    const deleted = await call('POST', '/v1/me/delete', {
      body: { password: PASSWORD, reason: 'Moving abroad' },
    });
    expect(deleted.status).toBe(204);
    expect(db.collection('account.meta').get('deletionReason')).toBe('Moving abroad');
    // An erasure: nothing of the customer stays in any collection, only the tombstone.
    for (const name of [
      'users',
      'credentials',
      'preferences',
      'mfa',
      'addresses',
      'billingProfiles',
      'notifications',
      'pushTokens',
      'sessions',
      'consents',
      'exports',
      'challenges',
    ]) {
      expect(db.collection(`account.${name}`).size, name).toBe(0);
    }
    expect([...db.collection('account.meta').keys()].sort()).toEqual([
      'deleted',
      'deletionReason',
      'seeded',
    ]);
    expectProblem(await call('GET', '/v1/me'), 401, 'UNAUTHENTICATED');
    expectProblem(await call('GET', '/v1/me/preferences'), 401, 'UNAUTHENTICATED');
    // The seeded reset token went with the account.
    expectProblem(
      await call('POST', '/v1/auth/password/reset', {
        auth: false,
        body: { token: 'rst_demo', password: 'Fr3shPassword' },
      }),
      403,
      'OTP_INVALID'
    );
    // No reset token for an account that is gone (and the same answer as ever).
    const forgot = await call('POST', '/v1/auth/password/forgot', {
      auth: false,
      body: { identifier: 'rohan.sharma@example.com' },
    });
    expect(forgot.status).toBe(202);
    expect(db.collection('account.challenges').size).toBe(0);
  });

  it('accepts a verified challenge instead of the password', async () => {
    const withCode = await call('POST', '/v1/me/delete', {
      body: { otpChallenge: { challengeId: 'chl_9', code: OTP } },
    });
    expect(withCode.status).toBe(204);
    mount();
    expect(
      (await call('POST', '/v1/me/delete', { body: { otpChallenge: 'chl_verified' } })).status
    ).toBe(204);
  });
});

// ── scenarios ────────────────────────────────────────────────────────────────────────────────────

describe('error scenarios', () => {
  it('are selected per request with X-Mock-Scenario', async () => {
    const failed = await call('GET', '/v1/me', { headers: { 'X-Mock-Scenario': 'server-error' } });
    expectProblem(failed, 500, 'INTERNAL_ERROR');

    const down = await call('PATCH', '/v1/me/preferences', {
      body: { currency: 'USD' },
      headers: { 'X-Mock-Scenario': 'unavailable' },
    });
    expectProblem(down, 503, 'SERVER_UNAVAILABLE');
    expect(down.headers.get('retry-after')).toBe('1');
    // The forced failure happened before the handler: nothing was saved.
    expect((await call('GET', '/v1/me/preferences')).json.data.currency).toBe('INR');

    const limited = await call('GET', '/v1/me/sessions', {
      headers: { 'X-Mock-Scenario': 'rate-limited' },
    });
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(limited.json.retryAfter).toBe(1);

    for (const path of [
      '/v1/me/addresses',
      '/v1/me/billing-profiles',
      '/v1/me/sessions',
      '/v1/me/consents',
      '/v1/me/providers',
    ]) {
      const empty = await call('GET', path, { headers: { 'X-Mock-Scenario': 'empty' } });
      expect(empty.status).toBe(200);
      expect(empty.json).toEqual({ data: [] });
    }
    const inbox = await call('GET', '/v1/me/notifications', {
      headers: { 'X-Mock-Scenario': 'empty' },
    });
    expect(inbox.json).toEqual({ data: [], meta: { hasMore: false, total: 0, unread: 0 } });
    // `empty` is ignored by routes that answer one record; an unknown scenario by all.
    const me = await call('GET', '/v1/me', { headers: { 'X-Mock-Scenario': 'empty' } });
    expectUser(me.json.data);
    expect(
      (await call('GET', '/v1/me', { headers: { 'X-Mock-Scenario': 'whatever' } })).status
    ).toBe(200);
    // The login check still applies to an empty list.
    expectProblem(
      await call('GET', '/v1/me/addresses', {
        auth: false,
        headers: { 'X-Mock-Scenario': 'empty' },
      }),
      401,
      'UNAUTHENTICATED'
    );
  });

  it('are forced per endpoint key, per shared route and for everything', async () => {
    mount({
      scenarios: {
        'account.update': 'server-error',
        'account.notifications.unreadCount': 'rate-limited',
        'account.resetPassword': 'unavailable',
      },
      retryAfterSec: 7,
    });
    expectProblem(
      await call('PATCH', '/v1/me', { body: { firstName: 'X' } }),
      500,
      'INTERNAL_ERROR'
    );
    expect((await call('GET', '/v1/me')).status).toBe(200);
    const inbox = await call('GET', '/v1/me/notifications');
    expectProblem(inbox, 429, 'RATE_LIMITED');
    expect(inbox.headers.get('retry-after')).toBe('7');
    expectProblem(
      await call('POST', '/v1/auth/password/reset', { auth: false, body: {} }),
      503,
      'SERVER_UNAVAILABLE'
    );

    mount({ scenarios: { '*': 'unavailable' } });
    expectProblem(await call('GET', '/v1/me'), 503, 'SERVER_UNAVAILABLE');
    expectProblem(await call('POST', '/v1/me/export'), 503, 'SERVER_UNAVAILABLE');
  });

  it('adds latency with delayMs and echoes X-Request-Id', async () => {
    mount({ delayMs: 30 });
    const started = Date.now();
    const missing = await call('DELETE', '/v1/me/addresses/adr_nope', {
      headers: { 'X-Request-Id': 'req_abc' },
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expectProblem(missing, 404, 'NOT_FOUND');
    expect(missing.json.requestId).toBe('req_abc');
    // Without the header the backend numbers its own request ids.
    const numbered = await call('DELETE', '/v1/me/addresses/adr_nope');
    expect(numbered.json.requestId).toMatch(/^req_mock_\d+$/);
  });

  it('numbers request ids from the db, so nothing lives outside it', async () => {
    const ids = async () => [
      (await call('GET', '/v1/me/export/exp_nope')).json.requestId,
      (await call('GET', '/v1/me/export/exp_nope')).json.requestId,
    ];
    expect(await ids()).toEqual(['req_mock_1', 'req_mock_2']);
    // Two sets of handlers on one db share the sequence; a reset restarts it.
    server.use(...createHandlers({ db, now: () => clock.ms }));
    expect(await ids()).toEqual(['req_mock_3', 'req_mock_4']);
    db.reset();
    expect(await ids()).toEqual(['req_mock_1', 'req_mock_2']);
  });
});

// ── shared state ─────────────────────────────────────────────────────────────────────────────────

describe('state', () => {
  it('is shared through options.db and private otherwise', async () => {
    const shared = createMockDb({ now: () => NOW });
    server.use(
      ...createHandlers({ db: shared, baseUrl: 'https://one.example.test' }),
      ...createHandlers({ db: shared, baseUrl: 'https://two.example.test' }),
      ...createHandlers({ baseUrl: 'https://solo.example.test' })
    );
    const created = await call('POST', '/v1/me/addresses', {
      base: 'https://one.example.test',
      body: ADDRESS,
    });
    expect(created.status).toBe(201);
    const ids = async (base) =>
      (await call('GET', '/v1/me/addresses', { base })).json.data.map((a) => a.id);
    expect(await ids('https://two.example.test')).toEqual(['adr_home', 'adr_office', 'adr_1']);
    expect(await ids('https://solo.example.test')).toEqual(['adr_home', 'adr_office']);
    // Another handlers file reads the collections by name.
    expect([...shared.collection('account.addresses').keys()]).toEqual([
      'adr_home',
      'adr_office',
      'adr_1',
    ]);
    expect(shared.collection('account.users').get('me').id).toBe('usr_1');
    expect(shared.collection('account.sessions').size).toBe(3);
  });

  it('keeps what is in the db already, seeds the rest and reseeds after a reset', async () => {
    const seeded = createMockDb({ now: () => NOW });
    seeded.collection('account.users').set('me', {
      id: 'usr_77',
      email: 'priya@example.com',
      verified: { email: true, phone: false },
      providers: [],
      createdAt: '2026-01-01T00:00:00Z',
    });
    seeded
      .collection('account.addresses')
      .set('adr_mine', { ...ADDRESS, id: 'adr_mine', isDefault: true });
    server.use(...createHandlers({ db: seeded, password: 'S3cretPass' }));
    expect((await call('GET', '/v1/me')).json.data.id).toBe('usr_77');
    expect((await call('GET', '/v1/me/addresses')).json.data.map((a) => a.id)).toEqual([
      'adr_mine',
    ]);
    expect((await call('GET', '/v1/me/sessions')).json.data).toHaveLength(3);
    expect(
      (
        await call('POST', '/v1/me/password', {
          body: { current: 'S3cretPass', next: 'N3wPassword' },
        })
      ).status
    ).toBe(204);

    seeded.reset();
    expect((await call('GET', '/v1/me')).json.data.id).toBe('usr_1');
    expect((await call('GET', '/v1/me/addresses')).json.data).toHaveLength(2);
  });

  it('seeds from options instead of the fixtures', async () => {
    mount({
      user: {
        id: 'usr_9',
        email: 'a@b.example',
        verified: { email: false, phone: false },
        providers: [],
        createdAt: '2026-01-01T00:00:00Z',
      },
      preferences: {
        locale: 'fr-FR',
        currency: 'EUR',
        notifications: { email: false, sms: false, push: false, marketing: false },
      },
      billingProfiles: [],
      notifications: [
        { type: 'account', title: 'Hello', read: false, createdAt: '2026-12-01T00:00:00Z' },
      ],
      sessions: [
        {
          id: 'ses_only',
          device: 'Firefox',
          ip: '192.0.2.1',
          lastSeen: '2026-12-14T09:00:00Z',
          current: true,
        },
      ],
      consents: [{ type: 'terms', granted: true, version: '1', at: '2026-01-01T00:00:00Z' }],
      takenEmails: ['used@b.example'],
    });
    expect((await call('GET', '/v1/me')).json.data.id).toBe('usr_9');
    expect((await call('GET', '/v1/me/preferences')).json.data.currency).toBe('EUR');
    expect((await call('GET', '/v1/me/billing-profiles')).json.data).toEqual([]);
    const inbox = await call('GET', '/v1/me/notifications');
    expect(inbox.json.data).toEqual([
      {
        id: 'ntf_1',
        type: 'account',
        title: 'Hello',
        read: false,
        createdAt: '2026-12-01T00:00:00Z',
      },
    ]);
    expect((await call('GET', '/v1/me/sessions')).json.data.map((s) => s.id)).toEqual(['ses_only']);
    expect((await call('GET', '/v1/me/consents')).json.data).toHaveLength(1);
    expectProblem(
      await call('POST', '/v1/me/email', { body: { email: 'used@b.example' } }),
      409,
      'CONFLICT'
    );
    expect(
      (await call('POST', '/v1/me/email', { body: { email: 'taken@example.com' } })).status
    ).toBe(202);
  });
});
