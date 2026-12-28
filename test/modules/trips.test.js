// Tests for src/modules/trips.js: every documented function of `client.trips` against the MSW
// handlers of src/mock/handlers/trips.js (the Amadeus-shaped order routes, owned by the booking
// handlers, are answered inline from the order fixtures) — happy paths, local validation, problem
// documents mapped to SdkError subclasses, events, slice transitions, quote expiry timers, sibling
// delegation (booking, search, ancillaries, payments port), access gating, session changes and
// destroy() — plus what must never happen: a superseded read taking over the store, a confirm sent
// or paid twice, a confirm without the money, an order change reported as done that was not sent,
// a trip reaching the HTTP cache, anything stored or announced after destroy / a change of user.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { http, HttpResponse, delay, getResponse } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_TOKENS, TEST_USER } from '../helpers/ctx.js';
import { createTripsModule } from '../../src/modules/trips.js';
import { createHandlers } from '../../src/mock/handlers/trips.js';
import { createMockDb } from '../../src/mock/db.js';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  NotFoundError,
  OfferExpiredError,
  OfferUnavailableError,
  PaymentError,
  RateLimitError,
  ServicingError,
  UnprocessableError,
  UnsupportedError,
  ValidationError,
} from '../../src/errors/index.js';
import ticketedOrder from '../../src/mock/fixtures/amadeus/order-ticketed.json';
import heldOrder from '../../src/mock/fixtures/amadeus/order-held.json';
import byReferenceOrder from '../../src/mock/fixtures/amadeus/order-by-reference.json';
import searchOneWay from '../../src/mock/fixtures/amadeus/search-oneway-out.json';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TKT = ticketedOrder.data.id;
const HLD = heldOrder.data.id;
const enc = encodeURIComponent;
const ORDERS = '/v1/booking/flight-orders';
const TOTAL = { amount: '32017.54', currency: 'INR' };
const FAKE_TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'];
/** A GSTIN whose check digit is right (the one of the order fixture is not). */
const GSTIN = '06AABCA1234F1ZD';

/** Contexts built by a test, destroyed afterwards. */
const open = [];

afterEach(() => {
  while (open.length) open.pop().destroy();
  vi.useRealTimers();
});

/** RFC 9457 problem response for an inline handler. */
function problem(status, code, extensions = {}) {
  return HttpResponse.json(
    {
      type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
      title: code,
      status,
      detail: `mock ${code}`,
      code,
      requestId: 'req_inline',
      ...extensions,
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } }
  );
}

/** The order a booking id stands for in these tests (the fixture ids, else the ticketed order). */
function orderEnvelope(id, meta) {
  const fixture = id === HLD ? heldOrder : ticketedOrder;
  const body = {
    data: { ...structuredClone(fixture.data), id },
    dictionaries: fixture.dictionaries,
  };
  if (meta) body.meta = meta;
  return body;
}

/**
 * The order routes of the booking handlers, answered inline: `GET` / `PATCH` / `DELETE
 * /v1/booking/flight-orders/{id}` and the by-reference lookup.
 * @param {{ meta?: (id: string) => object|undefined }} [options]
 */
function orderRoutes(options = {}) {
  const metaOf = (id) => (options.meta ? options.meta(id) : undefined);
  return [
    http.get(`${BASE}${ORDERS}/by-reference`, ({ request }) => {
      const reference = new URL(request.url).searchParams.get('reference');
      if (reference !== 'Q8ZX4M') return HttpResponse.json({ data: [] });
      // the facade verifies the surname and grants a token scoped to the booking
      const body = structuredClone(byReferenceOrder);
      body.meta = { ...body.meta, accessToken: 'bt_granted' };
      return HttpResponse.json(body);
    }),
    http.get(`${BASE}${ORDERS}/:id`, ({ params }) => {
      const id = String(params.id);
      if (id === 'bkg_missing') return problem(404, 'NOT_FOUND');
      return HttpResponse.json(orderEnvelope(id, metaOf(id)));
    }),
    http.patch(`${BASE}${ORDERS}/:id`, async ({ params, request }) => {
      const id = String(params.id);
      if (id === 'bkg_restricted') {
        return problem(409, 'SERVICING_NOT_ALLOWED', {
          action: 'update_contact',
          reason: 'not_allowed',
        });
      }
      const patch = (await request.json()).data;
      const body = orderEnvelope(id, metaOf(id));
      // Amadeus applies the patch at once and answers the whole order
      for (const traveler of patch.travelers || []) {
        const target = body.data.travelers.find((t) => t.id === traveler.id);
        if (target && traveler.documents) target.documents = traveler.documents;
      }
      if (patch.contacts) {
        body.data.contacts = [
          ...patch.contacts,
          ...body.data.contacts.filter((c) => !patch.contacts.some((p) => p.purpose === c.purpose)),
        ];
      }
      return HttpResponse.json(body);
    }),
    http.delete(`${BASE}${ORDERS}/:id`, () => new HttpResponse(null, { status: 204 })),
  ];
}

/**
 * A `fetch` that asks the handlers directly instead of going through the MSW server. Node's own
 * fetch arms timers of its own (connection pool), which would be counted by `vi.getTimerCount()`:
 * the tests that count timers use this transport, so that only the SDK's timers exist.
 * @param {import('msw').RequestHandler[]} handlers
 * @returns {typeof fetch}
 */
function directFetch(handlers) {
  return (input, init = {}) =>
    new Promise((resolve, reject) => {
      const { signal } = init;
      const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      if (signal) {
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener('abort', abort, { once: true });
      }
      getResponse(handlers, new Request(input, init)).then(
        (response) =>
          response ? resolve(response) : reject(new TypeError(`No handler for ${String(input)}`)),
        reject
      );
    });
}

/**
 * The timers handed to a context, counted: `live.size` is the number of timers the SDK (module and
 * HTTP client) has pending. They resolve the globals at call time, so `vi.useFakeTimers()` drives
 * them — and, unlike `vi.getTimerCount()`, the count ignores the timers Node's own fetch arms for
 * its connection pool while a test runs.
 */
function trackedTimers() {
  const live = new Set();
  const track = (arm) => (fn, ms) => {
    const handle = arm(() => {
      if (arm === globalThis.setTimeout) live.delete(handle);
      fn();
    }, ms);
    live.add(handle);
    return handle;
  };
  return {
    live,
    timers: {
      setTimeout: (fn, ms) => track(globalThis.setTimeout)(fn, ms),
      clearTimeout: (handle) => {
        live.delete(handle);
        globalThis.clearTimeout(handle);
      },
      setInterval: (fn, ms) => track(globalThis.setInterval)(fn, ms),
      clearInterval: (handle) => {
        live.delete(handle);
        globalThis.clearInterval(handle);
      },
    },
  };
}

/**
 * A module on a fresh context, talking to a fresh mock backend. Every request that reaches the
 * network is logged (`log`) with its headers and body.
 * @param {{ backend?: object, orders?: object|false, at?: number, authenticated?: boolean,
 *   guest?: boolean, modules?: object, payments?: object, config?: object, extra?: any[],
 *   seed?: (db: any) => void, direct?: boolean }} [options]
 *   `extra`: handlers that take precedence over the backend (and are still logged); `direct`:
 *   bypass the MSW server (see `directFetch`).
 */
function setup(options = {}) {
  const { backend, orders, at = NOW, extra = [], seed, direct = false, ...rest } = options;
  const clock = { t: at };
  const db = createMockDb({ now: () => clock.t });
  if (seed) seed(db);
  const log = [];
  const spy = http.all(`${BASE}/*`, async ({ request }) => {
    const url = new URL(request.url);
    const text = await request.clone().text();
    let body;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = text;
    }
    log.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(request.headers),
      body,
    });
    // no response: the request falls through to the handlers below
  });
  const handlers = [
    spy,
    ...extra,
    ...createHandlers({ db, now: () => clock.t, ...(backend || {}) }),
    ...(orders === false ? [] : orderRoutes(orders || {})),
  ];
  if (!direct) server.use(...handlers);
  const tracked = trackedTimers();
  const t = createTestContext({
    now: () => clock.t,
    timers: tracked.timers,
    authenticated: true,
    ...(direct ? { fetch: directFetch(handlers) } : {}),
    ...rest,
  });
  open.push(t);
  const trips = createTripsModule(t.ctx);
  return {
    ...t,
    trips,
    db,
    clock,
    log,
    state: () => t.store.get('trips'),
    /** number of timers the SDK has pending */
    timers: () => tracked.live.size,
    /** `METHOD path` of every request so far */
    paths: () => log.map((entry) => `${entry.method} ${entry.path}`),
  };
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

/** What a synchronous call throws (fails when it returns). */
function thrown(fn) {
  let error;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(error, 'expected a throw').toBeDefined();
  return error;
}

const issues = (error) => error.issues.map((i) => `${i.path}:${i.code}`);

/** A payments port whose `pay` succeeds (or answers what `pay` is given). */
function paymentsPort(pay) {
  return {
    methods: vi.fn(),
    createIntent: vi.fn(),
    confirm: vi.fn(),
    pay: vi.fn(
      pay ||
        (async (bookingId) => ({
          intent: {
            id: 'pi_1',
            bookingId,
            status: 'succeeded',
            amount: { amount: '5500.00', currency: 'INR' },
            createdAt: '2026-12-14T10:00:00Z',
          },
        }))
    ),
  };
}

const CARD = Object.freeze({ method: 'card', token: 'tok_visa' });
const SEAT = Object.freeze({
  id: 'sel_1',
  serviceId: 'svc_seat',
  type: 'seat',
  passengerId: '1',
  segmentId: `${TKT}:1:2`,
  quantity: 1,
  price: { amount: '450.00', currency: 'INR' },
  detail: '12C',
});

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

describe('trips — factory', () => {
  it('registers the trips slice and returns the documented API', () => {
    const { trips, state, store } = setup();
    expect(state()).toEqual({
      byId: {},
      byPhase: {
        upcoming: { ids: [], cursor: undefined, loaded: false, hasMore: false },
        past: { ids: [], cursor: undefined, loaded: false, hasMore: false },
        cancelled: { ids: [], cursor: undefined, loaded: false, hasMore: false },
      },
      current: null,
      changeOptions: null,
      changeQuote: null,
      cancelQuote: null,
      refunds: {},
      disruptions: {},
      pendingAmendment: null,
    });
    // a trip carries traveler documents: the slice never leaves the client in a snapshot
    expect(JSON.stringify(store.snapshot())).not.toContain('byPhase');
    const functions = [
      'list',
      'get',
      'current',
      'byReference',
      'phaseOf',
      'nextSegment',
      'summary',
      'canDo',
      'rebookParams',
      'flightStatus',
      'checkIn',
      'boardingPasses',
      'documents',
      'download',
      'refunds',
      'refundStatus',
      'disruptions',
      'ancillaries',
      'payNow',
      'void',
      'rate',
      'invalidate',
      'destroy',
    ];
    for (const name of functions) expect(typeof trips[name], name).toBe('function');
    const groups = {
      invoice: ['request'],
      changes: ['options', 'search', 'quote', 'confirm'],
      cancellation: ['quote', 'confirm'],
      disruptions: ['respond'],
      amendment: ['quote', 'confirm'],
      requests: [
        'nameCorrection',
        'specialAssistance',
        'updateContact',
        'updateDocuments',
        'splitPnr',
        'other',
        'list',
      ],
      alerts: ['subscribe', 'unsubscribe'],
    };
    for (const [group, names] of Object.entries(groups)) {
      for (const name of names)
        expect(typeof trips[group][name], `${group}.${name}`).toBe('function');
    }
    expect(Object.keys(trips).sort()).toEqual(
      [...functions, ...Object.keys(groups)]
        .sort()
        .filter((name, index, all) => all.indexOf(name) === index)
    );
  });
});

// ── list ─────────────────────────────────────────────────────────────────────────────────────────

describe('trips.list', () => {
  it('loads the upcoming trips into the slice and emits trips:loaded', async () => {
    const { trips, state, log, emitted } = setup();
    const page = await trips.list();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      method: 'GET',
      path: '/v1/me/trips',
      query: { phase: 'upcoming', limit: '20', includeHolds: 'true' },
    });
    expect(log[0].headers.authorization).toBe('Bearer acc_test');
    expect(page).toMatchObject({ hasMore: false, total: 3 });
    expect(page.cursor).toBeUndefined();
    expect(page.items.map((t) => t.id)).toEqual([TKT, HLD, 'bkg_disrupted']);
    for (const trip of page.items) {
      expect(trip.phase).toBe('upcoming');
      expect(Object.isFrozen(trip)).toBe(true);
      expect(typeof trip.nextSegment.id).toBe('string');
    }
    const s = state();
    expect(Object.keys(s.byId)).toEqual([TKT, HLD, 'bkg_disrupted']);
    expect(s.byId[TKT]).toBe(page.items[0]);
    expect(s.byPhase.upcoming).toEqual({
      ids: [TKT, HLD, 'bkg_disrupted'],
      cursor: undefined,
      loaded: true,
      hasMore: false,
      total: 3,
    });
    expect(s.byPhase.past.loaded).toBe(false);
    expect(s.current).toBeNull();
    const events = emitted('trips:loaded');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({
      phase: 'upcoming',
      ids: [TKT, HLD, 'bkg_disrupted'],
      hasMore: false,
      total: 3,
      append: false,
    });
    expect(events[0].payload.trips).toEqual(page.items);
  });

  it('pages with cursors: the first page replaces, a cursor page appends', async () => {
    const { trips, state, log, emitted } = setup();
    const first = await trips.list({ limit: 2 });
    expect(first).toMatchObject({ hasMore: true, total: 3, cursor: 'cur_2' });
    expect(state().byPhase.upcoming).toMatchObject({
      ids: [TKT, HLD],
      cursor: 'cur_2',
      hasMore: true,
      total: 3,
    });
    const second = await trips.list({ limit: 2, cursor: first.cursor });
    expect(log[1].query).toMatchObject({ cursor: 'cur_2', limit: '2' });
    expect(second.items.map((t) => t.id)).toEqual(['bkg_disrupted']);
    expect(second.hasMore).toBe(false);
    expect(state().byPhase.upcoming).toEqual({
      ids: [TKT, HLD, 'bkg_disrupted'],
      cursor: undefined,
      loaded: true,
      hasMore: false,
      total: 3,
    });
    expect(emitted('trips:loaded').map((e) => e.payload.append)).toEqual([false, true]);
    // asking for the first page again starts the bucket over
    await trips.list({ limit: 1 });
    expect(state().byPhase.upcoming.ids).toEqual([TKT]);
    expect(Object.keys(state().byId)).toHaveLength(3);
  });

  it('keeps a bucket per phase; "all" only feeds byId', async () => {
    const { trips, state, log } = setup();
    const past = await trips.list({ phase: 'past' });
    expect(past.items.map((t) => t.id)).toEqual(['bkg_past_1', 'bkg_past_2']);
    expect(past.items.every((t) => t.phase === 'past' && t.nextSegment === undefined)).toBe(true);
    const cancelled = await trips.list({
      phase: 'cancelled',
      includeHolds: false,
      includeLocks: true,
    });
    expect(log[1].query).toMatchObject({
      phase: 'cancelled',
      includeHolds: 'false',
      includeLocks: 'true',
    });
    expect(cancelled.items.map((t) => t.id)).toEqual(['bkg_cancelled_1']);
    expect(state().byPhase.past.ids).toEqual(['bkg_past_1', 'bkg_past_2']);
    expect(state().byPhase.cancelled.ids).toEqual(['bkg_cancelled_1']);
    expect(state().byPhase.upcoming.loaded).toBe(false);
    const all = await trips.list({ phase: 'all' });
    expect(all.total).toBe(6);
    expect(Object.keys(state().byId)).toHaveLength(6);
    // the upcoming bucket was never listed, so it stays unloaded
    expect(state().byPhase.upcoming).toMatchObject({ ids: [], loaded: false });
  });

  it('validates before any request', async () => {
    const { trips, log } = setup();
    for (const [params, expected] of [
      [{ phase: 'someday' }, ['phase:enum']],
      [{ limit: 0 }, ['limit:range']],
      [{ limit: 101 }, ['limit:range']],
      [{ limit: 2.5 }, ['limit:range']],
      [{ cursor: '  ' }, ['cursor:type']],
      [{ includeLocks: 'yes', includeHolds: 1 }, ['includeLocks:type', 'includeHolds:type']],
    ]) {
      const error = await rejection(() => trips.list(params));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    const shape = await rejection(() => trips.list('upcoming'));
    expect(issues(shape)).toEqual(['params:type']);
    expect(log).toEqual([]);
  });

  it('maps problem documents and refuses a malformed answer', async () => {
    const { trips, state } = setup();
    const limited = await rejection(() =>
      trips.list({}, { headers: { 'X-Mock-Scenario': 'rate_limited' } })
    );
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryAfterMs).toBe(1000);
    const failed = await rejection(() =>
      trips.list({}, { headers: { 'X-Mock-Scenario': 'error' } })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed).toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });
    server.use(http.get(`${BASE}/v1/me/trips`, () => HttpResponse.json({ data: 'nope' })));
    const malformed = await rejection(() => trips.list());
    expect(malformed).toBeInstanceOf(ApiError);
    expect(malformed.code).toBe('INVALID_RESPONSE');
    expect(state().byPhase.upcoming.loaded).toBe(false);
  });

  it('reads Amadeus orders and bare rows, trusting the phase they are listed under', async () => {
    const { trips, state } = setup();
    server.use(
      http.get(`${BASE}/v1/me/trips`, () =>
        HttpResponse.json({
          data: [
            {
              ...structuredClone(ticketedOrder.data),
              id: 'ord_wire',
              availableActions: ['cancel'],
            },
            { id: 'ord_min', status: 'ticketed', itinerary: { offers: [] } },
            { id: 'ord_min', status: 'ticketed' },
            { nothing: true },
          ],
          meta: { dictionaries: ticketedOrder.dictionaries, cursor: 'next_1', total: 9 },
        })
      )
    );
    const page = await trips.list({ phase: 'past' });
    expect(page).toMatchObject({ cursor: 'next_1', hasMore: true, total: 9 });
    expect(page.items.map((t) => t.id)).toEqual(['ord_wire', 'ord_min']);
    const [wire, minimal] = page.items;
    // the backend's index is authoritative: listed as past, although the dates say upcoming
    expect(wire).toMatchObject({ phase: 'past', status: 'ticketed', pnr: 'Q8ZX4M' });
    expect(wire.availableActions).toEqual(['cancel']);
    expect(wire.nextSegment).toBeUndefined();
    expect(wire.itinerary.offers[0].slices[0].origin).toMatchObject({
      code: 'DEL',
      countryCode: 'IN',
    });
    expect(minimal).toMatchObject({
      phase: 'past',
      reference: 'ord_min',
      travelers: [],
      tickets: [],
      availableActions: [],
    });
    expect(state().byPhase.past).toMatchObject({ ids: ['ord_wire', 'ord_min'], cursor: 'next_1' });
  });
});

// ── get / current / byReference ──────────────────────────────────────────────────────────────────

