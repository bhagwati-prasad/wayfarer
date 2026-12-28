// Tests for src/modules/ancillaries.js (docs/api/06-itinerary.md §3): the module driven against the
// in-memory backend of src/mock/handlers/ancillaries.js through the MSW server of test/setup.js, with
// a real test context (test/helpers/ctx.js) and a stubbed itinerary module. Contexts are destroyed
// after every test so no timer, listener or request leaks. Besides the documented behaviour it pins
// the races the module has to survive: answers that arrive after the cart was replaced, cleared or
// changed, a seat map that is older than the selection, a change that fails half way. It must not
// reach a real backend, depend on the wall clock or on the order of other test files.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { http as msw, HttpResponse, getResponse } from 'msw';
import { server } from '../setup.js';
import { createAncillariesModule } from '../../src/modules/ancillaries.js';
import { createHandlers } from '../../src/mock/handlers/ancillaries.js';
import { createMockDb } from '../../src/mock/db.js';
import { createTestContext, TEST_GUEST, TEST_TOKENS } from '../helpers/ctx.js';
import itineraryFixture from '../../src/mock/fixtures/ancillaries/itinerary.json';
import catalogFixture from '../../src/mock/fixtures/ancillaries/catalog.json';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  ItineraryExpiredError,
  NetworkError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../src/errors/index.js';

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

const BASE = 'https://api.ota.com';
const ITN = '/v1/itineraries/itn_demo';
const BKG = '/v1/bookings/bkg_1';
const FAKE_TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'];
const realSetTimeout = globalThis.setTimeout;
const INR = (amount) => ({ amount, currency: 'INR' });
const INITIAL = {
  context: null,
  catalog: null,
  seatMapsBySegment: {},
  selected: [],
  insurance: {
    quotes: null,
    decision: 'pending',
    quoteId: null,
    passengerIds: null,
    required: false,
  },
  protections: [],
  total: null,
};

/** @type {Array<{ destroy: () => void }>} */
const cleanup = [];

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

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Real-time pause (fake timers never touch it). */
const pause = (ms = 1) => new Promise((r) => realSetTimeout(r, ms));

/**
 * `fetch` that resolves a request against the handlers registered on the MSW server, in process
 * (no socket, so the fake clock only ever holds SDK timers).
 */
async function localFetch(input, init) {
  const request = new Request(input, init);
  const response = await getResponse(server.listHandlers(), request);
  if (!response)
    throw new TypeError(`fetch failed: no handler for ${request.method} ${request.url}`);
  return response;
}

/** The error a promise rejects with (fails when it resolves). */
async function fails(promise) {
  let value;
  try {
    value = await promise;
  } catch (e) {
    return e;
  }
  throw new Error(`expected a rejection, got ${JSON.stringify(value)}`);
}

/** A `ValidationError` carrying an issue `{ path, code }`. */
function expectIssue(error, path, code) {
  expect(error).toBeInstanceOf(ValidationError);
  expect(error.code).toBe('VALIDATION_FAILED');
  expect(error.issues).toContainEqual(expect.objectContaining({ path, code }));
  for (const issue of error.issues) expect(typeof issue.message).toBe('string');
}

function selection(id, type, fields = {}) {
  return { id, serviceId: type, type, quantity: 1, price: INR('0.00'), ...fields };
}

/**
 * A context with the mock backend, a stubbed itinerary module (and its slice), the module under
 * test, and a log of every request that reached the backend. Requests are resolved in process
 * against the server's handlers (`localFetch`) unless `real: true` asks for `fetch` and the MSW
 * server itself: MSW 3 intercepts at the socket level, and a long run of requests on one kept-alive
 * socket trips Node's listener-leak warning.
 */
function setup(options = {}) {
  const {
    handlers: handlerOptions = {},
    itinerary = clone(itineraryFixture),
    slice = true,
    extra = [],
    modules = {},
    stub = true,
    real = false,
    ...contextOptions
  } = options;
  const db = createMockDb();
  /** @type {Array<{ method: string, path: string, body: any, headers: Record<string, string> }>} */
  const log = [];
  server.use(
    msw.all(`${BASE}/*`, async ({ request }) => {
      const text = await request.clone().text();
      log.push({
        method: request.method,
        path: request.url.slice(BASE.length),
        body: text ? JSON.parse(text) : undefined,
        headers: Object.fromEntries(request.headers),
      });
    }),
    ...extra,
    ...createHandlers({ db, ...handlerOptions })
  );
  const holder = { itinerary };
  const t = createTestContext({
    guest: true,
    ...(real ? {} : { fetch: localFetch }),
    ...contextOptions,
    modules: {
      ...(stub
        ? {
            itinerary: {
              current: () =>
                t.store.hasSlice('itinerary') ? t.store.get('itinerary.current') : holder.itinerary,
            },
          }
        : {}),
      ...modules,
    },
  });
  if (slice) {
    t.store.registerSlice('itinerary', {
      initial: { current: itinerary, status: itinerary ? 'active' : 'idle', error: null },
    });
  }
  const ancillaries = createAncillariesModule(t.ctx);
  t.register('ancillaries', ancillaries);
  cleanup.push(t);
  return {
    t,
    db,
    log,
    holder,
    ancillaries,
    state: () => t.store.get('ancillaries'),
    paths: () => log.map((entry) => `${entry.method} ${entry.path}`),
    setItinerary: (next) => t.store.set('itinerary', { current: next }),
  };
}

/** A promise the test opens by hand: what awaits `held` goes on when `open()` is called. */
function gate() {
  let open;
  const held = new Promise((resolve) => {
    open = resolve;
  });
  return { held, open };
}

/**
 * A handler that lets the backend answer `method path` as usual (it falls through to the mock) but
 * holds the request until `g.open()` — the answer is then computed late and arrives late.
 */
function holdRequest(method, path, g) {
  return msw[method](`${BASE}${path}`, async () => {
    await g.held;
    return undefined;
  });
}

/** An RFC 9457 answer of the backend. */
function problemAnswer(status, code) {
  return HttpResponse.json(
    { type: 'about:blank', title: code, status, code },
    { status, headers: { 'Content-Type': 'application/problem+json' } }
  );
}

/** Wait (in real time) until `count` requests of the context are in flight. */
async function inFlight(t, count = 1) {
  for (let i = 0; i < 500 && t.http.inflight() < count; i += 1) await pause(1);
  expect(t.http.inflight()).toBe(count);
}

function seatIn(map, number) {
  for (const cabin of map.cabins) {
    for (const row of cabin.rows) {
      const seat = row.seats.find((s) => s.number === number);
      if (seat) return seat;
    }
  }
  return undefined;
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

describe('createAncillariesModule', () => {
  it('registers the slice and exposes every documented function plus destroy()', () => {
    const { ancillaries, state, t } = setup();
    expect(state()).toEqual(INITIAL);
    const shape = {
      catalog: 'function',
      selected: 'function',
      total: 'function',
      summary: 'function',
      add: 'function',
      remove: 'function',
      clear: 'function',
      validate: 'function',
      withContext: 'function',
      destroy: 'function',
      seats: ['map', 'select', 'unselect', 'canSelect', 'selection', 'autoAssign'],
      baggage: ['options', 'set', 'selection'],
      meals: ['options', 'set', 'selection'],
      insurance: ['quotes', 'add', 'remove', 'decline', 'decision'],
      protections: ['list', 'add', 'remove', 'selected'],
      extras: ['list', 'add', 'remove'],
      bundles: ['list', 'apply'],
    };
    expect(Object.keys(ancillaries).sort()).toEqual(Object.keys(shape).sort());
    for (const [key, value] of Object.entries(shape)) {
      if (typeof value === 'string') expect(typeof ancillaries[key]).toBe('function');
      else {
        expect(Object.keys(ancillaries[key]).sort()).toEqual([...value].sort());
        for (const name of value) expect(typeof ancillaries[key][name]).toBe('function');
      }
    }
    // nothing is persisted
    expect(t.storage.keys().filter((k) => k.includes('ancillaries'))).toEqual([]);
  });

  it('keeps traveler data out of its slice, its events, its log lines and the storage', async () => {
    const lines = [];
    const { ancillaries, t, state } = setup({
      config: { logger: { level: 'debug', sink: (entry) => lines.push(entry) } },
      extra: [msw.get(`${BASE}${ITN}/seatmaps/seg_2`, () => problemAnswer(500, 'INTERNAL'))],
    });
    await ancillaries.catalog();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'trv_2', seatNumber: '13A' });
    await ancillaries.baggage.set({ passengerId: 'pax_1', sliceId: 'slc_1', serviceId: 'bag_15' });
    await ancillaries.insurance.add('ins_basic', { passengerIds: ['trv_1', 'trv_3'] });
    await ancillaries.protections.add('prot_flex');
    // a refused seat whose map cannot be refreshed: the one line the module logs itself
    await fails(
      ancillaries.seats.select({ segmentId: 'seg_2', passengerId: 'trv_2', seatNumber: '12A' })
    );
    ancillaries.seats.canSelect(
      { number: '12A', available: true, characteristics: ['E'] },
      'pax_3'
    );
    ancillaries.validate();
    await t.store.persist.flush();
    // names and dates of birth of the cart's travelers, which the seat rules read
    const personal = itineraryFixture.travelers.flatMap((p) => [p.firstName, p.lastName, p.dob]);
    const leaks = (value) => personal.filter((text) => JSON.stringify(value).includes(text));
    expect(leaks(state())).toEqual([]);
    // what the module logs itself (the http client's debug trace of bodies is not its doing)
    const mine = lines.filter((entry) => entry.scope !== 'http');
    expect(mine.map((entry) => entry.level)).toEqual(['warn']);
    expect(mine[0].msg).toContain('seat map refresh after a conflict failed');
    expect(leaks(mine)).toEqual([]);
    const events = ['ancillaries', 'seats', 'insurance', 'protections'].flatMap((name) =>
      t.emitted(`${name}:changed`).map((e) => e.payload)
    );
    expect(events).toHaveLength(4);
    expect(leaks(events)).toEqual([]);
    // passengers are named by their slot id only
    expect(t.emitted('insurance:changed')[0].payload.passengerIds).toEqual(['pax_1', 'pax_3']);
    // and nothing of the module reaches a storage
    expect(t.storage.keys().filter((k) => k.includes('ancillaries'))).toEqual([]);
    expect(leaks(t.storage.keys().map((k) => t.storage.get(k)))).toEqual([]);
  });

  it('adds the post-booking endpoint keys without touching the ones that exist', () => {
    const { t } = setup({
      config: { endpoints: { 'ancillaries.addForBooking': '/api/orders/{id}/extras' } },
    });
    expect(t.endpoints.get('ancillaries.addForBooking', { id: 'b' })).toBe('/api/orders/b/extras');
    expect(t.endpoints.all()['ancillaries.addForBooking'].method).toBe('GET');
    const added = {
      'ancillaries.clearForBooking': ['DELETE', '/v1/bookings/b/ancillaries'],
      'ancillaries.removeForBooking': ['DELETE', '/v1/bookings/b/ancillaries/s'],
      'ancillaries.seats.mapForBooking': ['GET', '/v1/bookings/b/seatmaps/g'],
      'ancillaries.seats.selectForBooking': ['POST', '/v1/bookings/b/seats'],
      'ancillaries.seats.unselectForBooking': ['DELETE', '/v1/bookings/b/seats'],
      'ancillaries.seats.autoAssignForBooking': ['POST', '/v1/bookings/b/seats/auto'],
      'ancillaries.insurance.quotesForBooking': ['GET', '/v1/bookings/b/insurance'],
      'ancillaries.insurance.addForBooking': ['POST', '/v1/bookings/b/insurance'],
      'ancillaries.insurance.removeForBooking': ['DELETE', '/v1/bookings/b/insurance'],
      'ancillaries.insurance.declineForBooking': ['POST', '/v1/bookings/b/insurance/decline'],
      'ancillaries.protections.addForBooking': ['POST', '/v1/bookings/b/protections'],
      'ancillaries.protections.removeForBooking': ['DELETE', '/v1/bookings/b/protections'],
    };
    for (const [key, [method, path]] of Object.entries(added)) {
      expect(t.endpoints.all()[key].method).toBe(method);
      expect(t.endpoints.get(key, { id: 'b', selectionId: 's', segmentId: 'g' })).toBe(path);
    }
    expect(t.endpoints.get('ancillaries.catalogForBooking', { id: 'b' })).toBe(
      '/v1/bookings/b/ancillaries'
    );
  });
});

// ── catalog ──────────────────────────────────────────────────────────────────────────────────────

describe('ancillaries.catalog', () => {
  it('loads the catalogue of the current itinerary, caches it and reloads with fresh', async () => {
    const { ancillaries, t, paths, state, log } = setup({ real: true });
    const catalog = await ancillaries.catalog();
    expect(paths()).toEqual([`GET ${ITN}/ancillaries`]);
    expect(log[0].headers['x-guest-token']).toBe(TEST_GUEST.guestToken);
    expect(t.emitted('http:request')[0].payload.tag).toBe('ancillaries');
    expect(catalog.services.map((s) => s.id)).toEqual(catalogFixture.services.map((s) => s.id));
    expect(catalog.seatMapsAvailable).toEqual(['seg_1', 'seg_2', 'seg_3']);
    expect(catalog.protections).toHaveLength(5);
    expect(catalog.bundles.map((b) => b.id)).toEqual(['bdl_value', 'bdl_comfort']);
    expect(catalog.insurance.map((q) => q.id)).toEqual(['ins_basic', 'ins_plus']);
    expect(state().catalog).toBe(catalog);
    expect(state().context).toEqual({ type: 'itinerary', id: 'itn_demo' });
    expect(state().insurance).toEqual({
      quotes: catalog.insurance,
      decision: 'pending',
      quoteId: null,
      passengerIds: null,
      required: false,
    });
    await pause();
    expect(t.emitted('state:change').map((e) => e.payload.action)).toContain('ancillaries/catalog');

    expect(await ancillaries.catalog()).toBe(catalog);
    expect(await ancillaries.catalog({})).toBe(catalog);
    expect(paths()).toHaveLength(1);
    const fresh = await ancillaries.catalog({ fresh: true });
    expect(paths()).toHaveLength(2);
    expect(fresh).toEqual(catalog);
    expect(state().catalog).toBe(fresh);
  });

  it('rejects without an active itinerary, before any request', async () => {
    const { ancillaries, paths, t } = setup({ itinerary: null });
    const error = await fails(ancillaries.catalog());
    expectIssue(error, 'itinerary', 'required');
    expectIssue(await fails(ancillaries.add({ serviceId: 'svc_carbon' })), 'itinerary', 'required');
    expectIssue(await fails(ancillaries.seats.map('seg_1')), 'itinerary', 'required');
    expectIssue(await fails(ancillaries.insurance.decline()), 'itinerary', 'required');
    expect(paths()).toEqual([]);
    expect(t.store.get('ancillaries')).toEqual(INITIAL);
  });

  it('rejects with ItineraryExpiredError for an expired cart, locally and from the backend', async () => {
    const expired = { ...clone(itineraryFixture), status: 'expired' };
    const local = setup({ itinerary: expired });
    const error = await fails(local.ancillaries.catalog());
    expect(error).toBeInstanceOf(ItineraryExpiredError);
    expect(error.itineraryId).toBe('itn_demo');
    expect(local.paths()).toEqual([]);

    server.resetHandlers();
    const remote = setup({ itinerary: { ...clone(itineraryFixture), id: 'itn_expired' } });
    const mapped = await fails(remote.ancillaries.catalog());
    expect(mapped).toBeInstanceOf(ItineraryExpiredError);
    expect(mapped).toMatchObject({ code: 'ITINERARY_EXPIRED', status: 410 });
    expect(mapped.itineraryId).toBe('itn_expired');
    expect(mapped.problem.type).toBe('https://api.ota.com/problems/itinerary-expired');
    expect(remote.paths()).toEqual(['GET /v1/itineraries/itn_expired/ancillaries']);
    expect(remote.state().catalog).toBeNull();
  });

  it('reads a booked or abandoned cart but refuses to change it, before any request', async () => {
    for (const status of ['booked', 'abandoned']) {
      server.resetHandlers();
      const { ancillaries, t, paths, state } = setup({
        itinerary: { ...clone(itineraryFixture), status },
      });
      const changes = [
        () => ancillaries.add({ serviceId: 'svc_carbon' }),
        () => ancillaries.remove('sel_1'),
        () => ancillaries.clear(),
        () =>
          ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' }),
        () => ancillaries.seats.unselect({ segmentId: 'seg_1', passengerId: 'pax_2' }),
        () => ancillaries.seats.autoAssign(),
        () => ancillaries.baggage.set({ passengerId: 'pax_1', sliceId: 'slc_1', serviceId: null }),
        () => ancillaries.meals.set({ passengerId: 'pax_1', segmentId: 'seg_1', serviceId: null }),
        () => ancillaries.insurance.add('ins_basic'),
        () => ancillaries.insurance.remove(),
        () => ancillaries.insurance.decline(),
        () => ancillaries.protections.add('prot_flex'),
        () => ancillaries.protections.remove('prot_flex'),
        () => ancillaries.extras.add('svc_carbon'),
        () => ancillaries.bundles.apply('bdl_value'),
      ];
      for (const change of changes) {
        const error = await fails(change());
        expectIssue(error, 'itinerary', 'not_active');
        expect(error.issues[0].params).toEqual({ status });
      }
      expect(paths()).toEqual([]);
      expect(state()).toEqual(INITIAL);
      // what the cart offered can still be read (a confirmation page shows it)
      expect((await ancillaries.catalog()).services.length).toBeGreaterThan(0);
      expect((await ancillaries.seats.map('seg_1')).segmentId).toBe('seg_1');
      expect(await ancillaries.insurance.quotes()).toHaveLength(2);
      // after purchase the same functions work on the booking
      const bound = ancillaries.withContext({ bookingId: 'bkg_1' });
      expect((await bound.add({ serviceId: 'svc_carbon' })).ancillaries).toHaveLength(1);
      expect(t.emitted('ancillaries:changed')).toHaveLength(1);
    }
  });

  it('maps a backend 404 to NotFoundError and keeps the request id', async () => {
    const { ancillaries } = setup({ itinerary: { ...clone(itineraryFixture), id: 'itn_missing' } });
    const error = await fails(ancillaries.catalog());
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(error.requestId).toBe(error.problem.requestId);
  });

  it('reads the catalogue of a booking with context: { bookingId }', async () => {
    const { ancillaries, paths, state } = setup();
    const catalog = await ancillaries.catalog({ context: { bookingId: 'bkg_1' } });
    expect(paths()).toEqual([`GET ${BKG}/ancillaries`]);
    expect(state().context).toEqual({ type: 'booking', id: 'bkg_1' });
    expect(state().catalog).toBe(catalog);
    // an empty context is the current itinerary
    await ancillaries.catalog({ context: {} });
    expect(paths()[1]).toBe(`GET ${ITN}/ancillaries`);
    expect(state().context).toEqual({ type: 'itinerary', id: 'itn_demo' });
  });

  it('validates its options', async () => {
    const { ancillaries, paths } = setup();
    expectIssue(await fails(ancillaries.catalog('fresh')), 'options', 'type');
    expectIssue(await fails(ancillaries.catalog({ context: 'bkg_1' })), 'context', 'type');
    expectIssue(
      await fails(ancillaries.catalog({ context: { bookingId: 12 } })),
      'context.bookingId',
      'type'
    );
    expect(paths()).toEqual([]);
  });

  it('rejects a malformed answer with ApiError INVALID_RESPONSE', async () => {
    const { ancillaries, state } = setup({
      extra: [msw.get(`${BASE}${ITN}/ancillaries`, () => HttpResponse.json({ data: [1, 2] }))],
    });
    const error = await fails(ancillaries.catalog());
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'INVALID_RESPONSE', status: 502, retryable: false });
    expect(state().catalog).toBeNull();
  });

  it('tolerates a sparse catalogue', async () => {
    const { ancillaries } = setup({
      extra: [msw.get(`${BASE}${ITN}/ancillaries`, () => HttpResponse.json({ data: {} }))],
    });
    expect(await ancillaries.catalog()).toEqual({
      services: [],
      seatMapsAvailable: [],
      protections: [],
    });
    expect(ancillaries.bundles.list()).toEqual([]);
    expect(ancillaries.protections.list()).toEqual([]);
    expect(await ancillaries.insurance.quotes().then((q) => q.length)).toBe(2);
  });

  it('forwards opts to http (headers, signal)', async () => {
    const { ancillaries, log } = setup({ real: true });
    await ancillaries.catalog({}, { headers: { 'X-Trace': 'abc' } });
    expect(log[0].headers['x-trace']).toBe('abc');
    const controller = new AbortController();
    const pending = ancillaries.catalog({ fresh: true }, { signal: controller.signal });
    controller.abort();
    expect(await fails(pending)).toBeInstanceOf(AbortError);
  });
});

