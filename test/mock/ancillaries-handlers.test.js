// MSW handlers of the ancillaries backend: every route of the module answers with valid shapes, the
// backend is stateful (also through a shared db), prices are exact decimals that are never counted
// twice, and the documented error scenarios are produced. It must not reach a real backend or rely
// on state another test left behind (every test installs its own handlers).
import { describe, it, expect } from 'vitest';
import { getResponse } from 'msw';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/ancillaries.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import itineraryFixture from '../../src/mock/fixtures/ancillaries/itinerary.json';
import catalogFixture from '../../src/mock/fixtures/ancillaries/catalog.json';
import seatMapFixture from '../../src/mock/fixtures/ancillaries/seatmap.json';

const BASE = 'https://api.ota.com';
const GUEST = { 'X-Guest-Token': 'gt_test' };
const ITN = '/v1/itineraries/itn_1';
const BKG = '/v1/bookings/bkg_1';
const PAX_TYPES = ['ADT', 'CHD', 'INF', 'INS', 'YTH', 'SRC', 'STU'];
const SCOPES = ['per_passenger', 'per_passenger_segment', 'per_passenger_slice', 'per_booking'];
const CABINS = ['economy', 'premium_economy', 'business', 'first'];
const PROTECTION_TYPES = [
  'price_drop',
  'cfar',
  'flexible_ticket',
  'zero_cancellation',
  'disruption_guarantee',
  'baggage_protection',
  'price_lock',
];

/**
 * Send one request to the handlers registered on the MSW server and read the answer. By default the
 * request is resolved in process (`getResponse`, same handlers and precedence as the server): MSW 3
 * intercepts at the socket level and a long run of requests on one kept-alive socket trips Node's
 * listener-leak warning. `callReal` goes through `fetch` and the server itself.
 * @returns {Promise<{ status: number, type: string|null, body: any, requestId: string|null }>}
 */
async function call(method, path, body, headers = GUEST, send = dispatch) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await send(`${BASE}${path}`, init);
  const text = await res.text();
  return {
    status: res.status,
    type: res.headers.get('content-type'),
    requestId: res.headers.get('x-request-id'),
    body: text ? JSON.parse(text) : undefined,
  };
}

async function dispatch(url, init) {
  const request = new Request(url, init);
  const response = await getResponse(server.listHandlers(), request);
  if (!response) throw new TypeError(`no handler for ${request.method} ${request.url}`);
  return response;
}

function callReal(method, path, body, headers = GUEST) {
  return call(method, path, body, headers, fetch);
}

function use(options) {
  const created = createHandlers(options);
  server.use(...created);
  return created;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// ── shape checks (src/types.js) ──────────────────────────────────────────────────────────────────

function expectMoney(m, currency = 'INR') {
  expect(m).toEqual({ amount: expect.stringMatching(/^\d+(\.\d+)?$/), currency });
}

function expectOnlyKeys(value, keys) {
  expect(Object.keys(value).filter((k) => !keys.includes(k))).toEqual([]);
}

function expectService(s, currency) {
  expectOnlyKeys(s, [
    'id',
    'type',
    'code',
    'label',
    'description',
    'price',
    'scope',
    'maxQuantity',
    'eligiblePassengerTypes',
    'segmentId',
    'sliceId',
    'meta',
  ]);
  expect(typeof s.id).toBe('string');
  expect(typeof s.type).toBe('string');
  expect(typeof s.label).toBe('string');
  expectMoney(s.price, currency);
  expect(SCOPES).toContain(s.scope);
  if (s.maxQuantity !== undefined) expect(Number.isInteger(s.maxQuantity)).toBe(true);
  for (const t of s.eligiblePassengerTypes || []) expect(PAX_TYPES).toContain(t);
}

function expectSelection(s, currency) {
  expectOnlyKeys(s, [
    'id',
    'serviceId',
    'type',
    'passengerId',
    'segmentId',
    'sliceId',
    'quantity',
    'price',
    'detail',
  ]);
  expect(typeof s.id).toBe('string');
  expect(typeof s.serviceId).toBe('string');
  expect(typeof s.type).toBe('string');
  expect(Number.isInteger(s.quantity) && s.quantity >= 1).toBe(true);
  expectMoney(s.price, currency);
}

function expectSeatMap(map, segmentId, currency) {
  expectOnlyKeys(map, ['segmentId', 'aircraft', 'cabins', 'legend']);
  expect(map.segmentId).toBe(segmentId);
  expect(map.cabins.length).toBeGreaterThan(0);
  for (const cabin of map.cabins) {
    expectOnlyKeys(cabin, ['cabin', 'deck', 'columns', 'rows']);
    expect(CABINS).toContain(cabin.cabin);
    expect(cabin.columns.every((c) => typeof c === 'string')).toBe(true);
    for (const row of cabin.rows) {
      expectOnlyKeys(row, ['number', 'seats', 'exitRow', 'wing']);
      expect(Number.isInteger(row.number)).toBe(true);
      expect(row.seats.map((s) => s.number)).toEqual(cabin.columns.map((c) => `${row.number}${c}`));
      for (const seat of row.seats) {
        expectOnlyKeys(seat, [
          'number',
          'available',
          'price',
          'characteristics',
          'restrictions',
          'selectedBy',
        ]);
        expect(typeof seat.available).toBe('boolean');
        expect(Array.isArray(seat.characteristics)).toBe(true);
        if (seat.price) expectMoney(seat.price, currency);
      }
    }
  }
  for (const entry of map.legend) {
    expect(entry).toEqual({ code: expect.any(String), label: expect.any(String) });
  }
}

function expectCart(cart, { id, status = 'active', currency = 'INR' } = {}) {
  if (id) expect(cart.id).toBe(id);
  expect(cart.status).toBe(status);
  expect(Array.isArray(cart.offers)).toBe(true);
  expect(Array.isArray(cart.slots)).toBe(true);
  expect(Array.isArray(cart.ancillaries)).toBe(true);
  cart.ancillaries.forEach((s) => expectSelection(s, currency));
  for (const key of ['total', 'base', 'taxes', 'fees', 'perPax', 'ancillaries']) {
    expectMoney(cart.price[key], currency);
  }
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.type).toContain('application/problem+json');
  expect(res.body).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    title: expect.any(String),
    status,
    detail: expect.any(String),
    code,
    requestId: expect.any(String),
  });
  expect(res.requestId).toBe(res.body.requestId);
}

function seatOf(map, number) {
  for (const cabin of map.cabins) {
    for (const row of cabin.rows) {
      const seat = row.seats.find((s) => s.number === number);
      if (seat) return { seat, row, cabin };
    }
  }
  return undefined;
}

// ── tests ────────────────────────────────────────────────────────────────────────────────────────

