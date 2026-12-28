// Tests for src/modules/travelers.js: every documented function of `client.travelers` against the
// MSW handlers of src/mock/handlers/travelers.js — happy paths, local validation, problem documents
// mapped to SdkError subclasses, events, slice transitions, drafts and their opt-in persistence,
// the reference caches, access gating, session changes, the races between answers (late lists,
// out-of-order updates, a user change mid-flight) and destroy().
import { describe, it, expect, afterEach, vi } from 'vitest';
import { http, HttpResponse, delay } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_USER } from '../helpers/ctx.js';
import { createTravelersModule } from '../../src/modules/travelers.js';
import { createHandlers } from '../../src/mock/handlers/travelers.js';
import { createMockDb } from '../../src/mock/db.js';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  NetworkError,
  NotFoundError,
  RateLimitError,
  UnprocessableError,
  ValidationError,
} from '../../src/errors/index.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** Contexts built by a test, destroyed afterwards. */
const open = [];

afterEach(() => {
  while (open.length) open.pop().destroy();
  vi.useRealTimers();
});

/**
 * A module on a fresh context, talking to a fresh mock backend.
 * @param {{ backend?: object, authenticated?: boolean, guest?: boolean, config?: object, now?: number|(() => number), seedStorage?: (storage: any) => void }} [options]
 */
function setup(options = {}) {
  const { backend, seedStorage, ...rest } = options;
  const db = createMockDb({ now: () => NOW });
  server.use(...createHandlers({ db, now: () => NOW, ...(backend || {}) }));
  const t = createTestContext({ now: NOW, authenticated: true, ...rest });
  open.push(t);
  if (seedStorage) seedStorage(t.storage);
  const travelers = createTravelersModule(t.ctx);
  return { ...t, travelers, db, state: () => t.store.get('travelers') };
}

/** `METHOD path?query` of every request that reached the network (cache hits left out). */
function calls(t) {
  return t
    .emitted('http:request')
    .filter((e) => !e.payload.fromCache)
    .map((e) => `${e.payload.method} ${String(e.payload.url).replace(BASE, '')}`);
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

/**
 * A handler that records each `METHOD path` request and holds it until its `release(i)` is called,
 * then answers what `respond({ request, params, index })` returns.
 * @returns {{ seen: Request[], release: (i?: number) => void, count: () => number }}
 */
function held(method, path, respond) {
  const seen = [];
  const releases = [];
  server.use(
    http[method](`${BASE}${path}`, async ({ request, params }) => {
      const index = seen.length;
      seen.push(request.clone());
      await new Promise((resolve) => {
        releases[index] = resolve;
      });
      return respond({ request, params, index });
    })
  );
  return {
    seen,
    count: () => releases.filter(Boolean).length,
    release: (i = 0) => releases[i](),
  };
}

const paths = (error) => error.issues.map((i) => `${i.path}:${i.code}`);

const ADULT = Object.freeze({
  type: 'ADT',
  firstName: 'Rohan',
  lastName: 'Sharma',
  gender: 'M',
  dob: '1988-04-12',
});
const CHILD = Object.freeze({
  type: 'CHD',
  firstName: 'Aarav',
  lastName: 'Sharma',
  gender: 'M',
  dob: '2018-02-05',
});
const INFANT = Object.freeze({
  type: 'INF',
  firstName: 'Myra',
  lastName: 'Sharma',
  gender: 'F',
  dob: '2026-09-14',
});
const CONTACT = Object.freeze({
  email: 'rohan.sharma@example.com',
  phone: { countryCode: '91', number: '9811012345' },
});
const SLOTS = Object.freeze([
  { id: 's1', type: 'ADT', index: 0 },
  { id: 's2', type: 'CHD', index: 1 },
  { id: 's3', type: 'INF', index: 2 },
]);
const PASSPORT = Object.freeze({
  type: 'passport',
  number: 'M1234567',
  issuingCountry: 'IN',
  expiry: '2031-01-01',
});
const PRIYA = Object.freeze({
  firstName: 'Priya',
  lastName: 'Sharma',
  gender: 'F',
  dob: '1990-07-23',
});

// ── shape ────────────────────────────────────────────────────────────────────────────────────────

describe('createTravelersModule', () => {
  it('registers the slice and exposes every documented function', () => {
    const { travelers, state, store } = setup();
    expect(state()).toEqual({ profiles: [], loaded: false, drafts: {}, draftSecrets: {} });
    for (const name of [
      'list',
      'get',
      'create',
      'update',
      'remove',
      'setDefault',
      'suggestFor',
      'toTraveler',
      'validate',
      'validateAll',
      'paxTypeFor',
      'ageAt',
      'importFromBooking',
      'destroy',
    ]) {
      expect(typeof travelers[name], name).toBe('function');
    }
    expect(Object.keys(travelers.documents).sort()).toEqual(['add', 'remove', 'update']);
    expect(Object.keys(travelers.loyalty).sort()).toEqual(['add', 'programmes', 'remove']);
    expect(Object.keys(travelers.drafts).sort()).toEqual(['all', 'clear', 'get', 'save']);
    expect(Object.keys(travelers.options).sort()).toEqual([
      'assistanceCodes',
      'documentTypes',
      'genders',
      'mealCodes',
      'titles',
    ]);
    // traveler PII never reaches a store snapshot
    expect(store.snapshot().slices).not.toHaveProperty('travelers');
  });
});

// ── access ───────────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  it('rejects every profile function for an anonymous caller before any request', async () => {
    const t = setup({ authenticated: false });
    const { travelers } = t;
    const attempts = {
      'travelers.list': () => travelers.list(),
      'travelers.get': () => travelers.get('trv_1'),
      'travelers.create': () => travelers.create({ ...ADULT }),
      'travelers.update': () => travelers.update('trv_1', { title: 'Dr' }),
      'travelers.remove': () => travelers.remove('trv_1'),
      'travelers.setDefault': () => travelers.setDefault('trv_2'),
      'travelers.documents.add': () => travelers.documents.add('trv_3', { ...PASSPORT }),
      'travelers.documents.update': () => travelers.documents.update('trv_1', 'doc_1', {}),
      'travelers.documents.remove': () => travelers.documents.remove('trv_1', 'doc_1'),
      'travelers.loyalty.add': () => travelers.loyalty.add('trv_1', { airline: 'BA', number: '1' }),
      'travelers.loyalty.remove': () => travelers.loyalty.remove('trv_1', 'AI'),
      'travelers.importFromBooking': () => travelers.importFromBooking('bkg_sample'),
    };
    for (const [key, attempt] of Object.entries(attempts)) {
      const error = await rejection(attempt);
      expect(error, key).toBeInstanceOf(AuthError);
      expect(error.reason).toBe('unauthenticated');
      expect(error.key).toBe(key);
    }
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(Object.keys(attempts));
    expect(calls(t)).toEqual([]);
  });

  it('resolves an empty list for a guest session, without a request or auth:required', async () => {
    const t = setup({ authenticated: false, guest: true });
    expect(t.auth.isGuest()).toBe(true);
    await expect(t.travelers.list()).resolves.toEqual([]);
    expect(t.emitted('auth:required')).toEqual([]);
    expect(calls(t)).toEqual([]);
    expect(t.state().loaded).toBe(false);
    // everything else still needs a login
    expect(await rejection(() => t.travelers.create({ ...ADULT }))).toBeInstanceOf(AuthError);
  });

  it('keeps the pure helpers, drafts and reference lookups open', async () => {
    const t = setup({ authenticated: false });
    const { travelers } = t;
    expect(travelers.ageAt('1988-04-12', '2027-03-10')).toBe(38);
    expect(travelers.paxTypeFor('2018-02-05', '2027-03-10')).toBe('CHD');
    expect(travelers.validate({ ...ADULT }, { travelDate: '2027-03-10' }).valid).toBe(true);
    expect(travelers.validateAll([{ ...ADULT }], { ...CONTACT }).valid).toBe(true);
    travelers.drafts.save('s1', { firstName: 'Ro' });
    expect(travelers.drafts.get('s1')).toEqual({ firstName: 'Ro' });
    expect(travelers.options.titles('CHD')).toEqual(['Mstr', 'Miss']);
    expect(travelers.suggestFor({ id: 's1', type: 'ADT', index: 0 }, '2027-03-10')).toEqual([]);
    expect((await travelers.loyalty.programmes()).length).toBeGreaterThan(3);
    expect((await travelers.options.assistanceCodes()).length).toBeGreaterThan(3);
    expect((await travelers.options.mealCodes()).length).toBeGreaterThan(3);
    expect(t.emitted('auth:required')).toEqual([]);
  });

  it('honours an explicit rule on a helper and a relaxed rule on list', async () => {
    let guestSessions = 0;
    server.use(
      http.post(`${BASE}/v1/sessions/guest`, () => {
        guestSessions += 1;
        return HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' });
      })
    );
    const t = setup({
      authenticated: false,
      config: {
        access: { rules: { 'travelers.validate': 'auth', 'travelers.list': 'guest' } },
      },
    });
    const gated = await rejection(() => t.travelers.validate({ ...ADULT }));
    expect(gated).toBeInstanceOf(AuthError);
    expect(gated.key).toBe('travelers.validate');
    // the group wildcard of another group does not gate this one
    expect(t.travelers.validateAll([{ ...ADULT }], { ...CONTACT }).valid).toBe(true);

    // 'guest' level: a guest session is created first, then the list is empty (nobody signed in)
    await expect(t.travelers.list()).resolves.toEqual([]);
    expect(guestSessions).toBe(1);
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    expect(calls(t)).toEqual(['POST /v1/sessions/guest']);
  });

  it('gates a whole group through its wildcard', async () => {
    const t = setup({
      authenticated: false,
      config: { access: { rules: { 'travelers.drafts.*': 'auth' } } },
    });
    expect(await rejection(() => t.travelers.drafts.save('s1', {}))).toBeInstanceOf(AuthError);
    expect(t.travelers.options.genders()).toEqual(['M', 'F', 'X']);
  });
});

// ── list / get ───────────────────────────────────────────────────────────────────────────────────

