// Tests for src/modules/booking.js (docs/api/07-booking.md §1, docs/BACKEND-MAPPING.md §2.7): the
// module driven against the in-memory backend of src/mock/handlers/booking.js through the MSW
// server of test/setup.js, with a real test context (test/helpers/ctx.js) and a stubbed itinerary
// module. The clock is faked at the instant the order fixtures were recorded, so the backend answers
// them verbatim. Contexts are destroyed after every test so no timer, listener or request leaks.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { http as msw, HttpResponse, getResponse } from 'msw';
import { server } from '../setup.js';
import { createBookingModule } from '../../src/modules/booking.js';
import { createHandlers } from '../../src/mock/handlers/booking.js';
import { createMockDb } from '../../src/mock/db.js';
import { fromPricingResponse } from '../../src/adapters/amadeus/pricing.js';
import { fromFlightOrder } from '../../src/adapters/amadeus/orders.js';
import { createTestContext, TEST_GUEST, TEST_USER } from '../helpers/ctx.js';
import pricingFixture from '../../src/mock/fixtures/amadeus/pricing.json';
import createdFixture from '../../src/mock/fixtures/amadeus/order-created.json';
import heldFixture from '../../src/mock/fixtures/amadeus/order-held.json';
import ticketedFixture from '../../src/mock/fixtures/amadeus/order-ticketed.json';
import documentsFixture from '../../src/mock/fixtures/booking/documents.json';
import timelineFixture from '../../src/mock/fixtures/booking/timeline.json';
import holdOptionsFixture from '../../src/mock/fixtures/booking/hold-options.json';
import {
  AbortError,
  ApiError,
  AuthError,
  BookingError,
  ConflictError,
  ItineraryExpiredError,
  NotFoundError,
  OfferUnavailableError,
  PriceChangedError,
  RateLimitError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
} from '../../src/errors/index.js';

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

const BASE = 'https://api.ota.com';
const ORDERS = '/v1/booking/flight-orders';
/** The instant `order-created.json` was recorded at (14:42 at the office in Asia/Kolkata). */
const NOW = Date.parse('2027-10-18T09:12:00Z');
const HOUR = 60 * 60 * 1000;
const FAKE_TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'];
const realSetTimeout = globalThis.setTimeout;
const ID = createdFixture.data.id;
const HELD_ID = heldFixture.data.id;
const ORDER = `${ORDERS}/${encodeURIComponent(ID)}`;
const BOOKING = `/v1/bookings/${encodeURIComponent(ID)}`;
const CONSENTS = Object.freeze({ terms: 'v3', fareRules: true });
const INR = (amount) => ({ amount, currency: 'INR' });
const INITIAL = {
  current: null,
  status: null,
  polling: false,
  error: null,
  lastReference: null,
  lastId: null,
  lastMode: null,
};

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

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Real-time pause (fake timers never touch it). */
const pause = (ms = 1) => new Promise((r) => realSetTimeout(r, ms));

/**
 * Wait, in real time, until the (in-process) network of a context is idle. A request that sits out
 * a retry delay on the fake clock never becomes idle by itself: `patient: false` gives up quietly
 * after a moment instead of failing.
 */
async function settle(t, { patient = true } = {}) {
  for (let i = 0; i < (patient ? 3000 : 40); i += 1) {
    await pause(1);
    if (t.http.inflight() !== 0) continue;
    await pause(2);
    if (t.http.inflight() === 0) return;
  }
  if (patient) throw new Error('settle: the network did not settle');
}

/** Advance the fake clock, then let the network settle. */
async function advance(t, ms) {
  await vi.advanceTimersByTimeAsync(ms);
  await settle(t);
}

/**
 * Advance the fake clock step by step — letting the network settle in between — until `promise`
 * settles. Resolves `{ value | error, elapsed }` (fake ms advanced). `patient: false` is for a
 * request that waits out a retry delay on the fake clock.
 */
async function drive(t, promise, { stepMs = 250, maxMs = 300000, patient = true } = {}) {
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
  await settle(t, { patient });
  while (!outcome && elapsed < maxMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
    elapsed += stepMs;
    await settle(t, { patient });
  }
  if (!outcome) throw new Error('drive: the promise did not settle');
  return { ...outcome, elapsed };
}

/**
 * `fetch` that resolves a request against the handlers registered on the MSW server, in process
 * (no socket, so the fake clock only ever holds SDK timers).
 */
async function localFetch(input, init) {
  const request = new Request(input, init);
  const response = await getResponse(server.listHandlers(), request);
  if (!response) {
    throw new TypeError(`fetch failed: no handler for ${request.method} ${request.url}`);
  }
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
  throw new Error(`expected a rejection, got ${JSON.stringify(value)?.slice(0, 200)}`);
}

/** A `ValidationError` carrying an issue `{ path, code }`. */
function expectIssue(error, path, code) {
  expect(error).toBeInstanceOf(ValidationError);
  expect(error.code).toBe('VALIDATION_FAILED');
  expect(error.issues).toContainEqual(expect.objectContaining({ path, code }));
  for (const issue of error.issues) expect(typeof issue.message).toBe('string');
}

/**
 * The cart the tests book: the priced offer of `pricing.json` (two adults, a child and a lap infant
 * on DEL ⇄ BOM) with the travelers and the contact of the order fixtures.
 */
function makeItinerary(patch = {}) {
  const pricing = fromPricingResponse(clone(pricingFixture));
  const booked = fromFlightOrder(clone(createdFixture), {});
  return {
    id: 'itn_1',
    status: 'active',
    offers: pricing.offers,
    passengers: { adults: 2, children: 1, infants: 1 },
    slots: booked.itinerary.slots,
    price: pricing.offers[0].price,
    ancillaries: [],
    travelers: booked.travelers,
    contact: booked.contact,
    expiresAt: '2027-10-18T10:00:00Z',
    createdAt: '2027-10-18T09:00:00Z',
    ...patch,
  };
}

/** A stub of the itinerary module: the cart, and what booking calls on it, in call order. */
function cartStub(itinerary, overrides = {}) {
  const state = { itinerary };
  const calls = [];
  const api = {
    current: () => state.itinerary,
    get: vi.fn(async () => state.itinerary),
    validate: vi.fn(() => {
      calls.push('validate');
      return { valid: true, issues: [] };
    }),
    reprice: vi.fn(async () => {
      calls.push('reprice');
      return { itinerary: state.itinerary, changed: false };
    }),
    holdPolicy: vi.fn(() => ({ allowed: true, options: [] })),
    ...overrides,
  };
  return { api, state, calls };
}

/**
 * A context with the mock backend, a stubbed itinerary module, the module under test and a log of
 * every request that reached the backend. Requests are resolved in process against the server's
 * handlers (`localFetch`) unless `real: true` asks for `fetch` and the MSW server itself.
 */
function setup(options = {}) {
  const {
    handlers: handlerOptions = {},
    itinerary = makeItinerary(),
    cart: cartOverrides = {},
    extra = [],
    modules = {},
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
  const cart = cartOverrides === false ? null : cartStub(itinerary, cartOverrides);
  const t = createTestContext({
    guest: true,
    modules: { ...(cart ? { itinerary: cart.api } : {}), ...modules },
    ...(real ? {} : { fetch: localFetch }),
    ...contextOptions,
  });
  cleanup.push(t);
  const booking = createBookingModule(t.ctx);
  cleanup.push(booking);
  return {
    t,
    booking,
    db,
    log,
    cart,
    bookings: db.collection('bookings'),
    paths: () => log.map((r) => `${r.method} ${r.path}`),
    state: () => t.store.getState().booking,
    types: (pattern = 'booking:*') => t.emitted(pattern).map((e) => e.type),
  };
}

/** Whether an event type is one of the hold timer events. */
const isHoldEvent = (type) => type.startsWith('booking:hold');

/**
 * Timers still pending once every live store has written what it had to persist (the store
 * debounces its writes on a timer of its own).
 */
async function pendingTimers() {
  for (const owner of cleanup) {
    try {
      if (owner.store) await owner.store.persist.flush();
    } catch {
      // a destroyed context has nothing left to write
    }
  }
  return vi.getTimerCount();
}

/**
 * Requests that can be held back: `on(method, path)` is a handler that lets a request through (to
 * the handlers after it) only while the gate is open; `close()` holds the next ones until `open()`.
 * With `answer`, a request that was held is answered with what `answer()` returns instead — the
 * answer the backend had already written before whatever happened in the meantime.
 */
function holdBack() {
  let release = () => {};
  let closed = null;
  return {
    on: (method, path, answer) =>
      msw[method](`${BASE}${path}`, async () => {
        if (!closed) return undefined;
        await closed;
        return answer ? answer() : undefined;
      }),
    close() {
      closed = new Promise((resolve) => {
        release = resolve;
      });
    },
    open() {
      closed = null;
      release();
    },
  };
}

/** A problem+json answer for inline handlers. */
function problem(status, code, extensions = {}) {
  return HttpResponse.json(
    {
      type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
      title: code,
      status,
      detail: code,
      code,
      requestId: 'req_inline',
      ...extensions,
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } }
  );
}

const scenario = (name) => ({ headers: { 'X-Mock-Scenario': name } });

// ── shape ────────────────────────────────────────────────────────────────────────────────────────

