// Tests for src/mock/handlers/trips.js: every route of the in-memory post-booking backend answers
// with the shapes of src/types.js ({ data, meta? } envelopes on success, RFC 9457 problem documents
// on failure), trips / quotes / refunds / disruptions / requests are stateful and shared through
// options.db (the bookings of the booking routes are listed and cancelled there), and the documented
// error scenarios can be selected. Requests go through the MSW server of test/setup.js with plain
// fetch (no SDK code in between).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/trips.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { add, subtract } from '../../src/utils/money.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

/** The ticketed and held Amadeus order fixtures (two of the upcoming trips carry their ids). */
const TICKETED = fixture('amadeus/order-ticketed.json');
const HELD = fixture('amadeus/order-held.json');
const TKT = TICKETED.data.id;
const HLD = HELD.data.id;
const enc = encodeURIComponent;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** A wall-clock timestamp without UTC offset (airport-local, C-1). */
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const AMOUNT = /^-?\d+\.\d{2}$/;
const PHASES = ['upcoming', 'past', 'cancelled'];
const STATUSES = [
  'draft',
  'pending_payment',
  'on_hold',
  'processing',
  'confirmed',
  'ticketed',
  'partially_ticketed',
  'failed',
  'cancelled',
  'refunded',
  'expired',
];
const FLIGHT_STATUSES = [
  'scheduled',
  'on_time',
  'delayed',
  'departed',
  'landed',
  'cancelled',
  'diverted',
];

/**
 * A fresh backend on the MSW server, with a clock the test can move.
 * @param {object} [options] createHandlers options (`at` = the initial clock)
 */
function backend(options = {}) {
  const { at = NOW, ...rest } = options;
  const clock = { t: at };
  const db = rest.db || createMockDb({ now: () => clock.t });
  server.use(...createHandlers({ db, now: () => clock.t, ...rest }));
  return { db, clock };
}

/**
 * One request against the mock backend.
 * @param {string} method @param {string} path
 * @param {{ body?: unknown, headers?: Record<string, string>, auth?: boolean|'guest'|'booking', base?: string }} [options]
 */
async function call(method, path, options = {}) {
  const { body, headers = {}, auth = true, base = BASE } = options;
  const credentials =
    auth === true
      ? { Authorization: 'Bearer acc_test' }
      : auth === 'guest'
        ? { 'X-Guest-Token': 'gt_test' }
        : auth === 'booking'
          ? { 'X-Booking-Token': 'bt_test' }
          : {};
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...credentials,
      ...(body !== undefined && !(body instanceof FormData)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...headers,
    },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

const get = (path, options) => call('GET', path, options);
const post = (path, body = {}, options = {}) => call('POST', path, { ...options, body });

// ── shape checks (src/types.js) ──────────────────────────────────────────────────────────────────

function expectMoney(m) {
  expect(m.amount).toMatch(AMOUNT);
  expect(m.currency).toMatch(/^[A-Z]{3}$/);
}

function expectTrip(trip) {
  expect(typeof trip.id).toBe('string');
  expect(typeof trip.reference).toBe('string');
  expect(trip.type).toBe('flight');
  expect(STATUSES).toContain(trip.status);
  expect(PHASES).toContain(trip.phase);
  expect(Array.isArray(trip.airlineLocators)).toBe(true);
  expect(Array.isArray(trip.tickets)).toBe(true);
  expect(Array.isArray(trip.travelers)).toBe(true);
  expect(trip.travelers.length).toBeGreaterThan(0);
  expect(Array.isArray(trip.documents)).toBe(true);
  expect(Array.isArray(trip.availableActions)).toBe(true);
  expect(Array.isArray(trip.protections)).toBe(true);
  expect(typeof trip.contact).toBe('object');
  for (const key of ['total', 'paid', 'due']) expectMoney(trip.payment[key]);
  expect(Array.isArray(trip.itinerary.offers)).toBe(true);
  for (const offer of trip.itinerary.offers) {
    expect(offer.slices.length).toBeGreaterThan(0);
    for (const slice of offer.slices) {
      expect(typeof slice.id).toBe('string');
      expect(slice.origin.code).toMatch(/^[A-Z]{3}$/);
      expect(slice.destination.code).toMatch(/^[A-Z]{3}$/);
      for (const segment of slice.segments) {
        expect(typeof segment.id).toBe('string');
        expect(typeof segment.flightNumber).toBe('string');
        expect(segment.departureAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      }
    }
  }
  expect(Array.isArray(trip.flightStatuses)).toBe(true);
  // the list stays light: no wire payloads
  expect(JSON.stringify(trip)).not.toContain('"raw"');
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  expect(res.json).toMatchObject({ status, code });
  expect(res.json.type).toBe(
    `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`
  );
  expect(typeof res.json.title).toBe('string');
  expect(typeof res.json.detail).toBe('string');
  expect(typeof res.json.requestId).toBe('string');
  expect(res.headers.get('x-request-id')).toBe(res.json.requestId);
}

function expectRefund(refund, bookingId) {
  expect(typeof refund.id).toBe('string');
  expect(refund.bookingId).toBe(bookingId);
  expectMoney(refund.amount);
  expect(typeof refund.method).toBe('string');
  expect(['requested', 'processing', 'completed', 'failed']).toContain(refund.status);
  expect(refund.updatedAt).toMatch(ISO);
  if (refund.eta !== undefined) expect(refund.eta).toMatch(ISO);
}

// ── routes ───────────────────────────────────────────────────────────────────────────────────────

describe('mock/handlers/trips — routes', () => {
  it('registers every backend-defined trips route exactly once, and none of the order routes', () => {
    const endpoints = createEndpoints();
    const table = endpoints.all();
    const owned = Object.keys(table).filter(
      (key) => key.startsWith('trips.') && !table[key].path.startsWith('/v1/booking/flight-orders')
    );
    const expected = new Set(
      owned.map(
        (key) => `${table[key].method} ${BASE}${table[key].path.replace(/\{(\w+)\}/g, ':$1')}`
      )
    );
    const registered = handlers.map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(registered).size).toBe(registered.length);
    expect(new Set(registered)).toEqual(expected);
    expect(registered.some((route) => route.includes('/v1/booking/flight-orders'))).toBe(false);
  });

  it('leaves GET /v1/bookings/{id}/refunds to the payments handlers on request', () => {
    const route = `GET ${BASE}/v1/bookings/:id/refunds`;
    const routes = (list) => list.map((h) => `${h.info.method} ${h.info.path}`);
    expect(routes(createHandlers())).toContain(route);
    expect(routes(createHandlers({ refundsRoute: false }))).not.toContain(route);
    expect(createHandlers({ refundsRoute: false })).toHaveLength(handlers.length - 1);
  });

  it('honours baseUrl and endpoint overrides', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://mock.example.com/',
        endpoints: { 'trips.list': '/api/my-trips', 'trips.rate': '/api/trips/{id}/stars' },
        now: () => NOW,
      })
    );
    const listed = await get('/api/my-trips', { base: 'https://mock.example.com' });
    expect(listed.status).toBe(200);
    expect(listed.json.data.items).toHaveLength(3);
    const rated = await post(
      '/api/trips/bkg_past_1/stars',
      { score: 5 },
      { base: 'https://mock.example.com' }
    );
    expect(rated.status).toBe(204);
  });

  it('requires credentials: an account for the list, any session for a booking', async () => {
    backend();
    expectProblem(await get('/v1/me/trips', { auth: false }), 401, 'UNAUTHENTICATED');
    expectProblem(await get('/v1/me/trips', { auth: 'guest' }), 401, 'UNAUTHENTICATED');
    expectProblem(
      await get(`/v1/bookings/${enc(TKT)}/check-in`, { auth: false }),
      401,
      'UNAUTHENTICATED'
    );
    expect((await get(`/v1/bookings/${enc(TKT)}/check-in`, { auth: 'guest' })).status).toBe(200);
    expect((await get(`/v1/bookings/${enc(TKT)}/check-in`, { auth: 'booking' })).status).toBe(200);
    // flight status by flight is public data
    const flight = await get('/v1/flights/status?carrier=AI&flightNumber=865&date=2027-11-20', {
      auth: false,
    });
    expect(flight.status).toBe(200);

    server.use(...createHandlers({ requireAuth: false, now: () => NOW }));
    expect((await get('/v1/me/trips', { auth: false })).status).toBe(200);
  });

  it('answers the generic failure scenarios on any route', async () => {
    backend();
    const failed = await get('/v1/me/trips', { headers: { 'X-Mock-Scenario': 'error' } });
    expectProblem(failed, 500, 'INTERNAL_ERROR');
    const limited = await get('/v1/me/trips', { headers: { 'X-Mock-Scenario': 'rate_limited' } });
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('1');
    expectProblem(await get('/v1/bookings/bkg_missing/check-in'), 404, 'NOT_FOUND');
  });
});

