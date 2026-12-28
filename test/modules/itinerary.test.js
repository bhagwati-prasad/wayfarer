// Tests for src/modules/itinerary.js (docs/api/06-itinerary.md §1): the module driven against the
// in-memory backend of src/mock/handlers/itinerary.js through the handlers registered on the MSW
// server of test/setup.js, with a real test context (test/helpers/ctx.js). The pricing route belongs
// to the offers handlers, so it is answered inline from the Amadeus fixtures. Contexts are destroyed
// after every test so no timer, listener or request leaks.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { http as msw, HttpResponse, getResponse } from 'msw';
import { server } from '../setup.js';
import { createItineraryModule } from '../../src/modules/itinerary.js';
import { createHandlers } from '../../src/mock/handlers/itinerary.js';
import { createMockDb } from '../../src/mock/db.js';
import { createTestContext } from '../helpers/ctx.js';
import { fromIssueArray } from '../../src/adapters/amadeus/common.js';
import { combineOffers, fromPricingResponse } from '../../src/adapters/amadeus/pricing.js';
import { mergeOneWaySearches } from '../../src/adapters/amadeus/search.js';
import pricingFixture from '../../src/mock/fixtures/amadeus/pricing.json';
import priceChangedFixture from '../../src/mock/fixtures/amadeus/pricing-price-changed.json';
import searchOut from '../../src/mock/fixtures/amadeus/search-oneway-out.json';
import searchIn from '../../src/mock/fixtures/amadeus/search-oneway-in.json';
import sellFailure from '../../src/mock/fixtures/amadeus/errors/34651-segment-sell-failure.json';
import notCombinable from '../../src/mock/fixtures/amadeus/errors/2668-parameter-combination-invalid.json';
import requirementsFixture from '../../src/mock/fixtures/itinerary/requirements.json';
import promosFixture from '../../src/mock/fixtures/itinerary/promos.json';
import lockOptionsFixture from '../../src/mock/fixtures/itinerary/price-lock-options.json';
import travelersFixture from '../../src/mock/fixtures/itinerary/travelers.json';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  ItineraryExpiredError,
  NotFoundError,
  OfferExpiredError,
  OfferUnavailableError,
  PriceChangedError,
  UnprocessableError,
  ValidationError,
} from '../../src/errors/index.js';

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

const BASE = 'https://api.ota.com';
const PRICING = '/v1/shopping/flight-offers/pricing';
const FAKE_TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'];
const T0 = Date.parse('2027-06-01T10:00:00Z');
const MINUTE = 60 * 1000;
const INR = (amount) => ({ amount, currency: 'INR' });
const TOTAL = INR('32017.54');
const CHANGED_TOTAL = INR('34411.54');
const INITIAL = {
  current: null,
  status: 'idle',
  priceChange: null,
  requirements: null,
  travelers: [],
  contact: null,
  promo: null,
  expiresAt: null,
  lockId: null,
  error: null,
};
const NETWORK_FUNCTIONS = [
  'create',
  'get',
  'resume',
  'replaceOffer',
  'addOffer',
  'removeOffer',
  'setPassengers',
  'reprice',
  'acceptPriceChange',
  'applyPromo',
  'removePromo',
  'eligiblePromos',
  'requirements',
  'setTravelers',
  'setContact',
  'setMetadata',
  'extend',
  'lockOptions',
  'lock',
  'fromLock',
];
const GETTERS = [
  'current',
  'travelers',
  'contact',
  'slots',
  'priceBreakdown',
  'validate',
  'expiry',
  'summary',
  'holdPolicy',
  'clear',
];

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

/** Fake clock starting at `T0` (the handlers and the context read the same `Date`). */
function fakeClock() {
  vi.useFakeTimers({ toFake: FAKE_TIMERS, now: T0 });
}

/** Let the requests a synchronous call fired reach the backend. */
async function settle(times = 20) {
  for (let i = 0; i < times; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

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

/** The priced SDK offer of `pricing.json` under a session (id `<session>:1`). */
function pricedOffer(sessionId = 's1', change) {
  const offer = clone(fromPricingResponse(clone(pricingFixture), { ctx: { sessionId } }).offers[0]);
  if (change) change(offer);
  return offer;
}

/** The pricing answer of the facade for the offers that were sent, priced as sent. */
function pricedAsSent(body, change) {
  const answer = {
    data: {
      type: 'flight-offers-pricing',
      flightOffers: clone(body.data.flightOffers),
      bookingRequirements: clone(pricingFixture.data.bookingRequirements),
    },
    included: clone(pricingFixture.included),
    dictionaries: clone(pricingFixture.dictionaries),
  };
  if (change) change(answer);
  return HttpResponse.json(answer);
}

function problem(status, code, extensions = {}) {
  return HttpResponse.json(
    {
      type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
      title: code,
      status,
      detail: `${code} (test)`,
      code,
      requestId: 'req_test',
      ...extensions,
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } }
  );
}

/** The problem document the facade answers an Amadeus failure with (C-5). */
function amadeusProblem(status, fixture) {
  const mapped = fromIssueArray(clone(fixture.errors), { httpStatus: status }).problem;
  return HttpResponse.json(
    {
      ...mapped,
      type: `https://api.ota.com/problems/${String(mapped.code).toLowerCase().replace(/_/g, '-')}`,
      detail: mapped.detail ?? mapped.title,
      requestId: 'req_amadeus',
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } }
  );
}

/**
 * A context with the mock backend, the inline pricing route, the offers of the search in the
 * `offers` slice, the module under test, and a log of every request that reached the backend.
 * `backend` shares a db / storage with another setup (a page reload).
 */
function setup(options = {}) {
  const {
    handlers: handlerOptions = {},
    offers = [pricedOffer()],
    pricing = null,
    extra = [],
    modules = {},
    slices = {},
    db = createMockDb(),
    stored,
    ...contextOptions
  } = options;
  /** @type {Array<{ method: string, path: string, body: any, headers: Record<string, string> }>} */
  const log = [];
  const state = { pricing };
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
    msw.post(`${BASE}${PRICING}`, async ({ request }) => {
      const body = await request.json();
      return state.pricing ? state.pricing(body, request) : pricedAsSent(body);
    }),
    ...createHandlers({ db, ...handlerOptions })
  );
  const t = createTestContext({ guest: true, fetch: localFetch, ...contextOptions, modules });
  if (stored) t.storage.set('itinerary.id', stored);
  t.store.registerSlice('offers', {
    initial: { byId: Object.fromEntries(offers.map((offer) => [offer.id, offer])) },
  });
  for (const [name, initial] of Object.entries(slices)) t.store.registerSlice(name, { initial });
  const itinerary = createItineraryModule(t.ctx);
  t.register('itinerary', itinerary);
  cleanup.push(t);
  return {
    t,
    db,
    log,
    state,
    itinerary,
    slice: () => t.store.get('itinerary'),
    paths: () => log.map((entry) => `${entry.method} ${entry.path.split('?')[0]}`),
    events: (pattern) => t.emitted(pattern).map((entry) => entry.payload),
    tracked: () => t.emitted('telemetry:track').map((entry) => entry.payload.event),
  };
}

/** `setup()` with a cart already created (the log starts empty afterwards). */
async function withCart(options = {}, params = { offerIds: ['s1:1'] }) {
  const s = setup(options);
  const cart = await s.itinerary.create(params);
  s.log.length = 0;
  return { ...s, cart };
}

const travelers = () => clone(travelersFixture.travelers);
const contact = () => clone(travelersFixture.contact);

