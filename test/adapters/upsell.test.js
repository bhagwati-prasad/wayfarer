import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  toUpsellRequest,
  fromUpsell,
  fromAmenityFeatures,
  isNoUpsell,
} from '../../src/adapters/amadeus/upsell.js';
import * as upsellModule from '../../src/adapters/amadeus/upsell.js';
import { fromSearchResponse } from '../../src/adapters/amadeus/search.js';
import { fromIssueArray } from '../../src/adapters/amadeus/common.js';
import { NotFoundError, ValidationError } from '../../src/errors/index.js';
import { expectValid } from '../helpers/swagger.js';

const UPSELL = 'BrandedFaresUpsell';
// Each validateAgainst() compiles the (large) spec; give the schema checks room.
const SLOW = { timeout: 60_000 };

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, '../../src/mock/fixtures/amadeus');
const load = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const upsellFx = load('upsell.json');
const roundtripFx = load('search-roundtrip.json');
const onewayOutFx = load('search-oneway-out.json');
const onewayInFx = load('search-oneway-in.json');
const noUpsellFx = load('errors/39397-no-upsell-offers.json');
const invalidFormatFx = load('errors/477-invalid-format.json');
const sellFailureFx = load('errors/34651-segment-sell-failure.json');

/** The offer the upsell fixture was made from: AI865 DEL‑BOM / AI864 BOM‑DEL, ECO VALUE, 32017.54. */
const BASE = roundtripFx.data.find((o) => o.id === '2');
/** Its one‑way halves in the same response (unique offer and segment ids). */
const OUT_10 = roundtripFx.data.find((o) => o.id === '10');
const IN_13 = roundtripFx.data.find((o) => o.id === '13');
/** The same flights from two fan‑out searches: offer id `'2'` and segment id `'2'` on both. */
const FANOUT_OUT = onewayOutFx.data.find((o) => o.id === '2');
const FANOUT_IN = onewayInFx.data.find((o) => o.id === '2');

const CTX = { sessionId: 's1' };
const snapshot = (v) => JSON.stringify(v);
const copy = (v) => JSON.parse(JSON.stringify(v));

/**
 * Amadeus `departure.at` / `arrival.at` are local wall‑clock strings although the schema says
 * `format: date-time` (C‑1); ajv‑formats enforces RFC 3339, so structural checks run on a copy with the
 * timestamps pinned to `Z`. Nothing else is touched.
 */
function rfc(offer) {
  const at = (v) => (typeof v === 'string' && /T\d{2}:\d{2}:\d{2}$/.test(v) ? `${v}Z` : v);
  const out = {
    ...offer,
    itineraries: offer.itineraries.map((it) => ({
      ...it,
      segments: it.segments.map((s) => ({
        ...s,
        departure: { ...s.departure, at: at(s.departure.at) },
        arrival: { ...s.arrival, at: at(s.arrival.at) },
      })),
    })),
  };
  if (out.lastTicketingDateTime) out.lastTicketingDateTime = at(out.lastTicketingDateTime);
  return out;
}

const withRfcOffers = (data) => ({ ...data, flightOffers: data.flightOffers.map(rfc) });

/**
 * One slice of an upsold round‑trip offer as its own one‑way `FlightOffer` (per‑slice upsells): the
 * itinerary, the matching fare details, a new id and price.
 */
function sliceOf(fo, itineraryIndex, id, grandTotal) {
  const out = copy(fo);
  out.id = id;
  out.oneWay = true;
  out.itineraries = [out.itineraries[itineraryIndex]];
  const segmentIds = out.itineraries[0].segments.map((s) => s.id);
  for (const tp of out.travelerPricings) {
    tp.fareDetailsBySegment = tp.fareDetailsBySegment.filter((d) =>
      segmentIds.includes(d.segmentId)
    );
  }
  out.price = { ...out.price, total: grandTotal, grandTotal };
  return out;
}

/** Per‑slice upsell answer for the bases `OUT_10` (ids 1‑3) and `IN_13` (ids 4‑6). */
function perSliceEnvelope(flightOfferIds = ['10', '13']) {
  const [eco, classic, flex] = upsellFx.data;
  return {
    meta: {
      count: 6,
      oneWayUpselledCombinations: [
        { flightOfferId: flightOfferIds[0], upselledFlightOfferIds: ['1', '2', '3'] },
        { flightOfferId: flightOfferIds[1], upselledFlightOfferIds: ['4', '5', '6'] },
      ],
    },
    data: [
      sliceOf(eco, 0, '1', '15587.85'),
      sliceOf(classic, 0, '2', '19000.00'),
      sliceOf(flex, 0, '3', '24000.00'),
      sliceOf(eco, 1, '4', '16429.69'),
      sliceOf(classic, 1, '5', '20000.00'),
      sliceOf(flex, 1, '6', '26000.00'),
    ],
    dictionaries: upsellFx.dictionaries,
  };
}

/** `toUpsellRequest`, with the body's `data` checked against the swagger `FlightOfferUpsellIn`. */
function upsellRequest(rawOffers, options) {
  const body = toUpsellRequest(rawOffers, options);
  expectValid(UPSELL, 'FlightOfferUpsellIn', withRfcOffers(body.data));
  return body;
}

// ── exports ─────────────────────────────────────────────────────────────────────────────────────

describe('adapters/amadeus/upsell exports', () => {
  it('exports exactly the BACKEND-MAPPING §6 row', () => {
    expect(Object.keys(upsellModule).sort()).toEqual([
      'fromAmenityFeatures',
      'fromUpsell',
      'isNoUpsell',
      'toUpsellRequest',
    ]);
  });
});

// ── toUpsellRequest ─────────────────────────────────────────────────────────────────────────────

