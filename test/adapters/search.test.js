// Tests for src/adapters/amadeus/search.js (docs/BACKEND-MAPPING.md §2.2, §3.1 – 3.8, C-1, C-6,
// C-8 … C-19): the search request builders (POST body validated against GetFlightOffersQuery, the GET
// fast path, flexible dates, nearby alternatives, `searchRequestIssues`) and the converters from
// `FlightOffer`s to sessions, offers, slices, segments, prices, baggage, fare rules and the date grid,
// plus the fan-out merge and the signature matcher. Pure functions over the JSON fixtures: no
// network, no DOM, no clock, no timers; the travel year is read from the fixtures, never pinned, and
// durations are never expected from the wall clocks of two airports.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  toSearchRequest,
  toQuickSearchQuery,
  toFlexibleDatesRequest,
  toNearbyRequests,
  fromSearchResponse,
  fromFlightOffer,
  fromItinerary,
  fromSegment,
  fromPrice,
  fromTravelerPricings,
  fromBaggage,
  fromFareRules,
  fromAmenities,
  toDateGrid,
  matchOfferSignature,
  mergeOneWaySearches,
  searchRequestIssues,
} from '../../src/adapters/amadeus/search.js';
import { ValidationError } from '../../src/errors/index.js';
import { expectValid, loadSpec, validateAgainst } from '../helpers/swagger.js';

const SEARCH = 'FlightOffersSearch';
const QUERY = 'GetFlightOffersQuery';
// Each schema check compiles the spec; give it room on a shared machine.
const SLOW = { timeout: 60_000 };

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, '../../src/mock/fixtures/amadeus');
const load = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const roundtripFx = load('search-roundtrip.json');
const internationalFx = load('search-international.json');
const multicityFx = load('search-multicity.json');
const onewayOutFx = load('search-oneway-out.json');
const onewayInFx = load('search-oneway-in.json');

// The fixtures keep their travel dates ahead of the calendar, so their year moves: read it from the
// fixture and build every date of this file on it instead of pinning one.
const Y = roundtripFx.data[0].itineraries[0].segments[0].departure.at.slice(0, 4);

const snapshot = (v) => JSON.stringify(v);
const omit = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
const inr = (amount) => ({ amount, currency: 'INR' });
const rawById = (fx, id) => fx.data.find((o) => o.id === id);
const byId = (list, id) => list.find((o) => o.id === id);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

/** Run `fn`, return the `ValidationError` it throws (fails when it does not throw one). */
function validationError(fn) {
  let error;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(ValidationError);
  return error;
}

const issueKeys = (error) => error.issues.map((i) => `${i.path}:${i.code}`);

// ── params ──────────────────────────────────────────────────────────────────────────────────────

const ONE_WAY = {
  tripType: 'one_way',
  slices: [{ origin: 'DEL', destination: 'BOM', date: `${Y}-11-20` }],
  passengers: { adults: 1, children: 0, infants: 0 },
  cabin: 'economy',
};

const ROUND_TRIP = {
  tripType: 'round_trip',
  slices: [
    { origin: 'DEL', destination: 'BOM', date: `${Y}-11-20` },
    { origin: 'BOM', destination: 'DEL', date: `${Y}-11-27` },
  ],
  passengers: { adults: 2, children: 1, infants: 1 },
  cabin: 'economy',
};

const MULTI_CITY = {
  tripType: 'multi_city',
  slices: [
    { origin: 'DEL', destination: 'BLR', date: `${Y}-12-01` },
    { origin: 'BLR', destination: 'HYD', date: `${Y}-12-04` },
    { origin: 'HYD', destination: 'DEL', date: `${Y}-12-07` },
  ],
  passengers: { adults: 1, children: 0, infants: 0 },
  cabin: 'business',
};

const INTERNATIONAL = {
  tripType: 'round_trip',
  slices: [
    { origin: 'DEL', destination: 'LHR', date: `${Y}-12-10` },
    { origin: 'LHR', destination: 'DEL', date: `${Y}-12-20` },
  ],
  passengers: { adults: 1, children: 0, infants: 0 },
  cabin: 'economy',
};

const INDIA_PLACES = {
  DEL: {
    code: 'DEL',
    type: 'airport',
    name: 'Indira Gandhi International',
    city: 'Delhi',
    cityCode: 'DEL',
    country: 'India',
    countryCode: 'IN',
    tz: 'Asia/Kolkata',
  },
  BOM: { code: 'BOM', type: 'airport', name: 'Chhatrapati Shivaji Maharaj', tz: 'Asia/Kolkata' },
  AMD: { code: 'AMD', type: 'airport', name: 'Sardar Vallabhbhai Patel', tz: 'Asia/Kolkata' },
};

const WORLD_TZ = {
  DEL: 'Asia/Kolkata',
  DXB: 'Asia/Dubai',
  AUH: 'Asia/Dubai',
  DOH: 'Asia/Qatar',
  LHR: 'Europe/London',
};

// ── toSearchRequest ─────────────────────────────────────────────────────────────────────────────

