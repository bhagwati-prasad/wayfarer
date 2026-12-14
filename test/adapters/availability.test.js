import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  toAvailabilityRequest,
  fromAvailability,
  matchSegments,
  fromClosedStatus,
  readAvailabilityClasses,
  readBookableSeats,
} from '../../src/adapters/amadeus/availability.js';
import * as availabilityModule from '../../src/adapters/amadeus/availability.js';
import { fromSearchResponse } from '../../src/adapters/amadeus/search.js';
import { combineOffers } from '../../src/adapters/amadeus/pricing.js';
import { OfferUnavailableError, ValidationError } from '../../src/errors/index.js';
import { expectValid } from '../helpers/swagger.js';

const AVAILABILITY = 'FlightAvailabilitiesSearch';
// Each validateAgainst() compiles the (large) spec; give the schema checks room.
const SLOW = { timeout: 60_000 };

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, '../../src/mock/fixtures/amadeus');
const load = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const availabilityFx = load('availability.json');
const onewayOutFx = load('search-oneway-out.json');
const roundtripFx = load('search-roundtrip.json');

/** DEL → BOM on 2026-11-20 for 2 adults, 1 child and 1 lap infant (3 seated). */
const offerOf = (id) => onewayOutFx.data.find((o) => o.id === id);
const INDIGO_R = offerOf('1'); // 6E2134 06:10, class R → 2 seats in the fixture
const AIR_INDIA_U = offerOf('2'); // AI865 07:00, class U → 3 seats
const CONNECTION_S = offerOf('3'); // AI441 + AI9811 via AMD, class S → 5 and 9 seats
const INDIGO_STOP_R = offerOf('4'); // 6E6011 14:20 (technical stop JAI), class R → 7 seats
const EXPRESS_Q = offerOf('5'); // IX1135 21:30: not in the availability fixture
const SPICEJET_S = offerOf('7'); // SG8701 05:45: segment closed NOT_AVAILABLE
const ROUNDTRIP_2 = roundtripFx.data.find((o) => o.id === '2'); // AI865 out, AI864 back

const TRAVELERS = [
  { id: '1', travelerType: 'ADULT' },
  { id: '2', travelerType: 'ADULT' },
  { id: '3', travelerType: 'CHILD' },
  { id: '4', travelerType: 'HELD_INFANT', associatedAdultId: '1' },
];

const PLACES = {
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
  AMD: { code: 'AMD', type: 'airport', name: 'Ahmedabad', city: 'Ahmedabad', tz: 'Asia/Kolkata' },
  JAI: { code: 'JAI', type: 'airport', name: 'Jaipur', city: 'Jaipur', tz: 'Asia/Kolkata' },
};

const snapshot = (v) => JSON.stringify(v);
/** A shallow copy without `raw` (an SDK offer that lost its wire payload). */
const omitRaw = ({ raw: _raw, ...rest }) => rest;
const copy = (v) => JSON.parse(JSON.stringify(v));

/** A copy of a raw offer booked in another class on every flight. */
function inClass(offer, bookingClass) {
  const out = copy(offer);
  for (const tp of out.travelerPricings) {
    for (const d of tp.fareDetailsBySegment) d.class = bookingClass;
  }
  return out;
}

/** A copy of the availability fixture with one segment (by flight number) edited. */
function withSegment(number, edit) {
  const out = copy(availabilityFx);
  for (const availability of out.data) {
    for (const segment of availability.segments) {
      if (segment.number === number) edit(segment, availability);
    }
  }
  return out;
}

/**
 * `departure.at` / `arrival.at` / stop times are local wall‑clock strings although the schema says
 * `format: date-time` (C‑1); ajv‑formats enforces RFC 3339, so structural checks run on a copy with the
 * timestamps pinned to `Z`.
 */
function rfc(availability) {
  const at = (v) => (typeof v === 'string' && /T\d{2}:\d{2}:\d{2}$/.test(v) ? `${v}Z` : v);
  return {
    ...availability,
    segments: availability.segments.map((s) => ({
      ...s,
      departure: { ...s.departure, at: at(s.departure.at) },
      arrival: { ...s.arrival, at: at(s.arrival.at) },
      ...(s.stops
        ? {
            stops: s.stops.map((stop) => ({
              ...stop,
              arrivalAt: at(stop.arrivalAt),
              departureAt: at(stop.departureAt),
            })),
          }
        : {}),
    })),
  };
}

/** `toAvailabilityRequest`, with the body checked against the swagger `GetFlightAvailabilitiesQuery`. */
function availabilityRequest(offerOrParams, options) {
  const body = toAvailabilityRequest(offerOrParams, options);
  expectValid(AVAILABILITY, 'GetFlightAvailabilitiesQuery', body);
  return body;
}

// ── exports and fixture ─────────────────────────────────────────────────────────────────────────

describe('adapters/amadeus/availability exports', () => {
  it('exports the BACKEND-MAPPING §6 row plus the two tolerant readers', () => {
    expect(Object.keys(availabilityModule).sort()).toEqual([
      'fromAvailability',
      'fromClosedStatus',
      'matchSegments',
      'readAvailabilityClasses',
      'readBookableSeats',
      'toAvailabilityRequest',
    ]);
  });

  it('works on a fixture that matches the FlightAvailability definition', SLOW, () => {
    expect(availabilityFx.data).toHaveLength(5);
    for (const availability of availabilityFx.data) {
      expectValid(AVAILABILITY, 'FlightAvailability', rfc(availability));
    }
  });
});

// ── toAvailabilityRequest ───────────────────────────────────────────────────────────────────────