// ── read side ────────────────────────────────────────────────────────────────────────────────────

describe('ancillaries.selected / total / summary', () => {
  it('is empty, with a zero total in the cart currency, before anything is chosen', () => {
    const { ancillaries, paths } = setup();
    expect(ancillaries.selected()).toEqual([]);
    expect(ancillaries.selected('seat')).toEqual([]);
    expect(ancillaries.total()).toEqual(INR('0.00'));
    expect(ancillaries.total('baggage')).toEqual(INR('0.00'));
    expect(ancillaries.summary()).toEqual({ items: [], total: INR('0.00') });
    expect(ancillaries.seats.selection()).toEqual([]);
    expect(ancillaries.baggage.selection()).toEqual([]);
    expect(ancillaries.meals.selection()).toEqual([]);
    expect(ancillaries.protections.selected()).toEqual([]);
    expect(ancillaries.insurance.decision()).toBe('pending');
    expect(paths()).toEqual([]);
  });

  it('falls back to the preferred currency, then to XXX, without a cart', () => {
    const none = setup({ itinerary: null });
    expect(none.ancillaries.total()).toEqual({ amount: '0.00', currency: 'XXX' });
    const eur = setup({ itinerary: null, config: { currency: 'eur' } });
    expect(eur.ancillaries.total()).toEqual({ amount: '0.00', currency: 'EUR' });
  });

  it('reads the selections the itinerary already carries', () => {
    const itinerary = clone(itineraryFixture);
    itinerary.ancillaries = [
      selection('s1', 'seat', { passengerId: 'pax_1', segmentId: 'seg_1', detail: '13A' }),
      selection('s2', 'baggage', {
        serviceId: 'bag_15',
        passengerId: 'pax_1',
        sliceId: 'slc_1',
        price: INR('1200.00'),
      }),
      { broken: true },
    ];
    const { ancillaries, state } = setup({ itinerary });
    expect(ancillaries.selected().map((s) => s.id)).toEqual(['s1', 's2']);
    expect(ancillaries.selected('baggage').map((s) => s.id)).toEqual(['s2']);
    expect(ancillaries.total()).toEqual(INR('1200.00'));
    expect(ancillaries.seats.selection('seg_1').map((s) => s.id)).toEqual(['s1']);
    expect(ancillaries.seats.selection('seg_2')).toEqual([]);
    // reading never writes
    expect(state()).toEqual(INITIAL);
  });

  it('summarises the selection with localised kinds and labels', async () => {
    const { ancillaries } = setup();
    await ancillaries.catalog();
    await ancillaries.add({ serviceId: 'bag_15', passengerId: 'pax_1', sliceId: 'slc_1' });
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '10A' });
    await ancillaries.insurance.add('ins_basic');
    await ancillaries.protections.add('prot_flex');

    const summary = ancillaries.summary();
    expect(summary.items.map((i) => [i.type, i.typeLabel, i.label, i.price.amount])).toEqual([
      ['baggage', 'Baggage', 'Extra checked bag, 15 kg', '1200.00'],
      ['seat', 'Seat', '10A', '600.00'],
      ['insurance', 'Travel insurance', 'SafeJourney Basic', '796.00'],
      ['protection', 'Protection', 'Flexible ticket', '599.00'],
    ]);
    expect(summary.items[0]).toMatchObject({
      id: expect.any(String),
      passengerId: 'pax_1',
      sliceId: 'slc_1',
      quantity: 1,
      detail: 'Extra checked bag, 15 kg',
    });
    expect(summary.items[1]).toMatchObject({ segmentId: 'seg_1', passengerId: 'pax_2' });
    expect(summary.total).toEqual(INR('3195.00'));
    expect(ancillaries.total()).toEqual(INR('3195.00'));
    expect(ancillaries.total('seat')).toEqual(INR('600.00'));
    expect(ancillaries.total('meal')).toEqual(INR('0.00'));

    // a translate function of the host, or a kind to narrow the summary
    const t = vi.fn((key) => `t:${key}`);
    expect(ancillaries.summary(t).items.map((i) => i.typeLabel)).toEqual([
      't:common.ancillaryTypes.baggage',
      't:common.ancillaryTypes.seat',
      't:common.ancillaryTypes.insurance',
      't:common.ancillaryTypes.protection',
    ]);
    expect(t).toHaveBeenCalledWith('common.ancillaryTypes.seat', {}, { default: 'Seat' });
    const seats = ancillaries.summary('seat');
    expect(seats.items.map((i) => i.label)).toEqual(['10A']);
    expect(seats.total).toEqual(INR('600.00'));
    const broken = ancillaries.summary(() => {
      throw new Error('no bundle');
    });
    expect(broken.items[0].typeLabel).toBe('Baggage');
  });

  it('labels kinds the bundles do not know by their name', async () => {
    const { ancillaries } = setup();
    await ancillaries.add({ serviceId: 'svc_transfer' });
    const [item] = ancillaries.summary().items;
    expect(item.typeLabel).toBe('Airport transfer');
    expect(item.label).toBe('Airport transfer');
  });
});

// ── add / remove / clear ─────────────────────────────────────────────────────────────────────────