describe('booking — module shape', () => {
  it('registers the slice and exposes every documented function', () => {
    const { booking, state, t } = setup();
    expect(state()).toEqual(INITIAL);
    for (const name of [
      'create',
      'holdOptions',
      'hold',
      'get',
      'current',
      'status',
      'resume',
      'finalize',
      'waitForTicketing',
      'abandon',
      'retrieve',
      'documents',
      'download',
      'resendConfirmation',
      'calendar',
      'share',
      'timeline',
      'failureInfo',
      'clear',
      'destroy',
    ]) {
      expect(typeof booking[name], name).toBe('function');
    }
    expect(Object.keys(booking)).toHaveLength(20);
    expect(booking.current()).toBeNull();
    expect(booking.status()).toBeNull();
    expect(booking.failureInfo()).toBeNull();
    expect(t.emitted('booking:*')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the synchronous helpers unguarded for an anonymous caller', () => {
    const { booking, t, paths } = setup({ guest: false });
    expect(t.auth.isGuest()).toBe(false);
    expect(booking.current()).toBeNull();
    expect(booking.status()).toBeNull();
    expect(booking.failureInfo()).toBeNull();
    expect(booking.clear()).toBeUndefined();
    const sample = fromFlightOrder(clone(ticketedFixture), {});
    expect(booking.calendar(sample).ics).toContain('BEGIN:VCALENDAR');
    expect(booking.share(sample, { base: 'https://ota.example/trip' }).url).toContain('booking=');
    expect(paths()).toEqual([]);
    expect(t.emitted('auth:*')).toEqual([]);
  });
});

// ── create ───────────────────────────────────────────────────────────────────────────────────────

describe('booking.create', () => {
  it('validates, re-prices, then creates the order once with an Idempotency-Key', async () => {
    const itinerary = makeItinerary();
    const { booking, t, log, paths, cart, state, bookings } = setup({ itinerary });
    t.store.registerSlice('itinerary', { initial: { current: itinerary, status: 'active' } });
    const result = await booking.create(undefined, {
      consents: { ...CONSENTS, privacy: 'p2', marketing: false },
      metadata: { campaign: 'diwali' },
    });

    // the cart is checked and re-priced first, with the consents
    expect(cart.calls).toEqual(['validate', 'reprice']);
    expect(cart.api.validate).toHaveBeenCalledWith({
      consents: { terms: 'v3', fareRules: true, privacy: 'p2', marketing: false },
    });
    expect(cart.api.reprice).toHaveBeenCalledTimes(1);

    // one POST, never to be replayed blindly
    expect(paths()).toEqual([`POST ${ORDERS}?issue=false`]);
    const { headers, body } = log[0];
    expect(headers['idempotency-key']).toMatch(/^booking-[a-z0-9]+$/);
    expect(headers['x-guest-token']).toBe(TEST_GUEST.guestToken);
    expect(body.data.type).toBe('flight-order');
    expect(body.data.flightOffers).toEqual(pricingFixture.data.flightOffers);
    expect(body.data.travelers.map((tr) => [tr.id, tr.name.lastName])).toEqual([
      ['1', 'SHARMA'],
      ['2', 'SHARMA'],
      ['3', 'SHARMA'],
      ['4', 'SHARMA'],
    ]);
    expect(body.data.contacts.map((c) => c.purpose)).toEqual(['STANDARD', 'INVOICE']);
    expect(body.data.remarks.general.map((r) => r.text)).toContain('META CAMPAIGN diwali');
    expect(body.data.ticketingAgreement).toBeUndefined();
    expect(body.data.formOfPayments).toBeUndefined();
    expect(body.meta).toEqual({
      itineraryId: 'itn_1',
      consents: {
        terms: 'v3',
        fareRules: true,
        privacy: 'p2',
        marketing: false,
        acceptedAt: '2027-10-18T09:12:00Z',
      },
      idempotencyKey: headers['idempotency-key'],
      metadata: { campaign: 'diwali' },
    });

    // the booking owes its price
    expect(result).toMatchObject({
      id: ID,
      reference: 'WF-Q8ZX4M',
      type: 'flight',
      status: 'pending_payment',
      pnr: 'Q8ZX4M',
      airlineLocators: [{ airline: 'AI', locator: 'H7K2PQ' }],
      tickets: [],
      createdAt: '2027-10-18T09:12:00Z',
      holdExpiresAt: '2027-10-19T00:00:00.000+05:30',
      availableActions: ['pay_now', 'support'],
      documents: [],
      protections: [],
    });
    expect(result.payment).toEqual({
      total: INR('32017.54'),
      paid: INR('0.00'),
      due: INR('32017.54'),
      dueBy: '2027-10-19T00:00:00.000+05:30',
      methods: [{ type: 'cash', amount: INR('32017.54') }],
    });
    expect(result.localTimeOnly).toBeUndefined();
    expect(result.metadata.campaign).toBe('diwali');
    expect(result.travelers).toHaveLength(4);
    expect(result.itinerary.offers[0].slices).toHaveLength(2);
    expect(result.raw).toEqual(createdFixture.data);
    expect(bookings.get(ID).status).toBe('created');

    // state, events, telemetry
    expect(state()).toEqual({
      current: result,
      status: 'pending_payment',
      polling: false,
      error: null,
      lastReference: 'WF-Q8ZX4M',
      lastId: ID,
      lastMode: 'create',
    });
    expect(booking.current()).toBe(result);
    expect(booking.status()).toBe('pending_payment');
    expect(t.store.get('itinerary.status')).toBe('booked');
    expect(t.store.get('itinerary.current.status')).toBe('booked');
    const events = t.emitted('booking:*');
    expect(events.map((e) => e.type)).toEqual(['booking:created']);
    expect(events[0].payload).toMatchObject({
      bookingId: ID,
      booking: result,
      itineraryId: 'itn_1',
      mode: 'create',
    });
    expect(t.emitted('telemetry:track').map((e) => e.payload.event)).toContain('begin_checkout');
    // a pending_payment booking arms no hold timer
    expect(t.emitted('booking:holdExpiring')).toEqual([]);
  });

  it('persists the last reference only, never traveler or payment data', async () => {
    const { booking, t } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    await t.store.persist.flush();
    const stored = JSON.stringify(t.storage.keys().map((key) => [key, t.storage.get(key)]));
    expect(stored).toContain('WF-Q8ZX4M');
    expect(stored).toContain('lastMode');
    for (const secret of ['SHARMA', 'Z4518723', 'rohan.sharma', '9811012345', '32017.54']) {
      expect(stored).not.toContain(secret);
    }
    expect(JSON.stringify(t.storage.get('state:booking'))).not.toContain('"current"');
  });

  it('keeps the booking out of store snapshots: the slice is secret', async () => {
    const { booking, t } = setup();
    const created = await booking.create(undefined, { consents: CONSENTS });
    // the travelers are in memory for the UI ...
    expect(JSON.stringify(t.store.getState().booking.current)).toContain('Z4518723');
    // ... but never in what a snapshot hands to storage, an SSR payload or a redirect round trip
    const snapshot = t.store.snapshot();
    expect(Object.keys(snapshot.slices)).not.toContain('booking');
    const text = JSON.stringify(snapshot);
    for (const secret of ['SHARMA', 'Z4518723', 'rohan.sharma', '9811012345', created.reference]) {
      expect(text).not.toContain(secret);
    }
    // and a snapshot cannot plant a booking either
    booking.clear();
    t.store.restore({ slices: { booking: { current: created, status: 'ticketed' } } });
    expect(booking.current()).toBeNull();
  });

  it('sends a double submit once: one order, one event', async () => {
    const { booking, paths, types, bookings, t } = setup();
    const [first, second] = await Promise.all([
      booking.create(undefined, { consents: CONSENTS }),
      booking.create(undefined, { consents: CONSENTS }),
    ]);
    expect(second).toBe(first);
    expect(paths()).toEqual([`POST ${ORDERS}?issue=false`]);
    expect(bookings.size).toBe(1);
    expect(types()).toEqual(['booking:created']);
    expect(
      t.emitted('telemetry:track').filter((e) => e.payload.event === 'begin_checkout')
    ).toHaveLength(1);

    // once the order is there, the same call is a new request, replayed by the backend
    await booking.create(undefined, { consents: CONSENTS });
    expect(paths()).toHaveLength(2);
    expect(bookings.size).toBe(1);

    // the caller that joined can still walk away on its own
    const held = setup({ handlers: { delayMs: 30 }, real: true });
    vi.useRealTimers();
    const controller = new AbortController();
    const options = { holdOptionId: 'hold_free_24h', consents: CONSENTS };
    await held.booking.holdOptions();
    const leading = held.booking.hold(undefined, options);
    const joining = fails(held.booking.hold(undefined, options, { signal: controller.signal }));
    for (let i = 0; i < 300 && held.t.http.inflight('booking') < 1; i += 1) await pause(1);
    controller.abort();
    expect(await joining).toMatchObject({ code: 'ABORTED', reason: 'aborted' });
    expect((await leading).status).toBe('on_hold');
    expect(held.paths().filter((p) => p.startsWith('POST'))).toHaveLength(1);
    expect(held.types()).toEqual(['booking:created', 'booking:held']);
  });

  it('derives a stable idempotency key from the itinerary and its travelers', async () => {
    const first = setup();
    await first.booking.create(undefined, { consents: CONSENTS });
    const key = first.log[0].headers['idempotency-key'];

    // the same cart booked again (a retry after a lost answer) replays the same order
    const again = await first.booking.create(undefined, { consents: CONSENTS });
    expect(first.log[1].headers['idempotency-key']).toBe(key);
    expect(again.id).toBe(ID);
    expect(first.bookings.size).toBe(1);

    // another party is another booking
    const other = makeItinerary();
    other.travelers = other.travelers.map((tr, i) =>
      i === 1 ? { ...tr, firstName: 'ANITA' } : tr
    );
    const second = setup({ itinerary: other });
    await second.booking.create(undefined, { consents: CONSENTS });
    expect(second.log[0].headers['idempotency-key']).not.toBe(key);
    // and so is another cart
    const third = setup({ itinerary: makeItinerary({ id: 'itn_2' }) });
    await third.booking.create(undefined, { consents: CONSENTS });
    expect(third.log[0].headers['idempotency-key']).not.toBe(key);
  });

  it('uses the idempotency key it is given', async () => {
    const { booking, log } = setup();
    await booking.create(undefined, { consents: CONSENTS, idempotencyKey: 'my-key-1' });
    expect(log[0].headers['idempotency-key']).toBe('my-key-1');
    expect(log[0].body.meta.idempotencyKey).toBe('my-key-1');
    await booking.create(undefined, { consents: CONSENTS }, { idempotencyKey: 'my-key-2' });
    expect(log[1].headers['idempotency-key']).toBe('my-key-2');
  });

  it('rejects invalid arguments before any call', async () => {
    const { booking, paths, cart, state } = setup();
    expectIssue(await fails(booking.create()), 'consents', 'required');
    expectIssue(await fails(booking.create(undefined, {})), 'consents', 'required');
    const partial = await fails(booking.create(undefined, { consents: { fareRules: false } }));
    expectIssue(partial, 'consents.terms', 'required');
    expectIssue(partial, 'consents.fareRules', 'required');
    expectIssue(
      await fails(booking.create(undefined, { consents: { ...CONSENTS, marketing: 'yes' } })),
      'consents.marketing',
      'type'
    );
    expectIssue(
      await fails(booking.create(undefined, { consents: CONSENTS, metadata: ['x'] })),
      'metadata',
      'type'
    );
    expectIssue(
      await fails(booking.create(undefined, { consents: CONSENTS, idempotencyKey: 'a\nb' })),
      'idempotencyKey',
      'type'
    );
    expectIssue(await fails(booking.create(undefined, 'nope')), 'options', 'type');
    expectIssue(await fails(booking.create('', { consents: CONSENTS })), 'itineraryId', 'required');
    expect(paths()).toEqual([]);
    expect(cart.calls).toEqual([]);
    expect(state()).toEqual(INITIAL);
  });

  it('needs an itinerary, and only books the current one', async () => {
    const none = setup({ cart: { current: () => null } });
    expectIssue(
      await fails(none.booking.create(undefined, { consents: CONSENTS })),
      'itineraryId',
      'required'
    );

    const missing = setup({ cart: false });
    const unsupported = await fails(missing.booking.create(undefined, { consents: CONSENTS }));
    expect(unsupported).toBeInstanceOf(UnsupportedError);
    expect(unsupported.feature).toBe('itinerary');

    // another id is loaded through itinerary.get, which makes it the current one
    const other = makeItinerary({ id: 'itn_other' });
    const loaded = setup();
    loaded.cart.api.get.mockImplementation(async () => {
      loaded.cart.state.itinerary = other;
      return other;
    });
    const result = await loaded.booking.create('itn_other', { consents: CONSENTS });
    expect(loaded.cart.api.get).toHaveBeenCalledWith('itn_other', {}, {});
    expect(loaded.log[0].body.meta.itineraryId).toBe('itn_other');
    expect(result.status).toBe('pending_payment');

    const stale = setup();
    expectIssue(
      await fails(stale.booking.create('itn_else', { consents: CONSENTS })),
      'itineraryId',
      'not_current'
    );
    expect(stale.paths()).toEqual([]);
    // the current id itself needs no load
    await stale.booking.create('itn_1', { consents: CONSENTS });
    expect(stale.cart.api.get).toHaveBeenCalledTimes(1);
  });

  it('reports what the cart gate finds, except the consents it already checked', async () => {
    const issues = [
      { path: 'travelers[1].dob', code: 'required', message: 'Date of birth is required' },
      { path: 'consents.terms', code: 'required', message: 'The terms have not been accepted' },
    ];
    const { booking, paths, cart } = setup({
      cart: { validate: vi.fn(() => ({ valid: false, issues })) },
    });
    const error = await fails(booking.create(undefined, { consents: CONSENTS }));
    expectIssue(error, 'travelers[1].dob', 'required');
    expect(error.issues).toHaveLength(1);
    expect(cart.api.reprice).not.toHaveBeenCalled();
    expect(paths()).toEqual([]);

    const onlyConsents = setup({
      cart: { validate: vi.fn(() => ({ valid: false, issues: [issues[1]] })) },
    });
    expect((await onlyConsents.booking.create(undefined, { consents: CONSENTS })).id).toBe(ID);
  });

  it('refuses a request the order builder cannot express', async () => {
    const itinerary = makeItinerary();
    itinerary.offers = itinerary.offers.map(({ raw: _raw, ...offer }) => offer);
    const { booking, paths, cart } = setup({ itinerary });
    const error = await fails(booking.create(undefined, { consents: CONSENTS }));
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues.length).toBeGreaterThan(0);
    expect(paths()).toEqual([]);
    // refused before anything is asked of the backend: not even the re-pricing
    expect(cart.calls).toEqual(['validate']);

    const fewer = makeItinerary();
    fewer.travelers = fewer.travelers.slice(0, 2);
    const short = setup({ itinerary: fewer });
    expectIssue(
      await fails(short.booking.create(undefined, { consents: CONSENTS })),
      'travelers',
      'count_mismatch'
    );
    expect(short.paths()).toEqual([]);
    expect(short.cart.api.reprice).not.toHaveBeenCalled();
    // a hold of the same cart does not even ask for its options
    expectIssue(
      await fails(
        short.booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS })
      ),
      'travelers',
      'count_mismatch'
    );
    expect(short.paths()).toEqual([]);
    expect(short.cart.api.reprice).not.toHaveBeenCalled();
  });

  it('stops with PriceChangedError when re-pricing moves the fare', async () => {
    const from = INR('32017.54');
    const to = INR('34411.54');
    const { booking, paths, state, types, cart } = setup();
    cart.api.reprice.mockImplementation(async () => {
      cart.state.itinerary = { ...cart.state.itinerary, priceChange: { from, to } };
      return { itinerary: cart.state.itinerary, changed: true, from, to };
    });
    const error = await fails(booking.create(undefined, { consents: CONSENTS }));
    expect(error).toBeInstanceOf(PriceChangedError);
    expect(error).toMatchObject({ code: 'PRICE_CHANGED', from, to, itineraryId: 'itn_1' });
    expect(paths()).toEqual([]);
    expect(state().current).toBeNull();
    expect(types()).toEqual([]);

    // the change is still pending: the next attempt stops before the cart is even asked
    cart.api.validate.mockClear();
    const pending = await fails(booking.create(undefined, { consents: CONSENTS }));
    expect(pending).toBeInstanceOf(PriceChangedError);
    expect(pending.to).toEqual(to);
    expect(cart.api.validate).not.toHaveBeenCalled();

    // once accepted, the booking goes through
    cart.state.itinerary = {
      ...cart.state.itinerary,
      priceChange: { from, to, acceptedAt: '2027-10-18T09:13:00Z' },
    };
    cart.api.reprice.mockImplementation(async () => ({
      itinerary: cart.state.itinerary,
      changed: false,
    }));
    expect((await booking.create(undefined, { consents: CONSENTS })).status).toBe(
      'pending_payment'
    );
  });

  it('maps what the cart gate says about price and expiry to the right errors', async () => {
    const moved = setup({
      cart: {
        validate: vi.fn(() => ({
          valid: false,
          issues: [
            {
              path: 'priceChange',
              code: 'price_change_pending',
              message: 'The new price has not been accepted',
              params: { from: INR('100.00'), to: INR('120.00') },
            },
          ],
        })),
      },
    });
    const changed = await fails(moved.booking.create(undefined, { consents: CONSENTS }));
    expect(changed).toBeInstanceOf(PriceChangedError);
    expect(changed.to).toEqual(INR('120.00'));

    const gone = setup({
      cart: {
        validate: vi.fn(() => ({
          valid: false,
          issues: [{ path: 'itinerary', code: 'expired', message: 'The itinerary has expired' }],
        })),
      },
    });
    expect(await fails(gone.booking.create(undefined, { consents: CONSENTS }))).toBeInstanceOf(
      ItineraryExpiredError
    );
  });

  it('rejects an expired itinerary with ItineraryExpiredError', async () => {
    for (const patch of [{ status: 'expired' }, { expiresAt: '2027-10-18T09:11:59Z' }]) {
      const { booking, paths, cart } = setup({ itinerary: makeItinerary(patch) });
      const error = await fails(booking.create(undefined, { consents: CONSENTS }));
      expect(error).toBeInstanceOf(ItineraryExpiredError);
      expect(error.itineraryId).toBe('itn_1');
      expect(cart.calls).toEqual([]);
      expect(paths()).toEqual([]);
    }
  });

  it('answers a backend price change with PriceChangedError and creates nothing', async () => {
    const { booking, paths, state, types, bookings, t } = setup();
    const error = await fails(
      booking.create(undefined, { consents: CONSENTS }, scenario('price_changed'))
    );
    expect(error).toBeInstanceOf(PriceChangedError);
    expect(error).toMatchObject({
      code: 'PRICE_CHANGED',
      status: 400,
      from: INR('32017.54'),
      to: INR('34411.54'),
      itineraryId: 'itn_1',
      retryable: false,
    });
    expect(error.issues[0].code).toBe(37200);
    expect(error.problem.title).toBe('PRICE DISCREPANCY');
    expect(paths()).toEqual([`POST ${ORDERS}?issue=false`]);
    expect(bookings.size).toBe(0);
    expect(state()).toEqual({ ...INITIAL, error });
    expect(types()).toEqual([]);
    expect(t.emitted('telemetry:track').map((e) => e.payload.event)).not.toContain(
      'begin_checkout'
    );
    expect(booking.failureInfo()).toEqual({
      code: 'PRICE_CHANGED',
      message: expect.any(String),
      recoverable: true,
      suggestedAction: 'retry_payment',
    });
    // a later success clears the error
    await booking.create(undefined, { consents: CONSENTS });
    expect(state().error).toBeNull();
  });

  it('maps the other create failures to their error classes', async () => {
    const soldOut = setup({ handlers: { scenarios: { create: 'sold_out' } } });
    const sold = await fails(soldOut.booking.create(undefined, { consents: CONSENTS }));
    expect(sold).toBeInstanceOf(OfferUnavailableError);
    expect(sold).toMatchObject({ code: 'SOLD_OUT', reason: 'sold_out' });
    expect(soldOut.booking.failureInfo().suggestedAction).toBe('search_again');

    const withdrawn = setup({ itinerary: makeItinerary({ id: 'itn_9-withdrawn' }) });
    const gone = await fails(withdrawn.booking.create(undefined, { consents: CONSENTS }));
    expect(gone).toBeInstanceOf(OfferUnavailableError);
    expect(gone.reason).toBe('withdrawn');

    const refused = setup();
    const failed = await fails(
      refused.booking.create(undefined, { consents: CONSENTS, metadata: { mock: 'failed' } })
    );
    expect(failed).toBeInstanceOf(BookingError);
    expect(failed).toMatchObject({ code: 'BOOKING_FAILED', stage: 'create' });
    expect(refused.state().error).toBe(failed);
    expect(refused.booking.failureInfo().suggestedAction).toBe('retry_payment');
    for (const run of [soldOut, withdrawn, refused]) {
      expect(run.bookings.size).toBe(0);
      expect(run.state().current).toBeNull();
      expect(run.types()).toEqual([]);
    }
  });

  it('never retries the create, whatever the client default', async () => {
    const { booking, paths } = setup({ config: { retries: 2 } });
    const error = await fails(
      booking.create(undefined, { consents: CONSENTS }, { ...scenario('error'), retries: 5 })
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(500);
    expect(paths()).toEqual([`POST ${ORDERS}?issue=false`]);
  });

  it("is 'guest' level: an anonymous caller gets a guest session first", async () => {
    const { booking, t, log, paths } = setup({
      guest: false,
      extra: [
        msw.post(`${BASE}/v1/sessions/guest`, () =>
          HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' })
        ),
      ],
    });
    for (const key of ['create', 'hold', 'holdOptions', 'finalize', 'retrieve', 'documents']) {
      expect(t.access.levelOf(`booking.${key}`)).toBe('guest');
    }
    const result = await booking.create(undefined, { consents: CONSENTS });
    expect(result.status).toBe('pending_payment');
    expect(paths()).toEqual(['POST /v1/sessions/guest', `POST ${ORDERS}?issue=false`]);
    expect(log[1].headers['x-guest-token']).toBe('gt_new');
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    await booking.documents();
    expect(paths().filter((p) => p === 'POST /v1/sessions/guest')).toHaveLength(1);
  });

  it("rejects an anonymous caller when the host makes it 'auth' level", async () => {
    const { booking, t, paths } = setup({
      guest: false,
      config: { access: { rules: { 'booking.*': 'guest', 'booking.create': 'auth' } } },
    });
    const error = await fails(booking.create(undefined, { consents: CONSENTS }));
    expect(error).toBeInstanceOf(AuthError);
    expect(error).toMatchObject({ reason: 'unauthenticated', key: 'booking.create' });
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(['booking.create']);
    expect(paths()).toEqual([]);
    t.authenticateAs();
    const result = await booking.create(undefined, { consents: CONSENTS });
    expect(result.status).toBe('pending_payment');
    expect(paths()).toEqual([`POST ${ORDERS}?issue=false`]);
  });
});

// ── hold ─────────────────────────────────────────────────────────────────────────────────────────

describe('booking.holdOptions', () => {
  it('lists what the backend offers for the itinerary', async () => {
    const { booking, paths } = setup();
    const options = await booking.holdOptions();
    expect(paths()).toEqual(['GET /v1/itineraries/itn_1/hold-options']);
    expect(options).toEqual(holdOptionsFixture);
    expect(options.map((o) => [o.id, o.onExpiry, o.fee.amount])).toEqual([
      ['hold_free_24h', 'drop', '0.00'],
      ['hold_paid_72h', 'queue', '499.00'],
      ['hold_paid_7d', 'charge', '999.00'],
    ]);
  });

  it('skips the call when the fare cannot be held', async () => {
    const refusedByOffer = makeItinerary();
    refusedByOffer.offers = refusedByOffer.offers.map((offer) => ({
      ...offer,
      hold: { allowed: false, options: [] },
    }));
    const instant = makeItinerary();
    instant.offers = instant.offers.map((offer) => ({ ...offer, instantTicketingRequired: true }));
    for (const run of [
      setup({ itinerary: refusedByOffer }),
      setup({ itinerary: instant }),
      setup({ cart: { holdPolicy: () => ({ allowed: false, options: [] }) } }),
    ]) {
      expect(await run.booking.holdOptions()).toEqual([]);
      expect(run.paths()).toEqual([]);
    }
  });

  it('resolves [] when the backend offers none, and normalises what it sends', async () => {
    const none = setup({ handlers: { scenarios: { holdOptions: 'none' } } });
    expect(await none.booking.holdOptions()).toEqual([]);
    expect(none.paths()).toHaveLength(1);

    const loose = setup({
      extra: [
        msw.get(`${BASE}/v1/itineraries/itn_1/hold-options`, () =>
          HttpResponse.json({
            data: {
              options: [
                { id: 'h1', holdUntil: '2027-10-19T09:12:00Z', onExpiry: 'whatever' },
                { id: 'broken' },
                'nope',
              ],
            },
          })
        ),
      ],
    });
    expect(await loose.booking.holdOptions()).toEqual([
      {
        id: 'h1',
        label: 'h1',
        fee: INR('0.00'),
        holdUntil: '2027-10-19T09:12:00Z',
        refundableFee: false,
        onExpiry: 'drop',
      },
    ]);
  });

  it('validates its arguments and maps backend problems', async () => {
    const { booking } = setup({ cart: { current: () => null } });
    expectIssue(await fails(booking.holdOptions()), 'itineraryId', 'required');
    expectIssue(await fails(booking.holdOptions(42n)), 'itineraryId', 'type');

    const expired = setup({ itinerary: makeItinerary({ id: 'itn_expired' }) });
    const error = await fails(expired.booking.holdOptions());
    expect(error).toBeInstanceOf(ItineraryExpiredError);
    expect(error.itineraryId).toBe('itn_expired');
    const missing = setup({ itinerary: makeItinerary({ id: 'itn_missing' }) });
    expect(await fails(missing.booking.holdOptions())).toBeInstanceOf(NotFoundError);
  });
});