describe('toUpsellRequest', SLOW, () => {
  it('wraps the whole raw FlightOffer in a flight-offers-upselling body that matches the schema', () => {
    const before = snapshot(BASE);
    const body = upsellRequest([BASE]);

    expect(Object.keys(body)).toEqual(['data']);
    expect(Object.keys(body.data)).toEqual(['type', 'flightOffers']);
    expect(body.data.type).toBe('flight-offers-upselling');
    expect(body.data.flightOffers).toHaveLength(1);
    expect(body.data.flightOffers[0]).toEqual(BASE);
    expect(body.data.flightOffers[0]).not.toBe(BASE);
    expect(body.data.flightOffers[0].id).toBe('2');
    expect(body.data.flightOffers[0].itineraries[0].segments[0].id).toBe('2');
    expect(body.data.flightOffers[0].itineraries[1].segments[0].id).toBe('11');
    expect(snapshot(BASE)).toBe(before);
  });

  it('accepts a single offer in place of an array and reads Offer.raw of SDK offers', () => {
    const session = fromSearchResponse(roundtripFx, CTX);
    const offer = session.offers.find((o) => o.id === 's1:2');

    expect(upsellRequest(BASE)).toEqual(upsellRequest([BASE]));
    expect(upsellRequest(offer)).toEqual(upsellRequest([BASE]));
    expect(upsellRequest([offer]).data.flightOffers[0]).not.toBe(offer.raw);
  });

  it('adds payments with the wire brand, an integer BIN and the offer ids of the body', () => {
    const session = fromSearchResponse(roundtripFx, CTX);
    const offer = session.offers.find((o) => o.id === 's1:2');
    const body = upsellRequest([offer], {
      payments: [
        { brand: 'visa', bin: '411111' },
        { brand: 'amex', binNumber: 371449635398431, flightOfferIds: ['s1:2'] },
        { brand: 'MASTERCARD_DEBIT', bin: '5555 55', flightOfferIds: [2] },
        { brand: 'diners club', bin: '12' },
        { flightOfferIds: ['2'] },
        null,
      ],
    });

    expect(body.data.payments).toEqual([
      { brand: 'VISA', binNumber: 411111, flightOfferIds: ['2'] },
      { brand: 'AMERICAN_EXPRESS', binNumber: 371449, flightOfferIds: ['2'] },
      { brand: 'MASTERCARD_DEBIT', binNumber: 555555, flightOfferIds: ['2'] },
      { brand: 'DINERS', flightOfferIds: ['2'] },
    ]);
    for (const payment of body.data.payments) expectValid(UPSELL, 'Payment', payment);
  });

  it('sends no payments member for an empty or unusable list and caps the list at six', () => {
    expect(upsellRequest([BASE], { payments: [] }).data).not.toHaveProperty('payments');
    expect(upsellRequest([BASE], { payments: [{}, { bin: 'x' }] }).data).not.toHaveProperty(
      'payments'
    );
    expect(upsellRequest([BASE], { payments: 'visa' }).data).not.toHaveProperty('payments');

    const many = Array.from({ length: 8 }, () => ({ brand: 'visa' }));
    expect(upsellRequest([BASE], { payments: many }).data.payments).toHaveLength(6);
  });

  it('keeps the ids of per-slice offers that are already unique across the body', () => {
    const body = upsellRequest([OUT_10, IN_13], {
      payments: [{ brand: 'visa' }, { brand: 'mc', flightOfferIds: ['s1:13'] }],
    });

    expect(body.data.flightOffers.map((o) => o.id)).toEqual(['10', '13']);
    expect(body.data.flightOffers[0]).toEqual(OUT_10);
    expect(body.data.flightOffers[1]).toEqual(IN_13);
    expect(body.data.payments).toEqual([
      { brand: 'VISA', flightOfferIds: ['10', '13'] },
      { brand: 'MASTERCARD', flightOfferIds: ['13'] },
    ]);
  });

  it('renumbers offers and segments when fan-out ids collide (C-3) and translates payment ids', () => {
    const before = snapshot([FANOUT_OUT, FANOUT_IN]);
    const out = fromSearchResponse(onewayOutFx, { sessionId: 's1-0' }).offers.find(
      (o) => o.id === 's1-0:2'
    );
    const inbound = fromSearchResponse(onewayInFx, { sessionId: 's1-1' }).offers.find(
      (o) => o.id === 's1-1:2'
    );
    const body = upsellRequest([out, inbound], {
      payments: [{ brand: 'visa', flightOfferIds: ['s1-1:2'] }],
    });
    const [first, second] = body.data.flightOffers;

    expect([first.id, second.id]).toEqual(['1', '2']);
    expect(first.itineraries[0].segments[0].id).toBe('1');
    expect(second.itineraries[0].segments[0].id).toBe('2');
    expect(first.itineraries[0].segments[0].number).toBe('865');
    expect(second.itineraries[0].segments[0].number).toBe('864');
    for (const tp of first.travelerPricings) {
      expect(tp.fareDetailsBySegment.map((d) => d.segmentId)).toEqual(['1']);
    }
    for (const tp of second.travelerPricings) {
      expect(tp.fareDetailsBySegment.map((d) => d.segmentId)).toEqual(['2']);
    }
    expect(body.data.payments).toEqual([{ brand: 'VISA', flightOfferIds: ['2'] }]);
    expect(snapshot([FANOUT_OUT, FANOUT_IN])).toBe(before);
  });

  it('expands a combined split-mode offer (raw = one FlightOffer per slice)', () => {
    const combined = { id: 's1:10+13', slices: [], raw: [OUT_10, IN_13] };
    const body = upsellRequest(combined);

    expect(body.data.flightOffers.map((o) => o.id)).toEqual(['10', '13']);
    expect(body.data.flightOffers[1]).toEqual(IN_13);
  });

  it('rejects an empty request and more than six offers with a ValidationError', () => {
    for (const input of [undefined, null, [], [null, 'x', 7], [{ id: '1' }], {}]) {
      let error;
      try {
        toUpsellRequest(input);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues).toEqual([
        { path: 'offers', code: 'empty', message: 'no flight offer to upsell' },
      ]);
    }

    const seven = Array.from({ length: 7 }, () => BASE);
    let error;
    try {
      toUpsellRequest(seven);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0]).toMatchObject({
      path: 'offers',
      code: 'too_many',
      params: { max: 6, actual: 7 },
    });
    expect(upsellRequest(Array.from({ length: 6 }, () => BASE)).data.flightOffers).toHaveLength(6);
  });
});

