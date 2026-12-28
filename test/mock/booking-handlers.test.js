// MSW handlers of the booking backend (src/mock/handlers/booking.js): every route of the module
// answers with valid shapes, the backend is stateful (also through a shared db), replays are
// idempotent and the documented error scenarios are produced. Requests are resolved in process
// against the handlers under test (`getResponse`); one test goes through `fetch` and the MSW server.
import { describe, it, expect } from 'vitest';
import { getResponse } from 'msw';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/booking.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { validateAgainst } from '../helpers/swagger.js';
import createdFixture from '../../src/mock/fixtures/amadeus/order-created.json';
import heldFixture from '../../src/mock/fixtures/amadeus/order-held.json';
import ticketedFixture from '../../src/mock/fixtures/amadeus/order-ticketed.json';
import issuanceFixture from '../../src/mock/fixtures/amadeus/issuance.json';
import byReferenceFixture from '../../src/mock/fixtures/amadeus/order-by-reference.json';
import pricingFixture from '../../src/mock/fixtures/amadeus/pricing.json';
import searchOnewayOut from '../../src/mock/fixtures/amadeus/search-oneway-out.json';
import documentsFixture from '../../src/mock/fixtures/booking/documents.json';
import timelineFixture from '../../src/mock/fixtures/booking/timeline.json';
import holdOptionsFixture from '../../src/mock/fixtures/booking/hold-options.json';

const BASE = 'https://api.ota.com';
const GUEST = { 'X-Guest-Token': 'gt_test' };
const ORDERS = '/v1/booking/flight-orders';
// The instants the fixtures were "recorded" at: office time 14:42 / 15:05 in Asia/Kolkata.
const CREATED_AT = Date.parse('2027-10-18T09:12:00Z');
const HELD_AT = Date.parse('2027-10-18T09:35:00Z');
const FIXTURE_ID = createdFixture.data.id;
const HELD_ID = heldFixture.data.id;
const SLOW = 60_000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ON_EXPIRY = ['drop', 'charge', 'convert_to_paid', 'queue'];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** URL path of an id (Amadeus order ids hold `%2F`, which must be encoded once more). */
const enc = (id) => encodeURIComponent(id);

/**
 * A backend under test: its handlers, its db and `call(method, path, body?, headers?)`, which
 * resolves one request against the handlers and reads the answer.
 */
function backend(options = {}) {
  const db = options.db ?? createMockDb();
  const base = (options.baseUrl ?? BASE).replace(/\/+$/, '');
  const list = createHandlers({ now: () => CREATED_AT, ...options, db });
  async function send(method, path, body, headers = GUEST) {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const request = new Request(`${base}${path}`, init);
    const response = await getResponse(list, request);
    if (!response) throw new TypeError(`no handler for ${method} ${path}`);
    return response;
  }
  async function call(method, path, body, headers) {
    const res = await send(method, path, body, headers);
    const text = await res.text();
    const type = res.headers.get('content-type');
    return {
      status: res.status,
      type,
      headers: res.headers,
      text,
      body: text && /json/.test(type ?? '') ? JSON.parse(text) : undefined,
    };
  }
  return { db, list, call, send, bookings: db.collection('bookings') };
}

/** A create body for the trip and party of the order fixtures (what the SDK sends). */
function orderBody(meta = {}, data = {}) {
  return {
    data: {
      type: 'flight-order',
      flightOffers: clone(pricingFixture.data.flightOffers),
      travelers: clone(createdFixture.data.travelers),
      contacts: clone(createdFixture.data.contacts),
      ...data,
    },
    meta: {
      itineraryId: 'itn_1',
      consents: { terms: 'v3', fareRules: true },
      ...meta,
    },
  };
}

/** A hold body: the same order with a ticketing agreement and `meta.mode: 'hold'`. */
function holdBody(meta = {}, data = {}) {
  return orderBody(
    { mode: 'hold', ...meta },
    { ticketingAgreement: { option: 'DELAY_TO_QUEUE', delay: '3D' }, ...data }
  );
}

/** A create body for another trip: one traveler on the first one-way offer of the search fixture. */
function otherTripBody(meta = {}) {
  const offer = clone(searchOnewayOut.data[0]);
  offer.travelerPricings = offer.travelerPricings.slice(0, 1);
  return {
    data: {
      type: 'flight-order',
      flightOffers: [offer],
      travelers: [
        {
          id: '1',
          dateOfBirth: '1990-02-03',
          gender: 'FEMALE',
          name: { firstName: 'ASHA', lastName: 'VERMA' },
          contact: { emailAddress: 'asha.verma@example.com' },
        },
      ],
    },
    meta: { itineraryId: 'itn_2', consents: { terms: 'v3', fareRules: true }, ...meta },
  };
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.type).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    status,
    code,
  });
  expect(typeof res.body.title).toBe('string');
  expect(typeof res.body.detail).toBe('string');
  expect(typeof res.body.requestId).toBe('string');
  expect(res.headers.get('x-request-id')).toBe(res.body.requestId);
  return res.body;
}

function expectMoney(m, currency = 'INR') {
  expect(m).toEqual({ amount: expect.stringMatching(/^\d+(\.\d+)?$/), currency });
}

function expectHoldOption(option) {
  expect(Object.keys(option).sort()).toEqual(
    ['fee', 'holdUntil', 'id', 'label', 'onExpiry', 'refundableFee', 'ticketingAgreement'].sort()
  );
  expect(typeof option.id).toBe('string');
  expect(typeof option.label).toBe('string');
  expectMoney(option.fee);
  expect(option.holdUntil).toMatch(ISO);
  expect(typeof option.refundableFee).toBe('boolean');
  expect(ON_EXPIRY).toContain(option.onExpiry);
  expect(['confirm', 'delay_to_queue', 'delay_to_cancel']).toContain(
    option.ticketingAgreement.option
  );
}

