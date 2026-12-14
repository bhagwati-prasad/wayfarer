// Tests of the pure filter / facet / sort / rank engine (src/modules/filters.js, docs/api/05-search.md §2).
// Twelve synthetic round trips DEL ⇄ DXB (deep-frozen, so any mutation of an input throws) cover
// stops, airlines, alliances, prices, local times across UTC offsets, durations, layovers, baggage,
// refundability, self-transfer, aircraft, cabins and flight numbers; every expected value below is
// derived by hand from that table, not from the engine.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEIGHTS,
  SORT_KEYS,
  TIME_BUCKETS,
  activeChips,
  applyFilters,
  combinable,
  computeFacets,
  createFiltersModule,
  dedupeOffers,
  defaultFilters,
  groupBySlice,
  isDefault,
  matches,
  mergeFacets,
  priceBounds,
  priceHistogram,
  rank,
  sortOffers,
  summarize,
  tagOffers,
} from '../../src/modules/filters.js';
import { AuthError, ConfigError, ValidationError } from '../../src/errors/index.js';
import { createI18n } from '../../src/utils/i18n.js';
import { deepFreeze, deepMerge } from '../../src/utils/object.js';
import { createTestClient, createTestContext } from '../helpers/ctx.js';

// ── synthetic data ──────────────────────────────────────────────────────────────────────────────

const OFFSET = { DEL: '+05:30', BOM: '+05:30', DXB: '+04:00', DOH: '+03:00', MCT: '+04:00' };
const PLACE_NAME = { DEL: 'Delhi', BOM: 'Mumbai', DXB: 'Dubai', DOH: 'Doha', MCT: 'Muscat' };
const AIRLINE = {
  AI: { code: 'AI', name: 'Air India', alliance: 'Star Alliance' },
  EK: { code: 'EK', name: 'Emirates' },
  '6E': { code: '6E', name: 'IndiGo', lowCost: true },
  QR: { code: 'QR', name: 'Qatar Airways', alliance: 'oneworld' },
  WY: { code: 'WY', name: 'Oman Air', alliance: 'oneworld' },
};
const AIRCRAFT = {
  320: 'Airbus A320',
  '32N': 'Airbus A320neo',
  321: 'Airbus A321',
  359: 'Airbus A350-900',
  388: 'Airbus A380-800',
  738: 'Boeing 737-800',
  788: 'Boeing 787-8',
};

const place = (code) => ({
  code,
  type: 'airport',
  name: PLACE_NAME[code],
  city: PLACE_NAME[code],
  country: '',
  countryCode: '',
  tz: '',
});
const minutes = (from, to) => (Date.parse(to) - Date.parse(from)) / 60000;

/** One flight: local `YYYY-MM-DDTHH:mm` times, stamped with the UTC offset of each airport. */
const flight = (carrier, number, from, to, dep, arr, aircraft) => ({
  carrier,
  number,
  from,
  to,
  dep: `${dep}:00${OFFSET[from]}`,
  arr: `${arr}:00${OFFSET[to]}`,
  aircraft,
});

// Outbound DEL → DXB on 2 Nov: duration, stops and the local departure / arrival of each option.
const OUT = {
  // 225 min, non-stop, 06:45 → 09:00
  A: [flight('AI', '915', 'DEL', 'DXB', '2026-11-02T06:45', '2026-11-02T09:00', '788')],
  // 225 min, non-stop, 04:15 → 06:30
  B: [flight('EK', '511', 'DEL', 'DXB', '2026-11-02T04:15', '2026-11-02T06:30', '388')],
  // 225 min, non-stop, 13:10 → 15:25
  C: [flight('6E', '1461', 'DEL', 'DXB', '2026-11-02T13:10', '2026-11-02T15:25', '321')],
  // 455 min, 1 stop (DOH 130 min), 03:50 → 09:55
  D: [
    flight('QR', '571', 'DEL', 'DOH', '2026-11-02T03:50', '2026-11-02T05:35', '359'),
    flight('QR', '1002', 'DOH', 'DXB', '2026-11-02T07:45', '2026-11-02T09:55', '320'),
  ],
  // 525 min, 1 stop (BOM 200 min), 18:00 → 01:15 next day
  E: [
    flight('AI', '665', 'DEL', 'BOM', '2026-11-02T18:00', '2026-11-02T20:10', '32N'),
    flight('AI', '983', 'BOM', 'DXB', '2026-11-02T23:30', '2026-11-03T01:15', '788'),
  ],
  // 845 min, 1 stop (MCT 561 min, overnight), 21:55 → 10:30 next day
  F: [
    flight('WY', '242', 'DEL', 'MCT', '2026-11-02T21:55', '2026-11-02T23:59', '738'),
    flight('WY', '601', 'MCT', 'DXB', '2026-11-03T09:20', '2026-11-03T10:30', '738'),
  ],
  // 610 min, 2 stops (BOM 140 min self-transfer, MCT 105 min), 05:30 → 14:10
  G: [
    flight('6E', '2001', 'DEL', 'BOM', '2026-11-02T05:30', '2026-11-02T07:40', '320'),
    flight('WY', '204', 'BOM', 'MCT', '2026-11-02T10:00', '2026-11-02T11:15', '738'),
    flight('WY', '609', 'MCT', 'DXB', '2026-11-02T13:00', '2026-11-02T14:10', '738'),
  ],
};
// Return DXB → DEL on 9 Nov.
const RET = {
  // 200 min, non-stop, 10:30 → 15:20
  A: [flight('AI', '916', 'DXB', 'DEL', '2026-11-09T10:30', '2026-11-09T15:20', '788')],
  // 200 min, non-stop, 22:00 → 02:50 next day
  B: [flight('EK', '510', 'DXB', 'DEL', '2026-11-09T22:00', '2026-11-10T02:50', '388')],
  // 200 min, non-stop, 16:40 → 21:30
  C: [flight('6E', '1462', 'DXB', 'DEL', '2026-11-09T16:40', '2026-11-09T21:30', '321')],
  // 390 min, 1 stop (DOH 95 min), 11:00 → 19:00
  D: [
    flight('QR', '1003', 'DXB', 'DOH', '2026-11-09T11:00', '2026-11-09T11:10', '320'),
    flight('QR', '570', 'DOH', 'DEL', '2026-11-09T12:45', '2026-11-09T19:00', '359'),
  ],
};

function buildSlice(id, flights, { cabin = 'economy', selfTransferAt = -1 } = {}) {
  const segments = flights.map((f, i) => ({
    id: `${id}-seg${i + 1}`,
    marketingCarrier: { ...AIRLINE[f.carrier] },
    operatingCarrier: { ...AIRLINE[f.carrier] },
    flightNumber: f.number,
    aircraft: { code: f.aircraft, name: AIRCRAFT[f.aircraft] },
    origin: place(f.from),
    destination: place(f.to),
    departureAt: f.dep,
    arrivalAt: f.arr,
    durationMinutes: minutes(f.dep, f.arr),
    cabin,
  }));
  const first = flights[0];
  const last = flights[flights.length - 1];
  return {
    id,
    origin: place(first.from),
    destination: place(last.to),
    departureAt: first.dep,
    arrivalAt: last.arr,
    durationMinutes: minutes(first.dep, last.arr),
    stops: flights.length - 1,
    segments,
    layovers: flights.slice(1).map((next, i) => ({
      airport: place(flights[i].to),
      durationMinutes: minutes(flights[i].arr, next.dep),
      overnight: flights[i].arr.slice(0, 10) !== next.dep.slice(0, 10),
      selfTransfer: i === selfTransferAt,
      airportChange: false,
    })),
    dayChange: first.dep.slice(0, 10) === last.arr.slice(0, 10) ? 0 : 1,
  };
}

const inr = (amount) => ({ amount, currency: 'INR' });

function buildOffer(id, slices, amount, extra = {}) {
  const { refundable = false, bags = 0, emissionsKg, selfTransfer = false, tags = [] } = extra;
  const total = extra.total === undefined ? inr(amount) : extra.total;
  const offer = {
    id,
    owner: { ...slices[0].segments[0].marketingCarrier },
    slices,
    passengers: [],
    baggage: {
      items: [
        {
          paxType: 'ADT',
          cabin: [{ included: true, quantity: 1, weightKg: 7 }],
          checked:
            bags > 0
              ? [{ included: true, quantity: bags, weightKg: 23 }]
              : [{ included: false, quantity: 1, price: inr('2500.00') }],
        },
      ],
    },
    conditions: { refundable, changeable: refundable !== false },
    tags,
    expiresAt: '2026-10-01T12:00:00+00:00',
    selfTransfer,
  };
  if (total) {
    offer.price = { total, base: total, taxes: inr('0.00'), fees: inr('0.00'), perPax: total };
  }
  if (emissionsKg !== undefined) offer.emissionsKg = emissionsKg;
  return offer;
}

/** A combined round trip: `out` / `ret` are keys of `OUT` / `RET`. */
function roundTrip(id, out, ret, amount, extra = {}) {
  const [cabinOut, cabinRet] = extra.cabins || ['economy', 'economy'];
  return buildOffer(
    id,
    [
      buildSlice(`${id}-out`, OUT[out], {
        cabin: cabinOut,
        selfTransferAt: extra.selfTransfer ? 0 : -1,
      }),
      buildSlice(`${id}-ret`, RET[ret], { cabin: cabinRet }),
    ],
    amount,
    extra
  );
}

/** A per-slice offer (split mode). */
function sliceOffer(id, sliceIndex, flights, amount, extra = {}) {
  return {
    ...buildOffer(id, [buildSlice(`${id}-s`, flights)], amount, extra),
    sliceIndex,
    ...extra.more,
  };
}

// id   out ret  price      refundable bags  emissions  notes
const OFFERS = deepFreeze([
  roundTrip('o01', 'A', 'A', '30000.00', { refundable: true, bags: 1, emissionsKg: 520 }),
  roundTrip('o02', 'B', 'B', '42000.00', {
    refundable: 'partial',
    bags: 2,
    emissionsKg: 610,
    cabins: ['business', 'business'],
  }),
  roundTrip('o03', 'C', 'C', '21000.00', { emissionsKg: 480 }),
  roundTrip('o04', 'D', 'D', '26000.00', { refundable: true, bags: 1, emissionsKg: 700 }),
  roundTrip('o05', 'E', 'A', '24000.00', { bags: 1, emissionsKg: 650 }),
  roundTrip('o06', 'F', 'C', '19000.00', { emissionsKg: 720 }),
  roundTrip('o07', 'G', 'C', '19000.00', { emissionsKg: 800, selfTransfer: true }),
  roundTrip('o08', 'A', 'B', '36000.00', {
    refundable: true,
    bags: 1,
    emissionsKg: 560,
    cabins: ['economy', 'business'],
  }),
  roundTrip('o09', 'C', 'A', '25500.50'),
  roundTrip('o10', 'B', 'A', '33000.00', { refundable: 'partial', bags: 2, emissionsKg: 590 }),
  roundTrip('o11', 'C', 'B', '27000.00', { emissionsKg: 530 }),
  roundTrip('o12', 'D', 'B', '31000.00', {
    refundable: true,
    bags: 1,
    emissionsKg: 680,
    cabins: ['business', 'business'],
  }),
]);

const ALL = OFFERS.map((o) => o.id);
const ids = (offers) => offers.map((o) => o.id);
const filtered = (filters) => ids(applyFilters(OFFERS, filters));
const without = (...excluded) => ALL.filter((id) => !excluded.includes(id));
const bucket = (list, value) => list.find((b) => b.value === value);
const total = (numbers) => numbers.reduce((a, b) => a + b, 0);

/** Deterministic shuffle (reversal + rotation) — no randomness in tests. */
const reorder = (list) => {
  const reversed = list.slice().reverse();
  return [...reversed.slice(5), ...reversed.slice(0, 5)];
};

const FACETS = deepFreeze(computeFacets(OFFERS, { currency: 'INR', sliceCount: 2 }));

// ── constants ───────────────────────────────────────────────────────────────────────────────────

describe('constants', () => {
  it('exposes the time buckets, sort keys and default weights', () => {
    expect(TIME_BUCKETS).toEqual(['early_morning', 'morning', 'afternoon', 'evening']);
    expect(SORT_KEYS).toEqual(['best', 'price', 'duration', 'departure', 'arrival', 'emissions']);
    expect(DEFAULT_WEIGHTS).toEqual({
      price: 0.45,
      duration: 0.25,
      stops: 0.15,
      selfTransfer: 0.1,
      departure: 0.05,
    });
    expect(total(Object.values(DEFAULT_WEIGHTS))).toBeCloseTo(1, 10);
    expect(Object.isFrozen(TIME_BUCKETS)).toBe(true);
    expect(Object.isFrozen(SORT_KEYS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_WEIGHTS)).toBe(true);
  });
});

// ── applyFilters / matches ──────────────────────────────────────────────────────────────────────