// ── fromAmenityFeatures ─────────────────────────────────────────────────────────────────────────

describe('fromAmenityFeatures', () => {
  const amenitiesOf = (fo) => fo.travelerPricings[0].fareDetailsBySegment[0].amenities;

  it('maps the ECO VALUE amenities of the fixture to included / fee features', () => {
    expect(fromAmenityFeatures(amenitiesOf(upsellFx.data[0]))).toEqual([
      {
        code: '0GO',
        label: 'CHECKED BAG 15KG',
        included: true,
        detail: 'BAGGAGE',
        type: 'baggage',
      },
      { code: '0B3', label: 'MEAL', included: true, detail: 'MEAL', type: 'meal' },
      {
        code: '050',
        label: 'STANDARD SEAT SELECTION',
        included: 'fee',
        detail: 'PRE_RESERVED_SEAT',
        type: 'pre_reserved_seat',
      },
      {
        code: '059',
        label: 'CHANGE FEE APPLIES',
        included: 'fee',
        detail: 'BRANDED_FARES',
        type: 'fare_feature',
      },
      {
        code: '05Y',
        label: 'CANCELLATION FEE APPLIES',
        included: 'fee',
        detail: 'BRANDED_FARES',
        type: 'fare_feature',
      },
      {
        code: '05Z',
        label: 'MILEAGE ACCRUAL 50 PCT',
        included: true,
        detail: 'FREQUENT_FLYER',
        type: 'miles',
      },
    ]);
  });

  it('maps the ECO FLEX amenities: everything included, upgrades for a fee', () => {
    const features = fromAmenityFeatures(amenitiesOf(upsellFx.data[2]));

    expect(features.map((f) => [f.code, f.included])).toEqual([
      ['0GO', true],
      ['0B3', true],
      ['051', true],
      ['059', true],
      ['05Y', true],
      ['05Z', true],
      ['058', 'fee'],
    ]);
    expect(features.find((f) => f.code === '059').label).toBe('FREE DATE CHANGE');
    expect(features.find((f) => f.code === '058')).toEqual({
      code: '058',
      label: 'UPGRADE ELIGIBILITY',
      included: 'fee',
      detail: 'UPGRADES',
      type: 'upgrades',
    });
  });

  it('unions segments by code: first description wins, chargeable anywhere means fee', () => {
    const features = fromAmenityFeatures([
      { code: '050', description: 'SEAT', isChargeable: false, amenityType: 'PRE_RESERVED_SEAT' },
      { code: '0B3', description: 'MEAL', isChargeable: false, amenityType: 'MEAL' },
      {
        code: '050',
        description: 'SEAT (RETURN)',
        isChargeable: true,
        amenityType: 'PRE_RESERVED_SEAT',
      },
      { code: '0B3', description: 'MEAL', isChargeable: false, amenityType: 'MEAL' },
    ]);

    expect(features).toEqual([
      {
        code: '050',
        label: 'SEAT',
        included: 'fee',
        detail: 'PRE_RESERVED_SEAT',
        type: 'pre_reserved_seat',
      },
      { code: '0B3', label: 'MEAL', included: true, detail: 'MEAL', type: 'meal' },
    ]);
  });

  it('degrades gracefully on partial entries and non-array input', () => {
    expect(
      fromAmenityFeatures([
        { description: 'LOUNGE ACCESS', amenityType: 'LOUNGE' },
        { code: 'X1' },
        { isChargeable: true },
        null,
        'x',
      ])
    ).toEqual([
      {
        code: 'LOUNGE:LOUNGE ACCESS',
        label: 'LOUNGE ACCESS',
        included: true,
        detail: 'LOUNGE',
        type: 'lounge',
      },
      { code: 'X1', label: 'X1', included: true },
    ]);
    expect(fromAmenityFeatures(undefined)).toEqual([]);
    expect(fromAmenityFeatures(null)).toEqual([]);
    expect(fromAmenityFeatures('WIFI')).toEqual([]);
  });

  it('does not mutate its input', () => {
    const amenities = amenitiesOf(upsellFx.data[1]);
    const before = snapshot(amenities);
    fromAmenityFeatures(amenities);
    expect(snapshot(amenities)).toBe(before);
  });
});

// ── fromUpsell ──────────────────────────────────────────────────────────────────────────────────