describe('toAvailabilityRequest from an offer', SLOW, () => {
  it('re-queries a raw one-way FlightOffer by its flights and matches the schema', () => {
    const before = snapshot(AIR_INDIA_U);
    const body = availabilityRequest(AIR_INDIA_U);

    expect(body).toEqual({
      originDestinations: [
        {
          id: '1',
          originLocationCode: 'DEL',
          destinationLocationCode: 'BOM',
          departureDateTime: { date: '2026-11-20', time: '07:00:00' },
        },
      ],
      travelers: TRAVELERS,
      sources: ['GDS'],
      searchCriteria: {
        includeClosedContent: true,
        flightFilters: { carrierRestrictions: { includedCarrierCodes: ['AI'] } },
        class: 'U',
      },
    });
    expect(snapshot(AIR_INDIA_U)).toBe(before);
  });

  it('notes the required override header on a non-enumerable meta', () => {
    const body = availabilityRequest(AIR_INDIA_U);

    expect(Object.keys(body)).toEqual([
      'originDestinations',
      'travelers',
      'sources',
      'searchCriteria',
    ]);
    expect(body.meta).toEqual({ method: 'POST', headers: { 'X-HTTP-Method-Override': 'GET' } });
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('meta');
    expect({ ...body }).not.toHaveProperty('meta');
    expect(Object.isFrozen(body.meta)).toBe(true);
  });

  it('uses the first origin, the last destination and the first departure of a connection', () => {
    const body = availabilityRequest(CONNECTION_S);

    expect(body.originDestinations).toEqual([
      {
        id: '1',
        originLocationCode: 'DEL',
        destinationLocationCode: 'BOM',
        departureDateTime: { date: '2026-11-20', time: '09:40:00' },
      },
    ]);
    expect(body.searchCriteria).toEqual({
      includeClosedContent: true,
      flightFilters: { carrierRestrictions: { includedCarrierCodes: ['AI'] } },
      class: 'S',
    });
  });

  it('builds one origin-destination per slice of a round trip', () => {
    const body = availabilityRequest(ROUNDTRIP_2);

    expect(body.originDestinations).toEqual([
      {
        id: '1',
        originLocationCode: 'DEL',
        destinationLocationCode: 'BOM',
        departureDateTime: { date: '2026-11-20', time: '07:00:00' },
      },
      {
        id: '2',
        originLocationCode: 'BOM',
        destinationLocationCode: 'DEL',
        departureDateTime: { date: '2026-11-27', time: '18:00:00' },
      },
    ]);
    expect(body.travelers).toEqual(TRAVELERS);
  });

  it('omits class when the flights book different classes and lists every carrier', () => {
    const mixed = copy(ROUNDTRIP_2);
    mixed.itineraries[1].segments[0].carrierCode = '6E';
    for (const tp of mixed.travelerPricings) tp.fareDetailsBySegment[1].class = 'R';
    const body = availabilityRequest(mixed);

    expect(body.searchCriteria).toEqual({
      includeClosedContent: true,
      flightFilters: { carrierRestrictions: { includedCarrierCodes: ['AI', '6E'] } },
    });
  });

  it('gives the same body for the SDK Offer, with or without UTC offsets and raw', () => {
    const expected = availabilityRequest(CONNECTION_S);
    const local = fromSearchResponse(onewayOutFx, { sessionId: 's1' }).offers[2];
    const zoned = fromSearchResponse(onewayOutFx, { sessionId: 's1', places: PLACES }).offers[2];
    const withoutRaw = omitRaw(zoned);

    expect(zoned.slices[0].segments[0].departureAt).toBe('2026-11-20T09:40:00+05:30');
    expect(availabilityRequest(local)).toEqual(expected);
    expect(availabilityRequest(zoned)).toEqual(expected);
    // Without the raw FlightOffer the slices and passenger groups are read instead.
    expect(availabilityRequest(withoutRaw)).toEqual(expected);
  });

  it('numbers the travelers itself when an SDK offer only carries passenger counts', () => {
    const offer = {
      ...omitRaw(fromSearchResponse(onewayOutFx, { sessionId: 's1' }).offers[1]),
      passengers: [
        { type: 'ADT', count: 2 },
        { type: 'INF', count: 1 },
        { type: 'CHD', count: 1, travelerIds: ['1'] },
        { type: 'YTH', travelerIds: [9] },
      ],
    };
    const body = availabilityRequest(offer);

    expect(body.travelers).toEqual([
      { id: '1', travelerType: 'ADULT' },
      { id: '2', travelerType: 'ADULT' },
      { id: '3', travelerType: 'HELD_INFANT', associatedAdultId: '1' },
      { id: '4', travelerType: 'CHILD' },
      { id: '9', travelerType: 'YOUNG' },
    ]);
    expect(body.originDestinations[0].departureDateTime).toEqual({
      date: '2026-11-20',
      time: '07:00:00',
    });
    expect(body.searchCriteria.class).toBe('U');
  });

  it('ties lap infants that name no adult to the adults still free', () => {
    const family = copy(AIR_INDIA_U);
    const [adult1, adult2, child, infant] = family.travelerPricings;
    delete infant.associatedAdultId;
    family.travelerPricings = [
      adult1,
      adult2,
      child,
      { ...infant, travelerId: '4', associatedAdultId: '2' },
      { ...infant, travelerId: '5' },
      { ...infant, travelerId: '6' },
    ];

    expect(availabilityRequest(family).travelers).toEqual([
      { id: '1', travelerType: 'ADULT' },
      { id: '2', travelerType: 'ADULT' },
      { id: '3', travelerType: 'CHILD' },
      { id: '4', travelerType: 'HELD_INFANT', associatedAdultId: '2' },
      { id: '5', travelerType: 'HELD_INFANT', associatedAdultId: '1' },
      { id: '6', travelerType: 'HELD_INFANT' },
    ]);
  });

  it('covers both slices of a combined split-mode offer (raw = one FlightOffer per slice)', () => {
    const session = fromSearchResponse(roundtripFx, { sessionId: 's1' });
    const combined = combineOffers(
      [
        session.sliceOffers[0].find((o) => o.id === 's1:10'),
        session.sliceOffers[1].find((o) => o.id === 's1:13'),
      ],
      { sessionId: 's1' }
    );
    const body = availabilityRequest(combined);

    expect(Array.isArray(combined.raw)).toBe(true);
    expect(
      body.originDestinations.map((od) => [od.id, od.originLocationCode, od.departureDateTime])
    ).toEqual([
      ['1', 'DEL', { date: '2026-11-20', time: '07:00:00' }],
      ['2', 'BOM', { date: '2026-11-27', time: '18:00:00' }],
    ]);
    expect(body.travelers).toEqual(TRAVELERS);
    expect(body.searchCriteria.class).toBe('U');
  });

  it('restricts sources to GDS | LTC | PYTON | EAC (no NDC) and defaults to GDS', () => {
    expect(
      availabilityRequest(AIR_INDIA_U, { sources: ['NDC', 'gds', 'EAC', 'GDS'] }).sources
    ).toEqual(['GDS', 'EAC']);
    expect(availabilityRequest(AIR_INDIA_U, { sources: ['NDC'] }).sources).toEqual(['GDS']);
    expect(availabilityRequest(AIR_INDIA_U, { sources: [] }).sources).toEqual(['GDS']);
    expect(availabilityRequest({ ...AIR_INDIA_U, source: 'LTC' }).sources).toEqual(['LTC']);
    expect(availabilityRequest({ ...AIR_INDIA_U, source: 'NDC' }).sources).toEqual(['GDS']);
    const body = availabilityRequest({ ...AIR_INDIA_U, source: 'LTC' }, { sources: ['PYTON'] });
    expect(body.sources).toEqual(['PYTON']);
  });

  it('sends includeClosedContent true unless told otherwise', () => {
    expect(availabilityRequest(AIR_INDIA_U).searchCriteria.includeClosedContent).toBe(true);
    expect(
      availabilityRequest(AIR_INDIA_U, { includeClosedContent: false }).searchCriteria
        .includeClosedContent
    ).toBe(false);
    expect(
      availabilityRequest(AIR_INDIA_U, { includeClosedContent: undefined }).searchCriteria
        .includeClosedContent
    ).toBe(true);
  });

  it('rejects an offer whose flights cannot be re-queried', () => {
    const broken = copy(AIR_INDIA_U);
    broken.itineraries[0].segments[0].departure = { iataCode: 'DELHI' };
    broken.travelerPricings = [];
    let error;
    try {
      availabilityRequest(broken);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues.map((i) => [i.path, i.code])).toEqual([
      ['slices[0].origin', 'invalid_iata'],
      ['slices[0].date', 'invalid_date'],
      ['passengers', 'required'],
    ]);
  });
});