describe('travelers.list', () => {
  it('loads the profiles once, then answers from the store', async () => {
    const t = setup();
    const first = await t.travelers.list();
    expect(first.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3']);
    expect(first[0]).toMatchObject({ firstName: 'Rohan', isDefault: true, type: 'ADT' });
    expect(t.state().loaded).toBe(true);
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3']);
    expect(t.emitted('state:change').some((e) => e.payload.action === 'travelers/list')).toBe(true);

    const second = await t.travelers.list();
    expect(second).toEqual(first);
    expect(calls(t)).toEqual(['GET /v1/me/travelers']);

    // results are copies: changing one never changes the store
    second[0].firstName = 'Changed';
    second[0].documents[0].number = 'X';
    expect(t.state().profiles[0].firstName).toBe('Rohan');
    expect(t.state().profiles[0].documents[0].number).toBe('N4518723');
    expect(Object.isFrozen(t.state().profiles[0])).toBe(true);
  });

  it('refetches with fresh and forwards RequestOpts', async () => {
    const t = setup();
    await t.travelers.list();
    t.db.collection('travelers').delete('trv_3');
    const seen = [];
    t.http.hooks.on('beforeRequest', (ctx) => seen.push(ctx.spec.headers['X-Trace']));
    const fresh = await t.travelers.list({ fresh: true }, { headers: { 'X-Trace': 'abc' } });
    expect(fresh.map((p) => p.id)).toEqual(['trv_1', 'trv_2']);
    expect(t.state().profiles).toHaveLength(2);
    expect(seen).toEqual(['abc']);
    expect(t.emitted('http:request').every((e) => e.payload.tag === 'travelers')).toBe(true);
  });

  it('accepts a Page answer and rejects a malformed one', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/me/travelers`, () =>
        HttpResponse.json({
          data: { items: [{ id: 'p1', ...ADULT }, { nope: true }], hasMore: false },
        })
      )
    );
    expect((await t.travelers.list()).map((p) => p.id)).toEqual(['p1']);
    server.use(http.get(`${BASE}/v1/me/travelers`, () => HttpResponse.json({ data: 'oops' })));
    const error = await rejection(() => t.travelers.list({ fresh: true }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
    expect(t.state().profiles.map((p) => p.id)).toEqual(['p1']);
  });

  it('maps problem documents to SdkError subclasses and leaves the state alone', async () => {
    const t = setup({
      backend: { scenarios: { 'travelers.list': 'rate-limited' }, retryAfterSec: 0 },
    });
    const limited = await rejection(() => t.travelers.list());
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryAfterMs).toBe(0);
    expect(limited.problem).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });

    const failed = await rejection(() =>
      t.travelers.list({}, { headers: { 'X-Mock-Scenario': 'server-error' } })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed.status).toBe(500);
    expect(failed.retryable).toBe(true);
    expect(failed.requestId).toBeTruthy();
  });
});

describe('profile requests', () => {
  it('never reach the HTTP cache, whatever the caller asks (profiles are PII)', async () => {
    const t = setup();
    const cache = { cache: { ttlMs: 60_000 } };
    await t.travelers.list({}, cache);
    await t.travelers.list({ fresh: true }, cache);
    t.store.reset('travelers');
    await t.travelers.get('trv_1', cache);
    // every call went to the network and nothing of it was written to storage
    expect(calls(t)).toEqual([
      'GET /v1/me/travelers',
      'GET /v1/me/travelers',
      'GET /v1/me/travelers/trv_1',
    ]);
    expect(t.emitted('http:request').some((e) => e.payload.fromCache)).toBe(false);
    expect(t.storage.keys().filter((k) => k.startsWith('cache:'))).toEqual([]);
    const stored = JSON.stringify(t.storage.keys().map((k) => t.storage.get(k)));
    expect(stored).not.toContain('N4518723');
    expect(stored).not.toContain('Sharma');
    // the reference lists, which are public, do use it
    await t.travelers.loyalty.programmes();
    expect(t.storage.keys().filter((k) => k.startsWith('cache:'))).toHaveLength(1);
  });

  it("are sent once: a failed create is not retried behind the caller's back", async () => {
    const t = setup({ backend: { scenarios: { 'travelers.create': 'unavailable' } } });
    const error = await rejection(() => t.travelers.create({ ...PRIYA }, { retries: 2 }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    expect(calls(t)).toEqual(['POST /v1/me/travelers']);
    expect(t.emitted('http:retry')).toEqual([]);
    expect(t.db.collection('travelers').size).toBe(3);
  });
});

describe('travelers.get', () => {
  it('answers from the store, fetching only a profile it does not hold', async () => {
    const t = setup();
    const fetched = await t.travelers.get('trv_2');
    expect(fetched).toMatchObject({ id: 'trv_2', firstName: 'Aarav' });
    expect(t.state()).toMatchObject({ loaded: false });
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_2']);
    await t.travelers.get(' trv_2 ');
    expect(calls(t)).toEqual(['GET /v1/me/travelers/trv_2']);

    // a later list replaces the partial cache
    await t.travelers.list();
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3']);
  });

  it('rejects an empty id locally and an unknown one with NotFoundError', async () => {
    const t = setup();
    const local = await rejection(() => t.travelers.get('  '));
    expect(local).toBeInstanceOf(ValidationError);
    expect(paths(local)).toEqual(['id:required']);
    expect(calls(t)).toEqual([]);
    const missing = await rejection(() => t.travelers.get('trv_missing'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.problem.type).toBe('https://api.ota.com/problems/not-found');
  });
});

// ── create / update / remove / setDefault ────────────────────────────────────────────────────────

describe('travelers.create', () => {
  it('saves a profile, appends it to the store and emits travelers:changed', async () => {
    const t = setup();
    await t.travelers.list();
    const created = await t.travelers.create({
      firstName: 'Priya',
      lastName: 'Sharma',
      gender: 'F',
      dob: '1990-07-23',
      relation: 'spouse',
      documents: [
        { ...PASSPORT },
        { type: 'visa', number: 'V1234567', issuingCountry: 'US', expiry: '2030-01-01' },
      ],
      loyalty: [{ airline: 'BA', number: '12345678' }],
    });
    expect(created).toMatchObject({
      id: 'trv_4',
      type: 'ADT',
      relation: 'spouse',
      isDefault: false,
    });
    expect(created.documents.every((d) => typeof d.id === 'string')).toBe(true);
    expect(created.updatedAt).toBe('2026-12-14T10:00:00Z');
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3', 'trv_4']);
    expect(t.emitted('travelers:changed').map((e) => e.payload)).toMatchObject([
      { type: 'travelers:changed', reason: 'created', id: 'trv_4', ids: ['trv_4'] },
    ]);
    expect(t.db.collection('travelers').get('trv_4')).toMatchObject({ firstName: 'Priya' });
  });

  it('derives the passenger type from the date of birth and moves the default', async () => {
    const t = setup();
    await t.travelers.list();
    const baby = await t.travelers.create({
      firstName: 'Kabir',
      lastName: 'Sharma',
      gender: 'M',
      dob: '2026-01-10',
      isDefault: true,
      id: 'ignored',
      updatedAt: 'ignored',
    });
    expect(baby).toMatchObject({ id: 'trv_4', type: 'INF', isDefault: true });
    expect(
      t
        .state()
        .profiles.filter((p) => p.isDefault)
        .map((p) => p.id)
    ).toEqual(['trv_4']);
  });

  it('accepts names in any alphabet (the itinerary rules apply at checkout)', async () => {
    const t = setup();
    const saved = await t.travelers.create({
      firstName: 'Zoë',
      lastName: 'Müller-Østergård',
      secondLastName: 'Nuñez',
      gender: 'F',
      dob: '1991-01-01',
    });
    expect(saved).toMatchObject({ firstName: 'Zoë', lastName: 'Müller-Østergård', type: 'ADT' });
    const slot = { id: 's1', type: 'ADT', index: 0 };
    const atCheckout = t.travelers.validate(t.travelers.toTraveler(saved, slot), {
      slot,
      travelDate: '2027-03-10',
    });
    expect(atCheckout.issues.map((i) => `${i.path}:${i.code}`).sort()).toEqual([
      'firstName:name',
      'lastName:name',
      'secondLastName:name',
    ]);
    expect(
      t.travelers.validate(t.travelers.toTraveler(saved, slot), {
        slot,
        travelDate: '2027-03-10',
        requirements: { nameRules: { maxLength: 60, charset: 'any' } },
      }).valid
    ).toBe(true);
  });

  it('validates before any request', async () => {
    const t = setup();
    const error = await rejection(() =>
      t.travelers.create({
        firstName: ' ',
        lastName: 'Sharma3',
        gender: 'Q',
        dob: '2999-01-01',
        type: 'XYZ',
        relation: 'x'.repeat(41),
        isDefault: 'yes',
        documents: [
          { type: 'passport', number: 'Z123', issuingCountry: 'IN', expiry: '2020-01-01' },
        ],
        loyalty: [
          { airline: 'BA', number: '12345678' },
          { airline: 'ba', number: '87654321' },
        ],
        assistance: ['needs a wheelchair'],
        mealPref: 'no nuts please',
      })
    );
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(paths(error)).toEqual(
      expect.arrayContaining([
        'firstName:required',
        'lastName:name',
        'gender:enum',
        'dob:past',
        'type:enum',
        'relation:maxLength',
        'isDefault:type',
        'documents[0].number:passport',
        'documents[0].expiry:future',
        'loyalty[1].airline:duplicate',
        'assistance[0]:assistanceCode',
        'mealPref:mealCode',
      ])
    );
    expect(error.issues.every((i) => i.message === `validation.${i.code}`)).toBe(true);
    // an error is logged and reported: it names the fields, never what the customer typed
    const reported = JSON.stringify([error.message, error.issues, error.details, error.toJSON()]);
    for (const typed of ['Z123', 'Sharma3', 'needs a wheelchair', 'no nuts please', '87654321']) {
      expect(reported).not.toContain(typed);
    }
    expect(await rejection(() => t.travelers.create(null))).toBeInstanceOf(ValidationError);
    expect(calls(t)).toEqual([]);
    expect(t.emitted('travelers:changed')).toEqual([]);
  });

  it('maps a duplicate to ConflictError and a backend 422 to UnprocessableError', async () => {
    const t = setup();
    const duplicate = await rejection(() => t.travelers.create({ ...ADULT, type: undefined }));
    expect(duplicate).toBeInstanceOf(ConflictError);
    expect(duplicate.details).toMatchObject({ existingId: 'trv_1' });

    server.use(
      http.post(`${BASE}/v1/me/travelers`, () =>
        HttpResponse.json(
          {
            type: 'https://api.ota.com/problems/validation-failed',
            title: 'Validation failed',
            status: 422,
            detail: 'lastName is not accepted',
            code: 'VALIDATION_FAILED',
            requestId: 'req_1',
            errors: [{ code: 'pattern', detail: 'not accepted', source: { pointer: '/lastName' } }],
          },
          {
            status: 422,
            headers: { 'Content-Type': 'application/problem+json', 'X-Request-Id': 'req_1' },
          }
        )
      )
    );
    const refused = await rejection(() => t.travelers.create({ ...ADULT, firstName: 'Vikram' }));
    expect(refused).toBeInstanceOf(UnprocessableError);
    expect(refused.fieldErrors).toEqual({ lastName: ['not accepted'] });
    expect(refused.requestId).toBe('req_1');
    expect(t.state().profiles).toEqual([]);
    expect(t.emitted('travelers:changed')).toEqual([]);
  });
});

describe('travelers.update', () => {
  it('patches a profile, stores the answer and emits travelers:changed', async () => {
    const t = setup();
    await t.travelers.list();
    const updated = await t.travelers.update('trv_2', { middleName: 'Dev', mealPref: null });
    expect(updated).toMatchObject({ id: 'trv_2', middleName: 'Dev', firstName: 'Aarav' });
    expect(updated).not.toHaveProperty('mealPref');
    expect(t.state().profiles[1]).toMatchObject({ middleName: 'Dev' });
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3']);
    expect(t.emitted('travelers:changed').map((e) => e.payload)).toMatchObject([
      { reason: 'updated', id: 'trv_2', ids: ['trv_2'] },
    ]);
    expect(calls(t)).toContain('PATCH /v1/me/travelers/trv_2');
  });

  it('reports only the patched fields, on top of the cached profile', async () => {
    const t = setup();
    await t.travelers.list();
    // the passport on file expires before "today": it must not block an unrelated change
    t.store.set('travelers', (s) => ({
      ...s,
      profiles: s.profiles.map((p) =>
        p.id === 'trv_1' ? { ...p, documents: [{ ...p.documents[0], expiry: '2020-01-01' }] } : p
      ),
    }));
    await expect(t.travelers.update('trv_1', { title: 'Dr' })).resolves.toMatchObject({
      title: 'Dr',
    });

    const error = await rejection(() =>
      t.travelers.update('trv_1', { firstName: 'R0han', gender: null, email: 'nope' })
    );
    expect(error).toBeInstanceOf(ValidationError);
    expect(paths(error).sort()).toEqual(['email:email', 'firstName:name', 'gender:required']);

    // re-sending the expired document unchanged is fine, changing its expiry to a past date is not
    const [onFile] = t.state().profiles[0].documents;
    expect(
      paths(
        await rejection(() =>
          t.travelers.update('trv_1', { documents: [{ ...onFile, expiry: '2022-01-01' }] })
        )
      )
    ).toEqual(['documents[0].expiry:future']);
  });

  it('rejects an empty id or patch locally and an unknown profile with NotFoundError', async () => {
    const t = setup();
    expect(paths(await rejection(() => t.travelers.update('', { title: 'Dr' })))).toEqual([
      'id:required',
    ]);
    expect(paths(await rejection(() => t.travelers.update('trv_1', {})))).toEqual([
      'patch:required',
    ]);
    expect(paths(await rejection(() => t.travelers.update('trv_1', { id: 'x' })))).toEqual([
      'patch:required',
    ]);
    expect(paths(await rejection(() => t.travelers.update('trv_1', [])))).toEqual(['patch:type']);
    // without a cached profile only the patch itself is checked
    expect(
      paths(
        await rejection(() => t.travelers.update('trv_1', { firstName: '', dob: '1988-04-31' }))
      )
    ).toEqual(['firstName:required', 'dob:date']);
    expect(calls(t)).toEqual([]);
    expect(await rejection(() => t.travelers.update('trv_9', { title: 'Dr' }))).toBeInstanceOf(
      NotFoundError
    );
    expect(t.emitted('travelers:changed')).toEqual([]);
  });
});

describe('travelers.remove', () => {
  it('deletes the profile, drops it from the store and emits travelers:changed', async () => {
    const t = setup();
    await t.travelers.list();
    await expect(t.travelers.remove('trv_2')).resolves.toBeUndefined();
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_3']);
    expect(t.db.collection('travelers').has('trv_2')).toBe(false);
    expect(t.emitted('travelers:changed').map((e) => e.payload)).toMatchObject([
      { reason: 'removed', id: 'trv_2', ids: ['trv_2'] },
    ]);
    expect(await rejection(() => t.travelers.remove('trv_2'))).toBeInstanceOf(NotFoundError);
    expect(paths(await rejection(() => t.travelers.remove(null)))).toEqual(['id:required']);
    expect(t.emitted('travelers:changed')).toHaveLength(1);
  });
});

describe('a profile the backend no longer knows', () => {
  it('is dropped from the store when remove, update or setDefault answer 404', async () => {
    const attempts = {
      remove: (t) => t.travelers.remove('trv_2'),
      update: (t) => t.travelers.update('trv_2', { middleName: 'Dev' }),
      setDefault: (t) => t.travelers.setDefault('trv_2'),
    };
    for (const [name, attempt] of Object.entries(attempts)) {
      const t = setup();
      await t.travelers.list();
      // deleted somewhere else (another tab, another device)
      t.db.collection('travelers').delete('trv_2');
      expect(await rejection(() => attempt(t)), name).toBeInstanceOf(NotFoundError);
      expect(
        t.state().profiles.map((p) => p.id),
        name
      ).toEqual(['trv_1', 'trv_3']);
      expect(t.emitted('travelers:changed').map((e) => e.payload)).toMatchObject([
        { reason: 'removed', id: 'trv_2', ids: ['trv_2'] },
      ]);
      // nothing left to drop the second time
      expect(await rejection(() => attempt(t))).toBeInstanceOf(NotFoundError);
      expect(t.emitted('travelers:changed')).toHaveLength(1);
    }
  });

  it('is kept when the failure says nothing about it', async () => {
    const t = setup();
    await t.travelers.list();
    const failing = { headers: { 'X-Mock-Scenario': 'server-error' } };
    expect(await rejection(() => t.travelers.remove('trv_2', failing))).toBeInstanceOf(ApiError);
    // a missing document is not a missing profile
    expect(await rejection(() => t.travelers.documents.remove('trv_1', 'doc_9'))).toBeInstanceOf(
      NotFoundError
    );
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3']);
    expect(t.emitted('travelers:changed')).toEqual([]);
  });
});

describe('travelers.setDefault', () => {
  it('moves the default flag in the store without emitting travelers:changed', async () => {
    const t = setup();
    await t.travelers.list();
    await expect(t.travelers.setDefault('trv_2')).resolves.toBeUndefined();
    expect(t.state().profiles.map((p) => [p.id, p.isDefault])).toEqual([
      ['trv_1', false],
      ['trv_2', true],
      ['trv_3', false],
    ]);
    expect(calls(t)).toContain('POST /v1/me/travelers/trv_2/default');
    expect(t.emitted('travelers:changed')).toEqual([]);
    expect(await rejection(() => t.travelers.setDefault('trv_9'))).toBeInstanceOf(NotFoundError);
    expect(paths(await rejection(() => t.travelers.setDefault('')))).toEqual(['id:required']);
  });

  it('falls back to local flags when the backend answers nothing, and takes a list answer', async () => {
    const t = setup();
    await t.travelers.list();
    server.use(
      http.post(
        `${BASE}/v1/me/travelers/:id/default`,
        () => new HttpResponse(null, { status: 204 })
      )
    );
    await t.travelers.setDefault('trv_3');
    expect(
      t
        .state()
        .profiles.filter((p) => p.isDefault)
        .map((p) => p.id)
    ).toEqual(['trv_3']);
    server.use(
      http.post(`${BASE}/v1/me/travelers/:id/default`, () =>
        HttpResponse.json({ data: [{ id: 'trv_2', ...CHILD, isDefault: true }] })
      )
    );
    await t.travelers.setDefault('trv_2');
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_2']);
  });
});

describe('travelers.setDefault (profile not in the store)', () => {
  it('leaves no stale default behind when the backend answers nothing', async () => {
    const t = setup();
    // only the old default is cached
    await t.travelers.get('trv_1');
    server.use(
      http.post(
        `${BASE}/v1/me/travelers/:id/default`,
        () => new HttpResponse(null, { status: 204 })
      )
    );
    await t.travelers.setDefault('trv_2');
    expect(t.state().profiles.map((p) => [p.id, p.isDefault])).toEqual([['trv_1', false]]);
    expect(t.emitted('travelers:changed')).toEqual([]);
  });
});

// ── documents ────────────────────────────────────────────────────────────────────────────────────

describe('travelers.documents', () => {
  it('adds, updates and removes a document, storing the updated profile each time', async () => {
    const t = setup();
    await t.travelers.list();
    const added = await t.travelers.documents.add('trv_3', { ...PASSPORT, id: 'client-made' });
    expect(added.id).toBe('trv_3');
    expect(added.documents).toHaveLength(1);
    const docId = added.documents[0].id;
    expect(docId).not.toBe('client-made');
    expect(t.state().profiles[2].documents[0]).toMatchObject({ number: 'M1234567' });

    const updated = await t.travelers.documents.update('trv_3', docId, { expiry: '2032-06-30' });
    expect(updated.documents[0]).toMatchObject({
      id: docId,
      expiry: '2032-06-30',
      number: 'M1234567',
    });
    expect(t.state().profiles[2].documents[0].expiry).toBe('2032-06-30');

    const removed = await t.travelers.documents.remove('trv_3', docId);
    expect(removed.documents).toEqual([]);
    expect(t.state().profiles[2].documents).toEqual([]);

    expect(t.emitted('travelers:changed').map((e) => e.payload)).toMatchObject([
      { reason: 'documents', id: 'trv_3', ids: ['trv_3'] },
      { reason: 'documents', id: 'trv_3' },
      { reason: 'documents', id: 'trv_3' },
    ]);
    expect(calls(t).slice(1)).toEqual([
      'POST /v1/me/travelers/trv_3/documents',
      `PATCH /v1/me/travelers/trv_3/documents/${docId}`,
      `DELETE /v1/me/travelers/trv_3/documents/${docId}`,
    ]);
  });

  it('validates a document before any request', async () => {
    const t = setup();
    await t.travelers.list();
    const error = await rejection(() =>
      t.travelers.documents.add('trv_3', {
        type: 'licence',
        number: '',
        issuingCountry: 'IND',
        expiry: '2020-01-01',
        birthCountry: 'India',
        issuanceLocation: 'x'.repeat(36),
        holder: 'yes',
      })
    );
    expect(error).toBeInstanceOf(ValidationError);
    expect(paths(error)).toEqual(
      expect.arrayContaining([
        'type:enum',
        'number:required',
        'issuingCountry:pattern',
        'expiry:future',
        'birthCountry:pattern',
        'issuanceLocation:maxLength',
        'holder:type',
      ])
    );
    // a patch is checked against the document on file: this number is not an Indian passport number
    expect(
      paths(
        await rejection(() => t.travelers.documents.update('trv_1', 'doc_1', { number: 'Z123' }))
      )
    ).toEqual(['number:passport']);
    expect(
      paths(await rejection(() => t.travelers.documents.update('trv_1', 'doc_1', {})))
    ).toEqual(['patch:required']);
    expect(paths(await rejection(() => t.travelers.documents.add('', { ...PASSPORT })))).toEqual([
      'travelerId:required',
    ]);
    expect(paths(await rejection(() => t.travelers.documents.remove('trv_1', '')))).toEqual([
      'docId:required',
    ]);
    expect(calls(t)).toEqual(['GET /v1/me/travelers']);
  });

  it('maps backend failures: unknown profile or document, duplicate document', async () => {
    const t = setup();
    expect(
      await rejection(() => t.travelers.documents.add('trv_9', { ...PASSPORT }))
    ).toBeInstanceOf(NotFoundError);
    expect(await rejection(() => t.travelers.documents.remove('trv_1', 'doc_9'))).toBeInstanceOf(
      NotFoundError
    );
    const duplicate = await rejection(() =>
      t.travelers.documents.add('trv_1', {
        type: 'passport',
        number: 'N4518723',
        issuingCountry: 'IN',
        expiry: '2031-05-31',
      })
    );
    expect(duplicate).toBeInstanceOf(ConflictError);
    expect(t.emitted('travelers:changed')).toEqual([]);
  });

  it('reads the profile back when the backend answers the document alone', async () => {
    const t = setup();
    server.use(
      http.post(`${BASE}/v1/me/travelers/:id/documents`, () =>
        HttpResponse.json({ data: { id: 'doc_x', ...PASSPORT } }, { status: 201 })
      )
    );
    const profile = await t.travelers.documents.add('trv_2', { ...PASSPORT });
    expect(profile).toMatchObject({ id: 'trv_2', firstName: 'Aarav' });
    expect(calls(t)).toEqual([
      'POST /v1/me/travelers/trv_2/documents',
      'GET /v1/me/travelers/trv_2',
    ]);
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_2']);
  });
});

describe('travelers.documents (read-back)', () => {
  it('marks the list not loaded when the changed profile cannot be read back', async () => {
    const t = setup();
    await t.travelers.list();
    server.use(
      http.post(`${BASE}/v1/me/travelers/:id/documents`, () =>
        HttpResponse.json({ data: { id: 'doc_x', ...PASSPORT } }, { status: 201 })
      ),
      http.get(`${BASE}/v1/me/travelers/trv_2`, () => HttpResponse.error())
    );
    const error = await rejection(() => t.travelers.documents.add('trv_2', { ...PASSPORT }));
    expect(error).toBeInstanceOf(NetworkError);
    // the document was saved but the store could not be told: the next list() asks the backend
    expect(t.state().loaded).toBe(false);
    server.resetHandlers();
    server.use(...createHandlers({ db: t.db, now: () => NOW }));
    await t.travelers.list();
    expect(calls(t).filter((c) => c === 'GET /v1/me/travelers')).toHaveLength(2);
    expect(t.state().loaded).toBe(true);
  });
});

// ── loyalty ──────────────────────────────────────────────────────────────────────────────────────

describe('travelers.loyalty', () => {
  it('lists the programmes once, then from memory, then again after a day', async () => {
    let clock = NOW;
    const t = setup({ now: () => clock });
    const programmes = await t.travelers.loyalty.programmes();
    expect(programmes).toContainEqual({
      airline: 'BA',
      name: 'The British Airways Club',
      pattern: '^[0-9]{8}$',
    });
    programmes.length = 0;
    expect((await t.travelers.loyalty.programmes()).length).toBeGreaterThan(5);
    expect(calls(t)).toEqual(['GET /v1/loyalty-programmes']);
    expect(t.emitted('http:request')[0].payload.tag).toBe('travelers.reference');

    clock += DAY_MS + 1;
    await t.travelers.loyalty.programmes();
    expect(calls(t)).toEqual(['GET /v1/loyalty-programmes', 'GET /v1/loyalty-programmes']);
    // cache: false always goes to the network
    await t.travelers.loyalty.programmes({ cache: false });
    expect(calls(t)).toHaveLength(3);
    // labels come in the locale of the request: another locale is another list
    t.store.set('prefs', { locale: 'fr-FR' });
    await t.travelers.loyalty.programmes();
    await t.travelers.loyalty.programmes();
    expect(calls(t)).toHaveLength(4);
  });

  it('serves a new module from the HTTP cache of the same storage', async () => {
    const t = setup();
    await t.travelers.loyalty.programmes();
    const again = createTravelersModule(t.ctx);
    expect((await again.loyalty.programmes()).length).toBeGreaterThan(5);
    expect(calls(t)).toEqual(['GET /v1/loyalty-programmes']);
    expect(t.emitted('http:request').filter((e) => e.payload.fromCache)).toHaveLength(1);
    again.destroy();
  });

  it('adds an account after checking the programme pattern, without travelers:changed', async () => {
    const t = setup();
    await t.travelers.list();
    const bad = await rejection(() =>
      t.travelers.loyalty.add('trv_1', { airline: 'ba', number: '12AB' })
    );
    expect(bad).toBeInstanceOf(ValidationError);
    expect(bad.issues).toMatchObject([
      { path: 'number', code: 'loyaltyNumber', params: { airline: 'BA', pattern: '^[0-9]{8}$' } },
    ]);
    expect(calls(t)).toEqual(['GET /v1/me/travelers', 'GET /v1/loyalty-programmes']);

    const profile = await t.travelers.loyalty.add('trv_1', { airline: 'ba', number: '1234 5678' });
    expect(profile.loyalty).toEqual([
      { airline: 'AI', programme: 'Maharaja Club', number: 'AI12345678' },
      { airline: 'BA', programme: 'The British Airways Club', number: '1234 5678' },
    ]);
    expect(t.state().profiles[0].loyalty).toHaveLength(2);
    expect(calls(t)).toEqual([
      'GET /v1/me/travelers',
      'GET /v1/loyalty-programmes',
      'POST /v1/me/travelers/trv_1/loyalty',
    ]);
    expect(t.emitted('travelers:changed')).toEqual([]);
  });

  it('validates the account shape before any request', async () => {
    const t = setup();
    const error = await rejection(() =>
      t.travelers.loyalty.add('trv_1', { airline: 'BAW', number: '1', programme: 'x'.repeat(61) })
    );
    expect(paths(error)).toEqual(['airline:pattern', 'number:minLength', 'programme:maxLength']);
    expect(paths(await rejection(() => t.travelers.loyalty.add('trv_1', {})))).toEqual([
      'airline:required',
      'number:required',
    ]);
    expect(paths(await rejection(() => t.travelers.loyalty.add('trv_1', 'BA')))).toEqual([
      'account:type',
    ]);
    expect(paths(await rejection(() => t.travelers.loyalty.remove('trv_1', 'BAW')))).toEqual([
      'airline:pattern',
    ]);
    expect(paths(await rejection(() => t.travelers.loyalty.remove('trv_1', '')))).toEqual([
      'airline:required',
    ]);
    expect(calls(t)).toEqual([]);
  });

  it('refuses an eleventh account locally', async () => {
    const t = setup();
    await t.travelers.list();
    const airlines = ['AA', 'AF', 'BA', 'EK', 'LH', 'QR', 'SQ', 'UA', '6E', 'AI'];
    t.store.set('travelers', (s) => ({
      ...s,
      profiles: s.profiles.map((p) =>
        p.id === 'trv_1'
          ? { ...p, loyalty: airlines.map((airline) => ({ airline, number: '11' })) }
          : p
      ),
    }));
    const full = await rejection(() =>
      t.travelers.loyalty.add('trv_1', { airline: 'TK', number: '123456' })
    );
    expect(paths(full)).toEqual(['loyalty:maxLength']);
    // a local verdict: neither the programme lookup nor the account is sent
    expect(calls(t)).toEqual(['GET /v1/me/travelers']);
  });

  it('still sends the account when the programme lookup fails, and maps the backend verdict', async () => {
    const t = setup({ backend: { scenarios: { 'travelers.loyalty.programmes': 'server-error' } } });
    const refused = await rejection(() =>
      t.travelers.loyalty.add('trv_1', { airline: 'BA', number: '12AB' })
    );
    expect(refused).toBeInstanceOf(UnprocessableError);
    expect(refused.fieldErrors).toHaveProperty('number');
    expect(calls(t)).toEqual(['GET /v1/loyalty-programmes', 'POST /v1/me/travelers/trv_1/loyalty']);
  });

  it('removes the account of an airline', async () => {
    const t = setup();
    await t.travelers.list();
    const profile = await t.travelers.loyalty.remove('trv_1', 'ai', { query: { trace: '1' } });
    expect(profile.loyalty).toEqual([]);
    expect(t.state().profiles[0].loyalty).toEqual([]);
    expect(calls(t)[1]).toMatch(/^DELETE \/v1\/me\/travelers\/trv_1\/loyalty\?/);
    expect(calls(t)[1]).toContain('airline=AI');
    expect(calls(t)[1]).toContain('trace=1');
    expect(await rejection(() => t.travelers.loyalty.remove('trv_1', 'AI'))).toBeInstanceOf(
      NotFoundError
    );
    expect(t.emitted('travelers:changed')).toEqual([]);
  });
});

// ── import ───────────────────────────────────────────────────────────────────────────────────────

describe('travelers.importFromBooking', () => {
  it('saves the travelers of a booking as profiles and emits travelers:changed', async () => {
    const t = setup();
    t.db.collection('bookings').set('bkg_7', {
      id: 'bkg_7',
      travelers: [
        { id: 'p1', slotId: 's1', ...ADULT, loyalty: [{ airline: 'BA', number: '12345678' }] },
        {
          id: 'p2',
          slotId: 's2',
          type: 'ADT',
          firstName: 'Priya',
          lastName: 'Sharma',
          gender: 'F',
          dob: '1990-07-23',
        },
      ],
    });
    await t.travelers.list();
    const imported = await t.travelers.importFromBooking('bkg_7');
    expect(imported.map((p) => [p.id, p.firstName])).toEqual([
      ['trv_1', 'Rohan'],
      ['trv_4', 'Priya'],
    ]);
    expect(imported[0].loyalty.map((a) => a.airline)).toEqual(['AI', 'BA']);
    expect(imported[1]).not.toHaveProperty('slotId');
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3', 'trv_4']);
    expect(t.state().profiles[0].loyalty).toHaveLength(2);
    expect(t.emitted('travelers:changed').map((e) => e.payload)).toMatchObject([
      { reason: 'imported', ids: ['trv_1', 'trv_4'] },
    ]);
  });

  it('imports only the selected travelers and skips the request for an empty selection', async () => {
    const t = setup();
    const bodies = [];
    t.http.hooks.on('beforeRequest', (ctx) => bodies.push(ctx.spec.body));
    const imported = await t.travelers.importFromBooking('bkg_sample', { select: ['2', ' 2 '] });
    expect(imported).toHaveLength(1);
    expect(imported[0]).toMatchObject({ firstName: 'PRIYA', lastName: 'SHARMA', type: 'ADT' });
    expect(bodies).toEqual([{ bookingId: 'bkg_sample', select: ['2'] }]);

    await expect(t.travelers.importFromBooking('bkg_sample', { select: [] })).resolves.toEqual([]);
    expect(calls(t)).toEqual(['POST /v1/me/travelers/import']);
    expect(t.emitted('travelers:changed')).toHaveLength(1);
  });

  it('validates its arguments and maps backend failures', async () => {
    const t = setup();
    expect(paths(await rejection(() => t.travelers.importFromBooking('')))).toEqual([
      'bookingId:required',
    ]);
    expect(
      paths(await rejection(() => t.travelers.importFromBooking('bkg_sample', { select: 'all' })))
    ).toEqual(['select:type']);
    expect(
      paths(
        await rejection(() => t.travelers.importFromBooking('bkg_sample', { select: ['1', ''] }))
      )
    ).toEqual(['select:type']);
    expect(calls(t)).toEqual([]);
    expect(await rejection(() => t.travelers.importFromBooking('bkg_nope'))).toBeInstanceOf(
      NotFoundError
    );
    const unknown = await rejection(() =>
      t.travelers.importFromBooking('bkg_sample', { select: ['99'] })
    );
    expect(unknown).toBeInstanceOf(UnprocessableError);
    expect(unknown.fieldErrors).toHaveProperty('select.0');
    expect(t.emitted('travelers:changed')).toEqual([]);
  });
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

describe('travelers.ageAt / paxTypeFor', () => {
  it('computes completed years and the passenger type on a date', () => {
    const { travelers } = setup();
    expect(travelers.ageAt('2018-02-05', '2027-02-04')).toBe(8);
    expect(travelers.ageAt('2018-02-05', '2027-02-05')).toBe(9);
    expect(travelers.paxTypeFor('2025-04-01', '2027-03-31')).toBe('INF');
    expect(travelers.paxTypeFor('2025-04-01', '2027-04-01')).toBe('CHD');
    expect(travelers.paxTypeFor('2015-03-20', '2027-03-19')).toBe('CHD');
    expect(travelers.paxTypeFor('2015-03-20', '2027-03-20')).toBe('ADT');
    expect(travelers.paxTypeFor('2020-01-01', '2027-01-01', { infantMax: 2, childMax: 6 })).toBe(
      'ADT'
    );
    expect(() => travelers.ageAt('nope', '2027-01-01')).toThrow(ValidationError);
    expect(() => travelers.paxTypeFor('2028-01-01', '2027-01-01')).toThrow(ValidationError);
  });
});

describe('travelers.suggestFor', () => {
  it('returns the profiles whose age on the travel date fits the slot type', async () => {
    const t = setup();
    await t.travelers.list();
    const ids = (slotType, date, rules) =>
      t.travelers.suggestFor({ id: 'sx', type: slotType, index: 0 }, date, rules).map((p) => p.id);
    expect(ids('ADT', '2027-03-10')).toEqual(['trv_1']);
    expect(ids('CHD', '2027-03-10')).toEqual(['trv_2']);
    expect(ids('INF', '2027-03-10')).toEqual(['trv_3']);
    expect(ids('INS', '2027-03-10')).toEqual(['trv_3']);
    expect(ids('YTH', '2027-03-10')).toEqual(['trv_1']);
    expect(ids('SRC', '2027-03-10')).toEqual([]);
    expect(ids('SRC', '2048-04-12')).toEqual(['trv_1']);
    // the infant has turned two by then, the child is still under twelve
    expect(ids('INF', '2028-10-01')).toEqual([]);
    expect(ids('CHD', '2028-10-01')).toEqual(['trv_2', 'trv_3']);
    expect(ids('CHD', '2027-03-10', { infantMax: 2, childMax: 8 })).toEqual([]);
    // copies, never the stored objects
    const [copy] = t.travelers.suggestFor({ id: 'sx', type: 'ADT', index: 0 }, '2027-03-10');
    copy.firstName = 'Changed';
    expect(t.state().profiles[0].firstName).toBe('Rohan');
  });

  it('puts profiles no other slot uses first, the default first among equals', async () => {
    const t = setup();
    await t.travelers.list();
    await t.travelers.create({
      firstName: 'Priya',
      lastName: 'Sharma',
      gender: 'F',
      dob: '1990-07-23',
    });
    await t.travelers.create({
      firstName: 'Vikram',
      lastName: 'Sharma',
      gender: 'M',
      dob: '1960-01-02',
    });
    const slot = { id: 's2', type: 'ADT', index: 1 };
    const ids = () => t.travelers.suggestFor(slot, '2027-03-10').map((p) => p.id);
    expect(ids()).toEqual(['trv_1', 'trv_4', 'trv_5']);

    // slot s1 of the current itinerary holds the default traveler
    t.store.registerSlice('itinerary', {
      initial: {
        current: {
          id: 'itn_1',
          slots: [{ id: 's1', type: 'ADT', index: 0, travelerId: 'trv_1' }, slot],
        },
        travelers: [],
      },
    });
    expect(ids()).toEqual(['trv_4', 'trv_5', 'trv_1']);
    // a draft of another slot counts too; the slot's own draft does not
    t.travelers.drafts.save('s3', { id: 'trv_4', firstName: 'Priya' });
    t.travelers.drafts.save('s2', { id: 'trv_5' });
    expect(ids()).toEqual(['trv_5', 'trv_1', 'trv_4']);
    // travelers already set on the itinerary
    t.store.set('itinerary', (s) => ({ ...s, travelers: [{ id: 'trv_5', slotId: 's9' }] }));
    expect(ids()).toEqual(['trv_1', 'trv_4', 'trv_5']);
  });

  it('rejects a slot without a type or a malformed date', () => {
    const { travelers } = setup();
    expect(() => travelers.suggestFor({ id: 's1' }, '2027-03-10')).toThrow(ValidationError);
    expect(() => travelers.suggestFor({ id: 's1', type: 'ADT' }, '10/03/2027')).toThrow(
      ValidationError
    );
    expect(() => travelers.suggestFor({ id: 's1', type: 'ADT' })).toThrow(ValidationError);
  });
});

describe('travelers.toTraveler', () => {
  it('maps a profile into a booking traveler for the slot', async () => {
    const t = setup();
    const [profile] = await t.travelers.list();
    const traveler = t.travelers.toTraveler(
      { ...profile, associatedAdultId: 'old' },
      { id: 's2', type: 'SRC', index: 1 }
    );
    expect(traveler).toMatchObject({ id: 'trv_1', slotId: 's2', type: 'SRC', firstName: 'Rohan' });
    for (const key of ['isDefault', 'relation', 'updatedAt', 'associatedAdultId']) {
      expect(traveler).not.toHaveProperty(key);
    }
    expect(traveler.documents).toEqual(profile.documents);
    expect(traveler.documents).not.toBe(profile.documents);
    expect(traveler.loyalty).toEqual(profile.loyalty);
    traveler.documents[0].number = 'X';
    expect(profile.documents[0].number).toBe('N4518723');
    // the result is a valid traveler for an international trip
    expect(
      t.travelers.validate(t.travelers.toTraveler(profile, { id: 's1', type: 'ADT', index: 0 }), {
        slot: { id: 's1', type: 'ADT' },
        travelDate: '2027-03-10',
        international: true,
      })
    ).toEqual({ valid: true, issues: [] });
  });

  it('rejects a missing profile or an unusable slot', () => {
    const { travelers } = setup();
    expect(() => travelers.toTraveler(null, { id: 's1', type: 'ADT' })).toThrow(ValidationError);
    expect(() => travelers.toTraveler({ ...ADULT }, { type: 'ADT' })).toThrow(ValidationError);
    expect(() => travelers.toTraveler({ ...ADULT }, { id: 's1', type: 'XXX' })).toThrow(
      ValidationError
    );
  });
});

describe('inputs', () => {
  /** Freeze `value` and everything in it: any write to it throws in a module. */
  const frozen = (value) => {
    if (value && typeof value === 'object') {
      Object.values(value).forEach(frozen);
      Object.freeze(value);
    }
    return value;
  };

  it('are never changed: profiles, patches, drafts, travelers and requirements are read only', async () => {
    const t = setup();
    await t.travelers.list();
    const profile = frozen({
      ...PRIYA,
      documents: [{ ...PASSPORT, id: 'client' }],
      loyalty: [{ airline: 'ba', number: '12345678' }],
      phone: { countryCode: '91', number: '9811012345' },
      id: 'ignored',
    });
    const created = await t.travelers.create(profile);
    await t.travelers.update(created.id, frozen({ middleName: 'Devi', assistance: ['WCHR'] }));
    await t.travelers.documents.add(
      created.id,
      frozen({ type: 'visa', number: 'V1234567', issuingCountry: 'US', expiry: '2030-01-01' })
    );
    await t.travelers.loyalty.add(created.id, frozen({ airline: 'tk', number: 'TK-1' }));
    await t.travelers.importFromBooking('bkg_sample', frozen({ select: [' 2 ', '2'] }));

    const slots = frozen(SLOTS.map((s) => ({ ...s })));
    const requirements = frozen({
      perType: { ADT: { fields: [{ path: 'gender', required: true }], documents: [] } },
      perTraveler: { s1: { fields: [], documents: [{ types: ['passport'], required: false }] } },
      ageRules: { infantMax: 2, childMax: 12, refDate: 'return', infantPerAdult: 1, maxPax: 9 },
      nameRules: { maxLength: 60, charset: 'latin' },
      contact: [],
    });
    const party = frozen([
      { ...ADULT, documents: [{ ...PASSPORT }], loyalty: [{ airline: 'BA', number: '12345678' }] },
      { ...CHILD },
      { ...INFANT },
    ]);
    const context = frozen({
      requirements,
      slots,
      travelDate: '2027-03-10',
      lastTravelDate: '2027-03-20',
      international: true,
    });
    expect(t.travelers.validateAll(party, frozen({ ...CONTACT }), context).valid).toBe(true);
    expect(
      t.travelers.validate(party[0], frozen({ ...context, slot: slots[0], slots: undefined })).valid
    ).toBe(true);
    const traveler = t.travelers.toTraveler(frozen(created), slots[0]);
    traveler.firstName = 'Changed';
    expect(created.firstName).toBe('Priya');
    t.travelers.drafts.save('s1', frozen({ firstName: 'Ro', documents: [{ ...PASSPORT }] }));
    t.travelers.drafts.get('s1').documents[0].number = 'changed';
    expect(t.travelers.drafts.get('s1').documents[0].number).toBe('M1234567');
    expect(t.travelers.suggestFor(slots[0], '2027-03-10', requirements.ageRules).length).toBe(2);
  });
});

// ── validate ─────────────────────────────────────────────────────────────────────────────────────

describe('travelers.validate', () => {
  const issuesOf = (result) => result.issues.map((i) => `${i.path}:${i.code}`);
  const REQUIREMENTS = Object.freeze({
    perType: {
      ADT: {
        fields: [{ path: 'gender', required: true, options: ['M', 'F'] }],
        documents: [
          { types: ['passport', 'national_id', 'visa'], required: true, minValidityMonths: 6 },
        ],
      },
    },
    contact: [],
    apis: true,
    gstAvailable: false,
    ageRules: { infantMax: 2, childMax: 12, refDate: 'departure', infantPerAdult: 1, maxPax: 9 },
    nameRules: { maxLength: 60, charset: 'latin' },
  });

  it('accepts a complete traveler and reports the basics', () => {
    const { travelers } = setup();
    expect(
      travelers.validate(
        { ...ADULT },
        { slot: { id: 's1', type: 'ADT' }, travelDate: '2027-03-10' }
      )
    ).toEqual({ valid: true, issues: [] });
    const result = travelers.validate(
      {
        type: 'CHD',
        firstName: 'Zoë',
        lastName: '',
        gender: 'Q',
        dob: '2030-01-01',
        secondLastName: 'N1',
      },
      { slot: { id: 's1', type: 'ADT' }, travelDate: '2027-03-10' }
    );
    expect(result.valid).toBe(false);
    expect(issuesOf(result)).toEqual(
      expect.arrayContaining([
        'type:enum',
        'firstName:name',
        'lastName:required',
        'gender:enum',
        'dob:past',
        'secondLastName:name',
      ])
    );
    expect(issuesOf(travelers.validate(undefined))).toEqual([':required']);
    expect(issuesOf(travelers.validate('x'))).toEqual([':type']);
  });

  it('takes ages where the age rules say: at departure, or at the last segment for refDate "return"', () => {
    const { travelers } = setup();
    const atDeparture = { requirements: { ageRules: { refDate: 'departure' } } };
    const atReturn = { requirements: { ageRules: { refDate: 'return' } } };
    // still an infant when the trip starts, two years old when the last flight leaves
    const baby = { ...INFANT, dob: '2025-04-01' };
    const dates = { travelDate: '2027-03-10', lastTravelDate: '2027-04-05' };
    const lapSlot = { id: 's3', type: 'INF' };
    const childSlot = { id: 's2', type: 'CHD' };
    // the default is the departure date, on which the fare was priced
    expect(travelers.validate(baby, { slot: lapSlot, ...dates })).toEqual({
      valid: true,
      issues: [],
    });
    expect(travelers.validate(baby, { slot: lapSlot, ...dates, ...atDeparture }).valid).toBe(true);
    expect(
      travelers.validate({ ...baby, type: 'CHD' }, { slot: childSlot, ...dates }).issues
    ).toMatchObject([
      {
        path: 'dob',
        code: 'ageForType',
        params: { expected: 'CHD', actual: 'INF', age: 1, travelDate: '2027-03-10' },
      },
    ]);
    // refDate 'return': the band has to hold until the last flight leaves
    const lap = travelers.validate(baby, { slot: lapSlot, ...dates, ...atReturn });
    expect(lap.issues).toMatchObject([
      {
        path: 'dob',
        code: 'ageForType',
        params: { expected: 'INF', actual: 'CHD', age: 2, travelDate: '2027-04-05' },
      },
    ]);
    expect(
      travelers.validate({ ...baby, type: 'CHD' }, { slot: childSlot, ...dates, ...atReturn }).valid
    ).toBe(true);

    // a child who turns twelve during the trip stays a child at departure, an adult at return
    const tween = { ...CHILD, dob: '2015-03-20' };
    const last = { travelDate: '2027-03-10', lastTravelDate: '2027-03-25' };
    expect(travelers.validate(tween, { slot: childSlot, ...last }).valid).toBe(true);
    expect(issuesOf(travelers.validate(tween, { slot: childSlot, ...last, ...atReturn }))).toEqual([
      'dob:ageForType',
    ]);
    expect(
      travelers.validate(
        { ...tween, type: 'ADT' },
        { slot: { id: 's1', type: 'ADT' }, ...last, ...atReturn }
      ).valid
    ).toBe(true);
    // one date only: it is the departure and the last segment at once
    expect(
      issuesOf(travelers.validate(tween, { slot: childSlot, lastTravelDate: '2027-03-25' }))
    ).toEqual(['dob:ageForType']);
    expect(travelers.validate(tween, { slot: childSlot, travelDate: '2027-03-10' }).valid).toBe(
      true
    );

    // documents are judged at the last travel date whatever the age rules say
    const expiring = { ...PASSPORT, expiry: '2027-03-20' };
    expect(
      travelers.validate({ ...tween, documents: [expiring] }, { slot: childSlot, ...last }).issues
    ).toMatchObject([
      {
        path: 'documents[0].expiry',
        code: 'documentExpiry',
        params: { travelDate: '2027-03-25' },
      },
    ]);
    // the slot type wins over the traveler's own
    expect(
      issuesOf(
        travelers.validate({ ...ADULT }, { slot: { type: 'CHD' }, travelDate: '2027-03-10' })
      )
    ).toEqual(expect.arrayContaining(['type:enum', 'dob:ageForType']));
  });

  it('needs sixty years at departure for a senior', () => {
    const { travelers } = setup();
    const options = {
      slot: { id: 's1', type: 'SRC' },
      travelDate: '2027-03-10',
      lastTravelDate: '2027-03-20',
    };
    const young = travelers.validate({ ...ADULT, type: 'SRC', dob: '1967-03-15' }, options);
    expect(young.issues).toMatchObject([
      {
        path: 'dob',
        code: 'ageForType',
        params: { expected: 'SRC', age: 59, min: 60, travelDate: '2027-03-10' },
      },
    ]);
    expect(travelers.validate({ ...ADULT, type: 'SRC', dob: '1967-03-01' }, options).valid).toBe(
      true
    );
  });

  it('applies the document rules of the requirements', () => {
    const { travelers } = setup();
    const options = {
      requirements: REQUIREMENTS,
      slot: { id: 's1', type: 'ADT' },
      travelDate: '2027-03-10',
      lastTravelDate: '2027-03-20',
      international: true,
    };
    expect(issuesOf(travelers.validate({ ...ADULT }, options)).sort()).toEqual([
      'documents:required',
      'nationality:required',
    ]);
    const withDoc = (doc) => ({ ...ADULT, nationality: 'IN', documents: [doc] });
    expect(travelers.validate(withDoc({ ...PASSPORT }), options)).toEqual({
      valid: true,
      issues: [],
    });
    // valid on the last travel date, but not six months beyond it
    const short = travelers.validate(withDoc({ ...PASSPORT, expiry: '2027-06-01' }), options);
    expect(short.issues).toMatchObject([
      {
        path: 'documents[0].expiry',
        code: 'documentExpiry',
        params: { months: 6, minExpiry: '2027-09-20', travelDate: '2027-03-20' },
      },
    ]);
    // a visa alone is not an identity document
    const visa = {
      type: 'visa',
      number: 'V1234567',
      issuingCountry: 'US',
      expiry: '2030-01-01',
      validityCountry: 'US',
    };
    expect(issuesOf(travelers.validate(withDoc(visa), options))).toEqual([
      'documents:documentRequired',
    ]);
    expect(
      travelers.validate(
        { ...ADULT, nationality: 'IN', documents: [{ ...PASSPORT }, visa] },
        options
      ).valid
    ).toBe(true);
    // backend field rules of the type are applied (gender options M / F only)
    expect(
      issuesOf(travelers.validate({ ...withDoc({ ...PASSPORT }), gender: 'X' }, options))
    ).toEqual(['gender:enum']);
    // the same passport twice
    expect(
      issuesOf(
        travelers.validate(
          { ...ADULT, nationality: 'IN', documents: [{ ...PASSPORT }, { ...PASSPORT }] },
          options
        )
      )
    ).toEqual(['documents[1].number:duplicate']);
  });

  it('uses the per-traveler rules of the slot when the backend sent some', () => {
    const { travelers } = setup();
    const requirements = {
      ...REQUIREMENTS,
      apis: false,
      perTraveler: { s2: { fields: [{ path: 'redressNumber', required: true }], documents: [] } },
    };
    const traveler = { ...ADULT, gender: 'X' };
    expect(
      issuesOf(
        travelers.validate(traveler, {
          requirements,
          slot: { id: 's2', type: 'ADT' },
          travelDate: '2027-03-10',
        })
      )
    ).toEqual(['redressNumber:required']);
    expect(
      issuesOf(
        travelers.validate(traveler, {
          requirements,
          slot: { id: 's1', type: 'ADT' },
          travelDate: '2027-03-10',
        })
      )
    ).toEqual(expect.arrayContaining(['gender:enum', 'documents:required']));
  });

  it('lets international decide when no requirements are known', () => {
    const { travelers } = setup();
    const licence = {
      type: 'driving_licence',
      number: 'DL123456',
      issuingCountry: 'IN',
      expiry: '2030-01-01',
    };
    const options = { slot: { id: 's1', type: 'ADT' }, travelDate: '2027-03-10' };
    expect(travelers.validate({ ...ADULT, documents: [licence] }, options).valid).toBe(true);
    expect(travelers.validate({ ...ADULT }, { ...options, international: false }).valid).toBe(true);
    expect(
      issuesOf(travelers.validate({ ...ADULT }, { ...options, international: true })).sort()
    ).toEqual(['documents:required', 'nationality:required']);
    expect(
      issuesOf(
        travelers.validate(
          { ...ADULT, nationality: 'IN', documents: [licence] },
          { ...options, international: true }
        )
      ).sort()
    ).toEqual(['documents:documentRequired', 'documents[0].type:enum']);
    // with requirements that ask for nothing, an international trip only bars the driving licence
    const relaxed = {
      perType: {
        ADT: {
          fields: [],
          documents: [{ types: ['passport', 'driving_licence'], required: false }],
        },
      },
    };
    expect(
      travelers.validate({ ...ADULT }, { ...options, requirements: relaxed, international: true })
        .valid
    ).toBe(true);
    expect(
      issuesOf(
        travelers.validate(
          { ...ADULT, documents: [licence] },
          { ...options, requirements: relaxed, international: true }
        )
      )
    ).toEqual(['documents[0].type:enum']);
    // a rule that lists nothing but the licence does not turn into "any document" abroad
    const licenceOnly = {
      perType: { ADT: { fields: [], documents: [{ types: ['driving_licence'], required: true }] } },
    };
    expect(
      issuesOf(
        travelers.validate(
          { ...ADULT, documents: [licence] },
          { ...options, requirements: licenceOnly, international: true }
        )
      ).sort()
    ).toEqual(['documents:documentRequired', 'documents[0].type:enum']);
    expect(
      travelers.validate(
        { ...ADULT, documents: [licence] },
        { ...options, requirements: licenceOnly, international: false }
      ).valid
    ).toBe(true);
    expect(
      travelers.validate(
        { ...ADULT, documents: [{ ...PASSPORT }] },
        { ...options, requirements: licenceOnly, international: true }
      ).valid
    ).toBe(true);
  });

  it('checks loyalty accounts, assistance and meal codes against the reference lists once loaded', async () => {
    const { travelers } = setup();
    const options = { slot: { id: 's1', type: 'ADT' }, travelDate: '2027-03-10' };
    const traveler = {
      ...ADULT,
      loyalty: [
        { airline: 'BA', number: '12AB' },
        { airline: 'ba', number: '12345678' },
      ],
      assistance: ['WCHR', 'ABCD', 'wchr', 'wheel chair'],
      mealPref: 'ZZZZ',
    };
    // before any lookup: format checks only
    expect(issuesOf(travelers.validate(traveler, options)).sort()).toEqual([
      'assistance[2]:duplicate',
      'assistance[3]:assistanceCode',
      'loyalty[1].airline:duplicate',
    ]);
    await Promise.all([
      travelers.loyalty.programmes(),
      travelers.options.assistanceCodes(),
      travelers.options.mealCodes(),
    ]);
    expect(issuesOf(travelers.validate(traveler, options)).sort()).toEqual([
      'assistance[1]:assistanceCode',
      'assistance[2]:duplicate',
      'assistance[3]:assistanceCode',
      'loyalty[0].number:loyaltyNumber',
      'loyalty[1].airline:duplicate',
      'mealPref:mealCode',
    ]);
    expect(
      travelers.validate({ ...ADULT, mealPref: 'vgml', assistance: ['blnd'] }, options).valid
    ).toBe(true);
    const many = Array.from({ length: 11 }, (_, i) => ({
      airline: `A${i % 10}`,
      number: `12345${i}`,
    }));
    expect(issuesOf(travelers.validate({ ...ADULT, loyalty: many }, options))).toEqual(
      expect.arrayContaining(['loyalty:maxLength'])
    );
  });

  it('bounds the combined name length of the record', () => {
    const { travelers } = setup();
    const requirements = { nameRules: { maxLength: 60, charset: 'latin', maxCombinedLength: 20 } };
    const named = { ...ADULT, title: 'Mr', firstName: 'Alexander', lastName: 'Montgomery' };
    const result = travelers.validate(named, {
      requirements,
      slot: { type: 'ADT' },
      travelDate: '2027-03-10',
    });
    expect(result.issues).toMatchObject([
      { path: 'lastName', code: 'nameLength', params: { max: 20, length: 21 } },
    ]);
    expect(
      travelers.validate({ ...named, title: undefined }, { requirements, slot: { type: 'ADT' } })
        .valid
    ).toBe(true);
    // a child's record also carries the type code and the date of birth
    const child = { ...CHILD, firstName: 'Alexander', lastName: 'Montgomery' };
    expect(
      travelers.validate(child, { requirements, slot: { type: 'CHD' }, travelDate: '2027-03-10' })
        .issues
    ).toMatchObject([{ path: 'lastName', code: 'nameLength', params: { length: 29 } }]);
  });

  it('throws for malformed program input only', () => {
    const { travelers } = setup();
    expect(() => travelers.validate({ ...ADULT }, { travelDate: '2027-13-40' })).toThrow(
      ValidationError
    );
    expect(() =>
      travelers.validate({ ...ADULT }, { travelDate: '2027-03-10', lastTravelDate: '2027-03-01' })
    ).toThrow(ValidationError);
    expect(() =>
      travelers.validate(
        { ...ADULT },
        { requirements: { ageRules: { infantMax: 12, childMax: 2 } }, slot: { type: 'ADT' } }
      )
    ).toThrow(ValidationError);
  });
});

// ── validateAll ──────────────────────────────────────────────────────────────────────────────────

describe('travelers.validateAll', () => {
  const issuesOf = (result) => result.issues.map((i) => `${i.path}:${i.code}`);
  const DATES = Object.freeze({ travelDate: '2027-03-10', lastTravelDate: '2027-03-20' });

  it('accepts a complete party and matches slots by id, then by order and type', () => {
    const { travelers } = setup();
    const party = [
      { ...ADULT, id: 'a1', slotId: 's1' },
      { ...CHILD, slotId: 's2' },
      { ...INFANT, slotId: 's3', associatedAdultId: 'a1' },
    ];
    expect(travelers.validateAll(party, { ...CONTACT }, { slots: SLOTS, ...DATES })).toEqual({
      valid: true,
      issues: [],
    });
    // no slot ids, another order: each traveler takes the free slot of its type
    expect(
      travelers.validateAll(
        [{ ...INFANT }, { ...CHILD }, { ...ADULT }],
        { ...CONTACT },
        { slots: SLOTS, ...DATES }
      ).valid
    ).toBe(true);
    // a traveler who fits no free slot of its type is checked against the slot that is left
    expect(
      issuesOf(
        travelers.validateAll(
          [{ ...ADULT }, { ...ADULT, firstName: 'Vikram' }],
          { ...CONTACT },
          { slots: SLOTS.slice(0, 2), ...DATES }
        )
      ).sort()
    ).toEqual(['travelers[1].dob:ageForType', 'travelers[1].type:enum']);
    // a traveler without a type takes the next free slot, whose type it then has to fit
    const untyped = { ...CHILD, type: undefined };
    expect(
      issuesOf(travelers.validateAll([untyped], { ...CONTACT }, { slots: SLOTS, ...DATES }))
    ).toEqual(
      expect.arrayContaining([
        'travelers[0].type:required',
        'travelers[0].dob:ageForType',
        'travelers:travelerCount',
      ])
    );
  });

  it('takes the ages of the party where the age rules of the requirements say', () => {
    const { travelers } = setup();
    // twelve years old five days into the trip
    const party = [{ ...ADULT }, { ...CHILD, dob: '2015-03-15' }];
    const context = { slots: SLOTS.slice(0, 2), ...DATES };
    const rules = (refDate) => ({
      requirements: {
        ageRules: { infantMax: 2, childMax: 12, refDate, infantPerAdult: 1, maxPax: 9 },
      },
    });
    expect(travelers.validateAll(party, { ...CONTACT }, context).valid).toBe(true);
    expect(
      travelers.validateAll(party, { ...CONTACT }, { ...context, ...rules('departure') }).valid
    ).toBe(true);
    expect(
      issuesOf(travelers.validateAll(party, { ...CONTACT }, { ...context, ...rules('return') }))
    ).toEqual(['travelers[1].dob:ageForType']);
  });

  it('prefixes the issues of each traveler and of the contact', () => {
    const { travelers } = setup();
    const result = travelers.validateAll(
      [
        { ...ADULT, firstName: '' },
        { ...CHILD, dob: '2010-01-01' },
      ],
      { email: 'nope', phone: { countryCode: '91', number: '12' } },
      { slots: SLOTS.slice(0, 2), ...DATES }
    );
    expect(issuesOf(result).sort()).toEqual([
      'contact.email:email',
      'contact.phone:phone',
      'travelers[0].firstName:required',
      'travelers[1].dob:ageForType',
    ]);
  });

  it('checks that every slot is filled exactly once', () => {
    const { travelers } = setup();
    const context = { slots: SLOTS, ...DATES };
    expect(issuesOf(travelers.validateAll([{ ...ADULT }], { ...CONTACT }, context))).toEqual([
      'travelers:travelerCount',
    ]);
    const twice = [
      { ...ADULT, slotId: 's1' },
      { ...ADULT, firstName: 'Vikram', slotId: 's1' },
      { ...INFANT, slotId: 's9' },
    ];
    expect(issuesOf(travelers.validateAll(twice, { ...CONTACT }, context))).toEqual(
      expect.arrayContaining(['travelers[1].slotId:duplicate', 'travelers[2].slotId:unknownSlot'])
    );
    expect(issuesOf(travelers.validateAll([], { ...CONTACT }, context))).toEqual([
      'travelers:required',
    ]);
    expect(issuesOf(travelers.validateAll(undefined, { ...CONTACT }))).toEqual([
      'travelers:required',
    ]);
    expect(issuesOf(travelers.validateAll('x', { ...CONTACT }))).toEqual(['travelers:type']);
  });

  it('finds the same person, document or loyalty account twice', () => {
    const { travelers } = setup();
    const doc = { ...PASSPORT };
    const account = { airline: 'BA', number: '12345678' };
    const result = travelers.validateAll(
      [
        { ...ADULT, documents: [doc], loyalty: [account] },
        { ...ADULT, firstName: 'ROHAN ', lastName: 'sharma' },
        { ...ADULT, firstName: 'Vikram', documents: [{ ...doc }], loyalty: [{ ...account }] },
      ],
      { ...CONTACT },
      DATES
    );
    expect(issuesOf(result).sort()).toEqual([
      'travelers[1]:duplicateTraveler',
      'travelers[2].documents[0].number:duplicateDocument',
      'travelers[2].loyalty[0].number:duplicate',
    ]);
    expect(result.issues[0].params).toEqual({ of: 0 });
  });

  it('needs an adult for minors and limits lap infants and seats', () => {
    const { travelers } = setup();
    expect(issuesOf(travelers.validateAll([{ ...CHILD }], { ...CONTACT }, DATES))).toEqual([
      'travelers:adultRequired',
    ]);
    const twins = [{ ...ADULT }, { ...INFANT }, { ...INFANT, firstName: 'Mira' }];
    expect(issuesOf(travelers.validateAll(twins, { ...CONTACT }, DATES))).toEqual([
      'travelers:infantsPerAdult',
    ]);
    const relaxed = { requirements: { ageRules: { infantPerAdult: 2 } }, ...DATES };
    expect(travelers.validateAll(twins, { ...CONTACT }, relaxed).valid).toBe(true);
    // a seated infant does not count against the lap-infant quota
    expect(
      travelers.validateAll(
        [{ ...ADULT }, { ...INFANT }, { ...INFANT, type: 'INS', firstName: 'Mira' }],
        { ...CONTACT },
        DATES
      ).valid
    ).toBe(true);

    const withAdult = (id) => [
      { ...ADULT, id: 'a1' },
      { ...ADULT, id: 'a2', firstName: 'Priya', gender: 'F' },
      { ...INFANT, associatedAdultId: id },
      { ...INFANT, firstName: 'Mira', associatedAdultId: 'a1' },
    ];
    expect(issuesOf(travelers.validateAll(withAdult('a3'), { ...CONTACT }, DATES))).toEqual([
      'travelers[2].associatedAdultId:associatedAdult',
    ]);
    expect(issuesOf(travelers.validateAll(withAdult('a1'), { ...CONTACT }, DATES))).toEqual([
      'travelers[3].associatedAdultId:infantsPerAdult',
    ]);
    expect(travelers.validateAll(withAdult('a2'), { ...CONTACT }, DATES).valid).toBe(true);

    const crowd = Array.from({ length: 3 }, (_, i) => ({
      ...ADULT,
      firstName: `Rohan${'abc'[i]}`,
    }));
    expect(
      issuesOf(
        travelers.validateAll(
          crowd,
          { ...CONTACT },
          { requirements: { ageRules: { maxPax: 2 } }, ...DATES }
        )
      )
    ).toEqual(['travelers:maxPassengers']);
  });

  it('wants exactly one valid contact', () => {
    const { travelers } = setup();
    const party = [{ ...ADULT }];
    expect(issuesOf(travelers.validateAll(party, undefined, DATES))).toEqual(['contact:required']);
    expect(issuesOf(travelers.validateAll(party, [{ ...CONTACT }, { ...CONTACT }], DATES))).toEqual(
      ['contact:contactCount']
    );
    expect(travelers.validateAll(party, [{ ...CONTACT }], DATES).valid).toBe(true);
    const gst = { number: '27AAPFU0939F1ZV', company: 'Acme Infotech' };
    expect(
      issuesOf(
        travelers.validateAll(
          party,
          { ...CONTACT, gst },
          { requirements: { gstAvailable: false }, ...DATES }
        )
      )
    ).toContain('contact.gst:notAllowed');
    expect(
      issuesOf(
        travelers.validateAll(
          party,
          { ...CONTACT, gst },
          { requirements: { gstAvailable: true }, ...DATES }
        )
      )
    ).not.toContain('contact.gst:notAllowed');
    // backend contact rules are applied
    const requirements = { contact: [{ path: 'address', required: true }] };
    expect(
      issuesOf(travelers.validateAll(party, { ...CONTACT }, { requirements, ...DATES }))
    ).toEqual(['contact.address:required']);
  });
});

// ── drafts ───────────────────────────────────────────────────────────────────────────────────────

describe('travelers.drafts', () => {
  const DRAFT = Object.freeze({
    firstName: 'Ro',
    lastName: 'Sharma',
    documents: [{ type: 'passport', number: 'N4518723' }],
    knownTravelerNumber: 'KTN12345',
    redressNumber: 'RED12345',
    discountEligibility: [{ subType: 'SPANISH_RESIDENT', cardNumber: 'X1' }],
  });

  it('saves, merges, reads and clears drafts per slot', async () => {
    const t = setup({ authenticated: false });
    const { drafts } = t.travelers;
    expect(drafts.get('s1')).toBeUndefined();
    expect(drafts.all()).toEqual({});
    drafts.save('s1', { ...DRAFT });
    drafts.save('s2', { firstName: 'Aa' });
    expect(drafts.get('s1')).toEqual(DRAFT);
    // a second save merges; undefined / null remove a field
    drafts.save('s1', {
      firstName: 'Rohan',
      lastName: null,
      knownTravelerNumber: undefined,
      gender: 'M',
    });
    expect(drafts.get('s1')).toEqual({
      firstName: 'Rohan',
      gender: 'M',
      documents: DRAFT.documents,
      redressNumber: 'RED12345',
      discountEligibility: DRAFT.discountEligibility,
    });
    expect(Object.keys(drafts.all()).sort()).toEqual(['s1', 's2']);
    // copies in, copies out
    const read = drafts.get('s1');
    read.documents[0].number = 'changed';
    expect(drafts.get('s1').documents[0].number).toBe('N4518723');

    // documents and document-like numbers live apart from the persistable part
    expect(t.state().drafts).toEqual({
      s1: { firstName: 'Rohan', gender: 'M' },
      s2: { firstName: 'Aa' },
    });
    expect(Object.keys(t.state().draftSecrets)).toEqual(['s1']);
    expect(t.state().draftSecrets.s1).toHaveProperty('documents');

    drafts.clear('s1');
    expect(drafts.get('s1')).toBeUndefined();
    expect(drafts.all()).toEqual({ s2: { firstName: 'Aa' } });
    drafts.clear('unknown');
    drafts.clear();
    expect(drafts.all()).toEqual({});
    expect(t.state()).toMatchObject({ drafts: {}, draftSecrets: {} });
    await Promise.resolve();
    const actions = t.emitted('state:change').map((e) => e.payload.action);
    expect(actions).toContain('travelers/drafts.save');
    expect(actions).toContain('travelers/drafts.clear');
  });

  it('rejects unusable arguments', () => {
    const { travelers } = setup();
    expect(() => travelers.drafts.save('', {})).toThrow(ValidationError);
    expect(() => travelers.drafts.save('__proto__', {})).toThrow(ValidationError);
    expect(() => travelers.drafts.save('s1', 'x')).toThrow(ValidationError);
    expect(travelers.drafts.get(undefined)).toBeUndefined();
    expect(travelers.drafts.get('toString')).toBeUndefined();
    travelers.drafts.save('toString', { firstName: 'A' });
    expect(travelers.drafts.get('toString')).toEqual({ firstName: 'A' });
  });

  it('keeps drafts in memory only by default', async () => {
    const t = setup();
    t.travelers.drafts.save('s1', { ...DRAFT });
    await t.store.persist.flush();
    expect(t.storage.keys().filter((k) => k.includes('travelers'))).toEqual([]);
  });

  it('persists drafts without documents when persist.drafts is on', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const t = setup({ config: { persist: { drafts: true } } });
    t.travelers.drafts.save('s1', { ...DRAFT });
    await Promise.resolve();
    expect(t.storage.get('state:travelers')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(250);
    const stored = t.storage.get('state:travelers');
    expect(stored.d).toEqual({ drafts: { s1: { firstName: 'Ro', lastName: 'Sharma' } } });
    const text = JSON.stringify(stored);
    for (const secret of ['N4518723', 'KTN12345', 'RED12345', 'X1', 'documents']) {
      expect(text).not.toContain(secret);
    }
    // still complete in memory
    expect(t.travelers.drafts.get('s1')).toEqual(DRAFT);

    t.travelers.drafts.clear();
    await Promise.resolve();
    vi.advanceTimersByTime(250);
    expect(t.storage.get('state:travelers').d).toEqual({ drafts: {} });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores persisted drafts after a reload', () => {
    const t = setup({
      config: { persist: { drafts: true } },
      seedStorage: (storage) =>
        storage.set('state:travelers', {
          v: 1,
          d: { drafts: { s1: { firstName: 'Ro' } }, profiles: [{ id: 'x' }] },
        }),
    });
    expect(t.travelers.drafts.get('s1')).toEqual({ firstName: 'Ro' });
    // only the drafts are ever read back
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });
  });

  it('ignores stored drafts when persistence is off', () => {
    const t = setup({
      seedStorage: (storage) =>
        storage.set('state:travelers', { v: 1, d: { drafts: { s1: { firstName: 'Ro' } } } }),
    });
    expect(t.travelers.drafts.all()).toEqual({});
  });
});

// ── option lists ─────────────────────────────────────────────────────────────────────────────────

describe('travelers.options', () => {
  it('offers static titles, genders and document types', () => {
    const { travelers } = setup();
    expect(travelers.options.titles('ADT')).toEqual(['Mr', 'Mrs', 'Ms', 'Miss', 'Dr']);
    expect(travelers.options.titles('SRC')).toEqual(travelers.options.titles('ADT'));
    expect(travelers.options.titles('INF')).toEqual(['Mstr', 'Miss']);
    expect(travelers.options.titles()).toEqual(['Mr', 'Mrs', 'Ms', 'Miss', 'Dr', 'Mstr']);
    expect(travelers.options.genders()).toEqual(['M', 'F', 'X']);
    expect(travelers.options.documentTypes()).toEqual(['passport', 'national_id', 'visa']);
    expect(travelers.options.documentTypes('in')).toEqual(['passport', 'national_id', 'visa']);
    expect(travelers.options.documentTypes('GB')).toEqual(['passport', 'visa']);
    expect(travelers.options.documentTypes()).not.toContain('driving_licence');
    // fresh arrays every time
    travelers.options.genders().push('?');
    expect(travelers.options.genders()).toHaveLength(3);
  });

  it('looks meal codes up per airline and caches each list', async () => {
    const t = setup();
    const all = await t.travelers.options.mealCodes();
    expect(all).toContainEqual({ code: 'KSML', label: 'Kosher meal' });
    expect(Object.keys(all[0]).sort()).toEqual(['code', 'label']);
    const indigo = await t.travelers.options.mealCodes('6e');
    expect(indigo.map((m) => m.code)).toContain('VJML');
    expect(indigo.map((m) => m.code)).not.toContain('KSML');
    await t.travelers.options.mealCodes('6E');
    await t.travelers.options.mealCodes({ headers: { 'X-Trace': '1' } });
    expect(calls(t)).toEqual(['GET /v1/reference/meals', 'GET /v1/reference/meals?airline=6E']);
    const bad = await rejection(() => t.travelers.options.mealCodes('IndiGo'));
    expect(bad).toBeInstanceOf(ValidationError);
    expect(paths(bad)).toEqual(['airline:pattern']);
  });

  it('looks the assistance codes up once and maps a failing lookup', async () => {
    const t = setup();
    const codes = await t.travelers.options.assistanceCodes();
    expect(codes).toContainEqual({
      code: 'WCHR',
      label: 'Wheelchair to the aircraft door (can climb steps)',
      requiresNote: false,
    });
    expect(codes.find((c) => c.code === 'MEDA').requiresNote).toBe(true);
    await t.travelers.options.assistanceCodes();
    expect(calls(t)).toEqual(['GET /v1/reference/ssr']);

    const failing = setup({ backend: { scenarios: { '*': 'unavailable' } } });
    const error = await rejection(() => failing.travelers.options.assistanceCodes());
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    server.use(
      http.get(`${BASE}/v1/reference/ssr`, () => HttpResponse.json({ data: { nope: 1 } }))
    );
    expect((await rejection(() => failing.travelers.options.assistanceCodes())).code).toBe(
      'INVALID_RESPONSE'
    );
  });

  it('does not serve a malformed answer from the HTTP cache for a day', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/reference/ssr`, () => HttpResponse.json({ data: { nope: 1 } }), {
        once: true,
      })
    );
    expect((await rejection(() => t.travelers.options.assistanceCodes())).code).toBe(
      'INVALID_RESPONSE'
    );
    // the backend recovered: the next call asks it again instead of replaying the broken answer
    expect((await t.travelers.options.assistanceCodes()).length).toBeGreaterThan(3);
    expect(calls(t)).toEqual(['GET /v1/reference/ssr', 'GET /v1/reference/ssr']);
    // and that good answer is the one a new module finds in the cache
    const again = createTravelersModule(t.ctx);
    expect((await again.options.assistanceCodes()).length).toBeGreaterThan(3);
    expect(calls(t)).toHaveLength(2);
    again.destroy();
  });

  it('keeps a list asked for with a query of the caller apart from the memoised one', async () => {
    const t = setup();
    const all = await t.travelers.options.mealCodes();
    server.use(
      http.get(`${BASE}/v1/reference/meals`, ({ request }) =>
        HttpResponse.json({
          data: new URL(request.url).searchParams.get('market')
            ? [{ code: 'MKML', label: 'Market meal' }]
            : [],
        })
      )
    );
    const market = await t.travelers.options.mealCodes({ query: { market: 'IN' } });
    expect(market).toEqual([{ code: 'MKML', label: 'Market meal' }]);
    // the plain list is still the one fetched first, and the market list is cached under its own key
    expect(await t.travelers.options.mealCodes()).toEqual(all);
    expect(await t.travelers.options.mealCodes({ query: { market: 'IN' } })).toEqual(market);
    expect(calls(t)).toEqual(['GET /v1/reference/meals', 'GET /v1/reference/meals?market=IN']);
    // only the plain list feeds validation
    expect(t.travelers.validate({ ...ADULT, mealPref: 'MKML' }).issues).toMatchObject([
      { path: 'mealPref', code: 'mealCode' },
    ]);
  });
});