describe('trips.get, trips.current', () => {
  it('reads the order through the adapter, caches it and makes it current', async () => {
    const { trips, state, log, emitted } = setup();
    expect(trips.current()).toBeNull();
    const trip = await trips.get(TKT);
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual([`GET ${ORDERS}/${enc(TKT)}`]);
    expect(trip).toMatchObject({
      id: TKT,
      type: 'flight',
      status: 'ticketed',
      phase: 'upcoming',
      pnr: 'Q8ZX4M',
      availableActions: [],
    });
    expect(trip.nextSegment.id).toBe(`${TKT}:1:2`);
    expect(trip.flightStatuses.map((s) => s.status)).toEqual(['scheduled', 'scheduled']);
    expect(trip.travelers).toHaveLength(4);
    expect(trip.payment.total).toEqual(TOTAL);
    // the untouched wire order stays on raw
    expect(trip.raw.id).toBe(TKT);
    expect(Object.isFrozen(trip)).toBe(true);
    expect(state().byId[TKT]).toBe(trip);
    expect(state().current).toBe(trip);
    expect(trips.current()).toBe(trip);
    expect(emitted('trip:loaded').map((e) => e.payload)).toMatchObject([
      { bookingId: TKT, fromCache: false },
    ]);

    // a second read is served from the store; fresh reads again
    expect(await trips.get(TKT)).toBe(trip);
    expect(log).toHaveLength(1);
    expect(emitted('trip:loaded')[1].payload.fromCache).toBe(true);
    const again = await trips.get(TKT, { fresh: true });
    expect(log).toHaveLength(2);
    expect(again).not.toBe(trip);
    expect(trips.current()).toBe(again);
  });

  it('serves a listed trip from the store and switches current', async () => {
    const { trips, log } = setup();
    const listed = (await trips.list()).items;
    await trips.get(TKT);
    const held = await trips.get(HLD);
    expect(log).toHaveLength(1);
    expect(held.status).toBe('on_hold');
    expect(trips.current()).toBe(held);
    // a fresh read of the order keeps what only the facade's listing knew, while the status holds
    const fresh = await trips.get(HLD, { fresh: true });
    expect(log).toHaveLength(2);
    expect(fresh.raw.id).toBe(HLD);
    expect(fresh.reference).toBe('WF3H7T2P');
    expect(fresh.availableActions).toEqual(listed[1].availableActions);
    expect(fresh.availableActions).toContain('pay_now');
  });

  it('drops the cached actions once the status has changed', async () => {
    const { trips } = setup({
      orders: { meta: (id) => (id === HLD ? { status: 'cancelled' } : undefined) },
    });
    await trips.list();
    const fresh = await trips.get(HLD, { fresh: true });
    expect(fresh).toMatchObject({ status: 'cancelled', phase: 'cancelled', reference: 'WF3H7T2P' });
    expect(fresh.availableActions).toEqual([]);
  });

  it('takes the policy fields the facade adds to the order', async () => {
    const { trips } = setup({
      orders: {
        meta: () => ({
          availableActions: ['change', 'cancel', 'void'],
          voidUntil: '2026-12-15T06:00:00Z',
          createdAt: '2026-12-14T08:00:00Z',
          payment: {
            total: { amount: '33000.00', currency: 'INR' },
            paid: { amount: '33000.00', currency: 'INR' },
            due: { amount: '0', currency: 'INR' },
          },
        }),
      },
    });
    const trip = await trips.get(TKT);
    expect(trip.availableActions).toEqual(['change', 'cancel', 'void']);
    expect(trip.voidUntil).toBe('2026-12-15T06:00:00Z');
    expect(trip.createdAt).toBe('2026-12-14T08:00:00Z');
    expect(trip.payment).toMatchObject({
      total: { amount: '33000.00', currency: 'INR' },
      paid: { amount: '33000.00', currency: 'INR' },
      due: { amount: '0.00', currency: 'INR' },
    });
    expect(trips.canDo(trip, 'void')).toBe(true);
  });

  it('validates the id, maps a 404 and refuses an answer without an order', async () => {
    const { trips, log, state } = setup();
    for (const id of [undefined, '', '  ', 42, '__proto__']) {
      const error = await rejection(() => trips.get(id));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('bookingId');
    }
    expect(issues(await rejection(() => trips.get(TKT, 'fresh')))).toEqual(['options:type']);
    expect(log).toEqual([]);
    const missing = await rejection(() => trips.get('bkg_missing'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.problem.code).toBe('NOT_FOUND');
    server.use(http.get(`${BASE}${ORDERS}/:id`, () => HttpResponse.json({ data: {} })));
    const malformed = await rejection(() => trips.get('ord_1'));
    expect(malformed.code).toBe('INVALID_RESPONSE');
    expect(state().current).toBeNull();
  });
});

describe('trips.byReference', () => {
  const LOOKUP = { reference: ' Q8ZX4M ', lastName: 'Sharma', email: 'rohan.sharma@example.com' };

  it('delegates to booking.retrieve and keeps the trip as current', async () => {
    const booking = {
      id: 'bkg_ref',
      reference: 'WFREF001',
      status: 'ticketed',
      itinerary: { offers: [] },
      travelers: [{ id: '1', type: 'ADT', firstName: 'ROHAN', lastName: 'SHARMA' }],
    };
    const retrieve = vi.fn(async () => booking);
    const { trips, state, log } = setup({ modules: { booking: { retrieve } } });
    const opts = { timeoutMs: 5000 };
    const trip = await trips.byReference(LOOKUP, opts);
    expect(retrieve).toHaveBeenCalledWith(
      { reference: 'Q8ZX4M', lastName: 'Sharma', email: 'rohan.sharma@example.com' },
      opts
    );
    expect(log).toEqual([]);
    expect(trip).toMatchObject({ id: 'bkg_ref', reference: 'WFREF001', phase: 'upcoming' });
    expect(state().current).toBe(trip);
    expect(state().byId.bkg_ref).toBe(trip);
  });

  it('asks the by-reference order route itself when there is no booking module', async () => {
    const { trips, state, log, store } = setup();
    const trip = await trips.byReference({ reference: 'Q8ZX4M', lastName: 'Sharma' });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      method: 'GET',
      path: `${ORDERS}/by-reference`,
      query: { reference: 'Q8ZX4M', lastName: 'Sharma', originSystemCode: 'GDS' },
    });
    expect(trip).toMatchObject({
      id: byReferenceOrder.data[0].id,
      pnr: 'Q8ZX4M',
      phase: 'upcoming',
    });
    expect(state().current).toBe(trip);
    // the token the lookup was granted services that booking from now on
    expect(store.get('session.scopedTokens')).toEqual({ [trip.id]: 'bt_granted' });
    await trips.checkIn(trip.id);
    expect(log[1].headers['x-booking-token']).toBe('bt_granted');
    const unknown = await rejection(() =>
      trips.byReference({ reference: 'NOPE99', lastName: 'Sharma' })
    );
    expect(unknown).toBeInstanceOf(NotFoundError);
    expect(unknown.details).toEqual({ reference: 'NOPE99' });
  });

  it('validates the lookup before anything else', async () => {
    const retrieve = vi.fn();
    const { trips, log } = setup({ modules: { booking: { retrieve } } });
    for (const [params, expected] of [
      [{}, ['reference:required', 'lastName:required']],
      [{ reference: 'Q8ZX4M' }, ['lastName:required']],
      [{ reference: 'Q8ZX4M', lastName: 'Sharma', email: 'nope' }, ['email:email']],
      [undefined, ['reference:required', 'lastName:required']],
    ]) {
      const error = await rejection(() => trips.byReference(params));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(retrieve).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });

  it("is 'guest' level: an anonymous caller gets a guest session first", async () => {
    const retrieve = vi.fn(async () => ({ id: 'bkg_ref', status: 'ticketed', itinerary: {} }));
    const { trips, access, auth, log, emitted } = setup({
      authenticated: false,
      modules: { booking: { retrieve } },
      extra: [
        http.post(`${BASE}/v1/sessions/guest`, () =>
          HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' })
        ),
      ],
    });
    expect(access.levelOf('trips.byReference')).toBe('guest');
    expect(auth.isGuest()).toBe(false);
    const trip = await trips.byReference({ reference: 'Q8ZX4M', lastName: 'Sharma' });
    expect(trip.id).toBe('bkg_ref');
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual(['POST /v1/sessions/guest']);
    expect(auth.isGuest()).toBe(true);
    expect(emitted('auth:guest')).toHaveLength(1);
    expect(emitted('auth:required')).toEqual([]);
  });
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

describe('trips — pure helpers', () => {
  it('phaseOf follows the clock and the booking status', async () => {
    const { trips, clock } = setup();
    const trip = await trips.get(TKT);
    expect(trips.phaseOf(trip)).toBe('upcoming');
    clock.t = Date.parse('2027-11-22T12:00:00Z');
    expect(trips.phaseOf(trip)).toBe('upcoming');
    clock.t = Date.parse('2027-12-05T00:00:00Z');
    // computed from the booking, whatever phase it carries
    expect(trip.phase).toBe('upcoming');
    expect(trips.phaseOf(trip)).toBe('past');
    clock.t = NOW;
    expect(trips.phaseOf({ ...trip, status: 'cancelled' })).toBe('cancelled');
    expect(trips.phaseOf({ ...trip, status: 'refunded' })).toBe('cancelled');
    for (const bad of [undefined, null, 'trip', []]) {
      const error = thrown(() => trips.phaseOf(bad));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(['booking:type']);
    }
  });

  it('nextSegment is the first flight still ahead', async () => {
    const { trips, clock } = setup();
    const trip = await trips.get(TKT);
    expect(trips.nextSegment(trip).id).toBe(`${TKT}:1:2`);
    clock.t = Date.parse('2027-11-22T12:00:00Z');
    expect(trips.nextSegment(trip).id).toBe(`${TKT}:1:11`);
    clock.t = Date.parse('2027-12-05T00:00:00Z');
    expect(trips.nextSegment(trip)).toBeNull();
    clock.t = NOW;
    expect(trips.nextSegment({ ...trip, status: 'cancelled' })).toBeNull();
    expect(thrown(() => trips.nextSegment(null))).toBeInstanceOf(ValidationError);
  });

  it('summary gathers what a trip card shows, with translated labels', async () => {
    const { trips } = setup({
      orders: { meta: () => ({ availableActions: ['change', 'cancel', 'download_eticket'] }) },
    });
    const trip = await trips.get(TKT);
    expect(trips.summary(trip)).toEqual({
      bookingId: TKT,
      reference: 'Q8ZX4M',
      pnr: 'Q8ZX4M',
      status: 'ticketed',
      statusLabel: 'Ticketed',
      phase: 'upcoming',
      phaseLabel: 'Upcoming',
      tripType: 'round_trip',
      tripTypeLabel: 'Round trip',
      title: 'DEL ⇄ BOM',
      origin: 'DEL',
      destination: 'BOM',
      originName: 'DEL',
      destinationName: 'BOM',
      departureAt: '2027-11-20T07:00:00',
      arrivalAt: '2027-11-27T20:10:00',
      returnAt: '2027-11-27T18:00:00',
      sliceCount: 2,
      segmentCount: 2,
      stops: 0,
      carriers: ['AI'],
      flightNumbers: ['AI865', 'AI864'],
      travelerCount: 4,
      travelerNames: ['ROHAN SHARMA', 'PRIYA SHARMA', 'AARAV SHARMA', 'MYRA SHARMA'],
      total: TOTAL,
      due: { amount: '0.00', currency: 'INR' },
      nextSegment: trip.nextSegment,
      actions: ['change', 'cancel', 'download_eticket'],
      hasDisruption: false,
    });
    // a caller-supplied translator wins; one that throws falls back to the raw value
    const t = vi.fn((key) => `<${key}>`);
    const custom = trips.summary(trip, t);
    expect(custom.statusLabel).toBe('<common.bookingStatuses.ticketed>');
    expect(custom.phaseLabel).toBe('<common.tripPhases.upcoming>');
    expect(custom.tripTypeLabel).toBe('<common.tripTypes.round_trip>');
    const broken = trips.summary(trip, () => {
      throw new Error('boom');
    });
    expect(broken.statusLabel).toBe('ticketed');
    expect(thrown(() => trips.summary('nope'))).toBeInstanceOf(ValidationError);
  });

  it('summary copes with one-way, multi-city and empty trips and known disruptions', async () => {
    const { trips } = setup();
    await trips.list();
    const disrupted = trips.summary(await trips.get('bkg_disrupted'));
    expect(disrupted.hasDisruption).toBe(true);
    const place = (code, city) => ({ code, city });
    const slice = (from, to, date, stops = 0) => ({
      id: `${from}${to}`,
      origin: from,
      destination: to,
      departureAt: `${date}T08:00:00`,
      arrivalAt: `${date}T10:00:00`,
      stops,
      segments: [],
    });
    const base = { id: 'b1', status: 'confirmed', travelers: [], availableActions: [] };
    const oneWay = trips.summary({
      ...base,
      itinerary: {
        offers: [
          { slices: [slice(place('DEL', 'Delhi'), place('DXB', 'Dubai'), '2027-03-01', 1)] },
        ],
      },
    });
    expect(oneWay).toMatchObject({
      tripType: 'one_way',
      title: 'DEL → DXB',
      originName: 'Delhi',
      destinationName: 'Dubai',
      stops: 1,
      reference: 'b1',
    });
    expect(oneWay.returnAt).toBeUndefined();
    expect(oneWay.pnr).toBeUndefined();
    const multi = trips.summary({
      ...base,
      itinerary: {
        offers: [
          { slices: [slice(place('DEL'), place('DXB'), '2027-03-01')] },
          {
            slices: [
              slice(place('DXB'), place('LHR'), '2027-03-05'),
              slice(place('LHR'), place('BOM'), '2027-03-09'),
            ],
          },
        ],
      },
    });
    expect(multi).toMatchObject({
      tripType: 'multi_city',
      title: 'DEL → DXB → LHR → BOM',
      destination: 'BOM',
    });
    const empty = trips.summary({ id: 'b2' });
    expect(empty).toMatchObject({
      title: '',
      origin: '',
      destination: '',
      sliceCount: 0,
      travelerNames: [],
      nextSegment: null,
      status: 'confirmed',
    });
    expect(empty.total).toBeUndefined();
  });

  it('canDo checks the available actions and their deadlines', async () => {
    const { trips, clock } = setup();
    const trip = {
      id: 'b1',
      availableActions: ['change', 'void', 'pay_now'],
      voidUntil: '2026-12-15T06:00:00Z',
      holdExpiresAt: '2026-12-14T12:00:00+05:30',
    };
    expect(trips.canDo(trip, 'change')).toBe(true);
    expect(trips.canDo(trip, 'cancel')).toBe(false);
    expect(trips.canDo(trip, 'teleport')).toBe(false);
    expect(trips.canDo(trip, 'void')).toBe(true);
    // 12:00+05:30 is 06:30Z: the hold has expired at 10:00Z
    expect(trips.canDo(trip, 'pay_now')).toBe(false);
    clock.t = Date.parse('2026-12-15T06:00:00Z');
    expect(trips.canDo(trip, 'void')).toBe(false);
    // an office-local deadline (no offset) cannot be compared with now: the backend's list decides
    expect(trips.canDo({ ...trip, holdExpiresAt: '2026-12-01T00:00:00' }, 'pay_now')).toBe(true);
    expect(trips.canDo(null, 'change')).toBe(false);
    expect(trips.canDo({ id: 'b1' }, 'change')).toBe(false);
  });

  it('rebookParams repeats a trip: future dates are kept, past ones move by whole weeks', async () => {
    const { trips } = setup();
    const upcoming = await trips.get(TKT);
    expect(trips.rebookParams(upcoming)).toEqual({
      tripType: 'round_trip',
      slices: [
        { origin: 'DEL', destination: 'BOM', date: '2027-11-20' },
        { origin: 'BOM', destination: 'DEL', date: '2027-11-27' },
      ],
      passengers: { adults: 2, children: 1, infants: 1 },
      cabin: 'economy',
    });
    const past = (await trips.list({ phase: 'past' })).items[0];
    expect(past.itinerary.offers[0].slices[0].departureAt.slice(0, 10)).toBe('2026-03-28');
    const params = trips.rebookParams(past);
    // a Saturday to Saturday week, moved to the next Saturday after today (Monday 2026-12-14)
    expect(params.slices).toEqual([
      { origin: 'DEL', destination: 'BOM', date: '2026-12-19' },
      { origin: 'BOM', destination: 'DEL', date: '2026-12-26' },
    ]);
    expect(params.tripType).toBe('round_trip');

    const oneWay = trips.rebookParams({
      id: 'b1',
      travelers: [{ type: 'ADT' }, { type: 'SRC' }, { type: 'INF' }],
      itinerary: {
        offers: [
          {
            slices: [
              {
                origin: { code: 'blr' },
                destination: { code: 'GOI' },
                departureAt: '2026-12-14T21:00:00',
                segments: [{ cabin: 'business' }],
              },
            ],
          },
        ],
      },
    });
    expect(oneWay).toEqual({
      tripType: 'one_way',
      slices: [{ origin: 'BLR', destination: 'GOI', date: '2026-12-21' }],
      passengers: { adults: 1, children: 0, infants: 1, seniors: 1 },
      cabin: 'business',
    });
    const error = thrown(() => trips.rebookParams({ id: 'b2', itinerary: { offers: [] } }));
    expect(error).toBeInstanceOf(ValidationError);
    expect(issues(error)).toEqual(['trip.itinerary.offers:required']);
    expect(thrown(() => trips.rebookParams(undefined))).toBeInstanceOf(ValidationError);
  });

  it('stay synchronous and network-free for an anonymous caller', () => {
    const { trips, log, emitted, access } = setup({ authenticated: false });
    for (const key of ['phaseOf', 'nextSegment', 'summary', 'canDo', 'rebookParams', 'current']) {
      // the default policy has no rule of their own: they are returned unwrapped
      expect(access.levelOf(`trips.${key}`)).toBe('auth');
    }
    const trip = { id: 'b1', status: 'confirmed', availableActions: ['change'] };
    expect(trips.phaseOf(trip)).toBe('upcoming');
    expect(trips.nextSegment(trip)).toBeNull();
    expect(trips.canDo(trip, 'change')).toBe(true);
    expect(trips.summary(trip).bookingId).toBe('b1');
    expect(trips.current()).toBeNull();
    expect(trips.invalidate()).toBeUndefined();
    expect(emitted('auth:required')).toEqual([]);
    expect(log).toEqual([]);
  });

  it('go through the guard once the policy names them', async () => {
    const { trips, emitted } = setup({
      authenticated: false,
      config: {
        access: { default: 'open', rules: { 'trips.*': 'auth', 'trips.phaseOf': 'auth' } },
      },
    });
    const error = await rejection(() => trips.phaseOf({ id: 'b1' }));
    expect(error).toBeInstanceOf(AuthError);
    expect(emitted('auth:required').map((e) => e.payload.key)).toEqual(['trips.phaseOf']);
    // helpers without a rule of their own still call through
    expect(trips.canDo({ id: 'b1', availableActions: ['change'] }, 'change')).toBe(true);
  });
});

// ── flight status, check-in, documents ───────────────────────────────────────────────────────────

describe('trips.flightStatus, checkIn, boardingPasses', () => {
  const NEAR = Date.parse('2027-11-19T11:00:00Z');

  it('reads the live status of a booking into the cached trip', async () => {
    const { trips, state, log } = setup({ at: NEAR, backend: { delays: { AI865: 45 } } });
    await trips.get(TKT);
    const statuses = await trips.flightStatus(TKT);
    expect(log[1]).toMatchObject({ path: '/v1/flights/status', query: { bookingId: TKT } });
    expect(statuses).toEqual([
      {
        segmentId: `${TKT}:1:2`,
        status: 'delayed',
        estimatedDeparture: '2027-11-20T07:45:00',
        estimatedArrival: '2027-11-20T10:00:00',
        gate: 'B6',
        terminal: '3',
        delayMinutes: 45,
      },
      { segmentId: `${TKT}:1:11`, status: 'scheduled' },
    ]);
    expect(state().byId[TKT].flightStatuses).toEqual(statuses);
    expect(state().current.flightStatuses).toEqual(statuses);
    // without a cached trip there is nothing to update
    await trips.flightStatus('bkg_disrupted');
    expect(state().byId.bkg_disrupted).toBeUndefined();
  });

  it('reads one flight by carrier, number and date', async () => {
    const { trips, log, state } = setup({ at: NEAR });
    const statuses = await trips.flightStatus({
      carrier: 'ai',
      flightNumber: 'AI865',
      date: '2027-11-20',
    });
    expect(log[0].query).toEqual({ carrier: 'AI', flightNumber: '865', date: '2027-11-20' });
    expect(statuses).toMatchObject([
      { segmentId: 'AI865:2027-11-20', status: 'on_time', gate: 'B6' },
    ]);
    expect(state().byId).toEqual({});
    await trips.flightStatus({ carrier: '6E', flightNumber: 2041, date: '2027-12-24' });
    expect(log[1].query).toMatchObject({ carrier: '6E', flightNumber: '2041' });
    const missing = await rejection(() =>
      trips.flightStatus({ carrier: 'AI', flightNumber: '0', date: '2027-11-20' })
    );
    expect(missing).toBeInstanceOf(NotFoundError);
  });

  it('validates the target before any request', async () => {
    const { trips, log } = setup();
    for (const [target, expected] of [
      [{}, ['carrier:pattern', 'flightNumber:pattern', 'date:date']],
      [{ carrier: 'AIRINDIA', flightNumber: '865', date: '2027-11-20' }, ['carrier:pattern']],
      [{ carrier: 'AI', flightNumber: 'ABC', date: '2027-11-20' }, ['flightNumber:pattern']],
      [{ carrier: 'AI', flightNumber: '865', date: '2027-02-30' }, ['date:date']],
      [undefined, ['bookingId:required']],
      ['', ['bookingId:required']],
    ]) {
      const error = await rejection(() => trips.flightStatus(target));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toEqual([]);
  });

  it('answers check-in windows and boarding passes', async () => {
    const { trips, log, clock } = setup();
    const info = await trips.checkIn(TKT);
    expect(log[0].path).toBe(`/v1/bookings/${enc(TKT)}/check-in`);
    expect(info).toEqual({
      perSegment: [
        {
          segmentId: `${TKT}:1:2`,
          opensAt: '2027-11-18T07:00:00',
          closesAt: '2027-11-20T06:00:00',
          url: 'https://checkin.airindia.example/web-checkin?pnr=Q8ZX4M&lastName=SHARMA',
          status: 'not_open',
        },
        {
          segmentId: `${TKT}:1:11`,
          opensAt: '2027-11-25T18:00:00',
          closesAt: '2027-11-27T17:00:00',
          url: 'https://checkin.airindia.example/web-checkin?pnr=Q8ZX4M&lastName=SHARMA',
          status: 'not_open',
        },
      ],
    });
    expect(await trips.boardingPasses(TKT)).toEqual([]);
    clock.t = NEAR;
    const passes = await trips.boardingPasses(TKT);
    expect(passes).toHaveLength(4);
    expect(passes[0]).toMatchObject({ type: 'boarding_pass', available: true, passengerId: '1' });
    expect(passes[0].label).toContain('AI865');

    for (const fn of [trips.checkIn, trips.boardingPasses]) {
      expect(await rejection(() => fn(''))).toBeInstanceOf(ValidationError);
      expect(await rejection(() => fn('bkg_missing'))).toBeInstanceOf(NotFoundError);
    }
    server.use(
      http.get(`${BASE}/v1/bookings/:id/check-in`, () => HttpResponse.json({ data: { nope: 1 } }))
    );
    expect((await rejection(() => trips.checkIn(TKT))).code).toBe('INVALID_RESPONSE');
  });
});

describe('trips.documents, trips.download, trips.invoice.request', () => {
  it('delegates documents and download to the booking module', async () => {
    const docs = [{ type: 'eticket', label: 'E-ticket', available: true }];
    const blob = new Blob(['%PDF'], { type: 'application/pdf' });
    const booking = { documents: vi.fn(async () => docs), download: vi.fn(async () => blob) };
    const { trips, log } = setup({ modules: { booking } });
    const opts = { timeoutMs: 1000 };
    expect(await trips.documents(TKT, opts)).toBe(docs);
    expect(booking.documents).toHaveBeenCalledWith(TKT, opts);
    expect(await trips.download(TKT, 'eticket', opts)).toBe(blob);
    expect(booking.download).toHaveBeenCalledWith(TKT, 'eticket', opts);
    expect(log).toEqual([]);
    expect(issues(await rejection(() => trips.documents('')))).toEqual(['bookingId:required']);
    expect(issues(await rejection(() => trips.download(TKT)))).toEqual(['type:required']);
    expect(booking.documents).toHaveBeenCalledTimes(1);
  });

  it('asks the booking document routes itself when there is no booking module', async () => {
    const { trips, log } = setup({
      extra: [
        http.get(`${BASE}/v1/bookings/:id/documents`, () =>
          HttpResponse.json({
            data: [
              { type: 'eticket', label: 'E-ticket 0982140012345', available: true, url: '' },
              { type: 'invoice' },
              { label: 'no type' },
            ],
          })
        ),
        http.get(
          `${BASE}/v1/bookings/:id/documents/:type`,
          () => new HttpResponse('%PDF-1.7', { headers: { 'Content-Type': 'application/pdf' } })
        ),
      ],
    });
    expect(await trips.documents(TKT)).toEqual([
      { type: 'eticket', label: 'E-ticket 0982140012345', available: true },
      { type: 'invoice', label: 'invoice', available: false },
    ]);
    const file = await trips.download(TKT, 'eticket');
    expect(await file.text()).toBe('%PDF-1.7');
    expect(log.map((e) => e.path)).toEqual([
      `/v1/bookings/${enc(TKT)}/documents`,
      `/v1/bookings/${enc(TKT)}/documents/eticket`,
    ]);
  });

  it('requests an invoice that is generated asynchronously', async () => {
    const { trips, log, emitted } = setup();
    const first = await trips.invoice.request(TKT, { email: ' accounts@example.com ' });
    expect(log[0]).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/invoice`,
      body: { email: 'accounts@example.com' },
    });
    expect(first).toEqual({ type: 'invoice', label: 'Invoice WF8K2Q4M', available: false });
    const second = await trips.invoice.request(TKT);
    expect(second).toMatchObject({ type: 'invoice', available: true });
    expect(second.url).toContain('/documents/invoice');
    const gst = await trips.invoice.request(TKT, {
      gst: { number: GSTIN.toLowerCase(), company: ' ACME INFOTECH ' },
    });
    expect(log[2].body).toEqual({ gst: { number: GSTIN, company: 'ACME INFOTECH' } });
    expect(gst).toMatchObject({ type: 'gst_invoice', available: false });
    const events = emitted('trip:requestSubmitted').map((e) => e.payload);
    expect(events.map((p) => [p.request.type, p.request.status])).toEqual([
      ['invoice', 'submitted'],
      ['invoice', 'done'],
      ['gst_invoice', 'submitted'],
    ]);
    expect(events[0]).toMatchObject({ bookingId: TKT, document: first });
    expect(events[0].request).toMatchObject({ bookingId: TKT, createdAt: '2026-12-14T10:00:00Z' });
  });

  it('validates the invoice request and maps a refusal', async () => {
    const { trips, log } = setup();
    for (const [params, expected] of [
      [{ gst: { number: 'NOPE', company: 'ACME' } }, ['gst.number:gstin']],
      [{ gst: {} }, ['gst.number:required', 'gst.company:required']],
      [{ gst: 'yes' }, ['gst:type']],
      [{ gst: { number: GSTIN, company: 'ACME', email: 'x' } }, ['gst.email:email']],
      // the check digit counts
      [{ gst: { number: '06AABCA1234F1Z5', company: 'ACME' } }, ['gst.number:gstin']],
      [{ email: 'nope' }, ['email:email']],
      ['invoice', ['params:type']],
    ]) {
      const error = await rejection(() => trips.invoice.request(TKT, params));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toEqual([]);
    const unpaid = await rejection(() => trips.invoice.request(HLD));
    expect(unpaid).toBeInstanceOf(ServicingError);
    expect(unpaid).toMatchObject({ action: 'invoice', reason: 'not_paid', status: 409 });
  });
});

// ── changes ──────────────────────────────────────────────────────────────────────────────────────

describe('trips.changes.options', () => {
  it('reads what can be changed into the slice', async () => {
    const { trips, state, log } = setup();
    const options = await trips.changes.options(TKT);
    expect(log[0].path).toBe(`/v1/bookings/${enc(TKT)}/change-options`);
    expect(options.changeable).toBe(true);
    expect(options.slices).toEqual([
      {
        sliceId: `${TKT}:1:0`,
        changeable: true,
        penalty: { amount: '3000.00', currency: 'INR' },
        deadline: '2027-11-20T05:00:00',
      },
      {
        sliceId: `${TKT}:1:1`,
        changeable: true,
        penalty: { amount: '3000.00', currency: 'INR' },
        deadline: '2027-11-27T16:00:00',
      },
    ]);
    expect(options.passengers).toHaveLength(4);
    expect(options.notes.length).toBeGreaterThan(0);
    expect(state().changeOptions).toEqual({ ...options, bookingId: TKT });
    const closed = await trips.changes.options('bkg_past_1');
    expect(closed.changeable).toBe(false);
    expect(state().changeOptions.bookingId).toBe('bkg_past_1');
    expect(await rejection(() => trips.changes.options())).toBeInstanceOf(ValidationError);
    expect(await rejection(() => trips.changes.options('bkg_missing'))).toBeInstanceOf(
      NotFoundError
    );
  });

  it('reads an Amadeus order with rebook rules through the adapter', async () => {
    const { trips } = setup();
    const order = structuredClone(ticketedOrder.data);
    order.flightOffers[0].fareRules = {
      currency: 'INR',
      rules: [{ category: 'EXCHANGE', maxPenaltyAmount: '3500.00', descriptions: [] }],
    };
    server.use(
      http.get(`${BASE}/v1/bookings/:id/change-options`, () =>
        HttpResponse.json({ data: order, dictionaries: ticketedOrder.dictionaries })
      )
    );
    const options = await trips.changes.options(TKT);
    expect(options.changeable).toBe(true);
    expect(options.slices.map((s) => s.sliceId)).toEqual([`${TKT}:1:0`, `${TKT}:1:1`]);
    expect(options.slices[0].penalty).toEqual({ amount: '3500.00', currency: 'INR' });
    expect(options.passengers.map((p) => p.passengerId)).toEqual(['1', '2', '3', '4']);
    server.use(
      http.get(`${BASE}/v1/bookings/:id/change-options`, () => HttpResponse.json({ data: [] }))
    );
    expect((await rejection(() => trips.changes.options(TKT))).code).toBe('INVALID_RESPONSE');
  });
});

describe('trips.changes.search', () => {
  const session = { id: 'srch_change', status: 'complete' };

  it('reshops the chosen slices through the search module, under the change tag', async () => {
    const create = vi.fn(async () => session);
    const { trips, log } = setup({ modules: { search: { create } } });
    const opts = { timeoutMs: 9000 };
    const result = await trips.changes.search(
      TKT,
      { sliceIds: [`${TKT}:1:0`], dates: { [`${TKT}:1:0`]: '2027-11-22' } },
      opts
    );
    expect(result).toBe(session);
    // the trip was not cached: it is read from the order route first
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual([`GET ${ORDERS}/${enc(TKT)}`]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(
      {
        tripType: 'one_way',
        slices: [{ origin: 'DEL', destination: 'BOM', date: '2027-11-22' }],
        passengers: { adults: 2, children: 1, infants: 1 },
        cabin: 'economy',
        context: { bookingId: TKT, sliceIds: [`${TKT}:1:0`] },
      },
      { tag: 'change' },
      opts
    );

    // both slices, named out of order, for two of the travelers, in another cabin
    await trips.changes.search(TKT, {
      sliceIds: [`${TKT}:1:1`, `${TKT}:1:0`],
      dates: { [`${TKT}:1:0`]: '2027-11-22', [`${TKT}:1:1`]: '2027-11-29' },
      passengerIds: ['1', '3'],
      cabin: 'business',
    });
    expect(create.mock.calls[1][0]).toEqual({
      tripType: 'round_trip',
      slices: [
        { origin: 'DEL', destination: 'BOM', date: '2027-11-22' },
        { origin: 'BOM', destination: 'DEL', date: '2027-11-29' },
      ],
      passengers: { adults: 1, children: 1, infants: 0 },
      cabin: 'business',
      context: { bookingId: TKT, sliceIds: [`${TKT}:1:0`, `${TKT}:1:1`] },
    });
    // cached by now
    expect(log).toHaveLength(1);
  });

  it('validates the request against the trip', async () => {
    const create = vi.fn(async () => session);
    const { trips } = setup({ modules: { search: { create } } });
    const A = `${TKT}:1:0`;
    const B = `${TKT}:1:1`;
    for (const [params, expected] of [
      [{}, ['sliceIds:required', 'dates:required']],
      [{ sliceIds: [], dates: {} }, ['sliceIds:required']],
      [{ sliceIds: 'A', dates: {} }, ['sliceIds:type']],
      [{ sliceIds: [A, A], dates: { [A]: '2027-11-22' } }, ['sliceIds[1]:duplicate']],
      [{ sliceIds: [A], dates: { [A]: '2027-11-22' }, cabin: 'cargo' }, ['cabin:enum']],
      [
        { sliceIds: [A], dates: { [A]: '2027-11-22' }, passengerIds: [] },
        ['passengerIds:required'],
      ],
      [{ sliceIds: ['nope'], dates: { nope: '2027-11-22' } }, ['sliceIds[0]:unknown']],
      [{ sliceIds: [A], dates: {} }, [`dates.${A}:required`]],
      [{ sliceIds: [A], dates: { [A]: '22/11/2027' } }, [`dates.${A}:date`]],
      [{ sliceIds: [A], dates: { [A]: '2026-12-01' } }, [`dates.${A}:past`]],
      [
        { sliceIds: [A], dates: { [A]: '2027-11-22' }, passengerIds: ['9'] },
        ['passengerIds[0]:unknown'],
      ],
      [{ sliceIds: [A, B], dates: { [A]: '2027-11-29', [B]: '2027-11-22' } }, [`dates.${B}:order`]],
    ]) {
      const error = await rejection(() => trips.changes.search(TKT, params));
      expect(error, JSON.stringify(params)).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('needs the search module', async () => {
    const { trips, log } = setup();
    const error = await rejection(() =>
      trips.changes.search(TKT, {
        sliceIds: [`${TKT}:1:0`],
        dates: { [`${TKT}:1:0`]: '2027-11-22' },
      })
    );
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('search');
    expect(log).toEqual([]);
  });
});

describe('trips.changes.quote', () => {
  it('prices the change, keeps the quote and emits trip:changeQuoted', async () => {
    const { trips, state, log, emitted } = setup();
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    expect(log[0]).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/changes/quote`,
      body: { offerId: 'srch_1:7', searchSessionId: 'srch_1' },
    });
    expect(quote).toMatchObject({
      id: 'chq_1',
      bookingId: TKT,
      fareDifference: { amount: '2500.00', currency: 'INR' },
      penalty: { amount: '3000.00', currency: 'INR' },
      total: { amount: '5500.00', currency: 'INR' },
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expect(quote.refundDue).toBeUndefined();
    expect(quote.newOffer.id).toBe('srch_1:7');
    expect(state().changeQuote).toBe(quote);
    expect(emitted('trip:changeQuoted').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: TKT, quote }),
    ]);
    // a new quote replaces the one on file
    const cheaper = await trips.changes.quote(TKT, { offerId: 'srch_1:cheaper' });
    expect(cheaper).toMatchObject({
      id: 'chq_2',
      total: { amount: '-1500.00' },
      refundDue: { amount: '1500.00', currency: 'INR' },
    });
    expect(state().changeQuote).toBe(cheaper);
  });

  it('names the search session of the store and takes the offer from it when none is echoed', async () => {
    const { trips, store, log } = setup({
      extra: [
        http.post(`${BASE}/v1/bookings/:id/changes/quote`, () =>
          HttpResponse.json({
            data: {
              id: 'chq_x',
              total: { amount: '100', currency: 'INR' },
              expiresAt: '2026-12-14T10:15:00Z',
            },
          })
        ),
      ],
    });
    const offer = { id: 'plain_offer', slices: [], price: { total: TOTAL } };
    store.registerSlice('search', {
      initial: { sessionId: 'srch_live', offers: { byId: { plain_offer: offer }, allIds: [] } },
    });
    const quote = await trips.changes.quote(TKT, { offerId: 'plain_offer' });
    expect(log[0].body).toEqual({ offerId: 'plain_offer', searchSessionId: 'srch_live' });
    expect(quote).toMatchObject({
      id: 'chq_x',
      bookingId: TKT,
      total: { amount: '100.00', currency: 'INR' },
      fareDifference: { amount: '0.00', currency: 'INR' },
      penalty: { amount: '0.00', currency: 'INR' },
    });
    expect(quote.newOffer).toEqual(offer);
  });

  it('converts an Amadeus offer the backend answers with', async () => {
    const { trips } = setup();
    const wire = searchOneWay.data[0];
    server.use(
      http.post(`${BASE}/v1/bookings/:id/changes/quote`, () =>
        HttpResponse.json({
          data: {
            id: 'chq_w',
            newOffer: wire,
            total: { amount: '900.00', currency: 'INR' },
            expiresAt: '2026-12-14T10:15:00Z',
          },
          dictionaries: searchOneWay.dictionaries,
        })
      )
    );
    const quote = await trips.changes.quote(TKT, { offerId: `srch_2:${wire.id}` });
    expect(quote.newOffer.id).toBe(`srch_2:${wire.id}`);
    expect(quote.newOffer.raw).toEqual(wire);
    expect(quote.newOffer.slices[0].segments[0].departureAt).toBe(
      wire.itineraries[0].segments[0].departure.at
    );
    expect(quote.newOffer.owner.name).not.toBe('');
  });

  it('validates locally and maps the documented errors', async () => {
    const { trips, log, state } = setup();
    expect(issues(await rejection(() => trips.changes.quote(TKT, {})))).toEqual([
      'offerId:required',
    ]);
    expect(issues(await rejection(() => trips.changes.quote('', { offerId: 'x' })))).toEqual([
      'bookingId:required',
    ]);
    expect(issues(await rejection(() => trips.changes.quote(TKT, 'x')))).toEqual(['params:type']);
    expect(log).toEqual([]);

    const refused = await rejection(() =>
      trips.changes.quote('bkg_restricted', { offerId: 'x:1' })
    );
    expect(refused).toBeInstanceOf(ServicingError);
    expect(refused).toMatchObject({
      action: 'change',
      reason: 'not_allowed',
      code: 'CHANGE_NOT_ALLOWED',
      status: 409,
    });
    const flown = await rejection(() => trips.changes.quote('bkg_past_1', { offerId: 'x:1' }));
    expect(flown).toMatchObject({ action: 'change', reason: 'flown' });
    const gone = await rejection(() => trips.changes.quote(TKT, { offerId: 'srch_1:expired' }));
    expect(gone).toBeInstanceOf(OfferExpiredError);
    expect(gone.offerId).toBe('srch_1:expired');
    const sold = await rejection(() => trips.changes.quote(TKT, { offerId: 'srch_1:soldout' }));
    expect(sold).toBeInstanceOf(OfferUnavailableError);
    expect(sold.reason).toBe('sold_out');
    expect(state().changeQuote).toBeNull();
    server.use(
      http.post(`${BASE}/v1/bookings/:id/changes/quote`, () =>
        HttpResponse.json({ data: { id: 'q' } })
      )
    );
    expect((await rejection(() => trips.changes.quote(TKT, { offerId: 'x:1' }))).code).toBe(
      'INVALID_RESPONSE'
    );
  });

  it('flags the quote on file as expired when its time is up', async () => {
    vi.useFakeTimers({ toFake: FAKE_TIMERS });
    const { trips, state, clock, timers } = setup({ direct: true });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    expect(timers()).toBe(1);
    clock.t += 15 * MINUTE - 1;
    await vi.advanceTimersByTimeAsync(15 * MINUTE - 1);
    expect(state().changeQuote.expired).toBeUndefined();
    clock.t += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(state().changeQuote).toEqual({ ...quote, expired: true });
    expect(timers()).toBe(0);
    // a new quote starts a new timer and clears the flag
    const next = await trips.changes.quote(TKT, { offerId: 'srch_1:8' });
    expect(state().changeQuote).toBe(next);
    expect(timers()).toBe(1);
  });
});