describe('fromUpsell on the upsell fixture', () => {
  const result = fromUpsell(upsellFx, { baseOffers: [BASE], ctx: CTX });

  it('builds one fare family per upsold offer: code, name, tier, delta, current flag', () => {
    expect(result.families).toHaveLength(3);
    expect(
      result.families.map((f) => ({
        code: f.code,
        name: f.name,
        tier: f.tier,
        offerId: f.offerId,
        priceDelta: f.priceDelta,
        isCurrent: f.isCurrent,
      }))
    ).toEqual([
      {
        code: 'ECOVALUE',
        name: 'ECO VALUE',
        tier: 1,
        offerId: 's1:u2:1',
        priceDelta: { amount: '0.00', currency: 'INR' },
        isCurrent: true,
      },
      {
        code: 'ECOCLASSIC',
        name: 'ECO CLASSIC',
        tier: 2,
        offerId: 's1:u2:2',
        priceDelta: { amount: '7182.00', currency: 'INR' },
        isCurrent: false,
      },
      {
        code: 'ECOFLEX',
        name: 'ECO FLEX',
        tier: 3,
        offerId: 's1:u2:3',
        priceDelta: { amount: '16758.00', currency: 'INR' },
        isCurrent: false,
      },
    ]);
    // A combined round-trip base is not a slice offer.
    for (const family of result.families) expect(family).not.toHaveProperty('sliceIndex');
  });

  it('lists the features of each family, amenities first, then the checked-bag allowance', () => {
    const [eco, classic, flex] = result.families;

    expect(eco.features.map((f) => `${f.code}:${f.included}`)).toEqual([
      '0GO:true',
      '0B3:true',
      '050:fee',
      '059:fee',
      '05Y:fee',
      '05Z:true',
      'CHECKED_BAGS:true',
    ]);
    expect(eco.features[6]).toEqual({
      code: 'CHECKED_BAGS',
      label: 'Checked baggage: 15 KG',
      included: true,
      detail: 'INCLUDED_CHECKED_BAGS',
      type: 'baggage',
    });
    expect(classic.features.map((f) => `${f.code}:${f.included}`)).toEqual([
      '0GO:true',
      '0B3:true',
      '050:true',
      '059:fee',
      '05Y:fee',
      '05Z:true',
      'CHECKED_BAGS:true',
    ]);
    expect(classic.features.find((f) => f.code === '0GO').label).toBe('CHECKED BAG 25KG');
    expect(classic.features.find((f) => f.code === '05Z').label).toBe('MILEAGE ACCRUAL 100 PCT');
    expect(classic.features[6].label).toBe('Checked baggage: 25 KG');
    expect(flex.features.map((f) => `${f.code}:${f.included}`)).toEqual([
      '0GO:true',
      '0B3:true',
      '051:true',
      '059:true',
      '05Y:true',
      '05Z:true',
      '058:fee',
      'CHECKED_BAGS:true',
    ]);
    expect(flex.features.find((f) => f.code === '05Y')).toEqual({
      code: '05Y',
      label: 'FREE CANCELLATION',
      included: true,
      detail: 'BRANDED_FARES',
      type: 'fare_feature',
    });
  });

  it('maps brands per scoped segment id', () => {
    expect(result.families[0].brandedFareBySegment).toEqual({
      's1:u2:1:2': 'ECOVALUE',
      's1:u2:1:11': 'ECOVALUE',
    });
    expect(result.families[2].brandedFareBySegment).toEqual({
      's1:u2:3:2': 'ECOFLEX',
      's1:u2:3:11': 'ECOFLEX',
    });
  });

  it('returns every family as a full Offer through fromFlightOffer, raw untouched', () => {
    expect(result.offers).toHaveLength(3);
    result.offers.forEach((offer, i) => {
      expect(offer.id).toBe(result.families[i].offerId);
      expect(offer.raw).toBe(upsellFx.data[i]);
    });
    expect(result.offers.map((o) => o.price.total)).toEqual([
      { amount: '32017.54', currency: 'INR' },
      { amount: '39199.54', currency: 'INR' },
      { amount: '48775.54', currency: 'INR' },
    ]);
    expect(result.offers.map((o) => o.isUpsell)).toEqual([false, true, true]);
    expect(result.offers.map((o) => o.fareFamily.code)).toEqual([
      'ECOVALUE',
      'ECOCLASSIC',
      'ECOFLEX',
    ]);

    const flex = result.offers[2];
    expect(flex.owner).toEqual({ code: 'AI', name: 'AIR INDIA' });
    expect(flex.slices).toHaveLength(2);
    expect(flex.slices[0].id).toBe('s1:u2:3:0');
    expect(flex.slices[0].fareBrand).toBe('ECO FLEX');
    expect(flex.slices[0].segments[0]).toMatchObject({
      id: 's1:u2:3:2',
      flightNumber: '865',
      marketingCarrier: { code: 'AI', name: 'AIR INDIA' },
      departureAt: '2026-11-20T07:00:00',
      localTimeOnly: true,
      cabin: 'economy',
      bookingClass: 'U',
      fareBasis: 'UU1YXSFL',
      brandedFare: 'ECOFLEX',
    });
    expect(flex.slices[1].segments[0]).toMatchObject({ id: 's1:u2:3:11', flightNumber: '864' });
    expect(flex.passengers.map((p) => [p.type, p.count])).toEqual([
      ['ADT', 2],
      ['CHD', 1],
      ['INF', 1],
    ]);
    expect(flex.passengers[0].unit.total).toEqual({ amount: '17066.75', currency: 'INR' });
    expect(flex.bookableSeats).toBe(4);
    expect(flex.lastTicketingDate).toBe('2026-10-21');
    expect(flex).not.toHaveProperty('sliceIndex');
  });

  it('builds partial places from dictionaries.locations when no places map is given (C-19)', () => {
    const segment = result.offers[0].slices[0].segments[0];

    expect(segment.origin).toMatchObject({ code: 'DEL', cityCode: 'DEL', countryCode: 'IN' });
    expect(segment.destination).toMatchObject({ code: 'BOM', cityCode: 'BOM', countryCode: 'IN' });
    expect(segment.origin).not.toHaveProperty('name');
    expect(segment.origin).not.toHaveProperty('tz');
    expect(segment.aircraft).toEqual({ code: '321', name: 'AIRBUS A321' });
  });

  it('ties the families back to the base offer and keeps the envelope', () => {
    expect(Object.keys(result.bySliceOffer)).toEqual(['s1:2']);
    expect(result.bySliceOffer['s1:2']).toEqual(result.families);
    expect(result.bySliceOffer['s1:2'][1]).toBe(result.families[1]);
    expect(result.warnings).toEqual([]);
    expect(result.raw).toBe(upsellFx);
  });

  it('gives the same families for an SDK base Offer and keys bySliceOffer by its id', () => {
    const session = fromSearchResponse(roundtripFx, CTX);
    const offer = session.offers.find((o) => o.id === 's1:2');
    const fromSdk = fromUpsell(upsellFx, { baseOffers: [offer], ctx: CTX });

    expect(fromSdk.families).toEqual(result.families);
    expect(Object.keys(fromSdk.bySliceOffer)).toEqual(['s1:2']);
    // A single base may be passed without the array.
    expect(fromUpsell(upsellFx, { baseOffers: offer, ctx: CTX }).families).toEqual(result.families);
  });

  it('hydrates places and attaches UTC offsets from an optional places map', () => {
    const places = {
      DEL: {
        code: 'DEL',
        type: 'airport',
        name: 'Indira Gandhi International',
        city: 'Delhi',
        country: 'India',
        countryCode: 'IN',
        tz: 'Asia/Kolkata',
      },
      BOM: {
        code: 'BOM',
        type: 'airport',
        name: 'Chhatrapati Shivaji Maharaj International',
        city: 'Mumbai',
        country: 'India',
        countryCode: 'IN',
        tz: 'Asia/Kolkata',
      },
    };
    const hydrated = fromUpsell(upsellFx, { baseOffers: [BASE], ctx: { ...CTX, places } });
    const segment = hydrated.offers[1].slices[0].segments[0];

    expect(segment.origin).toMatchObject({
      code: 'DEL',
      cityCode: 'DEL',
      name: 'Indira Gandhi International',
      city: 'Delhi',
      tz: 'Asia/Kolkata',
    });
    expect(segment.destination.name).toBe('Chhatrapati Shivaji Maharaj International');
    expect(segment.departureAt).toBe('2026-11-20T07:00:00+05:30');
    expect(segment).not.toHaveProperty('localTimeOnly');
    expect(hydrated.offers[1].slices[1].origin.city).toBe('Mumbai');
  });

  it('scopes the upsold offers away from the search offers of the session (C-3)', () => {
    const session = fromSearchResponse(roundtripFx, CTX);
    const searchIds = new Set(session.offers.map((o) => o.id));

    for (const offer of result.offers) expect(searchIds.has(offer.id)).toBe(false);
    expect(
      fromUpsell(upsellFx, { baseOffers: [BASE], ctx: CTX, scope: 'ups-7' }).offers.map((o) => o.id)
    ).toEqual(['ups-7:1', 'ups-7:2', 'ups-7:3']);
    expect(fromUpsell(upsellFx, { baseOffers: [BASE] }).offers.map((o) => o.id)).toEqual([
      'u2:1',
      'u2:2',
      'u2:3',
    ]);
    expect(Object.keys(fromUpsell(upsellFx, { baseOffers: [BASE] }).bySliceOffer)).toEqual(['2']);
  });

  it('passes the context through to the offers (expiry, dictionaries fallback)', () => {
    const { dictionaries, ...withoutDictionaries } = upsellFx;
    const out = fromUpsell(withoutDictionaries, {
      baseOffers: [BASE],
      ctx: { ...CTX, dictionaries, expiresAt: '2026-10-01T10:20:00Z' },
    });

    expect(out.offers[0].expiresAt).toBe('2026-10-01T10:20:00Z');
    expect(out.offers[0].owner).toEqual({ code: 'AI', name: 'AIR INDIA' });
    expect(
      fromUpsell(withoutDictionaries, { baseOffers: [BASE], ctx: CTX }).offers[0].owner
    ).toEqual({ code: 'AI', name: 'AI' });
  });

  it('accepts the unwrapped HttpResponse and the bare data array', () => {
    const response = {
      status: 200,
      data: upsellFx.data,
      meta: { ...upsellFx.meta, dictionaries: upsellFx.dictionaries },
      raw: upsellFx,
    };
    const fromResponse = fromUpsell(response, { baseOffers: [BASE], ctx: CTX });

    expect(fromResponse.families).toEqual(result.families);
    expect(fromResponse.raw).toBe(upsellFx);

    const withoutRaw = { data: upsellFx.data, meta: response.meta };
    expect(fromUpsell(withoutRaw, { baseOffers: [BASE], ctx: CTX }).offers[0].owner.name).toBe(
      'AIR INDIA'
    );

    const bare = fromUpsell(upsellFx.data, { baseOffers: [BASE], ctx: CTX });
    expect(bare.families.map((f) => [f.code, f.tier, f.priceDelta.amount])).toEqual([
      ['ECOVALUE', 1, '0.00'],
      ['ECOCLASSIC', 2, '7182.00'],
      ['ECOFLEX', 3, '16758.00'],
    ]);
  });

  it('does not mutate the envelope or the base offers', () => {
    const envelope = copy(upsellFx);
    const base = copy(BASE);
    const before = snapshot([envelope, base]);
    fromUpsell(envelope, { baseOffers: [base], ctx: CTX });
    expect(snapshot([envelope, base])).toBe(before);
  });
});

