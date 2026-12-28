// Tests for src/modules/alerts.js: every documented function of `client.alerts` against the MSW
// handlers of src/mock/handlers/alerts.js — happy paths, local validation, problem documents mapped
// to SdkError subclasses, events, slice transitions, the forSearch lookup, saved searches handed to
// a stubbed search module, favourites, access gating, session changes and destroy().
import { describe, it, expect, afterEach, vi } from 'vitest';
import { http, HttpResponse, delay, getResponse } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_GUEST, TEST_USER } from '../helpers/ctx.js';
import * as alertsModule from '../../src/modules/alerts.js';
import { createHandlers } from '../../src/mock/handlers/alerts.js';
import { createMockDb } from '../../src/mock/db.js';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  NotFoundError,
  RateLimitError,
  UnprocessableError,
  UnsupportedError,
  ValidationError,
} from '../../src/errors/index.js';

const { createAlertsModule } = alertsModule;

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');

const ONE_WAY = Object.freeze({
  tripType: 'one_way',
  slices: Object.freeze([Object.freeze({ origin: 'DEL', destination: 'GOI', date: '2027-01-22' })]),
  passengers: Object.freeze({ adults: 2, children: 0, infants: 0 }),
  cabin: 'economy',
});
/** What the seeded alert `alr_1` watches. */
const DEL_BOM = Object.freeze({
  tripType: 'one_way',
  slices: [{ origin: 'DEL', destination: 'BOM', date: '2027-02-12' }],
  passengers: { adults: 1, children: 0, infants: 0 },
  cabin: 'economy',
});
const ROUTE = Object.freeze({
  origin: 'DEL',
  destination: 'SIN',
  dateRange: { from: '2027-05-01', to: '2027-05-31' },
});
const SESSION = Object.freeze({ id: 'srch_1', status: 'complete' });

/** Contexts built by a test, destroyed afterwards. */
const open = [];

afterEach(() => {
  while (open.length) open.pop().destroy();
  vi.useRealTimers();
});

/**
 * A `fetch` that hands each request straight to `handlers`, without the socket layer under the
 * MSW server: Node's HTTP client keeps timers of its own there, which fake timers would count. The
 * test that asserts `vi.getTimerCount()` uses it, so that only the SDK's own timers are counted.
 * @param {import('msw').HttpHandler[]} handlers
 * @returns {typeof fetch}
 */
function inProcessFetch(handlers) {
  return async (input, init) => {
    const request = new Request(input, init);
    const response = await getResponse(handlers, request);
    if (!response) throw new TypeError(`No mock handler for ${request.method} ${request.url}`);
    return response;
  };
}

/**
 * A module on a fresh context, talking to a fresh mock backend (through the MSW server, or in
 * process with `inProcess: true`); `search` is a stub.
 * @param {{ backend?: object, authenticated?: boolean, guest?: boolean, config?: object, modules?: object, inProcess?: boolean }} [options]
 */
function setup(options = {}) {
  const { backend, modules, inProcess = false, ...rest } = options;
  const db = createMockDb({ now: () => NOW });
  const handlers = createHandlers({ db, now: () => NOW, ...(backend || {}) });
  if (inProcess) rest.fetch = inProcessFetch(handlers);
  else server.use(...handlers);
  const search = { create: vi.fn(async () => ({ ...SESSION })) };
  const t = createTestContext({
    now: NOW,
    authenticated: true,
    modules: { search, ...(modules || {}) },
    ...rest,
  });
  open.push(t);
  const alerts = createAlertsModule(t.ctx);
  return { ...t, alerts, db, search, state: () => t.store.get('alerts') };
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

/** A handler that holds `METHOD path` until `release()` is called, then answers `{ data }`. */
function gated(method, path, data) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  server.use(
    http[method](`${BASE}${path}`, async () => {
      await gate;
      return HttpResponse.json({ data });
    })
  );
  return release;
}

/** Answer `METHOD path` with `{ data }` and record the requests (headers, JSON body). */
function spy(method, path, data, status = 200) {
  const seen = [];
  server.use(
    http[method](`${BASE}${path}`, async ({ request }) => {
      const text = await request.text();
      seen.push({ headers: request.headers, body: text ? JSON.parse(text) : undefined });
      return data === undefined
        ? new HttpResponse(null, { status: 204 })
        : HttpResponse.json({ data }, { status });
    })
  );
  return seen;
}

const paths = (error) => error.issues.map((i) => `${i.path}:${i.code}`);
const ids = (rows) => rows.map((r) => r.id);
const changes = (t) =>
  t.emitted('alerts:changed').map((e) => `${e.payload.reason}:${e.payload.id}`);

// ── shape ────────────────────────────────────────────────────────────────────────────────────────

describe('createAlertsModule', () => {
  it('is the only export, registers the slice and exposes every documented function', () => {
    expect(Object.keys(alertsModule)).toEqual(['createAlertsModule']);
    const { alerts, state } = setup();
    expect(state()).toEqual({ items: [], savedSearches: [], favorites: [], loaded: false });
    for (const name of [
      'create',
      'createGuest',
      'unsubscribe',
      'list',
      'get',
      'update',
      'pause',
      'resume',
      'remove',
      'history',
      'forSearch',
      'destroy',
    ]) {
      expect(typeof alerts[name], name).toBe('function');
    }
    expect(Object.keys(alerts.savedSearches).sort()).toEqual(['list', 'remove', 'run', 'save']);
    expect(Object.keys(alerts.favorites).sort()).toEqual(['add', 'list', 'remove']);
    for (const fn of [...Object.values(alerts.savedSearches), ...Object.values(alerts.favorites)]) {
      expect(typeof fn).toBe('function');
    }
  });

  it('uses only endpoint keys of its namespace and keeps the slice out of storage', async () => {
    const t = setup();
    await t.alerts.list();
    await t.alerts.savedSearches.list();
    await t.alerts.favorites.list();
    expect(calls(t)).toEqual([
      'GET /v1/me/alerts',
      'GET /v1/me/saved-searches',
      'GET /v1/me/favorites',
    ]);
    await delay(250);
    expect(t.storage.keys().filter((k) => k.includes('alerts'))).toEqual([]);
  });
});

// ── access ───────────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  it('rejects every account function for an anonymous caller before any request', async () => {
    const t = setup({ authenticated: false });
    const { alerts } = t;
    const attempts = {
      'alerts.create': () => alerts.create({ params: ONE_WAY }),
      'alerts.list': () => alerts.list(),
      'alerts.get': () => alerts.get('alr_1'),
      'alerts.update': () => alerts.update('alr_1', { frequency: 'daily' }),
      'alerts.pause': () => alerts.pause('alr_1'),
      'alerts.resume': () => alerts.resume('alr_1'),
      'alerts.remove': () => alerts.remove('alr_1'),
      'alerts.history': () => alerts.history('alr_1'),
      'alerts.savedSearches.save': () => alerts.savedSearches.save(ONE_WAY),
      'alerts.savedSearches.list': () => alerts.savedSearches.list(),
      'alerts.savedSearches.remove': () => alerts.savedSearches.remove('ssr_1'),
      'alerts.savedSearches.run': () => alerts.savedSearches.run('ssr_1'),
      'alerts.favorites.add': () => alerts.favorites.add('off_1'),
      'alerts.favorites.list': () => alerts.favorites.list(),
      'alerts.favorites.remove': () => alerts.favorites.remove('fav_1'),
    };
    for (const [key, attempt] of Object.entries(attempts)) {
      const error = await rejection(attempt);
      expect(error, key).toBeInstanceOf(AuthError);
      expect(error.reason).toBe('unauthenticated');
      expect(error.key).toBe(key);
      expect(t.access.levelOf(key)).toBe('auth');
    }
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(Object.keys(attempts));
    expect(calls(t)).toEqual([]);
    expect(t.search.create).not.toHaveBeenCalled();
  });

  it('does not take a guest session for a signed-in customer', async () => {
    const t = setup({ authenticated: false, guest: true });
    expect(t.auth.isGuest()).toBe(true);
    const error = await rejection(() => t.alerts.list());
    expect(error).toBeInstanceOf(AuthError);
    expect(calls(t)).toEqual([]);
  });

  it('creates a guest session before a guest alert and sends its token', async () => {
    let guestSessions = 0;
    server.use(
      http.post(`${BASE}/v1/sessions/guest`, () => {
        guestSessions += 1;
        return HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' });
      })
    );
    const t = setup({ authenticated: false });
    const seen = spy('post', '/v1/alerts/guest', { id: 'galr_9', verifyRequired: true }, 201);
    expect(t.access.levelOf('alerts.createGuest')).toBe('guest');
    const created = await t.alerts.createGuest({
      email: 'visitor@example.com',
      params: ONE_WAY,
      consent: true,
    });
    expect(created).toEqual({ id: 'galr_9', verifyRequired: true });
    expect(guestSessions).toBe(1);
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    expect(t.emitted('auth:required')).toEqual([]);
    expect(calls(t)).toEqual(['POST /v1/sessions/guest', 'POST /v1/alerts/guest']);
    expect(seen[0].headers.get('x-guest-token')).toBe('gt_new');
    // the session that exists now is reused
    await t.alerts.createGuest({ email: 'visitor@example.com', params: ROUTE, consent: true });
    expect(guestSessions).toBe(1);
  });

  it('keeps unsubscribe and forSearch open: no session, no credentials', async () => {
    const anonymous = setup({ authenticated: false });
    const signedIn = setup();
    const guest = setup({ authenticated: false, guest: true });
    const seen = spy('post', '/v1/alerts/unsubscribe');
    await expect(anonymous.alerts.unsubscribe('unsub_demo')).resolves.toBeUndefined();
    expect(anonymous.alerts.forSearch(ONE_WAY)).toBeNull();
    expect(anonymous.auth.isGuest()).toBe(false);
    expect(anonymous.emitted('auth:required')).toEqual([]);
    expect(calls(anonymous)).toEqual(['POST /v1/alerts/unsubscribe']);

    // a signed-in or guest caller does not leak credentials to the token route either
    await signedIn.alerts.unsubscribe('unsub_demo');
    await guest.alerts.unsubscribe('unsub_demo', { auth: true });
    expect(seen).toHaveLength(3);
    for (const request of seen) {
      expect(request.body).toEqual({ token: 'unsub_demo' });
      expect(request.headers.get('authorization')).toBeNull();
      expect(request.headers.get('x-guest-token')).toBeNull();
    }
    expect(guest.auth.getGuestToken()).toBe(TEST_GUEST.guestToken);
  });

  it('honours explicit rules on unsubscribe and forSearch, and a relaxed one on list', async () => {
    const t = setup({
      authenticated: false,
      guest: true,
      config: {
        access: {
          rules: {
            'alerts.unsubscribe': 'auth',
            'alerts.forSearch': 'auth',
            'alerts.list': 'guest',
          },
        },
      },
      backend: { requireAuth: false },
    });
    const gatedOff = await rejection(() => t.alerts.unsubscribe('unsub_demo'));
    expect(gatedOff).toBeInstanceOf(AuthError);
    expect(gatedOff.key).toBe('alerts.unsubscribe');
    expect(await rejection(() => t.alerts.forSearch(ONE_WAY))).toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual([
      'alerts.unsubscribe',
      'alerts.forSearch',
    ]);
    expect(ids(await t.alerts.list())).toEqual(['alr_1', 'alr_2', 'alr_3']);
    expect(calls(t)).toEqual(['GET /v1/me/alerts']);
  });
});