describe('toSearchRequest', () => {
  it(
    'builds the one-way body with the always-on criteria and validates against the swagger',
    SLOW,
    () => {
      const body = toSearchRequest(ONE_WAY);
      expect(body).toEqual({
        originDestinations: [
          {
            id: '1',
            originLocationCode: 'DEL',
            destinationLocationCode: 'BOM',
            departureDateTimeRange: { date: `${Y}-11-20` },
          },
        ],
        travelers: [{ id: '1', travelerType: 'ADULT', fareOptions: ['STANDARD'] }],
        sources: ['GDS'],
        searchCriteria: {
          maxFlightOffers: 250,
          maxUpsellOffers: 0,
          addOneWayOffers: true,
          additionalInformation: {
            chargeableCheckedBags: true,
            brandedFares: true,
            fareRules: true,
          },
          flightFilters: {
            cabinRestrictions: [
              { cabin: 'ECONOMY', coverage: 'ALL_SEGMENTS', originDestinationIds: ['1'] },
            ],
          },
        },
      });
      expectValid(SEARCH, QUERY, body);
    }
  );

  it('maps a round trip with a child and a held infant (C-6) and validates', SLOW, () => {
    const body = toSearchRequest({ ...ROUND_TRIP, currency: 'inr' });
    expect(body.currencyCode).toBe('INR');
    expect(
      body.originDestinations.map((od) => [
        od.id,
        od.originLocationCode,
        od.destinationLocationCode,
      ])
    ).toEqual([
      ['1', 'DEL', 'BOM'],
      ['2', 'BOM', 'DEL'],
    ]);
    expect(body.originDestinations[1].departureDateTimeRange).toEqual({ date: `${Y}-11-27` });
    expect(body.travelers).toEqual([
      { id: '1', travelerType: 'ADULT', fareOptions: ['STANDARD'] },
      { id: '2', travelerType: 'ADULT', fareOptions: ['STANDARD'] },
      { id: '3', travelerType: 'CHILD', fareOptions: ['STANDARD'] },
      { id: '4', travelerType: 'HELD_INFANT', associatedAdultId: '1', fareOptions: ['STANDARD'] },
    ]);
    expect(body.searchCriteria.flightFilters.cabinRestrictions).toEqual([
      { cabin: 'ECONOMY', coverage: 'ALL_SEGMENTS', originDestinationIds: ['1', '2'] },
    ]);
    expect(body.searchCriteria.addOneWayOffers).toBe(true);
    expectValid(SEARCH, QUERY, body);
  });

  it('sends addOneWayOffers unless the result mode is combined (per_slice is the default, C-8)', () => {
    expect(toSearchRequest(ROUND_TRIP).searchCriteria.addOneWayOffers).toBe(true);
    expect(
      toSearchRequest({ ...ROUND_TRIP, resultMode: 'per_slice' }).searchCriteria.addOneWayOffers
    ).toBe(true);
    expect(
      toSearchRequest({ ...ROUND_TRIP, resultMode: 'combined' }).searchCriteria.addOneWayOffers
    ).toBe(false);
    expect(
      toSearchRequest(ROUND_TRIP, { resultMode: 'combined' }).searchCriteria.addOneWayOffers
    ).toBe(false);
    // The params win over the configured default.
    expect(
      toSearchRequest({ ...ROUND_TRIP, resultMode: 'per_slice' }, { resultMode: 'combined' })
        .searchCriteria.addOneWayOffers
    ).toBe(true);
  });

  it('maps a three-leg multi-city trip with mixed cabins allowed and validates', SLOW, () => {
    const body = toSearchRequest({ ...MULTI_CITY, allowMixedCabin: true });
    expect(body.originDestinations).toEqual([
      {
        id: '1',
        originLocationCode: 'DEL',
        destinationLocationCode: 'BLR',
        departureDateTimeRange: { date: `${Y}-12-01` },
      },
      {
        id: '2',
        originLocationCode: 'BLR',
        destinationLocationCode: 'HYD',
        departureDateTimeRange: { date: `${Y}-12-04` },
      },
      {
        id: '3',
        originLocationCode: 'HYD',
        destinationLocationCode: 'DEL',
        departureDateTimeRange: { date: `${Y}-12-07` },
      },
    ]);
    expect(body.searchCriteria.flightFilters.cabinRestrictions).toEqual([
      { cabin: 'BUSINESS', coverage: 'MOST_SEGMENTS', originDestinationIds: ['1', '2', '3'] },
    ]);
    expectValid(SEARCH, QUERY, body);
  });

  it('numbers every passenger type and ties each held infant to its own adult', SLOW, () => {
    const body = toSearchRequest({
      ...ONE_WAY,
      passengers: {
        adults: 2,
        children: 1,
        infants: 2,
        infantsSeated: 1,
        youth: 1,
        seniors: 1,
        childAges: [7],
      },
    });
    expect(body.travelers.map((t) => [t.id, t.travelerType, t.associatedAdultId])).toEqual([
      ['1', 'ADULT', undefined],
      ['2', 'ADULT', undefined],
      ['3', 'CHILD', undefined],
      ['4', 'HELD_INFANT', '1'],
      ['5', 'HELD_INFANT', '2'],
      ['6', 'SEATED_INFANT', undefined],
      ['7', 'YOUNG', undefined],
      ['8', 'SENIOR', undefined],
    ]);
    expect(snapshot(body)).not.toContain('childAges');
    expectValid(SEARCH, QUERY, body);
  });

  it('accepts the Amadeus maximum of 9 seated travelers plus 9 lap infants', SLOW, () => {
    const body = toSearchRequest({
      ...ONE_WAY,
      passengers: { adults: 9, children: 0, infants: 9 },
    });
    expect(body.travelers).toHaveLength(18);
    expect(body.travelers[17]).toEqual({
      id: '18',
      travelerType: 'HELD_INFANT',
      associatedAdultId: '9',
      fareOptions: ['STANDARD'],
    });
    expectValid(SEARCH, QUERY, body);
  });

  it('rejects impossible passenger mixes with ValidationError issues', () => {
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest({ ...ONE_WAY, passengers: { adults: 1, children: 0, infants: 2 } })
        )
      )
    ).toEqual(['passengers.infants:infants_exceed_adults']);
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest({ ...ONE_WAY, passengers: { adults: 6, children: 4, infants: 0 } })
        )
      )
    ).toEqual(['passengers:max_seated']);
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest({ ...ONE_WAY, passengers: { adults: 0, children: 0, infants: 0 } })
        )
      )
    ).toEqual(['passengers:required']);
    // Bootstrap limits may only narrow the Amadeus caps.
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest(
            { ...ONE_WAY, passengers: { adults: 3, children: 2, infants: 1 } },
            { limits: { maxSeated: 4, maxTotal: 5 } }
          )
        )
      )
    ).toEqual(['passengers:max_seated', 'passengers:max_total']);
    expect(
      toSearchRequest(
        { ...ONE_WAY, passengers: { adults: 9, children: 0, infants: 0 } },
        { limits: { maxSeated: 50 } }
      ).travelers
    ).toHaveLength(9);
  });

  it(
    'maps directOnly, maxStops and allowSelfTransfer to the connection restriction (C-12)',
    SLOW,
    () => {
      const direct = toSearchRequest({ ...ROUND_TRIP, directOnly: true, maxStops: 2 });
      expect(direct.searchCriteria.flightFilters.connectionRestriction).toEqual({
        maxNumberOfConnections: 0,
      });
      expectValid(SEARCH, QUERY, direct);

      expect(
        toSearchRequest({ ...ROUND_TRIP, maxStops: 1 }).searchCriteria.flightFilters
          .connectionRestriction
      ).toEqual({ maxNumberOfConnections: 1 });
      expect(
        toSearchRequest({ ...ROUND_TRIP, maxStops: 5, allowSelfTransfer: true }).searchCriteria
          .flightFilters.connectionRestriction
      ).toEqual({ maxNumberOfConnections: 2, airportChangeAllowed: true });
      expect(
        toSearchRequest({ ...ROUND_TRIP, allowSelfTransfer: false }).searchCriteria.flightFilters
          .connectionRestriction
      ).toEqual({ airportChangeAllowed: false });
      expect(
        toSearchRequest(ROUND_TRIP).searchCriteria.flightFilters.connectionRestriction
      ).toBeUndefined();
    }
  );

  it(
    'maps airlines include / exclude and expanded alliances to carrier restrictions (C-15)',
    SLOW,
    () => {
      const body = toSearchRequest(
        {
          ...ROUND_TRIP,
          airlines: { include: ['ai', '6E', 'AI'], exclude: ['sg'] },
          alliances: ['Star Alliance'],
        },
        { alliances: { 'star alliance': ['LH', 'AI', 'SQ'] } }
      );
      expect(body.searchCriteria.flightFilters.carrierRestrictions).toEqual({
        includedCarrierCodes: ['AI', '6E', 'LH', 'SQ'],
        excludedCarrierCodes: ['SG'],
      });
      expectValid(SEARCH, QUERY, body);

      const excludeOnly = toSearchRequest({ ...ROUND_TRIP, airlines: { exclude: ['IX'] } });
      expect(excludeOnly.searchCriteria.flightFilters.carrierRestrictions).toEqual({
        excludedCarrierCodes: ['IX'],
      });
      // Alliances are expanded by the caller: without a table they add nothing.
      expect(
        toSearchRequest({ ...ROUND_TRIP, alliances: ['oneworld'] }).searchCriteria.flightFilters
          .carrierRestrictions
      ).toBeUndefined();

      const error = validationError(() =>
        toSearchRequest({ ...ROUND_TRIP, airlines: { include: ['AIR', 'A'], exclude: ['6E'] } })
      );
      expect(issueKeys(error)).toEqual(['airlines.include:invalid_carrier']);
      expect(error.issues[0].params).toEqual({ bad: ['AIR', 'A'] });
      const many = Array.from(
        { length: 100 },
        (_, i) => `${String.fromCharCode(65 + (i % 26))}${i % 10}`
      );
      expect(
        issueKeys(
          validationError(() => toSearchRequest({ ...ROUND_TRIP, airlines: { exclude: many } }))
        )
      ).toEqual(['airlines.exclude:too_many']);
    }
  );

  it('omits the cabin restriction when no cabin is asked for (C-10)', SLOW, () => {
    const noCabin = omit(ROUND_TRIP, 'cabin');
    const body = toSearchRequest(noCabin);
    expect(body.searchCriteria.flightFilters).toBeUndefined();
    expectValid(SEARCH, QUERY, body);
    expect(
      toSearchRequest({ ...ROUND_TRIP, cabin: 'premium_economy' }).searchCriteria.flightFilters
        .cabinRestrictions[0].cabin
    ).toBe('PREMIUM_ECONOMY');
  });

  it(
    'maps fare types to traveler types, corporate pricing options and STANDARD (C-11)',
    SLOW,
    () => {
      const student = toSearchRequest({ ...ROUND_TRIP, fareTypes: ['student'] });
      expect(student.travelers.map((t) => t.travelerType)).toEqual([
        'STUDENT',
        'STUDENT',
        'CHILD',
        'HELD_INFANT',
      ]);
      expect(student.travelers[0].fareOptions).toBeUndefined();
      expect(student.travelers[3].associatedAdultId).toBe('1');
      expectValid(SEARCH, QUERY, student);

      expect(toSearchRequest({ ...ONE_WAY, fareTypes: ['senior'] }).travelers[0].travelerType).toBe(
        'SENIOR'
      );
      expect(toSearchRequest({ ...ONE_WAY, fareTypes: ['youth'] }).travelers[0].travelerType).toBe(
        'YOUNG'
      );

      const corporate = toSearchRequest(
        { ...ONE_WAY, fareTypes: ['regular', 'corporate'], corporateCodes: ['abc123'] },
        { corporateCodes: ['XYZ789', 'ABC123'] }
      );
      expect(corporate.searchCriteria.pricingOptions).toEqual({
        fareType: ['CORPORATE'],
        corporateCodes: ['ABC123', 'XYZ789'],
      });
      expect(corporate.travelers[0].fareOptions).toEqual(['STANDARD']);
      expectValid(SEARCH, QUERY, corporate);
      expect(
        issueKeys(
          validationError(() =>
            toSearchRequest({ ...ONE_WAY, fareTypes: ['corporate'], corporateCodes: ['TOOLONG1'] })
          )
        )
      ).toEqual(['corporateCodes:invalid_corporate_code']);

      // No Amadeus equivalent: dropped, the search runs as a regular one.
      const unsupported = toSearchRequest({ ...ONE_WAY, fareTypes: ['armed_forces', 'doctor'] });
      expect(unsupported.travelers).toEqual([
        { id: '1', travelerType: 'ADULT', fareOptions: ['STANDARD'] },
      ]);
      expect(unsupported.searchCriteria.pricingOptions).toBeUndefined();
      // A hostile fare type never resolves through the prototype chain.
      expect(
        toSearchRequest({ ...ONE_WAY, fareTypes: ['constructor'] }).travelers[0].travelerType
      ).toBe('ADULT');
    }
  );

  it('maps refundableOnly and baggageIncluded to pricing options', SLOW, () => {
    const body = toSearchRequest({ ...ROUND_TRIP, refundableOnly: true, baggageIncluded: true });
    expect(body.searchCriteria.pricingOptions).toEqual({
      refundableFare: true,
      includedCheckedBagsOnly: true,
    });
    expectValid(SEARCH, QUERY, body);
    expect(
      toSearchRequest({ ...ROUND_TRIP, refundableOnly: false, baggageIncluded: false })
        .searchCriteria.pricingOptions
    ).toBeUndefined();
  });

  it('maps flexDays and the time window to the symmetric Amadeus ranges', SLOW, () => {
    const body = toSearchRequest({
      ...ROUND_TRIP,
      slices: [
        { ...ROUND_TRIP.slices[0], flexDays: 2, timeWindow: { from: '06:00', to: '12:00' } },
        { ...ROUND_TRIP.slices[1], timeWindow: { from: '18:00' } },
      ],
    });
    // 06:00–12:00 is 09:00 ± 3 h; an open end means midnight: 18:00–24:00 is 21:00 ± 3 h.
    expect(body.originDestinations[0].departureDateTimeRange).toEqual({
      date: `${Y}-11-20`,
      dateWindow: 'I2D',
      time: '09:00:00',
      timeWindow: '3H',
    });
    expect(body.originDestinations[1].departureDateTimeRange).toEqual({
      date: `${Y}-11-27`,
      time: '21:00:00',
      timeWindow: '3H',
    });
    expectValid(SEARCH, QUERY, body);

    const range = (timeWindow) =>
      toSearchRequest({ ...ONE_WAY, slices: [{ ...ONE_WAY.slices[0], timeWindow }] })
        .originDestinations[0].departureDateTimeRange;
    expect(range({ from: '00:00', to: '24:00' })).toMatchObject({
      time: '12:00:00',
      timeWindow: '12H',
    });
    expect(range({ to: '06:30' })).toMatchObject({ time: '03:15:00', timeWindow: '4H' });
    expect(range({ from: '10:00', to: '10:30' })).toMatchObject({
      time: '10:15:00',
      timeWindow: '1H',
    });
    expect(range({})).toEqual({ date: `${Y}-11-20` });

    const slice = (extra) => ({ ...ONE_WAY, slices: [{ ...ONE_WAY.slices[0], ...extra }] });
    expect(
      issueKeys(validationError(() => toSearchRequest(slice({ timeWindow: { from: '25:00' } }))))
    ).toEqual(['slices[0].timeWindow:invalid_time']);
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest(slice({ timeWindow: { from: '12:00', to: '09:00' } }))
        )
      )
    ).toEqual(['slices[0].timeWindow:invalid_range']);
    expect(issueKeys(validationError(() => toSearchRequest(slice({ flexDays: 4 }))))).toEqual([
      'slices[0].flexDays:max',
    ]);
  });

  it('maps nearby airports to radii and validates', SLOW, () => {
    const nearby = toSearchRequest({ ...ROUND_TRIP, includeNearby: true });
    expect(nearby.originDestinations.map((od) => [od.originRadius, od.destinationRadius])).toEqual([
      [100, 100],
      [100, 100],
    ]);
    expectValid(SEARCH, QUERY, nearby);

    const radius = (params, options) =>
      toSearchRequest({ ...ONE_WAY, ...params }, options).originDestinations[0].originRadius;
    expect(radius({ includeNearby: true, nearbyRadiusKm: 250 })).toBe(250);
    expect(radius({ nearbyRadiusKm: 80 })).toBe(80);
    expect(radius({ includeNearby: true, nearbyRadiusKm: 900 })).toBe(300);
    expect(radius({ includeNearby: true }, { limits: { nearbyRadiusKm: 150 } })).toBe(150);
    expect(radius({ includeNearby: false, nearbyRadiusKm: 80 })).toBeUndefined();
    expect(radius({})).toBeUndefined();
  });

  it('drops flexDays and the time window next to a nearby radius (§2.2, C-13)', SLOW, () => {
    const flexParams = {
      ...ROUND_TRIP,
      includeNearby: true,
      slices: [{ ...ROUND_TRIP.slices[0], flexDays: 2 }, ROUND_TRIP.slices[1]],
    };
    const flex = toSearchRequest(flexParams);
    // The radius wins: no window is sent, so the body is one Amadeus accepts.
    expect(flex.originDestinations.map((od) => od.departureDateTimeRange)).toEqual([
      { date: `${Y}-11-20` },
      { date: `${Y}-11-27` },
    ]);
    expect(flex.originDestinations.map((od) => od.originRadius)).toEqual([100, 100]);
    expectValid(SEARCH, QUERY, flex);
    // What was dropped is named, for search.validate to reject.
    expect(searchRequestIssues(flexParams)).toEqual([
      {
        path: 'slices[0].flexDays',
        code: 'incompatible',
        message: 'flexDays cannot be combined with nearby airports',
      },
    ]);

    const bothParams = {
      ...ONE_WAY,
      nearbyRadiusKm: 120,
      slices: [{ ...ONE_WAY.slices[0], flexDays: 1, timeWindow: { from: '06:00', to: '12:00' } }],
    };
    expect(toSearchRequest(bothParams).originDestinations[0]).toEqual({
      id: '1',
      originLocationCode: 'DEL',
      destinationLocationCode: 'BOM',
      departureDateTimeRange: { date: `${Y}-11-20` },
      originRadius: 120,
      destinationRadius: 120,
    });
    expect(issueKeys({ issues: searchRequestIssues(bothParams) })).toEqual([
      'slices[0].flexDays:incompatible',
      'slices[0].timeWindow:incompatible',
    ]);
    // A dropped window must still be well formed: garbage is never waved through.
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest({
            ...ONE_WAY,
            includeNearby: true,
            slices: [{ ...ONE_WAY.slices[0], flexDays: 9, timeWindow: { from: '25:00' } }],
          })
        )
      )
    ).toEqual(['slices[0].flexDays:max', 'slices[0].timeWindow:invalid_time']);
    // Switching nearby off lifts the conflict.
    const off = {
      ...ONE_WAY,
      includeNearby: false,
      nearbyRadiusKm: 120,
      slices: [{ ...ONE_WAY.slices[0], flexDays: 1 }],
    };
    expect(toSearchRequest(off).originDestinations[0].departureDateTimeRange.dateWindow).toBe(
      'I1D'
    );
    expect(searchRequestIssues(off)).toEqual([]);
  });

  it('names what the request drops: fare types, windows, unknown alliances', () => {
    expect(searchRequestIssues(ROUND_TRIP)).toEqual([]);
    expect(searchRequestIssues({ ...ROUND_TRIP, fareTypes: ['regular', 'Student'] })).toEqual([]);
    const params = deepFreeze({
      ...ROUND_TRIP,
      fareTypes: ['regular', 'armed_forces', 'DOCTOR', 'seaman', 7],
      alliances: ['Star Alliance', 'skyteam'],
      includeNearby: true,
      slices: [
        { ...ROUND_TRIP.slices[0], timeWindow: { from: null, to: '' } },
        { ...ROUND_TRIP.slices[1], timeWindow: { to: '12:00' } },
      ],
    });
    const options = deepFreeze({ alliances: { 'star alliance': ['LH', 'AI'] } });
    const issues = searchRequestIssues(params, options);
    expect(issues.map((i) => [i.path, i.code, i.params])).toEqual([
      ['fareTypes[1]', 'fare_type_unsupported', { fareType: 'armed_forces' }],
      ['fareTypes[2]', 'fare_type_unsupported', { fareType: 'DOCTOR' }],
      ['fareTypes[3]', 'fare_type_unsupported', { fareType: 'seaman' }],
      ['fareTypes[4]', 'fare_type_unsupported', { fareType: 7 }],
      ['slices[1].timeWindow', 'incompatible', undefined],
      ['alliances[1]', 'alliance_unknown', { alliance: 'skyteam' }],
    ]);
    expect(issues.every((i) => typeof i.message === 'string' && i.message.length > 0)).toBe(true);
    // The body is built from the same reading: unknown fare types leave a regular search behind.
    const body = toSearchRequest(params, options);
    expect(body.travelers.every((t) => t.fareOptions?.[0] === 'STANDARD')).toBe(true);
    expect(body.travelers[0].travelerType).toBe('ADULT');
    expect(body.searchCriteria.flightFilters.carrierRestrictions).toEqual({
      includedCarrierCodes: ['LH', 'AI'],
    });
    // Without an expansion table the caller has expanded the alliances itself (C-15): no finding.
    expect(searchRequestIssues({ ...ROUND_TRIP, alliances: ['skyteam'] })).toEqual([]);
    for (const junk of [undefined, null, 'x', 7, []]) {
      expect(searchRequestIssues(junk, junk)).toEqual([]);
    }
  });

  it('reports an unknown cabin or content source instead of sending it', SLOW, () => {
    const cabinOf = (cabin) =>
      toSearchRequest({ ...ONE_WAY, cabin }).searchCriteria.flightFilters?.cabinRestrictions[0]
        .cabin;
    expect(cabinOf('Premium Economy')).toBe('PREMIUM_ECONOMY');
    expect(cabinOf('premium-economy')).toBe('PREMIUM_ECONOMY');
    expect(cabinOf('FIRST')).toBe('FIRST');
    expect(cabinOf(null)).toBeUndefined();
    expect(cabinOf('')).toBeUndefined();
    for (const cabin of ['coach', 5, 'constructor', {}]) {
      const error = validationError(() => toSearchRequest({ ...ONE_WAY, cabin }));
      expect(issueKeys(error)).toEqual(['cabin:invalid_cabin']);
      expect(error.issues[0].params).toEqual({ value: cabin });
      expect(issueKeys(validationError(() => toQuickSearchQuery({ ...ONE_WAY, cabin })))).toEqual([
        'cabin:invalid_cabin',
      ]);
    }
    const sources = validationError(() =>
      toSearchRequest({ ...ONE_WAY, sources: ['gds', 'sabre', 7, 'XX'] })
    );
    expect(issueKeys(sources)).toEqual(['sources:invalid_source']);
    expect(sources.issues[0].params).toEqual({ bad: ['SABRE', 'XX'] });
    expect(() => toSearchRequest(ONE_WAY, { sources: ['amadeus'] })).toThrow(ValidationError);
    const all = toSearchRequest(ONE_WAY, { sources: ['GDS', 'LTC', 'PYTON', 'EAC', 'NDC'] });
    expect(all.sources).toEqual(['GDS', 'LTC', 'PYTON', 'EAC', 'NDC']);
    expectValid(SEARCH, QUERY, all);
  });

  it('wants the slices in chronological order and reads null bounds as open', () => {
    const backwards = validationError(() =>
      toSearchRequest({
        ...MULTI_CITY,
        slices: [MULTI_CITY.slices[0], MULTI_CITY.slices[2], MULTI_CITY.slices[1]],
      })
    );
    expect(issueKeys(backwards)).toEqual(['slices[2].date:not_chronological']);
    expect(backwards.issues[0].params).toEqual({ date: `${Y}-12-04`, previous: `${Y}-12-07` });
    // A same-day return is in order.
    const sameDay = toSearchRequest({
      ...ROUND_TRIP,
      slices: [ROUND_TRIP.slices[0], { ...ROUND_TRIP.slices[1], date: ROUND_TRIP.slices[0].date }],
    });
    expect(sameDay.originDestinations).toHaveLength(2);
    expect(
      issueKeys(
        validationError(() =>
          toQuickSearchQuery({
            ...ROUND_TRIP,
            slices: [ROUND_TRIP.slices[0], { ...ROUND_TRIP.slices[1], date: `${Y}-11-19` }],
          })
        )
      )
    ).toEqual(['slices[1].date:not_chronological']);

    const range = (timeWindow) =>
      toSearchRequest({ ...ONE_WAY, slices: [{ ...ONE_WAY.slices[0], timeWindow }] })
        .originDestinations[0].departureDateTimeRange;
    // JSON and URL round trips turn a missing bound into null or '': still an open bound.
    expect(range({ from: null, to: '10:00' })).toEqual({
      date: `${Y}-11-20`,
      time: '05:00:00',
      timeWindow: '5H',
    });
    expect(range({ from: '18:00', to: '' })).toMatchObject({ time: '21:00:00', timeWindow: '3H' });
    expect(range({ from: null, to: null })).toEqual({ date: `${Y}-11-20` });
    // The window is centred: ±timeWindow around `time` covers exactly from..to, never before it.
    expect(range({ from: '06:00', to: '10:00' })).toMatchObject({
      time: '08:00:00',
      timeWindow: '2H',
    });
    expect(
      toQuickSearchQuery({
        ...ONE_WAY,
        slices: [{ ...ONE_WAY.slices[0], timeWindow: { from: null, to: '' } }],
      }).departureDate
    ).toBe(`${Y}-11-20`);
  });

  it(
    'takes sources, offer caps, upsells and the currency from params, options and limits',
    SLOW,
    () => {
      const body = toSearchRequest(
        { ...ROUND_TRIP, sources: ['ndc', 'GDS', 'ndc'] },
        { sources: ['LTC'], limits: { maxFlightOffers: 100 }, maxUpsellOffers: 3, currency: 'eur' }
      );
      expect(body.sources).toEqual(['NDC', 'GDS']);
      expect(body.currencyCode).toBe('EUR');
      expect(body.searchCriteria.maxFlightOffers).toBe(100);
      expect(body.searchCriteria.maxUpsellOffers).toBe(3);
      expectValid(SEARCH, QUERY, body);

      expect(toSearchRequest(ROUND_TRIP, { sources: ['GDS', 'LTC'] }).sources).toEqual([
        'GDS',
        'LTC',
      ]);
      expect(toSearchRequest(ROUND_TRIP, { sources: [] }).sources).toEqual(['GDS']);
      expect(toSearchRequest(ROUND_TRIP).currencyCode).toBeUndefined();
      expect(
        toSearchRequest({ ...ROUND_TRIP, currency: 'INR' }, { currency: 'EUR' }).currencyCode
      ).toBe('INR');
      const capped = toSearchRequest(ROUND_TRIP, {
        limits: { maxFlightOffers: 9999 },
        maxUpsellOffers: 12,
      });
      expect(capped.searchCriteria.maxFlightOffers).toBe(250);
      expect(capped.searchCriteria.maxUpsellOffers).toBe(6);

      // The per-traveler price cap is a server-side pre-filter on both paths; junk is not a cap.
      const priced = toSearchRequest(ROUND_TRIP, { maxPrice: '20000.9' });
      expect(priced.searchCriteria.maxPrice).toBe(20000);
      expectValid(SEARCH, QUERY, priced);
      for (const maxPrice of [0, -5, 'cheap', null, NaN]) {
        expect(toSearchRequest(ROUND_TRIP, { maxPrice }).searchCriteria).not.toHaveProperty(
          'maxPrice'
        );
        expect(toQuickSearchQuery(ONE_WAY, { maxPrice })).not.toHaveProperty('maxPrice');
      }
    }
  );

  it('maps via points to connection points and never sends client-side-only params', SLOW, () => {
    const body = toSearchRequest({
      ...ROUND_TRIP,
      via: { include: ['amd'], exclude: ['JAI', 'HYD'] },
      maxDurationMinutes: 600,
      context: { bookingId: 'b1' },
    });
    for (const od of body.originDestinations) {
      expect(od.includedConnectionPoints).toEqual(['AMD']);
      expect(od.excludedConnectionPoints).toEqual(['JAI', 'HYD']);
    }
    expect(snapshot(body)).not.toMatch(/maxDurationMinutes|maxFlightTime|context|bookingId/);
    expectValid(SEARCH, QUERY, body);
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest({
            ...ROUND_TRIP,
            via: { include: ['AMD', 'JAI', 'HYD'], exclude: ['X1'] },
          })
        )
      )
    ).toEqual(['via.include:too_many', 'via.exclude:invalid_iata']);
  });

  it('rejects missing or malformed slices with every issue listed', () => {
    expect(issueKeys(validationError(() => toSearchRequest({ ...ONE_WAY, slices: [] })))).toEqual([
      'slices:required',
    ]);
    const bad = validationError(() =>
      toSearchRequest({
        ...ONE_WAY,
        slices: [{ origin: 'DELHI', destination: '', date: '20/11/2026' }],
      })
    );
    expect(issueKeys(bad)).toEqual([
      'slices[0].origin:invalid_iata',
      'slices[0].destination:invalid_iata',
      'slices[0].date:invalid_date',
    ]);
    const seven = Array.from({ length: 7 }, () => ONE_WAY.slices[0]);
    expect(
      issueKeys(validationError(() => toSearchRequest({ ...ONE_WAY, slices: seven })))
    ).toEqual(['slices:too_many']);
    expect(
      issueKeys(validationError(() => toSearchRequest(MULTI_CITY, { limits: { maxLegs: 2 } })))
    ).toEqual(['slices:too_many']);
    expect(() => toSearchRequest(undefined)).toThrow(ValidationError);
    // A well-formed string that is no calendar day, and a currency that is no ISO code.
    expect(
      issueKeys(
        validationError(() =>
          toSearchRequest({
            ...ONE_WAY,
            slices: [{ ...ONE_WAY.slices[0], date: `${Y}-02-30` }],
            currency: 'rupees',
          })
        )
      )
    ).toEqual(['slices[0].date:invalid_date', 'currency:invalid_currency']);
    expect(
      toSearchRequest({ ...ONE_WAY, slices: [{ ...ONE_WAY.slices[0], date: '2028-02-29' }] })
        .originDestinations[0].departureDateTimeRange.date
    ).toBe('2028-02-29');
  });

  it('normalises codes and dates without mutating the params', () => {
    const params = deepFreeze({
      ...ROUND_TRIP,
      slices: [
        { origin: ' del ', destination: 'bom', date: `${Y}-11-20T00:00:00.000Z` },
        { origin: 'bom', destination: 'del', date: `${Y}-11-27` },
      ],
      airlines: { include: ['ai'] },
      via: { include: ['amd'] },
      fareTypes: ['Regular'],
    });
    const before = snapshot(params);
    const body = toSearchRequest(params, deepFreeze({ sources: ['gds'], limits: {} }));
    expect(snapshot(params)).toBe(before);
    expect(body.originDestinations[0]).toMatchObject({
      originLocationCode: 'DEL',
      destinationLocationCode: 'BOM',
      departureDateTimeRange: { date: `${Y}-11-20` },
    });
    expect(body.sources).toEqual(['GDS']);
  });
});

// ── toQuickSearchQuery ──────────────────────────────────────────────────────────────────────────

/** Check a GET query against the `in: query` parameters the swagger declares for the operation. */
function expectValidQuery(query) {
  const spec = loadSpec(SEARCH);
  const declared = spec.paths['/shopping/flight-offers'].get.parameters.filter(
    (p) => p.in === 'query'
  );
  const byName = new Map(declared.map((p) => [p.name, p]));
  for (const p of declared) {
    if (p.required) expect(query, `required ${p.name}`).toHaveProperty(p.name);
  }
  for (const [name, value] of Object.entries(query)) {
    const p = byName.get(name);
    expect(p, `undeclared query parameter ${name}`).toBeDefined();
    if (p.type === 'integer') expect(Number.isInteger(value), name).toBe(true);
    else expect(typeof value, name).toBe(p.type);
    if (p.enum) expect(p.enum, name).toContain(value);
    if (p.minimum !== undefined) expect(value, name).toBeGreaterThanOrEqual(p.minimum);
    if (p.maximum !== undefined) expect(value, name).toBeLessThanOrEqual(p.maximum);
    if (p.format === 'date') expect(value, name).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  }
}