describe('trips.changes.confirm', () => {
  it('pays through the payments port, then applies the change', async () => {
    const payments = paymentsPort();
    const { trips, state, store, log, emitted } = setup({ payments });
    store.registerSlice('booking', { initial: { current: null, status: 'idle' } });
    await trips.list();
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    const ui = { onRedirect: () => true };
    const result = await trips.changes.confirm(
      quote.id,
      { payment: { ...CARD, metadata: { a: 1 } } },
      ui
    );
    expect(payments.pay).toHaveBeenCalledTimes(1);
    expect(payments.pay).toHaveBeenCalledWith(
      TKT,
      {
        method: 'card',
        token: 'tok_visa',
        metadata: {
          a: 1,
          purpose: 'change',
          quoteId: 'chq_1',
          amount: { amount: '5500.00', currency: 'INR' },
        },
      },
      ui
    );
    const confirm = log[log.length - 1];
    expect(confirm).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/changes/chq_1/confirm`,
      body: { paymentIntentId: 'pi_1' },
    });
    expect(typeof confirm.headers['idempotency-key']).toBe('string');
    expect(result.intent.id).toBe('pi_1');
    expect(result.refund).toBeUndefined();
    expect(result.booking.itinerary.offers[0].slices[0].departureAt).toBe('2027-11-21T07:00:00');
    expect(result.booking.payment.total.amount).toBe('37517.54');
    const s = state();
    expect(s.byId[TKT]).toBe(result.booking);
    expect(s.changeQuote).toBeNull();
    expect(s.byPhase.upcoming.ids).toEqual([TKT, HLD, 'bkg_disrupted']);
    // booking.current follows a changed booking
    expect(store.get('booking.current')).toBe(result.booking);
    const events = emitted('trip:changed').map((e) => e.payload);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ bookingId: TKT, reason: 'change', quote });
    expect(events[0].trip).toBe(result.booking);
    expect(events[0].intent.id).toBe('pi_1');
  });

  it('refunds instead of charging when the new flights are cheaper', async () => {
    const payments = paymentsPort();
    const { trips, state, emitted, store } = setup({ payments });
    // another booking is in checkout: booking.current is left alone
    const inCheckout = { id: 'other' };
    store.registerSlice('booking', { initial: { current: inCheckout } });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:cheaper' });
    const result = await trips.changes.confirm(quote.id);
    expect(payments.pay).not.toHaveBeenCalled();
    expect(result.intent).toBeUndefined();
    expect(result.refund).toMatchObject({
      bookingId: TKT,
      amount: { amount: '1500.00', currency: 'INR' },
      method: 'original',
      status: 'processing',
    });
    expect(state().refunds[TKT]).toEqual([result.refund]);
    expect(emitted('trip:refundUpdated').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: TKT, refund: result.refund }),
    ]);
    expect(emitted('trip:changed')[0].payload.refund).toEqual(result.refund);
    expect(store.get('booking.current')).toBe(inCheckout);
    // the trip was not cached: the changed booking the backend answered with is now
    expect(state().byId[TKT]).toBe(result.booking);
  });

  it('needs the payments package when money is due', async () => {
    const { trips, state, log } = setup();
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    const error = await rejection(() => trips.changes.confirm(quote.id, { payment: CARD }));
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('payments');
    // nothing was confirmed and the quote is still on file
    expect(log).toHaveLength(1);
    expect(state().changeQuote).toBe(quote);
    // an even exchange needs no payment at all
    const even = await trips.changes.quote(TKT, { offerId: 'srch_1:even' });
    const result = await trips.changes.confirm(even.id);
    expect(result.booking.id).toBe(TKT);
    expect(result.intent).toBeUndefined();
  });

  it('keeps the quote when the payment fails', async () => {
    const declined = new PaymentError('Card declined', { reason: 'declined' });
    const payments = paymentsPort(async () => {
      throw declined;
    });
    const { trips, state, log, emitted } = setup({ payments });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    expect(await rejection(() => trips.changes.confirm(quote.id, { payment: CARD }))).toBe(
      declined
    );
    expect(log).toHaveLength(1);
    expect(state().changeQuote).toBe(quote);
    expect(emitted('trip:changed')).toEqual([]);
  });

  it('rejects an expired quote with OfferExpiredError, locally and from the backend', async () => {
    const payments = paymentsPort();
    const { trips, state, log, clock } = setup({ payments });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:even' });
    // the backend says so (its clock, or the scenario header)
    const remote = await rejection(() =>
      trips.changes.confirm(quote.id, {}, undefined, {
        headers: { 'X-Mock-Scenario': 'quote_expired' },
      })
    );
    expect(remote).toBeInstanceOf(OfferExpiredError);
    expect(remote).toMatchObject({ code: 'OFFER_EXPIRED', status: 410, offerId: 'srch_1:even' });
    expect(state().changeQuote).toEqual({ ...quote, expired: true });
    // from then on the module does not even ask
    const requests = log.length;
    const local = await rejection(() => trips.changes.confirm(quote.id));
    expect(local).toBeInstanceOf(OfferExpiredError);
    expect(local.details).toEqual({ quoteId: quote.id, bookingId: TKT });
    expect(log).toHaveLength(requests);

    // by the clock, without any timer having fired — and before any money is taken
    const next = await trips.changes.quote(TKT, { offerId: 'srch_1:8' });
    clock.t += 15 * MINUTE;
    const late = await rejection(() => trips.changes.confirm(next.id, { payment: CARD }));
    expect(late).toBeInstanceOf(OfferExpiredError);
    expect(state().changeQuote.expired).toBe(true);
    expect(payments.pay).not.toHaveBeenCalled();
  });

  it('collects the money once per quote, however often the confirm is tried', async () => {
    const payments = paymentsPort();
    const { trips, state, log, emitted } = setup({ payments });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    // the payment goes through, the confirm does not
    const failed = await rejection(() =>
      trips.changes.confirm(quote.id, { payment: CARD }, undefined, {
        headers: { 'X-Mock-Scenario': 'error' },
        retries: 0,
      })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed.status).toBe(500);
    expect(payments.pay).toHaveBeenCalledTimes(1);
    expect(state().changeQuote).toBe(quote);
    // an expiry reported for a paid quote names the payment, so the host can tell the customer
    const expired = await rejection(() =>
      trips.changes.confirm(quote.id, { payment: CARD }, undefined, {
        headers: { 'X-Mock-Scenario': 'quote_expired' },
      })
    );
    expect(expired).toBeInstanceOf(OfferExpiredError);
    expect(expired.details).toEqual({ quoteId: quote.id, bookingId: TKT, paymentIntentId: 'pi_1' });
    expect(expired.cause).toBeInstanceOf(OfferExpiredError);
    // trying again confirms with the payment already taken: no second charge, no `payment` needed,
    // and the backend — not the flag or the clock of this device — decides about the paid quote
    const result = await trips.changes.confirm(quote.id);
    expect(payments.pay).toHaveBeenCalledTimes(1);
    expect(result.intent.id).toBe('pi_1');
    const confirms = log.filter((e) => e.path.endsWith('/confirm'));
    expect(confirms.map((e) => e.body)).toEqual([
      { paymentIntentId: 'pi_1' },
      { paymentIntentId: 'pi_1' },
      { paymentIntentId: 'pi_1' },
    ]);
    // one idempotency key for the three attempts of the same confirm
    expect(new Set(confirms.map((e) => e.headers['idempotency-key'])).size).toBe(1);
    expect(state().changeQuote).toBeNull();
    expect(emitted('trip:changed')).toHaveLength(1);
    // a later quote is a new purchase
    const next = await trips.changes.quote(TKT, { offerId: 'srch_1:9' });
    await trips.changes.confirm(next.id, { payment: CARD });
    expect(payments.pay).toHaveBeenCalledTimes(2);
  });

  it('shares a confirm that is submitted twice', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const payments = paymentsPort(async (bookingId) => {
      await gate;
      return { intent: { id: 'pi_once', bookingId, status: 'succeeded' } };
    });
    const { trips, log, emitted } = setup({ payments });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    const first = trips.changes.confirm(quote.id, { payment: CARD });
    const second = trips.changes.confirm(quote.id, { payment: CARD });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(b).toBe(a);
    expect(payments.pay).toHaveBeenCalledTimes(1);
    expect(log.filter((e) => e.path.endsWith('/confirm'))).toHaveLength(1);
    expect(emitted('trip:changed')).toHaveLength(1);
    // the quote is spent: a third call is told so
    expect(issues(await rejection(() => trips.changes.confirm(quote.id)))).toEqual([
      'quoteId:unknown_quote',
    ]);
  });

  it('confirms nothing for a payment that did not go through', async () => {
    const outcome = { intent: { id: 'pi_open', status: 'requires_action' }, booking: null };
    const payments = paymentsPort(async () => outcome);
    const { trips, state, log, emitted } = setup({ payments });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    // a full-page redirect to the bank is under way: as payments.pay, nothing is booked yet
    expect(await trips.changes.confirm(quote.id, { payment: CARD })).toEqual({
      booking: null,
      intent: outcome.intent,
    });
    expect(state().changeQuote).toBe(quote);
    // a failed or cancelled payment is an error of its own
    outcome.intent = {
      id: 'pi_failed',
      status: 'failed',
      failure: { code: 'card_declined', message: 'Card declined', retryable: true },
    };
    const declined = await rejection(() => trips.changes.confirm(quote.id, { payment: CARD }));
    expect(declined).toBeInstanceOf(PaymentError);
    expect(declined).toMatchObject({ reason: 'declined', message: 'Card declined' });
    expect(declined.details).toEqual({ intentId: 'pi_failed', status: 'failed' });
    outcome.intent = { id: 'pi_cancelled', status: 'cancelled' };
    expect(await rejection(() => trips.changes.confirm(quote.id, { payment: CARD }))).toMatchObject(
      { name: 'PaymentError', reason: 'cancelled' }
    );
    // a port that answers without an intent is not trusted with a confirm either
    outcome.intent = undefined;
    expect(await rejection(() => trips.changes.confirm(quote.id, { payment: CARD }))).toMatchObject(
      { code: 'INVALID_RESPONSE' }
    );
    expect(payments.pay).toHaveBeenCalledTimes(4);
    expect(log.filter((e) => e.path.endsWith('/confirm'))).toEqual([]);
    expect(emitted('trip:changed')).toEqual([]);
    expect(state().changeQuote).toBe(quote);
  });

  it('keeps sold-out flights apart from an expired quote', async () => {
    const { trips, state } = setup();
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:even' });
    server.use(
      http.post(`${BASE}/v1/bookings/:id/changes/:quoteId/confirm`, () =>
        problem(410, 'SOLD_OUT', { offerId: 'srch_1:even', reason: 'sold_out' })
      )
    );
    const error = await rejection(() => trips.changes.confirm(quote.id));
    expect(error).toBeInstanceOf(OfferUnavailableError);
    expect(error.reason).toBe('sold_out');
    // the quote is dead all the same
    expect(state().changeQuote.expired).toBe(true);
  });

  it('maps any "quote expired" answer of a backend to the documented error', async () => {
    const { trips, state } = setup();
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:even' });
    server.use(
      http.post(`${BASE}/v1/bookings/:id/changes/:quoteId/confirm`, () =>
        problem(410, 'QUOTE_EXPIRED')
      )
    );
    const error = await rejection(() => trips.changes.confirm(quote.id));
    expect(error).toBeInstanceOf(OfferExpiredError);
    expect(error.cause).toBeInstanceOf(ApiError);
    expect(error.cause.code).toBe('QUOTE_EXPIRED');
    expect(typeof error.requestId).toBe('string');
    expect(error.requestId).toBe(error.cause.requestId);
    expect(error.problem.code).toBe('QUOTE_EXPIRED');
    expect(state().changeQuote.expired).toBe(true);
  });

  it('leaves the quote alone when the confirmation fails for another reason', async () => {
    const { trips, state, db } = setup();
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:even' });
    // the backend lost the quote
    db.collection('trips.quotes').clear();
    const error = await rejection(() => trips.changes.confirm(quote.id));
    expect(error).toBeInstanceOf(NotFoundError);
    expect(state().changeQuote).toBe(quote);
  });

  it('treats a quote that arrives already expired as expired', async () => {
    const { trips, state, timers } = setup({
      extra: [
        http.post(`${BASE}/v1/bookings/:id/changes/quote`, () =>
          HttpResponse.json({
            data: {
              id: 'chq_old',
              total: { amount: '0.00', currency: 'INR' },
              expiresAt: '2026-12-14T09:59:59Z',
            },
          })
        ),
      ],
    });
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    expect(state().changeQuote).toEqual({ ...quote, expired: true });
    expect(timers()).toBe(0);
    expect(await rejection(() => trips.changes.confirm(quote.id))).toBeInstanceOf(
      OfferExpiredError
    );
  });

  it('validates the quote and the payment before anything else', async () => {
    const payments = paymentsPort();
    const { trips, log } = setup({ payments });
    expect(issues(await rejection(() => trips.changes.confirm('chq_1')))).toEqual([
      'quoteId:unknown_quote',
    ]);
    expect(issues(await rejection(() => trips.changes.confirm()))).toEqual(['quoteId:required']);
    const quote = await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    expect(issues(await rejection(() => trips.changes.confirm('chq_other')))).toEqual([
      'quoteId:unknown_quote',
    ]);
    expect(
      issues(await rejection(() => trips.changes.confirm(quote.id, { payment: 'card' })))
    ).toEqual(['payment:type']);
    expect(issues(await rejection(() => trips.changes.confirm(quote.id, 'card')))).toEqual([
      'options:type',
    ]);
    // money is due: the module must be told how it is paid
    const unpaid = await rejection(() => trips.changes.confirm(quote.id));
    expect(issues(unpaid)).toEqual(['payment:required']);
    expect(unpaid.issues[0].params).toEqual({ amount: { amount: '5500.00', currency: 'INR' } });
    expect(payments.pay).not.toHaveBeenCalled();
    expect(log).toHaveLength(1);
    // the quote object itself is accepted in place of its id
    const result = await trips.changes.confirm(quote, { payment: CARD });
    expect(result.booking.id).toBe(TKT);
  });
});

// ── cancellation and refunds ─────────────────────────────────────────────────────────────────────

describe('trips.cancellation.quote', () => {
  it('previews the cancellation of the whole booking', async () => {
    const { trips, state, log, emitted } = setup();
    const quote = await trips.cancellation.quote(TKT, { reason: ' Change of plans ' });
    expect(log[0]).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/cancellations/quote`,
      body: { reason: 'Change of plans' },
    });
    expect(quote).toEqual({
      id: 'cnq_1',
      bookingId: TKT,
      scope: {},
      refund: { amount: '23456.14', currency: 'INR' },
      penalty: { amount: '6000.00', currency: 'INR' },
      nonRefundable: { amount: '2561.40', currency: 'INR' },
      refundMethods: ['original', 'wallet', 'voucher'],
      eta: '5-7 business days',
      voidEligible: false,
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expect(state().cancelQuote).toBe(quote);
    expect(emitted('trip:cancelQuoted').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: TKT, quote }),
    ]);
  });

  it('previews a partial scope and checks it against the cached trip', async () => {
    const { trips, log } = setup();
    // not cached: the backend judges the scope
    const remote = await rejection(() => trips.cancellation.quote(TKT, { passengerIds: ['9'] }));
    expect(remote).toBeInstanceOf(UnprocessableError);
    expect(remote.fieldErrors).toEqual({ 'passengerIds.0': ['9 is not part of this booking'] });
    await trips.get(TKT);
    const requests = log.length;
    for (const [scope, expected] of [
      [{ passengerIds: ['9'] }, ['passengerIds[0]:unknown']],
      [{ sliceIds: ['nope'] }, ['sliceIds[0]:unknown']],
      [{ passengerIds: '1' }, ['passengerIds:type']],
      [{ passengerIds: ['1', '1'] }, ['passengerIds[1]:duplicate']],
      [{ reason: 5 }, ['reason:type']],
      [{ reason: 'x'.repeat(2001) }, ['reason:maxLength']],
    ]) {
      const error = await rejection(() => trips.cancellation.quote(TKT, scope));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toHaveLength(requests);
    const quote = await trips.cancellation.quote(TKT, {
      passengerIds: ['3'],
      sliceIds: [`${TKT}:1:1`],
    });
    expect(log[log.length - 1].body).toEqual({ passengerIds: ['3'], sliceIds: [`${TKT}:1:1`] });
    expect(quote.scope).toEqual({ passengerIds: ['3'], sliceIds: [`${TKT}:1:1`] });
    expect(quote.penalty.amount).toBe('1500.00');
  });

  it('maps a refusal to ServicingError with the action it concerns', async () => {
    const { trips, state } = setup();
    const dead = await rejection(() => trips.cancellation.quote('bkg_cancelled_1'));
    expect(dead).toBeInstanceOf(ServicingError);
    expect(dead).toMatchObject({
      action: 'cancel',
      reason: 'already_cancelled',
      code: 'CANCEL_NOT_ALLOWED',
    });
    const partial = await rejection(() => trips.cancellation.quote(HLD, { passengerIds: ['1'] }));
    expect(partial).toBeInstanceOf(ServicingError);
    expect(partial).toMatchObject({ action: 'cancel_partial', reason: 'not_allowed' });
    expect(state().cancelQuote).toBeNull();
    expect(await rejection(() => trips.cancellation.quote('bkg_missing'))).toBeInstanceOf(
      NotFoundError
    );
  });

  it('reads an Amadeus order with a refund preview through the adapter', async () => {
    const { trips } = setup();
    // the ticketed order fixture carries the refund preview of its REFUND rule
    const order = structuredClone(ticketedOrder.data);
    const route = (data) =>
      http.post(`${BASE}/v1/bookings/:id/cancellations/quote`, () =>
        HttpResponse.json({
          data,
          dictionaries: ticketedOrder.dictionaries,
          meta: { quoteId: 'cnq_amadeus', expiresAt: '2026-12-14T10:30:00Z' },
        })
      );
    server.use(route(order));
    const quote = await trips.cancellation.quote(TKT);
    expect(quote).toMatchObject({
      id: 'cnq_amadeus',
      bookingId: TKT,
      scope: {},
      refund: { amount: '19142.25', currency: 'INR' },
      penalty: { amount: '10500.00', currency: 'INR' },
      refundMethods: ['original'],
      voidEligible: false,
      expiresAt: '2026-12-14T10:30:00Z',
    });
    expect(quote.breakdown.farePaid).toEqual({ amount: '26936.25', currency: 'INR' });
    // no preview, nothing to quote from
    const bare = structuredClone(ticketedOrder.data);
    delete bare.flightOffers[0].fareRules;
    server.use(route(bare));
    const none = await rejection(() => trips.cancellation.quote(TKT, { passengerIds: ['1'] }));
    expect(none).toBeInstanceOf(ServicingError);
    expect(none).toMatchObject({ action: 'cancel_partial', reason: 'no_refund_preview' });
  });
});