describe('ancillaries.add / remove / clear', () => {
  it('adds a service: request, state, itinerary price and ancillaries:changed', async () => {
    const { ancillaries, t, log, state } = setup({ real: true });
    await ancillaries.catalog();
    const before = t.store.get('itinerary.current');
    // a frozen argument: the module reads what it is given and never writes to it
    const params = Object.freeze({ serviceId: 'bag_15', passengerId: 'trv_1', sliceId: 'slc_1' });
    const itinerary = await ancillaries.add(params);
    expect(log.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ITN}/ancillaries`,
      body: { serviceId: 'bag_15', quantity: 1, passengerId: 'pax_1', sliceId: 'slc_1' },
    });
    expect(log.at(-1).body.replace).toBeUndefined();
    // the itinerary of the store, with the server's selections and price merged in
    expect(itinerary.id).toBe('itn_demo');
    expect(itinerary.offers).toBe(before.offers);
    expect(itinerary.expiresAt).toBe(before.expiresAt);
    expect(itinerary.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'bag_15',
        type: 'baggage',
        passengerId: 'pax_1',
        sliceId: 'slc_1',
        quantity: 1,
        price: INR('1200.00'),
        detail: 'Extra checked bag, 15 kg',
      },
    ]);
    expect(itinerary.price.total).toEqual(INR('32600.00'));
    expect(itinerary.price.ancillaries).toEqual(INR('1200.00'));
    expect(t.store.get('itinerary.current')).toBe(itinerary);
    expect(t.store.get('itinerary.status')).toBe('active');
    expect(state().selected).toEqual(itinerary.ancillaries);
    expect(state().total).toEqual(INR('1200.00'));

    const events = t.emitted('ancillaries:changed');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      type: 'ancillaries:changed',
      at: expect.any(Number),
      action: 'add',
      context: { itineraryId: 'itn_demo' },
      selected: itinerary.ancillaries,
      total: INR('1200.00'),
    });
    expect(t.emitted('seats:changed')).toEqual([]);
    expect(t.emitted('insurance:changed')).toEqual([]);
    expect(t.emitted('protections:changed')).toEqual([]);
    await pause();
    const actions = t.emitted('state:change').map((e) => `${e.payload.slice}:${e.payload.action}`);
    expect(actions).toContain('ancillaries:ancillaries/add');
    expect(actions).toContain('itinerary:ancillaries/add');
  });

  it('validates scope, eligibility and quantity against the loaded catalogue', async () => {
    const { ancillaries, paths, t } = setup();
    await ancillaries.catalog();
    const cases = [
      [{}, 'serviceId', 'required'],
      [{ serviceId: 'svc_nope' }, 'serviceId', 'unknown_service'],
      [{ serviceId: 'bag_15', sliceId: 'slc_1' }, 'passengerId', 'required'],
      [{ serviceId: 'bag_15', passengerId: 'pax_1' }, 'sliceId', 'required'],
      [{ serviceId: 'meal_veg', passengerId: 'pax_1' }, 'segmentId', 'required'],
      [{ serviceId: 'svc_carbon', passengerId: 'pax_1' }, 'passengerId', 'scope'],
      [
        { serviceId: 'bag_15', passengerId: 'pax_9', sliceId: 'slc_1' },
        'passengerId',
        'unknown_passenger',
      ],
      [
        { serviceId: 'meal_veg', passengerId: 'pax_1', segmentId: 'seg_9' },
        'segmentId',
        'unknown_segment',
      ],
      [{ serviceId: 'bag_15', passengerId: 'pax_1', sliceId: 'slc_9' }, 'sliceId', 'unknown_slice'],
      [
        { serviceId: 'meal_child', passengerId: 'pax_1', segmentId: 'seg_1' },
        'passengerId',
        'passenger_not_eligible',
      ],
      [
        { serviceId: 'bag_15', passengerId: 'pax_4', sliceId: 'slc_1' },
        'passengerId',
        'passenger_not_eligible',
      ],
      [{ serviceId: 'svc_carbon', quantity: 0 }, 'quantity', 'range'],
      [{ serviceId: 'svc_carbon', quantity: 1.5 }, 'quantity', 'range'],
      [{ serviceId: 'svc_carbon', quantity: '2' }, 'quantity', 'range'],
      [
        { serviceId: 'svc_wifi', passengerId: 'pax_1', segmentId: 'seg_1', quantity: 3 },
        'quantity',
        'max_quantity',
      ],
      [{ serviceId: 'svc_carbon', passengerId: 7 }, 'passengerId', 'type'],
    ];
    for (const [params, path, code] of cases) {
      expectIssue(await fails(ancillaries.add(params)), path, code);
    }
    expectIssue(await fails(ancillaries.add('svc_carbon')), 'params', 'type');
    expect(paths()).toHaveLength(1);
    expect(t.emitted('ancillaries:changed')).toEqual([]);
  });

  it('counts what is already selected towards maxQuantity', async () => {
    const { ancillaries, paths, state } = setup();
    await ancillaries.catalog();
    const wifi = { serviceId: 'svc_wifi', passengerId: 'pax_1', segmentId: 'seg_1' };
    await ancillaries.add({ ...wifi, quantity: 2 });
    expect(state().selected).toHaveLength(1);
    expect(state().selected[0]).toMatchObject({ quantity: 2, price: INR('800.00') });
    const error = await fails(ancillaries.add(wifi));
    expectIssue(error, 'quantity', 'max_quantity');
    expect(error.issues[0].params).toEqual({ max: 2, selected: 2 });
    // another traveler, another segment: their own allowance
    await ancillaries.add({ ...wifi, passengerId: 'pax_2' });
    await ancillaries.add({ ...wifi, segmentId: 'seg_2' });
    expect(state().selected).toHaveLength(3);
    expect(paths().filter((p) => p.startsWith('POST'))).toHaveLength(3);
  });

  it('fills the scope of a service sold for one segment and refuses another', async () => {
    const catalog = {
      services: [
        {
          id: 'meal_first',
          type: 'meal',
          label: 'Meal on the first flight',
          price: INR('250.00'),
          scope: 'per_passenger_segment',
          segmentId: 'seg_1',
        },
        {
          id: 'bag_return',
          type: 'baggage',
          label: 'Bag on the way back',
          price: INR('900.00'),
          scope: 'per_passenger_slice',
          sliceId: 'slc_2',
        },
      ],
      seatMapsAvailable: [],
      protections: [],
    };
    const { ancillaries, log } = setup({ handlers: { catalog } });
    await ancillaries.catalog();
    await ancillaries.add({ serviceId: 'meal_first', passengerId: 'pax_2' });
    expect(log.at(-1).body).toEqual({
      serviceId: 'meal_first',
      quantity: 1,
      passengerId: 'pax_2',
      segmentId: 'seg_1',
    });
    const error = await fails(
      ancillaries.add({ serviceId: 'meal_first', passengerId: 'pax_2', segmentId: 'seg_2' })
    );
    expectIssue(error, 'segmentId', 'scope');
    expect(error.issues[0].params).toEqual({ expected: 'seg_1' });
    expectIssue(
      await fails(
        ancillaries.add({ serviceId: 'bag_return', passengerId: 'pax_2', sliceId: 'slc_1' })
      ),
      'sliceId',
      'scope'
    );
    expect(ancillaries.baggage.options({ sliceId: 'slc_1' })).toEqual([]);
    expect(ancillaries.baggage.options({ sliceId: 'slc_2' }).map((s) => s.id)).toEqual([
      'bag_return',
    ]);
    expect(ancillaries.meals.options('seg_2')).toEqual([]);
    expect(ancillaries.meals.options('seg_1').map((s) => s.id)).toEqual(['meal_first']);
  });

  it('checks only the shape while no catalogue is loaded; the backend decides the rest', async () => {
    const { ancillaries, paths, state } = setup();
    expectIssue(await fails(ancillaries.add({})), 'serviceId', 'required');
    expect(paths()).toEqual([]);
    const unknown = await fails(ancillaries.add({ serviceId: 'svc_nope' }));
    expect(unknown).toBeInstanceOf(NotFoundError);
    const scope = await fails(ancillaries.add({ serviceId: 'bag_15', passengerId: 'pax_1' }));
    expect(scope).toBeInstanceOf(UnprocessableError);
    expect(scope).toMatchObject({ code: 'VALIDATION_FAILED', status: 422 });
    expect(scope.fieldErrors).toBeDefined();
    await ancillaries.add({ serviceId: 'svc_carbon' });
    expect(state().selected.map((s) => s.type)).toEqual(['carbon_offset']);
    expect(paths()).toHaveLength(3);
  });

  it('maps SERVICE_UNAVAILABLE to an ApiError and leaves the cart alone', async () => {
    const { ancillaries, t, state } = setup();
    await ancillaries.catalog();
    const error = await fails(
      ancillaries.add({
        serviceId: 'svc_lounge_sold_out',
        passengerId: 'pax_1',
        segmentId: 'seg_1',
      })
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', status: 400 });
    expect(error.issues[0]).toMatchObject({ code: 38034 });
    expect(error.problem.title).toBe('Service not available');
    expect(state().selected).toEqual([]);
    expect(t.store.get('itinerary.current.ancillaries')).toEqual([]);
    expect(t.emitted('ancillaries:changed')).toEqual([]);
  });

  it('rejects an answer that is not a cart', async () => {
    const { ancillaries, state } = setup({
      extra: [
        msw.post(`${BASE}${ITN}/ancillaries`, () => HttpResponse.json({ data: { ok: true } })),
      ],
    });
    const error = await fails(ancillaries.add({ serviceId: 'svc_carbon' }));
    expect(error).toMatchObject({ code: 'INVALID_RESPONSE', status: 502 });
    expect(state().selected).toEqual([]);
  });

  it('removes one selection', async () => {
    const { ancillaries, t, log, state } = setup();
    await ancillaries.add({ serviceId: 'svc_carbon' });
    const added = await ancillaries.add({ serviceId: 'svc_transfer', quantity: 2 });
    const [carbon, transfer] = added.ancillaries;
    const itinerary = await ancillaries.remove(carbon.id);
    expect(log.at(-1)).toMatchObject({
      method: 'DELETE',
      path: `${ITN}/ancillaries/${carbon.id}`,
    });
    expect(itinerary.ancillaries).toEqual([transfer]);
    expect(state().selected).toEqual([transfer]);
    expect(state().total).toEqual(INR('1800.00'));
    expect(t.store.get('itinerary.current.price.total')).toEqual(INR('33200.00'));
    expect(t.emitted('ancillaries:changed').at(-1).payload).toMatchObject({
      action: 'remove',
      selectionId: carbon.id,
      selected: [transfer],
    });

    expectIssue(await fails(ancillaries.remove('')), 'selectionId', 'required');
    expectIssue(await fails(ancillaries.remove(undefined)), 'selectionId', 'required');
    expect(await fails(ancillaries.remove(carbon.id))).toBeInstanceOf(NotFoundError);
    expect(state().selected).toEqual([transfer]);
  });

  it('clears one kind or everything, announcing every group it emptied', async () => {
    const { ancillaries, t, log, state } = setup();
    await ancillaries.catalog();
    await ancillaries.seats.map('seg_1');
    await ancillaries.add({ serviceId: 'meal_veg', passengerId: 'pax_1', segmentId: 'seg_1' });
    await ancillaries.add({ serviceId: 'svc_carbon' });
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    await ancillaries.insurance.add('ins_basic');
    await ancillaries.protections.add('prot_cfar');
    expect(state().selected.map((s) => s.type)).toEqual([
      'meal',
      'carbon_offset',
      'seat',
      'insurance',
      'protection',
    ]);
    const counts = () => ({
      ancillaries: t.emitted('ancillaries:changed').length,
      seats: t.emitted('seats:changed').length,
      insurance: t.emitted('insurance:changed').length,
      protections: t.emitted('protections:changed').length,
    });
    expect(counts()).toEqual({ ancillaries: 2, seats: 1, insurance: 1, protections: 1 });

    await ancillaries.clear('meal');
    expect(log.at(-1)).toMatchObject({ method: 'DELETE', path: `${ITN}/ancillaries?type=meal` });
    expect(state().selected.map((s) => s.type)).toEqual([
      'carbon_offset',
      'seat',
      'insurance',
      'protection',
    ]);
    expect(t.emitted('ancillaries:changed').at(-1).payload).toMatchObject({
      action: 'clear',
      ancillaryType: 'meal',
    });
    expect(counts()).toEqual({ ancillaries: 3, seats: 1, insurance: 1, protections: 1 });

    const itinerary = await ancillaries.clear();
    expect(log.at(-1)).toMatchObject({ method: 'DELETE', path: `${ITN}/ancillaries` });
    expect(itinerary.ancillaries).toEqual([]);
    expect(itinerary.price.total).toEqual(itineraryFixture.price.total);
    expect(state().selected).toEqual([]);
    expect(state().total).toBeNull();
    expect(state().protections).toEqual([]);
    expect(state().insurance).toMatchObject({ decision: 'pending', quoteId: null });
    expect(seatIn(state().seatMapsBySegment.seg_1, '13A')).toMatchObject({ available: true });
    expect(seatIn(state().seatMapsBySegment.seg_1, '13A').selectedBy).toBeUndefined();
    expect(counts()).toEqual({ ancillaries: 4, seats: 2, insurance: 2, protections: 2 });
    expect(t.emitted('seats:changed').at(-1).payload).toMatchObject({
      action: 'clear',
      selection: [],
    });
    expect(t.emitted('insurance:changed').at(-1).payload).toMatchObject({
      action: 'clear',
      decision: 'pending',
      quoteId: null,
    });
    expect(t.emitted('protections:changed').at(-1).payload).toMatchObject({
      action: 'clear',
      protections: [],
    });

    expectIssue(await fails(ancillaries.clear(7)), 'type', 'type');
    expectIssue(await fails(ancillaries.clear('  ')), 'type', 'type');
  });

  it('forwards opts: headers, idempotency key and extra query', async () => {
    const { ancillaries, log } = setup();
    await ancillaries.add(
      { serviceId: 'svc_carbon' },
      { headers: { 'X-Trace': 'abc' }, idempotencyKey: 'key-1' }
    );
    expect(log.at(-1).headers).toMatchObject({ 'x-trace': 'abc', 'idempotency-key': 'key-1' });
    await ancillaries.clear('carbon_offset', { query: { reason: 'changed-mind' } });
    const query = new URL(`${BASE}${log.at(-1).path}`).searchParams;
    expect(Object.fromEntries(query)).toEqual({ type: 'carbon_offset', reason: 'changed-mind' });
  });

  it('works without an itinerary slice: the cart of the itinerary module is merged', async () => {
    const { ancillaries, t, holder } = setup({ slice: false });
    expect(t.store.hasSlice('itinerary')).toBe(false);
    const itinerary = await ancillaries.add({ serviceId: 'svc_carbon' });
    expect(itinerary.offers).toEqual(holder.itinerary.offers);
    expect(itinerary.ancillaries.map((s) => s.type)).toEqual(['carbon_offset']);
    expect(itinerary.price.total).toEqual(INR('31550.00'));
    expect(holder.itinerary.ancillaries).toEqual([]);
    expect(ancillaries.selected().map((s) => s.type)).toEqual(['carbon_offset']);
  });

  it('reads the itinerary from the store when the itinerary module is not there or answers late', async () => {
    const absent = setup({ stub: false });
    await absent.ancillaries.add({ serviceId: 'svc_carbon' });
    expect(absent.paths()).toEqual([`POST ${ITN}/ancillaries`]);

    server.resetHandlers();
    const late = setup({
      modules: { itinerary: { current: () => Promise.resolve(clone(itineraryFixture)) } },
    });
    expect(late.ancillaries.total()).toEqual(INR('0.00'));
    await late.ancillaries.add({ serviceId: 'svc_carbon' });
    expect(late.t.store.get('itinerary.current.ancillaries')).toHaveLength(1);
  });
});

// ── seats ────────────────────────────────────────────────────────────────────────────────────────

describe('ancillaries.seats.map', () => {
  it('loads a seat map once per segment and reloads with fresh', async () => {
    const { ancillaries, paths, state } = setup();
    const map = await ancillaries.seats.map('seg_1');
    expect(paths()).toEqual([`GET ${ITN}/seatmaps/seg_1`]);
    expect(map.segmentId).toBe('seg_1');
    expect(map.cabins.map((c) => c.cabin)).toEqual(['business', 'economy']);
    expect(map.legend.length).toBeGreaterThan(0);
    expect(state().seatMapsBySegment).toEqual({ seg_1: map });
    expect(state().seatMapsBySegment.seg_1).toBe(map);
    expect(await ancillaries.seats.map('seg_1')).toBe(map);
    await ancillaries.seats.map('seg_2');
    expect(paths()).toHaveLength(2);
    expect(Object.keys(state().seatMapsBySegment)).toEqual(['seg_1', 'seg_2']);
    const fresh = await ancillaries.seats.map('seg_1', { fresh: true });
    expect(paths()).toHaveLength(3);
    expect(fresh).toEqual(map);
  });

  it('validates the segment and maps backend errors', async () => {
    const { ancillaries, paths } = setup();
    expectIssue(await fails(ancillaries.seats.map()), 'segmentId', 'required');
    expectIssue(await fails(ancillaries.seats.map('seg_9')), 'segmentId', 'unknown_segment');
    expectIssue(await fails(ancillaries.seats.map('seg_1', 'fresh')), 'options', 'type');
    expect(paths()).toEqual([]);

    server.resetHandlers();
    const bare = setup({ itinerary: { id: 'itn_bare', status: 'active' } });
    expect(await fails(bare.ancillaries.seats.map('seg_9'))).toBeInstanceOf(NotFoundError);
    const broken = setup({
      extra: [msw.get(`${BASE}${ITN}/seatmaps/seg_1`, () => HttpResponse.json({ data: {} }))],
    });
    expect(await fails(broken.ancillaries.seats.map('seg_1'))).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
});

describe('ancillaries.seats.canSelect', () => {
  const seat = { number: '20A', available: true, characteristics: ['W'] };

  it('applies availability and the restrictions of the seat', () => {
    const { ancillaries, paths } = setup();
    const can = ancillaries.seats.canSelect;
    expect(can(seat, 'pax_1', 'seg_1')).toEqual({ ok: true });
    expect(can(seat, 'pax_4', 'seg_1')).toEqual({ ok: false, reason: 'infant_on_lap' });
    expect(can({ ...seat, available: false }, 'pax_1')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    // the holder may keep the seat, whichever id names the traveler
    const held = { ...seat, available: false, selectedBy: 'pax_1' };
    expect(can(held, 'pax_1')).toEqual({ ok: true });
    expect(can(held, 'trv_1')).toEqual({ ok: true });
    expect(can(held, 'pax_2')).toEqual({ ok: false, reason: 'unavailable' });

    expect(can({ ...seat, restrictions: ['adult_only'] }, 'pax_3')).toEqual({
      ok: false,
      reason: 'adult_only',
    });
    expect(can({ ...seat, restrictions: ['adult_only'] }, 'pax_2')).toEqual({ ok: true });
    expect(can({ ...seat, restrictions: ['no_child'] }, 'pax_3')).toEqual({
      ok: false,
      reason: 'no_child',
    });
    expect(can({ ...seat, restrictions: ['no_child'] }, 'pax_2')).toEqual({ ok: true });
    // pax_1 travels with the lap infant
    expect(can({ ...seat, restrictions: ['no_infant'] }, 'pax_1')).toEqual({
      ok: false,
      reason: 'no_infant',
    });
    expect(can({ ...seat, restrictions: ['no_infant'] }, 'pax_2')).toEqual({ ok: true });
    expect(can({ ...seat, restrictions: ['no_infant'] }, { type: 'INS' })).toEqual({
      ok: false,
      reason: 'no_infant',
    });
    expect(can({ ...seat, restrictions: ['bulkhead'] }, 'pax_3')).toEqual({ ok: true });
    expect(can(null, 'pax_1')).toEqual({ ok: false, reason: 'invalid_seat' });
    expect(can({ available: true }, 'pax_1')).toEqual({ ok: false, reason: 'invalid_seat' });
    expect(paths()).toEqual([]);
  });

  it('needs a traveler aged 15 or more, without an infant, in an exit row', () => {
    const { ancillaries } = setup();
    const can = ancillaries.seats.canSelect;
    const exit = { ...seat, characteristics: ['W', 'E'] };
    expect(can(exit, 'pax_2', 'seg_1')).toEqual({ ok: true });
    expect(can(exit, 'pax_3', 'seg_1')).toEqual({ ok: false, reason: 'exit_row_age' });
    expect(can(exit, 'pax_1', 'seg_1')).toEqual({ ok: false, reason: 'exit_row_infant' });
    expect(can({ ...seat, restrictions: ['exit_row'] }, 'pax_3')).toEqual({
      ok: false,
      reason: 'exit_row_age',
    });
    // seg_1 departs on 2027-03-10: the 15th birthday must have been reached by then
    const teen = (dob) => ({ type: 'ADT', firstName: 'A', lastName: 'B', gender: 'F', dob });
    expect(can(exit, teen('2012-03-11'), 'seg_1')).toEqual({ ok: false, reason: 'exit_row_age' });
    expect(can(exit, teen('2012-03-10'), 'seg_1')).toEqual({ ok: true });
    // the segment itself may be given; it carries the travel date
    const later = { id: 'other', departureAt: '2027-03-11T08:00:00+05:30' };
    expect(can(exit, teen('2012-03-11'), later)).toEqual({ ok: true });
    // the date is the one the airport's clock shows, whatever the offset says about UTC
    const lateNight = { id: 'other', departureAt: '2027-03-11T00:30:00+05:30' };
    expect(can(exit, teen('2012-03-11'), lateNight)).toEqual({ ok: true });
    const earlyWest = { id: 'other', departureAt: '2027-03-10T23:30:00-08:00' };
    expect(can(exit, teen('2012-03-11'), earlyWest)).toEqual({ ok: false, reason: 'exit_row_age' });
    // without a segment the first flight of the cart gives the date, not today
    expect(can(exit, teen('2012-03-11'))).toEqual({ ok: false, reason: 'exit_row_age' });
    expect(can(exit, teen('2012-03-10'))).toEqual({ ok: true });
    // an adult fare without a date of birth is taken at its word
    expect(can(exit, { type: 'ADT' }, 'seg_1')).toEqual({ ok: true });
    expect(can(exit, { type: 'YTH' })).toEqual({ ok: true });
    // a date of birth beats the fare type for the child rules
    expect(can({ ...seat, restrictions: ['adult_only'] }, teen('2020-01-01'), 'seg_1')).toEqual({
      ok: false,
      reason: 'adult_only',
    });
    // a slot of the cart, by object
    expect(can(exit, { id: 'pax_3', type: 'CHD', index: 2 }, 'seg_1')).toEqual({
      ok: false,
      reason: 'exit_row_age',
    });
  });

  it('knows the exit rows of a loaded seat map and the age bands of the itinerary', async () => {
    const itinerary = clone(itineraryFixture);
    itinerary.requirements = { ageRules: { infantMax: 2, childMax: 16 } };
    itinerary.travelers.push({
      id: 'trv_5',
      type: 'ADT',
      firstName: 'Teen',
      lastName: 'Mehta',
      gender: 'M',
      dob: '2013-01-01',
    });
    const { ancillaries } = setup({ itinerary });
    const plain = { number: '12C', available: true, characteristics: [] };
    expect(ancillaries.seats.canSelect(plain, 'pax_3', 'seg_1')).toEqual({ ok: true });
    await ancillaries.seats.map('seg_1');
    expect(ancillaries.seats.canSelect(plain, 'pax_3', 'seg_1')).toEqual({
      ok: false,
      reason: 'exit_row_age',
    });
    expect(ancillaries.seats.canSelect(plain, 'pax_3', 'seg_2')).toEqual({ ok: true });
    // 14 at departure: a child under this itinerary's bands (childMax 16)
    expect(
      ancillaries.seats.canSelect({ ...seat, restrictions: ['no_child'] }, 'trv_5', 'seg_1')
    ).toEqual({ ok: false, reason: 'no_child' });
  });
});

describe('ancillaries.seats.select / unselect', () => {
  it('selects a seat: request, state, seat map, price and seats:changed', async () => {
    const { ancillaries, t, log, state } = setup();
    const map = await ancillaries.seats.map('seg_1');
    const itinerary = await ancillaries.seats.select({
      segmentId: 'seg_1',
      passengerId: 'trv_2',
      seatNumber: ' 10a ',
    });
    expect(log.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ITN}/seats`,
      body: { segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '10A' },
    });
    expect(itinerary.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'seat',
        type: 'seat',
        passengerId: 'pax_2',
        segmentId: 'seg_1',
        quantity: 1,
        price: INR('600.00'),
        detail: '10A',
      },
    ]);
    expect(itinerary.price.total).toEqual(INR('32000.00'));
    expect(t.store.get('itinerary.current')).toBe(itinerary);
    expect(state().selected).toEqual(itinerary.ancillaries);
    expect(state().total).toEqual(INR('600.00'));
    expect(ancillaries.seats.selection()).toEqual(itinerary.ancillaries);
    expect(ancillaries.seats.selection('seg_2')).toEqual([]);
    // the seat is marked in the stored map; untouched rows keep their reference
    const stored = state().seatMapsBySegment.seg_1;
    expect(seatIn(stored, '10A')).toMatchObject({ available: false, selectedBy: 'pax_2' });
    expect(seatIn(map, '10A')).toMatchObject({ available: true });
    expect(stored.cabins[0]).toBe(map.cabins[0]);
    expect(stored.cabins[1].rows[1]).toBe(map.cabins[1].rows[1]);

    const events = t.emitted('seats:changed');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      action: 'select',
      context: { itineraryId: 'itn_demo' },
      segmentId: 'seg_1',
      passengerId: 'pax_2',
      seatNumber: '10A',
      selection: itinerary.ancillaries,
      // the whole cart, as in ancillaries:changed, so a listener can mirror it from this event
      selected: itinerary.ancillaries,
      total: INR('600.00'),
    });
    expect(t.emitted('ancillaries:changed')).toEqual([]);
  });

  it('replaces the seat a traveler holds on the segment and releases the old one', async () => {
    const { ancillaries, state } = setup();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '10A' });
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    expect(state().selected.map((s) => s.detail)).toEqual(['13A']);
    const stored = state().seatMapsBySegment.seg_1;
    expect(seatIn(stored, '10A').available).toBe(true);
    expect(seatIn(stored, '10A').selectedBy).toBeUndefined();
    expect(seatIn(stored, '13A')).toMatchObject({ available: false, selectedBy: 'pax_2' });
    // seats taken by others stay as the server described them
    expect(seatIn(stored, '10C').available).toBe(false);
    expect(ancillaries.validate()).toEqual({ valid: true, issues: [] });
  });

  it('checks the request locally before calling the server', async () => {
    const { ancillaries, paths, t } = setup();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    const sent = paths().length;
    const select = (params) => fails(ancillaries.seats.select(params));
    const all = await select({});
    expectIssue(all, 'segmentId', 'required');
    expectIssue(all, 'passengerId', 'required');
    expectIssue(all, 'seatNumber', 'required');
    const on = (passengerId, seatNumber, segmentId = 'seg_1') => ({
      segmentId,
      passengerId,
      seatNumber,
    });
    expectIssue(await select(on('pax_2', 'A12')), 'seatNumber', 'format');
    expectIssue(await select(on('pax_2', '0A')), 'seatNumber', 'format');
    expectIssue(await select(on('pax_2', '13A', 'seg_9')), 'segmentId', 'unknown_segment');
    expectIssue(await select(on('pax_9', '13A')), 'passengerId', 'unknown_passenger');
    expectIssue(await select('13A'), 'params', 'type');
    // with the seat map loaded: existence, availability and the seat rules
    expectIssue(await select(on('pax_2', '99A')), 'seatNumber', 'unknown_seat');
    expectIssue(await select(on('pax_2', '10C')), 'seatNumber', 'unavailable');
    expectIssue(await select(on('pax_4', '13B')), 'seatNumber', 'infant_on_lap');
    expectIssue(await select(on('pax_3', '12B')), 'seatNumber', 'no_child');
    expectIssue(await select(on('pax_3', '1A')), 'seatNumber', 'adult_only');
    expectIssue(await select(on('pax_1', '12B')), 'seatNumber', 'no_infant');
    // a seat another traveler of the cart holds
    expectIssue(await select(on('pax_1', '13A')), 'seatNumber', 'seat_conflict');
    // without a seat map a lap infant is still refused
    expectIssue(await select(on('pax_4', '13B', 'seg_2')), 'passengerId', 'infant_on_lap');
    expect(paths()).toHaveLength(sent);
    expect(t.emitted('seats:changed')).toHaveLength(1);
  });

  it('refreshes the seat map on SEAT_TAKEN, then rethrows', async () => {
    const { ancillaries, t, paths, state } = setup({ real: true });
    const before = await ancillaries.seats.map('seg_1');
    expect(seatIn(before, '12A').available).toBe(true);
    const error = await fails(
      ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '12A' })
    );
    expect(error).toBeInstanceOf(ConflictError);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'SEAT_TAKEN', status: 409, retryable: false });
    expect(error.problem).toMatchObject({ segmentId: 'seg_1', seatNumber: '12A' });
    expect(paths()).toEqual([
      `GET ${ITN}/seatmaps/seg_1`,
      `POST ${ITN}/seats`,
      `GET ${ITN}/seatmaps/seg_1`,
    ]);
    const after = state().seatMapsBySegment.seg_1;
    expect(after).not.toBe(before);
    expect(seatIn(after, '12A').available).toBe(false);
    expect(state().selected).toEqual([]);
    expect(t.emitted('seats:changed')).toEqual([]);
    // now the local check refuses the seat without a request
    expectIssue(
      await fails(
        ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '12A' })
      ),
      'seatNumber',
      'unavailable'
    );
    expect(paths()).toHaveLength(3);
  });

  it('loads the seat map after a conflict even when it was not loaded before', async () => {
    const { ancillaries, paths, state } = setup();
    const error = await fails(
      ancillaries.seats.select({ segmentId: 'seg_2', passengerId: 'pax_2', seatNumber: '12A' })
    );
    expect(error.code).toBe('SEAT_TAKEN');
    expect(paths()).toEqual([`POST ${ITN}/seats`, `GET ${ITN}/seatmaps/seg_2`]);
    expect(seatIn(state().seatMapsBySegment.seg_2, '12A').available).toBe(false);
  });

  it('still rejects with the conflict when the refresh fails', async () => {
    const { ancillaries, paths, state } = setup({
      extra: [
        msw.get(`${BASE}${ITN}/seatmaps/seg_1`, () =>
          HttpResponse.json(
            { type: 'about:blank', title: 'Boom', status: 500, code: 'INTERNAL' },
            { status: 500, headers: { 'Content-Type': 'application/problem+json' } }
          )
        ),
      ],
    });
    const error = await fails(
      ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '12A' })
    );
    expect(error).toBeInstanceOf(ConflictError);
    expect(paths()).toEqual([`POST ${ITN}/seats`, `GET ${ITN}/seatmaps/seg_1`]);
    expect(state().seatMapsBySegment).toEqual({});
  });

  it('stops offering a refused seat when the map cannot be refreshed', async () => {
    const backend = { down: false };
    const { ancillaries, t, paths, state } = setup({
      extra: [
        msw.get(`${BASE}${ITN}/seatmaps/seg_1`, () =>
          backend.down ? problemAnswer(500, 'INTERNAL') : undefined
        ),
      ],
    });
    const before = await ancillaries.seats.map('seg_1');
    backend.down = true;
    const select = () =>
      fails(
        ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '12A' })
      );
    expect(await select()).toBeInstanceOf(ConflictError);
    expect(paths()).toEqual([
      `GET ${ITN}/seatmaps/seg_1`,
      `POST ${ITN}/seats`,
      `GET ${ITN}/seatmaps/seg_1`,
    ]);
    const after = state().seatMapsBySegment.seg_1;
    expect(seatIn(after, '12A').available).toBe(false);
    expect(seatIn(after, '12A').selectedBy).toBeUndefined();
    // a new map object; the old one and the untouched cabin are left alone
    expect(seatIn(before, '12A').available).toBe(true);
    expect(after.cabins[0]).toBe(before.cabins[0]);
    expect(seatIn(after, '12B')).toBe(seatIn(before, '12B'));
    expect(state().selected).toEqual([]);
    expect(t.emitted('seats:changed')).toEqual([]);
    // the refused seat is not asked for again, neither by the module nor through the local check
    expectIssue(await select(), 'seatNumber', 'unavailable');
    expect(paths().filter((p) => p === `POST ${ITN}/seats`)).toHaveLength(1);
  });

  it('recognises the seat of a selection whose detail is free text', async () => {
    const itinerary = clone(itineraryFixture);
    itinerary.ancillaries = [
      selection('s1', 'seat', {
        passengerId: 'pax_2',
        segmentId: 'seg_1',
        detail: 'Seat 13 A (window)',
      }),
      selection('s2', 'seat', { passengerId: 'pax_3', segmentId: 'seg_1', detail: '014c' }),
    ];
    const { ancillaries, state, paths } = setup({ itinerary });
    await ancillaries.seats.map('seg_1');
    const map = state().seatMapsBySegment.seg_1;
    expect(seatIn(map, '13A')).toMatchObject({ available: false, selectedBy: 'pax_2' });
    expect(seatIn(map, '14C')).toMatchObject({ available: false, selectedBy: 'pax_3' });
    const sent = paths().length;
    expectIssue(
      await fails(
        ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_1', seatNumber: '13A' })
      ),
      'seatNumber',
      'seat_conflict'
    );
    expect(paths()).toHaveLength(sent);
    expect(ancillaries.validate()).toEqual({ valid: true, issues: [] });
  });

  it('gives a seat back', async () => {
    const { ancillaries, t, log, state } = setup();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '10A' });
    const itinerary = await ancillaries.seats.unselect({
      segmentId: 'seg_1',
      passengerId: 'trv_2',
    });
    const last = log.at(-1);
    expect(last.method).toBe('DELETE');
    expect(last.path.split('?')[0]).toBe(`${ITN}/seats`);
    expect(Object.fromEntries(new URL(`${BASE}${last.path}`).searchParams)).toEqual({
      segmentId: 'seg_1',
      passengerId: 'pax_2',
    });
    expect(itinerary.ancillaries).toEqual([]);
    expect(itinerary.price.total).toEqual(itineraryFixture.price.total);
    expect(state().selected).toEqual([]);
    expect(seatIn(state().seatMapsBySegment.seg_1, '10A').available).toBe(true);
    expect(t.emitted('seats:changed').at(-1).payload).toMatchObject({
      action: 'unselect',
      segmentId: 'seg_1',
      passengerId: 'pax_2',
      selection: [],
    });
    const error = await fails(ancillaries.seats.unselect({ segmentId: 'seg_9' }));
    expectIssue(error, 'segmentId', 'unknown_segment');
    expectIssue(error, 'passengerId', 'required');
    expect(log.filter((entry) => entry.method === 'DELETE')).toHaveLength(1);
  });
});