describe('toQuickSearchQuery', () => {
  it('builds the GET query for a round trip and matches the declared parameters', () => {
    const query = toQuickSearchQuery(
      {
        ...ROUND_TRIP,
        cabin: 'business',
        directOnly: true,
        airlines: { include: ['ai', 'uk'], exclude: ['sg'] },
        currency: 'inr',
      },
      { limits: { maxFlightOffers: 50 }, maxPrice: 20000 }
    );
    expect(query).toEqual({
      originLocationCode: 'DEL',
      destinationLocationCode: 'BOM',
      departureDate: `${Y}-11-20`,
      returnDate: `${Y}-11-27`,
      adults: 2,
      children: 1,
      infants: 1,
      travelClass: 'BUSINESS',
      includedAirlineCodes: 'AI,UK',
      excludedAirlineCodes: 'SG',
      nonStop: true,
      currencyCode: 'INR',
      maxPrice: 20000,
      max: 50,
    });
    expectValidQuery(query);
  });

  it('builds the minimal one-way query', () => {
    const noCabin = omit(ONE_WAY, 'cabin');
    const query = toQuickSearchQuery(noCabin);
    expect(query).toEqual({
      originLocationCode: 'DEL',
      destinationLocationCode: 'BOM',
      departureDate: `${Y}-11-20`,
      adults: 1,
    });
    expectValidQuery(query);
    expect(toQuickSearchQuery({ ...ONE_WAY, maxStops: 0 }).nonStop).toBe(true);
    // Empty filters and a maxStops that directOnly overrides are no reason to leave the fast path.
    const relaxed = toQuickSearchQuery({
      ...ONE_WAY,
      slices: [{ ...ONE_WAY.slices[0], timeWindow: {}, flexDays: 0 }],
      via: { include: [] },
      includeNearby: false,
      nearbyRadiusKm: 100,
      directOnly: true,
      maxStops: 2,
      fareTypes: ['regular'],
    });
    expect(relaxed).toEqual({ ...query, travelClass: 'ECONOMY', nonStop: true });
    expectValidQuery(relaxed);
  });

  it('reports what the GET path cannot express as unsupported', () => {
    const unsupported = (params, options) =>
      issueKeys(validationError(() => toQuickSearchQuery(params, options)));
    expect(unsupported(MULTI_CITY)).toEqual(['slices:unsupported', 'slices[1]:unsupported']);
    expect(
      unsupported({
        ...ROUND_TRIP,
        slices: [ROUND_TRIP.slices[0], { origin: 'BOM', destination: 'BLR', date: `${Y}-11-27` }],
      })
    ).toEqual(['slices[1]:unsupported']);
    expect(
      unsupported({
        ...ONE_WAY,
        slices: [{ ...ONE_WAY.slices[0], flexDays: 1, timeWindow: { from: '06:00' } }],
        includeNearby: true,
        via: { include: ['AMD'] },
        maxStops: 1,
        refundableOnly: true,
        baggageIncluded: true,
        fareTypes: ['student'],
        alliances: ['oneworld'],
        passengers: { adults: 1, children: 0, infants: 0, seniors: 1 },
      })
    ).toEqual([
      'slices[0].flexDays:unsupported',
      'slices[0].timeWindow:unsupported',
      'includeNearby:unsupported',
      'via:unsupported',
      'maxStops:unsupported',
      'refundableOnly:unsupported',
      'baggageIncluded:unsupported',
      'fareTypes:unsupported',
      'passengers.seniors:unsupported',
      'alliances:unsupported',
    ]);
    expect(unsupported({ ...ONE_WAY, passengers: { adults: 0, children: 1, infants: 1 } })).toEqual(
      ['passengers.adults:min', 'passengers.infants:infants_exceed_adults']
    );
    expect(unsupported({ ...ONE_WAY, slices: [] })).toEqual(['slices[0]:required']);
    expect(unsupported({ ...ONE_WAY, passengers: { adults: 6, children: 5, infants: 0 } })).toEqual(
      ['passengers:max_seated']
    );
  });
});

// ── toFlexibleDatesRequest / toNearbyRequests ───────────────────────────────────────────────────

describe('toFlexibleDatesRequest', () => {
  it('asks for one combined offer per day in a ±3 day window on every slice', SLOW, () => {
    const body = toFlexibleDatesRequest(ROUND_TRIP);
    expect(body.originDestinations.map((od) => od.departureDateTimeRange)).toEqual([
      { date: `${Y}-11-20`, dateWindow: 'I3D' },
      { date: `${Y}-11-27`, dateWindow: 'I3D' },
    ]);
    expect(body.searchCriteria.oneFlightOfferPerDay).toBe(true);
    expect(body.searchCriteria.addOneWayOffers).toBe(false);
    expectValid(SEARCH, QUERY, body);
  });

  it('clamps the window to the Amadeus limit of 1..3 days', () => {
    const window = (days) =>
      toFlexibleDatesRequest(ONE_WAY, days).originDestinations[0].departureDateTimeRange.dateWindow;
    expect(window(1)).toBe('I1D');
    expect(window(2)).toBe('I2D');
    expect(window(7)).toBe('I3D');
    expect(window(0)).toBe('I1D');
  });

  it('cannot be combined with nearby airports (C-13)', () => {
    const error = validationError(() =>
      toFlexibleDatesRequest({ ...ROUND_TRIP, includeNearby: true })
    );
    expect(issueKeys(error)).toEqual(['includeNearby:incompatible']);
    expect(() => toFlexibleDatesRequest({ ...ROUND_TRIP, nearbyRadiusKm: 50 })).toThrow(
      ValidationError
    );
  });
});

describe('toNearbyRequests', () => {
  it(
    'returns the airports body and the dates body, both valid and mutually exclusive',
    SLOW,
    () => {
      const params = {
        ...ROUND_TRIP,
        slices: [
          { ...ROUND_TRIP.slices[0], flexDays: 1, timeWindow: { from: '06:00', to: '12:00' } },
          ROUND_TRIP.slices[1],
        ],
        nearbyRadiusKm: 150,
      };
      const requests = toNearbyRequests(params);
      expect(requests).toHaveLength(2);
      const [airports, dates] = requests;

      expect(airports.originDestinations.map((od) => od.departureDateTimeRange)).toEqual([
        { date: `${Y}-11-20` },
        { date: `${Y}-11-27` },
      ]);
      expect(airports.originDestinations.every((od) => od.originRadius === 150)).toBe(true);
      expect(airports.originDestinations.every((od) => od.destinationRadius === 150)).toBe(true);
      expect(airports.searchCriteria.flightFilters.crossBorderAllowed).toBe(true);
      expect(airports.searchCriteria.oneFlightOfferPerDay).toBeUndefined();
      expect(airports.searchCriteria.addOneWayOffers).toBe(false);

      expect(dates.originDestinations.map((od) => od.departureDateTimeRange)).toEqual([
        { date: `${Y}-11-20`, dateWindow: 'I3D', time: '09:00:00', timeWindow: '3H' },
        { date: `${Y}-11-27`, dateWindow: 'I3D' },
      ]);
      expect(dates.originDestinations.every((od) => od.originRadius === undefined)).toBe(true);
      expect(dates.searchCriteria.oneFlightOfferPerDay).toBe(true);
      expect(dates.searchCriteria.flightFilters.crossBorderAllowed).toBeUndefined();
      expect(dates.searchCriteria.addOneWayOffers).toBe(false);

      expectValid(SEARCH, QUERY, airports);
      expectValid(SEARCH, QUERY, dates);
    }
  );

  it('defaults the radius to 100 km', () => {
    const [airports] = toNearbyRequests(ONE_WAY);
    expect(airports.originDestinations[0]).toMatchObject({
      originRadius: 100,
      destinationRadius: 100,
    });
  });

  it('takes the default radius from the market limits and caps an explicit one', () => {
    const radius = (params, options) =>
      toNearbyRequests(params, options)[0].originDestinations[0].originRadius;
    expect(radius(ONE_WAY, { limits: { nearbyRadiusKm: 60 } })).toBe(60);
    expect(radius({ ...ONE_WAY, nearbyRadiusKm: 40 }, { limits: { nearbyRadiusKm: 60 } })).toBe(40);
    expect(radius({ ...ONE_WAY, nearbyRadiusKm: -5 })).toBe(100);
    // The airports body always searches nearby airports, whatever the params switch says.
    expect(radius({ ...ONE_WAY, includeNearby: false, nearbyRadiusKm: 500 })).toBe(300);
  });
});

// ── fromSearchResponse: search-roundtrip.json ───────────────────────────────────────────────────