describe('trips.cancellation.confirm', () => {
  it('cancels the booking, moves it to the cancelled phase and tracks the refund', async () => {
    const { trips, state, log, emitted, db } = setup({
      seed: (d) =>
        d.collection('bookings').set('ord_1', {
          id: 'ord_1',
          status: 'ticketed',
          order: { ...structuredClone(ticketedOrder.data), id: 'ord_1' },
          dictionaries: ticketedOrder.dictionaries,
        }),
    });
    await trips.list();
    await trips.list({ phase: 'cancelled' });
    expect(state().byPhase.upcoming.ids).toContain('ord_1');
    const quote = await trips.cancellation.quote('ord_1');
    const cancellation = await trips.cancellation.confirm(quote.id, {
      refundMethod: 'original',
      acknowledge: true,
      reason: 'Change of plans',
    });
    const confirm = log[log.length - 1];
    expect(confirm).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/ord_1/cancellations/${quote.id}/confirm`,
      body: { refundMethod: 'original', acknowledge: true, reason: 'Change of plans' },
    });
    expect(typeof confirm.headers['idempotency-key']).toBe('string');
    expect(cancellation).toEqual({
      id: 'cxl_1',
      bookingId: 'ord_1',
      status: 'cancelled',
      refund: {
        id: 'rf_1',
        bookingId: 'ord_1',
        amount: quote.refund,
        method: 'original',
        status: 'processing',
        eta: '2026-12-21T10:00:00Z',
        updatedAt: '2026-12-14T10:00:00Z',
      },
    });
    const s = state();
    expect(s.byId.ord_1).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(s.byId.ord_1.nextSegment).toBeUndefined();
    expect(s.byPhase.upcoming.ids).not.toContain('ord_1');
    expect(s.byPhase.cancelled.ids).toEqual(['ord_1', 'bkg_cancelled_1']);
    expect(s.cancelQuote).toBeNull();
    expect(s.refunds.ord_1).toEqual([cancellation.refund]);
    const events = emitted('trip:cancelled').map((e) => e.payload);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      bookingId: 'ord_1',
      cancellation,
      partial: false,
      scope: {},
    });
    expect(events[0].trip).toBe(s.byId.ord_1);
    // telemetry `refund`, with the refunded amount
    const tracked = emitted('telemetry:track').map((e) => e.payload);
    expect(tracked.map((p) => p.event)).toContain('refund');
    expect(tracked.find((p) => p.event === 'refund').props).toMatchObject({
      currency: 'INR',
      value: 23456.14,
    });
    // the record of the booking routes was cancelled too
    expect(db.collection('bookings').get('ord_1').status).toBe('cancelled');
  });

  it('cancels a partial scope and keeps the trip upcoming', async () => {
    const { trips, state, emitted } = setup();
    await trips.list();
    const quote = await trips.cancellation.quote(TKT, { passengerIds: ['3'] });
    const cancellation = await trips.cancellation.confirm(quote.id, {
      refundMethod: 'voucher',
      acknowledge: true,
    });
    expect(cancellation.refund).toMatchObject({ method: 'voucher', status: 'completed' });
    const trip = state().byId[TKT];
    expect(trip).toMatchObject({ status: 'ticketed', phase: 'upcoming' });
    expect(trip.travelers.map((t) => t.id)).toEqual(['1', '2', '4']);
    expect(state().byPhase.upcoming.ids).toContain(TKT);
    expect(emitted('trip:cancelled')[0].payload).toMatchObject({
      partial: true,
      scope: { passengerIds: ['3'] },
    });
  });

  it('marks the cached trip cancelled when the backend does not answer with it', async () => {
    const { trips, state, log } = setup();
    await trips.get(TKT);
    const quote = await trips.cancellation.quote(TKT);
    server.use(
      http.post(`${BASE}/v1/bookings/:id/cancellations/:quoteId/confirm`, () =>
        HttpResponse.json({ data: { id: 'cxl_x', status: 'processing' } })
      )
    );
    const cancellation = await trips.cancellation.confirm(quote.id, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(cancellation).toEqual({ id: 'cxl_x', bookingId: TKT, status: 'processing' });
    expect(state().byId[TKT]).toMatchObject({
      status: 'cancelled',
      phase: 'cancelled',
      availableActions: [],
    });
    expect(state().current.phase).toBe('cancelled');
    // the cached trip is outdated: the next get reads the order again
    const requests = log.length;
    await trips.get(TKT);
    expect(log).toHaveLength(requests + 1);
  });

  it('validates the confirmation against the quote on file', async () => {
    const { trips, log, state } = setup();
    expect(
      issues(
        await rejection(() =>
          trips.cancellation.confirm('cnq_1', { refundMethod: 'original', acknowledge: true })
        )
      )
    ).toEqual(['quoteId:unknown_quote']);
    const quote = await trips.cancellation.quote(HLD);
    expect(quote.refundMethods).toEqual(['original']);
    for (const [params, expected] of [
      [{}, ['refundMethod:enum', 'acknowledge:required']],
      [{ refundMethod: 'cash', acknowledge: true }, ['refundMethod:enum']],
      [{ refundMethod: 'wallet', acknowledge: true }, ['refundMethod:not_offered']],
      [{ refundMethod: 'original', acknowledge: 'yes' }, ['acknowledge:required']],
      [{ refundMethod: 'original', acknowledge: true, reason: 7 }, ['reason:type']],
      [undefined, ['refundMethod:enum', 'acknowledge:required']],
    ]) {
      const error = await rejection(() => trips.cancellation.confirm(quote.id, params));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toHaveLength(1);
    expect(state().cancelQuote).toBe(quote);
    // an unpaid hold is cancelled without a refund
    const cancellation = await trips.cancellation.confirm(quote.id, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(cancellation.refund).toBeUndefined();
    expect(state().refunds).toEqual({});
  });

  it('rejects an expired quote with ServicingError{quote_expired}, locally and from the backend', async () => {
    const { trips, state, log, clock } = setup();
    const params = { refundMethod: 'original', acknowledge: true };
    const quote = await trips.cancellation.quote(TKT);
    const remote = await rejection(() =>
      trips.cancellation.confirm(quote.id, params, {
        headers: { 'X-Mock-Scenario': 'quote_expired' },
      })
    );
    expect(remote).toBeInstanceOf(ServicingError);
    expect(remote).toMatchObject({
      action: 'cancel',
      reason: 'quote_expired',
      code: 'CANCEL_NOT_ALLOWED',
      status: 409,
    });
    expect(state().cancelQuote).toEqual({ ...quote, expired: true });
    const requests = log.length;
    const local = await rejection(() => trips.cancellation.confirm(quote.id, params));
    expect(local).toBeInstanceOf(ServicingError);
    expect(local).toMatchObject({ action: 'cancel', reason: 'quote_expired' });
    expect(local.details).toEqual({ quoteId: quote.id, bookingId: TKT });
    expect(log).toHaveLength(requests);

    const scoped = await trips.cancellation.quote(TKT, { passengerIds: ['1'] });
    clock.t += 15 * MINUTE;
    const late = await rejection(() => trips.cancellation.confirm(scoped.id, params));
    expect(late).toMatchObject({ action: 'cancel_partial', reason: 'quote_expired' });

    // a backend that only says "gone" is mapped to the same error
    clock.t = NOW;
    const again = await trips.cancellation.quote(TKT);
    server.use(
      http.post(`${BASE}/v1/bookings/:id/cancellations/:quoteId/confirm`, () =>
        problem(410, 'GONE')
      )
    );
    const gone = await rejection(() => trips.cancellation.confirm(again.id, params));
    expect(gone).toBeInstanceOf(ServicingError);
    expect(gone).toMatchObject({ action: 'cancel', reason: 'quote_expired' });
    expect(gone.cause.status).toBe(410);
  });

  it('flags the cancellation quote as expired when its time is up', async () => {
    vi.useFakeTimers({ toFake: FAKE_TIMERS });
    const { trips, state, clock, timers } = setup({ direct: true });
    await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    const quote = await trips.cancellation.quote(TKT);
    expect(timers()).toBe(2);
    clock.t += 15 * MINUTE;
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(state().cancelQuote).toEqual({ ...quote, expired: true });
    expect(state().changeQuote.expired).toBe(true);
    expect(timers()).toBe(0);
  });
});

describe('trips.refunds, trips.refundStatus', () => {
  it('loads the refunds of a booking once and announces what is new or changed', async () => {
    const { trips, state, log, emitted, clock } = setup();
    const refunds = await trips.refunds('bkg_cancelled_1');
    expect(log[0].path).toBe('/v1/bookings/bkg_cancelled_1/refunds');
    expect(refunds).toEqual([
      {
        id: 'rf_trip_0001',
        bookingId: 'bkg_cancelled_1',
        amount: { amount: '24955.74', currency: 'INR' },
        method: 'original',
        status: 'processing',
        eta: '2026-12-19T10:00:00Z',
        updatedAt: '2026-12-13T10:00:00Z',
      },
    ]);
    expect(state().refunds).toEqual({ bkg_cancelled_1: refunds });
    expect(emitted('trip:refundUpdated').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: 'bkg_cancelled_1', refund: refunds[0] }),
    ]);
    // cached; a fresh read without a change announces nothing
    expect(await trips.refunds('bkg_cancelled_1')).toEqual(refunds);
    expect(log).toHaveLength(1);
    await trips.refunds('bkg_cancelled_1', { fresh: true });
    expect(log).toHaveLength(2);
    expect(emitted('trip:refundUpdated')).toHaveLength(1);
    // once the refund completes, the change is announced with the previous state
    clock.t += 6 * DAY;
    const [done] = await trips.refunds('bkg_cancelled_1', { fresh: true });
    expect(done.status).toBe('completed');
    const last = emitted('trip:refundUpdated')[1].payload;
    expect(last.refund).toEqual(done);
    expect(last.previous).toEqual(refunds[0]);
    expect(state().refunds.bkg_cancelled_1).toEqual([done]);
    // a booking without refunds is cached as such
    expect(await trips.refunds(TKT)).toEqual([]);
    expect(await trips.refunds(TKT)).toEqual([]);
    expect(log.filter((e) => e.path.includes(enc(TKT)))).toHaveLength(1);
  });

  it('polls one refund and merges it into the slice', async () => {
    const { trips, state, emitted, clock } = setup();
    const refund = await trips.refundStatus('rf_trip_0001');
    expect(refund).toMatchObject({
      id: 'rf_trip_0001',
      bookingId: 'bkg_cancelled_1',
      status: 'processing',
    });
    expect(state().refunds.bkg_cancelled_1).toEqual([refund]);
    expect(emitted('trip:refundUpdated')).toHaveLength(1);
    await trips.refundStatus('rf_trip_0001');
    expect(emitted('trip:refundUpdated')).toHaveLength(1);
    clock.t += 6 * DAY;
    const done = await trips.refundStatus('rf_trip_0001');
    expect(done.status).toBe('completed');
    expect(emitted('trip:refundUpdated')[1].payload).toMatchObject({
      refund: done,
      previous: refund,
    });
    // a refund learnt on the way does not stand for the whole list
    const listed = await trips.refunds('bkg_cancelled_1');
    expect(listed).toEqual([done]);
    expect(await rejection(() => trips.refundStatus('rf_nope'))).toBeInstanceOf(NotFoundError);
    expect(await rejection(() => trips.refundStatus(''))).toBeInstanceOf(ValidationError);
    expect(await rejection(() => trips.refunds())).toBeInstanceOf(ValidationError);
    server.use(http.get(`${BASE}/v1/refunds/:id`, () => HttpResponse.json({ data: { id: 'x' } })));
    expect((await rejection(() => trips.refundStatus('rf_trip_0001'))).code).toBe(
      'INVALID_RESPONSE'
    );
  });
});

// ── disruptions ──────────────────────────────────────────────────────────────────────────────────

describe('trips.disruptions', () => {
  it('lists the disruptions of a booking and announces the new ones once', async () => {
    const { trips, state, log, emitted } = setup();
    const list = await trips.disruptions('bkg_disrupted');
    expect(log[0].path).toBe('/v1/bookings/bkg_disrupted/disruptions');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'dsr_0001',
      type: 'schedule_change',
      segmentIds: ['bkg_disrupted:1:2'],
      status: 'open',
      respondBy: '2026-12-17T10:00:00Z',
    });
    expect(list[0].options.map((o) => [o.id, o.type])).toEqual([
      ['opt_accept', 'accept'],
      ['opt_alternative', 'alternative'],
      ['opt_refund', 'refund'],
      ['opt_voucher', 'voucher'],
    ]);
    expect(list[0].options[2].refund).toEqual(TOTAL);
    expect(state().disruptions).toEqual({ bkg_disrupted: list });
    expect(emitted('trip:disruption').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: 'bkg_disrupted', disruption: list[0] }),
    ]);
    await trips.disruptions('bkg_disrupted');
    expect(emitted('trip:disruption')).toHaveLength(1);
    expect(await trips.disruptions(TKT)).toEqual([]);
    expect(await rejection(() => trips.disruptions(''))).toBeInstanceOf(ValidationError);
  });

  it('accepts the new schedule: the trip changes', async () => {
    const { trips, state, log, emitted } = setup();
    await trips.list();
    await trips.disruptions('bkg_disrupted');
    const trip = await trips.disruptions.respond('bkg_disrupted', 'dsr_0001', {
      optionId: 'opt_accept',
    });
    const sent = log[log.length - 1];
    expect(sent).toMatchObject({
      method: 'POST',
      path: '/v1/bookings/bkg_disrupted/disruptions/dsr_0001/respond',
      body: { optionId: 'opt_accept' },
    });
    expect(typeof sent.headers['idempotency-key']).toBe('string');
    expect(trip.itinerary.offers[0].slices[0].segments[0].departureAt).toBe('2028-01-22T08:30:00');
    expect(trip.phase).toBe('upcoming');
    expect(state().byId.bkg_disrupted).toBe(trip);
    expect(state().disruptions.bkg_disrupted[0].status).toBe('responded');
    expect(emitted('trip:changed').map((e) => e.payload)).toEqual([
      expect.objectContaining({
        bookingId: 'bkg_disrupted',
        reason: 'disruption',
        disruptionId: 'dsr_0001',
        optionId: 'opt_accept',
        trip,
      }),
    ]);
    expect(emitted('trip:cancelled')).toEqual([]);
    expect(trips.summary(trip).hasDisruption).toBe(false);
    // the airline takes one answer
    const again = await rejection(() =>
      trips.disruptions.respond('bkg_disrupted', 'dsr_0001', { optionId: 'opt_refund' })
    );
    expect(again).toBeInstanceOf(ServicingError);
    expect(again.reason).toBe('already_responded');
  });

  it('takes the refund: the trip is cancelled and the refund tracked', async () => {
    const { trips, state, emitted } = setup();
    await trips.list();
    const trip = await trips.disruptions.respond('bkg_disrupted', 'dsr_0001', {
      optionId: 'opt_refund',
    });
    expect(trip).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(state().byPhase.upcoming.ids).toEqual([TKT, HLD]);
    expect(state().refunds.bkg_disrupted).toMatchObject([
      { amount: TOTAL, method: 'original', status: 'processing' },
    ]);
    const events = emitted('trip:cancelled').map((e) => e.payload);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      bookingId: 'bkg_disrupted',
      reason: 'disruption',
      optionId: 'opt_refund',
    });
    expect(events[0].refund).toEqual(state().refunds.bkg_disrupted[0]);
    expect(emitted('trip:changed')).toEqual([]);
    expect(emitted('trip:refundUpdated')).toHaveLength(1);
  });

  it('reads the trip again when the backend does not answer with it', async () => {
    const { trips, log } = setup({
      extra: [
        http.post(`${BASE}/v1/bookings/:id/disruptions/:did/respond`, () =>
          HttpResponse.json({ data: { ok: true } })
        ),
      ],
    });
    const trip = await trips.disruptions.respond('ord_7', 'dsr_1', { optionId: 'opt_accept' });
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual([
      'POST /v1/bookings/ord_7/disruptions/dsr_1/respond',
      `GET ${ORDERS}/ord_7`,
    ]);
    expect(trip.id).toBe('ord_7');
  });

  it('validates the answer against the disruption it knows', async () => {
    const { trips, log } = setup();
    for (const [args, expected] of [
      [['', 'dsr_0001', { optionId: 'opt_accept' }], ['bookingId:required']],
      [['bkg_disrupted', '', { optionId: 'opt_accept' }], ['disruptionId:required']],
      [['bkg_disrupted', 'dsr_0001', {}], ['optionId:required']],
      [['bkg_disrupted', 'dsr_0001', 'opt_accept'], ['params:type']],
    ]) {
      const error = await rejection(() => trips.disruptions.respond(...args));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toEqual([]);
    // unknown to the module: the backend judges
    const remote = await rejection(() =>
      trips.disruptions.respond('bkg_disrupted', 'dsr_0001', { optionId: 'opt_nope' })
    );
    expect(remote).toBeInstanceOf(UnprocessableError);
    await trips.disruptions('bkg_disrupted');
    const requests = log.length;
    const local = await rejection(() =>
      trips.disruptions.respond('bkg_disrupted', 'dsr_0001', { optionId: 'opt_nope' })
    );
    expect(local).toBeInstanceOf(ValidationError);
    expect(local.issues[0]).toMatchObject({
      path: 'optionId',
      code: 'unknown',
      params: { allowed: ['opt_accept', 'opt_alternative', 'opt_refund', 'opt_voucher'] },
    });
    expect(log).toHaveLength(requests);
    expect(
      await rejection(() =>
        trips.disruptions.respond('bkg_disrupted', 'dsr_nope', { optionId: 'x' })
      )
    ).toBeInstanceOf(NotFoundError);
  });
});

// ── post-booking ancillaries and their amendment ─────────────────────────────────────────────────

describe('trips.ancillaries', () => {
  it('returns the ancillaries module bound to the booking', () => {
    const bound = { catalog: vi.fn() };
    const withContext = vi.fn(() => bound);
    const { trips } = setup({ modules: { ancillaries: { withContext } }, authenticated: false });
    expect(trips.ancillaries(TKT)).toBe(bound);
    expect(withContext).toHaveBeenCalledWith({ bookingId: TKT });
    expect(issues(thrown(() => trips.ancillaries('')))).toEqual(['bookingId:required']);
  });

  it('binds an ancillaries module without withContext itself', async () => {
    const catalog = vi.fn(async () => ({ services: [] }));
    const selected = vi.fn(() => []);
    const destroy = vi.fn();
    const { trips } = setup({ modules: { ancillaries: { catalog, selected, destroy } } });
    const bound = trips.ancillaries(TKT);
    expect(bound.destroy).toBeUndefined();
    expect(bound.selected).toBe(selected);
    const opts = { timeoutMs: 1 };
    await bound.catalog({ fresh: true }, opts);
    expect(catalog).toHaveBeenCalledWith({ fresh: true, context: { bookingId: TKT } }, opts);
    await bound.catalog();
    expect(catalog.mock.calls[1][0]).toEqual({ context: { bookingId: TKT } });
  });

  it('needs the ancillaries module', () => {
    const { trips } = setup();
    const error = thrown(() => trips.ancillaries(TKT));
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('ancillaries');
  });

  it('mirrors what was selected for a booking as the pending amendment', () => {
    const { state, events } = setup();
    events.emit('ancillaries:changed', {
      action: 'add',
      context: { itineraryId: 'itn_1' },
      selected: [SEAT],
      total: SEAT.price,
    });
    expect(state().pendingAmendment).toBeNull();
    events.emit('ancillaries:changed', {
      action: 'add',
      context: { bookingId: TKT },
      selected: [SEAT],
      total: SEAT.price,
    });
    expect(state().pendingAmendment).toEqual({
      bookingId: TKT,
      items: [SEAT],
      total: SEAT.price,
      quoted: false,
    });
  });
});

describe('trips.amendment', () => {
  const withSelections = (db) => db.collection('selections').set(TKT, [SEAT]);

  it('quotes the add-ons, pays and applies them', async () => {
    const payments = paymentsPort();
    const { trips, state, log, emitted } = setup({ payments, seed: withSelections });
    const quote = await trips.amendment.quote(TKT);
    expect(log[0]).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/amendments/quote`,
    });
    expect(quote).toMatchObject({
      total: { amount: '450.00', currency: 'INR' },
      items: [SEAT],
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expect(state().pendingAmendment).toEqual({
      bookingId: TKT,
      id: 'amq_1',
      items: [SEAT],
      total: { amount: '450.00', currency: 'INR' },
      expiresAt: '2026-12-14T10:15:00Z',
      quoted: true,
    });
    const ui = { container: null };
    const result = await trips.amendment.confirm(TKT, { payment: CARD }, ui);
    expect(payments.pay).toHaveBeenCalledWith(
      TKT,
      {
        ...CARD,
        metadata: {
          purpose: 'amendment',
          quoteId: 'amq_1',
          amount: { amount: '450.00', currency: 'INR' },
        },
      },
      ui
    );
    const confirm = log[log.length - 1];
    expect(confirm).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/amendments/confirm`,
      body: { quoteId: 'amq_1', paymentIntentId: 'pi_1' },
    });
    expect(result.intent.id).toBe('pi_1');
    expect(result.booking.itinerary.ancillaries.map((a) => a.id)).toContain('sel_1');
    expect(result.booking.payment.total.amount).toBe('32467.54');
    expect(state().byId[TKT]).toBe(result.booking);
    expect(state().pendingAmendment).toBeNull();
    expect(emitted('trip:changed').map((e) => e.payload)).toEqual([
      expect.objectContaining({
        bookingId: TKT,
        reason: 'amendment',
        items: [SEAT],
        trip: result.booking,
      }),
    ]);
  });

  it('wants a quote first, a live one, and the payments package', async () => {
    const { trips, state, log, clock } = setup({ seed: withSelections });
    expect(issues(await rejection(() => trips.amendment.confirm(TKT)))).toEqual([
      'bookingId:unknown_quote',
    ]);
    // selections mirrored from the ancillaries module are not a quote yet
    await trips.amendment.quote(TKT);
    expect(issues(await rejection(() => trips.amendment.confirm('bkg_other')))).toEqual([
      'bookingId:unknown_quote',
    ]);
    expect(issues(await rejection(() => trips.amendment.confirm(TKT, { payment: 1 })))).toEqual([
      'payment:type',
    ]);
    // without the payments package the confirmation of a payable quote is unsupported
    const unsupported = await rejection(() => trips.amendment.confirm(TKT, { payment: CARD }));
    expect(unsupported).toBeInstanceOf(UnsupportedError);
    expect(log).toHaveLength(1);
    clock.t += 15 * MINUTE;
    const late = await rejection(() => trips.amendment.confirm(TKT, { payment: CARD }));
    expect(late).toBeInstanceOf(ServicingError);
    expect(late.reason).toBe('quote_expired');
    expect(state().pendingAmendment.expired).toBe(true);
    expect(log).toHaveLength(1);
  });

  it('maps the refusals of the backend', async () => {
    const payments = paymentsPort();
    const { trips, state } = setup({ payments, seed: withSelections });
    const nothing = await rejection(() => trips.amendment.quote('bkg_disrupted'));
    expect(nothing).toBeInstanceOf(ServicingError);
    expect(nothing.reason).toBe('nothing_to_amend');
    expect(await rejection(() => trips.amendment.quote(''))).toBeInstanceOf(ValidationError);
    await trips.amendment.quote(TKT);
    // money is due: the module must be told how it is paid
    expect(issues(await rejection(() => trips.amendment.confirm(TKT)))).toEqual([
      'payment:required',
    ]);
    expect(payments.pay).not.toHaveBeenCalled();
    const expired = await rejection(() =>
      trips.amendment.confirm(TKT, { payment: CARD }, undefined, {
        headers: { 'X-Mock-Scenario': 'quote_expired' },
      })
    );
    expect(expired).toBeInstanceOf(ServicingError);
    expect(expired.reason).toBe('quote_expired');
    expect(state().pendingAmendment.expired).toBe(true);
  });

  it('flags the amendment quote as expired when its time is up', async () => {
    vi.useFakeTimers({ toFake: FAKE_TIMERS });
    const { trips, state, clock, events, timers } = setup({
      seed: withSelections,
      direct: true,
    });
    await trips.amendment.quote(TKT);
    expect(timers()).toBe(1);
    clock.t += 15 * MINUTE;
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(state().pendingAmendment).toMatchObject({ quoted: true, expired: true });
    // a new selection replaces the quote (and its timer)
    await trips.amendment.quote(TKT);
    expect(timers()).toBe(1);
    events.emit('ancillaries:changed', {
      context: { bookingId: TKT },
      selected: [],
      total: undefined,
    });
    expect(state().pendingAmendment).toEqual({ bookingId: TKT, items: [], quoted: false });
    expect(timers()).toBe(0);
  });
});

// ── service requests ─────────────────────────────────────────────────────────────────────────────

describe('trips.requests', () => {
  it('queues a name correction and records it on the cached trip', async () => {
    const { trips, state, log, emitted } = setup();
    await trips.list();
    const request = await trips.requests.nameCorrection(TKT, {
      passengerId: '2',
      fields: { firstName: ' PRIYANKA ', gender: 'F', dob: '1990-07-23' },
      reason: 'Typo on the ticket',
    });
    expect(log[1]).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/requests`,
      body: {
        type: 'name_correction',
        passengerId: '2',
        fields: { firstName: 'PRIYANKA', gender: 'F', dob: '1990-07-23' },
        reason: 'Typo on the ticket',
      },
    });
    expect(request).toMatchObject({
      id: 'srq_1',
      bookingId: TKT,
      type: 'name_correction',
      status: 'submitted',
      createdAt: '2026-12-14T10:00:00Z',
      note: 'Typo on the ticket',
    });
    expect(state().byId[TKT].requests).toEqual([request]);
    expect(emitted('trip:requestSubmitted').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: TKT, request }),
    ]);
  });

  it('queues special assistance, a split and a free-form request', async () => {
    const { trips, state, log } = setup();
    await trips.list();
    const assistance = await trips.requests.specialAssistance(TKT, {
      passengerId: '1',
      codes: ['wchr', 'BLND'],
      note: 'Needs help to the gate',
    });
    expect(log[1].body).toEqual({
      type: 'special_assistance',
      passengerId: '1',
      codes: ['WCHR', 'BLND'],
      note: 'Needs help to the gate',
    });
    expect(assistance).toMatchObject({ type: 'special_assistance', status: 'submitted' });
    const split = await trips.requests.splitPnr(TKT, { passengerIds: ['3', '4'] });
    expect(log[2].body).toEqual({ type: 'split_pnr', passengerIds: ['3', '4'] });
    expect(split).toMatchObject({ type: 'split_pnr', status: 'in_progress' });
    const other = await trips.requests.other(TKT, {
      type: 'Meal_Request',
      note: 'Jain meal for everyone',
      attachments: ['doc_1', { id: 'doc_2' }],
    });
    expect(log[3].body).toEqual({
      type: 'meal_request',
      note: 'Jain meal for everyone',
      attachments: ['doc_1', { id: 'doc_2' }],
    });
    expect(other).toMatchObject({ type: 'meal_request', note: 'Jain meal for everyone' });
    expect(state().byId[TKT].requests.map((r) => r.type)).toEqual([
      'special_assistance',
      'split_pnr',
      'meal_request',
    ]);
    // the requests survive a re-read of the trip that does not carry them
    await trips.list();
    expect(state().byId[TKT].requests).toHaveLength(3);
  });

  it('uploads file attachments as multipart form data', async () => {
    const { trips, log } = setup();
    const file = new File(['%PDF'], 'letter.pdf', { type: 'application/pdf' });
    const request = await trips.requests.other(TKT, {
      type: 'medical_clearance',
      note: 'Doctor letter attached',
      attachments: [file, new Blob(['x']), 'doc_9'],
    });
    expect(log[0].headers['content-type']).toMatch(/^multipart\/form-data/);
    expect(log[0].body).toContain('letter.pdf');
    expect(log[0].body).toContain('attachment-2');
    expect(log[0].body).toContain('doc_9');
    expect(request).toMatchObject({ type: 'medical_clearance', attachments: 3 });
  });

  it('applies a contact update to the order at once', async () => {
    const { trips, state, log, emitted } = setup();
    await trips.list();
    const request = await trips.requests.updateContact(TKT, {
      email: 'new.address@example.com',
      phone: { countryCode: '91', number: '9811000000' },
    });
    // the listed trip has no wire order: it is read first, then patched
    expect(log.slice(1).map((e) => `${e.method} ${e.path}`)).toEqual([
      `GET ${ORDERS}/${enc(TKT)}`,
      `PATCH ${ORDERS}/${enc(TKT)}`,
    ]);
    const patch = log[2].body.data;
    expect(patch.type).toBe('flight-order');
    expect(patch.contacts).toHaveLength(1);
    expect(patch.contacts[0]).toMatchObject({
      purpose: 'STANDARD',
      emailAddress: 'new.address@example.com',
      phones: [expect.objectContaining({ countryCallingCode: '91', number: '9811000000' })],
    });
    // the rest of the contact travels along: a PATCH replaces it
    expect(patch.contacts[0].address).toMatchObject({ cityName: 'New Delhi' });
    expect(patch.remarks).toBeUndefined();
    expect(request).toEqual({
      id: `${TKT}:rq:update_contact:${NOW}`,
      bookingId: TKT,
      type: 'update_contact',
      status: 'done',
      createdAt: '2026-12-14T10:00:00Z',
    });
    const trip = state().byId[TKT];
    expect(trip.contact.email).toBe('new.address@example.com');
    expect(trip.requests).toEqual([request]);
    // the order route knows nothing of the facade's policy: what the listing said is kept
    expect(trip.reference).toBe('WF8K2Q4M');
    expect(trip.availableActions).toEqual(expect.arrayContaining(['change', 'cancel']));
    expect(trip.raw.id).toBe(TKT);
    expect(emitted('trip:requestSubmitted')[0].payload).toMatchObject({ bookingId: TKT, request });
    // the GST details travel only when they are changed
    await trips.requests.updateContact(TKT, {
      gst: { number: GSTIN, company: 'ACME INFOTECH PVT LTD' },
    });
    const withGst = log[log.length - 1].body.data;
    expect(withGst.contacts.map((c) => c.purpose)).toEqual(['STANDARD', 'INVOICE']);
    expect(withGst.remarks.general[0].text).toContain(`GSTIN ${GSTIN}`);
    // cached with its wire order by now: no second read
    expect(log.filter((e) => e.method === 'GET' && e.path.startsWith(ORDERS))).toHaveLength(1);
  });

  it('adds travel documents to a traveler of the order', async () => {
    const { trips, state, log } = setup();
    const passport = {
      type: 'passport',
      number: 'Z1234567',
      issuingCountry: 'IN',
      nationality: 'IN',
      expiry: '2034-05-01',
    };
    const request = await trips.requests.updateDocuments(TKT, {
      passengerId: '4',
      documents: [passport],
    });
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual([
      `GET ${ORDERS}/${enc(TKT)}`,
      `PATCH ${ORDERS}/${enc(TKT)}`,
    ]);
    const traveler = log[1].body.data.travelers[0];
    expect(traveler.id).toBe('4');
    expect(traveler.documents).toEqual([
      expect.objectContaining({
        documentType: 'PASSPORT',
        number: 'Z1234567',
        issuanceCountry: 'IN',
        expiryDate: '2034-05-01',
      }),
    ]);
    // as in the documented example, the traveler's current name travels along
    expect(traveler.name).toMatchObject({ lastName: 'SHARMA' });
    expect(request).toMatchObject({ type: 'update_documents', status: 'done', bookingId: TKT });
    expect(state().byId[TKT].travelers[3].documents).toEqual([
      expect.objectContaining({ type: 'passport', number: 'Z1234567' }),
    ]);
  });

  it('validates every request before any network call', async () => {
    const { trips, log } = setup();
    await trips.list();
    const requests = log.length;
    const r = trips.requests;
    for (const [call, expected] of [
      [() => r.nameCorrection(TKT, {}), ['passengerId:required', 'fields:required']],
      [
        () => r.nameCorrection(TKT, { passengerId: '9', fields: { firstName: 'A' } }),
        ['passengerId:unknown'],
      ],
      [
        () =>
          r.nameCorrection(TKT, {
            passengerId: '1',
            fields: {
              firstName: 'R0HAN',
              nationality: 'IN',
              gender: 'Q',
              dob: '2999-01-01',
              title: '',
            },
            reason: 9,
          }),
        [
          'fields.firstName:name',
          'fields.nationality:unsupported',
          'fields.gender:enum',
          'fields.dob:date',
          'fields.title:type',
          'reason:type',
        ],
      ],
      [() => r.specialAssistance(TKT, { passengerId: '1' }), ['codes:required']],
      [
        () => r.specialAssistance(TKT, { passengerId: '1', codes: ['WCHR', 'wchr', 'wheelchair'] }),
        ['codes[1]:duplicate', 'codes[2]:assistanceCode'],
      ],
      [() => r.updateContact(TKT, {}), ['contact:required']],
      [() => r.updateContact(TKT), ['contact:required']],
      [
        () => r.updateContact(TKT, { email: 'nope', phone: { number: '1' }, fax: '1', gst: {} }),
        [
          'contact.fax:unsupported',
          'contact.email:email',
          'contact.phone:phone',
          'contact.gst.number:gstin',
          'contact.gst.company:required',
        ],
      ],
      [() => r.updateDocuments(TKT, {}), ['passengerId:required', 'documents:required']],
      [
        () =>
          r.updateDocuments(TKT, {
            passengerId: '1',
            documents: [
              { type: 'library_card', issuingCountry: 'India', expiry: '2020-01-01' },
              'x',
            ],
          }),
        [
          'documents[0].type:enum',
          'documents[0].number:required',
          'documents[0].issuingCountry:pattern',
          'documents[0].expiry:documentExpiry',
          'documents[1]:type',
        ],
      ],
      [() => r.splitPnr(TKT, {}), ['passengerIds:required']],
      [() => r.splitPnr(TKT, { passengerIds: ['9'] }), ['passengerIds[0]:unknown']],
      [
        () => r.splitPnr(TKT, { passengerIds: ['1', '2', '3', '4'] }),
        ['passengerIds:all_travelers'],
      ],
      [() => r.other(TKT, {}), ['type:required', 'note:required']],
      [() => r.other(TKT, { type: 'Not A Type!', note: 7 }), ['type:pattern', 'note:type']],
      [
        () => r.other(TKT, { type: 'other', note: 'x', attachments: [1, 'doc_1'] }),
        ['attachments[0]:type'],
      ],
      [
        () => r.other(TKT, { type: 'other', note: 'x', attachments: Array(11).fill('doc') }),
        ['attachments:maxLength'],
      ],
      [
        () => r.other(TKT, { type: 'other', note: 'x', attachments: 'doc_1' }),
        ['attachments:type'],
      ],
      [() => r.list(''), ['bookingId:required']],
    ]) {
      const error = await rejection(call);
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toHaveLength(requests);
    // a traveler the order does not have is refused once the order is read
    const unknown = await rejection(() =>
      trips.requests.updateDocuments('ord_9', {
        passengerId: '9',
        documents: [{ type: 'passport', number: 'Z1', issuingCountry: 'IN', expiry: '2034-05-01' }],
      })
    );
    expect(issues(unknown)).toEqual(['passengerId:unknown']);
    expect(log.map((e) => e.method).slice(requests)).toEqual(['GET']);
  });

  it('maps the refusals of the backend to ServicingError', async () => {
    const { trips, emitted } = setup();
    const name = await rejection(() =>
      trips.requests.nameCorrection('bkg_restricted', {
        passengerId: '1',
        fields: { firstName: 'ROHIT' },
      })
    );
    expect(name).toBeInstanceOf(ServicingError);
    expect(name).toMatchObject({ action: 'name_correction', reason: 'not_allowed' });
    const contact = await rejection(() =>
      trips.requests.updateContact('bkg_restricted', { email: 'new@example.com' })
    );
    expect(contact).toBeInstanceOf(ServicingError);
    expect(contact.action).toBe('update_contact');
    const dead = await rejection(() =>
      trips.requests.other('bkg_cancelled_1', { type: 'other', note: 'hello' })
    );
    expect(dead).toMatchObject({ action: 'support', reason: 'already_cancelled' });
    expect(emitted('trip:requestSubmitted')).toEqual([]);
  });

  it('lists the requests of a booking', async () => {
    const { trips, state, log } = setup();
    await trips.get(TKT);
    await trips.requests.other(TKT, { type: 'other', note: 'Call me back' });
    const list = await trips.requests.list(TKT);
    expect(log[log.length - 1]).toMatchObject({
      method: 'GET',
      path: `/v1/bookings/${enc(TKT)}/requests`,
    });
    expect(list.map((r) => [r.id, r.type, r.status])).toEqual([
      ['srq_seed_0001', 'special_assistance', 'in_progress'],
      ['srq_1', 'other', 'submitted'],
    ]);
    expect(state().byId[TKT].requests).toEqual(list);
    // an Amadeus-shaped answer: the remarks of the order, read back through the adapter
    server.use(
      http.get(`${BASE}/v1/bookings/:id/requests`, () =>
        HttpResponse.json({ data: ticketedOrder.data.remarks })
      )
    );
    const remarks = await trips.requests.list(TKT);
    expect(remarks.map((r) => [r.type, r.status, r.note])).toEqual([
      ['other', 'submitted', 'ONLINE BOOKING FROM WAYFARER'],
      ['special_assistance', 'submitted', 'CTCM 919811012345'],
    ]);
    expect(remarks.every((r) => r.bookingId === TKT)).toBe(true);
  });
});