// ── session changes ──────────────────────────────────────────────────────────────────────────────

describe('session changes', () => {
  const DRAFT = Object.freeze({ firstName: 'Ro', documents: [{ ...PASSPORT }] });

  /**
   * A module whose session is scripted (`session.user`: `null` nobody, `{ id }` a known user, `{}`
   * signed in but unknown), to reach the transitions the real auth only makes over the network.
   */
  function scripted(user) {
    const t = createTestContext({ now: NOW });
    open.push(t);
    const session = { user };
    const auth = {
      isAuthenticated: () => session.user !== null,
      getUser: () => session.user,
      isGuest: () => false,
    };
    const travelers = createTravelersModule({ ...t.ctx, auth });
    const become = (next, event) => {
      session.user = next;
      t.events.emit(event, {});
    };
    const seed = () =>
      t.store.set('travelers', (s) => ({ ...s, profiles: [{ id: 'p1', ...ADULT }], loaded: true }));
    return { ...t, travelers, become, seed, state: () => t.store.get('travelers') };
  }

  it('drops the profiles and the drafts when another user signs in', async () => {
    const t = setup();
    await t.travelers.list();
    t.travelers.drafts.save('s1', { ...DRAFT });
    // the same user again (a token rotation): nothing changes
    t.authenticateAs(TEST_USER);
    expect(t.state().loaded).toBe(true);
    expect(t.travelers.drafts.get('s1')).toEqual(DRAFT);

    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    // what the first customer typed is not shown to the second
    expect(t.state()).toEqual({ profiles: [], loaded: false, drafts: {}, draftSecrets: {} });
    await t.travelers.list();
    expect(calls(t)).toEqual(['GET /v1/me/travelers', 'GET /v1/me/travelers']);
  });

  it('keeps the drafts when a guest signs in mid-checkout', async () => {
    const t = setup({ authenticated: false });
    t.travelers.drafts.save('s1', { ...DRAFT });
    t.authenticateAs(TEST_USER);
    expect(t.travelers.drafts.get('s1')).toEqual(DRAFT);
    expect((await t.travelers.list()).length).toBe(3);
  });

  it('drops the profiles and the drafts when the customer signs out', async () => {
    const t = setup();
    await t.travelers.list();
    t.travelers.drafts.save('s1', { ...DRAFT });
    t.auth.clearTokens();
    expect(t.emitted('auth:logout')).toHaveLength(1);
    expect(t.state()).toEqual({ profiles: [], loaded: false, drafts: {}, draftSecrets: {} });
    expect(await rejection(() => t.travelers.list())).toBeInstanceOf(AuthError);
  });

  it('keeps the drafts over an expired session, but not for another user who signs in next', () => {
    const t = scripted({ id: 'u1' });
    t.seed();
    t.travelers.drafts.save('s1', { ...DRAFT });
    t.become(null, 'auth:expired');
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });
    expect(t.travelers.drafts.get('s1')).toEqual(DRAFT);
    // the same customer signs in again and finds the form as it was
    t.become({ id: 'u1' }, 'auth:login');
    expect(t.travelers.drafts.get('s1')).toEqual(DRAFT);

    t.become(null, 'auth:expired');
    t.become({ id: 'u2' }, 'auth:login');
    expect(t.state()).toEqual({ profiles: [], loaded: false, drafts: {}, draftSecrets: {} });
  });

  it('treats a login whose user is unknown as another user', () => {
    const t = scripted({});
    t.seed();
    t.travelers.drafts.save('s1', { firstName: 'Ro' });
    // an event that changes nothing about the session is ignored
    t.become({}, 'auth:expired');
    expect(t.state().loaded).toBe(true);
    // a login without an identity cannot be told from a login of somebody else
    t.become({}, 'auth:login');
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });
    // nobody known signed in: the drafts may be this person's own
    expect(t.travelers.drafts.get('s1')).toEqual({ firstName: 'Ro' });
  });

  it('aborts a request of the previous user and keeps its answer out of the store', async () => {
    const t = setup();
    const release = gated('/v1/me/travelers', [{ id: 'old_1', ...ADULT }]);
    const pending = t.travelers.list();
    const settled = rejection(() => pending);
    await until(() => t.http.inflight('travelers') === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    release();
    const error = await settled;
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('session_changed');
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });
    expect(t.emitted('travelers:changed')).toEqual([]);
  });

  it('lets the next user ask at once, while the same request of the previous user is still winding down', async () => {
    const t = setup();
    const list = held('get', '/v1/me/travelers', ({ index }) =>
      HttpResponse.json({ data: [{ id: index === 0 ? 'old_1' : 'new_1', ...ADULT }] })
    );
    const previous = rejection(() => t.travelers.list());
    await until(() => list.count() === 1);
    // an app that loads the travelers from its auth:login listener asks in the very same tick,
    // when http still has the aborted request of the previous user on record for that URL
    let next;
    const off = t.events.on('auth:login', () => {
      next = t.travelers.list();
    });
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    off();
    expect(await previous).toBeInstanceOf(AbortError);
    await until(() => list.count() === 2);
    list.release(1);
    expect((await next).map((p) => p.id)).toEqual(['new_1']);
    expect(t.state().profiles.map((p) => p.id)).toEqual(['new_1']);
  });

  it('stops a request before it can leave with the credentials of the next user, whatever its tag', async () => {
    const t = setup();
    const authorizations = [];
    server.use(
      http.post(`${BASE}/v1/me/travelers`, ({ request }) => {
        authorizations.push(request.headers.get('authorization'));
        return HttpResponse.json({ data: { id: 'trv_x', type: 'ADT', ...PRIYA } }, { status: 201 });
      })
    );
    // the session changes in the very tick the requests are issued; a caller tag is no way around
    const own = rejection(() => t.travelers.create({ ...PRIYA }));
    const tagged = rejection(() => t.travelers.create({ ...PRIYA }, { tag: 'traveler-form' }));
    t.authenticateAs({ ...TEST_USER, id: 'u_other' }, { accessToken: 'acc_other' });
    for (const error of [await own, await tagged]) {
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('session_changed');
    }
    await delay(20);
    // nothing was saved into the account of the user who signed in
    expect(authorizations).toEqual([]);
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });
    expect(t.emitted('travelers:changed')).toEqual([]);
  });

  it('never hands the answer of a previous user to the caller', async () => {
    const t = setup();
    const list = held('get', '/v1/me/travelers', () =>
      HttpResponse.json({ data: [{ id: 'old_1', ...ADULT }] })
    );
    const pending = rejection(() => t.travelers.list({}, { tag: 'mine' }));
    await until(() => list.count() === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    list.release();
    expect(await pending).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });
  });

  it('does not send a loyalty account for a user who signed in during the programme lookup', async () => {
    const t = setup();
    await t.travelers.list();
    const lookup = held('get', '/v1/loyalty-programmes', () => HttpResponse.json({ data: [] }));
    const pending = rejection(() =>
      t.travelers.loyalty.add('trv_1', { airline: 'BA', number: '12345678' })
    );
    await until(() => lookup.count() === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    lookup.release();
    const error = await pending;
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('session_changed');
    expect(calls(t)).toEqual(['GET /v1/me/travelers', 'GET /v1/loyalty-programmes']);
  });

  it('leaves no listener behind on a long-lived signal of the caller', async () => {
    const t = setup();
    const { signal } = new AbortController();
    let listening = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = (type, ...rest) => {
      if (type === 'abort') listening += 1;
      return add(type, ...rest);
    };
    signal.removeEventListener = (type, ...rest) => {
      if (type === 'abort') listening -= 1;
      return remove(type, ...rest);
    };
    // runtimes without AbortSignal.any combine signals through listeners: those must not pile up
    const any = AbortSignal.any;
    AbortSignal.any = undefined;
    try {
      for (let i = 0; i < 4; i++) await t.travelers.list({ fresh: true }, { signal });
      await t.travelers.update('trv_2', { middleName: 'Dev' }, { signal });
      await t.travelers.options.assistanceCodes({ signal, cache: false });
      await rejection(() => t.travelers.get('trv_404', { signal }));
    } finally {
      AbortSignal.any = any;
    }
    expect(calls(t)).toHaveLength(7);
    expect(listening).toBe(0);
  });

  it('honours the signal of the caller', async () => {
    const t = setup();
    const controller = new AbortController();
    const list = held('get', '/v1/me/travelers', () => HttpResponse.json({ data: [] }));
    const pending = rejection(() => t.travelers.list({}, { signal: controller.signal }));
    await until(() => list.count() === 1);
    controller.abort();
    expect(await pending).toBeInstanceOf(AbortError);
    list.release();
    expect(t.state().loaded).toBe(false);
    // an aborted signal never reaches the network
    const before = calls(t).length;
    expect(
      await rejection(() => t.travelers.create({ ...PRIYA }, { signal: controller.signal }))
    ).toBeInstanceOf(AbortError);
    expect(calls(t)).toHaveLength(before);
    expect(
      paths(await rejection(() => t.travelers.list({ fresh: true }, { signal: 'nope' })))
    ).toEqual(['signal:type']);
  });
});