describe('fromSearchResponse — search-roundtrip.json', () => {
  const before = snapshot(roundtripFx);
  const session = fromSearchResponse(roundtripFx, {
    sessionId: 's1',
    params: ROUND_TRIP,
    expiresAt: `${Y}-11-01T10:20:00Z`,
  });
  const offer = (id) => byId(session.offers, `s1:${id}`);

  it('builds a complete session: counts, modes, meta, placeholders', () => {
    expect(snapshot(roundtripFx)).toBe(before);
    expect(session.id).toBe('s1');
    expect(session.status).toBe('complete');
    expect(session.params).toBe(ROUND_TRIP);
    expect(session.resultMode).toBe('per_slice');
    expect(session.offers).toHaveLength(8);
    expect(session.sliceOffers.map((list) => list.length)).toEqual([3, 3]);
    expect(session.meta).toEqual({
      total: 14,
      currency: 'INR',
      expiresAt: `${Y}-11-01T10:20:00Z`,
      providersPending: 0,
      sessionMode: 'native_split',
    });
    expect(session.summary).toEqual({ count: 6 });
    expect(session.facets).toMatchObject({
      stops: [],
      airlines: [],
      price: { min: 0, max: 0, histogram: [] },
      features: { baggageIncluded: 0, refundable: 0, selfTransfer: 0 },
    });
    expect(session.insights).toBeUndefined();
  });

  it('scopes every id under the session and keeps the untouched FlightOffer on raw', () => {
    expect(session.offers.map((o) => o.id)).toEqual(
      ['1', '2', '3', '4', '5', '6', '7', '8'].map((id) => `s1:${id}`)
    );
    session.offers.forEach((o, i) => {
      expect(o.raw).toBe(roundtripFx.data[i]);
      expect(o.tags).toEqual([]);
      expect(o.expiresAt).toBe(`${Y}-11-01T10:20:00Z`);
      expect(o.selfTransfer).toBe(false);
      expect(o.source).toBe('GDS');
    });
    const first = offer('1');
    expect(first.slices.map((s) => s.id)).toEqual(['s1:1:0', 's1:1:1']);
    expect(first.slices.flatMap((s) => s.segments.map((seg) => seg.id))).toEqual([
      's1:1:1',
      's1:1:10',
    ]);
    expect(first.tickets).toEqual([
      { id: 's1:1:t1', segmentIds: ['s1:1:1', 's1:1:10'], carrier: { code: '6E', name: 'INDIGO' } },
    ]);
  });

  it('converts offer 1: owner, price breakdown and per-passenger prices', () => {
    const first = offer('1');
    expect(first.owner).toEqual({ code: '6E', name: 'INDIGO' });
    expect(first.validatingAirlines).toEqual(['6E']);
    expect(first.price.total).toEqual(inr('35907.00'));
    expect(first.price.base).toEqual(inr('31620.00'));
    expect(first.price.taxes).toEqual(inr('4287.00'));
    expect(first.price.fees).toEqual(inr('0.00'));
    expect(first.price.perPax).toEqual(inr('10919.00'));
    // The CHECKED_BAGS entry is the quote for an extra bag, not part of the amount due.
    expect(first.price.ancillaries).toBeUndefined();
    expect(first.price.items.map((i) => i.code)).toEqual(['SUPPLIER', 'TICKETING']);

    expect(first.passengers.map((p) => [p.type, p.count, p.travelerIds, p.fareOption])).toEqual([
      ['ADT', 2, ['1', '2'], 'STANDARD'],
      ['CHD', 1, ['3'], 'STANDARD'],
      ['INF', 1, ['4'], 'STANDARD'],
    ]);
    const [adult, child, infant] = first.passengers;
    expect(adult.unit).toEqual({
      total: inr('10919.00'),
      base: inr('9540.00'),
      taxes: inr('1379.00'),
      fees: inr('0.00'),
      perPax: inr('10919.00'),
    });
    expect(child.unit.total).toEqual(inr('10919.00'));
    expect(infant.unit.total).toEqual(inr('3150.00'));
    expect(infant.unit.base).toEqual(inr('3000.00'));
  });

  it('converts offer 1: slices, segments, dictionaries and partial places', () => {
    const [out, back] = offer('1').slices;
    expect(out).toMatchObject({
      departureAt: `${Y}-11-20T06:10:00`,
      arrivalAt: `${Y}-11-20T08:25:00`,
      durationMinutes: 135,
      stops: 0,
      layovers: [],
      dayChange: 0,
    });
    // C-19: until hydrated a place is what dictionaries.locations knows about the code.
    expect(out.origin).toEqual({ code: 'DEL', cityCode: 'DEL', countryCode: 'IN', type: 'city' });
    expect(out.destination).toEqual({
      code: 'BOM',
      cityCode: 'BOM',
      countryCode: 'IN',
      type: 'city',
    });
    expect(out.origin.name).toBeUndefined();
    expect(out.fareBrand).toBeUndefined();
    expect(back.origin.code).toBe('BOM');
    expect(back.destination.code).toBe('DEL');
    expect(back.departureAt).toBe(`${Y}-11-27T19:00:00`);

    const [segment] = out.segments;
    expect(segment).toMatchObject({
      id: 's1:1:1',
      marketingCarrier: { code: '6E', name: 'INDIGO' },
      operatingCarrier: { code: '6E', name: 'INDIGO' },
      flightNumber: '2134',
      aircraft: { code: '32N', name: 'AIRBUS A320NEO' },
      departureAt: `${Y}-11-20T06:10:00`,
      arrivalAt: `${Y}-11-20T08:25:00`,
      durationMinutes: 135,
      cabin: 'economy',
      bookingClass: 'R',
      fareBasis: 'R0IP',
      terminals: { from: '1', to: '2' },
      localTimeOnly: true,
      blacklistedInEU: false,
      emissionsKg: 92,
      includedCheckedBags: { weightKg: 15 },
    });
    expect(segment.technicalStops).toBeUndefined();
    expect(segment.brandedFare).toBeUndefined();
  });

  it('converts offer 1: baggage rules per passenger type and segment (C-16)', () => {
    const { baggage } = offer('1');
    expect(baggage.bySegment).toBe(true);
    expect(baggage.items.map((i) => [i.paxType, i.segmentId])).toEqual([
      ['ADT', 's1:1:1'],
      ['ADT', 's1:1:10'],
      ['CHD', 's1:1:1'],
      ['CHD', 's1:1:10'],
      ['INF', 's1:1:1'],
      ['INF', 's1:1:10'],
    ]);
    expect(baggage.items[0]).toEqual({
      paxType: 'ADT',
      segmentId: 's1:1:1',
      cabin: [{ included: true, weightKg: 7 }],
      checked: [
        { included: true, weightKg: 15 },
        { included: false, weightKg: 10, price: inr('1500.00') },
      ],
    });
    // The infant fare lists no chargeable extra bag.
    expect(baggage.items[4].checked).toEqual([{ included: true, weightKg: 15 }]);
    expect(baggage.items[4].cabin).toEqual([{ included: true, weightKg: 7 }]);
  });

  it('converts offer 1: amenities, conditions, seats, deadline and flags', () => {
    const first = offer('1');
    expect(first.slices[0].segments[0].amenities).toEqual([
      { type: 'baggage', value: 'CABIN BAG 7KG', label: 'CABIN BAG 7KG', paid: false },
      { type: 'baggage', value: 'CHECKED BAG 15KG', label: 'CHECKED BAG 15KG', paid: false },
      { type: 'meal', value: 'SNACK AND BEVERAGE', label: 'SNACK AND BEVERAGE', paid: true },
      {
        type: 'pre_reserved_seat',
        value: 'STANDARD SEAT SELECTION',
        label: 'STANDARD SEAT SELECTION',
        paid: true,
      },
      {
        type: 'fare_feature',
        value: 'CHANGE FEE APPLIES',
        label: 'CHANGE FEE APPLIES',
        paid: true,
      },
    ]);
    expect(first.conditions).toEqual({ refundable: false, changeable: false, holdAllowed: true });
    expect(first.fareFamily).toBeUndefined();
    // 9 means "9 or more": exposed as bookableSeats only (C-9).
    expect(first.bookableSeats).toBe(9);
    expect(first.seatsLeft).toBeUndefined();
    expect(first.emissionsKg).toBe(184);
    expect(first.lastTicketingDate).toBe(`${Y}-10-20`);
    expect(first.ticketingDeadline).toEqual({ date: `${Y}-10-20` });
    expect(first.instantTicketingRequired).toBe(false);
    expect(first.paymentCardRequired).toBe(false);
    expect(first.multiplePnrs).toBe(false);
    expect(first.oneWayCombinable).toBe(false);
    expect(first.pricingOptions).toEqual({
      fareType: ['published'],
      includedCheckedBagsOnly: true,
    });
    expect(first.fareOptions).toEqual(['STANDARD']);
    expect(first.billing).toBeUndefined();
    expect(first.hold).toBeUndefined();
    expect(first.fareRules).toBeUndefined();
  });

  it('counts connections as stops and computes the wall-clock layover with a flag (C-12)', () => {
    const third = offer('3');
    expect(third.slices.map((s) => s.stops)).toEqual([1, 0]);
    const [out] = third.slices;
    expect(out.durationMinutes).toBe(255);
    expect(out.segments.map((s) => s.durationMinutes)).toEqual([95, 85]);
    expect(out.layovers).toEqual([
      {
        airport: { code: 'AMD', cityCode: 'AMD', countryCode: 'IN', type: 'city' },
        durationMinutes: 75,
        overnight: false,
        selfTransfer: false,
        airportChange: false,
        localTimeOnly: true,
      },
    ]);
    // Codeshare: marketed by Air India, operated by Air India Express.
    expect(out.segments[1].marketingCarrier).toEqual({ code: 'AI', name: 'AIR INDIA' });
    expect(out.segments[1].operatingCarrier).toEqual({ code: 'IX', name: 'AIR INDIA EXPRESS' });
    expect(out.segments[1].flightNumber).toBe('9811');
    expect(third.tickets[0].segmentIds).toEqual(['s1:3:3', 's1:3:4', 's1:3:11']);
    expect(third.emissionsKg).toBe(214);
  });

  it('keeps technical stops on the segment, never as connections (C-12)', () => {
    const [out] = offer('4').slices;
    expect(out.stops).toBe(0);
    expect(out.layovers).toEqual([]);
    expect(out.durationMinutes).toBe(225);
    expect(out.segments).toHaveLength(1);
    expect(out.segments[0].technicalStops).toEqual([
      {
        airport: { code: 'JAI', cityCode: 'JAI', countryCode: 'IN', type: 'city' },
        arrivalAt: `${Y}-11-20T15:15:00`,
        departureAt: `${Y}-11-20T16:00:00`,
        durationMinutes: 45,
      },
    ]);
  });

  it('maps seatsLeft only below 9 and when it covers the requested seated passengers (C-9)', () => {
    // 2 adults + 1 child are seated; the lap infant is not.
    expect(session.offers.map((o) => [o.bookableSeats, o.seatsLeft])).toEqual([
      [9, undefined],
      [4, 4],
      [2, undefined],
      [7, 7],
      [3, 3],
      [9, undefined],
      [5, 5],
      [6, 6],
    ]);
    const bare = fromFlightOffer(rawById(roundtripFx, '3'), { sessionId: 's1' });
    expect(bare.seatsLeft).toBe(2);
  });

  it('derives conditions, fare family and cabin from fare rules and branded fares (offer 5)', () => {
    const fifth = offer('5');
    expect(fifth.conditions).toEqual({
      refundable: 'partial',
      changeable: true,
      changePenalty: inr('3000.00'),
      cancelPenalty: inr('3500.00'),
      holdAllowed: true,
      notes: ['CANCELLATION PERMITTED BEFORE DEPARTURE AGAINST A FEE OF INR 3500 PER PASSENGER'],
    });
    expect(fifth.pricingOptions).toEqual({
      fareType: ['published'],
      includedCheckedBagsOnly: true,
      refundableFare: true,
    });
    expect(fifth.price.total).toEqual(inr('123044.40'));
    expect(fifth.price.perPax).toEqual(inr('43126.00'));
    expect(fifth.price.taxes).toEqual(inr('15599.40'));
    expect(fifth.passengers.map((p) => p.unit.total.amount)).toEqual([
      '43126.00',
      '32570.00',
      '4222.40',
    ]);
    expect(fifth.slices.map((s) => s.fareBrand)).toEqual(['BUSINESS CLASSIC', 'BUSINESS CLASSIC']);
    const [segment] = fifth.slices[0].segments;
    expect(segment).toMatchObject({
      cabin: 'business',
      bookingClass: 'D',
      fareBasis: 'DU1YXSII',
      brandedFare: 'BUSCLASSIC',
      includedCheckedBags: { weightKg: 35 },
    });
    expect(segment.amenities).toEqual([
      {
        type: 'baggage',
        value: 'CHECKED BAG 35KG',
        label: 'CHECKED BAG 35KG',
        paid: false,
        code: '0GO',
      },
      { type: 'meal', value: 'PREMIUM MEAL', label: 'PREMIUM MEAL', paid: false, code: '0B3' },
      { type: 'lounge', value: 'LOUNGE ACCESS', label: 'LOUNGE ACCESS', paid: false },
      { type: 'seat_pitch', value: '42 inches, normal', label: 'RECLINER SEAT', paid: false },
      { type: 'power', value: 'POWER OUTLET', label: 'POWER OUTLET', paid: false },
    ]);
    expect(fifth.fareFamily).toMatchObject({
      code: 'BUSCLASSIC',
      name: 'BUSINESS CLASSIC',
      tier: 0,
      offerId: 's1:5',
      priceDelta: inr('0.00'),
      isCurrent: true,
      brandedFareBySegment: { 's1:5:6': 'BUSCLASSIC', 's1:5:12': 'BUSCLASSIC' },
    });
    expect(fifth.fareFamily.features[0]).toEqual({
      code: '0GO',
      label: 'CHECKED BAG 35KG',
      included: true,
      detail: 'BAGGAGE',
      type: 'baggage',
    });
    expect(fifth.baggage.items[0].checked).toEqual([{ included: true, weightKg: 35 }]);
    expect(fifth.baggage.items[0].cabin).toEqual([{ included: true, weightKg: 10 }]);
  });

  it('sums per-traveler taxes, itemises them by code and adds meal services (offer 2)', () => {
    const second = offer('2');
    expect(second.price.total).toEqual(inr('32017.54'));
    expect(second.price.taxes).toEqual(inr('4101.79'));
    expect(second.price.items.map((i) => [i.code, i.amount.amount])).toEqual([
      ['K3', '1395.79'],
      ['IN', '744.00'],
      ['P2', '546.00'],
      ['WO', '1416.00'],
      ['SUPPLIER', '0.00'],
      ['TICKETING', '0.00'],
    ]);
    expect(second.passengers[0].unit.taxes).toEqual(inr('1391.75'));
    expect(second.passengers[1].unit.total).toEqual(inr('8615.56'));
    expect(second.fareFamily.code).toBe('ECOVALUE');
    expect(second.fareFamily.name).toBe('ECO VALUE');
    expect(second.fareFamily.features.map((f) => [f.code, f.included])).toEqual([
      ['0GO', true],
      ['0B3', true],
      ['050', 'fee'],
      ['059', 'fee'],
      ['05Z', true],
    ]);
    const amenities = second.slices[0].segments[0].amenities;
    expect(amenities.map((a) => a.type)).toEqual([
      'baggage',
      'meal',
      'pre_reserved_seat',
      'fare_feature',
      'miles',
      'meal',
    ]);
    expect(amenities[5]).toEqual({ type: 'meal', value: 'Meal', label: 'Meal' });
  });

  it('forbids holds when instant ticketing is required (offer 6)', () => {
    const sixth = offer('6');
    expect(sixth.instantTicketingRequired).toBe(true);
    expect(sixth.conditions.holdAllowed).toBe(false);
    expect(sixth.lastTicketingDate).toBe(`${Y}-10-18`);
    expect(sixth.baggage.items[0].checked[1]).toEqual({
      included: false,
      weightKg: 10,
      price: inr('1250.00'),
    });
  });

  it('wires sliceOffers through meta.oneWayCombinations (C-8)', () => {
    const [outbound, inbound] = session.sliceOffers;
    expect(outbound.map((o) => o.id)).toEqual(['s1:9', 's1:10', 's1:11']);
    expect(inbound.map((o) => o.id)).toEqual(['s1:12', 's1:13', 's1:14']);
    for (const o of outbound) {
      expect(o.sliceIndex).toBe(0);
      expect(o.combinableWith).toEqual(['s1:12', 's1:13', 's1:14']);
      expect(o.oneWayCombinable).toBe(true);
      expect(o.slices).toHaveLength(1);
      expect(o.slices[0].origin.code).toBe('DEL');
      expect(o.tags).toEqual([]);
    }
    for (const o of inbound) {
      expect(o.sliceIndex).toBe(1);
      expect(o.combinableWith).toEqual(['s1:9', 's1:10', 's1:11']);
      expect(o.slices[0].origin.code).toBe('BOM');
    }
    expect(outbound[0].raw).toBe(rawById(roundtripFx, '9'));
    expect(outbound[0].price.total).toEqual(inr('17386.50'));
    expect(outbound[2].slices[0].stops).toBe(1);
    expect(outbound[2].slices[0].segments.map((s) => s.id)).toEqual(['s1:11:3', 's1:11:4']);
    expect(inbound[2].price.perPax).toEqual(inr('4577.50'));
    // Combined offers never carry slice fields.
    expect(session.offers.every((o) => o.sliceIndex === undefined)).toBe(true);
    expect(session.offers.every((o) => o.combinableWith === undefined)).toBe(true);
  });

  it('only lists combinable offers that came back, and keeps unlisted one-way offers unknown', () => {
    const partial = {
      ...roundtripFx,
      data: roundtripFx.data.filter((o) => o.id !== '13'),
      meta: {
        count: 13,
        oneWayCombinations: [
          { originDestinationId: '1', flightOfferIds: ['9', '10'] },
          { originDestinationId: '2', flightOfferIds: [12, '13', '14'] },
          { originDestinationId: '99', flightOfferIds: ['11'] },
        ],
      },
    };
    const s = fromSearchResponse(partial, { sessionId: 'p', params: ROUND_TRIP });
    expect(s.sliceOffers).toHaveLength(2);
    expect(byId(s.sliceOffers[0], 'p:9').combinableWith).toEqual(['p:12', 'p:14']);
    expect(byId(s.sliceOffers[1], 'p:12').combinableWith).toEqual(['p:9', 'p:10']);
    // Offer 11 is named by no usable entry: placed by its route, combinability unknown.
    const unlisted = byId(s.sliceOffers[0], 'p:11');
    expect(unlisted.sliceIndex).toBe(0);
    expect(unlisted.combinableWith).toBeUndefined();
    expect(unlisted.oneWayCombinable).toBe(true);
  });

  it('answers combined when no one-way offers come back or combined was asked for', () => {
    const combinedOnly = {
      ...roundtripFx,
      data: roundtripFx.data.filter((o) => !o.oneWay),
      meta: { count: 8 },
    };
    const s = fromSearchResponse(combinedOnly, { sessionId: 'c', params: ROUND_TRIP });
    expect(s.resultMode).toBe('combined');
    expect(s.meta.sessionMode).toBe('combined');
    expect(s.sliceOffers).toBeUndefined();
    expect(s.offers).toHaveLength(8);
    expect(s.summary).toEqual({ count: 8 });
    expect(s.meta.total).toBe(8);

    const asked = fromSearchResponse(roundtripFx, {
      sessionId: 'c',
      params: { ...ROUND_TRIP, resultMode: 'combined' },
    });
    expect(asked.resultMode).toBe('combined');
    expect(asked.meta.sessionMode).toBe('native_split');
    expect(asked.sliceOffers.map((l) => l.length)).toEqual([3, 3]);
    expect(asked.summary).toEqual({ count: 8 });
  });

  it('surfaces provider warnings, the facade session id and the expiry fallbacks (C-4)', () => {
    const warnings = [
      { status: 200, code: 0, title: 'PARTIAL RESULTS', detail: 'One provider timed out' },
    ];
    const facade = {
      ...roundtripFx,
      warnings,
      meta: { ...roundtripFx.meta, sessionId: 'srv-42', expiresAt: `${Y}-11-01T11:00:00Z` },
    };
    const s = fromSearchResponse(facade, { params: ROUND_TRIP });
    expect(s.id).toBe('srv-42');
    expect(s.offers[0].id).toBe('srv-42:1');
    expect(s.meta.expiresAt).toBe(`${Y}-11-01T11:00:00Z`);
    expect(s.offers[0].expiresAt).toBe(`${Y}-11-01T11:00:00Z`);
    expect(s.meta.warnings).toEqual(warnings);
    expect(session.meta.warnings).toBeUndefined();

    const ttl = fromSearchResponse(roundtripFx, {
      sessionId: 's1',
      now: Date.UTC(2026, 10, 1, 10, 0, 0),
      ttlMs: 15 * 60 * 1000,
    });
    expect(ttl.meta.expiresAt).toBe('2026-11-01T10:15:00.000Z');
    // A default TTL of 20 minutes applies to a bare clock; an absurd clock gives no expiry.
    expect(
      fromSearchResponse(roundtripFx, { now: Date.UTC(2026, 10, 1, 10, 0, 0) }).meta.expiresAt
    ).toBe('2026-11-01T10:20:00.000Z');
    expect(fromSearchResponse(roundtripFx, { now: 1e300 }).meta.expiresAt).toBe('');
    expect(fromSearchResponse(roundtripFx, { sessionId: 's1' }).meta.expiresAt).toBe('');
    // lastTicketingDate never becomes the expiry (C-7).
    expect(fromSearchResponse(roundtripFx, { sessionId: 's1' }).offers[0].expiresAt).toBe('');
  });

  it('reads the params back from the response when none are given', () => {
    const s = fromSearchResponse(roundtripFx, { sessionId: 's1' });
    expect(s.params).toEqual({
      tripType: 'round_trip',
      slices: [
        { origin: 'DEL', destination: 'BOM', date: `${Y}-11-20` },
        { origin: 'BOM', destination: 'DEL', date: `${Y}-11-27` },
      ],
      passengers: { adults: 2, children: 1, infants: 1 },
      cabin: 'economy',
      currency: 'INR',
    });
  });

  it('accepts the unwrapped HttpResponse and a bare offer array, and survives junk', () => {
    const unwrapped = {
      status: 200,
      data: roundtripFx.data,
      meta: { ...roundtripFx.meta, dictionaries: roundtripFx.dictionaries },
      raw: roundtripFx,
    };
    const fromHttp = fromSearchResponse(unwrapped, {
      sessionId: 's1',
      params: ROUND_TRIP,
      expiresAt: `${Y}-11-01T10:20:00Z`,
    });
    expect(snapshot(fromHttp)).toBe(snapshot(session));
    const noRaw = fromSearchResponse(
      { data: roundtripFx.data, meta: unwrapped.meta },
      { sessionId: 's1', params: ROUND_TRIP, expiresAt: `${Y}-11-01T10:20:00Z` }
    );
    expect(snapshot(noRaw)).toBe(snapshot(session));

    const bare = fromSearchResponse(roundtripFx.data, { sessionId: 'b' });
    expect(bare.offers).toHaveLength(8);
    expect(bare.meta.total).toBe(14);
    // Without dictionaries the codes stand in for the names.
    expect(bare.offers[0].owner).toEqual({ code: '6E', name: '6E' });
    expect(bare.offers[0].slices[0].origin).toEqual({ code: 'DEL', type: 'airport' });

    for (const junk of [undefined, null, 'nope', 42, {}, { data: 'x' }]) {
      const empty = fromSearchResponse(junk);
      expect(empty.offers).toEqual([]);
      expect(empty.sliceOffers).toBeUndefined();
      expect(empty.resultMode).toBe('combined');
      expect(empty.meta).toEqual({
        total: 0,
        currency: '',
        expiresAt: '',
        providersPending: 0,
        sessionMode: 'combined',
      });
    }
  });

  it('never mutates a frozen envelope', () => {
    const frozen = deepFreeze(load('search-roundtrip.json'));
    expect(() =>
      fromSearchResponse(frozen, { sessionId: 's1', params: deepFreeze({ ...ROUND_TRIP }) })
    ).not.toThrow();
  });

  it('leaves the one-way offers out when the facade flags the split as unsupported (C-8)', () => {
    const flagged = { ...roundtripFx, meta: { ...roundtripFx.meta, split: 'unsupported' } };
    const s = fromSearchResponse(flagged, { sessionId: 'u', params: ROUND_TRIP });
    expect(s.resultMode).toBe('combined');
    expect(s.meta.sessionMode).toBe('combined');
    expect(s.sliceOffers).toBeUndefined();
    expect(s.offers.map((o) => o.id)).toEqual(
      ['1', '2', '3', '4', '5', '6', '7', '8'].map((id) => `u:${id}`)
    );
    expect(s.summary).toEqual({ count: 8 });
    // Any other value of the flag changes nothing.
    const native = { ...roundtripFx, meta: { ...roundtripFx.meta, split: 'native' } };
    expect(fromSearchResponse(native, { sessionId: 'u' }).meta.sessionMode).toBe('native_split');
  });

  it('accepts a numeric session id and places unlisted one-way offers by route without params', () => {
    const noCombinations = { ...roundtripFx, meta: { count: 14 } };
    const s = fromSearchResponse(noCombinations, { sessionId: 42 });
    expect(s.id).toBe('42');
    expect(s.offers[0].id).toBe('42:1');
    expect(s.offers[0].slices[0].segments[0].id).toBe('42:1:1');
    // No params, no combinations: the routes of the combined offers still tell the slices apart.
    expect(s.sliceOffers.map((list) => list.map((o) => o.id))).toEqual([
      ['42:9', '42:10', '42:11'],
      ['42:12', '42:13', '42:14'],
    ]);
    expect(s.sliceOffers.map((list) => list.map((o) => o.sliceIndex))).toEqual([
      [0, 0, 0],
      [1, 1, 1],
    ]);
    expect(
      s.sliceOffers.flat().every((o) => o.combinableWith === undefined && o.oneWayCombinable)
    ).toBe(true);
    const facade = { ...roundtripFx, meta: { ...roundtripFx.meta, sessionId: 7 } };
    expect(fromSearchResponse(facade).id).toBe('7');
    expect(fromSearchResponse(facade).sliceOffers[0][0].combinableWith).toEqual([
      '7:12',
      '7:13',
      '7:14',
    ]);
  });
});

// ── place hydration and offsets (C-1, C-19) ─────────────────────────────────────────────────────

describe('fromSearchResponse — place hydration and UTC offsets', () => {
  it('hydrates places from a record and attaches the airport offsets', () => {
    const s = fromSearchResponse(roundtripFx, { sessionId: 's1', places: INDIA_PLACES });
    const third = byId(s.offers, 's1:3');
    const [out] = third.slices;
    expect(out.origin).toEqual({
      code: 'DEL',
      type: 'airport',
      name: 'Indira Gandhi International',
      city: 'Delhi',
      cityCode: 'DEL',
      country: 'India',
      countryCode: 'IN',
      tz: 'Asia/Kolkata',
    });
    expect(out.destination).toMatchObject({ code: 'BOM', countryCode: 'IN', tz: 'Asia/Kolkata' });
    expect(out.departureAt).toBe(`${Y}-11-20T09:40:00+05:30`);
    expect(out.arrivalAt).toBe(`${Y}-11-20T13:55:00+05:30`);
    expect(out.segments.every((seg) => seg.localTimeOnly === undefined)).toBe(true);
    // Offsets are known on both sides: the layover is exact and carries no flag.
    expect(out.layovers).toEqual([
      {
        airport: {
          code: 'AMD',
          cityCode: 'AMD',
          countryCode: 'IN',
          type: 'airport',
          name: 'Sardar Vallabhbhai Patel',
          tz: 'Asia/Kolkata',
        },
        durationMinutes: 75,
        overnight: false,
        selfTransfer: false,
        airportChange: false,
      },
    ]);
    // JAI is not in the lookup: its place stays partial and its times local.
    const stop = byId(s.offers, 's1:4').slices[0].segments[0].technicalStops[0];
    expect(stop.airport).toEqual({ code: 'JAI', cityCode: 'JAI', countryCode: 'IN', type: 'city' });
    expect(stop.arrivalAt).toBe(`${Y}-11-20T15:15:00`);
  });

  it('accepts a Map or a function as the places lookup and a separate tz lookup', () => {
    const viaMap = fromSearchResponse(roundtripFx, {
      sessionId: 's1',
      places: new Map(Object.entries(INDIA_PLACES)),
    });
    expect(viaMap.offers[0].slices[0].origin.name).toBe('Indira Gandhi International');
    expect(viaMap.offers[0].slices[0].departureAt).toBe(`${Y}-11-20T06:10:00+05:30`);

    const viaFn = fromSearchResponse(roundtripFx, {
      sessionId: 's1',
      places: (code) => INDIA_PLACES[code],
    });
    expect(viaFn.offers[0].slices[0].destination.name).toBe('Chhatrapati Shivaji Maharaj');

    const tzOnly = fromSearchResponse(roundtripFx, { sessionId: 's1', tz: 'Asia/Kolkata' });
    expect(tzOnly.offers[0].slices[0].departureAt).toBe(`${Y}-11-20T06:10:00+05:30`);
    expect(tzOnly.offers[0].slices[0].origin.name).toBeUndefined();
    expect(tzOnly.offers[0].slices[0].segments[0].localTimeOnly).toBeUndefined();
  });
});