// ── alerts, pay now, void, rate ──────────────────────────────────────────────────────────────────

describe('trips.alerts', () => {
  it('subscribes to and unsubscribes from flight notifications', async () => {
    const { trips, log, db } = setup();
    const subscription = await trips.alerts.subscribe(TKT, { channels: ['push', 'email', 'push'] });
    expect(log[0]).toMatchObject({
      method: 'POST',
      path: `/v1/bookings/${enc(TKT)}/alerts`,
      body: { channels: ['push', 'email'] },
    });
    expect(subscription).toEqual({ bookingId: TKT, channels: ['push', 'email'], subscribed: true });
    expect(await trips.alerts.unsubscribe(TKT)).toBeUndefined();
    expect(log[1]).toMatchObject({ method: 'DELETE', path: `/v1/bookings/${enc(TKT)}/alerts` });
    expect(db.collection('trips.alerts').has(TKT)).toBe(false);
    for (const [params, expected] of [
      [{}, ['channels:required']],
      [{ channels: [] }, ['channels:required']],
      [{ channels: ['push', 'pigeon'] }, ['channels[1]:enum']],
    ]) {
      const error = await rejection(() => trips.alerts.subscribe(TKT, params));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(await rejection(() => trips.alerts.unsubscribe(''))).toBeInstanceOf(ValidationError);
    expect(log).toHaveLength(2);
    expect(
      await rejection(() => trips.alerts.subscribe('bkg_missing', { channels: ['sms'] }))
    ).toBeInstanceOf(NotFoundError);
  });
});

describe('trips.payNow', () => {
  it('pays a held booking through the payments port', async () => {
    const paid = { id: HLD, status: 'ticketed', itinerary: { offers: [] }, availableActions: [] };
    const outcome = { intent: { id: 'pi_7', status: 'succeeded' }, booking: paid };
    const payments = paymentsPort(async () => outcome);
    const { trips, state, log } = setup({ payments });
    await trips.list();
    expect(state().byId[HLD].status).toBe('on_hold');
    const ui = { container: null };
    const result = await trips.payNow(HLD, CARD, ui);
    expect(payments.pay).toHaveBeenCalledWith(HLD, CARD, ui);
    expect(result).toBe(outcome);
    expect(state().byId[HLD]).toMatchObject({ status: 'ticketed', phase: 'upcoming' });
    expect(log).toHaveLength(1);
    // a result without the booking only marks the cached trip as outdated
    const { trips: other, log: otherLog } = setup({
      payments: paymentsPort(async () => ({ intent: { id: 'pi_8' } })),
    });
    await other.get(HLD);
    await other.payNow(HLD, CARD);
    await other.get(HLD);
    expect(otherLog.filter((e) => e.method === 'GET')).toHaveLength(2);
  });

  it('refuses what cannot be paid before asking the port', async () => {
    const payments = paymentsPort();
    const { trips } = setup({
      payments,
      orders: { meta: (id) => (id === 'ord_hold' ? { status: 'on_hold' } : undefined) },
    });
    expect(issues(await rejection(() => trips.payNow('', CARD)))).toEqual(['bookingId:required']);
    expect(issues(await rejection(() => trips.payNow(HLD)))).toEqual(['params:required']);
    await trips.get(TKT);
    const ticketed = await rejection(() => trips.payNow(TKT, CARD));
    expect(ticketed).toBeInstanceOf(ServicingError);
    expect(ticketed).toMatchObject({ action: 'pay_now', reason: 'not_payable' });
    // a hold whose deadline is a known instant in the past
    server.use(
      http.get(`${BASE}/v1/me/trips`, () =>
        HttpResponse.json({
          data: [
            {
              id: 'ord_late',
              status: 'on_hold',
              holdExpiresAt: '2026-12-14T09:00:00Z',
              itinerary: { offers: [] },
            },
          ],
        })
      )
    );
    await trips.list();
    const late = await rejection(() => trips.payNow('ord_late', CARD));
    expect(late).toMatchObject({ action: 'pay_now', reason: 'hold_expired' });
    expect(payments.pay).not.toHaveBeenCalled();
    // an unknown booking is left to the port
    await trips.payNow('ord_unknown', CARD);
    expect(payments.pay).toHaveBeenCalledTimes(1);
  });

  it('needs the payments package', async () => {
    const { trips } = setup();
    const error = await rejection(() => trips.payNow(HLD, CARD));
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('payments');
  });
});

describe('trips.void', () => {
  it('deletes an order that was never ticketed', async () => {
    const { trips, state, log, emitted } = setup();
    await trips.list();
    const cancellation = await trips.void(HLD);
    expect(log.slice(1).map((e) => `${e.method} ${e.path}`)).toEqual([
      `DELETE ${ORDERS}/${enc(HLD)}`,
    ]);
    expect(cancellation).toEqual({ id: `${HLD}:void`, bookingId: HLD, status: 'cancelled' });
    expect(state().byId[HLD]).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(state().byPhase.upcoming.ids).toEqual([TKT, 'bkg_disrupted']);
    expect(emitted('trip:cancelled').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: HLD, cancellation, partial: false }),
    ]);
  });

  it('voids a ticketed booking inside the free window through quote and confirm', async () => {
    const { trips, state, log, emitted } = setup();
    const cancellation = await trips.void('bkg_fresh');
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual([
      `GET ${ORDERS}/bkg_fresh`,
      'POST /v1/bookings/bkg_fresh/cancellations/quote',
      'POST /v1/bookings/bkg_fresh/cancellations/cnq_1/confirm',
    ]);
    expect(log[2].body).toEqual({ refundMethod: 'original', acknowledge: true, reason: 'void' });
    expect(cancellation).toMatchObject({
      bookingId: 'bkg_fresh',
      status: 'cancelled',
      refund: { amount: TOTAL, method: 'original' },
    });
    expect(state().byId.bkg_fresh.phase).toBe('cancelled');
    expect(state().cancelQuote).toBeNull();
    expect(emitted('trip:cancelQuoted')).toHaveLength(1);
    expect(emitted('trip:cancelled')).toHaveLength(1);
  });

  it('refuses outside the void window and for a cancelled booking', async () => {
    const { trips, state, log } = setup();
    const closed = await rejection(() => trips.void(TKT));
    expect(closed).toBeInstanceOf(ServicingError);
    expect(closed).toMatchObject({ action: 'void', reason: 'void_window_closed' });
    // the quote that told so is not kept, and nothing was confirmed
    expect(state().cancelQuote).toBeNull();
    expect(log.map((e) => e.method)).toEqual(['GET', 'POST']);
    await trips.list({ phase: 'cancelled' });
    const dead = await rejection(() => trips.void('bkg_cancelled_1'));
    expect(dead).toMatchObject({ action: 'void', reason: 'already_cancelled' });
    expect(await rejection(() => trips.void(''))).toBeInstanceOf(ValidationError);
    expect(await rejection(() => trips.void('bkg_missing'))).toBeInstanceOf(NotFoundError);
  });
});