describe('toAvailabilityRequest from search params', SLOW, () => {
  const PARAMS = {
    tripType: 'round_trip',
    slices: [
      { origin: 'del', destination: 'BOM', date: '2026-11-20', timeWindow: { from: '6:00' } },
      { origin: 'BOM', destination: 'DEL', date: '2026-11-27T00:00:00.000Z' },
    ],
    passengers: { adults: 2, children: 1, infants: 1, infantsSeated: 1, youth: 1, seniors: 1 },
    cabin: 'premium_economy',
    airlines: { include: ['ai', 'AI', '6E'], exclude: ['sg'] },
    maxStops: 1,
    allowSelfTransfer: true,
    via: { include: ['amd'], exclude: ['JAI', 'HYD', 'BLR', 'MAA'] },
    sources: ['EAC', 'NDC'],
  };

  it('maps slices, passengers, carriers, cabin and connections, and matches the schema', () => {
    const before = snapshot(PARAMS);
    const body = availabilityRequest(PARAMS);

    expect(body).toEqual({
      originDestinations: [
        {
          id: '1',
          originLocationCode: 'DEL',
          destinationLocationCode: 'BOM',
          departureDateTime: { date: '2026-11-20', time: '06:00:00' },
          includedConnectionPoints: ['AMD'],
          excludedConnectionPoints: ['JAI', 'HYD', 'BLR'],
        },
        {
          id: '2',
          originLocationCode: 'BOM',
          destinationLocationCode: 'DEL',
          departureDateTime: { date: '2026-11-27' },
          includedConnectionPoints: ['AMD'],
          excludedConnectionPoints: ['JAI', 'HYD', 'BLR'],
        },
      ],
      travelers: [
        { id: '1', travelerType: 'ADULT' },
        { id: '2', travelerType: 'ADULT' },
        { id: '3', travelerType: 'CHILD' },
        { id: '4', travelerType: 'SEATED_INFANT' },
        { id: '5', travelerType: 'YOUNG' },
        { id: '6', travelerType: 'SENIOR' },
        { id: '7', travelerType: 'HELD_INFANT', associatedAdultId: '1' },
      ],
      sources: ['EAC'],
      searchCriteria: {
        includeClosedContent: true,
        flightFilters: {
          carrierRestrictions: {
            includedCarrierCodes: ['AI', '6E'],
            excludedCarrierCodes: ['SG'],
          },
          cabinRestrictions: [{ cabin: 'PREMIUM_ECONOMY', originDestinationIds: ['1', '2'] }],
          connectionRestriction: { maxNumberOfConnections: 1, airportChangeAllowed: true },
        },
      },
    });
    expect(body.meta.headers).toEqual({ 'X-HTTP-Method-Override': 'GET' });
    expect(snapshot(PARAMS)).toBe(before);
  });

  it('sends the bare minimum for a plain one-way query', () => {
    const body = availabilityRequest(
      {
        tripType: 'one_way',
        slices: [{ origin: 'DEL', destination: 'BOM', date: '2026-11-20' }],
        passengers: { adults: 1, children: 0, infants: 0 },
        directOnly: true,
      },
      { sources: ['GDS', 'LTC'], includeClosedContent: false }
    );

    expect(body).toEqual({
      originDestinations: [
        {
          id: '1',
          originLocationCode: 'DEL',
          destinationLocationCode: 'BOM',
          departureDateTime: { date: '2026-11-20' },
        },
      ],
      travelers: [{ id: '1', travelerType: 'ADULT' }],
      sources: ['GDS', 'LTC'],
      searchCriteria: {
        includeClosedContent: false,
        flightFilters: { connectionRestriction: { maxNumberOfConnections: 0 } },
      },
    });
  });

  it('reports every problem of an unusable query in one ValidationError', () => {
    let error;
    try {
      availabilityRequest({
        slices: [
          {
            origin: 'DELHI',
            destination: 'BOM',
            date: '2026-11-20',
            timeWindow: { from: '25:00' },
          },
          { origin: 'BOM', destination: '', date: 'soon' },
        ],
        passengers: { adults: 1, infants: 2 },
      });
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toBe('Invalid availability request');
    expect(error.issues.map((i) => [i.path, i.code])).toEqual([
      ['slices[0].timeWindow', 'invalid_time'],
      ['slices[0].origin', 'invalid_iata'],
      ['slices[1].destination', 'invalid_iata'],
      ['slices[1].date', 'invalid_date'],
      ['passengers.infants', 'infants_exceed_adults'],
    ]);
  });

  it('requires at least one slice and one traveler, at most six slices and eighteen travelers', () => {
    const issuesOf = (input) => {
      try {
        availabilityRequest(input);
      } catch (e) {
        return e.issues.map((i) => [i.path, i.code]);
      }
      return [];
    };
    const slice = { origin: 'DEL', destination: 'BOM', date: '2026-11-20' };

    expect(issuesOf(undefined)).toEqual([
      ['slices', 'required'],
      ['passengers', 'required'],
    ]);
    expect(issuesOf({ slices: [], passengers: { adults: 1 } })).toEqual([['slices', 'required']]);
    expect(
      issuesOf({ slices: Array.from({ length: 7 }, () => slice), passengers: { adults: 1 } })
    ).toEqual([['slices', 'too_many']]);
    expect(issuesOf({ slices: [slice], passengers: { adults: 9, children: 10 } })).toEqual([
      ['passengers', 'too_many'],
    ]);
    expect(issuesOf({ slices: [slice], passengers: { adults: 9, infants: 9 } })).toEqual([]);
  });
});

// ── readers and closed statuses ─────────────────────────────────────────────────────────────────

describe('fromClosedStatus', () => {
  it('maps segment and booking-class closed statuses to OfferUnavailableError reasons', () => {
    expect(fromClosedStatus('NOT_AVAILABLE')).toBe('sold_out');
    expect(fromClosedStatus('CANCELLED')).toBe('schedule_changed');
    expect(fromClosedStatus('DEPARTED')).toBe('withdrawn');
    expect(fromClosedStatus('WAITLIST_OPEN')).toBe('waitlist');
    expect(fromClosedStatus('WAITLIST_CLOSED')).toBe('waitlist');
    expect(fromClosedStatus('ON_REQUEST')).toBe('on_request');
  });

  it('tolerates case and blanks, treats unknown statuses as closures, nothing as open', () => {
    expect(fromClosedStatus(' cancelled ')).toBe('schedule_changed');
    expect(fromClosedStatus('on request')).toBe('on_request');
    expect(fromClosedStatus('SUSPENDED')).toBe('sold_out');
    expect(fromClosedStatus('constructor')).toBe('sold_out');
    for (const none of [undefined, null, '', 0, {}]) expect(fromClosedStatus(none)).toBeUndefined();
  });

  it('yields reasons OfferUnavailableError keeps', () => {
    for (const status of [
      'NOT_AVAILABLE',
      'CANCELLED',
      'DEPARTED',
      'WAITLIST_OPEN',
      'ON_REQUEST',
    ]) {
      const reason = fromClosedStatus(status);
      expect(new OfferUnavailableError('x', { reason }).reason).toBe(reason);
    }
  });
});

describe('readAvailabilityClasses / readBookableSeats', () => {
  const AI865 = availabilityFx.data[1].segments[0];

  it('normalises the booking classes of a fixture segment', () => {
    const classes = readAvailabilityClasses(AI865);

    expect(classes.map(omitRaw)).toEqual([
      { class: 'J', seats: 4, available: true },
      { class: 'D', seats: 2, available: true },
      { class: 'Y', seats: 9, available: true },
      { class: 'M', seats: 7, available: true },
      { class: 'U', seats: 3, available: true },
      {
        class: 'G',
        seats: 4,
        available: true,
        tourAllotment: {
          tourName: 'HOLIDAY TOUR',
          tourReference: 'HT2026',
          mode: 'FREE',
          remainingSeats: 4,
        },
      },
      { class: 'S', seats: 1, available: false, closedStatus: 'ON_REQUEST', reason: 'on_request' },
    ]);
    classes.forEach((entry, i) => expect(entry.raw).toBe(AI865.availabilityClasses[i]));
    expect(readAvailabilityClasses(availabilityFx.data[0].segments[0])[4]).toMatchObject({
      class: 'T',
      seats: 1,
      available: false,
      closedStatus: 'WAITLIST_OPEN',
      reason: 'waitlist',
    });
  });

  it('reads the spec example spelling classAvailabilities[].availabilty (C-35)', () => {
    const example = {
      classAvailabilities: [
        { availabilty: '4', class: 'c' },
        { availabilty: '9', class: 'Y' },
        { availability: 7, class: 'M' },
        { availabilty: '0', class: 'Q' },
        { availabilty: 'many', class: 'B' },
        { availabilty: '3' },
        null,
      ],
    };

    expect(readAvailabilityClasses(example).map(omitRaw)).toEqual([
      { class: 'C', seats: 4, available: true },
      { class: 'Y', seats: 9, available: true },
      { class: 'M', seats: 7, available: true },
      { class: 'Q', seats: 0, available: false, reason: 'sold_out' },
      { class: 'B', available: true },
    ]);
  });

  it('prefers the schema spelling and returns [] when a segment lists no class', () => {
    const both = {
      availabilityClasses: [{ numberOfBookableSeats: 2, class: 'K' }],
      classAvailabilities: [{ availabilty: '9', class: 'Y' }],
    };

    expect(readAvailabilityClasses(both).map((c) => [c.class, c.seats])).toEqual([['K', 2]]);
    expect(readAvailabilityClasses(availabilityFx.data[4].segments[0])).toEqual([]);
    for (const none of [undefined, null, 'x', [], {}]) {
      expect(readAvailabilityClasses(none)).toEqual([]);
    }
  });

  it('reads seat counts as whole numbers from either spelling', () => {
    expect(readBookableSeats({ numberOfBookableSeats: 9 })).toBe(9);
    expect(readBookableSeats({ numberOfBookableSeats: '4' })).toBe(4);
    expect(readBookableSeats({ availabilty: '7' })).toBe(7);
    expect(readBookableSeats({ availability: 3.9 })).toBe(3);
    expect(readBookableSeats({ numberOfBookableSeats: 2, availabilty: '9' })).toBe(2);
    for (const none of [{}, { numberOfBookableSeats: 'x' }, { availabilty: -1 }, null, undefined]) {
      expect(readBookableSeats(none)).toBeUndefined();
    }
  });
});

// ── matchSegments ───────────────────────────────────────────────────────────────────────────────

describe('matchSegments', () => {
  it('finds a direct flight by carrier, number, origin and local departure', () => {
    const matches = matchSegments(AIR_INDIA_U, availabilityFx.data);

    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      segmentId: '2',
      sliceIndex: 0,
      segmentIndex: 0,
      bookingClass: 'U',
      matched: true,
    });
    expect(matches[0].availability).toBe(availabilityFx.data[1]);
    expect(matches[0].segment).toBe(availabilityFx.data[1].segments[0]);
  });

  it('matches a connection as one journey and accepts the envelope', () => {
    const matches = matchSegments(CONNECTION_S, availabilityFx);

    expect(matches.map((m) => [m.segmentId, m.segmentIndex, m.matched, m.bookingClass])).toEqual([
      ['3', 0, true, 'S'],
      ['4', 1, true, 'S'],
    ]);
    expect(matches[0].availability).toBe(availabilityFx.data[2]);
    expect(matches[1].availability).toBe(availabilityFx.data[2]);
    expect(matches[1].segment.number).toBe('9811');
  });

  it('prefers the journey answered for the slice, then falls back flight by flight', () => {
    // The second flight also sold on its own (local availability) in another entry.
    const local = copy(availabilityFx.data[2]);
    local.id = '9';
    local.segments = [local.segments[1]];
    local.segments[0].availabilityClasses = [{ numberOfBookableSeats: 1, class: 'S' }];
    const journeyFirst = matchSegments(CONNECTION_S, [local, ...availabilityFx.data]);
    expect(journeyFirst.map((m) => m.availability.id)).toEqual(['3', '3']);

    // Without the journey entry each flight is taken where it is found.
    const first = copy(availabilityFx.data[2]);
    first.id = '8';
    first.segments = [first.segments[0]];
    const pieces = matchSegments(CONNECTION_S, [local, first]);
    expect(pieces.map((m) => [m.matched, m.availability.id, m.segment.number])).toEqual([
      [true, '8', '441'],
      [true, '9', '9811'],
    ]);

    // Two answers fly the same journey: the one of the slice's originDestinationId wins.
    const other = { ...copy(availabilityFx.data[1]), id: '7', originDestinationId: '2' };
    const outbound = matchSegments(AIR_INDIA_U, [other, availabilityFx.data[1]]);
    expect(outbound[0].availability.id).toBe('2');
  });

  it('compares local times to the minute and flight numbers without leading zeros', () => {
    const variant = withSegment('865', (segment) => {
      segment.number = '0865';
      segment.departure.at = '2026-11-20T07:00:30';
      segment.carrierCode = 'ai';
    });

    expect(matchSegments(AIR_INDIA_U, variant)[0].matched).toBe(true);
  });

  it('reports a flight that now leaves at another time, and one that is gone', () => {
    const moved = withSegment('865', (segment) => {
      segment.departure.at = '2026-11-20T08:15:00';
    });
    const [rescheduled] = matchSegments(AIR_INDIA_U, moved);

    expect(rescheduled.matched).toBe(false);
    expect(rescheduled.rescheduledTo).toBe('2026-11-20T08:15:00');
    expect(rescheduled).not.toHaveProperty('segment');

    const [gone] = matchSegments(EXPRESS_Q, availabilityFx);
    expect(gone).toEqual({
      segmentId: '6',
      sliceIndex: 0,
      segmentIndex: 0,
      matched: false,
      bookingClass: 'Q',
    });

    // Another day is another flight, not a reschedule.
    const nextDay = withSegment('865', (segment) => {
      segment.departure.at = '2026-11-21T07:00:00';
    });
    expect(matchSegments(AIR_INDIA_U, nextDay)[0]).not.toHaveProperty('rescheduledTo');
  });

  it('reports SDK segment ids for SDK offers, with raw or from the slices alone', () => {
    const zoned = fromSearchResponse(onewayOutFx, { sessionId: 's1', places: PLACES }).offers[2];
    const withoutRaw = omitRaw(zoned);

    for (const offer of [zoned, withoutRaw]) {
      expect(
        matchSegments(offer, availabilityFx).map((m) => [m.segmentId, m.matched, m.bookingClass])
      ).toEqual([
        ['s1:3:3', true, 'S'],
        ['s1:3:4', true, 'S'],
      ]);
    }
  });

  it('walks every slice of a round trip and returns [] for a non-offer', () => {
    const matches = matchSegments(ROUNDTRIP_2, availabilityFx);

    expect(matches.map((m) => [m.segmentId, m.sliceIndex, m.matched])).toEqual([
      ['2', 0, true],
      ['11', 1, false],
    ]);
    for (const none of [undefined, null, 'x', {}, { slices: [] }, []]) {
      expect(matchSegments(none, availabilityFx)).toEqual([]);
    }
    expect(matchSegments(AIR_INDIA_U, undefined)[0].matched).toBe(false);
  });
});