// ── search-international.json ───────────────────────────────────────────────────────────────────

describe('fromSearchResponse — search-international.json', () => {
  const before = snapshot(internationalFx);
  const session = fromSearchResponse(internationalFx, {
    sessionId: 'i1',
    params: INTERNATIONAL,
    tz: WORLD_TZ,
  });
  const offer = (id) => byId(session.offers, `i1:${id}`);

  it('splits combined and one-way offers and wires the combinations', () => {
    expect(snapshot(internationalFx)).toBe(before);
    expect(session.offers.map((o) => o.id)).toEqual([
      'i1:1',
      'i1:2',
      'i1:3',
      'i1:4',
      'i1:5',
      'i1:6',
    ]);
    expect(session.sliceOffers.map((l) => l.map((o) => o.id))).toEqual([
      ['i1:7', 'i1:8'],
      ['i1:9', 'i1:10'],
    ]);
    expect(session.sliceOffers[0][0].combinableWith).toEqual(['i1:9', 'i1:10']);
    expect(session.sliceOffers[1][1].combinableWith).toEqual(['i1:7', 'i1:8']);
    expect(session.resultMode).toBe('per_slice');
    expect(session.meta).toMatchObject({ total: 10, currency: 'INR', sessionMode: 'native_split' });
  });

  it('computes layovers from offset-corrected instants across time zones (C-1)', () => {
    const [out, back] = offer('1').slices;
    expect(out.departureAt).toBe(`${Y}-12-10T04:15:00+05:30`);
    expect(out.arrivalAt).toBe(`${Y}-12-10T11:25:00+00:00`);
    expect(out.durationMinutes).toBe(760);
    expect(out.stops).toBe(1);
    expect(out.dayChange).toBe(0);
    expect(out.segments.map((s) => [s.departureAt, s.arrivalAt, s.durationMinutes])).toEqual([
      [`${Y}-12-10T04:15:00+05:30`, `${Y}-12-10T06:30:00+04:00`, 225],
      [`${Y}-12-10T07:45:00+04:00`, `${Y}-12-10T11:25:00+00:00`, 460],
    ]);
    expect(out.layovers).toEqual([
      {
        airport: { code: 'DXB', cityCode: 'DXB', countryCode: 'AE', type: 'city' },
        durationMinutes: 75,
        overnight: false,
        selfTransfer: false,
        airportChange: false,
      },
    ]);
    // The return leaves London in the afternoon and lands in Delhi the next morning.
    expect(back.departureAt).toBe(`${Y}-12-20T14:30:00+00:00`);
    expect(back.arrivalAt).toBe(`${Y}-12-21T08:35:00+05:30`);
    expect(back.dayChange).toBe(1);
    expect(back.durationMinutes).toBe(755);
    expect(back.layovers.map((l) => [l.airport.code, l.durationMinutes, l.overnight])).toEqual([
      ['DXB', 140, false],
    ]);
    expect(back.origin).toEqual({
      code: 'LHR',
      cityCode: 'LON',
      countryCode: 'GB',
      type: 'airport',
    });
    expect(out.segments.every((s) => s.localTimeOnly === undefined)).toBe(true);
  });

  it('falls back to wall-clock times and flags them when no zone is known', () => {
    const bare = fromSearchResponse(internationalFx, { sessionId: 'i1' });
    const [, back] = bare.offers[0].slices;
    expect(back.departureAt).toBe(`${Y}-12-20T14:30:00`);
    expect(back.arrivalAt).toBe(`${Y}-12-21T08:35:00`);
    expect(back.dayChange).toBe(1);
    // The ISO duration is still exact; only the connection wait needs the wall clock.
    expect(back.durationMinutes).toBe(755);
    expect(back.segments.every((s) => s.localTimeOnly === true)).toBe(true);
    expect(back.layovers).toEqual([
      {
        airport: { code: 'DXB', cityCode: 'DXB', countryCode: 'AE', type: 'city' },
        durationMinutes: 140,
        overnight: false,
        selfTransfer: false,
        airportChange: false,
        localTimeOnly: true,
      },
    ]);
  });

  it('converts prices, per-traveler taxes and scarcity', () => {
    const first = offer('1');
    expect(first.owner).toEqual({ code: 'EK', name: 'EMIRATES' });
    expect(first.price.total).toEqual(inr('98837.00'));
    expect(first.price.base).toEqual(inr('55300.00'));
    expect(first.price.taxes).toEqual(inr('43537.00'));
    expect(first.price.perPax).toEqual(inr('98837.00'));
    expect(first.price.items.map((i) => i.code)).toEqual([
      'K3',
      'IN',
      'P2',
      'WO',
      'F6',
      'ZR',
      'AE',
      'YQ',
      'GB',
      'UB',
      'SUPPLIER',
      'TICKETING',
    ]);
    expect(first.emissionsKg).toBe(938);
    expect(first.slices[0].segments[1].aircraft).toEqual({ code: '388', name: 'AIRBUS A380-800' });
    expect(session.offers.map((o) => [o.bookableSeats, o.seatsLeft])).toEqual([
      [9, undefined],
      [4, 4],
      [6, 6],
      [5, 5],
      [2, 2],
      [3, 3],
    ]);
    expect(session.offers.map((o) => o.price.total.amount)).toEqual([
      '98837.00',
      '93577.00',
      '100212.00',
      '92107.00',
      '93197.00',
      '298932.00',
    ]);
  });

  it('maps cabin amenities: wifi, power, entertainment, seat pitch', () => {
    expect(offer('1').slices[0].segments[0].amenities).toEqual([
      { type: 'meal', value: 'MEAL AND BEVERAGES', label: 'MEAL AND BEVERAGES', paid: false },
      {
        type: 'entertainment',
        value: 'SEATBACK ENTERTAINMENT',
        label: 'SEATBACK ENTERTAINMENT',
        paid: false,
      },
      { type: 'wifi', value: 'WI FI', label: 'WI FI', paid: true },
      { type: 'power', value: 'USB POWER', label: 'USB POWER', paid: false },
      { type: 'seat_pitch', value: '32 inches, normal', label: 'STANDARD SEAT', paid: false },
    ]);
  });

  it('handles a piece-concept fare without included bags and its chargeable first bag (offer 4)', () => {
    const fourth = offer('4');
    expect(fourth.fareFamily).toMatchObject({ code: 'BASIC', name: 'BASIC' });
    expect(fourth.slices.map((s) => [s.stops, s.fareBrand, s.dayChange])).toEqual([
      [0, 'BASIC', 0],
      [0, 'BASIC', 1],
    ]);
    expect(fourth.baggage.items).toHaveLength(2);
    expect(fourth.baggage.items[0]).toEqual({
      paxType: 'ADT',
      segmentId: 'i1:4:11',
      cabin: [{ included: true, weightKg: 7 }],
      checked: [{ included: false, quantity: 1, price: inr('6900.00') }],
    });
    expect(fourth.slices[0].segments[0].includedCheckedBags).toEqual({ quantity: 0 });
    expect(fourth.price.ancillaries).toBeUndefined();
    expect(fourth.price.total).toEqual(inr('92107.00'));
    expect(fourth.pricingOptions.includedCheckedBagsOnly).toBe(false);
  });

  it('falls back to pricingOptions.refundableFare without fare rules (offer 6)', () => {
    const sixth = offer('6');
    expect(sixth.conditions).toEqual({ refundable: true, changeable: false, holdAllowed: true });
    expect(sixth.slices[0].segments[0].cabin).toBe('business');
    expect(sixth.slices[0].segments[0].bookingClass).toBe('I');
  });
});

// ── search-multicity.json ───────────────────────────────────────────────────────────────────────

describe('fromSearchResponse — search-multicity.json', () => {
  const before = snapshot(multicityFx);
  const session = fromSearchResponse(multicityFx, { sessionId: 'm1' });

  it('converts three-slice offers and one slice list per leg', () => {
    expect(snapshot(multicityFx)).toBe(before);
    expect(session.offers).toHaveLength(3);
    expect(session.sliceOffers.map((l) => l.map((o) => o.id))).toEqual([
      ['m1:4', 'm1:5'],
      ['m1:6', 'm1:7'],
      ['m1:8', 'm1:9'],
    ]);
    expect(session.sliceOffers.map((l) => l.map((o) => o.sliceIndex))).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);
    expect(session.meta).toMatchObject({ total: 9, currency: 'INR', sessionMode: 'native_split' });
    expect(session.params).toEqual({
      tripType: 'multi_city',
      slices: [
        { origin: 'DEL', destination: 'BLR', date: `${Y}-12-01` },
        { origin: 'BLR', destination: 'HYD', date: `${Y}-12-04` },
        { origin: 'HYD', destination: 'DEL', date: `${Y}-12-07` },
      ],
      passengers: { adults: 1, children: 0, infants: 0 },
      cabin: 'economy',
      currency: 'INR',
    });
  });

  it('lists every other leg in combinableWith', () => {
    const [first, second, third] = session.sliceOffers;
    expect(first[0].combinableWith).toEqual(['m1:6', 'm1:7', 'm1:8', 'm1:9']);
    expect(second[1].combinableWith).toEqual(['m1:4', 'm1:5', 'm1:8', 'm1:9']);
    expect(third[0].combinableWith).toEqual(['m1:4', 'm1:5', 'm1:6', 'm1:7']);
  });

  it('converts offer 1 slice by slice', () => {
    const [first] = session.offers;
    expect(
      first.slices.map((s) => [s.id, s.origin.code, s.destination.code, s.durationMinutes])
    ).toEqual([
      ['m1:1:0', 'DEL', 'BLR', 170],
      ['m1:1:1', 'BLR', 'HYD', 75],
      ['m1:1:2', 'HYD', 'DEL', 140],
    ]);
    expect(first.slices.map((s) => s.segments[0].terminals)).toEqual([
      { from: '1', to: '1' },
      { from: '1' },
      { to: '1' },
    ]);
    expect(first.slices.every((s) => s.stops === 0 && s.layovers.length === 0)).toBe(true);
    expect(first.price.total).toEqual(inr('15634.00'));
    expect(first.price.perPax).toEqual(inr('15634.00'));
    expect(first.passengers).toHaveLength(1);
    expect(first.passengers[0]).toMatchObject({ type: 'ADT', count: 1, travelerIds: ['1'] });
    expect(first.tickets[0].segmentIds).toEqual(['m1:1:1', 'm1:1:2', 'm1:1:3']);
    expect(session.offers[2].price.total).toEqual(inr('15245.50'));
    expect(session.offers[2].price.taxes).toEqual(inr('2515.50'));
    expect(session.offers[1].fareFamily.code).toBe('ECOVALUE');
  });
});

// ── mergeOneWaySearches (fan-out, C-8) ──────────────────────────────────────────────────────────

describe('mergeOneWaySearches', () => {
  const beforeOut = snapshot(onewayOutFx);
  const beforeIn = snapshot(onewayInFx);
  const session = mergeOneWaySearches([onewayOutFx, onewayInFx], {
    sessionId: 'f1',
    params: ROUND_TRIP,
    expiresAt: `${Y}-11-01T10:20:00Z`,
  });

  it('builds the fan-out session from one one-way response per slice', () => {
    expect(snapshot(onewayOutFx)).toBe(beforeOut);
    expect(snapshot(onewayInFx)).toBe(beforeIn);
    expect(session.id).toBe('f1');
    expect(session.status).toBe('complete');
    expect(session.resultMode).toBe('per_slice');
    expect(session.params).toBe(ROUND_TRIP);
    expect(session.offers).toEqual([]);
    expect(session.sliceOffers.map((l) => l.length)).toEqual([7, 7]);
    expect(session.meta).toEqual({
      total: 14,
      currency: 'INR',
      expiresAt: `${Y}-11-01T10:20:00Z`,
      providersPending: 0,
      sessionMode: 'fanout',
    });
    expect(session.summary).toEqual({ count: 14 });
  });

  it('marks every slice offer combinable with unknown partners and scopes ids per slice', () => {
    const [outbound, inbound] = session.sliceOffers;
    expect(outbound.map((o) => o.id)).toEqual(
      ['1', '2', '3', '4', '5', '6', '7'].map((id) => `f1-0:${id}`)
    );
    expect(inbound.map((o) => o.id)).toEqual(
      ['1', '2', '3', '4', '5', '6', '7'].map((id) => `f1-1:${id}`)
    );
    const all = [...outbound, ...inbound];
    expect(new Set(all.map((o) => o.id)).size).toBe(14);
    for (const o of all) {
      expect(o.combinableWith).toBeUndefined();
      expect('combinableWith' in o).toBe(false);
      expect(o.oneWayCombinable).toBe(true);
      expect(o.tags).toEqual([]);
      expect(o.expiresAt).toBe(`${Y}-11-01T10:20:00Z`);
      expect(o.slices).toHaveLength(1);
    }
    expect(outbound.every((o) => o.sliceIndex === 0)).toBe(true);
    expect(inbound.every((o) => o.sliceIndex === 1)).toBe(true);
    expect(outbound[0].raw).toBe(onewayOutFx.data[0]);
    expect(inbound[6].raw).toBe(onewayInFx.data[6]);
  });

  it('converts the slice offers like any other offer', () => {
    const [outbound, inbound] = session.sliceOffers;
    expect(outbound[0].price.total).toEqual(inr('17386.50'));
    expect(outbound[0].price.perPax).toEqual(inr('5270.50'));
    expect(outbound[0].slices[0].segments[0].id).toBe('f1-0:1:1');
    expect(outbound[0].slices[0].origin.code).toBe('DEL');
    expect(inbound[0].slices[0].origin.code).toBe('BOM');
    expect(inbound[1].price.total).toEqual(inr('16429.69'));
    expect(outbound[2].slices[0].stops).toBe(1);
    expect(outbound[2].slices[0].layovers[0]).toMatchObject({
      durationMinutes: 75,
      localTimeOnly: true,
    });
    expect(outbound[3].slices[0].segments[0].technicalStops[0].airport.code).toBe('JAI');
    expect(outbound[4].conditions.holdAllowed).toBe(false);
    expect(outbound.map((o) => o.passengers.map((p) => p.type).join('+'))).toEqual(
      Array(7).fill('ADT+CHD+INF')
    );
  });

  it('scopes under the facade session ids when the responses carry them', () => {
    const out = {
      ...onewayOutFx,
      meta: { ...onewayOutFx.meta, sessionId: 'srv-a', expiresAt: `${Y}-11-01T11:00:00Z` },
    };
    const back = {
      ...onewayInFx,
      meta: { ...onewayInFx.meta, sessionId: 'srv-b', expiresAt: `${Y}-11-01T10:45:00Z` },
    };
    const s = mergeOneWaySearches([out, back], { params: ROUND_TRIP });
    expect(s.id).toBe('srv-a');
    expect(s.sliceOffers[0][0].id).toBe('srv-a:1');
    expect(s.sliceOffers[1][0].id).toBe('srv-b:1');
    // The session expires with its first slice.
    expect(s.meta.expiresAt).toBe(`${Y}-11-01T10:45:00Z`);

    const explicit = mergeOneWaySearches([out, back], { sessionId: 'x', sessionIds: ['a', 'b'] });
    expect(explicit.sliceOffers.map((l) => l[0].id)).toEqual(['a:1', 'b:1']);
    // A scope shared by two slices would make the wire ids collide.
    const shared = mergeOneWaySearches([out, { ...back, meta: out.meta }], { params: ROUND_TRIP });
    expect(shared.sliceOffers.map((l) => l[0].id)).toEqual(['srv-a:1', 'srv-a-1:1']);
  });

  it('keeps an empty slice for a missing response, merges warnings and infers params', () => {
    const warning = { code: 0, title: 'PARTIAL RESULTS' };
    const s = mergeOneWaySearches([{ ...onewayOutFx, warnings: [warning] }, undefined], {
      sessionId: 'f2',
      params: ROUND_TRIP,
    });
    expect(s.sliceOffers.map((l) => l.length)).toEqual([7, 0]);
    expect(s.meta.total).toBe(7);
    expect(s.meta.warnings).toEqual([warning]);
    expect(s.meta.sessionMode).toBe('fanout');

    const inferred = mergeOneWaySearches([onewayOutFx, onewayInFx], { sessionId: 'f3' });
    expect(inferred.params).toEqual({
      tripType: 'round_trip',
      slices: [
        { origin: 'DEL', destination: 'BOM', date: `${Y}-11-20` },
        { origin: 'BOM', destination: 'DEL', date: `${Y}-11-27` },
      ],
      passengers: { adults: 2, children: 1, infants: 1 },
      cabin: 'economy',
      currency: 'INR',
    });
    expect(mergeOneWaySearches(undefined).sliceOffers).toEqual([]);
    expect(mergeOneWaySearches([], { params: ROUND_TRIP }).sliceOffers).toEqual([[], []]);
  });

  it('takes the earliest expiry by instant and accepts numeric scope ids', () => {
    // 16:00 at +05:30 is 10:30 UTC: earlier than 10:45Z although it sorts after it as text.
    const utc = `${Y}-11-01T10:45:00Z`;
    const ist = `${Y}-11-01T16:00:00+05:30`;
    const out = { ...onewayOutFx, meta: { ...onewayOutFx.meta, expiresAt: utc } };
    const back = { ...onewayInFx, meta: { ...onewayInFx.meta, expiresAt: ist } };
    expect(mergeOneWaySearches([out, back]).meta.expiresAt).toBe(ist);
    expect(mergeOneWaySearches([back, out]).meta.expiresAt).toBe(ist);
    expect(mergeOneWaySearches([back, out]).sliceOffers[1][0].expiresAt).toBe(ist);

    const s = mergeOneWaySearches([onewayOutFx, onewayInFx], { sessionId: 9, sessionIds: [101] });
    expect(s.id).toBe('9');
    expect(s.sliceOffers[0][0].id).toBe('101:1');
    expect(s.sliceOffers[1][0].id).toBe('9-1:1');
  });
});

