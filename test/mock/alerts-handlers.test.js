// Tests for src/mock/handlers/alerts.js: every route of the in-memory alerts backend answers with
// the shapes of src/types.js ({ data, meta? } envelopes or 204 on success, RFC 9457 problem
// documents on failure), alerts / saved searches / favourites are stateful and shared through
// options.db, the fixtures are consistent, and the documented error scenarios can be selected.
// Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in between).
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/alerts.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const MINUTE_MS = 60 * 1000;
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const IATA = /^[A-Z]{3}$/;
const CHANNELS = ['email', 'push', 'sms'];
const FREQUENCIES = ['instant', 'daily', 'weekly'];

const ONE_WAY = Object.freeze({
  tripType: 'one_way',
  slices: [{ origin: 'DEL', destination: 'GOI', date: '2027-01-22' }],
  passengers: { adults: 2, children: 0, infants: 0 },
  cabin: 'economy',
});
const ROUTE = Object.freeze({
  origin: 'DEL',
  destination: 'SIN',
  dateRange: { from: '2027-05-01', to: '2027-05-31' },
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

// ── shape checks (src/types.js) ──────────────────────────────────────────────────────────────────

function expectMoney(m) {
  expect(m.amount).toMatch(/^\d+(\.\d+)?$/);
  expect(m.currency).toMatch(/^[A-Z]{3}$/);
}

function expectSearchParams(params) {
  expect(['one_way', 'round_trip', 'multi_city']).toContain(params.tripType);
  expect(params.slices.length).toBeGreaterThan(0);
  for (const slice of params.slices) {
    expect(slice.origin).toMatch(IATA);
    expect(slice.destination).toMatch(IATA);
    expect(slice.date).toMatch(DATE);
  }
  expect(params.passengers.adults).toBeGreaterThanOrEqual(0);
  expect(['economy', 'premium_economy', 'business', 'first']).toContain(params.cabin);
}

function expectAlert(alert) {
  expect(typeof alert.id).toBe('string');
  if (Array.isArray(alert.params.slices)) expectSearchParams(alert.params);
  else {
    expect(alert.params.origin).toMatch(IATA);
    expect(alert.params.destination).toMatch(IATA);
    expect(alert.params.dateRange.from).toMatch(DATE);
    expect(alert.params.dateRange.to).toMatch(DATE);
  }
  for (const key of ['targetPrice', 'lastPrice', 'lowestPrice']) {
    if (alert[key] !== undefined) expectMoney(alert[key]);
  }
  expect(alert.channels.length).toBeGreaterThan(0);
  for (const channel of alert.channels) expect(CHANNELS).toContain(channel);
  expect(FREQUENCIES).toContain(alert.frequency);
  expect(typeof alert.active).toBe('boolean');
  expect(alert.createdAt).toMatch(ISO);
}

function expectSavedSearch(saved) {
  expect(typeof saved.id).toBe('string');
  if (saved.name !== undefined) expect(typeof saved.name).toBe('string');
  expectSearchParams(saved.params);
  expect(saved.createdAt).toMatch(ISO);
}

function expectFavorite(favorite) {
  expect(typeof favorite.id).toBe('string');
  expect(['offer', 'route']).toContain(favorite.type);
  expect(favorite.route.origin).toMatch(IATA);
  expect(favorite.route.destination).toMatch(IATA);
  if (favorite.type === 'offer') expect(typeof favorite.offerId).toBe('string');
  else expect(favorite.offerId).toBeUndefined();
  if (favorite.price !== undefined) expectMoney(favorite.price);
  expect(favorite.createdAt).toMatch(ISO);
}

function expectPoints(points) {
  for (const point of points) {
    expect(point.date).toMatch(DATE);
    expectMoney(point.price);
  }
  expect(points.map((p) => p.date)).toEqual(points.map((p) => p.date).sort());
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

const pointers = (res) => res.json.errors.map((e) => `${e.source.pointer}:${e.code}`);

let db;

/** Install a fresh backend for the test (returns its db). */
function backend(options = {}) {
  db = createMockDb({ now: () => NOW });
  server.use(...createHandlers({ db, now: () => NOW, ...options }));
  return db;
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

describe('fixtures', () => {
  it('seed alerts of both forms, saved searches and favourites with the documented shapes', () => {
    const alerts = fixture('alerts/alerts.json');
    expect(alerts.map((a) => a.id)).toEqual(['alr_1', 'alr_2', 'alr_3']);
    for (const alert of alerts) expectAlert(alert);
    expect(alerts.some((a) => Array.isArray(a.params.slices))).toBe(true);
    expect(alerts.some((a) => a.params.dateRange)).toBe(true);
    expect(alerts.some((a) => a.active === false)).toBe(true);

    const saved = fixture('alerts/saved-searches.json');
    expect(saved).toHaveLength(2);
    for (const row of saved) expectSavedSearch(row);

    const favorites = fixture('alerts/favorites.json');
    expect(favorites.map((f) => f.type).sort()).toEqual(['offer', 'route']);
    for (const favorite of favorites) expectFavorite(favorite);
  });

  it('carry a price history that agrees with the last and lowest price of every alert', () => {
    const history = fixture('alerts/price-history.json');
    for (const alert of fixture('alerts/alerts.json')) {
      const points = history[alert.id];
      expect(points.length).toBeGreaterThan(2);
      expectPoints(points);
      expect(points[points.length - 1].price).toEqual(alert.lastPrice);
      const lowest = Math.min(...points.map((p) => Number(p.price.amount)));
      expect(Number(alert.lowestPrice.amount)).toBe(lowest);
      expect(points[0].date).toBe(alert.createdAt.slice(0, 10));
    }
  });
});

// ── routing ──────────────────────────────────────────────────────────────────────────────────────

describe('routes', () => {
  it('registers one handler per alerts route, without duplicates', () => {
    const table = createEndpoints().all();
    const keys = Object.keys(table).filter((k) => k.startsWith('alerts.'));
    expect(keys).toHaveLength(16);
    const built = createHandlers();
    const ids = built.map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(ids).size).toBe(ids.length);
    // `alerts.update`, `alerts.pause` and `alerts.resume` share one PATCH route
    const wanted = new Set(
      keys.map((k) => `${table[k].method} ${BASE}${table[k].path.replace(/\{(\w+)\}/g, ':$1')}`)
    );
    expect(ids.sort()).toEqual([...wanted].sort());
    expect(ids).toHaveLength(14);
    // only routes of this module's namespace
    expect(
      ids.every((id) => /\/v1\/(me\/(alerts|saved-searches|favorites)|alerts\/)/.test(id))
    ).toBe(true);
    expect(Array.isArray(handlers)).toBe(true);
    expect(handlers).toHaveLength(14);
  });

  it('answers every route of the module with the default handlers', async () => {
    server.use(...handlers);
    const list = await call('GET', '/v1/me/alerts');
    expect(list.status).toBe(200);
    expect(list.json.data).toHaveLength(3);
    const created = await call('POST', '/v1/me/alerts', { body: { params: ONE_WAY } });
    expect(created.status).toBe(201);
    const id = created.json.data.id;
    expect((await call('GET', `/v1/me/alerts/${id}`)).status).toBe(200);
    expect((await call('GET', `/v1/me/alerts/${id}/history`)).status).toBe(200);
    expect(
      (await call('PATCH', `/v1/me/alerts/${id}`, { body: { frequency: 'daily' } })).status
    ).toBe(200);
    expect((await call('DELETE', `/v1/me/alerts/${id}`)).status).toBe(204);
    const guest = await call('POST', '/v1/alerts/guest', {
      auth: false,
      body: { email: 'visitor@example.com', params: ONE_WAY, consent: true },
    });
    expect(guest.status).toBe(201);
    expect(
      (
        await call('POST', '/v1/alerts/unsubscribe', {
          auth: false,
          body: { token: `unsub_${guest.json.data.id}` },
        })
      ).status
    ).toBe(204);
    expect((await call('GET', '/v1/me/saved-searches')).status).toBe(200);
    const saved = await call('POST', '/v1/me/saved-searches', { body: { params: ONE_WAY } });
    expect(saved.status).toBe(201);
    expect((await call('DELETE', `/v1/me/saved-searches/${saved.json.data.id}`)).status).toBe(204);
    expect((await call('GET', '/v1/me/favorites')).status).toBe(200);
    const favorite = await call('POST', '/v1/me/favorites', {
      body: { route: { origin: 'BLR', destination: 'CCU' } },
    });
    expect(favorite.status).toBe(201);
    expect((await call('DELETE', `/v1/me/favorites/${favorite.json.data.id}`)).status).toBe(204);
  });
});

// ── price alerts ─────────────────────────────────────────────────────────────────────────────────

describe('price alerts', () => {
  beforeEach(() => {
    backend();
  });

  it('lists the seeded alerts in an envelope and reads one', async () => {
    const list = await call('GET', '/v1/me/alerts');
    expect(list.status).toBe(200);
    expect(Object.keys(list.json)).toEqual(['data']);
    expect(list.json.data).toEqual(fixture('alerts/alerts.json'));
    for (const alert of list.json.data) expectAlert(alert);
    const one = await call('GET', '/v1/me/alerts/alr_2');
    expect(one.json.data).toEqual(fixture('alerts/alerts.json')[1]);
  });

  it('creates an alert with a current price, defaults and a first history point', async () => {
    const created = await call('POST', '/v1/me/alerts', {
      body: { params: ONE_WAY, targetPrice: { amount: 6000, currency: 'inr' } },
    });
    expect(created.status).toBe(201);
    const alert = created.json.data;
    expectAlert(alert);
    expect(alert).toMatchObject({
      id: 'alr_4',
      params: ONE_WAY,
      targetPrice: { amount: '6000.00', currency: 'INR' },
      channels: ['email'],
      frequency: 'instant',
      active: true,
      createdAt: '2026-12-14T10:00:00Z',
      updatedAt: '2026-12-14T10:00:00Z',
    });
    // deterministic quote: per seat and direction, times the two adults
    expect(alert.lastPrice).toEqual(alert.lowestPrice);
    expect(Number(alert.lastPrice.amount) % 2).toBe(0);
    expect(alert.lastPrice.currency).toBe('INR');
    const again = await call('GET', '/v1/me/alerts/alr_4');
    expect(again.json.data).toEqual(alert);
    expect((await call('GET', '/v1/me/alerts')).json.data.map((a) => a.id)).toEqual([
      'alr_1',
      'alr_2',
      'alr_3',
      'alr_4',
    ]);
    const history = await call('GET', '/v1/me/alerts/alr_4/history');
    expect(history.json.data).toEqual([{ date: '2026-12-14', price: alert.lastPrice }]);
    expect(db.collection('alerts').get('alr_4')).toEqual(alert);
  });

  it('creates a route alert with the settings asked for', async () => {
    const created = await call('POST', '/v1/me/alerts', {
      body: { params: ROUTE, channels: ['push', 'sms', 'push'], frequency: 'weekly' },
    });
    expect(created.status).toBe(201);
    expectAlert(created.json.data);
    expect(created.json.data).toMatchObject({
      params: ROUTE,
      channels: ['push', 'sms'],
      frequency: 'weekly',
    });
    expect(created.json.data.targetPrice).toBeUndefined();
  });

  it('patches settings, pauses and resumes, keeping the state', async () => {
    const patched = await call('PATCH', '/v1/me/alerts/alr_1', {
      body: { targetPrice: { amount: '4200', currency: 'INR' }, channels: ['sms'] },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.data).toMatchObject({
      id: 'alr_1',
      targetPrice: { amount: '4200.00', currency: 'INR' },
      channels: ['sms'],
      frequency: 'instant',
      updatedAt: '2026-12-14T10:00:00Z',
    });
    // history survives a change of settings
    expect((await call('GET', '/v1/me/alerts/alr_1/history')).json.data).toHaveLength(8);

    const cleared = await call('PATCH', '/v1/me/alerts/alr_1', { body: { targetPrice: null } });
    expect(cleared.json.data.targetPrice).toBeUndefined();

    const paused = await call('PATCH', '/v1/me/alerts/alr_1', { body: { active: false } });
    expect(paused.json.data.active).toBe(false);
    expect((await call('GET', '/v1/me/alerts/alr_1')).json.data.active).toBe(false);
    const resumed = await call('PATCH', '/v1/me/alerts/alr_1', { body: { active: true } });
    expect(resumed.json.data.active).toBe(true);
  });

  it('restarts the price and the history when an alert watches something else', async () => {
    const patched = await call('PATCH', '/v1/me/alerts/alr_1', { body: { params: ONE_WAY } });
    expect(patched.status).toBe(200);
    expect(patched.json.data.params).toEqual(ONE_WAY);
    expect(patched.json.data.lastPrice).toEqual(patched.json.data.lowestPrice);
    expect((await call('GET', '/v1/me/alerts/alr_1/history')).json.data).toEqual([
      { date: '2026-12-14', price: patched.json.data.lastPrice },
    ]);
  });

  it('deletes an alert with its history', async () => {
    const removed = await call('DELETE', '/v1/me/alerts/alr_2');
    expect(removed.status).toBe(204);
    expect(removed.json).toBeUndefined();
    expectProblem(await call('GET', '/v1/me/alerts/alr_2'), 404, 'NOT_FOUND');
    expectProblem(await call('GET', '/v1/me/alerts/alr_2/history'), 404, 'NOT_FOUND');
    expect((await call('GET', '/v1/me/alerts')).json.data.map((a) => a.id)).toEqual([
      'alr_1',
      'alr_3',
    ]);
    expect(db.collection('alerts.history').has('alr_2')).toBe(false);
  });

  it('answers the observed prices of an alert, oldest first', async () => {
    const history = await call('GET', '/v1/me/alerts/alr_1/history');
    expect(history.status).toBe(200);
    expect(history.json.data).toEqual(fixture('alerts/price-history.json').alr_1);
    expectPoints(history.json.data);
  });

  it('rejects invalid bodies with 422 and field pointers', async () => {
    const empty = await call('POST', '/v1/me/alerts', { body: {} });
    expectProblem(empty, 422, 'VALIDATION_FAILED');
    expect(pointers(empty)).toEqual(['/params:required']);

    const bad = await call('POST', '/v1/me/alerts', {
      body: {
        params: {
          slices: [
            { origin: 'DELHI', destination: '', date: '2027-02-30' },
            { origin: 'BOM', destination: 'bom', date: '2027-03-01' },
            'nope',
          ],
          passengers: { adults: 0, children: -1 },
          cabin: 'steerage',
        },
        targetPrice: { amount: '0', currency: 'RUPEES' },
        channels: ['email', 'fax'],
        frequency: 'hourly',
        active: 'yes',
      },
    });
    expectProblem(bad, 422, 'VALIDATION_FAILED');
    expect(pointers(bad)).toEqual([
      '/params/slices/0/origin:iata',
      '/params/slices/0/destination:required',
      '/params/slices/0/date:date',
      '/params/slices/1/destination:sameAirport',
      '/params/slices/2:type',
      '/params/passengers/children:min',
      '/params/passengers:min',
      '/params/cabin:enum',
      '/targetPrice/amount:min',
      '/targetPrice/currency:pattern',
      '/channels/1:enum',
      '/frequency:enum',
      '/active:type',
    ]);

    const route = await call('POST', '/v1/me/alerts', {
      body: {
        params: { origin: 'DEL', destination: 'DEL', dateRange: { from: '2027-05-10', to: 'x' } },
      },
    });
    expect(pointers(route)).toEqual([
      '/params/destination:sameAirport',
      '/params/dateRange/to:date',
    ]);
    const reversed = await call('POST', '/v1/me/alerts', {
      body: {
        params: { ...ROUTE, dateRange: { from: '2027-05-10', to: '2027-05-01' } },
        channels: [],
      },
    });
    expect(pointers(reversed)).toEqual(['/params/dateRange/to:dateOrder', '/channels:required']);
    expect(
      pointers(await call('POST', '/v1/me/alerts', { body: { params: { origin: 'DEL' } } }))
    ).toEqual(['/params/destination:required', '/params/dateRange:required']);
    expect(
      pointers(await call('POST', '/v1/me/alerts', { body: { params: { slices: [] } } }))
    ).toEqual(['/params/slices:required']);
    expect(pointers(await call('POST', '/v1/me/alerts', { body: { params: {} } }))).toEqual([
      '/params/slices:required',
    ]);

    const notJson = await call('POST', '/v1/me/alerts', { body: 'not json' });
    expectProblem(notJson, 422, 'VALIDATION_FAILED');
    expect(pointers(notJson)).toEqual([':type']);

    const nothing = await call('PATCH', '/v1/me/alerts/alr_1', { body: { name: 'x' } });
    expectProblem(nothing, 422, 'VALIDATION_FAILED');
    expect(pointers(nothing)).toEqual([':required']);
    const badPatch = await call('PATCH', '/v1/me/alerts/alr_1', {
      body: { params: { slices: [] }, frequency: 'never' },
    });
    expect(pointers(badPatch)).toEqual(['/params/slices:required', '/frequency:enum']);
    // nothing changed
    expect([...db.collection('alerts').values()]).toEqual(fixture('alerts/alerts.json'));
  });

  it('answers 409 for a search that is already watched and beyond the alert limit', async () => {
    const seeded = fixture('alerts/alerts.json');
    // same route, dates, travelers and cabin; filters and spelling do not matter
    const duplicate = await call('POST', '/v1/me/alerts', {
      body: {
        params: {
          slices: [{ origin: 'del', destination: 'bom', date: '2027-02-12' }],
          refundableOnly: true,
        },
      },
    });
    expectProblem(duplicate, 409, 'CONFLICT');
    expect(duplicate.json.alertId).toBe('alr_1');
    expectProblem(
      await call('POST', '/v1/me/alerts', { body: { params: seeded[2].params } }),
      409,
      'CONFLICT'
    );
    expectProblem(
      await call('PATCH', '/v1/me/alerts/alr_2', { body: { params: seeded[0].params } }),
      409,
      'CONFLICT'
    );
    // an alert may be patched with what it watches already; another cabin is another watch
    expect(
      (await call('PATCH', '/v1/me/alerts/alr_1', { body: { params: seeded[0].params } })).status
    ).toBe(200);
    expect(
      (
        await call('POST', '/v1/me/alerts', {
          body: { params: { ...seeded[0].params, cabin: 'business' } },
        })
      ).status
    ).toBe(201);

    backend({ maxAlerts: 3 });
    const full = await call('POST', '/v1/me/alerts', { body: { params: ONE_WAY } });
    expectProblem(full, 409, 'CONFLICT');
    expect(full.json.limit).toBe(3);
  });

  it('answers 404 for unknown alerts', async () => {
    for (const [method, path, body] of [
      ['GET', '/v1/me/alerts/alr_404'],
      ['GET', '/v1/me/alerts/alr_404/history'],
      ['PATCH', '/v1/me/alerts/alr_404', { active: false }],
      ['DELETE', '/v1/me/alerts/alr_404'],
    ]) {
      expectProblem(await call(method, path, { body }), 404, 'NOT_FOUND');
    }
  });
});

// ── guest alerts ─────────────────────────────────────────────────────────────────────────────────

describe('guest alerts', () => {
  beforeEach(() => {
    backend();
  });

  it('creates an e-mail alert without credentials and asks for verification', async () => {
    const created = await call('POST', '/v1/alerts/guest', {
      auth: false,
      body: {
        email: 'visitor@example.com',
        params: ONE_WAY,
        targetPrice: { amount: '5000.00', currency: 'INR' },
        consent: true,
      },
    });
    expect(created.status).toBe(201);
    expect(created.json).toEqual({ data: { id: 'galr_1', verifyRequired: true } });
    expect(db.collection('alerts.guest').get('galr_1')).toMatchObject({
      email: 'visitor@example.com',
      params: ONE_WAY,
      targetPrice: { amount: '5000.00', currency: 'INR' },
      verified: false,
      token: 'unsub_galr_1',
      createdAt: '2026-12-14T10:00:00Z',
    });
    // never listed among the alerts of the signed-in customer
    expect((await call('GET', '/v1/me/alerts')).json.data).toHaveLength(3);

    const known = await call('POST', '/v1/alerts/guest', {
      auth: false,
      body: { email: 'Verified@Example.com', params: ROUTE, consent: true },
    });
    expect(known.json.data).toEqual({ id: 'galr_2', verifyRequired: false });
  });

  it('rejects a bad address, missing consent and invalid params', async () => {
    const bad = await call('POST', '/v1/alerts/guest', {
      auth: false,
      body: { email: 'nobody', params: { slices: [] }, targetPrice: 5000 },
    });
    expectProblem(bad, 422, 'VALIDATION_FAILED');
    expect(pointers(bad)).toEqual([
      '/email:email',
      '/params/slices:required',
      '/targetPrice:type',
      '/consent:consent',
    ]);
    const missing = await call('POST', '/v1/alerts/guest', {
      auth: false,
      body: { params: ONE_WAY, consent: 'true' },
    });
    expect(pointers(missing)).toEqual(['/email:required', '/consent:consent']);
    expect(db.collection('alerts.guest').size).toBe(1);
  });

  it('unsubscribes through the token: a guest alert is deleted, an own alert paused', async () => {
    expect(db.collection('alerts.guest').has('galr_demo')).toBe(true);
    const guest = await call('POST', '/v1/alerts/unsubscribe', {
      auth: false,
      body: { token: 'unsub_demo' },
    });
    expect(guest.status).toBe(204);
    expect(db.collection('alerts.guest').has('galr_demo')).toBe(false);
    // the link may be followed again
    expect(
      (await call('POST', '/v1/alerts/unsubscribe', { auth: false, body: { token: 'unsub_demo' } }))
        .status
    ).toBe(204);

    const own = await call('POST', '/v1/alerts/unsubscribe', {
      auth: false,
      body: { token: 'unsub_alr_1' },
    });
    expect(own.status).toBe(204);
    expect((await call('GET', '/v1/me/alerts/alr_1')).json.data).toMatchObject({
      active: false,
      updatedAt: '2026-12-14T10:00:00Z',
    });
  });

  it('keeps the link of an own alert working: it pauses again after a resume', async () => {
    let clock = NOW;
    db = createMockDb({ now: () => clock });
    server.use(...createHandlers({ db, now: () => clock }));
    const unsubscribe = () =>
      call('POST', '/v1/alerts/unsubscribe', { auth: false, body: { token: 'unsub_alr_1' } });
    expect((await unsubscribe()).status).toBe(204);
    expect(db.collection('alerts').get('alr_1').active).toBe(false);
    // followed again while paused: nothing changes, not even the timestamp
    clock = NOW + MINUTE_MS;
    expect((await unsubscribe()).status).toBe(204);
    expect(db.collection('alerts').get('alr_1').updatedAt).toBe('2026-12-14T10:00:00Z');
    // resumed by the customer, then the old e-mail link is followed once more
    await call('PATCH', '/v1/me/alerts/alr_1', { body: { active: true } });
    expect(db.collection('alerts').get('alr_1').active).toBe(true);
    clock = NOW + 2 * MINUTE_MS;
    expect((await unsubscribe()).status).toBe(204);
    expect(db.collection('alerts').get('alr_1')).toMatchObject({
      active: false,
      updatedAt: '2026-12-14T10:02:00Z',
    });
    // once the alert is deleted, its spent link still answers 204; a link never seen answers 404
    await call('DELETE', '/v1/me/alerts/alr_1');
    expect((await unsubscribe()).status).toBe(204);
    expectProblem(
      await call('POST', '/v1/alerts/unsubscribe', {
        auth: false,
        body: { token: 'unsub_alr_1x' },
      }),
      404,
      'NOT_FOUND'
    );
    expect(db.collection('alerts.meta').get('spentTokens')).toEqual(['unsub_alr_1']);
  });

  it('answers 404 for an unknown token and 422 without one', async () => {
    expectProblem(
      await call('POST', '/v1/alerts/unsubscribe', { auth: false, body: { token: 'unsub_nope' } }),
      404,
      'NOT_FOUND'
    );
    expectProblem(
      await call('POST', '/v1/alerts/unsubscribe', { auth: false, body: { token: 'whatever' } }),
      404,
      'NOT_FOUND'
    );
    const missing = await call('POST', '/v1/alerts/unsubscribe', { auth: false, body: {} });
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(pointers(missing)).toEqual(['/token:required']);
  });
});

// ── saved searches ───────────────────────────────────────────────────────────────────────────────

describe('saved searches', () => {
  beforeEach(() => {
    backend();
  });

  it('lists, saves and deletes searches, keeping the state', async () => {
    const list = await call('GET', '/v1/me/saved-searches');
    expect(list.json).toEqual({ data: fixture('alerts/saved-searches.json') });
    for (const row of list.json.data) expectSavedSearch(row);

    const saved = await call('POST', '/v1/me/saved-searches', {
      body: { params: ONE_WAY, name: '  Goa in January  ' },
    });
    expect(saved.status).toBe(201);
    expectSavedSearch(saved.json.data);
    expect(saved.json.data).toEqual({
      id: 'ssr_3',
      name: 'Goa in January',
      params: ONE_WAY,
      createdAt: '2026-12-14T10:00:00Z',
    });
    const unnamed = await call('POST', '/v1/me/saved-searches', { body: { params: ONE_WAY } });
    expect(unnamed.json.data.id).toBe('ssr_4');
    expect(unnamed.json.data.name).toBeUndefined();

    expect((await call('DELETE', '/v1/me/saved-searches/ssr_1')).status).toBe(204);
    expect((await call('GET', '/v1/me/saved-searches')).json.data.map((s) => s.id)).toEqual([
      'ssr_2',
      'ssr_3',
      'ssr_4',
    ]);
    expect([...db.collection('savedSearches').keys()]).toEqual(['ssr_2', 'ssr_3', 'ssr_4']);
  });

  it('rejects what cannot be searched, a bad name, an unknown id and one search too many', async () => {
    const route = await call('POST', '/v1/me/saved-searches', { body: { params: ROUTE } });
    expectProblem(route, 422, 'VALIDATION_FAILED');
    expect(pointers(route)).toEqual(['/params/slices:required']);
    const named = await call('POST', '/v1/me/saved-searches', {
      body: { params: ONE_WAY, name: 'x'.repeat(81) },
    });
    expect(pointers(named)).toEqual(['/name:maxLength']);
    expect(
      pointers(await call('POST', '/v1/me/saved-searches', { body: { params: ONE_WAY, name: 7 } }))
    ).toEqual(['/name:type']);
    expectProblem(await call('DELETE', '/v1/me/saved-searches/ssr_404'), 404, 'NOT_FOUND');

    backend({ maxSavedSearches: 2 });
    const full = await call('POST', '/v1/me/saved-searches', { body: { params: ONE_WAY } });
    expectProblem(full, 409, 'CONFLICT');
    expect(full.json.limit).toBe(2);
  });
});

// ── favourites ───────────────────────────────────────────────────────────────────────────────────

describe('favourites', () => {
  it('lists the seeded favourites: the expired offer reads as its route', async () => {
    backend();
    const list = await call('GET', '/v1/me/favorites');
    expect(list.status).toBe(200);
    for (const favorite of list.json.data) expectFavorite(favorite);
    expect(list.json.data).toEqual([
      {
        id: 'fav_1',
        type: 'route',
        route: { origin: 'DEL', destination: 'GOI' },
        createdAt: '2026-11-18T19:25:00Z',
      },
      {
        id: 'fav_2',
        type: 'route',
        expired: true,
        route: { origin: 'BOM', destination: 'DXB' },
        price: { amount: '18450.00', currency: 'INR' },
        createdAt: '2026-12-01T09:30:00Z',
      },
    ]);
  });

  it('adds a route once and deletes it', async () => {
    backend();
    const added = await call('POST', '/v1/me/favorites', {
      body: { route: { origin: 'blr', destination: 'ccu' } },
    });
    expect(added.status).toBe(201);
    expectFavorite(added.json.data);
    expect(added.json.data).toEqual({
      id: 'fav_3',
      type: 'route',
      route: { origin: 'BLR', destination: 'CCU' },
      createdAt: '2026-12-14T10:00:00Z',
    });
    // the same route again answers the favourite that exists
    const again = await call('POST', '/v1/me/favorites', {
      body: { route: { origin: 'BLR', destination: 'CCU' } },
    });
    expect(again.status).toBe(200);
    expect(again.json.data.id).toBe('fav_3');
    expect(
      (
        await call('POST', '/v1/me/favorites', {
          body: { route: fixture('alerts/favorites.json')[0].route },
        })
      ).json.data.id
    ).toBe('fav_1');
    // the other direction is another route
    expect(
      (
        await call('POST', '/v1/me/favorites', {
          body: { route: { origin: 'CCU', destination: 'BLR' } },
        })
      ).json.data.id
    ).toBe('fav_4');

    expect((await call('DELETE', '/v1/me/favorites/fav_3')).status).toBe(204);
    expect((await call('GET', '/v1/me/favorites')).json.data.map((f) => f.id)).toEqual([
      'fav_1',
      'fav_2',
      'fav_4',
    ]);
    expectProblem(await call('DELETE', '/v1/me/favorites/fav_3'), 404, 'NOT_FOUND');
  });

  it('favourites an offer, which expires into a route favourite', async () => {
    let clock = NOW;
    db = createMockDb({ now: () => clock });
    server.use(
      ...createHandlers({
        db,
        now: () => clock,
        offers: {
          off_known: {
            route: { origin: 'DEL', destination: 'DXB' },
            price: { amount: '21300.00', currency: 'INR' },
            expiresAt: '2026-12-14T10:10:00Z',
          },
        },
      })
    );
    // an offer the backend knows
    const known = await call('POST', '/v1/me/favorites', { body: { offerId: 'off_known' } });
    expect(known.status).toBe(201);
    expectFavorite(known.json.data);
    expect(known.json.data).toEqual({
      id: 'fav_3',
      type: 'offer',
      offerId: 'off_known',
      route: { origin: 'DEL', destination: 'DXB' },
      price: { amount: '21300.00', currency: 'INR' },
      expiresAt: '2026-12-14T10:10:00Z',
      createdAt: '2026-12-14T10:00:00Z',
    });
    // an offer only the client knows comes with its route; it lives for the default 30 minutes
    const hinted = await call('POST', '/v1/me/favorites', {
      body: { offerId: 'off_client', route: { origin: 'MAA', destination: 'SIN' } },
    });
    expect(hinted.json.data).toMatchObject({
      id: 'fav_4',
      type: 'offer',
      offerId: 'off_client',
      route: { origin: 'MAA', destination: 'SIN' },
      expiresAt: '2026-12-14T10:30:00Z',
    });
    expect(
      (await call('POST', '/v1/me/favorites', { body: { offerId: 'off_client' } })).json.data.id
    ).toBe('fav_4');

    clock = NOW + 15 * MINUTE_MS;
    const later = (await call('GET', '/v1/me/favorites')).json.data;
    expect(later.find((f) => f.id === 'fav_3')).toEqual({
      id: 'fav_3',
      type: 'route',
      expired: true,
      route: { origin: 'DEL', destination: 'DXB' },
      price: { amount: '21300.00', currency: 'INR' },
      createdAt: '2026-12-14T10:00:00Z',
    });
    expect(later.find((f) => f.id === 'fav_4').type).toBe('offer');
    clock = NOW + 30 * MINUTE_MS;
    expect((await call('GET', '/v1/me/favorites')).json.data.map((f) => f.type)).toEqual([
      'route',
      'route',
      'route',
      'route',
    ]);
  });

  it('reads the route and price of an offer from the collection the offers handlers own', async () => {
    backend();
    db.collection('offers.flightOffers').set('off_shared', {
      type: 'flight-offer',
      id: '1',
      itineraries: [
        {
          segments: [
            { departure: { iataCode: 'DEL' }, arrival: { iataCode: 'DOH' } },
            { departure: { iataCode: 'DOH' }, arrival: { iataCode: 'LHR' } },
          ],
        },
        { segments: [{ departure: { iataCode: 'LHR' }, arrival: { iataCode: 'DEL' } }] },
      ],
      price: { currency: 'EUR', total: '512.30', grandTotal: '512.30' },
    });
    const added = await call('POST', '/v1/me/favorites', { body: { offerId: 'off_shared' } });
    expect(added.status).toBe(201);
    expect(added.json.data).toMatchObject({
      type: 'offer',
      offerId: 'off_shared',
      route: { origin: 'DEL', destination: 'LHR' },
      price: { amount: '512.30', currency: 'EUR' },
      expiresAt: '2026-12-14T10:30:00Z',
    });
  });

  it('rejects an unknown offer, invalid bodies and one favourite too many', async () => {
    backend();
    expectProblem(
      await call('POST', '/v1/me/favorites', { body: { offerId: 'off_gone' } }),
      404,
      'NOT_FOUND'
    );
    const empty = await call('POST', '/v1/me/favorites', { body: {} });
    expectProblem(empty, 422, 'VALIDATION_FAILED');
    expect(pointers(empty)).toEqual([':required']);
    expect(
      pointers(
        await call('POST', '/v1/me/favorites', {
          body: { route: { origin: 'DEL', destination: 'del' } },
        })
      )
    ).toEqual(['/route/destination:sameAirport']);
    expect(
      pointers(await call('POST', '/v1/me/favorites', { body: { route: { origin: 'Delhi' } } }))
    ).toEqual(['/route/origin:iata', '/route/destination:required']);
    expect(
      pointers(await call('POST', '/v1/me/favorites', { body: { route: 'DEL-BOM' } }))
    ).toEqual(['/route:type']);

    backend({ maxFavorites: 2 });
    const full = await call('POST', '/v1/me/favorites', {
      body: { route: { origin: 'BLR', destination: 'CCU' } },
    });
    expectProblem(full, 409, 'CONFLICT');
    expect(full.json.limit).toBe(2);
  });
});

// ── auth and scenarios ───────────────────────────────────────────────────────────────────────────

describe('authentication', () => {
  it('answers 401 on every /v1/me route without credentials', async () => {
    backend();
    for (const [method, path, body] of [
      ['GET', '/v1/me/alerts'],
      ['POST', '/v1/me/alerts', { params: ONE_WAY }],
      ['GET', '/v1/me/alerts/alr_1'],
      ['GET', '/v1/me/alerts/alr_1/history'],
      ['PATCH', '/v1/me/alerts/alr_1', { active: false }],
      ['DELETE', '/v1/me/alerts/alr_1'],
      ['GET', '/v1/me/saved-searches'],
      ['POST', '/v1/me/saved-searches', { params: ONE_WAY }],
      ['DELETE', '/v1/me/saved-searches/ssr_1'],
      ['GET', '/v1/me/favorites'],
      ['POST', '/v1/me/favorites', { route: { origin: 'BLR', destination: 'CCU' } }],
      ['DELETE', '/v1/me/favorites/fav_1'],
    ]) {
      const res = await call(method, path, { body, auth: false });
      expectProblem(res, 401, 'UNAUTHENTICATED');
      expect(res.json.reason).toBe('unauthenticated');
    }
    // nothing changed
    expect([...db.collection('alerts').values()]).toEqual(fixture('alerts/alerts.json'));
    expect([...db.collection('savedSearches').values()]).toEqual(
      fixture('alerts/saved-searches.json')
    );
    expect([...db.collection('favorites').values()]).toEqual(fixture('alerts/favorites.json'));
  });

  it('can be switched off', async () => {
    backend({ requireAuth: false });
    expect((await call('GET', '/v1/me/alerts', { auth: false })).status).toBe(200);
  });
});

describe('scenarios', () => {
  it('forces a failure per route through options', async () => {
    backend({
      scenarios: { 'alerts.list': 'server-error', 'alerts.create': 'unavailable' },
      retryAfterSec: 3,
    });
    expectProblem(await call('GET', '/v1/me/alerts'), 500, 'INTERNAL_ERROR');
    const down = await call('POST', '/v1/me/alerts', { body: { params: ONE_WAY } });
    expectProblem(down, 503, 'SERVER_UNAVAILABLE');
    expect(down.headers.get('retry-after')).toBe('3');
    expect(db.collection('alerts').size).toBe(3);
    // other routes are untouched
    expect((await call('GET', '/v1/me/alerts/alr_1')).status).toBe(200);
  });

  it('forces a failure on every route with the wildcard, or per request with a header', async () => {
    backend({ scenarios: { '*': 'rate-limited' } });
    const limited = await call('POST', '/v1/alerts/unsubscribe', {
      auth: false,
      body: { token: 'unsub_demo' },
    });
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(limited.json.retryAfter).toBe(1);
    expectProblem(await call('DELETE', '/v1/me/favorites/fav_1'), 429, 'RATE_LIMITED');
    // the header wins over the options
    expectProblem(
      await call('GET', '/v1/me/saved-searches', {
        headers: { 'X-Mock-Scenario': 'server-error' },
      }),
      500,
      'INTERNAL_ERROR'
    );

    backend();
    const custom = await call('GET', '/v1/me/alerts', {
      headers: { 'X-Mock-Scenario': 'unavailable', 'X-Request-Id': 'req_custom' },
    });
    expectProblem(custom, 503, 'SERVER_UNAVAILABLE');
    expect(custom.json.requestId).toBe('req_custom');
    expect(
      (await call('GET', '/v1/me/alerts', { headers: { 'X-Mock-Scenario': 'nonsense' } })).status
    ).toBe(200);
  });

  it('answers empty lists with the empty scenario', async () => {
    backend();
    const header = { 'X-Mock-Scenario': 'empty' };
    for (const path of ['/v1/me/alerts', '/v1/me/saved-searches', '/v1/me/favorites']) {
      expect((await call('GET', path, { headers: header })).json).toEqual({ data: [] });
    }
    expectProblem(
      await call('GET', '/v1/me/alerts', { headers: header, auth: false }),
      401,
      'UNAUTHENTICATED'
    );
    // routes that answer one record ignore it
    expect((await call('GET', '/v1/me/alerts/alr_1', { headers: header })).json.data.id).toBe(
      'alr_1'
    );
  });

  it('lowers the price of every active alert with the price-drop scenario', async () => {
    backend();
    const header = { 'X-Mock-Scenario': 'price-drop' };
    const dropped = await call('GET', '/v1/me/alerts/alr_1', { headers: header });
    // 5120.00 × 0.95 = 4864.00, below the lowest price seen so far (4890.00)
    expect(dropped.json.data).toMatchObject({
      lastPrice: { amount: '4864.00', currency: 'INR' },
      lowestPrice: { amount: '4864.00', currency: 'INR' },
      updatedAt: '2026-12-14T10:00:00Z',
    });
    const history = (await call('GET', '/v1/me/alerts/alr_1/history')).json.data;
    expect(history).toHaveLength(9);
    expect(history[8]).toEqual({
      date: '2026-12-14',
      price: { amount: '4864.00', currency: 'INR' },
    });
    expectPoints(history);

    const list = (await call('GET', '/v1/me/alerts', { headers: header })).json.data;
    // 4864.00 × 0.95 = 4620.80; the point of the day is replaced, not added
    expect(list[0].lastPrice.amount).toBe('4620.80');
    expect((await call('GET', '/v1/me/alerts/alr_1/history')).json.data).toHaveLength(9);
    // 61240.00 × 0.95² = 55269.10; the paused alert keeps its price
    expect(list[1].lastPrice.amount).toBe('55269.10');
    expect(list[1].lowestPrice.amount).toBe('55269.10');
    expect(list[2].lastPrice.amount).toBe('46350.00');
    // routes that read no price ignore it
    expect((await call('GET', '/v1/me/favorites', { headers: header })).json.data).toHaveLength(2);
    expect((await call('GET', '/v1/me/alerts/alr_1')).json.data.lastPrice.amount).toBe('4620.80');
  });
});

// ── options ──────────────────────────────────────────────────────────────────────────────────────

describe('options', () => {
  it('listens on another base url and on overridden endpoint paths', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://mock.example.test/',
        now: () => NOW,
        endpoints: {
          'alerts.list': '/api/watches',
          'alerts.get': '/api/watches/{id}',
          'alerts.pause': { method: 'POST', path: '/api/watches/{id}/pause' },
          'alerts.resume': { method: 'POST', path: '/api/watches/{id}/resume' },
        },
      })
    );
    const base = 'https://mock.example.test';
    expect((await call('GET', '/api/watches', { base })).json.data).toHaveLength(3);
    expect((await call('GET', '/api/watches/alr_2', { base })).json.data.id).toBe('alr_2');
    // a pause / resume route of its own changes `active` whatever the body says
    const paused = await call('POST', '/api/watches/alr_1/pause', { base });
    expect(paused.status).toBe(200);
    expect(paused.json.data.active).toBe(false);
    expect(
      (await call('POST', '/api/watches/alr_1/resume', { base, body: { active: false } })).json.data
        .active
    ).toBe(true);
    expect(
      (await call('PATCH', '/v1/me/alerts/alr_1', { base, body: { frequency: 'daily' } })).json.data
        .frequency
    ).toBe('daily');
    expect((await call('POST', '/v1/me/alerts', { base, body: { params: ONE_WAY } })).status).toBe(
      201
    );
  });

  it('seeds other records, quotes with the given function, uses its clock and delays answers', async () => {
    let clock = NOW;
    server.use(
      ...createHandlers({
        now: () => clock,
        delayMs: 30,
        alerts: [{ params: ROUTE, channels: ['email'], frequency: 'daily', active: true }],
        savedSearches: [],
        favorites: [],
        history: {},
        guestAlerts: [],
        verifiedEmails: ['visitor@example.com'],
        quote: (params) => ({ amount: params.slices.length * 1000, currency: 'USD' }),
      })
    );
    const started = Date.now();
    const list = await call('GET', '/v1/me/alerts');
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(list.json.data).toEqual([
      {
        id: 'alr_1',
        params: ROUTE,
        channels: ['email'],
        frequency: 'daily',
        active: true,
        createdAt: '2026-12-14T10:00:00Z',
      },
    ]);
    expect((await call('GET', '/v1/me/alerts/alr_1/history')).json.data).toEqual([]);
    expect((await call('GET', '/v1/me/saved-searches')).json.data).toEqual([]);
    expect((await call('GET', '/v1/me/favorites')).json.data).toEqual([]);
    expectProblem(
      await call('POST', '/v1/alerts/unsubscribe', { auth: false, body: { token: 'unsub_demo' } }),
      404,
      'NOT_FOUND'
    );
    expect(
      (
        await call('POST', '/v1/alerts/guest', {
          auth: false,
          body: { email: 'visitor@example.com', params: ONE_WAY, consent: true },
        })
      ).json.data.verifyRequired
    ).toBe(false);

    clock += 60 * MINUTE_MS;
    const created = await call('POST', '/v1/me/alerts', { body: { params: ONE_WAY } });
    expect(created.json.data).toMatchObject({
      id: 'alr_2',
      lastPrice: { amount: '1000.00', currency: 'USD' },
      createdAt: '2026-12-14T11:00:00Z',
    });
    // a quote that fails leaves the alert without a price
    server.use(
      ...createHandlers({
        baseUrl: 'https://q.example.test',
        quote: () => {
          throw new TypeError('no fares');
        },
      })
    );
    const unpriced = await call('POST', '/v1/me/alerts', {
      base: 'https://q.example.test',
      body: { params: ONE_WAY },
    });
    expect(unpriced.status).toBe(201);
    expect(unpriced.json.data.lastPrice).toBeUndefined();
  });

  it('keeps separate state per createHandlers call unless a db is shared', async () => {
    const shared = createMockDb({ now: () => NOW });
    // seeded at creation, before any request; the clock of the db stamps what is created
    createHandlers({ db: shared });
    expect([...shared.collection('alerts').keys()]).toEqual(['alr_1', 'alr_2', 'alr_3']);
    expect([...shared.collection('savedSearches').keys()]).toEqual(['ssr_1', 'ssr_2']);
    expect([...shared.collection('favorites').keys()]).toEqual(['fav_1', 'fav_2']);

    server.use(...createHandlers({ db: shared, baseUrl: 'https://a.example.test' }));
    server.use(...createHandlers({ db: shared, baseUrl: 'https://b.example.test' }));
    server.use(...createHandlers({ baseUrl: 'https://c.example.test' }));
    const created = await call('POST', '/v1/me/alerts', {
      base: 'https://a.example.test',
      body: { params: ONE_WAY },
    });
    expect(created.json.data.createdAt).toBe('2026-12-14T10:00:00Z');
    const ids = async (base) =>
      (await call('GET', '/v1/me/alerts', { base })).json.data.map((a) => a.id);
    expect(await ids('https://a.example.test')).toEqual(['alr_1', 'alr_2', 'alr_3', 'alr_4']);
    expect(await ids('https://b.example.test')).toEqual(['alr_1', 'alr_2', 'alr_3', 'alr_4']);
    expect(await ids('https://c.example.test')).toEqual(['alr_1', 'alr_2', 'alr_3']);

    // records another file or a test put there are never replaced by the seed
    const own = createMockDb();
    own.collection('alerts').set('mine', {
      id: 'mine',
      params: ROUTE,
      channels: ['email'],
      frequency: 'instant',
      active: true,
      createdAt: '2026-01-01T00:00:00Z',
    });
    server.use(...createHandlers({ db: own, baseUrl: 'https://d.example.test' }));
    expect(await ids('https://d.example.test')).toEqual(['mine']);
    expect(
      (await call('GET', '/v1/me/saved-searches', { base: 'https://d.example.test' })).json.data
    ).toHaveLength(2);
    // a reset db is seeded again on the next request
    shared.reset();
    expect(await ids('https://b.example.test')).toEqual(['alr_1', 'alr_2', 'alr_3']);
  });

  it('keeps its request id sequence in the db: shared with it and reset with it', async () => {
    const shared = createMockDb({ now: () => NOW });
    server.use(...createHandlers({ db: shared, baseUrl: 'https://a.example.test' }));
    server.use(...createHandlers({ db: shared, baseUrl: 'https://b.example.test' }));
    const requestId = async (base) => {
      const res = await call('GET', '/v1/me/alerts/alr_404', { base });
      expectProblem(res, 404, 'NOT_FOUND');
      return res.json.requestId;
    };
    expect(await requestId('https://a.example.test')).toBe('req_mock_1');
    expect(await requestId('https://b.example.test')).toBe('req_mock_2');
    expect(await requestId('https://a.example.test')).toBe('req_mock_3');
    shared.reset();
    expect(await requestId('https://b.example.test')).toBe('req_mock_1');
  });

  it('ignores malformed options', async () => {
    server.use(...createHandlers(null));
    expect((await call('GET', '/v1/me/alerts')).json.data).toHaveLength(3);
    server.use(
      ...createHandlers({
        baseUrl: 'https://e.example.test',
        maxAlerts: -1,
        offerTtlMs: 'soon',
        scenarios: 'none',
        verifiedEmails: 'all',
        offers: [],
        quote: 'cheap',
      })
    );
    expect(
      (
        await call('POST', '/v1/me/alerts', {
          base: 'https://e.example.test',
          body: { params: ONE_WAY },
        })
      ).status
    ).toBe(201);
  });
});