function expectDocument(document) {
  expect(typeof document.type).toBe('string');
  expect(typeof document.label).toBe('string');
  expect(typeof document.available).toBe('boolean');
  if (document.available) expect(document.url).toMatch(/^https:\/\//);
  else expect(document.url).toBeUndefined();
}

/**
 * `order` matches the `FlightOrder` definition of an Amadeus spec. The specs declare `format:
 * date-time` on wall-clock fields (`departure.at`, …) that Amadeus fills with local times without a
 * UTC offset (BACKEND-MAPPING C-1): those are accepted, as in test/mock/amadeus-fixtures.test.js.
 */
function expectValidOrder(spec, order) {
  const { errors } = validateAgainst(spec, 'FlightOrder', order);
  const real = errors.filter((e) => !(e.keyword === 'format' && e.params.format === 'date-time'));
  expect(
    real.map((e) => `${e.instancePath} ${e.message}`),
    spec
  ).toEqual([]);
}

// ── routes ───────────────────────────────────────────────────────────────────────────────────────

describe('routes', () => {
  const EXPECTED = [
    `POST ${BASE}${ORDERS}`,
    `GET ${BASE}${ORDERS}/by-reference`,
    `POST ${BASE}${ORDERS}/:id/issuance`,
    `GET ${BASE}${ORDERS}/:id`,
    `PATCH ${BASE}${ORDERS}/:id`,
    `DELETE ${BASE}${ORDERS}/:id`,
    `GET ${BASE}/v1/bookings/:id/documents/:type`,
    `GET ${BASE}/v1/bookings/:id/documents`,
    `POST ${BASE}/v1/bookings/:id/resend`,
    `GET ${BASE}/v1/bookings/:id/timeline`,
    `GET ${BASE}/v1/bookings/:id/stream`,
    `GET ${BASE}/v1/itineraries/:id/hold-options`,
  ];

  it('registers one handler per route of the module, by-reference before the id routes', () => {
    const routes = createHandlers().map((h) => `${h.info.method} ${h.info.path}`);
    expect(routes).toEqual(EXPECTED);
    expect(new Set(routes).size).toBe(routes.length);
    expect(handlers.map((h) => `${h.info.method} ${h.info.path}`)).toEqual(EXPECTED);
  });

  it('covers every booking.* endpoint key', () => {
    const table = createEndpoints().all();
    const routes = new Set(EXPECTED);
    const keys = Object.keys(table).filter((key) => key.startsWith('booking.'));
    expect(keys.length).toBeGreaterThanOrEqual(15);
    for (const key of keys) {
      const pattern = table[key].path.replace(/\{(\w+)\}/g, ':$1');
      expect(routes.has(`${table[key].method} ${BASE}${pattern}`), key).toBe(true);
    }
  });

  it('follows baseUrl and endpoint overrides', async () => {
    const { call } = backend({
      baseUrl: 'https://mock.test/api/',
      endpoints: { 'booking.timeline': '/v9/orders/{id}/history' },
    });
    const created = await call('POST', ORDERS, orderBody());
    expect(created.status).toBe(201);
    const history = await call('GET', `/v9/orders/${enc(FIXTURE_ID)}/history`);
    expect(history.body.data.map((e) => e.type)).toEqual(['created']);
    const docs = await call('GET', `/v1/bookings/${enc(FIXTURE_ID)}/documents`);
    expect(docs.status).toBe(200);
  });

  it('answers 401 without credentials unless requireAuth is off', async () => {
    const strict = backend();
    for (const [method, path] of [
      ['POST', ORDERS],
      ['GET', `${ORDERS}/x`],
      ['GET', `${ORDERS}/by-reference?reference=Q8ZX4M&lastName=SHARMA`],
      ['GET', '/v1/bookings/x/documents'],
      ['GET', '/v1/itineraries/itn_1/hold-options'],
    ]) {
      const res = await strict.call(method, path, method === 'POST' ? orderBody() : undefined, {});
      expectProblem(res, 401, 'UNAUTHENTICATED');
      expect(res.body.reason).toBe('unauthenticated');
    }
    expect(strict.bookings.size).toBe(0);
    for (const headers of [{ Authorization: 'Bearer acc' }, { 'X-Guest-Token': 'g' }]) {
      expect(
        (await strict.call('GET', '/v1/itineraries/itn_1/hold-options', undefined, headers)).status
      ).toBe(200);
    }
    const open = backend({ requireAuth: false });
    expect((await open.call('POST', ORDERS, orderBody(), {})).status).toBe(201);
  });

  it('works through fetch and the MSW server', async () => {
    server.use(...createHandlers({ now: () => CREATED_AT }));
    const res = await fetch(`${BASE}${ORDERS}?issue=false`, {
      method: 'POST',
      headers: { ...GUEST, 'Content-Type': 'application/json', 'Idempotency-Key': 'k-fetch' },
      body: JSON.stringify(orderBody()),
    });
    expect(res.status).toBe(201);
    const order = await res.json();
    expect(order.data).toEqual(createdFixture.data);
    const read = await fetch(`${BASE}${ORDERS}/${enc(order.data.id)}`, { headers: GUEST });
    expect(read.status).toBe(200);
    expect((await read.json()).data.id).toBe(FIXTURE_ID);
  });

  it('applies delayMs to every answer', async () => {
    const { call } = backend({ delayMs: 30 });
    const started = Date.now();
    await call('GET', '/v1/itineraries/itn_1/hold-options');
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});

// ── create / hold ────────────────────────────────────────────────────────────────────────────────

describe('POST /v1/booking/flight-orders', () => {
  it('answers order-created.json as the facade wraps it and stores the order', async () => {
    const { call, bookings } = backend();
    const res = await call('POST', `${ORDERS}?issue=false`, orderBody());
    expect(res.status).toBe(201);
    expect(res.type).toMatch(/^application\/json/);
    // at the clock the fixture was recorded at, the Amadeus part is the fixture itself
    expect(res.body.data).toEqual(createdFixture.data);
    expect(res.body.dictionaries).toEqual(createdFixture.dictionaries);
    expect(res.body.meta).toEqual({
      reference: 'WF-Q8ZX4M',
      createdAt: '2027-10-18T09:12:00Z',
      officeTz: 'Asia/Kolkata',
      availableActions: ['pay_now', 'support'],
    });
    expect([...bookings.keys()]).toEqual([FIXTURE_ID]);
    const record = bookings.get(FIXTURE_ID);
    expect(record).toMatchObject({
      id: FIXTURE_ID,
      status: 'created',
      polls: 0,
      createdAt: '2027-10-18T09:12:00Z',
      reference: 'WF-Q8ZX4M',
      mode: 'create',
      itineraryId: 'itn_1',
    });
    expect(record.order).toEqual(createdFixture.data);
  });

  it(
    'answers orders that are valid Amadeus FlightOrders',
    async () => {
      const { call } = backend({ now: () => Date.parse('2026-12-28T20:30:00Z') });
      const created = await call('POST', ORDERS, orderBody());
      expectValidOrder('FlightCreateOrders', created.body.data);
      const held = await call('POST', ORDERS, holdBody());
      expectValidOrder('FlightOrderManagement', held.body.data);
      const other = await call('POST', ORDERS, otherTripBody());
      expectValidOrder('FlightCreateOrders', other.body.data);
    },
    SLOW
  );

  it('stamps the creation date and the ticketing deadline from the backend clock', async () => {
    // 2026-12-28 20:30 UTC is 2026-12-29 02:00 at the office (Asia/Kolkata)
    const { call } = backend({ now: () => Date.parse('2026-12-28T20:30:00Z') });
    const { body } = await call('POST', ORDERS, orderBody());
    expect(body.data.associatedRecords.map((r) => r.creationDate)).toEqual([
      '2026-12-29T02:00:00.000',
      '2026-12-29T02:00:00.000',
    ]);
    expect(body.data.ticketingAgreement).toEqual({
      option: 'DELAY_TO_CANCEL',
      delay: '1D',
      dateTime: '2026-12-30T00:00:00.000',
      segmentIds: ['2', '11'],
    });
    expect(body.meta.createdAt).toBe('2026-12-28T20:30:00Z');
    expect({ ...body.data, associatedRecords: 0, ticketingAgreement: 0 }).toEqual({
      ...createdFixture.data,
      associatedRecords: 0,
      ticketingAgreement: 0,
    });
    expect(Object.keys(body).sort()).toEqual(['data', 'dictionaries', 'meta']);
  });

  it('answers order-held.json for a hold body', async () => {
    const { call, bookings } = backend({ now: () => HELD_AT });
    const options = await call('GET', '/v1/itineraries/itn_1/hold-options');
    const option = options.body.data.find((o) => o.id === 'hold_paid_72h');
    const res = await call('POST', ORDERS, holdBody({ holdOptionId: option.id }));
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual(heldFixture.data);
    expect(res.body.included).toEqual(heldFixture.included);
    expect(res.body.dictionaries).toEqual(heldFixture.dictionaries);
    expect(res.body.meta).toEqual({
      reference: 'WF-K3PL7R',
      createdAt: '2027-10-18T09:35:00Z',
      officeTz: 'Asia/Kolkata',
      availableActions: ['pay_now', 'support'],
      holdExpiresAt: option.holdUntil,
    });
    expect(option.holdUntil).toBe('2027-10-21T09:35:00Z');
    expect(bookings.get(HELD_ID)).toMatchObject({ status: 'held', mode: 'hold', polls: 0 });
  });

  it('reads the hold terms from the agreement that was sent', async () => {
    const { call } = backend();
    const body = holdBody({}, { ticketingAgreement: { option: 'DELAY_TO_CANCEL', delay: '1D' } });
    const res = await call('POST', ORDERS, body);
    expect(res.body.data.ticketingAgreement).toEqual({
      option: 'DELAY_TO_CANCEL',
      delay: '1D',
      dateTime: '2027-10-19T00:00:00.000',
      segmentIds: ['2', '11'],
    });
    expect(res.body.data.automatedProcess[0].delay).toBe('1D');
    // no option named: the deadline follows the agreement
    expect(res.body.meta.holdExpiresAt).toBe('2027-10-19T09:12:00Z');
    // a ticketing agreement alone makes a hold body when no mode is given
    const bare = { data: holdBody().data };
    const implicit = await backend().call('POST', ORDERS, bare);
    expect(implicit.body.data.id).toBe(HELD_ID);
    const explicit = await backend().call(
      'POST',
      ORDERS,
      orderBody({ mode: 'create' }, { ticketingAgreement: { option: 'DELAY_TO_CANCEL' } })
    );
    expect(explicit.body.data.id).toBe(FIXTURE_ID);
  });

  it('builds the order of another trip from what was sent', async () => {
    const { call, bookings } = backend();
    const sent = otherTripBody();
    const res = await call('POST', ORDERS, sent);
    expect(res.status).toBe(201);
    const order = res.body.data;
    expect(order.type).toBe('flight-order');
    expect(order.travelers).toEqual(sent.data.travelers);
    expect(order.flightOffers).toHaveLength(1);
    expect(order.flightOffers[0].price).toEqual(sent.data.flightOffers[0].price);
    const segments = order.flightOffers[0].itineraries.flatMap((i) => i.segments);
    expect(segments.length).toBeGreaterThan(0);
    for (const segment of segments) {
      expect(segment).toMatchObject({
        bookingStatus: 'CONFIRMED',
        segmentType: 'ACTIVE',
        isFlown: false,
      });
    }
    expect(order.ticketingAgreement.segmentIds).toEqual(segments.map((s) => s.id));
    expect(order.associatedRecords.map((r) => r.originSystemCode)).toEqual(['GDS', '6E']);
    expect(order.formOfPayments).toEqual([{ other: { method: 'CASH', flightOfferIds: ['1'] } }]);
    expect(order.remarks).toBeUndefined();
    expect(res.body.dictionaries).toBeUndefined();
    expect(bookings.get(order.id).template).toBe(false);
  });

  it('replays a request with the same Idempotency-Key and creates nothing', async () => {
    const { call, bookings } = backend();
    const key = { ...GUEST, 'Idempotency-Key': 'booking-abc' };
    const first = await call('POST', ORDERS, orderBody(), key);
    const replay = await call('POST', ORDERS, orderBody(), key);
    expect(replay.status).toBe(201);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(replay.body).toEqual(first.body);
    expect(bookings.size).toBe(1);
    // the key of the body counts when the header is missing
    const viaMeta = await call('POST', ORDERS, orderBody({ idempotencyKey: 'booking-abc' }));
    expect(viaMeta.body.data.id).toBe(first.body.data.id);
    expect(bookings.size).toBe(1);
  });

  it('gives every other order its own id and record locators', async () => {
    const { call, bookings } = backend();
    const ids = new Set();
    const locators = new Set();
    for (const key of ['a', 'b', 'c']) {
      const res = await call('POST', ORDERS, orderBody(), { ...GUEST, 'Idempotency-Key': key });
      ids.add(res.body.data.id);
      for (const record of res.body.data.associatedRecords) {
        expect(record.reference).toMatch(/^[A-Z0-9]{6}$/);
        locators.add(record.reference);
      }
      expect(res.body.meta.reference).toBe(`WF-${res.body.data.associatedRecords[0].reference}`);
    }
    const unkeyed = await call('POST', ORDERS, orderBody());
    ids.add(unkeyed.body.data.id);
    expect(ids.size).toBe(4);
    expect(locators.size).toBe(6);
    expect(bookings.size).toBe(4);
    expect([...ids][0]).toBe(FIXTURE_ID);
    // every id resolves through its URL
    for (const id of ids) expect((await call('GET', `${ORDERS}/${enc(id)}`)).body.data.id).toBe(id);
  });

  it('refuses a body without offers or travelers, or with too many offers', async () => {
    const { call, bookings } = backend();
    const noOffers = await call('POST', ORDERS, orderBody({}, { flightOffers: [] }));
    expectProblem(noOffers, 400, 'VALIDATION_FAILED');
    expect(noOffers.body.errors[0]).toMatchObject({
      code: 32171,
      source: { pointer: '/data/flightOffers' },
    });
    const noTravelers = await call('POST', ORDERS, orderBody({}, { travelers: [] }));
    expectProblem(noTravelers, 400, 'VALIDATION_FAILED');
    expect(noTravelers.body.errors[0].source).toEqual({ pointer: '/data/travelers' });
    const offer = pricingFixture.data.flightOffers[0];
    const many = await call('POST', ORDERS, orderBody({}, { flightOffers: Array(7).fill(offer) }));
    expectProblem(many, 400, 'VALIDATION_FAILED');
    expect(many.body.errors[0].code).toBe(4926);
    expectProblem(await call('POST', ORDERS, undefined), 400, 'VALIDATION_FAILED');
    expect(bookings.size).toBe(0);
  });

  it('answers a price change with what the fare costs now', async () => {
    const { call, bookings } = backend();
    const res = await call('POST', ORDERS, orderBody(), {
      ...GUEST,
      'X-Mock-Scenario': 'price_changed',
    });
    const problem = expectProblem(res, 400, 'PRICE_CHANGED');
    expect(problem.title).toBe('PRICE DISCREPANCY');
    expect(problem.errors).toEqual([
      {
        status: 400,
        code: 37200,
        title: 'PRICE DISCREPANCY',
        detail: 'Current grandTotal price (34411.54) is different from request (32017.54)',
        source: { pointer: '/data/flightOffers/0/price/grandTotal' },
      },
    ]);
    expect(problem.from).toEqual({ amount: '32017.54', currency: 'INR' });
    expect(problem.to).toEqual({ amount: '34411.54', currency: 'INR' });
    expect(problem.itineraryId).toBe('itn_1');
    expect(bookings.size).toBe(0);
  });

  it.each([
    ['37200', 'PRICE_CHANGED', 400, 37200],
    ['PRICE_CHANGED', 'PRICE_CHANGED', 400, 37200],
    ['sold_out', 'SOLD_OUT', 400, 34651],
    ['34651', 'SOLD_OUT', 400, 34651],
    ['withdrawn', 'OFFER_WITHDRAWN', 400, 34107],
    ['failed', 'BOOKING_FAILED', 400, 36870],
    ['error', 'INTERNAL_ERROR', 500, 141],
  ])('produces the %s scenario from the header', async (scenario, code, status, issue) => {
    const { call, bookings } = backend();
    const res = await call('POST', ORDERS, orderBody(), { ...GUEST, 'X-Mock-Scenario': scenario });
    const problem = expectProblem(res, status, code);
    expect(problem.errors[0].code).toBe(issue);
    expect(bookings.size).toBe(0);
  });

  it('selects scenarios through options and request markers', async () => {
    const viaOption = backend({ scenarios: { create: 'sold_out' } });
    const soldOut = expectProblem(
      await viaOption.call('POST', ORDERS, orderBody()),
      400,
      'SOLD_OUT'
    );
    expect(soldOut.reason).toBe('sold_out');
    // the header wins over the option
    expectProblem(
      await viaOption.call('POST', ORDERS, orderBody(), { ...GUEST, 'X-Mock-Scenario': 'failed' }),
      400,
      'BOOKING_FAILED'
    );

    const { call, bookings } = backend();
    const marked = orderBody();
    marked.data.flightOffers[0].id = '1-changed';
    expectProblem(await call('POST', ORDERS, marked), 400, 'PRICE_CHANGED');
    expectProblem(
      await call('POST', ORDERS, orderBody({ itineraryId: 'itn_9-soldout' })),
      400,
      'SOLD_OUT'
    );
    expectProblem(
      await call('POST', ORDERS, orderBody({ itineraryId: 'itn_9-withdrawn' })),
      400,
      'OFFER_WITHDRAWN'
    );
    const failed = expectProblem(
      await call('POST', ORDERS, orderBody({ metadata: { mock: '36870' } })),
      400,
      'BOOKING_FAILED'
    );
    expect(failed.stage).toBe('create');
    expect(bookings.size).toBe(0);
    expect((await call('POST', ORDERS, orderBody({ metadata: { campaign: 'x' } }))).status).toBe(
      201
    );
  });

  it('refuses a hold that is not allowed or names an unknown option', async () => {
    const { call, bookings } = backend();
    const refused = expectProblem(
      await call('POST', ORDERS, holdBody(), { ...GUEST, 'X-Mock-Scenario': 'hold_not_allowed' }),
      422,
      'HOLD_NOT_ALLOWED'
    );
    expect(refused).toMatchObject({
      stage: 'hold',
      recoverable: false,
      suggestedAction: 'retry_payment',
    });
    const instant = holdBody();
    instant.data.flightOffers[0].instantTicketingRequired = true;
    expectProblem(await call('POST', ORDERS, instant), 422, 'HOLD_NOT_ALLOWED');
    const unknown = expectProblem(
      await call('POST', ORDERS, holdBody({ holdOptionId: 'hold_nope' })),
      422,
      'VALIDATION_FAILED'
    );
    expect(unknown.errors[0].source).toEqual({ pointer: '/meta/holdOptionId' });
    expect(bookings.size).toBe(0);
    // the same offer can still be booked to be paid at once
    const pay = { data: { ...instant.data, ticketingAgreement: undefined } };
    expect((await call('POST', ORDERS, pay)).status).toBe(201);
  });
});

// ── read / ticketing ─────────────────────────────────────────────────────────────────────────────

describe('GET /v1/booking/flight-orders/{id}', () => {
  it('moves a created order to ticketed on the second poll (order-ticketed.json)', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    const first = await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual(createdFixture.data);
    expect(first.body.data.tickets).toBeUndefined();
    expect(bookings.get(FIXTURE_ID)).toMatchObject({ status: 'created', polls: 1 });

    const second = await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    expect(second.body.data).toEqual(ticketedFixture.data);
    expect(second.body.dictionaries).toEqual(ticketedFixture.dictionaries);
    expect(second.body.meta.availableActions).toContain('download_eticket');
    expect(second.body.meta.reference).toBe('WF-Q8ZX4M');
    expect(bookings.get(FIXTURE_ID)).toMatchObject({ status: 'ticketed', polls: 2 });

    const third = await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    expect(third.body.data).toEqual(ticketedFixture.data);
    expect(bookings.get(FIXTURE_ID).polls).toBe(3);
  });

  it(
    'answers a ticketed order that is a valid FlightOrder',
    async () => {
      const { call } = backend({ ticketAfterPolls: 1 });
      await call('POST', ORDERS, orderBody());
      const { body } = await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
      expect(body.data.tickets).toHaveLength(4);
      expectValidOrder('FlightOrderManagement', body.data);
    },
    SLOW
  );

  it('tickets every traveler of another trip with generated documents', async () => {
    const { call } = backend({ ticketAfterPolls: 1 });
    const created = await call('POST', ORDERS, otherTripBody());
    const id = created.body.data.id;
    const { body } = await call('GET', `${ORDERS}/${enc(id)}`);
    const segmentIds = body.data.flightOffers[0].itineraries
      .flatMap((i) => i.segments)
      .map((s) => s.id);
    expect(body.data.tickets).toEqual([
      {
        documentType: 'ETICKET',
        documentNumber: expect.stringMatching(/^098214\d{7}$/),
        documentStatus: 'ISSUED',
        travelerId: '1',
        segmentIds,
      },
    ]);
    expect(body.data.flightOffers[0].fareRules).toBeUndefined();
  });

  it('keeps a held order held, and honours ticketAfterPolls', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, holdBody());
    for (let i = 0; i < 4; i += 1) {
      const res = await call('GET', `${ORDERS}/${enc(HELD_ID)}`);
      expect(res.body.data.tickets).toBeUndefined();
      expect(res.body.meta.holdExpiresAt).toMatch(ISO);
    }
    expect(bookings.get(HELD_ID)).toMatchObject({ status: 'held', polls: 4 });

    const never = backend({ ticketAfterPolls: 0 });
    await never.call('POST', ORDERS, orderBody());
    for (let i = 0; i < 4; i += 1) await never.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    expect(never.bookings.get(FIXTURE_ID).status).toBe('created');

    const slow = backend({ ticketAfterPolls: 3 });
    await slow.call('POST', ORDERS, orderBody());
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      await slow.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
      statuses.push(slow.bookings.get(FIXTURE_ID).status);
    }
    expect(statuses).toEqual(['created', 'created', 'ticketed', 'ticketed']);
  });

  it('produces the ticketing scenarios', async () => {
    const stuck = backend({ scenarios: { ticketing: 'never' } });
    await stuck.call('POST', ORDERS, orderBody());
    for (let i = 0; i < 3; i += 1) await stuck.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    expect(stuck.bookings.get(FIXTURE_ID).status).toBe('created');

    const failing = backend({ scenarios: { ticketing: 'failed' } });
    await failing.call('POST', ORDERS, orderBody());
    await failing.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    const failed = await failing.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    expect(failed.status).toBe(200);
    const segments = failed.body.data.flightOffers[0].itineraries.flatMap((i) => i.segments);
    expect(segments.map((s) => s.bookingStatus)).toEqual(['DENIED', 'DENIED']);
    expect(failed.body.data.tickets).toBeUndefined();
    expect(failed.body.meta.failure).toEqual({
      code: 'BOOKING_FAILED',
      message: expect.any(String),
      recoverable: false,
      suggestedAction: 'contact_support',
    });
    expect(failed.body.meta.availableActions).toEqual(['support']);
    expect(failing.bookings.get(FIXTURE_ID).status).toBe('failed');

    const partial = backend();
    await partial.call('POST', ORDERS, orderBody());
    const headers = { ...GUEST, 'X-Mock-Scenario': 'partial' };
    await partial.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`, undefined, headers);
    const some = await partial.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`, undefined, headers);
    expect(some.body.data.tickets.map((t) => t.travelerId)).toEqual(['1']);
    expect(partial.bookings.get(FIXTURE_ID).status).toBe('partially_ticketed');

    const broken = await partial.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`, undefined, {
      ...GUEST,
      'X-Mock-Scenario': 'error',
    });
    expectProblem(broken, 500, 'INTERNAL_ERROR');
  });

  it('answers 404 for an order nobody knows', async () => {
    const { call } = backend();
    for (const [method, path] of [
      ['GET', `${ORDERS}/nope`],
      ['PATCH', `${ORDERS}/nope`],
      ['DELETE', `${ORDERS}/nope`],
      ['POST', `${ORDERS}/nope/issuance`],
      ['GET', '/v1/bookings/nope/documents'],
      ['GET', '/v1/bookings/nope/documents/eticket'],
      ['POST', '/v1/bookings/nope/resend'],
      ['GET', '/v1/bookings/nope/timeline'],
      ['GET', '/v1/bookings/nope/stream'],
    ]) {
      const res = await call(
        method,
        path,
        method === 'GET' || method === 'DELETE' ? undefined : {}
      );
      const problem = expectProblem(res, 404, 'NOT_FOUND');
      expect(problem.errors[0].code, `${method} ${path}`).toBe(1797);
    }
  });
});

// ── issuance ─────────────────────────────────────────────────────────────────────────────────────

describe('POST /v1/booking/flight-orders/{id}/issuance', () => {
  it('tickets the order at once and answers issuance.json', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    const res = await call('POST', `${ORDERS}/${enc(FIXTURE_ID)}/issuance`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(issuanceFixture.data);
    expect(res.body.dictionaries).toEqual(issuanceFixture.dictionaries);
    expect(res.body.meta.availableActions).toContain('download_eticket');
    expect(bookings.get(FIXTURE_ID).status).toBe('ticketed');
    // issuing again changes nothing
    const again = await call('POST', `${ORDERS}/${enc(FIXTURE_ID)}/issuance`, {
      data: { formOfPayments: [{ other: { method: 'CASH' } }] },
    });
    expect(again.body.data).toEqual(issuanceFixture.data);
    expect((await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`)).body.data).toEqual(
      ticketedFixture.data
    );
  });

  it(
    'answers a valid FlightOrder',
    async () => {
      const { call } = backend();
      await call('POST', ORDERS, orderBody());
      const { body } = await call('POST', `${ORDERS}/${enc(FIXTURE_ID)}/issuance`);
      expectValidOrder('FlightOrderIssue', body.data);
    },
    SLOW
  );

  it('tickets a held order and drops its hold deadline', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, holdBody());
    const res = await call('POST', `${ORDERS}/${enc(HELD_ID)}/issuance`);
    expect(res.body.data.tickets).toHaveLength(4);
    expect(res.body.data.id).toBe(HELD_ID);
    expect(res.body.meta.holdExpiresAt).toBeUndefined();
    expect(bookings.get(HELD_ID).status).toBe('ticketed');
  });

  it('produces the issuance scenarios', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    const path = `${ORDERS}/${enc(FIXTURE_ID)}/issuance`;
    const scenario = (name) => ({ ...GUEST, 'X-Mock-Scenario': name });

    const refused = expectProblem(
      await call('POST', path, {}, scenario('ticketing_failed')),
      400,
      'BOOKING_FAILED'
    );
    expect(refused.stage).toBe('ticketing');
    expect(refused.errors[0].code).toBe(9112);
    expectProblem(await call('POST', path, {}, scenario('error')), 500, 'INTERNAL_ERROR');

    const locked = expectProblem(await call('POST', path, {}, scenario('locked')), 409, 'CONFLICT');
    expect(locked.retryable).toBe(true);
    expect(locked.errors[0].code).toBe(2552);
    expect(bookings.get(FIXTURE_ID).status).toBe('created');

    const pending = await call('POST', path, {}, scenario('pending'));
    expect(pending.status).toBe(200);
    expect(pending.body.data.tickets).toBeUndefined();

    // the lock is answered once per order: the next attempt goes through
    const second = await call('POST', path, {}, scenario('locked'));
    expect(second.status).toBe(200);
    expect(second.body.data.tickets).toHaveLength(4);

    const always = backend({ scenarios: { issuance: 'locked_always' } });
    await always.call('POST', ORDERS, orderBody());
    for (let i = 0; i < 3; i += 1)
      expectProblem(await always.call('POST', path, {}), 409, 'CONFLICT');

    const partial = backend({ scenarios: { issuance: 'partial' } });
    await partial.call('POST', ORDERS, orderBody());
    expect((await partial.call('POST', path, {})).body.data.tickets).toHaveLength(1);
    expect(partial.bookings.get(FIXTURE_ID).status).toBe('partially_ticketed');
  });

  it('refuses to issue an order that failed', async () => {
    const { call } = backend({ scenarios: { ticketing: 'failed' }, ticketAfterPolls: 1 });
    await call('POST', ORDERS, orderBody());
    await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    const res = await call('POST', `${ORDERS}/${enc(FIXTURE_ID)}/issuance`, {});
    expect(expectProblem(res, 400, 'BOOKING_FAILED').stage).toBe('ticketing');
  });
});