describe('applyFilters / matches', () => {
  it('returns every offer, as a new array of the same objects, when nothing is filtered', () => {
    for (const filters of [undefined, null, {}, { stops: [], airlines: [], departure: {} }]) {
      const out = applyFilters(OFFERS, filters);
      expect(out).not.toBe(OFFERS);
      expect(out).toHaveLength(12);
      out.forEach((offer, i) => expect(offer).toBe(OFFERS[i]));
    }
    expect(applyFilters(undefined, { stops: [0] })).toEqual([]);
    expect(applyFilters([], { stops: [0] })).toEqual([]);
  });

  it('matches() agrees with applyFilters() for one offer', () => {
    const filters = { stops: [0], refundable: true };
    expect(matches(OFFERS[0], filters)).toBe(true);
    expect(matches(OFFERS[2], filters)).toBe(false);
    expect(matches(OFFERS[3], filters)).toBe(false);
    expect(matches(OFFERS[3], undefined)).toBe(true);
    expect(OFFERS.filter((o) => matches(o, filters)).map((o) => o.id)).toEqual(filtered(filters));
  });

  it('stops: the most stops of any slice must be listed', () => {
    expect(filtered({ stops: [0] })).toEqual(['o01', 'o02', 'o03', 'o08', 'o09', 'o10', 'o11']);
    expect(filtered({ stops: [1] })).toEqual(['o04', 'o05', 'o06', 'o12']);
    expect(filtered({ stops: [2] })).toEqual(['o07']);
    expect(filtered({ stops: [1, 2] })).toEqual(['o04', 'o05', 'o06', 'o07', 'o12']);
    expect(filtered({ stops: [3] })).toEqual([]);
  });

  it('airlines: every marketing carrier must be listed (codes are case-insensitive)', () => {
    expect(filtered({ airlines: ['AI'] })).toEqual(['o01', 'o05']);
    expect(filtered({ airlines: ['ai', 'ek'] })).toEqual(['o01', 'o02', 'o05', 'o08', 'o10']);
    expect(filtered({ airlines: ['6E', 'WY'] })).toEqual(['o03', 'o06', 'o07']);
    expect(filtered({ airlines: ['LH'] })).toEqual([]);
  });

  it('alliances: every marketing carrier must belong to a listed alliance', () => {
    expect(filtered({ alliances: ['oneworld'] })).toEqual(['o04']);
    expect(filtered({ alliances: ['Star Alliance'] })).toEqual(['o01', 'o05']);
    expect(filtered({ alliances: ['star alliance', 'ONEWORLD'] })).toEqual(['o01', 'o04', 'o05']);
    expect(filtered({ alliances: ['SkyTeam'] })).toEqual([]);
  });

  it('price: compares the total numerically, bounds inclusive', () => {
    expect(filtered({ price: { max: 25500.5 } })).toEqual(['o03', 'o05', 'o06', 'o07', 'o09']);
    expect(filtered({ price: { max: 25500.49 } })).toEqual(['o03', 'o05', 'o06', 'o07']);
    expect(filtered({ price: { min: 30000, max: 36000 } })).toEqual(['o01', 'o08', 'o10', 'o12']);
    expect(filtered({ price: { min: 36000.01 } })).toEqual(['o02']);
    expect(filtered({ price: { min: 19000, max: 42000 } })).toEqual(ALL);
    expect(filtered({ price: {} })).toEqual(ALL);
  });

  it('price: amounts are numbers, not strings (9999 < 10000 < 100000)', () => {
    const offers = ['100000.00', '9999.00', '10000.00'].map((amount, i) =>
      buildOffer(`p${i}`, [buildSlice(`p${i}-s`, OUT.A)], amount)
    );
    expect(ids(applyFilters(offers, { price: { max: 10000 } }))).toEqual(['p1', 'p2']);
    expect(ids(applyFilters(offers, { price: { min: 10000 } }))).toEqual(['p0', 'p2']);
    expect(ids(sortOffers(offers, { key: 'price' }))).toEqual(['p1', 'p2', 'p0']);
    expect(priceBounds(offers)).toEqual({ min: 9999, max: 100000 });
    expect(summarize(offers).cheapest.id).toBe('p1');
  });

  it('reads numeric bounds that arrive as strings and ignores empty or non-numeric ones', () => {
    // a bound from a URL or a form field must filter, not be dropped without a word
    expect(filtered({ price: { max: '25500.5' } })).toEqual(['o03', 'o05', 'o06', 'o07', 'o09']);
    expect(filtered({ price: { min: '30000', max: ' 36000 ' } })).toEqual([
      'o01',
      'o08',
      'o10',
      'o12',
    ]);
    expect(filtered({ durationMax: '455' })).toEqual(without('o05', 'o06', 'o07'));
    expect(filtered({ layoverMin: '120', layoverMax: '180' })).toEqual(
      without('o04', 'o05', 'o06', 'o07')
    );
    const empty = { price: { min: '', max: 'cheap' }, durationMax: ' ', layoverMax: null };
    expect(filtered(empty)).toEqual(ALL);
    expect(filtered({ price: { min: true, max: [30000] }, layoverMin: {} })).toEqual(ALL);
    expect(isDefault(empty, FACETS)).toBe(true);
    expect(isDefault({ price: { max: '30000' } }, FACETS)).toBe(false);
    expect(isDefault({ price: { max: '42000' }, durationMax: '845' }, FACETS)).toBe(true);
    expect(activeChips({ price: { max: '30000' } }, FACETS, undefined, { locale: 'en' })).toEqual([
      { key: 'price', label: 'Up to ₹30,000', remove: { price: {} } },
    ]);
  });

  it('departure: buckets are keyed by slice index and read the airport-local first departure', () => {
    expect(filtered({ departure: { 0: ['morning'] } })).toEqual(['o01', 'o08']);
    expect(filtered({ departure: { 0: ['early_morning'] } })).toEqual([
      'o02',
      'o04',
      'o07',
      'o10',
      'o12',
    ]);
    expect(filtered({ departure: { 0: ['night'] } })).toEqual(['o02', 'o04', 'o07', 'o10', 'o12']);
    expect(filtered({ departure: { 0: ['afternoon', 'evening'] } })).toEqual([
      'o03',
      'o05',
      'o06',
      'o09',
      'o11',
    ]);
    expect(filtered({ departure: { 1: ['evening'] } })).toEqual(['o02', 'o08', 'o11', 'o12']);
    expect(filtered({ departure: { 0: ['morning'], 1: ['evening'] } })).toEqual(['o08']);
    expect(filtered({ departure: { 1: ['early_morning'] } })).toEqual([]);
    // an empty list, an unknown bucket or a slice the trip does not have restricts nothing
    expect(filtered({ departure: { 0: [], 1: ['nonsense'], 5: ['morning'] } })).toEqual(ALL);
  });

  it('arrival: reads the airport-local arrival of the last segment', () => {
    expect(filtered({ arrival: { 0: ['early_morning'] } })).toEqual(['o05']);
    expect(filtered({ arrival: { 0: ['afternoon'] } })).toEqual(['o03', 'o07', 'o09', 'o11']);
    expect(filtered({ arrival: { 1: ['afternoon'] } })).toEqual(['o01', 'o05', 'o09', 'o10']);
    expect(filtered({ arrival: { 1: ['early_morning', 'evening'] } })).toEqual([
      'o02',
      'o03',
      'o04',
      'o06',
      'o07',
      'o08',
      'o11',
      'o12',
    ]);
    expect(filtered({ arrival: { 0: ['morning'], 1: ['afternoon'] } })).toEqual(['o01', 'o10']);
  });

  it('time buckets never depend on the UTC offset or the host zone', () => {
    const at = (dep, arr) => ({
      id: `t-${dep}`,
      slices: [{ id: 's', segments: [{ id: 'g', departureAt: dep, arrivalAt: arr }] }],
    });
    // 23:30 in Los Angeles is 07:30 UTC the next day; 00:20 in Auckland is 11:20 UTC the day before
    const la = at('2026-11-02T23:30:00-08:00', '2026-11-03T05:10:00-05:00');
    const akl = at('2026-11-02T00:20:00+13:00', '2026-11-02T13:05:00+13:00');
    const bare = at('2026-11-02T06:45:00', '2026-11-02T11:59:00');
    expect(matches(la, { departure: { 0: ['evening'] } })).toBe(true);
    expect(matches(la, { departure: { 0: ['morning'] } })).toBe(false);
    expect(matches(la, { arrival: { 0: ['early_morning'] } })).toBe(true);
    expect(matches(akl, { departure: { 0: ['early_morning'] } })).toBe(true);
    expect(matches(akl, { arrival: { 0: ['afternoon'] } })).toBe(true);
    expect(matches(bare, { departure: { 0: ['morning'] }, arrival: { 0: ['morning'] } })).toBe(
      true
    );
    const facets = computeFacets([la, akl, bare]);
    expect(facets.departure[0].map((b) => b.count)).toEqual([1, 1, 0, 1]);
    expect(facets.arrival[0].map((b) => b.count)).toEqual([1, 1, 1, 0]);
  });

  it('durationMax: no slice may be longer', () => {
    const direct = ['o01', 'o02', 'o03', 'o08', 'o09', 'o10', 'o11'];
    expect(filtered({ durationMax: 225 })).toEqual(direct);
    expect(filtered({ durationMax: 224 })).toEqual([]);
    expect(filtered({ durationMax: 455 })).toEqual(without('o05', 'o06', 'o07'));
    expect(filtered({ durationMax: 610 })).toEqual(without('o06'));
    expect(filtered({ durationMax: 845 })).toEqual(ALL);
  });

  it('layoverMin / layoverMax: every connection must lie within, non-stops pass', () => {
    expect(filtered({ layoverMin: 120 })).toEqual(without('o04', 'o07'));
    expect(filtered({ layoverMax: 180 })).toEqual(without('o05', 'o06'));
    expect(filtered({ layoverMin: 120, layoverMax: 180 })).toEqual(
      without('o04', 'o05', 'o06', 'o07')
    );
    expect(filtered({ layoverMin: 95, layoverMax: 561 })).toEqual(ALL);
    expect(filtered({ layoverMin: 600 })).toEqual([
      'o01',
      'o02',
      'o03',
      'o08',
      'o09',
      'o10',
      'o11',
    ]);
  });

  it('layoverAirports: every connection airport must be allowed', () => {
    expect(filtered({ layoverAirports: ['DOH'] })).toEqual(without('o05', 'o06', 'o07'));
    expect(filtered({ layoverAirports: ['bom', 'mct'] })).toEqual(without('o04', 'o12'));
    expect(filtered({ layoverAirports: ['BOM'] })).toEqual(without('o04', 'o06', 'o07', 'o12'));
  });

  it('excludeAirports: no segment may touch a listed airport', () => {
    expect(filtered({ excludeAirports: ['BOM'] })).toEqual(without('o05', 'o07'));
    expect(filtered({ excludeAirports: ['doh', 'MCT'] })).toEqual(
      without('o04', 'o06', 'o07', 'o12')
    );
    expect(filtered({ excludeAirports: ['DXB'] })).toEqual([]);
  });

  it('excludeAirports: a technical stop touches its airport without being a connection', () => {
    const slice = buildSlice('ts-s', OUT.A);
    const stop = {
      airport: place('MCT'),
      arrivalAt: '2026-11-02T07:40:00+04:00',
      departureAt: '2026-11-02T08:25:00+04:00',
      durationMinutes: 45,
    };
    const unknown = { airport: { code: '', name: '' }, durationMinutes: 0 };
    const stopping = buildOffer(
      'ts',
      [{ ...slice, segments: [{ ...slice.segments[0], technicalStops: [stop, unknown, null] }] }],
      '100.00'
    );
    expect(matches(stopping, { excludeAirports: ['MCT'] })).toBe(false);
    expect(matches(stopping, { excludeAirports: ['mct', 'DOH'] })).toBe(false);
    expect(matches(stopping, { excludeAirports: ['DOH'] })).toBe(true);
    // still one flight: no stop for the stops filter, no connection for the layover filters
    expect(matches(stopping, { stops: [0], layoverAirports: ['DOH'], layoverMax: 10 })).toBe(true);
    const facets = computeFacets([stopping]);
    expect(facets.stops).toEqual([{ value: 0, count: 1, minPrice: inr('100.00') }]);
    expect(facets.layoverAirports).toEqual([]);
    expect(facets.layover).toEqual({ min: 0, max: 0 });
  });

  it('baggageIncluded / refundable: true requires the feature, false restricts nothing', () => {
    expect(filtered({ baggageIncluded: true })).toEqual([
      'o01',
      'o02',
      'o04',
      'o05',
      'o08',
      'o10',
      'o12',
    ]);
    expect(filtered({ baggageIncluded: false })).toEqual(ALL);
    // 'partial' counts as refundable
    expect(filtered({ refundable: true })).toEqual(['o01', 'o02', 'o04', 'o08', 'o10', 'o12']);
    expect(filtered({ refundable: false })).toEqual(ALL);
  });

  it('baggageIncluded: reads the adult allowance on every segment', () => {
    const base = buildOffer('b', [buildSlice('b-s', OUT.D)], '100.00');
    const item = (paxType, included, extra = {}) => ({
      paxType,
      cabin: [],
      checked: included === null ? [] : [{ included, ...extra }],
    });
    const withItems = (items, more = {}) => ({ ...base, baggage: { items }, ...more });
    const wants = { baggageIncluded: true };
    expect(matches(withItems([item('ADT', true), item('ADT', true)]), wants)).toBe(true);
    expect(matches(withItems([item('ADT', true), item('ADT', false)]), wants)).toBe(false);
    expect(matches(withItems([item('ADT', true), item('ADT', null)]), wants)).toBe(false);
    expect(matches(withItems([item('ADT', true, { quantity: 0 })]), wants)).toBe(false);
    expect(matches(withItems([item('ADT', true, { weightKg: 23 })]), wants)).toBe(true);
    // the adult decides when several passenger types are listed; else the first listed type
    expect(matches(withItems([item('CHD', false), item('ADT', true)]), wants)).toBe(true);
    expect(matches(withItems([item('CHD', true), item('INF', false)]), wants)).toBe(true);
    // without an itemised allowance the pricing flag of the search decides
    expect(matches(withItems([]), wants)).toBe(false);
    expect(
      matches(withItems([], { pricingOptions: { includedCheckedBagsOnly: true } }), wants)
    ).toBe(true);
  });

  it('selfTransfer: false hides self-transfer offers', () => {
    expect(filtered({ selfTransfer: false })).toEqual(without('o07'));
    expect(filtered({ selfTransfer: true })).toEqual(ALL);
    // the offer-level flag alone is enough
    const flagged = { ...OFFERS[0], id: 'st', selfTransfer: true };
    expect(matches(flagged, { selfTransfer: false })).toBe(false);
  });

  it('aircraft: every aircraft flown must be listed', () => {
    expect(filtered({ aircraft: ['388'] })).toEqual(['o02']);
    expect(filtered({ aircraft: ['388', '788'] })).toEqual(['o01', 'o02', 'o08', 'o10']);
    expect(filtered({ aircraft: ['32n', '788'] })).toEqual(['o01', 'o05']);
    expect(filtered({ aircraft: ['744'] })).toEqual([]);
  });

  it('flightNumbers: the offer must contain one of the flights', () => {
    expect(filtered({ flightNumbers: ['EK511'] })).toEqual(['o02', 'o10']);
    expect(filtered({ flightNumbers: ['ek 0510'] })).toEqual(['o02', 'o08', 'o11', 'o12']);
    expect(filtered({ flightNumbers: ['915'] })).toEqual(['o01', 'o08']);
    expect(filtered({ flightNumbers: ['QR-571', '6E1462'] })).toEqual([
      'o03',
      'o04',
      'o06',
      'o07',
      'o12',
    ]);
    // the carrier matters when it is given
    expect(filtered({ flightNumbers: ['EK915'] })).toEqual([]);
    // a segment may carry the designator in full
    const full = {
      id: 'f',
      slices: [{ id: 's', segments: [{ id: 'g', flightNumber: 'LH 0760' }] }],
    };
    expect(matches(full, { flightNumbers: ['LH760'] })).toBe(true);
    expect(matches(full, { flightNumbers: ['760'] })).toBe(true);
    expect(matches(full, { flightNumbers: ['LH761'] })).toBe(false);
  });

  it('cabinOnly: no segment may fly another cabin', () => {
    expect(filtered({ cabinOnly: 'business' })).toEqual(['o02', 'o12']);
    expect(filtered({ cabinOnly: 'economy' })).toEqual(without('o02', 'o08', 'o12'));
    expect(filtered({ cabinOnly: 'first' })).toEqual([]);
    expect(filtered({ cabinOnly: null })).toEqual(ALL);
  });

  it('combines keys with AND', () => {
    expect(filtered({ stops: [0], airlines: ['AI', 'EK'], refundable: true })).toEqual([
      'o01',
      'o02',
      'o08',
      'o10',
    ]);
    expect(
      filtered({
        stops: [0, 1],
        price: { max: 31000 },
        departure: { 0: ['early_morning'] },
        baggageIncluded: true,
        layoverAirports: ['DOH'],
        selfTransfer: false,
      })
    ).toEqual(['o04', 'o12']);
  });

  it('missing data never excludes an offer from an allow-list or a range', () => {
    const bare = { id: 'bare', slices: [{ id: 's', segments: [{ id: 'g' }] }] };
    const strict = {
      stops: [0],
      airlines: ['AI'],
      price: { min: 1, max: 2 },
      departure: { 0: ['morning'] },
      arrival: { 0: ['morning'] },
      durationMax: 10,
      layoverMin: 60,
      layoverMax: 90,
      layoverAirports: ['DOH'],
      excludeAirports: ['BOM'],
      aircraft: ['388'],
      cabinOnly: 'business',
    };
    expect(matches(bare, strict)).toBe(true);
    expect(matches({}, strict)).toBe(true);
    // … but the feature toggles, alliances and flight numbers need positive evidence
    expect(matches(bare, { baggageIncluded: true })).toBe(false);
    expect(matches(bare, { refundable: true })).toBe(false);
    expect(matches(bare, { flightNumbers: ['AI915'] })).toBe(false);
    expect(matches(OFFERS[2], { alliances: ['oneworld'] })).toBe(false);
  });

  it('derives stops, duration and layovers from the segments when the slice does not state them', () => {
    const slice = buildSlice('x-s', OUT.D);
    const lean = {
      id: 'x',
      slices: [{ id: slice.id, segments: slice.segments }],
      price: { total: inr('5000.00') },
    };
    expect(matches(lean, { stops: [1] })).toBe(true);
    expect(matches(lean, { stops: [0] })).toBe(false);
    expect(matches(lean, { durationMax: 455 })).toBe(true);
    expect(matches(lean, { durationMax: 454 })).toBe(false);
    // 05:35+03:00 → 07:45+03:00 in Doha
    expect(matches(lean, { layoverMin: 130, layoverMax: 130 })).toBe(true);
    expect(matches(lean, { layoverMax: 129 })).toBe(false);
    expect(matches(lean, { layoverAirports: ['DOH'] })).toBe(true);
    expect(matches(lean, { layoverAirports: ['BOM'] })).toBe(false);
    const facets = computeFacets([lean]);
    expect(facets.duration).toEqual({ min: 455, max: 455 });
    expect(facets.layover).toEqual({ min: 130, max: 130 });
    expect(facets.layoverAirports).toEqual([
      { value: 'DOH', count: 1, minPrice: inr('5000.00'), label: 'Doha' },
    ]);
  });

  it('completes a layover list that is shorter than the connections of the slice', () => {
    // two connections (BOM 140 min, MCT 105 min) but only the first one is listed
    const slice = buildSlice('lv-s', OUT.G);
    const partial = buildOffer('lv', [{ ...slice, layovers: [slice.layovers[0]] }], '100.00');
    expect(matches(partial, { layoverAirports: ['BOM'] })).toBe(false);
    expect(matches(partial, { layoverAirports: ['BOM', 'MCT'] })).toBe(true);
    expect(matches(partial, { layoverMin: 105 })).toBe(true);
    expect(matches(partial, { layoverMin: 106 })).toBe(false);
    const facets = computeFacets([partial]);
    expect(facets.layover).toEqual({ min: 105, max: 140 });
    expect(facets.layoverAirports.map((b) => b.label)).toEqual(['Mumbai', 'Muscat']);
  });
});

// ── sortOffers / rank ───────────────────────────────────────────────────────────────────────────