describe('trips.rate', () => {
  it('rates a trip once', async () => {
    const { trips, log, db } = setup();
    expect(await trips.rate('bkg_past_1', { score: 5, comment: ' Great crew ' })).toBeUndefined();
    expect(log[0]).toMatchObject({
      method: 'POST',
      path: '/v1/bookings/bkg_past_1/rating',
      body: { score: 5, comment: 'Great crew' },
    });
    expect(db.collection('trips.ratings').get('bkg_past_1').score).toBe(5);
    const again = await rejection(() => trips.rate('bkg_past_1', { score: 1 }));
    expect(again).toBeInstanceOf(ConflictError);
    for (const [params, expected] of [
      [{}, ['score:range']],
      [{ score: 0 }, ['score:range']],
      [{ score: 4.5 }, ['score:range']],
      [{ score: 5, comment: 5 }, ['comment:type']],
      [{ score: 5, comment: 'x'.repeat(2001) }, ['comment:maxLength']],
    ]) {
      const error = await rejection(() => trips.rate('bkg_past_2', params));
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toHaveLength(2);
  });
});

// ── cache, session, access, lifecycle ────────────────────────────────────────────────────────────

describe('trips.invalidate', () => {
  it('drops everything known about one booking', async () => {
    vi.useFakeTimers({ toFake: FAKE_TIMERS });
    const { trips, state, log, timers } = setup({ direct: true });
    await trips.list();
    await trips.get(TKT);
    await trips.changes.options(TKT);
    await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    await trips.cancellation.quote(TKT);
    await trips.refunds(TKT);
    await trips.disruptions(TKT);
    await trips.disruptions('bkg_disrupted');
    expect(timers()).toBe(2);
    trips.invalidate(TKT);
    const s = state();
    expect(Object.keys(s.byId)).toEqual([HLD, 'bkg_disrupted']);
    expect(s.byPhase.upcoming.ids).toEqual([HLD, 'bkg_disrupted']);
    expect(s.current).toBeNull();
    expect(s.changeOptions).toBeNull();
    expect(s.changeQuote).toBeNull();
    expect(s.cancelQuote).toBeNull();
    expect(Object.keys(s.refunds)).toEqual([]);
    expect(Object.keys(s.disruptions)).toEqual(['bkg_disrupted']);
    expect(timers()).toBe(0);
    // unknown ids change nothing
    trips.invalidate('ord_unknown');
    expect(state()).toBe(s);
    // the refunds are read again
    const requests = log.length;
    await trips.refunds(TKT);
    expect(log).toHaveLength(requests + 1);
    expect(issues(thrown(() => trips.invalidate(7)))).toEqual(['bookingId:type']);
  });

  it('resets the whole slice without an id', async () => {
    const { trips, state } = setup();
    await trips.list();
    await trips.get(TKT);
    await trips.cancellation.quote(TKT);
    trips.invalidate();
    expect(state()).toMatchObject({ byId: {}, current: null, cancelQuote: null });
    expect(state().byPhase.upcoming).toMatchObject({ ids: [], loaded: false });
  });
});

/** A promise settled from outside. */
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * An order route whose answer for the ids of `held` waits until the matching gate is released
 * (each gate holds one request back, then lets the following ones through).
 */
function gatedOrders(held) {
  return http.get(`${BASE}${ORDERS}/:id`, async ({ params }) => {
    const id = String(params.id);
    const gate = held[id];
    if (gate) {
      delete held[id];
      await gate.promise;
    }
    return HttpResponse.json(orderEnvelope(id));
  });
}

describe('trips — races and double submits', () => {
  it('lets only the latest get choose trips.current', async () => {
    const held = { [HLD]: deferred() };
    const slow = held[HLD];
    const { trips, state } = setup({ extra: [gatedOrders(held)] });
    const first = trips.get(HLD);
    const second = await trips.get(TKT);
    expect(trips.current()).toBe(second);
    slow.resolve();
    const late = await first;
    // the older read is stored, but it does not take the selection back
    expect(late.id).toBe(HLD);
    expect(state().byId[HLD]).toBe(late);
    expect(trips.current()).toBe(second);
    // the same holds for a cached hit chosen while a read is in flight
    const again = deferred();
    held[HLD] = again;
    const refresh = trips.get(HLD, { fresh: true });
    expect((await trips.get(TKT)).id).toBe(TKT);
    again.resolve();
    await refresh;
    expect(trips.current().id).toBe(TKT);
    // … and for a selection that was dropped meanwhile
    const last = deferred();
    held[HLD] = last;
    const dropped = trips.get(HLD, { fresh: true });
    await delay(10);
    trips.invalidate();
    last.resolve();
    await dropped;
    expect(trips.current()).toBeNull();
  });

  it('does not let a read asked for before a cancellation overwrite its result', async () => {
    const held = {};
    const { trips, state, log } = setup({ extra: [gatedOrders(held)] });
    await trips.list();
    await trips.get(TKT);
    // a refresh is in flight when the customer cancels
    held[TKT] = deferred();
    const gate = held[TKT];
    const refresh = trips.get(TKT, { fresh: true });
    await delay(10);
    const quote = await trips.cancellation.quote(TKT);
    await trips.cancellation.confirm(quote.id, { refundMethod: 'original', acknowledge: true });
    const cancelled = state().byId[TKT];
    expect(cancelled).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    // its answer still says "ticketed, upcoming": it predates the cancellation
    gate.resolve();
    expect(await refresh).toBe(cancelled);
    expect(state().byId[TKT]).toBe(cancelled);
    expect(state().byPhase.upcoming.ids).not.toContain(TKT);
    // the booking stays flagged: the next read asks the backend again
    const reads = log.filter((e) => e.method === 'GET' && e.path.startsWith(ORDERS)).length;
    await trips.get(TKT);
    expect(log.filter((e) => e.method === 'GET' && e.path.startsWith(ORDERS))).toHaveLength(
      reads + 1
    );
  });

  it('keeps a listing asked for before a servicing action from bringing the old trip back', async () => {
    const gate = deferred();
    let hold = false;
    const { trips, state } = setup({
      extra: [
        http.get(`${BASE}/v1/me/trips`, async () => {
          if (!hold) return undefined;
          hold = false;
          // the page was put together before the booking was voided
          const body = {
            data: { items: [{ id: HLD, status: 'on_hold', itinerary: { offers: [] } }] },
          };
          await gate.promise;
          return HttpResponse.json(body);
        }),
      ],
    });
    await trips.list();
    hold = true;
    const page = trips.list();
    await delay(10);
    await trips.void(HLD);
    gate.resolve();
    const items = (await page).items;
    expect(items.map((t) => t.status)).toEqual(['cancelled']);
    expect(state().byId[HLD]).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(state().byPhase.upcoming.ids).toEqual([]);
  });

  it('shares a cancellation submitted twice and never announces one that failed', async () => {
    const { trips, state, log, emitted } = setup();
    await trips.get(TKT);
    const quote = await trips.cancellation.quote(TKT);
    const params = { refundMethod: 'original', acknowledge: true };
    const [a, b] = await Promise.all([
      trips.cancellation.confirm(quote.id, params),
      trips.cancellation.confirm(quote.id, params),
    ]);
    expect(b).toBe(a);
    expect(log.filter((e) => e.path.endsWith('/confirm'))).toHaveLength(1);
    expect(emitted('trip:cancelled')).toHaveLength(1);
    expect(state().refunds[TKT]).toHaveLength(1);

    // a backend that reports the cancellation as failed cancelled nothing
    const other = setup({
      extra: [
        http.post(`${BASE}/v1/bookings/:id/cancellations/:quoteId/confirm`, () =>
          HttpResponse.json({ data: { id: 'cxl_failed', status: 'failed' } })
        ),
      ],
    });
    await other.trips.get(HLD);
    const second = await other.trips.cancellation.quote(HLD);
    const failed = await other.trips.cancellation.confirm(second.id, params);
    expect(failed).toEqual({ id: 'cxl_failed', bookingId: HLD, status: 'failed' });
    expect(other.state().byId[HLD]).toMatchObject({ status: 'on_hold', phase: 'upcoming' });
    expect(other.emitted('trip:cancelled')).toEqual([]);
    // what the booking looks like now is for the backend to say
    await other.trips.get(HLD);
    expect(other.log.filter((e) => e.method === 'GET')).toHaveLength(2);
    // a reason has a length limit here as it has on the quote
    const third = await other.trips.cancellation.quote(HLD);
    expect(
      issues(
        await rejection(() =>
          other.trips.cancellation.confirm(third.id, { ...params, reason: 'x'.repeat(2001) })
        )
      )
    ).toEqual(['reason:maxLength']);
  });

  it('answers a disruption, voids and pays once when asked twice', async () => {
    const gate = deferred();
    const paid = { id: HLD, status: 'ticketed', itinerary: { offers: [] }, availableActions: [] };
    const payments = paymentsPort(async () => {
      await gate.promise;
      return { intent: { id: 'pi_hold', status: 'succeeded' }, booking: paid };
    });
    const { trips, log, emitted } = setup({ payments });
    await trips.list();
    const pays = [trips.payNow(HLD, CARD), trips.payNow(HLD, CARD)];
    gate.resolve();
    const [p1, p2] = await Promise.all(pays);
    expect(p2).toBe(p1);
    expect(payments.pay).toHaveBeenCalledTimes(1);

    await trips.disruptions('bkg_disrupted');
    const [t1, t2] = await Promise.all([
      trips.disruptions.respond('bkg_disrupted', 'dsr_0001', { optionId: 'opt_accept' }),
      trips.disruptions.respond('bkg_disrupted', 'dsr_0001', { optionId: 'opt_accept' }),
    ]);
    expect(t2).toBe(t1);
    expect(log.filter((e) => e.path.endsWith('/respond'))).toHaveLength(1);
    expect(emitted('trip:changed')).toHaveLength(1);

    const other = setup();
    await other.trips.list();
    const [v1, v2] = await Promise.all([other.trips.void(HLD), other.trips.void(HLD)]);
    expect(v2).toBe(v1);
    expect(other.log.filter((e) => e.method === 'DELETE')).toHaveLength(1);
    expect(other.emitted('trip:cancelled')).toHaveLength(1);
  });

  it('takes a paid order through quote and confirm even when no ticket was issued', async () => {
    // paid, waiting for its tickets: deleting the order would leave no refund record
    const ledger = { paid: { amount: '18250.00', currency: 'INR' } };
    const { trips, log } = setup({
      backend: { voidable: [HLD] },
      orders: {
        meta: (id) => (id === HLD ? { status: 'confirmed', payment: ledger } : undefined),
      },
    });
    const cancellation = await trips.void(HLD);
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual([
      `GET ${ORDERS}/${enc(HLD)}`,
      `POST /v1/bookings/${enc(HLD)}/cancellations/quote`,
      `POST /v1/bookings/${enc(HLD)}/cancellations/cnq_1/confirm`,
    ]);
    expect(cancellation.status).toBe('cancelled');
  });

  it('hands back the cached trip when the re-read after an action fails', async () => {
    const { trips, state, emitted } = setup({
      extra: [
        // the backend applies the answer but does not send the booking along …
        http.post(`${BASE}/v1/bookings/:id/disruptions/:did/respond`, () =>
          HttpResponse.json({ data: { accepted: true } })
        ),
      ],
    });
    const before = await trips.get('bkg_disrupted');
    // … and the read that follows fails
    server.use(http.get(`${BASE}${ORDERS}/:id`, () => problem(503, 'UNAVAILABLE')));
    const trip = await trips.disruptions.respond(
      'bkg_disrupted',
      'dsr_0001',
      { optionId: 'opt_accept' },
      { retries: 0 }
    );
    // the action went through: it is not reported as failed
    expect(trip).toBe(before);
    expect(emitted('trip:changed')).toHaveLength(1);
    expect(state().byId.bkg_disrupted).toBe(before);
  });

  it('pays for an amendment once and confirms nothing without the money', async () => {
    const outcome = { intent: { id: 'pi_open', status: 'processing' }, booking: null };
    const payments = paymentsPort(async () => outcome);
    const { trips, state, log } = setup({
      payments,
      seed: (db) => db.collection('selections').set(TKT, [SEAT]),
    });
    await trips.amendment.quote(TKT);
    const pending = state().pendingAmendment;
    expect(await trips.amendment.confirm(TKT, { payment: CARD })).toEqual({
      booking: null,
      intent: outcome.intent,
    });
    expect(state().pendingAmendment).toBe(pending);
    expect(log.filter((e) => e.path.endsWith('/amendments/confirm'))).toEqual([]);
    // the payment goes through, the confirm fails, the customer tries again
    outcome.intent = { id: 'pi_paid', status: 'succeeded' };
    const failed = await rejection(() =>
      trips.amendment.confirm(TKT, { payment: CARD }, undefined, {
        headers: { 'X-Mock-Scenario': 'error' },
        retries: 0,
      })
    );
    expect(failed.status).toBe(500);
    const result = await trips.amendment.confirm(TKT);
    expect(result.intent.id).toBe('pi_paid');
    expect(payments.pay).toHaveBeenCalledTimes(2);
    expect(log.filter((e) => e.path.endsWith('/amendments/confirm')).map((e) => e.body)).toEqual([
      { quoteId: 'amq_1', paymentIntentId: 'pi_paid' },
      { quoteId: 'amq_1', paymentIntentId: 'pi_paid' },
    ]);
    expect(state().pendingAmendment).toBeNull();
  });
});

describe('trips — order changes that the order route cannot carry', () => {
  it('refuses them instead of reporting an empty PATCH as done', async () => {
    const { trips, log, emitted } = setup();
    await trips.get(TKT);
    const requests = log.length;
    const doc = { number: 'DL-0420110012345', issuingCountry: 'IN', expiry: '2034-05-01' };
    for (const [call, expected] of [
      [
        () =>
          trips.requests.updateContact(TKT, {
            emergency: { name: 'Vikram', phone: { countryCode: '91', number: '9811099887' } },
          }),
        ['contact.emergency:unsupported'],
      ],
      [
        () => trips.requests.updateContact(TKT, { address: 'Lodhi Road', language: '' }),
        ['contact.address:type', 'contact.language:type'],
      ],
      // nothing of it is something the order route can take
      [() => trips.requests.updateContact(TKT, { purpose: 'invoice' }), ['contact:unsupported']],
      [
        () =>
          trips.requests.updateDocuments(TKT, {
            passengerId: '1',
            documents: [
              { ...doc, type: 'driving_licence' },
              { ...doc, type: 'other' },
              { ...doc, type: 'visa' },
            ],
          }),
        ['documents[0].type:unsupported', 'documents[1].type:unsupported'],
      ],
      // valid today, but not on the day the trip ends (November 2027)
      [
        () =>
          trips.requests.updateDocuments(TKT, {
            passengerId: '1',
            documents: [{ ...doc, type: 'passport', expiry: '2027-06-30' }],
          }),
        ['documents[0].expiry:documentExpiry'],
      ],
      // a traveler the cached trip does not have is refused without asking
      [
        () =>
          trips.requests.updateDocuments(TKT, {
            passengerId: '9',
            documents: [{ ...doc, type: 'passport' }],
          }),
        ['passengerId:unknown'],
      ],
    ]) {
      const error = await rejection(call);
      expect(error).toBeInstanceOf(ValidationError);
      expect(issues(error)).toEqual(expected);
    }
    expect(log).toHaveLength(requests);
    expect(emitted('trip:requestSubmitted')).toEqual([]);
  });

  it('patches another contact of the order with the fields given only', async () => {
    const { trips, log } = setup();
    await trips.requests.updateContact(TKT, { purpose: 'invoice', email: 'billing@example.com' });
    const patch = log[log.length - 1].body.data;
    // not the phone and the address of the booking contact
    expect(patch.contacts).toEqual([{ purpose: 'INVOICE', emailAddress: 'billing@example.com' }]);
    // naming the booking contact's own purpose changes nothing of the merge
    await trips.requests.updateContact(TKT, { purpose: 'STANDARD', email: 'me@example.com' });
    const own = log[log.length - 1].body.data.contacts;
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ purpose: 'STANDARD', emailAddress: 'me@example.com' });
    expect(own[0].phones).toHaveLength(1);
  });

  it('checks the dates of a reshop before the trip is read', async () => {
    const create = vi.fn();
    const { trips, log } = setup({ modules: { search: { create } } });
    const A = `${TKT}:1:0`;
    const error = await rejection(() =>
      trips.changes.search(TKT, { sliceIds: [A], dates: { [A]: '2026-12-01' } })
    );
    expect(issues(error)).toEqual([`dates.${A}:past`]);
    expect(log).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it('reports an unusable refund preview as a backend fault, not as bad input', async () => {
    const order = structuredClone(ticketedOrder);
    const preview = (currencyCode) => ({
      category: 'REFUND',
      refundingPreview: {
        totalRefund: { amount: '100.00', currencyCode },
        farePaid: { amount: '200.00', currencyCode },
      },
    });
    order.data.flightOffers[0].fareRules = { rules: [preview('INR'), preview('EUR')] };
    const { trips, state } = setup({
      extra: [
        http.post(`${BASE}/v1/bookings/:id/cancellations/quote`, () => HttpResponse.json(order)),
      ],
    });
    const error = await rejection(() => trips.cancellation.quote(TKT));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(ValidationError);
    expect(error.code).toBe('INVALID_RESPONSE');
    expect(state().cancelQuote).toBeNull();
  });
});

describe('trips — session', () => {
  it('forgets the trips of a user who signs out, and of a previous user', async () => {
    const { trips, state, auth, authenticateAs } = setup();
    await trips.list();
    await trips.cancellation.quote(TKT);
    auth.clearTokens();
    expect(state()).toMatchObject({ byId: {}, cancelQuote: null });
    expect(state().byPhase.upcoming.loaded).toBe(false);
    authenticateAs(TEST_USER);
    await trips.list();
    expect(Object.keys(state().byId)).toHaveLength(3);
    authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(state().byId).toEqual({});
  });

  it('stops what is in flight when the user changes, whatever tag the request carries', async () => {
    const { trips, state, authenticateAs, emitted, http: client } = setup();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`${BASE}/v1/bookings/:id/disruptions`, async () => {
        await gate;
        return HttpResponse.json({ data: [{ id: 'dsr_late', type: 'cancellation', options: [] }] });
      }),
      http.get(`${BASE}/v1/me/trips`, async () => {
        await gate;
        return HttpResponse.json({ data: { items: [{ id: 'ord_late', status: 'ticketed' }] } });
      })
    );
    // a tag of the caller's own keeps the request out of http.abort('trips') — not out of this
    const tagged = rejection(() => trips.disruptions('bkg_disrupted', { tag: 'mine' }));
    const listed = rejection(() => trips.list({}, { tag: 'mine' }));
    await delay(20);
    expect(client.inflight('mine')).toBe(2);
    authenticateAs({ ...TEST_USER, id: 'u_other' });
    release();
    for (const error of [await tagged, await listed]) {
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('session_changed');
    }
    expect(client.inflight()).toBe(0);
    // nothing of the previous user is stored or announced to the next one
    expect(state().disruptions).toEqual({});
    expect(state().byId).toEqual({});
    expect(emitted('trip:disruption')).toEqual([]);
    expect(emitted('trips:loaded')).toEqual([]);
  });

  it('keeps an answer of a sibling that arrives after the user changed out of the store', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const found = { id: 'bkg_ref', status: 'ticketed', itinerary: { offers: [] } };
    const retrieve = vi.fn(async () => {
      await gate;
      return found;
    });
    const { trips, state, authenticateAs } = setup({ modules: { booking: { retrieve } } });
    const pending = trips.byReference({ reference: 'Q8ZX4M', lastName: 'Sharma' });
    authenticateAs({ ...TEST_USER, id: 'u_other' });
    release();
    expect((await pending).id).toBe('bkg_ref');
    expect(state().byId).toEqual({});
    expect(state().current).toBeNull();
  });

  it("runs every request under the caller's signal as well as its own", async () => {
    const { trips, log } = setup();
    const bad = await rejection(() => trips.checkIn(TKT, { signal: 'now' }));
    expect(bad).toBeInstanceOf(ValidationError);
    expect(log).toEqual([]);
    const controller = new AbortController();
    controller.abort();
    expect(await rejection(() => trips.get(TKT, {}, { signal: controller.signal }))).toBeInstanceOf(
      AbortError
    );
    expect(log).toEqual([]);
    // an abort of the caller's stops that request only
    const mine = new AbortController();
    const stopped = rejection(() => trips.list({ phase: 'past' }, { signal: mine.signal }));
    const kept = trips.list();
    mine.abort();
    expect(await stopped).toBeInstanceOf(AbortError);
    expect((await kept).items).toHaveLength(3);
  });

  it('never lets the HTTP layer cache or share a request about a booking', async () => {
    const { trips, log, storage } = setup();
    // the caller asks for both: a trip carries traveler documents and must not reach storage
    const opts = { cache: { ttlMs: 60000 }, dedupe: true };
    const [a, b] = await Promise.all([trips.get(TKT, {}, opts), trips.get(TKT, {}, opts)]);
    expect(a.id).toBe(TKT);
    expect(b.id).toBe(TKT);
    await trips.get(TKT, { fresh: true }, opts);
    // three reads, three requests: nothing was answered by a cache or by a request in flight
    expect(log.filter((e) => e.method === 'GET')).toHaveLength(3);
    await trips.list({}, opts);
    await trips.list({}, opts);
    expect(log.filter((e) => e.path === '/v1/me/trips')).toHaveLength(2);
    expect(storage.keys('cache:')).toEqual([]);
    // a flight looked up by its designator is public: there the caller's choice stands
    const flight = { carrier: 'AI', flightNumber: '865', date: '2027-11-20' };
    await trips.flightStatus(flight, opts);
    await trips.flightStatus(flight, opts);
    expect(log.filter((e) => e.path === '/v1/flights/status')).toHaveLength(1);
    expect(storage.keys('cache:')).toHaveLength(1);
    // … but not for the flights of a booking
    await trips.flightStatus(TKT, opts);
    await trips.flightStatus(TKT, opts);
    expect(log.filter((e) => e.path === '/v1/flights/status')).toHaveLength(3);
    expect(storage.keys('cache:')).toHaveLength(1);
  });

  it('sends the scoped token of a booking a guest retrieved', async () => {
    const { trips, store, log } = setup();
    store.set('session', (s) => ({ ...s, scopedTokens: { [TKT]: 'bt_scoped' } }), {
      action: 'test/scoped',
    });
    await trips.checkIn(TKT);
    await trips.checkIn('bkg_disrupted');
    await trips.rate(TKT, { score: 5 }, { headers: { 'X-Booking-Token': 'mine', 'X-Extra': '1' } });
    await trips.list();
    expect(log.map((e) => e.headers['x-booking-token'])).toEqual([
      'bt_scoped',
      undefined,
      'mine',
      undefined,
    ]);
    expect(log[2].headers['x-extra']).toBe('1');
  });
});