// ── fromFlightOffer / fromItinerary / fromSegment ───────────────────────────────────────────────

describe('fromFlightOffer', () => {
  it('converts without a context: unscoped ids, codes for names, no expiry', () => {
    const raw = rawById(roundtripFx, '2');
    const o = fromFlightOffer(raw);
    expect(o.id).toBe('2');
    expect(o.owner).toEqual({ code: 'AI', name: 'AI' });
    expect(o.slices.map((s) => s.id)).toEqual(['2:0', '2:1']);
    expect(o.slices[0].segments[0].id).toBe('2:2');
    expect(o.expiresAt).toBe('');
    expect(o.raw).toBe(raw);
    expect(o.tickets).toEqual([{ id: '2:t1', segmentIds: ['2:2', '2:11'], carrier: o.owner }]);
  });

  it('splits tickets per validating airline for a non-homogeneous offer', () => {
    const raw = {
      ...rawById(roundtripFx, '3'),
      nonHomogeneous: true,
      validatingAirlineCodes: ['AI', 'IX'],
    };
    const o = fromFlightOffer(raw, { sessionId: 's1', dictionaries: roundtripFx.dictionaries });
    expect(o.multiplePnrs).toBe(true);
    expect(o.owner).toEqual({ code: 'AI', name: 'AIR INDIA' });
    expect(o.validatingAirlines).toEqual(['AI', 'IX']);
    // AI9811 is marketed by AI (stays with AI) although IX operates it.
    expect(o.tickets).toEqual([
      {
        id: 's1:3:t1',
        segmentIds: ['s1:3:3', 's1:3:4', 's1:3:11'],
        carrier: { code: 'AI', name: 'AIR INDIA' },
      },
    ]);
    const mixed = fromFlightOffer(
      {
        ...raw,
        itineraries: [
          raw.itineraries[0],
          {
            ...raw.itineraries[1],
            segments: [{ ...raw.itineraries[1].segments[0], carrierCode: 'IX' }],
          },
        ],
      },
      { sessionId: 's1', dictionaries: roundtripFx.dictionaries }
    );
    expect(mixed.tickets).toEqual([
      {
        id: 's1:3:t1',
        segmentIds: ['s1:3:3', 's1:3:4'],
        carrier: { code: 'AI', name: 'AIR INDIA' },
      },
      {
        id: 's1:3:t2',
        segmentIds: ['s1:3:11'],
        carrier: { code: 'IX', name: 'AIR INDIA EXPRESS' },
      },
    ]);
  });

  it('exposes upsell links, the ticketing deadline forms and the billing currency', () => {
    const raw = {
      ...rawById(roundtripFx, '2'),
      isUpsellOffer: true,
      upsellFlightOfferIds: ['7', 8],
      lastTicketingDate: `${Y}-10-21T00:00:00.000Z`,
      lastTicketingDateTime: `${Y}-10-21T23:59:00`,
      sourceReference: 'REF123',
      billedPrice: { currency: 'EUR', grandTotal: '352.10' },
    };
    const o = fromFlightOffer(raw, { sessionId: 's1' });
    expect(o.isUpsell).toBe(true);
    expect(o.upsellOfferIds).toEqual(['s1:7', 's1:8']);
    expect(o.lastTicketingDate).toBe(`${Y}-10-21`);
    expect(o.ticketingDeadline).toEqual({ date: `${Y}-10-21`, dateTime: `${Y}-10-21T23:59:00` });
    expect(o.sourceReference).toBe('REF123');
    expect(o.billing).toEqual({ amount: '352.10', currency: 'EUR' });
    expect(o.price.billing).toEqual({ amount: '352.10', currency: 'EUR' });
    expect(o.price.total).toEqual(inr('32017.54'));
    // Same currency as the price: the figure stays on the breakdown only.
    const same = fromFlightOffer(
      { ...raw, billedPrice: { currency: 'INR', grandTotal: '32017.54' } },
      { sessionId: 's1' }
    );
    expect(same.billing).toBeUndefined();
    expect(same.price.billing).toEqual(inr('32017.54'));
  });

  it('marks a brand feature as a fee when any segment charges for it', () => {
    const raw = JSON.parse(snapshot(rawById(roundtripFx, '2')));
    const [first, second] = raw.travelerPricings[0].fareDetailsBySegment;
    second.brandedFare = 'ECOFLEX';
    second.amenities = [
      { code: '0B3', description: 'MEAL', isChargeable: true, amenityType: 'MEAL' },
      { description: 'LOUNGE ACCESS', isChargeable: false, amenityType: 'LOUNGE' },
      {},
    ];
    const { fareFamily } = fromFlightOffer(raw, { sessionId: 's1' });
    expect(fareFamily.code).toBe('ECOVALUE+ECOFLEX');
    // Both brands still carry the label 'ECO VALUE' here: one label is one name.
    expect(fareFamily.name).toBe('ECO VALUE');
    expect(fareFamily.brandedFareBySegment).toEqual({ 's1:2:2': 'ECOVALUE', 's1:2:11': 'ECOFLEX' });
    expect(fareFamily.features.map((f) => [f.code, f.included])).toEqual([
      ['0GO', true],
      ['0B3', 'fee'],
      ['050', 'fee'],
      ['059', 'fee'],
      ['05Z', true],
      ['LOUNGE:LOUNGE ACCESS', true],
    ]);
    expect(first.amenities).toHaveLength(5);
  });

  it('names a mixed fare after every brand it is made of, as its upsell family is named', () => {
    const mixedOf = (edit) => {
      const raw = JSON.parse(snapshot(rawById(roundtripFx, '2')));
      for (const tp of raw.travelerPricings) edit(tp.fareDetailsBySegment);
      return fromFlightOffer(raw, { sessionId: 's1' }).fareFamily;
    };
    // The fixture as it is: one brand, its label.
    expect(mixedOf(() => {})).toMatchObject({ code: 'ECOVALUE', name: 'ECO VALUE' });
    // Two brands, two labels: the name says both, in segment order (never just the first one).
    expect(
      mixedOf(([, second]) => {
        second.brandedFare = 'ECOFLEX';
        second.brandedFareLabel = 'ECO FLEX';
      })
    ).toMatchObject({ code: 'ECOVALUE+ECOFLEX', name: 'ECO VALUE + ECO FLEX' });
    // A brand without a label is named by its code, next to the labelled one.
    expect(
      mixedOf(([, second]) => {
        second.brandedFare = 'ECOFLEX';
        delete second.brandedFareLabel;
      })
    ).toMatchObject({ code: 'ECOVALUE+ECOFLEX', name: 'ECO VALUE + ECOFLEX' });
    expect(
      mixedOf(([first, second]) => {
        delete first.brandedFareLabel;
        second.brandedFare = 'ECOFLEX';
        second.brandedFareLabel = 'ECO FLEX';
      })
    ).toMatchObject({ code: 'ECOVALUE+ECOFLEX', name: 'ECOVALUE + ECO FLEX' });
    // No label at all: the codes, and a single brand keeps the label of whichever segment has one.
    expect(
      mixedOf((details) => {
        for (const d of details) delete d.brandedFareLabel;
      })
    ).toMatchObject({ code: 'ECOVALUE', name: 'ECOVALUE' });
    expect(
      mixedOf(([first]) => {
        delete first.brandedFareLabel;
      })
    ).toMatchObject({ code: 'ECOVALUE', name: 'ECO VALUE' });
  });

  it('degrades gracefully on malformed offers', () => {
    const empty = fromFlightOffer(undefined);
    expect(empty).toMatchObject({
      id: '',
      owner: { code: '', name: '' },
      slices: [],
      passengers: [],
      baggage: { bySegment: true, items: [] },
      conditions: { refundable: false, changeable: false },
      tags: [],
      expiresAt: '',
    });
    expect(empty.price.total).toEqual({ amount: '0', currency: '' });
    expect(fromFlightOffer({ id: 7, itineraries: 'x', travelerPricings: null }).id).toBe('7');
  });

  it('reads bookable seats within 1..9 only (C-9)', () => {
    const raw = rawById(roundtripFx, '3');
    const seats = (numberOfBookableSeats, params) => {
      const o = fromFlightOffer({ ...raw, numberOfBookableSeats }, { params });
      return [o.bookableSeats, o.seatsLeft];
    };
    expect(seats(0)).toEqual([undefined, undefined]);
    expect(seats(-3)).toEqual([undefined, undefined]);
    expect(seats('many')).toEqual([undefined, undefined]);
    // Above the contract is still "9 or more": bookable, never a scarcity signal.
    expect(seats(12)).toEqual([9, undefined]);
    expect(seats('4')).toEqual([4, 4]);
    expect(seats(4.9)).toEqual([4, 4]);
    expect(seats('4', { passengers: { adults: 3, children: 2, infants: 3 } })).toEqual([
      4,
      undefined,
    ]);
  });

  it('sums emissions before rounding and never shares objects between fields', () => {
    const leg = (id, from, to, hour) => ({
      id,
      carrierCode: 'UA',
      number: `10${id}`,
      departure: { iataCode: from, at: `${Y}-12-10T${hour}:00:00` },
      arrival: { iataCode: to, at: `${Y}-12-10T${hour}:50:00` },
      duration: 'PT50M',
      co2Emissions: [{ weight: 100, weightUnit: 'LB', cabin: 'ECONOMY' }],
    });
    const o = fromFlightOffer({
      id: '1',
      validatingAirlineCodes: ['UA'],
      itineraries: [
        { segments: [leg('1', 'SFO', 'LAX', '08'), leg('2', 'LAX', 'SAN', '10')] },
        { segments: [leg('3', 'SAN', 'SFO', '18')] },
      ],
      price: { currency: 'USD', total: '300.00', grandTotal: '300.00', base: '250.00' },
      travelerPricings: [
        {
          travelerId: '1',
          travelerType: 'ADULT',
          fareOption: 'STANDARD',
          price: { currency: 'USD', total: '300.00', base: '250.00' },
          fareDetailsBySegment: ['1', '2', '3'].map((segmentId) => ({
            segmentId,
            cabin: 'ECONOMY',
          })),
        },
      ],
    });
    // 300 lb × 0.4536 = 136.08 kg; three rounded 45.4 kg parts would have made 136.2.
    expect(o.slices.flatMap((s) => s.segments.map((seg) => seg.emissionsKg))).toEqual([
      45.4, 45.4, 45.4,
    ]);
    expect(o.emissionsKg).toBe(136.1);
    expect(o.tickets[0].carrier).toEqual(o.owner);
    expect(o.tickets[0].carrier).not.toBe(o.owner);
    expect(o.price.perPax).not.toBe(o.price.total);
    expect(o.slices[0].origin).not.toBe(o.slices[0].segments[0].origin);
  });

  it('prices the fare-rule penalties in the offer currency when the rules name none', () => {
    const raw = JSON.parse(snapshot(rawById(roundtripFx, '5')));
    delete raw.fareRules.currency;
    const o = fromFlightOffer(raw);
    expect(o.conditions.cancelPenalty).toEqual(inr('3500.00'));
    expect(o.conditions.changePenalty).toEqual(inr('3000.00'));
  });
});