// ── fromAvailability for an offer ───────────────────────────────────────────────────────────────

describe('fromAvailability for a given offer', () => {
  it('confirms an open class with the live seat count', () => {
    const result = fromAvailability(availabilityFx, { offer: AIR_INDIA_U });

    expect(result.available).toBe(true);
    expect(result.seatsLeft).toBe(3);
    expect(result.bookableSeats).toBe(3);
    expect(result.reason).toBeUndefined();
    expect(result.raw).toBe(availabilityFx);
    expect(result.classes).toHaveLength(1);
    const [entry] = result.classes;
    expect(entry).toMatchObject({
      segmentId: '2',
      sliceIndex: 0,
      class: 'U',
      matched: true,
      available: true,
      seats: 3,
    });
    expect(entry).not.toHaveProperty('reason');
    expect(entry).not.toHaveProperty('closedStatus');
    expect(entry.raw).toBe(availabilityFx.data[1].segments[0]);
    expect(entry.all.map((c) => `${c.class}${c.seats}`)).toEqual([
      'J4',
      'D2',
      'Y9',
      'M7',
      'U3',
      'G4',
      'S1',
    ]);
  });

  it('takes the smallest count over the flights of a connection', () => {
    const result = fromAvailability(availabilityFx, { offer: CONNECTION_S });

    expect(result.available).toBe(true);
    expect(result.seatsLeft).toBe(5);
    expect(result.classes.map((c) => [c.segmentId, c.class, c.seats, c.available])).toEqual([
      ['3', 'S', 5, true],
      ['4', 'S', 9, true],
    ]);
    expect(fromAvailability(availabilityFx, { offer: INDIGO_STOP_R })).toMatchObject({
      available: true,
      seatsLeft: 7,
      bookableSeats: 7,
    });
  });

  it('leaves seatsLeft undefined at 9, which means "9 or more" (C-9)', () => {
    const result = fromAvailability(availabilityFx, { offer: inClass(INDIGO_STOP_R, 'Y') });

    expect(result.available).toBe(true);
    expect(result.seatsLeft).toBeUndefined();
    expect(result.bookableSeats).toBe(9);
    expect(result.classes[0].seats).toBe(9);

    const connection = fromAvailability(availabilityFx, { offer: inClass(CONNECTION_S, 'Y') });
    expect(connection.available).toBe(true);
    expect(connection.seatsLeft).toBeUndefined();
    expect(connection.bookableSeats).toBe(9);
  });

  it('is unavailable when the class has fewer seats than the party seats', () => {
    // 6E2134 class R: 2 seats for 2 adults + 1 child (the lap infant needs none).
    const result = fromAvailability(availabilityFx, { offer: INDIGO_R });

    expect(result.available).toBe(false);
    expect(result.reason).toBe('sold_out');
    expect(result.seatsLeft).toBe(2);
    expect(result.classes[0]).toMatchObject({
      class: 'R',
      matched: true,
      available: false,
      seats: 2,
      reason: 'sold_out',
    });

    // The same class is enough for a party of two.
    const couple = copy(INDIGO_R);
    couple.travelerPricings = couple.travelerPricings.filter((tp) => tp.travelerType !== 'CHILD');
    expect(fromAvailability(availabilityFx, { offer: couple })).toMatchObject({
      available: true,
      seatsLeft: 2,
    });
  });

  it('treats waitlisted and on-request classes as not available', () => {
    const waitlisted = fromAvailability(availabilityFx, { offer: inClass(INDIGO_R, 'T') });
    expect(waitlisted).toMatchObject({ available: false, reason: 'waitlist' });
    expect(waitlisted.seatsLeft).toBeUndefined();
    expect(waitlisted.classes[0]).toMatchObject({
      class: 'T',
      available: false,
      closedStatus: 'WAITLIST_OPEN',
      reason: 'waitlist',
    });

    const onRequest = fromAvailability(availabilityFx, { offer: inClass(AIR_INDIA_U, 'S') });
    expect(onRequest).toMatchObject({ available: false, reason: 'on_request' });
    expect(onRequest.classes[0].closedStatus).toBe('ON_REQUEST');

    const closedList = withSegment('865', (segment) => {
      segment.availabilityClasses.find((c) => c.class === 'U').closedStatus = 'WAITLIST_CLOSED';
    });
    expect(fromAvailability(closedList, { offer: AIR_INDIA_U })).toMatchObject({
      available: false,
      reason: 'waitlist',
    });
  });

  it('maps closed segments to sold_out, schedule_changed and withdrawn', () => {
    const notAvailable = fromAvailability(availabilityFx, { offer: SPICEJET_S });
    expect(notAvailable).toMatchObject({ available: false, reason: 'sold_out' });
    expect(notAvailable.seatsLeft).toBeUndefined();
    expect(notAvailable).not.toHaveProperty('bookableSeats');
    expect(notAvailable.classes[0]).toMatchObject({
      segmentId: '8',
      matched: true,
      available: false,
      closedStatus: 'NOT_AVAILABLE',
      reason: 'sold_out',
      all: [],
    });

    const cancelled = withSegment('865', (segment) => {
      segment.closedStatus = 'CANCELLED';
    });
    expect(fromAvailability(cancelled, { offer: AIR_INDIA_U })).toMatchObject({
      available: false,
      reason: 'schedule_changed',
    });

    const departed = withSegment('865', (segment) => {
      segment.closedStatus = 'DEPARTED';
    });
    const result = fromAvailability(departed, { offer: AIR_INDIA_U });
    expect(result).toMatchObject({ available: false, reason: 'withdrawn' });
    // Open classes do not rescue a closed flight, and no count is claimed.
    expect(result.classes[0].all).toHaveLength(7);
    expect(result.seatsLeft).toBeUndefined();
  });

  it('is unavailable when a flight is missing, rescheduled or its class is not listed', () => {
    const missing = fromAvailability(availabilityFx, { offer: EXPRESS_Q });
    expect(missing).toMatchObject({ available: false, reason: 'withdrawn' });
    expect(missing.classes).toEqual([
      {
        segmentId: '6',
        sliceIndex: 0,
        class: 'Q',
        matched: false,
        available: false,
        reason: 'withdrawn',
        all: [],
      },
    ]);

    const moved = withSegment('865', (segment) => {
      segment.departure.at = '2026-11-20T08:15:00';
    });
    expect(fromAvailability(moved, { offer: AIR_INDIA_U })).toMatchObject({
      available: false,
      reason: 'schedule_changed',
    });

    const unlisted = fromAvailability(availabilityFx, { offer: inClass(AIR_INDIA_U, 'Q') });
    expect(unlisted).toMatchObject({ available: false, reason: 'sold_out' });
    expect(unlisted.classes[0]).toMatchObject({ class: 'Q', matched: true, available: false });
    expect(unlisted.classes[0]).not.toHaveProperty('seats');

    for (const empty of [{ data: [] }, {}, null, undefined, []]) {
      expect(fromAvailability(empty, { offer: AIR_INDIA_U })).toMatchObject({
        available: false,
        seatsLeft: undefined,
        reason: 'withdrawn',
      });
    }
  });

  it('needs every slice of the offer and reports the most severe reason', () => {
    // Only the outbound day is in the fixture: the return flight is not found.
    const roundtrip = fromAvailability(availabilityFx, { offer: ROUNDTRIP_2 });
    expect(roundtrip.available).toBe(false);
    expect(roundtrip.reason).toBe('withdrawn');
    expect(roundtrip.seatsLeft).toBeUndefined();
    expect(
      roundtrip.classes.map((c) => [c.segmentId, c.sliceIndex, c.matched, c.available])
    ).toEqual([
      ['2', 0, true, true],
      ['11', 1, false, false],
    ]);

    // Connection: first flight waitlisted, second cancelled → the cancellation wins.
    const both = withSegment('9811', (segment) => {
      segment.closedStatus = 'CANCELLED';
    });
    both.data[2].segments[0].availabilityClasses[1].closedStatus = 'WAITLIST_OPEN';
    const result = fromAvailability(both, { offer: CONNECTION_S });
    expect(result.classes.map((c) => c.reason)).toEqual(['waitlist', 'schedule_changed']);
    expect(result.reason).toBe('schedule_changed');
  });

  it('answers for SDK offers with their segment ids, and for combined split offers', () => {
    const session = fromSearchResponse(onewayOutFx, { sessionId: 's1', places: PLACES });
    const sdk = fromAvailability(availabilityFx, { offer: session.offers[1] });

    expect(sdk).toMatchObject({ available: true, seatsLeft: 3 });
    expect(sdk.classes[0].segmentId).toBe('s1:2:2');

    const split = fromSearchResponse(roundtripFx, { sessionId: 's1' });
    const combined = combineOffers(
      [
        split.sliceOffers[0].find((o) => o.id === 's1:10'),
        split.sliceOffers[1].find((o) => o.id === 's1:13'),
      ],
      { sessionId: 's1' }
    );
    const result = fromAvailability(availabilityFx, { offer: combined });
    expect(result.classes.map((c) => [c.segmentId, c.sliceIndex, c.matched])).toEqual([
      ['s1:10:2', 0, true],
      ['s1:13:11', 1, false],
    ]);
  });

  it('reads the spec example spelling of the class list (C-35)', () => {
    const example = copy(availabilityFx);
    for (const availability of example.data) {
      for (const segment of availability.segments) {
        if (!segment.availabilityClasses) continue;
        segment.classAvailabilities = segment.availabilityClasses.map((c) => ({
          availabilty: String(c.numberOfBookableSeats),
          class: c.class,
        }));
        delete segment.availabilityClasses;
      }
    }

    expect(fromAvailability(example, { offer: AIR_INDIA_U })).toMatchObject({
      available: true,
      seatsLeft: 3,
    });
    expect(fromAvailability(example, { offer: CONNECTION_S })).toMatchObject({
      available: true,
      seatsLeft: 5,
    });
    expect(
      fromAvailability(example, { offer: inClass(INDIGO_STOP_R, 'Y') }).seatsLeft
    ).toBeUndefined();
  });

  it('judges an offer without booking classes on its best open class', () => {
    const classless = copy(AIR_INDIA_U);
    for (const tp of classless.travelerPricings) {
      for (const d of tp.fareDetailsBySegment) delete d.class;
    }
    const result = fromAvailability(availabilityFx, { offer: classless });

    expect(result).toMatchObject({ available: true, bookableSeats: 9 });
    expect(result.seatsLeft).toBeUndefined();
    expect(result.classes[0]).not.toHaveProperty('class');

    const allClosed = withSegment('865', (segment) => {
      for (const c of segment.availabilityClasses) c.closedStatus = 'ON_REQUEST';
    });
    expect(fromAvailability(allClosed, { offer: classless })).toMatchObject({
      available: false,
      reason: 'on_request',
    });
  });

  it('accepts the unwrapped HttpResponse and the bare data array, and mutates nothing', () => {
    const response = {
      status: 200,
      data: availabilityFx.data,
      meta: { count: 5 },
      raw: availabilityFx,
    };
    const envelope = copy(availabilityFx);
    const offer = copy(AIR_INDIA_U);
    const before = snapshot([envelope, offer]);

    expect(fromAvailability(response, { offer: AIR_INDIA_U }).seatsLeft).toBe(3);
    expect(fromAvailability(response, { offer: AIR_INDIA_U }).raw).toBe(availabilityFx);
    expect(fromAvailability(availabilityFx.data, { offer: AIR_INDIA_U }).seatsLeft).toBe(3);
    fromAvailability(envelope, { offer });
    fromAvailability(envelope, { ctx: { sessionId: 'a1' } });
    expect(snapshot([envelope, offer])).toBe(before);
  });
});