describe('ancillaries.seats.autoAssign', () => {
  it('lets the backend seat everyone and marks the loaded maps', async () => {
    const { ancillaries, t, log, state } = setup();
    await ancillaries.seats.map('seg_2');
    const itinerary = await ancillaries.seats.autoAssign();
    expect(log.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ITN}/seats/auto`,
      body: { together: true },
    });
    expect(itinerary.ancillaries).toHaveLength(9);
    expect(state().selected).toHaveLength(9);
    expect(ancillaries.seats.selection('seg_2').map((s) => s.detail)).toEqual([
      '11C',
      '11D',
      '11E',
    ]);
    const stored = state().seatMapsBySegment.seg_2;
    expect(seatIn(stored, '11C')).toMatchObject({ available: false, selectedBy: 'pax_1' });
    expect(seatIn(stored, '11E')).toMatchObject({ available: false, selectedBy: 'pax_3' });
    expect(t.emitted('seats:changed')).toHaveLength(1);
    expect(t.emitted('seats:changed')[0].payload).toMatchObject({
      action: 'autoAssign',
      auto: true,
      together: true,
    });
    expect(t.emitted('seats:changed')[0].payload.selection).toHaveLength(9);
    expect(ancillaries.validate().valid).toBe(true);
  });

  it('sends its options and validates them', async () => {
    const { ancillaries, log, paths } = setup();
    await ancillaries.seats.autoAssign({
      segmentIds: ['seg_3'],
      together: false,
      preference: 'window',
    });
    expect(log.at(-1).body).toEqual({
      together: false,
      segmentIds: ['seg_3'],
      preference: 'window',
    });
    expect(ancillaries.seats.selection().map((s) => [s.segmentId, s.detail])).toEqual([
      ['seg_3', '13A'],
      ['seg_3', '13F'],
      ['seg_3', '14F'],
    ]);
    // ids are trimmed and sent once; the caller's array is left as it was
    const segmentIds = [' seg_1 ', 'seg_1', 'seg_2'];
    await ancillaries.seats.autoAssign({ segmentIds });
    expect(log.at(-1).body).toEqual({ together: true, segmentIds: ['seg_1', 'seg_2'] });
    expect(segmentIds).toEqual([' seg_1 ', 'seg_1', 'seg_2']);
    const auto = (options) => fails(ancillaries.seats.autoAssign(options));
    expectIssue(await auto({ preference: 'sunroof' }), 'preference', 'enum');
    expectIssue(await auto({ together: 'yes' }), 'together', 'type');
    expectIssue(await auto({ segmentIds: [] }), 'segmentIds', 'type');
    expectIssue(await auto({ segmentIds: 'seg_1' }), 'segmentIds', 'type');
    expectIssue(await auto({ segmentIds: ['seg_1', 'seg_9'] }), 'segmentIds[1]', 'unknown_segment');
    expectIssue(await auto({ segmentIds: [5] }), 'segmentIds[0]', 'type');
    expectIssue(await auto('window'), 'options', 'type');
    expect(paths()).toHaveLength(2);
  });
});

// ── baggage / meals ──────────────────────────────────────────────────────────────────────────────

describe('ancillaries.baggage / meals', () => {
  it('lists the options of the catalogue for a traveler', async () => {
    const { ancillaries } = setup();
    expect(ancillaries.baggage.options()).toEqual([]);
    expect(ancillaries.meals.options('seg_1')).toEqual([]);
    await ancillaries.catalog();
    expect(ancillaries.baggage.options().map((s) => s.id)).toEqual(['bag_15', 'bag_25']);
    expect(
      ancillaries.baggage.options({ passengerId: 'pax_3', sliceId: 'slc_2' }).map((s) => s.id)
    ).toEqual(['bag_15', 'bag_25']);
    // nothing is sold to the lap infant
    expect(ancillaries.baggage.options({ passengerId: 'pax_4' })).toEqual([]);
    expect(ancillaries.meals.options('seg_1').map((s) => s.id)).toEqual([
      'meal_veg',
      'meal_nonveg',
      'meal_child',
    ]);
    expect(ancillaries.meals.options('seg_1', 'pax_1').map((s) => s.id)).toEqual([
      'meal_veg',
      'meal_nonveg',
    ]);
    expect(ancillaries.meals.options('seg_1', 'trv_3').map((s) => s.id)).toEqual([
      'meal_veg',
      'meal_nonveg',
      'meal_child',
    ]);
  });

  it('keeps one checked-bag choice per traveler per slice (replace semantics)', async () => {
    const { ancillaries, t, log, paths, state } = setup();
    await ancillaries.catalog();
    const scope = { passengerId: 'pax_1', sliceId: 'slc_1' };
    const first = await ancillaries.baggage.set({ ...scope, serviceId: 'bag_15' });
    expect(log.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ITN}/ancillaries`,
      body: {
        serviceId: 'bag_15',
        quantity: 1,
        passengerId: 'pax_1',
        sliceId: 'slc_1',
        replace: true,
      },
    });
    expect(first.ancillaries.map((s) => s.serviceId)).toEqual(['bag_15']);
    await ancillaries.baggage.set({ passengerId: 'pax_2', sliceId: 'slc_1', serviceId: 'bag_15' });
    await ancillaries.baggage.set({ passengerId: 'pax_1', sliceId: 'slc_2', serviceId: 'bag_15' });

    const replaced = await ancillaries.baggage.set({ ...scope, serviceId: 'bag_25' });
    expect(replaced.ancillaries.map((s) => [s.serviceId, s.passengerId, s.sliceId])).toEqual([
      ['bag_15', 'pax_2', 'slc_1'],
      ['bag_15', 'pax_1', 'slc_2'],
      ['bag_25', 'pax_1', 'slc_1'],
    ]);
    expect(ancillaries.baggage.selection()).toEqual(replaced.ancillaries);
    expect(state().total).toEqual(INR('4300.00'));
    expect(replaced.price.total).toEqual(INR('35700.00'));

    // the same choice again: nothing to do
    const sent = paths().length;
    const same = await ancillaries.baggage.set({
      passengerId: 'trv_1',
      sliceId: 'slc_1',
      serviceId: 'bag_25',
    });
    expect(paths()).toHaveLength(sent);
    expect(same).toBe(t.store.get('itinerary.current'));

    // null removes the choice
    const removed = await ancillaries.baggage.set({ ...scope, serviceId: null });
    expect(log.at(-1)).toMatchObject({
      method: 'DELETE',
      path: `${ITN}/ancillaries/${replaced.ancillaries[2].id}`,
    });
    expect(removed.ancillaries).toHaveLength(2);
    const again = await ancillaries.baggage.set({ ...scope, serviceId: null });
    expect(paths()).toHaveLength(sent + 1);
    expect(again).toBe(t.store.get('itinerary.current'));

    const events = t.emitted('ancillaries:changed').map((e) => e.payload);
    expect(events.map((e) => [e.action, e.serviceId])).toEqual([
      ['set', 'bag_15'],
      ['set', 'bag_15'],
      ['set', 'bag_15'],
      ['set', 'bag_25'],
      ['set', null],
    ]);
    expect(events.at(-1)).toMatchObject({
      type: 'ancillaries:changed',
      ancillaryType: 'baggage',
      passengerId: 'pax_1',
      sliceId: 'slc_1',
    });
    expect(ancillaries.validate()).toEqual({ valid: true, issues: [] });
  });

  it('validates a baggage choice', async () => {
    const { ancillaries, paths } = setup();
    await ancillaries.catalog();
    const set = (params) => fails(ancillaries.baggage.set(params));
    const empty = await set({});
    expectIssue(empty, 'passengerId', 'required');
    expectIssue(empty, 'sliceId', 'required');
    expectIssue(empty, 'serviceId', 'required');
    const scope = { passengerId: 'pax_1', sliceId: 'slc_1' };
    expectIssue(
      await set({ ...scope, sliceId: 'slc_9', serviceId: 'bag_15' }),
      'sliceId',
      'unknown_slice'
    );
    expectIssue(
      await set({ ...scope, passengerId: 'pax_9', serviceId: null }),
      'passengerId',
      'unknown_passenger'
    );
    expectIssue(await set({ ...scope, serviceId: 'bag_nope' }), 'serviceId', 'unknown_service');
    expectIssue(await set({ ...scope, serviceId: 'meal_veg' }), 'serviceId', 'wrong_type');
    expectIssue(await set({ ...scope, serviceId: 'bag_cabin_3' }), 'serviceId', 'wrong_type');
    expectIssue(
      await set({ ...scope, passengerId: 'pax_4', serviceId: 'bag_15' }),
      'passengerId',
      'passenger_not_eligible'
    );
    expectIssue(await set(null), 'passengerId', 'required');
    expect(paths()).toHaveLength(1);
  });

  it('keeps one meal per traveler per segment', async () => {
    const { ancillaries, log, state, paths } = setup();
    await ancillaries.catalog();
    await ancillaries.meals.set({
      segmentId: 'seg_1',
      passengerId: 'pax_3',
      serviceId: 'meal_veg',
    });
    expect(log.at(-1).body).toEqual({
      serviceId: 'meal_veg',
      quantity: 1,
      passengerId: 'pax_3',
      segmentId: 'seg_1',
      replace: true,
    });
    await ancillaries.meals.set({
      segmentId: 'seg_2',
      passengerId: 'pax_3',
      serviceId: 'meal_veg',
    });
    await ancillaries.meals.set({
      segmentId: 'seg_1',
      passengerId: 'pax_3',
      serviceId: 'meal_child',
    });
    expect(ancillaries.meals.selection().map((s) => [s.serviceId, s.segmentId])).toEqual([
      ['meal_veg', 'seg_2'],
      ['meal_child', 'seg_1'],
    ]);
    expect(state().total).toEqual(INR('650.00'));
    await ancillaries.meals.set({ segmentId: 'seg_1', passengerId: 'pax_3', serviceId: null });
    expect(ancillaries.meals.selection().map((s) => s.segmentId)).toEqual(['seg_2']);
    const sent = paths().length;
    expectIssue(
      await fails(
        ancillaries.meals.set({ segmentId: 'seg_1', passengerId: 'pax_1', serviceId: 'meal_child' })
      ),
      'passengerId',
      'passenger_not_eligible'
    );
    expectIssue(
      await fails(
        ancillaries.meals.set({ segmentId: 'seg_1', passengerId: 'pax_1', serviceId: 'bag_15' })
      ),
      'serviceId',
      'wrong_type'
    );
    expectIssue(
      await fails(ancillaries.meals.set({ passengerId: 'pax_1', serviceId: 'meal_veg' })),
      'segmentId',
      'required'
    );
    expect(paths()).toHaveLength(sent);
  });

  it('tells its listeners what is gone when removing a choice fails half way', async () => {
    const itinerary = clone(itineraryFixture);
    itinerary.ancillaries = [
      selection('b1', 'baggage', {
        serviceId: 'bag_15',
        passengerId: 'pax_2',
        sliceId: 'slc_2',
        price: INR('1200.00'),
      }),
      selection('b2', 'baggage', {
        serviceId: 'bag_25',
        passengerId: 'pax_2',
        segmentId: 'seg_3',
        price: INR('1900.00'),
      }),
    ];
    const { ancillaries, t, db, state, paths } = setup({
      itinerary,
      extra: [msw.delete(`${BASE}${ITN}/ancillaries/b2`, () => problemAnswer(500, 'INTERNAL'))],
    });
    db.collection('selections').set('itn_demo', clone(itinerary.ancillaries));
    const error = await fails(
      ancillaries.baggage.set({ passengerId: 'pax_2', sliceId: 'slc_2', serviceId: null })
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(500);
    expect(paths()).toEqual([`DELETE ${ITN}/ancillaries/b1`, `DELETE ${ITN}/ancillaries/b2`]);
    // the first bag is gone on the server: state, itinerary and listeners say so
    expect(state().selected.map((s) => s.id)).toEqual(['b2']);
    expect(state().total).toEqual(INR('1900.00'));
    expect(t.store.get('itinerary.current.ancillaries').map((s) => s.id)).toEqual(['b2']);
    expect(t.store.get('itinerary.current.price.total')).toEqual(INR('33300.00'));
    const events = t.emitted('ancillaries:changed');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      action: 'set',
      partial: true,
      ancillaryType: 'baggage',
      passengerId: 'pax_2',
      sliceId: 'slc_2',
      serviceId: null,
      selected: [expect.objectContaining({ id: 'b2' })],
      total: INR('1900.00'),
    });
  });

  it('does not ask again for a choice the server already took off with another', async () => {
    const itinerary = clone(itineraryFixture);
    itinerary.ancillaries = [
      selection('b1', 'baggage', { serviceId: 'bag_15', passengerId: 'pax_2', sliceId: 'slc_2' }),
      selection('b2', 'baggage', { serviceId: 'bag_25', passengerId: 'pax_2', segmentId: 'seg_3' }),
    ];
    const { ancillaries, t, paths, state } = setup({
      itinerary,
      extra: [
        // this backend drops every bag of the traveler on the slice with the first one
        msw.delete(`${BASE}${ITN}/ancillaries/b1`, () =>
          HttpResponse.json({ data: { ...clone(itineraryFixture), ancillaries: [] } })
        ),
      ],
    });
    const cart = await ancillaries.baggage.set({
      passengerId: 'pax_2',
      sliceId: 'slc_2',
      serviceId: null,
    });
    expect(paths()).toEqual([`DELETE ${ITN}/ancillaries/b1`]);
    expect(cart.ancillaries).toEqual([]);
    expect(state().selected).toEqual([]);
    const events = t.emitted('ancillaries:changed');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ action: 'set', serviceId: null, selected: [] });
    expect(events[0].payload.partial).toBeUndefined();
  });

  it('treats a bag the server put on a segment as the choice of its slice', async () => {
    const itinerary = clone(itineraryFixture);
    itinerary.ancillaries = [
      selection('b1', 'baggage', {
        serviceId: 'bag_15',
        passengerId: 'pax_2',
        segmentId: 'seg_3',
        price: INR('1200.00'),
      }),
    ];
    const { ancillaries, log, db } = setup({ itinerary });
    db.collection('selections').set('itn_demo', clone(itinerary.ancillaries));
    await ancillaries.baggage.set({ passengerId: 'pax_2', sliceId: 'slc_2', serviceId: null });
    expect(log.at(-1)).toMatchObject({ method: 'DELETE', path: `${ITN}/ancillaries/b1` });
    expect(ancillaries.baggage.selection()).toEqual([]);
  });
});