describe('booking.hold', () => {
  it('creates an on_hold booking with the chosen option', async () => {
    const { booking, t, log, paths, cart, state, bookings } = setup();
    const result = await booking.hold(undefined, {
      holdOptionId: 'hold_paid_72h',
      consents: CONSENTS,
    });
    // the options are loaded on the way, between the gate and the re-pricing
    expect(cart.calls).toEqual(['validate', 'reprice']);
    expect(paths()).toEqual([
      'GET /v1/itineraries/itn_1/hold-options',
      `POST ${ORDERS}?issue=false`,
    ]);
    const { headers, body } = log[1];
    expect(headers['idempotency-key']).toMatch(/^booking-hold-[a-z0-9]+$/);
    expect(body.data.ticketingAgreement).toEqual({ option: 'DELAY_TO_QUEUE', delay: '3D' });
    expect(body.meta).toMatchObject({
      itineraryId: 'itn_1',
      mode: 'hold',
      holdOptionId: 'hold_paid_72h',
      idempotencyKey: headers['idempotency-key'],
    });

    expect(result).toMatchObject({
      id: HELD_ID,
      reference: 'WF-K3PL7R',
      pnr: 'K3PL7R',
      status: 'on_hold',
      holdExpiresAt: '2027-10-21T09:12:00Z',
      createdAt: '2027-10-18T09:12:00Z',
    });
    expect(result.payment.due).toEqual(INR('32017.54'));
    expect(result.payment.dueBy).toBe('2027-10-21T09:12:00Z');
    expect(result.localTimeOnly).toBeUndefined();
    expect(bookings.get(HELD_ID)).toMatchObject({ status: 'held', mode: 'hold' });
    expect(state()).toMatchObject({
      current: result,
      status: 'on_hold',
      lastReference: 'WF-K3PL7R',
      lastId: HELD_ID,
      lastMode: 'hold',
    });
    const events = t.emitted('booking:*');
    expect(events.map((e) => e.type)).toEqual(['booking:created', 'booking:held']);
    expect(events[0].payload).toMatchObject({ bookingId: HELD_ID, mode: 'hold' });
    expect(events[1].payload).toMatchObject({
      bookingId: HELD_ID,
      booking: result,
      itineraryId: 'itn_1',
      holdOption: holdOptionsFixture[1],
      holdExpiresAt: '2027-10-21T09:12:00Z',
    });
  });

  it('reuses the options it already loaded, and maps drop to DELAY_TO_CANCEL', async () => {
    const { booking, log, paths } = setup();
    await booking.holdOptions();
    await booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS });
    expect(paths()).toEqual([
      'GET /v1/itineraries/itn_1/hold-options',
      `POST ${ORDERS}?issue=false`,
    ]);
    expect(log[1].body.data.ticketingAgreement).toEqual({ option: 'DELAY_TO_CANCEL', delay: '1D' });
  });

  it('rejects a missing or unknown option before the order is sent', async () => {
    const { booking, paths, cart } = setup();
    expectIssue(
      await fails(booking.hold(undefined, { consents: CONSENTS })),
      'holdOptionId',
      'required'
    );
    expectIssue(
      await fails(booking.hold(undefined, { holdOptionId: 'hold_paid_72h' })),
      'consents',
      'required'
    );
    expect(paths()).toEqual([]);
    expectIssue(
      await fails(booking.hold(undefined, { holdOptionId: 'hold_nope', consents: CONSENTS })),
      'holdOptionId',
      'unknown'
    );
    expect(paths()).toEqual(['GET /v1/itineraries/itn_1/hold-options']);
    expect(cart.api.reprice).not.toHaveBeenCalled();
  });

  it('rejects with HOLD_NOT_ALLOWED when the fare cannot be held', async () => {
    const local = setup({ cart: { holdPolicy: () => ({ allowed: false, options: [] }) } });
    const error = await fails(
      local.booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS })
    );
    expect(error).toBeInstanceOf(BookingError);
    expect(error).toMatchObject({
      code: 'HOLD_NOT_ALLOWED',
      stage: 'hold',
      suggestedAction: 'retry_payment',
    });
    expect(local.paths()).toEqual([]);

    const none = setup({ handlers: { scenarios: { holdOptions: 'none' } } });
    const empty = await fails(
      none.booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS })
    );
    expect(empty.code).toBe('HOLD_NOT_ALLOWED');
    expect(none.paths()).toEqual(['GET /v1/itineraries/itn_1/hold-options']);

    const remote = setup({ handlers: { scenarios: { create: 'hold_not_allowed' } } });
    const refused = await fails(
      remote.booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS })
    );
    expect(refused).toBeInstanceOf(BookingError);
    expect(refused).toMatchObject({ code: 'HOLD_NOT_ALLOWED', stage: 'hold', status: 422 });
    expect(remote.state().error).toBe(refused);
    expect(remote.booking.failureInfo().suggestedAction).toBe('retry_payment');
    expect(remote.types()).toEqual([]);
  });

  it('warns 24 h and 1 h before the hold expires, then announces the expiry', async () => {
    const { booking, t, types } = setup();
    const held = await booking.hold(undefined, {
      holdOptionId: 'hold_paid_72h',
      consents: CONSENTS,
    });
    expect(await pendingTimers()).toBe(3);

    await vi.advanceTimersByTimeAsync(48 * HOUR - 1);
    expect(types().filter(isHoldEvent)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.emitted('booking:holdExpiring').map((e) => e.payload)).toEqual([
      expect.objectContaining({
        bookingId: HELD_ID,
        booking: held,
        holdExpiresAt: '2027-10-21T09:12:00Z',
        remainingMs: 24 * HOUR,
      }),
    ]);
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    expect(t.emitted('booking:holdExpiring').map((e) => e.payload.remainingMs)).toEqual([
      24 * HOUR,
      HOUR,
    ]);
    expect(types('booking:holdExpired')).toEqual([]);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(t.emitted('booking:holdExpired').map((e) => e.payload)).toEqual([
      expect.objectContaining({ bookingId: HELD_ID, holdExpiresAt: '2027-10-21T09:12:00Z' }),
    ]);
    expect(await pendingTimers()).toBe(0);
    await vi.advanceTimersByTimeAsync(72 * HOUR);
    expect(types().filter(isHoldEvent)).toEqual([
      'booking:holdExpiring',
      'booking:holdExpiring',
      'booking:holdExpired',
    ]);
  });

  it('skips the warnings that are already behind for a short hold', async () => {
    const { booking, t, types } = setup();
    await booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS });
    expect(await pendingTimers()).toBe(2);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(types().filter(isHoldEvent)).toEqual(['booking:holdExpiring', 'booking:holdExpired']);
    expect(t.emitted('booking:holdExpiring')[0].payload.remainingMs).toBe(HOUR);
  });

  it('drops the hold timers once the booking is ticketed, abandoned or cleared', async () => {
    const paid = setup();
    await paid.booking.hold(undefined, { holdOptionId: 'hold_paid_72h', consents: CONSENTS });
    await paid.t.store.persist.flush();
    const ticketed = await paid.booking.finalize();
    expect(ticketed.status).toBe('ticketed');
    expect(ticketed.holdExpiresAt).toBeUndefined();
    expect(await pendingTimers()).toBe(0);

    const dropped = setup();
    await dropped.booking.hold(undefined, { holdOptionId: 'hold_paid_72h', consents: CONSENTS });
    await dropped.booking.abandon();
    expect(await pendingTimers()).toBe(0);

    const cleared = setup();
    await cleared.booking.hold(undefined, { holdOptionId: 'hold_paid_72h', consents: CONSENTS });
    cleared.booking.clear();
    expect(await pendingTimers()).toBe(0);
    await vi.advanceTimersByTimeAsync(80 * HOUR);
    for (const run of [paid, dropped, cleared]) expect(run.types().filter(isHoldEvent)).toEqual([]);
  });

  it('follows booking.current whoever writes it', async () => {
    const { booking, t, types } = setup();
    const held = await booking.hold(undefined, {
      holdOptionId: 'hold_free_24h',
      consents: CONSENTS,
    });
    // itinerary.clear() resets the slice: the timers go with the booking
    t.store.reset('booking');
    expect(await pendingTimers()).toBe(0);
    // another writer (the trips module, `itinerary.lock`) brings them back
    t.store.set('booking', { current: held, status: 'on_hold' });
    expect(await pendingTimers()).toBe(2);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(types().filter(isHoldEvent)).toEqual(['booking:holdExpiring', 'booking:holdExpired']);
  });

  it('keeps booking.status in step when a sibling only replaces the booking', async () => {
    const { booking, t, state } = setup();
    const held = await booking.hold(undefined, {
      holdOptionId: 'hold_free_24h',
      consents: CONSENTS,
    });
    expect(await pendingTimers()).toBe(2);
    // the trips module after a cancellation: `current` is replaced, `status` is not its to know
    const cancelled = { ...held, status: 'cancelled' };
    t.store.set('booking', (s) => ({ ...s, current: cancelled }), { action: 'trips/changed' });
    expect(booking.status()).toBe('cancelled');
    await pendingTimers();
    expect(state()).toMatchObject({ current: cancelled, status: 'cancelled', lastId: HELD_ID });
    expect(await pendingTimers()).toBe(0);
    // and when the booking is taken away
    t.store.set('booking', (s) => ({ ...s, current: null }));
    expect(booking.status()).toBeNull();
    await pendingTimers();
    expect(state().status).toBeNull();
  });
});

// ── reads ────────────────────────────────────────────────────────────────────────────────────────

describe('booking.get / current / status / resume', () => {
  it('loads a booking, answers the current one from the store unless fresh', async () => {
    const { booking, paths, state, types } = setup();
    const created = await booking.create(undefined, { consents: CONSENTS });
    expect(await booking.get(ID)).toBe(created);
    expect(paths()).toHaveLength(1);

    const fresh = await booking.get(ID, { fresh: true });
    expect(paths()[1]).toBe(`GET ${ORDER}`);
    expect(fresh).not.toBe(created);
    expect(fresh.status).toBe('pending_payment');
    expect(state().current).toBe(fresh);
    expect(types()).toEqual(['booking:created']);

    // the backend tickets the order on its second read: the status events follow
    const ticketed = await booking.get(ID, { fresh: true });
    expect(ticketed.status).toBe('ticketed');
    expect(ticketed.tickets).toHaveLength(4);
    expect(ticketed.payment).toMatchObject({ paid: INR('32017.54'), due: INR('0.00') });
    expect(ticketed.holdExpiresAt).toBeUndefined();
    expect(state()).toMatchObject({ current: ticketed, status: 'ticketed' });
    expect(types()).toEqual([
      'booking:created',
      'booking:statusChanged',
      'booking:confirmed',
      'booking:ticketed',
    ]);
  });

  it('loads a booking made elsewhere as a hold-like order', async () => {
    const maker = setup();
    await maker.booking.create(undefined, { consents: CONSENTS });
    const reader = setup({ handlers: { db: maker.db } });
    const loaded = await reader.booking.get(ID);
    // Amadeus cannot tell a booking awaiting payment from a hold: only its maker knows
    expect(loaded.status).toBe('on_hold');
    expect(reader.state()).toMatchObject({ current: loaded, status: 'on_hold', lastId: null });
    expect(reader.types()).toEqual([]);
  });

  it('validates its arguments and maps a missing booking to NotFoundError', async () => {
    const { booking, paths, state } = setup();
    expectIssue(await fails(booking.get()), 'bookingId', 'required');
    expectIssue(await fails(booking.get('')), 'bookingId', 'required');
    expectIssue(await fails(booking.get({})), 'bookingId', 'type');
    expectIssue(await fails(booking.get('x', 'fresh')), 'options', 'type');
    expect(paths()).toEqual([]);
    const error = await fails(booking.get('nope'));
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.status).toBe(404);
    expect(error.issues[0].code).toBe(1797);
    expect(state()).toEqual(INITIAL);
  });

  it('resumes the last booking after a reload', async () => {
    const first = setup();
    expect(await first.booking.resume()).toBeNull();
    expect(first.paths()).toEqual([]);
    const created = await first.booking.create(undefined, { consents: CONSENTS });
    await first.t.store.persist.flush();

    // a new client on the same storage and the same backend
    const persisted = first.t.storage.get('state:booking');
    const t = createTestContext({ guest: true, fetch: localFetch });
    cleanup.push(t);
    t.storage.set('state:booking', persisted);
    const booking = createBookingModule(t.ctx);
    cleanup.push(booking);
    expect(t.store.getState().booking).toEqual({
      ...INITIAL,
      lastReference: 'WF-Q8ZX4M',
      lastId: ID,
      lastMode: 'create',
    });
    expect(booking.current()).toBeNull();
    const resumed = await booking.resume();
    expect(resumed.id).toBe(created.id);
    // it was made by create: it still owes its price
    expect(resumed.status).toBe('pending_payment');
    expect(t.store.getState().booking).toMatchObject({
      current: resumed,
      status: 'pending_payment',
      lastId: ID,
    });
    expect(t.emitted('booking:*')).toEqual([]);
  });

  it('resumes a hold as a hold, with its timers', async () => {
    const { booking, t, state } = setup();
    await booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS });
    t.store.set('booking', { current: null, status: null });
    expect(await pendingTimers()).toBe(0);
    const resumed = await booking.resume();
    expect(resumed).toMatchObject({ id: HELD_ID, status: 'on_hold' });
    expect(state().status).toBe('on_hold');
    expect(await pendingTimers()).toBe(2);
  });

  it('forgets a booking that no longer exists', async () => {
    const { booking, t, state, db } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    db.collection('bookings').clear();
    expect(await booking.resume()).toBeNull();
    expect(state()).toEqual(INITIAL);
    await t.store.persist.flush();
    expect(JSON.stringify(t.storage.get('state:booking') ?? null)).not.toContain('WF-Q8ZX4M');
    // other failures are not swallowed
    const broken = setup({ handlers: { scenarios: { ticketing: 'error' } } });
    await broken.booking.create(undefined, { consents: CONSENTS });
    expect((await fails(broken.booking.resume())).status).toBe(500);
    expect(broken.state().lastId).toBe(ID);
  });
});

// ── ticketing ────────────────────────────────────────────────────────────────────────────────────

