// MSW handlers of the itinerary (cart) backend: every route of the module answers with valid
// shapes, the backend is stateful (also through a shared db, together with the ancillaries
// handlers) and the documented error scenarios are produced.
import { describe, it, expect } from 'vitest';
import { getResponse } from 'msw';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/itinerary.js';
import { createHandlers as createAncillariesHandlers } from '../../src/mock/handlers/ancillaries.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { fromPricingResponse } from '../../src/adapters/amadeus/pricing.js';
import pricingFixture from '../../src/mock/fixtures/amadeus/pricing.json';
import requirementsFixture from '../../src/mock/fixtures/itinerary/requirements.json';
import promosFixture from '../../src/mock/fixtures/itinerary/promos.json';
import lockOptionsFixture from '../../src/mock/fixtures/itinerary/price-lock-options.json';
import travelersFixture from '../../src/mock/fixtures/itinerary/travelers.json';

const BASE = 'https://api.ota.com';
const GUEST = { 'X-Guest-Token': 'gt_test' };
const NOW = Date.parse('2027-06-01T10:00:00Z');
const MINUTE = 60 * 1000;
const INR = (amount) => ({ amount, currency: 'INR' });
const TOTAL = INR('32017.54');
const STATUSES = ['active', 'expired', 'booked', 'abandoned'];
const PAX_TYPES = ['ADT', 'CHD', 'INF', 'INS', 'YTH', 'SRC', 'STU'];

/**
 * Send one request to the handlers registered on the MSW server and read the answer, resolved in
 * process (`getResponse`: same handlers and precedence as the server, no socket).
 * @returns {Promise<{ status: number, type: string|null, body: any, requestId: string|null }>}
 */
async function call(method, path, body, headers = GUEST, base = BASE) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const request = new Request(`${base}${path}`, init);
  const res = await getResponse(server.listHandlers(), request);
  if (!res) throw new TypeError(`no handler for ${request.method} ${request.url}`);
  const text = await res.text();
  return {
    status: res.status,
    type: res.headers.get('content-type'),
    requestId: res.headers.get('x-request-id'),
    body: text ? JSON.parse(text) : undefined,
  };
}

/** A backend with a controllable clock. */
function use(options = {}) {
  const clock = { now: NOW };
  const db = options.db || createMockDb({ now: () => clock.now });
  server.use(...createHandlers({ now: () => clock.now, db, ...options }));
  return { clock, db };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/** The priced SDK offer of `pricing.json` under a session (what the module sends at create). */
function pricedOffer(sessionId = 's1') {
  return clone(fromPricingResponse(clone(pricingFixture), { ctx: { sessionId } }).offers[0]);
}

async function createCart(body = { offerIds: ['s1:1'] }) {
  const res = await call('POST', '/v1/itineraries', body);
  expect(res.status).toBe(201);
  return res.body.data;
}

// ── shape checks (src/types.js) ──────────────────────────────────────────────────────────────────

function expectMoney(m, currency = 'INR') {
  expect(m).toEqual({ amount: expect.stringMatching(/^\d+\.\d{2}$/), currency });
}

function expectItinerary(cart) {
  expect(typeof cart.id).toBe('string');
  expect(STATUSES).toContain(cart.status);
  expect(Array.isArray(cart.offers)).toBe(true);
  expect(cart.offers.length).toBeGreaterThan(0);
  for (const offer of cart.offers) {
    expect(typeof offer.id).toBe('string');
    expect(Array.isArray(offer.slices)).toBe(true);
    expectMoney(offer.price.total);
    expect(offer.raw).toBeTruthy();
  }
  for (const key of ['adults', 'children', 'infants']) {
    expect(Number.isInteger(cart.passengers[key])).toBe(true);
  }
  cart.slots.forEach((slot, i) => {
    expect(typeof slot.id).toBe('string');
    expect(PAX_TYPES).toContain(slot.type);
    expect(slot.index).toBe(i);
  });
  for (const key of ['total', 'base', 'taxes', 'fees', 'perPax']) expectMoney(cart.price[key]);
  expect(Array.isArray(cart.ancillaries)).toBe(true);
  expect(Number.isFinite(Date.parse(cart.expiresAt))).toBe(true);
  expect(Number.isFinite(Date.parse(cart.createdAt))).toBe(true);
  expect(cart.expiresAt).toMatch(/Z$/);
  if (cart.promo) {
    expect(typeof cart.promo.code).toBe('string');
    expect(typeof cart.promo.label).toBe('string');
    expectMoney(cart.promo.discount);
  }
  if (cart.requirements) {
    expect(typeof cart.requirements.perType).toBe('object');
    expect(Array.isArray(cart.requirements.contact)).toBe(true);
    expect(typeof cart.requirements.apis).toBe('boolean');
  }
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.type).toContain('application/problem+json');
  expect(res.body).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    status,
    code,
  });
  expect(typeof res.body.title).toBe('string');
  expect(typeof res.body.detail).toBe('string');
  expect(typeof res.body.requestId).toBe('string');
  expect(res.requestId).toBe(res.body.requestId);
}

// ── routes ───────────────────────────────────────────────────────────────────────────────────────