// ── answers out of order ─────────────────────────────────────────────────────────────────────────

describe('answers that arrive late', () => {
  /** Deep copy of the backend's profiles as they are right now. */
  const snapshot = (t) => JSON.parse(JSON.stringify([...t.db.collection('travelers').values()]));

  it('keeps what was saved, changed and removed while the list was on its way', async () => {
    const t = setup();
    const before = snapshot(t);
    const list = held('get', '/v1/me/travelers', () => HttpResponse.json({ data: before }));
    const pending = t.travelers.list();
    await until(() => list.count() === 1);
    const created = await t.travelers.create({ ...PRIYA });
    await t.travelers.update('trv_3', { middleName: 'Dev' });
    await t.travelers.remove('trv_2');
    list.release();

    // the stale list neither drops the new profile, nor undoes the change, nor brings trv_2 back
    const listed = await pending;
    expect(listed.map((p) => p.id)).toEqual(['trv_1', 'trv_3', created.id]);
    expect(listed[1].middleName).toBe('Dev');
    expect(t.state().loaded).toBe(true);
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_3', created.id]);
    expect(t.state().profiles[1].middleName).toBe('Dev');

    // a list asked for afterwards is the backend's word again
    server.use(
      http.get(`${BASE}/v1/me/travelers`, () =>
        HttpResponse.json({ data: before.filter((p) => p.id !== 'trv_3') })
      )
    );
    const fresh = await t.travelers.list({ fresh: true });
    expect(fresh.map((p) => p.id)).toEqual(['trv_1', 'trv_2']);
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2']);
  });

  it('lets a newer list stand against an older list and an older read', async () => {
    const t = setup();
    const before = snapshot(t);
    // two lists and a read are on their way; trv_3 is deleted elsewhere before the second list
    const list = held('get', '/v1/me/travelers', ({ index }) =>
      HttpResponse.json({ data: index === 0 ? before : before.slice(0, 2) })
    );
    const read = held('get', '/v1/me/travelers/trv_3', () =>
      HttpResponse.json({ data: before[2] })
    );
    const pendingRead = t.travelers.get('trv_3');
    const older = t.travelers.list({ fresh: true }, { dedupe: false });
    await until(() => list.count() === 1 && read.count() === 1);
    const newer = t.travelers.list({ fresh: true }, { dedupe: false });
    await until(() => list.count() === 2);
    list.release(1);
    expect((await newer).map((p) => p.id)).toEqual(['trv_1', 'trv_2']);
    list.release(0);
    read.release();
    // both late answers still name trv_3; the store keeps the word of the newer list
    expect((await older).map((p) => p.id)).toEqual(['trv_1', 'trv_2']);
    expect(await pendingRead).toMatchObject({ id: 'trv_3' });
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2']);
    // a read issued afterwards is news again
    server.use(
      http.get(`${BASE}/v1/me/travelers/trv_3`, () => HttpResponse.json({ data: before[2] }))
    );
    await t.travelers.get('trv_3');
    expect(t.state().profiles.map((p) => p.id)).toEqual(['trv_1', 'trv_2', 'trv_3']);
  });

  it('does not bring a removed profile back with a read that was on its way', async () => {
    const t = setup();
    const [, child] = snapshot(t);
    const read = held('get', '/v1/me/travelers/trv_2', () => HttpResponse.json({ data: child }));
    const pending = t.travelers.get('trv_2');
    await until(() => read.count() === 1);
    await t.travelers.remove('trv_2');
    read.release();
    // the caller gets what the backend answered; the store knows better
    expect(await pending).toMatchObject({ id: 'trv_2' });
    expect(t.state().profiles).toEqual([]);
  });

  it('stores the answers of two updates in the order they were issued', async () => {
    const t = setup();
    await t.travelers.list();
    const patch = held('patch', '/v1/me/travelers/trv_2', async ({ request, index }) => {
      const body = await request.json();
      return HttpResponse.json({
        data: { ...t.db.collection('travelers').get('trv_2'), ...body, revision: index + 1 },
      });
    });
    const first = t.travelers.update('trv_2', { middleName: 'First' });
    await until(() => patch.count() === 1);
    const second = t.travelers.update('trv_2', { middleName: 'Second' });
    await until(() => patch.count() === 2);
    // the answer of the later update overtakes the earlier one
    patch.release(1);
    expect(await second).toMatchObject({ middleName: 'Second' });
    patch.release(0);
    expect(await first).toMatchObject({ middleName: 'First' });
    expect(t.state().profiles[1]).toMatchObject({ middleName: 'Second', revision: 2 });
    expect(t.emitted('travelers:changed').map((e) => e.payload.reason)).toEqual([
      'updated',
      'updated',
    ]);
  });

  it('keeps the flag of a default chosen without an answer, against a read that was on its way', async () => {
    const t = setup();
    await t.travelers.get('trv_1');
    server.use(
      http.post(
        `${BASE}/v1/me/travelers/:id/default`,
        () => new HttpResponse(null, { status: 204 })
      )
    );
    const read = held('get', '/v1/me/travelers/trv_3', () =>
      HttpResponse.json({ data: { id: 'trv_3', ...INFANT, isDefault: false } })
    );
    const pending = t.travelers.get('trv_3');
    await until(() => read.count() === 1);
    await t.travelers.setDefault('trv_3');
    read.release();
    await pending;
    expect(t.state().profiles.map((p) => [p.id, p.isDefault])).toEqual([
      ['trv_1', false],
      ['trv_3', true],
    ]);
  });

  it('keeps the default chosen while the list was on its way', async () => {
    const t = setup();
    const before = snapshot(t);
    const list = held('get', '/v1/me/travelers', () => HttpResponse.json({ data: before }));
    const pending = t.travelers.list();
    await until(() => list.count() === 1);
    await t.travelers.setDefault('trv_2');
    list.release();
    await pending;
    // the list still called trv_1 the default
    expect(t.state().profiles.map((p) => [p.id, p.isDefault])).toEqual([
      ['trv_1', false],
      ['trv_2', true],
      ['trv_3', false],
    ]);
  });
});