describe('fromItinerary / fromSegment', () => {
  const raw = rawById(roundtripFx, '3');
  const ctx = { offerId: 's1:3', dictionaries: roundtripFx.dictionaries };

  it('converts one itinerary with the fare details of the first adult', () => {
    const slice = fromItinerary(raw.itineraries[0], {
      ...ctx,
      sliceIndex: 0,
      travelerPricings: raw.travelerPricings,
    });
    expect(slice.id).toBe('s1:3:0');
    expect(slice.stops).toBe(1);
    expect(slice.fareBrand).toBe('ECO VALUE');
    expect(slice.segments.map((s) => [s.id, s.bookingClass, s.fareBasis, s.cabin])).toEqual([
      ['s1:3:3', 'S', 'SU1YXSII', 'economy'],
      ['s1:3:4', 'S', 'SU1YXSII', 'economy'],
    ]);
    // Without traveler pricings the fare details are unknown and the requested cabin stands in.
    const bare = fromItinerary(raw.itineraries[0], { ...ctx, sliceIndex: 1, cabin: 'business' });
    expect(bare.id).toBe('s1:3:1');
    expect(bare.fareBrand).toBeUndefined();
    expect(bare.segments[0].cabin).toBe('business');
    expect(bare.segments[0].bookingClass).toBeUndefined();
  });

  it('falls back to segments plus layovers when the itinerary has no duration', () => {
    const noDuration = omit(raw.itineraries[0], 'duration');
    expect(fromItinerary(noDuration, ctx).durationMinutes).toBe(95 + 75 + 85);
    expect(fromItinerary({ segments: [] }, ctx)).toMatchObject({
      origin: { code: '' },
      destination: { code: '' },
      departureAt: '',
      arrivalAt: '',
      durationMinutes: 0,
      stops: 0,
      segments: [],
      layovers: [],
      dayChange: 0,
    });
  });

  it('computes an airport-change layover from instants, or from the wall clock with a flag', () => {
    const itinerary = {
      segments: [
        {
          id: '1',
          carrierCode: 'AA',
          number: '100',
          departure: { iataCode: 'LHR', at: `${Y}-12-10T18:00:00` },
          arrival: { iataCode: 'JFK', at: `${Y}-12-10T21:00:00` },
          duration: 'PT8H',
        },
        {
          id: '2',
          carrierCode: 'AA',
          number: '200',
          departure: { iataCode: 'ORD', at: `${Y}-12-11T00:30:00` },
          arrival: { iataCode: 'LAX', at: `${Y}-12-11T03:00:00` },
          duration: 'PT4H30M',
        },
      ],
    };
    const tz = {
      LHR: 'Europe/London',
      JFK: 'America/New_York',
      ORD: 'America/Chicago',
      LAX: 'America/Los_Angeles',
    };
    const exact = fromItinerary(itinerary, { tz });
    // 21:00 in New York is 20:00 in Chicago: the real wait is 4 h 30 min, not 3 h 30 min.
    expect(exact.layovers).toEqual([
      {
        airport: { code: 'JFK', type: 'airport' },
        durationMinutes: 270,
        overnight: true,
        selfTransfer: false,
        airportChange: true,
      },
    ]);
    expect(exact.dayChange).toBe(1);
    expect(exact.durationMinutes).toBe(480 + 270 + 270);
    const wall = fromItinerary(itinerary);
    expect(wall.layovers[0]).toMatchObject({
      durationMinutes: 210,
      airportChange: true,
      localTimeOnly: true,
    });
    // That wait is a guess (two airports, two zones): it is flagged, and never summed into the slice.
    expect(wall.segments.map((seg) => seg.durationMinutes)).toEqual([480, 270]);
    expect(wall.durationMinutes).toBe(0);
    // One side unknown: still the wall clock, still flagged.
    const half = fromItinerary(itinerary, { tz: { JFK: 'America/New_York' } });
    expect(half.layovers[0]).toMatchObject({ durationMinutes: 210, localTimeOnly: true });
    expect(half.segments[0].arrivalAt).toBe(`${Y}-12-10T21:00:00-05:00`);
    expect(half.segments[0].localTimeOnly).toBe(true);
    expect(half.durationMinutes).toBe(0);
    // The stated duration always wins, guessed parts or not.
    expect(fromItinerary({ ...itinerary, duration: 'PT17H' }).durationMinutes).toBe(1020);
  });

  it('derives a missing duration from the timestamps only when both carry an offset (C-1)', () => {
    // Delhi 13:15 to London 18:05 is a 10 h 20 min flight; the two wall clocks are 290 min apart.
    const longHaul = {
      id: '1',
      carrierCode: 'AI',
      number: '111',
      departure: { iataCode: 'DEL', at: `${Y}-11-02T13:15:00` },
      arrival: { iataCode: 'LHR', at: `${Y}-11-02T18:05:00` },
    };
    const tz = { DEL: 'Asia/Kolkata', LHR: 'Europe/London' };
    const unknown = fromSegment(longHaul, undefined);
    expect(unknown.durationMinutes).toBe(0);
    expect(unknown.localTimeOnly).toBe(true);
    const exact = fromSegment(longHaul, undefined, { tz });
    expect([exact.departureAt, exact.arrivalAt]).toEqual([
      `${Y}-11-02T13:15:00+05:30`,
      `${Y}-11-02T18:05:00+00:00`,
    ]);
    expect(exact.durationMinutes).toBe(620);
    // One offset is not enough: a zoned departure against a wall-clock arrival is still a guess.
    for (const half of [{ DEL: 'Asia/Kolkata' }, { LHR: 'Europe/London' }]) {
      expect(fromSegment(longHaul, undefined, { tz: half }).durationMinutes).toBe(0);
    }
    // Offsets that already come on the wire count like attached ones.
    const zoned = {
      ...longHaul,
      departure: { iataCode: 'DEL', at: `${Y}-11-02T13:15:00+05:30` },
      arrival: { iataCode: 'LHR', at: `${Y}-11-02T18:05:00Z` },
    };
    expect(fromSegment(zoned, undefined).durationMinutes).toBe(620);
    // A stated duration is taken as it is, offsets or not.
    expect(fromSegment({ ...longHaul, duration: 'PT10H20M' }, undefined).durationMinutes).toBe(620);
    expect(fromSegment({ ...zoned, duration: 'PT9H' }, undefined).durationMinutes).toBe(540);

    // The slice follows: unknown without zones (the filters read 0 as unknown), exact with them.
    const direct = { segments: [longHaul] };
    expect(fromItinerary(direct).durationMinutes).toBe(0);
    expect(fromItinerary(direct, { tz }).durationMinutes).toBe(620);
    expect(fromItinerary({ ...direct, duration: 'PT10H20M' }).durationMinutes).toBe(620);
    const offer = fromFlightOffer({ id: '1', itineraries: [direct] });
    expect(offer.slices[0].durationMinutes).toBe(0);
    expect(offer.slices[0].segments[0].durationMinutes).toBe(0);
  });

  it('sums segments and layovers into a slice duration only when no part is a guess (C-1)', () => {
    const leg = (id, from, depart, to, arrive, duration) => ({
      id,
      carrierCode: 'QR',
      number: `57${id}`,
      departure: { iataCode: from, at: `${Y}-11-02T${depart}:00` },
      arrival: { iataCode: to, at: `${Y}-11-02T${arrive}:00` },
      ...(duration ? { duration } : {}),
    });
    const viaDoha = (first, second) => ({
      segments: [
        leg('1', 'DEL', '02:00', 'DOH', '04:00', first),
        leg('2', 'DOH', '06:00', 'LHR', '11:00', second),
      ],
    });
    const waits = (slice) => slice.layovers.map((l) => [l.durationMinutes, l.localTimeOnly]);

    // Stated flight times and a wait on one airport's own clock: every part is known.
    const stated = fromItinerary(viaDoha('PT4H30M', 'PT8H'));
    expect(waits(stated)).toEqual([[120, true]]);
    expect(stated.durationMinutes).toBe(270 + 120 + 480);
    // One flight time missing: neither a partial sum nor a wall-clock stand-in.
    for (const partial of [viaDoha('PT4H30M', undefined), viaDoha(undefined, 'PT8H')]) {
      const slice = fromItinerary(partial);
      expect(waits(slice)).toEqual([[120, true]]);
      expect(slice.durationMinutes).toBe(0);
    }
    const bare = fromItinerary(viaDoha());
    expect(bare.segments.map((seg) => seg.durationMinutes)).toEqual([0, 0]);
    expect(bare.durationMinutes).toBe(0);

    // With every zone known the parts come from instants and add up to the elapsed time.
    const tz = { DEL: 'Asia/Kolkata', DOH: 'Asia/Qatar', LHR: 'Europe/London' };
    const zoned = fromItinerary(viaDoha(), { tz });
    expect(zoned.segments.map((seg) => seg.durationMinutes)).toEqual([270, 480]);
    expect(waits(zoned)).toEqual([[120, undefined]]);
    expect(zoned.durationMinutes).toBe(870);
    // Only the two ends zoned: the flights stay unknown, the slice is the elapsed time between two
    // instants (02:00+05:30 to 11:00Z).
    const ends = fromItinerary(viaDoha(), { tz: { DEL: 'Asia/Kolkata', LHR: 'Europe/London' } });
    expect(ends.segments.map((seg) => seg.durationMinutes)).toEqual([0, 0]);
    expect(waits(ends)).toEqual([[120, true]]);
    expect(ends.durationMinutes).toBe(870);
    // One end zoned is no instant pair.
    expect(fromItinerary(viaDoha(), { tz: { DEL: 'Asia/Kolkata' } }).durationMinutes).toBe(0);

    // A connection that leaves "before" the previous flight lands gives no wait to add.
    const impossible = fromItinerary({
      segments: [
        leg('1', 'DEL', '02:00', 'DOH', '07:00', 'PT4H30M'),
        leg('2', 'DOH', '06:00', 'LHR', '11:00', 'PT8H'),
      ],
    });
    expect(waits(impossible)).toEqual([[0, true]]);
    expect(impossible.durationMinutes).toBe(0);
    // Timestamps that do not parse, or an airport nobody names, give none either.
    const broken = viaDoha('PT4H30M', 'PT8H');
    broken.segments[1].departure = { iataCode: 'DOH', at: 'soon' };
    expect(fromItinerary(broken).durationMinutes).toBe(0);
    const nameless = viaDoha('PT4H30M', 'PT8H');
    delete nameless.segments[0].arrival.iataCode;
    delete nameless.segments[1].departure.iataCode;
    expect(fromItinerary(nameless).layovers[0]).toMatchObject({
      durationMinutes: 120,
      airportChange: false,
      localTimeOnly: true,
    });
    expect(fromItinerary(nameless).durationMinutes).toBe(0);
  });

  it('converts a bare segment: name-only operating carrier, emissions in pounds, cabin per traveler', () => {
    const segment = fromSegment(
      {
        id: '40',
        carrierCode: 'UA',
        number: 4321,
        aircraft: { code: 'CR7' },
        operating: { carrierName: 'SKYWEST DBA UNITED EXPRESS' },
        departure: { iataCode: 'SFO', terminal: '3', at: `${Y}-12-10T08:00:00` },
        arrival: { iataCode: 'SEA', at: `${Y}-12-10T10:10:00` },
        numberOfStops: 0,
        blacklistedInEU: true,
        co2Emissions: [
          { weight: 100, weightUnit: 'LB', cabin: 'ECONOMY' },
          { weight: '200', weightUnit: 'LB', cabin: 'BUSINESS' },
        ],
        bookingStatus: 'CONFIRMED',
        isFlown: false,
        segmentType: 'ACTIVE',
      },
      { segmentId: '40', cabin: 'BUSINESS', class: 'J', includedCheckedBags: { quantity: 2 } },
      {
        offerId: 'o',
        travelerPricings: [
          { travelerType: 'ADULT', fareDetailsBySegment: [{ segmentId: '40', cabin: 'BUSINESS' }] },
          { travelerType: 'CHILD', fareDetailBySegment: [{ segmentId: '40', cabin: 'ECONOMY' }] },
        ],
      }
    );
    expect(segment).toEqual({
      id: 'o:40',
      marketingCarrier: { code: 'UA', name: 'UA' },
      operatingCarrier: { code: '', name: 'SKYWEST DBA UNITED EXPRESS' },
      flightNumber: '4321',
      origin: { code: 'SFO', type: 'airport' },
      destination: { code: 'SEA', type: 'airport' },
      departureAt: `${Y}-12-10T08:00:00`,
      arrivalAt: `${Y}-12-10T10:10:00`,
      // no ISO duration and no offsets: the flight time is unknown, not the wall-clock difference
      durationMinutes: 0,
      cabin: 'business',
      aircraft: { code: 'CR7', name: 'CR7' },
      bookingClass: 'J',
      terminals: { from: '3' },
      localTimeOnly: true,
      blacklistedInEU: true,
      emissionsKg: 90.7,
      includedCheckedBags: { quantity: 2 },
      status: 'confirmed',
      flown: false,
      segmentType: 'active',
      cabinByPaxType: { ADT: 'business', CHD: 'economy' },
    });
    const minimal = fromSegment(undefined, undefined);
    expect(minimal).toMatchObject({
      id: '1',
      marketingCarrier: { code: '', name: '' },
      flightNumber: '',
      origin: { code: '' },
      departureAt: '',
      durationMinutes: 0,
      cabin: 'economy',
      localTimeOnly: true,
    });
  });

  it('never reports a negative duration and keeps announced technical stops', () => {
    // Tokyo → Honolulu lands "before" it leaves on the wall clock: without zones or a duration the
    // flight time is unknown, never negative.
    const dateline = {
      id: '1',
      carrierCode: 'JL',
      number: '72',
      departure: { iataCode: 'NRT', at: `${Y}-12-10T19:50:00` },
      arrival: { iataCode: 'HNL', at: `${Y}-12-10T07:45:00` },
      numberOfStops: 2,
      stops: [{ iataCode: 'KIX', duration: 'PT50M' }],
    };
    const wall = fromSegment(dateline, undefined);
    expect(wall.durationMinutes).toBe(0);
    expect(wall.localTimeOnly).toBe(true);
    // One stop is detailed, the second only announced by numberOfStops: both are kept.
    expect(wall.technicalStops).toEqual([
      {
        airport: { code: 'KIX', type: 'airport' },
        arrivalAt: '',
        departureAt: '',
        durationMinutes: 50,
      },
      { airport: { code: '' }, arrivalAt: '', departureAt: '', durationMinutes: 0 },
    ]);
    const exact = fromSegment(dateline, undefined, {
      tz: { NRT: 'Asia/Tokyo', HNL: 'Pacific/Honolulu' },
    });
    expect(exact.departureAt).toBe(`${Y}-12-10T19:50:00+09:00`);
    expect(exact.arrivalAt).toBe(`${Y}-12-10T07:45:00-10:00`);
    expect(exact.durationMinutes).toBe(415);
    expect(exact.localTimeOnly).toBeUndefined();
    // A junk count is bounded; no stop at all leaves the field out.
    expect(fromSegment({ numberOfStops: 1e9 }, undefined).technicalStops).toHaveLength(9);
    expect(fromSegment({ numberOfStops: 0 }, undefined).technicalStops).toBeUndefined();
    expect(fromSegment({ duration: '-PT2H' }, undefined).durationMinutes).toBe(0);

    // An airport change across zones on the wall clock: the wait cannot come out negative either.
    const slice = fromItinerary({
      segments: [
        { ...dateline, id: '1', numberOfStops: 0, stops: undefined, duration: 'PT6H55M' },
        {
          id: '2',
          carrierCode: 'HA',
          number: '11',
          departure: { iataCode: 'HNL', at: `${Y}-12-10T07:15:00` },
          arrival: { iataCode: 'OGG', at: `${Y}-12-10T07:55:00` },
          duration: 'PT40M',
        },
      ],
    });
    expect(slice.layovers[0]).toMatchObject({ durationMinutes: 0, localTimeOnly: true });
    // … and a wait that does not compute is not summed: the slice duration is unknown, not 455.
    expect(slice.durationMinutes).toBe(0);
    expect(fromItinerary({ segments: [], duration: '-PT3H' }).durationMinutes).toBe(0);
  });
});

// ── leaf converters ─────────────────────────────────────────────────────────────────────────────

describe('fromPrice', () => {
  it('reads grandTotal, sums fees / taxes / discounts and itemises everything', () => {
    const price = {
      currency: 'EUR',
      total: '100.00',
      base: '80',
      grandTotal: '130.00',
      fees: [
        { amount: '5.00', type: 'TICKETING' },
        { amount: '0', type: 'FORM_OF_PAYMENT' },
      ],
      taxes: [{ amount: '15.00', code: 'FR' }],
      additionalServices: [
        { amount: '25.50A', type: 'CHECKED_BAGS' },
        { amount: '4.50', type: 'SEATS' },
      ],
      margins: [{ amount: '2.00', name: 'AGENT_MARKUP' }],
      discounts: [{ amount: '1.00', name: 'AGENT_DISCOUNT' }],
      refundableTaxes: '10.00',
    };
    const frozen = deepFreeze(JSON.parse(snapshot(price)));
    const breakdown = fromPrice(frozen);
    const eur = (amount) => ({ amount, currency: 'EUR' });
    expect(breakdown.total).toEqual(eur('130.00'));
    expect(breakdown.base).toEqual(eur('80.00'));
    expect(breakdown.taxes).toEqual(eur('15.00'));
    expect(breakdown.fees).toEqual(eur('5.00'));
    expect(breakdown.perPax).toEqual(eur('130.00'));
    expect(breakdown.discounts).toEqual(eur('1.00'));
    // grandTotal exceeds total: the additional services are charged.
    expect(breakdown.ancillaries).toEqual(eur('30.00'));
    expect(breakdown.refundableTaxes).toEqual(eur('10.00'));
    expect(breakdown.margins).toEqual([{ type: 'agent_markup', amount: eur('2.00') }]);
    expect(breakdown.items.map((i) => [i.code, i.label, i.amount.amount])).toEqual([
      ['FR', 'Tax FR', '15.00'],
      ['TICKETING', 'ticketing fee', '5.00'],
      ['FORM_OF_PAYMENT', 'form of payment fee', '0.00'],
      ['CHECKED_BAGS', 'baggage (additional collection)', '25.50'],
      ['SEATS', 'seat', '4.50'],
      ['AGENT_MARKUP', 'agent markup', '2.00'],
      ['AGENT_DISCOUNT', 'agent discount', '1.00'],
      ['REFUNDABLE_TAXES', 'refundable taxes', '10.00'],
    ]);
    expect(breakdown.billing).toBeUndefined();
  });

  it('treats additional services as a quote while grandTotal equals total', () => {
    const breakdown = fromPrice({
      currency: 'INR',
      total: '35907.00',
      base: '31620.00',
      grandTotal: '35907.00',
      additionalServices: [{ amount: '1500.00', type: 'CHECKED_BAGS' }],
    });
    expect(breakdown.ancillaries).toBeUndefined();
    expect(breakdown.items).toBeUndefined();
    expect(breakdown.taxes).toEqual(inr('4287.00'));
    // Only one of the totals: nothing says the services are excluded.
    expect(
      fromPrice({
        currency: 'INR',
        grandTotal: '37407.00',
        base: '31620.00',
        additionalServices: [{ amount: '1500.00', type: 'CHECKED_BAGS' }],
      }).ancillaries
    ).toEqual(inr('1500.00'));
  });

  it('derives taxes from total − base − fees and never from grandTotal', () => {
    const breakdown = fromPrice({
      currency: 'EUR',
      total: '100',
      base: '80',
      grandTotal: '120',
      fees: [{ amount: '5', type: 'SUPPLIER' }],
    });
    expect(breakdown.total).toEqual({ amount: '120.00', currency: 'EUR' });
    expect(breakdown.taxes).toEqual({ amount: '15.00', currency: 'EUR' });
  });

  it('uses the first adult for perPax and per-traveler taxes only when everyone lists them', () => {
    const tps = [
      {
        travelerType: 'CHILD',
        price: { currency: 'EUR', total: '40.00', taxes: [{ amount: '4.00', code: 'FR' }] },
      },
      {
        travelerType: 'ADULT',
        price: { currency: 'EUR', total: '60.00', taxes: [{ amount: '6.00', code: 'FR' }] },
      },
    ];
    const price = { currency: 'EUR', total: '100.00', base: '85.00' };
    const all = fromPrice(price, tps);
    expect(all.perPax).toEqual({ amount: '60.00', currency: 'EUR' });
    expect(all.taxes).toEqual({ amount: '10.00', currency: 'EUR' });
    expect(all.items).toEqual([
      { code: 'FR', label: 'Tax FR', amount: { amount: '10.00', currency: 'EUR' } },
    ]);
    const partial = fromPrice(price, [
      tps[0],
      { travelerType: 'ADULT', price: { total: '60.00' } },
    ]);
    expect(partial.taxes).toEqual({ amount: '15.00', currency: 'EUR' });
    expect(partial.items).toBeUndefined();
  });

  it('keeps currency minor units and survives missing input', () => {
    expect(fromPrice({ currency: 'JPY', total: '12000', base: '10000' })).toMatchObject({
      total: { amount: '12000', currency: 'JPY' },
      taxes: { amount: '2000', currency: 'JPY' },
    });
    expect(fromPrice(undefined)).toEqual({
      total: { amount: '0', currency: '' },
      base: { amount: '0', currency: '' },
      taxes: { amount: '0', currency: '' },
      fees: { amount: '0', currency: '' },
      perPax: { amount: '0', currency: '' },
    });
  });

  it('adds exactly when the price names no currency and beyond float precision', () => {
    const bare = (amount) => ({ amount, currency: '' });
    const breakdown = fromPrice({
      total: '100.00',
      base: '80.00',
      fees: [
        { amount: '10', type: 'SUPPLIER' },
        { amount: '5.5', type: 'TICKETING' },
        { amount: '.25' },
      ],
      discounts: [
        { amount: '1.10', name: 'AGENT_DISCOUNT' },
        { amount: '2.2', name: 'AGENT_DISCOUNT' },
      ],
    });
    // Every fee counts, and the derived taxes follow: 100.00 − 80.00 − 15.75.
    expect(breakdown.fees).toEqual(bare('15.75'));
    expect(breakdown.taxes).toEqual(bare('4.25'));
    expect(breakdown.discounts).toEqual(bare('3.30'));
    expect(breakdown.items.map((i) => [i.code, i.label, i.amount.amount])).toEqual([
      ['SUPPLIER', 'supplier fee', '10'],
      ['TICKETING', 'ticketing fee', '5.5'],
      ['FEE', 'fee', '.25'],
      ['AGENT_DISCOUNT', 'agent discount', '1.10'],
      ['AGENT_DISCOUNT', 'agent discount', '2.2'],
    ]);
    // 90071992547409931.10 − 90071992547409930.05 is 0 in floats; it is 1.05.
    const huge = { total: '90071992547409931.10', base: '90071992547409930.05' };
    expect(fromPrice({ ...huge, currency: 'INR' }).taxes).toEqual(inr('1.05'));
    expect(fromPrice(huge).taxes).toEqual(bare('1.05'));
    // Figures that do not add (verbatim text, another currency) keep the first readable amount.
    expect(
      fromPrice({ currency: 'EUR', fees: [{ amount: '5.00' }, { amount: 'N/A' }] }).fees
    ).toEqual({ amount: '5.00', currency: 'EUR' });
  });

  it('counts additional services as charged only when a grand total says so', () => {
    const eur = (amount) => ({ amount, currency: 'EUR' });
    const additionalServices = [{ amount: '30', type: 'CHECKED_BAGS' }];
    // A fare total alone never includes them: a quote, no ancillaries line.
    const fareOnly = fromPrice({
      currency: 'EUR',
      total: '100.00',
      base: '80.00',
      additionalServices,
    });
    expect(fareOnly.total).toEqual(eur('100.00'));
    expect(fareOnly.ancillaries).toBeUndefined();
    expect(fareOnly.items).toBeUndefined();
    expect(fareOnly.taxes).toEqual(eur('20.00'));
    // A grand total alone includes them; the taxes are derived from the fare part only.
    const grandOnly = fromPrice({
      currency: 'EUR',
      grandTotal: '130.00',
      base: '80.00',
      additionalServices,
    });
    expect(grandOnly.ancillaries).toEqual(eur('30.00'));
    expect(grandOnly.taxes).toEqual(eur('20.00'));
    // Equal totals are equal however they are written.
    expect(
      fromPrice({
        currency: 'EUR',
        total: '100',
        grandTotal: '100.00',
        base: '80',
        additionalServices,
      }).ancillaries
    ).toBeUndefined();
    expect(
      fromPrice({ total: '100', grandTotal: '100.00', base: '80', additionalServices }).ancillaries
    ).toBeUndefined();
    // A base above the total cannot produce negative taxes.
    expect(fromPrice({ currency: 'EUR', total: '100.00', base: '120.00' }).taxes).toEqual(
      eur('0.00')
    );
    expect(fromPrice({ total: '100.00', base: '120.00' }).taxes).toEqual({
      amount: '0',
      currency: '',
    });
  });
});