describe('itinerary handlers: routing', () => {
  it('registers every itinerary route exactly once and leaves the pricing route to offers', async () => {
    const table = createEndpoints().all();
    const keys = Object.keys(table).filter((key) => key.startsWith('itinerary.'));
    const routes = new Set();
    for (const key of keys) {
      const { method, path } = table[key];
      const request = new Request(`${BASE}${path.replace('{id}', 'itn_1')}`, {
        method,
        headers: GUEST,
        ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }),
      });
      const answered = await getResponse(handlers, request);
      if (key === 'itinerary.price' || key === 'itinerary.reprice') {
        expect(answered, key).toBeUndefined();
      } else {
        expect(answered, key).toBeDefined();
        routes.add(`${method} ${path}`);
      }
    }
    expect(handlers).toHaveLength(routes.size);
    const seen = handlers.map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(seen).size).toBe(seen.length);
    // nothing under the sub-paths the ancillaries handlers own
    for (const path of seen) {
      expect(path).not.toMatch(/\/(seatmaps|seats|ancillaries|insurance|protections)(\/|$)/);
    }
  });

  it('honours baseUrl and endpoint overrides', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://mock.example/',
        endpoints: { 'itinerary.create': '/v9/carts', 'itinerary.get': '/v9/carts/{id}' },
      })
    );
    const made = await call(
      'POST',
      '/v9/carts',
      { offerIds: ['s1:1'] },
      GUEST,
      'https://mock.example'
    );
    expect(made.status).toBe(201);
    const read = await call(
      'GET',
      `/v9/carts/${made.body.data.id}`,
      undefined,
      GUEST,
      'https://mock.example'
    );
    expect(read.body.data.id).toBe(made.body.data.id);
  });

  it('asks for a guest or user session unless requireAuth is off', async () => {
    use();
    expectProblem(
      await call('POST', '/v1/itineraries', { offerIds: ['s1:1'] }, {}),
      401,
      'UNAUTHENTICATED'
    );
    expectProblem(
      await call('GET', '/v1/itineraries/itn_1', undefined, {}),
      401,
      'UNAUTHENTICATED'
    );
    const withToken = await call(
      'POST',
      '/v1/itineraries',
      { offerIds: ['s1:1'] },
      {
        Authorization: 'Bearer acc_test',
      }
    );
    expect(withToken.status).toBe(201);

    use({ requireAuth: false });
    expect((await call('POST', '/v1/itineraries', { offerIds: ['s1:1'] }, {})).status).toBe(201);
  });
});