// ── insurance ────────────────────────────────────────────────────────────────────────────────────

describe('ancillaries.insurance', () => {
  it('loads quotes once (the catalogue counts) and reloads with fresh', async () => {
    const { ancillaries, paths, state } = setup();
    const quotes = await ancillaries.insurance.quotes();
    expect(paths()).toEqual([`GET ${ITN}/insurance`]);
    expect(quotes.map((q) => [q.id, q.price.amount])).toEqual([
      ['ins_basic', '796.00'],
      ['ins_plus', '1796.00'],
    ]);
    expect(state().insurance.quotes).toBe(quotes);
    expect(await ancillaries.insurance.quotes()).toBe(quotes);
    expect(paths()).toHaveLength(1);
    await ancillaries.insurance.quotes({ fresh: true });
    expect(paths()).toHaveLength(2);

    server.resetHandlers();
    const viaCatalog = setup();
    const catalog = await viaCatalog.ancillaries.catalog();
    expect(await viaCatalog.ancillaries.insurance.quotes()).toBe(catalog.insurance);
    expect(viaCatalog.paths()).toHaveLength(1);
    expectIssue(await fails(viaCatalog.ancillaries.insurance.quotes(true)), 'options', 'type');
  });

  it('accepts a page of quotes and rejects anything else', async () => {
    const paged = setup({
      extra: [
        msw.get(`${BASE}${ITN}/insurance`, () =>
          HttpResponse.json({ data: { items: [{ id: 'q1' }], hasMore: false } })
        ),
      ],
    });
    expect(await paged.ancillaries.insurance.quotes()).toEqual([{ id: 'q1' }]);
    server.resetHandlers();
    const broken = setup({
      extra: [msw.get(`${BASE}${ITN}/insurance`, () => HttpResponse.json({ data: 'none' }))],
    });
    expect(await fails(broken.ancillaries.insurance.quotes())).toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('adds, replaces and removes insurance, keeping the decision in state', async () => {
    const { ancillaries, t, log, state } = setup();
    await ancillaries.insurance.quotes();
    expect(ancillaries.insurance.decision()).toBe('pending');
    const itinerary = await ancillaries.insurance.add('ins_basic');
    expect(log.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ITN}/insurance`,
      body: { quoteId: 'ins_basic' },
    });
    expect(itinerary.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'ins_basic',
        type: 'insurance',
        quantity: 4,
        price: INR('796.00'),
        detail: 'SafeJourney Basic',
      },
    ]);
    expect(itinerary.price.total).toEqual(INR('32196.00'));
    expect(t.store.get('itinerary.current')).toBe(itinerary);
    expect(ancillaries.insurance.decision()).toBe('added');
    expect(state().insurance).toMatchObject({
      decision: 'added',
      quoteId: 'ins_basic',
      passengerIds: null,
    });
    expect(ancillaries.selected('insurance')).toEqual(itinerary.ancillaries);
    expect(t.emitted('insurance:changed')).toHaveLength(1);
    expect(t.emitted('insurance:changed')[0].payload).toMatchObject({
      action: 'add',
      context: { itineraryId: 'itn_demo' },
      decision: 'added',
      quoteId: 'ins_basic',
      passengerIds: null,
      selected: itinerary.ancillaries,
      total: INR('796.00'),
    });
    expect(t.emitted('ancillaries:changed')).toEqual([]);

    // another quote for some travelers only (ids are canonicalised and de-duplicated)
    const insured = Object.freeze({ passengerIds: Object.freeze(['trv_1', 'pax_2', 'pax_1']) });
    await ancillaries.insurance.add('ins_plus', insured);
    expect(log.at(-1).body).toEqual({ quoteId: 'ins_plus', passengerIds: ['pax_1', 'pax_2'] });
    expect(state().insurance).toMatchObject({
      decision: 'added',
      quoteId: 'ins_plus',
      passengerIds: ['pax_1', 'pax_2'],
    });
    expect(ancillaries.total('insurance')).toEqual(INR('898.00'));

    const removed = await ancillaries.insurance.remove();
    expect(log.at(-1)).toMatchObject({ method: 'DELETE', path: `${ITN}/insurance` });
    expect(removed.ancillaries).toEqual([]);
    expect(ancillaries.insurance.decision()).toBe('pending');
    expect(state().insurance).toMatchObject({ quoteId: null, passengerIds: null });
    expect(t.emitted('insurance:changed').map((e) => e.payload.decision)).toEqual([
      'added',
      'added',
      'pending',
    ]);
  });

  it('records an explicit decline, which also takes the insurance off the cart', async () => {
    const { ancillaries, t, log, state } = setup();
    await ancillaries.insurance.add('ins_basic');
    const result = await ancillaries.insurance.decline();
    expect(result).toBeUndefined();
    expect(log.at(-1)).toMatchObject({ method: 'POST', path: `${ITN}/insurance/decline` });
    expect(log.at(-1).body).toBeUndefined();
    expect(ancillaries.insurance.decision()).toBe('declined');
    expect(state().insurance).toMatchObject({ decision: 'declined', quoteId: null });
    expect(state().selected).toEqual([]);
    expect(t.store.get('itinerary.current.price.total')).toEqual(itineraryFixture.price.total);
    expect(t.emitted('insurance:changed').at(-1).payload).toMatchObject({
      action: 'decline',
      decision: 'declined',
      quoteId: null,
    });
    // a decline survives removing "nothing"; adding later overrides it
    await ancillaries.insurance.remove();
    expect(ancillaries.insurance.decision()).toBe('declined');
    await ancillaries.insurance.add('ins_plus');
    expect(ancillaries.insurance.decision()).toBe('added');
    // removing the insurance line generically reopens the decision
    await ancillaries.remove(state().selected[0].id);
    expect(ancillaries.insurance.decision()).toBe('pending');
    expect(t.emitted('insurance:changed').at(-1).payload).toMatchObject({
      action: 'remove',
      decision: 'pending',
    });
  });

  it('accepts a decline answered without a body', async () => {
    const { ancillaries, state, t, paths } = setup({
      extra: [
        msw.post(`${BASE}${ITN}/insurance/decline`, () => new HttpResponse(null, { status: 204 })),
      ],
    });
    await ancillaries.add({ serviceId: 'svc_carbon' });
    await expect(ancillaries.insurance.decline()).resolves.toBeUndefined();
    expect(state().insurance.decision).toBe('declined');
    expect(state().selected.map((s) => s.type)).toEqual(['carbon_offset']);
    expect(t.emitted('insurance:changed')).toHaveLength(1);
    // no cart in the answer: the event still carries the selection as it stands
    expect(t.emitted('insurance:changed')[0].payload).toMatchObject({
      action: 'decline',
      decision: 'declined',
      selected: state().selected,
      total: INR('150.00'),
    });
    expect(paths().at(-1)).toBe(`POST ${ITN}/insurance/decline`);

    // with an insurance on the cart, the cart without it is asked for
    await ancillaries.insurance.add('ins_basic');
    expect(state().selected.map((s) => s.type)).toEqual(['carbon_offset', 'insurance']);
    await ancillaries.insurance.decline();
    expect(paths().slice(-2)).toEqual([`POST ${ITN}/insurance/decline`, `DELETE ${ITN}/insurance`]);
    expect(state().selected.map((s) => s.type)).toEqual(['carbon_offset']);
    expect(state().insurance).toMatchObject({ decision: 'declined', quoteId: null });
    expect(t.store.get('itinerary.current.price.total')).toEqual(INR('31550.00'));
    expect(t.emitted('insurance:changed').map((e) => e.payload.decision)).toEqual([
      'declined',
      'added',
      'declined',
    ]);
  });

  it('validates an insurance selection', async () => {
    const { ancillaries, paths } = setup();
    await ancillaries.insurance.quotes();
    const add = (...args) => fails(ancillaries.insurance.add(...args));
    expectIssue(await add(), 'quoteId', 'required');
    expectIssue(await add('ins_nope'), 'quoteId', 'unknown_quote');
    expectIssue(await add('ins_basic', { passengerIds: [] }), 'passengerIds', 'type');
    expectIssue(await add('ins_basic', { passengerIds: 'pax_1' }), 'passengerIds', 'type');
    expectIssue(
      await add('ins_basic', { passengerIds: ['pax_1', 'pax_9'] }),
      'passengerIds[1]',
      'unknown_passenger'
    );
    expectIssue(await add('ins_basic', { passengerIds: [''] }), 'passengerIds[0]', 'required');
    expectIssue(await add('ins_basic', 'everyone'), 'options', 'type');
    expect(paths()).toHaveLength(1);

    server.resetHandlers();
    const blind = setup();
    expect(await fails(blind.ancillaries.insurance.add('ins_nope'))).toBeInstanceOf(NotFoundError);
    expect(blind.ancillaries.insurance.decision()).toBe('pending');
  });

  it('takes the decision and the "required" flag the backend reports', async () => {
    const itinerary = clone(itineraryFixture);
    const { ancillaries, db, state } = setup({
      itinerary,
      handlers: { insuranceDecisionRequired: true },
    });
    db.collection('ancillaries.carts').set('itn_demo', {
      insurance: { decision: 'declined', quoteId: null, passengerIds: null },
      conflicts: {},
    });
    await ancillaries.catalog();
    expect(state().insurance).toMatchObject({ decision: 'declined', required: true });
    expect(ancillaries.insurance.decision()).toBe('declined');
  });
});

// ── protections / extras / bundles ───────────────────────────────────────────────────────────────

describe('ancillaries.protections', () => {
  it('lists, adds and removes protection products', async () => {
    const { ancillaries, t, log, state } = setup();
    expect(ancillaries.protections.list()).toEqual([]);
    const catalog = await ancillaries.catalog();
    expect(ancillaries.protections.list()).toEqual(catalog.protections);
    expect(ancillaries.protections.list()).not.toBe(catalog.protections);

    const itinerary = await ancillaries.protections.add('prot_flex');
    expect(log.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ITN}/protections`,
      body: { id: 'prot_flex' },
    });
    const flex = catalog.protections.find((p) => p.id === 'prot_flex');
    expect(itinerary.ancillaries.map((s) => [s.type, s.serviceId])).toEqual([
      ['protection', 'prot_flex'],
    ]);
    expect(itinerary.price.total).toEqual(INR('31999.00'));
    expect(state().protections).toEqual([flex]);
    expect(ancillaries.protections.selected()).toEqual([flex]);
    expect(t.emitted('protections:changed')).toHaveLength(1);
    expect(t.emitted('protections:changed')[0].payload).toMatchObject({
      action: 'add',
      context: { itineraryId: 'itn_demo' },
      id: 'prot_flex',
      protections: [flex],
      selected: itinerary.ancillaries,
      total: INR('599.00'),
    });
    expect(t.emitted('ancillaries:changed')).toEqual([]);

    await ancillaries.protections.add('prot_cfar');
    expect(ancillaries.protections.selected().map((p) => p.type)).toEqual([
      'flexible_ticket',
      'cfar',
    ]);
    expect(ancillaries.total('protection')).toEqual(INR('1498.00'));

    await ancillaries.protections.remove('prot_flex');
    expect(log.at(-1)).toMatchObject({ method: 'DELETE', path: `${ITN}/protections?id=prot_flex` });
    expect(ancillaries.protections.selected().map((p) => p.id)).toEqual(['prot_cfar']);
    expect(t.emitted('protections:changed').at(-1).payload).toMatchObject({
      action: 'remove',
      id: 'prot_flex',
    });
  });

  it('validates the id, locally when the catalogue is loaded', async () => {
    const { ancillaries, paths, state } = setup();
    expectIssue(await fails(ancillaries.protections.add()), 'id', 'required');
    expectIssue(await fails(ancillaries.protections.remove('')), 'id', 'required');
    expect(paths()).toEqual([]);
    // without a catalogue the backend decides, and a selected product is described from its line
    expect(await fails(ancillaries.protections.add('prot_x'))).toBeInstanceOf(NotFoundError);
    await ancillaries.protections.add('prot_baggage');
    expect(state().protections).toEqual([
      {
        id: 'prot_baggage',
        type: 'baggage_protection',
        label: 'baggage_protection',
        price: INR('199.00'),
        terms: '',
      },
    ]);
    const catalog = await ancillaries.catalog();
    expect(state().protections).toEqual([catalog.protections.find((p) => p.id === 'prot_baggage')]);
    const sent = paths().length;
    expectIssue(await fails(ancillaries.protections.add('prot_x')), 'id', 'unknown_protection');
    expect(paths()).toHaveLength(sent);
  });
});