// ── patch / delete ───────────────────────────────────────────────────────────────────────────────

describe('PATCH and DELETE /v1/booking/flight-orders/{id}', () => {
  it('merges travelers, contacts, remarks and traveler pricings', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    const path = `${ORDERS}/${enc(FIXTURE_ID)}`;
    const documents = [{ documentType: 'PASSPORT', number: 'N1234567', expiryDate: '2033-01-01' }];
    const pricings = clone(createdFixture.data.flightOffers[0].travelerPricings);
    pricings[0].fareDetailsBySegment[0].additionalServices = { chargeableSeatNumber: '12C' };
    const res = await call('PATCH', path, {
      data: {
        type: 'flight-order',
        id: FIXTURE_ID,
        travelers: [{ id: '2', documents }],
        contacts: [{ purpose: 'STANDARD', emailAddress: 'new@example.com' }],
        remarks: { general: [{ subType: 'GENERAL_MISCELLANEOUS', text: 'WINDOW SEAT PLEASE' }] },
        flightOffers: [{ id: '1', travelerPricings: pricings }],
      },
    });
    expect(res.status).toBe(200);
    const order = res.body.data;
    expect(order.travelers[1]).toEqual({ ...createdFixture.data.travelers[1], documents });
    expect(order.travelers[0]).toEqual(createdFixture.data.travelers[0]);
    expect(order.contacts).toEqual([{ purpose: 'STANDARD', emailAddress: 'new@example.com' }]);
    expect(order.remarks.general).toEqual([
      ...createdFixture.data.remarks.general,
      { subType: 'GENERAL_MISCELLANEOUS', text: 'WINDOW SEAT PLEASE' },
    ]);
    expect(order.remarks.airline).toEqual(createdFixture.data.remarks.airline);
    expect(order.flightOffers[0].travelerPricings).toEqual(pricings);
    expect(order.flightOffers[0].itineraries).toEqual(
      createdFixture.data.flightOffers[0].itineraries
    );
    // the change is kept
    expect((await call('GET', path)).body.data.contacts).toEqual(order.contacts);
    expect(bookings.get(FIXTURE_ID).events.map((e) => e.type)).toEqual(['created', 'changed']);
  });

  it('refuses an empty patch, an unknown traveler and a locked order', async () => {
    const { call } = backend();
    await call('POST', ORDERS, orderBody());
    const path = `${ORDERS}/${enc(FIXTURE_ID)}`;
    const empty = expectProblem(
      await call('PATCH', path, { data: { type: 'flight-order' } }),
      400,
      'VALIDATION_FAILED'
    );
    expect(empty.errors[0].code).toBe(32171);
    const unknown = expectProblem(
      await call('PATCH', path, { data: { travelers: [{ id: '1' }, { id: '9', documents: [] }] } }),
      400,
      'VALIDATION_FAILED'
    );
    expect(unknown.errors[0]).toMatchObject({
      code: 4926,
      source: { pointer: '/data/travelers/1/id' },
    });
    const locked = await call(
      'PATCH',
      path,
      { data: { contacts: [] } },
      { ...GUEST, 'X-Mock-Scenario': 'locked' }
    );
    expect(expectProblem(locked, 409, 'CONFLICT').retryable).toBe(true);
    expect((await call('GET', path)).body.data.contacts).toEqual(createdFixture.data.contacts);
  });

  it('deletes an order: 204, then 404, the record staying for the trips routes', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    const path = `${ORDERS}/${enc(FIXTURE_ID)}`;
    const res = await call('DELETE', path);
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    const record = bookings.get(FIXTURE_ID);
    expect(record).toMatchObject({ status: 'cancelled', deleted: true });
    const segments = record.order.flightOffers[0].itineraries.flatMap((i) => i.segments);
    expect(segments.map((s) => s.bookingStatus)).toEqual(['CANCELLED', 'CANCELLED']);
    expect(record.events.map((e) => e.type)).toEqual(['created', 'cancelled']);
    expectProblem(await call('GET', path), 404, 'NOT_FOUND');
    expectProblem(await call('DELETE', path), 404, 'NOT_FOUND');
    expectProblem(await call('POST', `${path}/issuance`, {}), 404, 'NOT_FOUND');
    expectProblem(await call('GET', `/v1/bookings/${enc(FIXTURE_ID)}/timeline`), 404, 'NOT_FOUND');
    // its idempotency key no longer replays it: the same request books again
    const again = await call('POST', ORDERS, orderBody());
    expect(again.status).toBe(201);
    expect(again.body.data.id).not.toBe(FIXTURE_ID);
  });

  it('voids the tickets of a ticketed order that is deleted', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    await call('POST', `${ORDERS}/${enc(FIXTURE_ID)}/issuance`, {});
    expect((await call('DELETE', `${ORDERS}/${enc(FIXTURE_ID)}`)).status).toBe(204);
    expect(bookings.get(FIXTURE_ID).order.tickets.map((t) => t.documentStatus)).toEqual(
      Array(4).fill('VOID')
    );
  });
});