// ── create ───────────────────────────────────────────────────────────────────────────────────────

describe('alerts.create', () => {
  it('watches a search: canonical params, stored alert, event and telemetry', async () => {
    const t = setup();
    const seen = [];
    server.use(
      http.post(`${BASE}/v1/me/alerts`, async ({ request }) => {
        seen.push(await request.clone().json());
        return undefined;
      })
    );
    const alert = await t.alerts.create({
      params: {
        slices: [{ origin: ' del ', destination: 'goi', date: '2027-01-22', flexDays: 1 }],
        passengers: { adults: '2' },
        cabin: 'Economy',
        directOnly: true,
      },
      targetPrice: { amount: 6000, currency: 'inr' },
      channels: ['Email', 'push', 'email'],
      frequency: 'Daily',
      note: 'not a documented field',
    });
    expect(seen).toEqual([
      {
        params: {
          tripType: 'one_way',
          slices: [{ origin: 'DEL', destination: 'GOI', date: '2027-01-22', flexDays: 1 }],
          passengers: { adults: 2, children: 0, infants: 0 },
          cabin: 'economy',
          directOnly: true,
        },
        targetPrice: { amount: '6000', currency: 'INR' },
        channels: ['email', 'push'],
        frequency: 'daily',
      },
    ]);
    expect(alert).toMatchObject({
      id: 'alr_4',
      params: seen[0].params,
      targetPrice: { amount: '6000.00', currency: 'INR' },
      channels: ['email', 'push'],
      frequency: 'daily',
      active: true,
      createdAt: '2026-12-14T10:00:00Z',
    });
    expect(alert.lastPrice).toEqual(alert.lowestPrice);
    expect(t.state()).toMatchObject({ items: [alert], loaded: false });
    expect(calls(t)).toEqual(['POST /v1/me/alerts']);

    const events = t.emitted('alerts:changed');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ reason: 'created', id: 'alr_4', alert });
    expect(typeof events[0].payload.at).toBe('number');
    const tracked = t.emitted('telemetry:track').filter((e) => e.payload.event === 'alert_create');
    expect(tracked).toHaveLength(1);
    expect(tracked[0].payload.props).toMatchObject({
      kind: 'search',
      origin: 'DEL',
      destination: 'GOI',
      has_target: true,
      frequency: 'daily',
      channels: ['email', 'push'],
    });

    // what is returned and emitted are copies: the store cannot be changed through them
    alert.active = false;
    alert.params.slices[0].origin = 'XXX';
    events[0].payload.alert.channels.push('sms');
    expect(t.state().items[0]).toMatchObject({ active: true, channels: ['email', 'push'] });
    expect(t.state().items[0].params.slices[0].origin).toBe('DEL');
    expect(Object.isFrozen(t.state().items[0])).toBe(true);
    // and the alert is found for the search it watches
    expect(t.alerts.forSearch(ONE_WAY).id).toBe('alr_4');
  });

  it('watches a route over a date range and takes frozen SearchParams as they are', async () => {
    const t = setup();
    const route = await t.alerts.create({
      params: { origin: 'del', destination: 'sin', dateRange: { ...ROUTE.dateRange } },
    });
    expect(route).toMatchObject({
      id: 'alr_4',
      params: ROUTE,
      channels: ['email'],
      frequency: 'instant',
      active: true,
    });
    expect(route.targetPrice).toBeUndefined();
    const search = await t.alerts.create({ params: ONE_WAY, targetPrice: null, channels: null });
    expect(search.params).toEqual(ONE_WAY);
    expect(ids(t.state().items)).toEqual(['alr_4', 'alr_5']);
    expect(changes(t)).toEqual(['created:alr_4', 'created:alr_5']);
    const tracked = t.emitted('telemetry:track').filter((e) => e.payload.event === 'alert_create');
    expect(tracked[0].payload.props).toMatchObject({
      kind: 'route',
      origin: 'DEL',
      destination: 'SIN',
      has_target: false,
    });
    // a departure of yesterday may still be today at the airport
    await expect(
      t.alerts.create({
        params: { slices: [{ origin: 'HNL', destination: 'LAX', date: '2026-12-13' }] },
      })
    ).resolves.toMatchObject({ id: 'alr_6' });
  });

  it('validates before any request', async () => {
    const t = setup();
    const invalid = async (input) => {
      const error = await rejection(() => t.alerts.create(input));
      expect(error).toBeInstanceOf(ValidationError);
      for (const issue of error.issues) expect(issue.message).toBe(`validation.${issue.code}`);
      return paths(error);
    };
    expect(await invalid(undefined)).toEqual(['input:type']);
    expect(await invalid({})).toEqual(['params:required']);
    expect(await invalid({ params: 'DEL-BOM' })).toEqual(['params:type']);
    expect(await invalid({ params: {} })).toEqual(['params.slices:required']);
    expect(
      await invalid({
        params: {
          slices: [
            { origin: 'DELHI', destination: '', date: '2027-02-30' },
            { origin: 'BOM', destination: 'bom', date: '2026-12-12' },
            { origin: 'BOM', destination: 'DEL' },
            'nope',
          ],
          passengers: { adults: 1.5, children: -1 },
          cabin: 'steerage',
        },
        targetPrice: { amount: '0.00', currency: 'RUPEES' },
        channels: ['email', 'fax'],
        frequency: 'hourly',
      })
    ).toEqual([
      'params.slices[0].origin:iata',
      'params.slices[0].destination:required',
      'params.slices[0].date:date',
      'params.slices[1].destination:sameAirport',
      'params.slices[1].date:future',
      'params.slices[2].date:required',
      'params.slices[3]:type',
      'params.passengers.adults:type',
      'params.passengers.children:min',
      'params.cabin:enum',
      'targetPrice.amount:min',
      'targetPrice.currency:invalid',
      'channels[1]:enum',
      'frequency:enum',
    ]);
    expect(
      await invalid({
        params: {
          slices: [
            { origin: 'DEL', destination: 'BOM', date: '2027-03-10' },
            { origin: 'BOM', destination: 'DEL', date: '2027-03-01' },
          ],
          passengers: { adults: 1, infants: 2 },
        },
        targetPrice: 5000,
        channels: [],
      })
    ).toEqual([
      'params.slices[1].date:dateOrder',
      'params.passengers.infants:infantsPerAdult',
      'targetPrice:type',
      'channels:required',
    ]);
    expect(
      await invalid({
        params: { ...ONE_WAY, passengers: { adults: 0 } },
        targetPrice: { amount: 'cheap' },
        channels: 'email',
      })
    ).toEqual([
      'params.passengers:min',
      'targetPrice.amount:invalid',
      'targetPrice.currency:required',
      'channels:type',
    ]);
    // the route form
    expect(await invalid({ params: { origin: 'DEL' } })).toEqual([
      'params.destination:required',
      'params.dateRange:required',
    ]);
    expect(
      await invalid({
        params: { origin: 'DEL', destination: 'DEL', dateRange: { from: '2027-13-01' } },
      })
    ).toEqual([
      'params.destination:sameAirport',
      'params.dateRange.from:date',
      'params.dateRange.to:required',
    ]);
    expect(
      await invalid({ params: { ...ROUTE, dateRange: { from: '2027-05-10', to: '2027-05-01' } } })
    ).toEqual(['params.dateRange.to:dateOrder']);
    expect(
      await invalid({ params: { ...ROUTE, dateRange: { from: '2026-11-01', to: '2026-12-01' } } })
    ).toEqual(['params.dateRange.to:future']);
    expect(await invalid({ params: { ...ROUTE, dateRange: '2027-05' } })).toEqual([
      'params.dateRange:type',
    ]);
    expect(calls(t)).toEqual([]);
    expect(t.state().items).toEqual([]);
    expect(t.emitted('alerts:changed')).toEqual([]);
  });

  it('maps problem documents to SdkError subclasses and leaves the state alone', async () => {
    const t = setup();
    const duplicate = await rejection(() => t.alerts.create({ params: DEL_BOM }));
    expect(duplicate).toBeInstanceOf(ConflictError);
    expect(duplicate.code).toBe('CONFLICT');
    expect(duplicate.status).toBe(409);
    expect(duplicate.problem).toMatchObject({ alertId: 'alr_1', status: 409 });

    // the backend may refuse what the client let through
    server.use(
      http.post(`${BASE}/v1/me/alerts`, () =>
        HttpResponse.json(
          {
            type: 'https://api.ota.com/problems/validation-failed',
            title: 'Validation failed',
            status: 422,
            detail: 'This route is not sold',
            code: 'VALIDATION_FAILED',
            requestId: 'req_1',
            errors: [
              { code: 'route', detail: 'Not sold', source: { pointer: '/params/slices/0' } },
            ],
          },
          {
            status: 422,
            headers: { 'Content-Type': 'application/problem+json', 'X-Request-Id': 'req_1' },
          }
        )
      )
    );
    const refused = await rejection(() => t.alerts.create({ params: ONE_WAY }));
    expect(refused).toBeInstanceOf(UnprocessableError);
    expect(refused.requestId).toBe('req_1');

    server.resetHandlers();
    server.use(...createHandlers({ db: t.db, now: () => NOW }));
    // RequestOpts are forwarded: the header selects a scenario of the mock backend
    const failed = await rejection(() =>
      t.alerts.create({ params: ONE_WAY }, { headers: { 'X-Mock-Scenario': 'server-error' } })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed.status).toBe(500);
    expect(failed.code).toBe('INTERNAL_ERROR');
    const limited = await rejection(() =>
      t.alerts.create({ params: ONE_WAY }, { headers: { 'X-Mock-Scenario': 'rate-limited' } })
    );
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryAfterMs).toBe(1000);

    expect(t.state()).toEqual({ items: [], savedSearches: [], favorites: [], loaded: false });
    expect(t.emitted('alerts:changed')).toEqual([]);
    expect(t.emitted('telemetry:track').filter((e) => e.payload.event === 'alert_create')).toEqual(
      []
    );
  });

  it('rejects an answer that is no alert', async () => {
    const t = setup();
    for (const data of [null, [], { id: 'alr_x' }, { params: ONE_WAY }]) {
      spy('post', '/v1/me/alerts', data);
      const error = await rejection(() => t.alerts.create({ params: ONE_WAY }));
      expect(error).toBeInstanceOf(ApiError);
      expect(error.code).toBe('INVALID_RESPONSE');
      expect(error.retryable).toBe(false);
    }
    expect(t.state().items).toEqual([]);
    expect(t.emitted('alerts:changed')).toEqual([]);
  });
});