// ── inside a client ──────────────────────────────────────────────────────────────────────────────

describe('inside a client', () => {
  it('is exposed as client.travelers, follows login / logout and is destroyed with the client', async () => {
    server.use(
      ...createHandlers({ now: () => NOW }),
      http.post(`${BASE}/v1/auth/logout`, () => new HttpResponse(null, { status: 204 }))
    );
    const client = createTestClient({
      modules: { travelers: createTravelersModule },
      isolate: true,
    });
    try {
      expect(await rejection(() => client.travelers.list())).toBeInstanceOf(AuthError);
      expect(client.travelers.validate({ ...ADULT }).valid).toBe(true);
      client.auth.setTokens({
        accessToken: 'acc_client',
        refreshToken: 'ref_client',
        user: TEST_USER,
      });
      expect(await client.travelers.list()).toHaveLength(3);
      client.travelers.drafts.save('s1', { firstName: 'Ro', documents: [{ ...PASSPORT }] });
      expect(client.store.get('travelers.loaded')).toBe(true);

      await client.auth.logout();
      expect(client.store.get('travelers')).toEqual({
        profiles: [],
        loaded: false,
        drafts: {},
        draftSecrets: {},
      });
      expect(client.travelers.drafts.all()).toEqual({});
    } finally {
      client.destroy();
    }
    // the client destroyed the module: nothing is written any more
    client.travelers.drafts.save('s1', { firstName: 'Ro' });
    expect(client.travelers.drafts.all()).toEqual({});
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('destroy', () => {
  it('removes its listeners, leaves no timer and refuses further work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const t = setup({ config: { persist: { drafts: true } } });
    const before = t.events.listenerCount('auth:login');
    expect(before).toBeGreaterThan(0);
    await t.travelers.list();
    t.travelers.drafts.save('s1', { firstName: 'Ro' });

    t.travelers.destroy();
    t.travelers.destroy();
    for (const event of ['auth:login', 'auth:logout', 'auth:expired']) {
      expect(t.events.listenerCount(event)).toBe(before - 1);
    }
    const snapshot = t.state();
    expect(await rejection(() => t.travelers.list({ fresh: true }))).toBeInstanceOf(AbortError);
    expect(await rejection(() => t.travelers.create({ ...ADULT }))).toBeInstanceOf(AbortError);
    expect(await rejection(() => t.travelers.loyalty.programmes())).toBeInstanceOf(AbortError);
    t.travelers.drafts.save('s2', { firstName: 'Aa' });
    t.travelers.drafts.clear();
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(t.state()).toBe(snapshot);
    // pure helpers keep working
    expect(t.travelers.validate({ ...ADULT }).valid).toBe(true);

    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('emits nothing afterwards: a late call is refused before the access check', async () => {
    const guest = setup({ authenticated: false, guest: true });
    guest.travelers.destroy();
    const refused = await rejection(() => guest.travelers.list());
    expect(refused).toBeInstanceOf(AbortError);
    expect(refused.reason).toBe('destroyed');

    const anonymous = setup({ authenticated: false });
    anonymous.travelers.destroy();
    for (const attempt of [
      () => anonymous.travelers.list(),
      () => anonymous.travelers.create({ ...PRIYA }),
      () => anonymous.travelers.documents.add('trv_1', { ...PASSPORT }),
      () => anonymous.travelers.loyalty.remove('trv_1', 'AI'),
      () => anonymous.travelers.importFromBooking('bkg_sample'),
      () => anonymous.travelers.options.mealCodes(),
    ]) {
      expect(await rejection(attempt)).toBeInstanceOf(AbortError);
    }
    expect(anonymous.emitted('auth:required')).toEqual([]);
    expect(guest.emitted('auth:required')).toEqual([]);
    expect(calls(anonymous)).toEqual([]);
    // destroy() itself stays callable and returns nothing
    expect(anonymous.travelers.destroy()).toBeUndefined();
  });

  it('refuses an answer that arrives after destroy even under a caller tag', async () => {
    const t = setup();
    const list = held('get', '/v1/me/travelers', () => HttpResponse.json({ data: [] }));
    const codes = held('get', '/v1/reference/ssr', () => HttpResponse.json({ data: [] }));
    const pendingList = rejection(() => t.travelers.list({}, { tag: 'mine' }));
    const pendingCodes = rejection(() => t.travelers.options.assistanceCodes({ tag: 'mine' }));
    await until(() => list.count() === 1 && codes.count() === 1);
    t.travelers.destroy();
    list.release();
    codes.release();
    for (const error of [await pendingList, await pendingCodes]) {
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(t.http.inflight()).toBe(0);
    expect(t.emitted('http:abort').map((e) => e.payload.reason)).toEqual([
      'destroyed',
      'destroyed',
    ]);
  });

  it('leaves the requests of another module on the same client alone', async () => {
    const t = setup();
    const other = createTravelersModule(t.ctx);
    const list = held('get', '/v1/me/travelers/trv_2', () =>
      HttpResponse.json({ data: { id: 'trv_2', ...CHILD } })
    );
    const pending = other.get('trv_2');
    await until(() => list.count() === 1);
    t.travelers.destroy();
    list.release();
    await expect(pending).resolves.toMatchObject({ id: 'trv_2' });
    other.destroy();
  });

  it('aborts what is in flight', async () => {
    const t = setup();
    const releaseList = gated('/v1/me/travelers', []);
    const releaseCodes = gated('/v1/reference/ssr', []);
    const list = rejection(() => t.travelers.list());
    const codes = rejection(() => t.travelers.options.assistanceCodes());
    await until(
      () => t.http.inflight('travelers') === 1 && t.http.inflight('travelers.reference') === 1
    );
    t.travelers.destroy();
    releaseList();
    releaseCodes();
    expect(await list).toBeInstanceOf(AbortError);
    expect(await codes).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toMatchObject({ profiles: [], loaded: false });
  });
});