describe('sortOffers', () => {
  const sorted = (sort, options) => ids(sortOffers(OFFERS, sort, options));

  it('price: ascending and descending, equal prices keep their input order', () => {
    const asc = [
      'o06',
      'o07',
      'o03',
      'o05',
      'o09',
      'o04',
      'o11',
      'o01',
      'o12',
      'o10',
      'o08',
      'o02',
    ];
    const desc = [
      'o02',
      'o08',
      'o10',
      'o12',
      'o01',
      'o11',
      'o04',
      'o09',
      'o05',
      'o03',
      'o06',
      'o07',
    ];
    expect(sorted({ key: 'price' })).toEqual(asc);
    expect(sorted({ key: 'price', dir: 'asc' })).toEqual(asc);
    expect(sorted({ key: 'price', dir: 'desc' })).toEqual(desc);
    expect(sorted('price')).toEqual(asc);
  });

  it('duration: total minutes of all slices', () => {
    const tied = ['o01', 'o02', 'o03', 'o08', 'o09', 'o10', 'o11'];
    expect(sorted({ key: 'duration' })).toEqual([...tied, 'o12', 'o05', 'o07', 'o04', 'o06']);
    expect(sorted({ key: 'duration', dir: 'desc' })).toEqual([
      'o06',
      'o04',
      'o07',
      'o05',
      'o12',
      ...tied,
    ]);
  });

  it('departure: local departure of the first slice', () => {
    expect(sorted({ key: 'departure' })).toEqual([
      'o04',
      'o12',
      'o02',
      'o10',
      'o07',
      'o01',
      'o08',
      'o03',
      'o09',
      'o11',
      'o05',
      'o06',
    ]);
    expect(sorted({ key: 'departure', dir: 'desc' })).toEqual([
      'o06',
      'o05',
      'o03',
      'o09',
      'o11',
      'o01',
      'o08',
      'o07',
      'o02',
      'o10',
      'o04',
      'o12',
    ]);
  });

  it('arrival: local arrival of the first slice, across midnight', () => {
    expect(sorted({ key: 'arrival' })).toEqual([
      'o02',
      'o10',
      'o01',
      'o08',
      'o04',
      'o12',
      'o07',
      'o03',
      'o09',
      'o11',
      'o05',
      'o06',
    ]);
    expect(sorted({ key: 'arrival', dir: 'desc' })).toEqual([
      'o06',
      'o05',
      'o03',
      'o09',
      'o11',
      'o07',
      'o04',
      'o12',
      'o01',
      'o08',
      'o02',
      'o10',
    ]);
  });

  it('emissions: offers without a value come last in both directions', () => {
    expect(sorted({ key: 'emissions' })).toEqual([
      'o03',
      'o01',
      'o11',
      'o08',
      'o10',
      'o02',
      'o05',
      'o12',
      'o04',
      'o06',
      'o07',
      'o09',
    ]);
    expect(sorted({ key: 'emissions', dir: 'desc' })).toEqual([
      'o07',
      'o06',
      'o04',
      'o12',
      'o05',
      'o02',
      'o10',
      'o08',
      'o11',
      'o01',
      'o03',
      'o09',
    ]);
  });

  it('best: weighted score of price, duration, stops, self-transfer and departure sanity', () => {
    // scores with DEFAULT_WEIGHTS (price span 23000, duration span 620, stops span 2):
    // o03 .039 · o09 .127 · o11 .157 · o01 .215 · o10 .285 · o05 .294 · o06 .325 · o08 .333 ·
    // o07 .408 · o12 .416 · o02 .461 · o04 .470
    const best = [
      'o03',
      'o09',
      'o11',
      'o01',
      'o10',
      'o05',
      'o06',
      'o08',
      'o07',
      'o12',
      'o02',
      'o04',
    ];
    expect(sorted({ key: 'best' })).toEqual(best);
    expect(sorted(undefined)).toEqual(best);
    expect(sorted({ key: 'best', dir: 'desc' })).toEqual(best.slice().reverse());
    expect(ids(rank(OFFERS))).toEqual(best);
    expect(ids(rank(reorder(OFFERS)))).toEqual(best);
  });

  it('best: weights are overridable', () => {
    const only = (key) => ({
      price: 0,
      duration: 0,
      stops: 0,
      selfTransfer: 0,
      departure: 0,
      [key]: 1,
    });
    expect(sorted({ key: 'best' }, { weights: only('price') })).toEqual(sorted({ key: 'price' }));
    expect(ids(rank(OFFERS, only('duration')))).toEqual(sorted({ key: 'duration' }));
    // stops: 0 stops in total, then 1 (o05, o06, o12), then 2 (o04: 1 + 1, o07: 2 + 0)
    expect(ids(rank(OFFERS, only('stops')))).toEqual([
      'o01',
      'o02',
      'o03',
      'o08',
      'o09',
      'o10',
      'o11',
      'o05',
      'o06',
      'o12',
      'o04',
      'o07',
    ]);
    // self-transfer penalty only: o07 last, everything else in input order
    expect(ids(rank(OFFERS, only('selfTransfer')))).toEqual([...without('o07'), 'o07']);
    // departure sanity only: 03:50 (o04, o12) worst, then 04:15 (o02, o10), then 05:30 (o07)
    expect(ids(rank(OFFERS, only('departure'))).slice(-5)).toEqual([
      'o07',
      'o02',
      'o10',
      'o04',
      'o12',
    ]);
    // a partial override keeps the other defaults
    expect(ids(rank(OFFERS, { price: 0 }))[0]).toBe('o01');
  });

  it('an airport change is penalised like a self-transfer', () => {
    const plain = buildOffer('plain', [buildSlice('plain-s', OUT.D)], '100.00');
    const changed = {
      ...plain,
      id: 'changed',
      slices: [
        { ...plain.slices[0], layovers: [{ ...plain.slices[0].layovers[0], airportChange: true }] },
      ],
    };
    expect(ids(rank([changed, plain]))).toEqual(['plain', 'changed']);
    expect(ids(rank([changed, plain], { selfTransfer: 0 }))).toEqual(['changed', 'plain']);
  });

  it('is stable, returns a new array and never mutates the input', () => {
    const input = OFFERS.slice();
    const out = sortOffers(input, { key: 'duration' });
    expect(out).not.toBe(input);
    expect(input).toEqual(OFFERS);
    expect(out.every((offer) => OFFERS.includes(offer))).toBe(true);
    // equal durations follow whatever order they came in
    const reversed = OFFERS.slice().reverse();
    expect(ids(sortOffers(reversed, { key: 'duration' })).slice(0, 7)).toEqual([
      'o11',
      'o10',
      'o09',
      'o08',
      'o03',
      'o02',
      'o01',
    ]);
    expect(ids(sortOffers(reversed, { key: 'price', dir: 'desc' })).slice(-2)).toEqual([
      'o07',
      'o06',
    ]);
    expect(sortOffers(undefined, { key: 'price' })).toEqual([]);
  });

  it('unpriced offers sort last by price and are never the cheapest', () => {
    const unpriced = buildOffer('u1', [buildSlice('u1-s', OUT.A)], undefined, { total: null });
    const offers = [unpriced, OFFERS[1], OFFERS[2]];
    expect(ids(sortOffers(offers, { key: 'price' }))).toEqual(['o03', 'o02', 'u1']);
    expect(ids(sortOffers(offers, { key: 'price', dir: 'desc' }))).toEqual(['o02', 'o03', 'u1']);
    expect(summarize(offers).cheapest.id).toBe('o03');
    expect(summarize([unpriced]).cheapest).toBeUndefined();
    expect(summarize([unpriced]).best.id).toBe('u1');
    expect(matches(unpriced, { price: { min: 1, max: 2 } })).toBe(true);
  });

  it('rejects an unknown sort key, direction or weight with a ValidationError', () => {
    const issueOf = (fn) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        return e.issues[0];
      }
      throw new Error('expected a ValidationError');
    };
    expect(issueOf(() => sortOffers(OFFERS, { key: 'cheapest' }))).toMatchObject({
      path: 'sort.key',
      code: 'invalid_sort_key',
    });
    expect(issueOf(() => sortOffers(OFFERS, { key: 'price', dir: 'up' }))).toMatchObject({
      path: 'sort.dir',
      code: 'invalid_sort_dir',
    });
    expect(issueOf(() => sortOffers(OFFERS, 42))).toMatchObject({ path: 'sort' });
    // a value without a string form is still reported as a ValidationError, not as a TypeError
    expect(issueOf(() => sortOffers(OFFERS, { key: Object.create(null) }))).toMatchObject({
      path: 'sort.key',
      code: 'invalid_sort_key',
      params: { value: 'object' },
    });
    expect(issueOf(() => rank(OFFERS, { price: -1 }))).toMatchObject({
      path: 'weights.price',
      code: 'invalid_weight',
    });
    expect(issueOf(() => rank(OFFERS, { duration: Number.NaN }))).toMatchObject({
      path: 'weights.duration',
    });
    expect(issueOf(() => tagOffers(OFFERS, 'heavy'))).toMatchObject({ path: 'weights' });
  });
});

// ── tagOffers / summarize ───────────────────────────────────────────────────────────────────────

describe('tagOffers / summarize', () => {
  const tagsById = (offers) => Object.fromEntries(offers.map((o) => [o.id, o.tags]));

  it('awards each tag to exactly one offer, ties broken by the better best score', () => {
    const tagged = tagOffers(OFFERS);
    for (const tag of ['cheapest', 'fastest', 'best', 'earliest']) {
      expect(tagged.filter((o) => o.tags.includes(tag))).toHaveLength(1);
    }
    // best scores (see sortOffers): o03 .039 · o06 .325 · o07 .408 · o12 .416 · o04 .470
    expect(tagsById(tagged)).toEqual({
      o01: [],
      o02: [],
      o03: ['fastest', 'best'], // 425 min like six others: the best of them (and the cheapest)
      o04: [],
      o05: [],
      o06: ['cheapest'], // 19000 like o07, which needs two stops and a self-transfer
      o07: [],
      o08: [],
      o09: [],
      o10: [],
      o11: [],
      o12: ['earliest'], // 03:50 like o04, whose return takes 390 min instead of 200
    });
  });

  it('breaks a tie on equal scores by the smaller id, in natural order', () => {
    // three identical itineraries at one price: only the id tells them apart
    const twins = ['s:10', 's:9', 's:2'].map((id) =>
      buildOffer(id, [buildSlice(id, OUT.A)], '500')
    );
    for (const offers of [twins, twins.slice().reverse(), [twins[1], twins[2], twins[0]]]) {
      expect(tagsById(tagOffers(offers))).toEqual({
        's:2': ['cheapest', 'fastest', 'best', 'earliest'],
        's:9': [],
        's:10': [],
      });
      const summary = summarize(offers);
      expect(summary.cheapest).toBe(twins[2]);
      expect(summary.best).toBe(twins[2]);
    }
    // zero padding does not make two ids equal: the tie still has one winner in every order
    const padded = ['a-07', 'a-7'].map((id) => buildOffer(id, [buildSlice(id, OUT.A)], '500'));
    expect(summarize(padded).cheapest.id).toBe('a-07');
    expect(summarize(padded.slice().reverse()).cheapest.id).toBe('a-07');
    // a non-numeric part decides before a later number does
    const mixed = ['b:1', 'a:2'].map((id) => buildOffer(id, [buildSlice(id, OUT.A)], '500'));
    expect(summarize(mixed).fastest.id).toBe('a:2');
  });

  it('gives fastest and earliest to the offer worth taking, not to a dearer twin', () => {
    // the same flights sold in economy and, at four times the price, in business
    const business = roundTrip('f1', 'A', 'A', '123000.00', { cabins: ['business', 'business'] });
    const economy = roundTrip('f2', 'A', 'A', '30000.00');
    const slower = roundTrip('f3', 'D', 'A', '20000.00'); // cheapest and earliest (03:50)
    for (const offers of [
      [business, economy, slower],
      [slower, economy, business],
    ]) {
      const summary = summarize(offers);
      expect(summary.fastest).toBe(economy);
      expect(summary.cheapest).toBe(slower);
      expect(summary.earliest).toBe(slower);
    }
    expect(tagOffers([business, economy]).map((o) => o.tags)).toEqual([
      [],
      ['cheapest', 'fastest', 'best', 'earliest'],
    ]);
  });

  it('is deterministic whatever the input order', () => {
    const expected = tagsById(tagOffers(OFFERS));
    expect(tagsById(tagOffers(reorder(OFFERS)))).toEqual(expected);
    expect(tagsById(tagOffers(OFFERS.slice().reverse()))).toEqual(expected);
    expect(ids(tagOffers(reorder(OFFERS)))).toEqual(ids(reorder(OFFERS)));
  });

  it('returns new objects and leaves the input untouched', () => {
    const tagged = tagOffers(OFFERS);
    tagged.forEach((offer, i) => {
      expect(offer).not.toBe(OFFERS[i]);
      expect(offer.tags).not.toBe(OFFERS[i].tags);
      expect(offer.slices).toBe(OFFERS[i].slices);
      expect({ ...offer, tags: [] }).toEqual(OFFERS[i]);
    });
    expect(OFFERS.every((o) => o.tags.length === 0)).toBe(true);
  });

  it('replaces stale computed tags and keeps the others', () => {
    const offers = [
      { ...OFFERS[0], tags: ['recommended', 'cheapest', 'recommended'] },
      { ...OFFERS[5], tags: ['best', 'visa_letter'] },
    ];
    const tagged = tagOffers(offers);
    // o01 is faster (425 vs 1045 min) and earlier (06:45 vs 21:55); o06 is cheaper and, with
    // 0.25 (duration) + 0.15 (one stop) against 0.45 (price), also scores best
    expect(tagged[0].tags).toEqual(['fastest', 'earliest', 'recommended']);
    expect(tagged[1].tags).toEqual(['cheapest', 'best', 'visa_letter']);
    expect(tagOffers(tagged)).toEqual(tagged);
  });

  it('a single offer wins every tag; an empty list yields nothing', () => {
    expect(tagOffers([OFFERS[3]])[0].tags).toEqual(['cheapest', 'fastest', 'best', 'earliest']);
    expect(tagOffers([])).toEqual([]);
    expect(tagOffers(undefined)).toEqual([]);
    expect(summarize([])).toEqual({ count: 0 });
    expect(summarize(undefined)).toEqual({ count: 0 });
    // entries that are not offers are counted but never win a highlight
    expect(summarize([null])).toEqual({ count: 1 });
    expect(summarize([null, 'junk', 7])).toEqual({ count: 3 });
  });

  it('carries raw and every other field over by reference', () => {
    const raw = deepFreeze({ type: 'flight-offer', id: '1', itineraries: [{ segments: [] }] });
    const offer = deepFreeze({ ...OFFERS[0], id: 'r1', raw, source: 'GDS', tags: ['recommended'] });
    const [tagged] = tagOffers([offer]);
    expect(tagged.raw).toBe(raw);
    expect(tagged.price).toBe(offer.price);
    expect(tagged.source).toBe('GDS');
    expect(tagged.tags).toEqual(['cheapest', 'fastest', 'best', 'earliest', 'recommended']);
    expect(offer.tags).toEqual(['recommended']);
    // the other functions hand back the very same objects
    expect(applyFilters([offer], { stops: [0] })[0]).toBe(offer);
    expect(sortOffers([offer], { key: 'price' })[0]).toBe(offer);
    expect(dedupeOffers([offer])[0]).toBe(offer);
    expect(summarize([offer]).best).toBe(offer);
    expect([...groupBySlice([offer], 0).values()][0][0]).toBe(offer);
  });

  it('summarize returns the same winners as the original objects', () => {
    const summary = summarize(OFFERS);
    expect(summary.count).toBe(12);
    expect(summary.cheapest).toBe(OFFERS[5]);
    expect(summary.fastest).toBe(OFFERS[2]);
    expect(summary.best).toBe(OFFERS[2]);
    expect(summary.earliest).toBe(OFFERS[11]);
    const shuffled = summarize(reorder(OFFERS));
    expect(shuffled.cheapest).toBe(OFFERS[5]);
    expect(shuffled.fastest).toBe(OFFERS[2]);
    expect(shuffled.best).toBe(OFFERS[2]);
    expect(shuffled.earliest).toBe(OFFERS[11]);
  });

  it('custom weights move the best tag', () => {
    const weights = { price: 1, duration: 0, stops: 0, selfTransfer: 0, departure: 0 };
    expect(summarize(OFFERS, weights).best.id).toBe('o06');
    expect(tagOffers(OFFERS, weights).find((o) => o.tags.includes('best')).id).toBe('o06');
  });
});

// ── computeFacets ───────────────────────────────────────────────────────────────────────────────