// ── guest alerts ─────────────────────────────────────────────────────────────────────────────────

describe('alerts.createGuest', () => {
  it('creates an e-mail alert and keeps nothing of it', async () => {
    const t = setup({ authenticated: false, guest: true });
    const seen = [];
    server.use(
      http.post(`${BASE}/v1/alerts/guest`, async ({ request }) => {
        seen.push(await request.clone().json());
        return undefined;
      })
    );
    const created = await t.alerts.createGuest({
      email: '  visitor@example.com ',
      params: { slices: [{ origin: 'del', destination: 'goi', date: '2027-01-22' }] },
      targetPrice: { amount: '5000.00', currency: 'INR' },
      consent: true,
      channels: ['sms'],
    });
    expect(created).toEqual({ id: 'galr_1', verifyRequired: true });
    expect(seen).toEqual([
      {
        email: 'visitor@example.com',
        params: {
          tripType: 'one_way',
          slices: [{ origin: 'DEL', destination: 'GOI', date: '2027-01-22' }],
          passengers: { adults: 1, children: 0, infants: 0 },
          cabin: 'economy',
        },
        targetPrice: { amount: '5000.00', currency: 'INR' },
        consent: true,
      },
    ]);
    await expect(
      t.alerts.createGuest({ email: 'verified@example.com', params: ROUTE, consent: true })
    ).resolves.toEqual({ id: 'galr_2', verifyRequired: false });
    expect(t.state()).toEqual({ items: [], savedSearches: [], favorites: [], loaded: false });
    expect(t.emitted('alerts:changed')).toEqual([]);
    expect(JSON.stringify(t.store.getState())).not.toContain('visitor@example.com');
  });

  it('validates the address, the consent and what to watch before any request', async () => {
    const t = setup({ authenticated: false, guest: true });
    const invalid = async (input) => {
      const error = await rejection(() => t.alerts.createGuest(input));
      expect(error).toBeInstanceOf(ValidationError);
      return paths(error);
    };
    expect(await invalid(null)).toEqual(['input:type']);
    expect(await invalid({})).toEqual(['email:required', 'params:required', 'consent:consent']);
    expect(
      await invalid({
        email: 'nobody',
        params: { slices: [] },
        targetPrice: { amount: '-5', currency: 'INR' },
        consent: 'yes',
      })
    ).toEqual([
      'email:email',
      'params.slices:required',
      'targetPrice.amount:invalid',
      'consent:consent',
    ]);
    expect(await invalid({ email: 'a@b.co', params: ONE_WAY, consent: false })).toEqual([
      'consent:consent',
    ]);
    expect(calls(t)).toEqual([]);
  });

  it('maps backend failures and rejects a malformed answer', async () => {
    const t = setup({ authenticated: false, guest: true });
    const input = { email: 'visitor@example.com', params: ONE_WAY, consent: true };
    const down = await rejection(() =>
      t.alerts.createGuest(input, { headers: { 'X-Mock-Scenario': 'unavailable' } })
    );
    expect(down).toBeInstanceOf(ApiError);
    expect(down.status).toBe(503);
    expect(down.retryable).toBe(true);
    spy('post', '/v1/alerts/guest', { verifyRequired: true });
    const malformed = await rejection(() => t.alerts.createGuest(input));
    expect(malformed.code).toBe('INVALID_RESPONSE');
  });
});

describe('alerts.unsubscribe', () => {
  it('spends the token of an alert e-mail', async () => {
    const t = setup({ authenticated: false });
    expect(t.db.collection('alerts.guest').has('galr_demo')).toBe(true);
    await expect(t.alerts.unsubscribe('  unsub_demo  ')).resolves.toBeUndefined();
    expect(t.db.collection('alerts.guest').has('galr_demo')).toBe(false);
    // following the link twice is fine
    await expect(t.alerts.unsubscribe('unsub_demo')).resolves.toBeUndefined();
    expect(calls(t)).toEqual(['POST /v1/alerts/unsubscribe', 'POST /v1/alerts/unsubscribe']);
    expect(t.emitted('alerts:changed')).toEqual([]);
  });

  it('rejects an empty or impossible token locally and an unknown one with NotFoundError', async () => {
    const t = setup({ authenticated: false });
    for (const [token, code] of [
      [undefined, 'required'],
      ['   ', 'required'],
      [42, 'required'],
      ['two words', 'invalid'],
      ['x'.repeat(2049), 'invalid'],
    ]) {
      const error = await rejection(() => t.alerts.unsubscribe(token));
      expect(error).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual([`token:${code}`]);
    }
    expect(calls(t)).toEqual([]);
    const unknown = await rejection(() => t.alerts.unsubscribe('unsub_nope'));
    expect(unknown).toBeInstanceOf(NotFoundError);
    expect(unknown.status).toBe(404);
  });
});

// ── list / get ───────────────────────────────────────────────────────────────────────────────────

