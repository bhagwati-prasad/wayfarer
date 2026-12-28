// Tests for src/modules/search.js (docs/api/05-search.md §1): the search module driven against the
// in-memory facade of src/mock/handlers/search.js with a real test context (test/helpers/ctx.js).
// Requests are resolved in process against the handlers registered on the MSW server, so the fake
// clock only ever holds SDK timers; modules and contexts are destroyed after every test.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { http as msw, HttpResponse, getResponse } from 'msw';
import { server } from '../setup.js';
import { createSearchModule } from '../../src/modules/search.js';
import { createHandlers } from '../../src/mock/handlers/search.js';
import { createMockDb } from '../../src/mock/db.js';
import { createTestContext, TEST_GUEST } from '../helpers/ctx.js';
import {
  AbortError,
  ApiError,
  AuthError,
  RateLimitError,
  SearchExpiredError,
  UnprocessableError,
  UnsupportedError,
  ValidationError,
} from '../../src/errors/index.js';
import roundtrip from '../../src/mock/fixtures/amadeus/search-roundtrip.json';

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2027-06-01T09:00:00Z');
const FAKE_TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'];
const realSetTimeout = globalThis.setTimeout;
const TTL_MS = 20 * 60 * 1000;

const RT = Object.freeze({
  tripType: 'round_trip',
  slices: [
    { origin: 'DEL', destination: 'BOM', date: '2027-11-20' },
    { origin: 'BOM', destination: 'DEL', date: '2027-11-27' },
  ],
  passengers: { adults: 2, children: 1, infants: 1 },
  cabin: 'economy',
});
const OW = Object.freeze({
  tripType: 'one_way',
  slices: [{ origin: 'DEL', destination: 'BOM', date: '2027-11-20' }],
  passengers: { adults: 1, children: 0, infants: 0 },
  cabin: 'economy',
});
const COMBINED = Object.freeze({ ...RT, resultMode: 'combined' });

/** @type {Array<{ destroy: () => void }>} */
const cleanup = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: FAKE_TIMERS });
  vi.setSystemTime(new Date(NOW));
});

afterEach(() => {
  while (cleanup.length) {
    const c = cleanup.pop();
    try {
      c.destroy();
    } catch {
      // already destroyed
    }
  }
  vi.useRealTimers();
});

/** Real-time pause (fake timers never touch it). */
const pause = (ms = 1) => new Promise((r) => realSetTimeout(r, ms));

/** Wait, in real time, until `predicate()` holds. */
async function until(predicate, label = 'condition') {
  for (let i = 0; i < 3000; i += 1) {
    if (predicate()) return;
    await pause(1);
  }
  throw new Error(`until: ${label} was not met`);
}

/** Wait, in real time, until the context has no request in flight and its results were applied. */
async function settle(t) {
  for (let i = 0; i < 3000; i += 1) {
    await pause(1);
    if (t.http.inflight() !== 0) continue;
    await pause(2);
    if (t.http.inflight() === 0) return;
  }
  throw new Error('settle: the network did not settle');
}

/** Advance the fake clock, then let the (in-process) network settle. */
async function advance(t, ms) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle(t);
}

/**
 * Advance the fake clock by `total` in small steps, letting the network settle after each, so that
 * a request started by one timer is answered before the next timer is due.
 */
async function advanceSteps(t, total, step = 500) {
  for (let done = 0; done < total; done += step) await advance(t, Math.min(step, total - done));
}

/**
 * Advance the fake clock step by step — letting the network settle in between — until `promise`
 * settles. Resolves `{ value | error, elapsed }` (fake ms advanced).
 */
async function drive(promise, { stepMs = 500, maxMs = 120000 } = {}) {
  let outcome = null;
  promise.then(
    (value) => {
      outcome = { value };
    },
    (error) => {
      outcome = { error };
    }
  );
  let elapsed = 0;
  await pause(10);
  while (!outcome && elapsed < maxMs) {
    // a request waiting for its retry stays in flight, so this cannot wait for an idle network
    await vi.advanceTimersByTimeAsync(stepMs);
    elapsed += stepMs;
    await pause(10);
  }
  if (!outcome) throw new Error(`drive: the promise did not settle within ${maxMs} fake ms`);
  return { ...outcome, elapsed };
}

/** Rejection of a promise (fails when it resolves). */
async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected the promise to reject');
}

/** A `fetch` answered in process by the MSW handlers, recording every request it sees. */
function recorder() {
  const calls = [];
  const fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    let body;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      try {
        body = await request.clone().json();
      } catch {
        body = undefined;
      }
    }
    calls.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(request.headers),
      body,
    });
    const response = await getResponse(server.listHandlers(), request);
    if (!response) throw new TypeError(`fetch failed: no handler for ${request.method} ${url}`);
    return response;
  };
  return { calls, fetch };
}

/**
 * A context, a search module and one mock backend. `mock` are the options of the search handlers
 * (`pending: 0` unless a test asks for pending providers), `extra` handlers take precedence.
 */
function setup({ mock = {}, extra = [], config = {}, modules, ...rest } = {}) {
  const db = createMockDb({ now: () => Date.now() });
  server.use(...extra, ...createHandlers({ db, now: () => Date.now(), pending: 0, ...mock }));
  const { calls, fetch } = recorder();
  const t = createTestContext({ fetch, config, ...(modules ? { modules } : {}), ...rest });
  const search = createSearchModule(t.ctx);
  cleanup.push({
    destroy() {
      search.destroy();
      t.destroy();
    },
  });
  const count = (method, path) =>
    calls.filter(
      (c) => c.method === method && (path instanceof RegExp ? path.test(c.path) : c.path === path)
    ).length;
  return { t, search, calls, db, count };
}

const SEARCH_PATH = '/v2/shopping/flight-offers';
const SESSION_RE = /^\/v1\/flights\/search\/[^/]+$/;
const types = (t, pattern) => t.emitted(pattern).map((e) => e.type);
const total = (offer) => Number(offer.price.total.amount);

/** The roundtrip fixture wrapped as the facade does, optionally changed by `mutate(envelope)`. */
function facade(sessionId, mutate) {
  const envelope = JSON.parse(JSON.stringify(roundtrip));
  envelope.meta = {
    ...envelope.meta,
    sessionId,
    expiresAt: new Date(Date.now() + TTL_MS).toISOString(),
    status: 'complete',
    providersPending: 0,
    split: 'native',
  };
  if (mutate) mutate(envelope);
  return envelope;
}

/** A stub `offers` module whose `combine` resolves a priced combination of the given ids. */
function offersStub() {
  return {
    combine: vi.fn(async (ids) => ({
      id: `combo:${ids.join('+')}`,
      price: { total: { amount: '32145.75', currency: 'INR' } },
      slices: [],
      tags: [],
    })),
  };
}

// ── factory, slice and pure helpers ──────────────────────────────────────────────────────────────

describe('createSearchModule', () => {
  it('registers the slice and exposes every documented function behind the access guard', () => {
    const { t, search } = setup();
    const s = t.store.getState().search;
    expect(s.status).toBe('idle');
    expect(s.sessionId).toBeNull();
    expect(s.offers).toEqual({ byId: {}, allIds: [] });
    expect(s.sliceOffers).toEqual([]);
    expect(s.visibleIds).toEqual([]);
    expect(s.sort).toEqual({ key: 'best', dir: 'asc' });
    expect(s.resultMode).toBe('per_slice');
    expect(s.history).toEqual([]);
    expect(s.compare).toEqual([]);
    expect(s.summary).toEqual({ count: 0 });
    const names = [
      'create',
      'get',
      'poll',
      'stop',
      'cancel',
      'refresh',
      'current',
      'status',
      'params',
      'setFilters',
      'resetFilters',
      'setSort',
      'visibleOffers',
      'facets',
      'summary',
      'activeFilterChips',
      'page',
      'selectSliceOffer',
      'flexibleDates',
      'calendar',
      'priceGraph',
      'explore',
      'nearbyAlternatives',
      'insights',
      'validate',
      'defaults',
      'normalize',
      'toUrl',
      'fromUrl',
      'expiry',
      'track',
      'destroy',
    ];
    for (const name of names) expect(typeof search[name], name).toBe('function');
    for (const name of ['list', 'remove', 'clear'])
      expect(typeof search.history[name]).toBe('function');
    for (const name of ['add', 'remove', 'list', 'clear']) {
      expect(typeof search.compare[name]).toBe('function');
    }
    expect(search.status()).toBe('idle');
    expect(search.current()).toBeNull();
    expect(search.params()).toBeNull();
    expect(search.expiry()).toBeNull();
    expect(search.visibleOffers()).toEqual([]);
    expect(search.facets().stops).toEqual([]);
    expect(search.summary()).toEqual({ count: 0 });
    expect(search.activeFilterChips()).toEqual([]);
    // every search function is open by default (docs/api/01-core.md §1.1)
    for (const name of names) expect(t.access.levelOf(`search.${name}`)).toBe('open');
  });

  it('starts in the configured result mode', () => {
    const { t } = setup({ config: { search: { mode: 'single', resultMode: 'combined' } } });
    expect(t.store.getState().search.resultMode).toBe('combined');
  });
});

describe('normalize, defaults, deep links', () => {
  it('normalises params: defaults, upper-case codes, chronological legs, clean lists', () => {
    const { search } = setup();
    const out = search.normalize({
      slices: [
        { origin: 'hyd', destination: 'del', date: '2027-12-07' },
        { origin: ' del ', destination: 'blr', date: '2027-12-01', flexDays: 0, timeWindow: {} },
        {},
        { origin: 'blr', destination: 'hyd', date: '2027-12-04', timeWindow: { from: '06:00' } },
      ],
      passengers: { adults: '2', youth: 0 },
      cabin: 'Premium Economy',
      fareTypes: ['Regular', 'regular', ''],
      airlines: { include: ['ai', 'AI', ' 6e '], exclude: [] },
      alliances: ['Star Alliance', 'Star Alliance'],
      maxStops: 7,
      directOnly: 'yes',
      allowSelfTransfer: false,
      currency: 'inr',
      maxDurationMinutes: '600',
      unknown: true,
    });
    expect(out).toEqual({
      tripType: 'multi_city',
      slices: [
        { origin: 'DEL', destination: 'BLR', date: '2027-12-01' },
        { origin: 'BLR', destination: 'HYD', date: '2027-12-04', timeWindow: { from: '06:00' } },
        { origin: 'HYD', destination: 'DEL', date: '2027-12-07' },
      ],
      passengers: { adults: 2, children: 0, infants: 0 },
      cabin: 'premium_economy',
      fareTypes: ['regular'],
      allowSelfTransfer: false,
      maxStops: 2,
      airlines: { include: ['AI', '6E'] },
      alliances: ['Star Alliance'],
      maxDurationMinutes: 600,
      currency: 'INR',
    });
    expect(search.normalize(undefined)).toEqual({
      tripType: 'one_way',
      slices: [],
      passengers: { adults: 1, children: 0, infants: 0 },
      cabin: 'economy',
    });
    expect(search.normalize({ slices: RT.slices }).tripType).toBe('round_trip');
    // seniors travelling alone are not given an extra adult
    expect(search.normalize({ passengers: { seniors: 2 } }).passengers).toEqual({
      adults: 0,
      children: 0,
      infants: 0,
      seniors: 2,
    });
    // normalising is idempotent and never mutates
    const frozen = JSON.parse(JSON.stringify(RT));
    expect(search.normalize(search.normalize(frozen))).toEqual(search.normalize(frozen));
    expect(frozen).toEqual(RT);
  });

  it('seeds the form from prefs, then from the last search', async () => {
    const { t, search } = setup();
    expect(search.defaults()).toEqual({
      tripType: 'one_way',
      slices: [{ origin: '', destination: '', date: '2027-06-08' }],
      passengers: { adults: 1, children: 0, infants: 0 },
      cabin: 'economy',
    });
    t.store.set('prefs', { homeAirport: 'blr', currency: 'INR' });
    expect(search.defaults().slices[0].origin).toBe('BLR');
    expect(search.defaults().currency).toBe('INR');

    await search.create(RT);
    expect(search.defaults()).toEqual({ ...RT, currency: 'INR' });

    // once the dates of the last search are past, they move forward and keep their gap
    vi.setSystemTime(new Date('2027-11-25T09:00:00Z'));
    expect(search.defaults().slices.map((s) => s.date)).toEqual(['2027-12-02', '2027-12-09']);
  });

  it('encodes and decodes deep links', async () => {
    const { search } = setup();
    expect(() => search.toUrl()).toThrow(ValidationError);
    const path = search.toUrl(RT);
    expect(path).toBe('DEL-BOM/2027-11-20/2027-11-27?a=2&c=1&i=1&cabin=Y');
    expect(search.toUrl(RT, { base: 'https://www.ota.com/flights' })).toBe(
      `https://www.ota.com/flights/${path}`
    );
    expect(search.fromUrl(`https://www.ota.com/flights/${path}`)).toEqual(RT);
    expect(search.fromUrl('https://www.ota.com/flights/nowhere')).toBeNull();
    expect(search.fromUrl()).toBeNull(); // no location outside a browser
    await search.create(OW);
    expect(search.toUrl()).toBe('DEL-BOM/2027-11-20?a=1&cabin=Y');
  });
});

// ── validation ───────────────────────────────────────────────────────────────────────────────────