// ── by reference ─────────────────────────────────────────────────────────────────────────────────

describe('GET /v1/booking/flight-orders/by-reference', () => {
  const lookup = (params) =>
    `${ORDERS}/by-reference?${new URLSearchParams({ originSystemCode: 'GDS', ...params })}`;

  it('answers order-by-reference.json for the fixture booking and registers it', async () => {
    const { call, bookings } = backend();
    const res = await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(byReferenceFixture.data);
    expect(res.body.dictionaries).toEqual(byReferenceFixture.dictionaries);
    expect(res.body.meta).toEqual({
      count: 1,
      links: { self: `${BASE}${lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' })}` },
      reference: 'WF-Q8ZX4M',
      createdAt: '2027-10-18T09:12:00Z',
      officeTz: 'Asia/Kolkata',
      availableActions: expect.arrayContaining(['download_eticket', 'change', 'cancel']),
      accessToken: expect.stringMatching(/^bkt_\d+$/),
      accessTokenExpiresAt: '2027-10-18T10:12:00Z',
    });
    expect(bookings.get(FIXTURE_ID)).toMatchObject({ status: 'ticketed', polls: 0 });
    // its other routes work now, with the scoped token alone
    const token = { 'X-Booking-Token': res.body.meta.accessToken };
    const docs = await call('GET', `/v1/bookings/${enc(FIXTURE_ID)}/documents`, undefined, token);
    expect(docs.body.data).toEqual(documentsFixture);
    const timeline = await call(
      'GET',
      `/v1/bookings/${enc(FIXTURE_ID)}/timeline`,
      undefined,
      token
    );
    expect(timeline.body.data).toEqual(timelineFixture);
    const read = await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`, undefined, token);
    expect(read.body.data).toEqual(ticketedFixture.data);
  });

  it(
    'answers orders that are valid FlightOrders',
    async () => {
      const { call } = backend();
      const res = await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
      expectValidOrder('GetFlightOrderByRecordLocator', res.body.data[0]);
    },
    SLOW
  );

  it('matches the reference and the name whatever their case, and checks the e-mail', async () => {
    const { call } = backend();
    for (const params of [
      { reference: 'q8zx4m', lastName: 'sharma' },
      { reference: 'WF-Q8ZX4M', lastName: ' Sharma ' },
      { reference: 'Q8ZX4M', lastName: 'SHARMA', email: 'Rohan.Sharma@example.com' },
    ]) {
      const res = await call('GET', lookup(params));
      expect(res.status, JSON.stringify(params)).toBe(200);
      expect(res.body.data[0].id).toBe(FIXTURE_ID);
    }
    const wrongMail = await call(
      'GET',
      lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA', email: 'someone@example.com' })
    );
    expectProblem(wrongMail, 404, 'NOT_FOUND');
  });

  it('finds an order of this backend in its current state', async () => {
    const { call } = backend();
    const created = await call('POST', ORDERS, otherTripBody());
    const pnr = created.body.data.associatedRecords[0].reference;
    const airline = created.body.data.associatedRecords[1].reference;
    const res = await call('GET', lookup({ reference: pnr, lastName: 'verma' }));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([created.body.data]);
    expect(res.body.meta.count).toBe(1);
    expect(res.body.meta.reference).toBe(`WF-${pnr}`);
    expect(res.body.dictionaries).toBeUndefined();
    // an airline locator is not a GDS record
    expectProblem(
      await call('GET', lookup({ reference: airline, lastName: 'verma' })),
      404,
      'NOT_FOUND'
    );
    const anySystem = await call(
      'GET',
      `${ORDERS}/by-reference?reference=${airline}&lastName=verma`
    );
    expect(anySystem.body.data[0].id).toBe(created.body.data.id);
    // the fixture booking is not served once its id is taken by an order of this backend
    const own = backend();
    await own.call('POST', ORDERS, orderBody());
    const mine = await own.call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
    expect(mine.body.data[0].tickets).toBeUndefined();
  });

  it('answers 404 for a wrong name or an unknown reference, 400 without them', async () => {
    const { call, bookings } = backend();
    expectProblem(
      await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'KAPOOR' })),
      404,
      'NOT_FOUND'
    );
    expectProblem(
      await call('GET', lookup({ reference: 'ZZZ999', lastName: 'SHARMA' })),
      404,
      'NOT_FOUND'
    );
    expect(bookings.size).toBe(0);
    const noReference = expectProblem(
      await call('GET', lookup({ lastName: 'SHARMA' })),
      400,
      'VALIDATION_FAILED'
    );
    expect(noReference.errors[0]).toMatchObject({
      code: 32171,
      source: { parameter: 'reference' },
    });
    const noName = expectProblem(
      await call('GET', lookup({ reference: 'Q8ZX4M' })),
      400,
      'VALIDATION_FAILED'
    );
    expect(noName.errors[0].source).toEqual({ parameter: 'lastName' });
  });

  it('rate-limits repeated failures and produces the lookup scenarios', async () => {
    const { call } = backend();
    for (let i = 0; i < 5; i += 1) {
      expectProblem(
        await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'NOPE' })),
        404,
        'NOT_FOUND'
      );
    }
    const limited = await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(limited.body.retryAfter).toBe(60);

    const fresh = backend();
    const scenario = (name) => ({ ...GUEST, 'X-Mock-Scenario': name });
    const path = lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' });
    expectProblem(
      await fresh.call('GET', path, undefined, scenario('rate_limited')),
      429,
      'RATE_LIMITED'
    );
    expectProblem(
      await fresh.call('GET', path, undefined, scenario('error')),
      500,
      'INTERNAL_ERROR'
    );
    const empty = await fresh.call('GET', path, undefined, scenario('empty'));
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ meta: { count: 0, links: { self: `${BASE}${path}` } }, data: [] });
    // a success resets the failure count
    for (let i = 0; i < 4; i += 1)
      await fresh.call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'NOPE' }));
    expect((await fresh.call('GET', path)).status).toBe(200);
    for (let i = 0; i < 4; i += 1)
      await fresh.call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'NOPE' }));
    expect((await fresh.call('GET', path)).status).toBe(200);
  });

  it('lifts the lookup lock after a minute on the backend clock', async () => {
    let clock = CREATED_AT;
    const { call, db } = backend({ now: () => clock });
    const wrong = lookup({ reference: 'Q8ZX4M', lastName: 'NOPE' });
    const right = lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' });
    for (let i = 0; i < 5; i += 1) expectProblem(await call('GET', wrong), 404, 'NOT_FOUND');
    // locked: even the right name is refused, and a refused lookup is not one more failure
    clock += 20_000;
    const locked = await call('GET', right);
    expectProblem(locked, 429, 'RATE_LIMITED');
    expect(locked.headers.get('retry-after')).toBe('40');
    expect(locked.body.retryAfter).toBe(40);
    expect(db.collection('booking.lookups').get('failed')).toBe(5);
    clock += 39_000;
    expect((await call('GET', right)).headers.get('retry-after')).toBe('1');
    // a minute after the fifth failure the count starts again
    clock += 1000;
    const found = await call('GET', right);
    expect(found.status).toBe(200);
    expect(found.body.data[0].id).toBe(FIXTURE_ID);
    expect(db.collection('booking.lookups').get('failed')).toBe(0);
    for (let i = 0; i < 4; i += 1) expectProblem(await call('GET', wrong), 404, 'NOT_FOUND');
    expect((await call('GET', right)).status).toBe(200);
  });

  it('scopes a token to the booking it was granted for', async () => {
    const { call } = backend();
    const other = await call('POST', ORDERS, otherTripBody());
    const found = await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
    const token = { 'X-Booking-Token': found.body.meta.accessToken };
    const foreign = await call('GET', `${ORDERS}/${enc(other.body.data.id)}`, undefined, token);
    expect(expectProblem(foreign, 403, 'FORBIDDEN').reason).toBe('forbidden');
    const forged = await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`, undefined, {
      'X-Booking-Token': 'bkt_x',
    });
    expectProblem(forged, 403, 'FORBIDDEN');
    expect((await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`, undefined, token)).status).toBe(200);
    // a session credential is not narrowed by a stale token
    const both = { ...GUEST, 'X-Booking-Token': 'bkt_x' };
    expect(
      (await call('GET', `${ORDERS}/${enc(other.body.data.id)}`, undefined, both)).status
    ).toBe(200);
  });

  it('accepts a scoped token for the routes of its booking only, and until it expires', async () => {
    let clock = CREATED_AT;
    const { call, bookings } = backend({ now: () => clock });
    const found = await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
    expect(found.body.meta.accessTokenExpiresAt).toBe('2027-10-18T10:12:00Z');
    const token = { 'X-Booking-Token': found.body.meta.accessToken };
    const order = `${ORDERS}/${enc(FIXTURE_ID)}`;
    const own = `/v1/bookings/${enc(FIXTURE_ID)}`;

    // it is no session: nothing can be created, looked up or priced for a hold with it
    const size = bookings.size;
    for (const [method, path, body] of [
      ['POST', ORDERS, otherTripBody()],
      ['GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' })],
      ['GET', '/v1/itineraries/itn_1/hold-options'],
    ]) {
      const res = await call(method, path, body, token);
      expect(expectProblem(res, 401, 'UNAUTHENTICATED').reason).toBe('unauthenticated');
    }
    expect(bookings.size).toBe(size);

    // every route of the booking takes it
    for (const [method, path, body] of [
      ['GET', order],
      ['GET', `${own}/documents`],
      ['GET', `${own}/documents/eticket`],
      ['GET', `${own}/timeline`],
      ['GET', `${own}/stream`],
      ['POST', `${own}/resend`, {}],
      ['PATCH', order, { data: { type: 'flight-order', remarks: { general: [] } } }],
    ]) {
      const res = await call(method, path, body, token);
      expect(res.status, `${method} ${path}`).toBeLessThan(300);
    }

    // until it expires, an hour after the lookup
    clock += 60 * 60 * 1000 - 1;
    expect((await call('GET', order, undefined, token)).status).toBe(200);
    clock += 1;
    const expired = await call('GET', `${own}/documents`, undefined, token);
    expect(expectProblem(expired, 403, 'FORBIDDEN').reason).toBe('token_expired');
    expect(
      expectProblem(await call('DELETE', order, undefined, token), 403, 'FORBIDDEN').reason
    ).toBe('token_expired');
    expect(bookings.get(FIXTURE_ID).deleted).toBeUndefined();
    // a new lookup grants a new one
    const again = await call('GET', lookup({ reference: 'Q8ZX4M', lastName: 'SHARMA' }));
    expect(again.body.meta.accessToken).not.toBe(found.body.meta.accessToken);
    const renewed = { 'X-Booking-Token': again.body.meta.accessToken };
    expect((await call('GET', order, undefined, renewed)).status).toBe(200);
  });
});

// ── documents, resend, timeline, stream ──────────────────────────────────────────────────────────

describe('booking sub-routes', () => {
  it('lists documents that become available once the order is ticketed', async () => {
    const { call } = backend();
    await call('POST', ORDERS, orderBody());
    const path = `/v1/bookings/${enc(FIXTURE_ID)}/documents`;
    const before = await call('GET', path);
    expect(before.status).toBe(200);
    expect(before.body.data).toEqual([
      { type: 'eticket', label: 'E-ticket', available: false },
      { type: 'invoice', label: 'Tax invoice', available: false },
      { type: 'gst_invoice', label: 'GST invoice', available: false },
      { type: 'receipt', label: 'Payment receipt', available: false },
    ]);
    before.body.data.forEach(expectDocument);
    await call('POST', `${ORDERS}/${enc(FIXTURE_ID)}/issuance`, {});
    const after = await call('GET', path);
    expect(after.body.data).toEqual(documentsFixture);
    after.body.data.forEach(expectDocument);
    expect(after.body.data.filter((d) => d.type === 'eticket').map((d) => d.passengerId)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
  });

  it('leaves the GST invoice out of a booking without an invoice contact', async () => {
    const { call } = backend();
    const created = await call('POST', ORDERS, otherTripBody());
    const id = created.body.data.id;
    await call('POST', `${ORDERS}/${enc(id)}/issuance`, {});
    const { body } = await call('GET', `/v1/bookings/${enc(id)}/documents`);
    expect(body.data.map((d) => d.type)).toEqual(['eticket', 'invoice', 'receipt']);
    expect(body.data[0].url).toBe(`${BASE}/v1/bookings/${enc(id)}/documents/eticket`);
  });

  it('downloads a document as a PDF once it is ready', async () => {
    const { call } = backend();
    await call('POST', ORDERS, orderBody());
    const path = `/v1/bookings/${enc(FIXTURE_ID)}/documents`;
    const early = await call('GET', `${path}/eticket`);
    expect(expectProblem(early, 409, 'CONFLICT').retryable).toBe(true);
    expectProblem(await call('GET', `${path}/visa_letter`), 404, 'NOT_FOUND');
    await call('POST', `${ORDERS}/${enc(FIXTURE_ID)}/issuance`, {});
    for (const type of ['eticket', 'invoice', 'gst_invoice', 'receipt']) {
      const res = await call('GET', `${path}/${type}`);
      expect(res.status).toBe(200);
      expect(res.type).toBe('application/pdf');
      expect(res.headers.get('content-disposition')).toBe(
        `attachment; filename="${type}-WF-Q8ZX4M.pdf"`
      );
      expect(res.text.startsWith('%PDF-1.4')).toBe(true);
      expect(res.text).toContain(type);
    }
  });

  it('sends the confirmation again, to the contact or to what is given', async () => {
    const { call, bookings } = backend({ now: () => Date.parse('2027-10-18T09:30:00Z') });
    await call('POST', ORDERS, orderBody());
    const path = `/v1/bookings/${enc(FIXTURE_ID)}/resend`;
    const plain = await call('POST', path, {});
    expect(plain.status).toBe(202);
    expect(plain.body.data).toEqual({
      sent: true,
      channel: 'email',
      sentTo: 'r***********@example.com',
      at: '2027-10-18T09:30:00Z',
    });
    const other = await call('POST', path, { email: 'priya@example.org' });
    expect(other.body.data).toMatchObject({ channel: 'email', sentTo: 'p****@example.org' });
    const sms = await call('POST', path, { phone: { countryCode: '91', number: '9811012345' } });
    expect(sms.body.data).toMatchObject({ channel: 'sms', sentTo: '**********45' });
    expect(bookings.get(FIXTURE_ID).resends).toBe(3);
    // the fourth one is one too many
    const limited = await call('POST', path, { channel: 'whatsapp' });
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('60');
    const generous = backend({ maxResends: 1 });
    await generous.call('POST', ORDERS, orderBody());
    const viaContact = await generous.call('POST', path, { channel: 'whatsapp' });
    expect(viaContact.body.data).toMatchObject({ channel: 'whatsapp', sentTo: '**********45' });
    expectProblem(await generous.call('POST', path, {}), 429, 'RATE_LIMITED');
  });

  it('refuses a malformed resend request', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    const path = `/v1/bookings/${enc(FIXTURE_ID)}/resend`;
    const res = await call('POST', path, { email: 'not-an-email', phone: '12', channel: 'pigeon' });
    const problem = expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(problem.errors.map((e) => e.source.pointer)).toEqual(['/channel', '/email', '/phone']);
    expect(bookings.get(FIXTURE_ID).resends).toBe(0);
    // nothing to send an SMS to on a booking without a phone
    const bare = await call('POST', ORDERS, otherTripBody());
    const none = await call('POST', `/v1/bookings/${enc(bare.body.data.id)}/resend`, {
      channel: 'sms',
    });
    expect(expectProblem(none, 422, 'VALIDATION_FAILED').errors[0].source).toEqual({
      pointer: '/phone',
    });
  });

  it('keeps a timeline of what happened to the booking', async () => {
    let clock = CREATED_AT;
    const { call } = backend({ now: () => clock });
    await call('POST', ORDERS, holdBody());
    const path = `/v1/bookings/${enc(HELD_ID)}/timeline`;
    const start = await call('GET', path);
    expect(start.body.data).toEqual([
      { at: '2027-10-18T09:12:00Z', type: 'created', detail: 'Booking created' },
      { at: '2027-10-18T09:12:00Z', type: 'held', detail: 'Booking placed on hold' },
    ]);
    clock += 60_000;
    await call('POST', `/v1/bookings/${enc(HELD_ID)}/resend`, {});
    clock += 60_000;
    await call('PATCH', `${ORDERS}/${enc(HELD_ID)}`, {
      data: { contacts: createdFixture.data.contacts },
    });
    clock += 60_000;
    await call('POST', `${ORDERS}/${enc(HELD_ID)}/issuance`, {});
    const end = await call('GET', path);
    expect(end.body.data.map((e) => [e.at.slice(11, 16), e.type])).toEqual([
      ['09:12', 'created'],
      ['09:12', 'held'],
      ['09:13', 'confirmation_resent'],
      ['09:14', 'changed'],
      ['09:15', 'paid'],
      ['09:15', 'ticketed'],
    ]);
    for (const entry of end.body.data) {
      expect(Object.keys(entry)).toEqual(['at', 'type', 'detail']);
      expect(entry.at).toMatch(ISO);
      expect(entry.detail.length).toBeGreaterThan(0);
    }
  });

  it('streams the order until it is ticketed', async () => {
    const { call, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    const res = await call('GET', `/v1/bookings/${enc(FIXTURE_ID)}/stream`);
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/event-stream');
    const frames = res.text
      .trim()
      .split('\n\n')
      .map((frame) => {
        const [event, data] = frame.split('\n');
        return {
          event: event.replace('event: ', ''),
          data: JSON.parse(data.replace('data: ', '')),
        };
      });
    expect(frames.map((f) => f.event)).toEqual(['booking', 'booking', 'end']);
    expect(frames[0].data.data).toEqual(createdFixture.data);
    expect(frames[1].data.data).toEqual(ticketedFixture.data);
    expect(frames[1].data.meta.reference).toBe('WF-Q8ZX4M');
    expect(bookings.get(FIXTURE_ID).status).toBe('ticketed');
    // nothing more to wait for: one frame, then the end
    const again = await call('GET', `/v1/bookings/${enc(FIXTURE_ID)}/stream`);
    expect(again.text.match(/^event: /gm)).toEqual(['event: ', 'event: ']);

    const stuck = backend({ scenarios: { ticketing: 'never' } });
    await stuck.call('POST', ORDERS, orderBody());
    const quiet = await stuck.call('GET', `/v1/bookings/${enc(FIXTURE_ID)}/stream`);
    expect(quiet.text.match(/^event: \w+/gm)).toEqual(['event: booking', 'event: end']);
    expect(stuck.bookings.get(FIXTURE_ID).status).toBe('created');
  });
});

// ── hold options ─────────────────────────────────────────────────────────────────────────────────

describe('GET /v1/itineraries/{id}/hold-options', () => {
  it('offers the fixture options, measured from the backend clock', async () => {
    const { call } = backend();
    const res = await call('GET', '/v1/itineraries/itn_1/hold-options');
    expect(res.status).toBe(200);
    // at the fixture clock the answer is the fixture
    expect(res.body.data).toEqual(holdOptionsFixture);
    expect(res.body.meta).toEqual({ allowed: true, freeUntil: '2027-10-19T09:12:00Z' });
    res.body.data.forEach(expectHoldOption);

    const later = backend({ now: () => Date.parse('2026-12-28T20:30:00Z') });
    const { body } = await later.call('GET', '/v1/itineraries/itn_1/hold-options');
    expect(body.data.map((o) => [o.id, o.holdUntil])).toEqual([
      ['hold_free_24h', '2026-12-29T20:30:00Z'],
      ['hold_paid_72h', '2026-12-31T20:30:00Z'],
      ['hold_paid_7d', '2027-01-04T20:30:00Z'],
    ]);
    body.data.forEach(expectHoldOption);
  });

  it('decides per itinerary whether a hold is offered', async () => {
    const { call } = backend();
    const scenario = (name) => ({ ...GUEST, 'X-Mock-Scenario': name });
    const none = await call(
      'GET',
      '/v1/itineraries/itn_1/hold-options',
      undefined,
      scenario('none')
    );
    expect(none.body).toEqual({ data: [], meta: { allowed: false } });
    const marked = await call('GET', '/v1/itineraries/itn_7-nohold/hold-options');
    expect(marked.body).toEqual({ data: [], meta: { allowed: false } });
    const free = await call(
      'GET',
      '/v1/itineraries/itn_1/hold-options',
      undefined,
      scenario('free')
    );
    expect(free.body.data.map((o) => o.id)).toEqual(['hold_free_24h']);
    expectProblem(await call('GET', '/v1/itineraries/itn_missing/hold-options'), 404, 'NOT_FOUND');
    const expired = await call('GET', '/v1/itineraries/itn_expired/hold-options');
    expect(expectProblem(expired, 410, 'ITINERARY_EXPIRED').itineraryId).toBe('itn_expired');

    const custom = backend({
      holdOptions: [{ ...holdOptionsFixture[0], id: 'hold_2h', holdUntil: '2027-10-18T11:12:00Z' }],
      scenarios: { holdOptions: 'free' },
    });
    const { body } = await custom.call('GET', '/v1/itineraries/itn_1/hold-options');
    expect(body.data.map((o) => [o.id, o.holdUntil])).toEqual([
      ['hold_2h', '2027-10-18T11:12:00Z'],
    ]);
  });

  it('reads the cart of a shared db: instant ticketing and the ticketing deadline', async () => {
    const db = createMockDb();
    const offer = clone(pricingFixture.data.flightOffers[0]);
    db.collection('itineraries').set('itn_gds', {
      id: 'itn_gds',
      status: 'active',
      offers: [{ id: 'o1', raw: offer }],
    });
    db.collection('itineraries').set('itn_instant', {
      itinerary: { id: 'itn_instant', offers: [{ ...offer, instantTicketingRequired: true }] },
    });
    db.collection('itineraries').set('itn_old', { id: 'itn_old', status: 'expired', offers: [] });
    db.collection('itineraries').set('itn_late', {
      id: 'itn_late',
      status: 'active',
      offers: [],
      expiresAt: '2027-10-18T09:11:00Z',
    });
    const { call } = backend({ db });
    // lastTicketingDate 2027-10-21: the seven-day hold would outlast it
    const capped = await call('GET', '/v1/itineraries/itn_gds/hold-options');
    expect(capped.body.data.map((o) => o.id)).toEqual(['hold_free_24h', 'hold_paid_72h']);
    const instant = await call('GET', '/v1/itineraries/itn_instant/hold-options');
    expect(instant.body).toEqual({ data: [], meta: { allowed: false } });
    for (const id of ['itn_old', 'itn_late']) {
      expectProblem(
        await call('GET', `/v1/itineraries/${id}/hold-options`),
        410,
        'ITINERARY_EXPIRED'
      );
    }
    // a hold must name an option that was offered for the itinerary
    const refused = await call(
      'POST',
      ORDERS,
      holdBody({ itineraryId: 'itn_gds', holdOptionId: 'hold_paid_7d' })
    );
    expectProblem(refused, 422, 'VALIDATION_FAILED');
    const held = await call(
      'POST',
      ORDERS,
      holdBody({ itineraryId: 'itn_gds', holdOptionId: 'hold_paid_72h' })
    );
    expect(held.body.meta.holdExpiresAt).toBe('2027-10-21T09:12:00Z');
  });
});

// ── state ────────────────────────────────────────────────────────────────────────────────────────

describe('state', () => {
  it('keeps each backend to itself', async () => {
    const a = backend();
    const b = backend();
    await a.call('POST', ORDERS, orderBody());
    expect(a.bookings.size).toBe(1);
    expect(b.bookings.size).toBe(0);
    expectProblem(await b.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`), 404, 'NOT_FOUND');
  });

  it('shares bookings, idempotency keys and tokens through options.db', async () => {
    const db = createMockDb({ now: () => CREATED_AT });
    const a = backend({ db, baseUrl: 'https://a.test' });
    const b = backend({ db, baseUrl: 'https://b.test', now: undefined });
    const key = { ...GUEST, 'Idempotency-Key': 'shared-key' };
    const created = await a.call('POST', ORDERS, orderBody(), key);
    expect(created.body.data).toEqual(createdFixture.data);
    // the other backend sees the order, replays its key and advances the same record
    expect(
      (await b.call('POST', ORDERS, orderBody(), key)).headers.get('idempotent-replayed')
    ).toBe('true');
    expect((await b.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`)).body.data).toEqual(
      createdFixture.data
    );
    expect((await a.call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`)).body.data).toEqual(
      ticketedFixture.data
    );
    expect(db.collection('bookings').get(FIXTURE_ID)).toMatchObject({
      status: 'ticketed',
      polls: 2,
    });
    const found = await a.call('GET', `${ORDERS}/by-reference?reference=Q8ZX4M&lastName=SHARMA`);
    const token = { 'X-Booking-Token': found.body.meta.accessToken };
    expect(
      (await b.call('GET', `/v1/bookings/${enc(FIXTURE_ID)}/documents`, undefined, token)).status
    ).toBe(200);
    expect(db.has('booking.idempotency')).toBe(true);
    expect(db.has('booking.tokens')).toBe(true);
  });

  it('serves records another handlers file changed or added', async () => {
    const { call, db, bookings } = backend();
    await call('POST', ORDERS, orderBody());
    // the trips routes may update `status`
    bookings.get(FIXTURE_ID).status = 'cancelled';
    const cancelled = await call('GET', `${ORDERS}/${enc(FIXTURE_ID)}`);
    expect(cancelled.status).toBe(200);
    // the order does not show it: the facade states the status
    expect(cancelled.body.meta.status).toBe('cancelled');
    expect(cancelled.body.meta.availableActions).toEqual(['support']);
    expect(cancelled.body.data.tickets).toBeUndefined();
    // a bare record, as the header of src/mock/db.js describes it
    db.collection('bookings').set('ord_x', {
      id: 'ord_x',
      order: { ...clone(heldFixture.data), id: 'ord_x' },
      status: 'created',
      polls: 0,
      createdAt: '2027-10-18T09:12:00Z',
    });
    expect((await call('GET', `${ORDERS}/ord_x`)).body.meta).toEqual({
      createdAt: '2027-10-18T09:12:00Z',
      officeTz: 'Asia/Kolkata',
      availableActions: ['pay_now', 'support'],
    });
    const ticketed = await call('GET', `${ORDERS}/ord_x`);
    expect(ticketed.body.data.tickets).toHaveLength(4);
    expect((await call('GET', '/v1/bookings/ord_x/timeline')).body.data.map((e) => e.type)).toEqual(
      ['paid', 'ticketed']
    );
    db.reset();
    expectProblem(await call('GET', `${ORDERS}/ord_x`), 404, 'NOT_FOUND');
  });

  it('leaves officeTz out when asked to', async () => {
    const { call } = backend({ officeTz: false });
    const { body } = await call('POST', ORDERS, orderBody());
    expect(body.meta).toEqual({
      reference: 'WF-Q8ZX4M',
      createdAt: '2027-10-18T09:12:00Z',
      availableActions: ['pay_now', 'support'],
    });
  });
});