describe('ancillaries.extras / bundles', () => {
  it('lists extras: everything that has no group of its own', async () => {
    const { ancillaries } = setup();
    expect(ancillaries.extras.list()).toEqual([]);
    await ancillaries.catalog();
    expect(ancillaries.extras.list().map((s) => s.id)).toEqual([
      'bag_cabin_3',
      'svc_priority',
      'svc_fast_track',
      'svc_lounge',
      'svc_lounge_sold_out',
      'svc_wifi',
      'svc_carbon',
      'svc_transfer',
    ]);
    expect(ancillaries.extras.list('lounge').map((s) => s.id)).toEqual([
      'svc_lounge',
      'svc_lounge_sold_out',
    ]);
    expect(ancillaries.extras.list('seat')).toEqual([]);
  });

  it('adds and removes an extra', async () => {
    const { ancillaries, t, log, state, paths } = setup();
    await ancillaries.catalog();
    const itinerary = await ancillaries.extras.add('svc_lounge', {
      passengerId: 'pax_1',
      segmentId: 'seg_1',
    });
    expect(log.at(-1).body).toEqual({
      serviceId: 'svc_lounge',
      quantity: 1,
      passengerId: 'pax_1',
      segmentId: 'seg_1',
    });
    await ancillaries.extras.add('svc_transfer', { quantity: 2 });
    await ancillaries.extras.add('svc_carbon');
    await ancillaries.extras.add(
      'svc_fast_track',
      { passengerId: 'pax_2', sliceId: 'slc_1' },
      {
        headers: { 'X-Trace': 'extra' },
      }
    );
    expect(log.at(-1).headers['x-trace']).toBe('extra');
    expect(state().selected.map((s) => s.type)).toEqual([
      'lounge',
      'airport_transfer',
      'carbon_offset',
      'fast_track',
    ]);
    expect(t.emitted('ancillaries:changed').map((e) => e.payload.action)).toEqual([
      'add',
      'add',
      'add',
      'add',
    ]);
    const sent = paths().length;
    expectIssue(
      await fails(ancillaries.extras.add('bag_15', { passengerId: 'pax_1', sliceId: 'slc_1' })),
      'serviceId',
      'wrong_type'
    );
    expectIssue(await fails(ancillaries.extras.add('bdl_value')), 'serviceId', 'wrong_type');
    expectIssue(await fails(ancillaries.extras.add('svc_lounge')), 'passengerId', 'required');
    expectIssue(await fails(ancillaries.extras.add('svc_carbon', 'pax_1')), 'scope', 'type');
    expect(paths()).toHaveLength(sent);

    await ancillaries.extras.remove(itinerary.ancillaries[0].id);
    expect(log.at(-1).method).toBe('DELETE');
    expect(state().selected.map((s) => s.type)).toEqual([
      'airport_transfer',
      'carbon_offset',
      'fast_track',
    ]);
    expect(t.emitted('ancillaries:changed').at(-1).payload.action).toBe('remove');
  });

  it('applies a bundle, replacing the one applied before', async () => {
    const { ancillaries, t, log, state, paths } = setup();
    expect(ancillaries.bundles.list()).toEqual([]);
    const catalog = await ancillaries.catalog();
    expect(ancillaries.bundles.list()).toEqual(catalog.bundles);
    const itinerary = await ancillaries.bundles.apply('bdl_value');
    expect(log.at(-1)).toMatchObject({
      method: 'POST',
      path: `${ITN}/ancillaries`,
      body: { serviceId: 'bdl_value', quantity: 1, replace: true },
    });
    expect(itinerary.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'bdl_value',
        type: 'bundle',
        quantity: 3,
        price: INR('4497.00'),
        detail: 'Value bundle',
      },
    ]);
    await ancillaries.bundles.apply('bdl_comfort');
    expect(state().selected.map((s) => s.serviceId)).toEqual(['bdl_comfort']);
    expect(state().total).toEqual(INR('8397.00'));
    expect(t.emitted('ancillaries:changed').map((e) => e.payload)).toEqual([
      expect.objectContaining({ action: 'bundle', bundleId: 'bdl_value' }),
      expect.objectContaining({ action: 'bundle', bundleId: 'bdl_comfort' }),
    ]);
    const sent = paths().length;
    expectIssue(await fails(ancillaries.bundles.apply()), 'bundleId', 'required');
    expectIssue(await fails(ancillaries.bundles.apply('svc_carbon')), 'bundleId', 'unknown_bundle');
    expect(paths()).toHaveLength(sent);
  });
});

// ── validate ─────────────────────────────────────────────────────────────────────────────────────

describe('ancillaries.validate', () => {
  it('passes an empty selection and an ordinary one', async () => {
    const { ancillaries, paths } = setup();
    expect(ancillaries.validate()).toEqual({ valid: true, issues: [] });
    expect(paths()).toEqual([]);
    await ancillaries.catalog();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_3', seatNumber: '13A' });
    await ancillaries.baggage.set({ passengerId: 'pax_1', sliceId: 'slc_1', serviceId: 'bag_15' });
    await ancillaries.meals.set({
      segmentId: 'seg_1',
      passengerId: 'pax_1',
      serviceId: 'meal_veg',
    });
    await ancillaries.add({
      serviceId: 'svc_wifi',
      passengerId: 'pax_1',
      segmentId: 'seg_1',
      quantity: 2,
    });
    expect(ancillaries.validate()).toEqual({ valid: true, issues: [] });
  });

  it('flags conflicts in the selection', async () => {
    const itinerary = clone(itineraryFixture);
    itinerary.ancillaries = [
      selection('s0', 'seat', { passengerId: 'pax_4', segmentId: 'seg_1', detail: '13A' }),
      selection('s1', 'seat', { passengerId: 'pax_1', segmentId: 'seg_1', detail: '13B' }),
      selection('s2', 'seat', { passengerId: 'trv_1', segmentId: 'seg_1', detail: '13C' }),
      selection('s3', 'seat', { passengerId: 'pax_2', segmentId: 'seg_1', detail: '13C' }),
      selection('s4', 'baggage', { serviceId: 'bag_15', passengerId: 'pax_2', segmentId: 'seg_9' }),
      selection('s5', 'meal', { serviceId: 'meal_veg', passengerId: 'pax_9', segmentId: 'seg_2' }),
      selection('s6', 'baggage', { serviceId: 'bag_15', passengerId: 'pax_3', sliceId: 'slc_9' }),
      selection('s7', 'baggage', { serviceId: 'bag_15', passengerId: 'pax_3', sliceId: 'slc_2' }),
      selection('s8', 'baggage', { serviceId: 'bag_25', passengerId: 'pax_3', segmentId: 'seg_3' }),
      selection('s9', 'meal', { serviceId: 'meal_veg', passengerId: 'pax_2', segmentId: 'seg_2' }),
      selection('s10', 'meal', {
        serviceId: 'meal_child',
        passengerId: 'pax_2',
        segmentId: 'seg_2',
      }),
      selection('s11', 'wifi', {
        serviceId: 'svc_wifi',
        passengerId: 'pax_2',
        segmentId: 'seg_2',
        quantity: 3,
      }),
      selection('s12', 'seat', { passengerId: 'pax_3', segmentId: 'seg_2', detail: '12B' }),
    ];
    const { ancillaries, db } = setup({ itinerary });
    db.collection('selections').set('itn_demo', clone(itinerary.ancillaries));
    const first = ancillaries.validate();
    expect(first.valid).toBe(false);
    const codes = (result) => result.issues.map((i) => `${i.path}:${i.code}`);
    expect(codes(first)).toEqual([
      'selected[0]:seat_for_lap_infant',
      'selected[2]:duplicate_seat',
      'selected[3]:seat_conflict',
      'selected[4].segmentId:segment_not_in_itinerary',
      'selected[5].passengerId:unknown_passenger',
      'selected[6].sliceId:slice_not_in_itinerary',
      'selected[8]:duplicate_baggage',
      'selected[10]:duplicate_meal',
    ]);
    for (const found of first.issues) expect(typeof found.message).toBe('string');

    // with the catalogue and the seat map loaded, more can be checked
    await ancillaries.catalog();
    await ancillaries.seats.map('seg_2');
    expect(codes(ancillaries.validate())).toEqual([
      'selected[0]:seat_for_lap_infant',
      'selected[2]:duplicate_seat',
      'selected[3]:seat_conflict',
      'selected[4].segmentId:segment_not_in_itinerary',
      'selected[5].passengerId:unknown_passenger',
      'selected[6].sliceId:slice_not_in_itinerary',
      'selected[8]:duplicate_baggage',
      'selected[10].passengerId:passenger_not_eligible',
      'selected[10]:duplicate_meal',
      'selected[11].quantity:max_quantity',
      'selected[12]:no_child',
    ]);
  });

  it('flags a pending insurance decision where one is mandatory', async () => {
    const { ancillaries, t } = setup({ handlers: { insuranceDecisionRequired: true } });
    expect(ancillaries.validate().valid).toBe(true);
    await ancillaries.catalog();
    expect(ancillaries.validate()).toEqual({
      valid: false,
      issues: [
        {
          path: 'insurance',
          code: 'insurance_decision_required',
          message: expect.any(String),
        },
      ],
    });
    await ancillaries.insurance.decline();
    expect(ancillaries.validate().valid).toBe(true);
    await ancillaries.insurance.add('ins_basic');
    expect(ancillaries.validate().valid).toBe(true);
    await ancillaries.insurance.remove();
    expect(ancillaries.validate().valid).toBe(false);

    // the host may make it mandatory with a feature flag
    server.resetHandlers();
    const flagged = setup();
    expect(flagged.ancillaries.validate().valid).toBe(true);
    flagged.t.ctx.features.set({ insuranceDecisionRequired: true });
    expect(flagged.ancillaries.validate().issues.map((i) => i.code)).toEqual([
      'insurance_decision_required',
    ]);
    expect(t.emitted('insurance:changed')).toHaveLength(3);
  });
});

// ── post-booking ─────────────────────────────────────────────────────────────────────────────────

describe('ancillaries.withContext', () => {
  it('returns the module itself without a booking and validates the context', () => {
    const { ancillaries } = setup();
    expect(ancillaries.withContext()).toBe(ancillaries);
    expect(ancillaries.withContext(null)).toBe(ancillaries);
    expect(ancillaries.withContext({})).toBe(ancillaries);
    expect(() => ancillaries.withContext('bkg_1')).toThrow(ValidationError);
    expect(() => ancillaries.withContext({ bookingId: 5 })).toThrow(ValidationError);
    expect(() => ancillaries.withContext({ bookingId: ' ' })).toThrow(ValidationError);
    const trip = ancillaries.withContext({ bookingId: 'bkg_1' });
    expect(trip).not.toBe(ancillaries);
    expect(trip.destroy).toBeUndefined();
    expect(Object.keys(trip).sort()).toEqual(
      Object.keys(ancillaries)
        .filter((k) => k !== 'destroy')
        .sort()
    );
    expect(trip.withContext()).toBe(ancillaries);
  });

  it('runs every function against /v1/bookings/{id}, without touching the itinerary', async () => {
    const { ancillaries, t, paths, state, log } = setup();
    const original = t.store.get('itinerary.current');
    const trip = ancillaries.withContext({ bookingId: 'bkg_1' });
    const catalog = await trip.catalog();
    expect(state().context).toEqual({ type: 'booking', id: 'bkg_1' });
    expect(catalog.seatMapsAvailable).toEqual(['seg_1', 'seg_2', 'seg_3']);
    await trip.seats.map('seg_1');
    const seated = await trip.seats.select({
      segmentId: 'seg_1',
      passengerId: 'pax_2',
      seatNumber: '13A',
    });
    expect(seated).toMatchObject({ id: 'bkg_1', status: 'booked' });
    expect(seated.ancillaries.map((s) => s.detail)).toEqual(['13A']);
    await trip.seats.unselect({ segmentId: 'seg_1', passengerId: 'pax_2' });
    await trip.seats.autoAssign({ segmentIds: ['seg_1'] });
    await trip.baggage.set({ passengerId: 'pax_1', sliceId: 'slc_1', serviceId: 'bag_15' });
    await trip.meals.set({ segmentId: 'seg_1', passengerId: 'pax_1', serviceId: 'meal_veg' });
    await trip.extras.add('svc_carbon');
    const added = await trip.add({ serviceId: 'svc_transfer' });
    await trip.remove(added.ancillaries.at(-1).id);
    await trip.bundles.apply('bdl_value');
    await trip.insurance.quotes({ fresh: true });
    await trip.insurance.add('ins_basic');
    await trip.insurance.remove();
    await trip.insurance.decline();
    await trip.protections.add('prot_flex');
    await trip.protections.remove('prot_flex');
    await trip.clear('bundle');

    expect(paths().every((p) => p.split(' ')[1].startsWith(`${BKG}/`))).toBe(true);
    expect(new Set(paths().map((p) => p.split('?')[0].replace(/sel_\d+$/, ':id')))).toEqual(
      new Set([
        `GET ${BKG}/ancillaries`,
        `GET ${BKG}/seatmaps/seg_1`,
        `POST ${BKG}/seats`,
        `DELETE ${BKG}/seats`,
        `POST ${BKG}/seats/auto`,
        `POST ${BKG}/ancillaries`,
        `DELETE ${BKG}/ancillaries/:id`,
        `GET ${BKG}/insurance`,
        `POST ${BKG}/insurance`,
        `DELETE ${BKG}/insurance`,
        `POST ${BKG}/insurance/decline`,
        `POST ${BKG}/protections`,
        `DELETE ${BKG}/protections`,
        `DELETE ${BKG}/ancillaries`,
      ])
    );
    expect(log.every((entry) => entry.headers['x-guest-token'] === TEST_GUEST.guestToken)).toBe(
      true
    );
    expect(trip.selected().map((s) => s.type)).toEqual([
      'seat',
      'seat',
      'seat',
      'baggage',
      'meal',
      'carbon_offset',
    ]);
    expect(trip.insurance.decision()).toBe('declined');
    expect(trip.total()).toEqual(INR('1700.00'));
    expect(trip.validate().valid).toBe(true);
    for (const event of t.emitted('ancillaries:changed')) {
      expect(event.payload.context).toEqual({ bookingId: 'bkg_1' });
    }
    expect(t.emitted('seats:changed')[0].payload.context).toEqual({ bookingId: 'bkg_1' });
    // the cart before purchase is a different one
    expect(t.store.get('itinerary.current')).toBe(original);
    expect(ancillaries.selected()).toEqual([]);
    expect(ancillaries.insurance.decision()).toBe('pending');
    expect(ancillaries.protections.list()).toEqual([]);
    expect(ancillaries.total()).toEqual(INR('0.00'));
  });

  it('keeps one cart in the slice: the last one used', async () => {
    const { ancillaries, paths, state } = setup();
    const trip = ancillaries.withContext({ bookingId: 'bkg_1' });
    await trip.catalog();
    await trip.extras.add('svc_carbon');
    expect(trip.selected()).toHaveLength(1);

    await ancillaries.add({ serviceId: 'svc_transfer' });
    expect(state().context).toEqual({ type: 'itinerary', id: 'itn_demo' });
    expect(state().catalog).toBeNull();
    expect(ancillaries.selected().map((s) => s.type)).toEqual(['airport_transfer']);
    // the bound view no longer has its data in the slice
    expect(trip.selected()).toEqual([]);
    expect(trip.bundles.list()).toEqual([]);
    const sent = paths().length;
    await trip.catalog();
    expect(paths()).toHaveLength(sent + 1);
    expect(state().context).toEqual({ type: 'booking', id: 'bkg_1' });
    // the itinerary's own selections are still readable from the itinerary
    expect(ancillaries.selected().map((s) => s.type)).toEqual(['airport_transfer']);
    const other = ancillaries.withContext({ bookingId: 'bkg_2' });
    expect(other.selected()).toEqual([]);
    await other.catalog();
    expect(state().context).toEqual({ type: 'booking', id: 'bkg_2' });
  });

  it('validates against the booking when the store knows it', async () => {
    const { ancillaries, t, paths } = setup();
    t.store.registerSlice('trips', {
      initial: {
        byId: { bkg_1: { id: 'bkg_1', itinerary: clone(itineraryFixture) } },
        current: null,
      },
    });
    t.store.registerSlice('booking', {
      initial: { current: { id: 'bkg_2', itinerary: { ...clone(itineraryFixture), slots: [] } } },
    });
    const trip = ancillaries.withContext({ bookingId: 'bkg_1' });
    expectIssue(
      await fails(
        trip.seats.select({ segmentId: 'seg_9', passengerId: 'pax_1', seatNumber: '13A' })
      ),
      'segmentId',
      'unknown_segment'
    );
    expectIssue(
      await fails(
        trip.seats.select({ segmentId: 'seg_1', passengerId: 'pax_4', seatNumber: '13A' })
      ),
      'passengerId',
      'infant_on_lap'
    );
    expect(
      trip.seats.canSelect({ number: '1A', available: true, characteristics: [] }, 'pax_4')
    ).toEqual({
      ok: false,
      reason: 'infant_on_lap',
    });
    expect(paths()).toEqual([]);
    const none = await trip.baggage.set({
      passengerId: 'trv_1',
      sliceId: 'slc_1',
      serviceId: null,
    });
    expect(none).toMatchObject({ id: 'itn_demo', ancillaries: [] });
    expect(paths()).toEqual([]);
    // booking.current is consulted too; a booking the store does not know is not validated locally
    const second = ancillaries.withContext({ bookingId: 'bkg_2' });
    expectIssue(await fails(second.seats.map('seg_9')), 'segmentId', 'unknown_segment');
    const third = ancillaries.withContext({ bookingId: 'bkg_3' });
    const nothing = await third.meals.set({
      segmentId: 'seg_1',
      passengerId: 'x',
      serviceId: null,
    });
    expect(nothing).toEqual({ id: 'bkg_3', status: 'booked', ancillaries: [] });
    expect(await fails(third.seats.map('seg_9'))).toBeInstanceOf(NotFoundError);
  });
});