describe('mock/handlers/ancillaries — route table', () => {
  it('exports a default handler set and a factory that returns fresh handlers', () => {
    expect(Array.isArray(handlers)).toBe(true);
    const a = createHandlers();
    const b = createHandlers({});
    expect(a).not.toBe(b);
    // 14 routes per kind of cart (itinerary + booking), each registered once
    expect(a).toHaveLength(28);
    expect(handlers).toHaveLength(28);
    const seen = new Set(a.map((h) => `${h.info.method} ${h.info.path}`));
    expect(seen.size).toBe(28);
  });

  it('answers every ancillaries.* endpoint key of the table, for a cart and for a booking', async () => {
    use();
    const endpoints = createEndpoints();
    // the keys of a cart before purchase (the table may or may not list the post-booking twins)
    const keys = Object.keys(endpoints.all()).filter(
      (k) => k.startsWith('ancillaries.') && !k.endsWith('ForBooking')
    );
    expect(keys).toHaveLength(14);
    expect(endpoints.has('ancillaries.catalogForBooking')).toBe(true);
    const bodies = {
      'ancillaries.add': { serviceId: 'svc_carbon' },
      'ancillaries.seats.select': { segmentId: 'seg_1', passengerId: 'pax_1', seatNumber: '13A' },
      'ancillaries.seats.autoAssign': {},
      'ancillaries.insurance.add': { quoteId: 'ins_basic' },
      'ancillaries.insurance.decline': undefined,
      'ancillaries.protections.add': { id: 'prot_flex' },
    };
    const queries = {
      'ancillaries.seats.unselect': '?segmentId=seg_1&passengerId=pax_1',
      'ancillaries.protections.remove': '?id=prot_flex',
    };
    for (const key of keys) {
      const { method } = endpoints.all()[key];
      let selectionId = 'none';
      if (key === 'ancillaries.remove') {
        const added = await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_transfer' });
        selectionId = added.body.data.ancillaries.find((s) => s.serviceId === 'svc_transfer').id;
      }
      const path = endpoints.get(key, { id: 'itn_1', selectionId, segmentId: 'seg_1' });
      const res = await call(method, `${path}${queries[key] || ''}`, bodies[key]);
      expect([200, 201], `${key} → ${res.status}`).toContain(res.status);
      expect(res.type).toContain('application/json');
      expect(res.body).toHaveProperty('data');
    }
    // the same routes exist under /v1/bookings/{id}
    const forBooking = [
      ['GET', `${BKG}/ancillaries`],
      ['POST', `${BKG}/ancillaries`, { serviceId: 'svc_transfer' }],
      ['DELETE', `${BKG}/ancillaries?type=airport_transfer`],
      ['GET', `${BKG}/seatmaps/seg_2`],
      ['POST', `${BKG}/seats`, { segmentId: 'seg_2', passengerId: 'pax_2', seatNumber: '14C' }],
      ['DELETE', `${BKG}/seats?segmentId=seg_2&passengerId=pax_2`],
      ['POST', `${BKG}/seats/auto`, { segmentIds: ['seg_3'] }],
      ['GET', `${BKG}/insurance`],
      ['POST', `${BKG}/insurance`, { quoteId: 'ins_plus' }],
      ['DELETE', `${BKG}/insurance`],
      ['POST', `${BKG}/insurance/decline`],
      ['POST', `${BKG}/protections`, { id: 'prot_cfar' }],
      ['DELETE', `${BKG}/protections?id=prot_cfar`],
    ];
    for (const [method, path, body] of forBooking) {
      const res = await call(method, path, body);
      expect([200, 201], `${method} ${path} → ${res.status}`).toContain(res.status);
    }
    const added = await call('POST', `${BKG}/ancillaries`, { serviceId: 'svc_carbon' });
    const removed = await call('DELETE', `${BKG}/ancillaries/${added.body.data.ancillaries[0].id}`);
    expect(removed.status).toBe(200);
  });

  it('answers through the MSW server itself (fetch)', async () => {
    use();
    const catalog = await callReal('GET', `${ITN}/ancillaries`);
    expect(catalog.status).toBe(200);
    expect(catalog.type).toContain('application/json');
    const seat = await callReal('POST', `${ITN}/seats`, {
      segmentId: 'seg_1',
      passengerId: 'pax_2',
      seatNumber: '13A',
    });
    expect(seat.status).toBe(201);
    expectCart(seat.body.data, { id: 'itn_1' });
    expectProblem(
      await callReal('POST', `${ITN}/seats`, {
        segmentId: 'seg_1',
        passengerId: 'pax_2',
        seatNumber: '12A',
      }),
      409,
      'SEAT_TAKEN'
    );
    const released = await callReal('DELETE', `${ITN}/seats?segmentId=seg_1&passengerId=pax_2`);
    expect(released.body.data.ancillaries).toEqual([]);
  });

  it('listens on a custom origin and on overridden endpoint paths', async () => {
    use({
      baseUrl: 'https://mock.example/',
      endpoints: {
        'ancillaries.catalog': '/api/carts/{id}/extras',
        'ancillaries.seats.mapForBooking': '/api/orders/{id}/seats/{segmentId}',
      },
    });
    const init = { headers: GUEST };
    const catalog = await fetch('https://mock.example/api/carts/itn_9/extras', init);
    expect(catalog.status).toBe(200);
    const map = await fetch('https://mock.example/api/orders/bkg_9/seats/seg_3', init);
    expect((await map.json()).data.segmentId).toBe('seg_3');
    const untouched = await fetch('https://mock.example/v1/itineraries/itn_9/insurance', init);
    expect(untouched.status).toBe(200);
  });

  it('requires a guest or user session unless requireAuth is off', async () => {
    use();
    expectProblem(
      await callReal('GET', `${ITN}/ancillaries`, undefined, {}),
      401,
      'UNAUTHENTICATED'
    );
    expectProblem(
      await callReal('POST', `${BKG}/seats`, { segmentId: 'seg_1' }, {}),
      401,
      'UNAUTHENTICATED'
    );
    const bearer = await callReal('GET', `${ITN}/ancillaries`, undefined, {
      Authorization: 'Bearer acc_test',
    });
    expect(bearer.status).toBe(200);
    server.resetHandlers();
    use({ requireAuth: false });
    expect((await callReal('GET', `${ITN}/ancillaries`, undefined, {})).status).toBe(200);
  });

  it('delays every answer by delayMs', async () => {
    use({ delayMs: 40 });
    const started = Date.now();
    const res = await callReal('GET', `${ITN}/insurance`);
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });
});