describe('booking.finalize', () => {
  it('has the order issued and resolves at once when every ticket comes back', async () => {
    const { booking, t, log, paths, state, types, bookings } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    const result = await booking.finalize();
    expect(paths().slice(1)).toEqual([`POST ${ORDER}/issuance`]);
    expect(log[1].body).toBeUndefined();
    expect(log[1].headers['idempotency-key']).toMatch(/^booking-finalize-[a-z0-9]+$/);
    expect(result.status).toBe('ticketed');
    expect(result.tickets.map((ticket) => [ticket.passengerId, ticket.number])).toEqual([
      ['1', '0982140012345'],
      ['2', '0982140012346'],
      ['3', '0982140012347'],
      ['4', '0982140012348'],
    ]);
    expect(result.documents).toHaveLength(4);
    expect(result.payment).toMatchObject({ paid: INR('32017.54'), due: INR('0.00') });
    expect(result.availableActions).toContain('download_eticket');
    expect(bookings.get(ID).status).toBe('ticketed');
    expect(state()).toMatchObject({
      current: result,
      status: 'ticketed',
      polling: false,
      error: null,
    });
    const events = t.emitted('booking:*');
    expect(events.map((e) => e.type)).toEqual([
      'booking:created',
      'booking:statusChanged',
      'booking:confirmed',
      'booking:ticketed',
    ]);
    expect(events[1].payload).toMatchObject({
      bookingId: ID,
      status: 'ticketed',
      previous: 'pending_payment',
      booking: result,
    });
    expect(t.emitted('telemetry:track').map((e) => e.payload.event)).toContain('purchase');
    expect(await pendingTimers()).toBe(0);

    // everything is ticketed: nothing more is sent
    expect(await booking.finalize()).toBe(result);
    expect(await booking.finalize(ID)).toBe(result);
    expect(paths()).toHaveLength(2);
    expect(types()).toHaveLength(4);
  });

  it('falls through to polling when issuance is still pending', async () => {
    const { booking, t, paths, state, types } = setup({
      handlers: { scenarios: { issuance: 'pending' } },
    });
    await booking.create(undefined, { consents: CONSENTS });
    const pending = booking.finalize();
    await settle(t);
    expect(state()).toMatchObject({ status: 'processing', polling: true });
    const { value, elapsed } = await drive(t, pending);
    expect(value.status).toBe('ticketed');
    // the issuance answer was the first reading: two polls two seconds apart follow
    expect(elapsed).toBe(4000);
    expect(paths().slice(1)).toEqual([`POST ${ORDER}/issuance`, `GET ${ORDER}`, `GET ${ORDER}`]);
    expect(state()).toMatchObject({ status: 'ticketed', polling: false });
    expect(t.emitted('booking:statusChanged').map((e) => e.payload.status)).toEqual([
      'processing',
      'ticketed',
    ]);
    expect(types().slice(-2)).toEqual(['booking:confirmed', 'booking:ticketed']);
    expect(await pendingTimers()).toBe(0);
  });

  it('rejects with BookingError{stage: ticketing} when issuance is refused', async () => {
    const { booking, t, state, paths } = setup({
      config: { retries: 2 },
      handlers: { scenarios: { issuance: 'ticketing_failed' } },
    });
    const created = await booking.create(undefined, { consents: CONSENTS });
    const error = await fails(booking.finalize());
    expect(error).toBeInstanceOf(BookingError);
    expect(error).toMatchObject({ code: 'BOOKING_FAILED', stage: 'ticketing', status: 400 });
    expect(error.issues[0].code).toBe(9112);
    expect(paths().slice(1)).toEqual([`POST ${ORDER}/issuance`]);
    expect(state()).toMatchObject({ current: created, status: 'pending_payment', error });
    const failed = t.emitted('booking:failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].payload).toMatchObject({
      bookingId: ID,
      booking: created,
      error,
      failure: { code: 'BOOKING_FAILED', suggestedAction: 'contact_support', recoverable: false },
    });
    // the customer paid: this is for support, not for another payment
    expect(booking.failureInfo().suggestedAction).toBe('contact_support');
  });

  it('re-reads the order and tries again when the PNR is locked', async () => {
    const { booking, t, paths } = setup({
      handlers: { scenarios: { issuance: 'locked' }, ticketAfterPolls: 0 },
    });
    await booking.create(undefined, { consents: CONSENTS });
    const { value, elapsed } = await drive(t, booking.finalize());
    expect(value.status).toBe('ticketed');
    expect(elapsed).toBe(1000);
    expect(paths().slice(1)).toEqual([
      `POST ${ORDER}/issuance`,
      `GET ${ORDER}`,
      `POST ${ORDER}/issuance`,
    ]);
    expect(await pendingTimers()).toBe(0);
  });

  it('gives up with ConflictError when the lock does not go away', async () => {
    const { booking, t, paths, state } = setup({
      handlers: { scenarios: { issuance: 'locked_always' }, ticketAfterPolls: 0 },
    });
    await booking.create(undefined, { consents: CONSENTS });
    const { error, elapsed } = await drive(t, booking.finalize());
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.retryable).toBe(true);
    expect(elapsed).toBe(3000);
    expect(paths().filter((p) => p === `POST ${ORDER}/issuance`)).toHaveLength(3);
    expect(state().error).toBe(error);
    expect(booking.failureInfo().suggestedAction).toBe('wait');
    expect(t.emitted('booking:failed')).toEqual([]);
  });

  it('stops retrying once the re-read shows the tickets', async () => {
    // the mock tickets a created order on its second read
    const { booking, t, paths } = setup({ handlers: { scenarios: { issuance: 'locked_always' } } });
    await booking.create(undefined, { consents: CONSENTS });
    const { value } = await drive(t, booking.finalize());
    expect(value.status).toBe('ticketed');
    expect(paths().filter((p) => p === `POST ${ORDER}/issuance`)).toHaveLength(2);
  });

  it('needs a booking', async () => {
    const { booking, paths } = setup();
    expectIssue(await fails(booking.finalize()), 'bookingId', 'required');
    expect(paths()).toEqual([]);
    expect(await fails(booking.finalize('nope'))).toBeInstanceOf(NotFoundError);
  });

  it('asks for issuance once when it is called twice', async () => {
    const { booking, t, paths, types } = setup({
      handlers: { scenarios: { issuance: 'pending' }, ticketAfterPolls: 1 },
    });
    await booking.create(undefined, { consents: CONSENTS });
    const first = booking.finalize();
    const second = booking.finalize(ID);
    const { value } = await drive(t, first);
    expect(await second).toBe(value);
    expect(value.status).toBe('ticketed');
    // one issuance, one wait: the second call joined the first
    expect(paths().filter((p) => p.endsWith('/issuance'))).toHaveLength(1);
    expect(paths().filter((p) => p === `GET ${ORDER}`)).toHaveLength(1);
    expect(types('booking:ticketed')).toHaveLength(1);
    expect(await pendingTimers()).toBe(0);

    // a caller that joined and aborts leaves the issuance of the other alone
    const held = holdBack();
    const run = setup({ extra: [held.on('post', `${ORDER}/issuance`)] });
    await run.booking.create(undefined, { consents: CONSENTS });
    held.close();
    const leading = run.booking.finalize();
    const controller = new AbortController();
    const joining = fails(run.booking.finalize(undefined, { signal: controller.signal }));
    await pause(5);
    controller.abort();
    expect(await joining).toMatchObject({ code: 'ABORTED', reason: 'aborted' });
    held.open();
    expect((await leading).status).toBe('ticketed');
    expect(run.paths().filter((p) => p.endsWith('/issuance'))).toHaveLength(1);
    // once it is over, a new call is a new request (answered from the store when ticketed)
    expect(await run.booking.finalize()).toBe(run.state().current);
  });
});

describe('booking.waitForTicketing', () => {
  it('polls until the booking is ticketed', async () => {
    const { booking, t, paths, state } = setup();
    const created = await booking.create(undefined, { consents: CONSENTS });
    const pending = booking.waitForTicketing(undefined, { intervalMs: 500 });
    expect(state().polling).toBe(true);
    await settle(t);
    // the first reading: payment is done, tickets are awaited
    expect(paths().slice(1)).toEqual([`GET ${ORDER}`]);
    expect(state()).toMatchObject({ status: 'processing', polling: true });
    expect(booking.status()).toBe('processing');
    expect(booking.current().payment.paid).toEqual(INR('0.00'));
    await advance(t, 499);
    expect(paths()).toHaveLength(2);
    await advance(t, 1);
    const result = await pending;
    expect(paths().slice(1)).toEqual([`GET ${ORDER}`, `GET ${ORDER}`]);
    expect(result.status).toBe('ticketed');
    expect(state()).toMatchObject({
      current: result,
      status: 'ticketed',
      polling: false,
      error: null,
    });
    const events = t.emitted('booking:*').slice(1);
    expect(events.map((e) => e.type)).toEqual([
      'booking:statusChanged',
      'booking:statusChanged',
      'booking:confirmed',
      'booking:ticketed',
    ]);
    expect(events.map((e) => e.payload.status ?? e.payload.booking.status)).toEqual([
      'processing',
      'ticketed',
      'ticketed',
      'ticketed',
    ]);
    expect(events[0].payload.previous).toBe(created.status);
    expect(t.emitted('telemetry:track').map((e) => e.payload.event)).toContain('purchase');
    expect(await pendingTimers()).toBe(0);
  });

  it('rejects with TimeoutError and leaves the booking processing', async () => {
    const { booking, t, state, paths } = setup({
      handlers: { scenarios: { ticketing: 'never' } },
    });
    await booking.create(undefined, { consents: CONSENTS });
    const { error, elapsed } = await drive(
      t,
      booking.waitForTicketing(ID, { timeoutMs: 3000, intervalMs: 1000 })
    );
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error).toMatchObject({ code: 'TIMEOUT', timeoutMs: 3000 });
    expect(error.details).toEqual({ bookingId: ID, status: 'processing' });
    expect(elapsed).toBe(3000);
    expect(paths().filter((p) => p === `GET ${ORDER}`).length).toBeGreaterThanOrEqual(3);
    expect(state()).toMatchObject({ status: 'processing', polling: false, error });
    expect(booking.failureInfo()).toMatchObject({ suggestedAction: 'wait', recoverable: true });
    expect(t.emitted('booking:failed')).toEqual([]);
    expect(await pendingTimers()).toBe(0);
    const requests = paths().length;
    await advance(t, 10000);
    expect(paths()).toHaveLength(requests);
  });

  it('waits two minutes by default', async () => {
    const { booking, t } = setup({ handlers: { scenarios: { ticketing: 'never' } } });
    await booking.create(undefined, { consents: CONSENTS });
    const { error, elapsed } = await drive(t, booking.waitForTicketing(), { stepMs: 2000 });
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(120000);
    expect(elapsed).toBe(120000);
  });

  it('rejects with BookingError when the booking fails', async () => {
    const { booking, t, state } = setup({ handlers: { scenarios: { ticketing: 'failed' } } });
    await booking.create(undefined, { consents: CONSENTS });
    const { error } = await drive(t, booking.waitForTicketing(undefined, { intervalMs: 500 }));
    expect(error).toBeInstanceOf(BookingError);
    expect(error).toMatchObject({
      stage: 'ticketing',
      suggestedAction: 'contact_support',
      recoverable: false,
    });
    expect(error.details).toMatchObject({ bookingId: ID, status: 'failed' });
    expect(state()).toMatchObject({ status: 'failed', polling: false, error });
    expect(state().current.failure.code).toBe('BOOKING_FAILED');
    expect(state().current.payment.due).toEqual(INR('0.00'));
    const failed = t.emitted('booking:failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].payload).toMatchObject({
      bookingId: ID,
      failure: { code: 'BOOKING_FAILED', suggestedAction: 'contact_support' },
    });
    expect(t.emitted('booking:statusChanged').map((e) => e.payload.status)).toEqual([
      'processing',
      'failed',
    ]);
    expect(t.emitted('booking:confirmed')).toEqual([]);
    expect(booking.failureInfo()).toMatchObject({
      code: 'BOOKING_FAILED',
      suggestedAction: 'contact_support',
      recoverable: false,
    });
  });

  it('resolves a partially ticketed booking', async () => {
    const { booking, t, types } = setup({ handlers: { scenarios: { ticketing: 'partial' } } });
    await booking.create(undefined, { consents: CONSENTS });
    const { value } = await drive(t, booking.waitForTicketing(undefined, { intervalMs: 500 }));
    expect(value.status).toBe('partially_ticketed');
    expect(value.tickets).toHaveLength(1);
    expect(types().slice(1)).toEqual([
      'booking:statusChanged',
      'booking:statusChanged',
      'booking:confirmed',
    ]);
  });

  it('polls again after a transient failure, and stops on a definite one', async () => {
    let hits = 0;
    const flaky = setup({
      extra: [
        msw.get(`${BASE}${ORDER}`, () => {
          hits += 1;
          return hits === 1 ? problem(503, 'SERVER_UNAVAILABLE') : undefined;
        }),
      ],
    });
    await flaky.booking.create(undefined, { consents: CONSENTS });
    const { value } = await drive(
      flaky.t,
      flaky.booking.waitForTicketing(undefined, { intervalMs: 500 })
    );
    expect(value.status).toBe('ticketed');
    expect(hits).toBe(3);

    const gone = setup();
    await gone.booking.create(undefined, { consents: CONSENTS });
    gone.db.collection('bookings').clear();
    const { error } = await drive(gone.t, gone.booking.waitForTicketing());
    expect(error).toBeInstanceOf(NotFoundError);
    expect(gone.state()).toMatchObject({ polling: false, error });
    expect(await pendingTimers()).toBe(0);
  });

  it('listens to the booking stream when the flag is on', async () => {
    const { booking, t, paths, state } = setup({ config: { features: { bookingStream: true } } });
    await booking.create(undefined, { consents: CONSENTS });
    const { value, elapsed } = await drive(t, booking.waitForTicketing());
    expect(value.status).toBe('ticketed');
    expect(elapsed).toBe(0);
    expect(paths().slice(1)).toEqual([`GET ${BOOKING}/stream`]);
    expect(t.emitted('booking:statusChanged').map((e) => e.payload.status)).toEqual([
      'processing',
      'ticketed',
    ]);
    expect(state()).toMatchObject({ status: 'ticketed', polling: false });
    expect(await pendingTimers()).toBe(0);
  });

  it('falls back to polling when the stream ends or fails', async () => {
    const ended = setup({
      config: { features: { bookingStream: true } },
      handlers: { ticketAfterPolls: 3 },
    });
    await ended.booking.create(undefined, { consents: CONSENTS });
    // the stream counts as three polls' worth of waiting on the mock: make it end early instead
    ended.bookings.get(ID).status = 'held';
    const waiting = ended.booking.waitForTicketing(undefined, { intervalMs: 500 });
    await settle(ended.t);
    expect(ended.paths().slice(1)).toEqual([`GET ${BOOKING}/stream`, `GET ${ORDER}`]);
    ended.bookings.get(ID).status = 'created';
    const { value } = await drive(ended.t, waiting);
    expect(value.status).toBe('ticketed');

    const broken = setup({
      config: { features: { bookingStream: true } },
      extra: [msw.get(`${BASE}${BOOKING}/stream`, () => problem(404, 'NOT_FOUND'))],
    });
    await broken.booking.create(undefined, { consents: CONSENTS });
    const outcome = await drive(
      broken.t,
      broken.booking.waitForTicketing(undefined, { intervalMs: 500 })
    );
    expect(outcome.value.status).toBe('ticketed');
    expect(broken.paths().slice(1)).toEqual([
      `GET ${BOOKING}/stream`,
      `GET ${ORDER}`,
      `GET ${ORDER}`,
    ]);
  });

  it('stops when the caller aborts, clears or destroys', async () => {
    const aborted = setup({ handlers: { scenarios: { ticketing: 'never' } } });
    await aborted.booking.create(undefined, { consents: CONSENTS });
    const controller = new AbortController();
    const first = fails(
      aborted.booking.waitForTicketing(undefined, {}, { signal: controller.signal })
    );
    await settle(aborted.t);
    controller.abort();
    const error = await first;
    expect(error).toBeInstanceOf(AbortError);
    expect(aborted.state()).toMatchObject({ polling: false, error: null });
    expect(await pendingTimers()).toBe(0);
    // an already aborted signal never starts
    const before = aborted.paths().length;
    expect(
      await fails(aborted.booking.waitForTicketing(undefined, {}, { signal: controller.signal }))
    ).toBeInstanceOf(AbortError);
    expect(aborted.paths()).toHaveLength(before);

    const cleared = setup({ handlers: { scenarios: { ticketing: 'never' } } });
    await cleared.booking.create(undefined, { consents: CONSENTS });
    const second = fails(cleared.booking.waitForTicketing());
    await settle(cleared.t);
    cleared.booking.clear();
    expect(await second).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(cleared.state()).toEqual(INITIAL);

    const destroyed = setup({ handlers: { scenarios: { ticketing: 'never' } } });
    await destroyed.booking.create(undefined, { consents: CONSENTS });
    const third = fails(destroyed.booking.waitForTicketing());
    await settle(destroyed.t);
    destroyed.booking.destroy();
    expect(await third).toMatchObject({ code: 'ABORTED', reason: 'destroyed' });
    expect(await pendingTimers()).toBe(0);
  });

  it('validates its arguments', async () => {
    const { booking, paths } = setup();
    expectIssue(await fails(booking.waitForTicketing()), 'bookingId', 'required');
    expectIssue(await fails(booking.waitForTicketing('x', { timeoutMs: 0 })), 'timeoutMs', 'type');
    expectIssue(
      await fails(booking.waitForTicketing('x', { intervalMs: '1s' })),
      'intervalMs',
      'type'
    );
    expectIssue(await fails(booking.waitForTicketing('x', 5)), 'options', 'type');
    expect(paths()).toEqual([]);
  });
});

// ── abandon ──────────────────────────────────────────────────────────────────────────────────────