// ── fromAvailability without an offer ───────────────────────────────────────────────────────────

describe('fromAvailability as unpriced slice offers', () => {
  const offers = fromAvailability(availabilityFx, { ctx: { sessionId: 'a1' } });

  it('turns every FlightAvailability into an unpriced SliceOffer', () => {
    expect(offers).toHaveLength(5);
    expect(offers.map((o) => o.id)).toEqual(['a1:1', 'a1:2', 'a1:3', 'a1:4', 'a1:5']);
    for (const [i, offer] of offers.entries()) {
      expect(offer.priced).toBe(false);
      expect(offer.sliceIndex).toBe(0);
      expect(offer).not.toHaveProperty('price');
      expect(offer).not.toHaveProperty('conditions');
      expect(offer.passengers).toEqual([]);
      expect(offer.baggage).toEqual({ items: [] });
      expect(offer.tags).toEqual([]);
      expect(offer.expiresAt).toBe('');
      expect(offer.selfTransfer).toBe(false);
      expect(offer.source).toBe('GDS');
      expect(offer.instantTicketingRequired).toBe(false);
      expect(offer.paymentCardRequired).toBe(false);
      expect(offer.slices).toHaveLength(1);
      expect(offer.raw).toBe(availabilityFx.data[i]);
    }
    expect(offers.map((o) => o.owner)).toEqual([
      { code: '6E', name: 'INDIGO' },
      { code: 'AI', name: 'AIR INDIA' },
      { code: 'AI', name: 'AIR INDIA' },
      { code: '6E', name: 'INDIGO' },
      { code: 'SG', name: 'SPICEJET' },
    ]);
  });

  it('summarises availability: open flights, best open class, closed segments', () => {
    expect(offers.map((o) => [o.available, o.reason, o.bookableSeats, o.seatsLeft])).toEqual([
      [true, undefined, 9, undefined],
      [true, undefined, 9, undefined],
      [true, undefined, 9, undefined],
      [true, undefined, 9, undefined],
      [false, 'sold_out', undefined, undefined],
    ]);

    // Fewer than nine seats in the best class is a scarcity signal.
    const scarce = withSegment('865', (segment) => {
      segment.availabilityClasses = [
        { numberOfBookableSeats: 4, class: 'J' },
        { numberOfBookableSeats: 6, class: 'Y' },
        { numberOfBookableSeats: 9, class: 'S', closedStatus: 'ON_REQUEST' },
      ];
    });
    const [, airIndia] = fromAvailability(scarce, { ctx: { sessionId: 'a1' } });
    expect(airIndia).toMatchObject({ available: true, bookableSeats: 6, seatsLeft: 6 });

    const waitlistOnly = withSegment('865', (segment) => {
      segment.availabilityClasses = [
        { numberOfBookableSeats: 1, class: 'Y', closedStatus: 'WAITLIST_OPEN' },
        { numberOfBookableSeats: 1, class: 'S', closedStatus: 'ON_REQUEST' },
      ];
    });
    expect(fromAvailability(waitlistOnly)[1]).toMatchObject({
      available: false,
      reason: 'waitlist',
    });
  });

  it('converts the schedule: one slice with its segments, stops and carriers', () => {
    const direct = offers[1].slices[0];
    expect(direct).toMatchObject({
      id: 'a1:2:0',
      departureAt: '2026-11-20T07:00:00',
      arrivalAt: '2026-11-20T09:15:00',
      durationMinutes: 135,
      stops: 0,
      dayChange: 0,
      layovers: [],
    });
    expect(direct.origin).toMatchObject({ code: 'DEL', cityCode: 'DEL', countryCode: 'IN' });
    expect(direct.destination).toMatchObject({ code: 'BOM', cityCode: 'BOM', countryCode: 'IN' });
    expect(direct.origin).not.toHaveProperty('tz');
    expect(direct.segments).toHaveLength(1);
    expect(direct.segments[0]).toMatchObject({
      id: 'a1:2:2',
      flightNumber: '865',
      marketingCarrier: { code: 'AI', name: 'AIR INDIA' },
      operatingCarrier: { code: 'AI', name: 'AIR INDIA' },
      aircraft: { code: '321', name: 'AIRBUS A321' },
      departureAt: '2026-11-20T07:00:00',
      arrivalAt: '2026-11-20T09:15:00',
      durationMinutes: 135,
      terminals: { from: '3', to: '2' },
      localTimeOnly: true,
      blacklistedInEU: false,
    });
    // No price means no fare: nothing is claimed about class, fare basis or cabin (C-10).
    expect(direct.segments[0]).not.toHaveProperty('cabin');
    expect(direct.segments[0]).not.toHaveProperty('bookingClass');
    expect(direct.segments[0]).not.toHaveProperty('fareBasis');

    const connection = offers[2].slices[0];
    expect(connection).toMatchObject({ id: 'a1:3:0', durationMinutes: 255, stops: 1 });
    expect(connection.origin.code).toBe('DEL');
    expect(connection.destination.code).toBe('BOM');
    expect(connection.segments.map((s) => [s.id, s.flightNumber, s.operatingCarrier.code])).toEqual(
      [
        ['a1:3:3', '441', 'AI'],
        ['a1:3:4', '9811', 'IX'],
      ]
    );
    expect(connection.segments[1].operatingCarrier.name).toBe('AIR INDIA EXPRESS');
    expect(connection.layovers).toHaveLength(1);
    expect(connection.layovers[0]).toMatchObject({ durationMinutes: 75, airportChange: false });
    expect(connection.layovers[0].airport.code).toBe('AMD');

    const withStop = offers[3].slices[0];
    expect(withStop.stops).toBe(0);
    expect(withStop.segments[0].technicalStops).toHaveLength(1);
    expect(withStop.segments[0].technicalStops[0]).toMatchObject({
      arrivalAt: '2026-11-20T15:15:00',
      departureAt: '2026-11-20T16:00:00',
      durationMinutes: 45,
    });
    expect(withStop.segments[0].technicalStops[0].airport.code).toBe('JAI');
  });

  it('sums the CO2 estimates the segments carry', () => {
    const withEmissions = copy(availabilityFx);
    withEmissions.data[2].segments[0].co2Emissions = [
      { weight: 90, weightUnit: 'KG', cabin: 'ECONOMY' },
    ];
    withEmissions.data[2].segments[1].co2Emissions = [
      { weight: 60.5, weightUnit: 'KG', cabin: 'ECONOMY' },
    ];
    const converted = fromAvailability(withEmissions, { ctx: { sessionId: 'a1' } });

    expect(converted[2].emissionsKg).toBe(150.5);
    expect(converted[1]).not.toHaveProperty('emissionsKg');
  });

  it('keeps the booking classes and closed status on every segment', () => {
    const segment = offers[0].slices[0].segments[0];

    expect(segment.availabilityClasses.map(omitRaw)).toEqual([
      { class: 'Y', seats: 9, available: true },
      { class: 'M', seats: 9, available: true },
      { class: 'K', seats: 4, available: true },
      { class: 'R', seats: 2, available: true },
      { class: 'T', seats: 1, available: false, closedStatus: 'WAITLIST_OPEN', reason: 'waitlist' },
    ]);
    expect(segment).not.toHaveProperty('closedStatus');
    expect(offers[4].slices[0].segments[0].closedStatus).toBe('NOT_AVAILABLE');
    expect(offers[4].slices[0].segments[0].availabilityClasses).toEqual([]);
    expect(offers[1].slices[0].segments[0].availabilityClasses[5].tourAllotment).toEqual({
      tourName: 'HOLIDAY TOUR',
      tourReference: 'HT2026',
      mode: 'FREE',
      remainingSeats: 4,
    });
  });

  it('hydrates places and attaches UTC offsets from an optional places map (C-19, C-1)', () => {
    const hydrated = fromAvailability(availabilityFx, {
      ctx: { sessionId: 'a1', places: PLACES, expiresAt: '2026-10-01T10:20:00Z' },
    });
    const slice = hydrated[2].slices[0];

    expect(slice.origin).toMatchObject({
      code: 'DEL',
      name: 'Indira Gandhi International',
      city: 'Delhi',
      cityCode: 'DEL',
      tz: 'Asia/Kolkata',
    });
    expect(slice.destination.name).toBe('Chhatrapati Shivaji Maharaj International');
    expect(slice.departureAt).toBe('2026-11-20T09:40:00+05:30');
    expect(slice.arrivalAt).toBe('2026-11-20T13:55:00+05:30');
    expect(slice.segments[1].origin.name).toBe('Ahmedabad');
    expect(slice.segments[0]).not.toHaveProperty('localTimeOnly');
    expect(slice.layovers[0].durationMinutes).toBe(75);
    expect(hydrated[3].slices[0].segments[0].technicalStops[0]).toMatchObject({
      arrivalAt: '2026-11-20T15:15:00+05:30',
    });
    expect(hydrated[3].slices[0].segments[0].technicalStops[0].airport.name).toBe('Jaipur');
    expect(hydrated[0].expiresAt).toBe('2026-10-01T10:20:00Z');
  });

  it('claims only the requested cabin and reads the slice from originDestinationId', () => {
    const business = fromAvailability(availabilityFx, {
      ctx: { sessionId: 'a1', cabin: 'business' },
    });
    expect(business[0].slices[0].segments[0].cabin).toBe('business');

    const fromParams = fromAvailability(availabilityFx, {
      ctx: { sessionId: 'a1', params: { cabin: 'economy' } },
    });
    expect(fromParams[2].slices[0].segments.map((s) => s.cabin)).toEqual(['economy', 'economy']);

    const inboundDay = copy(availabilityFx);
    inboundDay.data[1].originDestinationId = '2';
    delete inboundDay.data[2].originDestinationId;
    inboundDay.data[3].originDestinationId = 3;
    expect(fromAvailability(inboundDay).map((o) => o.sliceIndex)).toEqual([0, 1, 0, 2, 0]);
  });

  it('falls back on the context dictionaries, the meta dictionaries and unscoped ids', () => {
    const { dictionaries, ...withoutDictionaries } = availabilityFx;

    const bare = fromAvailability(withoutDictionaries);
    expect(bare.map((o) => o.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(bare[1].owner).toEqual({ code: 'AI', name: 'AI' });
    expect(bare[1].slices[0].segments[0].id).toBe('2:2');

    expect(fromAvailability(withoutDictionaries, { ctx: { dictionaries } })[1].owner.name).toBe(
      'AIR INDIA'
    );
    const response = { data: availabilityFx.data, meta: { count: 5, dictionaries } };
    expect(fromAvailability(response)[4].owner.name).toBe('SPICEJET');
    expect(fromAvailability(availabilityFx.data)[0].owner).toEqual({ code: '6E', name: '6E' });
  });

  it('returns [] for an empty or missing answer', () => {
    for (const empty of [{ data: [] }, {}, null, undefined, [], 'x']) {
      expect(fromAvailability(empty)).toEqual([]);
      expect(fromAvailability(empty, {})).toEqual([]);
      expect(fromAvailability(empty, { offer: null })).toEqual([]);
    }
  });
});