// ── following the itinerary ──────────────────────────────────────────────────────────────────────

describe('ancillaries — itinerary events', () => {
  it('takes the selections of an updated itinerary and drops seat maps of removed segments', async () => {
    const { ancillaries, t, state, setItinerary, paths } = setup();
    const catalog = await ancillaries.catalog();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.map('seg_3');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    await ancillaries.add({ serviceId: 'svc_carbon' });
    const [seat] = state().selected;
    // same flights, one selection less: the catalogue still applies
    const fewer = { ...clone(t.store.get('itinerary.current')), ancillaries: [seat] };
    setItinerary(fewer);
    t.events.emit('itinerary:updated', { itinerary: fewer });
    expect(state().selected).toEqual([seat]);
    expect(state().catalog).toBe(catalog);
    expect(Object.keys(state().seatMapsBySegment)).toEqual(['seg_1', 'seg_3']);

    // the return flights left the cart: their seat maps go, and the catalogue must be reloaded
    const next = clone(fewer);
    next.offers[0].slices = [next.offers[0].slices[0]];
    setItinerary(next);
    t.events.emit('itinerary:updated', { itinerary: next });
    expect(state().selected).toEqual([seat]);
    expect(state().total).toEqual(INR('0.00'));
    expect(Object.keys(state().seatMapsBySegment)).toEqual(['seg_1']);
    expect(state().context).toEqual({ type: 'itinerary', id: 'itn_demo' });
    expect(state().catalog).toBeNull();
    expect(state().insurance.quotes).toBeNull();
    const sent = paths().length;
    await ancillaries.catalog();
    expect(paths()).toHaveLength(sent + 1);

    // without a payload the current itinerary is read; a seat that left the cart is released
    const emptied = { ...clone(next), ancillaries: [] };
    setItinerary(emptied);
    t.events.emit('itinerary:updated');
    expect(state().selected).toEqual([]);
    expect(state().total).toBeNull();
    expect(seatIn(state().seatMapsBySegment.seg_1, '13A').available).toBe(true);
    // an update that says nothing about ancillaries changes nothing
    const before = state();
    const silent = clone(emptied);
    delete silent.ancillaries;
    setItinerary(silent);
    t.events.emit('itinerary:updated', { itinerary: silent });
    expect(state()).toBe(before);
  });

  it('starts over for a new itinerary and resets when the cart is cleared', async () => {
    const { ancillaries, t, state, setItinerary } = setup();
    await ancillaries.catalog();
    await ancillaries.add({ serviceId: 'svc_carbon' });
    const other = { ...clone(itineraryFixture), id: 'itn_other' };
    other.ancillaries = [
      selection('x1', 'seat', { passengerId: 'pax_1', segmentId: 'seg_1', detail: '13A' }),
    ];
    // even before the event the read side follows the current itinerary
    setItinerary(other);
    expect(ancillaries.selected().map((s) => s.id)).toEqual(['x1']);
    expect(ancillaries.extras.list()).toEqual([]);
    t.events.emit('itinerary:created', { itinerary: other });
    expect(state()).toEqual({
      ...INITIAL,
      context: { type: 'itinerary', id: 'itn_other' },
      selected: other.ancillaries,
      total: INR('0.00'),
    });

    t.events.emit('itinerary:cleared', {});
    expect(state()).toEqual(INITIAL);
    t.events.emit('itinerary:cleared', {});
    expect(state()).toEqual(INITIAL);
  });

  it('follows itinerary:priceChanged and drops what was loaded for another passenger mix', async () => {
    const { ancillaries, t, state, setItinerary, paths } = setup();
    const catalog = await ancillaries.catalog();
    await ancillaries.seats.map('seg_1');
    await ancillaries.add({ serviceId: 'svc_carbon' });
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_3', seatNumber: '13A' });
    expect(state().insurance.quotes).toBe(catalog.insurance);
    // a re-price that moved the total (itinerary.reprice): same flights, same travelers
    const repriced = clone(t.store.get('itinerary.current'));
    repriced.price.total = INR('33000.00');
    setItinerary(repriced);
    t.events.emit('itinerary:priceChanged', { itinerary: repriced });
    expect(state().catalog).toBe(catalog);
    expect(state().selected).toHaveLength(2);

    // itinerary.setPassengers(): one adult left, the server dropped the child's seat with the child
    const solo = clone(repriced);
    solo.passengers = { adults: 1, children: 0, infants: 0 };
    solo.slots = [solo.slots[0]];
    solo.travelers = [solo.travelers[0]];
    solo.ancillaries = solo.ancillaries.filter((a) => a.type !== 'seat');
    setItinerary(solo);
    t.events.emit('itinerary:priceChanged', { itinerary: solo });
    expect(state().selected.map((a) => a.type)).toEqual(['carbon_offset']);
    expect(state().total).toEqual(INR('150.00'));
    // quotes are priced per traveler, eligibility depends on the mix: both must be loaded again
    expect(state().catalog).toBeNull();
    expect(state().insurance.quotes).toBeNull();
    // the flights did not change: the seat map stays, without the seat that was given up
    expect(Object.keys(state().seatMapsBySegment)).toEqual(['seg_1']);
    expect(seatIn(state().seatMapsBySegment.seg_1, '13A').available).toBe(true);
    const sent = paths().length;
    await ancillaries.insurance.quotes();
    expect(paths().slice(sent)).toEqual([`GET ${ITN}/insurance`]);
  });

  it('notices at the next call that the cart changed, even when no event said so', async () => {
    const { ancillaries, state, setItinerary, paths } = setup();
    const catalog = await ancillaries.catalog();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.map('seg_3');
    // same cart id, other travelers and flights, and nobody told the module
    const next = clone(itineraryFixture);
    next.slots = next.slots.slice(0, 2);
    next.travelers = next.travelers.slice(0, 2);
    next.offers[0].slices = [next.offers[0].slices[0]];
    setItinerary(next);
    const sent = paths().length;
    const fresh = await ancillaries.catalog();
    expect(paths().slice(sent)).toEqual([`GET ${ITN}/ancillaries`]);
    expect(fresh).not.toBe(catalog);
    expect(state().catalog).toBe(fresh);
    expect(Object.keys(state().seatMapsBySegment)).toEqual(['seg_1']);
  });

  it('ignores the event of a cart that is not the current one', async () => {
    const { ancillaries, t, state } = setup();
    await ancillaries.catalog();
    await ancillaries.add({ serviceId: 'svc_carbon' });
    const before = state();
    const stranger = { ...clone(itineraryFixture), id: 'itn_old', ancillaries: [] };
    t.events.emit('itinerary:updated', { itinerary: stranger });
    t.events.emit('itinerary:priceChanged', { itinerary: stranger });
    expect(state()).toBe(before);
    expect(ancillaries.selected()).toHaveLength(1);
  });

  it('leaves a slice that describes a booking alone', async () => {
    const { ancillaries, t, state } = setup();
    await ancillaries.withContext({ bookingId: 'bkg_1' }).catalog();
    const before = state();
    t.events.emit('itinerary:updated', { itinerary: clone(itineraryFixture) });
    t.events.emit('itinerary:created', { itinerary: { ...clone(itineraryFixture), id: 'itn_2' } });
    t.events.emit('itinerary:cleared', {});
    expect(state()).toBe(before);
  });

  it('adopts a slice another module reset or filled, and a new itinerary on first use', async () => {
    const { ancillaries, t, state, setItinerary, db } = setup();
    await ancillaries.catalog();
    await ancillaries.add({ serviceId: 'svc_carbon' });
    // the itinerary module replaced the cart without telling
    const other = { ...clone(itineraryFixture), id: 'itn_other' };
    other.ancillaries = [selection('y1', 'meal', { passengerId: 'pax_1', segmentId: 'seg_1' })];
    db.collection('selections').set('itn_other', clone(other.ancillaries));
    setItinerary(other);
    const catalog = await ancillaries.catalog();
    expect(state()).toMatchObject({
      context: { type: 'itinerary', id: 'itn_other' },
      catalog,
      selected: other.ancillaries,
    });
    // ... or reset the slice (docs: itinerary.create resets `ancillaries`)
    t.store.reset('ancillaries');
    expect(ancillaries.selected()).toEqual(other.ancillaries);
    await ancillaries.add({ serviceId: 'svc_carbon' });
    expect(state().context).toEqual({ type: 'itinerary', id: 'itn_other' });
    expect(state().selected.map((s) => s.type)).toEqual(['meal', 'carbon_offset']);
  });
});

// ── ordering ─────────────────────────────────────────────────────────────────────────────────────

describe('ancillaries — changes are sent one at a time', () => {
  it('sends the second change after the first has been answered', async () => {
    const { ancillaries, t, state } = setup({ real: true, handlers: { delayMs: 15 } });
    const first = ancillaries.add({ serviceId: 'svc_carbon' });
    const second = ancillaries.add({ serviceId: 'svc_transfer' });
    const third = ancillaries.seats.select({
      segmentId: 'seg_1',
      passengerId: 'pax_2',
      seatNumber: '13A',
    });
    const results = await Promise.all([first, second, third]);
    expect(results.map((r) => r.ancillaries.length)).toEqual([1, 2, 3]);
    const order = t
      .emitted('http:*')
      .filter((e) => e.type === 'http:request' || e.type === 'http:response')
      .map((e) => e.type);
    expect(order).toEqual([
      'http:request',
      'http:response',
      'http:request',
      'http:response',
      'http:request',
      'http:response',
    ]);
    expect(state().selected.map((s) => s.type)).toEqual([
      'carbon_offset',
      'airport_transfer',
      'seat',
    ]);
  });

  it('never repeats a change the backend failed, whatever the retry budget', async () => {
    // production default: 2 retries — for idempotent requests only (`real`: a failed connection
    // must reach the module as fetch reports it)
    const { ancillaries, t, paths, state } = setup({
      real: true,
      config: { retries: 2 },
      extra: [
        msw.post(`${BASE}${ITN}/ancillaries`, () => problemAnswer(503, 'UNAVAILABLE')),
        msw.post(`${BASE}${ITN}/seats`, () => HttpResponse.error()),
        msw.post(`${BASE}${ITN}/insurance`, () => problemAnswer(503, 'UNAVAILABLE')),
        msw.post(`${BASE}${ITN}/protections`, () => problemAnswer(503, 'UNAVAILABLE')),
        msw.delete(`${BASE}${ITN}/ancillaries/sel_9`, () => problemAnswer(503, 'UNAVAILABLE')),
      ],
    });
    const added = await fails(ancillaries.add({ serviceId: 'svc_carbon' }));
    expect(added).toBeInstanceOf(ApiError);
    expect(added.status).toBe(503);
    const seat = await fails(
      ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' })
    );
    expect(seat).toBeInstanceOf(NetworkError);
    expect((await fails(ancillaries.insurance.add('ins_basic'))).status).toBe(503);
    expect((await fails(ancillaries.protections.add('prot_flex'))).status).toBe(503);
    expect((await fails(ancillaries.remove('sel_9'))).status).toBe(503);
    expect(paths()).toEqual([
      `POST ${ITN}/ancillaries`,
      `POST ${ITN}/seats`,
      `POST ${ITN}/insurance`,
      `POST ${ITN}/protections`,
      `DELETE ${ITN}/ancillaries/sel_9`,
    ]);
    expect(t.emitted('http:retry')).toEqual([]);
    // nothing was assumed about the outcome
    expect(state().selected).toEqual([]);
    expect(state().insurance.decision).toBe('pending');
    expect(t.store.get('itinerary.current.price.total')).toEqual(itineraryFixture.price.total);
    for (const name of ['ancillaries', 'seats', 'insurance', 'protections']) {
      expect(t.emitted(`${name}:changed`)).toEqual([]);
    }
  });

  it('does not let a failed change block the next ones', async () => {
    const { ancillaries, state } = setup();
    const failed = fails(ancillaries.add({ serviceId: 'svc_nope' }));
    const invalid = fails(ancillaries.remove(''));
    const fine = ancillaries.add({ serviceId: 'svc_carbon' });
    expect(await failed).toBeInstanceOf(NotFoundError);
    expect(await invalid).toBeInstanceOf(ValidationError);
    expect((await fine).ancillaries).toHaveLength(1);
    expect(state().selected).toHaveLength(1);
  });
  it('drops the answer for a cart that was replaced while the request was in flight', async () => {
    const { ancillaries, t, state, setItinerary } = setup({
      real: true,
      handlers: { delayMs: 30 },
    });
    const pending = ancillaries.add({ serviceId: 'svc_carbon' });
    for (let i = 0; i < 200 && t.http.inflight() < 1; i += 1) await pause(1);
    expect(t.http.inflight()).toBe(1);
    // the itinerary module starts a new cart meanwhile: new itinerary, `ancillaries` reset
    const other = { ...clone(itineraryFixture), id: 'itn_other' };
    setItinerary(other);
    t.store.reset('ancillaries');
    const answer = await pending;
    // the caller gets what the server said about the old cart; the new cart is untouched
    expect(answer.id).toBe('itn_demo');
    expect(answer.ancillaries).toHaveLength(1);
    expect(state()).toEqual(INITIAL);
    expect(t.store.get('itinerary.current')).toEqual(other);
    expect(ancillaries.selected()).toEqual([]);
    expect(t.emitted('ancillaries:changed')[0].payload.context).toEqual({
      itineraryId: 'itn_demo',
    });
  });
});

// ── answers that were overtaken ──────────────────────────────────────────────────────────────────