describe('booking.abandon', () => {
  it('cancels an unpaid booking and forgets it', async () => {
    const { booking, t, paths, state, bookings } = setup();
    const created = await booking.create(undefined, { consents: CONSENTS });
    await t.store.persist.flush();
    expect(await booking.abandon()).toBeUndefined();
    expect(paths().slice(1)).toEqual([`DELETE ${ORDER}`]);
    expect(bookings.get(ID)).toMatchObject({ status: 'cancelled', deleted: true });
    expect(state()).toEqual(INITIAL);
    await t.store.persist.flush();
    expect(JSON.stringify(t.storage.get('state:booking') ?? null)).not.toContain('WF-Q8ZX4M');
    const events = t.emitted('booking:abandoned');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ bookingId: ID, booking: created });
    expect(await booking.resume()).toBeNull();
  });

  it('treats an order the backend no longer knows as abandoned', async () => {
    const { booking, state, types } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    await booking.abandon(ID);
    // a second call finds nothing to delete, and is fine with it
    await booking.abandon(ID);
    await booking.abandon('never-existed');
    expect(types('booking:abandoned')).toHaveLength(3);
    expect(state()).toEqual(INITIAL);
  });

  it('keeps the booking when it cannot be abandoned', async () => {
    const paid = setup();
    await paid.booking.create(undefined, { consents: CONSENTS });
    const ticketed = await paid.booking.finalize();
    expectIssue(await fails(paid.booking.abandon()), 'bookingId', 'not_abandonable');
    expect(paid.paths().some((p) => p.startsWith('DELETE'))).toBe(false);
    expect(paid.state().current).toBe(ticketed);

    const broken = setup({
      extra: [msw.delete(`${BASE}${ORDER}`, () => problem(503, 'SERVER_UNAVAILABLE'))],
    });
    const created = await broken.booking.create(undefined, { consents: CONSENTS });
    const error = await fails(broken.booking.abandon());
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    expect(broken.state()).toMatchObject({ current: created, lastId: ID });
    expect(broken.types('booking:abandoned')).toEqual([]);

    expectIssue(await fails(setup().booking.abandon()), 'bookingId', 'required');

    // once the customer has paid and tickets are awaited, the booking is not the customer's to drop
    const waiting = setup({ handlers: { scenarios: { ticketing: 'never' } } });
    await waiting.booking.create(undefined, { consents: CONSENTS });
    const wait = fails(waiting.booking.waitForTicketing());
    await settle(waiting.t);
    expect(waiting.booking.status()).toBe('processing');
    expectIssue(await fails(waiting.booking.abandon()), 'bookingId', 'not_abandonable');
    waiting.booking.destroy();
    await wait;
  });

  it('never deletes a booking whose payment was reported, whatever its status still reads', async () => {
    const waited = setup({ handlers: { scenarios: { ticketing: 'never' } } });
    const held = await waited.booking.hold(undefined, {
      holdOptionId: 'hold_free_24h',
      consents: CONSENTS,
    });
    // the wait has not read the order yet: the store still shows an unpaid hold
    const waiting = fails(waited.booking.waitForTicketing());
    expect(waited.booking.status()).toBe('on_hold');
    const refused = await fails(waited.booking.abandon());
    expectIssue(refused, 'bookingId', 'not_abandonable');
    expect(refused.issues[0].params).toEqual({ status: 'processing' });
    await settle(waited.t);
    expect(waited.paths().some((p) => p.startsWith('DELETE'))).toBe(false);
    expect(waited.bookings.get(HELD_ID).deleted).toBeUndefined();
    expect(waited.state()).toMatchObject({ polling: true, lastId: held.id });
    waited.booking.destroy();
    expect((await waiting).reason).toBe('destroyed');

    // the same once finalize was called, even when issuance itself failed
    const issued = setup();
    await issued.booking.create(undefined, { consents: CONSENTS });
    await fails(issued.booking.finalize(undefined, scenario('ticketing_failed')));
    expect(issued.booking.status()).toBe('pending_payment');
    expectIssue(await fails(issued.booking.abandon()), 'bookingId', 'not_abandonable');
    expect(issued.paths().some((p) => p.startsWith('DELETE'))).toBe(false);
    // clear() ends the flow; the order can then be dropped by id
    issued.booking.clear();
    await issued.booking.abandon(ID);
    expect(issued.bookings.get(ID).deleted).toBe(true);
  });

  it('stops the wait on a booking that became abandonable again', async () => {
    const { booking, t, state, bookings } = setup({
      handlers: { scenarios: { ticketing: 'never' } },
    });
    await booking.create(undefined, { consents: CONSENTS });
    const waiting = fails(booking.waitForTicketing(undefined, { intervalMs: 60000 }));
    await settle(t);
    // the backend gives up on the order while the wait sleeps: a fresh reading says so
    bookings.get(ID).status = 'expired';
    const expired = await booking.get(ID, { fresh: true });
    expect(expired.status).toBe('expired');
    expect(state().polling).toBe(true);
    await booking.abandon();
    expect(await waiting).toMatchObject({ code: 'ABORTED', reason: 'abandoned' });
    await settle(t);
    expect(state()).toEqual(INITIAL);
    expect(await pendingTimers()).toBe(0);
  });

  it('forgets only what belongs to the booking it abandons', async () => {
    /** Two bookings: the earlier one is looked at again, the later one is the last made. */
    const two = async () => {
      const run = setup();
      const first = await run.booking.create(undefined, { consents: CONSENTS });
      run.cart.state.itinerary = makeItinerary({ id: 'itn_2' });
      const second = await run.booking.create(undefined, { consents: CONSENTS });
      expect(second.id).not.toBe(first.id);
      const again = await run.booking.get(first.id);
      expect(run.state()).toMatchObject({ current: again, lastId: second.id });
      return { ...run, first, second, again };
    };

    // the last booking made is dropped by id: the one on screen stays, the resume hints go
    const other = await two();
    await other.booking.abandon(other.second.id);
    expect(other.state()).toEqual({
      ...INITIAL,
      current: other.again,
      status: 'pending_payment',
    });
    expect(other.types('booking:abandoned')).toHaveLength(1);
    expect(await other.booking.resume()).toBeNull();
    await other.t.store.persist.flush();
    expect(JSON.stringify(other.t.storage.get('state:booking') ?? null)).not.toContain(
      other.second.reference
    );

    // the one on screen is dropped: the last booking made can still be resumed
    const shown = await two();
    await shown.booking.abandon();
    expect(shown.state()).toEqual({
      ...INITIAL,
      lastReference: shown.second.reference,
      lastId: shown.second.id,
      lastMode: 'create',
    });
    expect((await shown.booking.resume()).id).toBe(shown.second.id);
  });
});

// ── retrieve ─────────────────────────────────────────────────────────────────────────────────────

describe('booking.retrieve', () => {
  it('finds a booking by reference and surname and keeps its scoped token', async () => {
    const { booking, t, log, paths, state, types } = setup();
    t.store.registerSlice('trips', { initial: { byId: {} } });
    const found = await booking.retrieve({ reference: ' q8zx4m ', lastName: 'Sharma' });
    expect(paths()).toEqual([
      `GET ${ORDERS}/by-reference?reference=Q8ZX4M&originSystemCode=GDS&lastName=Sharma`,
    ]);
    expect(found).toMatchObject({
      id: ID,
      reference: 'WF-Q8ZX4M',
      pnr: 'Q8ZX4M',
      status: 'ticketed',
      createdAt: '2027-10-18T09:12:00Z',
    });
    expect(found.tickets).toHaveLength(4);
    expect(found.availableActions).toEqual(expect.arrayContaining(['change', 'cancel']));
    expect(state()).toMatchObject({ current: found, status: 'ticketed', error: null });
    // a looked-up booking is not "the last booking made here"
    expect(state().lastId).toBeNull();
    expect(types()).toEqual([]);

    // the scoped token is kept on the session and sent with the requests for that booking
    expect(t.store.get('session.scopedTokens')).toEqual({ [ID]: 'bkt_1' });
    await booking.documents();
    await booking.get(ID, { fresh: true });
    expect(log[1].headers['x-booking-token']).toBe('bkt_1');
    expect(log[2].headers['x-booking-token']).toBe('bkt_1');
    await fails(booking.get('other'));
    expect(log[3].headers['x-booking-token']).toBeUndefined();

    // the trips slice learns about it
    const trip = t.store.get('trips.byId')[ID];
    expect(trip).toMatchObject({ id: ID, phase: 'upcoming', status: 'ticketed' });
    expect(trip.flightStatuses).toHaveLength(2);
  });

  it('finds a booking by its OTA reference and checks the e-mail', async () => {
    const { booking, log } = setup();
    const found = await booking.retrieve({
      reference: 'WF-Q8ZX4M',
      lastName: 'SHARMA',
      email: 'rohan.sharma@example.com',
    });
    expect(found.id).toBe(ID);
    expect(log[0].path).toContain('email=rohan.sharma%40example.com');
    const wrong = await fails(
      booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA', email: 'x@example.com' })
    );
    expect(wrong).toBeInstanceOf(NotFoundError);
  });

  it('works for an anonymous visitor: a guest session is opened first', async () => {
    const { booking, t, paths } = setup({
      guest: false,
      extra: [
        msw.post(`${BASE}/v1/sessions/guest`, () =>
          HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' })
        ),
      ],
    });
    const found = await booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA' });
    expect(found.status).toBe('ticketed');
    expect(paths()[0]).toBe('POST /v1/sessions/guest');
    expect(t.store.get('session.scopedTokens')).toEqual({ [ID]: 'bkt_1' });
    expect(t.store.get('session.status')).toBe('guest');
  });

  it('rejects with NotFoundError for a wrong name, an unknown or an empty lookup', async () => {
    const { booking, state, t } = setup();
    const wrong = await fails(booking.retrieve({ reference: 'Q8ZX4M', lastName: 'KAPOOR' }));
    expect(wrong).toBeInstanceOf(NotFoundError);
    expect(wrong.status).toBe(404);
    expect(state()).toEqual({ ...INITIAL, error: wrong });
    expect(
      await fails(booking.retrieve({ reference: 'ZZZ999', lastName: 'SHARMA' }))
    ).toBeInstanceOf(NotFoundError);
    // Amadeus answers an unknown locator with an empty list
    const empty = await fails(
      booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA' }, scenario('empty'))
    );
    expect(empty).toBeInstanceOf(NotFoundError);
    expect(empty.details).toEqual({ reference: 'Q8ZX4M' });
    expect(state().current).toBeNull();
    expect(t.store.get('session.scopedTokens')).toBeUndefined();
  });

  it('maps a rate limit to RateLimitError', async () => {
    const { booking, t, paths } = setup({
      handlers: { scenarios: { retrieve: 'rate_limited' } },
    });
    // the client waits (ten seconds at most) and asks once more before it gives up
    const { error, elapsed } = await drive(
      t,
      booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA' }),
      { stepMs: 1000, patient: false }
    );
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 60000 });
    expect(elapsed).toBe(10000);
    expect(paths()).toHaveLength(2);
  });

  it('validates the lookup before any call', async () => {
    const { booking, paths } = setup();
    expectIssue(await fails(booking.retrieve()), 'reference', 'required');
    const empty = await fails(booking.retrieve({}));
    expectIssue(empty, 'reference', 'required');
    expectIssue(empty, 'lastName', 'required');
    expectIssue(
      await fails(booking.retrieve({ reference: 'Q8 ZX/4M', lastName: 'SHARMA' })),
      'reference',
      'format'
    );
    expectIssue(
      await fails(booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA', email: 'nope' })),
      'email',
      'format'
    );
    expectIssue(await fails(booking.retrieve('Q8ZX4M')), 'params', 'type');
    expect(paths()).toEqual([]);
  });
});

// ── documents, resend, timeline ──────────────────────────────────────────────────────────────────

describe('booking.documents / download / resendConfirmation / timeline', () => {
  it('lists the documents of the current booking or of the one named', async () => {
    const { booking, paths } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    const before = await booking.documents();
    expect(paths()[1]).toBe(`GET ${BOOKING}/documents`);
    expect(before).toEqual([
      { type: 'eticket', label: 'E-ticket', available: false },
      { type: 'invoice', label: 'Tax invoice', available: false },
      { type: 'gst_invoice', label: 'GST invoice', available: false },
      { type: 'receipt', label: 'Payment receipt', available: false },
    ]);
    await booking.finalize();
    expect(await booking.documents(ID)).toEqual(documentsFixture);
    expectIssue(await fails(setup().booking.documents()), 'bookingId', 'required');
    expect(await fails(booking.documents('nope'))).toBeInstanceOf(NotFoundError);
  });

  it('drops entries that are not documents', async () => {
    const { booking } = setup({
      extra: [
        msw.get(`${BASE}/v1/bookings/b1/documents`, () =>
          HttpResponse.json({
            data: {
              documents: [
                { type: 'visa_letter', available: true, url: 'https://x.test/v.pdf' },
                { label: 'no type' },
                null,
              ],
            },
          })
        ),
      ],
    });
    expect(await booking.documents('b1')).toEqual([
      { type: 'visa_letter', label: 'visa_letter', available: true, url: 'https://x.test/v.pdf' },
    ]);
  });

  it('downloads a document as a Blob', async () => {
    const { booking, paths } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    const early = await fails(booking.download(undefined, 'eticket'));
    expect(early).toBeInstanceOf(ConflictError);
    await booking.finalize();
    const blob = await booking.download(ID, 'eticket');
    expect(paths().at(-1)).toBe(`GET ${BOOKING}/documents/eticket`);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe('application/pdf');
    expect(await blob.text()).toMatch(/^%PDF-1\.4/);
    expect(await fails(booking.download(ID, 'visa_letter'))).toBeInstanceOf(NotFoundError);
    const before = paths().length;
    expectIssue(await fails(booking.download(ID)), 'type', 'required');
    expectIssue(await fails(booking.download(ID, '../secrets')), 'type', 'format');
    expectIssue(
      await fails(setup().booking.download(undefined, 'eticket')),
      'bookingId',
      'required'
    );
    expect(paths()).toHaveLength(before);
  });

  it('sends the confirmation again', async () => {
    const { booking, t, log, paths } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    expect(await booking.resendConfirmation()).toBeUndefined();
    expect(paths()[1]).toBe(`POST ${BOOKING}/resend`);
    expect(log[1].body).toEqual({});
    await booking.resendConfirmation(ID, {
      email: ' priya@example.org ',
      phone: { countryCode: '91', number: '9811012345', type: 'mobile' },
      channel: 'whatsapp',
    });
    expect(log[2].body).toEqual({
      email: 'priya@example.org',
      phone: { countryCode: '91', number: '9811012345' },
      channel: 'whatsapp',
    });
    await booking.resendConfirmation(ID, { phone: '+91 98110 12345' });
    expect(log[3].body).toEqual({ phone: '+91 98110 12345' });
    // the backend accepts three, then asks to slow down
    const limited = await drive(t, booking.resendConfirmation(), {
      stepMs: 1000,
      patient: false,
    });
    expect(limited.error).toBeInstanceOf(RateLimitError);
    expect(limited.error.retryAfterMs).toBe(60000);
  });

  it('validates a resend request before any call', async () => {
    const { booking, paths } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    const error = await fails(
      booking.resendConfirmation(ID, { email: 'nope', phone: {}, channel: 'pigeon' })
    );
    expectIssue(error, 'email', 'format');
    expectIssue(error, 'phone', 'format');
    expectIssue(error, 'channel', 'enum');
    expectIssue(await fails(booking.resendConfirmation(ID, 'email')), 'options', 'type');
    expectIssue(await fails(setup().booking.resendConfirmation()), 'bookingId', 'required');
    expect(paths()).toHaveLength(1);
  });

  it('reads the timeline of a booking', async () => {
    const { booking, paths } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    expect(await booking.timeline()).toEqual([
      { at: '2027-10-18T09:12:00Z', type: 'created', detail: 'Booking created' },
    ]);
    expect(paths()[1]).toBe(`GET ${BOOKING}/timeline`);
    vi.setSystemTime(new Date(NOW + 3 * 60 * 1000));
    await booking.finalize();
    expect((await booking.timeline(ID)).map((e) => [e.at, e.type])).toEqual([
      ['2027-10-18T09:12:00Z', 'created'],
      ['2027-10-18T09:15:00Z', 'paid'],
      ['2027-10-18T09:15:00Z', 'ticketed'],
    ]);
    // a booking looked up by reference has the history of the fixture
    const lookup = setup();
    await lookup.booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA' });
    expect(await lookup.booking.timeline()).toEqual(timelineFixture);
    expectIssue(await fails(setup().booking.timeline()), 'bookingId', 'required');
  });

  it('drops timeline entries without a time or a type', async () => {
    const { booking } = setup({
      extra: [
        msw.get(`${BASE}/v1/bookings/b1/timeline`, () =>
          HttpResponse.json({
            data: [
              { at: '2027-10-18T09:12:00Z', type: 'created', detail: '' },
              { at: '2027-10-18T09:13:00Z' },
              { type: 'paid' },
              'x',
            ],
          })
        ),
      ],
    });
    expect(await booking.timeline('b1')).toEqual([{ at: '2027-10-18T09:12:00Z', type: 'created' }]);
  });
});

// ── calendar / share ─────────────────────────────────────────────────────────────────────────────