describe('mock/handlers/ancillaries — catalogue and seat maps', () => {
  it('serves the catalogue of a cart with valid shapes', async () => {
    use();
    const res = await call('GET', `${ITN}/ancillaries`);
    expect(res.status).toBe(200);
    const catalog = res.body.data;
    expectOnlyKeys(catalog, [
      'services',
      'seatMapsAvailable',
      'insurance',
      'protections',
      'bundles',
    ]);
    expect(catalog.services).toHaveLength(catalogFixture.services.length);
    catalog.services.forEach((s) => expectService(s, 'INR'));
    catalog.bundles.forEach((s) => expectService(s, 'INR'));
    expect(catalog.bundles.every((b) => b.type === 'bundle')).toBe(true);
    expect(new Set(catalog.services.map((s) => s.type))).toEqual(
      new Set([
        'baggage',
        'cabin_baggage',
        'meal',
        'priority_boarding',
        'fast_track',
        'lounge',
        'wifi',
        'carbon_offset',
        'airport_transfer',
      ])
    );
    expect(catalog.seatMapsAvailable).toEqual(['seg_1', 'seg_2', 'seg_3']);
    for (const p of catalog.protections) {
      expectOnlyKeys(p, [
        'id',
        'type',
        'label',
        'price',
        'terms',
        'termsUrl',
        'refundPct',
        'windowHours',
      ]);
      expect(PROTECTION_TYPES).toContain(p.type);
      expect(typeof p.terms).toBe('string');
      expectMoney(p.price);
    }
    expect(catalog.protections).toHaveLength(5);
    for (const q of catalog.insurance) {
      expectOnlyKeys(q, ['id', 'provider', 'plan', 'price', 'perPax', 'coverage', 'termsUrl']);
      expectMoney(q.price);
      expectMoney(q.perPax);
      expect(q.coverage.length).toBeGreaterThan(0);
      expect(q.termsUrl).toMatch(/^https:\/\//);
    }
    // four travelers on the demo cart: price = perPax × 4
    expect(catalog.insurance.map((q) => [q.id, q.perPax.amount, q.price.amount])).toEqual([
      ['ins_basic', '199.00', '796.00'],
      ['ins_plus', '449.00', '1796.00'],
    ]);
    expect(res.body.meta).toEqual({ insurance: { decision: 'pending', required: false } });
  });

  it('serves a seat map with two cabins, an exit row and seats taken by others', async () => {
    use();
    const res = await call('GET', `${ITN}/seatmaps/seg_2`);
    expect(res.status).toBe(200);
    const map = res.body.data;
    expectSeatMap(map, 'seg_2', 'INR');
    expect(map.cabins.map((c) => c.cabin)).toEqual(['business', 'economy']);
    expect(map.aircraft).toEqual({ code: '32N', name: 'Airbus A320neo' });
    const exitRows = map.cabins.flatMap((c) => c.rows).filter((r) => r.exitRow);
    expect(exitRows.map((r) => r.number)).toEqual([12]);
    expect(exitRows[0].seats.every((s) => s.restrictions.includes('no_child'))).toBe(true);
    const all = map.cabins.flatMap((c) => c.rows).flatMap((r) => r.seats);
    expect(all.filter((s) => !s.available).map((s) => s.number)).toEqual([
      '2D',
      '10C',
      '11B',
      '12F',
      '13D',
      '14A',
      '14B',
    ]);
    expect(seatOf(map, '12A').seat.available).toBe(true);
    expect(seatOf(map, '1A').seat.restrictions).toEqual(['adult_only']);
    expect(all.some((s) => s.selectedBy !== undefined)).toBe(false);
    // the fixture itself is never mutated
    expect(seatMapFixture.segmentId).toBe('seg_1');
  });

  it('answers 404 for a segment that is not on the cart', async () => {
    use();
    expectProblem(await call('GET', `${ITN}/seatmaps/seg_nope`), 404, 'NOT_FOUND');
  });
});

describe('mock/handlers/ancillaries — seats', () => {
  it('selects, replaces and releases a seat, re-pricing the cart each time', async () => {
    use();
    const first = await call('POST', `${ITN}/seats`, {
      segmentId: 'seg_1',
      passengerId: 'pax_1',
      seatNumber: '10A',
    });
    expect(first.status).toBe(201);
    expectCart(first.body.data, { id: 'itn_1' });
    expect(first.body.data.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'seat',
        type: 'seat',
        passengerId: 'pax_1',
        segmentId: 'seg_1',
        quantity: 1,
        price: { amount: '600.00', currency: 'INR' },
        detail: '10A',
      },
    ]);
    expect(first.body.data.price.ancillaries).toEqual({ amount: '600.00', currency: 'INR' });
    expect(first.body.data.price.total).toEqual({ amount: '32000.00', currency: 'INR' });
    expect(first.body.data.price.base).toEqual(itineraryFixture.price.base);

    let map = (await call('GET', `${ITN}/seatmaps/seg_1`)).body.data;
    expect(seatOf(map, '10A').seat).toMatchObject({ available: false, selectedBy: 'pax_1' });
    // the other segments are untouched
    map = (await call('GET', `${ITN}/seatmaps/seg_2`)).body.data;
    expect(seatOf(map, '10A').seat.available).toBe(true);

    // a free standard seat costs nothing; one seat per traveler per segment (replace)
    const second = await call('POST', `${ITN}/seats`, {
      segmentId: 'seg_1',
      passengerId: 'trv_1',
      seatNumber: '13a',
    });
    expect(second.body.data.ancillaries).toHaveLength(1);
    expect(second.body.data.ancillaries[0]).toMatchObject({
      detail: '13A',
      passengerId: 'pax_1',
      price: { amount: '0.00', currency: 'INR' },
    });
    expect(second.body.data.price.total).toEqual(itineraryFixture.price.total);
    map = (await call('GET', `${ITN}/seatmaps/seg_1`)).body.data;
    expect(seatOf(map, '10A').seat.available).toBe(true);
    expect(seatOf(map, '10A').seat.selectedBy).toBeUndefined();

    const released = await call('DELETE', `${ITN}/seats?segmentId=seg_1&passengerId=pax_1`);
    expect(released.status).toBe(200);
    expect(released.body.data.ancillaries).toEqual([]);
    // releasing again is harmless
    expect((await call('DELETE', `${ITN}/seats?segmentId=seg_1&passengerId=pax_1`)).status).toBe(
      200
    );
  });

  it('answers 409 SEAT_TAKEN for seat 12A, always, and shows it taken afterwards', async () => {
    use();
    const body = { segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '12A' };
    const conflict = await call('POST', `${ITN}/seats`, body);
    expectProblem(conflict, 409, 'SEAT_TAKEN');
    expect(conflict.body).toMatchObject({ segmentId: 'seg_1', seatNumber: '12A' });
    const map = (await call('GET', `${ITN}/seatmaps/seg_1`)).body.data;
    expect(seatOf(map, '12A').seat.available).toBe(false);
    expect(seatOf(map, '12A').seat.selectedBy).toBeUndefined();
    expectProblem(await call('POST', `${ITN}/seats`, body), 409, 'SEAT_TAKEN');
    expect((await call('GET', `${ITN}/ancillaries`)).status).toBe(200);
    // on another segment the map still shows it free until someone tries
    const other = (await call('GET', `${ITN}/seatmaps/seg_3`)).body.data;
    expect(seatOf(other, '12A').seat.available).toBe(true);
  });

  it('answers 409 for a seat somebody else holds, including another traveler of the cart', async () => {
    use({ takenSeats: [] });
    expectProblem(
      await call('POST', `${ITN}/seats`, {
        segmentId: 'seg_1',
        passengerId: 'pax_1',
        seatNumber: '10C',
      }),
      409,
      'SEAT_TAKEN'
    );
    // with takenSeats: [] seat 12A is an ordinary seat
    const exit = await call('POST', `${ITN}/seats`, {
      segmentId: 'seg_2',
      passengerId: 'pax_2',
      seatNumber: '12A',
    });
    expect(exit.status).toBe(201);
    const mine = await call('POST', `${ITN}/seats`, {
      segmentId: 'seg_1',
      passengerId: 'pax_1',
      seatNumber: '13A',
    });
    expect(mine.status).toBe(201);
    expectProblem(
      await call('POST', `${ITN}/seats`, {
        segmentId: 'seg_1',
        passengerId: 'pax_2',
        seatNumber: '13A',
      }),
      409,
      'SEAT_TAKEN'
    );
    // the holder may ask for the same seat again
    const again = await call('POST', `${ITN}/seats`, {
      segmentId: 'seg_1',
      passengerId: 'pax_1',
      seatNumber: '13A',
    });
    expect(again.status).toBe(201);
    expect(again.body.data.ancillaries.map((s) => [s.passengerId, s.segmentId, s.detail])).toEqual([
      ['pax_2', 'seg_2', '12A'],
      ['pax_1', 'seg_1', '13A'],
    ]);
  });

  it('frees a seat a fellow traveler held as soon as it is given back', async () => {
    const db = createMockDb();
    use({ db });
    const seat = (passengerId, seatNumber) =>
      call('POST', `${ITN}/seats`, { segmentId: 'seg_1', passengerId, seatNumber });
    expect((await seat('pax_1', '13A')).status).toBe(201);
    expectProblem(await seat('pax_2', '13A'), 409, 'SEAT_TAKEN');
    // refused, but not lost: nobody outside the cart holds it
    expect(db.collection('ancillaries.carts').get('itn_1').conflicts).toEqual({});
    let map = (await call('GET', `${ITN}/seatmaps/seg_1`)).body.data;
    expect(seatOf(map, '13A').seat).toMatchObject({ available: false, selectedBy: 'pax_1' });
    // pax_1 moves on: the seat is free for pax_2
    expect((await seat('pax_1', '13B')).status).toBe(201);
    map = (await call('GET', `${ITN}/seatmaps/seg_1`)).body.data;
    expect(seatOf(map, '13A').seat.available).toBe(true);
    expect(seatOf(map, '13A').seat.selectedBy).toBeUndefined();
    const taken = await seat('pax_2', '13A');
    expect(taken.status).toBe(201);
    expect(taken.body.data.ancillaries.map((s) => [s.passengerId, s.detail])).toEqual([
      ['pax_1', '13B'],
      ['pax_2', '13A'],
    ]);
    // a seat somebody outside the cart took (10C in the fixture) stays lost
    expectProblem(await seat('pax_2', '10C'), 409, 'SEAT_TAKEN');
    expect(db.collection('ancillaries.carts').get('itn_1').conflicts).toEqual({ seg_1: ['10C'] });
  });

  it('validates a seat request (422 with errors[])', async () => {
    use();
    const cases = [
      [{ passengerId: 'pax_1', seatNumber: '13A' }, '/segmentId'],
      [{ segmentId: 'seg_x', passengerId: 'pax_1', seatNumber: '13A' }, '/segmentId'],
      [{ segmentId: 'seg_1', seatNumber: '13A' }, '/passengerId'],
      [{ segmentId: 'seg_1', passengerId: 'pax_9', seatNumber: '13A' }, '/passengerId'],
      [{ segmentId: 'seg_1', passengerId: 'pax_1' }, '/seatNumber'],
      [{ segmentId: 'seg_1', passengerId: 'pax_1', seatNumber: '99Z' }, '/seatNumber'],
      // lap infant, child in the exit row, child on an adult-only seat, adult with a lap infant
      [{ segmentId: 'seg_1', passengerId: 'pax_4', seatNumber: '13A' }, '/seatNumber'],
      [{ segmentId: 'seg_1', passengerId: 'pax_3', seatNumber: '12B' }, '/seatNumber'],
      [{ segmentId: 'seg_1', passengerId: 'pax_3', seatNumber: '1A' }, '/seatNumber'],
      [{ segmentId: 'seg_1', passengerId: 'pax_1', seatNumber: '12B' }, '/seatNumber'],
    ];
    for (const [body, pointer] of cases) {
      const res = await call('POST', `${ITN}/seats`, body);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.body.errors).toEqual([
        { code: expect.any(String), detail: expect.any(String), source: { pointer } },
      ]);
    }
    const missing = await call('DELETE', `${ITN}/seats?segmentId=seg_1`);
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(missing.body.errors[0].source).toEqual({ parameter: 'passengerId' });
    expect((await call('GET', `${ITN}/ancillaries`)).status).toBe(200);
  });

  it('auto-assigns standard seats to everyone who can hold one', async () => {
    use();
    const res = await call('POST', `${ITN}/seats/auto`, {});
    expect(res.status).toBe(200);
    const seats = res.body.data.ancillaries;
    // 3 seated travelers (the lap infant gets none) × 3 segments
    expect(seats).toHaveLength(9);
    expect(seats.every((s) => s.type === 'seat' && s.price.amount === '0.00')).toBe(true);
    expect(new Set(seats.map((s) => s.passengerId))).toEqual(new Set(['pax_1', 'pax_2', 'pax_3']));
    for (const segmentId of ['seg_1', 'seg_2', 'seg_3']) {
      const mine = seats.filter((s) => s.segmentId === segmentId).map((s) => s.detail);
      // together: one row; never the exit row, a paid or a restricted seat
      expect(mine).toEqual(['11C', '11D', '11E']);
    }
    // travelers who already hold a seat keep it
    const again = await call('POST', `${ITN}/seats/auto`, { preference: 'window' });
    expect(again.body.data.ancillaries.map((s) => s.id)).toEqual(seats.map((s) => s.id));
  });

  it('honours segmentIds, together: false and the seat preference', async () => {
    use();
    const windows = await call('POST', `${ITN}/seats/auto`, {
      segmentIds: ['seg_2'],
      together: false,
      preference: 'window',
    });
    expect(windows.body.data.ancillaries.map((s) => [s.segmentId, s.detail])).toEqual([
      ['seg_2', '13A'],
      ['seg_2', '13F'],
      ['seg_2', '14F'],
    ]);
    const aisles = await call('POST', `${ITN}/seats/auto`, {
      segmentIds: ['seg_3'],
      together: true,
      preference: 'aisle',
    });
    expect(
      aisles.body.data.ancillaries.filter((s) => s.segmentId === 'seg_3').map((s) => s.detail)
    ).toEqual(['11C', '11D', '11E']);
    expectProblem(
      await call('POST', `${ITN}/seats/auto`, { preference: 'sunroof' }),
      422,
      'VALIDATION_FAILED'
    );
    expectProblem(
      await call('POST', `${ITN}/seats/auto`, { segmentIds: [] }),
      422,
      'VALIDATION_FAILED'
    );
    expectProblem(
      await call('POST', `${ITN}/seats/auto`, { segmentIds: ['seg_x'] }),
      422,
      'VALIDATION_FAILED'
    );
  });
});