describe('itinerary handlers: create and read', () => {
  it('creates a cart from pricing.json when only ids are sent', async () => {
    use();
    const res = await call('POST', '/v1/itineraries', {
      offerIds: ['s1:1'],
      searchSessionId: 's1',
      metadata: { campaign: 'spring' },
    });
    expect(res.status).toBe(201);
    expect(res.type).toContain('application/json');
    const cart = res.body.data;
    expectItinerary(cart);
    expect(cart).toMatchObject({
      id: 'itn_1',
      status: 'active',
      passengers: { adults: 2, children: 1, infants: 1 },
      ancillaries: [],
      createdAt: '2027-06-01T10:00:00Z',
      expiresAt: '2027-06-01T10:20:00Z',
      searchSessionId: 's1',
      metadata: { campaign: 'spring' },
    });
    expect(cart.price.total).toEqual(TOTAL);
    expect(cart.price.base).toEqual(INR('27915.75'));
    expect(cart.offers.map((o) => o.id)).toEqual(['s1:1']);
    expect(cart.offers[0].raw.id).toBe('1');
    expect(cart.slots.map((s) => [s.id, s.type])).toEqual([
      ['1', 'ADT'],
      ['2', 'ADT'],
      ['3', 'CHD'],
      ['4', 'INF'],
    ]);
    expect(cart.requirements).toEqual(requirementsFixture);
    expect(cart.bookingRequirements).toEqual(pricingFixture.data.bookingRequirements);
    expect(res.body.meta).toEqual({ expiresAt: cart.expiresAt, ttlMs: 20 * MINUTE });
  });

  it('keeps the priced offers and booking requirements the client sends', async () => {
    use();
    const offer = pricedOffer('sess9');
    const cart = await createCart({
      offerIds: [offer.id],
      offers: [offer],
      passengers: { adults: 2, children: 1, infants: 1 },
      bookingRequirements: { emailAddressRequired: true },
    });
    expectItinerary(cart);
    expect(cart.offers).toEqual([offer]);
    expect(cart.bookingRequirements).toEqual({ emailAddressRequired: true });
    expect(cart.price.total).toEqual(TOTAL);
    // ids are issued per backend, in sequence
    expect((await createCart()).id).toBe('itn_2');
  });

  it('applies a promo code at creation and refuses a bad one', async () => {
    use();
    const cart = await createCart({ offerIds: ['s1:1'], promoCode: 'save10' });
    expect(cart.promo).toMatchObject({ code: 'SAVE10', discount: INR('3201.75') });
    expect(cart.price.total).toEqual(INR('28815.79'));
    expect(cart.price.discounts).toEqual(INR('3201.75'));
    const bad = await call('POST', '/v1/itineraries', { offerIds: ['s1:1'], promoCode: 'BAD' });
    expectProblem(bad, 422, 'PROMO_INVALID');
  });

  it('validates the body', async () => {
    use();
    const none = await call('POST', '/v1/itineraries', {});
    expectProblem(none, 422, 'VALIDATION_FAILED');
    expect(none.body.errors[0]).toMatchObject({
      code: 'required',
      source: { pointer: '/offerIds' },
    });
    const junk = await call('POST', '/v1/itineraries', { offers: [{ id: 'x' }] });
    expectProblem(junk, 422, 'VALIDATION_FAILED');
    const party = await call('POST', '/v1/itineraries', {
      offerIds: ['s1:1'],
      passengers: { adults: 1, children: 0, infants: 0 },
    });
    expectProblem(party, 422, 'VALIDATION_FAILED');
    expect(party.body.errors[0].code).toBe('passengers_mismatch');
    const many = await call('POST', '/v1/itineraries', {
      offers: Array.from({ length: 7 }, (_, i) => ({ ...pricedOffer(), id: `s1:${i + 1}` })),
    });
    expectProblem(many, 422, 'VALIDATION_FAILED');
  });

  it('answers a malformed offer with a problem document, never with a crash', async () => {
    const { db } = use();
    const broken = (change) => {
      const offer = pricedOffer();
      change(offer);
      return offer;
    };
    const cases = [
      [(o) => (o.price.total = { amount: 'abc', currency: 'INR' }), '/offers/0/price/total'],
      [(o) => (o.price = {}), '/offers/0/price/total'],
      [(o) => (o.price.taxes = { amount: '', currency: 'INR' }), '/offers/0/price/taxes'],
      [(o) => (o.slices = [null]), '/offers/0/slices'],
      [(o) => (o.slices[0].segments = [null]), '/offers/0/slices'],
      [(o) => (o.passengers = 'two'), '/offers/0/passengers'],
      [(o) => (o.passengers[0].unit = {}), '/offers/0/passengers/0/unit/total'],
      [
        (o) => (o.passengers[1].unit.total = { amount: 'x', currency: 'INR' }),
        '/offers/0/passengers/1/unit/total',
      ],
    ];
    for (const [change, pointer] of cases) {
      const res = await call('POST', '/v1/itineraries', { offers: [broken(change)] });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.body.errors[0].source.pointer, pointer).toBe(pointer);
    }
    // nothing was stored for any of them
    expect(db.collection('itineraries').size).toBe(0);

    // the same check guards the offers of a change
    const cart = await createCart();
    const swap = await call('PATCH', `/v1/itineraries/${cart.id}/offers`, {
      op: 'replace',
      offers: [broken((o) => (o.price.total = { amount: 'abc', currency: 'INR' }))],
    });
    expectProblem(swap, 422, 'VALIDATION_FAILED');
    expect(db.collection('itineraries').get(cart.id).offers[0].price.total).toEqual(TOTAL);

    // amounts that cannot be added up are the request's fault as well
    const mixed = await call('POST', '/v1/itineraries', {
      offers: [broken((o) => (o.price.taxes = { amount: '10.00', currency: 'USD' }))],
    });
    expectProblem(mixed, 422, 'VALIDATION_FAILED');
  });

  it('answers 500 as a problem document when a route itself fails', async () => {
    const { db } = use();
    const cart = await createCart();
    // state another handlers file corrupted: the deadline can no longer be extended
    db.collection('itineraries').get(cart.id).expiresAt = 'soon';
    const res = await call('POST', `/v1/itineraries/${cart.id}/extend`);
    expectProblem(res, 500, 'INTERNAL_ERROR');
    expect(typeof res.body.detail).toBe('string');
  });

  it('produces the offer scenarios at creation', async () => {
    use();
    const expired = await call('POST', '/v1/itineraries', { offerIds: ['s1:1-expired'] });
    expectProblem(expired, 410, 'OFFER_EXPIRED');
    expect(expired.body.offerId).toBe('s1:1-expired');
    const sold = await call('POST', '/v1/itineraries', { offerIds: ['s1:1-soldout'] });
    expectProblem(sold, 410, 'OFFER_UNAVAILABLE');
    expect(sold.body).toMatchObject({ offerId: 's1:1-soldout', reason: 'sold_out' });

    const scenario = (name) =>
      call(
        'POST',
        '/v1/itineraries',
        { offerIds: ['s1:1'] },
        { ...GUEST, 'X-Mock-Scenario': name }
      );
    expectProblem(await scenario('offer_expired'), 410, 'OFFER_EXPIRED');
    expectProblem(await scenario('offer_unavailable'), 410, 'OFFER_UNAVAILABLE');
    const changed = await scenario('price_changed');
    expectProblem(changed, 409, 'PRICE_CHANGED');
    expect(changed.body.from).toEqual(TOTAL);
    expect(changed.body.to).toEqual(INR('33618.42'));
    expectProblem(await scenario('error'), 500, 'INTERNAL_ERROR');

    use({ scenarios: { create: 'offer_unavailable' } });
    expectProblem(
      await call('POST', '/v1/itineraries', { offerIds: ['s1:1'] }),
      410,
      'OFFER_UNAVAILABLE'
    );
  });

  it('reads a cart back, and answers 404 for unknown ids', async () => {
    use();
    const cart = await createCart();
    const read = await call('GET', `/v1/itineraries/${cart.id}`);
    expect(read.status).toBe(200);
    expect(read.body.data).toEqual(cart);
    expectProblem(await call('GET', '/v1/itineraries/itn_99'), 404, 'NOT_FOUND');
    expectProblem(await call('GET', '/v1/itineraries/itn_missing'), 404, 'NOT_FOUND');
    expectProblem(
      await call('GET', `/v1/itineraries/${cart.id}`, undefined, {
        ...GUEST,
        'X-Mock-Scenario': 'error',
      }),
      500,
      'INTERNAL_ERROR'
    );
  });

  it('answers an expired cart with 410', async () => {
    const { clock } = use();
    const cart = await createCart();
    const builtIn = await call('GET', '/v1/itineraries/itn_expired');
    expectProblem(builtIn, 410, 'ITINERARY_EXPIRED');
    expect(builtIn.body.itineraryId).toBe('itn_expired');

    clock.now = NOW + 20 * MINUTE - 1;
    expect((await call('GET', `/v1/itineraries/${cart.id}`)).status).toBe(200);
    clock.now = NOW + 20 * MINUTE;
    const late = await call('GET', `/v1/itineraries/${cart.id}`);
    expectProblem(late, 410, 'ITINERARY_EXPIRED');
    expect(late.body.itineraryId).toBe(cart.id);
    // every route of the cart says so, extend included
    expectProblem(
      await call('POST', `/v1/itineraries/${cart.id}/promo`, { code: 'SAVE10' }),
      410,
      'ITINERARY_EXPIRED'
    );
    expectProblem(
      await call('POST', `/v1/itineraries/${cart.id}/extend`),
      410,
      'ITINERARY_EXPIRED'
    );
    expectProblem(
      await call('GET', `/v1/itineraries/${cart.id}/requirements`),
      410,
      'ITINERARY_EXPIRED'
    );
  });

  it('serves expired carts on demand (options.expired, X-Mock-Scenario)', async () => {
    const shared = createMockDb({ now: () => NOW });
    use({ db: shared });
    const first = await createCart();
    const second = await createCart();
    const asked = await call('GET', `/v1/itineraries/${first.id}`, undefined, {
      ...GUEST,
      'X-Mock-Scenario': 'expired',
    });
    expectProblem(asked, 410, 'ITINERARY_EXPIRED');
    expect((await call('GET', `/v1/itineraries/${first.id}`)).status).toBe(200);

    use({ db: shared, expired: [first.id] });
    expectProblem(await call('GET', `/v1/itineraries/${first.id}`), 410, 'ITINERARY_EXPIRED');
    expect((await call('GET', `/v1/itineraries/${second.id}`)).status).toBe(200);

    use({ db: shared, expired: true });
    expectProblem(await call('GET', `/v1/itineraries/${second.id}`), 410, 'ITINERARY_EXPIRED');
  });

  it('abandons a cart on DELETE and then refuses changes', async () => {
    use();
    const cart = await createCart();
    const gone = await call('DELETE', `/v1/itineraries/${cart.id}`);
    expect(gone.status).toBe(204);
    expect(gone.body).toBeUndefined();
    const read = await call('GET', `/v1/itineraries/${cart.id}`);
    expect(read.body.data.status).toBe('abandoned');
    const change = await call('POST', `/v1/itineraries/${cart.id}/promo`, { code: 'SAVE10' });
    expectProblem(change, 409, 'CONFLICT');
    expect(change.body.itineraryStatus).toBe('abandoned');
    expect((await call('DELETE', `/v1/itineraries/${cart.id}`)).status).toBe(204);
    expectProblem(await call('DELETE', '/v1/itineraries/itn_missing'), 404, 'NOT_FOUND');
  });
});