describe('booking.calendar', () => {
  /** Unfold an iCalendar text into its content lines. */
  const unfold = (ics) => ics.replace(/\r\n /g, '').split('\r\n');

  it('writes one VEVENT per segment, in floating local time when the zone is unknown', async () => {
    const { booking, paths } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    const requests = paths().length;
    const { ics, links } = booking.calendar();
    expect(paths()).toHaveLength(requests);
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    // content lines are folded at 75 octets
    for (const line of ics.split('\r\n')) {
      expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    }
    const lines = unfold(ics);
    expect(lines.slice(0, 5)).toEqual([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Wayfarer//Flights SDK//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
    ]);
    expect(lines.at(-2)).toBe('END:VCALENDAR');
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(2);
    expect(lines.filter((l) => l === 'END:VEVENT')).toHaveLength(2);
    expect(lines.filter((l) => l.startsWith('DTSTART'))).toEqual([
      'DTSTART:20271120T070000',
      'DTSTART:20271127T180000',
    ]);
    expect(lines.filter((l) => l.startsWith('DTEND'))).toEqual([
      'DTEND:20271120T091500',
      'DTEND:20271127T201000',
    ]);
    expect(lines.filter((l) => l.startsWith('DTSTAMP'))).toEqual([
      'DTSTAMP:20271018T091200Z',
      'DTSTAMP:20271018T091200Z',
    ]);
    expect(lines.filter((l) => l.startsWith('SUMMARY'))).toEqual([
      'SUMMARY:Flight AI 865 DEL → BOM',
      'SUMMARY:Flight AI 864 BOM → DEL',
    ]);
    expect(lines.filter((l) => l.startsWith('LOCATION'))).toEqual([
      'LOCATION:DEL\\, Terminal 3',
      'LOCATION:BOM\\, Terminal 2',
    ]);
    const uids = lines.filter((l) => l.startsWith('UID:'));
    expect(new Set(uids).size).toBe(2);
    for (const uid of uids) expect(uid).toMatch(/^UID:[A-Za-z0-9._-]+@wayfarer$/);
    const description = lines.find((l) => l.startsWith('DESCRIPTION:Booking'));
    expect(description).toBe(
      'DESCRIPTION:Booking reference: WF-Q8ZX4M\\nPNR: Q8ZX4M\\nAirline reference: AI H7K2PQ' +
        '\\nFlight: AI 865\\nFrom: DEL\\, Terminal 3\\nTo: BOM\\, Terminal 2\\nCabin: economy' +
        '\\nTravelers: 4'
    );
    // a check-in reminder the day before
    expect(lines.filter((l) => l === 'TRIGGER:-PT24H')).toHaveLength(2);
    expect(lines.filter((l) => l === 'BEGIN:VALARM')).toHaveLength(2);
    expect(lines).toContain('DESCRIPTION:Check in for flight AI 865');
    expect(lines.filter((l) => l === 'STATUS:CONFIRMED')).toHaveLength(2);

    // the links describe the first slice
    const google = new URL(links.google);
    expect(google.origin + google.pathname).toBe('https://calendar.google.com/calendar/render');
    expect(Object.fromEntries(google.searchParams)).toEqual({
      action: 'TEMPLATE',
      text: 'Flight DEL → BOM (AI 865)',
      dates: '20271120T070000/20271120T091500',
      details:
        'Booking reference: WF-Q8ZX4M\nPNR: Q8ZX4M\nAirline reference: AI H7K2PQ\nFlights: AI 865',
      location: 'DEL, Terminal 3',
    });
    const outlook = new URL(links.outlook);
    expect(outlook.hostname).toBe('outlook.live.com');
    expect(outlook.searchParams.get('startdt')).toBe('2027-11-20T07:00:00');
    expect(outlook.searchParams.get('enddt')).toBe('2027-11-20T09:15:00');
    expect(outlook.searchParams.get('subject')).toBe('Flight DEL → BOM (AI 865)');
    const yahoo = new URL(links.yahoo);
    expect(yahoo.hostname).toBe('calendar.yahoo.com');
    expect(yahoo.searchParams.get('st')).toBe('20271120T070000');
    expect(yahoo.searchParams.get('et')).toBe('20271120T091500');
  });

  it('writes instants once the airports are known', async () => {
    const { booking, t } = setup();
    const place = (code, name) => ({
      code,
      type: 'airport',
      name,
      city: name,
      cityCode: code,
      country: 'India',
      countryCode: 'IN',
      tz: 'Asia/Kolkata',
    });
    t.store.registerSlice('places', {
      initial: { byCode: { DEL: place('DEL', 'Delhi'), BOM: place('BOM', 'Mumbai') } },
    });
    const created = await booking.create(undefined, { consents: CONSENTS });
    const segment = created.itinerary.offers[0].slices[0].segments[0];
    expect(segment.departureAt).toBe('2027-11-20T07:00:00+05:30');
    const { ics, links } = booking.calendar(created);
    const lines = unfold(ics);
    // 07:00 in Delhi is 01:30 UTC
    expect(lines.filter((l) => l.startsWith('DTSTART'))).toEqual([
      'DTSTART:20271120T013000Z',
      'DTSTART:20271127T123000Z',
    ]);
    expect(lines.filter((l) => l.startsWith('DTEND'))).toEqual([
      'DTEND:20271120T034500Z',
      'DTEND:20271127T144000Z',
    ]);
    expect(lines).toContain('LOCATION:Delhi (DEL)\\, Terminal 3');
    expect(new URL(links.google).searchParams.get('dates')).toBe(
      '20271120T013000Z/20271120T034500Z'
    );
    expect(new URL(links.outlook).searchParams.get('startdt')).toBe('2027-11-20T01:30:00Z');
  });

  it('never mixes an instant with a local time in one event', () => {
    const { booking } = setup();
    const sample = fromFlightOrder(clone(ticketedFixture), {});
    const [out, back] = sample.itinerary.offers[0].slices;
    out.segments[0].departureAt = '2027-11-20T07:00:00+05:30';
    out.segments[0].origin = { ...out.segments[0].origin, tz: 'Asia/Kolkata' };
    back.segments[0].status = 'cancelled';
    const { ics, links } = booking.calendar(sample);
    const lines = unfold(ics);
    expect(lines).toContain('DTSTART:20271120T070000');
    expect(lines).toContain('DTEND:20271120T091500');
    expect(lines.filter((l) => l.startsWith('STATUS:'))).toEqual([
      'STATUS:CONFIRMED',
      'STATUS:CANCELLED',
    ]);
    // a floating time is read in the zone of the departure airport
    expect(new URL(links.google).searchParams.get('ctz')).toBe('Asia/Kolkata');
  });

  it('escapes text, and needs a booking', () => {
    const { booking } = setup();
    const sample = fromFlightOrder(clone(ticketedFixture), {});
    sample.reference = 'A;B,C\\D';
    sample.itinerary.offers[0].slices[0].segments[0].origin.name =
      'Indira Gandhi International, Delhi';
    const lines = unfold(booking.calendar(sample).ics);
    expect(lines.find((l) => l.startsWith('DESCRIPTION:Booking'))).toContain(
      'Booking reference: A\\;B\\,C\\\\D\\n'
    );
    expect(lines).toContain('LOCATION:Indira Gandhi International\\, Delhi (DEL)\\, Terminal 3');

    // a name can never start a content line of its own, whatever line break it smuggles in
    const hostile = fromFlightOrder(clone(ticketedFixture), {});
    hostile.reference = 'REF\rATTENDEE:mailto:x@evil.example\u2028END:VCALENDAR\u0007\u0000';
    hostile.itinerary.offers[0].slices[0].segments[0].origin.name = 'Delhi\r\nBEGIN:VALARM';
    const ics = booking.calendar(hostile).ics;
    // eslint-disable-next-line no-control-regex
    const control = /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/;
    for (const line of ics.split('\r\n')) expect(line).not.toMatch(control);
    const logical = unfold(ics);
    expect(logical.filter((l) => l.startsWith('ATTENDEE'))).toEqual([]);
    expect(logical.filter((l) => l === 'END:VCALENDAR')).toHaveLength(1);
    expect(logical.filter((l) => l === 'BEGIN:VALARM')).toHaveLength(
      logical.filter((l) => l === 'BEGIN:VEVENT').length
    );
    expect(logical.find((l) => l.startsWith('DESCRIPTION:Booking'))).toContain(
      'Booking reference: REF\\nATTENDEE:mailto:x@evil.example\\nEND:VCALENDAR\\n'
    );
    expectIssue(
      (() => {
        try {
          booking.calendar();
        } catch (e) {
          return e;
        }
        return undefined;
      })(),
      'booking',
      'required'
    );
    expect(() => booking.calendar('nope')).toThrow(ValidationError);
    // a booking without flights still yields a calendar, and no links
    const bare = booking.calendar({ id: 'b', reference: 'R', itinerary: { offers: [] } });
    expect(unfold(bare.ics).filter((l) => l === 'BEGIN:VEVENT')).toEqual([]);
    expect(bare.links).toEqual({ google: '', outlook: '', yahoo: '' });
  });
});

describe('booking.share', () => {
  it('builds a link and a one-line text without any call', async () => {
    const { booking, paths } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    const requests = paths().length;
    const shared = booking.share(undefined, { base: 'https://ota.example/trips?utm=x#top' });
    expect(shared.url).toBe('https://ota.example/trips?utm=x&booking=WF-Q8ZX4M#top');
    expect(shared.text).toMatch(/^DEL → BOM → DEL · .*2027.* · Booking reference WF-Q8ZX4M$/);
    // the link carries the reference only
    expect(shared.url + shared.text).not.toMatch(/SHARMA|rohan/i);
    // outside a browser the base is empty
    expect(booking.share().url).toBe('?booking=WF-Q8ZX4M');
    expect(paths()).toHaveLength(requests);
    const other = fromFlightOrder(clone(heldFixture), {});
    expect(booking.share(other, { base: 'https://ota.example/t' }).url).toBe(
      'https://ota.example/t?booking=K3PL7R'
    );
    expect(() => setup().booking.share()).toThrow(ValidationError);
  });
});

// ── failureInfo / clear / destroy ────────────────────────────────────────────────────────────────

describe('booking.failureInfo', () => {
  const stubPort = () => ({ isNull: false, intent: () => null, clear: vi.fn() });

  it('is null for a healthy booking, and points at payment when no payments port is installed', async () => {
    const withPort = setup({ payments: stubPort() });
    const created = await withPort.booking.create(undefined, { consents: CONSENTS });
    expect(withPort.booking.failureInfo()).toBeNull();
    expect(withPort.booking.failureInfo(created)).toBeNull();
    const ticketed = await withPort.booking.finalize();
    expect(withPort.booking.failureInfo(ticketed)).toBeNull();

    // the default test context runs on the null port: the flow stops at pending_payment
    const nullPort = setup();
    await nullPort.booking.create(undefined, { consents: CONSENTS });
    expect(nullPort.booking.failureInfo()).toEqual({
      code: 'UNSUPPORTED',
      message: expect.any(String),
      recoverable: true,
      suggestedAction: 'retry_payment',
    });
    await nullPort.booking.finalize();
    expect(nullPort.booking.failureInfo()).toBeNull();
  });

  it('normalises the failure a booking carries', () => {
    const { booking } = setup({ payments: stubPort() });
    const base = fromFlightOrder(clone(createdFixture), {});
    expect(
      booking.failureInfo({
        ...base,
        failure: { code: 'SOLD_OUT', message: 'Gone', recoverable: false, suggestedAction: 'x' },
      })
    ).toEqual({
      code: 'SOLD_OUT',
      message: 'Gone',
      recoverable: false,
      suggestedAction: 'search_again',
    });
    expect(booking.failureInfo({ ...base, failure: { suggestedAction: 'wait' } })).toEqual({
      code: 'BOOKING_FAILED',
      message: expect.any(String),
      recoverable: true,
      suggestedAction: 'wait',
    });
    expect(() => booking.failureInfo('nope')).toThrow(ValidationError);
  });

  it('reads the status when nothing else says why', () => {
    const { booking } = setup({ payments: stubPort() });
    const base = fromFlightOrder(clone(createdFixture), {});
    const zero = INR('0.00');
    const paid = { ...base.payment, paid: base.payment.total, due: zero };
    expect(booking.failureInfo({ ...base, status: 'failed' }).suggestedAction).toBe('search_again');
    expect(booking.failureInfo({ ...base, status: 'failed', payment: paid })).toMatchObject({
      code: 'BOOKING_FAILED',
      suggestedAction: 'contact_support',
      recoverable: false,
    });
    expect(booking.failureInfo({ ...base, status: 'expired' })).toMatchObject({
      code: 'BOOKING_EXPIRED',
      suggestedAction: 'search_again',
    });
    expect(booking.failureInfo({ ...base, status: 'on_hold' })).toBeNull();
    expect(booking.failureInfo({ ...base, status: 'cancelled' })).toBeNull();
  });

  it('counts a succeeded payment intent as money taken', async () => {
    const port = { ...stubPort(), intent: () => ({ bookingId: ID, status: 'succeeded' }) };
    const { booking } = setup({
      payments: port,
      handlers: { scenarios: { create: 'failed' } },
    });
    const base = fromFlightOrder(clone(createdFixture), {});
    expect(booking.failureInfo({ ...base, status: 'failed' }).suggestedAction).toBe(
      'contact_support'
    );
    // the last error of the flow is not applied to a booking from elsewhere
    await fails(booking.create(undefined, { consents: CONSENTS }));
    expect(booking.failureInfo().suggestedAction).toBe('retry_payment');
    expect(booking.failureInfo({ ...base, id: 'other', status: 'on_hold' })).toBeNull();
  });

  it('follows the code table for backend errors', async () => {
    const table = [
      ['price_changed', 'retry_payment'],
      ['sold_out', 'search_again'],
      ['withdrawn', 'search_again'],
      ['failed', 'retry_payment'],
      ['error', 'retry_payment'],
    ];
    for (const [name, action] of table) {
      const { booking } = setup({ payments: stubPort() });
      await fails(booking.create(undefined, { consents: CONSENTS }, scenario(name)));
      expect(booking.failureInfo().suggestedAction, name).toBe(action);
    }
    // a validation error is not a booking failure
    const { booking, state } = setup({ payments: stubPort() });
    await fails(booking.create(undefined, {}));
    expect(state().error).toBeNull();
    expect(booking.failureInfo()).toBeNull();
    // an explicit suggestion of the backend wins
    const explicit = setup({
      payments: stubPort(),
      extra: [
        msw.post(`${BASE}${ORDERS}`, () =>
          problem(422, 'BOOKING_FAILED', { suggestedAction: 'wait', recoverable: true })
        ),
      ],
    });
    await fails(explicit.booking.create(undefined, { consents: CONSENTS }));
    expect(explicit.booking.failureInfo()).toMatchObject({
      suggestedAction: 'wait',
      recoverable: true,
    });
  });
});

describe('booking.clear', () => {
  it('resets the slice, the persisted reference, the timers and the payment state', async () => {
    const port = { isNull: false, intent: () => null, clear: vi.fn() };
    const { booking, t, state, paths } = setup({ payments: port });
    await booking.hold(undefined, { holdOptionId: 'hold_paid_72h', consents: CONSENTS });
    await t.store.persist.flush();
    expect(JSON.stringify(t.storage.get('state:booking'))).toContain('WF-K3PL7R');
    const requests = paths().length;
    expect(booking.clear()).toBeUndefined();
    expect(state()).toEqual(INITIAL);
    expect(port.clear).toHaveBeenCalledTimes(1);
    await t.store.persist.flush();
    expect(JSON.stringify(t.storage.get('state:booking') ?? null)).not.toContain('WF-K3PL7R');
    expect(await pendingTimers()).toBe(0);
    expect(paths()).toHaveLength(requests);
    expect(await booking.resume()).toBeNull();
    // the hold options are asked for again afterwards
    await booking.hold(undefined, { holdOptionId: 'hold_paid_72h', consents: CONSENTS });
    expect(paths().filter((p) => p.endsWith('/hold-options'))).toHaveLength(2);
  });

  it('survives a payments port that throws', () => {
    const { booking, state } = setup({
      payments: {
        clear: () => {
          throw new Error('boom');
        },
      },
    });
    expect(() => booking.clear()).not.toThrow();
    expect(state()).toEqual(INITIAL);
  });
});