describe('trips — access', () => {
  it("gates every network function at 'auth' by default", async () => {
    const { trips, access, log, emitted } = setup({ authenticated: false });
    const keys = [
      'list',
      'get',
      'flightStatus',
      'checkIn',
      'boardingPasses',
      'documents',
      'download',
      'invoice.request',
      'changes.options',
      'changes.search',
      'changes.quote',
      'changes.confirm',
      'cancellation.quote',
      'cancellation.confirm',
      'refunds',
      'refundStatus',
      'disruptions',
      'disruptions.respond',
      'amendment.quote',
      'amendment.confirm',
      'requests.nameCorrection',
      'requests.specialAssistance',
      'requests.updateContact',
      'requests.updateDocuments',
      'requests.splitPnr',
      'requests.other',
      'requests.list',
      'alerts.subscribe',
      'alerts.unsubscribe',
      'payNow',
      'void',
      'rate',
    ];
    for (const key of keys) {
      expect(access.levelOf(`trips.${key}`), key).toBe('auth');
      const fn = key.split('.').reduce((api, part) => api[part], trips);
      const error = await rejection(() => fn(TKT, {}));
      expect(error, key).toBeInstanceOf(AuthError);
      expect(error).toMatchObject({ reason: 'unauthenticated', key: `trips.${key}` });
    }
    expect(emitted('auth:required').map((e) => e.payload.key)).toEqual(
      keys.map((k) => `trips.${k}`)
    );
    expect(log).toEqual([]);
  });

  it('follows a policy that opens servicing to guests', async () => {
    const { trips, log } = setup({
      authenticated: false,
      guest: true,
      config: { access: { default: 'open', rules: { 'trips.*': 'guest' } } },
    });
    const info = await trips.checkIn(TKT);
    expect(info.perSegment).toHaveLength(2);
    expect(log[0].headers['x-guest-token']).toBe('gt_test');
  });
});