describe('validate', () => {
  const codes = (result) => result.issues.map((i) => `${i.path}:${i.code}`);

  it('accepts a valid search and reports schema issues', () => {
    const { search } = setup();
    expect(search.validate(RT)).toEqual({ valid: true, issues: [] });
    expect(
      search.validate({
        ...RT,
        slices: [{ origin: 'del', destination: 'bom', date: '2027-11-20' }, RT.slices[1]],
      }).valid
    ).toBe(true);
    const bad = search.validate({
      tripType: 'round_trip',
      slices: [
        { origin: 'DEL', destination: 'DEL', date: '2027-05-01' },
        { origin: 'BOM', destination: 'D', date: '2029-01-01' },
      ],
      passengers: { adults: 1, children: 0, infants: 2 },
      cabin: 'economy',
    });
    expect(bad.valid).toBe(false);
    expect(codes(bad)).toEqual(
      expect.arrayContaining([
        'slices[0].destination:sameAirport',
        'slices[0].date:past',
        'slices[1].destination:iata',
        'slices[1].date:max',
        'passengers.infants:infantsPerAdult',
      ])
    );
    for (const issue of bad.issues) expect(typeof issue.message).toBe('string');

    // provider limits on windows (BACKEND-MAPPING §2.2): flexDays ≤ 3, well-formed time windows
    const windows = search.validate({
      ...OW,
      slices: [{ ...OW.slices[0], flexDays: 5, timeWindow: { from: '25:00', to: '06:00' } }],
    });
    expect(codes(windows)).toEqual(
      expect.arrayContaining(['slices[0].flexDays:enum', 'slices[0].timeWindow.from:pattern'])
    );
    expect(
      search.validate({
        ...OW,
        slices: [{ ...OW.slices[0], flexDays: 3, timeWindow: { from: '06:00', to: '12:00' } }],
      }).valid
    ).toBe(true);
    // what only the request builder can tell is reported too
    const carriers = search.validate({
      ...OW,
      corporateCodes: ['TOOLONG1'],
      fareTypes: ['corporate'],
    });
    expect(carriers.valid).toBe(false);
    expect(
      carriers.issues.every((i) => typeof i.path === 'string' && typeof i.code === 'string')
    ).toBe(true);
  });

  it('enforces the limits: seated versus total travelers, legs, advance days', () => {
    const { t, search } = setup();
    // defaults: 9 seated, 18 in total, 6 legs, 365 days
    expect(
      codes(search.validate({ ...OW, passengers: { adults: 6, children: 4, infants: 0 } }))
    ).toEqual(['passengers:maxPassengers']);
    expect(
      search.validate({ ...OW, passengers: { adults: 9, children: 0, infants: 9 } }).valid
    ).toBe(true);
    expect(
      search.validate({ ...OW, slices: [{ ...OW.slices[0], date: '2028-05-31' }] }).valid
    ).toBe(true);
    expect(
      codes(search.validate({ ...OW, slices: [{ ...OW.slices[0], date: '2028-06-02' }] }))
    ).toEqual(['slices[0].date:max']);
    const legs = ['BOM', 'BLR', 'HYD', 'MAA', 'CCU', 'GOI', 'AMD'].map((destination, i, all) => ({
      origin: i === 0 ? 'DEL' : all[i - 1],
      destination,
      date: `2027-11-${String(10 + i).padStart(2, '0')}`,
    }));
    expect(codes(search.validate({ ...OW, tripType: 'multi_city', slices: legs }))).toContain(
      'slices:maxLength'
    );

    // bootstrap.limits narrows them
    t.store.set('bootstrap', {
      limits: { maxSeated: 4, maxTotal: 5, infantPerAdult: 1, maxLegs: 2 },
    });
    expect(
      codes(search.validate({ ...OW, passengers: { adults: 3, children: 2, infants: 0 } }))
    ).toEqual(['passengers:maxPassengers']);
    expect(
      search.validate({ ...OW, passengers: { adults: 4, children: 0, infants: 1 } }).valid
    ).toBe(true);
    expect(
      codes(search.validate({ ...OW, passengers: { adults: 4, children: 0, infants: 2 } }))
    ).toEqual(['passengers:maxPassengers']);
    t.store.set('bootstrap', { limits: { maxLegs: 2, advanceDays: 30 } });
    expect(codes(search.validate(OW))).toEqual(['slices[0].date:max']);
    expect(
      codes(search.validate({ ...OW, tripType: 'multi_city', slices: legs.slice(0, 3) }))
    ).toContain('slices:maxLength');
  });

  it('rejects what the flight provider cannot express (C-11, C-13)', () => {
    const { t, search } = setup();
    const fare = search.validate({ ...OW, fareTypes: ['regular', 'armed_forces', 'doctor'] });
    expect(codes(fare)).toEqual([
      'fareTypes[1]:fare_type_unsupported',
      'fareTypes[2]:fare_type_unsupported',
    ]);
    expect(search.validate({ ...OW, fareTypes: ['student', 'corporate'] }).valid).toBe(true);

    const nearby = search.validate({
      ...OW,
      includeNearby: true,
      slices: [{ ...OW.slices[0], flexDays: 2, timeWindow: { from: '06:00', to: '12:00' } }],
    });
    expect(codes(nearby)).toEqual([
      'slices[0].flexDays:incompatible',
      'slices[0].timeWindow:incompatible',
    ]);

    // alliances are checked against the bootstrap table when there is one
    expect(search.validate({ ...OW, alliances: ['Nope'] }).valid).toBe(true);
    t.store.set('bootstrap', { limits: { alliances: { 'Star Alliance': ['AI', 'LH'] } } });
    expect(search.validate({ ...OW, alliances: ['star alliance'] }).valid).toBe(true);
    expect(codes(search.validate({ ...OW, alliances: ['Nope'] }))).toEqual([
      'alliances[0]:alliance_unknown',
    ]);
  });

  it('create rejects invalid params before any network call', async () => {
    const { t, search, calls } = setup();
    const err = await rejection(
      search.create({
        ...RT,
        passengers: { adults: 1, children: 0, infants: 3 },
        fareTypes: ['doctor'],
      })
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['infantsPerAdult', 'fare_type_unsupported'])
    );
    expect(await rejection(search.create(OW, { mode: 'websocket' }))).toBeInstanceOf(
      ValidationError
    );
    expect(calls).toHaveLength(0);
    expect(t.emitted('search:*')).toHaveLength(0);
    expect(search.status()).toBe('idle');
    expect(search.history.list()).toEqual([]);
  });
});

// ── create ───────────────────────────────────────────────────────────────────────────────────────

describe('create', () => {
  it('opens a per-slice session from a native split response', async () => {
    const { t, search, calls } = setup();
    const session = await search.create(RT);

    expect(calls).toHaveLength(1);
    const { body } = calls[0];
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe(SEARCH_PATH);
    expect(
      body.originDestinations.map((od) => [
        od.id,
        od.originLocationCode,
        od.destinationLocationCode,
      ])
    ).toEqual([
      ['1', 'DEL', 'BOM'],
      ['2', 'BOM', 'DEL'],
    ]);
    expect(body.originDestinations[0].departureDateTimeRange.date).toBe('2027-11-20');
    expect(body.travelers.map((tr) => tr.travelerType)).toEqual([
      'ADULT',
      'ADULT',
      'CHILD',
      'HELD_INFANT',
    ]);
    expect(body.searchCriteria.addOneWayOffers).toBe(true);
    expect(body.sources).toEqual(['GDS']);

    expect(session.id).toBe('srch_1');
    expect(session.status).toBe('complete');
    expect(session.resultMode).toBe('per_slice');
    expect(session.params).toEqual(RT);
    expect(session.offers).toHaveLength(8);
    expect(session.sliceOffers.map((l) => l.length)).toEqual([3, 3]);
    expect(session.sliceOffers[0].map((o) => o.id)).toEqual(['srch_1:9', 'srch_1:10', 'srch_1:11']);
    expect(session.sliceOffers[0][0].combinableWith).toEqual([
      'srch_1:12',
      'srch_1:13',
      'srch_1:14',
    ]);
    expect(session.sliceOffers[1].every((o) => o.sliceIndex === 1)).toBe(true);
    expect(session.meta).toMatchObject({
      total: 14,
      currency: 'INR',
      providersPending: 0,
      sessionMode: 'native_split',
      expiresAt: new Date(NOW + TTL_MS).toISOString().replace('.000Z', 'Z'),
    });
    expect(session.offers[0].raw).toEqual(roundtrip.data[0]);
    expect(search.current()).toEqual(session);
    expect(search.status()).toBe('complete');
    expect(search.params()).toEqual(RT);

    // state
    const s = t.store.getState().search;
    expect(s.sessionId).toBe('srch_1');
    expect(s.offers.allIds).toHaveLength(8);
    expect(Object.keys(s.offers.byId)).toHaveLength(14);
    expect(s.sliceOffers).toEqual([
      ['srch_1:9', 'srch_1:10', 'srch_1:11'],
      ['srch_1:12', 'srch_1:13', 'srch_1:14'],
    ]);
    expect(s.visibleIds).toHaveLength(6);
    expect(s.filters).toMatchObject({
      stops: [],
      airlines: [],
      price: {},
      departure: { 0: [], 1: [] },
    });
    expect(s.facets.departure[1]).toHaveLength(4);
    expect(s.facets.airlines.map((b) => b.value).sort()).toEqual(['6E', 'AI', 'IX']);
    expect(s.error).toBeNull();
    expect(s.history).toEqual([RT]);
    expect(s.expiresAt).toBe(session.meta.expiresAt);

    // tags are awarded per list
    for (const list of [session.offers, ...session.sliceOffers]) {
      for (const tag of ['cheapest', 'fastest', 'best', 'earliest']) {
        expect(list.filter((o) => o.tags.includes(tag))).toHaveLength(1);
      }
    }
    // the summary describes the slice being chosen
    expect(search.summary().count).toBe(3);
    expect(search.summary().cheapest.id).toBe('srch_1:11');
    // the visible offers are those of the first slice, best first
    expect(search.visibleOffers().map((o) => o.sliceIndex)).toEqual([0, 0, 0]);
    expect(search.visibleOffers(1).map((o) => o.sliceIndex)).toEqual([1, 1, 1]);

    // events
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:results', 'search:complete']);
    const [start, results, complete] = t.emitted('search:*').map((e) => e.payload);
    expect(start).toMatchObject({
      params: RT,
      tag: 'search',
      resultMode: 'per_slice',
      mode: 'poll',
    });
    expect(results).toMatchObject({
      sessionId: 'srch_1',
      added: 14,
      count: 6,
      total: 14,
      status: 'complete',
    });
    expect(results.offers).toHaveLength(14);
    expect(complete.session.id).toBe('srch_1');
    expect(complete.count).toBe(6);
    expect(typeof complete.at).toBe('number');
    // telemetry replays search:complete as view_item_list
    expect(t.emitted('telemetry:track').map((e) => e.payload.event)).toContain('view_item_list');
  });

  it('asks for combined offers on request', async () => {
    const { t, search, calls } = setup();
    const session = await search.create(COMBINED);
    expect(calls).toHaveLength(1);
    expect(calls[0].body.searchCriteria.addOneWayOffers).toBe(false);
    expect(session.resultMode).toBe('combined');
    expect(session.sliceOffers).toBeUndefined();
    expect(session.offers).toHaveLength(8);
    expect(session.meta.sessionMode).toBe('combined');
    expect(t.store.getState().search.sliceOffers).toEqual([]);
    expect(search.visibleOffers()).toHaveLength(8);
    expect(search.summary().count).toBe(8);
    expect(search.summary().cheapest.id).toBe('srch_1:6');
    expect(search.visibleOffers()[0].tags).toContain('best');
  });

  it('keeps a one-way search combined (nothing to combine)', async () => {
    const { search, calls } = setup();
    const session = await search.create(OW);
    expect(calls).toHaveLength(1);
    expect(session.resultMode).toBe('combined');
    expect(session.offers).toHaveLength(7);
    expect(session.meta.sessionMode).toBe('combined');
  });

  it('uses the configured default result mode and the bootstrap request options', async () => {
    const { t, search, calls } = setup({
      config: { currency: 'INR', search: { mode: 'poll', resultMode: 'combined' } },
    });
    t.store.set('bootstrap', {
      limits: { sources: ['gds', 'ndc'], maxFlightOffers: 50, alliances: { star: ['AI', 'LH'] } },
    });
    await search.create({ ...RT, alliances: ['star'] });
    const { body } = calls[0];
    expect(body.searchCriteria.addOneWayOffers).toBe(false);
    expect(body.currencyCode).toBe('INR');
    expect(body.sources).toEqual(['GDS', 'NDC']);
    expect(body.searchCriteria.maxFlightOffers).toBe(50);
    expect(body.searchCriteria.flightFilters.carrierRestrictions.includedCarrierCodes).toEqual([
      'AI',
      'LH',
    ]);
    expect(search.current().resultMode).toBe('combined');
  });

  it('expands alliances through the places module when bootstrap has no table', async () => {
    const places = {
      alliances: vi.fn(async () => [{ code: 'ST', name: 'Star Alliance', airlines: ['AI', 'LH'] }]),
    };
    const { search, calls } = setup({ modules: { places } });
    await search.create({ ...OW, alliances: ['Star Alliance'] });
    expect(places.alliances).toHaveBeenCalledTimes(1);
    expect(
      calls[0].body.searchCriteria.flightFilters.carrierRestrictions.includedCarrierCodes
    ).toEqual(['AI', 'LH']);
    const err = await rejection(search.create({ ...OW, alliances: ['Nope'] }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0].code).toBe('alliance_unknown');
    expect(calls).toHaveLength(1);
  });

  it('hydrates places through the places module before the first results (C-19)', async () => {
    const getMany = vi.fn(async (codes) =>
      Object.fromEntries(
        codes.map((code) => [
          code,
          {
            code,
            type: 'airport',
            name: `${code} International`,
            city: code,
            cityCode: code,
            country: 'India',
            countryCode: 'IN',
            tz: 'Asia/Kolkata',
          },
        ])
      )
    );
    const { search } = setup({ modules: { places: { getMany } } });
    const session = await search.create(COMBINED);
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany.mock.calls[0][0].sort()).toEqual(['AMD', 'BOM', 'DEL', 'JAI']);
    const slice = session.offers[0].slices[0];
    expect(slice.origin.name).toBe('DEL International');
    expect(slice.departureAt).toBe('2027-11-20T06:10:00+05:30');

    // a failing places module leaves the partial places of the dictionaries
    const broken = setup({
      modules: { places: { getMany: vi.fn(async () => Promise.reject(new TypeError('x'))) } },
    });
    const other = await broken.search.create(COMBINED);
    expect(other.offers[0].slices[0].origin.code).toBe('DEL');
    expect(other.offers[0].slices[0].origin.name).toBeUndefined();
  });

  it('applies maxDurationMinutes client-side as a default filter (C-14)', async () => {
    const { t, search, calls } = setup();
    await search.create({ ...COMBINED, maxDurationMinutes: 140 });
    expect(JSON.stringify(calls[0].body)).not.toContain('maxFlightTime');
    expect(t.store.getState().search.filters.durationMax).toBe(140);
    const visible = search.visibleOffers();
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(8);
    for (const offer of visible) {
      for (const slice of offer.slices) expect(slice.durationMinutes).toBeLessThanOrEqual(140);
    }
    search.resetFilters();
    expect(t.store.getState().search.filters.durationMax).toBe(140);
  });

  it('answers an empty result set', async () => {
    const { t, search } = setup();
    const session = await search.create({
      ...OW,
      slices: [{ origin: 'ZZN', destination: 'BOM', date: '2027-11-20' }],
    });
    expect(session.status).toBe('complete');
    expect(session.offers).toEqual([]);
    expect(session.summary).toEqual({ count: 0 });
    expect(search.visibleOffers()).toEqual([]);
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:results', 'search:complete']);
  });

  it('works against a facade that adds no session meta (plain Amadeus envelope)', async () => {
    const { t, search, count } = setup({
      mock: { pending: 2 },
      extra: [
        msw.post(`${BASE}${SEARCH_PATH}`, () =>
          HttpResponse.json(JSON.parse(JSON.stringify(roundtrip)))
        ),
      ],
    });
    const session = await search.create(RT);
    expect(session.id).toMatch(/^local-[a-z0-9]{10}$/);
    expect(session.status).toBe('complete'); // nothing to poll
    expect(session.meta.expiresAt).toBe(new Date(NOW + TTL_MS).toISOString());
    expect(session.sliceOffers[0][0].id).toBe(`${session.id}:9`);
    await advance(t, 5000);
    expect(count('GET', SESSION_RE)).toBe(0);
  });
});

// ── fan-out (C-8) ────────────────────────────────────────────────────────────────────────────────