describe('booking.destroy', () => {
  it('leaves no timer, wait or listener behind', async () => {
    const { booking, t, state, types, paths } = setup({
      handlers: { scenarios: { ticketing: 'never' } },
    });
    const held = await booking.hold(undefined, {
      holdOptionId: 'hold_paid_72h',
      consents: CONSENTS,
    });
    expect(await pendingTimers()).toBe(3);
    const waiting = fails(booking.waitForTicketing());
    await settle(t);
    // tickets are awaited now: the hold timers gave way to the next poll and the wait deadline
    expect(booking.status()).toBe('processing');
    expect(await pendingTimers()).toBe(2);

    booking.destroy();
    expect((await waiting).reason).toBe('destroyed');
    expect(await pendingTimers()).toBe(0);
    expect(t.http.inflight()).toBe(0);
    booking.destroy(); // idempotent

    // nothing reacts any more: no event, no timer, no request
    const events = types().length;
    const requests = paths().length;
    t.store.set('booking', { current: { ...held, holdExpiresAt: '2027-10-19T09:12:00Z' } });
    expect(await pendingTimers()).toBe(0);
    await vi.advanceTimersByTimeAsync(100 * HOUR);
    expect(types()).toHaveLength(events);
    expect(paths()).toHaveLength(requests);
    // the slice is left to the store
    expect(state().lastId).toBe(HELD_ID);

    for (const call of [
      () => booking.create(undefined, { consents: CONSENTS }),
      () => booking.hold(undefined, { holdOptionId: 'hold_paid_72h', consents: CONSENTS }),
      () => booking.holdOptions(),
      () => booking.get(HELD_ID, { fresh: true }),
      () => booking.resume(),
      () => booking.finalize(),
      () => booking.waitForTicketing(),
      () => booking.abandon(),
      () => booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA' }),
      () => booking.documents(),
      () => booking.download(HELD_ID, 'eticket'),
      () => booking.resendConfirmation(),
      () => booking.timeline(),
    ]) {
      const error = await fails(call());
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(paths()).toHaveLength(requests);
    // the read helpers keep working
    expect(booking.current().id).toBe(HELD_ID);
    expect(booking.calendar().ics).toContain('BEGIN:VEVENT');

    t.destroy();
    expect(await pendingTimers()).toBe(0);
  });

  it('aborts a request in flight and applies nothing afterwards', async () => {
    const { booking, t, state, types } = setup({ real: true, handlers: { delayMs: 40 } });
    vi.useRealTimers();
    const pending = fails(booking.create(undefined, { consents: CONSENTS }));
    for (let i = 0; i < 300 && t.http.inflight('booking') < 1; i += 1) await pause(1);
    expect(t.http.inflight('booking')).toBe(1);
    booking.destroy();
    const error = await pending;
    expect(error).toBeInstanceOf(AbortError);
    expect(state()).toEqual(INITIAL);
    expect(types()).toEqual([]);
  });

  it('is destroyed with the context that owns it', async () => {
    const { booking, t } = setup();
    await booking.hold(undefined, { holdOptionId: 'hold_free_24h', consents: CONSENTS });
    t.destroy();
    booking.destroy();
    expect(await pendingTimers()).toBe(0);
    expect((await fails(booking.get(HELD_ID, { fresh: true }))).reason).toBe('destroyed');
  });
});

// ── overtaken, cleared and concurrent calls ──────────────────────────────────────────────────────

describe('booking — overtaken, cleared and concurrent calls', () => {
  const stubPort = () => ({ isNull: false, intent: () => null, clear: vi.fn() });

  /** Two bookings made here: `first` (the fixture order) and `second`, which is the current one. */
  async function twoBookings(run) {
    const first = await run.booking.create(undefined, { consents: CONSENTS });
    run.cart.state.itinerary = makeItinerary({ id: 'itn_2' });
    const second = await run.booking.create(undefined, { consents: CONSENTS });
    expect(first.id).toBe(ID);
    expect(second.id).not.toBe(ID);
    return { first, second };
  }

  it('makes only the booking the flow last turned to the current one', async () => {
    const held = holdBack();
    const run = setup({ extra: [held.on('get', ORDER)] });
    const { first, second } = await twoBookings(run);
    held.close();
    const early = run.booking.get(first.id, { fresh: true });
    await pause(5);
    const late = await run.booking.get(second.id, { fresh: true });
    expect(run.state().current).toBe(late);
    held.open();
    // the answer that was overtaken is still given to its caller, but the flow stays where it went
    const overtaken = await early;
    expect(overtaken.id).toBe(first.id);
    expect(run.state()).toMatchObject({ current: late, status: late.status, lastId: second.id });
    expect(run.types().filter((type) => type !== 'booking:created')).toEqual([]);

    // two calls for the same booking do not overtake each other
    const [one, two] = await Promise.all([
      run.booking.get(second.id, { fresh: true }),
      run.booking.get(second.id),
    ]);
    expect(two.id).toBe(second.id);
    expect(run.state().current).toBe(one);
  });

  it('keeps the token and the trip of a lookup that was overtaken', async () => {
    const held = holdBack();
    const run = setup({ extra: [held.on('get', `${ORDERS}/by-reference`)] });
    run.t.store.registerSlice('trips', { initial: { byId: {} } });
    const { second } = await twoBookings(run);
    held.close();
    const lookup = run.booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA' });
    await pause(5);
    const shown = await run.booking.get(second.id, { fresh: true });
    held.open();
    const found = await lookup;
    expect(found.id).toBe(ID);
    expect(run.state().current).toBe(shown);
    expect(run.t.store.get('session.scopedTokens')[ID]).toMatch(/^bkt_/);
    expect(run.t.store.get('trips.byId')[ID].id).toBe(ID);
  });

  it('applies nothing that was asked before clear()', async () => {
    // a reading
    const reading = holdBack();
    const read = setup({ extra: [reading.on('get', ORDER)] });
    await read.booking.create(undefined, { consents: CONSENTS });
    reading.close();
    const fresh = fails(read.booking.get(ID, { fresh: true }));
    const resumed = fails(read.booking.resume());
    await pause(5);
    read.booking.clear();
    reading.open();
    expect(await fresh).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(await resumed).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(read.state()).toEqual(INITIAL);

    // a lookup: not even its token is kept
    const looking = holdBack();
    const look = setup({ extra: [looking.on('get', `${ORDERS}/by-reference`)] });
    looking.close();
    const lookup = fails(look.booking.retrieve({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
    await pause(5);
    look.booking.clear();
    looking.open();
    expect(await lookup).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(look.state()).toEqual(INITIAL);
    expect(look.t.store.get('session.scopedTokens') ?? {}).toEqual({});

    // an order: it exists at the backend, the flow that asked for it is over
    const ordering = holdBack();
    const itinerary = makeItinerary();
    const order = setup({ itinerary, extra: [ordering.on('post', ORDERS)] });
    order.t.store.registerSlice('itinerary', { initial: { current: itinerary, status: 'active' } });
    ordering.close();
    const created = fails(order.booking.create(undefined, { consents: CONSENTS }));
    await pause(5);
    order.booking.clear();
    ordering.open();
    expect(await created).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(order.state()).toEqual(INITIAL);
    expect(order.types()).toEqual([]);
    expect(order.t.store.get('itinerary.status')).toBe('active');
    expect(order.bookings.size).toBe(1);
    await order.t.store.persist.flush();
    expect(JSON.stringify(order.t.storage.get('state:booking') ?? null)).not.toContain('WF-');
    // asking again is answered with that very order (same idempotency key), not a second one
    const again = await order.booking.create(undefined, { consents: CONSENTS });
    expect(again.id).toBe(ID);
    expect(order.bookings.size).toBe(1);
    expect(order.log[1].headers['idempotency-key']).toBe(order.log[0].headers['idempotency-key']);
    expect(order.state()).toMatchObject({ current: again, lastId: ID });

    // an issuance
    const issuing = holdBack();
    const issue = setup({ extra: [issuing.on('post', `${ORDER}/issuance`)] });
    await issue.booking.create(undefined, { consents: CONSENTS });
    issuing.close();
    const finalized = fails(issue.booking.finalize());
    await pause(5);
    issue.booking.clear();
    issuing.open();
    expect(await finalized).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(issue.state()).toEqual(INITIAL);
    expect(issue.types('booking:failed')).toEqual([]);
    expect(await pendingTimers()).toBe(0);
  });

  it('drops a poll answer that arrives after the wait was cleared, aborted or destroyed', async () => {
    const endings = {
      cleared: (run) => run.booking.clear(),
      aborted: (run, controller) => controller.abort(),
      destroyed: (run) => run.booking.destroy(),
    };
    for (const [reason, end] of Object.entries(endings)) {
      const controller = new AbortController();
      const held = holdBack();
      const run = setup({ extra: [held.on('get', ORDER)] });
      const created = await run.booking.create(undefined, { consents: CONSENTS });
      held.close();
      const waiting = fails(
        run.booking.waitForTicketing(undefined, { intervalMs: 500 }, { signal: controller.signal })
      );
      // the first poll is on its way when the wait ends
      await pause(5);
      expect(run.state().polling, reason).toBe(true);
      end(run, controller);
      expect(await waiting, reason).toMatchObject({ code: 'ABORTED', reason });
      held.open();
      await settle(run.t);
      await vi.advanceTimersByTimeAsync(5000);
      await settle(run.t);
      // no reading was applied, nothing was announced, nothing is left running
      const state = run.state();
      expect(state.polling, reason).toBe(false);
      expect(state.error, reason).toBeNull();
      if (reason === 'cleared') expect(state).toEqual(INITIAL);
      else expect(state, reason).toMatchObject({ current: created, status: 'pending_payment' });
      expect(run.types(), reason).toEqual(['booking:created']);
      expect(run.paths().filter((p) => p === `GET ${ORDER}`).length, reason).toBeLessThanOrEqual(1);
      expect(await pendingTimers(), reason).toBe(0);
    }
  });

  it('does not apply a reading of a booking that was abandoned meanwhile', async () => {
    const held = holdBack();
    // the backend had answered the read before the order was deleted; the answer arrives after
    const stale = () => HttpResponse.json(clone(createdFixture));
    const { booking, state, types } = setup({ extra: [held.on('get', ORDER, stale)] });
    await booking.create(undefined, { consents: CONSENTS });
    held.close();
    const reading = fails(booking.get(ID, { fresh: true }));
    await pause(5);
    await booking.abandon();
    expect(state()).toEqual(INITIAL);
    held.open();
    expect(await reading).toMatchObject({ code: 'ABORTED', reason: 'abandoned' });
    expect(state()).toEqual(INITIAL);
    expect(types()).toEqual(['booking:created', 'booking:abandoned']);
    // a reading asked for after the abandon is a new one (the backend no longer knows the order)
    expect(await fails(booking.get(ID))).toBeInstanceOf(NotFoundError);
  });

  it('never lets a wait take booking.current back, and still announces its outcome', async () => {
    const run = setup({ payments: stubPort() });
    const { first, second } = await twoBookings(run);
    const waiting = run.booking.waitForTicketing(first.id, { intervalMs: 500 });
    await settle(run.t);
    // asked for explicitly, the booking that is waited for is the current one
    expect(run.state()).toMatchObject({ status: 'processing', polling: true });
    expect(run.state().current.id).toBe(first.id);

    // the customer looks at another booking while the tickets are awaited
    const shown = await run.booking.get(second.id, { fresh: true });
    expect(run.state().current).toBe(shown);
    const before = run.t.emitted('booking:*').length;
    await advance(run.t, 500);
    const ticketed = await waiting;
    expect(ticketed).toMatchObject({ id: first.id, status: 'ticketed' });
    // the outcome is announced (and tracked), the other booking stays on screen
    expect(run.state()).toMatchObject({ current: shown, status: shown.status, polling: false });
    const events = run.t.emitted('booking:*').slice(before);
    expect(events.map((e) => e.type)).toEqual([
      'booking:statusChanged',
      'booking:confirmed',
      'booking:ticketed',
    ]);
    for (const event of events) expect(event.payload.bookingId).toBe(first.id);
    expect(events[0].payload).toMatchObject({ status: 'ticketed', previous: 'processing' });
    expect(run.t.emitted('telemetry:track').map((e) => e.payload.event)).toContain('purchase');
    expect(run.booking.failureInfo()).toBeNull();
    expect(await pendingTimers()).toBe(0);

    // a wait that fails for a booking the flow has left does not blame the one on screen
    const stuck = setup({
      payments: stubPort(),
      handlers: { scenarios: { ticketing: 'never' } },
    });
    const pair = await twoBookings(stuck);
    const timingOut = fails(
      stuck.booking.waitForTicketing(pair.first.id, { intervalMs: 500, timeoutMs: 2000 })
    );
    await settle(stuck.t);
    const other = await stuck.booking.get(pair.second.id, { fresh: true });
    const { value: timeout } = await drive(stuck.t, timingOut);
    expect(timeout).toBeInstanceOf(TimeoutError);
    expect(timeout.details).toEqual({ bookingId: pair.first.id, status: 'processing' });
    expect(stuck.state()).toMatchObject({ current: other, error: null, polling: false });
    expect(stuck.booking.failureInfo()).toBeNull();
  });

  it('lets an issuance that was overtaken finish without taking the screen', async () => {
    const held = holdBack();
    const run = setup({ extra: [held.on('post', `${ORDER}/issuance`)] });
    const { first, second } = await twoBookings(run);
    held.close();
    const finalizing = run.booking.finalize(first.id);
    await pause(5);
    const shown = await run.booking.get(second.id, { fresh: true });
    held.open();
    const ticketed = await finalizing;
    expect(ticketed).toMatchObject({ id: first.id, status: 'ticketed' });
    expect(run.state()).toMatchObject({ current: shown, polling: false, error: null });
    expect(run.types().slice(2)).toEqual([
      'booking:statusChanged',
      'booking:confirmed',
      'booking:ticketed',
    ]);
    expect(run.t.emitted('booking:ticketed')[0].payload.bookingId).toBe(first.id);
  });

  it('leaves a booking loaded meanwhile alone when the last one made is gone', async () => {
    const run = setup();
    const { first, second } = await twoBookings(run);
    const shown = await run.booking.get(first.id);
    run.bookings.delete(second.id);
    expect(await run.booking.resume()).toBeNull();
    expect(run.state()).toEqual({ ...INITIAL, current: shown, status: 'pending_payment' });
    expect(await run.booking.resume()).toBeNull();
    expect(run.paths().filter((p) => p.startsWith('GET'))).toHaveLength(2);
  });

  it('drops the flow when the customer signs out', async () => {
    const run = setup({ handlers: { scenarios: { ticketing: 'never' } } });
    const held = await run.booking.hold(undefined, {
      holdOptionId: 'hold_paid_72h',
      consents: CONSENTS,
    });
    await run.t.store.persist.flush();
    expect(JSON.stringify(run.t.storage.get('state:booking'))).toContain(held.reference);

    // a guest who signs in (or claims the account) keeps the booking, and so does an expired session
    run.t.authenticateAs();
    run.t.events.emit('auth:expired', { reason: 'refresh_failed' });
    expect(run.state()).toMatchObject({ current: held, lastId: HELD_ID });
    expect(await pendingTimers()).toBe(3);

    const waiting = fails(run.booking.waitForTicketing());
    await settle(run.t);
    run.t.auth.clearTokens();
    expect(run.t.emitted('auth:logout')).toHaveLength(1);
    expect(await waiting).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(run.state()).toEqual(INITIAL);
    expect(run.booking.current()).toBeNull();
    await run.t.store.persist.flush();
    expect(JSON.stringify(run.t.storage.get('state:booking') ?? null)).not.toContain(
      held.reference
    );
    expect(await pendingTimers()).toBe(0);
    expect(await run.booking.resume()).toBeNull();
    await vi.advanceTimersByTimeAsync(80 * HOUR);
    expect(run.types().filter(isHoldEvent)).toEqual([]);
  });

  it('drops the flow when another account arrives, not when the same one returns', async () => {
    const run = setup({ authenticated: true });
    const created = await run.booking.create(undefined, { consents: CONSENTS });
    // the session expired and the same customer signed in again
    run.t.events.emit('auth:expired', { reason: 'refresh_failed' });
    run.t.authenticateAs();
    expect(run.state().current).toBe(created);
    // someone else signs in on this device
    run.t.authenticateAs({ ...TEST_USER, id: 'u_other', email: 'other@example.com' });
    expect(run.state()).toEqual(INITIAL);

    // a sign-out while an order is on its way: the order is not applied for whoever comes next
    const ordering = holdBack();
    const late = setup({ authenticated: true, extra: [ordering.on('post', ORDERS)] });
    ordering.close();
    const pending = fails(late.booking.create(undefined, { consents: CONSENTS }));
    await pause(5);
    late.t.auth.clearTokens();
    ordering.open();
    expect(await pending).toMatchObject({ code: 'ABORTED', reason: 'cleared' });
    expect(late.state()).toEqual(INITIAL);
    expect(late.types()).toEqual([]);

    // a destroyed module no longer listens
    const gone = setup({ authenticated: true });
    await gone.booking.create(undefined, { consents: CONSENTS });
    const listeners = gone.t.events.listenerCount('auth:logout');
    gone.booking.destroy();
    expect(gone.t.events.listenerCount('auth:logout')).toBe(listeners - 1);
    gone.t.auth.clearTokens();
    expect(gone.state().lastId).toBe(ID);
  });

  it('never holds a failed lookup, or the failure of another booking, against a booking', async () => {
    const run = setup({ payments: stubPort() });
    await run.booking.create(undefined, { consents: CONSENTS });
    const ticketed = await run.booking.finalize();
    expect(run.booking.failureInfo()).toBeNull();

    // a lookup that finds nothing says nothing about the booking on screen
    const missing = await fails(run.booking.retrieve({ reference: 'NOPE12', lastName: 'Nobody' }));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(run.state()).toMatchObject({ current: ticketed, error: missing });
    expect(run.booking.failureInfo()).toBeNull();
    expect(run.booking.failureInfo(ticketed)).toBeNull();
    const { error: limited } = await drive(
      run.t,
      run.booking.retrieve({ reference: 'NOPE12', lastName: 'Nobody' }, scenario('rate_limited')),
      { stepMs: 1000, patient: false }
    );
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(run.state().error).toBe(limited);
    expect(run.booking.failureInfo()).toBeNull();

    // a new attempt that fails is the failure of the flow, not of the booking made before
    run.cart.state.itinerary = makeItinerary({ id: 'itn_2' });
    await fails(run.booking.create(undefined, { consents: CONSENTS }, scenario('sold_out')));
    expect(run.booking.failureInfo()).toMatchObject({ suggestedAction: 'search_again' });
    expect(run.booking.failureInfo(ticketed)).toBeNull();

    // a refused issuance belongs to its booking, whoever asks
    const refused = setup({ payments: stubPort() });
    const created = await refused.booking.create(undefined, { consents: CONSENTS });
    await fails(refused.booking.finalize(undefined, scenario('ticketing_failed')));
    const expected = { code: 'BOOKING_FAILED', suggestedAction: 'contact_support' };
    expect(refused.booking.failureInfo()).toMatchObject(expected);
    expect(refused.booking.failureInfo(created)).toMatchObject(expected);
    expect(refused.booking.failureInfo({ ...created, id: 'other' })).toBeNull();
    // state written from elsewhere (no record of whose error it is) reads as the current booking's
    refused.t.store.set('booking', { error: new BookingError('late', { stage: 'ticketing' }) });
    expect(refused.booking.failureInfo()).toMatchObject({ suggestedAction: 'contact_support' });
    expect(refused.booking.failureInfo({ ...created, id: 'other' })).toBeNull();
  });

  it('waits out Retry-After when the backend rate-limits the polling', async () => {
    let hits = 0;
    const { booking, t, paths } = setup({
      extra: [
        msw.get(`${BASE}${ORDER}`, () => {
          hits += 1;
          if (hits > 2) return undefined;
          return HttpResponse.json(
            { type: 'about:blank', title: 'Too many requests', status: 429, code: 'RATE_LIMITED' },
            {
              status: 429,
              headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '30' },
            }
          );
        }),
      ],
    });
    await booking.create(undefined, { consents: CONSENTS });
    const waiting = booking.waitForTicketing(undefined, { intervalMs: 500 });
    const quiet = { patient: false };
    // the client itself asks once more after ten seconds, then hands the 429 to the wait
    await settle(t, quiet);
    expect(hits).toBe(1);
    await vi.advanceTimersByTimeAsync(10000);
    await settle(t, quiet);
    expect(hits).toBe(2);
    // the wait does not go back to its usual pace: it honours the thirty seconds it was told
    await vi.advanceTimersByTimeAsync(29000);
    await settle(t, quiet);
    expect(hits).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    await settle(t);
    expect(hits).toBe(3);
    const { value } = await drive(t, waiting);
    expect(value.status).toBe('ticketed');
    expect(paths().filter((p) => p === `GET ${ORDER}`)).toHaveLength(4);
  });

  it('ends the wait with an SdkError when a reading cannot be applied', async () => {
    const { booking, t, state } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    t.store.use((change, next) => {
      if (change.action === 'booking/poll') throw new TypeError('host middleware broke');
      next();
    });
    const { error, elapsed } = await drive(t, booking.waitForTicketing());
    expect(elapsed).toBe(0);
    expect(error.code).toBe('UNKNOWN_ERROR');
    expect(error.cause).toBeInstanceOf(TypeError);
    expect(state()).toMatchObject({ polling: false, error });
    expect(await pendingTimers()).toBe(0);
  });

  it('applies nothing after destroy, whatever tag the request carried', async () => {
    const held = holdBack();
    const { booking, state, types } = setup({
      extra: [held.on('get', ORDER), held.on('get', `${BOOKING}/documents`)],
    });
    const created = await booking.create(undefined, { consents: CONSENTS });
    held.close();
    // a caller's own tag keeps the request out of reach of the module's abort
    const reading = fails(booking.get(ID, { fresh: true }, { tag: 'host' }));
    const listing = fails(booking.documents(ID, { tag: 'host' }));
    await pause(5);
    booking.destroy();
    held.open();
    expect(await reading).toMatchObject({ code: 'ABORTED', reason: 'destroyed' });
    expect(await listing).toMatchObject({ code: 'ABORTED', reason: 'destroyed' });
    expect(state().current).toBe(created);
    expect(types()).toEqual(['booking:created']);
  });

  it('does nothing on clear() once destroyed', async () => {
    const port = stubPort();
    const { booking, state } = setup({ payments: port });
    await booking.create(undefined, { consents: CONSENTS });
    booking.destroy();
    booking.clear();
    expect(port.clear).not.toHaveBeenCalled();
    expect(state().lastId).toBe(ID);
  });

  it('says so when the hold timers run on an approximate deadline', async () => {
    const { booking, t } = setup();
    const held = await booking.hold(undefined, {
      holdOptionId: 'hold_free_24h',
      consents: CONSENTS,
    });
    await vi.advanceTimersByTimeAsync(23 * HOUR);
    const exact = t.emitted('booking:holdExpiring')[0].payload;
    expect(exact).toMatchObject({ bookingId: HELD_ID, holdExpiresAt: held.holdExpiresAt });
    expect('localTimeOnly' in exact).toBe(false);

    // office time, zone unknown: read as UTC and flagged
    const local = '2027-10-21T00:00:00.000';
    t.store.set('booking', {
      current: { ...held, holdExpiresAt: local, localTimeOnly: true },
      status: 'on_hold',
    });
    await vi.advanceTimersByTimeAsync(72 * HOUR);
    const flagged = t
      .emitted('booking:*')
      .filter((e) => isHoldEvent(e.type) && e.payload.holdExpiresAt === local);
    expect(flagged.map((e) => e.type)).toEqual([
      'booking:holdExpiring',
      'booking:holdExpiring',
      'booking:holdExpired',
    ]);
    for (const event of flagged) expect(event.payload.localTimeOnly).toBe(true);
  });
});

// ── facade contract ──────────────────────────────────────────────────────────────────────────────

describe('booking — what the facade may state', () => {
  const answer = (envelope) => msw.get(`${BASE}${ORDERS}/b1`, () => HttpResponse.json(envelope));

  it('keeps office times local when no zone is known', async () => {
    const { booking } = setup({ extra: [answer(clone(createdFixture))] });
    const loaded = await booking.get('b1');
    expect(loaded).toMatchObject({
      reference: 'Q8ZX4M',
      status: 'on_hold',
      createdAt: '2027-10-18T14:42:00.000',
      holdExpiresAt: '2027-10-19T00:00:00.000',
      localTimeOnly: true,
    });
    expect(loaded.availableActions).toEqual([]);
  });

  it('reads the office zone from the bootstrap limits', async () => {
    const { booking, t } = setup({ extra: [answer(clone(heldFixture))] });
    t.store.set('bootstrap', (s) => ({ ...s, limits: { ...s.limits, officeTz: 'Asia/Kolkata' } }));
    const loaded = await booking.get('b1');
    expect(loaded.holdExpiresAt).toBe('2027-10-21T00:00:00.000+05:30');
    expect(loaded.createdAt).toBe('2027-10-18T15:05:00.000+05:30');
    expect(loaded.localTimeOnly).toBeUndefined();
    // the hold timers run on that instant: 18:30 UTC on the 20th
    expect(await pendingTimers()).toBe(3);
    await vi.advanceTimersByTimeAsync(Date.parse('2027-10-20T18:30:00Z') - NOW);
    expect(t.emitted('booking:holdExpired')).toHaveLength(1);
  });

  it('lets the facade state the status, the figures and its own products', async () => {
    const envelope = {
      ...clone(createdFixture),
      meta: {
        status: 'PROCESSING',
        reference: 'OTA-777',
        createdAt: '2027-10-18T09:12:30Z',
        holdExpiresAt: '2027-10-18T21:12:30Z',
        voidUntil: '2027-10-19T09:12:30Z',
        payment: { total: INR('33000.00'), paid: INR('1000.00'), due: INR('32000.00') },
        availableActions: ['pay_now', 7],
        protections: [{ id: 'p1', type: 'cfar' }],
        failure: { code: 'X', message: 'm', recoverable: true, suggestedAction: 'wait' },
        metadata: { channel: 'web' },
      },
    };
    const { booking } = setup({ extra: [answer(envelope)] });
    const loaded = await booking.get('b1');
    expect(loaded).toMatchObject({
      reference: 'OTA-777',
      status: 'processing',
      createdAt: '2027-10-18T09:12:30Z',
      holdExpiresAt: '2027-10-18T21:12:30Z',
      voidUntil: '2027-10-19T09:12:30Z',
      availableActions: ['pay_now'],
      protections: [{ id: 'p1', type: 'cfar' }],
      failure: { code: 'X', suggestedAction: 'wait' },
    });
    expect(loaded.localTimeOnly).toBeUndefined();
    expect(loaded.itinerary.createdAt).toBe('2027-10-18T09:12:30Z');
    expect(loaded.payment).toMatchObject({
      total: INR('33000.00'),
      paid: INR('1000.00'),
      due: INR('32000.00'),
      dueBy: '2027-10-18T21:12:30Z',
    });
    expect(loaded.metadata.channel).toBe('web');
    expect(booking.failureInfo()).toMatchObject({ code: 'X', suggestedAction: 'wait' });
  });

  it('takes a total the adapter cannot add up from the facade', async () => {
    const envelope = {
      ...clone(ticketedFixture),
      meta: { total: { amount: 400, currency: 'usd' } },
    };
    const { booking } = setup({ extra: [answer(envelope)] });
    const loaded = await booking.get('b1');
    expect(loaded.payment).toMatchObject({
      total: { amount: '400', currency: 'USD' },
      paid: { amount: '400', currency: 'USD' },
      due: { amount: '0.00', currency: 'USD' },
    });
  });

  it('rejects an answer without an order', async () => {
    const empty = setup({ extra: [answer({ data: null })] });
    expect(await fails(empty.booking.get('b1'))).toBeInstanceOf(NotFoundError);
    const none = setup({
      extra: [msw.post(`${BASE}${ORDERS}`, () => HttpResponse.json({ data: {} }, { status: 201 }))],
    });
    const error = await fails(none.booking.create(undefined, { consents: CONSENTS }));
    expect(error).toBeInstanceOf(BookingError);
    expect(error.stage).toBe('create');
    expect(none.state().current).toBeNull();
  });
});

// ── edge cases ───────────────────────────────────────────────────────────────────────────────────

describe('booking — edge cases', () => {
  const stubPort = () => ({ isNull: false, intent: () => null, clear: vi.fn() });

  it('announces the outcome of a booking that was never loaded here', async () => {
    const maker = setup();
    await maker.booking.create(undefined, { consents: CONSENTS });
    await maker.booking.get(ID, { fresh: true });

    // another client waits for the same booking: its first reading is already the ticketed order
    const reader = setup({ handlers: { db: maker.db } });
    const { value, elapsed } = await drive(reader.t, reader.booking.waitForTicketing(ID));
    expect(value.status).toBe('ticketed');
    expect(elapsed).toBe(0);
    const events = reader.t.emitted('booking:*');
    expect(events.map((e) => e.type)).toEqual([
      'booking:statusChanged',
      'booking:confirmed',
      'booking:ticketed',
    ]);
    expect(events[0].payload).toMatchObject({ status: 'ticketed', previous: 'processing' });
    expect(reader.t.emitted('telemetry:track').map((e) => e.payload.event)).toContain('purchase');
  });

  it('finalizes a booking by id without loading it first', async () => {
    const maker = setup();
    await maker.booking.create(undefined, { consents: CONSENTS });
    const other = setup({ handlers: { db: maker.db } });
    const result = await other.booking.finalize(ID);
    expect(result.status).toBe('ticketed');
    expect(other.state()).toMatchObject({ current: result, status: 'ticketed', lastId: null });
    expect(other.types()).toEqual([
      'booking:statusChanged',
      'booking:confirmed',
      'booking:ticketed',
    ]);
  });

  it('stops waiting on a locked PNR when destroyed or aborted', async () => {
    const locked = { scenarios: { issuance: 'locked_always' }, ticketAfterPolls: 0 };
    const first = setup({ handlers: locked });
    await first.booking.create(undefined, { consents: CONSENTS });
    const pending = fails(first.booking.finalize());
    await settle(first.t);
    // the module sits out its first pause before it asks again
    expect(await pendingTimers()).toBe(1);
    first.booking.destroy();
    expect(await pending).toMatchObject({ code: 'ABORTED', reason: 'destroyed' });
    expect(await pendingTimers()).toBe(0);

    const second = setup({ handlers: locked });
    await second.booking.create(undefined, { consents: CONSENTS });
    const controller = new AbortController();
    const aborted = fails(second.booking.finalize(undefined, { signal: controller.signal }));
    await settle(second.t);
    controller.abort();
    expect(await aborted).toBeInstanceOf(AbortError);
    expect(await pendingTimers()).toBe(0);
    const requests = second.paths().length;
    await advance(second.t, 5000);
    expect(second.paths()).toHaveLength(requests);
    // a signal that is already aborted never reaches the backend
    expect(
      await fails(second.booking.finalize(undefined, { signal: controller.signal }))
    ).toBeInstanceOf(AbortError);
    expect(second.paths()).toHaveLength(requests);
  });

  it('keeps hold timers right for deadlines further away than one timer can reach', async () => {
    const DAY = 24 * HOUR;
    const farAway = { ...holdOptionsFixture[2], id: 'hold_40d', holdUntil: '2027-11-27T09:12:00Z' };
    const { booking, t, types } = setup({
      itinerary: makeItinerary({ expiresAt: '2028-01-01T00:00:00Z' }),
      handlers: { holdOptions: [farAway] },
    });
    const held = await booking.hold(undefined, { holdOptionId: 'hold_40d', consents: CONSENTS });
    expect(held.holdExpiresAt).toBe('2027-11-27T09:12:00Z');
    expect(await pendingTimers()).toBe(3);
    await vi.advanceTimersByTimeAsync(39 * DAY - 1);
    expect(types().filter(isHoldEvent)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.emitted('booking:holdExpiring').map((e) => e.payload.remainingMs)).toEqual([DAY]);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(types().filter(isHoldEvent)).toEqual([
      'booking:holdExpiring',
      'booking:holdExpiring',
      'booking:holdExpired',
    ]);
    expect(await pendingTimers()).toBe(0);
  });

  it('arms nothing for a hold whose deadline has passed', async () => {
    const { booking, t, types } = setup();
    const held = await booking.hold(undefined, {
      holdOptionId: 'hold_free_24h',
      consents: CONSENTS,
    });
    t.store.set('booking', { current: { ...held, holdExpiresAt: '2027-10-18T09:00:00Z' } });
    expect(await pendingTimers()).toBe(0);
    t.store.set('booking', { current: { ...held, holdExpiresAt: 'soon' } });
    expect(await pendingTimers()).toBe(0);
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    expect(types().filter(isHoldEvent)).toEqual([]);
  });

  it('refuses a hold option that lapsed since it was offered', async () => {
    const { booking, paths } = setup({
      itinerary: makeItinerary({ expiresAt: '2028-01-01T00:00:00Z' }),
    });
    await booking.holdOptions('itn_1');
    vi.setSystemTime(new Date(NOW + 25 * HOUR));
    expectIssue(
      await fails(booking.hold('itn_1', { holdOptionId: 'hold_free_24h', consents: CONSENTS })),
      'holdOptionId',
      'expired'
    );
    expect(paths()).toEqual(['GET /v1/itineraries/itn_1/hold-options']);
  });

  it('rejects malformed optional consents', async () => {
    const { booking, paths } = setup();
    expectIssue(
      await fails(booking.create(undefined, { consents: { ...CONSENTS, privacy: 7 } })),
      'consents.privacy',
      'type'
    );
    expect(paths()).toEqual([]);
  });

  it('hands the ancillary catalogue of the cart to the order builder', async () => {
    const mine = setup();
    mine.t.store.registerSlice('ancillaries', {
      initial: {
        context: { type: 'itinerary', id: 'itn_1' },
        catalog: { services: [], seatMapsAvailable: [] },
      },
    });
    expect((await mine.booking.create(undefined, { consents: CONSENTS })).id).toBe(ID);
    const foreign = setup();
    foreign.t.store.registerSlice('ancillaries', {
      initial: { context: { type: 'booking', id: 'bkg_9' }, catalog: { services: 'nope' } },
    });
    expect((await foreign.booking.create(undefined, { consents: CONSENTS })).id).toBe(ID);
  });

  it('carries the host data of the cart to the booking', async () => {
    const itinerary = makeItinerary({ metadata: { affiliate: 'aff-7', campaign: 'summer' } });
    const { booking, log } = setup({ itinerary });
    const created = await booking.create(undefined, {
      consents: CONSENTS,
      metadata: { campaign: 'diwali' },
    });
    expect(log[0].body.meta.metadata).toEqual({ affiliate: 'aff-7', campaign: 'diwali' });
    expect(log[0].body.data.remarks.general.map((r) => r.text)).toEqual(
      expect.arrayContaining(['META AFFILIATE aff-7', 'META CAMPAIGN diwali'])
    );
    expect(created.metadata).toMatchObject({ affiliate: 'aff-7', campaign: 'diwali' });
    // without any host data nothing is sent
    const plain = setup();
    await plain.booking.create(undefined, { consents: CONSENTS });
    expect(plain.log[0].body.meta.metadata).toBeUndefined();
  });

  it('marks only the cart it booked as booked', async () => {
    const { booking, t } = setup();
    const other = { current: { id: 'itn_other', status: 'active' }, status: 'active' };
    t.store.registerSlice('itinerary', { initial: other });
    await booking.create(undefined, { consents: CONSENTS });
    expect(t.store.getState().itinerary).toEqual(other);
  });

  it('shares the current page when it runs in a browser', async () => {
    const { booking } = setup();
    await booking.create(undefined, { consents: CONSENTS });
    vi.stubGlobal('location', { href: 'https://ota.example/confirm?step=3#summary' });
    try {
      expect(booking.share().url).toBe('https://ota.example/confirm?booking=WF-Q8ZX4M');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps office stamps apart from the instants the facade states', async () => {
    const envelope = {
      ...clone(heldFixture),
      meta: {
        createdAt: '2027-10-18T09:35:00Z',
        payment: { dueBy: '2027-10-20T12:00:00Z' },
      },
    };
    const { booking } = setup({
      extra: [msw.get(`${BASE}${ORDERS}/b1`, () => HttpResponse.json(envelope))],
    });
    const loaded = await booking.get('b1');
    expect(loaded).toMatchObject({
      createdAt: '2027-10-18T09:35:00Z',
      holdExpiresAt: '2027-10-21T00:00:00.000',
      // the hold deadline is still office time without a zone
      localTimeOnly: true,
    });
    expect(loaded.payment.dueBy).toBe('2027-10-20T12:00:00Z');
  });

  it('suggests the next step for failures outside the code table', async () => {
    // nothing was paid: whatever went wrong, the customer may simply try again
    const offline = setup({
      payments: stubPort(),
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    const network = await fails(offline.booking.create(undefined, { consents: CONSENTS }));
    expect(network.code).toBe('NETWORK_ERROR');
    expect(offline.state().error).toBe(network);
    expect(offline.booking.failureInfo()).toMatchObject({
      code: 'NETWORK_ERROR',
      suggestedAction: 'retry_payment',
      recoverable: true,
    });
    for (const [status, code] of [
      [418, 'TEAPOT'],
      [409, 'CONFLICT'],
      [503, 'SERVER_UNAVAILABLE'],
    ]) {
      const run = setup({
        payments: stubPort(),
        extra: [msw.post(`${BASE}${ORDERS}`, () => problem(status, code))],
      });
      await fails(run.booking.create(undefined, { consents: CONSENTS }));
      expect(run.booking.failureInfo().suggestedAction, code).toBe('retry_payment');
    }
    // an authorisation problem is not a booking failure
    const denied = setup({
      payments: stubPort(),
      extra: [msw.post(`${BASE}${ORDERS}`, () => problem(403, 'FORBIDDEN'))],
    });
    expect(await fails(denied.booking.create(undefined, { consents: CONSENTS }))).toBeInstanceOf(
      AuthError
    );
    expect(denied.booking.failureInfo()).toBeNull();

    // once the customer has paid, the same failures read differently
    for (const [status, code, action] of [
      [422, 'BOOKING_FAILED', 'contact_support'],
      [418, 'TEAPOT', 'contact_support'],
      [503, 'SERVER_UNAVAILABLE', 'wait'],
    ]) {
      const run = setup({
        payments: stubPort(),
        extra: [msw.post(`${BASE}${ORDER}/issuance`, () => problem(status, code))],
      });
      await run.booking.create(undefined, { consents: CONSENTS });
      await fails(run.booking.finalize());
      expect(run.booking.failureInfo().suggestedAction, code).toBe(action);
    }
  });
});