describe('fromTravelerPricings', () => {
  it('groups by traveler type in order of appearance (C-17)', () => {
    const tps = rawById(roundtripFx, '2').travelerPricings;
    const before = snapshot(tps);
    const pax = fromTravelerPricings(tps);
    expect(snapshot(tps)).toBe(before);
    expect(pax.map((p) => [p.type, p.count, p.unit.total.amount, p.travelerIds])).toEqual([
      ['ADT', 2, '11186.75', ['1', '2']],
      ['CHD', 1, '8615.56', ['3']],
      ['INF', 1, '1028.48', ['4']],
    ]);
    expect(pax[0].unit.items.map((i) => i.code)).toEqual(['K3', 'IN', 'P2', 'WO']);
    expect(pax[0].unit.perPax).toEqual(inr('11186.75'));
  });

  it('maps every traveler type, keeps the billed price and tolerates junk', () => {
    const tp = (travelerType, travelerId) => ({
      travelerId,
      travelerType,
      fareOption: 'INCLUSIVE_TOUR',
      price: { currency: 'USD', total: '10.00', base: '8.00' },
      billedPrice: { currency: 'EUR', grandTotal: '9.20' },
    });
    const pax = fromTravelerPricings([
      tp('SEATED_INFANT', 5),
      tp('YOUNG', '6'),
      tp('SENIOR', '7'),
      tp('STUDENT', '8'),
      tp('SENIOR', '9'),
      null,
    ]);
    expect(pax.map((p) => [p.type, p.count, p.travelerIds])).toEqual([
      ['INS', 1, ['5']],
      ['YTH', 1, ['6']],
      ['SRC', 2, ['7', '9']],
      ['STU', 1, ['8']],
    ]);
    expect(pax[0].fareOption).toBe('INCLUSIVE_TOUR');
    expect(pax[0].unit.billing).toEqual({ amount: '9.20', currency: 'EUR' });
    expect(fromTravelerPricings(undefined)).toEqual([]);
  });
});

describe('fromBaggage', () => {
  it('converts pieces, pounds and chargeable bags per traveler type and segment (C-16)', () => {
    const tps = [
      {
        travelerType: 'ADULT',
        fareDetailsBySegment: [
          {
            segmentId: '1',
            includedCheckedBags: { quantity: 2 },
            includedCabinBags: { quantity: 1 },
            additionalServices: {
              chargeableCheckedBags: { id: '1', quantity: 1, weight: 50, weightUnit: 'LB' },
              chargeableCabinBags: { id: '2', quantity: 1 },
            },
          },
          { segmentId: 2, includedCheckedBags: { weight: 50, weightUnit: 'LB' } },
        ],
      },
      { travelerType: 'ADULT', fareDetailsBySegment: [{ segmentId: '1' }] },
      {
        travelerType: 'HELD_INFANT',
        // The spec example spells it without the "s" (C-35).
        fareDetailBySegment: [{ segmentId: '1', includedCheckedBags: { quantity: 0 } }],
      },
    ];
    const price = {
      currency: 'USD',
      additionalServices: [
        { amount: '35.00', type: 'CHECKED_BAGS' },
        { amount: '20.00', type: 'CABIN_BAGS' },
      ],
    };
    const before = snapshot(tps);
    const baggage = fromBaggage(tps, { price });
    expect(snapshot(tps)).toBe(before);
    expect(baggage).toEqual({
      bySegment: true,
      items: [
        {
          paxType: 'ADT',
          segmentId: '1',
          cabin: [
            { included: true, quantity: 1 },
            { included: false, quantity: 1, price: { amount: '20.00', currency: 'USD' } },
          ],
          checked: [
            { included: true, quantity: 2 },
            {
              included: false,
              quantity: 1,
              weightKg: 22.7,
              price: { amount: '35.00', currency: 'USD' },
            },
          ],
        },
        {
          paxType: 'ADT',
          segmentId: '2',
          cabin: [],
          checked: [{ included: true, weightKg: 22.7 }],
        },
        { paxType: 'INF', segmentId: '1', cabin: [], checked: [] },
      ],
    });
    expect(fromBaggage(tps, { offerId: 's1:9' }).items.map((i) => i.segmentId)).toEqual([
      's1:9:1',
      's1:9:2',
      's1:9:1',
    ]);
    // Without the offer price the chargeable bag is still listed, unpriced.
    expect(fromBaggage(tps).items[0].checked[1]).toEqual({
      included: false,
      quantity: 1,
      weightKg: 22.7,
    });
    expect(fromBaggage(undefined)).toEqual({ bySegment: true, items: [] });
  });
});

describe('fromFareRules', () => {
  const rules = rawById(roundtripFx, '5').fareRules;

  it('derives conditions and penalties from the rule categories', () => {
    const { conditions, fareRules } = fromFareRules(rules, { refundableFare: true });
    expect(conditions).toEqual({
      refundable: 'partial',
      changeable: true,
      changePenalty: inr('3000.00'),
      cancelPenalty: inr('3500.00'),
      notes: ['CANCELLATION PERMITTED BEFORE DEPARTURE AGAINST A FEE OF INR 3500 PER PASSENGER'],
    });
    expect(fareRules.summary).toEqual(conditions);
    expect(fareRules.penalties).toEqual([
      { type: 'cancel', when: 'before_departure', amount: inr('3500.00') },
      { type: 'change', when: 'before_departure', amount: inr('3000.00') },
    ]);
    expect(fareRules.raw).toEqual([
      {
        title: 'REFUND · PENALTIES',
        text: 'CANCELLATION PERMITTED BEFORE DEPARTURE AGAINST A FEE OF INR 3500 PER PASSENGER',
      },
    ]);
    expect(
      fromFareRules(rules, undefined, { instantTicketingRequired: true }).conditions.holdAllowed
    ).toBe(false);
  });

  it('covers free, forbidden and unknown cases', () => {
    const of = (list, pricingOptions) =>
      fromFareRules({ currency: 'EUR', rules: list }, pricingOptions).conditions;
    expect(
      of([
        { category: 'REFUND', notApplicable: true },
        { category: 'EXCHANGE', notApplicable: true },
      ])
    ).toEqual({ refundable: false, changeable: false });
    expect(
      of([
        { category: 'CANCELLATION', isChargeable: false, maxPenaltyAmount: '0.00' },
        { category: 'REBOOK', circumstances: 'AFTER_DEPARTURE', maxPenaltyAmount: '50' },
        { category: 'REISSUE', maxPenaltyAmount: '75.5' },
      ])
    ).toEqual({
      refundable: true,
      changeable: true,
      changePenalty: { amount: '75.50', currency: 'EUR' },
      cancelPenalty: { amount: '0.00', currency: 'EUR' },
      notes: ['AFTER_DEPARTURE'],
    });
    expect(
      fromFareRules({
        currency: 'EUR',
        rules: [{ category: 'REBOOK', circumstances: 'AFTER_DEPARTURE', maxPenaltyAmount: '50' }],
      }).fareRules.penalties
    ).toEqual([
      { type: 'change', when: 'AFTER_DEPARTURE', amount: { amount: '50.00', currency: 'EUR' } },
    ]);
    // No rules: the pricing options decide, else nothing is promised.
    expect(
      fromFareRules(undefined, { refundableFare: true, noPenaltyFare: true }).conditions
    ).toEqual({
      refundable: true,
      changeable: true,
    });
    expect(fromFareRules(undefined, undefined)).toEqual({
      conditions: { refundable: false, changeable: false },
      fareRules: { summary: { refundable: false, changeable: false }, penalties: [] },
    });
  });

  it('borrows the given currency when the rules name none and compares penalties exactly', () => {
    const list = [
      { category: 'REFUND', maxPenaltyAmount: '9007199254740992.00' },
      {
        category: 'REFUND',
        maxPenaltyAmount: '9007199254740993.00',
        circumstances: 'AFTER_DEPARTURE',
      },
      { category: 'EXCHANGE', isChargeable: true, maxPenaltyAmount: '25' },
    ];
    // 2^53 and 2^53 + 1 are one and the same float: only exact arithmetic picks the larger.
    expect(fromFareRules({ rules: list }).conditions.cancelPenalty).toEqual({
      amount: '9007199254740993.00',
      currency: '',
    });
    const { conditions, fareRules } = fromFareRules({ rules: list }, undefined, {
      currency: 'INR',
    });
    expect(conditions.cancelPenalty).toEqual(inr('9007199254740993.00'));
    expect(conditions.changePenalty).toEqual(inr('25.00'));
    expect(fareRules.penalties.map((p) => p.amount.currency)).toEqual(['INR', 'INR', 'INR']);
    // The rules' own currency wins over the borrowed one.
    expect(
      fromFareRules({ currency: 'EUR', rules: list }, undefined, { currency: 'INR' }).conditions
        .changePenalty
    ).toEqual({ amount: '25.00', currency: 'EUR' });

    const refundable = (rule) =>
      fromFareRules({ currency: 'EUR', rules: [{ category: 'REFUND', ...rule }] }).conditions
        .refundable;
    expect(refundable({ isChargeable: true, maxPenaltyAmount: '150A' })).toBe('partial');
    expect(refundable({ isChargeable: true, maxPenaltyAmount: '0.00' })).toBe(true);
    expect(refundable({ isChargeable: true, maxPenaltyAmount: '0.001' })).toBe('partial');
    expect(refundable({ isChargeable: true, maxPenaltyAmount: 'N/A' })).toBe(true);
    expect(refundable({ isChargeable: true })).toBe(true);
  });
});

describe('fromAmenities', () => {
  it('maps amenity types, seat characteristics and meal services', () => {
    expect(
      fromAmenities(
        [
          { code: 'W1', description: 'HIGH SPEED WIFI', isChargeable: true, amenityType: 'WIFI' },
          { description: 'SOFT DRINKS', isChargeable: false, amenityType: 'BEVERAGE' },
          {
            description: 'LIE FLAT SEAT',
            amenityType: 'SEAT',
            amenitySeat: { legSpace: 198, spaceUnit: 'CENTIMETERS', tilt: 'FULL_FLAT' },
          },
          { description: 'PETS IN CABIN', isChargeable: true, amenityType: 'PETS' },
          { description: 'NO TYPE' },
          null,
        ],
        [{ label: 'Dinner' }, {}]
      )
    ).toEqual([
      { type: 'wifi', value: 'HIGH SPEED WIFI', label: 'HIGH SPEED WIFI', paid: true, code: 'W1' },
      { type: 'meal', value: 'SOFT DRINKS', label: 'SOFT DRINKS', paid: false },
      { type: 'seat_pitch', value: '198 centimeters, full flat', label: 'LIE FLAT SEAT' },
      { type: 'pets', value: 'PETS IN CABIN', label: 'PETS IN CABIN', paid: true },
      { type: 'other', value: 'NO TYPE', label: 'NO TYPE' },
      { type: 'meal', value: 'Dinner', label: 'Dinner' },
    ]);
    // A leg space of 0 is no measurement: only the tilt describes the seat.
    expect(
      fromAmenities([{ amenityType: 'SEAT', amenitySeat: { legSpace: 0, tilt: 'ANGLE_FLAT' } }])
    ).toEqual([{ type: 'seat_pitch', value: 'angle flat' }]);
    expect(fromAmenities(undefined)).toEqual([]);
    expect(fromAmenities('nope', 'nope')).toEqual([]);
  });
});

// ── toDateGrid ──────────────────────────────────────────────────────────────────────────────────

describe('toDateGrid', () => {
  const flexOffer = (id, out, back, total) => ({
    id,
    itineraries: [
      { segments: [{ departure: { iataCode: 'DEL', at: `${out}T06:00:00` } }] },
      ...(back ? [{ segments: [{ departure: { iataCode: 'BOM', at: `${back}T18:00:00` } }] }] : []),
    ],
    price: { currency: 'INR', total, grandTotal: total },
  });

  it('places the cheapest offer of each date pair and leaves the gaps null', () => {
    const grid = toDateGrid([
      flexOffer('1', `${Y}-11-20`, `${Y}-11-27`, '32000.00'),
      flexOffer('2', `${Y}-11-20`, `${Y}-11-27`, '30500.00'),
      flexOffer('3', `${Y}-11-19`, `${Y}-11-28`, '29000.00'),
      flexOffer('4', `${Y}-11-21`, `${Y}-11-27`, '31000.50'),
      { id: '5', itineraries: [], price: { currency: 'INR', total: '1.00' } },
      { id: '6', itineraries: flexOffer('6', `${Y}-11-22`, `${Y}-11-27`, '1').itineraries },
    ]);
    expect(grid).toEqual({
      rows: [`${Y}-11-19`, `${Y}-11-20`, `${Y}-11-21`],
      cols: [`${Y}-11-27`, `${Y}-11-28`],
      cells: [
        [null, { price: inr('29000.00'), offerId: '3' }],
        [{ price: inr('30500.00'), offerId: '2' }, null],
        [{ price: inr('31000.50'), offerId: '4' }, null],
      ],
    });
  });

  it('builds a single row of cells per date for one-way offers', () => {
    const grid = toDateGrid([
      flexOffer('1', `${Y}-11-21`, undefined, '5200.00'),
      flexOffer('2', `${Y}-11-20`, undefined, '5600.00'),
      flexOffer('3', `${Y}-11-20`, undefined, '5100.00'),
    ]);
    expect(grid).toEqual({
      rows: [`${Y}-11-20`, `${Y}-11-21`],
      cells: [[{ price: inr('5100.00'), offerId: '3' }], [{ price: inr('5200.00'), offerId: '1' }]],
    });
    expect(grid.cols).toBeUndefined();
  });

  it('accepts converted offers and keeps their scoped ids', () => {
    const session = fromSearchResponse(roundtripFx, { sessionId: 's1', places: INDIA_PLACES });
    expect(toDateGrid(session.offers)).toEqual({
      rows: [`${Y}-11-20`],
      cols: [`${Y}-11-27`],
      cells: [[{ price: inr('30489.00'), offerId: 's1:6' }]],
    });
    expect(toDateGrid(session.sliceOffers[1])).toEqual({
      rows: [`${Y}-11-27`],
      cells: [[{ price: inr('15307.50'), offerId: 's1:14' }]],
    });
    expect(toDateGrid(undefined)).toEqual({ rows: [], cells: [] });
  });

  it('hands out price copies, keeps one-way strays out of a return grid and never mixes currencies', () => {
    const session = fromSearchResponse(roundtripFx, { sessionId: 's1' });
    const totals = () => snapshot(session.offers.map((o) => o.price.total));
    const before = totals();
    const grid = toDateGrid(session.offers);
    grid.cells[0][0].price.amount = '0.00';
    expect(totals()).toBe(before);

    const out = `${Y}-11-20`;
    const back = `${Y}-11-27`;
    const euro = {
      ...flexOffer('9', out, back, '10.00'),
      price: { currency: 'EUR', total: '10.00', grandTotal: '10.00' },
    };
    expect(
      toDateGrid([
        flexOffer('1', out, back, '32000.00'),
        // Cheaper as a number, but in another currency: it never takes the cell.
        euro,
        // No return date: no cell, and no empty row, in a grid of date pairs.
        flexOffer('2', `${Y}-11-25`, undefined, '1.00'),
        // The same price again: the first offer keeps the cell.
        flexOffer('3', out, back, '32000'),
      ])
    ).toEqual({
      rows: [out],
      cols: [back],
      cells: [[{ price: inr('32000.00'), offerId: '1' }]],
    });
  });
});

// ── matchOfferSignature ─────────────────────────────────────────────────────────────────────────

describe('matchOfferSignature', () => {
  const first = fromSearchResponse(roundtripFx, { sessionId: 'a' });
  const second = fromSearchResponse(roundtripFx, { sessionId: 'b', places: INDIA_PLACES });

  it('re-matches the same flights across responses whatever the ids and offsets', () => {
    expect(matchOfferSignature(first.offers[2], second.offers[2])).toBe(true);
    expect(matchOfferSignature(first.offers[2], rawById(roundtripFx, '3'))).toBe(true);
    expect(matchOfferSignature(rawById(roundtripFx, '3'), rawById(roundtripFx, '3'))).toBe(true);
    // The one-way offer of the round-trip response flies the same flight as the fan-out one.
    expect(matchOfferSignature(first.sliceOffers[0][0], rawById(onewayOutFx, '1'))).toBe(true);
    // A converted offer without raw is matched on its own segments.
    const noRaw = omit(second.offers[2], 'raw');
    expect(matchOfferSignature(noRaw, first.offers[2])).toBe(true);
  });

  it('tells different flights, dates and slice splits apart', () => {
    expect(matchOfferSignature(first.offers[0], first.offers[1])).toBe(false);
    // Offers 2 and 3 share the return flight only.
    expect(matchOfferSignature(first.offers[1], first.offers[2])).toBe(false);
    // The combined offer is not its own outbound half.
    expect(matchOfferSignature(first.offers[0], first.sliceOffers[0][0])).toBe(false);
    const shifted = JSON.parse(snapshot(rawById(roundtripFx, '1')));
    shifted.itineraries[0].segments[0].departure.at = `${Y}-11-21T06:10:00`;
    expect(matchOfferSignature(shifted, rawById(roundtripFx, '1'))).toBe(false);
    expect(matchOfferSignature(undefined, undefined)).toBe(false);
    expect(matchOfferSignature({}, {})).toBe(false);
    expect(matchOfferSignature({ itineraries: [] }, { itineraries: [] })).toBe(false);
  });

  it('never matches on segments that identify no flight', () => {
    const anonymous = { itineraries: [{ segments: [{}] }] };
    expect(matchOfferSignature(anonymous, anonymous)).toBe(false);
    const noTime = { itineraries: [{ segments: [{ carrierCode: 'AI', number: '101' }] }] };
    expect(matchOfferSignature(noTime, JSON.parse(snapshot(noTime)))).toBe(false);
    const noNumber = {
      slices: [
        { segments: [{ marketingCarrier: { code: 'AI' }, departureAt: `${Y}-11-20T06:00:00` }] },
      ],
    };
    expect(matchOfferSignature(noNumber, JSON.parse(snapshot(noNumber)))).toBe(false);
    // One anonymous segment spoils the whole offer, however well the others match.
    const flight = { carrierCode: 'AI', number: 101, departure: { at: `${Y}-11-20T06:00:00` } };
    const mixed = { itineraries: [{ segments: [flight, {}] }] };
    expect(matchOfferSignature(mixed, JSON.parse(snapshot(mixed)))).toBe(false);
    // The number may be a string or an integer, the time with or without seconds.
    expect(
      matchOfferSignature(
        { itineraries: [{ segments: [flight] }] },
        {
          itineraries: [
            {
              segments: [
                { carrierCode: 'ai', number: '101', departure: { at: `${Y}-11-20T06:00` } },
              ],
            },
          ],
        }
      )
    ).toBe(true);
  });
});

// ── swagger sanity ──────────────────────────────────────────────────────────────────────────────

describe('swagger checks are real', () => {
  it('rejects a body the schema does not allow', SLOW, () => {
    const body = toSearchRequest(ONE_WAY);
    expect(validateAgainst(SEARCH, QUERY, { ...body, sources: ['XX'] }).valid).toBe(false);
    expect(validateAgainst(SEARCH, QUERY, { ...body, travelers: [] }).valid).toBe(false);
    const missing = omit(body, 'originDestinations');
    expect(validateAgainst(SEARCH, QUERY, missing).valid).toBe(false);
    const badWindow = JSON.parse(snapshot(body));
    badWindow.originDestinations[0].departureDateTimeRange.dateWindow = 'I9D';
    expect(validateAgainst(SEARCH, QUERY, badWindow).valid).toBe(false);
  });
});