describe('ancillaries — answers that were overtaken', () => {
  const oneWay = () => {
    const itinerary = clone(itineraryFixture);
    itinerary.offers[0].slices = [itinerary.offers[0].slices[0]];
    return itinerary;
  };

  it('does not write an answer that arrives after the cart was cleared', async () => {
    const g = gate();
    const { ancillaries, t, state, setItinerary } = setup({
      extra: [holdRequest('post', `${ITN}/ancillaries`, g)],
    });
    const pending = ancillaries.add({ serviceId: 'svc_carbon' });
    await inFlight(t);
    // itinerary.clear(): no current cart any more, `ancillaries` reset, itinerary:cleared
    setItinerary(null);
    t.store.reset('ancillaries');
    t.events.emit('itinerary:cleared', {});
    g.open();
    // the caller hears what the server did to the old cart; nothing of it reaches the state
    const answer = await pending;
    expect(answer.id).toBe('itn_demo');
    expect(answer.ancillaries).toHaveLength(1);
    expect(state()).toEqual(INITIAL);
    expect(t.store.get('itinerary.current')).toBeNull();
    expect(ancillaries.selected()).toEqual([]);
    expect(ancillaries.total()).toEqual({ amount: '0.00', currency: 'XXX' });
    expect(ancillaries.validate()).toEqual({ valid: true, issues: [] });
  });

  it('shows nothing of a cart that is gone, whatever the slice still holds', async () => {
    const { ancillaries, state, setItinerary } = setup();
    await ancillaries.catalog();
    await ancillaries.add({ serviceId: 'svc_carbon' });
    // the cart disappears without the slice being reset (no event reached the module)
    setItinerary(null);
    expect(state().selected).toHaveLength(1);
    expect(ancillaries.selected()).toEqual([]);
    expect(ancillaries.extras.list()).toEqual([]);
    expect(ancillaries.summary().items).toEqual([]);
    expectIssue(await fails(ancillaries.add({ serviceId: 'svc_carbon' })), 'itinerary', 'required');
  });

  it('does not cache a catalogue or quotes that were asked for before the flights changed', async () => {
    const g = gate();
    const { ancillaries, t, state, setItinerary, paths } = setup({
      extra: [
        holdRequest('get', `${ITN}/ancillaries`, g),
        holdRequest('get', `${ITN}/insurance`, g),
      ],
    });
    const catalog = ancillaries.catalog();
    const quotes = ancillaries.insurance.quotes();
    await inFlight(t, 2);
    // itinerary.removeOffer(): the return flights leave the cart while both loads are on their way
    const next = oneWay();
    setItinerary(next);
    t.events.emit('itinerary:updated', { itinerary: next, reason: 'offers' });
    g.open();
    // the callers get what they asked for ...
    expect((await catalog).seatMapsAvailable).toEqual(['seg_1', 'seg_2', 'seg_3']);
    expect(await quotes).toHaveLength(2);
    // ... but an answer about flights the cart no longer has is not kept
    expect(state().catalog).toBeNull();
    expect(state().insurance.quotes).toBeNull();
    expect(ancillaries.extras.list()).toEqual([]);
    expect(state().context).toEqual({ type: 'itinerary', id: 'itn_demo' });
    const sent = paths().length;
    const fresh = await ancillaries.catalog();
    expect(paths()).toHaveLength(sent + 1);
    expect(state().catalog).toBe(fresh);
    expect(await ancillaries.catalog()).toBe(fresh);
    expect(paths()).toHaveLength(sent + 1);
  });

  it('does not keep the seat map of a segment that left the cart meanwhile', async () => {
    const g = gate();
    const { ancillaries, t, state, setItinerary } = setup({
      extra: [holdRequest('get', `${ITN}/seatmaps/seg_3`, g)],
    });
    await ancillaries.seats.map('seg_1');
    const pending = ancillaries.seats.map('seg_3');
    await inFlight(t);
    const next = oneWay();
    setItinerary(next);
    t.events.emit('itinerary:updated', { itinerary: next, reason: 'offers' });
    g.open();
    expect((await pending).segmentId).toBe('seg_3');
    expect(Object.keys(state().seatMapsBySegment)).toEqual(['seg_1']);
    expectIssue(await fails(ancillaries.seats.map('seg_3')), 'segmentId', 'unknown_segment');
  });

  it('does not let a seat map that is older than the selection bring a released seat back', async () => {
    const g = gate();
    const drawn = gate();
    const backend = { db: undefined, hold: false, answer: undefined };
    const s = setup({
      extra: [
        // once armed: the backend answers at once, only the delivery waits for the gate
        msw.get(`${BASE}${ITN}/seatmaps/seg_1`, async ({ request }) => {
          if (!backend.hold) return undefined;
          const answer = await getResponse(createHandlers({ db: backend.db }), request.clone());
          backend.answer = await answer.clone().json();
          drawn.open();
          await g.held;
          return answer;
        }),
      ],
    });
    backend.db = s.db;
    const { ancillaries, state } = s;
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_3', seatNumber: '13B' });
    backend.hold = true;
    const late = ancillaries.seats.map('seg_1', { fresh: true });
    await drawn.held;
    // the map on its way shows 13A as held by pax_2 ...
    expect(seatIn(backend.answer.data, '13A')).toMatchObject({
      available: false,
      selectedBy: 'pax_2',
    });
    // ... and meanwhile pax_2 gives the seat back
    await ancillaries.seats.unselect({ segmentId: 'seg_1', passengerId: 'pax_2' });
    expect(seatIn(state().seatMapsBySegment.seg_1, '13A').available).toBe(true);
    g.open();
    const map = await late;
    expect(state().seatMapsBySegment.seg_1).toBe(map);
    expect(seatIn(map, '13A').available).toBe(true);
    expect(seatIn(map, '13A').selectedBy).toBeUndefined();
    // what the cart still holds, and what others hold, is shown as the server said
    expect(seatIn(map, '13B')).toMatchObject({ available: false, selectedBy: 'pax_3' });
    expect(seatIn(map, '10C').available).toBe(false);
    expect(ancillaries.seats.canSelect(seatIn(map, '13A'), 'pax_1', 'seg_1')).toEqual({ ok: true });
  });

  it('takes a seat map at its word while the selection did not move', async () => {
    const { ancillaries, state, db } = setup();
    await ancillaries.seats.map('seg_1');
    // another tab of the same cart took a seat: only the server knows
    db.collection('selections').set('itn_demo', [
      selection('x1', 'seat', { passengerId: 'pax_2', segmentId: 'seg_1', detail: '14C' }),
    ]);
    const map = await ancillaries.seats.map('seg_1', { fresh: true });
    expect(seatIn(map, '14C')).toMatchObject({ available: false, selectedBy: 'pax_2' });
    expect(state().selected).toEqual([]);
  });

  it('announces no group it cannot tell apart when the slice has moved to another cart', async () => {
    const g = gate();
    const { ancillaries, t, state } = setup({
      extra: [holdRequest('post', `${ITN}/ancillaries`, g)],
    });
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    await ancillaries.protections.add('prot_flex');
    const pending = ancillaries.add({ serviceId: 'svc_carbon' });
    await inFlight(t);
    // a trip page takes the slice over while the change of the itinerary is still on its way
    await ancillaries.catalog({ context: { bookingId: 'bkg_1' } });
    g.open();
    const itinerary = await pending;
    expect(state().context).toEqual({ type: 'booking', id: 'bkg_1' });
    expect(state().selected).toEqual([]);
    // the itinerary itself took the answer, and it is what the read side shows
    expect(t.store.get('itinerary.current')).toBe(itinerary);
    expect(itinerary.ancillaries.map((a) => a.type)).toEqual([
      'seat',
      'protection',
      'carbon_offset',
    ]);
    expect(ancillaries.selected()).toEqual(itinerary.ancillaries);
    // one seat and one protection event from before; the add touched neither group
    expect(t.emitted('ancillaries:changed')).toHaveLength(1);
    expect(t.emitted('seats:changed')).toHaveLength(1);
    expect(t.emitted('protections:changed')).toHaveLength(1);
    expect(t.emitted('insurance:changed')).toEqual([]);
  });
});

// ── access gating ────────────────────────────────────────────────────────────────────────────────

describe('ancillaries — access', () => {
  const guestSession = () =>
    msw.post(`${BASE}/v1/sessions/guest`, () =>
      HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' })
    );

  it("is 'guest' level by default: an anonymous caller gets a guest session first", async () => {
    const { ancillaries, t, log, paths } = setup({
      guest: false,
      real: true,
      extra: [guestSession()],
    });
    for (const key of ['catalog', 'add', 'seats.select', 'insurance.decline', 'bundles.apply']) {
      expect(t.access.levelOf(`ancillaries.${key}`)).toBe('guest');
    }
    expect(t.auth.isGuest()).toBe(false);
    const itinerary = await ancillaries.add({ serviceId: 'svc_carbon' });
    expect(itinerary.ancillaries).toHaveLength(1);
    expect(paths()).toEqual(['POST /v1/sessions/guest', `POST ${ITN}/ancillaries`]);
    expect(log[1].headers['x-guest-token']).toBe('gt_new');
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    // the session is reused by the nested groups
    await ancillaries.seats.map('seg_1');
    await ancillaries.withContext({ bookingId: 'bkg_1' }).insurance.quotes();
    expect(paths().filter((p) => p === 'POST /v1/sessions/guest')).toHaveLength(1);
  });

  it('keeps the read helpers synchronous and network-free for an anonymous caller', () => {
    const itinerary = clone(itineraryFixture);
    itinerary.ancillaries = [
      selection('s1', 'seat', { passengerId: 'pax_1', segmentId: 'seg_1', detail: '13A' }),
    ];
    const { ancillaries, t, paths } = setup({ guest: false, itinerary });
    const trip = ancillaries.withContext({ bookingId: 'bkg_1' });
    for (const api of [ancillaries, trip]) {
      expect(Array.isArray(api.selected())).toBe(true);
      expect(api.total()).toMatchObject({ amount: '0.00' });
      expect(api.summary().items).toBeInstanceOf(Array);
      expect(api.validate().valid).toBe(true);
      expect(api.seats.selection()).toBeInstanceOf(Array);
      expect(
        api.seats.canSelect({ number: '1A', available: true, characteristics: [] }, 'pax_1')
      ).toEqual({
        ok: true,
      });
      expect(api.baggage.options()).toEqual([]);
      expect(api.baggage.selection()).toEqual([]);
      expect(api.meals.options('seg_1')).toEqual([]);
      expect(api.meals.selection()).toEqual([]);
      expect(api.insurance.decision()).toBe('pending');
      expect(api.protections.list()).toEqual([]);
      expect(api.protections.selected()).toEqual([]);
      expect(api.extras.list()).toEqual([]);
      expect(api.bundles.list()).toEqual([]);
    }
    expect(ancillaries.selected().map((s) => s.id)).toEqual(['s1']);
    expect(paths()).toEqual([]);
    expect(t.auth.isGuest()).toBe(false);
    expect(t.emitted('auth:*')).toEqual([]);
  });

  it('never triggers a gated sibling getter from a read helper', async () => {
    // an itinerary module that guards `current` like everything else ('guest' by default)
    const current = vi.fn(() => null);
    const { ancillaries, t, paths } = setup({
      guest: false,
      modules: { itinerary: (ctx) => ctx.access.wrap('itinerary', { current, destroy() {} }) },
    });
    expect(ancillaries.total()).toEqual(INR('0.00'));
    expect(ancillaries.validate().valid).toBe(true);
    expect(ancillaries.selected()).toEqual([]);
    // the store answered; the guarded getter (which would start a guest login) was not called
    expect(current).not.toHaveBeenCalled();
    expect(paths()).toEqual([]);
    expect(t.emitted('auth:*')).toEqual([]);
    // with a session the getter is the source
    await t.asGuest();
    expect(ancillaries.selected()).toEqual([]);
    expect(current).toHaveBeenCalled();
    expectIssue(await fails(ancillaries.catalog()), 'itinerary', 'required');
    t.access.setPolicy({ rules: { 'itinerary.*': 'auth', 'ancillaries.*': 'guest' } });
    current.mockClear();
    expect(ancillaries.total()).toEqual(INR('0.00'));
    expect(current).not.toHaveBeenCalled();
    expect(t.emitted('auth:required')).toEqual([]);
  });

  it("rejects an anonymous caller with AuthError and auth:required when the policy says 'auth'", async () => {
    const { ancillaries, t, paths, log } = setup({
      guest: false,
      config: { access: { rules: { 'ancillaries.*': 'auth' } } },
    });
    const error = await fails(ancillaries.add({ serviceId: 'svc_carbon' }));
    expect(error).toBeInstanceOf(AuthError);
    expect(error).toMatchObject({ reason: 'unauthenticated', key: 'ancillaries.add' });
    const nested = await fails(
      ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' })
    );
    expect(nested).toBeInstanceOf(AuthError);
    const bound = await fails(ancillaries.withContext({ bookingId: 'bkg_1' }).catalog());
    expect(bound).toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual([
      'ancillaries.add',
      'ancillaries.seats.select',
      'ancillaries.catalog',
    ]);
    expect(paths()).toEqual([]);
    // the read helpers are not gated
    expect(ancillaries.selected()).toEqual([]);
    expect(ancillaries.validate().valid).toBe(true);

    t.authenticateAs();
    const itinerary = await ancillaries.add({ serviceId: 'svc_carbon' });
    expect(itinerary.ancillaries).toHaveLength(1);
    expect(log[0].headers.authorization).toBe(`Bearer ${TEST_TOKENS.accessToken}`);
  });

  it('maps a 401 of the backend to AuthError', async () => {
    const { ancillaries } = setup({
      extra: [
        msw.get(`${BASE}${ITN}/ancillaries`, () =>
          HttpResponse.json(
            {
              type: 'https://api.ota.com/problems/forbidden',
              title: 'Forbidden',
              status: 403,
              code: 'FORBIDDEN',
            },
            { status: 403, headers: { 'Content-Type': 'application/problem+json' } }
          )
        ),
      ],
    });
    const error = await fails(ancillaries.catalog());
    expect(error).toBeInstanceOf(AuthError);
    expect(error.reason).toBe('forbidden');
  });
});

// ── lifecycle ────────────────────────────────────────────────────────────────────────────────────

describe('ancillaries.destroy', () => {
  it('drops its listeners, aborts what is in flight and refuses further requests', async () => {
    server.use(...createHandlers({ delayMs: 200 }));
    const t = createTestContext({
      guest: true,
      modules: { itinerary: { current: () => clone(itineraryFixture) } },
    });
    cleanup.push(t);
    const count = () =>
      ['itinerary:created', 'itinerary:updated', 'itinerary:priceChanged', 'itinerary:cleared'].map(
        (e) => t.events.listenerCount(e)
      );
    const baseline = count();
    const ancillaries = createAncillariesModule(t.ctx);
    expect(count()).toEqual(baseline.map((n) => n + 1));

    const inFlight = fails(ancillaries.catalog());
    const queued = fails(ancillaries.add({ serviceId: 'svc_carbon' }));
    const behind = fails(ancillaries.add({ serviceId: 'svc_transfer' }));
    for (let i = 0; i < 200 && t.http.inflight() < 2; i += 1) await pause(1);
    expect(t.http.inflight()).toBe(2);
    ancillaries.destroy();
    expect(count()).toEqual(baseline);
    for (const error of [await inFlight, await queued, await behind]) {
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(t.http.inflight()).toBe(0);
    expect(t.store.get('ancillaries').catalog).toBeNull();

    const later = await fails(ancillaries.catalog());
    expect(later).toBeInstanceOf(AbortError);
    expect(later.reason).toBe('destroyed');
    expect((await fails(ancillaries.seats.autoAssign())).reason).toBe('destroyed');
    expect((await fails(ancillaries.insurance.decline())).reason).toBe('destroyed');
    expect((await fails(ancillaries.withContext({ bookingId: 'b' }).catalog())).reason).toBe(
      'destroyed'
    );
    // events are ignored, the read side keeps working, destroy is idempotent
    t.events.emit('itinerary:cleared', {});
    expect(ancillaries.selected()).toEqual([]);
    expect(() => ancillaries.destroy()).not.toThrow();
  });

  it('does not apply an answer that arrives after destroy()', async () => {
    const { ancillaries, t, state } = setup({ real: true, handlers: { delayMs: 30 } });
    // a request under the caller's own tag is not aborted with the module's
    const pending = fails(ancillaries.add({ serviceId: 'svc_carbon' }, { tag: 'mine' }));
    for (let i = 0; i < 200 && t.http.inflight('mine') < 1; i += 1) await pause(1);
    ancillaries.destroy();
    expect(t.http.inflight('mine')).toBe(1);
    const error = await pending;
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('destroyed');
    expect(state().selected).toEqual([]);
    expect(t.store.get('itinerary.current.ancillaries')).toEqual([]);
    expect(t.emitted('ancillaries:changed')).toEqual([]);
  });

  it('starts no timer of its own: nothing is pending after a full flow or after destroy', async () => {
    vi.useFakeTimers({ toFake: FAKE_TIMERS });
    vi.setSystemTime(new Date('2027-01-15T05:00:00Z'));
    const { ancillaries, t, state } = setup();
    await ancillaries.catalog();
    await ancillaries.seats.map('seg_1');
    await ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    await fails(
      ancillaries.seats.select({ segmentId: 'seg_1', passengerId: 'pax_1', seatNumber: '12A' })
    );
    await ancillaries.baggage.set({ passengerId: 'pax_1', sliceId: 'slc_1', serviceId: 'bag_15' });
    await ancillaries.insurance.decline();
    await ancillaries.withContext({ bookingId: 'bkg_1' }).seats.autoAssign();
    expect(state().context).toEqual({ type: 'booking', id: 'bkg_1' });
    expect(vi.getTimerCount()).toBe(0);
    // time passing changes nothing: there is no poller and no expiry in this module
    const before = state();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(state()).toBe(before);
    expect(t.http.inflight()).toBe(0);
    ancillaries.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is destroyed with the context that owns it', async () => {
    const { ancillaries, t } = setup();
    await ancillaries.catalog();
    t.destroy();
    expect((await fails(ancillaries.catalog({ fresh: true }))).reason).toBe('destroyed');
  });
});