describe('split fallback', () => {
  it('fans out one search per slice when the facade flags the split as unsupported', async () => {
    const { t, search, calls } = setup({ mock: { split: 'unsupported' } });
    const session = await search.create(RT);

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${SEARCH_PATH}`,
      `POST ${SEARCH_PATH}`,
      `POST ${SEARCH_PATH}`,
    ]);
    const subs = calls.slice(1).map((c) => c.body);
    expect(subs.map((b) => b.originDestinations.length)).toEqual([1, 1]);
    expect(subs.map((b) => b.originDestinations[0].originLocationCode).sort()).toEqual([
      'BOM',
      'DEL',
    ]);
    expect(subs.every((b) => b.searchCriteria.addOneWayOffers === false)).toBe(true);
    // same travelers on every request
    expect(subs.map((b) => b.travelers)).toEqual([
      calls[0].body.travelers,
      calls[0].body.travelers,
    ]);

    expect(session.id).toBe('srch_1');
    expect(session.resultMode).toBe('per_slice');
    expect(session.meta.sessionMode).toBe('fanout');
    expect(session.sliceOffers.map((l) => l.length)).toEqual([7, 7]);
    expect(
      session.sliceOffers[0].every((o) => o.sliceIndex === 0 && o.combinableWith === undefined)
    ).toBe(true);
    expect(session.sliceOffers[0][0].slices[0].origin.code).toBe('DEL');
    expect(session.sliceOffers[1][0].slices[0].origin.code).toBe('BOM');
    // ids are scoped under each slice's own session and never collide
    const ids = session.sliceOffers.flat().map((o) => o.id);
    expect(new Set(ids).size).toBe(14);
    expect(t.store.getState().search.meta.sessionIds.sort()).toEqual(['srch_2', 'srch_3']);
    // the combined offers of the first response stay available as a fallback
    expect(session.offers).toHaveLength(8);
    expect(session.status).toBe('complete');
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:results', 'search:complete']);
  });

  it('fans out when no one-way offer comes back and the facade says nothing', async () => {
    const { search, count } = setup({ mock: { split: 'none' } });
    const session = await search.create(RT);
    expect(count('POST', SEARCH_PATH)).toBe(3);
    expect(session.meta.sessionMode).toBe('fanout');
    expect(session.sliceOffers.map((l) => l.length)).toEqual([7, 7]);
  });

  it('polls every per-slice session until all are complete', async () => {
    const { t, search, count } = setup({ mock: { split: 'unsupported', pending: 1 } });
    const session = await search.create(RT);
    expect(session.status).toBe('streaming');
    expect(session.meta.providersPending).toBe(2);
    await advance(t, 1500);
    expect(count('GET', SESSION_RE)).toBe(2);
    expect(search.status()).toBe('complete');
    expect(search.current().meta.providersPending).toBe(0);
    expect(search.current().sliceOffers.map((l) => l.length)).toEqual([7, 7]);
    expect(types(t, 'search:complete')).toHaveLength(1);
  });

  it('does not fan out for combined results, one slice or a vouched native split', async () => {
    const { search, count } = setup({ mock: { split: 'unsupported' } });
    await search.create(COMBINED);
    await search.create(OW);
    expect(count('POST', SEARCH_PATH)).toBe(2);

    const native = setup({
      extra: [
        msw.post(`${BASE}${SEARCH_PATH}`, () =>
          HttpResponse.json(
            facade('native_1', (e) => {
              e.data = e.data.filter((o) => !o.oneWay);
              delete e.meta.oneWayCombinations;
            })
          )
        ),
      ],
    });
    const session = await native.search.create(RT);
    expect(native.count('POST', SEARCH_PATH)).toBe(1);
    expect(session.resultMode).toBe('combined');
  });

  it('survives one failed per-slice search and fails when all do', async () => {
    let n = 0;
    const flaky = msw.post(`${BASE}${SEARCH_PATH}`, async ({ request }) => {
      const body = await request.clone().json();
      if (body.originDestinations.length > 1) return undefined;
      n += 1;
      if (n === 1) return undefined;
      return HttpResponse.json(
        {
          type: `${BASE}/problems/internal-error`,
          title: 'x',
          status: 500,
          code: 'INTERNAL_ERROR',
        },
        { status: 500, headers: { 'Content-Type': 'application/problem+json' } }
      );
    });
    const { search } = setup({ mock: { split: 'unsupported' }, extra: [flaky] });
    const session = await search.create(RT);
    expect(session.meta.sessionMode).toBe('fanout');
    expect(session.sliceOffers.map((l) => l.length).sort()).toEqual([0, 7]);

    n = 1; // from now on every per-slice search fails
    const err = await rejection(search.create(RT));
    expect(err).toBeInstanceOf(ApiError);
    expect(search.status()).toBe('error');
  });
});

// ── polling, streaming, modes ────────────────────────────────────────────────────────────────────

describe('polling and streaming', () => {
  it('polls until providersPending reaches 0', async () => {
    const { t, search, count } = setup({ mock: { pending: 2 } });
    const session = await search.create(RT);
    expect(session.status).toBe('streaming');
    expect(session.meta.providersPending).toBe(2);
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:results']);

    await advance(t, 1499);
    expect(count('GET', SESSION_RE)).toBe(0);
    await advance(t, 1);
    expect(count('GET', '/v1/flights/search/srch_1')).toBe(1);
    expect(search.status()).toBe('streaming');
    expect(search.current().meta.providersPending).toBe(1);

    await advance(t, 1500);
    expect(count('GET', SESSION_RE)).toBe(2);
    expect(search.status()).toBe('complete');
    expect(search.current().meta.providersPending).toBe(0);
    expect(types(t, 'search:*')).toEqual([
      'search:start',
      'search:results',
      'search:results',
      'search:results',
      'search:complete',
    ]);
    // batches are merged by offer id: nothing is duplicated
    const s = t.store.getState().search;
    expect(s.offers.allIds).toHaveLength(8);
    expect(s.sliceOffers.map((l) => l.length)).toEqual([3, 3]);
    expect(t.emitted('search:results')[2].payload).toMatchObject({
      added: 0,
      batch: 3,
      status: 'complete',
    });
    expect(t.emitted('search:complete')[0].payload.durationMs).toBe(3000);

    await advance(t, 10000);
    expect(count('GET', SESSION_RE)).toBe(2);
  });

  it('honours Retry-After between polls', async () => {
    const { t, search, count } = setup({ mock: { pending: 2, retryAfter: 4 } });
    await search.create(OW);
    await advance(t, 3999);
    expect(count('GET', SESSION_RE)).toBe(0);
    await advance(t, 1);
    expect(count('GET', SESSION_RE)).toBe(1);
    await advance(t, 3999);
    expect(count('GET', SESSION_RE)).toBe(1);
    await advance(t, 1);
    expect(count('GET', SESSION_RE)).toBe(2);
    expect(search.status()).toBe('complete');
  });

  it('gives up on slow providers after maxPollMs and keeps what arrived', async () => {
    const { t, search, count } = setup({
      mock: { pending: 50 },
      config: { search: { mode: 'poll', pollIntervalMs: 1000, maxPollMs: 3500 } },
    });
    await search.create(OW);
    await advanceSteps(t, 3500);
    expect(count('GET', SESSION_RE)).toBe(3);
    expect(search.status()).toBe('complete');
    expect(search.current().offers).toHaveLength(7);
    expect(t.emitted('search:complete')[0].payload.timedOut).toBe(true);
    expect(types(t, 'search:error')).toHaveLength(0);
    await advance(t, 5000);
    expect(count('GET', SESSION_RE)).toBe(3);
  });

  it("treats the first response as complete in 'single' mode", async () => {
    const { t, search, count } = setup({ mock: { pending: 2 } });
    const session = await search.create(OW, { mode: 'single' });
    expect(session.status).toBe('complete');
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:results', 'search:complete']);
    await advance(t, 10000);
    expect(count('GET', SESSION_RE)).toBe(0);

    const configured = setup({ mock: { pending: 2 }, config: { search: { mode: 'single' } } });
    expect((await configured.search.create(OW)).status).toBe('complete');
  });

  it("follows the event stream in 'stream' mode", async () => {
    const { t, search, count } = setup({
      mock: { pending: 2 },
      config: { search: { mode: 'stream' } },
    });
    const session = await search.create(RT);
    expect(session.status).toBe('streaming');
    await until(() => search.status() === 'complete', 'stream complete');
    expect(count('GET', '/v1/flights/search/srch_1/stream')).toBe(1);
    expect(count('GET', SESSION_RE)).toBe(0);
    expect(types(t, 'search:*')).toEqual([
      'search:start',
      'search:results',
      'search:results',
      'search:results',
      'search:complete',
    ]);
    expect(search.current().meta.providersPending).toBe(0);
    expect(search.current().sliceOffers.map((l) => l.length)).toEqual([3, 3]);
    await advance(t, 60000);
    expect(count('GET', '/v1/flights/search/srch_1/stream')).toBe(1);
  });

  it('leaves polling to the caller with autoPoll: false', async () => {
    const { t, search, count } = setup({ mock: { pending: 2 } });
    await search.create(OW, { autoPoll: false });
    await advance(t, 10000);
    expect(count('GET', SESSION_RE)).toBe(0);
    expect(search.status()).toBe('streaming');

    const first = await search.poll();
    expect(first.meta.providersPending).toBe(1);
    expect(first.status).toBe('streaming');
    const second = await search.poll('srch_1');
    expect(second.status).toBe('complete');
    expect(types(t, 'search:*')).toEqual([
      'search:start',
      'search:results',
      'search:results',
      'search:results',
      'search:complete',
    ]);
    // polling a complete session again is harmless and announces nothing twice
    await search.poll();
    expect(types(t, 'search:complete')).toHaveLength(1);
  });

  it('poll rejects without a session', async () => {
    const { search } = setup();
    const err = await rejection(search.poll());
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0].code).toBe('no_session');
  });

  it('marks the search expired when the session vanishes while polling', async () => {
    const { t, search, db } = setup({ mock: { pending: 2 } });
    await search.create(OW);
    db.collection('search.sessions').clear();
    await advance(t, 1500);
    expect(search.status()).toBe('expired');
    expect(t.store.getState().search.error).toBeInstanceOf(SearchExpiredError);
    expect(t.store.getState().search.error.sessionId).toBe('srch_1');
    expect(search.current().offers).toHaveLength(7); // results stay visible
    expect(types(t, 'search:expired')).toHaveLength(1);
    expect(types(t, 'search:error')).toHaveLength(0);

    // a manual poll of a gone session rejects with SearchExpiredError
    const gone = setup({ mock: { pending: 2, scenario: { poll: 'expired' } } });
    await gone.search.create(OW, { autoPoll: false });
    expect(await rejection(gone.search.poll())).toBeInstanceOf(SearchExpiredError);
    expect(gone.search.status()).toBe('expired');
  });

  it('reports a failing poll as search:error and keeps the results', async () => {
    const { t, search } = setup({ mock: { pending: 2, scenario: { poll: 'error' } } });
    await search.create(OW);
    await advance(t, 1500);
    expect(search.status()).toBe('error');
    const { error } = t.store.getState().search;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    expect(t.emitted('search:error')[0].payload.error).toBe(error);
    expect(search.current().offers).toHaveLength(7);
  });
});

// ── backend errors ───────────────────────────────────────────────────────────────────────────────

describe('backend problems', () => {
  it('maps problem documents to SdkError subclasses and records the failure', async () => {
    const { t, search } = setup();
    const from = (origin) => ({
      ...OW,
      slices: [{ origin, destination: 'BOM', date: '2027-11-20' }],
    });

    const server500 = await rejection(search.create(from('ZZE')));
    expect(server500).toBeInstanceOf(ApiError);
    expect(server500.status).toBe(500);
    expect(server500.code).toBe('INTERNAL_ERROR');
    expect(server500.problem.type).toBe('https://api.ota.com/problems/internal-error');
    expect(search.status()).toBe('error');
    expect(t.store.getState().search.error).toBe(server500);
    expect(search.current()).toBeNull();
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:error']);
    expect(t.emitted('search:error')[0].payload).toMatchObject({
      error: server500,
      sessionId: null,
    });

    // a 429 is retried by the http layer after its Retry-After; the mock keeps refusing
    const limited = await drive(search.create(from('ZZR')));
    expect(limited.error).toBeInstanceOf(RateLimitError);
    expect(limited.error.retryAfterMs).toBe(2000);
    expect(limited.elapsed).toBeGreaterThanOrEqual(2000);

    const invalid = await rejection(search.create(from('ZZV')));
    expect(invalid).toBeInstanceOf(UnprocessableError);
    expect(invalid.status).toBe(400);
    expect(invalid.issues[0]).toMatchObject({ code: 477, title: 'INVALID FORMAT' });

    // a later successful search clears the error
    await search.create(OW);
    expect(t.store.getState().search.error).toBeNull();
    expect(search.status()).toBe('complete');
  });
});

// ── abort, stop, cancel ──────────────────────────────────────────────────────────────────────────

describe('abort, stop and cancel', () => {
  it('aborts the previous search with the same tag', async () => {
    const { t, search } = setup({ mock: { delayMs: 0 } });
    const first = search.create(RT);
    const second = search.create(OW);
    const err = await rejection(first);
    expect(err).toBeInstanceOf(AbortError);
    const session = await second;
    expect(session.params).toEqual(OW);
    expect(search.current().id).toBe(session.id);
    expect(search.status()).toBe('complete');
    expect(types(t, 'search:*')).toEqual([
      'search:start',
      'search:start',
      'search:results',
      'search:complete',
    ]);
    expect(types(t, 'search:error')).toHaveLength(0);
    expect(search.history.list()).toEqual([OW, RT]);
  });

  it('lets a search under another tag finish without touching the slice', async () => {
    const { search } = setup();
    const reshop = search.create(RT, { tag: 'change' });
    const main = search.create(OW);
    const [other, current] = await Promise.all([reshop, main]);
    expect(other.params).toEqual(RT);
    expect(other.offers).toHaveLength(8);
    expect(current.params).toEqual(OW);
    expect(search.current().id).toBe(current.id);
    expect(search.params()).toEqual(OW);
  });

  it('reads an aborted caller signal as a cancellation', async () => {
    const { t, search } = setup();
    const controller = new AbortController();
    const pending = search.create(OW, {}, { signal: controller.signal });
    controller.abort();
    expect(await rejection(pending)).toBeInstanceOf(AbortError);
    expect(search.status()).toBe('cancelled');
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:cancelled']);
  });

  it('stop ends polling and keeps the results', async () => {
    const { t, search, count } = setup({ mock: { pending: 2 } });
    await search.create(OW);
    search.stop();
    expect(search.status()).toBe('complete');
    expect(search.current().offers).toHaveLength(7);
    await advance(t, 10000);
    expect(count('GET', SESSION_RE)).toBe(0);
    expect(types(t, 'search:cancelled')).toHaveLength(0);
    // the caller may still poll by hand
    expect((await search.poll()).meta.providersPending).toBe(1);
    search.stop(); // idempotent
  });

  it('cancel aborts the request, clears the results and emits search:cancelled', async () => {
    const { t, search, count } = setup({ mock: { pending: 2 } });
    const pending = search.create(RT);
    search.cancel();
    expect(await rejection(pending)).toBeInstanceOf(AbortError);
    expect(search.status()).toBe('cancelled');
    expect(types(t, 'search:*')).toEqual(['search:start', 'search:cancelled']);
    expect(search.params()).toEqual(RT);

    await search.create(RT);
    search.compare.add('srch_1:1');
    search.cancel();
    const s = t.store.getState().search;
    expect(s).toMatchObject({
      status: 'cancelled',
      sessionId: null,
      offers: { byId: {}, allIds: [] },
      sliceOffers: [],
      visibleIds: [],
      compare: [],
      expiresAt: null,
      meta: null,
    });
    expect(s.history).toEqual([RT]);
    expect(search.current()).toBeNull();
    expect(t.emitted('search:cancelled')[1].payload).toMatchObject({
      sessionId: 'srch_1',
      tag: 'search',
    });
    await advance(t, TTL_MS + 5000);
    expect(count('GET', SESSION_RE)).toBe(0);
    expect(types(t, 'search:expired')).toHaveLength(0);
    search.cancel(); // nothing left to cancel
    expect(types(t, 'search:cancelled')).toHaveLength(2);
  });
});

// ── expiry ───────────────────────────────────────────────────────────────────────────────────────

describe('expiry', () => {
  it('emits search:expiring 60 s before and search:expired at the deadline', async () => {
    const { t, search } = setup({ modules: { offers: offersStub() } });
    await search.create(RT);
    expect(search.expiry()).toEqual({
      expiresAt: new Date(NOW + TTL_MS).toISOString().replace('.000Z', 'Z'),
      remainingMs: TTL_MS,
    });
    await vi.advanceTimersByTimeAsync(TTL_MS - 60001);
    expect(types(t, 'search:expiring')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.emitted('search:expiring')[0].payload).toMatchObject({
      sessionId: 'srch_1',
      remainingMs: 60000,
    });
    expect(search.status()).toBe('complete');
    expect(search.expiry().remainingMs).toBe(60000);

    await vi.advanceTimersByTimeAsync(60000);
    expect(types(t, 'search:expired')).toHaveLength(1);
    expect(search.status()).toBe('expired');
    expect(search.expiry().remainingMs).toBe(0);
    // results stay visible, but nothing can be selected any more
    expect(search.visibleOffers()).toHaveLength(3);
    expect(await rejection(search.selectSliceOffer(0, 'srch_1:9'))).toBeInstanceOf(
      SearchExpiredError
    );
  });

  it('stops polling at expiry and re-arms the timers for a new search', async () => {
    const { t, search, count } = setup({
      mock: { pending: 1000, ttlMs: 4000 },
      config: { search: { mode: 'poll', pollIntervalMs: 1500, maxPollMs: 600000 } },
    });
    await search.create(OW);
    await advanceSteps(t, 4000);
    expect(search.status()).toBe('expired');
    const polls = count('GET', SESSION_RE);
    expect(polls).toBe(2);
    expect(types(t, 'search:expiring')).toHaveLength(1); // less than 60 s left: announced at once
    await advance(t, 6000);
    expect(count('GET', SESSION_RE)).toBe(polls);

    await search.create(OW, { mode: 'single' });
    expect(search.status()).toBe('complete');
    await advance(t, 4000);
    expect(types(t, 'search:expired')).toHaveLength(2);
  });
});

// ── filters and sort ─────────────────────────────────────────────────────────────────────────────

describe('filters and sort', () => {
  it('updates filters locally and recomputes the visible offers', async () => {
    const { t, search, calls } = setup();
    await search.create(COMBINED);
    const before = calls.length;

    search.setFilters({ stops: [0] });
    const visible = search.visibleOffers();
    expect(visible).toHaveLength(7);
    expect(visible.every((o) => o.slices.every((s) => s.stops === 0))).toBe(true);
    expect(t.store.getState().search.filters.stops).toEqual([0]);
    expect(t.emitted('search:filtersChange')[0].payload).toMatchObject({
      keys: ['stops'],
      visibleCount: 7,
      filters: { stops: [0] },
    });
    expect(t.emitted('telemetry:track').map((e) => e.payload.event)).toContain('search_filter');
    expect(search.activeFilterChips().map((c) => c.key)).toEqual(['stops']);
    // the summary and the facets describe the whole result set
    expect(search.summary().count).toBe(8);
    expect(search.facets().stops.map((b) => b.value)).toEqual([0, 1]);

    // partial updates merge by key
    search.setFilters({ airlines: ['AI'] });
    expect(search.visibleOffers().map((o) => o.owner.code)).toEqual(['AI', 'AI']);
    expect(t.store.getState().search.filters.stops).toEqual([0]);
    // a chip's `remove` switches its filter off
    const chip = search.activeFilterChips().find((c) => c.key === 'airlines');
    search.setFilters(chip.remove);
    expect(search.visibleOffers()).toHaveLength(7);
    // a key set to undefined is removed, replace swaps the whole set
    search.setFilters({ stops: undefined });
    expect('stops' in t.store.getState().search.filters).toBe(false);
    search.setFilters({ price: { max: 32000 } }, { replace: true });
    expect(t.store.getState().search.filters).toEqual({ price: { max: 32000 } });
    expect(search.visibleOffers().every((o) => total(o) <= 32000)).toBe(true);
    expect(search.visibleOffers()).toHaveLength(2);

    // reset: some keys, then all
    search.setFilters({ stops: [1], refundable: true, cabinOnly: 'economy' });
    search.resetFilters(['stops', 'refundable', 'cabinOnly']);
    expect(t.store.getState().search.filters).toEqual({
      price: { max: 32000 },
      stops: [],
      refundable: false,
    });
    search.resetFilters();
    expect(t.store.getState().search.filters).toMatchObject({ stops: [], airlines: [], price: {} });
    expect(search.visibleOffers()).toHaveLength(8);
    expect(search.activeFilterChips()).toEqual([]);

    expect(() => search.setFilters(null)).toThrow(ValidationError);
    expect(calls).toHaveLength(before); // nothing went to the network
  });

  it('filters every slice in per-slice mode', async () => {
    const { t, search } = setup();
    await search.create(RT);
    search.setFilters({ stops: [0] });
    expect(t.store.getState().search.visibleIds).toEqual(
      expect.arrayContaining(['srch_1:9', 'srch_1:10', 'srch_1:12', 'srch_1:13', 'srch_1:14'])
    );
    expect(t.store.getState().search.visibleIds).toHaveLength(5);
    search.setFilters({ departure: { 1: ['early_morning', 'morning'] } });
    expect(search.visibleOffers(1).map((o) => o.id)).toEqual(['srch_1:14']);
    expect(search.visibleOffers(0)).toHaveLength(2);
  });

  it('sorts the visible offers', async () => {
    const { t, search } = setup();
    await search.create(COMBINED);
    search.setSort({ key: 'price' });
    const asc = search.visibleOffers().map(total);
    expect(asc).toEqual([...asc].sort((a, b) => a - b));
    expect(t.store.getState().search.sort).toEqual({ key: 'price', dir: 'asc' });
    expect(t.emitted('search:sortChange')[0].payload).toMatchObject({
      sort: { key: 'price', dir: 'asc' },
      visibleCount: 8,
    });
    search.setSort({ key: 'price', dir: 'desc' });
    expect(search.visibleOffers().map(total)).toEqual([...asc].reverse());
    search.setSort({ key: 'departure' });
    const departures = search.visibleOffers().map((o) => o.slices[0].departureAt);
    expect(departures).toEqual([...departures].sort());

    expect(() => search.setSort({ key: 'luck' })).toThrow(ValidationError);
    expect(() => search.setSort('price')).toThrow(ValidationError);
    expect(t.store.getState().search.sort).toEqual({ key: 'departure', dir: 'asc' });
  });

  it('re-queries a server-filtered session, debounced 250 ms', async () => {
    const { t, search, calls, count } = setup({ mock: { serverFiltered: true } });
    const session = await search.create(COMBINED);
    expect(t.store.getState().search.meta.serverFiltered).toBe(true);
    expect(session.offers).toHaveLength(8);

    search.setFilters({ stops: [0] });
    search.setFilters({ airlines: ['AI', '6E'] });
    // until the server answers the list is only sorted, never filtered locally
    expect(search.visibleOffers()).toHaveLength(8);
    await advance(t, 249);
    expect(count('GET', SESSION_RE)).toBe(0);
    await advance(t, 1);
    expect(count('GET', SESSION_RE)).toBe(1);
    const query = calls[calls.length - 1].query;
    expect(JSON.parse(query.filters)).toEqual({ stops: [0], airlines: ['AI', '6E'] });
    expect(query).toMatchObject({ sort: 'best', dir: 'asc' });

    const s = t.store.getState().search;
    expect(s.offers.allIds).toHaveLength(4);
    expect(
      search
        .visibleOffers()
        .map((o) => o.owner.code)
        .sort()
    ).toEqual(['6E', '6E', 'AI', 'AI']);
    expect(s.status).toBe('complete');
    expect(s.filters.stops).toEqual([0]); // the user's filters are kept
    expect(s.meta.total).toBe(4);
    expect(types(t, 'search:results')).toHaveLength(2);
    expect(types(t, 'search:complete')).toHaveLength(1);

    // resetting asks for everything again
    search.resetFilters();
    await advance(t, 250);
    expect(calls[calls.length - 1].query.filters).toBeUndefined();
    expect(t.store.getState().search.offers.allIds).toHaveLength(8);
  });
});

// ── paging ───────────────────────────────────────────────────────────────────────────────────────

describe('page', () => {
  it('fetches the next page while the backend has more', async () => {
    const { t, search, calls, count } = setup({ mock: { pageSize: 5 } });
    const session = await search.create(COMBINED);
    expect(session.offers).toHaveLength(5);
    expect(session.meta).toMatchObject({ cursor: '5', hasMore: true, total: 8 });

    const next = await search.page({ limit: 2 });
    expect(next.map((o) => o.id)).toEqual(['srch_1:6', 'srch_1:7']);
    expect(calls[calls.length - 1].query).toEqual({ cursor: '5', limit: '2' });
    expect(search.current().meta).toMatchObject({ cursor: '7', hasMore: true });
    expect(search.status()).toBe('complete');

    const last = await search.page();
    expect(last.map((o) => o.id)).toEqual(['srch_1:8']);
    expect(search.current().meta.hasMore).toBe(false);
    expect(search.current().meta.cursor).toBeUndefined();
    expect(t.store.getState().search.offers.allIds).toHaveLength(8);
    expect(search.visibleOffers()).toHaveLength(8);
    expect(types(t, 'search:results')).toHaveLength(3);
    expect(types(t, 'search:complete')).toHaveLength(1);

    // nothing more: no request
    const gets = count('GET', SESSION_RE);
    expect(await search.page()).toEqual([]);
    expect(count('GET', SESSION_RE)).toBe(gets);
    // an explicit cursor is always honoured
    expect((await search.page({ cursor: '0', limit: 3 })).map((o) => o.id)).toEqual([
      'srch_1:1',
      'srch_1:2',
      'srch_1:3',
    ]);
  });

  it('never lets the combinations of one page hide the offers of another', async () => {
    // page 1 holds the combined offers and two outbound flights, page 2 every return flight
    const { search, t } = setup({
      mock: { pageSize: 10 },
      modules: { offers: offersStub() },
    });
    const first = await search.create(RT);
    expect(first.sliceOffers.map((l) => l.map((o) => o.id))).toEqual([
      ['srch_1:9', 'srch_1:10'],
      [],
    ]);
    await search.page();
    await search.selectSliceOffer(0, 'srch_1:9');
    // the fixture pairs 9 with 12, 13 and 14: none of them was on the page of 9
    expect(
      search
        .visibleOffers(1)
        .map((o) => o.id)
        .sort()
    ).toEqual(['srch_1:12', 'srch_1:13', 'srch_1:14']);
    const combined = await search.selectSliceOffer(1, 'srch_1:12');
    expect(combined.id).toBe('combo:srch_1:9+srch_1:12');
    // across pages nothing is known, so nothing is claimed: pricing validates the pair
    const { byId } = t.store.getState().search.offers;
    expect(byId['srch_1:9'].combinableWith).toBeUndefined();
    expect(byId['srch_1:12'].combinableWith).toBeUndefined();
  });

  it('rejects without a session', async () => {
    const { search } = setup();
    expect(await rejection(search.page())).toBeInstanceOf(ValidationError);
  });
});

// ── per-slice selection ──────────────────────────────────────────────────────────────────────────

describe('selectSliceOffer', () => {
  /** Inbound offer 14 is priced in another currency: it cannot be combined with any outbound. */
  const oddCurrency = () =>
    msw.post(`${BASE}${SEARCH_PATH}`, () =>
      HttpResponse.json(
        facade('odd_1', (e) => {
          const offer = e.data.find((o) => o.id === '14');
          offer.price.currency = 'USD';
          for (const tp of offer.travelerPricings) tp.price.currency = 'USD';
        })
      )
    );

  it('records one choice per slice and prices the combination once every slice is chosen', async () => {
    const offers = offersStub();
    const { t, search } = setup({ modules: { offers } });
    await search.create(RT);

    expect(await search.selectSliceOffer(0, 'srch_1:10')).toBeNull();
    expect(t.store.getState().offers.selection).toEqual({
      offerId: null,
      bySlice: { 0: 'srch_1:10' },
    });
    expect(t.emitted('offer:selected')[0].payload).toMatchObject({
      offerId: 'srch_1:10',
      sliceIndex: 0,
    });
    expect(t.emitted('offer:selected')[0].payload.offer.id).toBe('srch_1:10');
    expect(offers.combine).not.toHaveBeenCalled();
    // the next slice is now the one being chosen
    expect(search.visibleOffers().map((o) => o.sliceIndex)).toEqual([1, 1, 1]);
    expect(search.summary().cheapest.id).toBe('srch_1:14');

    const combined = await search.selectSliceOffer(1, 'srch_1:13', { timeoutMs: 5000 });
    expect(offers.combine).toHaveBeenCalledWith(['srch_1:10', 'srch_1:13'], { timeoutMs: 5000 });
    expect(combined.id).toBe('combo:srch_1:10+srch_1:13');
    expect(t.store.getState().offers.selection).toEqual({
      offerId: combined.id,
      bySlice: { 0: 'srch_1:10', 1: 'srch_1:13' },
    });
    expect(t.store.getState().search.offers.byId[combined.id]).toEqual(combined);
    expect(types(t, 'offer:selected')).toHaveLength(2);
    // telemetry replays offer:selected as select_item
    expect(
      t.emitted('telemetry:track').filter((e) => e.payload.event === 'select_item')
    ).toHaveLength(2);

    // changing one slice prices the new pair
    const again = await search.selectSliceOffer(0, 'srch_1:9');
    expect(again.id).toBe('combo:srch_1:9+srch_1:13');
    expect(offers.combine).toHaveBeenCalledTimes(2);

    // null clears the slice and the later ones
    expect(await search.selectSliceOffer(0, null)).toBeNull();
    expect(t.store.getState().offers.selection).toEqual({ offerId: null, bySlice: {} });
    expect(t.emitted('offer:deselected').map((e) => e.payload)).toEqual([
      expect.objectContaining({ offerId: 'srch_1:9', sliceIndex: 0 }),
      expect.objectContaining({ offerId: 'srch_1:13', sliceIndex: 1 }),
    ]);
    expect(search.visibleOffers().map((o) => o.sliceIndex)).toEqual([0, 0, 0]);
    expect(await search.selectSliceOffer(1, null)).toBeNull(); // nothing to clear
    expect(types(t, 'offer:deselected')).toHaveLength(2);
  });

  it('narrows the other slices to combinable offers and rejects a pair that is not', async () => {
    const { t, search } = setup({ modules: { offers: offersStub() }, extra: [oddCurrency()] });
    await search.create(RT);
    expect(
      search
        .visibleOffers(1)
        .map((o) => o.id)
        .sort()
    ).toEqual(['odd_1:12', 'odd_1:13', 'odd_1:14']);

    await search.selectSliceOffer(0, 'odd_1:11');
    expect(
      search
        .visibleOffers(1)
        .map((o) => o.id)
        .sort()
    ).toEqual(['odd_1:12', 'odd_1:13']);
    expect(t.store.getState().search.visibleIds).not.toContain('odd_1:14');
    const err = await rejection(search.selectSliceOffer(1, 'odd_1:14'));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0]).toMatchObject({
      code: 'not_combinable',
      params: { sliceIndex: 0, offerId: 'odd_1:11' },
    });
    expect(t.store.getState().offers.selection.bySlice).toEqual({ 0: 'odd_1:11' });

    // picking the inbound first narrows the outbound list the same way
    await search.selectSliceOffer(0, null);
    await search.selectSliceOffer(1, 'odd_1:14');
    expect(search.visibleOffers(0)).toEqual([]);
    expect(search.visibleOffers().map((o) => o.sliceIndex)).toEqual([]);
  });

  it('follows a choice made directly in the offers slice', async () => {
    const { t, search } = setup({ modules: { offers: offersStub() }, extra: [oddCurrency()] });
    await search.create(RT);
    await search.selectSliceOffer(0, 'odd_1:9');
    t.store.set('offers', (o) => ({
      ...o,
      selection: { ...o.selection, bySlice: { 1: 'odd_1:14' } },
    }));
    await pause(5); // store notifications are delivered in a microtask
    expect(search.visibleOffers(0)).toEqual([]);
    expect(search.visibleOffers(1)).toHaveLength(3);
  });

  it('keeps working when a priced copy without slice fields replaces an offer in the slice', async () => {
    const { t, search } = setup({ modules: { offers: offersStub() }, extra: [oddCurrency()] });
    await search.create(RT);
    // what offers.reprice does: the same id, a new object that no longer says which slice it flies
    const strip = (id) =>
      t.store.set('search', (s) => {
        const bare = { ...s.offers.byId[id], tags: [] };
        delete bare.sliceIndex;
        delete bare.combinableWith;
        return { ...s, offers: { ...s.offers, byId: { ...s.offers.byId, [id]: bare } } };
      });
    strip('odd_1:12');
    strip('odd_1:9');
    expect(
      search
        .visibleOffers(1)
        .map((o) => o.id)
        .sort()
    ).toEqual(['odd_1:12', 'odd_1:13', 'odd_1:14']);
    await search.selectSliceOffer(1, 'odd_1:12');
    // the outbound list is still narrowed in the right direction (inbound after outbound)
    expect(
      search
        .visibleOffers(0)
        .map((o) => o.id)
        .sort()
    ).toEqual(['odd_1:10', 'odd_1:11', 'odd_1:9']);
    const combined = await search.selectSliceOffer(0, 'odd_1:9');
    expect(combined.id).toBe('combo:odd_1:9+odd_1:12');
  });

  it('validates its arguments and needs the offers module to combine', async () => {
    const { search } = setup();
    expect((await rejection(search.selectSliceOffer(0, 'x'))).issues[0].code).toBe('not_per_slice');
    await search.create(RT);
    expect((await rejection(search.selectSliceOffer(2, 'srch_1:9'))).issues[0].code).toBe('range');
    expect((await rejection(search.selectSliceOffer(-1, null))).issues[0].code).toBe('range');
    expect((await rejection(search.selectSliceOffer(0, 'srch_1:12'))).issues[0].code).toBe(
      'not_found'
    );
    expect((await rejection(search.selectSliceOffer(0, 'srch_1:1'))).issues[0].code).toBe(
      'not_found'
    );
    await search.selectSliceOffer(0, 'srch_1:9');
    const err = await rejection(search.selectSliceOffer(1, 'srch_1:12'));
    expect(err).toBeInstanceOf(UnsupportedError);
    expect(err.feature).toBe('offers.combine');

    const combined = setup();
    await combined.search.create(COMBINED);
    expect((await rejection(combined.search.selectSliceOffer(0, 'srch_1:1'))).issues[0].code).toBe(
      'not_per_slice'
    );
  });

  it('propagates a combination the provider refuses and keeps the choices', async () => {
    const offers = {
      combine: vi.fn(async () => {
        throw new ValidationError('not combinable', {
          issues: [{ path: '', code: '2668', message: 'x' }],
        });
      }),
    };
    const { t, search } = setup({ modules: { offers } });
    await search.create(RT);
    await search.selectSliceOffer(0, 'srch_1:9');
    expect(await rejection(search.selectSliceOffer(1, 'srch_1:12'))).toBeInstanceOf(
      ValidationError
    );
    expect(t.store.getState().offers.selection).toEqual({
      offerId: null,
      bySlice: { 0: 'srch_1:9', 1: 'srch_1:12' },
    });
  });
});

// ── get, refresh ─────────────────────────────────────────────────────────────────────────────────

describe('get', () => {
  it('loads an existing session and resumes polling', async () => {
    const first = setup({ mock: { pending: 3 } });
    await first.search.create(RT, { autoPoll: false });
    // a second client (same backend) opens the shared link
    const { calls, fetch } = recorder();
    const t = createTestContext({ fetch });
    const search = createSearchModule(t.ctx);
    cleanup.push({ destroy: () => (search.destroy(), t.destroy()) });

    const session = await search.get('srch_1');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1/flights/search/srch_1']);
    expect(session.id).toBe('srch_1');
    expect(session.status).toBe('streaming');
    expect(session.resultMode).toBe('per_slice');
    expect(session.sliceOffers.map((l) => l.length)).toEqual([3, 3]);
    expect(session.offers).toHaveLength(8);
    // the params are read back from the offers when the facade does not echo them
    expect(session.params.slices).toEqual(RT.slices);
    expect(session.params.passengers).toEqual(RT.passengers);
    expect(types(t, 'search:*')).toEqual(['search:results']);
    expect(search.history.list()).toEqual([]);

    await advance(t, 1500);
    await advance(t, 1500);
    expect(search.status()).toBe('complete');
    expect(calls).toHaveLength(3);
    expect(types(t, 'search:*')).toEqual([
      'search:results',
      'search:results',
      'search:results',
      'search:complete',
    ]);
  });

  it('does not resume with resume: false and validates the id', async () => {
    const { t, search, count } = setup({ mock: { pending: 3 } });
    await search.create(OW, { autoPoll: false });
    const session = await search.get('srch_1', { resume: false });
    expect(session.status).toBe('streaming');
    expect(session.meta.providersPending).toBe(2);
    await advance(t, 10000);
    expect(count('GET', SESSION_RE)).toBe(1);
    expect(await rejection(search.get(''))).toBeInstanceOf(ValidationError);
  });

  it('rejects with SearchExpiredError for a session nobody knows', async () => {
    const { t, search } = setup();
    const missing = await rejection(search.get('srch_404'));
    expect(missing).toBeInstanceOf(SearchExpiredError);
    expect(missing.sessionId).toBe('srch_404');
    expect(search.status()).toBe('expired');
    expect(types(t, 'search:expired')).toHaveLength(1);
    expect(await rejection(search.get('srch_expired'))).toBeInstanceOf(SearchExpiredError);
    expect(search.current()).toBeNull();
  });

  it('runs the search again when the cache of the current session is gone', async () => {
    const { t, search, db, calls } = setup();
    await search.create(RT);
    search.setFilters({ stops: [0] });
    db.collection('search.sessions').clear();
    const session = await search.get('srch_1');
    expect(session.id).toBe('srch_2');
    expect(session.params).toEqual(RT);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET', 'POST']);
    expect(search.status()).toBe('complete');
    expect(t.store.getState().search.history).toEqual([RT]);
  });
});

describe('refresh', () => {
  it('re-runs the params, keeps filters and sort, and matches the selection again', async () => {
    let n = 0;
    const repriced = msw.post(`${BASE}${SEARCH_PATH}`, () => {
      n += 1;
      return HttpResponse.json(
        facade(`run_${n}`, (e) => {
          if (n === 1) return;
          // second run: outbound 10 is dearer, inbound 13 is gone, combined 2 is cheaper
          const ten = e.data.find((o) => o.id === '10');
          ten.price.grandTotal = ten.price.total = '16000.00';
          e.data = e.data.filter((o) => o.id !== '13');
          e.meta.oneWayCombinations[1].flightOfferIds = ['12', '14'];
          const two = e.data.find((o) => o.id === '2');
          two.price.grandTotal = two.price.total = '31000.00';
        })
      );
    });
    const { t, search, count } = setup({ modules: { offers: offersStub() }, extra: [repriced] });
    await search.create(RT);
    search.setFilters({ airlines: ['AI', '6E'] });
    search.setSort({ key: 'price', dir: 'desc' });
    search.compare.add('run_1:2');
    search.compare.add('run_1:13');
    await search.selectSliceOffer(0, 'run_1:10');
    await search.selectSliceOffer(1, 'run_1:13');

    const before = t.emitted('*').length;
    const session = await search.refresh();
    expect(count('POST', SEARCH_PATH)).toBe(2);
    expect(session.id).toBe('run_2');
    expect(session.params).toEqual(RT);
    const s = t.store.getState().search;
    expect(s.filters.airlines).toEqual(['AI', '6E']);
    expect(s.sort).toEqual({ key: 'price', dir: 'desc' });
    expect(s.history).toEqual([RT]);
    expect(Object.keys(s.offers.byId).every((id) => id.startsWith('run_2:'))).toBe(true);
    // compare tray and selection follow the flights, not the ids
    expect(s.compare).toEqual(['run_2:2']);
    expect(t.store.getState().offers.selection).toEqual({
      offerId: null,
      bySlice: { 0: 'run_2:10' },
    });
    const after = t.emitted('*').slice(before);
    const changed = after.filter((e) => e.type === 'offer:priceChanged').map((e) => e.payload);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      offerId: 'run_2:10',
      previousOfferId: 'run_1:10',
      sliceIndex: 0,
      from: { amount: '15587.85', currency: 'INR' },
      to: { amount: '16000.00', currency: 'INR' },
    });
    const dropped = after.filter((e) => e.type === 'offer:deselected').map((e) => e.payload);
    expect(dropped).toEqual([
      expect.objectContaining({ offerId: 'run_1:13', sliceIndex: 1, reason: 'unavailable' }),
    ]);
    expect(after.map((e) => e.type).filter((x) => x.startsWith('search:'))).toEqual([
      'search:start',
      'search:results',
      'search:complete',
    ]);
  });

  it('keeps the previous results visible until the new ones arrive', async () => {
    const { search } = setup();
    await search.create(COMBINED);
    const pending = search.refresh();
    expect(search.status()).toBe('pending');
    expect(search.current().id).toBe('srch_1');
    expect(search.visibleOffers()).toHaveLength(8);
    const session = await pending;
    expect(session.id).toBe('srch_2');
    expect(search.visibleOffers().every((o) => o.id.startsWith('srch_2:'))).toBe(true);
  });

  it('rejects when there is nothing to refresh', async () => {
    const { search } = setup();
    const err = await rejection(search.refresh());
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0].code).toBe('no_search');
  });
});

// ── prices around a search ───────────────────────────────────────────────────────────────────────

describe('flexibleDates, calendar, priceGraph, explore, nearbyAlternatives, insights', () => {
  it('flexibleDates answers a grid for a round trip and a row for a one-way', async () => {
    const { search, calls } = setup();
    const grid = await search.flexibleDates(RT, { days: 1 });
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: '/v1/flights/prices/grid',
      query: {
        origin: 'DEL',
        destination: 'BOM',
        departureDate: '2027-11-20',
        returnDate: '2027-11-27',
        tripType: 'round_trip',
        adults: '2',
        children: '1',
        infants: '1',
        cabin: 'economy',
        days: '1',
      },
    });
    expect(grid.rows).toEqual(['2027-11-19', '2027-11-20', '2027-11-21']);
    expect(grid.cols).toEqual(['2027-11-26', '2027-11-27', '2027-11-28']);
    expect(grid.cells).toHaveLength(3);
    expect(grid.cells[1][1]).toEqual({ price: { amount: '30489.00', currency: 'INR' } });

    const row = await search.flexibleDates(OW);
    expect(row.rows).toHaveLength(7);
    expect(row.cols).toBeUndefined();
    expect(row.cells.every((cells) => cells.length === 1)).toBe(true);
    expect(calls[1].query.days).toBe('3');
    expect(calls[1].query.returnDate).toBeUndefined();

    // defaults to the current search
    await search.create(OW);
    expect((await search.flexibleDates()).rows).toHaveLength(7);
  });

  it('flexibleDates validates before any request', async () => {
    const { search, calls } = setup();
    expect((await rejection(search.flexibleDates())).issues[0].code).toBe('required');
    expect((await rejection(search.flexibleDates(RT, { days: 4 }))).issues[0].code).toBe('range');
    expect((await rejection(search.flexibleDates(RT, { days: 0 }))).issues[0].code).toBe('range');
    expect(
      (await rejection(search.flexibleDates({ ...RT, includeNearby: true }))).issues[0].code
    ).toBe('incompatible');
    const route = await rejection(
      search.flexibleDates({ slices: [{ origin: 'DE', destination: '', date: 'x' }] })
    );
    expect(route.issues.map((i) => i.path)).toEqual([
      'slices[0].origin',
      'slices[0].destination',
      'slices[0].date',
    ]);
    expect(calls).toHaveLength(0);
  });

  it('folds an offer array answered by the facade into the grid', async () => {
    const { search } = setup({
      extra: [msw.get(`${BASE}/v1/flights/prices/grid`, () => HttpResponse.json(facade('grid_1')))],
    });
    const grid = await search.flexibleDates(RT);
    expect(grid.rows).toEqual(['2027-11-20']);
    expect(grid.cols).toEqual(['2027-11-27']);
    expect(grid.cells[0][0].price).toEqual({ amount: '30489.00', currency: 'INR' });
  });

  it('calendar answers a month of fares and caches it for 15 minutes', async () => {
    const { t, search, calls, count } = setup();
    const fares = await search.calendar(OW, { month: '2028-02' });
    expect(fares.month).toBe('2028-02');
    expect(Object.keys(fares.days)).toHaveLength(29);
    expect(fares.days['2028-02-29']).toEqual({
      price: { amount: expect.stringMatching(/^\d+\.\d{2}$/), currency: 'INR' },
      level: expect.stringMatching(/^(low|typical|high)$/),
    });
    expect(calls[0].query).toMatchObject({ origin: 'DEL', destination: 'BOM', month: '2028-02' });
    expect(calls[0].query.departureDate).toBeUndefined();

    await search.calendar(OW, { month: '2028-02' });
    expect(count('GET', '/v1/flights/prices/calendar')).toBe(1);
    await search.calendar(RT, { month: '2028-02', returnMonth: '2028-03' });
    expect(count('GET', '/v1/flights/prices/calendar')).toBe(2);
    expect(calls[1].query.returnMonth).toBe('2028-03');
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 1);
    await search.calendar(OW, { month: '2028-02' });
    expect(count('GET', '/v1/flights/prices/calendar')).toBe(3);
    await search.calendar(OW, { month: '2028-02' }, { cache: false });
    expect(count('GET', '/v1/flights/prices/calendar')).toBe(4);
    expect(t.http.inflight()).toBe(0);

    expect((await rejection(search.calendar(OW))).issues[0].path).toBe('month');
    expect((await rejection(search.calendar(OW, { month: '2028-13' }))).issues[0].path).toBe(
      'month'
    );
    expect(
      (await rejection(search.calendar(OW, { month: '2028-02', returnMonth: 'March' }))).issues[0]
        .path
    ).toBe('returnMonth');
  });

  it('priceGraph answers one point per departure date', async () => {
    const { search, calls } = setup();
    const graph = await search.priceGraph(RT, {
      from: '2027-11-01',
      to: '2027-11-10',
      tripLengthDays: 7,
    });
    expect(graph.points.map((p) => p.date)).toEqual([
      '2027-11-01',
      '2027-11-02',
      '2027-11-03',
      '2027-11-04',
      '2027-11-05',
      '2027-11-06',
      '2027-11-07',
      '2027-11-08',
      '2027-11-09',
      '2027-11-10',
    ]);
    expect(graph.points[0].price.currency).toBe('INR');
    expect(calls[0].query).toMatchObject({
      from: '2027-11-01',
      to: '2027-11-10',
      tripLengthDays: '7',
    });
    expect((await rejection(search.priceGraph(RT, { to: '2027-11-10' }))).issues[0].path).toBe(
      'from'
    );
    expect((await rejection(search.priceGraph(RT, { from: '2027-11-10' }))).issues[0].path).toBe(
      'to'
    );
    expect(
      (await rejection(search.priceGraph(RT, { from: '2027-11-10', to: '2027-11-01' }))).issues[0]
        .code
    ).toBe('dateOrder');
    expect(calls).toHaveLength(1);
  });

  it('explore discovers destinations within a budget', async () => {
    const { search, calls } = setup();
    const all = await search.explore({ origin: 'del' });
    expect(all.length).toBeGreaterThan(4);
    expect(all[0]).toEqual({
      place: expect.objectContaining({ code: expect.any(String), tz: expect.any(String) }),
      price: { amount: expect.any(String), currency: 'INR' },
      dates: expect.objectContaining({ out: expect.any(String) }),
      themes: expect.any(Array),
    });
    const cheap = await search.explore({
      origin: 'DEL',
      budget: { amount: '12000', currency: 'inr' },
      themes: ['beach', 'mountains'],
      dates: { month: '2027-11' },
      tripLengthDays: 5,
      region: 'south_asia',
      directOnly: true,
    });
    expect(cheap.map((d) => d.place.code)).toEqual(['GOI', 'IXL']);
    expect(calls[1].query).toEqual({
      origin: 'DEL',
      month: '2027-11',
      budget: '12000',
      currency: 'INR',
      tripLengthDays: '5',
      themes: 'beach,mountains',
      region: 'south_asia',
      directOnly: 'true',
    });
    const ranged = await search.explore({
      origin: 'DEL',
      dates: { from: '2027-12-01', to: '2027-12-31' },
    });
    expect(ranged.map((d) => d.place.code)).toEqual(['SIN', 'LHR']);

    expect((await rejection(search.explore({}))).issues[0].path).toBe('origin');
    expect(
      (await rejection(search.explore({ origin: 'DEL', dates: { month: '11' } }))).issues[0].path
    ).toBe('dates.month');
    expect(
      (
        await rejection(
          search.explore({ origin: 'DEL', dates: { from: '2027-12-02', to: '2027-12-01' } })
        )
      ).issues[0].code
    ).toBe('dateOrder');
    expect(
      (await rejection(search.explore({ origin: 'DEL', budget: { amount: 'x' } }))).issues[0].path
    ).toBe('budget');
    expect(calls).toHaveLength(3);
    expect(await rejection(search.explore({ origin: 'ZZE' }))).toBeInstanceOf(ApiError);
  });

  it('nearbyAlternatives answers cheaper airports and dates for a session', async () => {
    const { search, calls } = setup();
    expect((await rejection(search.nearbyAlternatives())).issues[0].code).toBe('no_session');
    await search.create(RT);
    const alternatives = await search.nearbyAlternatives();
    expect(calls[1].path).toBe('/v1/flights/search/srch_1/alternatives');
    expect(alternatives.airports[0]).toEqual({
      place: expect.objectContaining({ code: 'PNQ' }),
      price: { amount: '28940.00', currency: 'INR' },
    });
    expect(alternatives.dates).toHaveLength(4);
    expect(await rejection(search.nearbyAlternatives('srch_404'))).toMatchObject({ status: 404 });
  });

  it('insights answers the price insight and stores it for the current search', async () => {
    const { t, search, calls } = setup();
    expect((await rejection(search.insights())).issues[0].code).toBe('required');
    // for arbitrary params nothing is stored
    const loose = await search.insights(OW);
    expect(loose).toMatchObject({ level: 'low', trend: 'rising', advice: 'buy' });
    expect(calls[0].query).toMatchObject({
      origin: 'DEL',
      destination: 'BOM',
      departureDate: '2027-11-20',
    });
    expect(t.store.getState().search.insights).toBeNull();

    await search.create(RT);
    const insight = await search.insights();
    expect(calls[calls.length - 1].query).toEqual({ sessionId: 'srch_1' });
    expect(t.store.getState().search.insights).toEqual(insight);
    expect(search.current().insights).toEqual(insight);
    expect(insight.typicalRange.min).toEqual({ amount: '31000.00', currency: 'INR' });
    // by id of another session: answered, not stored
    await search.create(OW);
    expect(t.store.getState().search.insights).toBeNull();
    await search.insights('srch_1');
    expect(t.store.getState().search.insights).toBeNull();
    await search.insights(OW);
    expect(t.store.getState().search.insights).not.toBeNull();
  });
});

// ── history, compare, track ──────────────────────────────────────────────────────────────────────

describe('history', () => {
  it('records searches newest first, without duplicates, and persists them', async () => {
    const { t, search } = setup();
    await search.create(RT);
    await search.create(OW);
    await search.create(RT);
    // a reshop for a change is not a recent search
    await search.create({ ...OW, context: { bookingId: 'bkg_1' } }, { tag: 'change' });
    expect(search.history.list()).toEqual([RT, OW]);
    const list = search.history.list();
    list.pop();
    expect(search.history.list()).toHaveLength(2); // a copy

    await t.store.persist.flush();
    const stored = t.storage.get('state:search');
    expect(stored.d).toEqual({ history: [RT, OW] });

    search.history.remove(5);
    search.history.remove(0);
    expect(search.history.list()).toEqual([OW]);
    search.history.clear();
    expect(search.history.list()).toEqual([]);
    await t.store.persist.flush();
    expect(t.storage.get('state:search').d).toEqual({ history: [] });

    // a new client on the same storage starts with the stored history
    const next = createTestContext({ fetch: recorder().fetch });
    next.storage.set('state:search', stored);
    const restored = createSearchModule(next.ctx);
    cleanup.push({ destroy: () => (restored.destroy(), next.destroy()) });
    expect(restored.history.list()).toEqual([RT, OW]);
    expect(restored.status()).toBe('idle');
    expect(restored.defaults().slices[0]).toEqual(RT.slices[0]);
  });

  it('keeps at most ten entries', async () => {
    const { search } = setup();
    for (let day = 10; day < 22; day += 1) {
      await search.create(
        { ...OW, slices: [{ ...OW.slices[0], date: `2027-11-${day}` }] },
        { mode: 'single' }
      );
    }
    const dates = search.history.list().map((p) => p.slices[0].date);
    expect(dates).toHaveLength(10);
    expect(dates[0]).toBe('2027-11-21');
    expect(dates[9]).toBe('2027-11-12');
  });
});

describe('compare', () => {
  it('holds at most four offers of the current results', async () => {
    const { t, search } = setup();
    await search.create(RT);
    for (const n of [1, 2, 9, 1]) search.compare.add(`srch_1:${n}`);
    expect(t.store.getState().search.compare).toEqual(['srch_1:1', 'srch_1:2', 'srch_1:9']);
    expect(search.compare.list().map((o) => o.id)).toEqual(['srch_1:1', 'srch_1:2', 'srch_1:9']);
    search.compare.add('srch_1:12');
    const full = (() => {
      try {
        search.compare.add('srch_1:3');
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(full).toBeInstanceOf(ValidationError);
    expect(full.issues[0]).toMatchObject({ code: 'compare_full', params: { max: 4 } });
    expect(() => search.compare.add('nope')).toThrow(ValidationError);
    search.compare.remove('srch_1:2');
    search.compare.remove('nope');
    expect(search.compare.list().map((o) => o.id)).toEqual(['srch_1:1', 'srch_1:9', 'srch_1:12']);
    search.compare.clear();
    expect(search.compare.list()).toEqual([]);
    // a new search empties the tray
    search.compare.add('srch_1:1');
    await search.create(OW);
    expect(t.store.getState().search.compare).toEqual([]);
  });
});

describe('track', () => {
  it('delegates to alerts.create with the current or the given params', async () => {
    const alerts = { create: vi.fn(async (input) => ({ id: 'alr_1', ...input })) };
    const { search } = setup({ modules: { alerts } });
    expect((await rejection(search.track())).issues[0].code).toBe('required');
    await search.create(RT);
    const alert = await search.track(
      undefined,
      { targetPrice: { amount: '30000', currency: 'INR' } },
      { timeoutMs: 1 }
    );
    expect(alerts.create).toHaveBeenCalledWith(
      { params: RT, targetPrice: { amount: '30000', currency: 'INR' } },
      { timeoutMs: 1 }
    );
    expect(alert.id).toBe('alr_1');
    await search.track({ ...OW, cabin: 'BUSINESS' });
    expect(alerts.create.mock.calls[1][0].params).toEqual({ ...OW, cabin: 'business' });
  });

  it('needs the alerts module', async () => {
    const { search } = setup();
    const err = await rejection(search.track(OW));
    expect(err).toBeInstanceOf(UnsupportedError);
    expect(err.feature).toBe('alerts.create');
  });
});

// ── edge cases ───────────────────────────────────────────────────────────────────────────────────

describe('edge cases', () => {
  /** A server-sent event response made of `[event, data]` frames. */
  const sse = (frames) =>
    new HttpResponse(
      new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          for (const [event, data] of frames) {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
            );
          }
          controller.close();
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } }
    );

  it('keepPrevious leaves the previous results on screen until the first batch', async () => {
    const { t, search } = setup();
    await search.create(COMBINED);
    search.setFilters({ stops: [0] });
    const pending = search.create(OW, { keepPrevious: true });
    expect(search.status()).toBe('pending');
    expect(search.current().id).toBe('srch_1');
    expect(search.visibleOffers()).toHaveLength(7);
    await pending;
    expect(search.current().id).toBe('srch_2');
    expect(search.visibleOffers()).toHaveLength(7);
    // a new search starts from the default filters and sort
    expect(t.store.getState().search.filters.stops).toEqual([]);

    // without it the slice is emptied at once
    const next = search.create(COMBINED);
    expect(search.current()).toBeNull();
    expect(search.visibleOffers()).toEqual([]);
    await next;
  });

  it("resultMode 'auto' takes what the backend answers and never fans out", async () => {
    const { search, count } = setup({
      mock: { split: 'unsupported' },
      config: { search: { mode: 'poll', resultMode: 'auto' } },
    });
    const session = await search.create(RT);
    expect(count('POST', SEARCH_PATH)).toBe(1);
    expect(session.resultMode).toBe('combined');

    const native = setup({ config: { search: { mode: 'poll', resultMode: 'auto' } } });
    expect((await native.search.create(RT)).resultMode).toBe('per_slice');
  });

  it('keeps inline upsell offers out of the lists but resolvable by id', async () => {
    const upsold = msw.post(`${BASE}${SEARCH_PATH}`, () =>
      HttpResponse.json(
        facade('up_1', (e) => {
          e.data.find((o) => o.id === '2').isUpsellOffer = true;
          e.data.find((o) => o.id === '1').upsellFlightOfferIds = ['2'];
        })
      )
    );
    const { t, search } = setup({ extra: [upsold] });
    const session = await search.create(COMBINED);
    expect(session.offers.map((o) => o.id)).not.toContain('up_1:2');
    expect(session.offers).toHaveLength(7);
    const { byId } = t.store.getState().search.offers;
    expect(byId['up_1:2'].isUpsell).toBe(true);
    expect(byId['up_1:1'].upsellOfferIds).toEqual(['up_1:2']);
  });

  it('fans out against a facade without session ids', async () => {
    const plain = msw.post(`${BASE}${SEARCH_PATH}`, async ({ request }) => {
      const body = await request.clone().json();
      const envelope = JSON.parse(JSON.stringify(roundtrip));
      if (body.originDestinations.length === 1) {
        const wanted = body.originDestinations[0].originLocationCode === 'DEL' ? '1' : '2';
        const ids = envelope.meta.oneWayCombinations.find(
          (c) => c.originDestinationId === wanted
        ).flightOfferIds;
        envelope.data = envelope.data
          .filter((o) => ids.includes(o.id))
          .map((o) => ({ ...o, oneWay: false }));
      } else {
        envelope.data = envelope.data.filter((o) => !o.oneWay);
      }
      envelope.meta = { count: envelope.data.length };
      return HttpResponse.json(envelope);
    });
    const { search, count } = setup({ mock: { pending: 3 }, extra: [plain] });
    const session = await search.create(RT);
    expect(count('POST', SEARCH_PATH)).toBe(3);
    expect(session.id).toMatch(/^local-/);
    expect(session.status).toBe('complete');
    expect(session.meta.sessionMode).toBe('fanout');
    expect(session.sliceOffers.map((l) => l.map((o) => o.id))).toEqual([
      [`${session.id}-0:9`, `${session.id}-0:10`, `${session.id}-0:11`],
      [`${session.id}-1:12`, `${session.id}-1:13`, `${session.id}-1:14`],
    ]);
    expect(session.offers[0].id).toBe(`${session.id}:1`);
  });

  it('reloading the current fan-out session keeps its slices and resumes their polls', async () => {
    const { t, search, count } = setup({ mock: { split: 'unsupported', pending: 1 } });
    await search.create(RT, { autoPoll: false });
    search.setFilters({ stops: [0] });
    const session = await search.get('srch_1');
    expect(count('GET', '/v1/flights/search/srch_1')).toBe(1);
    expect(session.resultMode).toBe('per_slice');
    expect(session.meta.sessionMode).toBe('fanout');
    expect(session.sliceOffers.map((l) => l.length)).toEqual([7, 7]);
    expect(session.status).toBe('streaming');
    expect(t.store.getState().search.filters.stops).toEqual([0]); // the user's filters survive
    await advance(t, 1500);
    expect(count('GET', SESSION_RE)).toBe(3);
    expect(search.status()).toBe('complete');
  });

  it('a stream batch without meta does not end the stream; complete does', async () => {
    const batches = msw.get(`${BASE}/v1/flights/search/:id/stream`, () => {
      const first = JSON.parse(JSON.stringify(roundtrip));
      first.data = first.data.slice(0, 3);
      delete first.meta;
      const second = JSON.parse(JSON.stringify(roundtrip));
      second.data = second.data.slice(3, 8);
      delete second.meta;
      return sse([
        ['results', first],
        ['results', second],
        ['complete', { status: 'complete' }],
      ]);
    });
    const empty = msw.post(`${BASE}${SEARCH_PATH}`, () =>
      HttpResponse.json(
        facade('str_1', (e) => {
          e.data = [];
          e.meta = {
            ...e.meta,
            oneWayCombinations: [],
            count: 0,
            status: 'pending',
            providersPending: 3,
          };
        })
      )
    );
    const { t, search } = setup({
      extra: [batches, empty],
      config: { search: { mode: 'stream' } },
    });
    const session = await search.create(COMBINED);
    expect(session.status).toBe('streaming');
    expect(session.offers).toEqual([]);
    await until(() => search.status() === 'complete', 'stream complete');
    expect(search.current().offers.map((o) => o.id)).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `str_1:${n}`)
    );
    const results = t.emitted('search:results').map((e) => e.payload);
    expect(results.map((r) => [r.added, r.status, r.providersPending])).toEqual([
      [0, 'streaming', 3],
      [3, 'streaming', 1],
      [5, 'streaming', 1],
    ]);
    expect(types(t, 'search:complete')).toHaveLength(1);
    // tags and facets were recomputed over the merged set
    expect(search.current().offers.filter((o) => o.tags.includes('cheapest'))).toHaveLength(1);
    expect(search.facets().airlines.length).toBeGreaterThan(2);
  });

  it('a failing or vanished stream ends the search accordingly', async () => {
    const failing = msw.get(`${BASE}/v1/flights/search/:id/stream`, () =>
      sse([
        [
          'error',
          {
            type: `${BASE}/problems/internal-error`,
            title: 'x',
            status: 500,
            code: 'INTERNAL_ERROR',
          },
        ],
      ])
    );
    const broken = setup({
      mock: { pending: 2 },
      extra: [failing],
      config: { search: { mode: 'stream' } },
    });
    await broken.search.create(OW);
    await until(() => broken.search.status() === 'error', 'stream error');
    expect(broken.t.store.getState().search.error).toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
    });
    expect(types(broken.t, 'search:error')).toHaveLength(1);
    expect(broken.search.current().offers).toHaveLength(7);

    const gone = setup({
      mock: { pending: 2, scenario: { poll: 'expired' } },
      config: { search: { mode: 'stream' } },
    });
    await gone.search.create(OW);
    await until(() => gone.search.status() === 'expired', 'stream expired');
    expect(types(gone.t, 'search:expired')).toHaveLength(1);
    expect(types(gone.t, 'search:error')).toHaveLength(0);
  });

  it('a failing re-query of a server-filtered session keeps the results', async () => {
    const { t, search, db } = setup({ mock: { serverFiltered: true } });
    await search.create(COMBINED);
    const failing = msw.get(`${BASE}/v1/flights/search/:id`, () =>
      HttpResponse.json(
        {
          type: `${BASE}/problems/internal-error`,
          title: 'x',
          status: 500,
          code: 'INTERNAL_ERROR',
        },
        { status: 500, headers: { 'Content-Type': 'application/problem+json' } }
      )
    );
    server.use(failing);
    search.setFilters({ stops: [0] });
    await advance(t, 250);
    expect(search.status()).toBe('complete');
    expect(search.current().offers).toHaveLength(8);
    expect(t.emitted('search:error')[0].payload).toMatchObject({
      recoverable: true,
      sessionId: 'srch_1',
    });
    expect(t.store.getState().search.error).toBeNull();

    // … while a session that is gone expires
    server.resetHandlers();
    server.use(...createHandlers({ db, now: () => Date.now(), pending: 0, serverFiltered: true }));
    db.collection('search.sessions').clear();
    search.setFilters({ stops: [1] });
    await advance(t, 250);
    expect(search.status()).toBe('expired');
  });

  it('page marks the search expired when the session is gone', async () => {
    const { search, db } = setup({ mock: { pageSize: 5 } });
    await search.create(COMBINED);
    db.collection('search.sessions').clear();
    expect(await rejection(search.page())).toBeInstanceOf(SearchExpiredError);
    expect(search.status()).toBe('expired');
    expect(search.current().offers).toHaveLength(5);
  });

  it('forwards the request options to http', async () => {
    const { search, calls } = setup({ mock: { pending: 1 } });
    await search.create(OW, { autoPoll: false }, { headers: { 'X-Trace': 'create' } });
    expect(calls[0].headers['x-trace']).toBe('create');
    await search.poll(undefined, { headers: { 'X-Trace': 'poll' } });
    expect(calls[1].headers['x-trace']).toBe('poll');
    await search.flexibleDates(
      OW,
      { days: 1 },
      { headers: { 'X-Trace': 'grid' }, query: { market: 'IN' } }
    );
    expect(calls[2].headers['x-trace']).toBe('grid');
    expect(calls[2].query).toMatchObject({ market: 'IN', origin: 'DEL', days: '1' });
    const aborted = await rejection(
      search.explore({ origin: 'DEL' }, { signal: AbortSignal.abort() })
    );
    expect(aborted).toBeInstanceOf(AbortError);
    expect(calls).toHaveLength(3);
    // an auxiliary request never disturbs the search
    expect(search.status()).toBe('complete');
  });

  it('works through the MSW server with the real fetch and real timers', async () => {
    vi.useRealTimers();
    server.use(...createHandlers({ pending: 1, split: 'unsupported' }));
    const t = createTestContext({
      config: { search: { mode: 'poll', pollIntervalMs: 20, maxPollMs: 5000 } },
    });
    const search = createSearchModule(t.ctx);
    cleanup.push({ destroy: () => (search.destroy(), t.destroy()) });
    // the clock is real here: search a month ahead of today
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const session = await search.create({
      ...RT,
      slices: [
        { ...RT.slices[0], date: day(30) },
        { ...RT.slices[1], date: day(37) },
      ],
    });
    expect(session.meta.sessionMode).toBe('fanout');
    expect(session.sliceOffers.map((l) => l.length)).toEqual([7, 7]);
    await until(() => search.status() === 'complete', 'polling complete');
    expect(types(t, 'search:complete')).toHaveLength(1);

    const streamed = createTestContext({ config: { search: { mode: 'stream' } } });
    const other = createSearchModule(streamed.ctx);
    cleanup.push({ destroy: () => (other.destroy(), streamed.destroy()) });
    await other.create({ ...OW, slices: session.params.slices.slice(0, 1) });
    await until(() => other.status() === 'complete', 'stream complete');
    expect(types(streamed, 'search:results').length).toBeGreaterThanOrEqual(2);
  });

  it('survives unusable limits and a corrupt stored history', () => {
    const t = createTestContext({ fetch: recorder().fetch });
    t.storage.set('state:search', { v: 1, d: { history: [null, 'x', { slices: 'nope' }, RT] } });
    const search = createSearchModule(t.ctx);
    cleanup.push({ destroy: () => (search.destroy(), t.destroy()) });
    expect(search.history.list()).toEqual([{ slices: 'nope' }, RT]);
    // the first entry has no usable slice: the form falls back to the defaults
    expect(search.defaults().slices).toEqual([{ origin: '', destination: '', date: '2027-06-08' }]);

    t.store.set('bootstrap', { limits: { infantMax: 14, childMax: 12 } });
    expect(search.validate(RT)).toEqual({ valid: true, issues: [] });
    expect(search.validate({ ...RT, passengers: { adults: 0 } }).valid).toBe(false);
  });
});

// ── ordering, late answers, dates ────────────────────────────────────────────────────────────────

describe('ordering and late answers', () => {
  /** A promise with its resolver: holds a mock answer back until the test releases it. */
  function gate() {
    let open;
    const promise = new Promise((resolve) => {
      open = resolve;
    });
    return { promise, open };
  }

  /** A 500 problem document. */
  const boom = () =>
    HttpResponse.json(
      { type: `${BASE}/problems/internal-error`, title: 'x', status: 500, code: 'INTERNAL_ERROR' },
      { status: 500, headers: { 'Content-Type': 'application/problem+json' } }
    );

  it('a search still expanding its alliances never takes the slice from a newer one', async () => {
    const held = gate();
    const places = {
      alliances: vi.fn(async () => {
        await held.promise;
        return [{ code: 'ST', name: 'Star Alliance', airlines: ['AI', 'LH'] }];
      }),
    };
    const { t, search, calls } = setup({ modules: { places } });
    const older = search.create({ ...RT, alliances: ['Star Alliance'] });
    await pause(5);
    expect(calls).toHaveLength(0); // still waiting for the alliance table
    const newer = await search.create(OW);
    held.open();
    const err = await rejection(older);
    expect(err).toBeInstanceOf(AbortError);
    expect(err.reason).toBe('superseded');
    expect(calls.map((c) => c.method)).toEqual(['POST']);
    expect(search.current().id).toBe(newer.id);
    expect(search.params()).toEqual(OW);
    expect(types(t, 'search:start')).toHaveLength(1);
    expect(search.history.list()).toEqual([OW]);
  });

  it('cancel and destroy reach a search that is still preparing its request', async () => {
    const never = gate();
    const places = { alliances: vi.fn(() => never.promise) };
    const first = setup({ modules: { places } });
    const cancelled = first.search.create({ ...OW, alliances: ['Star Alliance'] });
    await pause(5);
    first.search.cancel();
    const err = await rejection(cancelled);
    expect(err).toBeInstanceOf(AbortError);
    expect(err.reason).toBe('cancelled');
    expect(first.calls).toHaveLength(0);
    expect(types(first.t, 'search:*')).toEqual([]);
    expect(first.search.status()).toBe('idle');

    const second = setup({ modules: { places } });
    const destroyed = second.search.create({ ...OW, alliances: ['Star Alliance'] });
    await pause(5);
    second.search.destroy();
    expect((await rejection(destroyed)).reason).toBe('destroyed');
    expect(second.calls).toHaveLength(0);
    expect(second.search.status()).toBe('idle');
  });

  it('starts nothing once the module is destroyed', async () => {
    const { t, search, calls } = setup();
    await search.create(OW);
    search.destroy();
    const events = t.emitted('*').length;
    for (const call of [() => search.create(RT), () => search.refresh(), () => search.get('x')]) {
      const err = await rejection(call());
      expect(err).toBeInstanceOf(AbortError);
      expect(err.reason).toBe('destroyed');
    }
    expect(calls).toHaveLength(1);
    expect(t.emitted('*')).toHaveLength(events);
    expect(search.status()).toBe('complete'); // never left in a loading state
  });

  it('only the latest filtered re-query replaces the lists, whatever order the answers take', async () => {
    const held = gate();
    let n = 0;
    let late = false;
    const slowFirst = msw.get(`${BASE}/v1/flights/search/:id`, async () => {
      n += 1;
      if (n === 1) {
        await held.promise;
        late = true;
      }
      return undefined; // answered by the mock backend
    });
    const { t, search, count } = setup({ mock: { serverFiltered: true }, extra: [slowFirst] });
    await search.create(COMBINED);

    search.setFilters({ stops: [0] });
    await vi.advanceTimersByTimeAsync(250);
    await until(() => count('GET', SESSION_RE) === 1, 'first re-query sent');
    search.setFilters({ stops: [1] });
    await vi.advanceTimersByTimeAsync(250);
    await until(() => count('GET', SESSION_RE) === 2, 'second re-query sent');
    await until(() => types(t, 'search:results').length === 2, 'second re-query applied');
    const latest = t.store.getState().search.offers.allIds;
    expect(latest).toHaveLength(1);

    held.open(); // the first answer arrives last
    await until(() => late, 'first answer released');
    await pause(10);
    expect(t.store.getState().search.offers.allIds).toEqual(latest);
    expect(types(t, 'search:results')).toHaveLength(2);
    expect(types(t, 'search:error')).toHaveLength(0);
    expect(t.http.inflight()).toBe(0);
  });

  it('an answer for filters the user has already changed again is not applied', async () => {
    const held = gate();
    let n = 0;
    let late = false;
    const slowFirst = msw.get(`${BASE}/v1/flights/search/:id`, async () => {
      n += 1;
      if (n === 1) {
        await held.promise;
        late = true;
      }
      return undefined;
    });
    const { t, search, count } = setup({ mock: { serverFiltered: true }, extra: [slowFirst] });
    await search.create(COMBINED);
    search.setFilters({ stops: [0] });
    await vi.advanceTimersByTimeAsync(250);
    await until(() => count('GET', SESSION_RE) === 1, 're-query sent');
    search.setFilters({ stops: [1] }); // the debounce of the next re-query is running
    held.open();
    await until(() => late, 'first answer released');
    await settle(t);
    expect(types(t, 'search:results')).toHaveLength(1);
    expect(t.store.getState().search.offers.allIds).toHaveLength(8);
    await advance(t, 250);
    expect(t.store.getState().search.offers.allIds).toHaveLength(1);
  });

  it('polls and pages of a server-filtered session ask under the filters on screen', async () => {
    const { t, search, calls } = setup({ mock: { serverFiltered: true, pending: 2 } });
    await search.create(COMBINED);
    search.setFilters({ stops: [1] });
    await advance(t, 250); // the re-query
    expect(t.store.getState().search.offers.allIds).toHaveLength(1);
    await advance(t, 1500); // a poll: providers are still answering
    const poll = calls[calls.length - 1];
    expect(poll.path).toBe('/v1/flights/search/srch_1');
    expect(JSON.parse(poll.query.filters)).toEqual({ stops: [1] });
    // … so the offers the filter excludes do not come back with the next batch
    expect(t.store.getState().search.offers.allIds).toHaveLength(1);
    expect(search.status()).toBe('complete');

    const paged = setup({ mock: { serverFiltered: true, pageSize: 3 } });
    await paged.search.create(COMBINED);
    paged.search.setFilters({ stops: [0] });
    await advance(paged.t, 250);
    const page = await paged.search.page();
    const query = paged.calls[paged.calls.length - 1].query;
    expect(query.cursor).toBe('3');
    expect(JSON.parse(query.filters)).toEqual({ stops: [0] });
    expect(page).toHaveLength(3);
    expect(page.every((o) => o.slices.every((slice) => slice.stops === 0))).toBe(true);

    // a session filtered locally sends nothing of the kind
    const local = setup({ mock: { pending: 1 } });
    await local.search.create(COMBINED);
    local.search.setFilters({ stops: [0] });
    await advance(local.t, 1500);
    expect(local.calls[local.calls.length - 1].query).toEqual({});
  });

  it('a batch that lands after the expiry does not revive the session', async () => {
    const expiresAt = new Date(NOW + 4000).toISOString();
    let deadline = expiresAt;
    const late = msw.get(`${BASE}/v1/flights/search/:id`, () =>
      HttpResponse.json(
        facade('srch_1', (e) => {
          e.data = e.data.filter((o) => !o.oneWay);
          delete e.meta.oneWayCombinations;
          e.meta.expiresAt = deadline;
        })
      )
    );
    const { t, search } = setup({ mock: { pending: 5, ttlMs: 4000 }, extra: [late] });
    await search.create(COMBINED, { autoPoll: false });
    await vi.advanceTimersByTimeAsync(4000);
    expect(search.status()).toBe('expired');

    // the backend still answers the session (its clock, a cache): same deadline, still expired
    const polled = await search.poll();
    expect(polled.status).toBe('expired');
    expect(search.expiry().remainingMs).toBe(0);
    expect(types(t, 'search:complete')).toHaveLength(0);
    expect(types(t, 'search:expired')).toHaveLength(1);

    // … until it moves the deadline: the session lives again and its timers are back
    deadline = new Date(Date.now() + 10000).toISOString();
    expect((await search.poll()).status).toBe('complete');
    expect(search.expiry().remainingMs).toBe(10000);
    await vi.advanceTimersByTimeAsync(10000);
    expect(search.status()).toBe('expired');
    expect(types(t, 'search:expired')).toHaveLength(2);
  });

  it('announces a vanished session once, however many requests find it gone', async () => {
    const { t, search, db } = setup({ mock: { pending: 3, pageSize: 5 } });
    await search.create(COMBINED, { autoPoll: false });
    db.collection('search.sessions').clear();
    expect(await rejection(search.poll())).toBeInstanceOf(SearchExpiredError);
    expect(await rejection(search.poll())).toBeInstanceOf(SearchExpiredError);
    expect(await rejection(search.page())).toBeInstanceOf(SearchExpiredError);
    expect(types(t, 'search:expired')).toHaveLength(1);
    expect(search.status()).toBe('expired');
  });

  it('a deadline beyond the reach of one timer is never announced early', async () => {
    const days = (n) => n * 24 * 60 * 60 * 1000;
    const far = msw.post(`${BASE}${SEARCH_PATH}`, () =>
      HttpResponse.json(
        facade('far_1', (e) => {
          e.meta.expiresAt = new Date(NOW + days(40)).toISOString();
        })
      )
    );
    const { t, search } = setup({ extra: [far] });
    await search.create(COMBINED);
    await vi.advanceTimersByTimeAsync(days(25)); // past 2^31 − 1 ms
    expect(search.status()).toBe('complete');
    expect(types(t, 'search:expiring')).toHaveLength(0);
    expect(types(t, 'search:expired')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(days(15) - 60000);
    expect(types(t, 'search:expiring')).toHaveLength(1);
    expect(types(t, 'search:expired')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(search.status()).toBe('expired');
  });

  it('reads a session deadline as an instant, never in the zone of this device', async () => {
    let stamp = '2027-06-01T14:40:00+05:30'; // 09:10Z, ten minutes from now
    const stamped = msw.post(`${BASE}${SEARCH_PATH}`, () =>
      HttpResponse.json(
        facade('exp_1', (e) => {
          e.meta.expiresAt = stamp;
        })
      )
    );
    const { search } = setup({ extra: [stamped] });
    await search.create(COMBINED);
    expect(search.expiry()).toEqual({ expiresAt: stamp, remainingMs: 600000 });

    // without an offset the stamp names no instant: the SDK's own lifetime applies instead
    stamp = '2027-06-01T09:05:00';
    const session = await search.create(COMBINED);
    expect(session.meta.expiresAt).toBe(new Date(NOW + TTL_MS).toISOString());
    expect(search.expiry().remainingMs).toBe(TTL_MS);
    expect(session.offers[0].expiresAt).toBe(session.meta.expiresAt);
  });

  it('results left on screen by a failed refresh still expire', async () => {
    const { t, search } = setup();
    await search.create(COMBINED);
    server.use(msw.post(`${BASE}${SEARCH_PATH}`, boom));
    const err = await rejection(search.refresh());
    expect(err).toBeInstanceOf(ApiError);
    expect(search.status()).toBe('error');
    expect(search.current().id).toBe('srch_1');
    expect(search.visibleOffers()).toHaveLength(8);

    await vi.advanceTimersByTimeAsync(TTL_MS - 60000);
    expect(types(t, 'search:expiring')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(search.status()).toBe('expired');
    expect(t.emitted('search:expired')[0].payload.sessionId).toBe('srch_1');
    expect(t.store.getState().search.error).toBe(err);
  });

  it('a failed reload of the current session keeps its expiry too', async () => {
    const { t, search } = setup();
    await search.create(COMBINED);
    server.use(msw.get(`${BASE}/v1/flights/search/:id`, boom));
    expect(await rejection(search.get('srch_1'))).toBeInstanceOf(ApiError);
    expect(search.status()).toBe('error');
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(search.status()).toBe('expired');
    expect(types(t, 'search:expired')).toHaveLength(1);
  });

  it('names the slice whose per-slice search failed instead of showing an empty list', async () => {
    const flaky = msw.post(`${BASE}${SEARCH_PATH}`, async ({ request }) => {
      const body = await request.clone().json();
      const one = body.originDestinations.length === 1;
      return one && body.originDestinations[0].originLocationCode === 'BOM' ? boom() : undefined;
    });
    const { t, search } = setup({ mock: { split: 'unsupported' }, extra: [flaky] });
    const session = await search.create(RT);
    expect(session.sliceOffers.map((l) => l.length)).toEqual([7, 0]);
    expect(session.meta.warnings).toEqual([
      expect.objectContaining({
        code: 'SLICE_SEARCH_FAILED',
        detail: expect.any(String),
        source: { parameter: 'slices[1]' },
      }),
    ]);
    // the warning survives a reload of the session
    const again = await search.get('srch_1');
    expect(again.meta.warnings).toHaveLength(1);
    expect(t.store.getState().search.meta.warnings[0].code).toBe('SLICE_SEARCH_FAILED');
  });

  it('does not keep the caller’s filter values wired into the store', async () => {
    const { t, search } = setup();
    await search.create(COMBINED);
    const stops = [0];
    const price = { max: 40000 };
    search.setFilters({ stops, price });
    stops.push(1);
    price.max = 1;
    const { filters } = t.store.getState().search;
    expect(filters.stops).toEqual([0]);
    expect(filters.price).toEqual({ max: 40000 });
    expect(stops).toEqual([0, 1]); // and the input is never frozen or changed
  });

  it('judges a departure date by the last zone on earth, not by this device', async () => {
    const { search } = setup();
    const on = (date) => ({ ...OW, slices: [{ ...OW.slices[0], date }] });
    // 2027-06-01T09:00Z: it is still 31 May in UTC−12, so a flight "today" there can be searched
    expect(search.validate(on('2027-05-31'))).toEqual({ valid: true, issues: [] });
    const past = search.validate(on('2027-05-30'));
    expect(past.issues.map((i) => `${i.path}:${i.code}`)).toEqual(['slices[0].date:past']);
    // the other issues of such a search are still reported, the builder's included
    const mixed = search.validate({
      ...on('2027-05-31'),
      corporateCodes: ['TOOLONG1'],
      fareTypes: ['corporate'],
    });
    expect(mixed.valid).toBe(false);
    expect(mixed.issues.some((i) => i.code === 'past')).toBe(false);
    expect((await search.create(on('2027-05-31'))).status).toBe('complete');
  });

  it('refuses dates that are no calendar day before any request', async () => {
    const { t, search, calls } = setup();
    const bad = await rejection(search.priceGraph(OW, { from: '2027-02-30', to: '2027-03-02' }));
    expect(bad).toBeInstanceOf(ValidationError);
    expect(bad.issues[0]).toMatchObject({ path: 'from', code: 'date' });
    expect(
      await rejection(
        search.explore({ origin: 'DEL', dates: { from: '2027-11-01', to: '2027-11-31' } })
      )
    ).toBeInstanceOf(ValidationError);
    expect(
      await rejection(
        search.flexibleDates({ ...OW, slices: [{ ...OW.slices[0], date: '2027-13-01' }] })
      )
    ).toBeInstanceOf(ValidationError);
    expect(calls).toHaveLength(0);

    // a stored search with such a date seeds the form instead of breaking it
    t.store.set('search', {
      history: [{ ...OW, slices: [{ origin: 'DEL', destination: 'BOM', date: '2027-02-30' }] }],
    });
    expect(search.defaults().slices).toEqual([
      { origin: 'DEL', destination: 'BOM', date: '2027-06-08' },
    ]);
  });

  it('flexibleDates refuses a nearby radius as it refuses includeNearby (C-13)', async () => {
    const { search, calls } = setup();
    const err = await rejection(search.flexibleDates({ ...OW, nearbyRadiusKm: 150 }, { days: 1 }));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0]).toMatchObject({ path: 'nearbyRadiusKm', code: 'incompatible' });
    expect(calls).toHaveLength(0);
    // a radius switched off by includeNearby: false is no nearby search
    const grid = await search.flexibleDates(
      { ...OW, nearbyRadiusKm: 150, includeNearby: false },
      { days: 1 }
    );
    expect(grid.rows).toHaveLength(3);
  });

  it('asks nothing about a session the backend never opened', async () => {
    const plain = msw.post(`${BASE}${SEARCH_PATH}`, () => {
      const envelope = JSON.parse(JSON.stringify(roundtrip));
      envelope.meta = { count: envelope.data.length };
      return HttpResponse.json(envelope);
    });
    const { t, search, calls } = setup({ extra: [plain] });
    const session = await search.create(COMBINED);
    expect(session.id).toMatch(/^local-/);
    const err = await rejection(search.nearbyAlternatives());
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0].code).toBe('no_session');
    expect(calls).toHaveLength(1);

    // insights falls back to the route of the search
    const insight = await search.insights();
    expect(calls[1].query).toMatchObject({ origin: 'DEL', destination: 'BOM' });
    expect(calls[1].query.sessionId).toBeUndefined();
    expect(t.store.getState().search.insights).toEqual(insight);
  });
});

// ── access gating ────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  const access = {
    default: 'open',
    rules: { 'search.create': 'auth', 'search.flexibleDates': 'guest', 'search.history.*': 'auth' },
  };

  it("rejects an anonymous caller of an 'auth' function before any network call", async () => {
    const { t, search, calls } = setup({ config: { access } });
    const err = await rejection(search.create(RT));
    expect(err).toBeInstanceOf(AuthError);
    expect(err.reason).toBe('unauthenticated');
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(['search.create']);
    expect(await rejection(search.history.list())).toBeInstanceOf(AuthError);
    expect(calls).toHaveLength(0);
    expect(search.status()).toBe('idle');
    // other functions stay open
    expect(search.validate(RT).valid).toBe(true);

    t.authenticateAs();
    const session = await search.create(RT);
    expect(session.status).toBe('complete');
    expect(search.history.list()).toEqual([RT]);
  });

  it("creates a guest session for a 'guest' function", async () => {
    const guest = msw.post(`${BASE}/v1/sessions/guest`, () => HttpResponse.json(TEST_GUEST));
    const { t, search, calls } = setup({ config: { access }, extra: [guest] });
    expect(t.auth.isGuest()).toBe(false);
    const grid = await search.flexibleDates(OW, { days: 1 });
    expect(grid.rows).toHaveLength(3);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /v1/sessions/guest',
      'GET /v1/flights/prices/grid',
    ]);
    expect(t.auth.isGuest()).toBe(true);
    expect(types(t, 'auth:guest')).toHaveLength(1);
    await search.flexibleDates(OW, { days: 1 });
    expect(calls.filter((c) => c.path === '/v1/sessions/guest')).toHaveLength(1);
  });

  it("keeps the synchronous functions synchronous under a 'search.*' rule", async () => {
    const gated = (level) => ({ access: { default: 'open', rules: { 'search.*': level } } });
    const { t, search, calls } = setup({ config: gated('auth') });
    expect(search.current()).toBeNull();
    expect(search.status()).toBe('idle');
    expect(search.params()).toBeNull();
    expect(search.expiry()).toBeNull();
    expect(search.visibleOffers()).toEqual([]);
    expect(search.summary()).toEqual({ count: 0 });
    expect(search.validate(RT)).toEqual({ valid: true, issues: [] });
    expect(search.normalize(OW)).toEqual(OW);
    expect(typeof search.toUrl(OW)).toBe('string');
    expect(search.history.list()).toEqual([]);
    expect(search.compare.list()).toEqual([]);
    // setters return nothing — never a promise nobody awaits — and still throw synchronously
    expect(search.setSort({ key: 'price' })).toBeUndefined();
    expect(search.setFilters({ stops: [0] })).toBeUndefined();
    expect(search.history.clear()).toBeUndefined();
    expect(() => search.setSort({ key: 'nope' })).toThrow(ValidationError);
    // a running search can always be released
    expect(search.stop()).toBeUndefined();
    expect(search.cancel()).toBeUndefined();
    expect(t.store.getState().search.sort).toEqual({ key: 'price', dir: 'asc' });
    expect(types(t, 'auth:required')).toHaveLength(0);

    // everything that reaches the network stays gated
    for (const call of [
      () => search.create(RT),
      () => search.get('srch_1'),
      () => search.explore({ origin: 'DEL' }),
      () => search.insights(OW),
    ]) {
      expect(await rejection(call())).toBeInstanceOf(AuthError);
    }
    expect(calls).toHaveLength(0);

    // 'guest' never turns a read into a promise or opens a session for it
    const guest = setup({ config: gated('guest') });
    expect(guest.search.current()).toBeNull();
    expect(guest.search.status()).toBe('idle');
    expect(guest.calls).toHaveLength(0);
  });

  it('a function that re-enters another one keeps that one’s access level', async () => {
    const { t, search, calls, db } = setup({
      config: { access: { default: 'open', rules: { 'search.create': 'auth' } } },
      authenticated: true,
    });
    await search.create(RT);
    t.auth.clearTokens(); // signed out with the results still on screen

    const refused = await rejection(search.refresh());
    expect(refused).toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(['search.create']);
    expect(search.status()).toBe('complete');

    // the session is gone and may not be searched again here: it expires instead
    db.collection('search.sessions').clear();
    const gone = await rejection(search.get('srch_1'));
    expect(gone).toBeInstanceOf(SearchExpiredError);
    expect(search.status()).toBe('expired');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);

    // poll of another session is a get
    const other = setup({
      config: { access: { default: 'open', rules: { 'search.get': 'auth' } } },
    });
    await other.search.create(OW);
    expect(await rejection(other.search.poll('srch_other'))).toBeInstanceOf(AuthError);
    expect(other.calls).toHaveLength(1);
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('destroy', () => {
  it('leaves no timer, poller, stream or listener behind', async () => {
    const { t, search, calls } = setup({
      mock: { pending: 5, serverFiltered: true },
      modules: { offers: offersStub() },
    });
    await search.create(COMBINED);
    search.setFilters({ stops: [0] }); // arms the debounced re-query
    await settle(t);
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(4); // poll + deadline, expiry ×2, re-query

    search.destroy();
    const requests = calls.length;
    const events = t.emitted('*').length;
    const visible = t.store.getState().search.visibleIds;
    t.store.registerSlice('offers', { initial: { selection: { offerId: null, bySlice: {} } } });
    t.store.set('offers', { selection: { offerId: null, bySlice: { 0: 'x' } } });
    await pause(5);
    await advance(t, TTL_MS + 60000);
    expect(calls).toHaveLength(requests);
    expect(t.emitted('search:*')).toHaveLength(
      t
        .emitted('*')
        .slice(0, events)
        .filter((e) => e.type.startsWith('search:')).length
    );
    expect(t.store.getState().search.visibleIds).toBe(visible);
    expect(t.http.inflight()).toBe(0);
    search.destroy(); // idempotent

    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a search in flight and closes an open stream', async () => {
    const { t, search } = setup({ mock: { pending: 3 }, config: { search: { mode: 'stream' } } });
    const pending = search.create(RT);
    search.destroy();
    expect(await rejection(pending)).toBeInstanceOf(AbortError);
    expect(types(t, 'search:*')).toEqual(['search:start']);
    await settle(t);
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });
});