describe('fromUpsell ranking and deltas', () => {
  it('orders families by tier whatever the order of data, offers aligned', () => {
    const shuffled = { ...upsellFx, data: [upsellFx.data[2], upsellFx.data[0], upsellFx.data[1]] };
    const out = fromUpsell(shuffled, { baseOffers: [BASE], ctx: CTX });

    expect(out.families.map((f) => [f.code, f.tier, f.offerId])).toEqual([
      ['ECOVALUE', 1, 's1:u2:1'],
      ['ECOCLASSIC', 2, 's1:u2:2'],
      ['ECOFLEX', 3, 's1:u2:3'],
    ]);
    expect(out.offers.map((o) => o.id)).toEqual(['s1:u2:1', 's1:u2:2', 's1:u2:3']);
    expect(out.offers[2].raw).toBe(upsellFx.data[2]);
  });

  it('gives equal totals the same tier (dense rank)', () => {
    const tied = copy(upsellFx);
    tied.data[1].price.grandTotal = '32017.54';
    const out = fromUpsell(tied, { baseOffers: [BASE], ctx: CTX });

    expect(out.families.map((f) => [f.code, f.tier, f.priceDelta.amount])).toEqual([
      ['ECOVALUE', 1, '0.00'],
      ['ECOCLASSIC', 1, '0.00'],
      ['ECOFLEX', 2, '16758.00'],
    ]);
  });

  it('computes the delta against the base even when the base fare is not in the answer', () => {
    const upsellsOnly = { ...upsellFx, data: upsellFx.data.slice(1) };
    const out = fromUpsell(upsellsOnly, { baseOffers: [BASE], ctx: CTX });

    expect(out.families.map((f) => [f.code, f.tier, f.priceDelta.amount, f.isCurrent])).toEqual([
      ['ECOCLASSIC', 1, '7182.00', false],
      ['ECOFLEX', 2, '16758.00', false],
    ]);
  });

  it('falls back to the cheapest sibling without a base offer or across currencies', () => {
    const noBase = fromUpsell(upsellFx, { ctx: CTX });

    expect(noBase.families.map((f) => [f.code, f.tier, f.priceDelta, f.isCurrent])).toEqual([
      ['ECOVALUE', 1, { amount: '0.00', currency: 'INR' }, false],
      ['ECOCLASSIC', 2, { amount: '7182.00', currency: 'INR' }, false],
      ['ECOFLEX', 3, { amount: '16758.00', currency: 'INR' }, false],
    ]);
    expect(noBase.bySliceOffer).toEqual({});
    expect(noBase.offers.map((o) => o.id)).toEqual(['s1:u:1', 's1:u:2', 's1:u:3']);

    const eurBase = copy(BASE);
    eurBase.price = { currency: 'EUR', total: '300.00', base: '250.00', grandTotal: '300.00' };
    const mixed = fromUpsell(upsellFx, { baseOffers: [eurBase], ctx: CTX });
    expect(mixed.families.map((f) => f.priceDelta)).toEqual([
      { amount: '0.00', currency: 'INR' },
      { amount: '7182.00', currency: 'INR' },
      { amount: '16758.00', currency: 'INR' },
    ]);
    expect(mixed.families[0].isCurrent).toBe(true);
  });

  it('ranks verbatim amounts numerically and reports a zero delta when figures do not compute', () => {
    // No currency: `toMoney` keeps the amounts verbatim and `utils/money` refuses to compare them.
    const verbatim = copy(upsellFx);
    for (const fo of verbatim.data) delete fo.price.currency;
    verbatim.data.reverse();
    const base = copy(BASE);
    delete base.price.currency;
    const out = fromUpsell(verbatim, { baseOffers: [base], ctx: CTX });

    expect(out.families.map((f) => [f.code, f.tier, f.priceDelta])).toEqual([
      ['ECOVALUE', 1, { amount: '0', currency: '' }],
      ['ECOCLASSIC', 2, { amount: '0', currency: '' }],
      ['ECOFLEX', 3, { amount: '0', currency: '' }],
    ]);

    // An offer without any price ranks last and never breaks the others.
    const unpriced = copy(upsellFx);
    delete unpriced.data[0].price;
    const ranked = fromUpsell(unpriced, { baseOffers: [BASE], ctx: CTX });
    expect(ranked.families.map((f) => [f.code, f.tier, f.priceDelta.amount])).toEqual([
      ['ECOCLASSIC', 1, '7182.00'],
      ['ECOFLEX', 2, '16758.00'],
      ['ECOVALUE', 3, '0'],
    ]);
  });

  it('names content without brands after its fare basis, then its wire id', () => {
    const unbranded = copy(upsellFx);
    for (const fo of unbranded.data) {
      for (const tp of fo.travelerPricings) {
        for (const d of tp.fareDetailsBySegment) {
          delete d.brandedFare;
          delete d.brandedFareLabel;
        }
      }
    }
    for (const tp of unbranded.data[2].travelerPricings) {
      for (const d of tp.fareDetailsBySegment) delete d.fareBasis;
    }
    const base = copy(BASE);
    for (const tp of base.travelerPricings) {
      for (const d of tp.fareDetailsBySegment) {
        delete d.brandedFare;
        delete d.brandedFareLabel;
      }
    }
    const out = fromUpsell(unbranded, { baseOffers: [base], ctx: CTX });

    expect(out.families.map((f) => [f.code, f.name, f.isCurrent])).toEqual([
      ['UU1YXSII', 'UU1YXSII', true],
      ['UU1YXSCL', 'UU1YXSCL', false],
      ['3', '3', false],
    ]);
    expect(out.families[0].brandedFareBySegment).toEqual({});
  });

  it('joins distinct brands per segment and labels a fare without checked bags', () => {
    const mixed = copy(upsellFx);
    for (const tp of mixed.data[1].travelerPricings) {
      tp.fareDetailsBySegment[1].brandedFare = 'ECOFLEX';
      tp.fareDetailsBySegment[1].brandedFareLabel = 'ECO FLEX';
      tp.fareDetailsBySegment[1].includedCheckedBags = { quantity: 2 };
    }
    for (const tp of mixed.data[2].travelerPricings) {
      for (const d of tp.fareDetailsBySegment) {
        d.includedCheckedBags = { quantity: 0 };
        delete d.brandedFareLabel;
      }
    }
    const out = fromUpsell(mixed, { baseOffers: [BASE], ctx: CTX });
    const [, classic, flex] = out.families;

    expect(classic.code).toBe('ECOCLASSIC+ECOFLEX');
    expect(classic.name).toBe('ECO CLASSIC + ECO FLEX');
    expect(classic.brandedFareBySegment).toEqual({
      's1:u2:2:2': 'ECOCLASSIC',
      's1:u2:2:11': 'ECOFLEX',
    });
    expect(classic.features.at(-1)).toMatchObject({
      code: 'CHECKED_BAGS',
      label: 'Checked baggage: 25 KG / 2 bags',
      included: true,
    });
    expect(flex.name).toBe('ECOFLEX');
    expect(flex.features.at(-1)).toEqual({
      code: 'CHECKED_BAGS',
      label: 'Checked baggage',
      included: false,
      detail: 'INCLUDED_CHECKED_BAGS',
      type: 'baggage',
    });
  });

  it('reads the example spelling fareDetailBySegment (C-35)', () => {
    const misspelt = copy(upsellFx);
    for (const fo of misspelt.data) {
      for (const tp of fo.travelerPricings) {
        tp.fareDetailBySegment = tp.fareDetailsBySegment;
        delete tp.fareDetailsBySegment;
      }
    }
    const out = fromUpsell(misspelt, { baseOffers: [BASE], ctx: CTX });

    expect(out.families.map((f) => f.code)).toEqual(['ECOVALUE', 'ECOCLASSIC', 'ECOFLEX']);
    expect(out.families[1].features).toHaveLength(7);
  });

  it('returns empty lists for an empty or missing answer', () => {
    for (const envelope of [{ data: [] }, {}, null, undefined, 'x']) {
      const out = fromUpsell(envelope, { baseOffers: [BASE], ctx: CTX });
      expect(out.families).toEqual([]);
      expect(out.offers).toEqual([]);
      expect(out.bySliceOffer).toEqual({ 's1:2': [] });
      expect(out.warnings).toEqual([]);
    }
    expect(fromUpsell({ data: [] }).bySliceOffer).toEqual({});
  });

  it('keeps the warnings of the envelope verbatim', () => {
    const warning = { code: 0, title: 'PricingOrFareBasisDiscrepancyWarning', detail: 'x' };
    const out = fromUpsell({ ...upsellFx, warnings: [warning] }, { baseOffers: [BASE], ctx: CTX });
    expect(out.warnings).toEqual([warning]);
    expect(out.warnings[0]).toBe(warning);
  });
});