describe('itinerary handlers: changes', () => {
  it('merges metadata and re-prices another passenger mix', async () => {
    use();
    const cart = await createCart();
    await call('PUT', `/v1/itineraries/${cart.id}/travelers`, clone(travelersFixture));

    const meta = await call('PATCH', `/v1/itineraries/${cart.id}`, { metadata: { a: 1 } });
    expect(meta.body.data.metadata).toEqual({ a: 1 });
    const more = await call('PATCH', `/v1/itineraries/${cart.id}`, { metadata: { b: 2 } });
    expect(more.body.data.metadata).toEqual({ a: 1, b: 2 });
    expect(more.body.data.price.total).toEqual(TOTAL);

    const res = await call('PATCH', `/v1/itineraries/${cart.id}`, {
      passengers: { adults: 1, children: 0, infants: 0 },
    });
    expect(res.status).toBe(200);
    const solo = res.body.data;
    expectItinerary(solo);
    expect(solo.passengers).toEqual({ adults: 1, children: 0, infants: 0 });
    expect(solo.slots).toEqual([{ id: '1', type: 'ADT', index: 0, travelerId: 'trv_1' }]);
    expect(solo.price.total).toEqual(INR('11186.75'));
    expect(solo.travelers.map((t) => t.firstName)).toEqual(['Arjun']);

    // a type the offers do not price pays a share of the adult fare
    const seniors = await call('PATCH', `/v1/itineraries/${cart.id}`, {
      passengers: { adults: 1, children: 0, infants: 0, infantsSeated: 1 },
    });
    expect(seniors.body.data.slots.map((s) => s.type)).toEqual(['ADT', 'INS']);
    expect(seniors.body.data.price.total).toEqual(INR('19576.81'));

    for (const passengers of [
      { adults: 0, children: 1, infants: 0 },
      { adults: 1, children: 0, infants: 2 },
      { adults: 10, children: 0, infants: 0 },
      { adults: 1.5 },
      'two',
    ]) {
      expectProblem(
        await call('PATCH', `/v1/itineraries/${cart.id}`, { passengers }),
        422,
        'VALIDATION_FAILED'
      );
    }
    expectProblem(
      await call('PATCH', `/v1/itineraries/${cart.id}`, { metadata: 'x' }),
      422,
      'VALIDATION_FAILED'
    );
  });

  it('replaces, adds and removes offers', async () => {
    use();
    const first = pricedOffer('s1');
    const second = { ...pricedOffer('s2'), id: 's2:1' };
    const cart = await createCart({ offerIds: [first.id], offers: [first] });
    const path = `/v1/itineraries/${cart.id}/offers`;

    const added = await call('PATCH', path, {
      op: 'add',
      offerId: second.id,
      offers: [first, second],
      bookingRequirements: { phoneNumberRequired: true },
    });
    expect(added.status).toBe(200);
    expectItinerary(added.body.data);
    expect(added.body.data.offers.map((o) => o.id)).toEqual(['s1:1', 's2:1']);
    expect(added.body.data.price.total).toEqual(INR('64035.08'));
    expect(added.body.data.bookingRequirements).toEqual({ phoneNumberRequired: true });

    const removed = await call('PATCH', path, { op: 'remove', offerId: 's1:1' });
    expect(removed.body.data.offers.map((o) => o.id)).toEqual(['s2:1']);
    expect(removed.body.data.price.total).toEqual(TOTAL);

    const swapped = await call('PATCH', path, {
      op: 'replace',
      offerId: first.id,
      replaces: 's2:1',
      offers: [first],
    });
    expect(swapped.body.data.offers.map((o) => o.id)).toEqual(['s1:1']);

    expectProblem(await call('PATCH', path, { op: 'remove', offerId: 'nope' }), 404, 'NOT_FOUND');
    const last = await call('PATCH', path, { op: 'remove', offerId: 's1:1' });
    expectProblem(last, 422, 'VALIDATION_FAILED');
    expect(last.body.errors[0].code).toBe('last_offer');
    expectProblem(
      await call('PATCH', path, { op: 'add', offerId: 's3:1' }),
      422,
      'VALIDATION_FAILED'
    );
    expectProblem(await call('PATCH', path, { op: 'shuffle' }), 422, 'VALIDATION_FAILED');
    const mixed = await call('PATCH', path, {
      op: 'add',
      offers: [
        first,
        { ...second, price: { ...second.price, total: { amount: '10.00', currency: 'USD' } } },
      ],
    });
    expectProblem(mixed, 422, 'VALIDATION_FAILED');
    expect(mixed.body.errors[0].code).toBe('currency_mismatch');
  });

  it('applies, lists and removes promo codes', async () => {
    use();
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/promo`;

    const applied = await call('POST', path, { code: 'SAVE10' });
    expect(applied.status).toBe(200);
    expectItinerary(applied.body.data);
    expect(applied.body.data.promo).toEqual({
      code: 'SAVE10',
      label: '10% off your flights',
      discount: INR('3201.75'),
      conditions: 'Applies to the flight fare, once per booking.',
    });
    expect(applied.body.data.price.total).toEqual(INR('28815.79'));
    expect(applied.body.data.price.discounts).toEqual(INR('3201.75'));
    // stateful: the promo is on the cart from now on, and one code replaces another
    expect((await call('GET', `/v1/itineraries/${cart.id}`)).body.data.promo.code).toBe('SAVE10');
    const flat = await call('POST', path, { code: 'flat500' });
    expect(flat.body.data.promo).toMatchObject({ code: 'FLAT500', discount: INR('500.00') });
    expect(flat.body.data.price.total).toEqual(INR('31517.54'));

    expectProblem(await call('POST', path, { code: 'BAD' }), 422, 'PROMO_INVALID');
    expectProblem(await call('POST', path, { code: 'EXPIRED' }), 422, 'PROMO_EXPIRED');
    expectProblem(await call('POST', path, { code: 'MEMBERS15' }), 422, 'PROMO_NOT_ELIGIBLE');
    expectProblem(await call('POST', path, {}), 422, 'PROMO_INVALID');
    // a refused code leaves the cart as it was
    expect((await call('GET', `/v1/itineraries/${cart.id}`)).body.data.promo.code).toBe('FLAT500');

    const removed = await call('DELETE', path);
    expect(removed.status).toBe(200);
    expect(removed.body.data.promo).toBeUndefined();
    expect(removed.body.data.price.total).toEqual(TOTAL);
    expect(removed.body.data.price.discounts).toBeUndefined();

    const listed = await call('GET', `/v1/itineraries/${cart.id}/promos`);
    expect(listed.body.data).toEqual(promosFixture);
    for (const coupon of listed.body.data) {
      expect(typeof coupon.code).toBe('string');
      expect(typeof coupon.label).toBe('string');
      expect(typeof coupon.discount).toBe('string');
    }
  });

  it('takes another promo table and coupon list', async () => {
    use({
      promos: { HALF: { percent: 50, label: 'Half price' } },
      coupons: [{ code: 'HALF', label: 'Half price', discount: '50%' }],
    });
    const cart = await createCart();
    const half = await call('POST', `/v1/itineraries/${cart.id}/promo`, { code: 'HALF' });
    expect(half.body.data.price.total).toEqual(INR('16008.77'));
    expectProblem(
      await call('POST', `/v1/itineraries/${cart.id}/promo`, { code: 'SAVE10' }),
      422,
      'PROMO_INVALID'
    );
    const listed = await call('GET', `/v1/itineraries/${cart.id}/promos`);
    expect(listed.body.data).toEqual([{ code: 'HALF', label: 'Half price', discount: '50%' }]);
  });

  it('answers the requirements, with documents across a border', async () => {
    use();
    const cart = await createCart();
    const res = await call('GET', `/v1/itineraries/${cart.id}/requirements`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(requirementsFixture);

    const abroad = pricedOffer('s3');
    abroad.slices[0].segments[0].destination.countryCode = 'AE';
    const intl = await createCart({ offerIds: [abroad.id], offers: [abroad] });
    const rules = (await call('GET', `/v1/itineraries/${intl.id}/requirements`)).body.data;
    expect(rules.apis).toBe(true);
    expect(rules.perType.ADT.documents).toEqual([
      { types: ['passport'], required: true, minValidityMonths: 6 },
    ]);
    expect(rules.perType.ADT.fields).toContainEqual(
      expect.objectContaining({ path: 'nationality', required: true })
    );
    expect(intl.requirements).toEqual(rules);
  });

  it('echoes the travelers with ids and fills the slots', async () => {
    use();
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/travelers`;
    const body = clone(travelersFixture);
    delete body.travelers[1].slotId; // matched by order and type
    const res = await call('PUT', path, body);
    expect(res.status).toBe(200);
    const saved = res.body.data;
    expectItinerary(saved);
    expect(saved.travelers.map((t) => [t.id, t.slotId, t.type, t.firstName])).toEqual([
      ['trv_1', '1', 'ADT', 'Arjun'],
      ['trv_2', '2', 'ADT', 'Priya'],
      ['trv_3', '3', 'CHD', 'Kabir'],
      ['trv_4', '4', 'INF', 'Anaya'],
    ]);
    expect(saved.slots.map((s) => s.travelerId)).toEqual(['trv_1', 'trv_2', 'trv_3', 'trv_4']);
    expect(saved.contact).toEqual(travelersFixture.contact);
    // a second PUT keeps the ids of the slots
    const again = await call('PUT', path, clone(travelersFixture));
    expect(again.body.data.travelers.map((t) => t.id)).toEqual([
      'trv_1',
      'trv_2',
      'trv_3',
      'trv_4',
    ]);
    expect((await call('GET', `/v1/itineraries/${cart.id}`)).body.data.travelers).toHaveLength(4);
  });

  it('produces the traveler error scenarios', async () => {
    use();
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/travelers`;
    const withChange = (change) => {
      const body = clone(travelersFixture);
      change(body);
      return call('PUT', path, body);
    };

    const mismatch = await withChange((b) => (b.travelers[0].lastName = 'Mismatch'));
    expectProblem(mismatch, 422, 'NAME_MISMATCH');
    expect(mismatch.body.errors[0].source.pointer).toBe('/travelers/0/lastName');
    const doc = await withChange(
      (b) =>
        (b.travelers[1].documents = [
          { type: 'passport', number: 'INVALID', issuingCountry: 'IN', expiry: '2030-01-01' },
        ])
    );
    expectProblem(doc, 422, 'DOCUMENT_INVALID');
    expect(doc.body.errors[0].source.pointer).toBe('/travelers/1/documents/0/number');
    const twice = await withChange((b) => (b.travelers[1] = { ...b.travelers[0], slotId: '2' }));
    expectProblem(twice, 422, 'DUPLICATE_TRAVELER');

    const few = await withChange((b) => b.travelers.pop());
    expectProblem(few, 422, 'VALIDATION_FAILED');
    expect(few.body.errors[0].code).toBe('travelerCount');
    expectProblem(await call('PUT', path, { travelers: [] }), 422, 'VALIDATION_FAILED');
    expectProblem(await withChange((b) => delete b.contact), 422, 'VALIDATION_FAILED');
    expectProblem(await withChange((b) => (b.travelers[2].slotId = '9')), 422, 'VALIDATION_FAILED');
    expectProblem(
      await withChange((b) => (b.travelers[3].lastName = ' ')),
      422,
      'VALIDATION_FAILED'
    );
    // nothing was stored by the refused requests
    expect((await call('GET', `/v1/itineraries/${cart.id}`)).body.data.travelers).toBeUndefined();
  });

  it('changes the contact alone', async () => {
    use();
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/contact`;
    const contact = {
      email: 'new@example.com',
      phone: { countryCode: '91', number: '9000000000' },
    };
    const res = await call('PATCH', path, { contact });
    expect(res.status).toBe(200);
    expect(res.body.data.contact).toEqual(contact);
    expectProblem(
      await call('PATCH', path, { contact: { phone: contact.phone } }),
      422,
      'VALIDATION_FAILED'
    );
  });

  it('records the consent to a price change', async () => {
    const { clock } = use();
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/price/accept`;
    expectProblem(await call('POST', path, {}), 422, 'VALIDATION_FAILED');

    clock.now = NOW + MINUTE;
    const res = await call('POST', path, { from: TOTAL, to: INR('33000.00') });
    expect(res.status).toBe(200);
    expect(res.body.data.priceChange).toEqual({
      from: TOTAL,
      to: INR('33000.00'),
      acceptedAt: '2027-06-01T10:01:00Z',
    });

    // with the newly priced offers the cart is re-priced and `to` is its new total
    const dearer = pricedOffer('s1');
    dearer.price.total = INR('33214.54');
    const synced = await call('POST', path, { from: TOTAL, to: INR('1.00'), offers: [dearer] });
    expect(synced.body.data.price.total).toEqual(INR('33214.54'));
    expect(synced.body.data.priceChange).toMatchObject({ from: TOTAL, to: INR('33214.54') });
    // the consent already recorded is enough for a repeat
    expect((await call('POST', path, {})).status).toBe(200);
  });

  it('extends a cart by ten minutes, three times', async () => {
    use();
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/extend`;
    const first = await call('POST', path);
    expect(first.status).toBe(200);
    expect(first.body.data.expiresAt).toBe('2027-06-01T10:30:00Z');
    expect(first.body.meta).toEqual({ expiresAt: '2027-06-01T10:30:00Z', extensionsLeft: 2 });
    await call('POST', path);
    expect((await call('POST', path)).body.data.expiresAt).toBe('2027-06-01T10:50:00Z');
    const denied = await call('POST', path);
    expectProblem(denied, 409, 'EXTEND_NOT_ALLOWED');
    expect(denied.body).toMatchObject({ itineraryId: cart.id, extensions: 3, maxExtensions: 3 });
    expect((await call('GET', `/v1/itineraries/${cart.id}`)).body.data.expiresAt).toBe(
      '2027-06-01T10:50:00Z'
    );

    use({ extendMs: 5 * MINUTE, maxExtensions: 1, ttlMs: MINUTE });
    const short = await createCart();
    expect(short.expiresAt).toBe('2027-06-01T10:01:00Z');
    const more = await call('POST', `/v1/itineraries/${short.id}/extend`);
    expect(more.body.data.expiresAt).toBe('2027-06-01T10:06:00Z');
    expectProblem(
      await call('POST', `/v1/itineraries/${short.id}/extend`),
      409,
      'EXTEND_NOT_ALLOWED'
    );
    expectProblem(
      await call('POST', `/v1/itineraries/${cart.id}/extend`, undefined, {
        ...GUEST,
        'X-Mock-Scenario': 'denied',
      }),
      409,
      'EXTEND_NOT_ALLOWED'
    );
  });
});