describe('computeFacets', () => {
  it('counts offers and min prices per stop count', () => {
    expect(FACETS.stops).toEqual([
      { value: 0, count: 7, minPrice: inr('21000.00') },
      { value: 1, count: 4, minPrice: inr('19000.00') },
      { value: 2, count: 1, minPrice: inr('19000.00') },
    ]);
  });

  it('counts airlines, alliances and aircraft once per offer, ordered by label', () => {
    expect(FACETS.airlines).toEqual([
      { value: 'AI', count: 5, minPrice: inr('24000.00'), label: 'Air India' },
      { value: 'EK', count: 5, minPrice: inr('27000.00'), label: 'Emirates' },
      { value: '6E', count: 5, minPrice: inr('19000.00'), label: 'IndiGo' },
      { value: 'WY', count: 2, minPrice: inr('19000.00'), label: 'Oman Air' },
      { value: 'QR', count: 2, minPrice: inr('26000.00'), label: 'Qatar Airways' },
    ]);
    // alliances: only offers flown entirely by members (o04 · o01 and o05)
    expect(FACETS.alliances).toEqual([
      { value: 'oneworld', count: 1, minPrice: inr('26000.00') },
      { value: 'Star Alliance', count: 2, minPrice: inr('24000.00') },
    ]);
    expect(FACETS.aircraft).toEqual([
      { value: '320', count: 3, minPrice: inr('19000.00'), label: 'Airbus A320' },
      { value: '32N', count: 1, minPrice: inr('24000.00'), label: 'Airbus A320neo' },
      { value: '321', count: 5, minPrice: inr('19000.00'), label: 'Airbus A321' },
      { value: '359', count: 2, minPrice: inr('26000.00'), label: 'Airbus A350-900' },
      { value: '388', count: 5, minPrice: inr('27000.00'), label: 'Airbus A380-800' },
      { value: '738', count: 2, minPrice: inr('19000.00'), label: 'Boeing 737-800' },
      { value: '788', count: 5, minPrice: inr('24000.00'), label: 'Boeing 787-8' },
    ]);
  });

  it('price range and a 20-bin histogram that sums to the offer count', () => {
    expect(FACETS.price.min).toBe(19000);
    expect(FACETS.price.max).toBe(42000);
    // bin width 1150: 19000 ×2 → 0, 21000 → 1, 24000 → 4, 25500.5 → 5, 26000 and 27000 → 6,
    // 30000 → 9, 31000 → 10, 33000 → 12, 36000 → 14, 42000 → 19 (the last bin includes the max)
    expect(FACETS.price.histogram).toEqual([
      2, 1, 0, 0, 1, 1, 2, 0, 0, 1, 1, 0, 1, 0, 1, 0, 0, 0, 0, 1,
    ]);
    expect(FACETS.price.histogram).toHaveLength(20);
    expect(total(FACETS.price.histogram)).toBe(OFFERS.length);
  });

  it('duration and layover ranges', () => {
    expect(FACETS.duration).toEqual({ min: 225, max: 845 });
    expect(FACETS.layover).toEqual({ min: 95, max: 561 });
    expect(FACETS.layoverAirports).toEqual([
      { value: 'DOH', count: 2, minPrice: inr('26000.00'), label: 'Doha' },
      { value: 'BOM', count: 2, minPrice: inr('19000.00'), label: 'Mumbai' },
      { value: 'MCT', count: 2, minPrice: inr('19000.00'), label: 'Muscat' },
    ]);
  });

  it('per-slice departure and arrival buckets, in chronological order, zero counts included', () => {
    expect(Object.keys(FACETS.departure)).toEqual(['0', '1']);
    expect(Object.keys(FACETS.arrival)).toEqual(['0', '1']);
    expect(FACETS.departure[0]).toEqual([
      { value: 'early_morning', count: 5, minPrice: inr('19000.00') },
      { value: 'morning', count: 2, minPrice: inr('30000.00') },
      { value: 'afternoon', count: 3, minPrice: inr('21000.00') },
      { value: 'evening', count: 2, minPrice: inr('19000.00') },
    ]);
    expect(FACETS.departure[1]).toEqual([
      { value: 'early_morning', count: 0 },
      { value: 'morning', count: 5, minPrice: inr('24000.00') },
      { value: 'afternoon', count: 3, minPrice: inr('19000.00') },
      { value: 'evening', count: 4, minPrice: inr('27000.00') },
    ]);
    expect(FACETS.arrival[0]).toEqual([
      { value: 'early_morning', count: 1, minPrice: inr('24000.00') },
      { value: 'morning', count: 7, minPrice: inr('19000.00') },
      { value: 'afternoon', count: 4, minPrice: inr('19000.00') },
      { value: 'evening', count: 0 },
    ]);
    expect(FACETS.arrival[1]).toEqual([
      { value: 'early_morning', count: 4, minPrice: inr('27000.00') },
      { value: 'morning', count: 0 },
      { value: 'afternoon', count: 4, minPrice: inr('24000.00') },
      { value: 'evening', count: 4, minPrice: inr('19000.00') },
    ]);
    for (const perSlice of [FACETS.departure, FACETS.arrival]) {
      for (const buckets of Object.values(perSlice)) {
        expect(buckets.map((b) => b.value)).toEqual(TIME_BUCKETS);
        expect(total(buckets.map((b) => b.count))).toBe(OFFERS.length);
      }
    }
  });

  it('feature counts', () => {
    expect(FACETS.features).toEqual({ baggageIncluded: 7, refundable: 6, selfTransfer: 1 });
  });

  it('a bucket count is the number of offers the matching single-value filter can return', () => {
    for (const b of FACETS.stops) expect(filtered({ stops: [b.value] })).toHaveLength(b.count);
    for (const [index, buckets] of Object.entries(FACETS.departure)) {
      for (const b of buckets) {
        expect(filtered({ departure: { [index]: [b.value] } })).toHaveLength(b.count);
      }
    }
    for (const [index, buckets] of Object.entries(FACETS.arrival)) {
      for (const b of buckets) {
        expect(filtered({ arrival: { [index]: [b.value] } })).toHaveLength(b.count);
      }
    }
    for (const b of FACETS.alliances) {
      const kept = applyFilters(OFFERS, { alliances: [b.value] });
      expect(kept).toHaveLength(b.count);
      expect(summarize(kept).cheapest.price.total).toEqual(b.minPrice);
    }
    expect(filtered({ baggageIncluded: true })).toHaveLength(FACETS.features.baggageIncluded);
    expect(filtered({ refundable: true })).toHaveLength(FACETS.features.refundable);
    expect(without(...filtered({ selfTransfer: false }))).toHaveLength(
      FACETS.features.selfTransfer
    );
  });

  it('an allow-list bucket counts the offers that go when its value leaves the full list', () => {
    for (const key of ['airlines', 'aircraft', 'layoverAirports']) {
      const every = FACETS[key].map((b) => b.value);
      expect(filtered({ [key]: every })).toEqual(ALL);
      for (const b of FACETS[key]) {
        const rest = every.filter((value) => value !== b.value);
        const hidden = without(...filtered({ [key]: rest }));
        expect(hidden).toHaveLength(b.count);
        // … and the cheapest of them is the bucket's min price
        const gone = OFFERS.filter((o) => hidden.includes(o.id));
        expect(summarize(gone).cheapest.price.total).toEqual(b.minPrice);
      }
    }
  });

  it('infers the slice count and the currency when they are not given', () => {
    expect(computeFacets(OFFERS)).toEqual(FACETS);
    expect(Object.keys(computeFacets(OFFERS, { sliceCount: 3 }).departure)).toEqual([
      '0',
      '1',
      '2',
    ]);
    expect(computeFacets(OFFERS, { sliceCount: 3 }).departure[2].map((b) => b.count)).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('empty input gives empty facets with a zeroed histogram', () => {
    const empty = {
      stops: [],
      airlines: [],
      alliances: [],
      price: { min: 0, max: 0, histogram: new Array(20).fill(0) },
      duration: { min: 0, max: 0 },
      layover: { min: 0, max: 0 },
      layoverAirports: [],
      departure: {},
      arrival: {},
      aircraft: [],
      features: { baggageIncluded: 0, refundable: 0, selfTransfer: 0 },
    };
    expect(computeFacets([])).toEqual(empty);
    expect(computeFacets(undefined)).toEqual(empty);
    expect(computeFacets([], { sliceCount: 1 }).departure).toEqual({
      0: TIME_BUCKETS.map((value) => ({ value, count: 0 })),
    });
  });

  it('tolerates unpriced offers and ignores prices in another currency', () => {
    const unpriced = buildOffer('u1', [buildSlice('u1-s', OUT.A)], undefined, { total: null });
    const usd = buildOffer('usd', [buildSlice('usd-s', OUT.D)], undefined, {
      total: { amount: '250.00', currency: 'USD' },
    });
    const facets = computeFacets([unpriced, OFFERS[2], usd, OFFERS[0]], { currency: 'INR' });
    expect(facets.stops).toEqual([
      { value: 0, count: 3, minPrice: inr('21000.00') },
      { value: 1, count: 1 },
    ]);
    expect(facets.price.min).toBe(21000);
    expect(facets.price.max).toBe(30000);
    expect(total(facets.price.histogram)).toBe(2);
    expect(bucket(facets.airlines, 'QR')).toEqual({
      value: 'QR',
      count: 1,
      label: 'Qatar Airways',
    });
    // the first priced offer decides the currency when none is given
    expect(computeFacets([usd, OFFERS[2]]).price).toMatchObject({ min: 250, max: 250 });
    expect(computeFacets([unpriced]).price).toEqual({
      min: 0,
      max: 0,
      histogram: new Array(20).fill(0),
    });
  });

  it('canonicalises min prices through money()', () => {
    const offers = [
      buildOffer('m1', [buildSlice('m1-s', OUT.A)], undefined, {
        total: { amount: '1200', currency: 'inr' },
      }),
      buildOffer('m2', [buildSlice('m2-s', OUT.A)], undefined, {
        total: { amount: 1199.5, currency: 'INR' },
      }),
    ];
    expect(computeFacets(offers).stops).toEqual([{ value: 0, count: 2, minPrice: inr('1199.50') }]);
    expect(priceBounds(offers)).toEqual({ min: 1199.5, max: 1200 });
  });

  it('bounds the per-slice facets when an offer carries a junk slice index', () => {
    const junk = { ...sliceOffer('j1', 0, OUT.A, '100.00'), sliceIndex: 4e9 };
    const facets = computeFacets([junk, OFFERS[0]], { sliceCount: 1e12 });
    expect(Object.keys(facets.departure)).toHaveLength(64);
    expect(Object.keys(facets.arrival)).toHaveLength(64);
    // o01 (06:45 → 09:00) is counted under its slices, the junk index under none
    expect(facets.departure[0].map((b) => b.count)).toEqual([0, 1, 0, 0]);
    expect(facets.departure[63].map((b) => b.count)).toEqual([0, 0, 0, 0]);
    expect(facets.stops).toEqual([{ value: 0, count: 2, minPrice: inr('100.00') }]);
    // filters still address the offer by the index it carries
    expect(matches(junk, { departure: { 4000000000: ['evening'] } })).toBe(false);
    expect(matches(junk, { departure: { 4000000000: ['morning'] } })).toBe(true);
  });
});

// ── priceBounds / priceHistogram ────────────────────────────────────────────────────────────────

describe('priceBounds / priceHistogram', () => {
  it('bounds of the totals', () => {
    expect(priceBounds(OFFERS)).toEqual({ min: 19000, max: 42000 });
    expect(priceBounds([OFFERS[8]])).toEqual({ min: 25500.5, max: 25500.5 });
    expect(priceBounds([])).toEqual({ min: 0, max: 0 });
    expect(priceBounds(undefined)).toEqual({ min: 0, max: 0 });
  });

  it('histogram bins always sum to the number of priced offers', () => {
    expect(priceHistogram(OFFERS)).toEqual(FACETS.price.histogram);
    for (const bins of [1, 2, 5, 20, 37]) {
      const histogram = priceHistogram(OFFERS, bins);
      expect(histogram).toHaveLength(bins);
      expect(total(histogram)).toBe(12);
    }
    // width 4600: 19000–23599 (o03, o06, o07) · –28199 (o04, o05, o09, o11) · –32799 (o01, o12) ·
    // –37399 (o08, o10) · –42000 (o02)
    expect(priceHistogram(OFFERS, 5)).toEqual([3, 4, 2, 2, 1]);
    expect(priceHistogram(OFFERS, 1)).toEqual([12]);
  });

  it('puts equal prices in the first bin and returns zeros for no offers', () => {
    expect(priceHistogram([OFFERS[5], OFFERS[6]], 4)).toEqual([2, 0, 0, 0]);
    expect(priceHistogram([], 3)).toEqual([0, 0, 0]);
    expect(priceHistogram(undefined)).toEqual(new Array(20).fill(0));
  });

  it('rejects a bin count that is not an integer between 1 and 1000', () => {
    for (const bins of [0, -1, 2.5, '20', 1001, 1e9, Number.POSITIVE_INFINITY]) {
      expect(() => priceHistogram(OFFERS, bins)).toThrow(ValidationError);
    }
    // a billion bins is refused before anything is allocated
    let issue;
    try {
      priceHistogram(OFFERS, 1e9);
    } catch (e) {
      issue = e.issues[0];
    }
    expect(issue).toMatchObject({
      path: 'bins',
      code: 'invalid_bins',
      params: { value: '1000000000' },
    });
    const widest = priceHistogram(OFFERS, 1000);
    expect(widest).toHaveLength(1000);
    expect(total(widest)).toBe(12);
    expect(widest[0]).toBe(2);
    expect(widest[999]).toBe(1);
  });

  it('bins on exact minor units: a price on a bin boundary falls in the upper bin', () => {
    const priced = (id, amount, currency = 'INR') =>
      buildOffer(id, [buildSlice(`${id}-s`, OUT.A)], undefined, { total: { amount, currency } });
    // in floating point (0.30 − 0.10) / (0.50 − 0.10) · 2 is 0.999…, which would land in bin 0
    const cents = [priced('x1', '0.10'), priced('x2', '0.30'), priced('x3', '0.50')];
    expect(priceHistogram(cents, 2)).toEqual([1, 2]);
    expect(priceHistogram(cents, 4)).toEqual([1, 0, 1, 1]);
    // … and (1.20 − 0.10) / (2.10 − 0.10) · 20 is 10.999…: bin 11, not bin 10
    const wide = [priced('y1', '0.10'), priced('y2', '1.20'), priced('y3', '2.10')];
    const expected = new Array(20).fill(0);
    expected[0] = 1;
    expected[11] = 1;
    expected[19] = 1;
    expect(priceHistogram(wide)).toEqual(expected);
    expect(computeFacets(wide).price).toEqual({ min: 0.1, max: 2.1, histogram: expected });
    // a currency without minor units, and amounts the wire sends without padding
    const yen = [
      priced('z1', '1000', 'JPY'),
      priced('z2', '1500', 'JPY'),
      priced('z3', 2000, 'JPY'),
    ];
    expect(priceHistogram(yen, 2)).toEqual([1, 2]);
    expect(priceBounds(yen)).toEqual({ min: 1000, max: 2000 });
  });
});

// ── defaultFilters / isDefault ──────────────────────────────────────────────────────────────────

describe('defaultFilters / isDefault', () => {
  const OPEN = {
    stops: [],
    airlines: [],
    alliances: [],
    price: {},
    layoverAirports: [],
    excludeAirports: [],
    baggageIncluded: false,
    refundable: false,
    selfTransfer: true,
    aircraft: [],
    flightNumbers: [],
  };

  it('builds the filters that hide nothing', () => {
    const defaults = defaultFilters(FACETS);
    expect(defaults).toStrictEqual({
      ...OPEN,
      departure: { 0: [], 1: [] },
      arrival: { 0: [], 1: [] },
    });
    expect(filtered(defaults)).toEqual(ALL);
    expect(isDefault(defaults, FACETS)).toBe(true);
    expect(activeChips(defaults, FACETS)).toEqual([]);
    expect(defaultFilters(FACETS)).not.toBe(defaults);
    expect(defaultFilters(FACETS).price).not.toBe(defaults.price);
  });

  it('has an entry per trip slice of the facets and none without facets', () => {
    const empty = { ...OPEN, departure: {}, arrival: {} };
    expect(defaultFilters(computeFacets([]))).toStrictEqual(empty);
    expect(defaultFilters(undefined)).toStrictEqual(empty);
    expect(defaultFilters(null)).toStrictEqual(empty);
    expect(defaultFilters(computeFacets([], { sliceCount: 3 })).departure).toEqual({
      0: [],
      1: [],
      2: [],
    });
  });

  it('never goes stale: defaults taken from a first batch still hide nothing later', () => {
    // the first batch spans 21000–42000, 225 min and no layover; later offers are cheaper, longer
    // and connect — bounded defaults would have hidden them
    const first = computeFacets(OFFERS.slice(0, 3));
    expect(first.price).toMatchObject({ min: 21000, max: 42000 });
    expect(first.duration).toEqual({ min: 225, max: 225 });
    expect(first.layover).toEqual({ min: 0, max: 0 });
    const defaults = defaultFilters(first);
    expect(filtered(defaults)).toEqual(ALL);
    expect(isDefault(defaults, FACETS)).toBe(true);
    expect(isDefault(defaultFilters(undefined), FACETS)).toBe(true);
    expect(filtered(defaultFilters(undefined))).toEqual(ALL);
  });

  it('isDefault: empty, missing, out-of-range and all-inclusive values restrict nothing', () => {
    expect(isDefault(undefined, FACETS)).toBe(true);
    expect(isDefault(null, FACETS)).toBe(true);
    expect(isDefault({}, FACETS)).toBe(true);
    expect(isDefault({}, undefined)).toBe(true);
    expect(isDefault({ price: { min: 0, max: 99999 }, durationMax: 2000 }, FACETS)).toBe(true);
    expect(isDefault({ layoverMin: 0, layoverMax: 561 }, FACETS)).toBe(true);
    expect(isDefault({ stops: [0, 1, 2] }, FACETS)).toBe(true);
    expect(isDefault({ airlines: ['AI', 'EK', '6E', 'QR', 'WY'] }, FACETS)).toBe(true);
    expect(isDefault({ aircraft: ['320', '32N', '321', '359', '388', '738', '788'] }, FACETS)).toBe(
      true
    );
    expect(isDefault({ layoverAirports: ['DOH', 'BOM', 'MCT'] }, FACETS)).toBe(true);
    expect(isDefault({ departure: { 0: [...TIME_BUCKETS], 1: [] } }, FACETS)).toBe(true);
    expect(
      isDefault({ baggageIncluded: false, refundable: false, selfTransfer: true }, FACETS)
    ).toBe(true);
    // the all-inclusive lists really hide nothing
    expect(filtered({ stops: [0, 1, 2], airlines: ['AI', 'EK', '6E', 'QR', 'WY'] })).toEqual(ALL);
  });

  it('isDefault: every key can make the filters non-default', () => {
    const active = [
      { stops: [0] },
      { airlines: ['AI'] },
      { alliances: ['oneworld'] },
      { price: { min: 19000.01 } },
      { price: { max: 41999 } },
      { departure: { 0: ['morning'] } },
      { arrival: { 1: ['evening', 'night'] } },
      { durationMax: 844 },
      { layoverMin: 96 },
      { layoverMax: 560 },
      { layoverAirports: ['DOH'] },
      { excludeAirports: ['BOM'] },
      { baggageIncluded: true },
      { refundable: true },
      { selfTransfer: false },
      { aircraft: ['388'] },
      { flightNumbers: ['EK511'] },
      { cabinOnly: 'business' },
    ];
    for (const filters of active) {
      expect(isDefault(filters, FACETS)).toBe(false);
      expect(isDefault({ ...defaultFilters(FACETS), ...filters }, FACETS)).toBe(false);
    }
    // without facets any bound is a restriction
    expect(isDefault({ price: { max: 99999 } }, undefined)).toBe(false);
    expect(isDefault({ durationMax: 2000 }, undefined)).toBe(false);
    expect(isDefault({ stops: [0, 1, 2] }, undefined)).toBe(false);
  });
});

// ── activeChips ─────────────────────────────────────────────────────────────────────────────────

describe('activeChips', () => {
  const FILTERS = deepFreeze({
    stops: [1, 0],
    airlines: ['EK', 'AI'],
    alliances: ['oneworld'],
    price: { min: 19000, max: 30000 },
    departure: { 0: ['morning', 'night'], 1: [] },
    arrival: { 1: ['evening'] },
    durationMax: 500,
    layoverMin: 100,
    layoverMax: 180,
    layoverAirports: ['DOH'],
    excludeAirports: ['bom'],
    baggageIncluded: true,
    refundable: true,
    selfTransfer: false,
    aircraft: ['388'],
    flightNumbers: ['EK 511'],
    cabinOnly: 'business',
  });
  const chips = (filters, t) => activeChips(filters, FACETS, t, { locale: 'en' });

  it('lists one chip per active filter, in panel order, with the payload that removes it', () => {
    expect(chips(FILTERS)).toStrictEqual([
      { key: 'stops', label: 'Non-stop, 1 stop', remove: { stops: [] } },
      { key: 'airlines', label: 'Air India, Emirates', remove: { airlines: [] } },
      { key: 'alliances', label: 'oneworld', remove: { alliances: [] } },
      { key: 'price', label: 'Up to ₹30,000', remove: { price: {} } },
      {
        key: 'departure',
        label: 'Departure: Outbound – early morning, morning',
        remove: { departure: { 0: [], 1: [] } },
      },
      {
        key: 'arrival',
        label: 'Arrival: Return – evening',
        remove: { arrival: { 0: [], 1: [] } },
      },
      { key: 'durationMax', label: 'Duration up to 8h 20m', remove: { durationMax: undefined } },
      { key: 'layoverMin', label: 'Layover from 1h 40m', remove: { layoverMin: undefined } },
      { key: 'layoverMax', label: 'Layover up to 3h', remove: { layoverMax: undefined } },
      { key: 'layoverAirports', label: 'Via Doha', remove: { layoverAirports: [] } },
      { key: 'excludeAirports', label: 'Excluding BOM', remove: { excludeAirports: [] } },
      { key: 'baggageIncluded', label: 'Checked bag included', remove: { baggageIncluded: false } },
      { key: 'refundable', label: 'Refundable', remove: { refundable: false } },
      { key: 'selfTransfer', label: 'No self-transfer', remove: { selfTransfer: true } },
      { key: 'aircraft', label: 'Aircraft: Airbus A380-800', remove: { aircraft: [] } },
      { key: 'flightNumbers', label: 'Flight EK511', remove: { flightNumbers: [] } },
      { key: 'cabinOnly', label: 'business only', remove: { cabinOnly: undefined } },
    ]);
  });

  it('each removal payload switches off exactly its own chip', () => {
    const all = chips(FILTERS);
    for (const chip of all) {
      const next = { ...FILTERS, ...chip.remove };
      expect(chips(next).map((c) => c.key)).toEqual(
        all.map((c) => c.key).filter((key) => key !== chip.key)
      );
    }
    const cleared = all.reduce((filters, chip) => ({ ...filters, ...chip.remove }), FILTERS);
    expect(chips(cleared)).toEqual([]);
    expect(isDefault(cleared, FACETS)).toBe(true);
    expect(filtered(cleared)).toEqual(ALL);
  });

  it('time and list payloads also clear the filter when they are deep-merged', () => {
    for (const key of ['stops', 'airlines', 'departure', 'arrival', 'aircraft', 'refundable']) {
      const chip = chips(FILTERS).find((c) => c.key === key);
      const next = deepMerge(FILTERS, chip.remove);
      expect(chips(next).map((c) => c.key)).not.toContain(key);
    }
    // slices the facets do not know are reset as well
    expect(chips({ arrival: { 2: ['evening'], 0: ['morning'] } })[0].remove).toEqual({
      arrival: { 0: [], 1: [], 2: [] },
    });
    expect(activeChips({ departure: { 3: ['night'] } }, undefined)[0].remove).toEqual({
      departure: { 3: [] },
    });
  });

  it('describes price ranges, long lists and multi-slice times', () => {
    const label = (filters) => chips(filters)[0].label;
    expect(label({ price: { min: 20000 } })).toBe('From ₹20,000');
    expect(label({ price: { min: 20000, max: 30000.5 } })).toBe('₹20,000 – ₹30,000.50');
    expect(label({ price: { min: 20000, max: 42000 } })).toBe('From ₹20,000');
    expect(label({ stops: [2] })).toBe('2 stops');
    expect(label({ airlines: ['AI', 'EK', '6E', 'QR'] })).toBe('Air India, Emirates +2');
    expect(label({ airlines: ['AI', 'LH', 'QR'] })).toBe('Air India, LH, Qatar Airways');
    expect(label({ departure: { 1: ['afternoon'], 0: ['evening', 'morning'] } })).toBe(
      'Departure: Outbound – morning, evening; Return – afternoon'
    );
    expect(label({ flightNumbers: ['915', 'ek 0511'] })).toBe('Flight 915, EK511');
    expect(label({ cabinOnly: 'premium_economy' })).toBe('premium economy only');
    // a different currency / no facets at all
    expect(
      activeChips({ price: { max: 500 } }, undefined, undefined, { locale: 'en', currency: 'usd' })
    ).toEqual([{ key: 'price', label: 'Up to $500', remove: { price: {} } }]);
    expect(activeChips({ price: { max: 500 } }, undefined, undefined, { locale: 'en' })).toEqual([
      { key: 'price', label: 'Up to 500', remove: { price: {} } },
    ]);
    // one-way trip: no slice name; three slices: numbered flights
    const oneWay = computeFacets(OFFERS.map((o) => ({ ...o, slices: [o.slices[0]] })));
    expect(activeChips({ departure: { 0: ['morning'] } }, oneWay)[0].label).toBe(
      'Departure: morning'
    );
    expect(activeChips({ arrival: { 2: ['evening'] } }, FACETS)[0].label).toBe(
      'Arrival: Flight 3 – evening'
    );
  });

  it('translates through t (bundled keys) and falls back to English defaults', () => {
    const i18n = createI18n({ locale: 'en' });
    const labels = Object.fromEntries(chips(FILTERS, i18n.t).map((c) => [c.key, c.label]));
    expect(labels.stops).toBe('Non-stop, 1 stop');
    expect(labels.departure).toBe('Departure: Outbound – Early morning, Morning');
    expect(labels.arrival).toBe('Arrival: Return – Evening');
    expect(labels.refundable).toBe('Refundable');
    expect(labels.cabinOnly).toBe('Business only');
    expect(labels.price).toBe('Up to ₹30,000');
    i18n.destroy();
  });

  it('hands t the key, the variables and an English default', () => {
    const calls = [];
    const t = (key, vars, opts) => {
      calls.push({ key, vars, opts });
      if (key === 'filters.chips.priceMax') return `Jusqu'à ${vars.max}`;
      if (key === 'common.stops.count') return vars.count === 0 ? 'Direct' : `${vars.count} escale`;
      return key; // an unknown key: the English default is used
    };
    const out = chips({ stops: [0, 1], price: { max: 30000 }, baggageIncluded: true }, t);
    expect(out.map((c) => c.label)).toEqual([
      'Direct, 1 escale',
      "Jusqu'à ₹30,000",
      'Checked bag included',
    ]);
    expect(calls.map((c) => c.key)).toEqual([
      'common.stops.count',
      'common.stops.count',
      'filters.chips.priceMax',
      'filters.chips.baggageIncluded',
    ]);
    expect(calls[2]).toEqual({
      key: 'filters.chips.priceMax',
      vars: { min: '', max: '₹30,000' },
      opts: { default: 'Up to {max}' },
    });
    // a translator that throws must not break the chips
    const broken = () => {
      throw new Error('boom');
    };
    expect(chips({ refundable: true }, broken)).toEqual([
      { key: 'refundable', label: 'Refundable', remove: { refundable: false } },
    ]);
  });

  it('returns nothing for default filters and never mutates its arguments', () => {
    expect(chips(undefined)).toEqual([]);
    expect(chips({})).toEqual([]);
    expect(chips(defaultFilters(FACETS))).toEqual([]);
    expect(chips({ stops: [0, 1, 2], price: { min: 1, max: 99999 } })).toEqual([]);
  });
});

// ── mergeFacets ─────────────────────────────────────────────────────────────────────────────────

describe('mergeFacets', () => {
  const opts = { currency: 'INR', sliceCount: 2 };
  const exceptHistogram = (facets) => ({ ...facets, price: { ...facets.price, histogram: null } });

  it('merging the facets of incremental batches gives the facets of the whole set', () => {
    const batches = [OFFERS.slice(0, 5), OFFERS.slice(5, 9), OFFERS.slice(9)];
    const merged = batches
      .map((batch) => computeFacets(batch, opts))
      .reduce((acc, facets) => mergeFacets(acc, facets));
    expect(exceptHistogram(merged)).toEqual(exceptHistogram(FACETS));
    expect(merged.price.histogram).toHaveLength(20);
    expect(total(merged.price.histogram)).toBe(12);
    // counts add up and the cheaper min price wins, whichever side holds it
    expect(bucket(merged.stops, 1)).toEqual({ value: 1, count: 4, minPrice: inr('19000.00') });
    expect(bucket(merged.airlines, '6E')).toEqual({
      value: '6E',
      count: 5,
      minPrice: inr('19000.00'),
      label: 'IndiGo',
    });
    expect(merged.features).toEqual({ baggageIncluded: 7, refundable: 6, selfTransfer: 1 });
  });

  it('is symmetric and independent of how the set is split', () => {
    const a = computeFacets([OFFERS[1], OFFERS[4], OFFERS[6], OFFERS[10]], opts);
    const b = computeFacets(
      without('o02', 'o05', 'o07', 'o11').map((id) => OFFERS[ALL.indexOf(id)]),
      opts
    );
    expect(exceptHistogram(mergeFacets(a, b))).toEqual(exceptHistogram(FACETS));
    expect(exceptHistogram(mergeFacets(b, a))).toEqual(exceptHistogram(FACETS));
    expect(total(mergeFacets(b, a).price.histogram)).toBe(12);
  });

  it('re-bins the histogram exactly when both batches span the same range', () => {
    const priced = (id, amount) => buildOffer(id, [buildSlice(`${id}-s`, OUT.A)], amount);
    const a = [priced('a1', '100.00'), priced('a2', '150.00'), priced('a3', '200.00')];
    const b = [priced('b1', '100.00'), priced('b2', '120.00'), priced('b3', '200.00')];
    const merged = mergeFacets(computeFacets(a), computeFacets(b));
    expect(merged).toEqual(computeFacets([...a, ...b]));
    expect(merged.price.histogram[0]).toBe(2);
    expect(merged.price.histogram[4]).toBe(1);
    expect(merged.price.histogram[10]).toBe(1);
    expect(merged.price.histogram[19]).toBe(2);
  });

  it('widens the range and keeps the totals when the batches do not overlap', () => {
    const priced = (id, amount) => buildOffer(id, [buildSlice(`${id}-s`, OUT.A)], amount);
    const low = computeFacets([priced('l1', '100.00'), priced('l2', '200.00')]);
    const high = computeFacets([priced('h1', '900.00'), priced('h2', '1100.00')]);
    const merged = mergeFacets(low, high);
    expect(merged.price.min).toBe(100);
    expect(merged.price.max).toBe(1100);
    expect(total(merged.price.histogram)).toBe(4);
    expect(merged.price.histogram[0]).toBe(1);
    expect(merged.price.histogram[19]).toBe(1);
    expect(bucket(merged.stops, 0)).toEqual({ value: 0, count: 4, minPrice: inr('100.00') });
  });

  it('treats a missing or placeholder side as empty', () => {
    // the placeholder a session carries before computeFacets ran (adapters/amadeus/search.js)
    const placeholder = {
      stops: [],
      airlines: [],
      alliances: [],
      price: { min: 0, max: 0, histogram: [] },
      duration: { min: 0, max: 0 },
      layover: { min: 0, max: 0 },
      layoverAirports: [],
      departure: {},
      arrival: {},
      aircraft: [],
      features: { baggageIncluded: 0, refundable: 0, selfTransfer: 0 },
    };
    expect(mergeFacets(placeholder, FACETS)).toEqual(FACETS);
    expect(mergeFacets(FACETS, placeholder)).toEqual(FACETS);
    expect(mergeFacets(undefined, FACETS)).toEqual(FACETS);
    expect(mergeFacets(FACETS, null)).toEqual(FACETS);
    expect(mergeFacets(undefined, undefined)).toEqual(computeFacets([]));
    expect(mergeFacets(placeholder, placeholder)).toEqual(computeFacets([]));
    expect(mergeFacets(FACETS, undefined)).not.toBe(FACETS);
  });

  it('a side with a price range but no distribution widens the range and adds no counts', () => {
    // facets a backend sends with bounds only (no histogram)
    const rangeOnly = { price: { min: 15000, max: 50000, histogram: [] } };
    for (const merged of [mergeFacets(FACETS, rangeOnly), mergeFacets(rangeOnly, FACETS)]) {
      expect(merged.price.min).toBe(15000);
      expect(merged.price.max).toBe(50000);
      expect(merged.price.histogram).toHaveLength(20);
      expect(total(merged.price.histogram)).toBe(12);
      expect(merged.stops).toEqual(FACETS.stops);
    }
    expect(mergeFacets(rangeOnly, undefined).price).toEqual({
      min: 15000,
      max: 50000,
      histogram: new Array(20).fill(0),
    });
    // such facets still bound the prices for isDefault / activeChips
    expect(isDefault({ price: { min: 15000, max: 50000 } }, rangeOnly)).toBe(true);
    expect(isDefault({ price: { max: 49999 } }, rangeOnly)).toBe(false);
    expect(activeChips({ price: { min: 15000, max: 60000 } }, rangeOnly)).toEqual([]);
    // counts that are not positive numbers read as zero
    const negative = { price: { min: 0, max: 0, histogram: [-3, 'x', null] } };
    expect(mergeFacets(FACETS, negative).price).toEqual(FACETS.price);
  });

  it('merges per-slice facets of split results under their own slice index', () => {
    const outbound = [
      sliceOffer('so1', 0, OUT.A, '15000.00'),
      sliceOffer('so2', 0, OUT.D, '12000.00'),
    ];
    const inbound = [sliceOffer('si1', 1, RET.B, '14000.00')];
    const merged = mergeFacets(computeFacets(outbound, opts), computeFacets(inbound, opts));
    expect(merged.departure[0].map((b) => b.count)).toEqual([1, 1, 0, 0]);
    expect(merged.departure[1].map((b) => b.count)).toEqual([0, 0, 0, 1]);
    expect(merged.arrival[1].map((b) => b.count)).toEqual([1, 0, 0, 0]);
    expect(exceptHistogram(merged)).toEqual(
      exceptHistogram(computeFacets([...outbound, ...inbound], opts))
    );
  });
});

// ── dedupeOffers / groupBySlice ─────────────────────────────────────────────────────────────────

describe('dedupeOffers', () => {
  const twin = (id, amount, extra) => roundTrip(id, 'A', 'A', amount, extra); // same flights as o01

  it('keeps the cheaper of two offers with the same segment signature, at the first position', () => {
    const cheaper = twin('d1', '28000.00');
    const dearer = twin('d2', '30000.01');
    const input = [OFFERS[0], OFFERS[1], dearer, cheaper, OFFERS[2]];
    const out = dedupeOffers(input);
    expect(ids(out)).toEqual(['d1', 'o02', 'o03']);
    expect(out[0]).toBe(cheaper);
    expect(input).toHaveLength(5);
  });

  it('keeps the first offer on equal prices and leaves distinct itineraries alone', () => {
    expect(ids(dedupeOffers([OFFERS[0], twin('d3', '30000.00')]))).toEqual(['o01']);
    expect(ids(dedupeOffers([twin('d3', '30000'), OFFERS[0]]))).toEqual(['d3']);
    const out = dedupeOffers(OFFERS);
    expect(out).not.toBe(OFFERS);
    expect(ids(out)).toEqual(ALL);
    // same outbound, other return → not a duplicate
    expect(ids(dedupeOffers([OFFERS[0], OFFERS[7]]))).toEqual(['o01', 'o08']);
  });

  it('compares the departure too: the same flight number on another day is another itinerary', () => {
    const nextDay = buildOffer(
      'd4',
      [
        buildSlice('d4-s', [
          flight('AI', '915', 'DEL', 'DXB', '2026-11-03T06:45', '2026-11-03T09:00', '788'),
        ]),
      ],
      '9000.00'
    );
    const sameDay = buildOffer('d5', [buildSlice('d5-s', OUT.A)], '9500.00');
    const sameDayCheaper = buildOffer('d6', [buildSlice('d6-s', OUT.A)], '9100.00');
    expect(ids(dedupeOffers([sameDay, nextDay, sameDayCheaper]))).toEqual(['d6', 'd4']);
  });

  it('prefers a priced offer over an unpriced one and never compares across currencies', () => {
    const unpriced = twin('d7', undefined, { total: null });
    const usd = twin('d8', undefined, { total: { amount: '10.00', currency: 'USD' } });
    expect(ids(dedupeOffers([unpriced, OFFERS[0]]))).toEqual(['o01']);
    expect(ids(dedupeOffers([OFFERS[0], unpriced]))).toEqual(['o01']);
    expect(ids(dedupeOffers([OFFERS[0], usd]))).toEqual(['o01']);
    expect(ids(dedupeOffers([usd, OFFERS[0]]))).toEqual(['d8']);
  });

  it('never merges offers without flights', () => {
    const blank = [{ id: 'x1', slices: [] }, { id: 'x2', slices: [] }, { id: 'x3' }];
    expect(ids(dedupeOffers(blank))).toEqual(['x1', 'x2', 'x3']);
    expect(dedupeOffers(undefined)).toEqual([]);
  });

  it('keeps the same flights in another cabin: a dearer cabin is another product', () => {
    const economy = twin('c1', '30000.00');
    const business = twin('c2', '90000.00', { cabins: ['business', 'business'] });
    const mixed = twin('c3', '60000.00', { cabins: ['economy', 'business'] });
    const dearerEconomy = twin('c4', '31000.00');
    const cheaperBusiness = twin('c5', '85000.00', { cabins: ['business', 'business'] });
    const out = dedupeOffers([economy, business, mixed, dearerEconomy, cheaperBusiness]);
    // duplicates only within a cabin; the cheaper business fare takes the first one's place
    expect(ids(out)).toEqual(['c1', 'c5', 'c3']);
    // … so the cabin filter still has a business fare to show after de-duplication
    expect(ids(applyFilters(out, { cabinOnly: 'business' }))).toEqual(['c5']);
    expect(ids(applyFilters(out, { cabinOnly: 'economy' }))).toEqual(['c1']);
    // the spelling of a cabin does not make another product
    const shouting = twin('c6', '29000.00', { cabins: ['ECONOMY', ' Economy '] });
    expect(ids(dedupeOffers([economy, shouting]))).toEqual(['c6']);
    // offers that do not state a cabin are duplicates of each other, not of a known cabin
    const bare = (id, amount) => {
      const offer = twin(id, amount);
      const strip = (slice) => ({
        ...slice,
        segments: slice.segments.map((s) => ({ ...s, cabin: undefined })),
      });
      return { ...offer, slices: offer.slices.map(strip) };
    };
    expect(ids(dedupeOffers([bare('c7', '500.00'), bare('c8', '400.00'), economy]))).toEqual([
      'c8',
      'c1',
    ]);
  });

  it('reads a flight designator in any spelling as the same flight', () => {
    const spelled = (id, amount, flightNumber) => {
      const slice = buildSlice(`${id}-s`, OUT.A); // AI 915 at 06:45
      return buildOffer(
        id,
        [{ ...slice, segments: [{ ...slice.segments[0], flightNumber }] }],
        amount
      );
    };
    const offers = [
      spelled('n1', '9500.00', '915'),
      spelled('n2', '9400.00', '0915'),
      spelled('n3', '9300.00', 'AI 915'),
      spelled('n4', '9200.00', 915),
      spelled('n5', '9100.00', '916'),
    ];
    expect(ids(dedupeOffers(offers))).toEqual(['n4', 'n5']);
    expect([...groupBySlice(offers, 0).keys()]).toEqual([
      'AI915@2026-11-02T06:45',
      'AI916@2026-11-02T06:45',
    ]);
    expect([...groupBySlice(offers, 0).values()].map(ids)).toEqual([
      ['n1', 'n2', 'n3', 'n4'],
      ['n5'],
    ]);
  });

  it('de-duplicates per-slice offers as well', () => {
    const list = [
      sliceOffer('s1', 0, OUT.A, '15000.00'),
      sliceOffer('s2', 0, OUT.B, '17000.00'),
      sliceOffer('s3', 0, OUT.A, '14000.00'),
    ];
    expect(ids(dedupeOffers(list))).toEqual(['s3', 's2']);
  });
});

describe('groupBySlice', () => {
  it('groups combined offers by the flights of one slice', () => {
    const byOutbound = groupBySlice(OFFERS, 0);
    expect(byOutbound).toBeInstanceOf(Map);
    expect([...byOutbound.keys()]).toEqual([
      'AI915@2026-11-02T06:45',
      'EK511@2026-11-02T04:15',
      '6E1461@2026-11-02T13:10',
      'QR571@2026-11-02T03:50>QR1002@2026-11-02T07:45',
      'AI665@2026-11-02T18:00>AI983@2026-11-02T23:30',
      'WY242@2026-11-02T21:55>WY601@2026-11-03T09:20',
      '6E2001@2026-11-02T05:30>WY204@2026-11-02T10:00>WY609@2026-11-02T13:00',
    ]);
    expect([...byOutbound.values()].map(ids)).toEqual([
      ['o01', 'o08'],
      ['o02', 'o10'],
      ['o03', 'o09', 'o11'],
      ['o04', 'o12'],
      ['o05'],
      ['o06'],
      ['o07'],
    ]);
    expect(byOutbound.get('AI915@2026-11-02T06:45')[0]).toBe(OFFERS[0]);
    expect(groupBySlice(OFFERS)).toEqual(byOutbound);

    const byReturn = groupBySlice(OFFERS, 1);
    expect([...byReturn.values()].map(ids)).toEqual([
      ['o01', 'o05', 'o09', 'o10'],
      ['o02', 'o08', 'o11', 'o12'],
      ['o03', 'o06', 'o07'],
      ['o04'],
    ]);
    expect(groupBySlice(OFFERS, 2).size).toBe(0);
    expect(groupBySlice(undefined, 0).size).toBe(0);
  });

  it('never merges on partial evidence: a flight without number or departure time is unknown', () => {
    const edited = (id, amount, change) => {
      const slice = buildSlice(`${id}-s`, OUT.A); // AI 915 at 06:45
      return buildOffer(
        id,
        [{ ...slice, segments: [{ ...slice.segments[0], ...change }] }],
        amount
      );
    };
    // the same flight number on an unknown day may be another day's flight
    const undated = [
      edited('p1', '100.00', { departureAt: '' }),
      edited('p2', '90.00', { departureAt: 'soon' }),
    ];
    expect(ids(dedupeOffers(undated))).toEqual(['p1', 'p2']);
    // two unnumbered flights of one airline at the same minute need not be the same flight
    const unnumbered = [
      edited('p3', '100.00', { flightNumber: '' }),
      edited('p4', '90.00', { flightNumber: null }),
    ];
    expect(ids(dedupeOffers(unnumbered))).toEqual(['p3', 'p4']);
    expect([...groupBySlice([...undated, ...unnumbered], 0).keys()]).toEqual([
      '#p1-s',
      '#p2-s',
      '#p3-s',
      '#p4-s',
    ]);
    // a round trip is only known when both of its slices are
    const half = (id, amount) => {
      const offer = roundTrip(id, 'A', 'A', amount);
      const back = offer.slices[1];
      return {
        ...offer,
        slices: [
          offer.slices[0],
          { ...back, segments: [{ ...back.segments[0], flightNumber: '' }] },
        ],
      };
    };
    const halves = [half('p5', '100.00'), half('p6', '90.00')];
    expect(ids(dedupeOffers(halves))).toEqual(['p5', 'p6']);
    expect([...groupBySlice(halves, 0).values()].map(ids)).toEqual([['p5', 'p6']]);
    expect([...groupBySlice(halves, 1).keys()]).toEqual(['#p5-ret', '#p6-ret']);
    // … while the way a known time is written makes no difference
    const spellings = [
      '2026-11-02T06:45:00+05:30',
      '2026-11-02T06:45',
      '2026-11-02 06:45:00',
      '2026-11-02T06:45:30.250Z',
    ].map((departureAt, i) => edited(`q${i}`, `${100 - i}.00`, { departureAt }));
    expect(ids(dedupeOffers(spellings))).toEqual(['q3']);
    expect([...groupBySlice(spellings, 0).keys()]).toEqual(['AI915@2026-11-02T06:45']);
  });

  it('addresses per-slice offers by their trip slice index', () => {
    const list = [
      sliceOffer('s1', 0, OUT.A, '15000.00'),
      sliceOffer('s2', 1, RET.A, '16000.00'),
      sliceOffer('s3', 1, RET.A, '16500.00'),
      sliceOffer('s4', 1, RET.B, '14000.00'),
    ];
    expect([...groupBySlice(list, 0).values()].map(ids)).toEqual([['s1']]);
    expect([...groupBySlice(list, 1).values()].map(ids)).toEqual([['s2', 's3'], ['s4']]);
  });

  it('rejects an invalid slice index', () => {
    for (const index of [-1, 1.5, '0', null]) {
      expect(() => groupBySlice(OFFERS, index)).toThrow(ValidationError);
    }
  });
});

// ── per-slice (split) results and combinable ────────────────────────────────────────────────────

describe('per-slice SliceOffer lists', () => {
  const OUTBOUND = deepFreeze([
    sliceOffer('so1', 0, OUT.A, '15000.00', { refundable: true, bags: 1 }),
    sliceOffer('so2', 0, OUT.B, '21000.00'),
    sliceOffer('so3', 0, OUT.D, '12000.00', { bags: 1 }),
  ]);
  const INBOUND = deepFreeze([
    sliceOffer('si1', 1, RET.A, '16000.00'),
    sliceOffer('si2', 1, RET.B, '14000.00', { refundable: true }),
    sliceOffer('si3', 1, RET.C, '9000.00'),
  ]);
  const filters = { departure: { 0: ['morning'], 1: ['evening'] } };

  it('applies the time filter of the slice an offer belongs to', () => {
    expect(ids(applyFilters(OUTBOUND, filters))).toEqual(['so1']);
    expect(ids(applyFilters(INBOUND, filters))).toEqual(['si2']);
    expect(
      ids(applyFilters(INBOUND, { arrival: { 0: ['evening'], 1: ['early_morning'] } }))
    ).toEqual(['si2']);
    expect(ids(applyFilters(OUTBOUND, { stops: [0], airlines: ['AI', 'QR'] }))).toEqual(['so1']);
  });

  it('computes facets under the trip slice index', () => {
    const facets = computeFacets(INBOUND, { sliceCount: 2 });
    expect(facets.departure[0].map((b) => b.count)).toEqual([0, 0, 0, 0]);
    expect(facets.departure[1]).toEqual([
      { value: 'early_morning', count: 0 },
      { value: 'morning', count: 1, minPrice: inr('16000.00') },
      { value: 'afternoon', count: 1, minPrice: inr('9000.00') },
      { value: 'evening', count: 1, minPrice: inr('14000.00') },
    ]);
    expect(facets.price.min).toBe(9000);
    expect(facets.duration).toEqual({ min: 200, max: 200 });
    // without sliceCount the highest slice index decides
    expect(Object.keys(computeFacets(INBOUND).departure)).toEqual(['0', '1']);
    expect(Object.keys(computeFacets(OUTBOUND).departure)).toEqual(['0']);
    expect(filteredAll(INBOUND, defaultFilters(facets))).toEqual(['si1', 'si2', 'si3']);
  });

  it('sorts, tags and summarises each slice list on its own', () => {
    expect(ids(sortOffers(OUTBOUND, { key: 'price' }))).toEqual(['so3', 'so1', 'so2']);
    expect(ids(sortOffers(INBOUND, { key: 'departure' }))).toEqual(['si1', 'si3', 'si2']);
    const tagged = tagOffers(OUTBOUND);
    expect(tagged.map((o) => o.tags)).toEqual([['fastest', 'best'], [], ['cheapest', 'earliest']]);
    expect(tagged[0].sliceIndex).toBe(0);
    expect(summarize(INBOUND)).toMatchObject({
      count: 3,
      cheapest: INBOUND[2],
      earliest: INBOUND[0],
    });
  });

  it('combinable: follows combinableWith when a list is present', () => {
    const out = { ...OUTBOUND[0], combinableWith: ['si1', 'si2'] };
    const listed = { ...INBOUND[0], combinableWith: ['so1'] };
    const other = { ...INBOUND[2], combinableWith: ['so2'] };
    expect(combinable(out, listed)).toBe(true);
    expect(combinable(listed, out)).toBe(true);
    expect(combinable(out, other)).toBe(false);
    // one-sided knowledge: the list that exists decides
    expect(combinable(out, INBOUND[1])).toBe(true);
    expect(combinable(out, INBOUND[2])).toBe(false);
    expect(combinable(OUTBOUND[2], other)).toBe(false);
    // either side naming the other is enough
    expect(combinable({ ...OUTBOUND[1], combinableWith: [] }, other)).toBe(true);
    expect(
      combinable({ ...OUTBOUND[1], combinableWith: [] }, { ...other, combinableWith: [] })
    ).toBe(false);
  });

  it('combinable: unknown combinability is allowed (pricing validates the pair)', () => {
    expect(combinable(OUTBOUND[0], INBOUND[0])).toBe(true);
    expect(combinable(OUTBOUND[2], INBOUND[2])).toBe(true);
    // ordered by slice index, not by argument position
    expect(combinable(INBOUND[0], OUTBOUND[0])).toBe(true);
  });

  it('combinable: rejects impossible pairs', () => {
    expect(combinable(OUTBOUND[0], OUTBOUND[1])).toBe(false); // same slice
    expect(combinable(OUTBOUND[0], OUTBOUND[0])).toBe(false); // same offer
    expect(combinable(OUTBOUND[0], { ...INBOUND[0], id: 'so1' })).toBe(false); // same id
    expect(combinable(OUTBOUND[0], undefined)).toBe(false);
    expect(combinable(null, INBOUND[0])).toBe(false);
    expect(combinable({ ...OUTBOUND[0], oneWayCombinable: false }, INBOUND[0])).toBe(false);
    expect(combinable(OUTBOUND[0], { ...INBOUND[0], oneWayCombinable: false })).toBe(false);
    const usd = sliceOffer('si9', 1, RET.A, undefined, {
      total: { amount: '180.00', currency: 'USD' },
    });
    expect(combinable(OUTBOUND[0], usd)).toBe(false);
    // returns before the outbound lands (09:00+04:00 in Dubai)
    const early = sliceOffer(
      'si8',
      1,
      [flight('EK', '512', 'DXB', 'DEL', '2026-11-02T08:30', '2026-11-02T13:20', '388')],
      '8000.00'
    );
    const justAfter = sliceOffer(
      'si7',
      1,
      [flight('EK', '514', 'DXB', 'DEL', '2026-11-02T09:00', '2026-11-02T13:50', '388')],
      '8000.00'
    );
    expect(combinable(OUTBOUND[0], early)).toBe(false);
    expect(combinable(early, OUTBOUND[0])).toBe(false);
    expect(combinable(OUTBOUND[0], justAfter)).toBe(true);
    // an explicit list cannot make an impossible journey combinable
    expect(combinable({ ...OUTBOUND[0], combinableWith: ['si8'] }, early)).toBe(false);
  });
});

function filteredAll(offers, filters) {
  return ids(applyFilters(offers, filters));
}

// ── offset-less local times ─────────────────────────────────────────────────────────────────────

describe('offset-less local times (provider content without a time zone)', () => {
  // What the Amadeus adapter hands over when it cannot attach an offset: wall clocks only
  // (`localTimeOnly`), scoped ids, and `0` where a duration is unknown.
  const segment = (id, carrier, number, from, to, dep, arr, durationMinutes) => ({
    id,
    marketingCarrier: { code: carrier, name: carrier },
    operatingCarrier: { code: carrier, name: carrier },
    flightNumber: number,
    origin: { code: from },
    destination: { code: to },
    departureAt: dep,
    arrivalAt: arr,
    durationMinutes,
    cabin: 'economy',
    localTimeOnly: true,
  });
  const offer = (id, amount, slice) => ({
    id,
    slices: [{ id: `${id}:0`, stops: slice.segments.length - 1, layovers: [], ...slice }],
    price: { total: inr(amount) },
    tags: [],
  });
  // DEL 13:15 (+05:30) → LHR 18:05 (+00:00): 620 min in the air, 290 min between the wall clocks
  const direct = (id, sliceMinutes, segmentMinutes) =>
    offer(id, '50000.00', {
      durationMinutes: sliceMinutes,
      segments: [
        segment(
          `${id}:1`,
          'AI',
          '111',
          'DEL',
          'LHR',
          '2026-11-02T13:15:00',
          '2026-11-02T18:05:00',
          segmentMinutes
        ),
      ],
    });
  // DEL 03:50 → DOH 05:35 (255 min), 130 min in Doha, DOH 07:45 → LHR 12:30 (465 min): 850 min in
  // all, 520 min between the first and the last wall clock
  const connecting = (id, layovers) =>
    offer(id, '40000.00', {
      durationMinutes: 0,
      layovers,
      segments: [
        segment(
          `${id}:1`,
          'QR',
          '571',
          'DEL',
          'DOH',
          '2026-11-02T03:50:00',
          '2026-11-02T05:35:00',
          255
        ),
        segment(
          `${id}:2`,
          'QR',
          '7',
          'DOH',
          'LHR',
          '2026-11-02T07:45:00',
          '2026-11-02T12:30:00',
          465
        ),
      ],
    });

  it('uses the stated duration of the slice, else the sum of its flights and connections', () => {
    for (const known of [
      direct('k1', 620, 620),
      direct('k2', 0, 620),
      direct('k3', undefined, 620),
    ]) {
      expect(matches(known, { durationMax: 620 })).toBe(true);
      expect(matches(known, { durationMax: 619 })).toBe(false);
      expect(computeFacets([known]).duration).toEqual({ min: 620, max: 620 });
      expect(summarize([known]).fastest).toBe(known);
    }
    const adapterLayover = {
      airport: { code: 'DOH' },
      durationMinutes: 0, // unknown: the adapter could not measure it
      overnight: false,
      selfTransfer: false,
      airportChange: false,
      localTimeOnly: true,
    };
    for (const via of [connecting('v1', []), connecting('v2', [adapterLayover])]) {
      // the connection is measured on one airport clock: 05:35 → 07:45 in Doha
      expect(matches(via, { layoverMin: 130, layoverMax: 130 })).toBe(true);
      expect(matches(via, { layoverMax: 129 })).toBe(false);
      expect(matches(via, { durationMax: 850 })).toBe(true);
      expect(matches(via, { durationMax: 849 })).toBe(false);
      const facets = computeFacets([via]);
      expect(facets.duration).toEqual({ min: 850, max: 850 });
      expect(facets.layover).toEqual({ min: 130, max: 130 });
      expect(facets.layoverAirports).toEqual([
        { value: 'DOH', count: 1, minPrice: inr('40000.00'), label: 'DOH' },
      ]);
    }
  });

  it('never measures a flight between the wall clocks of two airports', () => {
    // no duration anywhere: 290 min would be a guess that is off by the time zones in between
    for (const unknown of [direct('u1', 0, 0), direct('u2', undefined, undefined)]) {
      expect(matches(unknown, { durationMax: 1 })).toBe(true);
      const facets = computeFacets([unknown]);
      expect(facets.duration).toEqual({ min: 0, max: 0 });
      expect(summarize([unknown]).fastest).toBeUndefined();
      expect(summarize([unknown]).cheapest).toBe(unknown);
      const known = direct('k9', 620, 620);
      expect(ids(sortOffers([unknown, known], { key: 'duration' }))).toEqual(['k9', unknown.id]);
      expect(ids(sortOffers([unknown, known], { key: 'duration', dir: 'desc' }))).toEqual([
        'k9',
        unknown.id,
      ]);
      expect(summarize([unknown, known]).fastest).toBe(known);
    }
    // one flight of a connection without a duration: the whole slice is unknown, not partly summed
    const half = connecting('h1', []);
    const broken = {
      ...half,
      slices: [
        {
          ...half.slices[0],
          segments: [
            half.slices[0].segments[0],
            { ...half.slices[0].segments[1], durationMinutes: 0 },
          ],
        },
      ],
    };
    expect(computeFacets([broken]).duration).toEqual({ min: 0, max: 0 });
    expect(computeFacets([broken]).layover).toEqual({ min: 130, max: 130 });
  });

  it('buckets, sorts and tags by the wall clock, with or without an offset', () => {
    const noon = direct('d1', 620, 620); // 13:15 → 18:05
    const dawn = connecting('d2', []); // 03:50 → 12:30
    expect(matches(noon, { departure: { 0: ['afternoon'] }, arrival: { 0: ['evening'] } })).toBe(
      true
    );
    expect(matches(noon, { departure: { 0: ['evening'] } })).toBe(false);
    expect(matches(dawn, { departure: { 0: ['night'] }, arrival: { 0: ['afternoon'] } })).toBe(
      true
    );
    const facets = computeFacets([noon, dawn]);
    expect(facets.departure[0].map((b) => b.count)).toEqual([1, 0, 1, 0]);
    expect(facets.arrival[0].map((b) => b.count)).toEqual([0, 0, 1, 1]);
    // o01 leaves at 06:45+05:30: between the two on the airport clock
    const mixed = [noon, OFFERS[0], dawn];
    expect(ids(sortOffers(mixed, { key: 'departure' }))).toEqual(['d2', 'o01', 'd1']);
    expect(ids(sortOffers(mixed, { key: 'arrival' }))).toEqual(['o01', 'd2', 'd1']);
    expect(summarize(mixed).earliest).toBe(dawn);
    expect([...groupBySlice([noon, dawn], 0).keys()]).toEqual([
      'AI111@2026-11-02T13:15',
      'QR571@2026-11-02T03:50>QR7@2026-11-02T07:45',
    ]);
  });

  it('combinable: compares the turnaround on the airport clock when an offset is missing', () => {
    const leg = (id, sliceIndex, from, to, dep, arr) => ({
      ...offer(id, '1000.00', {
        durationMinutes: 200,
        segments: [segment(`${id}:1`, 'EK', id, from, to, dep, arr, 200)],
      }),
      sliceIndex,
    });
    const out = leg('510', 0, 'DEL', 'DXB', '2026-11-02T06:45:00', '2026-11-02T09:00:00');
    const tooEarly = leg('511', 1, 'DXB', 'DEL', '2026-11-02T08:59:00', '2026-11-02T13:50:00');
    const justAfter = leg('512', 1, 'DXB', 'DEL', '2026-11-02T09:00:00', '2026-11-02T13:50:00');
    expect(combinable(out, tooEarly)).toBe(false);
    expect(combinable(tooEarly, out)).toBe(false);
    expect(combinable(out, justAfter)).toBe(true);
    // one side with an offset, the other without: still the wall clock of the same airport
    const stamped = leg(
      '513',
      0,
      'DEL',
      'DXB',
      '2026-11-02T06:45:00+05:30',
      '2026-11-02T09:00:00+04:00'
    );
    expect(combinable(stamped, tooEarly)).toBe(false);
    expect(combinable(stamped, justAfter)).toBe(true);
  });
});

// ── one-way (a single slice) ────────────────────────────────────────────────────────────────────

describe('one-way trips (a single slice)', () => {
  // the outbound of every round trip: A o01 o08 · B o02 o10 · C o03 o09 o11 · D o04 o12 · E o05 ·
  // F o06 · G o07, at the round-trip prices
  const ONE_WAY = deepFreeze(OFFERS.map((o) => ({ ...o, slices: [o.slices[0]] })));

  it('has one slice of facets and ignores filters on slices the trip does not have', () => {
    const facets = computeFacets(ONE_WAY);
    expect(Object.keys(facets.departure)).toEqual(['0']);
    expect(Object.keys(facets.arrival)).toEqual(['0']);
    expect(facets.departure[0]).toEqual(FACETS.departure[0]);
    expect(facets.duration).toEqual({ min: 225, max: 845 });
    expect(facets.stops.map((b) => [b.value, b.count])).toEqual([
      [0, 7],
      [1, 4],
      [2, 1],
    ]);
    expect(defaultFilters(facets)).toMatchObject({ departure: { 0: [] }, arrival: { 0: [] } });
    expect(ids(applyFilters(ONE_WAY, { departure: { 1: ['evening'] } }))).toEqual(ALL);
    expect(ids(applyFilters(ONE_WAY, { departure: { 0: ['morning'] } }))).toEqual(['o01', 'o08']);
    expect(ids(applyFilters(ONE_WAY, { airlines: ['AI'] }))).toEqual(['o01', 'o05', 'o08']);
  });

  it('sorts, tags, groups and de-duplicates the single slice', () => {
    // 225 min (A, B, C) · 455 (D) · 525 (E) · 610 (G) · 845 (F)
    expect(ids(sortOffers(ONE_WAY, { key: 'duration' }))).toEqual([
      'o01',
      'o02',
      'o03',
      'o08',
      'o09',
      'o10',
      'o11',
      'o04',
      'o12',
      'o05',
      'o07',
      'o06',
    ]);
    const summary = summarize(ONE_WAY);
    // seven offers take 225 min: the cheapest of them scores best; 03:50 twice: o04 is cheaper
    expect(summary.fastest.id).toBe('o03');
    expect(summary.earliest.id).toBe('o04');
    expect(summary.count).toBe(12);
    expect(groupBySlice(ONE_WAY, 0).size).toBe(7);
    expect(groupBySlice(ONE_WAY, 1).size).toBe(0);
    // same flight in the same cabin: the cheaper stays (o01 over o08, o03 over o09 and o11); the
    // business fares on B and D (o02, o12) are not copies of the economy ones (o10, o04)
    expect(ids(dedupeOffers(ONE_WAY))).toEqual([
      'o01',
      'o02',
      'o03',
      'o04',
      'o05',
      'o06',
      'o07',
      'o10',
      'o12',
    ]);
  });
});

// ── multi-city (three slices) ───────────────────────────────────────────────────────────────────

describe('multi-city trips (more than two slices)', () => {
  // DEL → DXB on 2 Nov (OUT), DXB → DOH on 5 Nov, DOH → DEL on 9 Nov
  const MID = {
    // 70 min, 11:00 → 11:10
    A: [flight('QR', '1003', 'DXB', 'DOH', '2026-11-05T11:00', '2026-11-05T11:10', '320')],
    // 70 min, 19:30 → 19:40
    B: [flight('EK', '841', 'DXB', 'DOH', '2026-11-05T19:30', '2026-11-05T19:40', '388')],
  };
  const END = {
    // 225 min, 12:45 → 19:00
    A: [flight('QR', '570', 'DOH', 'DEL', '2026-11-09T12:45', '2026-11-09T19:00', '359')],
    // 225 min, 02:10 → 08:25
    B: [flight('AI', '972', 'DOH', 'DEL', '2026-11-09T02:10', '2026-11-09T08:25', '32N')],
  };
  const multi = (id, out, mid, end, amount) =>
    buildOffer(
      id,
      [
        buildSlice(`${id}-0`, OUT[out]),
        buildSlice(`${id}-1`, MID[mid]),
        buildSlice(`${id}-2`, END[end]),
      ],
      amount
    );
  // id  slices           total min        first departures       price
  // m1  A · A · A        225+70+225=520   06:45 · 11:00 · 12:45  40000
  // m2  D · B · B        455+70+225=750   03:50 · 19:30 · 02:10  35000   (one stop on slice 0)
  // m3  C · A · B        225+70+225=520   13:10 · 11:00 · 02:10  38000
  const TRIPS = deepFreeze([
    multi('m1', 'A', 'A', 'A', '40000.00'),
    multi('m2', 'D', 'B', 'B', '35000.00'),
    multi('m3', 'C', 'A', 'B', '38000.00'),
  ]);
  const TRIP_FACETS = deepFreeze(computeFacets(TRIPS));

  it('computes time buckets for every slice index', () => {
    expect(Object.keys(TRIP_FACETS.departure)).toEqual(['0', '1', '2']);
    expect(Object.keys(TRIP_FACETS.arrival)).toEqual(['0', '1', '2']);
    expect(TRIP_FACETS.departure[0].map((b) => b.count)).toEqual([1, 1, 1, 0]);
    expect(TRIP_FACETS.departure[1].map((b) => b.count)).toEqual([0, 2, 0, 1]);
    expect(TRIP_FACETS.departure[2]).toEqual([
      { value: 'early_morning', count: 2, minPrice: inr('35000.00') },
      { value: 'morning', count: 0 },
      { value: 'afternoon', count: 1, minPrice: inr('40000.00') },
      { value: 'evening', count: 0 },
    ]);
    expect(TRIP_FACETS.arrival[2].map((b) => b.count)).toEqual([0, 2, 0, 1]);
    // the longest slice of each trip: 225, 455, 225
    expect(TRIP_FACETS.duration).toEqual({ min: 225, max: 455 });
    expect(TRIP_FACETS.stops.map((b) => [b.value, b.count])).toEqual([
      [0, 2],
      [1, 1],
    ]);
    expect(defaultFilters(TRIP_FACETS).departure).toEqual({ 0: [], 1: [], 2: [] });
    expect(mergeFacets(computeFacets(TRIPS.slice(0, 1)), computeFacets(TRIPS.slice(1)))).toEqual({
      ...TRIP_FACETS,
      price: { ...TRIP_FACETS.price, histogram: expect.any(Array) },
    });
  });

  it('filters each slice by its own index', () => {
    const kept = (filters) => ids(applyFilters(TRIPS, filters));
    expect(kept({ departure: { 2: ['early_morning'] } })).toEqual(['m2', 'm3']);
    expect(kept({ departure: { 0: ['afternoon'], 2: ['night'] } })).toEqual(['m3']);
    expect(kept({ departure: { 1: ['morning'], 2: ['afternoon'] } })).toEqual(['m1']);
    expect(kept({ arrival: { 1: ['evening'] } })).toEqual(['m2']);
    expect(kept({ arrival: { 2: ['morning'] } })).toEqual(['m2', 'm3']);
    expect(kept({ stops: [0] })).toEqual(['m1', 'm3']);
    expect(kept({ durationMax: 225 })).toEqual(['m1', 'm3']);
    expect(kept({ airlines: ['AI', 'QR'] })).toEqual(['m1']);
    expect(kept(defaultFilters(TRIP_FACETS))).toEqual(['m1', 'm2', 'm3']);
    for (const [index, buckets] of Object.entries(TRIP_FACETS.departure)) {
      for (const b of buckets) {
        expect(kept({ departure: { [index]: [b.value] } })).toHaveLength(b.count);
      }
    }
  });

  it('sorts, tags and groups across all three slices', () => {
    expect(ids(sortOffers(TRIPS, { key: 'duration' }))).toEqual(['m1', 'm3', 'm2']);
    expect(ids(sortOffers(TRIPS, { key: 'duration', dir: 'desc' }))).toEqual(['m2', 'm1', 'm3']);
    expect(ids(sortOffers(TRIPS, { key: 'departure' }))).toEqual(['m2', 'm1', 'm3']);
    expect(ids(sortOffers(TRIPS, { key: 'arrival' }))).toEqual(['m1', 'm2', 'm3']);
    // best scores: m3 .286 (price .6, the 02:10 departure) · m2 .425 (slowest, a stop, two
    // unsocial departures) · m1 .45 (dearest); m1 and m3 both take 520 min
    expect(ids(rank(TRIPS))).toEqual(['m3', 'm2', 'm1']);
    const summary = summarize(TRIPS);
    expect(summary.cheapest).toBe(TRIPS[1]);
    expect(summary.fastest).toBe(TRIPS[2]);
    expect(summary.best).toBe(TRIPS[2]);
    expect(summary.earliest).toBe(TRIPS[1]);
    expect(tagOffers(TRIPS).map((o) => o.tags)).toEqual([
      [],
      ['cheapest', 'earliest'],
      ['fastest', 'best'],
    ]);

    expect([...groupBySlice(TRIPS, 1).entries()].map(([key, list]) => [key, ids(list)])).toEqual([
      ['QR1003@2026-11-05T11:00', ['m1', 'm3']],
      ['EK841@2026-11-05T19:30', ['m2']],
    ]);
    expect([...groupBySlice(TRIPS, 2).entries()].map(([key, list]) => [key, ids(list)])).toEqual([
      ['QR570@2026-11-09T12:45', ['m1']],
      ['AI972@2026-11-09T02:10', ['m2', 'm3']],
    ]);
    expect(groupBySlice(TRIPS, 3).size).toBe(0);
    expect(ids(dedupeOffers([...TRIPS, multi('m4', 'A', 'A', 'A', '39000.00')]))).toEqual([
      'm4',
      'm2',
      'm3',
    ]);
  });

  it('names the slices of a multi-city trip by their number in the chips', () => {
    const chips = activeChips(
      { departure: { 2: ['early_morning'], 0: ['morning'] }, arrival: { 1: ['evening'] } },
      TRIP_FACETS,
      undefined,
      { locale: 'en' }
    );
    expect(chips).toEqual([
      {
        key: 'departure',
        label: 'Departure: Flight 1 – morning; Flight 3 – early morning',
        remove: { departure: { 0: [], 1: [], 2: [] } },
      },
      {
        key: 'arrival',
        label: 'Arrival: Flight 2 – evening',
        remove: { arrival: { 0: [], 1: [], 2: [] } },
      },
    ]);
  });

  it('handles the per-slice offers of the third slice under index 2', () => {
    const third = [sliceOffer('ms1', 2, END.A, '9000.00'), sliceOffer('ms2', 2, END.B, '8000.00')];
    const first = sliceOffer('ms0', 0, OUT.A, '15000.00');
    expect(ids(applyFilters(third, { departure: { 2: ['early_morning'] } }))).toEqual(['ms2']);
    expect(ids(applyFilters(third, { departure: { 0: ['evening'], 1: ['evening'] } }))).toEqual([
      'ms1',
      'ms2',
    ]);
    const facets = computeFacets(third);
    expect(Object.keys(facets.departure)).toEqual(['0', '1', '2']);
    expect(facets.departure[0].map((b) => b.count)).toEqual([0, 0, 0, 0]);
    expect(facets.departure[2].map((b) => b.count)).toEqual([1, 0, 1, 0]);
    expect(groupBySlice(third, 2).size).toBe(2);
    expect(groupBySlice(third, 0).size).toBe(0);
    // slices 0 and 2 combine in either argument order; a third slice that leaves before the
    // first one lands does not
    expect(combinable(first, third[0])).toBe(true);
    expect(combinable(third[0], first)).toBe(true);
    const before = sliceOffer(
      'ms3',
      2,
      [flight('QR', '570', 'DOH', 'DEL', '2026-11-01T12:45', '2026-11-01T19:00', '359')],
      '9000.00'
    );
    expect(combinable(first, before)).toBe(false);
    expect(combinable(before, first)).toBe(false);
  });
});

// ── malformed and partial data ──────────────────────────────────────────────────────────────────

describe('malformed and partial data', () => {
  // no segments, unparseable times, a price that is not a number, lower-case codes
  const odd = deepFreeze({
    id: 'odd',
    owner: { code: 'xx', name: 'Odd Air' },
    price: { total: { amount: 'abc', currency: 'INR' } },
    slices: [
      {
        id: 'odd-s',
        origin: { code: 'del' },
        destination: 'DXB',
        departureAt: 'soon',
        arrivalAt: '2026-13-45T99:99:00',
        segments: [],
      },
    ],
  });

  it('reads what it can and treats the rest as unknown', () => {
    expect(matches(odd, { excludeAirports: ['DEL'] })).toBe(false);
    expect(matches(odd, { excludeAirports: ['dxb'] })).toBe(false);
    expect(matches(odd, { excludeAirports: ['BOM'] })).toBe(true);
    // without segments the owner is the airline
    expect(matches(odd, { airlines: ['XX'] })).toBe(true);
    expect(matches(odd, { airlines: ['AI'] })).toBe(false);
    expect(
      matches(odd, {
        stops: [5],
        price: { max: 1 },
        departure: { 0: ['morning'] },
        arrival: { 0: ['evening'] },
        durationMax: 1,
      })
    ).toBe(true);
    const facets = computeFacets([odd]);
    expect(facets.stops).toEqual([]);
    expect(facets.airlines).toEqual([{ value: 'XX', count: 1, label: 'Odd Air' }]);
    expect(facets.price).toEqual({ min: 0, max: 0, histogram: new Array(20).fill(0) });
    expect(facets.duration).toEqual({ min: 0, max: 0 });
    expect(facets.departure).toEqual({ 0: TIME_BUCKETS.map((value) => ({ value, count: 0 })) });
    expect(summarize([odd])).toEqual({ count: 1, best: odd });
    expect(tagOffers([odd])[0].tags).toEqual(['best']);
    expect(ids(sortOffers([odd, OFFERS[0]], { key: 'departure' }))).toEqual(['o01', 'odd']);
    expect(ids(sortOffers([odd, OFFERS[0]], { key: 'duration', dir: 'desc' }))).toEqual([
      'o01',
      'odd',
    ]);
  });

  it('reads the selling airline when no segment names a carrier', () => {
    const offer = {
      id: 'own',
      owner: { code: 'qr', name: 'Qatar Airways', alliance: 'oneworld' },
      slices: [{ id: 's', segments: [{ id: 'g', flightNumber: '571' }] }],
    };
    expect(matches(offer, { airlines: ['QR'], alliances: ['ONEWORLD'] })).toBe(true);
    expect(matches(offer, { alliances: ['Star Alliance'] })).toBe(false);
    expect(computeFacets([offer]).alliances).toEqual([{ value: 'oneworld', count: 1 }]);
  });

  it('keeps offers without flights apart when grouping and de-duplicating', () => {
    const twin = { ...odd, id: 'odd2', slices: [{ ...odd.slices[0], id: undefined }] };
    expect(ids(dedupeOffers([odd, twin]))).toEqual(['odd', 'odd2']);
    const groups = groupBySlice([null, odd, 'junk', twin, OFFERS[0]], 0);
    expect([...groups.keys()]).toEqual(['#odd-s', '#odd2', 'AI915@2026-11-02T06:45']);
    expect([...groups.values()].map(ids)).toEqual([['odd'], ['odd2'], ['o01']]);
  });

  it('ignores junk in time filters', () => {
    const junk = { x: ['morning'], '-1': ['morning'], 1.5: ['morning'], 0: [null, 7, ' MORNING '] };
    expect(filtered({ departure: junk })).toEqual(['o01', 'o08']);
    expect(filtered({ departure: 'morning', arrival: ['evening'] })).toEqual(ALL);
    expect(isDefault({ departure: { x: ['morning'] }, stops: ['zero', -1, 1.5] }, FACETS)).toBe(
      true
    );
    expect(filtered({ stops: ['0'] })).toEqual(filtered({ stops: [0] }));
  });

  it('normalises flight designators of every shape', () => {
    const offer = {
      id: 'fx',
      slices: [
        {
          id: 's',
          segments: [
            { id: 'a', marketingCarrier: { code: 'AI' }, flightNumber: '' },
            { id: 'b', marketingCarrier: { code: 'ai' }, flightNumber: 915 },
            { id: 'c', flightNumber: 'Shuttle-7B' },
          ],
        },
      ],
    };
    expect(matches(offer, { flightNumbers: ['ai 915'] })).toBe(true);
    expect(matches(offer, { flightNumbers: [915] })).toBe(true);
    expect(matches(offer, { flightNumbers: ['shuttle 7b'] })).toBe(true);
    expect(matches(offer, { flightNumbers: ['AI916'] })).toBe(false);
    // entries that name no flight restrict nothing
    expect(matches(offer, { flightNumbers: ['', null, {}, ' - '] })).toBe(true);
    expect(isDefault({ flightNumbers: ['', null] }, FACETS)).toBe(true);
    expect(activeChips({ flightNumbers: ['shuttle 7b'] }, FACETS)[0].label).toBe(
      'Flight SHUTTLE7B'
    );
  });

  it('orders prices of different currencies by amount', () => {
    const priced = (id, amount, currency) =>
      buildOffer(id, [buildSlice(`${id}-s`, OUT.A)], undefined, { total: { amount, currency } });
    const offers = [
      priced('eur', '100.00', 'EUR'),
      priced('inr', '90.00', 'INR'),
      priced('usd', '95', 'USD'),
    ];
    expect(ids(sortOffers(offers, { key: 'price' }))).toEqual(['inr', 'usd', 'eur']);
    expect(ids(sortOffers(offers, { key: 'price', dir: 'desc' }))).toEqual(['eur', 'usd', 'inr']);
  });

  it('passes non-offer entries through untouched', () => {
    const tagged = tagOffers([null, OFFERS[2], 'x']);
    expect(tagged[0]).toBeNull();
    expect(tagged[2]).toBe('x');
    expect(tagged[1].tags).toEqual(['cheapest', 'fastest', 'best', 'earliest']);
    expect(summarize([null, OFFERS[2]])).toMatchObject({ count: 2, cheapest: OFFERS[2] });
    expect(sortOffers([null, OFFERS[2]], { key: 'price' })).toEqual([OFFERS[2], null]);
    expect(computeFacets([null, OFFERS[2], 7]).stops).toEqual([
      { value: 0, count: 1, minPrice: inr('21000.00') },
    ]);
  });

  it('mergeFacets tolerates incomplete facets', () => {
    const junk = {
      stops: [
        null,
        { value: null, count: 3 },
        { value: 0, count: 'x' },
        { value: 0, count: 2, minPrice: { amount: '5.00', currency: 'USD' } },
      ],
      price: { min: 'a', max: 5, histogram: [1] },
      duration: { min: 1 },
      layover: 'none',
      features: { refundable: 2, baggageIncluded: 'many' },
      departure: { 0: [{ value: 'morning', count: 1 }], x: [{ value: 'morning', count: 9 }] },
    };
    const merged = mergeFacets(FACETS, junk);
    expect(merged.stops).toHaveLength(3);
    // prices in another currency cannot be compared: the first one stays
    expect(bucket(merged.stops, 0)).toEqual({ value: 0, count: 9, minPrice: inr('21000.00') });
    expect(bucket(mergeFacets(junk, FACETS).stops, 0).minPrice).toEqual({
      amount: '5.00',
      currency: 'USD',
    });
    expect(merged.price).toEqual(FACETS.price);
    expect(merged.duration).toEqual(FACETS.duration);
    expect(merged.layover).toEqual(FACETS.layover);
    expect(merged.features).toEqual({ baggageIncluded: 7, refundable: 8, selfTransfer: 1 });
    expect(Object.keys(merged.departure)).toEqual(['0', '1']);
    expect(bucket(merged.departure[0], 'morning').count).toBe(3);
    expect(merged.airlines).toEqual(FACETS.airlines);
  });

  it('falls back to plain formatting when the locale is unusable', () => {
    const chips = activeChips({ durationMax: 500, layoverMax: 60 }, FACETS, undefined, {
      locale: 'not a locale!',
    });
    expect(chips.map((c) => c.label)).toEqual(['Duration up to 8h 20m', 'Layover up to 1h 0m']);
  });
});

// ── module factory ──────────────────────────────────────────────────────────────────────────────

describe('createFiltersModule', () => {
  const FUNCTIONS = [
    'applyFilters',
    'matches',
    'sortOffers',
    'rank',
    'tagOffers',
    'computeFacets',
    'defaultFilters',
    'isDefault',
    'activeChips',
    'mergeFacets',
    'dedupeOffers',
    'groupBySlice',
    'priceBounds',
    'priceHistogram',
    'summarize',
    'combinable',
    'destroy',
  ];

  it('returns the engine behind the access guard, with the constants and destroy()', () => {
    const t = createTestContext();
    const filters = createFiltersModule(t.ctx);
    for (const name of FUNCTIONS) expect(typeof filters[name]).toBe('function');
    expect(Object.keys(filters).sort()).toEqual(
      [...FUNCTIONS, 'TIME_BUCKETS', 'SORT_KEYS', 'DEFAULT_WEIGHTS'].sort()
    );
    expect(filters.TIME_BUCKETS).toBe(TIME_BUCKETS);
    expect(filters.SORT_KEYS).toBe(SORT_KEYS);
    expect(filters.DEFAULT_WEIGHTS).toBe(DEFAULT_WEIGHTS);

    expect(ids(filters.applyFilters(OFFERS, { stops: [2] }))).toEqual(['o07']);
    expect(filters.matches(OFFERS[0], { stops: [0] })).toBe(true);
    expect(ids(filters.sortOffers(OFFERS, { key: 'price' })).slice(0, 3)).toEqual([
      'o06',
      'o07',
      'o03',
    ]);
    expect(ids(filters.rank(OFFERS))[0]).toBe('o03');
    expect(filters.tagOffers(OFFERS)[5].tags).toEqual(['cheapest']);
    expect(filters.computeFacets(OFFERS, { currency: 'INR', sliceCount: 2 })).toEqual(FACETS);
    expect(filters.isDefault(filters.defaultFilters(FACETS), FACETS)).toBe(true);
    expect(filters.mergeFacets(FACETS, undefined)).toEqual(FACETS);
    expect(filters.dedupeOffers(OFFERS)).toHaveLength(12);
    expect(filters.groupBySlice(OFFERS, 0).size).toBe(7);
    expect(filters.priceBounds(OFFERS)).toEqual({ min: 19000, max: 42000 });
    expect(total(filters.priceHistogram(OFFERS, 4))).toBe(12);
    expect(filters.summarize(OFFERS).cheapest).toBe(OFFERS[5]);
    expect(
      filters.combinable(sliceOffer('a', 0, OUT.A, '1.00'), sliceOffer('b', 1, RET.A, '1.00'))
    ).toBe(true);
    expect(() => filters.sortOffers(OFFERS, { key: 'nope' })).toThrow(ValidationError);

    // pure: no slice, no events, no network
    expect(t.store.hasSlice('filters')).toBe(false);
    expect(t.emitted()).toEqual([]);
    expect(filters.destroy()).toBeUndefined();
    expect(() => filters.destroy()).not.toThrow();
    t.destroy();
  });

  it('activeChips defaults to the client translator and locale', () => {
    const t = createTestContext({ config: { locale: 'en-IN' } });
    const filters = createFiltersModule(t.ctx);
    const chips = filters.activeChips(
      { stops: [0], cabinOnly: 'business', price: { max: 30000 }, departure: { 1: ['night'] } },
      FACETS
    );
    expect(chips).toEqual([
      { key: 'stops', label: 'Non-stop', remove: { stops: [] } },
      { key: 'price', label: 'Up to ₹30,000', remove: { price: {} } },
      {
        key: 'departure',
        label: 'Departure: Return – Early morning',
        remove: { departure: { 0: [], 1: [] } },
      },
      { key: 'cabinOnly', label: 'Business only', remove: { cabinOnly: undefined } },
    ]);
    // an explicit translator and locale win
    const custom = filters.activeChips({ refundable: true }, FACETS, () => 'Remboursable', {
      locale: 'fr',
    });
    expect(custom[0].label).toBe('Remboursable');
    t.destroy();
  });

  it('is gated by the access policy under filters.<function>', async () => {
    const t = createTestContext();
    const filters = createFiltersModule(t.ctx);
    expect(t.access.levelOf('filters.applyFilters')).toBe('open');
    expect(t.access.levelOf('filters.destroy')).toBe('open');
    t.access.setPolicy({ rules: { 'filters.applyFilters': 'auth' } });
    await expect(filters.applyFilters(OFFERS, {})).rejects.toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required').map((r) => r.payload.key)).toEqual(['filters.applyFilters']);
    expect(filters.matches(OFFERS[0], {})).toBe(true);
    expect(() => filters.destroy()).not.toThrow();
    t.destroy();
  });

  it('needs a context with access, and works without i18n', () => {
    expect(() => createFiltersModule(undefined)).toThrow(ConfigError);
    expect(() => createFiltersModule({})).toThrow(ConfigError);
    expect(() => createFiltersModule({ access: {} })).toThrow(ConfigError);
    const t = createTestContext();
    const filters = createFiltersModule({ access: t.access });
    expect(filters.activeChips({ refundable: true }, FACETS)).toEqual([
      { key: 'refundable', label: 'Refundable', remove: { refundable: false } },
    ]);
    t.destroy();
  });

  it('plugs into the client as client.filters', () => {
    const client = createTestClient({ modules: { filters: createFiltersModule }, isolate: true });
    expect(typeof client.filters.applyFilters).toBe('function');
    expect(ids(client.filters.applyFilters(OFFERS, { airlines: ['AI'] }))).toEqual(['o01', 'o05']);
    expect(client.filters.summarize(OFFERS).count).toBe(12);
    expect(client.filters.TIME_BUCKETS).toBe(TIME_BUCKETS);
    client.destroy();
  });
});