/** The create route of a backend whose cart does not carry its requirements. */
function createWithoutRequirements(db) {
  return msw.post(`${BASE}/v1/itineraries`, async ({ request }) => {
    const inner = await getResponse(createHandlers({ db }), request.clone());
    const body = await inner.json();
    delete body.data.requirements;
    return HttpResponse.json(body, { status: inner.status });
  });
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

describe('createItineraryModule', () => {
  it('registers the slice and exposes every documented function plus destroy()', () => {
    const { itinerary, slice } = setup();
    expect(slice()).toEqual(INITIAL);
    for (const name of [...NETWORK_FUNCTIONS, ...GETTERS, 'destroy']) {
      expect(typeof itinerary[name], name).toBe('function');
    }
    expect(Object.keys(itinerary).sort()).toEqual(
      [...NETWORK_FUNCTIONS, ...GETTERS, 'destroy'].sort()
    );
  });

  it('answers the getters without a cart', () => {
    const { itinerary, paths } = setup({ config: { currency: 'INR' } });
    expect(itinerary.current()).toBeNull();
    expect(itinerary.travelers()).toEqual([]);
    expect(itinerary.contact()).toBeNull();
    expect(itinerary.slots()).toEqual([]);
    expect(itinerary.expiry()).toBeNull();
    expect(itinerary.holdPolicy()).toBeNull();
    const zero = INR('0.00');
    expect(itinerary.priceBreakdown()).toEqual({
      total: zero,
      base: zero,
      taxes: zero,
      fees: zero,
      perPax: zero,
      items: [],
    });
    expect(itinerary.summary()).toEqual({
      id: null,
      status: 'idle',
      route: '',
      slices: [],
      dates: null,
      pax: { counts: { adults: 0, children: 0, infants: 0 }, total: 0, text: '' },
      perPax: zero,
      total: zero,
      countdown: null,
      items: [],
      promo: null,
    });
    expect(itinerary.validate()).toEqual({
      valid: false,
      issues: [expect.objectContaining({ path: 'itinerary', code: 'required' })],
    });
    expect(paths()).toEqual([]);
  });

  it('uses a neutral currency while none is known', () => {
    const { itinerary } = setup();
    expect(itinerary.priceBreakdown().total).toEqual({ amount: '0.00', currency: 'XXX' });
  });

  it('keeps no state outside its context', async () => {
    const one = setup();
    const two = setup();
    await one.itinerary.create({ offerIds: ['s1:1'] });
    expect(one.itinerary.current()).not.toBeNull();
    expect(two.itinerary.current()).toBeNull();
    expect(two.slice()).toEqual(INITIAL);
  });
});

// ── create ───────────────────────────────────────────────────────────────────────────────────────

describe('itinerary.create', () => {
  it('prices the offer, creates the cart and mirrors it into the slice', async () => {
    fakeClock();
    const { itinerary, log, paths, slice, t, events, tracked } = setup({
      slices: { search: { sessionId: 'sess_7' } },
    });
    const cart = await itinerary.create({
      offerIds: ['s1:1'],
      passengers: { adults: 2, children: 1, infants: 1 },
      metadata: { campaign: 'spring' },
    });
    expect(paths()).toEqual([`POST ${PRICING}`, 'POST /v1/itineraries']);

    // the pricing call goes through the adapter: the whole raw offer, the cart sub-resources
    const pricing = log[0];
    expect(pricing.path).toBe(
      `${PRICING}?forceClass=true&include=bags%2Cother-services%2Cdetailed-fare-rules`
    );
    expect(pricing.body.data.type).toBe('flight-offers-pricing');
    expect(pricing.body.data.flightOffers.map((o) => o.id)).toEqual(['1']);
    expect(pricing.body.data.additionalInformation).toEqual({ fareRules: true });
    expect(pricing.headers['x-guest-token']).toBe('gt_test');

    // the cart carries the priced offers (raw included) and what the provider asked for
    const sent = log[1].body;
    expect(sent.offerIds).toEqual(['s1:1']);
    expect(sent.offers).toHaveLength(1);
    expect(sent.offers[0].raw.travelerPricings).toHaveLength(4);
    expect(sent.passengers).toEqual({ adults: 2, children: 1, infants: 1 });
    expect(sent.searchSessionId).toBe('sess_7');
    expect(sent.metadata).toEqual({ campaign: 'spring' });
    expect(sent.bookingRequirements).toEqual(pricingFixture.data.bookingRequirements);
    expect(sent).not.toHaveProperty('promoCode');

    expect(cart).toMatchObject({
      id: 'itn_1',
      status: 'active',
      passengers: { adults: 2, children: 1, infants: 1 },
      ancillaries: [],
      createdAt: '2027-06-01T10:00:00Z',
      expiresAt: '2027-06-01T10:20:00Z',
      metadata: { campaign: 'spring' },
    });
    expect(cart.price.total).toEqual(TOTAL);
    expect(cart.offers.map((o) => o.id)).toEqual(['s1:1']);
    expect(cart.offers[0].raw.id).toBe('1');
    expect(cart.slots.map((s) => `${s.id}:${s.type}`)).toEqual([
      '1:ADT',
      '2:ADT',
      '3:CHD',
      '4:INF',
    ]);
    expect(cart).not.toHaveProperty('bookingRequirements');
    expect(cart).not.toHaveProperty('priceChange');

    expect(itinerary.current()).toBe(cart);
    expect(slice()).toEqual({
      ...INITIAL,
      current: cart,
      status: 'active',
      requirements: cart.requirements,
      expiresAt: '2027-06-01T10:20:00Z',
    });
    expect(t.storage.get('itinerary.id')).toBe('itn_1');
    expect(events('itinerary:created')).toEqual([expect.objectContaining({ itinerary: cart })]);
    expect(events('offer:priceChanged')).toEqual([]);
    expect(tracked()).toContain('add_to_cart');
  });

  it('merges the backend requirements with those of the pricing answer', async () => {
    const { cart } = await withCart();
    const rules = cart.requirements;
    // OTA rules of the backend
    expect(rules.nameRules).toEqual(requirementsFixture.nameRules);
    expect(rules.ageRules).toEqual(requirementsFixture.ageRules);
    expect(rules.gstAvailable).toBe(true);
    expect(rules.apis).toBe(false);
    // provider flags of the pricing answer (C-23)
    expect(rules.threeDsRequired).toBe(true);
    expect(rules.perType.ADT.fields).toContainEqual({
      path: 'gender',
      required: true,
      options: ['M', 'F'],
    });
    expect(rules.perType.ADT.fields).toContainEqual({
      path: 'nationality',
      required: false,
      pattern: '^[A-Za-z]{2}$',
    });
    expect(rules.perType.ADT.documents).toEqual([
      { types: ['passport', 'national_id'], required: false },
    ]);
    expect(rules.contact).toContainEqual({
      path: 'phone.type',
      required: true,
      options: ['mobile'],
    });
    expect(rules.contact).toContainEqual({
      path: 'phone.number',
      required: true,
      pattern: '^[0-9]{1,15}$',
    });
    expect(Object.keys(rules.perTraveler)).toEqual(['1', '2', '3', '4']);
    expect(Object.keys(rules.perType).sort()).toEqual(['ADT', 'CHD', 'INF']);
  });

  it('sends a promo code and resets the ancillaries of the previous cart', async () => {
    const dirty = { context: { type: 'itinerary', id: 'old' }, selected: [{ id: 'x' }] };
    const { itinerary, log, t } = setup({
      slices: { ancillaries: { context: null, selected: [] } },
    });
    t.store.set('ancillaries', dirty);
    const cart = await itinerary.create({ offerIds: ['s1:1'], promoCode: ' SAVE10 ' });
    expect(log[1].body.promoCode).toBe('SAVE10');
    expect(cart.promo).toMatchObject({ code: 'SAVE10', discount: INR('3201.75') });
    expect(cart.price.total).toEqual(INR('28815.79'));
    expect(t.store.get('itinerary.promo')).toEqual(cart.promo);
    expect(t.store.get('ancillaries')).toEqual({ context: null, selected: [] });
  });

  it('validates the parameters before any request', async () => {
    const { itinerary, paths, slice } = setup();
    const cases = [
      [undefined, 'params', 'type'],
      ['s1:1', 'params', 'type'],
      [{}, 'offerIds', 'required'],
      [{ offerIds: [] }, 'offerIds', 'required'],
      [{ offerIds: 's1:1' }, 'offerIds', 'required'],
      [{ offerIds: ['s1:1', ' '] }, 'offerIds[1]', 'required'],
      [{ offerIds: ['s1:1', 's1:1'] }, 'offerIds[1]', 'duplicate'],
      [{ offerIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, 'offerIds', 'too_many'],
      [
        { offerIds: ['s1:1'], passengers: { adults: 0, children: 1, infants: 0 } },
        'passengers.adults',
        'min',
      ],
      [{ offerIds: ['s1:1'], passengers: 3 }, 'passengers', 'type'],
      [{ offerIds: ['s1:1'], promoCode: '!' }, 'promoCode', 'promo'],
      [{ offerIds: ['s1:1'], metadata: 'x' }, 'metadata', 'type'],
      [{ offerIds: ['s1:1'], searchSessionId: 7 }, 'searchSessionId', 'type'],
    ];
    for (const [params, path, code] of cases) {
      expectIssue(await fails(itinerary.create(params)), path, code);
    }
    expect(paths()).toEqual([]);
    expect(slice()).toEqual(INITIAL);
  });

  it('rejects an offer that is known nowhere, and a party the offers were not priced for', async () => {
    const { itinerary, paths } = setup();
    const unknown = await fails(itinerary.create({ offerIds: ['s1:1', 's9:9'] }));
    expectIssue(unknown, 'offerIds[1]', 'not_found');
    const party = await fails(
      itinerary.create({ offerIds: ['s1:1'], passengers: { adults: 1, children: 0, infants: 0 } })
    );
    expectIssue(party, 'passengers', 'passengers_mismatch');
    expect(paths()).toEqual([]);
  });

  it('looks an unknown offer up through the offers module, and finds search results', async () => {
    const offer = pricedOffer('s4');
    const get = vi.fn(async () => offer);
    const lookedUp = setup({ offers: [], modules: { offers: { get } } });
    const cart = await lookedUp.itinerary.create({ offerIds: ['s4:1'] });
    expect(get).toHaveBeenCalledWith('s4:1', {}, undefined);
    expect(cart.offers[0].id).toBe('s4:1');

    const listed = pricedOffer('s5');
    const sliced = pricedOffer('s6');
    const fromSearch = setup({
      offers: [],
      slices: { search: { offers: { byId: { 's5:1': listed } }, sliceOffers: [[sliced]] } },
    });
    expect((await fromSearch.itinerary.create({ offerIds: ['s5:1'] })).offers[0].id).toBe('s5:1');
    expect((await fromSearch.itinerary.create({ offerIds: ['s6:1'] })).offers[0].id).toBe('s6:1');
  });

  it('refuses an offer whose validity ran out', async () => {
    const stale = pricedOffer('s1', (o) => (o.expiresAt = '2020-01-01T00:00:00Z'));
    const { itinerary, paths } = setup({ offers: [stale] });
    const error = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(error).toBeInstanceOf(OfferExpiredError);
    expect(error.offerId).toBe('s1:1');
    expect(paths()).toEqual([]);
  });

  it('records a fare that moved and tells the offer changed', async () => {
    const { itinerary, events, slice } = setup({
      pricing: () => HttpResponse.json(clone(priceChangedFixture)),
    });
    const cart = await itinerary.create({ offerIds: ['s1:1'] });
    expect(cart.price.total).toEqual(CHANGED_TOTAL);
    expect(cart.priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    expect(slice().priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    expect(events('offer:priceChanged')).toEqual([
      expect.objectContaining({ offerId: 's1:1', from: TOTAL, to: CHANGED_TOTAL }),
    ]);
    expect(events('offer:priceChanged')[0].changeReasons).toContain('grandTotal');
    expect(events('itinerary:created')[0].priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    expect(itinerary.validate().issues).toContainEqual(
      expect.objectContaining({ path: 'priceChange', code: 'price_change_pending' })
    );
  });

  it('rejects with PriceChangedError when asked to (opts.meta.throwOnPriceChange)', async () => {
    const { itinerary, paths, slice, events } = setup({
      pricing: () => HttpResponse.json(clone(priceChangedFixture)),
    });
    const error = await fails(
      itinerary.create({ offerIds: ['s1:1'] }, { meta: { throwOnPriceChange: true } })
    );
    expect(error).toBeInstanceOf(PriceChangedError);
    expect(error).toMatchObject({ from: TOTAL, to: CHANGED_TOTAL, newOfferId: 's1:1' });
    expect(paths()).toEqual([`POST ${PRICING}`]);
    expect(slice()).toEqual({ ...INITIAL, error });
    expect(events('itinerary:created')).toEqual([]);
    expect(events('offer:priceChanged')).toHaveLength(1);
  });

  it('maps a failed pricing to what it means for the offers', async () => {
    const { itinerary, state, slice, paths } = setup();

    state.pricing = () => amadeusProblem(400, sellFailure);
    const sold = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(sold).toBeInstanceOf(OfferUnavailableError);
    expect(sold).toMatchObject({ reason: 'sold_out', offerId: 's1:1', status: 400 });
    expect(slice()).toEqual({ ...INITIAL, error: sold });

    state.pricing = () => amadeusProblem(400, notCombinable);
    const combination = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expectIssue(combination, 'offerIds', 'not_combinable');
    expect(combination.issues[0].params.offerIds).toEqual(['s1:1']);

    state.pricing = () => problem(410, 'OFFER_EXPIRED');
    const expired = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(expired).toBeInstanceOf(OfferExpiredError);
    expect(expired.offerId).toBe('s1:1');

    state.pricing = () => problem(400, 'SOMETHING_ELSE');
    const withdrawn = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(withdrawn).toBeInstanceOf(OfferUnavailableError);
    expect(withdrawn.reason).toBe('withdrawn');

    state.pricing = () => problem(500, 'INTERNAL_ERROR');
    const broken = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(broken).toBeInstanceOf(ApiError);
    expect(broken).not.toBeInstanceOf(OfferUnavailableError);
    expect(broken).toMatchObject({ status: 500, retryable: true });
    expect(slice().status).toBe('idle');

    state.pricing = (body) => pricedAsSent(body, (answer) => (answer.data.flightOffers = []));
    const empty = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(empty).toBeInstanceOf(OfferUnavailableError);
    // the cart route was never reached
    expect(paths().filter((p) => p !== `POST ${PRICING}`)).toEqual([]);
  });

  it('maps the problems of the cart route to SdkError subclasses', async () => {
    const scenario = (name) => ({ headers: { 'X-Mock-Scenario': name } });
    const { itinerary, slice, events } = setup();
    // the header reaches both calls: the inline pricing route ignores it
    const sold = await fails(
      itinerary.create({ offerIds: ['s1:1'] }, scenario('offer_unavailable'))
    );
    expect(sold).toBeInstanceOf(OfferUnavailableError);
    expect(sold).toMatchObject({ status: 410, code: 'OFFER_UNAVAILABLE', reason: 'sold_out' });
    expect(sold.problem.type).toBe('https://api.ota.com/problems/offer-unavailable');
    expect(typeof sold.requestId).toBe('string');
    const gone = await fails(itinerary.create({ offerIds: ['s1:1'] }, scenario('offer_expired')));
    expect(gone).toBeInstanceOf(OfferExpiredError);
    const moved = await fails(itinerary.create({ offerIds: ['s1:1'] }, scenario('price_changed')));
    expect(moved).toBeInstanceOf(PriceChangedError);
    expect(moved).toMatchObject({ from: TOTAL, to: INR('33618.42') });
    const broken = await fails(itinerary.create({ offerIds: ['s1:1'] }, scenario('error')));
    expect(broken).toBeInstanceOf(ApiError);
    expect(broken.status).toBe(500);
    expect(slice()).toEqual({ ...INITIAL, error: broken });
    expect(events('itinerary:created')).toEqual([]);
    // the next success clears the error
    await itinerary.create({ offerIds: ['s1:1'] });
    expect(slice().error).toBeNull();
  });

  it('replaces the active itinerary and abandons the previous one', async () => {
    const { itinerary, paths, db, t, events } = setup({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
    });
    const first = await itinerary.create({ offerIds: ['s1:1'] });
    const second = await itinerary.create({ offerIds: ['s2:1'] });
    await settle();
    expect(second.id).toBe('itn_2');
    expect(itinerary.current()).toBe(second);
    expect(t.storage.get('itinerary.id')).toBe('itn_2');
    expect(paths()).toContain(`DELETE /v1/itineraries/${first.id}`);
    expect(db.collection('itineraries').get(first.id).status).toBe('abandoned');
    expect(db.collection('itineraries').get(second.id).status).toBe('active');
    expect(events('itinerary:created').map((e) => e.itinerary.id)).toEqual(['itn_1', 'itn_2']);
  });

  it('gives up a create that was overtaken by a newer one', async () => {
    const { itinerary, db, paths } = setup({ offers: [pricedOffer('s1'), pricedOffer('s2')] });
    const [older, newer] = await Promise.allSettled([
      itinerary.create({ offerIds: ['s1:1'] }),
      itinerary.create({ offerIds: ['s2:1'] }),
    ]);
    expect(older.status).toBe('rejected');
    expect(older.reason).toBeInstanceOf(AbortError);
    expect(older.reason.reason).toBe('superseded');
    expect(newer.status).toBe('fulfilled');
    expect(itinerary.current().offers[0].id).toBe('s2:1');
    // the older call never reached the backend
    expect(paths()).toEqual([`POST ${PRICING}`, 'POST /v1/itineraries']);
    expect([...db.collection('itineraries').values()].map((c) => c.status)).toEqual(['active']);
  });

  it('abandons the cart an overtaken create got back', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let held = false;
    const { itinerary, db, slice } = setup({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
      extra: [
        // the first cart request hangs until released, then reaches the backend
        msw.post(`${BASE}/v1/itineraries`, async () => {
          if (held) return;
          held = true;
          await gate;
        }),
      ],
    });
    const older = fails(itinerary.create({ offerIds: ['s1:1'] }));
    await settle();
    const newer = await itinerary.create({ offerIds: ['s2:1'] });
    release();
    const error = await older;
    await settle();
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('superseded');
    expect(itinerary.current()).toBe(newer);
    expect(slice().status).toBe('active');
    const carts = [...db.collection('itineraries').values()];
    expect(carts.map((c) => [c.offers[0].id, c.status])).toEqual([
      ['s2:1', 'active'],
      ['s1:1', 'abandoned'],
    ]);
  });

  it('prices several offers together and keeps their ids', async () => {
    const { itinerary, log } = setup({ offers: [pricedOffer('a'), pricedOffer('b')] });
    const cart = await itinerary.create({ offerIds: ['a:1', 'b:1'] });
    // one request, renumbered so offer and segment ids are unique (C-3)
    const sent = log[0].body.data.flightOffers;
    expect(sent.map((o) => o.id)).toEqual(['1', '2']);
    const segmentIds = sent.flatMap((o) =>
      o.itineraries.flatMap((i) => i.segments.map((s) => s.id))
    );
    expect(new Set(segmentIds).size).toBe(4);
    expect(cart.offers.map((o) => o.id)).toEqual(['a:1', 'b:1']);
    expect(cart.offers.map((o) => o.raw.id)).toEqual(['1', '1']);
    expect(cart.price.total).toEqual(INR('64035.08'));
    expect(log[1].body.offerIds).toEqual(['a:1', 'b:1']);
  });

  it('expands a combined split-mode offer into its per-slice offers', async () => {
    const session = mergeOneWaySearches([clone(searchOut), clone(searchIn)], {
      sessionIds: ['so', 'si'],
      sessionId: 'S',
    });
    const out = session.sliceOffers[0][0];
    const back = session.sliceOffers[1][0];
    const combined = combineOffers([out, back], { sessionId: 'S' });
    const { itinerary, log } = setup({ offers: [combined] });
    const cart = await itinerary.create({ offerIds: [combined.id] });
    expect(log[0].body.data.flightOffers).toHaveLength(2);
    expect(cart.offers.map((o) => o.id)).toEqual([out.id, back.id]);
    expect(cart.price.total).toEqual(combined.price.total);
    expect(cart.slots).toHaveLength(4);
    expect(itinerary.summary().route).toBe('DEL → BOM → DEL');
  });
});

// ── get / current / resume ───────────────────────────────────────────────────────────────────────

describe('itinerary.get / current / resume', () => {
  it('answers the current cart from state and reloads it when fresh is asked', async () => {
    const { itinerary, cart, paths, db } = await withCart();
    expect(await itinerary.get()).toBe(cart);
    expect(await itinerary.get(cart.id)).toBe(cart);
    expect(paths()).toEqual([]);

    db.collection('itineraries').get(cart.id).metadata = { changed: 'elsewhere' };
    const fresh = await itinerary.get(cart.id, { fresh: true });
    expect(fresh.metadata).toEqual({ changed: 'elsewhere' });
    expect(itinerary.current()).toBe(fresh);
    expect((await itinerary.get({ fresh: true })).id).toBe(cart.id);
    expect(paths()).toEqual([`GET /v1/itineraries/${cart.id}`, `GET /v1/itineraries/${cart.id}`]);
    // what only the client knows survives the reload
    expect(fresh.requirements.threeDsRequired).toBe(true);
  });

  it('loads another cart by id and makes it the current one', async () => {
    const { itinerary, cart, db, t } = await withCart();
    db.collection('itineraries').set('itn_other', { ...clone(cart), id: 'itn_other' });
    const other = await itinerary.get('itn_other');
    expect(other.id).toBe('itn_other');
    expect(itinerary.current()).toBe(other);
    expect(t.storage.get('itinerary.id')).toBe('itn_other');
  });

  it('fails without an id or for an unknown cart', async () => {
    const { itinerary, slice } = setup();
    expectIssue(await fails(itinerary.get()), 'id', 'required');
    expectIssue(await fails(itinerary.get('itn_1', 'fresh')), 'options', 'type');
    const missing = await fails(itinerary.get('itn_404'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.status).toBe(404);
    expect(slice()).toEqual(INITIAL);
  });

  it('resumes the stored itinerary after a reload', async () => {
    fakeClock();
    const first = await withCart();
    await first.itinerary.setTravelers(travelers(), contact());
    first.t.destroy();

    const again = setup({ db: first.db, stored: first.cart.id, offers: [] });
    const cart = await again.itinerary.resume();
    expect(again.paths()).toEqual([`GET /v1/itineraries/${first.cart.id}`]);
    expect(cart.id).toBe(first.cart.id);
    expect(cart.offers[0].raw.id).toBe('1');
    expect(again.itinerary.current()).toBe(cart);
    expect(again.slice()).toMatchObject({ status: 'active', expiresAt: '2027-06-01T10:20:00Z' });
    expect(again.itinerary.travelers()).toHaveLength(4);
    expect(again.itinerary.contact()).toEqual(contact());
    // the provider rules are rebuilt from the bookingRequirements the backend kept (C-23)
    expect(cart.requirements.threeDsRequired).toBe(true);
    expect(cart.requirements.contact).toContainEqual({
      path: 'phone.type',
      required: true,
      options: ['mobile'],
    });
    expect(cart).not.toHaveProperty('bookingRequirements');
    expect(again.events('itinerary:created')).toEqual([]);
    // the expiry timers are armed again
    vi.advanceTimersByTime(20 * MINUTE);
    expect(again.events('itinerary:expired')).toHaveLength(1);
  });

  it('resolves null when nothing is stored', async () => {
    const { itinerary, paths } = setup();
    expect(await itinerary.resume()).toBeNull();
    expect(paths()).toEqual([]);
  });

  it('resolves null and forgets the id when the cart is gone, expired or abandoned', async () => {
    const missing = setup({ stored: 'itn_404' });
    expect(await missing.itinerary.resume()).toBeNull();
    expect(missing.t.storage.get('itinerary.id')).toBeUndefined();
    expect(missing.slice()).toEqual(INITIAL);

    const expired = setup({ stored: 'itn_expired' });
    expect(await expired.itinerary.resume()).toBeNull();
    expect(expired.t.storage.get('itinerary.id')).toBeUndefined();
    expect(expired.events('itinerary:expired')).toEqual([]);

    const made = await withCart();
    made.db.collection('itineraries').get(made.cart.id).status = 'abandoned';
    const abandoned = setup({ db: made.db, stored: made.cart.id });
    expect(await abandoned.itinerary.resume()).toBeNull();
    expect(abandoned.t.storage.get('itinerary.id')).toBeUndefined();
    expect(abandoned.slice()).toEqual(INITIAL);

    // a failure that says nothing about the cart is passed on and the id is kept
    const broken = setup({ stored: 'itn_1', handlers: { scenarios: { get: 'error' } } });
    expect(await fails(broken.itinerary.resume())).toBeInstanceOf(ApiError);
    expect(broken.t.storage.get('itinerary.id')).toBe('itn_1');
  });

  it('drops the state of a cart that turns out to be gone', async () => {
    fakeClock();
    const { itinerary, cart, db, slice, t } = await withCart({
      slices: { ancillaries: { selected: [] } },
    });
    t.store.set('ancillaries', { selected: [{ id: 'sel' }] });
    db.collection('itineraries').delete(cart.id);
    expect(await itinerary.resume()).toBeNull();
    expect(slice()).toEqual(INITIAL);
    expect(t.store.get('ancillaries')).toEqual({ selected: [] });
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ── offers of the cart ───────────────────────────────────────────────────────────────────────────

describe('itinerary.replaceOffer / addOffer / removeOffer', () => {
  const two = () => ({ offers: [pricedOffer('a'), pricedOffer('b'), pricedOffer('c')] });

  it('swaps the only offer of the cart', async () => {
    const { itinerary, cart, log, paths, events } = await withCart(
      { offers: [pricedOffer('s1'), pricedOffer('s2')] },
      { offerIds: ['s1:1'] }
    );
    const updated = await itinerary.replaceOffer('s2:1');
    expect(paths()).toEqual([`POST ${PRICING}`, `PATCH /v1/itineraries/${cart.id}/offers`]);
    expect(log[0].path).toContain('include=bags%2Cother-services%2Cdetailed-fare-rules');
    expect(log[1].body).toMatchObject({
      op: 'replace',
      offerId: 's2:1',
      replaces: 's1:1',
      offerIds: ['s2:1'],
      bookingRequirements: pricingFixture.data.bookingRequirements,
    });
    expect(log[1].body.offers[0].raw.id).toBe('1');
    expect(updated.id).toBe(cart.id);
    expect(updated.offers.map((o) => o.id)).toEqual(['s2:1']);
    expect(itinerary.current()).toBe(updated);
    expect(updated.requirements.threeDsRequired).toBe(true);
    expect(events('itinerary:updated')).toEqual([
      expect.objectContaining({
        itinerary: updated,
        reason: 'offers',
        change: { op: 'replace', offerId: 's2:1', replaces: 's1:1' },
      }),
    ]);
    expect(events('offer:priceChanged')).toEqual([]);
    // the same offer again is a no-op
    expect(await itinerary.replaceOffer('s2:1')).toBe(updated);
    expect(paths()).toHaveLength(2);
  });

  it('adds, replaces by slice and removes offers', async () => {
    const { itinerary, cart, log, events } = await withCart(two(), { offerIds: ['a:1'] });
    const added = await itinerary.addOffer('b:1');
    expect(added.offers.map((o) => o.id)).toEqual(['a:1', 'b:1']);
    expect(added.price.total).toEqual(INR('64035.08'));
    expect(log[1].body).toMatchObject({ op: 'add', offerId: 'b:1', offerIds: ['a:1', 'b:1'] });
    expect(log[0].body.data.flightOffers).toHaveLength(2);

    // each offer flies two slices: slice 2 is the first leg of the second offer
    const swapped = await itinerary.replaceOffer('c:1', { sliceIndex: 2 });
    expect(swapped.offers.map((o) => o.id)).toEqual(['a:1', 'c:1']);

    const removed = await itinerary.removeOffer('a:1');
    expect(removed.offers.map((o) => o.id)).toEqual(['c:1']);
    expect(removed.price.total).toEqual(TOTAL);
    expect(removed.id).toBe(cart.id);
    expect(events('itinerary:updated').map((e) => e.change.op)).toEqual([
      'add',
      'replace',
      'remove',
    ]);
  });

  it('validates before any request', async () => {
    const { itinerary, paths } = await withCart(two(), { offerIds: ['a:1', 'b:1'] });
    expectIssue(await fails(itinerary.replaceOffer('')), 'offerId', 'required');
    expectIssue(await fails(itinerary.replaceOffer('c:1', 'x')), 'options', 'type');
    expectIssue(await fails(itinerary.replaceOffer('zz:1')), 'offerId', 'not_found');
    expectIssue(await fails(itinerary.replaceOffer('c:1')), 'sliceIndex', 'required');
    expectIssue(
      await fails(itinerary.replaceOffer('c:1', { sliceIndex: -1 })),
      'sliceIndex',
      'type'
    );
    expectIssue(
      await fails(itinerary.replaceOffer('c:1', { sliceIndex: 9 })),
      'sliceIndex',
      'out_of_range'
    );
    expectIssue(await fails(itinerary.addOffer(undefined)), 'offerId', 'required');
    expectIssue(await fails(itinerary.addOffer('a:1')), 'offerId', 'duplicate');
    expectIssue(await fails(itinerary.removeOffer('c:1')), 'offerId', 'not_found');
    expect(paths()).toEqual([]);

    const single = await withCart();
    expectIssue(await fails(single.itinerary.removeOffer('s1:1')), 'offerId', 'last_offer');
    const empty = setup();
    expectIssue(await fails(empty.itinerary.addOffer('s1:1')), 'itinerary', 'required');
  });

  it('holds at most six offers', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const { itinerary } = await withCart(
      { offers: ids.map((id) => pricedOffer(id)) },
      { offerIds: ids.slice(0, 6).map((id) => `${id}:1`) }
    );
    expectIssue(await fails(itinerary.addOffer('g:1')), 'offerId', 'too_many');
  });

  it('records a fare that moved with the new set', async () => {
    const { itinerary, state, events, slice } = await withCart({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
    });
    state.pricing = () => HttpResponse.json(clone(priceChangedFixture));
    const updated = await itinerary.replaceOffer('s2:1');
    expect(updated.priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    expect(slice().priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    expect(updated.price.total).toEqual(CHANGED_TOTAL);
    expect(events('itinerary:updated')[0].priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    expect(events('offer:priceChanged')).toEqual([]);
  });

  it('reads the backend rules again after the flights changed', async () => {
    const { itinerary, paths, cart } = await withCart({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
      // a backend that answers the change without the cart
      extra: [
        msw.patch(`${BASE}/v1/itineraries/:id/offers`, () => HttpResponse.json({ data: {} })),
      ],
    });
    const updated = await itinerary.replaceOffer('s2:1');
    expect(updated.offers.map((o) => o.id)).toEqual(['s2:1']);
    expect(updated.price.total).toEqual(TOTAL);
    // only the provider rules are known until the backend is asked again
    expect(updated.requirements.gstAvailable).toBe(false);
    const rules = await itinerary.requirements();
    expect(paths()).toContain(`GET /v1/itineraries/${cart.id}/requirements`);
    expect(rules.gstAvailable).toBe(true);
    expect(rules.threeDsRequired).toBe(true);
  });

  it('maps a pricing failure and leaves the cart alone', async () => {
    const { itinerary, state, cart, paths } = await withCart({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
    });
    state.pricing = () => amadeusProblem(400, notCombinable);
    expectIssue(await fails(itinerary.addOffer('s2:1')), 'offerIds', 'not_combinable');
    expect(itinerary.current()).toBe(cart);
    expect(paths()).toEqual([`POST ${PRICING}`]);
  });
});

// ── passengers ───────────────────────────────────────────────────────────────────────────────────

describe('itinerary.setPassengers', () => {
  it('re-prices the cart for another passenger mix', async () => {
    const { itinerary, cart, log, events, slice } = await withCart();
    const solo = await itinerary.setPassengers({ adults: 1, children: 0, infants: 0 });
    expect(log.map((e) => `${e.method} ${e.path}`)).toEqual([`PATCH /v1/itineraries/${cart.id}`]);
    expect(log[0].body).toEqual({ passengers: { adults: 1, children: 0, infants: 0 } });
    expect(solo.passengers).toEqual({ adults: 1, children: 0, infants: 0 });
    expect(solo.slots).toEqual([{ id: '1', type: 'ADT', index: 0 }]);
    expect(solo.price.total).toEqual(INR('11186.75'));
    expect(slice().current).toBe(solo);
    expect(events('itinerary:priceChanged')).toEqual([
      expect.objectContaining({
        itinerary: solo,
        from: TOTAL,
        to: INR('11186.75'),
        reason: 'passengers',
      }),
    ]);
    expect(events('itinerary:updated')).toEqual([]);

    // the same mix again moves nothing
    await itinerary.setPassengers({ adults: 1, children: 0, infants: 0 });
    expect(events('itinerary:updated')).toEqual([
      expect.objectContaining({ reason: 'passengers' }),
    ]);
    expect(events('itinerary:priceChanged')).toHaveLength(1);
  });

  it('validates the counts before any request', async () => {
    const { itinerary, paths } = await withCart();
    expectIssue(
      await fails(itinerary.setPassengers({ adults: 0, children: 2, infants: 0 })),
      'passengers.adults',
      'min'
    );
    expectIssue(
      await fails(itinerary.setPassengers({ adults: 1, children: 0, infants: 2 })),
      'passengers.infants',
      'infantsPerAdult'
    );
    expectIssue(await fails(itinerary.setPassengers(null)), 'passengers', 'type');
    expect(paths()).toEqual([]);
    expectIssue(
      await fails(setup().itinerary.setPassengers({ adults: 1 })),
      'itinerary',
      'required'
    );
  });
});

// ── price ────────────────────────────────────────────────────────────────────────────────────────

describe('itinerary.reprice / acceptPriceChange', () => {
  it('reuses a pricing younger than 30 seconds unless forced', async () => {
    fakeClock();
    const { itinerary, cart, paths, log, events } = await withCart();
    expect(await itinerary.reprice()).toEqual({ itinerary: cart, changed: false });
    expect(paths()).toEqual([]);

    const forced = await itinerary.reprice({ force: true });
    expect(forced.changed).toBe(false);
    expect(forced).not.toHaveProperty('from');
    expect(forced.itinerary.id).toBe(cart.id);
    expect(paths()).toEqual([`POST ${PRICING}`]);
    expect(log[0].path).toBe(`${PRICING}?forceClass=true`);
    expect(log[0].body.data.flightOffers.map((o) => o.id)).toEqual(['1']);

    vi.advanceTimersByTime(30 * 1000);
    await itinerary.reprice();
    expect(paths()).toEqual([`POST ${PRICING}`, `POST ${PRICING}`]);
    expect(events('itinerary:priceChanged')).toEqual([]);
  });

  it('reports a fare that moved and waits for the consent', async () => {
    fakeClock();
    const { itinerary, cart, state, slice, events, paths, log, tracked } = await withCart();
    state.pricing = () => HttpResponse.json(clone(priceChangedFixture));
    const result = await itinerary.reprice({ force: true });
    expect(result).toMatchObject({ changed: true, from: TOTAL, to: CHANGED_TOTAL });
    expect(result.itinerary.price.total).toEqual(CHANGED_TOTAL);
    expect(result.itinerary.price.base).toEqual(INR('30195.75'));
    expect(result.itinerary.offers[0].price.total).toEqual(CHANGED_TOTAL);
    expect(result.itinerary.offers[0].id).toBe('s1:1');
    expect(itinerary.current()).toBe(result.itinerary);
    expect(slice().priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    expect(events('itinerary:priceChanged')).toEqual([
      expect.objectContaining({ itinerary: result.itinerary, from: TOTAL, to: CHANGED_TOTAL }),
    ]);
    expect(events('itinerary:priceChanged')[0].changeReasons).toContain('grandTotal');
    expect(itinerary.validate().issues).toContainEqual(
      expect.objectContaining({ code: 'price_change_pending' })
    );
    // a fresh pricing still reports the change that is waiting
    expect(await itinerary.reprice()).toEqual({
      itinerary: result.itinerary,
      changed: true,
      from: TOTAL,
      to: CHANGED_TOTAL,
    });

    log.length = 0;
    vi.advanceTimersByTime(MINUTE);
    const accepted = await itinerary.acceptPriceChange();
    expect(paths()).toEqual([`POST /v1/itineraries/${cart.id}/price/accept`]);
    expect(log[0].body).toMatchObject({ from: TOTAL, to: CHANGED_TOTAL });
    expect(log[0].body.offers[0].price.total).toEqual(CHANGED_TOTAL);
    expect(accepted.priceChange).toEqual({
      from: TOTAL,
      to: CHANGED_TOTAL,
      acceptedAt: '2027-06-01T10:01:00Z',
    });
    expect(accepted.price.total).toEqual(CHANGED_TOTAL);
    expect(slice().priceChange.acceptedAt).toBe('2027-06-01T10:01:00Z');
    expect(tracked()).toContain('price_change_accepted');
    expect(itinerary.validate().issues).not.toContainEqual(
      expect.objectContaining({ code: 'price_change_pending' })
    );
    // nothing left to accept
    expect(await itinerary.acceptPriceChange()).toBe(accepted);
    expect(paths()).toHaveLength(1);
    // the accepted fare is what later pricings are compared with
    state.pricing = null;
    expect((await itinerary.reprice()).changed).toBe(false);
    expect(paths()).toEqual([`POST /v1/itineraries/${cart.id}/price/accept`, `POST ${PRICING}`]);
    expect(slice().priceChange.acceptedAt).toBe('2027-06-01T10:01:00Z');
  });

  it('keeps the price the user last agreed to when the fare moves twice', async () => {
    const { itinerary, state } = await withCart();
    state.pricing = () => HttpResponse.json(clone(priceChangedFixture));
    await itinerary.reprice({ force: true });
    state.pricing = (body) =>
      pricedAsSent(body, (answer) => {
        const price = answer.data.flightOffers[0].price;
        price.total = '35000.00';
        price.grandTotal = '35000.00';
      });
    const again = await itinerary.reprice({ force: true });
    expect(again).toMatchObject({ changed: true, from: TOTAL, to: INR('35000.00') });
  });

  it('accepts nothing without a cart or a pending change', async () => {
    const { itinerary, cart, paths } = await withCart();
    expect(await itinerary.acceptPriceChange()).toBe(cart);
    expect(paths()).toEqual([]);
    expectIssue(await fails(setup().itinerary.acceptPriceChange()), 'itinerary', 'required');
  });

  it('folds the selected ancillaries into the pricing and compares the flights alone', async () => {
    const { itinerary, cart, db, state, log, events } = await withCart();
    const segmentId = cart.offers[0].slices[0].segments[0].id;
    db.collection('selections').set(cart.id, [
      {
        id: 'sel_1',
        serviceId: '1',
        type: 'baggage',
        passengerId: '1',
        segmentId,
        quantity: 1,
        price: INR('1500.00'),
      },
    ]);
    const withBag = await itinerary.get({ fresh: true });
    expect(withBag.price.total).toEqual(INR('33517.54'));
    log.length = 0;

    // the provider prices the bag on top of the fare
    state.pricing = (body) =>
      pricedAsSent(body, (answer) => {
        const price = answer.data.flightOffers[0].price;
        price.grandTotal = '33517.54';
        price.additionalServices = [{ amount: '1500.00', type: 'CHECKED_BAGS' }];
      });
    // the selection changed since the cart was priced, so no force is needed
    const result = await itinerary.reprice();
    const sent = log[0].body.data.flightOffers[0].travelerPricings;
    const first = sent.find((tp) => tp.travelerId === '1').fareDetailsBySegment;
    expect(first[0].additionalServices).toEqual({
      chargeableCheckedBags: { id: '1', quantity: 1 },
    });
    expect(first[1].additionalServices).toBeUndefined();
    expect(
      sent.find((tp) => tp.travelerId === '2').fareDetailsBySegment[0].additionalServices
    ).toBeUndefined();
    expect(result.changed).toBe(false);
    expect(result.itinerary.price.total).toEqual(INR('33517.54'));
    expect(result.itinerary.offers[0].price.ancillaries).toEqual(INR('1500.00'));
    expect(events('itinerary:priceChanged')).toEqual([]);

    // … and a fare that moves under the same selection is still found
    state.pricing = (body) =>
      pricedAsSent(body, (answer) => {
        const price = answer.data.flightOffers[0].price;
        price.total = '32517.54';
        price.grandTotal = '34017.54';
        price.additionalServices = [{ amount: '1500.00', type: 'CHECKED_BAGS' }];
      });
    const moved = await itinerary.reprice({ force: true });
    expect(moved).toMatchObject({ changed: true, from: INR('33517.54'), to: INR('34017.54') });
  });

  it('asks for card fees when a card is named', async () => {
    const { itinerary, log } = await withCart();
    const result = await itinerary.reprice({ payments: [{ brand: 'visa', bin: '411111' }] });
    expect(log[0].path).toBe(`${PRICING}?forceClass=true&include=credit-card-fees`);
    expect(log[0].body.data.payments).toHaveLength(1);
    expect(result.cardFees.map((fee) => fee.brand)).toHaveLength(3);
    expect(result.cardFees[2].amount).toEqual(INR('1250.00'));
    expectIssue(await fails(itinerary.reprice({ payments: 'visa' })), 'payments', 'type');
    expectIssue(await fails(itinerary.reprice(true)), 'options', 'type');
  });

  it('raises OfferUnavailableError when the fare is gone, and keeps the error in state', async () => {
    const { itinerary, state, slice, cart } = await withCart();
    state.pricing = () => amadeusProblem(400, sellFailure);
    const error = await fails(itinerary.reprice({ force: true }));
    expect(error).toBeInstanceOf(OfferUnavailableError);
    expect(error).toMatchObject({ reason: 'sold_out', offerId: 's1:1' });
    expect(error.issues[0].code).toBe(34651);
    expect(slice().error).toBe(error);
    expect(slice().current).toBe(cart);
    expectIssue(await fails(setup().itinerary.reprice()), 'itinerary', 'required');
  });
});

// ── promo ────────────────────────────────────────────────────────────────────────────────────────

describe('itinerary.applyPromo / removePromo / eligiblePromos', () => {
  it('applies and removes a promo code', async () => {
    const { itinerary, cart, log, paths, slice, events } = await withCart();
    const applied = await itinerary.applyPromo(' save10 ');
    expect(paths()).toEqual([`POST /v1/itineraries/${cart.id}/promo`]);
    expect(log[0].body).toEqual({ code: 'save10' });
    expect(applied.promo).toEqual({
      code: 'SAVE10',
      label: '10% off your flights',
      discount: INR('3201.75'),
      conditions: 'Applies to the flight fare, once per booking.',
    });
    expect(applied.price.total).toEqual(INR('28815.79'));
    expect(slice().promo).toEqual(applied.promo);
    expect(slice().current).toBe(applied);
    expect(events('itinerary:promoApplied')).toEqual([
      expect.objectContaining({ itinerary: applied, promo: applied.promo }),
    ]);

    const removed = await itinerary.removePromo();
    expect(paths()[1]).toBe(`DELETE /v1/itineraries/${cart.id}/promo`);
    expect(removed).not.toHaveProperty('promo');
    expect(removed.price.total).toEqual(TOTAL);
    expect(slice().promo).toBeNull();
    expect(events('itinerary:promoRemoved')).toEqual([
      expect.objectContaining({ itinerary: removed, promo: applied.promo }),
    ]);
    // nothing to remove: no request, no event
    expect(await itinerary.removePromo()).toBe(removed);
    expect(paths()).toHaveLength(2);
    expect(events('itinerary:promoRemoved')).toHaveLength(1);
  });

  it('rejects a malformed code locally and maps the refusals of the backend', async () => {
    const { itinerary, paths, slice, events } = await withCart();
    for (const code of ['', '!', undefined, 42, 'x'.repeat(40)]) {
      const error = await fails(itinerary.applyPromo(code));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('code');
    }
    expect(paths()).toEqual([]);

    for (const [code, expected] of [
      ['BAD', 'PROMO_INVALID'],
      ['EXPIRED', 'PROMO_EXPIRED'],
      ['MEMBERS15', 'PROMO_NOT_ELIGIBLE'],
    ]) {
      const error = await fails(itinerary.applyPromo(code));
      expect(error).toBeInstanceOf(UnprocessableError);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ code: expected, status: 422 });
      expect(error.problem.type).toContain('/problems/promo-');
      expect(slice().error).toBe(error);
    }
    expect(slice().promo).toBeNull();
    expect(events('itinerary:promoApplied')).toEqual([]);
    expectIssue(await fails(setup().itinerary.applyPromo('SAVE10')), 'itinerary', 'required');
  });

  it('works with a backend that answers the promo alone', async () => {
    const promo = { code: 'TEN', label: 'Ten off', discount: INR('10.00') };
    const { itinerary } = await withCart({
      extra: [
        msw.post(`${BASE}/v1/itineraries/:id/promo`, () => HttpResponse.json({ data: { promo } })),
        msw.delete(
          `${BASE}/v1/itineraries/:id/promo`,
          () => new HttpResponse(null, { status: 204 })
        ),
      ],
    });
    const applied = await itinerary.applyPromo('TEN');
    expect(applied.promo).toEqual(promo);
    expect(applied.price.total).toEqual(INR('32007.54'));
    expect(applied.price.discounts).toEqual(INR('10.00'));
    // another code replaces the first: its discount goes back on the total
    expect((await itinerary.applyPromo('TEN')).price.total).toEqual(INR('32007.54'));
    const removed = await itinerary.removePromo();
    expect(removed).not.toHaveProperty('promo');
    expect(removed.price.total).toEqual(TOTAL);
    expect(removed.price).not.toHaveProperty('discounts');
  });

  it('lists the promo codes the cart is eligible for', async () => {
    const { itinerary, cart, paths } = await withCart();
    expect(await itinerary.eligiblePromos()).toEqual(promosFixture);
    expect(paths()).toEqual([`GET /v1/itineraries/${cart.id}/promos`]);
  });
});

// ── requirements ─────────────────────────────────────────────────────────────────────────────────

describe('itinerary.requirements', () => {
  it('answers from state once the backend rules are known', async () => {
    const { itinerary, cart, paths, slice } = await withCart();
    expect(await itinerary.requirements()).toBe(cart.requirements);
    expect(paths()).toEqual([]);
    const fresh = await itinerary.requirements({ fresh: true });
    expect(paths()).toEqual([`GET /v1/itineraries/${cart.id}/requirements`]);
    expect(fresh).toEqual(cart.requirements);
    expect(slice().requirements).toBe(itinerary.current().requirements);
  });

  it('loads the backend rules on a miss and merges them with the pricing ones', async () => {
    const db = createMockDb();
    const { itinerary, cart, paths, slice } = await withCart({
      db,
      extra: [createWithoutRequirements(db)],
    });
    // until then only the provider rules are known
    expect(cart.requirements.gstAvailable).toBe(false);
    expect(cart.requirements.nameRules.maxLength).toBe(35);
    const rules = await itinerary.requirements();
    expect(paths()).toEqual([`GET /v1/itineraries/${cart.id}/requirements`]);
    expect(rules.gstAvailable).toBe(true);
    expect(rules.nameRules.maxLength).toBe(30);
    expect(rules.threeDsRequired).toBe(true);
    expect(slice().requirements).toBe(rules);
    expect(itinerary.current().requirements).toBe(rules);
    // cached from now on
    expect(await itinerary.requirements()).toBe(rules);
    expect(paths()).toHaveLength(1);
  });

  it("converts the provider's bookingRequirements when the backend answers those", async () => {
    const { itinerary } = await withCart({
      extra: [
        msw.get(`${BASE}/v1/itineraries/:id/requirements`, () =>
          HttpResponse.json({
            data: { travelerRequirements: [{ travelerId: '1', documentRequired: true }] },
          })
        ),
      ],
    });
    const rules = await itinerary.requirements({ fresh: true });
    expect(rules.apis).toBe(true);
    expect(rules.perType.ADT.documents).toEqual([
      { types: ['passport', 'national_id', 'visa'], required: true },
    ]);
  });

  it('fails for an answer it cannot read, or without a cart', async () => {
    const { itinerary } = await withCart({
      extra: [
        msw.get(`${BASE}/v1/itineraries/:id/requirements`, () => HttpResponse.json({ data: [] })),
      ],
    });
    const error = await fails(itinerary.requirements({ fresh: true }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('MALFORMED_RESPONSE');
    expectIssue(await fails(setup().itinerary.requirements()), 'itinerary', 'required');
    expectIssue(await fails(itinerary.requirements('fresh')), 'options', 'type');
  });
});

// ── travelers / contact / metadata ───────────────────────────────────────────────────────────────

describe('itinerary.setTravelers', () => {
  it('validates locally, persists and mirrors travelers and contact', async () => {
    const { itinerary, cart, log, paths, slice, events } = await withCart();
    const list = travelers();
    delete list[1].slotId; // matched by order and type
    delete list[2].type;
    const result = await itinerary.setTravelers(list, contact());
    expect(result).toEqual({ valid: true, issues: [] });
    expect(paths()).toEqual([`PUT /v1/itineraries/${cart.id}/travelers`]);
    expect(log[0].body.travelers.map((t) => [t.slotId, t.type])).toEqual([
      ['1', 'ADT'],
      ['2', 'ADT'],
      ['3', 'CHD'],
      ['4', 'INF'],
    ]);
    expect(log[0].body.contact).toEqual(contact());

    expect(itinerary.travelers().map((t) => [t.id, t.slotId, t.firstName])).toEqual([
      ['trv_1', '1', 'Arjun'],
      ['trv_2', '2', 'Priya'],
      ['trv_3', '3', 'Kabir'],
      ['trv_4', '4', 'Anaya'],
    ]);
    expect(itinerary.contact()).toEqual(contact());
    expect(itinerary.slots().map((s) => s.travelerId)).toEqual([
      'trv_1',
      'trv_2',
      'trv_3',
      'trv_4',
    ]);
    expect(slice().travelers).toBe(slice().current.travelers);
    expect(slice().contact).toBe(slice().current.contact);
    expect(events('itinerary:travelersSet')).toEqual([
      expect.objectContaining({ itinerary: itinerary.current(), travelerCount: 4 }),
    ]);
    // the getters hand out copies
    itinerary.travelers().pop();
    itinerary.slots().pop();
    expect(itinerary.travelers()).toHaveLength(4);
    expect(itinerary.slots()).toHaveLength(4);
    expect(itinerary.validate()).toEqual({ valid: true, issues: [] });
  });

  it('only reports with validateOnly', async () => {
    const { itinerary, paths } = await withCart();
    expect(await itinerary.setTravelers(travelers(), contact(), { validateOnly: true })).toEqual({
      valid: true,
      issues: [],
    });
    const broken = travelers();
    broken[0].firstName = '';
    const result = await itinerary.setTravelers(broken, contact(), { validateOnly: true });
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ path: 'travelers[0].firstName', code: 'required' })
    );
    expect(paths()).toEqual([]);
    expect(itinerary.travelers()).toEqual([]);
  });

  it('rejects travelers that break the requirements before any request', async () => {
    const { itinerary, paths, events } = await withCart();
    const change = (fn) => {
      const list = travelers();
      const who = contact();
      fn(list, who);
      return fails(itinerary.setTravelers(list, who));
    };
    expectIssue(await change((list) => (list[0].gender = 'X')), 'travelers[0].gender', 'enum');
    expectIssue(await change((list) => delete list[1].dob), 'travelers[1].dob', 'required');
    // a child seat for an adult, by the age on the day of travel
    expectIssue(
      await change((list) => (list[2].dob = '1990-01-01')),
      'travelers[2].dob',
      'ageForType'
    );
    expectIssue(
      await change((list) => (list[0].lastName = 'X'.repeat(31))),
      'travelers[0].lastName',
      'maxLength'
    );
    expectIssue(await change((list) => list.pop()), 'travelers', 'travelerCount');
    expectIssue(
      await change((list) => (list[3].slotId = '9')),
      'travelers[3].slotId',
      'unknownSlot'
    );
    expectIssue(await change((list) => (list[1].slotId = '1')), 'travelers[1].slotId', 'duplicate');
    expectIssue(await change((_, who) => delete who.phone.type), 'contact.phone.type', 'required');
    expectIssue(await change((_, who) => (who.email = 'nope')), 'contact.email', 'email');
    expectIssue(await fails(itinerary.setTravelers([], contact())), 'travelers', 'required');
    expectIssue(await fails(itinerary.setTravelers('me', contact())), 'travelers', 'type');
    expectIssue(await fails(itinerary.setTravelers(travelers(), contact(), 1)), 'options', 'type');
    expect(paths()).toEqual([]);
    expect(events('itinerary:travelersSet')).toEqual([]);
    expectIssue(
      await fails(setup().itinerary.setTravelers(travelers(), contact())),
      'itinerary',
      'required'
    );
  });

  it('validates through the travelers module when it is there', async () => {
    const validateAll = vi.fn(() => ({ valid: true, issues: [] }));
    const { itinerary, cart, paths } = await withCart({ modules: { travelers: { validateAll } } });
    await itinerary.setTravelers(travelers(), contact());
    expect(validateAll).toHaveBeenCalledTimes(1);
    const [list, who, context] = validateAll.mock.calls[0];
    expect(list.map((t) => t.slotId)).toEqual(['1', '2', '3', '4']);
    expect(who).toEqual(contact());
    expect(context).toEqual({
      requirements: cart.requirements,
      slots: cart.slots,
      travelDate: '2027-11-20',
      lastTravelDate: '2027-11-27',
      international: false,
    });
    expect(paths()).toEqual([`PUT /v1/itineraries/${cart.id}/travelers`]);

    const issue = {
      path: 'travelers[0].loyalty[0].number',
      code: 'loyalty',
      message: 'validation.loyalty',
    };
    validateAll.mockReturnValue({ valid: false, issues: [issue] });
    const error = await fails(itinerary.setTravelers(travelers(), contact()));
    expectIssue(error, 'travelers[0].loyalty[0].number', 'loyalty');
    expect(error.issues).toEqual([issue]);
    expect(paths()).toHaveLength(1);
    // the pre-booking gate asks the same module
    expect(itinerary.validate().issues).toEqual([issue]);
  });

  it('maps the refusals of the backend', async () => {
    const { itinerary, slice } = await withCart();
    const list = travelers();
    list[0].lastName = 'Mismatch';
    const error = await fails(itinerary.setTravelers(list, contact()));
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error).toMatchObject({ code: 'NAME_MISMATCH', status: 422 });
    expect(error.fieldErrors).toHaveProperty('travelers.0.lastName');
    expect(slice().error).toBe(error);
    expect(itinerary.travelers()).toEqual([]);

    const twin = travelers();
    twin[1] = { ...twin[0], slotId: '2' };
    expect(await fails(itinerary.setTravelers(twin, contact()))).toMatchObject({
      code: 'DUPLICATE_TRAVELER',
    });
    const papers = travelers();
    papers[0].documents = [
      { type: 'national_id', number: 'INVALID', issuingCountry: 'IN', expiry: '2031-01-01' },
    ];
    expect(await fails(itinerary.setTravelers(papers, contact()))).toMatchObject({
      code: 'DOCUMENT_INVALID',
    });
  });

  it('hands the travelers to the drafts of the travelers module when drafts persist', async () => {
    const save = vi.fn();
    const modules = { travelers: { drafts: { save } } };
    const off = await withCart({ modules });
    await off.itinerary.setTravelers(travelers(), contact());
    expect(save).not.toHaveBeenCalled();

    const on = await withCart({ modules, config: { persist: { drafts: true } } });
    await on.itinerary.setTravelers(travelers(), contact());
    expect(save).toHaveBeenCalledTimes(4);
    expect(save.mock.calls[0][0]).toBe('1');
    expect(save.mock.calls[0][1]).toMatchObject({ firstName: 'Arjun', slotId: '1' });
  });

  it('loads the requirements first when they are not known yet', async () => {
    const db = createMockDb();
    const { itinerary, cart, paths } = await withCart({
      db,
      extra: [createWithoutRequirements(db)],
    });
    // the backend caps names at 30 characters, the provider rules alone would allow 35
    const long = travelers();
    long[0].lastName = 'X'.repeat(32);
    const checked = await itinerary.setTravelers(long, contact(), { validateOnly: true });
    expect(paths()).toEqual([`GET /v1/itineraries/${cart.id}/requirements`]);
    expect(checked.issues).toContainEqual(
      expect.objectContaining({ path: 'travelers[0].lastName', code: 'maxLength' })
    );
    await itinerary.setTravelers(travelers(), contact());
    expect(paths()).toEqual([
      `GET /v1/itineraries/${cart.id}/requirements`,
      `PUT /v1/itineraries/${cart.id}/travelers`,
    ]);
  });
});

describe('itinerary.setContact / setMetadata', () => {
  it('changes the contact alone', async () => {
    const { itinerary, cart, log, paths, slice } = await withCart();
    const who = { ...contact(), email: 'new@example.com' };
    const updated = await itinerary.setContact(who);
    expect(paths()).toEqual([`PATCH /v1/itineraries/${cart.id}/contact`]);
    expect(log[0].body).toEqual({ contact: who });
    expect(updated.contact).toEqual(who);
    expect(itinerary.contact()).toEqual(who);
    expect(slice().contact).toBe(updated.contact);
  });

  it('validates the contact before any request', async () => {
    const { itinerary, paths } = await withCart();
    expectIssue(
      await fails(itinerary.setContact({ ...contact(), email: 'x' })),
      'contact.email',
      'email'
    );
    expectIssue(await fails(itinerary.setContact(undefined)), 'contact', 'required');
    expect(paths()).toEqual([]);
    expectIssue(await fails(setup().itinerary.setContact(contact())), 'itinerary', 'required');
  });

  it('attaches host metadata', async () => {
    const { itinerary, cart, log, paths } = await withCart();
    await itinerary.setMetadata({ campaign: 'spring' });
    const updated = await itinerary.setMetadata({ affiliate: 'a-1' });
    expect(paths()).toEqual([
      `PATCH /v1/itineraries/${cart.id}`,
      `PATCH /v1/itineraries/${cart.id}`,
    ]);
    expect(log[1].body).toEqual({ metadata: { affiliate: 'a-1' } });
    expect(updated.metadata).toEqual({ campaign: 'spring', affiliate: 'a-1' });
    expect(itinerary.current()).toBe(updated);
    expectIssue(await fails(itinerary.setMetadata('x')), 'meta', 'type');
    expectIssue(await fails(setup().itinerary.setMetadata({})), 'itinerary', 'required');
  });
});

// ── read side ────────────────────────────────────────────────────────────────────────────────────

describe('itinerary.priceBreakdown / summary', () => {
  const selections = (segmentId) => [
    {
      id: 'sel_1',
      serviceId: 'svc_bag',
      type: 'baggage',
      passengerId: '1',
      segmentId,
      quantity: 1,
      price: INR('1500.00'),
    },
    { id: 'sel_2', serviceId: 'q_1', type: 'insurance', quantity: 1, price: INR('600.00') },
    { id: 'sel_3', serviceId: 'p_1', type: 'protection', quantity: 1, price: INR('250.00') },
  ];

  it('lists flights, extras, insurance, protections and the promo', async () => {
    const { itinerary, cart, db } = await withCart();
    expect(itinerary.priceBreakdown()).toEqual({
      total: TOTAL,
      base: INR('27915.75'),
      taxes: INR('4101.79'),
      fees: INR('0.00'),
      perPax: INR('11186.75'),
      items: [{ code: 'flights', label: 'Flights', amount: TOTAL }],
    });

    db.collection('selections').set(cart.id, selections(cart.offers[0].slices[0].segments[0].id));
    await itinerary.get({ fresh: true });
    await itinerary.applyPromo('SAVE10');
    const breakdown = itinerary.priceBreakdown();
    expect(breakdown.total).toEqual(INR('31165.79'));
    expect(breakdown.items).toEqual([
      { code: 'flights', label: 'Flights', amount: TOTAL },
      { code: 'ancillaries', label: 'Extras', amount: INR('1500.00') },
      { code: 'insurance', label: 'Insurance', amount: INR('600.00') },
      { code: 'protections', label: 'Protections', amount: INR('250.00') },
      { code: 'promo', label: 'Promo discount', amount: INR('-3201.75') },
    ]);
    expect(breakdown.discounts).toEqual(INR('3201.75'));
    expect(breakdown.ancillaries).toEqual(INR('2350.00'));
    // the lines add up to the total
    const sum = breakdown.items.reduce((acc, item) => acc + Number(item.amount.amount), 0);
    expect(sum.toFixed(2)).toBe(breakdown.total.amount);

    const perPax = itinerary.priceBreakdown({ perPax: true });
    // three passengers pay (the lap infant does not count)
    expect(perPax.total).toEqual(INR('10388.60'));
    expect(perPax.perPax).toEqual(INR('10388.60'));
    expect(perPax.items[0].amount).toEqual(INR('10672.51'));
  });

  it('adds selections the cart total does not hold yet', async () => {
    const { itinerary, cart, t } = await withCart({
      slices: { ancillaries: { context: null, selected: [] } },
    });
    t.store.set('ancillaries', {
      context: { type: 'itinerary', id: cart.id },
      selected: [selections('x')[0]],
    });
    expect(itinerary.priceBreakdown().total).toEqual(INR('33517.54'));
    expect(itinerary.summary().total).toEqual(INR('33517.54'));
    // the selections of another cart are not this cart's
    t.store.set('ancillaries', { context: { type: 'itinerary', id: 'other' } });
    expect(itinerary.priceBreakdown().total).toEqual(TOTAL);
  });

  it('labels the lines through i18n', async () => {
    const { itinerary } = await withCart({
      config: { i18n: { messages: { en: { itinerary: { breakdown: { flights: 'Air fare' } } } } } },
    });
    expect(itinerary.priceBreakdown().items[0].label).toBe('Air fare');
  });

  it('summarises the cart for a summary panel', async () => {
    fakeClock();
    const { itinerary, cart } = await withCart();
    await itinerary.applyPromo('FLAT500');
    const summary = itinerary.summary();
    expect(summary).toMatchObject({
      id: cart.id,
      status: 'active',
      route: 'DEL → BOM → DEL',
      dates: { out: '2027-11-20', back: '2027-11-27' },
      pax: {
        counts: { adults: 2, children: 1, infants: 1 },
        total: 4,
        text: '2 adults, 1 child, 1 infant',
      },
      perPax: INR('11186.75'),
      total: INR('31517.54'),
      countdown: {
        expiresAt: '2027-06-01T10:20:00Z',
        remainingMs: 20 * MINUTE,
        expiring: false,
        expired: false,
      },
      promo: { code: 'FLAT500' },
    });
    expect(summary.slices).toEqual([
      {
        id: 's1:1:0',
        origin: 'DEL',
        destination: 'BOM',
        departureAt: cart.offers[0].slices[0].departureAt,
        arrivalAt: cart.offers[0].slices[0].arrivalAt,
        stops: 0,
        durationMinutes: 135,
        carrier: 'AI',
      },
      expect.objectContaining({ id: 's1:1:1', origin: 'BOM', destination: 'DEL' }),
    ]);
    expect(summary.items.map((item) => item.code)).toEqual(['flights', 'promo']);
    vi.advanceTimersByTime(19 * MINUTE);
    expect(itinerary.summary().countdown).toMatchObject({ remainingMs: MINUTE, expiring: true });
  });
});

describe('itinerary.validate', () => {
  it('walks the pre-booking gate', async () => {
    const { itinerary, t } = await withCart({
      slices: {
        ancillaries: {
          context: null,
          selected: [],
          insurance: { required: true, decision: 'pending' },
        },
      },
    });
    const codes = () => itinerary.validate().issues.map((issue) => `${issue.path}:${issue.code}`);
    expect(codes()).toEqual([
      'travelers:required',
      'contact:required',
      'ancillaries.insurance:decision_required',
    ]);
    await itinerary.setTravelers(travelers(), contact());
    expect(codes()).toEqual(['ancillaries.insurance:decision_required']);
    t.store.set('ancillaries', { insurance: { required: true, decision: 'declined' } });
    expect(itinerary.validate()).toEqual({ valid: true, issues: [] });

    // consents are checked when they are handed in
    expect(itinerary.validate({ consents: { terms: 'v3', fareRules: true } })).toEqual({
      valid: true,
      issues: [],
    });
    expect(
      itinerary.validate({ consents: { fareRules: false } }).issues.map((i) => i.path)
    ).toEqual(['consents.terms', 'consents.fareRules']);

    // conflicting seats
    const seat = (id, passengerId, detail) => ({
      id,
      serviceId: 'seat',
      type: 'seat',
      passengerId,
      segmentId: 'seg',
      quantity: 1,
      price: INR('0.00'),
      detail,
    });
    t.store.set('ancillaries', {
      selected: [
        seat('a', '1', '12A'),
        seat('b', '2', '12a'),
        seat('c', '1', '14C'),
        seat('d', '4', '15A'),
      ],
    });
    expect(codes()).toEqual([
      'ancillaries[1]:seat_conflict',
      'ancillaries[2]:seat_duplicate',
      'ancillaries[3]:seat_lap_infant',
    ]);
  });

  it('flags travelers that no longer pass and a cart that is not active', async () => {
    fakeClock();
    const { itinerary, t, cart } = await withCart();
    await itinerary.setTravelers(travelers(), contact());
    const stale = itinerary.travelers();
    stale[0] = { ...stale[0], gender: 'X' };
    t.store.set('itinerary', { travelers: stale, contact: null });
    expect(itinerary.validate().issues.map((i) => `${i.path}:${i.code}`)).toEqual([
      'travelers[0].gender:enum',
      'contact:required',
    ]);

    t.store.set('itinerary', { current: { ...cart, status: 'booked' } });
    expect(itinerary.validate().issues[0]).toMatchObject({ path: 'itinerary', code: 'not_active' });
    t.store.set('itinerary', { current: cart });
    vi.setSystemTime(T0 + 21 * MINUTE);
    expect(itinerary.validate().issues[0]).toMatchObject({ path: 'itinerary', code: 'expired' });
  });

  it('asks the ancillaries module for its own verdict when it is there', async () => {
    const issue = { path: 'ancillaries.seats', code: 'conflict', message: 'x' };
    const validate = vi.fn(() => ({ valid: false, issues: [issue] }));
    const { itinerary } = await withCart({ modules: { ancillaries: { validate } } });
    await itinerary.setTravelers(travelers(), contact());
    expect(itinerary.validate()).toEqual({ valid: false, issues: [issue] });
    expect(validate).toHaveBeenCalled();
  });
});

describe('itinerary.holdPolicy', () => {
  it('derives the policy from the offers when the backend states none', async () => {
    const gds = await withCart();
    expect(gds.itinerary.holdPolicy()).toEqual({ allowed: true, options: [] });

    const instant = await withCart({
      offers: [
        pricedOffer('s1', (o) => {
          o.raw.instantTicketingRequired = true;
          o.raw.paymentCardRequired = true;
        }),
      ],
    });
    expect(instant.itinerary.holdPolicy()).toEqual({
      allowed: false,
      options: [],
      cardRequired: true,
      note: 'payment_card_required',
    });

    const ndc = await withCart({ offers: [pricedOffer('s1', (o) => (o.raw.source = 'NDC'))] });
    expect(ndc.itinerary.holdPolicy().allowed).toBe(false);
  });

  it('merges the policies of several offers, the most restrictive winning', async () => {
    const option = (id, fee, holdUntil) => ({
      id,
      label: id,
      fee: INR(fee),
      holdUntil,
      refundableFee: false,
      onExpiry: 'drop',
    });
    const a = pricedOffer('a', (o) => {
      o.hold = {
        allowed: true,
        freeUntil: '2027-06-03T10:00:00Z',
        note: 'Free for two days',
        options: [
          option('h24', '300.00', '2027-06-05T10:00:00Z'),
          option('h48', '500.00', '2027-06-06T10:00:00Z'),
        ],
      };
    });
    const b = pricedOffer('b', (o) => {
      o.hold = {
        allowed: true,
        freeUntil: '2027-06-02T10:00:00Z',
        options: [option('h24', '450.00', '2027-06-04T10:00:00Z')],
      };
    });
    const both = await withCart({ offers: [a, b] }, { offerIds: ['a:1', 'b:1'] });
    expect(both.itinerary.holdPolicy()).toEqual({
      allowed: true,
      freeUntil: '2027-06-02T10:00:00Z',
      note: 'Free for two days',
      options: [option('h24', '450.00', '2027-06-04T10:00:00Z')],
    });

    const closed = pricedOffer(
      'c',
      (o) => (o.hold = { allowed: false, options: [], note: 'No holds' })
    );
    const mixed = await withCart({ offers: [a, closed] }, { offerIds: ['a:1', 'c:1'] });
    expect(mixed.itinerary.holdPolicy()).toEqual({
      allowed: false,
      options: [],
      note: 'Free for two days · No holds',
    });
  });

  it('never lets a free hold outlast the last ticketing date', async () => {
    const offer = pricedOffer('s1', (o) => {
      o.hold = { allowed: true, freeUntil: '2027-12-24T10:00:00+05:30', options: [] };
    });
    const { itinerary } = await withCart({ offers: [offer] });
    // pricing.json states lastTicketingDate 2027-10-21
    expect(itinerary.holdPolicy().freeUntil).toBe('2027-10-21T23:59:59+05:30');
  });

  it('does not turn an office-local deadline into UTC when it caps it', async () => {
    // no offset: the time zone of the office is unknown (C-1), so none is made up
    const offer = pricedOffer('s1', (o) => {
      o.hold = { allowed: true, freeUntil: '2027-11-01T18:00:00', options: [] };
    });
    const { itinerary } = await withCart({ offers: [offer] });
    expect(itinerary.holdPolicy().freeUntil).toBe('2027-10-21T23:59:59');
  });
});

// ── expiry ───────────────────────────────────────────────────────────────────────────────────────

describe('itinerary expiry', () => {
  it('announces the deadline 120 s ahead and expires the cart', async () => {
    fakeClock();
    const { itinerary, cart, events, slice, t, paths } = await withCart();
    expect(itinerary.expiry()).toEqual({
      expiresAt: '2027-06-01T10:20:00Z',
      remainingMs: 20 * MINUTE,
    });

    vi.advanceTimersByTime(18 * MINUTE - 1);
    expect(events('itinerary:expiring')).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(events('itinerary:expiring')).toEqual([
      expect.objectContaining({
        itineraryId: cart.id,
        expiresAt: '2027-06-01T10:20:00Z',
        remainingMs: 2 * MINUTE,
      }),
    ]);
    expect(slice().status).toBe('active');

    vi.advanceTimersByTime(2 * MINUTE - 1);
    expect(events('itinerary:expired')).toEqual([]);
    vi.advanceTimersByTime(1);
    const [expired] = events('itinerary:expired');
    expect(expired.itineraryId).toBe(cart.id);
    expect(expired.error).toBeInstanceOf(ItineraryExpiredError);
    expect(expired.itinerary.status).toBe('expired');
    expect(slice()).toMatchObject({ status: 'expired', error: expired.error });
    expect(itinerary.current().status).toBe('expired');
    expect(itinerary.expiry()).toEqual({ expiresAt: '2027-06-01T10:20:00Z', remainingMs: 0 });
    expect(itinerary.summary().countdown).toMatchObject({ expired: true, remainingMs: 0 });
    expect(t.storage.get('itinerary.id')).toBeUndefined();
    expect(events('itinerary:expiring')).toHaveLength(1);

    // an expired cart refuses changes without asking the backend
    for (const call of [
      () => itinerary.applyPromo('SAVE10'),
      () => itinerary.reprice(),
      () => itinerary.setTravelers(travelers(), contact()),
      () => itinerary.lock('lock_24h'),
      () => itinerary.addOffer('s1:1'),
    ]) {
      const error = await fails(call());
      expect(error).toBeInstanceOf(ItineraryExpiredError);
      expect(error.itineraryId).toBe(cart.id);
    }
    expect(paths()).toEqual([]);
    expect(events('itinerary:expired')).toHaveLength(1);
  });

  it('extends the deadline and re-arms the timers', async () => {
    fakeClock();
    const { itinerary, cart, events, paths, slice } = await withCart();
    vi.advanceTimersByTime(19 * MINUTE);
    expect(events('itinerary:expiring')).toHaveLength(1);

    const extended = await itinerary.extend();
    expect(paths()).toEqual([`POST /v1/itineraries/${cart.id}/extend`]);
    expect(extended.expiresAt).toBe('2027-06-01T10:30:00Z');
    expect(slice().expiresAt).toBe('2027-06-01T10:30:00Z');
    expect(itinerary.expiry().remainingMs).toBe(11 * MINUTE);

    vi.advanceTimersByTime(MINUTE); // the old deadline passes
    expect(events('itinerary:expired')).toEqual([]);
    expect(slice().status).toBe('active');
    vi.advanceTimersByTime(8 * MINUTE);
    expect(events('itinerary:expiring')).toHaveLength(2);
    expect(events('itinerary:expiring')[1].expiresAt).toBe('2027-06-01T10:30:00Z');
    vi.advanceTimersByTime(2 * MINUTE);
    expect(events('itinerary:expired')).toHaveLength(1);
  });

  it('maps the refusals of extend', async () => {
    fakeClock();
    const { itinerary, cart, events } = await withCart({ handlers: { maxExtensions: 1 } });
    await itinerary.extend();
    const denied = await fails(itinerary.extend());
    expect(denied).toBeInstanceOf(ConflictError);
    expect(denied).toMatchObject({ code: 'EXTEND_NOT_ALLOWED', status: 409 });
    expect(itinerary.current().status).toBe('active');

    vi.advanceTimersByTime(31 * MINUTE);
    expect(events('itinerary:expired')).toHaveLength(1);
    // too late: the backend says so as well
    const late = await fails(itinerary.extend());
    expect(late).toBeInstanceOf(ItineraryExpiredError);
    expect(late.itineraryId).toBe(cart.id);
    expectIssue(await fails(setup().itinerary.extend()), 'itinerary', 'required');
  });

  it('marks the cart expired when the backend says so first', async () => {
    fakeClock();
    const { itinerary, cart, events, slice, t } = await withCart({
      handlers: { expired: ['itn_1'] },
    });
    const error = await fails(itinerary.applyPromo('SAVE10'));
    expect(error).toBeInstanceOf(ItineraryExpiredError);
    expect(error).toMatchObject({ status: 410, code: 'ITINERARY_EXPIRED', itineraryId: cart.id });
    expect(slice()).toMatchObject({ status: 'expired', error });
    expect(itinerary.current().status).toBe('expired');
    expect(events('itinerary:expired')).toEqual([
      expect.objectContaining({ itineraryId: cart.id, error }),
    ]);
    expect(t.storage.get('itinerary.id')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('announces at once when a resumed cart is about to expire', async () => {
    fakeClock();
    const first = await withCart();
    first.t.destroy();
    vi.advanceTimersByTime(19 * MINUTE);
    const again = setup({ db: first.db, stored: first.cart.id });
    await again.itinerary.resume();
    expect(again.events('itinerary:expiring')).toEqual([
      expect.objectContaining({ itineraryId: first.cart.id, remainingMs: MINUTE }),
    ]);
    vi.advanceTimersByTime(MINUTE);
    expect(again.events('itinerary:expired')).toHaveLength(1);
  });
});

// ── price lock ───────────────────────────────────────────────────────────────────────────────────

describe('itinerary.lockOptions / lock / fromLock', () => {
  it('lists the price-lock products', async () => {
    const { itinerary, cart, paths } = await withCart();
    expect(await itinerary.lockOptions()).toEqual(lockOptionsFixture);
    expect(paths()).toEqual([`GET /v1/itineraries/${cart.id}/price-lock`]);
  });

  it('locks the price as a booking the payments flow settles', async () => {
    fakeClock();
    const { itinerary, cart, log, paths, slice, events, t } = await withCart({
      slices: {
        booking: {
          current: null,
          status: 'idle',
          polling: false,
          error: 'old',
          lastReference: 'X',
        },
      },
    });
    const booking = await itinerary.lock('lock_24h');
    expect(paths()).toEqual([`POST /v1/itineraries/${cart.id}/price-lock`]);
    expect(log[0].body).toEqual({ optionId: 'lock_24h' });
    expect(booking).toMatchObject({
      id: 'bkg_1',
      type: 'price_lock',
      status: 'pending_payment',
      payment: { due: INR('499.00') },
      holdExpiresAt: '2027-06-02T10:00:00Z',
    });
    expect(slice().lockId).toBe('lock_1');
    expect(itinerary.current().lockId).toBe('lock_1');
    expect(t.store.get('booking')).toEqual({
      current: booking,
      status: 'pending_payment',
      polling: false,
      error: null,
      lastReference: 'X',
    });
    expect(events('itinerary:locked')).toEqual([
      expect.objectContaining({ itinerary: itinerary.current(), lockId: 'lock_1', booking }),
    ]);
    expect(events('booking:created')).toEqual([expect.objectContaining({ booking })]);
  });

  it('validates the option and maps an unknown one', async () => {
    const { itinerary, paths, events } = await withCart();
    expectIssue(await fails(itinerary.lock('')), 'optionId', 'required');
    expectIssue(await fails(itinerary.lock()), 'optionId', 'required');
    expect(paths()).toEqual([]);
    expect(await fails(itinerary.lock('lock_1y'))).toBeInstanceOf(NotFoundError);
    expect(events('itinerary:locked')).toEqual([]);
    expectIssue(await fails(setup().itinerary.lock('lock_24h')), 'itinerary', 'required');
    expectIssue(await fails(setup().itinerary.lockOptions()), 'itinerary', 'required');
  });

  it('resumes a locked fare into a fresh itinerary', async () => {
    fakeClock();
    const { itinerary, cart, paths, events, t, db } = await withCart();
    await itinerary.applyPromo('SAVE10');
    await itinerary.lock('lock_72h');
    paths().length = 0;
    const fresh = await itinerary.fromLock('lock_1');
    await settle();
    expect(paths()).toContain('POST /v1/price-locks/lock_1/itinerary');
    expect(fresh).toMatchObject({ id: 'itn_2', status: 'active', lockId: 'lock_1' });
    expect(fresh.price.total).toEqual(INR('28815.79'));
    expect(fresh.offers[0].raw.id).toBe('1');
    expect(fresh.requirements.threeDsRequired).toBe(true);
    expect(itinerary.current()).toBe(fresh);
    expect(t.store.get('itinerary.lockId')).toBe('lock_1');
    expect(t.storage.get('itinerary.id')).toBe('itn_2');
    expect(events('itinerary:created').map((e) => e.itinerary.id)).toEqual(['itn_1', 'itn_2']);
    // the cart it replaces is abandoned
    expect(paths()).toContain(`DELETE /v1/itineraries/${cart.id}`);
    expect(db.collection('itineraries').get(cart.id).status).toBe('abandoned');
    expect(itinerary.expiry().remainingMs).toBe(20 * MINUTE);
  });

  it('validates the lock id and maps a lock that is gone', async () => {
    const { itinerary, paths, slice } = setup();
    expectIssue(await fails(itinerary.fromLock('')), 'lockId', 'required');
    expect(paths()).toEqual([]);
    expect(await fails(itinerary.fromLock('lock_missing'))).toBeInstanceOf(NotFoundError);
    const gone = await fails(itinerary.fromLock('lock_expired'));
    expect(gone).toBeInstanceOf(ApiError);
    expect(gone).toMatchObject({ status: 410, code: 'PRICE_LOCK_EXPIRED' });
    expect(slice()).toEqual(INITIAL);
  });
});

// ── clear / destroy ──────────────────────────────────────────────────────────────────────────────

describe('itinerary.clear', () => {
  it('drops the cart, resets the checkout slices and abandons it on the backend', async () => {
    fakeClock();
    const { itinerary, cart, paths, slice, events, t, db } = await withCart({
      slices: { ancillaries: { selected: [] }, booking: { current: null } },
    });
    t.store.set('ancillaries', { selected: [{ id: 'sel' }] });
    t.store.set('booking', { current: { id: 'bkg' } });
    expect(itinerary.clear()).toBeUndefined();
    expect(slice()).toEqual(INITIAL);
    expect(t.store.get('ancillaries')).toEqual({ selected: [] });
    expect(t.store.get('booking')).toEqual({ current: null });
    expect(t.storage.get('itinerary.id')).toBeUndefined();
    expect(events('itinerary:cleared')).toEqual([
      expect.objectContaining({ itineraryId: cart.id, abandoned: true }),
    ]);
    await settle();
    expect(paths()).toEqual([`DELETE /v1/itineraries/${cart.id}`]);
    expect(db.collection('itineraries').get(cart.id).status).toBe('abandoned');
    // no timer of the cart is left
    vi.advanceTimersByTime(30 * MINUTE);
    expect(events('itinerary:expiring')).toEqual([]);
    expect(events('itinerary:expired')).toEqual([]);
  });

  it('keeps the backend cart with abandon: false and works without a cart', async () => {
    const { itinerary, cart, paths, events, db } = await withCart();
    itinerary.clear({ abandon: false });
    await settle();
    expect(paths()).toEqual([]);
    expect(db.collection('itineraries').get(cart.id).status).toBe('active');
    itinerary.clear();
    await settle();
    expect(paths()).toEqual([]);
    expect(events('itinerary:cleared')).toEqual([
      expect.objectContaining({ itineraryId: cart.id, abandoned: false }),
      expect.objectContaining({ abandoned: false }),
    ]);
    expect(events('itinerary:cleared')[1]).not.toHaveProperty('itineraryId');
  });

  it('survives a backend that refuses the delete', async () => {
    const { itinerary, slice } = await withCart({ handlers: { scenarios: { clear: 'error' } } });
    itinerary.clear();
    await settle();
    expect(slice()).toEqual(INITIAL);
  });

  it('drops the answer of a create that was still under way', async () => {
    const { itinerary, slice } = setup();
    const pending = itinerary.create({ offerIds: ['s1:1'] });
    itinerary.clear();
    const error = await fails(pending);
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('superseded');
    expect(slice()).toEqual(INITIAL);
  });
});

describe('itinerary.destroy', () => {
  it('leaves no timer and no listener behind', async () => {
    fakeClock();
    const { itinerary, t, events } = await withCart();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    itinerary.destroy();
    itinerary.destroy();
    vi.advanceTimersByTime(30 * MINUTE);
    expect(events('itinerary:expiring')).toEqual([]);
    expect(events('itinerary:expired')).toEqual([]);
    // the cart stays resumable: slice and stored id are left alone
    expect(itinerary.current()).not.toBeNull();
    expect(t.storage.get('itinerary.id')).toBe('itn_1');
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuses further work and drops answers that arrive afterwards', async () => {
    const { itinerary, slice, events } = setup();
    const pending = itinerary.create({ offerIds: ['s1:1'] });
    itinerary.destroy();
    const aborted = await fails(pending);
    expect(aborted).toBeInstanceOf(AbortError);
    expect(slice().current).toBeNull();
    expect(events('itinerary:created')).toEqual([]);
    for (const name of NETWORK_FUNCTIONS) {
      const error = await fails(itinerary[name]('x'));
      expect(error, name).toBeInstanceOf(AbortError);
      expect(error.reason, name).toBe('destroyed');
    }
    expect(itinerary.clear()).toBeUndefined();
    expect(itinerary.validate().valid).toBe(false);
  });
});

// ── access gating ────────────────────────────────────────────────────────────────────────────────

describe('itinerary — access', () => {
  const guestSession = () =>
    msw.post(`${BASE}/v1/sessions/guest`, () =>
      HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' })
    );

  it("is 'guest' level by default: an anonymous caller gets a guest session first", async () => {
    const { itinerary, t, log, paths } = setup({ guest: false, extra: [guestSession()] });
    for (const name of NETWORK_FUNCTIONS) {
      expect(t.access.levelOf(`itinerary.${name}`), name).toBe('guest');
    }
    expect(t.auth.isGuest()).toBe(false);
    const cart = await itinerary.create({ offerIds: ['s1:1'] });
    expect(cart.id).toBe('itn_1');
    expect(paths()).toEqual(['POST /v1/sessions/guest', `POST ${PRICING}`, 'POST /v1/itineraries']);
    expect(log[1].headers['x-guest-token']).toBe('gt_new');
    expect(log[2].headers['x-guest-token']).toBe('gt_new');
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    // the session is reused
    await itinerary.applyPromo('SAVE10');
    expect(paths().filter((p) => p === 'POST /v1/sessions/guest')).toHaveLength(1);
  });

  it('keeps the getters synchronous and network-free for an anonymous caller', () => {
    const { itinerary, t, paths } = setup({ guest: false });
    expect(itinerary.current()).toBeNull();
    expect(itinerary.travelers()).toEqual([]);
    expect(itinerary.contact()).toBeNull();
    expect(itinerary.slots()).toEqual([]);
    expect(itinerary.expiry()).toBeNull();
    expect(itinerary.holdPolicy()).toBeNull();
    expect(itinerary.summary().id).toBeNull();
    expect(itinerary.priceBreakdown().items).toEqual([]);
    expect(itinerary.validate().valid).toBe(false);
    expect(itinerary.clear()).toBeUndefined();
    expect(paths()).toEqual([]);
    expect(t.auth.isGuest()).toBe(false);
    expect(t.emitted('auth:required')).toEqual([]);
  });

  it('gates a getter the policy names explicitly', async () => {
    const { itinerary, t } = setup({
      guest: false,
      config: { access: { rules: { 'itinerary.*': 'guest', 'itinerary.summary': 'auth' } } },
    });
    const error = await fails(itinerary.summary());
    expect(error).toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(['itinerary.summary']);
    // the wildcard alone does not gate the other getters
    expect(itinerary.current()).toBeNull();
    t.authenticateAs();
    expect(itinerary.summary().id).toBeNull();
  });

  it("rejects an anonymous caller with AuthError and auth:required when the policy says 'auth'", async () => {
    const { itinerary, t, paths } = setup({
      guest: false,
      config: { access: { rules: { 'itinerary.*': 'guest', 'itinerary.create': 'auth' } } },
    });
    const error = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(error).toBeInstanceOf(AuthError);
    expect(error).toMatchObject({ reason: 'unauthenticated', key: 'itinerary.create' });
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(['itinerary.create']);
    expect(paths()).toEqual([]);

    t.authenticateAs();
    const cart = await itinerary.create({ offerIds: ['s1:1'] });
    expect(cart.id).toBe('itn_1');
    expect(paths()).toEqual([`POST ${PRICING}`, 'POST /v1/itineraries']);
  });

  it('maps a 401 of the backend to AuthError', async () => {
    const { itinerary, slice } = await withCart({
      extra: [
        msw.post(`${BASE}/v1/itineraries/:id/promo`, () =>
          problem(401, 'UNAUTHENTICATED', { reason: 'unauthenticated' })
        ),
      ],
    });
    const error = await fails(itinerary.applyPromo('SAVE10'));
    expect(error).toBeInstanceOf(AuthError);
    expect(error.status).toBe(401);
    expect(slice().error).toBe(error);
  });

  it('forwards the request options to http', async () => {
    const { itinerary, log } = setup();
    const opts = { headers: { 'X-Trace': 'abc' }, query: { debug: '1' } };
    await itinerary.create({ offerIds: ['s1:1'] }, opts);
    await itinerary.applyPromo('SAVE10', opts);
    await itinerary.eligiblePromos(opts);
    for (const entry of log) {
      expect(entry.headers['x-trace'], entry.path).toBe('abc');
      expect(entry.path, entry.path).toContain('debug=1');
    }
    const controller = new AbortController();
    controller.abort();
    expect(await fails(itinerary.extend({ signal: controller.signal }))).toBeInstanceOf(AbortError);
  });
});

// ── a backend that answers less than the whole cart ──────────────────────────────────────────────

describe('itinerary — lean backends', () => {
  const DAY = 24 * 60 * MINUTE;
  /** Inline cart routes: `routes[key]` builds the `data` (and optional `meta`) of the answer. */
  const lean = (routes) =>
    Object.entries(routes).map(([key, answer]) => {
      const [method, path] = key.split(' ');
      return msw[method.toLowerCase()](`${BASE}${path}`, async ({ request, params }) => {
        const text = await request.text();
        const out = await answer(text ? JSON.parse(text) : undefined, params);
        if (out instanceof Response) return out;
        return out === undefined ? new HttpResponse(null, { status: 204 }) : HttpResponse.json(out);
      });
    });

  it('converts raw flight offers and derives what the cart does not state', async () => {
    fakeClock();
    const { itinerary, slice } = setup({
      extra: lean({
        'POST /v1/itineraries': (body) => ({
          data: { id: 'cart_raw', offers: body.offers.map((offer) => offer.raw) },
          meta: {
            sessionId: 's1',
            expiresAt: '2027-06-01T10:15:00Z',
            dictionaries: pricingFixture.dictionaries,
          },
        }),
      }),
    });
    const cart = await itinerary.create({ offerIds: ['s1:1'] });
    expect(cart).toMatchObject({
      id: 'cart_raw',
      status: 'active',
      passengers: { adults: 2, children: 1, infants: 1 },
      ancillaries: [],
      expiresAt: '2027-06-01T10:15:00Z',
      createdAt: '2027-06-01T10:00:00Z',
    });
    expect(cart.offers.map((o) => o.id)).toEqual(['s1:1']);
    expect(cart.offers[0].slices[0].origin.code).toBe('DEL');
    expect(cart.price.total).toEqual(TOTAL);
    expect(cart.price.base).toEqual(INR('27915.75'));
    expect(cart.slots).toHaveLength(4);
    // only the provider rules are known
    expect(cart.requirements.threeDsRequired).toBe(true);
    expect(cart.requirements.gstAvailable).toBe(false);
    expect(slice().expiresAt).toBe('2027-06-01T10:15:00Z');
    expect(itinerary.expiry().remainingMs).toBe(15 * MINUTE);
  });

  it('falls back to the offers it priced and lives without a deadline', async () => {
    fakeClock();
    const { itinerary, events } = setup({
      extra: lean({ 'POST /v1/itineraries': () => ({ data: { id: 'cart_bare' } }) }),
    });
    const cart = await itinerary.create({ offerIds: ['s1:1'] });
    expect(cart.offers.map((o) => o.id)).toEqual(['s1:1']);
    expect(cart.offers[0].raw.id).toBe('1');
    expect(cart.price.total).toEqual(TOTAL);
    expect(cart).not.toHaveProperty('expiresAt');
    expect(itinerary.expiry()).toBeNull();
    expect(itinerary.summary().countdown).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(itinerary.validate().issues.map((i) => i.path)).toEqual(['travelers', 'contact']);
    vi.advanceTimersByTime(DAY);
    expect(events('itinerary:expired')).toEqual([]);
  });

  it('gives back the raw payload to offers that come without it', async () => {
    const { itinerary } = setup({
      extra: lean({
        'POST /v1/itineraries': (body) => ({
          data: {
            id: 'cart_slim',
            offers: body.offers.map(({ raw: _raw, ...offer }) => offer),
            expiresAt: '2099-01-01T00:00:00Z',
          },
        }),
      }),
    });
    const cart = await itinerary.create({ offerIds: ['s1:1'] });
    expect(cart.offers[0].raw.id).toBe('1');
    expect(cart.offers[0].raw.travelerPricings).toHaveLength(4);
  });

  it('rejects an answer that is no cart', async () => {
    const { itinerary, slice } = setup({
      extra: lean({ 'POST /v1/itineraries': () => ({ data: 'nope' }) }),
    });
    const error = await fails(itinerary.create({ offerIds: ['s1:1'] }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'MALFORMED_RESPONSE', status: 502 });
    expect(slice()).toEqual({ ...INITIAL, error });

    const priceless = setup({
      offers: [],
      stored: 'cart_x',
      extra: lean({ 'GET /v1/itineraries/:id': () => ({ data: { id: 'cart_x', offers: [] } }) }),
    });
    expect(await fails(priceless.itinerary.resume())).toMatchObject({ code: 'MALFORMED_RESPONSE' });
  });

  it('patches the cart with partial answers', async () => {
    fakeClock();
    const saved = travelers().map((traveler, i) => ({ ...traveler, id: `t${i + 1}` }));
    const { itinerary, cart, state, slice, events } = await withCart({
      extra: lean({
        'PUT /v1/itineraries/:id/travelers': (body) => ({
          data: { travelers: saved, contact: body.contact },
        }),
        'PATCH /v1/itineraries/:id/contact': () => undefined,
        'PATCH /v1/itineraries/:id': () => ({ data: {} }),
        'POST /v1/itineraries/:id/price/accept': () => ({
          data: { acceptedAt: '2027-06-01T10:00:30Z' },
        }),
        'POST /v1/itineraries/:id/extend': () => ({
          data: {},
          meta: { expiresAt: '2027-06-01T10:45:00Z' },
        }),
        'POST /v1/itineraries/:id/price-lock': () => ({
          data: { id: 'bkg_9', type: 'price_lock', status: 'pending_payment', lockId: 'lk_9' },
        }),
      }),
    });

    await itinerary.setTravelers(travelers(), contact());
    expect(itinerary.travelers().map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4']);
    expect(itinerary.slots().map((s) => s.travelerId)).toEqual(['t1', 't2', 't3', 't4']);
    expect(itinerary.contact()).toEqual(contact());

    const who = { ...contact(), email: 'other@example.com' };
    expect((await itinerary.setContact(who)).contact).toEqual(who);

    await itinerary.setMetadata({ a: 1 });
    expect((await itinerary.setMetadata({ b: 2 })).metadata).toEqual({ a: 1, b: 2 });
    expect(
      (await itinerary.setPassengers({ adults: 2, children: 1, infants: 1 })).price.total
    ).toEqual(TOTAL);

    state.pricing = () => HttpResponse.json(clone(priceChangedFixture));
    await itinerary.reprice({ force: true });
    const accepted = await itinerary.acceptPriceChange();
    expect(accepted.priceChange).toEqual({
      from: TOTAL,
      to: CHANGED_TOTAL,
      acceptedAt: '2027-06-01T10:00:30Z',
    });
    expect(accepted.price.total).toEqual(CHANGED_TOTAL);

    const extended = await itinerary.extend();
    expect(extended.expiresAt).toBe('2027-06-01T10:45:00Z');
    expect(slice().expiresAt).toBe('2027-06-01T10:45:00Z');
    vi.advanceTimersByTime(43 * MINUTE);
    expect(events('itinerary:expiring')).toHaveLength(1);

    const booking = await itinerary.lock('lock_24h');
    expect(booking.id).toBe('bkg_9');
    expect(slice().lockId).toBe('lk_9');
    // everything else of the cart is untouched
    expect(itinerary.current()).toMatchObject({ id: cart.id, status: 'active' });
    expect(itinerary.current().offers[0].id).toBe('s1:1');
  });

  it('keeps the travelers it sent when the backend answers nothing', async () => {
    const { itinerary } = await withCart({
      extra: lean({ 'PUT /v1/itineraries/:id/travelers': () => undefined }),
    });
    await itinerary.setTravelers(travelers(), contact());
    expect(itinerary.travelers().map((t) => t.slotId)).toEqual(['1', '2', '3', '4']);
    expect(itinerary.slots().every((slot) => slot.travelerId === undefined)).toBe(true);
    expect(itinerary.contact()).toEqual(contact());
  });

  it('rejects a price-lock answer that is no booking', async () => {
    const { itinerary, slice } = await withCart({
      extra: lean({ 'POST /v1/itineraries/:id/price-lock': () => ({ data: {} }) }),
    });
    expect(await fails(itinerary.lock('lock_24h'))).toMatchObject({ code: 'MALFORMED_RESPONSE' });
    expect(slice().lockId).toBeNull();
  });

  it('arms deadlines beyond the range of a timer', async () => {
    fakeClock();
    const expiresAt = new Date(T0 + 40 * DAY).toISOString().replace('.000Z', 'Z');
    const { itinerary, events } = setup({
      extra: lean({ 'POST /v1/itineraries': () => ({ data: { id: 'cart_long', expiresAt } }) }),
    });
    await itinerary.create({ offerIds: ['s1:1'] });
    vi.advanceTimersByTime(40 * DAY - 2 * MINUTE - 1);
    expect(events('itinerary:expiring')).toEqual([]);
    expect(itinerary.current().status).toBe('active');
    vi.advanceTimersByTime(1);
    expect(events('itinerary:expiring')).toEqual([
      expect.objectContaining({ itineraryId: 'cart_long', remainingMs: 2 * MINUTE }),
    ]);
    vi.advanceTimersByTime(2 * MINUTE);
    expect(events('itinerary:expired')).toHaveLength(1);
  });

  it('does not take a provider warning alone for a change of the fare', async () => {
    const { itinerary, state, events } = await withCart({
      pricing: () => HttpResponse.json(clone(priceChangedFixture)),
    });
    expect(itinerary.current().priceChange).toEqual({ from: TOTAL, to: CHANGED_TOTAL });
    await itinerary.acceptPriceChange();
    // the same answer again: the 37200 warning is still there, the amounts are those of the cart
    const again = await itinerary.reprice({ force: true });
    expect(again.changed).toBe(false);
    expect(events('itinerary:priceChanged')).toEqual([]);
    expect(itinerary.current().priceChange.acceptedAt).toBeDefined();
    // a booking class that moved at the same price is a change
    state.pricing = (body) =>
      pricedAsSent(body, (answer) => {
        for (const tp of answer.data.flightOffers[0].travelerPricings) {
          for (const detail of tp.fareDetailsBySegment) detail.class = 'Q';
        }
      });
    const reclassed = await itinerary.reprice({ force: true });
    expect(reclassed).toMatchObject({ changed: true, from: CHANGED_TOTAL, to: CHANGED_TOTAL });
    expect(events('itinerary:priceChanged')[0].changeReasons).toContain('class');
  });
});

// ── overlapping calls ────────────────────────────────────────────────────────────────────────────

describe('itinerary — overlapping calls', () => {
  /** A route whose first request waits for `release()` before it reaches the backend. */
  function holdRequest(method, path) {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let held = false;
    const handler = msw[method](`${BASE}${path}`, async () => {
      if (held) return;
      held = true;
      await gate;
    });
    return { handler, release: () => release() };
  }

  /** A route the backend of `db` handles at once, but whose first answer waits for `release()`. */
  function holdAnswer(method, path, db) {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let held = false;
    const handler = msw[method](`${BASE}${path}`, async ({ request }) => {
      if (held) return undefined;
      held = true;
      const answer = await getResponse(createHandlers({ db }), request.clone());
      await gate;
      return answer;
    });
    return { handler, release: () => release() };
  }

  /** A pricing route that waits for `release()` on its first request. */
  function heldPricing() {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let held = false;
    const pricing = async (body) => {
      if (!held) {
        held = true;
        await gate;
      }
      return pricedAsSent(body);
    };
    return { pricing, release: () => release() };
  }

  const seat = (segmentId, passengerId = '1') => ({
    id: `sel_${segmentId}`,
    serviceId: 'seat-12A',
    type: 'seat',
    passengerId,
    segmentId,
    quantity: 1,
    price: INR('500.00'),
    detail: '12A',
  });

  /** Put selections on the cart the way the ancillaries module does. */
  const select = (t, selections) =>
    t.store.set('itinerary', (s) => ({ ...s, current: { ...s.current, ancillaries: selections } }));

  it('never leaves the slice loading when the call that overtook a create fails', async () => {
    const first = holdRequest('post', '/v1/itineraries');
    const a = setup({ extra: [first.handler] });
    const older = fails(a.itinerary.create({ offerIds: ['s1:1'] }));
    await settle();
    expect(a.slice().status).toBe('loading');
    // the newer call fails before it asks the backend for anything
    expectIssue(
      await fails(a.itinerary.create({ offerIds: ['s9:9'] })),
      'offerIds[0]',
      'not_found'
    );
    expect(a.slice()).toEqual(INITIAL);
    first.release();
    expect((await older).reason).toBe('superseded');
    await settle();
    expect(a.slice()).toEqual(INITIAL);
    expect(a.itinerary.current()).toBeNull();

    const second = holdRequest('post', '/v1/itineraries');
    const b = setup({ extra: [second.handler] });
    const waiting = fails(b.itinerary.create({ offerIds: ['s1:1'] }));
    await settle();
    expect(b.slice().status).toBe('loading');
    expect(await fails(b.itinerary.fromLock('lock_missing'))).toBeInstanceOf(NotFoundError);
    expect(b.slice()).toEqual(INITIAL);
    second.release();
    expect((await waiting).reason).toBe('superseded');
    expect(b.slice()).toEqual(INITIAL);
  });

  it('does not keep saying it loads once it was destroyed', async () => {
    const held = heldPricing();
    const { itinerary, slice } = setup({ pricing: held.pricing });
    const pending = fails(itinerary.create({ offerIds: ['s1:1'] }));
    await settle();
    expect(slice().status).toBe('loading');
    itinerary.destroy();
    expect(slice().status).toBe('idle');
    held.release();
    expect((await pending).reason).toBe('destroyed');
    expect(slice()).toEqual(INITIAL);
  });

  it('drops the answer of a get that clear() overtook', async () => {
    fakeClock();
    const read = holdRequest('get', '/v1/itineraries/:id');
    const { itinerary, cart, slice, t, events } = await withCart({ extra: [read.handler] });
    const pending = fails(itinerary.get(cart.id, { fresh: true }));
    await settle();
    itinerary.clear({ abandon: false });
    read.release();
    const error = await pending;
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('superseded');
    // the cart is not brought back: no state, no stored id, no timer
    expect(slice()).toEqual(INITIAL);
    expect(t.storage.get('itinerary.id')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30 * MINUTE);
    expect(events('itinerary:expired')).toEqual([]);
  });

  it('lets a create win over a resume that answers later', async () => {
    const first = await withCart();
    first.t.destroy();

    const read = holdRequest('get', '/v1/itineraries/:id');
    const again = setup({
      db: first.db,
      stored: first.cart.id,
      offers: [pricedOffer('s2')],
      extra: [read.handler],
    });
    const resumed = again.itinerary.resume();
    await settle();
    const created = await again.itinerary.create({ offerIds: ['s2:1'] });
    read.release();
    // the stored cart is not put back over the one the user has just made
    expect(await resumed).toBe(created);
    expect(again.itinerary.current()).toBe(created);
    expect(again.t.storage.get('itinerary.id')).toBe(created.id);
    expect(again.events('itinerary:created').map((e) => e.itinerary.id)).toEqual([created.id]);
    again.t.destroy();

    const reread = holdRequest('get', '/v1/itineraries/:id');
    const third = setup({ db: first.db, stored: first.cart.id, extra: [reread.handler] });
    const pending = third.itinerary.resume();
    await settle();
    third.itinerary.clear();
    reread.release();
    expect(await pending).toBeNull();
    expect(third.slice()).toEqual(INITIAL);
    expect(third.t.storage.get('itinerary.id')).toBeUndefined();
  });

  it('lets the later of two loads of different carts win', async () => {
    const read = holdRequest('get', '/v1/itineraries/:id');
    const { itinerary, cart, db, t } = await withCart({ extra: [read.handler] });
    const record = db.collection('itineraries').get(cart.id);
    db.collection('itineraries').set('itn_x', { ...clone(record), id: 'itn_x' });
    db.collection('itineraries').set('itn_y', { ...clone(record), id: 'itn_y' });
    const first = fails(itinerary.get('itn_x'));
    await settle();
    const second = await itinerary.get('itn_y');
    read.release();
    expect((await first).reason).toBe('superseded');
    expect(itinerary.current()).toBe(second);
    expect(t.storage.get('itinerary.id')).toBe('itn_y');
  });

  it('emits nothing for a cart that is no longer the current one', async () => {
    const promo = holdRequest('post', '/v1/itineraries/:id/promo');
    const a = await withCart({ extra: [promo.handler] });
    const applying = a.itinerary.applyPromo('SAVE10');
    await settle();
    a.itinerary.clear({ abandon: false });
    promo.release();
    // the caller still learns what the backend did …
    expect((await applying).promo.code).toBe('SAVE10');
    // … but the cleared cart is not written back and nothing is announced for it
    expect(a.slice()).toEqual(INITIAL);
    expect(a.events('itinerary:promoApplied')).toEqual([]);
    expect(a.t.emitted('itinerary:*').map((e) => e.type)).toEqual([
      'itinerary:created',
      'itinerary:cleared',
    ]);

    const lockRoute = holdRequest('post', '/v1/itineraries/:id/price-lock');
    const b = await withCart({
      extra: [lockRoute.handler],
      slices: { booking: { current: null, status: 'idle' } },
    });
    const locking = b.itinerary.lock('lock_24h');
    await settle();
    b.itinerary.clear({ abandon: false });
    lockRoute.release();
    expect((await locking).type).toBe('price_lock');
    expect(b.t.store.get('booking')).toEqual({ current: null, status: 'idle' });
    expect(b.events('itinerary:locked')).toEqual([]);
    expect(b.events('booking:created')).toEqual([]);
    expect(b.slice().lockId).toBeNull();
  });

  it('saves no drafts and announces no travelers for a cart that was replaced', async () => {
    const db = createMockDb();
    const put = holdAnswer('put', '/v1/itineraries/:id/travelers', db);
    const save = vi.fn();
    const { itinerary, events } = await withCart({
      db,
      extra: [put.handler],
      offers: [pricedOffer('s1'), pricedOffer('s2')],
      config: { persist: { drafts: true } },
      modules: { travelers: { drafts: { save } } },
    });
    const saving = itinerary.setTravelers(travelers(), contact());
    await settle();
    const newer = await itinerary.create({ offerIds: ['s2:1'] });
    put.release();
    expect(await saving).toEqual({ valid: true, issues: [] });
    expect(itinerary.current()).toBe(newer);
    expect(itinerary.travelers()).toEqual([]);
    expect(events('itinerary:travelersSet')).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps the rules of a cart apart from the late answer of the one it replaced', async () => {
    const db = createMockDb();
    const patch = holdAnswer('patch', '/v1/itineraries/:id/offers', db);
    const { itinerary, events } = await withCart({
      db,
      extra: [patch.handler],
      offers: [pricedOffer('s1'), pricedOffer('s2'), pricedOffer('s3')],
    });
    const changing = itinerary.replaceOffer('s2:1');
    await settle();
    const second = await itinerary.create({ offerIds: ['s3:1'] });
    patch.release();
    // the change resolves the cart it was made for and leaves the new one alone
    expect((await changing).id).toBe('itn_1');
    expect(itinerary.current()).toBe(second);
    expect(events('itinerary:updated')).toEqual([]);
    // the provider rules of the new cart (C-23) are still merged into a fresh answer
    const rules = await itinerary.requirements({ fresh: true });
    expect(rules.threeDsRequired).toBe(true);
    expect(Object.keys(rules.perTraveler)).toEqual(['1', '2', '3', '4']);
    expect(rules.nameRules).toEqual(requirementsFixture.nameRules);
  });

  it('sends nothing for a cart that was cleared while its new offers were priced', async () => {
    const held = heldPricing();
    const { itinerary, state, paths } = await withCart({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
    });
    state.pricing = held.pricing;
    const pending = fails(itinerary.replaceOffer('s2:1'));
    await settle();
    itinerary.clear({ abandon: false });
    held.release();
    const error = await pending;
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('superseded');
    expect(paths()).toEqual([`POST ${PRICING}`]);
  });

  it('does not send travelers to a cart that was cleared while its rules were loaded', async () => {
    const db = createMockDb();
    const rules = holdRequest('get', '/v1/itineraries/:id/requirements');
    const { itinerary, cart, paths } = await withCart({
      db,
      extra: [createWithoutRequirements(db), rules.handler],
    });
    const pending = fails(itinerary.setTravelers(travelers(), contact()));
    await settle();
    itinerary.clear({ abandon: false });
    rules.release();
    expect((await pending).reason).toBe('superseded');
    expect(paths()).toEqual([`GET /v1/itineraries/${cart.id}/requirements`]);
  });

  it('does not revive a cart whose deadline passed while an answer was on its way', async () => {
    fakeClock();
    const db = createMockDb();
    const promo = holdAnswer('post', '/v1/itineraries/:id/promo', db);
    const { itinerary, slice, events, t } = await withCart({ db, extra: [promo.handler] });
    const applying = itinerary.applyPromo('SAVE10', { timeoutMs: 60 * MINUTE });
    await settle();
    vi.advanceTimersByTime(20 * MINUTE);
    expect(events('itinerary:expired')).toHaveLength(1);
    promo.release();
    // the backend answered while the cart was alive: the caller gets that answer …
    expect((await applying).promo.code).toBe('SAVE10');
    // … and the cart stays expired, once
    expect(slice().status).toBe('expired');
    expect(slice().error).toBeInstanceOf(ItineraryExpiredError);
    expect(events('itinerary:expired')).toHaveLength(1);
    expect(events('itinerary:promoApplied')).toEqual([]);
    expect(t.storage.get('itinerary.id')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('announces the expiry once even when the backend lags behind', async () => {
    fakeClock();
    // the clock of the backend stands still: it keeps calling the cart active
    const { itinerary, cart, events, slice, t } = await withCart({ handlers: { now: () => T0 } });
    vi.advanceTimersByTime(20 * MINUTE);
    expect(events('itinerary:expired')).toHaveLength(1);
    const read = await itinerary.get(cart.id, { fresh: true });
    expect(read.status).toBe('expired');
    expect(itinerary.current()).toBe(read);
    expect(slice().error).toBeInstanceOf(ItineraryExpiredError);
    expect(events('itinerary:expired')).toHaveLength(1);
    expect(t.storage.get('itinerary.id')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('folds a selection only into the offer it was chosen on', async () => {
    // two one-way offers of different searches: their wire offer and segment ids are the same (C-3)
    const { itinerary, cart, log, t } = await withCart(
      { offers: [pricedOffer('a'), pricedOffer('b')] },
      { offerIds: ['a:1', 'b:1'] }
    );
    const outbound = cart.offers[0].slices[0].segments[0].id;
    expect(outbound).toBe('a:1:2');
    expect(cart.offers[1].slices[0].segments[0].id).toBe('b:1:2');
    select(t, [seat(outbound)]);
    await itinerary.reprice();
    const seats = log[0].body.data.flightOffers.map((offer) =>
      offer.travelerPricings.flatMap((tp) =>
        tp.fareDetailsBySegment
          .filter((detail) => detail.additionalServices?.chargeableSeat)
          .map((detail) => `${tp.travelerId}:${detail.additionalServices.chargeableSeat.number}`)
      )
    );
    expect(seats).toEqual([['1:12A'], []]);
  });

  it('prices a selection for the slot of the traveler it names', async () => {
    const { itinerary, cart, db, log } = await withCart();
    await itinerary.setTravelers(travelers(), contact());
    const lead = itinerary.slots()[0];
    expect(lead).toMatchObject({ id: '1', travelerId: 'trv_1' });
    db.collection('selections').set(cart.id, [
      {
        id: 'sel_1',
        serviceId: '1',
        type: 'baggage',
        passengerId: lead.travelerId,
        segmentId: cart.offers[0].slices[0].segments[0].id,
        quantity: 1,
        price: INR('1500.00'),
      },
    ]);
    await itinerary.get({ fresh: true });
    log.length = 0;
    await itinerary.reprice();
    const priced = log[0].body.data.flightOffers[0].travelerPricings;
    expect(
      priced.find((tp) => tp.travelerId === '1').fareDetailsBySegment[0].additionalServices
    ).toEqual({ chargeableCheckedBags: { id: '1', quantity: 1 } });
    expect(
      priced.find((tp) => tp.travelerId === '2').fareDetailsBySegment[0].additionalServices
    ).toBeUndefined();
  });

  it('prices a selection that was made while a pricing was on its way', async () => {
    const held = heldPricing();
    const { itinerary, cart, state, log, paths, t } = await withCart();
    state.pricing = held.pricing;
    const first = itinerary.reprice({ force: true });
    await settle();
    select(t, [seat(cart.offers[0].slices[0].segments[0].id)]);
    held.release();
    await first;
    log.length = 0;
    // the pricing above knew nothing of the seat: it is not taken for a fresh one
    await itinerary.reprice();
    expect(paths()).toEqual([`POST ${PRICING}`]);
    const lead = log[0].body.data.flightOffers[0].travelerPricings[0];
    expect(lead.fareDetailsBySegment[0].additionalServices).toEqual({
      chargeableSeat: { id: 'seat-12A', number: '12A' },
    });
    // … and that one is
    await itinerary.reprice();
    expect(paths()).toHaveLength(1);
  });

  it('does not store a pricing of offers the cart no longer holds', async () => {
    const held = heldPricing();
    const { itinerary, state, db, events } = await withCart({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
    });
    state.pricing = held.pricing;
    const repricing = itinerary.reprice({ force: true });
    await settle();
    const swapped = await itinerary.replaceOffer('s2:1');
    held.release();
    const result = await repricing;
    expect(result.changed).toBe(false);
    expect(result.itinerary).toBe(swapped);
    expect(itinerary.current()).toBe(swapped);
    expect(itinerary.current().offers.map((o) => o.id)).toEqual(['s2:1']);
    expect([...db.collection('itineraries').values()][0].offers.map((o) => o.id)).toEqual(['s2:1']);
    expect(events('itinerary:priceChanged')).toEqual([]);
  });

  it('keeps reporting a fare change until it is accepted', async () => {
    fakeClock();
    const { itinerary, state, events, paths } = await withCart();
    state.pricing = () => HttpResponse.json(clone(priceChangedFixture));
    await itinerary.reprice({ force: true });
    vi.advanceTimersByTime(MINUTE);
    // priced again at the same fare: nothing moved, but the user has not agreed to it yet
    const again = await itinerary.reprice();
    expect(paths()).toEqual([`POST ${PRICING}`, `POST ${PRICING}`]);
    expect(again).toMatchObject({ changed: true, from: TOTAL, to: CHANGED_TOTAL });
    expect(events('itinerary:priceChanged')).toHaveLength(1);
    await itinerary.acceptPriceChange();
    vi.advanceTimersByTime(MINUTE);
    expect((await itinerary.reprice()).changed).toBe(false);
  });

  it('keeps a fare change pending through the answers of other changes', async () => {
    const { itinerary, state, slice, log } = await withCart();
    state.pricing = () => HttpResponse.json(clone(priceChangedFixture));
    await itinerary.reprice({ force: true });
    await itinerary.acceptPriceChange();
    // the fare moves once more; the backend still carries the consent to the first change
    const DEARER = INR('40000.00');
    state.pricing = (body) =>
      pricedAsSent(body, (answer) => {
        const price = answer.data.flightOffers[0].price;
        price.total = DEARER.amount;
        price.grandTotal = DEARER.amount;
      });
    const moved = await itinerary.reprice({ force: true });
    expect(moved).toMatchObject({ changed: true, from: CHANGED_TOTAL, to: DEARER });

    await itinerary.setContact(contact());
    await itinerary.get({ fresh: true });
    expect(slice().priceChange).toEqual({ from: CHANGED_TOTAL, to: DEARER });
    expect(itinerary.validate().issues).toContainEqual(
      expect.objectContaining({ path: 'priceChange', code: 'price_change_pending' })
    );
    expect(await itinerary.reprice()).toMatchObject({ changed: true, to: DEARER });

    // the consent hands over the offers of that pricing, whatever the answers left in the cart
    log.length = 0;
    const accepted = await itinerary.acceptPriceChange();
    expect(log[0].body).toMatchObject({ from: CHANGED_TOTAL, to: DEARER });
    expect(log[0].body.offers[0].price.total).toEqual(DEARER);
    expect(accepted.priceChange.acceptedAt).toEqual(expect.any(String));
    expect(accepted.price.total).toEqual(DEARER);
    expect(accepted.offers[0].price.total).toEqual(DEARER);
    expect(itinerary.validate().issues).not.toContainEqual(
      expect.objectContaining({ code: 'price_change_pending' })
    );
  });

  it('sends the idempotency key with the cart request alone and abandons whatever the caller aborts', async () => {
    const { itinerary, log, db } = await withCart({
      offers: [pricedOffer('s1'), pricedOffer('s2')],
    });
    const controller = new AbortController();
    await itinerary.create(
      { offerIds: ['s2:1'] },
      { idempotencyKey: 'cart-2', signal: controller.signal }
    );
    // the caller is done with the call: the cart it replaced is abandoned all the same
    controller.abort();
    await settle();
    expect(
      log.map((e) => [`${e.method} ${e.path.split('?')[0]}`, e.headers['idempotency-key']])
    ).toEqual([
      [`POST ${PRICING}`, undefined],
      ['POST /v1/itineraries', 'cart-2'],
      ['DELETE /v1/itineraries/itn_1', undefined],
    ]);
    expect(db.collection('itineraries').get('itn_1').status).toBe('abandoned');

    log.length = 0;
    await itinerary.replaceOffer('s1:1', {}, { idempotencyKey: 'swap-1' });
    expect(
      log.map((e) => [`${e.method} ${e.path.split('?')[0]}`, e.headers['idempotency-key']])
    ).toEqual([
      [`POST ${PRICING}`, undefined],
      ['PATCH /v1/itineraries/itn_2/offers', 'swap-1'],
    ]);
  });

  it('never keeps a reference to what the caller hands in', async () => {
    const empty = () => HttpResponse.json({ data: {} });
    const { itinerary } = await withCart({
      extra: [
        msw.put(`${BASE}/v1/itineraries/:id/travelers`, empty),
        msw.patch(`${BASE}/v1/itineraries/:id/contact`, empty),
        msw.patch(`${BASE}/v1/itineraries/:id`, empty),
      ],
    });
    const people = travelers();
    people[0].documents = [
      { type: 'passport', number: 'M1234567', issuingCountry: 'IN', expiry: '2031-01-01' },
    ];
    const who = contact();
    await itinerary.setTravelers(people, who);
    people[0].documents[0].number = 'CHANGED';
    people[0].firstName = 'Changed';
    who.phone.number = '000';
    expect(itinerary.travelers()[0].firstName).toBe('Arjun');
    expect(itinerary.travelers()[0].documents[0].number).toBe('M1234567');
    expect(itinerary.contact()).toEqual(contact());

    const other = { ...contact(), email: 'other@example.com' };
    await itinerary.setContact(other);
    other.email = 'changed@example.com';
    expect(itinerary.contact().email).toBe('other@example.com');

    const meta = { campaign: { id: 'spring' } };
    await itinerary.setMetadata(meta);
    meta.campaign.id = 'changed';
    expect(itinerary.current().metadata).toEqual({ campaign: { id: 'spring' } });

    const party = { adults: 2, children: 1, infants: 1, childAges: [8] };
    await itinerary.setPassengers(party);
    party.childAges.push(9);
    expect(itinerary.current().passengers).toEqual({
      adults: 2,
      children: 1,
      infants: 1,
      childAges: [8],
    });
  });

  it('validates what it can before any lookup or request', async () => {
    const get = vi.fn(async () => pricedOffer('s4'));
    const { itinerary, paths, t } = await withCart({ modules: { offers: { get } } });
    expectIssue(
      await fails(itinerary.replaceOffer('s4:1', { sliceIndex: -1 })),
      'sliceIndex',
      'type'
    );
    expectIssue(
      await fails(itinerary.replaceOffer('s4:1', { sliceIndex: '0' })),
      'sliceIndex',
      'type'
    );
    expect(get).not.toHaveBeenCalled();

    // a booked cart is not extended: the backend is not even asked
    t.store.set('itinerary', (s) => ({
      ...s,
      status: 'booked',
      current: { ...s.current, status: 'booked' },
    }));
    const booked = await fails(itinerary.extend());
    expectIssue(booked, 'itinerary', 'not_active');
    expect(booked.issues[0].params).toEqual({ status: 'booked' });
    expect(itinerary.current().status).toBe('booked');
    expect(paths()).toEqual([]);
  });
});

// ── size of the party (C-6) ──────────────────────────────────────────────────────────────────────

describe('itinerary — size of the party', () => {
  it('counts a lap infant against no seat', async () => {
    const { itinerary, cart, log, paths, t } = await withCart();
    // eight seats and two lap infants: within the nine seats a provider prices in one request
    const larger = await itinerary.setPassengers({ adults: 8, children: 0, infants: 2 });
    expect(paths()).toEqual([`PATCH /v1/itineraries/${cart.id}`]);
    expect(larger.slots).toHaveLength(10);

    // a tenth seat is refused before any request
    log.length = 0;
    const seats = await fails(itinerary.setPassengers({ adults: 9, children: 1, infants: 0 }));
    expectIssue(seats, 'passengers', 'maxPassengers');
    expect(seats.issues[0].params).toEqual({ max: 9, total: 10 });

    // … and so is a party beyond what the backend allows in all
    t.store.set('bootstrap', (s) => ({ ...s, limits: { ...s.limits, maxTotal: 10 } }));
    const everyone = await fails(itinerary.setPassengers({ adults: 6, children: 0, infants: 5 }));
    expectIssue(everyone, 'passengers', 'maxPassengers');
    expect(everyone.issues[0].params).toEqual({ max: 10, total: 11 });
    expect(paths()).toEqual([]);
  });

  it('leaves the size of the party to the offers at create', async () => {
    // an offer priced for eight adults with two lap infants
    const big = pricedOffer('s1', (o) => {
      const unit = o.passengers[0].unit;
      o.passengers = [
        { type: 'ADT', count: 8, unit, travelerIds: ['1', '2', '3', '4', '5', '6', '7', '8'] },
        { type: 'INF', count: 2, unit, travelerIds: ['9', '10'] },
      ];
    });
    const { itinerary, paths } = setup({
      offers: [big],
      extra: [
        msw.post(`${BASE}/v1/itineraries`, async ({ request }) => {
          const body = await request.json();
          return HttpResponse.json({ data: { id: 'cart_big', passengers: body.passengers } });
        }),
      ],
    });
    const party = { adults: 8, children: 0, infants: 2 };
    const cart = await itinerary.create({ offerIds: ['s1:1'], passengers: party });
    expect(cart.passengers).toEqual(party);
    expect(paths()).toEqual([`POST ${PRICING}`, 'POST /v1/itineraries']);
    // the shape of the counts is still checked first
    expectIssue(
      await fails(itinerary.create({ offerIds: ['s1:1'], passengers: { adults: 8, infants: 9 } })),
      'passengers.infants',
      'infantsPerAdult'
    );
  });
});

// ── traveler data of the cart ────────────────────────────────────────────────────────────────────

describe('itinerary — traveler data', () => {
  it('keeps the cart out of store snapshots and devtools payloads', async () => {
    const { itinerary, t } = await withCart();
    await itinerary.setTravelers(travelers(), contact());
    expect(itinerary.travelers()).toHaveLength(4);
    // the slice is secret: a snapshot (what a host writes down for a redirect) never holds it
    const snapshot = t.store.snapshot();
    expect(snapshot).not.toHaveProperty('itinerary');
    expect(JSON.stringify(snapshot)).not.toContain('arjun.mehta@example.com');
    // … and only the cart id is ever persisted
    await t.store.persist.flush();
    expect(t.storage.get('state:itinerary')).toBeUndefined();
    expect(t.storage.get('itinerary.id')).toBe('itn_1');
  });

  it('drops the cart of a customer who signs out', async () => {
    fakeClock();
    const { itinerary, cart, slice, events, t, db } = await withCart({
      slices: { ancillaries: { selected: [] } },
    });
    await itinerary.setTravelers(travelers(), contact());
    t.store.set('ancillaries', { selected: [{ id: 'sel' }] });
    // a guest who signs in keeps the cart, and so does a session that merely expired
    t.authenticateAs();
    t.events.emit('auth:expired', { reason: 'refresh_failed' });
    expect(itinerary.current().id).toBe(cart.id);
    expect(itinerary.travelers()).toHaveLength(4);

    t.auth.clearTokens();
    expect(t.emitted('auth:logout')).toHaveLength(1);
    expect(slice()).toEqual(INITIAL);
    expect(itinerary.travelers()).toEqual([]);
    expect(itinerary.contact()).toBeNull();
    expect(t.store.get('ancillaries')).toEqual({ selected: [] });
    expect(t.storage.get('itinerary.id')).toBeUndefined();
    expect(events('itinerary:cleared')).toEqual([
      expect.objectContaining({ itineraryId: cart.id, abandoned: false }),
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await settle();
    // nothing is deleted with a session that is no longer the owner's
    expect(db.collection('itineraries').get(cart.id).status).toBe('active');
    expect(await itinerary.resume()).toBeNull();
  });

  it('drops the cart when another account arrives, not when the same one returns', async () => {
    const { itinerary, cart, slice, events, t } = await withCart({ authenticated: true });
    t.events.emit('auth:expired', { reason: 'refresh_failed' });
    t.authenticateAs();
    expect(itinerary.current().id).toBe(cart.id);
    t.authenticateAs({ id: 'u_other', email: 'other@example.com' });
    expect(slice()).toEqual(INITIAL);
    expect(events('itinerary:cleared')).toHaveLength(1);
    // without a cart a change of session is none of this module's business
    t.auth.clearTokens();
    expect(events('itinerary:cleared')).toHaveLength(1);
  });

  it('does not apply a cart that was being made when the customer signed out', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const { itinerary, slice, events, t } = setup({
      authenticated: true,
      pricing: async (body) => {
        await gate;
        return pricedAsSent(body);
      },
    });
    const pending = fails(itinerary.create({ offerIds: ['s1:1'] }));
    await settle();
    expect(slice().status).toBe('loading');
    t.auth.clearTokens();
    expect(slice()).toEqual(INITIAL);
    release();
    expect((await pending).reason).toBe('superseded');
    expect(slice()).toEqual(INITIAL);
    expect(events('itinerary:created')).toEqual([]);
  });

  it('stops listening to the session once destroyed', async () => {
    const { itinerary, cart, t } = await withCart();
    const listeners = t.events.listenerCount('auth:logout');
    itinerary.destroy();
    expect(t.events.listenerCount('auth:logout')).toBe(listeners - 1);
    t.auth.clearTokens();
    expect(itinerary.current().id).toBe(cart.id);
  });
});

// ── a control that is activated twice ────────────────────────────────────────────────────────────

describe('itinerary — double activation', () => {
  it('buys one price lock when lock() is called twice', async () => {
    const { itinerary, cart, paths, events, db } = await withCart();
    const [first, second] = await Promise.all([
      itinerary.lock('lock_24h'),
      itinerary.lock('lock_24h'),
    ]);
    expect(second).toBe(first);
    expect(paths()).toEqual([`POST /v1/itineraries/${cart.id}/price-lock`]);
    expect(db.collection('itinerary.locks').size).toBe(1);
    expect(events('itinerary:locked')).toHaveLength(1);
    expect(events('booking:created')).toHaveLength(1);
    // another product, or a later call, is a request of its own
    const other = await itinerary.lock('lock_72h');
    expect(other.id).not.toBe(first.id);
    expect(db.collection('itinerary.locks').size).toBe(2);
  });

  it('uses up one extension when extend() is called twice', async () => {
    fakeClock();
    const { itinerary, cart, paths, db } = await withCart();
    const [first, second] = await Promise.all([itinerary.extend(), itinerary.extend()]);
    expect(second).toBe(first);
    expect(first.expiresAt).toBe('2027-06-01T10:30:00Z');
    expect(paths()).toEqual([`POST /v1/itineraries/${cart.id}/extend`]);
    expect(db.collection('itinerary.carts').get(cart.id).extensions).toBe(1);
    // a failure is shared too, and does not block the next call
    const denied = await withCart({ handlers: { scenarios: { extend: 'denied' } } });
    const outcomes = await Promise.allSettled([
      denied.itinerary.extend(),
      denied.itinerary.extend(),
    ]);
    expect(outcomes.map((o) => o.reason?.code)).toEqual([
      'EXTEND_NOT_ALLOWED',
      'EXTEND_NOT_ALLOWED',
    ]);
    expect(denied.paths()).toHaveLength(1);
    expect((await fails(denied.itinerary.extend())).code).toBe('EXTEND_NOT_ALLOWED');
    expect(denied.paths()).toHaveLength(2);
  });
});