// ── listing ──────────────────────────────────────────────────────────────────────────────────────

describe('mock/handlers/trips — GET /v1/me/trips', () => {
  it('lists three upcoming, two past and one cancelled trip built from the fixtures', async () => {
    backend();
    const upcoming = await get('/v1/me/trips');
    expect(upcoming.status).toBe(200);
    expect(upcoming.json.data).toMatchObject({ hasMore: false, total: 3 });
    expect(upcoming.json.data.cursor).toBeUndefined();
    // soonest first; the two fixture orders leave at the same time and keep their seed order
    expect(upcoming.json.data.items.map((t) => t.id)).toEqual([TKT, HLD, 'bkg_disrupted']);
    for (const trip of upcoming.json.data.items) {
      expectTrip(trip);
      expect(trip.phase).toBe('upcoming');
      expect(typeof trip.nextSegment.id).toBe('string');
    }
    const [ticketed, held, disrupted] = upcoming.json.data.items;
    expect(ticketed).toMatchObject({ status: 'ticketed', pnr: 'Q8ZX4M', reference: 'WF8K2Q4M' });
    expect(ticketed.payment.paid).toEqual(ticketed.payment.total);
    expect(ticketed.availableActions).toEqual(expect.arrayContaining(['change', 'cancel']));
    expect(held.status).toBe('on_hold');
    expect(held.availableActions).toContain('pay_now');
    expect(held.payment.paid.amount).toBe('0.00');
    expect(disrupted.disruptions).toHaveLength(1);
    expect(disrupted.itinerary.offers[0].slices[0].departureAt.slice(0, 10)).toBe('2028-01-22');

    const past = await get('/v1/me/trips?phase=past');
    expect(past.json.data.total).toBe(2);
    // most recent first
    expect(past.json.data.items.map((t) => t.id)).toEqual(['bkg_past_1', 'bkg_past_2']);
    for (const trip of past.json.data.items) {
      expectTrip(trip);
      expect(trip.phase).toBe('past');
      expect(trip.nextSegment).toBeUndefined();
      expect(trip.availableActions).toContain('rebook');
      expect(trip.flightStatuses.every((s) => s.status === 'landed')).toBe(true);
    }

    const cancelled = await get('/v1/me/trips?phase=cancelled');
    expect(cancelled.json.data.items.map((t) => t.id)).toEqual(['bkg_cancelled_1']);
    expectTrip(cancelled.json.data.items[0]);
    expect(cancelled.json.data.items[0]).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(cancelled.json.data.items[0].payment.due.amount).toBe('0.00');

    const all = await get('/v1/me/trips?phase=all');
    expect(all.json.data.total).toBe(6);
    // one order across the phases: what comes next, then what is over, then what was cancelled
    expect(all.json.data.items.map((t) => t.id)).toEqual([
      TKT,
      HLD,
      'bkg_disrupted',
      'bkg_past_1',
      'bkg_past_2',
      'bkg_cancelled_1',
    ]);
  });

  it('pages with cursors', async () => {
    backend();
    const first = await get('/v1/me/trips?phase=all&limit=4');
    expect(first.json.data).toMatchObject({ hasMore: true, total: 6, cursor: 'cur_4' });
    expect(first.json.data.items).toHaveLength(4);
    const second = await get(`/v1/me/trips?phase=all&limit=4&cursor=${first.json.data.cursor}`);
    expect(second.json.data).toMatchObject({ hasMore: false, total: 6 });
    expect(second.json.data.cursor).toBeUndefined();
    expect(second.json.data.items).toHaveLength(2);
    const ids = [...first.json.data.items, ...second.json.data.items].map((t) => t.id);
    expect(new Set(ids).size).toBe(6);

    const one = await get('/v1/me/trips?limit=1');
    expect(one.json.data).toMatchObject({ hasMore: true, total: 3, cursor: 'cur_1' });
    const two = await get('/v1/me/trips?limit=1&cursor=cur_1');
    expect(two.json.data.items[0].id).not.toBe(one.json.data.items[0].id);
  });

  it('rejects a bad phase, limit or cursor', async () => {
    backend();
    for (const query of ['phase=someday', 'limit=0', 'limit=500', 'limit=abc', 'cursor=nope']) {
      const res = await get(`/v1/me/trips?${query}`);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.parameter).toBe(query.split('=')[0]);
    }
  });

  it('filters holds and price locks', async () => {
    const db = createMockDb({ now: () => NOW });
    db.collection('bookings').set('lock_1', {
      type: 'price_lock',
      order: { ...structuredClone(TICKETED.data), id: 'lock_1' },
      dictionaries: TICKETED.dictionaries,
    });
    backend({ db });
    const noHolds = await get('/v1/me/trips?includeHolds=false');
    expect(noHolds.json.data.items.map((t) => t.id)).toEqual([TKT, 'bkg_disrupted']);
    const plain = await get('/v1/me/trips');
    expect(plain.json.data.items.map((t) => t.id)).not.toContain('lock_1');
    const withLocks = await get('/v1/me/trips?includeLocks=true');
    expect(withLocks.json.data.items.map((t) => t.id)).toContain('lock_1');
  });

  it('lists the bookings of the booking routes that share the db, whatever shape they keep', async () => {
    const db = createMockDb({ now: () => NOW });
    const bookings = db.collection('bookings');
    // a bare wire order
    bookings.set('ord_bare', { ...structuredClone(TICKETED.data), id: 'ord_bare' });
    // a record around the order, with facade fields
    bookings.set('ord_wrapped', {
      id: 'ord_wrapped',
      status: 'on_hold',
      reference: 'WFWRAP01',
      availableActions: ['pay_now', 'support'],
      order: { ...structuredClone(HELD.data), id: 'ord_wrapped' },
      dictionaries: HELD.dictionaries,
    });
    // a cancelled record and something that is no booking at all
    bookings.set('ord_dead', {
      status: 'cancelled',
      data: { ...structuredClone(TICKETED.data), id: 'ord_dead' },
    });
    bookings.set('junk', { hello: 'world' });
    backend({ db, seed: false });

    const upcoming = await get('/v1/me/trips');
    expect(upcoming.json.data.items.map((t) => t.id).sort()).toEqual(['ord_bare', 'ord_wrapped']);
    for (const trip of upcoming.json.data.items) expectTrip(trip);
    const wrapped = upcoming.json.data.items.find((t) => t.id === 'ord_wrapped');
    expect(wrapped).toMatchObject({
      status: 'on_hold',
      reference: 'WFWRAP01',
      availableActions: ['pay_now', 'support'],
    });
    const bare = upcoming.json.data.items.find((t) => t.id === 'ord_bare');
    expect(bare.status).toBe('ticketed');
    // facade policy fills the actions a record does not state
    expect(bare.availableActions).toEqual(expect.arrayContaining(['change', 'cancel', 'invoice']));
    const cancelled = await get('/v1/me/trips?phase=cancelled');
    expect(cancelled.json.data.items.map((t) => t.id)).toEqual(['ord_dead']);
    expect(cancelled.json.data.items[0].availableActions).toEqual(['rebook', 'support']);
    // without the seed there is nothing else
    expect((await get('/v1/me/trips?phase=past')).json.data.items).toEqual([]);
  });
});

// ── changes ──────────────────────────────────────────────────────────────────────────────────────

