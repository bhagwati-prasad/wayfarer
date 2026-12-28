// Tests for src/mock/handlers/offers.js: the pricing, upselling and availability routes answer the
// Amadeus fixtures (ids echoed, bodies valid against the swagger definitions), price offers the
// fixtures do not describe as they were sent, and produce the documented error scenarios as RFC 9457
// problem documents carrying the Amadeus `errors[]`; the OTA-defined lookups by offer id answer
// `{ data }` envelopes with the shapes of src/types.js and resolve ids through the shared mock db —
// the offers registered there, the search sessions another handlers file caches there, and nothing
// that outlives a `db.reset()`. Requests go through the MSW server of test/setup.js with plain fetch
// (no SDK code in between).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/offers.js';
import { createMockDb } from '../../src/mock/db.js';
import { validateAgainst } from '../helpers/swagger.js';

const BASE = 'https://api.ota.com';
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));
const amadeus = (name) => fixture(`amadeus/${name}.json`);

const PRICING_PATH = '/v1/shopping/flight-offers/pricing';
const UPSELL_PATH = '/v1/shopping/flight-offers/upselling';
const AVAILABILITY_PATH = '/v1/shopping/availability/flight-availabilities';
const PRICING_SPEC = 'FlightOffersPrice';
const AVAILABILITY_SPEC = 'FlightAvailabilitiesSearch';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const MONEY = { amount: expect.stringMatching(/^\d+\.\d{2}$/), currency: 'INR' };
// Each validateAgainst() call compiles a large spec.
const SLOW = 60_000;

const roundtrip = amadeus('search-roundtrip');
const offerById = (id) => roundtrip.data.find((offer) => offer.id === id);

async function call(method, path, { body, headers, base = BASE } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    type: res.headers.get('content-type') || '',
    requestId: res.headers.get('x-request-id'),
    json: text ? JSON.parse(text) : undefined,
  };
}
const post = (path, body, extra) => call('POST', path, { body, ...(extra || {}) });
const get = (path, extra) => call('GET', path, extra);
const pricingBody = (...offers) => ({
  data: {
    type: 'flight-offers-pricing',
    flightOffers: offers,
    additionalInformation: { fareRules: true },
  },
});
const upsellBody = (...offers) => ({
  data: { type: 'flight-offers-upselling', flightOffers: offers },
});
const availabilityBody = (originDestinations, searchCriteria = {}) => ({
  originDestinations,
  travelers: [{ id: '1', travelerType: 'ADULT' }],
  sources: ['GDS'],
  searchCriteria,
});
const od = (id, from, to, date) => ({
  id,
  originLocationCode: from,
  destinationLocationCode: to,
  departureDateTime: { date },
});

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.type).toContain('application/problem+json');
  expect(res.json).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    title: expect.any(String),
    status,
    detail: expect.any(String),
    code,
    requestId: expect.any(String),
  });
  expect(res.requestId).toBe(res.json.requestId);
}

// Amadeus times are local wall-clock strings without an offset although the specs declare
// `format: date-time` (BACKEND-MAPPING C-1): the one schema defect every fixture shares.
function expectValid(spec, definition, payload) {
  const { errors } = validateAgainst(spec, definition, payload);
  const real = errors.filter(
    (e) => !(e.keyword === 'format' && /\/(departure|arrival)\/at$/.test(e.instancePath))
  );
  expect(real.map((e) => `${e.instancePath} ${e.message}`)).toEqual([]);
}