describe('mock/handlers/ancillaries — generic selections', () => {
  it('adds services by scope and re-prices the cart', async () => {
    use();
    const bag = await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'bag_15',
      passengerId: 'pax_1',
      sliceId: 'slc_1',
    });
    expect(bag.status).toBe(201);
    expectCart(bag.body.data, { id: 'itn_1' });
    expect(bag.body.data.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'bag_15',
        type: 'baggage',
        passengerId: 'pax_1',
        sliceId: 'slc_1',
        quantity: 1,
        price: { amount: '1200.00', currency: 'INR' },
        detail: 'Extra checked bag, 15 kg',
      },
    ]);
    const meal = await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'meal_veg',
      passengerId: 'trv_2',
      segmentId: 'seg_2',
    });
    expect(meal.body.data.ancillaries[1]).toMatchObject({
      type: 'meal',
      passengerId: 'pax_2',
      segmentId: 'seg_2',
    });
    const offset = await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_carbon' });
    expect(offset.body.data.ancillaries[2]).toMatchObject({ type: 'carbon_offset', quantity: 1 });
    expect(offset.body.data.ancillaries[2].passengerId).toBeUndefined();
    expect(offset.body.data.price.ancillaries.amount).toBe('1700.00');
    expect(offset.body.data.price.total.amount).toBe('33100.00');
  });

  it('adds up quantities of the same service and enforces maxQuantity', async () => {
    use();
    const wifi = { serviceId: 'svc_wifi', passengerId: 'pax_1', segmentId: 'seg_1' };
    const one = await call('POST', `${ITN}/ancillaries`, wifi);
    const two = await call('POST', `${ITN}/ancillaries`, wifi);
    expect(two.body.data.ancillaries).toHaveLength(1);
    expect(two.body.data.ancillaries[0]).toMatchObject({
      id: one.body.data.ancillaries[0].id,
      quantity: 2,
      price: { amount: '800.00', currency: 'INR' },
    });
    const three = await call('POST', `${ITN}/ancillaries`, wifi);
    expectProblem(three, 422, 'VALIDATION_FAILED');
    expect(three.body.errors[0]).toMatchObject({
      code: 'max_quantity',
      source: { pointer: '/quantity' },
    });
    expectProblem(
      await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_transfer', quantity: 3 }),
      422,
      'VALIDATION_FAILED'
    );
    const transfers = await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'svc_transfer',
      quantity: 2,
    });
    expect(transfers.body.data.ancillaries[1]).toMatchObject({
      quantity: 2,
      price: { amount: '1800.00', currency: 'INR' },
    });
  });

  it('replaces the choice of the same kind and scope when asked to', async () => {
    use();
    const scope = { passengerId: 'pax_1', sliceId: 'slc_2' };
    await call('POST', `${ITN}/ancillaries`, { serviceId: 'bag_15', ...scope });
    await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'bag_15',
      passengerId: 'pax_2',
      sliceId: 'slc_2',
    });
    const replaced = await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'bag_25',
      ...scope,
      replace: true,
    });
    expect(
      replaced.body.data.ancillaries.map((s) => [s.serviceId, s.passengerId, s.sliceId])
    ).toEqual([
      ['bag_15', 'pax_2', 'slc_2'],
      ['bag_25', 'pax_1', 'slc_2'],
    ]);
    // without replace a second kind of bag is simply added (and bag_25 itself is capped at 1)
    const both = await call('POST', `${ITN}/ancillaries`, { serviceId: 'bag_15', ...scope });
    expect(both.body.data.ancillaries).toHaveLength(3);
    expectProblem(
      await call('POST', `${ITN}/ancillaries`, { serviceId: 'bag_25', ...scope }),
      422,
      'VALIDATION_FAILED'
    );
  });

  it('applies a bundle to every eligible traveler, one bundle per cart', async () => {
    use();
    const value = await call('POST', `${ITN}/ancillaries`, { serviceId: 'bdl_value' });
    expect(value.status).toBe(201);
    expect(value.body.data.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'bdl_value',
        type: 'bundle',
        quantity: 3,
        price: { amount: '4497.00', currency: 'INR' },
        detail: 'Value bundle',
      },
    ]);
    const comfort = await call('POST', `${ITN}/ancillaries`, { serviceId: 'bdl_comfort' });
    expect(comfort.body.data.ancillaries.map((s) => [s.serviceId, s.price.amount])).toEqual([
      ['bdl_comfort', '8397.00'],
    ]);
  });

  it('rejects a bad scope, quantity or traveler with 422 and an unknown service with 404', async () => {
    use();
    const cases = [
      [{}, '/serviceId'],
      [{ serviceId: 'bag_15', sliceId: 'slc_1' }, '/passengerId'],
      [{ serviceId: 'bag_15', passengerId: 'pax_1' }, '/sliceId'],
      [{ serviceId: 'bag_15', passengerId: 'pax_1', sliceId: 'slc_9' }, '/sliceId'],
      [{ serviceId: 'bag_15', passengerId: 'pax_4', sliceId: 'slc_1' }, '/passengerId'],
      [{ serviceId: 'meal_veg', passengerId: 'pax_1' }, '/segmentId'],
      [{ serviceId: 'meal_veg', passengerId: 'pax_1', segmentId: 'seg_9' }, '/segmentId'],
      [{ serviceId: 'meal_child', passengerId: 'pax_1', segmentId: 'seg_1' }, '/passengerId'],
      [{ serviceId: 'svc_carbon', passengerId: 'pax_1' }, '/passengerId'],
      [{ serviceId: 'svc_carbon', quantity: 0 }, '/quantity'],
      [{ serviceId: 'svc_carbon', quantity: 1.5 }, '/quantity'],
    ];
    for (const [body, pointer] of cases) {
      const res = await call('POST', `${ITN}/ancillaries`, body);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.body.errors[0].source).toEqual({ pointer });
    }
    expectProblem(
      await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_nope' }),
      404,
      'NOT_FOUND'
    );
    expect((await call('GET', `${ITN}/ancillaries`)).status).toBe(200);
  });

  it('answers 400 SERVICE_UNAVAILABLE (Amadeus issue 38034) for the sold-out service', async () => {
    use();
    const res = await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'svc_lounge_sold_out',
      passengerId: 'pax_1',
      segmentId: 'seg_1',
    });
    expectProblem(res, 400, 'SERVICE_UNAVAILABLE');
    expect(res.body.serviceId).toBe('svc_lounge_sold_out');
    expect(res.body.errors).toEqual([
      {
        status: 400,
        code: 38034,
        title: 'ONE OR MORE SERVICES ARE NOT AVAILABLE',
        detail: expect.any(String),
        source: { pointer: '/serviceId' },
      },
    ]);
    server.resetHandlers();
    use({ unavailableServices: ['svc_carbon'] });
    expectProblem(
      await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_carbon' }),
      400,
      'SERVICE_UNAVAILABLE'
    );
    const lounge = await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'svc_lounge_sold_out',
      passengerId: 'pax_1',
      segmentId: 'seg_1',
    });
    expect(lounge.status).toBe(201);
  });

  it('removes one selection, clears by filters and clears everything', async () => {
    use();
    await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'bag_15',
      passengerId: 'pax_1',
      sliceId: 'slc_1',
    });
    await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'bag_15',
      passengerId: 'pax_2',
      sliceId: 'slc_1',
    });
    await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'meal_veg',
      passengerId: 'pax_1',
      segmentId: 'seg_1',
    });
    await call('POST', `${ITN}/seats`, {
      segmentId: 'seg_1',
      passengerId: 'pax_1',
      seatNumber: '13A',
    });
    const cart = (await call('POST', `${ITN}/protections`, { id: 'prot_flex' })).body.data;
    expect(cart.ancillaries.map((s) => s.type)).toEqual([
      'baggage',
      'baggage',
      'meal',
      'seat',
      'protection',
    ]);

    const removed = await call('DELETE', `${ITN}/ancillaries/${cart.ancillaries[2].id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.data.ancillaries.map((s) => s.type)).toEqual([
      'baggage',
      'baggage',
      'seat',
      'protection',
    ]);
    expectProblem(
      await call('DELETE', `${ITN}/ancillaries/${cart.ancillaries[2].id}`),
      404,
      'NOT_FOUND'
    );

    const scoped = await call(
      'DELETE',
      `${ITN}/ancillaries?type=baggage&passengerId=trv_1&sliceId=slc_1`
    );
    expect(scoped.body.data.ancillaries.map((s) => [s.type, s.passengerId])).toEqual([
      ['baggage', 'pax_2'],
      ['seat', 'pax_1'],
      ['protection', undefined],
    ]);
    const byType = await call('DELETE', `${ITN}/ancillaries?type=seat`);
    expect(byType.body.data.ancillaries.map((s) => s.type)).toEqual(['baggage', 'protection']);
    const all = await call('DELETE', `${ITN}/ancillaries`);
    expect(all.body.data.ancillaries).toEqual([]);
    expect(all.body.data.price.total).toEqual(itineraryFixture.price.total);
    expect(all.body.data.price.ancillaries.amount).toBe('0.00');
    expectProblem(
      await call('DELETE', `${ITN}/ancillaries?passengerId=pax_77`),
      422,
      'VALIDATION_FAILED'
    );
  });
});

describe('mock/handlers/ancillaries — insurance and protections', () => {
  it('quotes, adds, removes and declines insurance, keeping the decision per cart', async () => {
    use();
    const quotes = await call('GET', `${ITN}/insurance`);
    expect(quotes.body.data.map((q) => q.id)).toEqual(['ins_basic', 'ins_plus']);
    expect(quotes.body.meta.insurance).toEqual({ decision: 'pending', required: false });

    const added = await call('POST', `${ITN}/insurance`, { quoteId: 'ins_basic' });
    expect(added.status).toBe(201);
    expect(added.body.data.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'ins_basic',
        type: 'insurance',
        quantity: 4,
        price: { amount: '796.00', currency: 'INR' },
        detail: 'SafeJourney Basic',
      },
    ]);
    expect(added.body.meta.insurance.decision).toBe('added');
    expect(added.body.data.price.total.amount).toBe('32196.00');

    // another quote replaces the first; passengerIds narrows who is insured
    const plus = await call('POST', `${ITN}/insurance`, {
      quoteId: 'ins_plus',
      passengerIds: ['pax_1', 'trv_2', 'pax_1'],
    });
    expect(plus.body.data.ancillaries).toHaveLength(1);
    expect(plus.body.data.ancillaries[0]).toMatchObject({
      serviceId: 'ins_plus',
      quantity: 2,
      price: { amount: '898.00', currency: 'INR' },
    });
    expect((await call('GET', `${ITN}/ancillaries`)).body.meta.insurance.decision).toBe('added');

    const removed = await call('DELETE', `${ITN}/insurance`);
    expect(removed.body.data.ancillaries).toEqual([]);
    expect(removed.body.meta.insurance.decision).toBe('pending');

    await call('POST', `${ITN}/insurance`, { quoteId: 'ins_basic' });
    const declined = await call('POST', `${ITN}/insurance/decline`);
    expect(declined.status).toBe(200);
    expect(declined.body.data.ancillaries).toEqual([]);
    expect(declined.body.meta.insurance.decision).toBe('declined');
    // an explicit decline survives a later removal; the decision of another cart is its own
    expect((await call('DELETE', `${ITN}/insurance`)).body.meta.insurance.decision).toBe(
      'declined'
    );
    expect(
      (await call('GET', '/v1/itineraries/itn_2/ancillaries')).body.meta.insurance.decision
    ).toBe('pending');
  });

  it('reopens the decision when the insurance line is removed generically', async () => {
    use({ insuranceDecisionRequired: true });
    const added = await call('POST', `${ITN}/insurance`, { quoteId: 'ins_basic' });
    expect(added.body.meta.insurance).toEqual({ decision: 'added', required: true });
    const removed = await call('DELETE', `${ITN}/ancillaries/${added.body.data.ancillaries[0].id}`);
    expect(removed.body.meta.insurance).toEqual({ decision: 'pending', required: true });
    await call('POST', `${ITN}/insurance`, { quoteId: 'ins_basic' });
    const cleared = await call('DELETE', `${ITN}/ancillaries?type=insurance`);
    expect(cleared.body.meta.insurance.decision).toBe('pending');
  });

  it('validates insurance requests', async () => {
    use();
    expectProblem(await call('POST', `${ITN}/insurance`, {}), 422, 'VALIDATION_FAILED');
    expectProblem(
      await call('POST', `${ITN}/insurance`, { quoteId: 'ins_nope' }),
      404,
      'NOT_FOUND'
    );
    expectProblem(
      await call('POST', `${ITN}/insurance`, { quoteId: 'ins_basic', passengerIds: [] }),
      422,
      'VALIDATION_FAILED'
    );
    const unknown = await call('POST', `${ITN}/insurance`, {
      quoteId: 'ins_basic',
      passengerIds: ['pax_1', 'pax_9'],
    });
    expectProblem(unknown, 422, 'VALIDATION_FAILED');
    expect(unknown.body.errors[0].source).toEqual({ pointer: '/passengerIds/1' });
  });

  it('adds and removes protections', async () => {
    use();
    const flex = await call('POST', `${ITN}/protections`, { id: 'prot_flex' });
    expect(flex.status).toBe(201);
    expect(flex.body.data.ancillaries).toEqual([
      {
        id: expect.any(String),
        serviceId: 'prot_flex',
        type: 'protection',
        quantity: 1,
        price: { amount: '599.00', currency: 'INR' },
        detail: 'flexible_ticket',
      },
    ]);
    // adding it twice keeps one
    const again = await call('POST', `${ITN}/protections`, { id: 'prot_flex' });
    expect(again.body.data.ancillaries).toHaveLength(1);
    const cfar = await call('POST', `${ITN}/protections`, { id: 'prot_cfar' });
    expect(cfar.body.data.price.ancillaries.amount).toBe('1498.00');
    const removed = await call('DELETE', `${ITN}/protections?id=prot_flex`);
    expect(removed.body.data.ancillaries.map((s) => s.serviceId)).toEqual(['prot_cfar']);
    expect((await call('DELETE', `${ITN}/protections?id=prot_flex`)).status).toBe(200);
    expectProblem(await call('POST', `${ITN}/protections`, {}), 422, 'VALIDATION_FAILED');
    expectProblem(await call('POST', `${ITN}/protections`, { id: 'prot_x' }), 404, 'NOT_FOUND');
    const missing = await call('DELETE', `${ITN}/protections`);
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(missing.body.errors[0].source).toEqual({ parameter: 'id' });
  });
});

describe('mock/handlers/ancillaries — carts, state and scenarios', () => {
  it('answers 404 / 410 for the marker ids on every route', async () => {
    use();
    for (const path of ['/ancillaries', '/seatmaps/seg_1', '/insurance']) {
      expectProblem(await call('GET', `/v1/itineraries/itn_missing${path}`), 404, 'NOT_FOUND');
      expectProblem(await call('GET', `/v1/bookings/bkg_missing${path}`), 404, 'NOT_FOUND');
      const expired = await call('GET', `/v1/itineraries/itn_expired${path}`);
      expectProblem(expired, 410, 'ITINERARY_EXPIRED');
      expect(expired.body.itineraryId).toBe('itn_expired');
    }
    expectProblem(
      await call('POST', '/v1/itineraries/itn_expired/ancillaries', { serviceId: 'svc_carbon' }),
      410,
      'ITINERARY_EXPIRED'
    );
    expectProblem(await call('POST', '/v1/bookings/bkg_missing/seats/auto', {}), 404, 'NOT_FOUND');
  });

  it('reads a booked or abandoned cart of the shared db but answers 409 to a change', async () => {
    const db = createMockDb();
    for (const status of ['booked', 'abandoned']) {
      db.collection('itineraries').set(`itn_${status}`, {
        ...clone(itineraryFixture),
        id: `itn_${status}`,
        status,
      });
    }
    db.collection('bookings').set('bkg_done', {
      id: 'bkg_done',
      status: 'confirmed',
      itinerary: { ...clone(itineraryFixture), id: 'itn_booked', status: 'booked' },
    });
    use({ db });
    for (const status of ['booked', 'abandoned']) {
      const base = `/v1/itineraries/itn_${status}`;
      for (const path of ['/ancillaries', '/seatmaps/seg_1', '/insurance']) {
        expect((await call('GET', `${base}${path}`)).status).toBe(200);
      }
      const changes = [
        ['POST', '/ancillaries', { serviceId: 'svc_carbon' }],
        ['DELETE', '/ancillaries'],
        ['DELETE', '/ancillaries/sel_1'],
        ['POST', '/seats', { segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' }],
        ['DELETE', '/seats?segmentId=seg_1&passengerId=pax_2'],
        ['POST', '/seats/auto', {}],
        ['POST', '/insurance', { quoteId: 'ins_basic' }],
        ['DELETE', '/insurance'],
        ['POST', '/insurance/decline'],
        ['POST', '/protections', { id: 'prot_flex' }],
        ['DELETE', '/protections?id=prot_flex'],
      ];
      for (const [method, path, body] of changes) {
        const res = await call(method, `${base}${path}`, body);
        expectProblem(res, 409, 'CONFLICT');
        expect(res.body).toMatchObject({ itineraryId: `itn_${status}`, itineraryStatus: status });
      }
      expect(db.collection('selections').get(`itn_${status}`)).toBeUndefined();
    }
    // the booking made from the cart takes what is bought after purchase
    const after = await call('POST', '/v1/bookings/bkg_done/ancillaries', {
      serviceId: 'svc_carbon',
    });
    expect(after.status).toBe(201);
    expect(after.body.data.ancillaries).toHaveLength(1);
  });

  it('keeps carts apart: itineraries from each other and from bookings', async () => {
    use();
    await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_carbon' });
    await call('POST', `${BKG}/protections`, { id: 'prot_baggage' });
    const other = await call('POST', '/v1/itineraries/itn_2/seats', {
      segmentId: 'seg_1',
      passengerId: 'pax_1',
      seatNumber: '13A',
    });
    expect(other.body.data.ancillaries.map((s) => s.type)).toEqual(['seat']);
    const booking = await call('DELETE', `${BKG}/ancillaries?type=meal`);
    expectCart(booking.body.data, { id: 'bkg_1', status: 'booked' });
    expect(booking.body.data.ancillaries.map((s) => s.type)).toEqual(['protection']);
    const map = (await call('GET', `${ITN}/seatmaps/seg_1`)).body.data;
    expect(seatOf(map, '13A').seat.available).toBe(true);
    const first = await call('DELETE', `${ITN}/ancillaries?type=meal`);
    expect(first.body.data.ancillaries.map((s) => s.type)).toEqual(['carbon_offset']);
  });

  it('keeps the state of one createHandlers() call private', async () => {
    use();
    await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_carbon' });
    server.resetHandlers();
    use();
    const fresh = await call('DELETE', `${ITN}/ancillaries?type=meal`);
    expect(fresh.body.data.ancillaries).toEqual([]);
  });

  it('shares state through options.db', async () => {
    const db = createMockDb();
    use({ db });
    const added = await call('POST', `${ITN}/ancillaries`, { serviceId: 'svc_carbon' });
    await call('POST', `${ITN}/insurance/decline`);
    // the selections are plain SelectedAncillary[] under the cart id, readable by other files
    const stored = db.collection('selections').get('itn_1');
    expect(stored).toEqual(added.body.data.ancillaries);
    stored.forEach((s) => expectSelection(s, 'INR'));
    expect(db.collection('ancillaries.carts').get('itn_1').insurance.decision).toBe('declined');
    // the demo cart is served without writing to the collections other files own
    expect(db.has('itineraries')).toBe(false);
    expect(db.has('bookings')).toBe(false);

    server.resetHandlers();
    use({ db });
    const seen = await call('GET', `${ITN}/ancillaries`);
    expect(seen.body.meta.insurance.decision).toBe('declined');
    const cart = await call('POST', `${ITN}/protections`, { id: 'prot_flex' });
    expect(cart.body.data.ancillaries.map((s) => s.type)).toEqual(['carbon_offset', 'protection']);

    // selections another file put there (a booking created from a cart) are served too
    db.collection('selections').set('bkg_7', clone(stored));
    const booking = await call('DELETE', '/v1/bookings/bkg_7/ancillaries?type=meal');
    expect(booking.body.data.ancillaries).toEqual(stored);
    db.reset();
    const empty = await call('DELETE', `${ITN}/ancillaries?type=meal`);
    expect(empty.body.data.ancillaries).toEqual([]);
  });

  it('serves the itineraries and bookings of a shared db, in their own currency', async () => {
    const db = createMockDb();
    const itinerary = clone(itineraryFixture);
    itinerary.id = 'itn_eur';
    itinerary.price = {
      total: { amount: '420.50', currency: 'EUR' },
      base: { amount: '300.00', currency: 'EUR' },
      taxes: { amount: '120.50', currency: 'EUR' },
      fees: { amount: '0.00', currency: 'EUR' },
      perPax: { amount: '210.25', currency: 'EUR' },
    };
    itinerary.slots = [
      { id: '1', type: 'ADT', index: 0 },
      { id: '2', type: 'ADT', index: 1 },
    ];
    itinerary.travelers = [];
    itinerary.offers[0].slices = [itinerary.offers[0].slices[0]];
    itinerary.offers[0].slices[0].id = 'sess:1:0';
    itinerary.offers[0].slices[0].segments[0].id = 'sess:1:40';
    itinerary.offers[0].slices[0].segments[0].aircraft = { code: '77W', name: 'Boeing 777-300ER' };
    db.collection('itineraries').set('itn_eur', itinerary);
    db.collection('bookings').set('bkg_eur', {
      id: 'bkg_eur',
      status: 'confirmed',
      itinerary: { ...clone(itinerary), status: 'booked' },
    });
    db.collection('itineraries').set('itn_gone', { ...clone(itinerary), status: 'expired' });
    use({ db });

    const catalog = (await call('GET', '/v1/itineraries/itn_eur/ancillaries')).body.data;
    expect(catalog.seatMapsAvailable).toEqual(['sess:1:40']);
    catalog.services.forEach((s) => expectService(s, 'EUR'));
    expect(catalog.insurance[0].price).toEqual({ amount: '398.00', currency: 'EUR' });

    const segment = encodeURIComponent('sess:1:40');
    const map = (await call('GET', `/v1/itineraries/itn_eur/seatmaps/${segment}`)).body.data;
    expectSeatMap(map, 'sess:1:40', 'EUR');
    expect(map.aircraft).toEqual({ code: '77W', name: 'Boeing 777-300ER' });

    const seat = await call('POST', '/v1/itineraries/itn_eur/seats', {
      segmentId: 'sess:1:40',
      passengerId: '2',
      seatNumber: '10A',
    });
    expectCart(seat.body.data, { id: 'itn_eur', currency: 'EUR' });
    expect(seat.body.data.price.total).toEqual({ amount: '1020.50', currency: 'EUR' });
    expect(seat.body.data.price.taxes).toEqual({ amount: '120.50', currency: 'EUR' });
    const bag = await call('POST', '/v1/itineraries/itn_eur/ancillaries', {
      serviceId: 'bag_15',
      passengerId: '1',
      sliceId: 'sess:1:0',
    });
    expect(bag.body.data.ancillaries[1]).toMatchObject({ sliceId: 'sess:1:0', passengerId: '1' });
    expectProblem(
      await call('POST', '/v1/itineraries/itn_eur/seats', {
        segmentId: 'seg_1',
        passengerId: '1',
        seatNumber: '10A',
      }),
      422,
      'VALIDATION_FAILED'
    );
    // nothing is written back to the collections the itinerary / booking files own
    expect(db.collection('itineraries').get('itn_eur')).toEqual(itinerary);

    const booking = await call('POST', '/v1/bookings/bkg_eur/seats/auto', {});
    expectCart(booking.body.data, { id: 'itn_eur', status: 'booked', currency: 'EUR' });
    expect(booking.body.data.ancillaries).toHaveLength(2);
    expect(db.collection('selections').get('bkg_eur')).toHaveLength(2);
    expect(db.collection('selections').get('itn_eur')).toHaveLength(2);

    expectProblem(
      await call('GET', '/v1/itineraries/itn_gone/ancillaries'),
      410,
      'ITINERARY_EXPIRED'
    );
  });

  it('drops the selections of flights and travelers the cart no longer has', async () => {
    const db = createMockDb();
    const itinerary = { ...clone(itineraryFixture), id: 'itn_live' };
    db.collection('itineraries').set('itn_live', itinerary);
    use({ db });
    const post = (path, body) => call('POST', `/v1/itineraries/itn_live${path}`, body);
    await post('/seats', { segmentId: 'seg_1', passengerId: 'pax_2', seatNumber: '13A' });
    await post('/seats', { segmentId: 'seg_3', passengerId: 'pax_3', seatNumber: '13B' });
    await post('/ancillaries', { serviceId: 'bag_15', passengerId: 'pax_3', sliceId: 'slc_1' });
    await post('/ancillaries', { serviceId: 'bag_15', passengerId: 'pax_1', sliceId: 'slc_2' });
    const all = await post('/ancillaries', { serviceId: 'svc_carbon' });
    expect(all.body.data.ancillaries).toHaveLength(5);
    expect(all.body.data.price.ancillaries).toEqual({ amount: '2550.00', currency: 'INR' });

    // the itinerary routes took the return flights and the child off the cart
    const changed = clone(itinerary);
    changed.offers[0].slices = [changed.offers[0].slices[0]];
    changed.slots = changed.slots.filter((slot) => slot.id !== 'pax_3');
    changed.travelers = changed.travelers.filter((traveler) => traveler.slotId !== 'pax_3');
    db.collection('itineraries').set('itn_live', changed);

    // a read already answers the cart as it flies now
    const map = (await call('GET', '/v1/itineraries/itn_live/seatmaps/seg_1')).body.data;
    expect(seatOf(map, '13A').seat.selectedBy).toBe('pax_2');
    const left = await call('DELETE', '/v1/itineraries/itn_live/ancillaries?type=meal');
    expect(left.body.data.ancillaries.map((s) => [s.type, s.passengerId])).toEqual([
      ['seat', 'pax_2'],
      ['carbon_offset', undefined],
    ]);
    expect(left.body.data.price.ancillaries).toEqual({ amount: '150.00', currency: 'INR' });
    expect(db.collection('selections').get('itn_live')).toEqual(left.body.data.ancillaries);
    expectProblem(await call('GET', '/v1/itineraries/itn_live/seatmaps/seg_3'), 404, 'NOT_FOUND');
  });

  it('never counts ancillaries twice when the stored cart already prices them', async () => {
    const db = createMockDb();
    // an itinerary record whose total already includes 150.00 of ancillaries (carbon offset)
    const itinerary = clone(itineraryFixture);
    itinerary.id = 'itn_priced';
    itinerary.price = {
      ...itinerary.price,
      total: { amount: '31550.00', currency: 'INR' },
      ancillaries: { amount: '150.00', currency: 'INR' },
    };
    db.collection('itineraries').set('itn_priced', itinerary);
    use({ db });
    const added = await call('POST', '/v1/itineraries/itn_priced/ancillaries', {
      serviceId: 'svc_carbon',
    });
    expect(added.body.data.price.ancillaries).toEqual({ amount: '150.00', currency: 'INR' });
    expect(added.body.data.price.total).toEqual({ amount: '31550.00', currency: 'INR' });
    const more = await call('POST', '/v1/itineraries/itn_priced/protections', { id: 'prot_flex' });
    expect(more.body.data.price.ancillaries).toEqual({ amount: '749.00', currency: 'INR' });
    expect(more.body.data.price.total).toEqual({ amount: '32149.00', currency: 'INR' });
    const cleared = await call('DELETE', '/v1/itineraries/itn_priced/ancillaries');
    expect(cleared.body.data.price.ancillaries).toEqual({ amount: '0.00', currency: 'INR' });
    expect(cleared.body.data.price.total).toEqual(itineraryFixture.price.total);
    // the record of the itinerary file is read, never written
    expect(db.collection('itineraries').get('itn_priced')).toEqual(itinerary);
  });

  it('serves custom fixtures: catalogue, seat map, quotes and demo cart', async () => {
    const itinerary = clone(itineraryFixture);
    itinerary.slots = [{ id: 'solo', type: 'ADT', index: 0 }];
    itinerary.travelers = [];
    use({
      itinerary,
      catalog: {
        services: [
          {
            id: 'only_meal',
            type: 'meal',
            label: 'Meal on the first flight',
            price: { amount: '10.00', currency: 'USD' },
            scope: 'per_passenger_segment',
            segmentId: 'seg_1',
          },
        ],
        seatMapsAvailable: [],
        protections: [],
      },
      seatMap: {
        segmentId: 'x',
        cabins: [
          {
            cabin: 'economy',
            columns: ['A', 'B'],
            rows: [
              {
                number: 1,
                seats: [
                  { number: '1A', available: true, characteristics: ['W'] },
                  { number: '1B', available: true, characteristics: ['A'] },
                ],
              },
            ],
          },
        ],
        legend: [],
      },
      insuranceQuotes: [
        {
          id: 'q1',
          provider: 'Acme',
          plan: 'Solo',
          price: { amount: '5.00', currency: 'USD' },
          perPax: { amount: '5.00', currency: 'USD' },
          coverage: [],
          termsUrl: 'https://example.com/terms',
        },
      ],
      takenSeats: ['1B'],
    });
    const catalog = (await call('GET', `${ITN}/ancillaries`)).body.data;
    expect(catalog.services.map((s) => s.id)).toEqual(['only_meal']);
    expect(catalog.services[0].price).toEqual({ amount: '10.00', currency: 'INR' });
    expect(catalog.bundles).toEqual([]);
    expect(catalog.insurance[0].price).toEqual({ amount: '5.00', currency: 'INR' });
    // a service bound to one segment needs no segmentId, and refuses another one
    const meal = await call('POST', `${ITN}/ancillaries`, {
      serviceId: 'only_meal',
      passengerId: 'solo',
    });
    expect(meal.body.data.ancillaries[0].segmentId).toBe('seg_1');
    expectProblem(
      await call('POST', `${ITN}/ancillaries`, {
        serviceId: 'only_meal',
        passengerId: 'solo',
        segmentId: 'seg_2',
      }),
      422,
      'VALIDATION_FAILED'
    );
    expectProblem(
      await call('POST', `${ITN}/seats`, {
        segmentId: 'seg_1',
        passengerId: 'solo',
        seatNumber: '1B',
      }),
      409,
      'SEAT_TAKEN'
    );
    const auto = await call('POST', `${ITN}/seats/auto`, { segmentIds: ['seg_1'] });
    expect(auto.body.data.ancillaries.filter((s) => s.type === 'seat')[0].detail).toBe('1A');
  });
});