describe('mock/handlers/trips — changes', () => {
  it('answers the change options of a booking', async () => {
    backend();
    const res = await get(`/v1/bookings/${enc(TKT)}/change-options`);
    expect(res.status).toBe(200);
    const options = res.json.data;
    expect(options.changeable).toBe(true);
    expect(options.slices.map((s) => s.sliceId)).toEqual([`${TKT}:1:0`, `${TKT}:1:1`]);
    for (const slice of options.slices) {
      expect(slice.changeable).toBe(true);
      expect(slice.penalty).toEqual({ amount: '3000.00', currency: 'INR' });
      // airport-local, like the departure it is counted back from: never an invented UTC instant
      expect(slice.deadline).toMatch(LOCAL);
    }
    expect(options.slices.map((s) => s.deadline)).toEqual([
      '2027-11-20T05:00:00',
      '2027-11-27T16:00:00',
    ]);
    expect(options.passengers).toEqual(
      ['1', '2', '3', '4'].map((passengerId) => ({ passengerId, changeable: true }))
    );
    expect(options.notes.length).toBeGreaterThan(0);

    for (const id of ['bkg_past_1', 'bkg_cancelled_1', 'bkg_restricted']) {
      const closed = (await get(`/v1/bookings/${id}/change-options`)).json.data;
      expect(closed.changeable).toBe(false);
      expect(closed.slices.every((s) => s.changeable === false && s.penalty === undefined)).toBe(
        true
      );
    }
    server.use(...createHandlers({ changeable: false, now: () => NOW }));
    expect((await get(`/v1/bookings/${enc(TKT)}/change-options`)).json.data.changeable).toBe(false);
  });

  it('quotes a change and confirms it once paid', async () => {
    const { db } = backend();
    const quoted = await post(`/v1/bookings/${enc(TKT)}/changes/quote`, { offerId: 'srch_1:7' });
    expect(quoted.status).toBe(201);
    const quote = quoted.json.data;
    expect(quote).toMatchObject({
      id: 'chq_1',
      bookingId: TKT,
      fareDifference: { amount: '2500.00', currency: 'INR' },
      penalty: { amount: '3000.00', currency: 'INR' },
      total: { amount: '5500.00', currency: 'INR' },
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expect(quote.refundDue).toBeUndefined();
    expect(quote.kind).toBeUndefined();
    // the replacement offer: the booked flights a day later, under the id asked for
    expect(quote.newOffer.id).toBe('srch_1:7');
    expect(quote.newOffer.slices[0].departureAt).toBe('2027-11-21T07:00:00');
    expect(quote.newOffer.slices[0].segments[0].departureAt).toBe('2027-11-21T07:00:00');

    const unpaid = await post(`/v1/bookings/${enc(TKT)}/changes/chq_1/confirm`);
    expectProblem(unpaid, 402, 'PAYMENT_REQUIRED');
    expect(unpaid.json.amount).toEqual({ amount: '5500.00', currency: 'INR' });

    const confirmed = await post(`/v1/bookings/${enc(TKT)}/changes/chq_1/confirm`, {
      paymentIntentId: 'pi_1',
    });
    expect(confirmed.status).toBe(200);
    const { booking, refund } = confirmed.json.data;
    expect(refund).toBeUndefined();
    expectTrip(booking);
    expect(booking.id).toBe(TKT);
    expect(booking.itinerary.offers[0].slices[0].id).toBe(`${TKT}:1:0`);
    expect(booking.itinerary.offers[0].slices[0].departureAt).toBe('2027-11-21T07:00:00');
    expect(booking.itinerary.offers[0].slices[1].departureAt).toBe('2027-11-28T18:00:00');
    expect(booking.payment.total).toEqual(add(TOTAL, { amount: '5500.00', currency: 'INR' }));
    // stateful: the list shows the new flights; a replay answers the same result
    const listed = (await get('/v1/me/trips')).json.data.items.find((t) => t.id === TKT);
    expect(listed.itinerary.offers[0].slices[0].departureAt).toBe('2027-11-21T07:00:00');
    const replay = await post(`/v1/bookings/${enc(TKT)}/changes/chq_1/confirm`);
    expect(replay.json.data).toEqual(confirmed.json.data);
    expect(db.collection('trips.quotes').get('chq_1').status).toBe('confirmed');
  });

  it('prices a cheaper flight as a refund and an even exchange as free', async () => {
    backend();
    const cheaper = (
      await post(`/v1/bookings/${enc(TKT)}/changes/quote`, { offerId: 'srch_1:cheaper' })
    ).json.data;
    expect(cheaper).toMatchObject({
      fareDifference: { amount: '-4500.00' },
      penalty: { amount: '3000.00' },
      total: { amount: '-1500.00' },
      refundDue: { amount: '1500.00', currency: 'INR' },
    });
    const confirmed = await post(`/v1/bookings/${enc(TKT)}/changes/${cheaper.id}/confirm`);
    expect(confirmed.status).toBe(200);
    expectRefund(confirmed.json.data.refund, TKT);
    expect(confirmed.json.data.refund).toMatchObject({
      amount: { amount: '1500.00', currency: 'INR' },
      method: 'original',
      status: 'processing',
    });
    const refunds = (await get(`/v1/bookings/${enc(TKT)}/refunds`)).json.data;
    expect(refunds.map((r) => r.id)).toEqual([confirmed.json.data.refund.id]);

    const even = (await post(`/v1/bookings/${enc(TKT)}/changes/quote`, { offerId: 'srch_1:even' }))
      .json.data;
    expect(even.total.amount).toBe('0.00');
    expect((await post(`/v1/bookings/${enc(TKT)}/changes/${even.id}/confirm`)).status).toBe(200);
  });

  it('takes the replacement offer from the search and offers routes of a shared db', async () => {
    const db = createMockDb({ now: () => NOW });
    const search = fixture('amadeus/search-oneway-out.json');
    db.collection('search.sessions').set('srch_9', {
      id: 'srch_9',
      envelope: { data: search.data, meta: {}, dictionaries: search.dictionaries },
    });
    db.collection('offers.flightOffers').set('known:offer', search.data[1]);
    backend({ db });
    const wire = search.data[0];
    const fromSearch = (
      await post(`/v1/bookings/${enc(TKT)}/changes/quote`, { offerId: `srch_9:${wire.id}` })
    ).json.data.newOffer;
    expect(fromSearch.id).toBe(`srch_9:${wire.id}`);
    expect(fromSearch.price.total.amount).toBe(Number(wire.price.grandTotal).toFixed(2));
    expect(fromSearch.slices[0].segments[0].departureAt).toBe(
      wire.itineraries[0].segments[0].departure.at
    );
    const fromOffers = (
      await post(`/v1/bookings/${enc(TKT)}/changes/quote`, { offerId: 'known:offer' })
    ).json.data.newOffer;
    expect(fromOffers.slices[0].segments[0].flightNumber).toContain(
      search.data[1].itineraries[0].segments[0].number
    );
  });

  it('selects the change error scenarios', async () => {
    const { clock } = backend();
    const path = `/v1/bookings/${enc(TKT)}/changes/quote`;
    const missing = await post(path, {});
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(missing.json.errors[0].source.pointer).toBe('/offerId');
    const gone = await post(path, { offerId: 'srch_1:expired' });
    expectProblem(gone, 410, 'OFFER_EXPIRED');
    expect(gone.json.offerId).toBe('srch_1:expired');
    const sold = await post(path, { offerId: 'srch_1:soldout' });
    expectProblem(sold, 410, 'SOLD_OUT');
    expect(sold.json.reason).toBe('sold_out');

    for (const [id, reason] of [
      ['bkg_restricted', 'not_allowed'],
      ['bkg_past_1', 'flown'],
      ['bkg_cancelled_1', 'already_cancelled'],
      [HLD, 'not_allowed'],
    ]) {
      const refused = await post(`/v1/bookings/${enc(id)}/changes/quote`, { offerId: 'x:1' });
      expectProblem(refused, 409, 'CHANGE_NOT_ALLOWED');
      expect(refused.json).toMatchObject({ action: 'change', reason, bookingId: id });
    }

    const quote = (await post(path, { offerId: 'srch_1:7' })).json.data;
    expectProblem(await post(`/v1/bookings/${enc(TKT)}/changes/chq_404/confirm`), 404, 'NOT_FOUND');
    // a quote of another booking is not found either
    expectProblem(
      await post(`/v1/bookings/bkg_disrupted/changes/${quote.id}/confirm`),
      404,
      'NOT_FOUND'
    );
    const forced = await post(
      `/v1/bookings/${enc(TKT)}/changes/${quote.id}/confirm`,
      { paymentIntentId: 'pi_1' },
      { headers: { 'X-Mock-Scenario': 'quote_expired' } }
    );
    expectProblem(forced, 410, 'OFFER_EXPIRED');
    clock.t = NOW + 15 * MINUTE;
    const late = await post(`/v1/bookings/${enc(TKT)}/changes/${quote.id}/confirm`, {
      paymentIntentId: 'pi_1',
    });
    expectProblem(late, 410, 'OFFER_EXPIRED');
    expect(late.json).toMatchObject({ quoteId: quote.id, bookingId: TKT, offerId: 'srch_1:7' });

    server.use(...createHandlers({ changeable: false, now: () => NOW }));
    expectProblem(await post(path, { offerId: 'srch_1:7' }), 409, 'CHANGE_NOT_ALLOWED');
  });
});

/** What the ticketed fixture booking cost. */
const TOTAL = { amount: '32017.54', currency: 'INR' };

// ── cancellation and refunds ─────────────────────────────────────────────────────────────────────

describe('mock/handlers/trips — cancellation and refunds', () => {
  it('quotes and confirms the cancellation of a whole booking', async () => {
    const { db, clock } = backend();
    const quoted = await post(`/v1/bookings/${enc(TKT)}/cancellations/quote`, { reason: 'plans' });
    expect(quoted.status).toBe(201);
    const quote = quoted.json.data;
    expect(quote).toMatchObject({
      id: 'cnq_1',
      bookingId: TKT,
      scope: {},
      penalty: { amount: '6000.00', currency: 'INR' },
      nonRefundable: { amount: '2561.40', currency: 'INR' },
      refund: { amount: '23456.14', currency: 'INR' },
      refundMethods: ['original', 'wallet', 'voucher'],
      voidEligible: false,
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expect(typeof quote.eta).toBe('string');
    // refund + penalty + non-refundable = what was paid
    expect(add(add(quote.refund, quote.penalty), quote.nonRefundable)).toEqual(TOTAL);

    const confirmed = await post(`/v1/bookings/${enc(TKT)}/cancellations/cnq_1/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(confirmed.status).toBe(200);
    const cancellation = confirmed.json.data;
    expect(cancellation).toMatchObject({ id: 'cxl_1', bookingId: TKT, status: 'cancelled' });
    expectRefund(cancellation.refund, TKT);
    expect(cancellation.refund).toMatchObject({
      amount: quote.refund,
      method: 'original',
      status: 'processing',
      eta: '2026-12-21T10:00:00Z',
    });
    // the updated trip travels in the envelope meta
    expectTrip(confirmed.json.meta.booking);
    expect(confirmed.json.meta.booking).toMatchObject({
      id: TKT,
      status: 'cancelled',
      phase: 'cancelled',
      availableActions: ['rebook', 'support'],
    });

    // stateful: the trip moved to the cancelled list, its refund is tracked
    expect((await get('/v1/me/trips')).json.data.items.map((t) => t.id)).not.toContain(TKT);
    expect((await get('/v1/me/trips?phase=cancelled')).json.data.items.map((t) => t.id)).toContain(
      TKT
    );
    const refunds = (await get(`/v1/bookings/${enc(TKT)}/refunds`)).json.data;
    expect(refunds).toEqual([cancellation.refund]);
    const status = await get(`/v1/refunds/${cancellation.refund.id}`);
    expect(status.json.data).toEqual(cancellation.refund);
    // … and completes once its ETA has passed
    clock.t = NOW + 7 * DAY;
    const done = (await get(`/v1/refunds/${cancellation.refund.id}`)).json.data;
    expect(done).toMatchObject({ status: 'completed', updatedAt: '2026-12-21T10:00:00Z' });
    // a replay answers the same cancellation; a new quote is refused
    const replay = await post(`/v1/bookings/${enc(TKT)}/cancellations/cnq_1/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(replay.json.data).toEqual(cancellation);
    const again = await post(`/v1/bookings/${enc(TKT)}/cancellations/quote`);
    expectProblem(again, 409, 'CANCEL_NOT_ALLOWED');
    expect(again.json).toMatchObject({ action: 'cancel', reason: 'already_cancelled' });
    expect(db.collection('trips.refunds').size).toBe(2);
  });

  it('refunds to the wallet at once', async () => {
    backend();
    const quote = (await post(`/v1/bookings/bkg_disrupted/cancellations/quote`)).json.data;
    const confirmed = await post(`/v1/bookings/bkg_disrupted/cancellations/${quote.id}/confirm`, {
      refundMethod: 'wallet',
      acknowledge: true,
    });
    expect(confirmed.json.data.refund).toMatchObject({ method: 'wallet', status: 'completed' });
    expect(confirmed.json.data.refund.eta).toBeUndefined();
  });

  it('supports a partial scope: some travelers, or some slices', async () => {
    backend();
    const path = `/v1/bookings/${enc(TKT)}/cancellations`;
    const byPax = (await post(`${path}/quote`, { passengerIds: ['3'] })).json.data;
    expect(byPax.scope).toEqual({ passengerIds: ['3'] });
    // a quarter of what was paid, one penalty
    expect(byPax.penalty.amount).toBe('1500.00');
    expect(add(add(byPax.refund, byPax.penalty), byPax.nonRefundable).amount).toBe('8004.39');
    expect(byPax.voidEligible).toBe(false);

    const bySlice = (await post(`${path}/quote`, { sliceIds: [`${TKT}:1:1`] })).json.data;
    expect(bySlice.scope).toEqual({ sliceIds: [`${TKT}:1:1`] });
    expect(add(add(bySlice.refund, bySlice.penalty), bySlice.nonRefundable).amount).toBe(
      '16008.77'
    );

    const both = (
      await post(`${path}/quote`, { passengerIds: ['1', '2'], sliceIds: [`${TKT}:1:0`] })
    ).json.data;
    expect(both.scope).toEqual({ passengerIds: ['1', '2'], sliceIds: [`${TKT}:1:0`] });
    expect(add(add(both.refund, both.penalty), both.nonRefundable).amount).toBe('8004.39');

    // naming everyone is the whole booking
    const everyone = (await post(`${path}/quote`, { passengerIds: ['1', '2', '3', '4'] })).json
      .data;
    expect(everyone.scope).toEqual({});

    const confirmed = await post(`${path}/${byPax.id}/confirm`, {
      refundMethod: 'voucher',
      acknowledge: true,
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.json.data.refund).toMatchObject({ amount: byPax.refund, method: 'voucher' });
    const trip = confirmed.json.meta.booking;
    expect(trip).toMatchObject({ status: 'ticketed', phase: 'upcoming' });
    expect(trip.travelers.map((t) => t.id)).toEqual(['1', '2', '4']);
    expect(trip.tickets.map((t) => t.passengerId)).toEqual(['1', '2', '4']);

    const sliced = await post(`${path}/${bySlice.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    const after = sliced.json.meta.booking;
    expect(after.phase).toBe('upcoming');
    expect(
      after.itinerary.offers[0].slices[1].segments.every((s) => s.status === 'cancelled')
    ).toBe(true);
    expect(after.itinerary.offers[0].slices[0].segments[0].status).not.toBe('cancelled');
  });

  it('never refunds the same part of a booking twice', async () => {
    backend();
    const path = `/v1/bookings/${enc(TKT)}/cancellations`;
    const scope = { sliceIds: [`${TKT}:1:1`] };
    const how = { refundMethod: 'original', acknowledge: true };
    // two quotes for the same slice: only the first one confirmed cancels (and refunds) it
    const first = (await post(`${path}/quote`, scope)).json.data;
    const second = (await post(`${path}/quote`, scope)).json.data;
    const confirmed = await post(`${path}/${first.id}/confirm`, how);
    expect(confirmed.status).toBe(200);
    const again = await post(`${path}/${second.id}/confirm`, how);
    expectProblem(again, 409, 'CANCEL_NOT_ALLOWED');
    expect(again.json).toMatchObject({ action: 'cancel_partial', reason: 'already_cancelled' });
    // a replay of the confirmed quote answers the same cancellation, without another refund
    const replay = await post(`${path}/${first.id}/confirm`, how);
    expect(replay.json.data).toEqual(confirmed.json.data);
    const refunds = (await get(`/v1/bookings/${enc(TKT)}/refunds`)).json.data;
    expect(refunds).toHaveLength(1);
    // a new quote for the cancelled slice is refused as well
    const requote = await post(`${path}/quote`, scope);
    expectProblem(requote, 409, 'CANCEL_NOT_ALLOWED');
    expect(requote.json.reason).toBe('already_cancelled');

    // what was paid for the slice has left the ledger: cancelling the rest gives back the rest
    const paid = confirmed.json.meta.booking.payment.paid;
    expect(paid.amount).toBe('16008.77');
    const rest = (await post(`${path}/quote`)).json.data;
    expect(add(add(rest.refund, rest.penalty), rest.nonRefundable)).toEqual(paid);

    // the same travelers on the same slice, quoted twice
    const combined = { passengerIds: ['1'], sliceIds: [`${TKT}:1:0`] };
    const one = (await post(`${path}/quote`, combined)).json.data;
    const two = (await post(`${path}/quote`, combined)).json.data;
    expect((await post(`${path}/${one.id}/confirm`, how)).status).toBe(200);
    expectProblem(await post(`${path}/${two.id}/confirm`, how), 409, 'CANCEL_NOT_ALLOWED');

    // … and the whole booking, quoted twice — with a change quoted before it was cancelled
    const whole = `/v1/bookings/bkg_disrupted/cancellations`;
    const a = (await post(`${whole}/quote`)).json.data;
    const b = (await post(`${whole}/quote`)).json.data;
    const change = (
      await post('/v1/bookings/bkg_disrupted/changes/quote', { offerId: 'srch_1:even' })
    ).json.data;
    expect((await post(`${whole}/${a.id}/confirm`, how)).status).toBe(200);
    const twice = await post(`${whole}/${b.id}/confirm`, how);
    expectProblem(twice, 409, 'CANCEL_NOT_ALLOWED');
    expect(twice.json).toMatchObject({ action: 'cancel', reason: 'already_cancelled' });
    expect((await get('/v1/bookings/bkg_disrupted/refunds')).json.data).toHaveLength(1);
    const late = await post(`/v1/bookings/bkg_disrupted/changes/${change.id}/confirm`);
    expectProblem(late, 409, 'CHANGE_NOT_ALLOWED');
    expect(late.json.reason).toBe('already_cancelled');
  });

  it('gives everything back inside the free void window', async () => {
    backend({ voidable: ['bkg_disrupted'] });
    for (const id of ['bkg_fresh', 'bkg_disrupted']) {
      const quote = (await post(`/v1/bookings/${id}/cancellations/quote`)).json.data;
      expect(quote).toMatchObject({
        voidEligible: true,
        refund: TOTAL,
        penalty: { amount: '0.00' },
        nonRefundable: { amount: '0.00' },
      });
    }
    // a partial scope is never a void
    const partial = (
      await post('/v1/bookings/bkg_fresh/cancellations/quote', { passengerIds: ['1'] })
    ).json.data;
    expect(partial.voidEligible).toBe(false);
    const listed = (await get('/v1/me/trips')).json.data.items.find(
      (t) => t.id === 'bkg_disrupted'
    );
    expect(listed.availableActions).toContain('void');
    expect(listed.voidUntil).toBe('2026-12-15T06:00:00Z');
    // the demo booking is not listed
    expect((await get('/v1/me/trips?phase=all')).json.data.total).toBe(6);
  });

  it('cancels an unpaid hold without a refund', async () => {
    backend();
    const quote = (await post(`/v1/bookings/${enc(HLD)}/cancellations/quote`)).json.data;
    expect(quote).toMatchObject({ refund: { amount: '0.00' }, refundMethods: ['original'] });
    const confirmed = await post(`/v1/bookings/${enc(HLD)}/cancellations/${quote.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(confirmed.json.data.refund).toBeUndefined();
    expect(confirmed.json.meta.booking.status).toBe('cancelled');
    expect((await get(`/v1/bookings/${enc(HLD)}/refunds`)).json.data).toEqual([]);
  });

  it('sets the status of the booking record in the shared db to cancelled', async () => {
    const db = createMockDb({ now: () => NOW });
    const record = {
      id: 'ord_1',
      status: 'ticketed',
      order: { ...structuredClone(TICKETED.data), id: 'ord_1' },
      dictionaries: TICKETED.dictionaries,
    };
    db.collection('bookings').set('ord_1', record);
    backend({ db, seed: false });
    const quote = (await post('/v1/bookings/ord_1/cancellations/quote')).json.data;
    expect(quote.refund.amount).toBe('23456.14');
    const confirmed = await post(`/v1/bookings/ord_1/cancellations/${quote.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(confirmed.status).toBe(200);
    expect(db.collection('bookings').get('ord_1')).toBe(record);
    expect(record.status).toBe('cancelled');
    expect(record.order.id).toBe('ord_1');
    expect((await get('/v1/me/trips?phase=cancelled')).json.data.items.map((t) => t.id)).toEqual([
      'ord_1',
    ]);
    expect((await get('/v1/me/trips')).json.data.items).toEqual([]);
  });

  it('selects the cancellation error scenarios', async () => {
    const { clock } = backend();
    const path = `/v1/bookings/${enc(TKT)}/cancellations`;
    for (const [body, pointer] of [
      [{ passengerIds: ['9'] }, '/passengerIds/0'],
      [{ sliceIds: ['nope'] }, '/sliceIds/0'],
      [{ passengerIds: '1' }, '/passengerIds'],
    ]) {
      const res = await post(`${path}/quote`, body);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.pointer).toBe(pointer);
    }
    for (const [id, action, reason] of [
      ['bkg_restricted', 'cancel', 'not_allowed'],
      ['bkg_past_1', 'cancel', 'flown'],
      ['bkg_cancelled_1', 'cancel', 'already_cancelled'],
    ]) {
      const refused = await post(`/v1/bookings/${id}/cancellations/quote`);
      expectProblem(refused, 409, 'CANCEL_NOT_ALLOWED');
      expect(refused.json).toMatchObject({ action, reason, bookingId: id });
    }
    // the held booking offers no partial cancellation
    const partial = await post(`/v1/bookings/${enc(HLD)}/cancellations/quote`, {
      passengerIds: ['1'],
    });
    expectProblem(partial, 409, 'CANCEL_NOT_ALLOWED');
    expect(partial.json).toMatchObject({ action: 'cancel_partial', reason: 'not_allowed' });

    const quote = (await post(`${path}/quote`)).json.data;
    expectProblem(await post(`${path}/cnq_404/confirm`), 404, 'NOT_FOUND');
    const unacknowledged = await post(`${path}/${quote.id}/confirm`, { refundMethod: 'original' });
    expectProblem(unacknowledged, 422, 'VALIDATION_FAILED');
    expect(unacknowledged.json.errors[0].source.pointer).toBe('/acknowledge');
    const method = await post(`${path}/${quote.id}/confirm`, {
      refundMethod: 'cash',
      acknowledge: true,
    });
    expect(method.json.errors[0].source.pointer).toBe('/refundMethod');
    const forced = await post(
      `${path}/${quote.id}/confirm`,
      { refundMethod: 'original', acknowledge: true },
      { headers: { 'X-Mock-Scenario': 'quote_expired' } }
    );
    expectProblem(forced, 409, 'CANCEL_NOT_ALLOWED');
    clock.t = NOW + 16 * MINUTE;
    const late = await post(`${path}/${quote.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expectProblem(late, 409, 'CANCEL_NOT_ALLOWED');
    expect(late.json).toMatchObject({
      action: 'cancel',
      reason: 'quote_expired',
      quoteId: quote.id,
    });

    const scoped = (await post(`${path}/quote`, { passengerIds: ['1'] })).json.data;
    clock.t += 16 * MINUTE;
    const lateScoped = await post(`${path}/${scoped.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(lateScoped.json).toMatchObject({ action: 'cancel_partial', reason: 'quote_expired' });

    server.use(...createHandlers({ partialCancel: false, now: () => NOW }));
    const never = await post(`${path}/quote`, { passengerIds: ['1'] });
    expectProblem(never, 409, 'CANCEL_NOT_ALLOWED');
    expect(never.json).toMatchObject({ action: 'cancel_partial', reason: 'partial_not_allowed' });
  });

  it('serves the refunds of the fixture trip and an unknown refund as 404', async () => {
    const { clock } = backend();
    const refunds = await get('/v1/bookings/bkg_cancelled_1/refunds');
    expect(refunds.status).toBe(200);
    expect(refunds.json.data).toHaveLength(1);
    expectRefund(refunds.json.data[0], 'bkg_cancelled_1');
    expect(refunds.json.data[0]).toMatchObject({
      id: 'rf_trip_0001',
      status: 'processing',
      eta: '2026-12-19T10:00:00Z',
    });
    expect(refunds.json.data[0].etaDays).toBeUndefined();
    expect((await get('/v1/refunds/rf_trip_0001')).json.data).toEqual(refunds.json.data[0]);
    expectProblem(await get('/v1/refunds/rf_nope'), 404, 'NOT_FOUND');
    expectProblem(await get('/v1/refunds/rf_trip_0001', { auth: false }), 401, 'UNAUTHENTICATED');
    clock.t = NOW + 6 * DAY;
    expect((await get('/v1/bookings/bkg_cancelled_1/refunds')).json.data[0].status).toBe(
      'completed'
    );
  });
});

// ── disruptions ──────────────────────────────────────────────────────────────────────────────────

describe('mock/handlers/trips — disruptions', () => {
  it('lists the disruptions of a booking with the options the airline allows', async () => {
    backend();
    const res = await get('/v1/bookings/bkg_disrupted/disruptions');
    expect(res.status).toBe(200);
    expect(res.json.data).toHaveLength(1);
    const [disruption] = res.json.data;
    expect(disruption).toMatchObject({
      id: 'dsr_0001',
      type: 'schedule_change',
      segmentIds: ['bkg_disrupted:1:2'],
      status: 'open',
      respondBy: '2026-12-17T10:00:00Z',
    });
    expect(typeof disruption.summary).toBe('string');
    expect(disruption.shiftMinutes).toBeUndefined();
    expect(disruption.options.map((o) => o.type)).toEqual([
      'accept',
      'alternative',
      'refund',
      'voucher',
    ]);
    expect(disruption.options[2].refund).toEqual(TOTAL);
    expect(disruption.options[0].refund).toBeUndefined();
    expect((await get(`/v1/bookings/${enc(TKT)}/disruptions`)).json.data).toEqual([]);
  });

  it('accepts the new times, once', async () => {
    backend();
    const path = '/v1/bookings/bkg_disrupted/disruptions/dsr_0001/respond';
    const res = await post(path, { optionId: 'opt_accept' });
    expect(res.status).toBe(200);
    expectTrip(res.json.data);
    expect(res.json.meta).toEqual({ disruptionId: 'dsr_0001', optionId: 'opt_accept' });
    const slice = res.json.data.itinerary.offers[0].slices[0];
    expect(slice.segments[0].departureAt).toBe('2028-01-22T08:30:00');
    expect(slice.segments[0].arrivalAt).toBe('2028-01-22T10:45:00');
    expect(slice.departureAt).toBe('2028-01-22T08:30:00');
    expect(res.json.data.disruptions).toBeUndefined();
    expect((await get('/v1/bookings/bkg_disrupted/disruptions')).json.data[0].status).toBe(
      'responded'
    );
    const again = await post(path, { optionId: 'opt_refund' });
    expectProblem(again, 409, 'SERVICING_NOT_ALLOWED');
    expect(again.json.reason).toBe('already_responded');
  });

  it('moves to the alternative flights', async () => {
    backend();
    const res = await post('/v1/bookings/bkg_disrupted/disruptions/dsr_0001/respond', {
      optionId: 'opt_alternative',
    });
    expect(res.json.data.itinerary.offers[0].slices[0].segments[0].departureAt).toBe(
      '2028-01-23T07:00:00'
    );
    expect(res.json.data.phase).toBe('upcoming');
  });

  it('refunds or issues a voucher, which cancels the booking', async () => {
    for (const [optionId, method, status] of [
      ['opt_refund', 'original', 'processing'],
      ['opt_voucher', 'voucher', 'completed'],
    ]) {
      backend();
      const res = await post('/v1/bookings/bkg_disrupted/disruptions/dsr_0001/respond', {
        optionId,
      });
      expect(res.json.data).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
      expectRefund(res.json.meta.refund, 'bkg_disrupted');
      expect(res.json.meta.refund).toMatchObject({ amount: TOTAL, method, status });
      expect((await get('/v1/bookings/bkg_disrupted/refunds')).json.data).toEqual([
        res.json.meta.refund,
      ]);
    }
  });

  it('selects the disruption error scenarios', async () => {
    const { clock } = backend();
    const path = '/v1/bookings/bkg_disrupted/disruptions';
    expectProblem(
      await post(`${path}/dsr_nope/respond`, { optionId: 'opt_accept' }),
      404,
      'NOT_FOUND'
    );
    const unknown = await post(`${path}/dsr_0001/respond`, { optionId: 'opt_nope' });
    expectProblem(unknown, 422, 'VALIDATION_FAILED');
    expect(unknown.json.errors[0].source.pointer).toBe('/optionId');
    clock.t = NOW + 73 * HOUR;
    const late = await post(`${path}/dsr_0001/respond`, { optionId: 'opt_accept' });
    expectProblem(late, 409, 'SERVICING_NOT_ALLOWED');
    expect(late.json.reason).toBe('response_window_closed');
  });
});

// ── amendments ───────────────────────────────────────────────────────────────────────────────────

describe('mock/handlers/trips — amendments', () => {
  const SEAT = {
    id: 'sel_1',
    serviceId: 'svc_seat',
    type: 'seat',
    passengerId: '1',
    segmentId: `${TKT}:1:2`,
    quantity: 1,
    price: { amount: '450.00', currency: 'INR' },
    detail: '12C',
  };
  const BAG = {
    id: 'sel_2',
    serviceId: 'svc_bag_15',
    type: 'baggage',
    passengerId: '2',
    quantity: 1,
    price: { amount: '1800.00', currency: 'INR' },
  };

  it('quotes the add-ons the ancillaries routes selected and confirms them once paid', async () => {
    const db = createMockDb({ now: () => NOW });
    db.collection('selections').set(TKT, [SEAT, BAG]);
    backend({ db });
    const quoted = await post(`/v1/bookings/${enc(TKT)}/amendments/quote`);
    expect(quoted.status).toBe(201);
    expect(quoted.json.data).toEqual({
      id: 'amq_1',
      bookingId: TKT,
      total: { amount: '2250.00', currency: 'INR' },
      items: [SEAT, BAG],
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expectProblem(
      await post(`/v1/bookings/${enc(TKT)}/amendments/confirm`, { quoteId: 'amq_1' }),
      402,
      'PAYMENT_REQUIRED'
    );
    const confirmed = await post(`/v1/bookings/${enc(TKT)}/amendments/confirm`, {
      quoteId: 'amq_1',
      paymentIntentId: 'pi_9',
    });
    expect(confirmed.status).toBe(200);
    const { booking } = confirmed.json.data;
    expectTrip(booking);
    expect(booking.itinerary.ancillaries.map((a) => a.id)).toEqual(
      expect.arrayContaining(['sel_1', 'sel_2'])
    );
    expect(booking.payment.total).toEqual(add(TOTAL, { amount: '2250.00', currency: 'INR' }));
    expect(booking.payment.paid).toEqual(booking.payment.total);
    // paid add-ons are not quoted again; a later selection is
    const nothing = await post(`/v1/bookings/${enc(TKT)}/amendments/quote`);
    expectProblem(nothing, 409, 'SERVICING_NOT_ALLOWED');
    expect(nothing.json.reason).toBe('nothing_to_amend');
    db.collection('selections').set(TKT, [SEAT, BAG, { ...SEAT, id: 'sel_3', passengerId: '2' }]);
    const next = (await post(`/v1/bookings/${enc(TKT)}/amendments/quote`)).json.data;
    expect(next.items.map((i) => i.id)).toEqual(['sel_3']);
    expect(next.total.amount).toBe('450.00');
    // without a quote id the latest quote of the booking is confirmed
    const latest = await post(`/v1/bookings/${enc(TKT)}/amendments/confirm`, {
      paymentIntentId: 'pi_10',
    });
    expect(latest.json.data.booking.payment.total).toEqual(
      subtract(add(TOTAL, { amount: '2700.00', currency: 'INR' }), {
        amount: '0.00',
        currency: 'INR',
      })
    );
  });

  it('selects the amendment error scenarios', async () => {
    const db = createMockDb({ now: () => NOW });
    db.collection('selections').set(TKT, [SEAT]);
    db.collection('selections').set('bkg_cancelled_1', [SEAT]);
    const { clock } = backend({ db });
    const required = await post(`/v1/bookings/${enc(TKT)}/amendments/confirm`);
    expectProblem(required, 409, 'SERVICING_NOT_ALLOWED');
    expect(required.json.reason).toBe('quote_required');
    const dead = await post('/v1/bookings/bkg_cancelled_1/amendments/quote');
    expectProblem(dead, 409, 'SERVICING_NOT_ALLOWED');
    expect(dead.json.reason).toBe('already_cancelled');
    expectProblem(
      await post(`/v1/bookings/${enc(TKT)}/amendments/confirm`, { quoteId: 'amq_404' }),
      404,
      'NOT_FOUND'
    );
    const quote = (await post(`/v1/bookings/${enc(TKT)}/amendments/quote`)).json.data;
    clock.t = NOW + 20 * MINUTE;
    const late = await post(`/v1/bookings/${enc(TKT)}/amendments/confirm`, {
      quoteId: quote.id,
      paymentIntentId: 'pi_1',
    });
    expectProblem(late, 409, 'SERVICING_NOT_ALLOWED');
    expect(late.json).toMatchObject({ reason: 'quote_expired', quoteId: quote.id });
    // add-ons priced in several currencies cannot be added up: a problem document, not a crash
    db.collection('selections').set('bkg_disrupted', [
      SEAT,
      { ...BAG, price: { amount: '20.00', currency: 'EUR' } },
    ]);
    const mixed = await post('/v1/bookings/bkg_disrupted/amendments/quote');
    expectProblem(mixed, 409, 'SERVICING_NOT_ALLOWED');
    expect(mixed.json.reason).toBe('mixed_currencies');
  });
});

// ── requests, alerts, rating, invoice ────────────────────────────────────────────────────────────

describe('mock/handlers/trips — requests, alerts, rating, invoice', () => {
  it('queues service requests and lists them', async () => {
    backend();
    const path = `/v1/bookings/${enc(TKT)}/requests`;
    const seeded = await get(path);
    expect(seeded.json.data).toHaveLength(1);
    expect(seeded.json.data[0]).toMatchObject({
      id: 'srq_seed_0001',
      bookingId: TKT,
      type: 'special_assistance',
      status: 'in_progress',
    });

    const name = await post(path, {
      type: 'name_correction',
      passengerId: '2',
      fields: { firstName: 'PRIYANKA' },
      reason: 'Typo',
    });
    expect(name.status).toBe(201);
    expect(name.json.data).toEqual({
      id: 'srq_1',
      bookingId: TKT,
      type: 'name_correction',
      status: 'submitted',
      createdAt: '2026-12-14T10:00:00Z',
      passengerId: '2',
      fields: { firstName: 'PRIYANKA' },
      note: 'Typo',
    });
    const assistance = await post(path, {
      type: 'special_assistance',
      passengerId: '1',
      codes: ['WCHR', 'BLND'],
    });
    expect(assistance.json.data).toMatchObject({ status: 'submitted', codes: ['WCHR', 'BLND'] });
    const split = await post(path, { type: 'split_pnr', passengerIds: ['3', '4'] });
    expect(split.json.data).toMatchObject({ status: 'in_progress', passengerIds: ['3', '4'] });
    const other = await post(path, {
      type: 'meal_request',
      note: 'Jain meal',
      attachments: ['ref_1'],
    });
    expect(other.json.data).toMatchObject({
      type: 'meal_request',
      note: 'Jain meal',
      attachments: 1,
    });

    const form = new FormData();
    form.append('type', 'medical_clearance');
    form.append('note', 'Doctor letter attached');
    form.append('attachments', new Blob(['%PDF'], { type: 'application/pdf' }), 'letter.pdf');
    form.append('attachments', new Blob(['%PDF'], { type: 'application/pdf' }), 'scan.pdf');
    const uploaded = await post(path, form);
    expect(uploaded.status).toBe(201);
    expect(uploaded.json.data).toMatchObject({ type: 'medical_clearance', attachments: 2 });

    const listed = (await get(path)).json.data;
    expect(listed.map((r) => r.id)).toEqual([
      'srq_seed_0001',
      'srq_1',
      'srq_2',
      'srq_3',
      'srq_4',
      'srq_5',
    ]);
    for (const request of listed) {
      expect(request.bookingId).toBe(TKT);
      expect(['submitted', 'in_progress', 'done', 'rejected']).toContain(request.status);
      expect(request.createdAt).toMatch(ISO);
    }
    expect((await get('/v1/bookings/bkg_disrupted/requests')).json.data).toEqual([]);
  });

  it('selects the request error scenarios', async () => {
    backend();
    const path = `/v1/bookings/${enc(TKT)}/requests`;
    for (const [body, pointer] of [
      [{}, '/type'],
      [{ type: 'name_correction', passengerId: '9', fields: { firstName: 'A' } }, '/passengerId'],
      [{ type: 'name_correction', passengerId: '1' }, '/fields'],
      [{ type: 'special_assistance', passengerId: '1', codes: [] }, '/codes'],
      [{ type: 'split_pnr', passengerIds: ['1', '2', '3', '4'] }, '/passengerIds'],
      [{ type: 'split_pnr', passengerIds: ['7'] }, '/passengerIds/0'],
      [{ type: 'other' }, '/note'],
    ]) {
      const res = await post(path, body);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.pointer).toBe(pointer);
    }
    const restricted = await post('/v1/bookings/bkg_restricted/requests', {
      type: 'name_correction',
      passengerId: '1',
      fields: { firstName: 'A' },
    });
    expectProblem(restricted, 409, 'SERVICING_NOT_ALLOWED');
    expect(restricted.json).toMatchObject({ action: 'name_correction', reason: 'not_allowed' });
    const cancelled = await post('/v1/bookings/bkg_cancelled_1/requests', {
      type: 'other',
      note: 'hello',
    });
    expectProblem(cancelled, 409, 'SERVICING_NOT_ALLOWED');
    expect(cancelled.json).toMatchObject({ action: 'support', reason: 'already_cancelled' });
    // a free-form request stays possible on a restricted booking
    expect(
      (await post('/v1/bookings/bkg_restricted/requests', { type: 'other', note: 'hello' })).status
    ).toBe(201);
  });

  it('subscribes to and unsubscribes from flight alerts', async () => {
    const { db } = backend();
    const path = `/v1/bookings/${enc(TKT)}/alerts`;
    const subscribed = await post(path, { channels: ['push', 'email', 'push'] });
    expect(subscribed.status).toBe(200);
    expect(subscribed.json.data).toEqual({
      bookingId: TKT,
      channels: ['push', 'email'],
      subscribed: true,
    });
    expect(db.collection('trips.alerts').get(TKT)).toEqual(['push', 'email']);
    for (const [body, pointer] of [
      [{ channels: [] }, '/channels'],
      [{}, '/channels'],
      [{ channels: ['push', 'pigeon'] }, '/channels/1'],
    ]) {
      const res = await post(path, body);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.pointer).toBe(pointer);
    }
    const removed = await call('DELETE', path);
    expect(removed.status).toBe(204);
    expect(removed.json).toBeUndefined();
    expect(db.collection('trips.alerts').has(TKT)).toBe(false);
    // idempotent
    expect((await call('DELETE', path)).status).toBe(204);
  });

  it('takes one rating per trip', async () => {
    const { db } = backend();
    const rated = await post('/v1/bookings/bkg_past_1/rating', { score: 4, comment: 'Smooth' });
    expect(rated.status).toBe(204);
    expect(db.collection('trips.ratings').get('bkg_past_1')).toMatchObject({
      score: 4,
      comment: 'Smooth',
    });
    expectProblem(await post('/v1/bookings/bkg_past_1/rating', { score: 5 }), 409, 'CONFLICT');
    for (const score of [0, 6, 2.5, '5', undefined]) {
      const res = await post('/v1/bookings/bkg_past_2/rating', { score });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.pointer).toBe('/score');
    }
  });

  it('generates an invoice asynchronously', async () => {
    backend();
    const path = `/v1/bookings/${enc(TKT)}/invoice`;
    const first = await post(path, { email: 'accounts@example.com' });
    expect(first.status).toBe(202);
    expect(first.json.data).toEqual({
      type: 'invoice',
      label: 'Invoice WF8K2Q4M',
      available: false,
    });
    const second = await post(path, {});
    expect(second.status).toBe(200);
    expect(second.json.data).toEqual({
      type: 'invoice',
      label: 'Invoice WF8K2Q4M',
      available: true,
      url: `${BASE}/v1/bookings/${enc(TKT)}/documents/invoice`,
    });
    // a GST invoice is a document of its own
    const gst = await post(path, { gst: { number: '06AABCA1234F1Z5', company: 'ACME INFOTECH' } });
    expect(gst.status).toBe(202);
    expect(gst.json.data).toMatchObject({ type: 'gst_invoice', available: false });

    for (const [body, pointer] of [
      [{ gst: { number: 'NOPE', company: 'ACME' } }, '/gst/number'],
      [{ gst: { number: '06AABCA1234F1Z5' } }, '/gst/company'],
      [{ gst: 'yes' }, '/gst'],
      [{ email: 'nope' }, '/email'],
    ]) {
      const res = await post(path, body);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.pointer).toBe(pointer);
    }
    const unpaid = await post(`/v1/bookings/${enc(HLD)}/invoice`, {});
    expectProblem(unpaid, 409, 'SERVICING_NOT_ALLOWED');
    expect(unpaid.json).toMatchObject({ action: 'invoice', reason: 'not_paid' });
  });
});

// ── check-in, boarding passes, flight status ─────────────────────────────────────────────────────

describe('mock/handlers/trips — check-in, boarding passes, flight status', () => {
  /** 20 hours before the first flight of the ticketed fixture (2027-11-20T07:00 local). */
  const NEAR = Date.parse('2027-11-19T11:00:00Z');

  it('keeps airport-local times in the notation of the flight, offset included', async () => {
    // a booking whose times carry the UTC offset of their airports (a zone-aware backend)
    const db = createMockDb({ now: () => NEAR });
    server.use(...createHandlers({ db, now: () => NEAR, delays: { AI865: 45 } }));
    const stored = (await get('/v1/me/trips')).json.data.items.find((t) => t.id === TKT);
    const withOffset = structuredClone(stored);
    for (const slice of withOffset.itinerary.offers[0].slices) {
      for (const key of ['departureAt', 'arrivalAt']) slice[key] = `${slice[key]}+05:30`;
      for (const segment of slice.segments) {
        for (const key of ['departureAt', 'arrivalAt']) segment[key] = `${segment[key]}+05:30`;
      }
    }
    db.collection('bookings').set('ord_zoned', { ...withOffset, id: 'ord_zoned' });

    const windows = (await get('/v1/bookings/ord_zoned/check-in')).json.data.perSegment;
    expect(windows[0]).toMatchObject({
      opensAt: '2027-11-18T07:00:00+05:30',
      closesAt: '2027-11-20T06:00:00+05:30',
    });
    const options = (await get('/v1/bookings/ord_zoned/change-options')).json.data;
    expect(options.slices[0].deadline).toBe('2027-11-20T05:00:00+05:30');
    const statuses = (await get('/v1/flights/status?bookingId=ord_zoned')).json.data;
    // 45 minutes late: the same wall clock at the airport, never a UTC instant
    expect(statuses[0]).toMatchObject({
      status: 'delayed',
      delayMinutes: 45,
      estimatedDeparture: '2027-11-20T07:45:00+05:30',
      estimatedArrival: '2027-11-20T10:00:00+05:30',
    });
  });

  it('answers the check-in window and deep link of every segment', async () => {
    const { clock } = backend();
    const far = await get(`/v1/bookings/${enc(TKT)}/check-in`);
    expect(far.status).toBe(200);
    expect(far.json.data.perSegment).toEqual([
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
    ]);
    clock.t = NEAR;
    const open = (await get(`/v1/bookings/${enc(TKT)}/check-in`)).json.data.perSegment;
    expect(open.map((s) => s.status)).toEqual(['open', 'not_open']);
    clock.t = Date.parse('2027-11-20T06:30:00Z');
    const closed = (await get(`/v1/bookings/${enc(TKT)}/check-in`)).json.data.perSegment;
    expect(closed.map((s) => s.status)).toEqual(['closed', 'not_open']);

    expect((await get('/v1/bookings/bkg_cancelled_1/check-in')).json.data).toEqual({
      perSegment: [],
    });
    const past = (await get('/v1/bookings/bkg_past_1/check-in')).json.data.perSegment;
    expect(past.map((s) => s.status)).toEqual(['done', 'done']);

    server.use(...createHandlers({ checkedIn: [TKT], now: () => NEAR }));
    const done = (await get(`/v1/bookings/${enc(TKT)}/check-in`)).json.data.perSegment;
    expect(done.map((s) => s.status)).toEqual(['done', 'not_open']);
  });

  it('serves boarding passes once check-in has opened', async () => {
    const { clock } = backend();
    expect((await get(`/v1/bookings/${enc(TKT)}/boarding-passes`)).json.data).toEqual([]);
    clock.t = NEAR;
    const passes = (await get(`/v1/bookings/${enc(TKT)}/boarding-passes`)).json.data;
    expect(passes).toHaveLength(4);
    for (const pass of passes) {
      expect(pass).toMatchObject({
        type: 'boarding_pass',
        available: true,
        segmentId: `${TKT}:1:2`,
      });
      expect(pass.label).toContain('AI865');
      expect(pass.url.startsWith(`${BASE}/v1/bookings/`)).toBe(true);
    }
    expect(passes.map((p) => p.passengerId)).toEqual(['1', '2', '3', '4']);
    expect((await get('/v1/bookings/bkg_past_1/boarding-passes')).json.data).toEqual([]);
  });

  it('answers the flight status of a booking', async () => {
    const { clock } = backend({ delays: { AI865: 45 } });
    const far = await get(`/v1/flights/status?bookingId=${enc(TKT)}`);
    expect(far.status).toBe(200);
    expect(far.json.data).toEqual([
      { segmentId: `${TKT}:1:2`, status: 'scheduled' },
      { segmentId: `${TKT}:1:11`, status: 'scheduled' },
    ]);
    clock.t = NEAR;
    const near = (await get(`/v1/flights/status?bookingId=${enc(TKT)}`)).json.data;
    expect(near[0]).toEqual({
      segmentId: `${TKT}:1:2`,
      status: 'delayed',
      estimatedDeparture: '2027-11-20T07:45:00',
      estimatedArrival: '2027-11-20T10:00:00',
      gate: 'B6',
      terminal: '3',
      delayMinutes: 45,
    });
    expect(near[1]).toEqual({ segmentId: `${TKT}:1:11`, status: 'scheduled' });
    clock.t = Date.parse('2027-11-20T08:00:00Z');
    expect((await get(`/v1/flights/status?bookingId=${enc(TKT)}`)).json.data[0].status).toBe(
      'departed'
    );
    clock.t = Date.parse('2027-11-20T12:00:00Z');
    const landed = (await get(`/v1/flights/status?bookingId=${enc(TKT)}`)).json.data[0];
    expect(landed).toMatchObject({ status: 'landed', baggageBelt: '2' });
    for (const status of (await get('/v1/flights/status?bookingId=bkg_cancelled_1')).json.data) {
      expect(status.status).toBe('cancelled');
    }
    for (const row of [...far.json.data, ...near, landed]) {
      expect(FLIGHT_STATUSES).toContain(row.status);
    }
    // a booking needs a session
    expectProblem(
      await get(`/v1/flights/status?bookingId=${enc(TKT)}`, { auth: false }),
      401,
      'UNAUTHENTICATED'
    );
  });

  it('answers the status of one flight by carrier, number and date', async () => {
    backend({ at: NEAR });
    const booked = await get('/v1/flights/status?carrier=ai&flightNumber=865&date=2027-11-20');
    expect(booked.json.data).toEqual([
      {
        segmentId: 'AI865:2027-11-20',
        status: 'on_time',
        estimatedDeparture: '2027-11-20T07:00:00',
        estimatedArrival: '2027-11-20T09:15:00',
        gate: 'B6',
        terminal: '3',
      },
    ]);
    const other = await get('/v1/flights/status?carrier=6E&flightNumber=2041&date=2027-12-24');
    expect(other.json.data).toEqual([{ segmentId: '6E2041:2027-12-24', status: 'scheduled' }]);
    for (const [query, parameter] of [
      ['flightNumber=865&date=2027-11-20', 'carrier'],
      ['carrier=AI&date=2027-11-20', 'flightNumber'],
      ['carrier=AI&flightNumber=865', 'date'],
      ['carrier=AI&flightNumber=865&date=20-11-2027', 'date'],
    ]) {
      const res = await get(`/v1/flights/status?${query}`);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.parameter).toBe(parameter);
    }
    expectProblem(
      await get('/v1/flights/status?carrier=AI&flightNumber=0&date=2027-11-20'),
      404,
      'NOT_FOUND'
    );
  });
});

// ── shared state ─────────────────────────────────────────────────────────────────────────────────

describe('mock/handlers/trips — state', () => {
  it('keeps its clock and its request ids in the db, not in the handler set', async () => {
    // no `now` option: the handlers follow the clock of the db they share
    const clock = { t: NOW };
    const db = createMockDb({ now: () => clock.t });
    server.use(...createHandlers({ db }));
    const quote = (await post('/v1/bookings/bkg_disrupted/cancellations/quote')).json.data;
    expect(quote.expiresAt).toBe('2026-12-14T10:15:00Z');
    clock.t += 16 * MINUTE;
    const late = await post(`/v1/bookings/bkg_disrupted/cancellations/${quote.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expectProblem(late, 409, 'CANCEL_NOT_ALLOWED');
    expect(late.json.reason).toBe('quote_expired');
    // request ids come from the db sequence: two handler sets on one db never repeat one
    server.use(...createHandlers({ db }));
    const next = await get('/v1/bookings/bkg_missing/check-in');
    expect([late.json.requestId, next.json.requestId]).toEqual(['req_mock_1', 'req_mock_2']);
    expect(next.headers.get('x-request-id')).toBe('req_mock_2');
  });

  it('shares state through options.db and keeps separate backends apart', async () => {
    const db = createMockDb({ now: () => NOW });
    server.use(...createHandlers({ db, now: () => NOW }));
    const quote = (await post('/v1/bookings/bkg_disrupted/cancellations/quote')).json.data;
    // another handler set on the same db sees the quote and confirms it
    server.use(...createHandlers({ db, now: () => NOW }));
    const confirmed = await post(`/v1/bookings/bkg_disrupted/cancellations/${quote.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    expect(confirmed.status).toBe(200);
    expect(db.collection('trips.trips').get('bkg_disrupted').status).toBe('cancelled');
    expect([...db.collection('trips.refunds').keys()]).toEqual(['rf_trip_0001', 'rf_1']);
    // the fixture trips were seeded once
    expect(db.collection('trips.trips').size).toBe(6);

    // a backend of its own starts from the fixtures again
    server.use(...createHandlers({ now: () => NOW }));
    const fresh = (await get('/v1/me/trips')).json.data.items.map((t) => t.id);
    expect(fresh).toContain('bkg_disrupted');
    expectProblem(
      await post(`/v1/bookings/bkg_disrupted/cancellations/${quote.id}/confirm`, {
        refundMethod: 'original',
        acknowledge: true,
      }),
      404,
      'NOT_FOUND'
    );
  });

  it('never mutates the fixtures and serves an unknown id as a demo booking', async () => {
    const before = JSON.stringify([fixture('trips/trips.json'), TICKETED, HELD]);
    backend();
    const quote = (await post(`/v1/bookings/${enc(TKT)}/cancellations/quote`)).json.data;
    await post(`/v1/bookings/${enc(TKT)}/cancellations/${quote.id}/confirm`, {
      refundMethod: 'original',
      acknowledge: true,
    });
    await post('/v1/bookings/bkg_disrupted/disruptions/dsr_0001/respond', {
      optionId: 'opt_accept',
    });
    server.use(...createHandlers({ now: () => NOW }));
    const again = (await get('/v1/me/trips')).json.data.items;
    expect(again.map((t) => t.id)).toContain(TKT);
    expect(again.find((t) => t.id === 'bkg_disrupted').disruptions).toHaveLength(1);
    expect(JSON.stringify([fixture('trips/trips.json'), TICKETED, HELD])).toBe(before);

    const demo = (await get('/v1/bookings/bkg_whatever/change-options')).json.data;
    expect(demo.changeable).toBe(true);
    expect(demo.slices[0].sliceId).toBe('bkg_whatever:1:0');
    expect((await get('/v1/me/trips?phase=all')).json.data.total).toBe(6);
  });

  it('adds latency when asked to', async () => {
    server.use(...createHandlers({ delayMs: 30, now: () => NOW }));
    const started = Date.now();
    const res = await get('/v1/me/trips?phase=cancelled');
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});