describe('fromUpsell per slice (oneWayUpselledCombinations)', SLOW, () => {
  const session = fromSearchResponse(roundtripFx, CTX);
  const outbound = session.sliceOffers[0].find((o) => o.id === 's1:10');
  const inbound = session.sliceOffers[1].find((o) => o.id === 's1:13');

  it('maps every family to its slice offer, ranks and prices it against that base', () => {
    const out = fromUpsell(perSliceEnvelope(), { baseOffers: [outbound, inbound], ctx: CTX });

    expect(
      out.families.map((f) => [f.sliceIndex, f.code, f.tier, f.offerId, f.priceDelta.amount])
    ).toEqual([
      [0, 'ECOVALUE', 1, 's1:u10+13:1', '0.00'],
      [0, 'ECOCLASSIC', 2, 's1:u10+13:2', '3412.15'],
      [0, 'ECOFLEX', 3, 's1:u10+13:3', '8412.15'],
      [1, 'ECOVALUE', 1, 's1:u10+13:4', '0.00'],
      [1, 'ECOCLASSIC', 2, 's1:u10+13:5', '3570.31'],
      [1, 'ECOFLEX', 3, 's1:u10+13:6', '9570.31'],
    ]);
    expect(out.families.map((f) => f.isCurrent)).toEqual([true, false, false, true, false, false]);
    expect(Object.keys(out.bySliceOffer)).toEqual(['s1:10', 's1:13']);
    expect(out.bySliceOffer['s1:10'].map((f) => f.offerId)).toEqual([
      's1:u10+13:1',
      's1:u10+13:2',
      's1:u10+13:3',
    ]);
    expect(out.bySliceOffer['s1:13'].map((f) => f.code)).toEqual([
      'ECOVALUE',
      'ECOCLASSIC',
      'ECOFLEX',
    ]);
    expect(out.bySliceOffer['s1:13'][2]).toBe(out.families[5]);
    expect(out.offers.map((o) => o.sliceIndex)).toEqual([0, 0, 0, 1, 1, 1]);
    expect(out.offers[4].slices).toHaveLength(1);
    expect(out.offers[4].slices[0].segments[0]).toMatchObject({
      id: 's1:u10+13:5:11',
      flightNumber: '864',
      brandedFare: 'ECOCLASSIC',
    });
    expect(out.families[4].brandedFareBySegment).toEqual({ 's1:u10+13:5:11': 'ECOCLASSIC' });
    expect(out.offers[4].oneWayCombinable).toBe(true);
  });

  it('follows the meta even when it contradicts the order of data', () => {
    const envelope = perSliceEnvelope();
    envelope.data.reverse();
    const out = fromUpsell(envelope, { baseOffers: [outbound, inbound], ctx: CTX });

    expect(out.bySliceOffer['s1:10'].map((f) => f.offerId)).toEqual([
      's1:u10+13:1',
      's1:u10+13:2',
      's1:u10+13:3',
    ]);
    expect(out.offers.map((o) => o.id)).toEqual([
      's1:u10+13:1',
      's1:u10+13:2',
      's1:u10+13:3',
      's1:u10+13:4',
      's1:u10+13:5',
      's1:u10+13:6',
    ]);
  });

  it('reads flightOfferId as the request position when the request was renumbered', () => {
    const fanOut = fromSearchResponse(onewayOutFx, { sessionId: 's1-0' }).offers.find(
      (o) => o.id === 's1-0:2'
    );
    const fanIn = fromSearchResponse(onewayInFx, { sessionId: 's1-1' }).offers.find(
      (o) => o.id === 's1-1:2'
    );
    // toUpsellRequest sent them as '1' and '2' (both were '2'): the meta names those.
    expect(upsellRequest([fanOut, fanIn]).data.flightOffers.map((o) => o.id)).toEqual(['1', '2']);
    const out = fromUpsell(perSliceEnvelope(['1', '2']), {
      baseOffers: [fanOut, fanIn],
      ctx: CTX,
    });

    expect(Object.keys(out.bySliceOffer)).toEqual(['s1-0:2', 's1-1:2']);
    expect(out.bySliceOffer['s1-0:2'].map((f) => f.offerId)).toEqual([
      's1:u2+2:1',
      's1:u2+2:2',
      's1:u2+2:3',
    ]);
    expect(out.bySliceOffer['s1-1:2'].map((f) => [f.code, f.priceDelta.amount])).toEqual([
      ['ECOVALUE', '0.00'],
      ['ECOCLASSIC', '3570.31'],
      ['ECOFLEX', '9570.31'],
    ]);
    // Plain search offers of a one-way search carry no slice index of their own.
    expect(out.families.map((f) => f.sliceIndex)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('reads a position too when the facade numbered the request itself (fixture meta)', () => {
    // The fixture's meta names flightOfferId '1' although the base offer is '2' in its search.
    expect(upsellFx.meta.oneWayUpselledCombinations).toEqual([
      { flightOfferId: '1', upselledFlightOfferIds: ['1', '2', '3'] },
    ]);
    const out = fromUpsell(upsellFx, { baseOffers: [BASE], ctx: CTX });
    expect(out.bySliceOffer['s1:2']).toHaveLength(3);
  });

  it('falls back to the flights when the meta is missing', () => {
    const envelope = perSliceEnvelope();
    delete envelope.meta;
    const out = fromUpsell(envelope, { baseOffers: [OUT_10, IN_13], ctx: CTX });

    expect(Object.keys(out.bySliceOffer)).toEqual(['s1:10', 's1:13']);
    expect(out.bySliceOffer['s1:10'].map((f) => f.offerId)).toEqual([
      's1:u10+13:1',
      's1:u10+13:2',
      's1:u10+13:3',
    ]);
    expect(out.bySliceOffer['s1:13'].map((f) => f.priceDelta.amount)).toEqual([
      '0.00',
      '3570.31',
      '9570.31',
    ]);
    // Raw one-way bases take their position as slice index.
    expect(out.families.map((f) => f.sliceIndex)).toEqual([0, 0, 0, 1, 1, 1]);
  });

  it('expands a combined split-mode base (raw = one FlightOffer per slice)', () => {
    const combined = { id: 's1:10+13', slices: [], raw: [OUT_10, IN_13] };
    const out = fromUpsell(perSliceEnvelope(), { baseOffers: [combined], ctx: CTX });

    expect(Object.keys(out.bySliceOffer)).toEqual(['s1:10', 's1:13']);
    expect(out.families.map((f) => f.sliceIndex)).toEqual([0, 0, 0, 1, 1, 1]);
    expect(out.families[3].priceDelta).toEqual({ amount: '0.00', currency: 'INR' });
  });

  it('puts offers of no known base last, priced against their cheapest sibling', () => {
    const envelope = perSliceEnvelope();
    delete envelope.meta;
    const out = fromUpsell(envelope, { baseOffers: [OUT_10, FANOUT_OUT], ctx: CTX });

    // The inbound upsells fly neither base: no slice, no bySliceOffer entry.
    expect(out.families.slice(3).map((f) => [f.sliceIndex, f.tier, f.priceDelta.amount])).toEqual([
      [undefined, 1, '0.00'],
      [undefined, 2, '3570.31'],
      [undefined, 3, '9570.31'],
    ]);
    expect(out.families.slice(3).map((f) => f.isCurrent)).toEqual([false, false, false]);
    expect(out.bySliceOffer['s1:10']).toHaveLength(3);
    expect(out.bySliceOffer['s1:2']).toEqual([]);
  });
});

// ── isNoUpsell ──────────────────────────────────────────────────────────────────────────────────

describe('isNoUpsell', () => {
  it('detects 39397 in the Amadeus error fixture, its issue array and a single issue', () => {
    expect(noUpsellFx.errors[0].code).toBe(39397);
    expect(isNoUpsell(noUpsellFx)).toBe(true);
    expect(isNoUpsell(noUpsellFx.errors)).toBe(true);
    expect(isNoUpsell(noUpsellFx.errors[0])).toBe(true);
  });

  it('accepts the code as a number or a numeric string', () => {
    expect(isNoUpsell([{ code: '39397' }])).toBe(true);
    expect(isNoUpsell([{ code: ' 39397 ' }])).toBe(true);
    expect(isNoUpsell({ errors: [{ code: 141 }, { code: '39397' }] })).toBe(true);
    expect(isNoUpsell([{ code: 39397.5 }])).toBe(false);
    expect(isNoUpsell([{ code: '393970' }])).toBe(false);
    expect(isNoUpsell([{ code: 'NO_UPSELL' }])).toBe(false);
  });

  it('detects it in an RFC 9457 problem (errors extension or code) and in SDK errors', () => {
    const { problem, ErrorClass, errorArgs, empty } = fromIssueArray(noUpsellFx, {
      httpStatus: 400,
    });

    expect(empty).toBe(true);
    expect(problem.errors).toEqual(noUpsellFx.errors);
    expect(isNoUpsell(problem)).toBe(true);
    expect(isNoUpsell({ type: 'about:blank', title: 'x', status: 400, code: '39397' })).toBe(true);
    expect(isNoUpsell({ type: 'about:blank', title: 'x', status: 400, code: 39397 })).toBe(true);

    const error = new ErrorClass(...errorArgs);
    expect(error).toBeInstanceOf(NotFoundError);
    expect(isNoUpsell(error)).toBe(true);
    expect(isNoUpsell(fromIssueArray(noUpsellFx))).toBe(true);
    expect(isNoUpsell(new ValidationError('x', { details: { problem } }))).toBe(true);
  });

  it('is false for other failures and for non-problems', () => {
    expect(isNoUpsell(invalidFormatFx)).toBe(false);
    expect(isNoUpsell(sellFailureFx.errors)).toBe(false);
    const other = fromIssueArray(sellFailureFx, { httpStatus: 400 });
    expect(isNoUpsell(other.problem)).toBe(false);
    expect(isNoUpsell(new other.ErrorClass(...other.errorArgs))).toBe(false);
    expect(
      isNoUpsell({ type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND' })
    ).toBe(false);
    for (const value of [
      undefined,
      null,
      '',
      '39397',
      39397,
      [],
      {},
      [null, 'x'],
      new Error('x'),
    ]) {
      expect(isNoUpsell(value)).toBe(false);
    }
  });
});