describe('itinerary handlers: price lock', () => {
  it('lists the price-lock products of a cart', async () => {
    use();
    const cart = await createCart();
    const res = await call('GET', `/v1/itineraries/${cart.id}/price-lock`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(lockOptionsFixture);
    for (const option of res.body.data) {
      expect(typeof option.id).toBe('string');
      expect(Number.isInteger(option.durationHours)).toBe(true);
      expectMoney(option.fee);
      expectMoney(option.capAmount);
      expect(typeof option.terms).toBe('string');
    }
  });

  it('locks the price as a booking and resumes the lock into a fresh cart', async () => {
    const { clock, db } = use();
    const cart = await createCart({ offerIds: ['s1:1'], promoCode: 'SAVE10' });
    const res = await call('POST', `/v1/itineraries/${cart.id}/price-lock`, {
      optionId: 'lock_24h',
    });
    expect(res.status).toBe(201);
    const booking = res.body.data;
    expect(booking).toMatchObject({
      id: 'bkg_1',
      reference: 'PL0001',
      type: 'price_lock',
      status: 'pending_payment',
      airlineLocators: [],
      tickets: [],
      travelers: [],
      documents: [],
      protections: [],
      createdAt: '2027-06-01T10:00:00Z',
      holdExpiresAt: '2027-06-02T10:00:00Z',
      payment: {
        total: INR('499.00'),
        paid: INR('0.00'),
        due: INR('499.00'),
        dueBy: '2027-06-01T10:30:00Z',
        methods: [],
      },
      metadata: { lockId: 'lock_1', optionId: 'lock_24h', itineraryId: cart.id },
    });
    expect(booking.availableActions).toContain('pay_now');
    expectItinerary(booking.itinerary);
    expect(booking.itinerary.lockId).toBe('lock_1');
    expect((await call('GET', `/v1/itineraries/${cart.id}`)).body.data.lockId).toBe('lock_1');
    expect(db.collection('itinerary.locks').get('lock_1')).toMatchObject({
      itineraryId: cart.id,
      bookingId: 'bkg_1',
    });

    clock.now = NOW + 60 * MINUTE; // the first cart is long gone, the lock is not
    const resumed = await call('POST', '/v1/price-locks/lock_1/itinerary');
    expect(resumed.status).toBe(201);
    const fresh = resumed.body.data;
    expectItinerary(fresh);
    expect(fresh).toMatchObject({
      id: 'itn_2',
      status: 'active',
      lockId: 'lock_1',
      createdAt: '2027-06-01T11:00:00Z',
      expiresAt: '2027-06-01T11:20:00Z',
    });
    expect(fresh.price.total).toEqual(INR('28815.79'));
    expect(fresh.promo.code).toBe('SAVE10');
    expect(fresh.offers).toEqual(cart.offers);
    expect(resumed.body.meta).toEqual({
      expiresAt: '2027-06-01T11:20:00Z',
      lockedUntil: '2027-06-02T10:00:00Z',
    });
    // the promo stays part of the locked price when the new cart is changed
    const meta = await call('PATCH', '/v1/itineraries/itn_2', { metadata: { from: 'lock' } });
    expect(meta.body.data.price.total).toEqual(INR('28815.79'));
  });

  it('produces the price-lock error scenarios', async () => {
    const { clock } = use();
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/price-lock`;
    expectProblem(await call('POST', path, {}), 422, 'VALIDATION_FAILED');
    expectProblem(await call('POST', path, { optionId: 'lock_1y' }), 404, 'NOT_FOUND');
    expectProblem(await call('POST', '/v1/price-locks/lock_missing/itinerary'), 404, 'NOT_FOUND');
    expectProblem(await call('POST', '/v1/price-locks/lock_77/itinerary'), 404, 'NOT_FOUND');
    const gone = await call('POST', '/v1/price-locks/lock_expired/itinerary');
    expectProblem(gone, 410, 'PRICE_LOCK_EXPIRED');
    expect(gone.body.lockId).toBe('lock_expired');

    await call('POST', path, { optionId: 'lock_24h' });
    clock.now = NOW + 24 * 60 * MINUTE;
    expectProblem(
      await call('POST', '/v1/price-locks/lock_1/itinerary'),
      410,
      'PRICE_LOCK_EXPIRED'
    );
  });

  it('only sells price-lock products that have an id, a duration and a fee', async () => {
    use({
      lockOptions: [
        { id: 'no_fee', durationHours: 1, terms: 'no fee' },
        { id: 'no_time', fee: INR('99.00'), terms: 'no duration' },
        { durationHours: 2, fee: INR('99.00'), terms: 'no id' },
        { id: 'hour', durationHours: 1, fee: INR('99.00'), terms: 'one hour' },
      ],
    });
    const cart = await createCart();
    const path = `/v1/itineraries/${cart.id}/price-lock`;
    const listed = await call('GET', path);
    expect(listed.body.data).toEqual([
      { id: 'hour', durationHours: 1, fee: INR('99.00'), terms: 'one hour' },
    ]);
    // a product that could not be priced is unknown, not a crash
    expectProblem(await call('POST', path, { optionId: 'no_fee' }), 404, 'NOT_FOUND');
    const locked = await call('POST', path, { optionId: 'hour' });
    expect(locked.status).toBe(201);
    expect(locked.body.data.holdExpiresAt).toBe('2027-06-01T11:00:00Z');
  });

  it('expresses another currency and a contact on the booking', async () => {
    use();
    const offer = pricedOffer('s1');
    const usd = (m) => ({ ...m, currency: 'USD' });
    for (const key of ['total', 'base', 'taxes', 'fees', 'perPax'])
      offer.price[key] = usd(offer.price[key]);
    const cart = await createCart({ offerIds: [offer.id], offers: [offer] });
    expect(cart.price.total).toEqual({ amount: '32017.54', currency: 'USD' });
    await call('PATCH', `/v1/itineraries/${cart.id}/contact`, {
      contact: travelersFixture.contact,
    });
    const options = (await call('GET', `/v1/itineraries/${cart.id}/price-lock`)).body.data;
    expect(options[0].fee).toEqual({ amount: '499.00', currency: 'USD' });
    const booking = (
      await call('POST', `/v1/itineraries/${cart.id}/price-lock`, { optionId: 'lock_72h' })
    ).body.data;
    expect(booking.payment.due).toEqual({ amount: '999.00', currency: 'USD' });
    expect(booking.contact).toEqual(travelersFixture.contact);
    expect(booking.holdExpiresAt).toBe('2027-06-04T10:00:00Z');
  });
});

describe('itinerary handlers: shared state', () => {
  it('keeps carts as plain itineraries in db.collection("itineraries")', async () => {
    const { db } = use();
    const cart = await createCart();
    const record = db.collection('itineraries').get(cart.id);
    expect(record).toMatchObject({ id: cart.id, status: 'active' });
    expect(Array.isArray(record.offers)).toBe(true);
    expect(Array.isArray(record.slots)).toBe(true);
    expect(record.price.total).toEqual(TOTAL);
  });

  it('is independent per createHandlers() call and shared through options.db', async () => {
    const db = createMockDb({ now: () => NOW });
    server.use(...createHandlers({ db, baseUrl: 'https://one.example' }));
    server.use(...createHandlers({ db, baseUrl: 'https://two.example' }));
    server.use(...createHandlers({ baseUrl: 'https://solo.example' }));
    const made = await call(
      'POST',
      '/v1/itineraries',
      { offerIds: ['s1:1'] },
      GUEST,
      'https://one.example'
    );
    const id = made.body.data.id;
    const seen = await call(
      'GET',
      `/v1/itineraries/${id}`,
      undefined,
      GUEST,
      'https://two.example'
    );
    expect(seen.status).toBe(200);
    expect(seen.body.data).toEqual(made.body.data);
    const alone = await call(
      'GET',
      `/v1/itineraries/${id}`,
      undefined,
      GUEST,
      'https://solo.example'
    );
    expectProblem(alone, 404, 'NOT_FOUND');
  });

  it('shows the selections of the ancillaries backend on the cart, with their total', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    server.use(...createAncillariesHandlers({ db, now: () => NOW }));
    const cart = await createCart();
    const segmentId = cart.offers[0].slices[0].segments[0].id;

    // the ancillaries routes serve the very cart the itinerary routes created
    const catalog = await call('GET', `/v1/itineraries/${cart.id}/ancillaries`);
    expect(catalog.status).toBe(200);
    expect(catalog.body.data.seatMapsAvailable).toContain(segmentId);

    db.collection('selections').set(cart.id, [
      {
        id: 'sel_1',
        serviceId: 'svc_meal',
        type: 'meal',
        passengerId: '1',
        segmentId,
        quantity: 1,
        price: INR('450.00'),
      },
      {
        id: 'sel_2',
        serviceId: 'svc_gone',
        type: 'meal',
        passengerId: '1',
        segmentId: 'not-in-the-cart',
        quantity: 1,
        price: INR('999.00'),
      },
    ]);
    const read = (await call('GET', `/v1/itineraries/${cart.id}`)).body.data;
    expect(read.ancillaries.map((s) => s.id)).toEqual(['sel_1']);
    expect(read.price.ancillaries).toEqual(INR('450.00'));
    expect(read.price.total).toEqual(INR('32467.54'));
    // the promo is taken off the flights, the selections come on top
    const promo = (await call('POST', `/v1/itineraries/${cart.id}/promo`, { code: 'SAVE10' })).body
      .data;
    expect(promo.price.total).toEqual(INR('29265.79'));
    // the record itself stays the flights total (what the ancillaries routes add to)
    expect(db.collection('itineraries').get(cart.id).price.total).toEqual(INR('28815.79'));
  });

  it('adds latency when asked to', async () => {
    server.use(...createHandlers({ delayMs: 20 }));
    const started = Date.now();
    const res = await call('POST', '/v1/itineraries', { offerIds: ['s1:1'] });
    expect(res.status).toBe(201);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });
});