describe('alerts.list', () => {
  it('loads the alerts once, then answers from the store', async () => {
    const t = setup();
    const first = await t.alerts.list();
    expect(ids(first)).toEqual(['alr_1', 'alr_2', 'alr_3']);
    expect(first[0]).toMatchObject({
      params: DEL_BOM,
      targetPrice: { amount: '4500.00', currency: 'INR' },
      lastPrice: { amount: '5120.00', currency: 'INR' },
      channels: ['email', 'push'],
      frequency: 'instant',
      active: true,
    });
    expect(t.state()).toMatchObject({ items: first, loaded: true });
    first[0].active = false;
    const second = await t.alerts.list();
    expect(second[0].active).toBe(true);
    expect(await t.alerts.list({})).toEqual(second);
    expect(await t.alerts.list(null)).toEqual(second);
    expect(calls(t)).toEqual(['GET /v1/me/alerts']);
    // reading is no change
    expect(t.emitted('alerts:changed')).toEqual([]);
  });

  it('refetches with fresh and forwards RequestOpts', async () => {
    const t = setup();
    await t.alerts.list();
    t.db.collection('alerts').delete('alr_2');
    expect(await t.alerts.list()).toHaveLength(3);
    expect(ids(await t.alerts.list({ fresh: true }))).toEqual(['alr_1', 'alr_3']);
    expect(ids(t.state().items)).toEqual(['alr_1', 'alr_3']);
    expect(
      await t.alerts.list({ fresh: true }, { headers: { 'X-Mock-Scenario': 'empty' } })
    ).toEqual([]);
    expect(t.state()).toMatchObject({ items: [], loaded: true });
    expect(calls(t)).toEqual(['GET /v1/me/alerts', 'GET /v1/me/alerts', 'GET /v1/me/alerts']);
    const error = await rejection(() => t.alerts.list('fresh'));
    expect(error).toBeInstanceOf(ValidationError);
    expect(paths(error)).toEqual(['options:type']);
  });

  it('accepts a Page answer, fills what an alert always has and rejects a malformed list', async () => {
    const t = setup();
    spy('get', '/v1/me/alerts', {
      items: [
        { id: 7, params: ROUTE, channels: ['email', 'email', ''], active: false },
        { id: 'alr_b', params: ONE_WAY },
        { id: 'alr_b', params: ROUTE },
        { id: 'no-params' },
        { params: ONE_WAY },
        'junk',
      ],
      hasMore: false,
    });
    const page = await t.alerts.list();
    expect(page).toEqual([
      { id: '7', params: ROUTE, channels: ['email'], frequency: 'instant', active: false },
      { id: 'alr_b', params: ONE_WAY, channels: [], frequency: 'instant', active: true },
    ]);
    spy('get', '/v1/me/alerts', { alerts: [] });
    const malformed = await rejection(() => t.alerts.list({ fresh: true }));
    expect(malformed).toBeInstanceOf(ApiError);
    expect(malformed.code).toBe('INVALID_RESPONSE');
    expect(ids(t.state().items)).toEqual(['7', 'alr_b']);
  });

  it('maps problem documents to SdkError subclasses and leaves the state alone', async () => {
    const t = setup();
    await t.alerts.list();
    const before = t.state();
    const scenario = (name) => ({ headers: { 'X-Mock-Scenario': name } });
    const failed = await rejection(() => t.alerts.list({ fresh: true }, scenario('server-error')));
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed.status).toBe(500);
    expect(failed.problem.type).toBe('https://api.ota.com/problems/internal-error');
    const limited = await rejection(() => t.alerts.list({ fresh: true }, scenario('rate-limited')));
    expect(limited).toBeInstanceOf(RateLimitError);
    // the backend may end a session the client still believes in
    server.use(
      http.get(`${BASE}/v1/me/alerts`, () =>
        HttpResponse.json(
          {
            type: 'https://api.ota.com/problems/forbidden',
            title: 'Forbidden',
            status: 403,
            detail: 'Alerts are not enabled for this account',
            code: 'FORBIDDEN',
          },
          { status: 403, headers: { 'Content-Type': 'application/problem+json' } }
        )
      )
    );
    const forbidden = await rejection(() => t.alerts.list({ fresh: true }));
    expect(forbidden).toBeInstanceOf(AuthError);
    expect(forbidden.reason).toBe('forbidden');
    expect(t.state()).toBe(before);
  });
});