describe('trips.destroy', () => {
  it('clears timers and listeners, aborts requests and refuses later calls', async () => {
    vi.useFakeTimers({ toFake: FAKE_TIMERS });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const {
      trips,
      state,
      events,
      emitted,
      clock,
      timers,
      http: client,
    } = setup({
      direct: true,
      seed: (db) => db.collection('selections').set(TKT, [SEAT]),
      extra: [
        http.get(`${BASE}/v1/bookings/:id/check-in`, async () => {
          await gate;
          return HttpResponse.json({ data: { perSegment: [] } });
        }),
      ],
    });
    // the count includes the wildcard recorder of the test context
    const listeners = events.listenerCount();
    const onAncillaries = events.listenerCount('ancillaries:changed');
    const onLogout = events.listenerCount('auth:logout');
    await trips.changes.quote(TKT, { offerId: 'srch_1:7' });
    await trips.cancellation.quote(TKT);
    await trips.amendment.quote(TKT);
    expect(timers()).toBe(3);
    const pending = rejection(() => trips.checkIn(TKT));
    // a tag of the caller's own does not keep a request alive either
    const tagged = rejection(() => trips.checkIn(HLD, { tag: 'mine' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.inflight('trips')).toBe(1);
    expect(client.inflight('mine')).toBe(1);
    const before = state();
    const announced = emitted().length;
    trips.destroy();
    release();
    for (const error of [await pending, await tagged]) {
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(client.inflight()).toBe(0);
    expect(timers()).toBe(0);
    expect(events.listenerCount('ancillaries:changed')).toBe(onAncillaries - 1);
    expect(events.listenerCount('auth:logout')).toBe(onLogout - 1);
    expect(events.listenerCount()).toBeLessThan(listeners);
    // the slice is left as it is; nothing writes to it any more
    clock.t += HOUR;
    await vi.advanceTimersByTimeAsync(HOUR);
    events.emit('ancillaries:changed', { context: { bookingId: TKT }, selected: [] });
    expect(state()).toBe(before);
    // … and nothing of the module is announced (the test's own event and http:* aside)
    expect(
      emitted()
        .slice(announced)
        .map((e) => e.type)
        .filter((type) => type.startsWith('trip'))
    ).toEqual([]);
    for (const call of [
      () => trips.list(),
      () => trips.get(TKT),
      () => trips.cancellation.quote(TKT),
      () => trips.rate(TKT, { score: 5 }),
    ]) {
      const error = await rejection(call);
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    // idempotent, and the pure helpers keep working
    trips.destroy();
    expect(trips.canDo({ id: 'b', availableActions: ['change'] }, 'change')).toBe(true);
  });
});

describe('trips — in a real client', () => {
  it('is exposed as client.trips, reset when the user signs out and destroyed with the client', async () => {
    server.use(...createHandlers({ now: () => NOW }), ...orderRoutes());
    const client = createTestClient({ isolate: true, modules: { trips: createTripsModule } });
    open.push(client);
    expect(typeof client.trips.changes.confirm).toBe('function');
    expect(client.store.get('trips.current')).toBeNull();
    // anonymous: gated before any request
    expect(await rejection(() => client.trips.list())).toBeInstanceOf(AuthError);
    client.auth.setTokens({ ...TEST_TOKENS, user: TEST_USER });
    const page = await client.trips.list();
    expect(page.items.map((t) => t.id)).toEqual([TKT, HLD, 'bkg_disrupted']);
    const trip = await client.trips.get('ord_client');
    expect(client.trips.current()).toBe(trip);
    expect(client.trips.summary(trip).title).toBe('DEL ⇄ BOM');
    expect(client.store.get('trips.byPhase.upcoming.ids')).toEqual([
      'ord_client',
      TKT,
      HLD,
      'bkg_disrupted',
    ]);
    client.auth.clearTokens();
    expect(client.store.get('trips.byId')).toEqual({});
    expect(client.trips.current()).toBeNull();
    client.auth.setTokens({ ...TEST_TOKENS, user: TEST_USER });
    client.destroy();
    const error = await rejection(() => client.trips.get(TKT));
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('destroyed');
  });
});