describe('mock/handlers/offers', () => {
  it('exports the handlers of a default backend, one per route', () => {
    expect(handlers).toHaveLength(10);
    const routes = handlers.map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(routes).size).toBe(routes.length);
    expect(routes).toEqual(
      expect.arrayContaining([
        `POST ${BASE}${PRICING_PATH}`,
        `POST ${BASE}${UPSELL_PATH}`,
        `POST ${BASE}${AVAILABILITY_PATH}`,
        `GET ${BASE}/v1/flights/offers/:id`,
        `GET ${BASE}/v1/flights/offers/:id/details`,
        `GET ${BASE}/v1/flights/offers/:id/fare-rules`,
        `GET ${BASE}/v1/flights/offers/:id/baggage`,
        `GET ${BASE}/v1/flights/offers/:id/emissions`,
        `GET ${BASE}/v1/flights/offers/:id/price-lock`,
        `GET ${BASE}/v1/flights/offers/:id/seatmaps`,
      ])
    );
  });

  describe('pricing', () => {
    it('answers pricing.json for the offer it describes', async () => {
      server.use(...createHandlers());
      const expected = amadeus('pricing');
      const res = await post(PRICING_PATH, pricingBody(expected.data.flightOffers[0]));
      expect(res.status).toBe(200);
      expect(res.json).toEqual(expected);
    });

    it('echoes the ids that were sent, in the offer and in every reference to it', async () => {
      server.use(...createHandlers());
      // Same flights and party as the fixture, but the search numbered the offer "2".
      const sent = { ...offerById('2'), id: 'A7' };
      sent.travelerPricings = sent.travelerPricings.map((tp, i) => ({
        ...tp,
        travelerId: `T${i + 1}`,
      }));
      const { json } = await post(PRICING_PATH, pricingBody(sent));
      const [priced] = json.data.flightOffers;
      expect(priced.id).toBe('A7');
      expect(priced.price.grandTotal).toBe('32017.54');
      expect(priced.fareRules.rules.length).toBeGreaterThan(0);
      expect(priced.travelerPricings.map((tp) => tp.travelerId)).toEqual(['T1', 'T2', 'T3', 'T4']);
      for (const fee of Object.values(json.included['credit-card-fees'])) {
        expect(fee.flightOfferId).toBe('A7');
      }
      expect(json.included.bags['1'].travelerIds).toEqual(['T1', 'T2', 'T3']);
      expect(json.data.bookingRequirements.travelerRequirements.map((t) => t.travelerId)).toEqual([
        'T1',
        'T2',
        'T3',
        'T4',
      ]);
      expect(json.data.bookingRequirements.threeDomainSecureRequirements[0].flightOfferIds).toEqual(
        ['A7']
      );
    });

    it(
      'prices an offer the fixture does not describe as it was sent',
      async () => {
        server.use(...createHandlers());
        const sent = offerById('1');
        const { status, json } = await post(PRICING_PATH, pricingBody(sent));
        expect(status).toBe(200);
        const [priced] = json.data.flightOffers;
        expect(priced.id).toBe('1');
        expect(priced.price).toEqual(sent.price);
        expect(priced.itineraries).toEqual(sent.itineraries);
        expect(priced.fareRules).toMatchObject({ currency: 'INR', rules: expect.any(Array) });
        const segmentIds = sent.itineraries.flatMap((it) => it.segments.map((s) => s.id));
        expect(json.included.bags['1'].segmentIds).toEqual(segmentIds);
        expect(json.included.bags['1'].travelerIds).toEqual(['1', '2', '3']);
        expect(json.included['other-services']['3'].segmentIds).toEqual([segmentIds[0]]);
        expect(Object.values(json.included['detailed-fare-rules']).map((r) => r.segmentId)).toEqual(
          segmentIds
        );
        expect(json.data.bookingRequirements.travelerRequirements).toHaveLength(4);
        expect(json.dictionaries.carriers).toEqual({ '6E': 'INDIGO' });
        expect(json.warnings).toBeUndefined();
        expectValid(PRICING_SPEC, 'FlightOfferPricingOut', json.data);
      },
      SLOW
    );

    it('asks for documents when a flight crosses a border', async () => {
      server.use(...createHandlers());
      const sent = amadeus('search-international').data[2];
      const { json } = await post(PRICING_PATH, pricingBody(sent));
      expect(json.data.bookingRequirements.travelerRequirements).toEqual([
        {
          travelerId: '1',
          genderRequired: true,
          dateOfBirthRequired: true,
          documentRequired: true,
        },
      ]);
    });

    it('prices another fare of the same flights as it was sent', async () => {
      server.use(...createHandlers());
      // The ECO FLEX upsell flies the trip of pricing.json, on another fare.
      const flex = amadeus('upsell').data[2];
      const { json } = await post(PRICING_PATH, pricingBody(flex));
      const [priced] = json.data.flightOffers;
      expect(priced.price.grandTotal).toBe(flex.price.grandTotal);
      expect(priced.travelerPricings[0].fareDetailsBySegment[0].brandedFare).toBe('ECOFLEX');
    });

    it('answers pricing-price-changed.json for an offer id ending with -changed', async () => {
      server.use(...createHandlers());
      const expected = amadeus('pricing-price-changed');
      const sent = { ...amadeus('pricing').data.flightOffers[0], id: '1-changed' };
      const { json } = await post(PRICING_PATH, pricingBody(sent));
      expect(json.data.flightOffers[0].id).toBe('1-changed');
      expect(json.data.flightOffers[0].price).toEqual(expected.data.flightOffers[0].price);
      expect(json.data.flightOffers[0].travelerPricings[0].fareDetailsBySegment[0].class).toBe('W');
      expect(json.warnings).toEqual(expected.warnings);
    });

    it('raises the price of any other offer in the changed scenario', async () => {
      server.use(...createHandlers());
      const sent = offerById('1');
      const { json } = await post(PRICING_PATH, pricingBody(sent), {
        headers: { 'X-Mock-Scenario': 'changed' },
      });
      const [priced] = json.data.flightOffers;
      // 4 travelers × 598.50
      expect(priced.price.grandTotal).toBe('38301.00');
      expect(sent.price.grandTotal).toBe('35907.00');
      expect(json.warnings).toEqual([
        expect.objectContaining({ code: 37200, title: 'PRICE DISCREPANCY' }),
      ]);
    });

    it(
      'prices several offers side by side (combined pricing)',
      async () => {
        server.use(...createHandlers());
        // As the SDK sends them: renumbered "1", "2" with unique segment ids.
        const out = { ...offerById('10'), id: '1' };
        const back = { ...offerById('13'), id: '2' };
        const { status, json } = await post(PRICING_PATH, pricingBody(out, back));
        expect(status).toBe(200);
        expect(json.data.flightOffers.map((f) => f.id)).toEqual(['1', '2']);
        expect(json.data.flightOffers.map((f) => f.price.grandTotal)).toEqual([
          out.price.grandTotal,
          back.price.grandTotal,
        ]);
        expect(
          Object.values(json.included['credit-card-fees']).map((f) => f.flightOfferId)
        ).toEqual(['1', '1', '1', '2', '2', '2']);
        expect(json.included.bags['1'].segmentIds).toEqual(['2', '11']);
        expectValid(PRICING_SPEC, 'FlightOfferPricingOut', json.data);
      },
      SLOW
    );

    it('limits included to the sub-resources named in ?include', async () => {
      server.use(...createHandlers());
      const body = pricingBody(amadeus('pricing').data.flightOffers[0]);
      const one = await post(`${PRICING_PATH}?include=bags`, body);
      expect(Object.keys(one.json.included)).toEqual(['bags']);
      const two = await post(
        `${PRICING_PATH}?forceClass=true&include=detailed-fare-rules%2Cother-services`,
        body
      );
      expect(Object.keys(two.json.included).sort()).toEqual([
        'detailed-fare-rules',
        'other-services',
      ]);
      server.use(...createHandlers({ strictInclude: true }));
      const none = await post(PRICING_PATH, body);
      expect(none.json.included).toBeUndefined();
    });

    it('answers 2668 when the offers cannot be combined', async () => {
      server.use(...createHandlers());
      const body = pricingBody({ ...offerById('10'), id: '1' }, { ...offerById('13'), id: '2' });
      const res = await post(PRICING_PATH, body, {
        headers: { 'X-Mock-Scenario': 'not-combinable' },
      });
      expectProblem(res, 400, 'VALIDATION_FAILED');
      expect(res.json.errors).toEqual(amadeus('errors/2668-parameter-combination-invalid').errors);
      expect(res.json.title).toBe('PARAMETER COMBINATION INVALID/RESTRICTED');

      // Also without a marker when the second offer leaves before the first one lands.
      const overlapping = await post(
        PRICING_PATH,
        pricingBody({ ...offerById('13'), id: '1' }, { ...offerById('10'), id: '2' })
      );
      expect(overlapping.json.errors[0].code).toBe(2668);
    });

    it('never compares the local times of two different airports', async () => {
      server.use(...createHandlers());
      // The second offer leaves another airport, at an earlier wall-clock time than the first one
      // lands: without offsets that says nothing about which comes first (C-1).
      const first = { ...offerById('13'), id: '1' };
      const second = JSON.parse(JSON.stringify({ ...offerById('10'), id: '2' }));
      expect(second.itineraries[0].segments[0].departure.iataCode).toBe('DEL');
      second.itineraries[0].segments[0].departure.iataCode = 'JAI';
      const res = await post(PRICING_PATH, pricingBody(first, second));
      expect(res.status).toBe(200);
      expect(res.json.data.flightOffers.map((f) => f.id)).toEqual(['1', '2']);
    });

    it('answers the other error scenarios through options, header or id marker', async () => {
      const offer = amadeus('pricing').data.flightOffers[0];
      server.use(...createHandlers({ scenarios: { pricing: 'invalid' } }));
      const invalid = await post(PRICING_PATH, pricingBody(offer));
      expectProblem(invalid, 400, 'VALIDATION_FAILED');
      expect(invalid.json.errors).toEqual(amadeus('errors/4926-invalid-data-received').errors);

      server.use(...createHandlers());
      const soldOut = await post(PRICING_PATH, pricingBody({ ...offer, id: '1-soldout' }));
      expectProblem(soldOut, 400, 'SOLD_OUT');
      expect(soldOut.json.reason).toBe('sold_out');
      expect(soldOut.json.errors[0].code).toBe(34651);

      const expired = await post(PRICING_PATH, pricingBody({ ...offer, id: '1-expired' }));
      expectProblem(expired, 410, 'OFFER_EXPIRED');
      expect(expired.json.offerId).toBe('1-expired');

      const failed = await post(PRICING_PATH, pricingBody(offer), {
        headers: { 'x-mock-scenario': 'error', 'x-request-id': 'req-77' },
      });
      expectProblem(failed, 500, 'INTERNAL_ERROR');
      expect(failed.json.requestId).toBe('req-77');
      expect(failed.json.errors[0].code).toBe(141);

      const empty = await post(PRICING_PATH, { data: { type: 'flight-offers-pricing' } });
      expectProblem(empty, 400, 'VALIDATION_FAILED');
      expect(empty.json.errors[0]).toMatchObject({
        code: 32171,
        source: { pointer: '/data/flightOffers' },
      });

      const tooMany = await post(PRICING_PATH, pricingBody(...Array(7).fill(offer)));
      expect(tooMany.json.errors[0].code).toBe(4926);
    });
  });

  describe('upselling', () => {
    it('answers upsell.json for the offer it describes, tied to the id that was sent', async () => {
      server.use(...createHandlers());
      const expected = amadeus('upsell');
      const res = await post(UPSELL_PATH, upsellBody(offerById('2')));
      expect(res.status).toBe(200);
      expect(res.json.data).toEqual(expected.data);
      expect(res.json.dictionaries).toEqual(expected.dictionaries);
      expect(res.json.meta).toEqual({
        count: 3,
        oneWayUpselledCombinations: [
          { flightOfferId: '2', upselledFlightOfferIds: ['1', '2', '3'] },
        ],
      });
      const same = await post(UPSELL_PATH, upsellBody(expected.data[0]));
      expect(same.json).toEqual(expected);
    });

    it('answers 400 / 39397 for an offer without branded fares', async () => {
      server.use(...createHandlers());
      const errors = amadeus('errors/39397-no-upsell-offers').errors;
      const marked = await post(UPSELL_PATH, upsellBody({ ...offerById('2'), id: '2-noupsell' }));
      expectProblem(marked, 400, 'NOT_FOUND');
      expect(marked.json.errors).toEqual(errors);
      const unbranded = await post(UPSELL_PATH, upsellBody(offerById('1')));
      expect(unbranded.json.errors).toEqual(errors);
      server.use(...createHandlers({ scenarios: { upsell: 'none' } }));
      const forced = await post(UPSELL_PATH, upsellBody(offerById('2')));
      expect(forced.json.errors[0].code).toBe(39397);
    });

    it('answers the other failures', async () => {
      server.use(...createHandlers({ scenarios: { upsell: 'error' } }));
      expectProblem(await post(UPSELL_PATH, upsellBody(offerById('2'))), 500, 'INTERNAL_ERROR');
      expectProblem(await post(UPSELL_PATH, { data: {} }), 400, 'VALIDATION_FAILED');
    });
  });

  describe('availability', () => {
    it('answers availability.json for the origin-destination it describes', async () => {
      server.use(...createHandlers());
      const res = await post(
        AVAILABILITY_PATH,
        availabilityBody([od('1', 'DEL', 'BOM', '2027-11-20')])
      );
      expect(res.status).toBe(200);
      expect(res.json).toEqual(amadeus('availability'));
    });

    it('honours the carrier filter', async () => {
      server.use(...createHandlers());
      const { json } = await post(
        AVAILABILITY_PATH,
        availabilityBody([od('1', 'DEL', 'BOM', '2027-11-20')], {
          flightFilters: { carrierRestrictions: { includedCarrierCodes: ['AI'] } },
        })
      );
      expect(json.meta.count).toBe(2);
      expect(json.data.map((a) => a.id)).toEqual(['1', '2']);
      expect(json.data.map((a) => a.segments.map((s) => `${s.carrierCode}${s.number}`))).toEqual([
        ['AI865'],
        ['AI441', 'AI9811'],
      ]);
      expect(json.data.flatMap((a) => a.segments.map((s) => s.id))).toEqual(['1', '2', '3']);
      expect(json.dictionaries).toEqual(amadeus('availability').dictionaries);
    });

    it(
      'synthesises availabilities for the other routes of the search fixtures',
      async () => {
        server.use(...createHandlers());
        const { json } = await post(
          AVAILABILITY_PATH,
          availabilityBody([
            od('1', 'DEL', 'BOM', '2027-11-20'),
            od('2', 'BOM', 'DEL', '2027-11-27'),
          ])
        );
        const back = json.data.filter((a) => a.originDestinationId === '2');
        expect(json.data.filter((a) => a.originDestinationId === '1')).toHaveLength(5);
        expect(back.length).toBeGreaterThan(3);
        const ai864 = back.find((a) => a.segments[0].number === '864');
        expect(ai864).toMatchObject({ type: 'flight-availability', source: 'GDS' });
        expect(ai864.segments[0].availabilityClasses).toContainEqual({
          numberOfBookableSeats: 4,
          class: 'U',
        });
        expect(json.data.map((a) => a.id)).toEqual(json.data.map((_, i) => String(i + 1)));
        const segmentIds = json.data.flatMap((a) => a.segments.map((s) => s.id));
        expect(new Set(segmentIds).size).toBe(segmentIds.length);
        expect(json.meta.count).toBe(json.data.length);
        for (const entry of back) expectValid(AVAILABILITY_SPEC, 'FlightAvailability', entry);
      },
      SLOW
    );

    it('answers an empty list for an unknown route and the scenarios closed / empty', async () => {
      server.use(...createHandlers());
      const unknown = await post(
        AVAILABILITY_PATH,
        availabilityBody([od('1', 'DEL', 'GOI', '2027-11-20')])
      );
      expect(unknown.json).toEqual({ meta: { count: 0 }, data: [], dictionaries: {} });

      const closed = await post(
        AVAILABILITY_PATH,
        availabilityBody([od('1', 'DEL', 'BOM', '2027-11-20')]),
        { headers: { 'X-Mock-Scenario': 'closed' } }
      );
      for (const segment of closed.json.data.flatMap((a) => a.segments)) {
        expect(segment.closedStatus).toBe('NOT_AVAILABLE');
        expect(segment.availabilityClasses).toBeUndefined();
      }

      server.use(...createHandlers({ scenarios: { availability: 'empty' } }));
      const empty = await post(
        AVAILABILITY_PATH,
        availabilityBody([od('1', 'DEL', 'BOM', '2027-11-20')])
      );
      expect(empty.json.data).toEqual([]);
    });

    it('answers the failures', async () => {
      server.use(...createHandlers());
      const missing = await post(AVAILABILITY_PATH, { travelers: [] });
      expectProblem(missing, 400, 'VALIDATION_FAILED');
      expect(missing.json.errors[0].source).toEqual({ pointer: '/originDestinations' });
      const failed = await post(
        AVAILABILITY_PATH,
        availabilityBody([od('1', 'DEL', 'BOM', '2027-11-20')]),
        { headers: { 'X-Mock-Scenario': 'error' } }
      );
      expectProblem(failed, 500, 'INTERNAL_ERROR');
    });
  });

  describe('lookups by offer id', () => {
    const NOW = Date.parse('2027-06-01T10:00:00Z');
    const path = (id, suffix = '') => `/v1/flights/offers/${encodeURIComponent(id)}${suffix}`;

    it('answers the raw flight offer an id stands for, wrapped as the facade does', async () => {
      server.use(...createHandlers({ now: () => NOW, sessionTtlMs: 60_000 }));
      const res = await get(path('s1:2'));
      expect(res.status).toBe(200);
      expect(res.json.data).toEqual(offerById('2'));
      expect(res.json.meta).toEqual({
        sessionId: 's1',
        expiresAt: '2027-06-01T10:01:00Z',
        count: 1,
      });
      expect(res.json.meta.expiresAt).toMatch(ISO);
      expect(res.json.dictionaries.carriers).toEqual({ AI: 'AIR INDIA' });
      expect(res.json.dictionaries.locations).toHaveProperty('DEL');
    });

    it('answers every part of a combined id', async () => {
      server.use(...createHandlers());
      const res = await get(path('s1:10+13'));
      expect(res.json.data.map((f) => f.id)).toEqual(['10', '13']);
      expect(res.json.meta).toMatchObject({ sessionId: 's1', count: 2 });
    });

    it('answers 404 for an unknown id and 410 for an expired one, on every sub-route', async () => {
      server.use(...createHandlers());
      for (const suffix of [
        '',
        '/details',
        '/fare-rules',
        '/baggage',
        '/emissions',
        '/price-lock',
        '/seatmaps',
      ]) {
        const missing = await get(path('s1:999', suffix));
        expectProblem(missing, 404, 'NOT_FOUND');
        expect(missing.json.offerId).toBe('s1:999');
        expectProblem(await get(path('s1:2-missing', suffix)), 404, 'NOT_FOUND');
        expectProblem(await get(path('s1:2-expired', suffix)), 410, 'OFFER_EXPIRED');
      }
      server.use(...createHandlers({ scenarios: { lookup: 'expired' } }));
      expectProblem(await get(path('s1:2')), 410, 'OFFER_EXPIRED');
    });

    it('resolves the offers registered through options.offers', async () => {
      const custom = { ...offerById('5'), id: '77' };
      server.use(...createHandlers({ offers: { 's9:77': custom } }));
      const res = await get(path('s9:77'));
      expect(res.json.data).toEqual(custom);
      expect(res.json.meta.sessionId).toBe('s9');
    });

    it('shares the offers it knows through options.db', async () => {
      const db = createMockDb();
      const custom = { ...offerById('7'), id: 'Z1' };
      // One handlers file registers an offer, another backend on the same db serves it.
      createHandlers({ db, offers: { 'sess-a:Z1': custom } });
      server.use(...createHandlers({ db }));
      expect((await get(path('sess-a:Z1'))).json.data).toEqual(custom);
      // What another file writes into the collection later is visible too…
      db.collection('offers.flightOffers').set('sess-b:Z2', { ...custom, id: 'Z2' });
      expect((await get(path('sess-b:Z2'))).json.data.id).toBe('Z2');
      // …and a backend with its own db does not see any of it.
      server.use(...createHandlers());
      expectProblem(await get(path('sess-a:Z1')), 404, 'NOT_FOUND');
    });

    it('keeps its state in the db: a reset starts over and seeds options.offers again', async () => {
      const db = createMockDb();
      const custom = { ...offerById('7'), id: 'Z1' };
      server.use(...createHandlers({ db, offers: { 'sess-a:Z1': custom } }));
      db.collection('offers.flightOffers').set('sess-b:Z2', { ...custom, id: 'Z2' });
      expect((await get(path('sess-b:Z2'))).status).toBe(200);

      db.reset();
      // What was registered is gone with the db; what the backend was configured with is back.
      expectProblem(await get(path('sess-b:Z2')), 404, 'NOT_FOUND');
      expect((await get(path('sess-a:Z1'))).json.data).toEqual(custom);
      // The collection of the db after the reset is the one that is read.
      db.collection('offers.flightOffers').set('sess-c:Z3', { ...custom, id: 'Z3' });
      expect((await get(path('sess-c:Z3'))).json.data.id).toBe('Z3');
      // A seeded offer is not put back once it is there: a change made to it stays.
      db.collection('offers.flightOffers').set('sess-a:Z1', { ...custom, source: 'NDC' });
      expect((await get(path('sess-a:Z1'))).json.data.source).toBe('NDC');
    });

    it('resolves the offers of a search session cached in the shared db', async () => {
      // As the search handlers keep them (`search.sessions`, read only here).
      const db = createMockDb({ now: () => NOW });
      const international = amadeus('search-international');
      const session = {
        id: 'srch_9',
        expiresAt: NOW + 90_000,
        envelope: { data: international.data, meta: {}, dictionaries: international.dictionaries },
      };
      db.collection('search.sessions').set('srch_9', session);
      server.use(...createHandlers({ db }));

      const wire = international.data[international.data.length - 1];
      expect(wire).not.toEqual(offerById(wire.id));
      const res = await get(path(`srch_9:${wire.id}`));
      expect(res.json.data).toEqual(wire);
      // The offer lives as long as the cached search does.
      expect(res.json.meta).toEqual({
        sessionId: 'srch_9',
        expiresAt: '2027-06-01T10:01:30Z',
        count: 1,
      });
      const maps = (await get(path(`srch_9:${wire.id}`, '/seatmaps'))).json.data;
      const segments = wire.itineraries.flatMap((it) => it.segments);
      expect(maps.map((m) => m.segmentId)).toEqual(
        segments.map((segment) => `srch_9:${wire.id}:${segment.id}`)
      );
      // A wire id the session never returned is not looked for elsewhere.
      expect(offerById('2')).toBeDefined();
      expect(international.data.some((f) => f.id === '999')).toBe(false);
      expectProblem(await get(path('srch_9:999')), 404, 'NOT_FOUND');
      // A session this db does not know still answers from the round-trip fixture.
      expect((await get(path('s1:2'))).json.data).toEqual(offerById('2'));

      session.expiresAt = NOW - 1;
      for (const suffix of ['', '/details', '/seatmaps', '/baggage']) {
        expectProblem(await get(path(`srch_9:${wire.id}`, suffix)), 410, 'OFFER_EXPIRED');
      }
      // The search handlers own that collection: it is never written here.
      expect([...db.collection('search.sessions').keys()]).toEqual(['srch_9']);
      expect(db.collection('search.sessions').get('srch_9')).toBe(session);
    });

    it('resolves a combination of fan-out slices, each under the session of its slice', async () => {
      const db = createMockDb({ now: () => NOW });
      const out = amadeus('search-oneway-out');
      const back = amadeus('search-oneway-in');
      db.collection('search.sessions').set('srch_1', {
        id: 'srch_1',
        expiresAt: NOW + 120_000,
        envelope: { data: out.data, meta: {}, dictionaries: out.dictionaries },
      });
      db.collection('search.sessions').set('srch_2', {
        id: 'srch_2',
        expiresAt: NOW + 60_000,
        envelope: { data: back.data, meta: {}, dictionaries: back.dictionaries },
      });
      server.use(...createHandlers({ db }));
      // One slice alone, then the combination the SDK names after both (C-8).
      expect((await get(path('srch_2:2'))).json.data).toEqual(back.data[1]);
      const res = await get(path('srch_0:srch_1:2+srch_2:2'));
      expect(res.json.data).toEqual([out.data[1], back.data[1]]);
      // The earliest of the two sessions bounds the combination.
      expect(res.json.meta).toEqual({
        sessionId: 'srch_0',
        expiresAt: '2027-06-01T10:01:00Z',
        count: 2,
      });
      const maps = (await get(path('srch_0:srch_1:2+srch_2:2', '/seatmaps'))).json.data;
      expect(maps.map((m) => m.segmentId)).toEqual([
        `srch_1:2:${out.data[1].itineraries[0].segments[0].id}`,
        `srch_2:2:${back.data[1].itineraries[0].segments[0].id}`,
      ]);
    });

    it('resolves an upsold id against the upsell fixture', async () => {
      server.use(...createHandlers());
      const flex = amadeus('upsell').data[2];
      // "3" under the upsell scope is the ECO FLEX fare, not offer 3 of the search.
      expect(flex).not.toEqual(offerById('3'));
      expect((await get(path('s1:u2:3'))).json.data).toEqual(flex);
      const details = (await get(path('s1:u2:3', '/details'))).json.data;
      expect(Object.keys(details.amenitiesBySegment)).toEqual(
        flex.itineraries.flatMap((it) => it.segments.map((segment) => `s1:u2:3:${segment.id}`))
      );
      expectProblem(await get(path('s1:u2:9')), 404, 'NOT_FOUND');
    });

    it('describes an offer: details and fare rules', async () => {
      server.use(...createHandlers());
      const details = (await get(path('s1:3', '/details'))).json.data;
      expect(details.id).toBe('s1:3');
      expect(Object.keys(details.amenitiesBySegment)).toEqual(['s1:3:3', 's1:3:4', 's1:3:11']);
      for (const amenity of details.amenitiesBySegment['s1:3:3']) {
        expect(amenity).toEqual(expect.objectContaining({ type: expect.any(String) }));
      }
      expect(details.warnings).toEqual([]);
      expect(details.fareRules.summary).toMatchObject({ refundable: 'partial', changeable: true });

      const summary = (await get(path('s1:3', '/fare-rules'))).json.data;
      expect(summary.summary.changePenalty).toEqual(MONEY);
      expect(summary.penalties.map((p) => p.type)).toEqual(['change', 'cancel', 'no_show']);
      for (const penalty of summary.penalties) expect(penalty.amount).toEqual(MONEY);
      expect(summary.raw).toEqual([]);
      const full = (await get(path('s1:3', '/fare-rules?full=true'))).json.data;
      expect(full.raw.length).toBeGreaterThan(0);
      for (const text of full.raw) {
        expect(text).toEqual({ title: expect.any(String), text: expect.any(String) });
      }
    });

    it('answers bag prices, emissions and price-lock options', async () => {
      server.use(...createHandlers());
      const bags = (await get(path('s1:2', '/baggage'))).json.data;
      expect(bags).toEqual(fixture('offers/baggage.json'));
      for (const service of bags) {
        expect(service).toMatchObject({
          id: expect.any(String),
          type: expect.stringMatching(/^(baggage|cabin_baggage)$/),
          label: expect.any(String),
          price: MONEY,
          scope: 'per_passenger_slice',
        });
      }

      // 95 kg + 95 kg, read from the segments of the offer.
      expect((await get(path('s1:2', '/emissions'))).json.data).toEqual({
        kg: 190,
        vsTypicalPct: -8,
      });

      const locks = (await get(path('s1:2', '/price-lock'))).json.data;
      expect(locks).toHaveLength(2);
      for (const option of locks) {
        expect(option).toEqual({
          id: expect.any(String),
          durationHours: expect.any(Number),
          fee: MONEY,
          capAmount: MONEY,
          terms: expect.any(String),
        });
      }
      // A fare that must be ticketed at once cannot be frozen.
      server.use(
        ...createHandlers({
          offers: { 's1:2': { ...offerById('2'), instantTicketingRequired: true } },
        })
      );
      expect((await get(path('s1:2', '/price-lock'))).json.data).toEqual([]);
    });

    it('answers one seat map per segment', async () => {
      server.use(...createHandlers());
      const maps = (await get(path('s1:2', '/seatmaps'))).json.data;
      expect(maps.map((m) => m.segmentId)).toEqual(['s1:2:2', 's1:2:11']);
      for (const map of maps) {
        expect(map.aircraft).toEqual({ code: '321', name: 'AIRBUS A321' });
        expect(map.legend.length).toBeGreaterThan(0);
        for (const cabin of map.cabins) {
          expect(cabin).toMatchObject({ cabin: 'economy', columns: expect.any(Array) });
          for (const row of cabin.rows) {
            expect(row.number).toEqual(expect.any(Number));
            for (const seat of row.seats) {
              expect(seat).toMatchObject({
                number: expect.stringMatching(/^\d+[A-F]$/),
                available: expect.any(Boolean),
                characteristics: expect.any(Array),
              });
              if (seat.price) expect(seat.price).toEqual(MONEY);
            }
          }
        }
      }
      const combined = (await get(path('s1:10+13', '/seatmaps'))).json.data;
      expect(combined.map((m) => m.segmentId)).toEqual(['s1:10:2', 's1:13:11']);
    });
  });

  describe('options', () => {
    it('listens on another origin and on overridden paths', async () => {
      server.use(
        ...createHandlers({
          baseUrl: 'https://sandbox.ota.test/',
          endpoints: {
            'offers.combine': '/v1/flights/offers/combine',
            'offers.emissions': '/v2/offers/{id}/co2',
          },
        })
      );
      const base = 'https://sandbox.ota.test';
      const offer = amadeus('pricing').data.flightOffers[0];
      expect((await post(PRICING_PATH, pricingBody(offer), { base })).status).toBe(200);
      const combined = await post('/v1/flights/offers/combine', pricingBody(offer), { base });
      expect(combined.json.data.flightOffers[0].id).toBe('1');
      expect((await get('/v2/offers/s1%3A2/co2', { base })).json.data.kg).toBe(190);
    });

    it('answers 401 without credentials when requireAuth is set', async () => {
      server.use(...createHandlers({ requireAuth: true }));
      const anonymous = await get('/v1/flights/offers/s1%3A2');
      expectProblem(anonymous, 401, 'UNAUTHENTICATED');
      expect(anonymous.json.reason).toBe('unauthenticated');
      const signedIn = await get('/v1/flights/offers/s1%3A2', {
        headers: { authorization: 'Bearer acc_test' },
      });
      expect(signedIn.status).toBe(200);
    });

    it('delays every answer by delayMs', async () => {
      server.use(...createHandlers({ delayMs: 40 }));
      const started = Date.now();
      await get('/v1/flights/offers/s1%3A2/emissions');
      expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    });
  });
});