describe('alerts.get', () => {
  it('always reads the backend and puts the alert in the store', async () => {
    const t = setup();
    const alert = await t.alerts.get('alr_2');
    expect(alert).toMatchObject({ id: 'alr_2', frequency: 'daily', active: true });
    // the store holds it, but the list is not complete
    expect(t.state()).toMatchObject({ items: [alert], loaded: false });
    expect(ids(await t.alerts.list())).toEqual(['alr_1', 'alr_2', 'alr_3']);

    // prices move server-side: a read brings them in
    const moved = await t.alerts.get('alr_2', { headers: { 'X-Mock-Scenario': 'price-drop' } });
    expect(moved.lastPrice).toEqual({ amount: '58178.00', currency: 'INR' });
    expect(t.state().items[1].lastPrice).toEqual({ amount: '58178.00', currency: 'INR' });
    expect(ids(t.state().items)).toEqual(['alr_1', 'alr_2', 'alr_3']);
    // an unchanged alert leaves the stored state as it is
    const before = t.state();
    await t.alerts.get('alr_2');
    expect(t.state()).toBe(before);
    expect(calls(t).filter((c) => c === 'GET /v1/me/alerts/alr_2')).toHaveLength(3);
    expect(t.emitted('alerts:changed')).toEqual([]);
  });

  it('rejects an empty id locally and an unknown one with NotFoundError', async () => {
    const t = setup();
    for (const id of [undefined, '', '  ', {}]) {
      const error = await rejection(() => t.alerts.get(id));
      expect(error).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual(['id:required']);
    }
    expect(calls(t)).toEqual([]);
    const missing = await rejection(() => t.alerts.get('alr_404'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.code).toBe('NOT_FOUND');
    // ids are path segments: they are encoded
    spy('get', '/v1/me/alerts/a%2Fb', { id: 'a/b', params: ROUTE });
    expect((await t.alerts.get('a/b')).id).toBe('a/b');
  });
});

// ── update / pause / resume / remove ─────────────────────────────────────────────────────────────

describe('alerts.update', () => {
  it('patches an alert, stores the answer and emits alerts:changed', async () => {
    const t = setup();
    await t.alerts.list();
    const seen = [];
    server.use(
      http.patch(`${BASE}/v1/me/alerts/:id`, async ({ request }) => {
        seen.push(await request.clone().json());
        return undefined;
      })
    );
    const updated = await t.alerts.update('alr_1', {
      targetPrice: { amount: '4200', currency: 'inr' },
      channels: ['SMS'],
      frequency: 'weekly',
      // fields the backend owns are dropped
      id: 'alr_9',
      lastPrice: { amount: '1.00', currency: 'INR' },
      lowestPrice: { amount: '1.00', currency: 'INR' },
      createdAt: '2020-01-01T00:00:00Z',
      updatedAt: '2020-01-01T00:00:00Z',
      active: undefined,
    });
    expect(seen).toEqual([
      { targetPrice: { amount: '4200', currency: 'INR' }, channels: ['sms'], frequency: 'weekly' },
    ]);
    expect(updated).toMatchObject({
      id: 'alr_1',
      targetPrice: { amount: '4200.00', currency: 'INR' },
      channels: ['sms'],
      frequency: 'weekly',
      lastPrice: { amount: '5120.00', currency: 'INR' },
    });
    expect(t.state().items[0]).toEqual(updated);
    expect(ids(t.state().items)).toEqual(['alr_1', 'alr_2', 'alr_3']);
    expect(t.emitted('alerts:changed').map((e) => e.payload)).toMatchObject([
      { reason: 'updated', id: 'alr_1', alert: updated },
    ]);

    const cleared = await t.alerts.update('alr_1', { targetPrice: null });
    expect(seen[1]).toEqual({ targetPrice: null });
    expect(cleared.targetPrice).toBeUndefined();
    expect(t.state().items[0].targetPrice).toBeUndefined();

    const moved = await t.alerts.update('alr_1', { params: ONE_WAY, active: false });
    expect(seen[2]).toEqual({ params: ONE_WAY, active: false });
    expect(moved).toMatchObject({ params: ONE_WAY, active: false });
    expect(changes(t)).toEqual(['updated:alr_1', 'updated:alr_1', 'updated:alr_1']);
  });

  it('rejects an empty id or patch and invalid fields locally', async () => {
    const t = setup();
    const invalid = async (id, patch) => {
      const error = await rejection(() => t.alerts.update(id, patch));
      expect(error).toBeInstanceOf(ValidationError);
      return paths(error);
    };
    expect(await invalid('', { active: false })).toEqual(['id:required']);
    expect(await invalid('alr_1', undefined)).toEqual(['patch:type']);
    expect(await invalid('alr_1', {})).toEqual(['patch:required']);
    expect(await invalid('alr_1', { id: 'x', lastPrice: null, frequency: undefined })).toEqual([
      'patch:required',
    ]);
    expect(
      await invalid('alr_1', {
        params: { slices: [] },
        targetPrice: 'low',
        channels: ['pigeon'],
        frequency: 'never',
        active: 'no',
      })
    ).toEqual([
      'params.slices:required',
      'targetPrice:type',
      'channels[0]:enum',
      'frequency:enum',
      'active:type',
    ]);
    expect(await invalid('alr_1', { params: null })).toEqual(['params:required']);
    expect(calls(t)).toEqual([]);
  });

  it('maps an unknown alert and a duplicate watch', async () => {
    const t = setup();
    expect(await rejection(() => t.alerts.update('alr_404', { active: false }))).toBeInstanceOf(
      NotFoundError
    );
    expect(await rejection(() => t.alerts.update('alr_2', { params: DEL_BOM }))).toBeInstanceOf(
      ConflictError
    );
    expect(t.state().items).toEqual([]);
    expect(t.emitted('alerts:changed')).toEqual([]);
  });
});

describe('alerts.pause / alerts.resume', () => {
  it('turns an alert off and on again through their endpoint keys', async () => {
    const t = setup();
    await t.alerts.list();
    const paused = await t.alerts.pause('alr_1');
    expect(paused).toMatchObject({ id: 'alr_1', active: false });
    expect(t.state().items[0].active).toBe(false);
    expect(t.db.collection('alerts').get('alr_1').active).toBe(false);
    const resumed = await t.alerts.resume('alr_1');
    expect(resumed.active).toBe(true);
    expect(t.state().items[0].active).toBe(true);
    expect(changes(t)).toEqual(['paused:alr_1', 'resumed:alr_1']);
    expect(calls(t).slice(1)).toEqual(['PATCH /v1/me/alerts/alr_1', 'PATCH /v1/me/alerts/alr_1']);

    // a host may route them elsewhere
    t.endpoints.set('alerts.pause', { method: 'PATCH', path: '/v1/me/alerts/{id}/pause' });
    const seen = spy('patch', '/v1/me/alerts/alr_3/pause', {
      id: 'alr_3',
      params: ROUTE,
      active: false,
    });
    await t.alerts.pause('alr_3', { headers: { 'X-Trace': 't1' } });
    expect(seen[0].body).toEqual({ active: false });
    expect(seen[0].headers.get('x-trace')).toBe('t1');
  });

  it('rejects an empty id locally and an unknown alert with NotFoundError', async () => {
    const t = setup();
    for (const fn of [t.alerts.pause, t.alerts.resume]) {
      const error = await rejection(() => fn(''));
      expect(error).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual(['id:required']);
      expect(await rejection(() => fn('alr_404'))).toBeInstanceOf(NotFoundError);
    }
    expect(t.emitted('alerts:changed')).toEqual([]);
  });
});

describe('alerts.remove', () => {
  it('deletes the alert, drops it from the store and emits alerts:changed', async () => {
    const t = setup();
    await t.alerts.list();
    await expect(t.alerts.remove('alr_2')).resolves.toBeUndefined();
    expect(ids(t.state().items)).toEqual(['alr_1', 'alr_3']);
    expect(t.state().loaded).toBe(true);
    expect(t.db.collection('alerts').has('alr_2')).toBe(false);
    expect(t.emitted('alerts:changed').map((e) => e.payload)).toMatchObject([
      { reason: 'removed', id: 'alr_2' },
    ]);
    expect(t.emitted('alerts:changed')[0].payload.alert).toBeUndefined();

    // an alert the store never held is announced all the same
    const other = setup();
    await other.alerts.remove('alr_1');
    expect(changes(other)).toEqual(['removed:alr_1']);
    expect(other.state().items).toEqual([]);
  });

  it('drops an alert the backend no longer knows and still rejects', async () => {
    const t = setup();
    await t.alerts.list();
    t.db.collection('alerts').delete('alr_3');
    const gone = await rejection(() => t.alerts.remove('alr_3'));
    expect(gone).toBeInstanceOf(NotFoundError);
    expect(ids(t.state().items)).toEqual(['alr_1', 'alr_2']);
    expect(changes(t)).toEqual(['removed:alr_3']);
    // nothing to drop, nothing announced
    expect(await rejection(() => t.alerts.remove('alr_404'))).toBeInstanceOf(NotFoundError);
    expect(changes(t)).toEqual(['removed:alr_3']);
    // any other failure leaves the store alone
    const failed = await rejection(() =>
      t.alerts.remove('alr_1', { headers: { 'X-Mock-Scenario': 'server-error' } })
    );
    expect(failed.status).toBe(500);
    expect(ids(t.state().items)).toEqual(['alr_1', 'alr_2']);
    const error = await rejection(() => t.alerts.remove(null));
    expect(paths(error)).toEqual(['id:required']);
  });
});

// ── history ──────────────────────────────────────────────────────────────────────────────────────

describe('alerts.history', () => {
  it('answers the observed prices, oldest first, without touching the store', async () => {
    const t = setup();
    const points = await t.alerts.history('alr_1');
    expect(points).toHaveLength(8);
    expect(points[0]).toEqual({
      date: '2026-11-20',
      price: { amount: '5480.00', currency: 'INR' },
    });
    expect(points[7]).toEqual({
      date: '2026-12-10',
      price: { amount: '5120.00', currency: 'INR' },
    });
    expect(points.map((p) => p.date)).toEqual(points.map((p) => p.date).sort());
    expect(t.state()).toEqual({ items: [], savedSearches: [], favorites: [], loaded: false });
    expect(calls(t)).toEqual(['GET /v1/me/alerts/alr_1/history']);

    const created = await t.alerts.create({ params: ONE_WAY });
    expect(await t.alerts.history(created.id)).toEqual([
      { date: '2026-12-14', price: created.lastPrice },
    ]);
  });

  it('sorts and cleans what the backend sends, and rejects what is no list', async () => {
    const t = setup();
    spy('get', '/v1/me/alerts/alr_1/history', {
      points: [
        { date: '2026-12-03', price: { amount: 5100, currency: 'INR' } },
        { date: '2026-12-01T06:00:00Z', price: { amount: '5300.00', currency: 'INR' } },
        { date: '2026-12-02', price: { amount: '5200.00' } },
        { date: 'yesterday', price: { amount: '5000.00', currency: 'INR' } },
        { date: '2026-12-01', price: { amount: '5250.00', currency: 'INR' }, source: 'cache' },
        { price: { amount: '1.00', currency: 'INR' } },
        null,
      ],
    });
    expect(await t.alerts.history('alr_1')).toEqual([
      { date: '2026-12-01', price: { amount: '5300.00', currency: 'INR' } },
      { date: '2026-12-01', price: { amount: '5250.00', currency: 'INR' } },
      { date: '2026-12-03', price: { amount: '5100', currency: 'INR' } },
    ]);
    spy('get', '/v1/me/alerts/alr_1/history', { total: 0 });
    const malformed = await rejection(() => t.alerts.history('alr_1'));
    expect(malformed.code).toBe('INVALID_RESPONSE');
  });

  it('rejects an empty id locally and an unknown alert with NotFoundError', async () => {
    const t = setup();
    expect(paths(await rejection(() => t.alerts.history('')))).toEqual(['id:required']);
    expect(await rejection(() => t.alerts.history('alr_404'))).toBeInstanceOf(NotFoundError);
  });
});

// ── forSearch ────────────────────────────────────────────────────────────────────────────────────

describe('alerts.forSearch', () => {
  it('finds the alert that watches the same route, dates, travelers and cabin', async () => {
    const t = setup();
    expect(t.alerts.forSearch(DEL_BOM)).toBeNull();
    await t.alerts.list();
    const found = t.alerts.forSearch(DEL_BOM);
    expect(found).toMatchObject({ id: 'alr_1', active: true });
    // spelling, defaults, filters, currency and result mode do not matter
    expect(
      t.alerts.forSearch({
        slices: [{ origin: ' del', destination: 'bom ', date: '2027-02-12', flexDays: 2 }],
        passengers: { adults: '1' },
        cabin: 'ECONOMY',
        directOnly: true,
        airlines: { include: ['AI'] },
        currency: 'USD',
        resultMode: 'combined',
      }).id
    ).toBe('alr_1');
    expect(t.alerts.forSearch({ slices: [{ ...DEL_BOM.slices[0] }] }).id).toBe('alr_1');
    // a round trip with a child
    expect(
      t.alerts.forSearch({
        tripType: 'round_trip',
        slices: [
          { origin: 'BLR', destination: 'DXB', date: '2027-03-05' },
          { origin: 'DXB', destination: 'BLR', date: '2027-03-12' },
        ],
        passengers: { adults: 2, children: 1, infants: 0, childAges: [7] },
        cabin: 'economy',
      }).id
    ).toBe('alr_2');

    const slice = DEL_BOM.slices[0];
    const other = (patch) => t.alerts.forSearch({ ...DEL_BOM, ...patch });
    expect(other({ slices: [{ ...slice, date: '2027-02-13' }] })).toBeNull();
    expect(other({ slices: [{ ...slice, destination: 'GOI' }] })).toBeNull();
    expect(other({ slices: [{ ...slice, origin: 'BOM', destination: 'DEL' }] })).toBeNull();
    expect(other({ passengers: { adults: 2, children: 0, infants: 0 } })).toBeNull();
    expect(other({ passengers: { adults: 1, children: 0, infants: 1 } })).toBeNull();
    expect(other({ cabin: 'business' })).toBeNull();
    expect(
      other({ slices: [slice, { origin: 'BOM', destination: 'DEL', date: '2027-02-15' }] })
    ).toBeNull();

    // a copy, not the stored alert
    found.active = false;
    expect(t.alerts.forSearch(DEL_BOM).active).toBe(true);
    expect(calls(t)).toEqual(['GET /v1/me/alerts']);
  });

  it('falls back to a route alert that covers the outbound slice, active alerts first', async () => {
    const t = setup();
    await t.alerts.list();
    // alr_3 (paused) watches BOM → LHR over April 2027
    const april = (date, extra = {}) => ({
      slices: [{ origin: 'BOM', destination: 'LHR', date }, ...(extra.back || [])],
      passengers: { adults: 3, children: 0, infants: 0 },
      cabin: 'business',
    });
    expect(t.alerts.forSearch(april('2027-04-01'))).toMatchObject({ id: 'alr_3', active: false });
    expect(t.alerts.forSearch(april('2027-04-30')).id).toBe('alr_3');
    expect(
      t.alerts.forSearch(
        april('2027-04-12', { back: [{ origin: 'LHR', destination: 'BOM', date: '2027-05-20' }] })
      ).id
    ).toBe('alr_3');
    expect(t.alerts.forSearch(april('2027-03-31'))).toBeNull();
    expect(t.alerts.forSearch(april('2027-05-01'))).toBeNull();
    expect(
      t.alerts.forSearch({ slices: [{ origin: 'LHR', destination: 'BOM', date: '2027-04-12' }] })
    ).toBeNull();
    // the route form itself
    expect(
      t.alerts.forSearch({
        origin: 'bom',
        destination: 'lhr',
        dateRange: { from: '2027-04-01', to: '2027-04-30' },
      }).id
    ).toBe('alr_3');
    expect(
      t.alerts.forSearch({
        origin: 'BOM',
        destination: 'LHR',
        dateRange: { from: '2027-04-01', to: '2027-04-29' },
      })
    ).toBeNull();

    // exact + active wins over covering + active, which wins over anything paused
    const exact = await t.alerts.create({ params: april('2027-04-12') });
    const covering = await t.alerts.create({
      params: {
        origin: 'BOM',
        destination: 'LHR',
        dateRange: { from: '2027-04-10', to: '2027-04-20' },
      },
    });
    expect(t.alerts.forSearch(april('2027-04-12')).id).toBe(exact.id);
    expect(t.alerts.forSearch(april('2027-04-15')).id).toBe(covering.id);
    expect(t.alerts.forSearch(april('2027-04-25')).id).toBe('alr_3');
    await t.alerts.pause(exact.id);
    expect(t.alerts.forSearch(april('2027-04-12')).id).toBe(covering.id);
    await t.alerts.pause(covering.id);
    expect(t.alerts.forSearch(april('2027-04-12')).id).toBe(exact.id);
    await t.alerts.remove(exact.id);
    expect(t.alerts.forSearch(april('2027-04-12')).id).toBe('alr_3');
  });

  it('treats multi-city legs in any order as the same search', async () => {
    const t = setup();
    const legs = [
      { origin: 'DEL', destination: 'BOM', date: '2027-03-01' },
      { origin: 'BOM', destination: 'GOI', date: '2027-03-05' },
      { origin: 'GOI', destination: 'BLR', date: '2027-03-09' },
    ];
    const alert = await t.alerts.create({ params: { slices: [legs[2], legs[0], legs[1]] } });
    expect(alert.params.tripType).toBe('multi_city');
    expect(alert.params.slices).toEqual(legs);
    expect(t.alerts.forSearch({ slices: [legs[1], legs[2], legs[0]] }).id).toBe(alert.id);
    expect(t.alerts.forSearch({ slices: [legs[0], legs[1]] })).toBeNull();
    // a return before the departure is not reordered: it is an error
    const error = await rejection(() =>
      t.alerts.create({
        params: { slices: [legs[1], { origin: 'GOI', destination: 'BOM', date: '2027-03-02' }] },
      })
    );
    expect(paths(error)).toEqual(['params.slices[1].date:dateOrder']);
  });

  it('never throws and never reaches the network', async () => {
    const t = setup();
    await t.alerts.list();
    const cyclic = { slices: [{ origin: 'DEL', destination: 'BOM', date: '2027-02-12' }] };
    cyclic.slices[0].date = cyclic;
    for (const value of [
      undefined,
      null,
      'DEL-BOM',
      42,
      [],
      {},
      { slices: [] },
      { slices: [null] },
      { slices: 'DEL-BOM' },
      { origin: '' },
      { dateRange: {} },
      { slices: [{ origin: 'DEL', destination: 'BOM', date: '2027-02-12' }], cabin: 7 },
      { slices: [{}], passengers: { adults: Symbol('one'), youth: Symbol('two') } },
      cyclic,
    ]) {
      expect(t.alerts.forSearch(value)).toBeNull();
    }
    expect(calls(t)).toEqual(['GET /v1/me/alerts']);
  });
});

// ── saved searches ───────────────────────────────────────────────────────────────────────────────

describe('alerts.savedSearches', () => {
  it('saves, lists and removes searches in the store', async () => {
    const t = setup();
    const seen = [];
    server.use(
      http.post(`${BASE}/v1/me/saved-searches`, async ({ request }) => {
        seen.push(await request.clone().json());
        return undefined;
      })
    );
    const saved = await t.alerts.savedSearches.save(
      { slices: [{ origin: 'del', destination: 'goi', date: '2027-01-22' }], maxStops: 1 },
      { name: '  Goa in January ' }
    );
    expect(seen).toEqual([
      {
        params: {
          tripType: 'one_way',
          slices: [{ origin: 'DEL', destination: 'GOI', date: '2027-01-22' }],
          passengers: { adults: 1, children: 0, infants: 0 },
          cabin: 'economy',
          maxStops: 1,
        },
        name: 'Goa in January',
      },
    ]);
    expect(saved).toEqual({
      id: 'ssr_3',
      name: 'Goa in January',
      params: seen[0].params,
      createdAt: '2026-12-14T10:00:00Z',
    });
    expect(t.state().savedSearches).toEqual([saved]);

    const list = await t.alerts.savedSearches.list();
    expect(ids(list)).toEqual(['ssr_1', 'ssr_2', 'ssr_3']);
    expect(list[0]).toMatchObject({ name: 'Goa long weekend' });
    expect(list[1].name).toBeUndefined();
    expect(t.state().savedSearches).toEqual(list);
    // no `fresh` option: every call reads the backend
    await t.alerts.savedSearches.list();
    const unnamed = await t.alerts.savedSearches.save(ONE_WAY, { name: '   ' });
    expect(seen[1]).toEqual({ params: ONE_WAY });
    expect(unnamed.name).toBeUndefined();
    await t.alerts.savedSearches.save(ONE_WAY, null);

    await expect(t.alerts.savedSearches.remove('ssr_1')).resolves.toBeUndefined();
    expect(ids(t.state().savedSearches)).toEqual(['ssr_2', 'ssr_3', 'ssr_4', 'ssr_5']);
    expect(t.db.collection('savedSearches').has('ssr_1')).toBe(false);
    expect(calls(t)).toEqual([
      'POST /v1/me/saved-searches',
      'GET /v1/me/saved-searches',
      'GET /v1/me/saved-searches',
      'POST /v1/me/saved-searches',
      'POST /v1/me/saved-searches',
      'DELETE /v1/me/saved-searches/ssr_1',
    ]);
    // saved searches are not price alerts
    expect(t.emitted('alerts:changed')).toEqual([]);
    expect(t.state().items).toEqual([]);
  });

  it('validates before any request and maps backend failures', async () => {
    const t = setup();
    const invalid = async (fn) => {
      const error = await rejection(fn);
      expect(error).toBeInstanceOf(ValidationError);
      return paths(error);
    };
    const { savedSearches } = t.alerts;
    expect(await invalid(() => savedSearches.save())).toEqual(['params:required']);
    expect(await invalid(() => savedSearches.save(ROUTE))).toEqual(['params.slices:required']);
    expect(
      await invalid(() =>
        savedSearches.save(
          { slices: [{ origin: 'DEL', destination: 'DEL', date: '2020-01-01' }] },
          { name: 'x'.repeat(81) }
        )
      )
    ).toEqual([
      'params.slices[0].destination:sameAirport',
      'params.slices[0].date:future',
      'name:maxLength',
    ]);
    expect(await invalid(() => savedSearches.save(ONE_WAY, { name: 7 }))).toEqual(['name:type']);
    expect(await invalid(() => savedSearches.save(ONE_WAY, 'Goa'))).toEqual(['options:type']);
    expect(await invalid(() => savedSearches.remove(''))).toEqual(['id:required']);
    expect(await invalid(() => savedSearches.run())).toEqual(['id:required']);
    expect(calls(t)).toEqual([]);

    expect(await rejection(() => savedSearches.remove('ssr_404'))).toBeInstanceOf(NotFoundError);
    const failed = await rejection(() =>
      savedSearches.list({ headers: { 'X-Mock-Scenario': 'server-error' } })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed.status).toBe(500);
    spy('get', '/v1/me/saved-searches', {
      items: [{ id: 'a', params: ONE_WAY }, { id: 'b', params: ROUTE }, { id: 'c' }],
    });
    expect(ids(await savedSearches.list())).toEqual(['a']);
    spy('post', '/v1/me/saved-searches', { id: 'ssr_x', params: ROUTE });
    expect((await rejection(() => savedSearches.save(ONE_WAY))).code).toBe('INVALID_RESPONSE');
    expect(ids(t.state().savedSearches)).toEqual(['a']);
  });

  it('runs a saved search through search.create', async () => {
    const t = setup();
    await t.alerts.savedSearches.list();
    const opts = { timeoutMs: 5000 };
    const session = await t.alerts.savedSearches.run('ssr_2', opts);
    expect(session).toEqual(SESSION);
    expect(t.search.create).toHaveBeenCalledTimes(1);
    const [params, options, forwarded] = t.search.create.mock.calls[0];
    expect(params).toEqual({
      tripType: 'one_way',
      slices: [{ origin: 'BOM', destination: 'SIN', date: '2027-02-20' }],
      passengers: { adults: 1, children: 0, infants: 0 },
      cabin: 'business',
      maxStops: 1,
    });
    expect(options).toEqual({});
    expect(forwarded).toEqual(opts);
    // search gets its own copy, not the frozen record of the store
    expect(Object.isFrozen(params)).toBe(false);
    expect(params).not.toBe(t.state().savedSearches[1].params);
    // the list was in the store: nothing was fetched for the run
    expect(calls(t)).toEqual(['GET /v1/me/saved-searches']);
  });

  it('fetches the list once when the store does not hold the search', async () => {
    const t = setup();
    await expect(t.alerts.savedSearches.run('ssr_1')).resolves.toEqual(SESSION);
    expect(t.search.create.mock.calls[0][0].slices).toHaveLength(2);
    expect(ids(t.state().savedSearches)).toEqual(['ssr_1', 'ssr_2']);
    expect(calls(t)).toEqual(['GET /v1/me/saved-searches']);

    const missing = await rejection(() => t.alerts.savedSearches.run('ssr_404'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.details).toEqual({ id: 'ssr_404' });
    expect(calls(t)).toEqual(['GET /v1/me/saved-searches', 'GET /v1/me/saved-searches']);
    expect(t.search.create).toHaveBeenCalledTimes(1);
  });

  it('hands on what search.create rejects with and needs a search module', async () => {
    const stale = new ValidationError('The search is invalid', {
      issues: [{ path: 'slices[0].date', code: 'future', message: 'validation.future' }],
    });
    const t = setup({ modules: { search: { create: vi.fn(async () => Promise.reject(stale)) } } });
    expect(await rejection(() => t.alerts.savedSearches.run('ssr_1'))).toBe(stale);

    for (const search of [undefined, {}, { create: 'soon' }]) {
      const bare = setup({ modules: search === undefined ? { search: {} } : { search } });
      const error = await rejection(() => bare.alerts.savedSearches.run('ssr_1'));
      expect(error).toBeInstanceOf(UnsupportedError);
      expect(error.feature).toBe('search.create');
      expect(calls(bare)).toEqual([]);
    }
  });
});

// ── favourites ───────────────────────────────────────────────────────────────────────────────────

describe('alerts.favorites', () => {
  it('adds routes in both spellings, lists and removes favourites in the store', async () => {
    const t = setup();
    const seen = [];
    server.use(
      http.post(`${BASE}/v1/me/favorites`, async ({ request }) => {
        seen.push(await request.clone().json());
        return undefined;
      })
    );
    const added = await t.alerts.favorites.add({ route: { origin: 'blr', destination: 'ccu' } });
    expect(added).toEqual({
      id: 'fav_3',
      type: 'route',
      route: { origin: 'BLR', destination: 'CCU' },
      createdAt: '2026-12-14T10:00:00Z',
    });
    const spelled = await t.alerts.favorites.add({ route: ' ccu - blr ' });
    expect(spelled.route).toEqual({ origin: 'CCU', destination: 'BLR' });
    expect(seen).toEqual([
      { route: { origin: 'BLR', destination: 'CCU' } },
      { route: { origin: 'CCU', destination: 'BLR' } },
    ]);
    expect(ids(t.state().favorites)).toEqual(['fav_3', 'fav_4']);
    // the same route again is the same favourite
    expect((await t.alerts.favorites.add({ route: 'BLR-CCU' })).id).toBe('fav_3');
    expect(ids(t.state().favorites)).toEqual(['fav_3', 'fav_4']);

    const list = await t.alerts.favorites.list();
    expect(ids(list)).toEqual(['fav_1', 'fav_2', 'fav_3', 'fav_4']);
    // the seeded offer expired: its route is kept
    expect(list[1]).toEqual({
      id: 'fav_2',
      type: 'route',
      expired: true,
      route: { origin: 'BOM', destination: 'DXB' },
      price: { amount: '18450.00', currency: 'INR' },
      createdAt: '2026-12-01T09:30:00Z',
    });
    expect(t.state().favorites).toEqual(list);

    await expect(t.alerts.favorites.remove('fav_1')).resolves.toBeUndefined();
    expect(ids(t.state().favorites)).toEqual(['fav_2', 'fav_3', 'fav_4']);
    expect(t.db.collection('favorites').has('fav_1')).toBe(false);
    expect(t.emitted('alerts:changed')).toEqual([]);
  });

  it('favourites an offer, sending the route of an offer the search slice holds', async () => {
    const t = setup({
      backend: { offers: { off_known: { route: { origin: 'DEL', destination: 'DXB' } } } },
    });
    t.store.registerSlice('search', {
      initial: {
        offers: {
          byId: {
            off_local: {
              id: 'off_local',
              slices: [
                { origin: { code: 'MAA' }, destination: { code: 'SIN' } },
                { origin: { code: 'SIN' }, destination: { code: 'MAA' } },
              ],
            },
            off_plain: { id: 'off_plain', slices: [{ origin: 'hyd', destination: 'goi' }] },
            off_odd: { id: 'off_odd', slices: [{ origin: { code: 'X' }, destination: null }] },
          },
          allIds: ['off_local', 'off_plain', 'off_odd'],
        },
      },
    });
    const seen = [];
    server.use(
      http.post(`${BASE}/v1/me/favorites`, async ({ request }) => {
        seen.push(await request.clone().json());
        return undefined;
      })
    );
    const local = await t.alerts.favorites.add('off_local');
    expect(local).toMatchObject({
      id: 'fav_3',
      type: 'offer',
      offerId: 'off_local',
      route: { origin: 'MAA', destination: 'SIN' },
      expiresAt: '2026-12-14T10:30:00Z',
    });
    expect((await t.alerts.favorites.add({ offerId: 'off_plain' })).route).toEqual({
      origin: 'HYD',
      destination: 'GOI',
    });
    // an offer the client does not hold goes by its id alone: the backend knows it, or not
    const known = await t.alerts.favorites.add('off_known');
    expect(known.route).toEqual({ origin: 'DEL', destination: 'DXB' });
    const gone = await rejection(() => t.alerts.favorites.add('off_odd'));
    expect(gone).toBeInstanceOf(NotFoundError);
    expect(seen).toEqual([
      { offerId: 'off_local', route: { origin: 'MAA', destination: 'SIN' } },
      { offerId: 'off_plain', route: { origin: 'HYD', destination: 'GOI' } },
      { offerId: 'off_known' },
      { offerId: 'off_odd' },
    ]);
    expect(ids(t.state().favorites)).toEqual(['fav_3', 'fav_4', 'fav_5']);
    expect(t.state().favorites.map((f) => f.type)).toEqual(['offer', 'offer', 'offer']);
  });

  it('validates before any request and maps backend failures', async () => {
    const t = setup();
    const invalid = async (fn) => {
      const error = await rejection(fn);
      expect(error).toBeInstanceOf(ValidationError);
      return paths(error);
    };
    const { favorites } = t.alerts;
    expect(await invalid(() => favorites.add())).toEqual(['target:required']);
    expect(await invalid(() => favorites.add('  '))).toEqual(['target:required']);
    expect(await invalid(() => favorites.add({}))).toEqual(['offerId:required']);
    expect(await invalid(() => favorites.add('x'.repeat(257)))).toEqual(['offerId:maxLength']);
    expect(await invalid(() => favorites.add({ route: null }))).toEqual(['route:required']);
    expect(await invalid(() => favorites.add({ route: 7 }))).toEqual(['route:type']);
    expect(await invalid(() => favorites.add({ route: 'Delhi to Goa' }))).toEqual([
      'route:invalid',
    ]);
    expect(await invalid(() => favorites.add({ route: { origin: 'DEL' } }))).toEqual([
      'route.destination:required',
    ]);
    expect(
      await invalid(() => favorites.add({ route: { origin: 'DELHI', destination: 'GOI' } }))
    ).toEqual(['route.origin:iata']);
    expect(await invalid(() => favorites.add({ route: 'DEL-DEL' }))).toEqual([
      'route.destination:sameAirport',
    ]);
    expect(await invalid(() => favorites.remove())).toEqual(['id:required']);
    expect(calls(t)).toEqual([]);

    expect(await rejection(() => favorites.remove('fav_404'))).toBeInstanceOf(NotFoundError);
    expect(
      await rejection(() => favorites.list({ headers: { 'X-Mock-Scenario': 'rate-limited' } }))
    ).toBeInstanceOf(RateLimitError);
    spy('get', '/v1/me/favorites', [
      { id: 'f1', offerId: 'off_1', route: { origin: 'del', destination: 'bom' } },
      { id: 'f2', type: 'route' },
      { offerId: 'off_2' },
    ]);
    expect(await favorites.list()).toEqual([
      { id: 'f1', type: 'offer', offerId: 'off_1', route: { origin: 'DEL', destination: 'BOM' } },
      { id: 'f2', type: 'route' },
    ]);
    spy('post', '/v1/me/favorites', { route: { origin: 'DEL', destination: 'BOM' } });
    expect((await rejection(() => favorites.add('off_1'))).code).toBe('INVALID_RESPONSE');
    spy('get', '/v1/me/favorites', { favorites: [] });
    expect((await rejection(() => favorites.list())).code).toBe('INVALID_RESPONSE');
    expect(ids(t.state().favorites)).toEqual(['f1', 'f2']);
  });
});

// ── session changes ──────────────────────────────────────────────────────────────────────────────

describe('session changes', () => {
  it('drops everything when another user signs in', async () => {
    const t = setup();
    await t.alerts.list();
    await t.alerts.savedSearches.list();
    await t.alerts.favorites.list();
    // the same user again: nothing changes
    const before = t.state();
    t.authenticateAs(TEST_USER);
    expect(t.state()).toBe(before);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(t.state()).toEqual({ items: [], savedSearches: [], favorites: [], loaded: false });
    expect(t.alerts.forSearch(DEL_BOM)).toBeNull();
    await t.alerts.list();
    expect(calls(t).filter((c) => c === 'GET /v1/me/alerts')).toHaveLength(2);
    expect(t.emitted('alerts:changed')).toEqual([]);
  });

  it('drops everything when the session ends', async () => {
    const t = setup();
    await t.alerts.list();
    t.auth.clearTokens();
    expect(t.state()).toEqual({ items: [], savedSearches: [], favorites: [], loaded: false });
    expect(await rejection(() => t.alerts.list())).toBeInstanceOf(AuthError);
  });

  it('aborts a request of the previous user and keeps its answer out of the store', async () => {
    const t = setup();
    const release = gated('get', '/v1/me/alerts', [{ id: 'old_1', params: ROUTE }]);
    const settled = rejection(() => t.alerts.list());
    await until(() => t.http.inflight('alerts') === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    release();
    expect(await settled).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toMatchObject({ items: [], loaded: false });
  });

  it('keeps a late answer out of the store even when the request could not be aborted', async () => {
    const t = setup();
    // the session changes in the very tick the request is issued, before it is in flight
    const pending = t.alerts.create({ params: ONE_WAY });
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    await pending.catch(() => undefined);
    expect(t.state()).toMatchObject({ items: [], loaded: false });
    expect(t.emitted('alerts:changed')).toEqual([]);
  });

  it('leaves a guest request alone when the session changes', async () => {
    const t = setup();
    const release = gated('post', '/v1/alerts/guest', { id: 'galr_7', verifyRequired: false });
    const pending = t.alerts.createGuest({ email: 'a@b.co', params: ONE_WAY, consent: true });
    await until(() => t.http.inflight('alerts.public') === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    release();
    await expect(pending).resolves.toEqual({ id: 'galr_7', verifyRequired: false });
  });
});

// ── inside a client ──────────────────────────────────────────────────────────────────────────────

describe('inside a client', () => {
  it('is exposed as client.alerts, follows login / logout and is destroyed with the client', async () => {
    server.use(
      ...createHandlers({ now: () => NOW }),
      http.post(`${BASE}/v1/auth/logout`, () => new HttpResponse(null, { status: 204 }))
    );
    const create = vi.fn(async () => ({ ...SESSION }));
    const client = createTestClient({
      modules: {
        alerts: createAlertsModule,
        search: (ctx) => ctx.access.wrap('search', { create, destroy() {} }),
      },
      isolate: true,
    });
    try {
      expect(await rejection(() => client.alerts.list())).toBeInstanceOf(AuthError);
      expect(client.alerts.forSearch(DEL_BOM)).toBeNull();
      client.auth.setTokens({
        accessToken: 'acc_client',
        refreshToken: 'ref_client',
        user: TEST_USER,
      });
      expect(await client.alerts.list()).toHaveLength(3);
      expect(client.alerts.forSearch(DEL_BOM).id).toBe('alr_1');
      expect(client.store.get('alerts.loaded')).toBe(true);
      await expect(client.alerts.savedSearches.run('ssr_2')).resolves.toEqual(SESSION);
      expect(create).toHaveBeenCalledTimes(1);

      await client.auth.logout();
      expect(client.store.get('alerts')).toEqual({
        items: [],
        savedSearches: [],
        favorites: [],
        loaded: false,
      });
      expect(client.alerts.forSearch(DEL_BOM)).toBeNull();
    } finally {
      client.destroy();
    }
    // the client destroyed the module: it refuses further work
    expect(await rejection(() => client.alerts.unsubscribe('unsub_demo'))).toBeInstanceOf(
      AbortError
    );
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('destroy', () => {
  it('removes its listeners, leaves no timer and refuses further work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const t = setup({ inProcess: true });
    const before = t.events.listenerCount('auth:login');
    expect(before).toBeGreaterThan(0);
    await t.alerts.list();
    await t.alerts.create({ params: ONE_WAY });
    // the module itself never arms a timer: its requests are settled, nothing is pending
    expect(vi.getTimerCount()).toBe(0);

    t.alerts.destroy();
    t.alerts.destroy();
    for (const event of ['auth:login', 'auth:logout', 'auth:expired']) {
      expect(t.events.listenerCount(event)).toBe(before - 1);
    }
    const snapshot = t.state();
    const attempts = [
      () => t.alerts.list({ fresh: true }),
      () => t.alerts.list(),
      () => t.alerts.create({ params: ONE_WAY }),
      () => t.alerts.createGuest({ email: 'a@b.co', params: ONE_WAY, consent: true }),
      () => t.alerts.unsubscribe('unsub_demo'),
      () => t.alerts.get('alr_1'),
      () => t.alerts.update('alr_1', { active: false }),
      () => t.alerts.pause('alr_1'),
      () => t.alerts.resume('alr_1'),
      () => t.alerts.remove('alr_1'),
      () => t.alerts.history('alr_1'),
      () => t.alerts.savedSearches.save(ONE_WAY),
      () => t.alerts.savedSearches.list(),
      () => t.alerts.savedSearches.remove('ssr_1'),
      () => t.alerts.savedSearches.run('ssr_1'),
      () => t.alerts.favorites.add('off_1'),
      () => t.alerts.favorites.list(),
      () => t.alerts.favorites.remove('fav_1'),
    ];
    const requests = calls(t).length;
    for (const attempt of attempts) {
      const error = await rejection(attempt);
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(calls(t)).toHaveLength(requests);
    expect(t.search.create).not.toHaveBeenCalled();
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(t.state()).toBe(snapshot);
    // the pure lookup keeps answering from the store
    expect(t.alerts.forSearch(ONE_WAY).id).toBe('alr_4');

    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts what is in flight, guest requests included', async () => {
    const t = setup();
    const releaseList = gated('get', '/v1/me/alerts', []);
    const releaseGuest = gated('post', '/v1/alerts/guest', { id: 'galr_7' });
    const list = rejection(() => t.alerts.list());
    const guest = rejection(() =>
      t.alerts.createGuest({ email: 'a@b.co', params: ONE_WAY, consent: true })
    );
    await until(() => t.http.inflight('alerts') === 1 && t.http.inflight('alerts.public') === 1);
    t.alerts.destroy();
    releaseList();
    releaseGuest();
    expect(await list).toBeInstanceOf(AbortError);
    expect(await guest).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toMatchObject({ items: [], loaded: false });
  });
});
