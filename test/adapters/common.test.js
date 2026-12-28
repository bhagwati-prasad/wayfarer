// Tests for src/adapters/amadeus/common.js (docs/BACKEND-MAPPING.md §6 `common.js`, §3.16, C-1 … C-5,
// C-35): exact money normalisation, airport-local times with their UTC offset, ISO durations and
// dates, the enum maps (checked against the enums of amadeus/*.json), dictionary lookups, id scoping
// and renumbering, JSON-pointer re-basing and the Issue → SdkError mapping. Pure functions only: no
// network and no DOM; the few tests that hide `Intl` restore it afterwards, and nothing here may
// depend on the zone or the clock of the machine running it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  toMoney,
  toDateTime,
  parseIsoDuration,
  normalizeDate,
  PAX_TYPE,
  CABIN,
  GENDER,
  DOCUMENT_TYPE,
  TRAVELER_FIELD_DOCUMENTS,
  AMENITY_TYPE,
  SERVICE_NAME,
  ADDITIONAL_SERVICE_TYPE,
  toWire,
  fromWire,
  resolveCarrier,
  resolveAircraft,
  resolvePlace,
  scopeId,
  unscopeId,
  renumberOffers,
  pointerToSdkPath,
  fromIssue,
  fromIssueArray,
  fromWarnings,
  readEither,
} from '../../src/adapters/amadeus/common.js';
import {
  ApiError,
  BookingError,
  ConflictError,
  NotFoundError,
  OfferUnavailableError,
  PaymentError,
  PriceChangedError,
  ValidationError,
  SdkError,
  errorFromProblem,
} from '../../src/errors/index.js';
import { expectValid, loadSpec } from '../helpers/swagger.js';

const SEARCH_SPEC = 'FlightOffersSearch';

// ── fixtures (inline; validated against the Amadeus schema where one applies) ───────────────────

/** Minimal but schema‑valid `FlightOffer` with two segments whose ids restart at '1'. */
function flightOffer(id, legs) {
  return {
    type: 'flight-offer',
    id,
    source: 'GDS',
    oneWay: true,
    numberOfBookableSeats: 4,
    itineraries: [
      {
        duration: 'PT5H30M',
        segments: legs.map(([segId, from, to, at, arr], i) => ({
          id: segId,
          departure: { iataCode: from, at },
          arrival: { iataCode: to, at: arr },
          carrierCode: 'AI',
          number: String(101 + i),
          aircraft: { code: '32N' },
          duration: 'PT2H15M',
          numberOfStops: 0,
        })),
      },
    ],
    price: { currency: 'INR', total: '5400.00', base: '4800.00', grandTotal: '5400.00' },
    validatingAirlineCodes: ['AI'],
    travelerPricings: [
      {
        travelerId: '1',
        fareOption: 'STANDARD',
        travelerType: 'ADULT',
        price: { currency: 'INR', total: '5400.00', base: '4800.00' },
        fareDetailsBySegment: legs.map(([segId]) => ({
          segmentId: segId,
          cabin: 'ECONOMY',
          fareBasis: 'QOWIN',
          class: 'Q',
          includedCheckedBags: { quantity: 1 },
        })),
      },
    ],
  };
}

const OFFER_A = flightOffer('1', [
  ['1', 'DEL', 'BOM', '2026-11-02T06:45:00', '2026-11-02T09:00:00'],
  ['2', 'BOM', 'GOI', '2026-11-02T10:30:00', '2026-11-02T11:45:00'],
]);
const OFFER_B = flightOffer('1', [
  ['1', 'GOI', 'BOM', '2026-11-09T12:00:00', '2026-11-09T13:15:00'],
  ['2', 'BOM', 'DEL', '2026-11-09T15:00:00', '2026-11-09T17:10:00'],
]);

/**
 * The spec's own `Error_400` example, minus `source.example`: `Issue_Source` is declared with
 * `maxProperties: 1`, so the example as printed does not validate against its schema (C‑35 — fixtures
 * follow the schema).
 */
const ISSUE_477 = {
  status: 400,
  code: 477,
  title: 'INVALID FORMAT',
  detail: 'invalid query parameter format',
  source: { parameter: 'airport' },
};

/**
 * Amadeus `departure.at` / `arrival.at` are local wall‑clock strings without an offset although the
 * schema declares `format: date-time` (§3.4); ajv‑formats enforces RFC 3339, so the structural check
 * runs on a copy whose timestamps are pinned to `Z`. Renumbering never touches the timestamps.
 */
function withRfcTimes(offer) {
  return {
    ...offer,
    itineraries: offer.itineraries.map((it) => ({
      ...it,
      segments: it.segments.map((s) => ({
        ...s,
        departure: { ...s.departure, at: `${s.departure.at}Z` },
        arrival: { ...s.arrival, at: `${s.arrival.at}Z` },
      })),
    })),
  };
}

const TZ = {
  DEL: 'Asia/Kolkata',
  LHR: 'Europe/London',
  JFK: 'America/New_York',
  SYD: 'Australia/Sydney',
  LDH: 'Australia/Lord_Howe',
  YYT: 'America/St_Johns',
  GRU: 'America/Sao_Paulo',
};

/**
 * Independent oracle: the UTC offset (minutes) at which `wall` (`YYYY-MM-DDTHH:mm:ss`) is the local
 * time in `zone`, found by brute force over every quarter‑hour offset with `Intl.DateTimeFormat`.
 */
function intlOffset(zone, wall) {
  const [date, time] = wall.split('T');
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm, ss] = time.split(':').map(Number);
  const asUtc = Date.UTC(y, m - 1, d, hh, mm, ss);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  for (let offset = -12 * 60; offset <= 14 * 60; offset += 15) {
    const parts = Object.fromEntries(
      fmt.formatToParts(new Date(asUtc - offset * 60000)).map((p) => [p.type, p.value])
    );
    const seen = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
    if (seen === wall) return offset;
  }
  throw new Error(`no offset reproduces ${wall} in ${zone}`);
}

const pad = (n) => String(Math.abs(n)).padStart(2, '0');
const offsetText = (min) => `${min < 0 ? '-' : '+'}${pad(Math.trunc(min / 60))}:${pad(min % 60)}`;

/** Independent oracle: the wall clock (`YYYY-MM-DDTHH:mm:ss`) that `zone` shows at an instant. */
function wallIn(zone, instant) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(instant)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

/** The eight Swagger 2.0 specs in `amadeus/` (QueueList is OpenAPI 3 and has no shared enums). */
const SPECS = [
  'FlightOffersSearch',
  'FlightOffersPrice',
  'BrandedFaresUpsell',
  'FlightAvailabilitiesSearch',
  'FlightCreateOrders',
  'FlightOrderManagement',
  'FlightOrderIssue',
  'GetFlightOrderByRecordLocator',
];

/** Every value a definition's `enum` takes across the specs, with the specs that declare it. */
function specEnum(definition) {
  const values = new Set();
  const declaredBy = [];
  for (const name of SPECS) {
    const def = loadSpec(name).definitions?.[definition];
    if (!def || !Array.isArray(def.enum)) continue;
    declaredBy.push(name);
    for (const value of def.enum) values.add(value);
  }
  return { values: [...values], declaredBy };
}

// ── money ───────────────────────────────────────────────────────────────────────────────────────

describe('toMoney', () => {
  it('normalises decimal strings to the currency minor units and upper-cases the code', () => {
    expect(toMoney('6', 'eur')).toEqual({ amount: '6.00', currency: 'EUR' });
    expect(toMoney('514.13', 'EUR')).toEqual({ amount: '514.13', currency: 'EUR' });
    expect(toMoney('1234.5', 'INR')).toEqual({ amount: '1234.50', currency: 'INR' });
    expect(toMoney('1234.6', 'JPY')).toEqual({ amount: '1235', currency: 'JPY' });
    expect(toMoney(42, 'USD')).toEqual({ amount: '42.00', currency: 'USD' });
  });

  it("strips the 'A' suffix of an additional collection and flags it", () => {
    expect(toMoney('514.13A', 'EUR')).toEqual({
      amount: '514.13',
      currency: 'EUR',
      additionalCollection: true,
    });
    expect(toMoney('6A', 'EUR')).toEqual({
      amount: '6.00',
      currency: 'EUR',
      additionalCollection: true,
    });
    expect(toMoney('6', 'EUR')).not.toHaveProperty('additionalCollection');
  });

  it('reads the currency from an enclosing object (currency / currencyCode / billingCurrency alias)', () => {
    expect(toMoney('10', { currency: 'EUR' })).toEqual({ amount: '10.00', currency: 'EUR' });
    expect(toMoney('10', { currencyCode: 'GBP' })).toEqual({ amount: '10.00', currency: 'GBP' });
    expect(toMoney('10', { billingCurrency: 'inr' })).toEqual({ amount: '10.00', currency: 'INR' });
  });

  it('keeps alphanumeric or unparseable amounts verbatim instead of dropping them', () => {
    expect(toMoney('12.5X', 'EUR')).toEqual({ amount: '12.5X', currency: 'EUR' });
    expect(toMoney('abc', 'EUR')).toEqual({ amount: 'abc', currency: 'EUR' });
    expect(toMoney('1,234.00', 'EUR')).toEqual({ amount: '1,234.00', currency: 'EUR' });
  });

  it('keeps the amount with an empty currency when no code can be found', () => {
    expect(toMoney('6', undefined)).toEqual({ amount: '6', currency: '' });
    expect(toMoney('6', { foo: 'EUR' })).toEqual({ amount: '6', currency: '' });
    expect(toMoney('6', 'EURO')).toEqual({ amount: '6', currency: '' });
  });

  it('gives undefined for a missing amount', () => {
    expect(toMoney(undefined, 'EUR')).toBeUndefined();
    expect(toMoney(null, 'EUR')).toBeUndefined();
    expect(toMoney('', 'EUR')).toBeUndefined();
    expect(toMoney('   ', 'EUR')).toBeUndefined();
  });

  it('never produces floats', () => {
    expect(toMoney('0.1', 'EUR')).toEqual({ amount: '0.10', currency: 'EUR' });
    expect(toMoney('-12', 'EUR')).toEqual({ amount: '-12.00', currency: 'EUR' });
    expect(toMoney('.5', 'EUR')).toEqual({ amount: '0.50', currency: 'EUR' });
    expect(toMoney('+6', 'EUR')).toEqual({ amount: '6.00', currency: 'EUR' });
    expect(toMoney('6.', 'EUR')).toEqual({ amount: '6.00', currency: 'EUR' });
    expect(toMoney('-0', 'EUR')).toEqual({ amount: '0.00', currency: 'EUR' });
    expect(toMoney('00012.5', 'EUR')).toEqual({ amount: '12.50', currency: 'EUR' });
  });

  it('is exact: no digit is lost to binary floating point, whatever the magnitude', () => {
    // Beyond Number.MAX_SAFE_INTEGER: a float round trip would print …567890000.00 or similar.
    expect(toMoney('12345678901234567890.12', 'EUR')).toEqual({
      amount: '12345678901234567890.12',
      currency: 'EUR',
    });
    expect(toMoney('99999999999999999999.99', 'INR').amount).toBe('99999999999999999999.99');
    expect(toMoney(12345678901234567890n, 'EUR').amount).toBe('12345678901234567890.00');
    // Halves round away from zero on the decimal digits; (1.005).toFixed(2) is '1.00', 2.675 → '2.67'.
    expect(toMoney('1.005', 'EUR').amount).toBe('1.01');
    expect(toMoney('2.675', 'EUR').amount).toBe('2.68');
    expect(toMoney('-1.005', 'EUR').amount).toBe('-1.01');
    expect(toMoney('0.004', 'EUR').amount).toBe('0.00');
    expect(toMoney('12345678901234567890.125', 'EUR').amount).toBe('12345678901234567890.13');
    // Minor units per currency: three decimals kept for KWD, none for JPY.
    expect(toMoney('12.345', 'KWD')).toEqual({ amount: '12.345', currency: 'KWD' });
    expect(toMoney('12.3456', 'KWD').amount).toBe('12.346');
    expect(toMoney('1234.00', 'JPY')).toEqual({ amount: '1234', currency: 'JPY' });
    // Numbers: float noise and exponent notation never reach the amount.
    expect(toMoney(0.1 + 0.2, 'EUR')).toEqual({ amount: '0.30', currency: 'EUR' });
    expect(toMoney(514.13, 'EUR')).toEqual({ amount: '514.13', currency: 'EUR' });
    expect(toMoney(1e21, 'EUR')).toEqual({ amount: '1000000000000000000000.00', currency: 'EUR' });
    expect(toMoney(1e-7, 'EUR')).toEqual({ amount: '0.00', currency: 'EUR' });
    for (const out of [toMoney('6', 'EUR'), toMoney(6, 'EUR'), toMoney('6A', 'EUR')]) {
      expect(typeof out.amount).toBe('string');
    }
  });

  it("treats 'A' as a suffix only when what precedes it is a decimal", () => {
    expect(toMoney('514.13a', 'EUR')).toEqual({
      amount: '514.13',
      currency: 'EUR',
      additionalCollection: true,
    });
    expect(toMoney('6 A', 'EUR')).toEqual({
      amount: '6.00',
      currency: 'EUR',
      additionalCollection: true,
    });
    expect(toMoney('-3.1A', 'EUR')).toEqual({
      amount: '-3.10',
      currency: 'EUR',
      additionalCollection: true,
    });
    // The flag survives an unknown currency; the figure is kept as written.
    expect(toMoney('514.13A', undefined)).toEqual({
      amount: '514.13',
      currency: '',
      additionalCollection: true,
    });
    // Not amounts: nothing is stripped, nothing is flagged.
    expect(toMoney('A', 'EUR')).toEqual({ amount: 'A', currency: 'EUR' });
    expect(toMoney('N/A', 'EUR')).toEqual({ amount: 'N/A', currency: 'EUR' });
    expect(toMoney('12.5XA', 'EUR')).toEqual({ amount: '12.5XA', currency: 'EUR' });
    expect(toMoney('0x1A', 'EUR')).toEqual({ amount: '0x1A', currency: 'EUR' });
    expect(toMoney('1e3', 'EUR')).toEqual({ amount: '1e3', currency: 'EUR' });
  });

  it('gives undefined for values that are not a figure instead of stringifying them', () => {
    for (const junk of [
      NaN,
      Infinity,
      -Infinity,
      true,
      false,
      {},
      [],
      ['6'],
      () => 6,
      Symbol('6'),
    ]) {
      expect(toMoney(junk, 'EUR')).toBeUndefined();
    }
    expect(toMoney({ amount: null, currency: 'EUR' })).toBeUndefined();
    expect(toMoney({ amount: {}, currency: 'EUR' })).toBeUndefined();
  });

  it('accepts an ElementaryPrice / Money-like object in place of the amount', () => {
    expect(toMoney({ amount: '514.13A', currencyCode: 'EUR' })).toEqual({
      amount: '514.13',
      currency: 'EUR',
      additionalCollection: true,
    });
    expect(toMoney({ amount: 5, currency: 'jpy' })).toEqual({ amount: '5', currency: 'JPY' });
    // An explicit (enclosing) currency wins over the object's own.
    expect(toMoney({ amount: '10', currency: 'USD' }, 'EUR')).toEqual({
      amount: '10.00',
      currency: 'EUR',
    });
    expect(toMoney({ amount: '10', currency: 'USD' }, { foo: 1 })).toEqual({
      amount: '10.00',
      currency: 'USD',
    });
  });

  it('takes the first valid code of an enclosing object, skipping malformed ones', () => {
    expect(toMoney('6', { currency: 'EURO', currencyCode: 'EUR' })).toEqual({
      amount: '6.00',
      currency: 'EUR',
    });
    expect(toMoney('6', { currency: '', billingCurrency: ' gbp ' })).toEqual({
      amount: '6.00',
      currency: 'GBP',
    });
    expect(toMoney('6', { currency: 'USD', currencyCode: 'EUR', billingCurrency: 'INR' })).toEqual({
      amount: '6.00',
      currency: 'USD',
    });
    expect(toMoney('6', { currency: 7 })).toEqual({ amount: '6', currency: '' });
  });
});

// ── timestamps ──────────────────────────────────────────────────────────────────────────────────

describe('toDateTime', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['DEL', '2026-11-02T06:45:00'],
    ['LHR', '2026-07-14T10:00:00'],
    ['LHR', '2026-01-14T10:00:00'],
    ['JFK', '2026-07-14T18:30:00'],
    ['JFK', '2026-12-24T18:30:00'],
  ])('attaches the %s offset in force at %s (checked against Intl)', (iata, wall) => {
    const expected = intlOffset(TZ[iata], wall);
    const out = toDateTime(wall, iata, TZ);
    expect(out).toEqual({
      value: `${wall}${offsetText(expected)}`,
      offsetMinutes: expected,
      localTimeOnly: false,
    });
  });

  it('accepts every lookup shape: function, Map, Place record and a bare zone string', () => {
    const wall = '2026-11-02T06:45:00';
    const expected = { value: `${wall}+05:30`, offsetMinutes: 330, localTimeOnly: false };
    expect(
      toDateTime(wall, 'DEL', (code) => (code === 'DEL' ? 'Asia/Kolkata' : undefined))
    ).toEqual(expected);
    expect(toDateTime(wall, 'DEL', new Map([['DEL', 'Asia/Kolkata']]))).toEqual(expected);
    expect(toDateTime(wall, 'DEL', { DEL: { code: 'DEL', tz: 'Asia/Kolkata' } })).toEqual(expected);
    expect(toDateTime(wall, undefined, 'Asia/Kolkata')).toEqual(expected);
  });

  it('handles quarter-hour and 45-minute zones', () => {
    expect(toDateTime('2026-01-10T12:00:00', 'KTM', { KTM: 'Asia/Kathmandu' })).toEqual({
      value: '2026-01-10T12:00:00+05:45',
      offsetMinutes: 345,
      localTimeOnly: false,
    });
    const chatham = intlOffset('Pacific/Chatham', '2026-01-10T12:00:00');
    expect(toDateTime('2026-01-10T12:00:00', 'CHT', { CHT: 'Pacific/Chatham' })).toMatchObject({
      offsetMinutes: chatham,
      value: `2026-01-10T12:00:00${offsetText(chatham)}`,
    });
  });

  it('keeps the string and flags localTimeOnly when the zone is unknown', () => {
    const wall = '2026-11-02T06:45:00';
    const local = { value: wall, offsetMinutes: null, localTimeOnly: true };
    expect(toDateTime(wall, 'XXX', TZ)).toEqual(local);
    expect(toDateTime(wall, 'DEL')).toEqual(local);
    expect(toDateTime(wall, 'DEL', {})).toEqual(local);
    expect(toDateTime(wall, 'DEL', { DEL: 'Not/AZone' })).toEqual(local);
    expect(toDateTime(wall, 'DEL', { DEL: { code: 'DEL' } })).toEqual(local);
    expect(toDateTime(wall, undefined, () => undefined)).toEqual(local);
  });

  it('keeps fractional seconds and reads bare dates as local midnight', () => {
    expect(toDateTime('2026-11-02T06:45:00.123', 'DEL', TZ)).toEqual({
      value: '2026-11-02T06:45:00.123+05:30',
      offsetMinutes: 330,
      localTimeOnly: false,
    });
    expect(toDateTime('2026-11-02', 'DEL', TZ)).toEqual({
      value: '2026-11-02T00:00:00+05:30',
      offsetMinutes: 330,
      localTimeOnly: false,
    });
    expect(toDateTime('2026-11-02', 'DEL')).toEqual({
      value: '2026-11-02',
      offsetMinutes: null,
      localTimeOnly: true,
    });
  });

  it('keeps an input that already carries an offset verbatim', () => {
    expect(toDateTime('2026-11-02T06:45:00+05:30', 'JFK', TZ)).toEqual({
      value: '2026-11-02T06:45:00+05:30',
      offsetMinutes: 330,
      localTimeOnly: false,
    });
    expect(toDateTime('2026-11-02T01:15:00Z', 'DEL', TZ)).toEqual({
      value: '2026-11-02T01:15:00Z',
      offsetMinutes: 0,
      localTimeOnly: false,
    });
    expect(toDateTime('2026-11-02T06:45:00-0400', 'DEL', TZ)).toMatchObject({
      offsetMinutes: -240,
    });
  });

  it('passes unparseable strings through as local time only and ignores empty input', () => {
    expect(toDateTime('yesterday', 'DEL', TZ)).toEqual({
      value: 'yesterday',
      offsetMinutes: null,
      localTimeOnly: true,
    });
    expect(toDateTime(undefined, 'DEL', TZ)).toBeUndefined();
    expect(toDateTime(null, 'DEL', TZ)).toBeUndefined();
    expect(toDateTime('', 'DEL', TZ)).toBeUndefined();
  });

  // 2026 transitions: US 8 Mar / 1 Nov (02:00), EU 29 Mar / 25 Oct (01:00 UTC), AU 4 Oct / 5 Apr.
  it.each([
    // [airport, wall time, offset, what the zone shows at the resulting instant]
    // West of Greenwich — spring forward: 02:00–02:59 do not exist.
    ['JFK', '2026-03-08T01:59:59', -300, '2026-03-08T01:59:59'],
    ['JFK', '2026-03-08T02:00:00', -300, '2026-03-08T03:00:00'],
    ['JFK', '2026-03-08T02:30:00', -300, '2026-03-08T03:30:00'],
    ['JFK', '2026-03-08T02:59:59', -300, '2026-03-08T03:59:59'],
    ['JFK', '2026-03-08T03:00:00', -240, '2026-03-08T03:00:00'],
    // West of Greenwich — fall back: 01:00–01:59 occur twice, the first (daylight) one is taken.
    ['JFK', '2026-11-01T00:59:59', -240, '2026-11-01T00:59:59'],
    ['JFK', '2026-11-01T01:00:00', -240, '2026-11-01T01:00:00'],
    ['JFK', '2026-11-01T01:30:00', -240, '2026-11-01T01:30:00'],
    ['JFK', '2026-11-01T01:59:59', -240, '2026-11-01T01:59:59'],
    ['JFK', '2026-11-01T02:00:00', -300, '2026-11-01T02:00:00'],
    // East of Greenwich — same rules must give the same side (the old code flipped here).
    ['LHR', '2026-03-29T00:59:59', 0, '2026-03-29T00:59:59'],
    ['LHR', '2026-03-29T01:00:00', 0, '2026-03-29T02:00:00'],
    ['LHR', '2026-03-29T01:30:00', 0, '2026-03-29T02:30:00'],
    ['LHR', '2026-03-29T02:00:00', 60, '2026-03-29T02:00:00'],
    ['LHR', '2026-10-25T00:59:59', 60, '2026-10-25T00:59:59'],
    ['LHR', '2026-10-25T01:00:00', 60, '2026-10-25T01:00:00'],
    ['LHR', '2026-10-25T01:30:00', 60, '2026-10-25T01:30:00'],
    ['LHR', '2026-10-25T01:59:59', 60, '2026-10-25T01:59:59'],
    ['LHR', '2026-10-25T02:00:00', 0, '2026-10-25T02:00:00'],
    // Southern hemisphere: forward in October, back in April.
    ['SYD', '2026-10-04T01:59:59', 600, '2026-10-04T01:59:59'],
    ['SYD', '2026-10-04T02:30:00', 600, '2026-10-04T03:30:00'],
    ['SYD', '2026-10-04T03:00:00', 660, '2026-10-04T03:00:00'],
    ['SYD', '2026-04-05T01:59:59', 660, '2026-04-05T01:59:59'],
    ['SYD', '2026-04-05T02:30:00', 660, '2026-04-05T02:30:00'],
    ['SYD', '2026-04-05T03:00:00', 600, '2026-04-05T03:00:00'],
    // Half-hour shift (Lord Howe: +10:30 / +11:00) and a half-hour zone (Newfoundland).
    ['LDH', '2026-10-04T02:15:00', 630, '2026-10-04T02:45:00'],
    ['LDH', '2026-04-05T01:45:00', 660, '2026-04-05T01:45:00'],
    ['YYT', '2026-03-08T02:30:00', -210, '2026-03-08T03:30:00'],
    ['YYT', '2026-11-01T01:30:00', -150, '2026-11-01T01:30:00'],
  ])('resolves %s %s across the DST boundary to %i min', (iata, wall, offset, shown) => {
    const out = toDateTime(wall, iata, TZ);
    expect(out).toEqual({
      value: `${wall}${offsetText(offset)}`,
      offsetMinutes: offset,
      localTimeOnly: false,
    });
    // The value is a real instant: the zone shows the wall time (moved past the gap when skipped).
    expect(wallIn(TZ[iata], Date.parse(out.value))).toBe(shown);
  });

  it('orders the two sides of a fall-back correctly and never goes backwards in time', () => {
    const at = (wall, iata) => Date.parse(toDateTime(wall, iata, TZ).value);
    for (const [iata, before, twice, after] of [
      ['JFK', '2026-11-01T00:30:00', '2026-11-01T01:30:00', '2026-11-01T02:30:00'],
      ['LHR', '2026-10-25T00:30:00', '2026-10-25T01:30:00', '2026-10-25T02:30:00'],
      ['SYD', '2026-04-05T01:30:00', '2026-04-05T02:30:00', '2026-04-05T03:30:00'],
    ]) {
      expect(at(twice, iata) - at(before, iata)).toBe(3600000);
      // One wall-clock hour later is two real hours later: the repeated hour lies in between.
      expect(at(after, iata) - at(twice, iata)).toBe(2 * 3600000);
    }
    // A flight leaving 01:30 and landing 03:15 local on the spring-forward night lasts 45 minutes.
    expect(at('2026-03-08T03:15:00', 'JFK') - at('2026-03-08T01:30:00', 'JFK')).toBe(45 * 60000);
    expect(at('2026-03-29T02:15:00', 'LHR') - at('2026-03-29T00:30:00', 'LHR')).toBe(45 * 60000);
  });

  it('round-trips every sampled wall time of 2026 through the zone (oracle: Intl)', () => {
    for (const iata of ['DEL', 'LHR', 'JFK', 'SYD', 'LDH', 'YYT', 'GRU']) {
      // 00:17, 06:17, 12:17, 18:17 on every day: none of them falls into a skipped hour.
      for (let ms = Date.UTC(2026, 0, 1, 0, 17); ms < Date.UTC(2027, 0, 1); ms += 6 * 3600000) {
        const wall = new Date(ms).toISOString().slice(0, 19);
        const out = toDateTime(wall, iata, TZ);
        if (wallIn(TZ[iata], Date.parse(out.value)) !== wall) {
          throw new Error(`${iata} ${wall} → ${out.value} does not show ${wall} in ${TZ[iata]}`);
        }
      }
    }
    expect(toDateTime('2026-06-15T12:17:00', 'GRU', TZ).offsetMinutes).toBe(-180);
  });

  it('treats out-of-range components as unparseable instead of attaching an offset to them', () => {
    for (const bad of [
      '2026-13-01T10:00:00',
      '2026-00-10T10:00:00',
      '2026-02-30T10:00:00',
      '2026-02-29T10:00:00',
      '2026-04-31T10:00:00',
      '2026-11-00T10:00:00',
      '2026-11-02T24:00:00',
      '2026-11-02T10:60:00',
      '2026-11-02T10:00:60',
      '2026-13-45',
    ]) {
      expect(toDateTime(bad, 'DEL', TZ)).toEqual({
        value: bad,
        offsetMinutes: null,
        localTimeOnly: true,
      });
    }
    expect(toDateTime('2024-02-29T10:00:00', 'DEL', TZ).value).toBe('2024-02-29T10:00:00+05:30');
    // An impossible offset is not an offset.
    for (const bad of ['2026-11-02T06:45:00+99:99', '2026-11-02T06:45:00+05:60']) {
      expect(toDateTime(bad, 'DEL', TZ)).toEqual({
        value: bad,
        offsetMinutes: null,
        localTimeOnly: true,
      });
    }
  });

  it('returns offsets it was given in canonical ISO form without recomputing them', () => {
    const cases = [
      ['2026-11-02T06:45:00+0530', '2026-11-02T06:45:00+05:30', 330],
      ['2026-11-02T06:45:00-04', '2026-11-02T06:45:00-04:00', -240],
      ['2026-11-02t06:45:00z', '2026-11-02T06:45:00Z', 0],
      ['2026-11-02 06:45:00 +05:30', '2026-11-02T06:45:00+05:30', 330],
      ['2026-11-02T06:45+05:30', '2026-11-02T06:45:00+05:30', 330],
      ['2026-11-02T06:45:00,250Z', '2026-11-02T06:45:00.250Z', 0],
      ['2026-11-02T06:45:00-00:00', '2026-11-02T06:45:00+00:00', 0],
      ['2026-11-02Z', '2026-11-02T00:00:00Z', 0],
      ['2026-11-02+05:30', '2026-11-02T00:00:00+05:30', 330],
    ];
    for (const [input, value, offsetMinutes] of cases) {
      // The airport (New York) is irrelevant: the offset on the wire wins.
      const out = toDateTime(input, 'JFK', TZ);
      expect(out).toEqual({ value, offsetMinutes, localTimeOnly: false });
      expect(Object.is(out.offsetMinutes, -0)).toBe(false);
      expect(Number.isNaN(Date.parse(out.value))).toBe(false);
    }
    // Wall clocks without a zone keep their text, only the separator and seconds are normalised.
    expect(toDateTime('2026-11-02 06:45', 'XXX', TZ)).toEqual({
      value: '2026-11-02T06:45:00',
      offsetMinutes: null,
      localTimeOnly: true,
    });
  });

  it('finds the zone for lower-case or padded airport codes and padded zone names', () => {
    const expected = {
      value: '2026-11-02T06:45:00+05:30',
      offsetMinutes: 330,
      localTimeOnly: false,
    };
    expect(toDateTime('2026-11-02T06:45:00', 'del', TZ)).toEqual(expected);
    expect(toDateTime('2026-11-02T06:45:00', ' DEL ', TZ)).toEqual(expected);
    expect(toDateTime('2026-11-02T06:45:00', 'DEL', { DEL: ' Asia/Kolkata ' })).toEqual(expected);
    expect(toDateTime('2026-11-02T06:45:00', 'DEL', { DEL: { tz: ' Asia/Kolkata ' } })).toEqual(
      expected
    );
    // A lookup keyed the other way round still wins as given.
    expect(toDateTime('2026-11-02T06:45:00', 'del', { del: 'Asia/Kolkata' })).toEqual(expected);
  });

  it('applies a zone given as a fixed offset as is', () => {
    expect(toDateTime('2026-07-14T10:00:00', undefined, '+05:30')).toEqual({
      value: '2026-07-14T10:00:00+05:30',
      offsetMinutes: 330,
      localTimeOnly: false,
    });
    expect(toDateTime('2026-07-14T10:00:00', 'XXX', { XXX: '-0400' })).toEqual({
      value: '2026-07-14T10:00:00-04:00',
      offsetMinutes: -240,
      localTimeOnly: false,
    });
    expect(toDateTime('2026-07-14T10:00:00', undefined, 'UTC')).toMatchObject({
      value: '2026-07-14T10:00:00+00:00',
      offsetMinutes: 0,
    });
    expect(toDateTime('2026-07-14T10:00:00', undefined, '+99:00').localTimeOnly).toBe(true);
  });

  it('turns a Date into its UTC instant and ignores an invalid one', () => {
    expect(toDateTime(new Date(Date.UTC(2026, 10, 2, 1, 15)), 'DEL', TZ)).toEqual({
      value: '2026-11-02T01:15:00.000Z',
      offsetMinutes: 0,
      localTimeOnly: false,
    });
    expect(toDateTime(new Date('nope'), 'DEL', TZ)).toBeUndefined();
  });

  it('degrades to local time only when the runtime has no Intl, and recovers when it has', () => {
    const wall = '2026-11-02T06:45:00';
    // A zone no other test resolves, so no memoised formatter can answer for the missing Intl.
    const lookup = { NRT: 'Asia/Tokyo' };
    vi.stubGlobal('Intl', undefined);
    expect(toDateTime(wall, 'NRT', lookup)).toEqual({
      value: wall,
      offsetMinutes: null,
      localTimeOnly: true,
    });
    vi.stubGlobal('Intl', {});
    expect(toDateTime(wall, 'NRT', lookup).localTimeOnly).toBe(true);
    // Fixed offsets and offsets on the wire need no Intl at all.
    expect(toDateTime(wall, undefined, '+09:00').value).toBe(`${wall}+09:00`);
    expect(toDateTime(`${wall}Z`, 'NRT', lookup).offsetMinutes).toBe(0);
    vi.unstubAllGlobals();
    expect(toDateTime(wall, 'NRT', lookup)).toEqual({
      value: `${wall}+09:00`,
      offsetMinutes: 540,
      localTimeOnly: false,
    });
  });

  it('copes with engines that print midnight as hour 24', () => {
    const RealFormat = Intl.DateTimeFormat;
    class MidnightAs24 {
      constructor(locale, options) {
        this.real = new RealFormat(locale, options);
      }
      formatToParts(date) {
        return this.real
          .formatToParts(date)
          .map((part) =>
            part.type === 'hour' && part.value === '00' ? { ...part, value: '24' } : part
          );
      }
    }
    vi.stubGlobal('Intl', { DateTimeFormat: MidnightAs24 });
    // 20:00 read as UTC is local midnight in Dubai (+04:00): both probes land on the "24" hour.
    const lookup = { DXB: 'Asia/Dubai' };
    expect(toDateTime('2026-11-02T20:00:00', 'DXB', lookup)).toEqual({
      value: '2026-11-02T20:00:00+04:00',
      offsetMinutes: 240,
      localTimeOnly: false,
    });
    expect(toDateTime('2026-11-02T00:00:00', 'DXB', lookup).offsetMinutes).toBe(240);
  });

  it('answers an unknown zone the same way every time (the rejection is memoised)', () => {
    const wall = '2026-11-02T06:45:00';
    const local = { value: wall, offsetMinutes: null, localTimeOnly: true };
    const construct = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      expect(toDateTime(wall, 'PHB', { PHB: 'Mars/Phobos' })).toEqual(local);
      const afterFirst = construct.mock.calls.length;
      expect(afterFirst).toBeGreaterThan(0);
      expect(toDateTime(wall, 'PHB', { PHB: 'Mars/Phobos' })).toEqual(local);
      expect(toDateTime(wall, 'PHB', { PHB: 'Mars/Phobos' })).toEqual(local);
      expect(construct.mock.calls.length).toBe(afterFirst);
    } finally {
      construct.mockRestore();
    }
    // Known zones still resolve afterwards.
    expect(toDateTime(wall, 'DEL', TZ).offsetMinutes).toBe(330);
  });
});

// ── durations and dates ─────────────────────────────────────────────────────────────────────────

describe('parseIsoDuration', () => {
  it('converts ISO-8601 durations to minutes', () => {
    expect(parseIsoDuration('PT18H30M')).toBe(1110);
    expect(parseIsoDuration('PT2H')).toBe(120);
    expect(parseIsoDuration('PT90M')).toBe(90);
    expect(parseIsoDuration('P1DT2H')).toBe(1560);
    expect(parseIsoDuration('P1W')).toBe(10080);
    expect(parseIsoDuration('PT0M')).toBe(0);
    expect(parseIsoDuration(' pt1h5m ')).toBe(65);
  });

  it('rounds seconds to the nearest minute and accepts decimal components', () => {
    expect(parseIsoDuration('PT1H30M30S')).toBe(91);
    expect(parseIsoDuration('PT1H30M29S')).toBe(90);
    expect(parseIsoDuration('PT1.5H')).toBe(90);
    expect(parseIsoDuration('-PT30M')).toBe(-30);
  });

  it('passes numbers through and rejects anything malformed', () => {
    expect(parseIsoDuration(135)).toBe(135);
    expect(parseIsoDuration(135.4)).toBe(135);
    expect(parseIsoDuration(NaN)).toBeUndefined();
    expect(parseIsoDuration(Infinity)).toBeUndefined();
    expect(parseIsoDuration('PT')).toBeUndefined();
    expect(parseIsoDuration('P')).toBeUndefined();
    expect(parseIsoDuration('18h')).toBeUndefined();
    expect(parseIsoDuration('')).toBeUndefined();
    expect(parseIsoDuration(undefined)).toBeUndefined();
    expect(parseIsoDuration(null)).toBeUndefined();
    expect(parseIsoDuration({})).toBeUndefined();
    expect(parseIsoDuration(['PT1H'])).toBeUndefined();
  });

  it.each([
    // days and weeks, alone and combined with every time part
    ['P1D', 1440],
    ['P2D', 2880],
    ['P1DT0H', 1440],
    ['P1DT30M', 1470],
    ['P2DT3H4M', 3064],
    ['P1DT23H59M', 2879],
    ['P1W', 10080],
    ['P1W2DT3H', 13140],
    ['P0D', 0],
    ['PT24H', 1440],
    ['PT36H15M', 2175],
    // any part may be missing
    ['PT5M', 5],
    ['PT7H', 420],
    ['PT45S', 1],
    ['PT1H0M', 60],
    ['PT0H45M', 45],
    ['PT1H30S', 61],
    ['PT1M30S', 2],
    ['PT29S', 0],
    ['P1DT', 1440],
  ])('reads %s as %i minutes', (input, minutes) => {
    expect(parseIsoDuration(input)).toBe(minutes);
  });

  it.each([
    'PT1H30', // a number without its unit
    'PT1H 30M',
    'PT-1H',
    'PT1H2H', // a unit twice
    'PT30M1H', // parts out of order
    'P1M', // a calendar month has no fixed length
    'P1Y',
    'P1Y2M3D',
    'T1H',
    '1H30M',
    '90',
    'P1D2H', // time parts need the T designator
    'PTH',
  ])('rejects the malformed or calendar-dependent %s', (input) => {
    expect(parseIsoDuration(input)).toBeUndefined();
  });

  it('never yields -0, NaN or Infinity', () => {
    for (const zero of ['-PT0M', '-P0D', '-PT20S', -0, -0.2]) {
      expect(Object.is(parseIsoDuration(zero), 0)).toBe(true);
    }
    expect(parseIsoDuration(`PT${'9'.repeat(400)}H`)).toBeUndefined();
    expect(parseIsoDuration('PT0.1H')).toBe(6);
    expect(parseIsoDuration('PT1,5H')).toBe(90);
  });
});

describe('normalizeDate', () => {
  it('takes the calendar date of date and date-time forms', () => {
    expect(normalizeDate('2026-11-02')).toBe('2026-11-02');
    expect(normalizeDate('2026-11-02T00:00:00.000Z')).toBe('2026-11-02');
    expect(normalizeDate('2026-11-02T06:45:00')).toBe('2026-11-02');
    expect(normalizeDate('  2026-11-02 ')).toBe('2026-11-02');
    expect(normalizeDate(new Date(Date.UTC(2026, 10, 2, 23, 59)))).toBe('2026-11-02');
  });

  it('gives undefined for anything else', () => {
    expect(normalizeDate('02/11/2026')).toBeUndefined();
    expect(normalizeDate('2026-11-023')).toBeUndefined();
    expect(normalizeDate('2026-11-2')).toBeUndefined();
    expect(normalizeDate('20261102')).toBeUndefined();
    expect(normalizeDate('2026-11-02x')).toBeUndefined();
    expect(normalizeDate('')).toBeUndefined();
    expect(normalizeDate(undefined)).toBeUndefined();
    expect(normalizeDate(null)).toBeUndefined();
    expect(normalizeDate(1793577600000)).toBeUndefined();
    expect(normalizeDate(new Date('nope'))).toBeUndefined();
  });

  it('keeps the calendar date as written, whatever offset follows it', () => {
    // The example format of six specs: midnight Z must not slide to the previous day anywhere.
    expect(normalizeDate('2026-11-02T00:00:00.000Z')).toBe('2026-11-02');
    expect(normalizeDate('2026-11-02T23:30:00-11:00')).toBe('2026-11-02');
    expect(normalizeDate('2026-11-02T00:30:00+14:00')).toBe('2026-11-02');
    expect(normalizeDate('2026-11-02Z')).toBe('2026-11-02');
    expect(normalizeDate('2026-11-02+05:30')).toBe('2026-11-02');
    expect(normalizeDate('2026-11-02t06:45:00')).toBe('2026-11-02');
  });

  it('rejects dates that do not exist', () => {
    for (const bad of ['2026-13-01', '2026-00-10', '2026-11-00', '2026-11-31', '2026-02-29']) {
      expect(normalizeDate(bad)).toBeUndefined();
      expect(normalizeDate(`${bad}T00:00:00.000Z`)).toBeUndefined();
    }
    expect(normalizeDate('2024-02-29')).toBe('2024-02-29');
    expect(normalizeDate('2000-02-29')).toBe('2000-02-29');
    expect(normalizeDate('2100-02-29')).toBeUndefined();
    expect(normalizeDate('2026-12-31T23:59:59')).toBe('2026-12-31');
  });
});

// ── enum maps ───────────────────────────────────────────────────────────────────────────────────

describe('enum maps', () => {
  const ROUND_TRIPS = [
    [
      'PAX_TYPE',
      PAX_TYPE,
      [
        ['ADT', 'ADULT'],
        ['CHD', 'CHILD'],
        ['INF', 'HELD_INFANT'],
        ['INS', 'SEATED_INFANT'],
        ['YTH', 'YOUNG'],
        ['SRC', 'SENIOR'],
        ['STU', 'STUDENT'],
      ],
    ],
    [
      'CABIN',
      CABIN,
      [
        ['economy', 'ECONOMY'],
        ['premium_economy', 'PREMIUM_ECONOMY'],
        ['business', 'BUSINESS'],
        ['first', 'FIRST'],
      ],
    ],
    [
      'GENDER',
      GENDER,
      [
        ['M', 'MALE'],
        ['F', 'FEMALE'],
        ['X', 'UNSPECIFIED'],
      ],
    ],
    [
      'DOCUMENT_TYPE',
      DOCUMENT_TYPE,
      [
        ['passport', 'PASSPORT'],
        ['national_id', 'IDENTITY_CARD'],
        ['visa', 'VISA'],
        ['known_traveler', 'KNOWN_TRAVELER'],
        ['redress', 'REDRESS'],
      ],
    ],
    [
      'AMENITY_TYPE',
      AMENITY_TYPE,
      [
        ['wifi', 'WIFI'],
        ['power', 'POWER'],
        ['meal', 'MEAL'],
        ['entertainment', 'ENTERTAINMENT'],
        ['seat_pitch', 'SEAT'],
        ['baggage', 'BAGGAGE'],
        ['lounge', 'LOUNGE'],
        ['miles', 'FREQUENT_FLYER'],
        ['fare_feature', 'BRANDED_FARES'],
        ['carbon_offset', 'CARBON_OFFSET'],
        ['bundle', 'BUNDLED_SERVICE'],
        ['ground', 'GROUND'],
        ['medical', 'MEDICAL'],
        ['pets', 'PETS'],
        ['rule_override', 'RULE_OVERRIDE'],
        ['standby', 'STANDBY'],
        ['store', 'STORE'],
        ['travel_services', 'TRAVEL_SERVICES'],
        ['unaccompanied_travel', 'UNACCOMPANIED_TRAVEL'],
        ['unaccompanied_travel_unescorted', 'UNACCOMPANIED_TRAVEL_UNESCORTED'],
        ['upgrades', 'UPGRADES'],
        ['pre_reserved_seat', 'PRE_RESERVED_SEAT'],
        ['layout', 'LAYOUT'],
      ],
    ],
    [
      'SERVICE_NAME',
      SERVICE_NAME,
      [
        ['priority_boarding', 'PRIORITY_BOARDING'],
        ['airport_checkin', 'AIRPORT_CHECKIN'],
        ['fast_track', 'FAST_TRACK'],
      ],
    ],
    [
      'ADDITIONAL_SERVICE_TYPE',
      ADDITIONAL_SERVICE_TYPE,
      [
        ['baggage', 'CHECKED_BAGS'],
        ['cabin_baggage', 'CABIN_BAGS'],
        ['meal', 'MEALS'],
        ['seat', 'SEATS'],
        ['other', 'OTHER_SERVICES'],
      ],
    ],
  ];

  describe.each(ROUND_TRIPS)('%s', (_name, map, pairs) => {
    it('maps every SDK value to its wire value and back', () => {
      for (const [sdk, wire] of pairs) {
        expect(toWire(map, sdk)).toBe(wire);
        expect(fromWire(map, wire)).toBe(sdk);
        expect(map.toWire[sdk]).toBe(wire);
        expect(map.fromWire[wire]).toBe(sdk);
      }
      expect(Object.keys(map.toWire)).toHaveLength(pairs.length);
    });

    it('is frozen', () => {
      expect(Object.isFrozen(map)).toBe(true);
      expect(Object.isFrozen(map.toWire)).toBe(true);
      expect(Object.isFrozen(map.fromWire)).toBe(true);
    });
  });

  it('reads the gender aliases of the orders spec and keeps pricing-time gender to M/F round trips', () => {
    expect(fromWire(GENDER, 'UNDISCLOSED')).toBe('X');
    expect(fromWire(GENDER, 'UNSPECIFIED')).toBe('X');
    expect(toWire(GENDER, 'X')).toBe('UNSPECIFIED');
    expect(fromWire(GENDER, 'male')).toBe('M');
  });

  it('points KTN / redress documents at the traveler fields', () => {
    expect(TRAVELER_FIELD_DOCUMENTS).toEqual({
      KNOWN_TRAVELER: 'knownTravelerNumber',
      REDRESS: 'redressNumber',
    });
    expect(Object.isFrozen(TRAVELER_FIELD_DOCUMENTS)).toBe(true);
    expect(toWire(DOCUMENT_TYPE, 'driving_licence')).toBe('driving_licence');
  });

  it('lower-cases amenity, cabin and service values no entry covers and folds BEVERAGE into meal', () => {
    expect(fromWire(AMENITY_TYPE, 'BEVERAGE')).toBe('meal');
    expect(fromWire(AMENITY_TYPE, 'PRE_RESERVED_SEAT')).toBe('pre_reserved_seat');
    expect(fromWire(AMENITY_TYPE, 'LAYOUT')).toBe('layout');
    expect(fromWire(CABIN, 'SUITE')).toBe('suite');
    expect(fromWire(SERVICE_NAME, 'LOUNGE_ACCESS')).toBe('lounge_access');
    expect(fromWire(ADDITIONAL_SERVICE_TYPE, 'PETS')).toBe('pets');
  });

  it('passes unknown values through without a fallback and ignores empty input', () => {
    expect(fromWire(PAX_TYPE, 'INFANT')).toBe('INFANT');
    expect(toWire(PAX_TYPE, 'XYZ')).toBe('XYZ');
    expect(toWire(CABIN, 'suite')).toBe('suite');
    for (const empty of [undefined, null, '', 3]) {
      expect(toWire(CABIN, empty)).toBeUndefined();
      expect(fromWire(CABIN, empty)).toBeUndefined();
    }
  });

  it('tolerates case variants on both directions', () => {
    expect(toWire(CABIN, 'Business')).toBe('BUSINESS');
    expect(fromWire(CABIN, 'business')).toBe('business');
    expect(fromWire(PAX_TYPE, 'adult')).toBe('ADT');
    expect(toWire(PAX_TYPE, 'adt')).toBe('ADULT');
  });

  it('never reads prototype members as enum entries', () => {
    expect(fromWire(CABIN, 'constructor')).toBe('constructor');
    expect(toWire(CABIN, '__proto__')).toBe('__proto__');
    expect(fromWire(PAX_TYPE, 'toString')).toBe('toString');
    expect(toWire(GENDER, 'hasOwnProperty')).toBe('hasOwnProperty');
  });

  it('recognises a value that already is on the target side and returns its canonical spelling', () => {
    // SDK → wire given a wire value (any case): the wire spelling, never a lower-case pass-through.
    expect(toWire(GENDER, 'MALE')).toBe('MALE');
    expect(toWire(GENDER, 'male')).toBe('MALE');
    expect(toWire(GENDER, 'undisclosed')).toBe('UNDISCLOSED');
    expect(toWire(PAX_TYPE, 'held_infant')).toBe('HELD_INFANT');
    expect(toWire(DOCUMENT_TYPE, 'identity_card')).toBe('IDENTITY_CARD');
    expect(toWire(AMENITY_TYPE, 'beverage')).toBe('BEVERAGE');
    // Wire → SDK given an SDK value (any case): the SDK spelling.
    expect(fromWire(PAX_TYPE, 'ADT')).toBe('ADT');
    expect(fromWire(PAX_TYPE, 'adt')).toBe('ADT');
    expect(fromWire(GENDER, 'x')).toBe('X');
    expect(fromWire(DOCUMENT_TYPE, 'National_ID')).toBe('national_id');
    expect(fromWire(AMENITY_TYPE, 'seat_pitch')).toBe('seat_pitch');
    expect(fromWire(ADDITIONAL_SERVICE_TYPE, 'cabin_baggage')).toBe('cabin_baggage');
  });

  it('ignores surrounding whitespace and treats blank strings as missing', () => {
    expect(fromWire(CABIN, ' ECONOMY ')).toBe('economy');
    expect(fromWire(PAX_TYPE, 'CHILD\n')).toBe('CHD');
    expect(toWire(CABIN, ' first ')).toBe('FIRST');
    expect(fromWire(CABIN, ' SUITE ')).toBe('suite');
    expect(toWire(PAX_TYPE, ' XYZ ')).toBe('XYZ');
    expect(toWire(CABIN, '   ')).toBeUndefined();
    expect(fromWire(CABIN, '   ')).toBeUndefined();
  });

  it('has no SDK value that two wire values would fight over on the way back', () => {
    for (const map of [
      PAX_TYPE,
      CABIN,
      GENDER,
      DOCUMENT_TYPE,
      AMENITY_TYPE,
      SERVICE_NAME,
      ADDITIONAL_SERVICE_TYPE,
    ]) {
      const wires = Object.values(map.toWire);
      expect(new Set(wires).size).toBe(wires.length);
      for (const [sdk, wire] of Object.entries(map.toWire)) expect(map.fromWire[wire]).toBe(sdk);
    }
  });
});

// The maps are only as good as their agreement with the enums the backend really validates against.
describe('enum maps against the enums in amadeus/*.json', () => {
  /** Wire values that deliberately read as another value's SDK counterpart (C‑24, §3.4). */
  const ALIASES = { UNDISCLOSED: 'UNSPECIFIED', BEVERAGE: 'MEAL' };

  it.each([
    ['PAX_TYPE', PAX_TYPE, 'TravelerType', ['ADT', 'CHD', 'INF', 'INS', 'YTH', 'SRC', 'STU']],
    ['CABIN', CABIN, 'TravelClass', ['economy', 'premium_economy', 'business', 'first']],
    ['GENDER', GENDER, 'StakeholderGender', ['M', 'F', 'X']],
    [
      'DOCUMENT_TYPE',
      DOCUMENT_TYPE,
      'DocumentType',
      ['passport', 'national_id', 'visa', 'known_traveler', 'redress'],
    ],
    ['AMENITY_TYPE', AMENITY_TYPE, 'AmenityType', undefined],
    [
      'SERVICE_NAME',
      SERVICE_NAME,
      'ServiceName',
      ['priority_boarding', 'airport_checkin', 'fast_track'],
    ],
    [
      'ADDITIONAL_SERVICE_TYPE',
      ADDITIONAL_SERVICE_TYPE,
      'AdditionalServiceType',
      ['baggage', 'cabin_baggage', 'meal', 'seat', 'other'],
    ],
  ])('%s covers every %s value of every spec, in both directions', (_n, map, definition, sdk) => {
    const { values, declaredBy } = specEnum(definition);
    expect(declaredBy.length).toBeGreaterThan(0);
    expect(values.length).toBeGreaterThan(0);

    // Wire → SDK: every real value has its own entry (nothing rides on the lower-case fallback)…
    expect(Object.keys(map.fromWire).sort()).toEqual([...values].sort());
    for (const wire of values) {
      const mapped = fromWire(map, wire);
      expect(mapped).toBe(map.fromWire[wire]);
      expect(typeof mapped).toBe('string');
      // …and SDK → wire gives the same value back (the canonical one for the two aliases).
      expect(toWire(map, mapped)).toBe(ALIASES[wire] ?? wire);
    }
    // SDK → wire: the map never emits a value the specs do not declare, and it reads back.
    for (const [sdkValue, wire] of Object.entries(map.toWire)) {
      expect(values).toContain(wire);
      expect(toWire(map, sdkValue)).toBe(wire);
      expect(fromWire(map, wire)).toBe(sdkValue);
    }
    // The SDK side is exactly the vocabulary of docs/api/00-types.md.
    if (sdk) expect(Object.keys(map.toWire).sort()).toEqual([...sdk].sort());
  });

  it('keeps every spec-specific subset inside the map (pricing gender, search services)', () => {
    for (const name of SPECS) {
      const defs = loadSpec(name).definitions;
      for (const [definition, map] of [
        ['TravelerType', PAX_TYPE],
        ['TravelClass', CABIN],
        ['StakeholderGender', GENDER],
        ['DocumentType', DOCUMENT_TYPE],
        ['AmenityType', AMENITY_TYPE],
        ['ServiceName', SERVICE_NAME],
        ['AdditionalServiceType', ADDITIONAL_SERVICE_TYPE],
      ]) {
        for (const wire of defs[definition]?.enum ?? []) {
          expect(Object.hasOwn(map.fromWire, wire), `${name} ${definition} ${wire}`).toBe(true);
        }
      }
    }
    // The pricing spec only knows MALE | FEMALE: the M / F round trip is all pricing may send (C‑24).
    const pricingGender = loadSpec('FlightOffersPrice').definitions.StakeholderGender.enum;
    expect([...pricingGender].sort()).toEqual(['FEMALE', 'MALE']);
    expect(['M', 'F'].map((g) => toWire(GENDER, g)).sort()).toEqual(['FEMALE', 'MALE']);
    expect(pricingGender).not.toContain(toWire(GENDER, 'X'));
  });

  it('gives the amenity kinds of the SDK type their documented names (§3.4, §3.17)', () => {
    expect(
      ['WIFI', 'POWER', 'MEAL', 'BEVERAGE', 'ENTERTAINMENT', 'SEAT', 'BAGGAGE', 'LOUNGE'].map((w) =>
        fromWire(AMENITY_TYPE, w)
      )
    ).toEqual([
      'wifi',
      'power',
      'meal',
      'meal',
      'entertainment',
      'seat_pitch',
      'baggage',
      'lounge',
    ]);
    expect(fromWire(AMENITY_TYPE, 'FREQUENT_FLYER')).toBe('miles');
    expect(fromWire(AMENITY_TYPE, 'BRANDED_FARES')).toBe('fare_feature');
    // "Others lower-cased": true of every remaining value, mapped explicitly or not.
    for (const wire of ['GROUND', 'MEDICAL', 'PETS', 'UPGRADES', 'LAYOUT', 'PRE_RESERVED_SEAT']) {
      expect(fromWire(AMENITY_TYPE, wire)).toBe(wire.toLowerCase());
      expect(toWire(AMENITY_TYPE, wire.toLowerCase())).toBe(wire);
    }
    expect(fromWire(AMENITY_TYPE, 'SOMETHING_NEW')).toBe('something_new');
  });

  it('has no wire value for the SDK document types Amadeus cannot carry (C‑24)', () => {
    const { values } = specEnum('DocumentType');
    for (const type of ['driving_licence', 'other']) {
      expect(values).not.toContain(toWire(DOCUMENT_TYPE, type));
      expect(toWire(DOCUMENT_TYPE, type)).toBe(type);
    }
    expect(Object.keys(TRAVELER_FIELD_DOCUMENTS).sort()).toEqual(['KNOWN_TRAVELER', 'REDRESS']);
    for (const wire of Object.keys(TRAVELER_FIELD_DOCUMENTS)) expect(values).toContain(wire);
  });
});

// ── dictionaries ────────────────────────────────────────────────────────────────────────────────

describe('dictionary lookups', () => {
  const dict = {
    locations: {
      DEL: { cityCode: 'DEL', countryCode: 'IN' },
      LHR: { cityCode: 'LON', countryCode: 'GB' },
    },
    aircraft: { '32N': 'AIRBUS A320NEO' },
    currencies: { EUR: 'EURO' },
    carriers: { AI: 'AIR INDIA' },
  };

  it('resolves carriers and aircraft with a code fallback for unknown names', () => {
    expect(resolveCarrier('AI', dict)).toEqual({ code: 'AI', name: 'AIR INDIA' });
    expect(resolveCarrier('6E', dict)).toEqual({ code: '6E', name: '6E' });
    expect(resolveCarrier('6E', undefined)).toEqual({ code: '6E', name: '6E' });
    expect(resolveCarrier('', dict)).toBeUndefined();
    expect(resolveCarrier(undefined, dict)).toBeUndefined();
    expect(resolveAircraft('32N', dict)).toEqual({ code: '32N', name: 'AIRBUS A320NEO' });
    expect(resolveAircraft('788', dict)).toEqual({ code: '788', name: '788' });
    expect(resolveAircraft(null, dict)).toBeUndefined();
  });

  it('ignores prototype members and non-string dictionary values', () => {
    expect(resolveCarrier('constructor', dict)).toEqual({
      code: 'constructor',
      name: 'constructor',
    });
    expect(resolveAircraft('key', { aircraft: { key: 42 } })).toEqual({ code: 'key', name: 'key' });
  });

  it('builds a partial Place from the locations dictionary, typed city or airport (§2.1)', () => {
    expect(resolvePlace('LHR', dict)).toEqual({
      code: 'LHR',
      cityCode: 'LON',
      countryCode: 'GB',
      type: 'airport',
    });
    // A code that is its own city code is a city until the places service says otherwise.
    expect(resolvePlace('DEL', dict)).toEqual({
      code: 'DEL',
      cityCode: 'DEL',
      countryCode: 'IN',
      type: 'city',
    });
    expect(resolvePlace('XXX', dict)).toEqual({ code: 'XXX', type: 'airport' });
    expect(resolvePlace('DEL', undefined)).toEqual({ code: 'DEL', type: 'airport' });
    expect(resolvePlace('', dict)).toBeUndefined();
    expect(resolvePlace('   ', dict)).toBeUndefined();
    expect(resolvePlace(undefined, dict)).toBeUndefined();
    expect(resolvePlace(42, dict)).toBeUndefined();
    // name / tz have no source in the dictionary (§3.16): they stay undefined, never invented.
    expect(resolvePlace('LHR', dict)).not.toHaveProperty('name');
    expect(resolvePlace('LHR', dict)).not.toHaveProperty('tz');
  });

  it('lets the hydrated type win and never lets a hydrated null erase a dictionary code', () => {
    expect(
      resolvePlace('DEL', dict, { DEL: { type: 'airport', name: 'Indira Gandhi Intl' } })
    ).toEqual({
      code: 'DEL',
      cityCode: 'DEL',
      countryCode: 'IN',
      type: 'airport',
      name: 'Indira Gandhi Intl',
    });
    expect(
      resolvePlace('LHR', dict, {
        LHR: { cityCode: null, countryCode: undefined, tz: 'Europe/London' },
      })
    ).toEqual({
      code: 'LHR',
      cityCode: 'LON',
      countryCode: 'GB',
      type: 'airport',
      tz: 'Europe/London',
    });
    expect(resolvePlace('LON', { locations: {} }, { LON: { type: 'metro' } }).type).toBe('metro');
  });

  it('tolerates padded and lower-case codes, answering with the spelling the sources know', () => {
    expect(resolveCarrier(' AI ', dict)).toEqual({ code: 'AI', name: 'AIR INDIA' });
    expect(resolveCarrier('ai', dict)).toEqual({ code: 'AI', name: 'AIR INDIA' });
    expect(resolveCarrier('zz', dict)).toEqual({ code: 'zz', name: 'zz' });
    expect(resolveAircraft('32n', dict)).toEqual({ code: '32N', name: 'AIRBUS A320NEO' });
    expect(resolveAircraft('   ', dict)).toBeUndefined();
    expect(resolvePlace('lhr', dict)).toEqual({
      code: 'LHR',
      cityCode: 'LON',
      countryCode: 'GB',
      type: 'airport',
    });
    expect(resolvePlace(' lhr ', undefined, { LHR: { name: 'Heathrow' } })).toEqual({
      code: 'LHR',
      type: 'airport',
      name: 'Heathrow',
    });
    expect(resolvePlace('xxx', dict)).toEqual({ code: 'xxx', type: 'airport' });
    // Carrier names never leak from Object.prototype, whatever the case folding tries.
    expect(resolveCarrier('__proto__', dict)).toEqual({ code: '__proto__', name: '__proto__' });
  });

  it('overlays the hydrated Place from a record, Map or function lookup', () => {
    const place = {
      code: 'DEL',
      type: 'airport',
      name: 'Indira Gandhi Intl',
      city: 'New Delhi',
      cityCode: 'DEL',
      country: 'India',
      countryCode: 'IN',
      tz: 'Asia/Kolkata',
    };
    expect(resolvePlace('DEL', dict, { DEL: place })).toEqual(place);
    expect(resolvePlace('DEL', dict, new Map([['DEL', place]]))).toEqual(place);
    expect(resolvePlace('DEL', dict, (c) => (c === 'DEL' ? place : undefined))).toEqual(place);
    expect(resolvePlace('LHR', dict, { DEL: place })).toEqual({
      code: 'LHR',
      cityCode: 'LON',
      countryCode: 'GB',
      type: 'airport',
    });
  });

  it('keeps the dictionary codes when the hydrated place lacks them and keeps the requested code', () => {
    expect(
      resolvePlace('LHR', dict, { LHR: { name: 'Heathrow', tz: 'Europe/London', code: 'LHR ' } })
    ).toEqual({
      code: 'LHR',
      cityCode: 'LON',
      countryCode: 'GB',
      type: 'airport',
      name: 'Heathrow',
      tz: 'Europe/London',
    });
    expect(
      resolvePlace('LHR', dict, () => {
        throw new Error('boom');
      })
    ).toEqual({ code: 'LHR', cityCode: 'LON', countryCode: 'GB', type: 'airport' });
  });

  it('never mutates the dictionaries or the hydrated place', () => {
    const frozenDict = JSON.parse(JSON.stringify(dict));
    const hydrated = Object.freeze({ name: 'Heathrow', tz: 'Europe/London' });
    const before = JSON.stringify(frozenDict);
    const out = resolvePlace('LHR', frozenDict, { LHR: hydrated });
    out.name = 'changed';
    expect(JSON.stringify(frozenDict)).toBe(before);
    expect(hydrated.name).toBe('Heathrow');
    expect(resolvePlace('LHR', frozenDict, { LHR: hydrated }).name).toBe('Heathrow');
  });
});

// ── identifiers ─────────────────────────────────────────────────────────────────────────────────

describe('scopeId / unscopeId', () => {
  it('formats "<sessionId>:<id>" and splits on the first colon', () => {
    expect(scopeId('sess-1', '3')).toBe('sess-1:3');
    expect(scopeId('sess-1', 3)).toBe('sess-1:3');
    expect(unscopeId('sess-1:3')).toEqual({ sessionId: 'sess-1', id: '3' });
  });

  it('nests: a segment scoped under a scoped offer id unscopes twice', () => {
    const offerId = scopeId('sess', '1');
    const segmentId = scopeId(offerId, '40');
    expect(segmentId).toBe('sess:1:40');
    const outer = unscopeId(segmentId);
    expect(outer).toEqual({ sessionId: 'sess', id: '1:40' });
    expect(unscopeId(outer.id)).toEqual({ sessionId: '1', id: '40' });
  });

  it('tolerates ids without a scope, empty scopes and nullish input', () => {
    expect(scopeId(undefined, '7')).toBe('7');
    expect(scopeId('', 7)).toBe('7');
    expect(scopeId(null, 'x')).toBe('x');
    expect(unscopeId('7')).toEqual({ sessionId: undefined, id: '7' });
    expect(unscopeId(7)).toEqual({ sessionId: undefined, id: '7' });
    expect(unscopeId(':7')).toEqual({ sessionId: '', id: '7' });
    expect(unscopeId(undefined)).toEqual({ sessionId: undefined, id: undefined });
    expect(unscopeId(null)).toEqual({ sessionId: undefined, id: undefined });
  });

  it('never writes "undefined" or "null" into an id', () => {
    expect(scopeId('sess', undefined)).toBe('sess:');
    expect(scopeId('sess', null)).toBe('sess:');
    expect(scopeId(undefined, undefined)).toBe('');
    expect(scopeId(null, null)).toBe('');
    expect(scopeId(0, 1)).toBe('0:1');
    expect(unscopeId('sess:')).toEqual({ sessionId: 'sess', id: '' });
    expect(unscopeId('')).toEqual({ sessionId: undefined, id: '' });
  });

  it('gives every id back when it contains colons itself', () => {
    // Combined, upsell and nested ids: the session id is colon-free, the inner id is anything.
    for (const id of ['1', '1+2', 'u1+2:3', '1:40', 'a:b:c', ':', '::x', 'sess:1', ' 7 ']) {
      const scoped = scopeId('sess', id);
      expect(scoped).toBe(`sess:${id}`);
      expect(unscopeId(scoped)).toEqual({ sessionId: 'sess', id });
    }
    // Scoping is not idempotent on purpose: an id that looks scoped is still just an id.
    expect(scopeId('sess', 'sess:1')).toBe('sess:sess:1');
    expect(unscopeId('sess:sess:1')).toEqual({ sessionId: 'sess', id: 'sess:1' });
  });

  it('needs the known scope to split an id whose session id contains colons', () => {
    const sessions = ['urn:search:7f3a', 'a:b', 'sess', '2026-11-02T06:45:00Z', ':lead', 'trail:'];
    for (const session of sessions) {
      for (const id of ['1', '1+2', '1:40', 'u1:2', '']) {
        const scoped = scopeId(session, id);
        expect(unscopeId(scoped, session)).toEqual({ sessionId: session, id });
        // Segments nest under the offer id; unscoping with the offer id gives the wire segment id.
        const segment = scopeId(scoped, '40');
        expect(unscopeId(segment, scoped)).toEqual({ sessionId: scoped, id: '40' });
        expect(unscopeId(segment, session)).toEqual({
          sessionId: session,
          id: `${id}:40`,
        });
      }
    }
    // Without the scope the split is on the first colon — wrong for such session ids, by necessity.
    expect(unscopeId('urn:search:7f3a:1')).toEqual({ sessionId: 'urn', id: 'search:7f3a:1' });
    expect(unscopeId('urn:search:7f3a:1', 'urn:search:7f3a')).toEqual({
      sessionId: 'urn:search:7f3a',
      id: '1',
    });
  });

  it('falls back to the first-colon split when the id is not under the given scope', () => {
    expect(unscopeId('other:1', 'sess')).toEqual({ sessionId: 'other', id: '1' });
    expect(unscopeId('session:1', 'sess')).toEqual({ sessionId: 'session', id: '1' });
    expect(unscopeId('sess', 'sess')).toEqual({ sessionId: undefined, id: 'sess' });
    expect(unscopeId('7', 'sess')).toEqual({ sessionId: undefined, id: '7' });
    expect(unscopeId('sess:1', '')).toEqual({ sessionId: 'sess', id: '1' });
    expect(unscopeId('sess:1', null)).toEqual({ sessionId: 'sess', id: '1' });
    expect(unscopeId(12, 1)).toEqual({ sessionId: undefined, id: '12' });
    expect(unscopeId('1:2', 1)).toEqual({ sessionId: '1', id: '2' });
  });
});

// ── renumbering ─────────────────────────────────────────────────────────────────────────────────

describe('renumberOffers', () => {
  it('uses schema-valid samples', () => {
    expectValid(SEARCH_SPEC, 'FlightOffer', withRfcTimes(OFFER_A));
    expectValid(SEARCH_SPEC, 'FlightOffer', withRfcTimes(OFFER_B));
  });

  it('makes offer and segment ids unique across two offers and remaps fareDetailsBySegment', () => {
    const before = JSON.stringify([OFFER_A, OFFER_B]);
    const { offers, map } = renumberOffers([OFFER_A, OFFER_B]);

    expect(offers.map((o) => o.id)).toEqual(['1', '2']);
    const segIds = (o) => o.itineraries[0].segments.map((s) => s.id);
    const fdbsIds = (o) => o.travelerPricings[0].fareDetailsBySegment.map((f) => f.segmentId);
    expect(segIds(offers[0])).toEqual(['1', '2']);
    expect(segIds(offers[1])).toEqual(['3', '4']);
    expect(fdbsIds(offers[0])).toEqual(['1', '2']);
    expect(fdbsIds(offers[1])).toEqual(['3', '4']);
    // Everything but the ids is untouched (the segments still describe the same flights).
    expect(offers[1].itineraries[0].segments[0].departure.iataCode).toBe('GOI');
    expect(offers[1].travelerPricings[0].fareDetailsBySegment[1].class).toBe('Q');

    expect(map.offers).toEqual({ 1: { index: 0, id: '1' }, 2: { index: 1, id: '1' } });
    expect(map.segments).toEqual({
      1: { index: 0, offerId: '1', id: '1' },
      2: { index: 0, offerId: '1', id: '2' },
      3: { index: 1, offerId: '2', id: '1' },
      4: { index: 1, offerId: '2', id: '2' },
    });
    expect(map.byIndex).toEqual([
      { id: '1', segments: { 1: '1', 2: '2' } },
      { id: '2', segments: { 1: '3', 2: '4' } },
    ]);

    // Input is never mutated and the output is a deep copy.
    expect(JSON.stringify([OFFER_A, OFFER_B])).toBe(before);
    expect(offers[0]).not.toBe(OFFER_A);
    expect(offers[0].itineraries[0].segments[0]).not.toBe(OFFER_A.itineraries[0].segments[0]);
    expectValid(SEARCH_SPEC, 'FlightOffer', withRfcTimes(offers[1]));
  });

  it('is a no-op renumbering for a single offer whose ids already start at 1', () => {
    const { offers, map } = renumberOffers(OFFER_A);
    expect(offers).toEqual([OFFER_A]);
    expect(map.byIndex).toEqual([{ id: '1', segments: { 1: '1', 2: '2' } }]);
  });

  it('tolerates the example spelling, integer ids, unknown segment references and junk entries', () => {
    const odd = {
      type: 'flight-offer',
      id: 9,
      itineraries: [{ segments: [{ id: 17 }, { id: '18' }] }, { segments: [{ id: 19 }] }],
      travelerPricings: [
        { fareDetailBySegment: [{ segmentId: 17 }, { segmentId: '18' }, { segmentId: '99' }] },
        { fareDetailsBySegment: [{ segmentId: 19 }, {}] },
        null,
      ],
    };
    const { offers, map } = renumberOffers([null, 'x', odd, OFFER_B]);
    expect(offers).toHaveLength(2);
    expect(offers[0].id).toBe('1');
    expect(offers[0].itineraries[0].segments.map((s) => s.id)).toEqual(['1', '2']);
    expect(offers[0].itineraries[1].segments.map((s) => s.id)).toEqual(['3']);
    expect(offers[0].travelerPricings[0].fareDetailBySegment.map((f) => f.segmentId)).toEqual([
      '1',
      '2',
      '99',
    ]);
    expect(offers[0].travelerPricings[1].fareDetailsBySegment).toEqual([{ segmentId: '3' }, {}]);
    expect(offers[1].id).toBe('2');
    expect(offers[1].itineraries[0].segments.map((s) => s.id)).toEqual(['4', '5']);
    expect(map.offers).toEqual({ 1: { index: 2, id: '9' }, 2: { index: 3, id: '1' } });
    expect(map.segments['4']).toEqual({ index: 3, offerId: '2', id: '1' });
  });

  it('handles empty and missing input', () => {
    expect(renumberOffers([])).toEqual({
      offers: [],
      map: { offers: {}, segments: {}, byIndex: [] },
    });
    expect(renumberOffers(undefined).offers).toEqual([]);
    expect(renumberOffers('offer')).toEqual({
      offers: [],
      map: { offers: {}, segments: {}, byIndex: [] },
    });
    expect(renumberOffers([{ type: 'flight-offer' }]).map.offers).toEqual({
      1: { index: 0, id: undefined },
    });
  });

  /** A round trip in one offer: two itineraries, three segments, two travelers, non-trivial ids. */
  function roundTripOffer() {
    const out = flightOffer('7', [
      ['40', 'DEL', 'DXB', '2026-11-02T04:15:00', '2026-11-02T06:30:00'],
      ['41', 'DXB', 'LHR', '2026-11-02T08:00:00', '2026-11-02T12:10:00'],
    ]);
    const back = flightOffer('7', [
      ['52', 'LHR', 'DEL', '2026-11-12T20:30:00', '2026-11-13T09:45:00'],
    ]);
    out.oneWay = false;
    out.itineraries.push(back.itineraries[0]);
    out.travelerPricings[0].fareDetailsBySegment.push(
      ...back.travelerPricings[0].fareDetailsBySegment
    );
    out.travelerPricings.push({
      ...JSON.parse(JSON.stringify(out.travelerPricings[0])),
      travelerId: '2',
      travelerType: 'CHILD',
    });
    return out;
  }

  it('returns a reverse map that undoes the renumbering exactly, for any mix of offers', () => {
    const input = [roundTripOffer(), OFFER_A, OFFER_B, roundTripOffer()];
    expectValid(SEARCH_SPEC, 'FlightOffer', withRfcTimes(input[0]));
    const { offers, map } = renumberOffers(input);

    // Forward: ids are unique across the whole request and every reference still resolves.
    const offerIds = offers.map((o) => o.id);
    const segmentIds = offers.flatMap((o) =>
      o.itineraries.flatMap((it) => it.segments.map((x) => x.id))
    );
    expect(offerIds).toEqual(['1', '2', '3', '4']);
    expect(segmentIds).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
    expect(new Set(segmentIds).size).toBe(segmentIds.length);
    for (const offer of offers) {
      const own = new Set(offer.itineraries.flatMap((it) => it.segments.map((x) => x.id)));
      for (const pricing of offer.travelerPricings) {
        const refs = pricing.fareDetailsBySegment.map((f) => f.segmentId);
        expect(refs).toEqual([...own]);
      }
      expectValid(SEARCH_SPEC, 'FlightOffer', withRfcTimes(offer));
    }
    expect(Object.keys(map.offers)).toEqual(offerIds);
    expect(Object.keys(map.segments)).toEqual(segmentIds);

    // Reverse: from a response that echoes the new ids, the map alone rebuilds what was sent.
    const echoed = JSON.parse(JSON.stringify(offers));
    for (const offer of echoed) {
      const sent = map.offers[offer.id];
      for (const pricing of offer.travelerPricings) {
        for (const detail of pricing.fareDetailsBySegment) {
          expect(map.segments[detail.segmentId].offerId).toBe(offer.id);
          detail.segmentId = map.segments[detail.segmentId].id;
        }
      }
      for (const itinerary of offer.itineraries) {
        for (const segment of itinerary.segments) {
          expect(map.segments[segment.id].index).toBe(sent.index);
          segment.id = map.segments[segment.id].id;
        }
      }
      offer.id = sent.id;
      expect(offer).toEqual(input[sent.index]);
    }

    // The forward table agrees with the reverse one, entry for entry.
    expect(map.byIndex).toHaveLength(input.length);
    map.byIndex.forEach((entry, index) => {
      expect(map.offers[entry.id]).toEqual({ index, id: input[index].id });
      for (const [oldId, newId] of Object.entries(entry.segments)) {
        expect(map.segments[newId]).toEqual({ index, offerId: entry.id, id: oldId });
      }
    });
    expect(map.byIndex[0]).toEqual({ id: '1', segments: { 40: '1', 41: '2', 52: '3' } });
    expect(map.byIndex[3]).toEqual({ id: '4', segments: { 40: '8', 41: '9', 52: '10' } });
  });

  it('keeps byIndex aligned with the input when entries are skipped', () => {
    const { offers, map } = renumberOffers([null, OFFER_A, 'junk', OFFER_B, 7]);
    expect(offers.map((o) => o.id)).toEqual(['1', '2']);
    expect(map.byIndex).toHaveLength(5);
    expect(map.byIndex[0]).toBeUndefined();
    expect(map.byIndex[2]).toBeUndefined();
    expect(map.byIndex[4]).toBeUndefined();
    expect(map.byIndex[1]).toEqual({ id: '1', segments: { 1: '1', 2: '2' } });
    expect(map.byIndex[3]).toEqual({ id: '2', segments: { 1: '3', 2: '4' } });
    // Both directions meet at the input position.
    for (const [newId, { index }] of Object.entries(map.offers)) {
      expect(map.byIndex[index].id).toBe(newId);
    }
    expect(map.offers).toEqual({ 1: { index: 1, id: '1' }, 2: { index: 3, id: '1' } });
  });

  it('remaps fare-rule applicability and leaves traveler ids and foreign references alone', () => {
    const offer = roundTripOffer();
    offer.fareRules = {
      currency: 'INR',
      rules: [
        {
          category: 'EXCHANGE',
          applicability: { travelerIds: ['1', '2'], segmentIds: ['40', 52] },
        },
        { category: 'REFUND', applicability: { segmentIds: ['99'] } },
        { category: 'REVALIDATION' },
        null,
      ],
    };
    offer.upsellFlightOfferIds = ['8', '9'];
    const before = JSON.stringify(offer);
    const { offers } = renumberOffers([OFFER_A, offer]);
    const out = offers[1];
    expect(out.itineraries.flatMap((it) => it.segments.map((x) => x.id))).toEqual(['3', '4', '5']);
    expect(out.fareRules.rules[0].applicability).toEqual({
      travelerIds: ['1', '2'],
      segmentIds: ['3', '5'],
    });
    expect(out.fareRules.rules[1].applicability.segmentIds).toEqual(['99']);
    expect(out.fareRules.rules.slice(2)).toEqual([{ category: 'REVALIDATION' }, null]);
    expect(out.travelerPricings.map((tp) => tp.travelerId)).toEqual(['1', '2']);
    expect(out.upsellFlightOfferIds).toEqual(['8', '9']);
    expect(JSON.stringify(offer)).toBe(before);
  });

  it('treats a hostile or repeated wire id as plain data', () => {
    const odd = {
      id: '__proto__',
      itineraries: [
        { segments: [{ id: '__proto__' }, { id: 'constructor' }, { id: 'x' }, { id: 'x' }] },
      ],
      travelerPricings: [
        {
          fareDetailsBySegment: [
            { segmentId: '__proto__' },
            { segmentId: 'constructor' },
            { segmentId: 'x' },
            { segmentId: 'toString' },
          ],
        },
      ],
    };
    const { offers, map } = renumberOffers([odd]);
    expect(offers[0].itineraries[0].segments.map((x) => x.id)).toEqual(['1', '2', '3', '4']);
    expect(offers[0].travelerPricings[0].fareDetailsBySegment.map((f) => f.segmentId)).toEqual([
      '1',
      '2',
      '3',
      'toString',
    ]);
    expect(map.offers['1']).toEqual({ index: 0, id: '__proto__' });
    expect(Object.keys(map.byIndex[0].segments).sort()).toEqual(['__proto__', 'constructor', 'x']);
    expect(Object.getPrototypeOf(map.byIndex[0].segments)).toBe(Object.prototype);
    expect({}.x).toBeUndefined();
  });
});

// ── issues → problem / errors ───────────────────────────────────────────────────────────────────

describe('pointerToSdkPath', () => {
  it.each([
    ['/originDestinations/0/originLocationCode', 'slices[0].origin'],
    ['/originDestinations/1/destinationLocationCode', 'slices[1].destination'],
    ['/originDestinations/0/departureDateTimeRange/date', 'slices[0].date'],
    ['/data/travelers/1/documents/0/expiryDate', 'travelers[1].documents[0].expiry'],
    ['/data/travelers/0/name/firstName', 'travelers[0].firstName'],
    ['/data/travelers/0/dateOfBirth', 'travelers[0].dob'],
    ['/data/travelers/0/documents/0/documentType', 'travelers[0].documents[0].type'],
    ['/data/travelers/0/documents/0/issuanceCountry', 'travelers[0].documents[0].issuingCountry'],
    ['/data/travelers/0/id', 'travelers[0].id'],
    ['/data/travelers/0/loyaltyPrograms/0/id', 'travelers[0].loyalty[0].number'],
    ['/data/flightOffers/0/itineraries/0/segments/1/id', 'offers[0].itineraries[0].segments[1].id'],
    ['#/data/flightOffers/0/price/grandTotal', 'offers[0].price.grandTotal'],
    ['/searchCriteria/maxFlightOffers', 'searchCriteria.maxFlightOffers'],
    ['/a~1b/c~0d', 'a/b.c~d'],
  ])('%s → %s', (pointer, path) => {
    expect(pointerToSdkPath(pointer)).toBe(path);
  });

  // The SDK model flattens Amadeus contact data (§3.10, C‑25): the path must name the SDK field.
  it.each([
    // Traveler.phone / Traveler.email ← travelers[].contact.phones[0] / .emailAddress
    ['/data/travelers/0/contact/phones/0/countryCallingCode', 'travelers[0].phone.countryCode'],
    ['/data/travelers/2/contact/phones/0/number', 'travelers[2].phone.number'],
    ['/data/travelers/0/contact/phones/0/deviceType', 'travelers[0].phone.type'],
    ['/data/travelers/0/contact/phones/1/number', 'travelers[0].phone[1].number'],
    ['/data/travelers/0/contact/phones', 'travelers[0].phone'],
    ['/data/travelers/0/contact/emailAddress', 'travelers[0].email'],
    // What the traveler contact holds beyond phone / email keeps its container (FieldRule paths).
    ['/data/travelers/0/contact/address/cityName', 'travelers[0].contact.address.city'],
    ['/data/travelers/0/contact', 'travelers[0].contact'],
    // Contact ← contacts[purpose STANDARD]: the first entry is the SDK contact itself.
    ['/data/contacts/0/emailAddress', 'contact.email'],
    ['/data/contacts/0/phones/0/number', 'contact.phone.number'],
    ['/data/contacts/0/phones/0/countryCallingCode', 'contact.phone.countryCode'],
    ['/data/contacts/0/phones/2/number', 'contact.phone[2].number'],
    ['/data/contacts/0/address/lines/0', 'contact.address.line1'],
    ['/data/contacts/0/address/lines/1', 'contact.address.line2'],
    ['/data/contacts/0/address/lines', 'contact.address.lines'],
    ['/data/contacts/0/address/cityName', 'contact.address.city'],
    ['/data/contacts/0/address/stateName', 'contact.address.state'],
    ['/data/contacts/0/address/postalCode', 'contact.address.postalCode'],
    ['/data/contacts/0/address/countryCode', 'contact.address.countryCode'],
    ['/data/contacts/0/companyName', 'contact.company'],
    ['/data/contacts/0', 'contact'],
    ['/data/contacts', 'contact'],
    // Later entries (the invoice contact) stay distinguishable.
    ['/data/contacts/1/emailAddress', 'contact[1].email'],
    ['/data/contacts/1/address/lines/0', 'contact[1].address.line1'],
  ])('re-bases contact data: %s → %s', (pointer, path) => {
    expect(pointerToSdkPath(pointer)).toBe(path);
  });

  it.each([
    // `name` is only flattened for travelers; elsewhere it is a real member.
    ['/data/travelers/0/name/lastName', 'travelers[0].lastName'],
    ['/data/travelers/0/name/secondLastName', 'travelers[0].secondLastName'],
    ['/data/travelers/0/name', 'travelers[0]'],
    ['/data/contacts/0/addresseeName/firstName', 'contact.addresseeName.firstName'],
    ['/included/bags/1/name', 'included.bags[1].name'],
    // `id` is a number only for loyalty programmes.
    ['/data/travelers/0/loyaltyPrograms/1/programOwner', 'travelers[0].loyalty[1].airline'],
    ['/data/travelers/0/loyaltyPrograms/1/id', 'travelers[0].loyalty[1].number'],
    ['/data/formOfPayments/0/other/flightOfferIds/0', 'formOfPayments[0].other.flightOfferIds[0]'],
    ['/data/id', 'id'],
    ['/originDestinations/1/id', 'slices[1].id'],
    // Inside flightOffers the wire names are kept: the path indexes Offer.raw.
    ['/data/flightOffers/1/id', 'offers[1].id'],
    [
      '/data/flightOffers/0/travelerPricings/1/travelerType',
      'offers[0].travelerPricings[1].travelerType',
    ],
    [
      '/data/flightOffers/0/travelerPricings/0/fareDetailsBySegment/2/additionalServices/chargeableSeat/id',
      'offers[0].travelerPricings[0].fareDetailsBySegment[2].additionalServices.chargeableSeat.id',
    ],
    [
      '/data/flightOffers/0/itineraries/0/segments/0/departure/iataCode',
      'offers[0].itineraries[0].segments[0].departure.iataCode',
    ],
    ['/data/flightOffers/0/name', 'offers[0].name'],
    // Only the leading `data` is the wrapper.
    ['/data/travelers/0/data', 'travelers[0].data'],
    ['/meta/data', 'meta.data'],
  ])('renames only where the SDK model does: %s → %s', (pointer, path) => {
    expect(pointerToSdkPath(pointer)).toBe(path);
  });

  // §3.1: the search body members that have a SearchParams counterpart.
  it.each([
    ['/originDestinations/0/departureDateTimeRange/time', 'slices[0].timeWindow.from'],
    ['/originDestinations/0/departureDateTimeRange/timeWindow', 'slices[0].timeWindow'],
    ['/originDestinations/2/departureDateTimeRange/dateWindow', 'slices[2].flexDays'],
    ['/originDestinations/0/departureDateTimeRange', 'slices[0]'],
    ['/travelers/3/travelerType', 'travelers[3].type'],
    ['/travelers/3/associatedAdultId', 'travelers[3].associatedAdultId'],
    ['/currencyCode', 'currency'],
    ['/searchCriteria/flightFilters/cabinRestrictions/0/cabin', 'cabin'],
    ['/searchCriteria/flightFilters/cabinRestrictions', 'cabin'],
    ['/searchCriteria/flightFilters/connectionRestriction/maxNumberOfConnections', 'maxStops'],
    [
      '/searchCriteria/flightFilters/carrierRestrictions/includedCarrierCodes/1',
      'airlines.include[1]',
    ],
    ['/searchCriteria/flightFilters/carrierRestrictions/excludedCarrierCodes', 'airlines.exclude'],
    ['/searchCriteria/pricingOptions/refundableFare', 'refundableOnly'],
    ['/searchCriteria/pricingOptions/includedCheckedBagsOnly', 'baggageIncluded'],
    // No counterpart: kept as sent.
    [
      '/searchCriteria/flightFilters/connectionRestriction/airportChangeAllowed',
      'searchCriteria.flightFilters.connectionRestriction.airportChangeAllowed',
    ],
    [
      '/searchCriteria/flightFilters/cabinRestrictionsX',
      'searchCriteria.flightFilters.cabinRestrictionsX',
    ],
    ['/sources/0', 'sources[0]'],
    // currencyCode is only the search currency at the top level.
    ['/data/flightOffers/0/price/currency', 'offers[0].price.currency'],
    ['/included/bags/1/price/currencyCode', 'included.bags[1].price.currencyCode'],
  ])('re-bases the search body: %s → %s', (pointer, path) => {
    expect(pointerToSdkPath(pointer)).toBe(path);
  });

  it('gives undefined for empty, wrapper-only or non-string pointers', () => {
    expect(pointerToSdkPath('')).toBeUndefined();
    expect(pointerToSdkPath('/')).toBeUndefined();
    expect(pointerToSdkPath('/data')).toBeUndefined();
    expect(pointerToSdkPath(undefined)).toBeUndefined();
    expect(pointerToSdkPath(42)).toBeUndefined();
  });
});

describe('fromIssue', () => {
  it('converts the spec example (parameter + example) and maps query parameters to SearchParams', () => {
    expect(fromIssue(ISSUE_477)).toEqual({
      code: 477,
      status: 400,
      title: 'INVALID FORMAT',
      detail: 'invalid query parameter format',
      path: 'airport',
      pointer: undefined,
      parameter: 'airport',
      example: undefined,
    });
    expect(
      fromIssue({ ...ISSUE_477, source: { parameter: 'airport', example: 'CDG' } })
    ).toMatchObject({ path: 'airport', parameter: 'airport', example: 'CDG' });
    expect(
      fromIssue({ code: '477', source: { parameter: 'originLocationCode' } }, { httpStatus: 400 })
    ).toMatchObject({
      code: 477,
      status: 400,
      path: 'slices[0].origin',
      parameter: 'originLocationCode',
    });
    expect(fromIssue({ source: { parameter: 'adults' } }).path).toBe('passengers.adults');
    expect(fromIssue({ source: { parameter: 'returnDate' } }).path).toBe('slices[1].date');
  });

  it('prefers the pointer, keeps non-numeric codes and falls back to httpStatus', () => {
    const issue = fromIssue(
      {
        code: 'SOMETHING',
        title: 'T',
        source: { pointer: '/data/travelers/1/documents/0/expiryDate', parameter: 'ignored' },
      },
      { httpStatus: 422 }
    );
    expect(issue).toMatchObject({
      code: 'SOMETHING',
      status: 422,
      path: 'travelers[1].documents[0].expiry',
      pointer: '/data/travelers/1/documents/0/expiryDate',
      parameter: 'ignored',
    });
    expect(fromIssue({ status: '404', code: ' 1797 ' }).status).toBe(404);
    expect(fromIssue({ status: '404', code: ' 1797 ' }).code).toBe(1797);
  });

  it('never throws on junk', () => {
    expect(fromIssue(undefined)).toEqual({
      code: undefined,
      status: undefined,
      title: undefined,
      detail: undefined,
      path: undefined,
      pointer: undefined,
      parameter: undefined,
      example: undefined,
    });
    expect(fromIssue('nope', null).code).toBeUndefined();
    expect(fromIssue({ code: {}, source: 'x', title: 7 }).title).toBeUndefined();
  });
});

describe('fromIssueArray', () => {
  const issue = (code, extra = {}) => ({
    status: 400,
    code,
    title: `CODE ${code}`,
    detail: `detail ${code}`,
    ...extra,
  });

  it('uses a schema-valid Error_400 envelope', () => {
    expectValid(SEARCH_SPEC, 'Error_400', { errors: [ISSUE_477] });
  });

  it.each([425, 477, 572, 2668, 2781, 4926, 9880, 10661, 32171])(
    'maps 400 code %s to ValidationError with paths from pointer / parameter',
    (code) => {
      const errors = [
        issue(code, {
          source: { pointer: '/originDestinations/0/originLocationCode', example: 'DEL' },
        }),
        issue(code, { source: { parameter: 'adults' } }),
      ];
      const out = fromIssueArray(errors, { httpStatus: 400, requestId: 'req-1' });
      expect(out.ErrorClass).toBe(ValidationError);
      expect(out.empty).toBe(false);
      expect(out.problem).toEqual({
        type: 'about:blank',
        title: `CODE ${code}`,
        status: 400,
        detail: `detail ${code}`,
        code: 'VALIDATION_FAILED',
        errors,
        requestId: 'req-1',
      });
      const [message, options] = out.errorArgs;
      expect(message).toBe(`detail ${code}`);
      expect(options.issues).toEqual([
        {
          path: 'slices[0].origin',
          code: String(code),
          message: `detail ${code}`,
          params: {
            status: 400,
            example: 'DEL',
            pointer: '/originDestinations/0/originLocationCode',
          },
        },
        {
          path: 'passengers.adults',
          code: String(code),
          message: `detail ${code}`,
          params: { status: 400, parameter: 'adults' },
        },
      ]);
      const err = new out.ErrorClass(...out.errorArgs);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toBeInstanceOf(SdkError);
      expect(err.code).toBe('VALIDATION_FAILED');
      expect(err.requestId).toBe('req-1');
      expect(err.issues).toHaveLength(2);
      expect(err.issues[0].path).toBe('slices[0].origin');
      expect(err.details).toEqual({ problem: out.problem, status: 400 });
      expect(err.retryable).toBe(false);
    }
  );

  const API_ROWS = [
    [37200, 400, PriceChangedError, 'PRICE_CHANGED', {}, false],
    [34651, 400, OfferUnavailableError, 'SOLD_OUT', { reason: 'sold_out' }, false],
    [34107, 400, OfferUnavailableError, 'OFFER_WITHDRAWN', { reason: 'withdrawn' }, false],
    [38034, 400, ApiError, 'SERVICE_UNAVAILABLE', {}, false],
    [1304, 400, PaymentError, 'PAYMENT_DECLINED', { reason: 'declined' }, true],
    [34733, 400, PaymentError, 'PAYMENT_GATEWAY_ERROR', { reason: 'gateway' }, true],
    [9112, 400, BookingError, 'BOOKING_FAILED', { stage: 'ticketing' }, false],
    [36870, 400, BookingError, 'BOOKING_FAILED', { stage: 'create' }, false],
    [39397, 400, NotFoundError, 'NOT_FOUND', {}, false],
    [1797, 404, NotFoundError, 'NOT_FOUND', {}, false],
    [2552, 409, ConflictError, 'CONFLICT', {}, true],
    [141, 500, ApiError, 'INTERNAL_ERROR', {}, true],
  ];

  it.each(API_ROWS)(
    'maps code %s (HTTP %s) to %o with code %s',
    (code, httpStatus, Class, sdkCode, fields, retryable) => {
      const errors = [issue(code, { status: httpStatus })];
      const out = fromIssueArray(errors, { httpStatus, requestId: 'req-2' });
      expect(out.ErrorClass).toBe(Class);
      expect(out.empty).toBe(code === 39397);
      expect(out.problem).toMatchObject({
        type: 'about:blank',
        title: `CODE ${code}`,
        detail: `detail ${code}`,
        status: httpStatus,
        code: sdkCode,
        errors,
        requestId: 'req-2',
      });
      expect(out.issues[0].code).toBe(code);

      const [message, options] = out.errorArgs;
      expect(message).toBe(`detail ${code}`);
      expect(options).toMatchObject({
        code: sdkCode,
        status: httpStatus,
        problem: out.problem,
        issues: errors,
        requestId: 'req-2',
        ...fields,
      });
      const err = new Class(...out.errorArgs);
      expect(err).toBeInstanceOf(Class);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.code).toBe(sdkCode);
      expect(err.status).toBe(httpStatus);
      expect(err.retryable).toBe(retryable);
      expect(err.problem).toBe(out.problem);
      expect(err.issues).toEqual(errors);
      expect(err.requestId).toBe('req-2');
      expect(err.message).toBe(`detail ${code}`);
      for (const [k, v] of Object.entries(fields)) expect(err[k]).toBe(v);

      // The facade path (problem+json with the same canonical code) lands on the same error:
      // same class, code, status, class fields and — where the table overrides it — retryability.
      const viaProblem = errorFromProblem(out.problem, { requestId: 'req-2' });
      expect(viaProblem).toBeInstanceOf(Class);
      expect(viaProblem.constructor).toBe(err.constructor);
      expect(viaProblem.code).toBe(sdkCode);
      expect(viaProblem.status).toBe(httpStatus);
      expect(viaProblem.retryable).toBe(retryable);
      expect(viaProblem.message).toBe(err.message);
      expect(viaProblem.issues).toEqual(errors);
      for (const [k, v] of Object.entries(fields)) expect(viaProblem[k]).toBe(v);

      // Amadeus codes are int64 on paper and numeric strings in practice: both map alike.
      const asString = fromIssueArray([issue(String(code), { status: httpStatus })], {
        httpStatus,
        requestId: 'req-2',
      });
      expect(asString.ErrorClass).toBe(Class);
      expect(asString.problem.code).toBe(sdkCode);
      expect(asString.empty).toBe(out.empty);
      expect(asString.issues[0].code).toBe(code);
      expect(new asString.ErrorClass(...asString.errorArgs).retryable).toBe(retryable);
      // The issue itself stays verbatim on the problem, string code included.
      expect(asString.problem.errors[0].code).toBe(String(code));
    }
  );

  it('covers every code the C-5 table names, and nothing maps by accident', () => {
    const table = {
      425: ValidationError,
      477: ValidationError,
      572: ValidationError,
      2668: ValidationError,
      2781: ValidationError,
      4926: ValidationError,
      9880: ValidationError,
      10661: ValidationError,
      32171: ValidationError,
      37200: PriceChangedError,
      34651: OfferUnavailableError,
      34107: OfferUnavailableError,
      38034: ApiError,
      1304: PaymentError,
      34733: PaymentError,
      9112: BookingError,
      36870: BookingError,
      39397: NotFoundError,
      1797: NotFoundError,
      2552: ConflictError,
      141: ApiError,
    };
    expect(Object.keys(table)).toHaveLength(21);
    for (const [code, Class] of Object.entries(table)) {
      for (const wire of [Number(code), code, ` ${code} `]) {
        expect(fromIssueArray([{ code: wire }], { httpStatus: 400 }).ErrorClass).toBe(Class);
      }
      // The exact class, not merely a subclass of the expected one.
      const { ErrorClass, errorArgs } = fromIssueArray([{ code: Number(code) }], {
        httpStatus: 400,
      });
      expect(new ErrorClass(...errorArgs).constructor).toBe(Class);
    }
    // Neighbours and look-alikes of the mapped codes stay plain status-driven ApiErrors.
    for (const stranger of [
      0,
      1,
      140,
      142,
      476,
      478,
      4927,
      37201,
      39396,
      39398,
      '477.5',
      '4 77',
      'x477',
      -477,
      477.5,
      null,
      true,
      {},
      [477],
    ]) {
      const out = fromIssueArray([{ code: stranger }], { httpStatus: 400 });
      expect(out.ErrorClass).toBe(ApiError);
      expect(out.problem.code).toBe('BAD_REQUEST');
      expect(out.empty).toBe(false);
    }
    // Only 39397 is an empty result.
    for (const code of Object.keys(table)) {
      expect(fromIssueArray([{ code }]).empty).toBe(code === '39397');
    }
  });

  it('leaves retryability to the HTTP status unless the table says otherwise', () => {
    const retryableOf = (code, httpStatus) => {
      const { ErrorClass, errorArgs, problem } = fromIssueArray([issue(code)], { httpStatus });
      const direct = new ErrorClass(...errorArgs).retryable;
      // The facade path must agree, or the same failure would retry in one deployment only.
      expect(errorFromProblem(problem).retryable).toBe(direct);
      return direct;
    };
    // "One or more services are not available" is a 400: asking again cannot succeed.
    expect(retryableOf(38034, 400)).toBe(false);
    expect(retryableOf(38034, 503)).toBe(true);
    // 2552 SIMULTANEOUS UPDATE and 141 are retryable whatever the status.
    expect(retryableOf(2552, 409)).toBe(true);
    expect(retryableOf(2552, 400)).toBe(true);
    expect(retryableOf(141, 500)).toBe(true);
    expect(retryableOf(141, 400)).toBe(true);
    // Unknown codes: a 4xx is never retried, 5xx / 408 / 425 / 429 are.
    expect(retryableOf(45455, 400)).toBe(false);
    expect(retryableOf(45455, 404)).toBe(false);
    expect(retryableOf(45455, 409)).toBe(false);
    expect(retryableOf(45455, 500)).toBe(true);
    expect(retryableOf(45455, 503)).toBe(true);
    // Booking and offer failures are terminal.
    for (const code of [37200, 34651, 34107, 9112, 36870, 1797, 39397]) {
      expect(retryableOf(code, 400)).toBe(false);
    }
    // The override travels on the problem as an extension member, and only when there is one.
    expect(fromIssueArray([issue(2552)], { httpStatus: 409 }).problem.retryable).toBe(true);
    expect(fromIssueArray([issue(141)], { httpStatus: 500 }).problem.retryable).toBe(true);
    expect(fromIssueArray([issue(38034)], { httpStatus: 400 }).problem).not.toHaveProperty(
      'retryable'
    );
    expect(fromIssueArray([issue(45455)], { httpStatus: 500 }).problem).not.toHaveProperty(
      'retryable'
    );
  });

  it('re-bases every issue of a validation failure onto the SDK field it concerns', () => {
    const errors = [
      issue(32171, { source: { pointer: '/data/travelers/1/documents/0/expiryDate' } }),
      issue(477, { source: { pointer: '/data/travelers/0/contact/phones/0/number' } }),
      issue(477, { source: { pointer: '/data/contacts/0/address/cityName' } }),
      issue(2781, { source: { parameter: 'returnDate', example: '2026-11-09' } }),
      issue(4926, { source: {} }),
      issue('SOMETHING'),
    ];
    const out = fromIssueArray({ errors }, { httpStatus: 400 });
    expect(out.ErrorClass).toBe(ValidationError);
    const error = new out.ErrorClass(...out.errorArgs);
    expect(error.issues.map((i) => [i.path, i.code])).toEqual([
      ['travelers[1].documents[0].expiry', '32171'],
      ['travelers[0].phone.number', '477'],
      ['contact.address.city', '477'],
      ['slices[1].date', '2781'],
      ['', '4926'],
      ['', 'SOMETHING'],
    ]);
    expect(error.issues[3].params).toEqual({
      status: 400,
      parameter: 'returnDate',
      example: '2026-11-09',
    });
    expect(error.issues[4].params).toEqual({ status: 400 });
    // The wire issues stay verbatim on the problem for the facade and for logs.
    expect(out.problem.errors).toEqual(errors);
    expect(out.problem.errors[0]).toBe(errors[0]);
  });

  it('reads status and requestId off a problem-shaped envelope when no option gives them', () => {
    const envelope = {
      type: 'about:blank',
      title: 'Conflict',
      status: 409,
      requestId: 'req-env',
      errors: [{ code: 2552, title: 'SIMULTANEOUS UPDATE' }],
    };
    const out = fromIssueArray(envelope);
    expect(out.ErrorClass).toBe(ConflictError);
    expect(out.problem).toEqual({
      type: 'about:blank',
      title: 'SIMULTANEOUS UPDATE',
      status: 409,
      code: 'CONFLICT',
      retryable: true,
      errors: envelope.errors,
      requestId: 'req-env',
    });
    expect(out.issues[0].status).toBe(409);
    const error = new out.ErrorClass(...out.errorArgs);
    expect(error).toMatchObject({ status: 409, requestId: 'req-env', retryable: true });
    // Options win over the envelope; an issue's own status wins for that issue only.
    const overridden = fromIssueArray(
      { ...envelope, errors: [{ code: 2552, status: 400 }] },
      { httpStatus: 423, requestId: 'req-opt' }
    );
    expect(overridden.problem.status).toBe(423);
    expect(overridden.problem.requestId).toBe('req-opt');
    expect(overridden.issues[0].status).toBe(400);
  });

  it('never reports a negative or fractional status', () => {
    expect(fromIssueArray([{ code: 1 }], { httpStatus: -1 }).problem.status).toBe(0);
    expect(fromIssueArray([{ code: 1 }], { httpStatus: 'abc' }).problem.status).toBe(0);
    expect(fromIssueArray([{ code: 1 }], { httpStatus: '404' }).problem.status).toBe(404);
    expect(fromIssueArray([{ code: 1, status: 404.9 }]).problem.status).toBe(404);
    expect(fromIssueArray([{ code: 1 }], { httpStatus: -1 }).problem.code).toBe('API_ERROR');
  });

  it('takes the texts from the first issue that has any', () => {
    const out = fromIssueArray(
      [{ code: 477 }, { code: 9999, title: 'SECOND', detail: 'second detail' }],
      {
        httpStatus: 400,
      }
    );
    expect(out.ErrorClass).toBe(ValidationError);
    expect(out.problem.title).toBe('SECOND');
    expect(out.problem.detail).toBe('second detail');
    expect(out.errorArgs[0]).toBe('second detail');
  });

  it('accepts numeric codes given as strings', () => {
    expect(fromIssueArray([issue('37200')], { httpStatus: 400 }).ErrorClass).toBe(
      PriceChangedError
    );
    expect(fromIssueArray([issue(' 2552 ')], { httpStatus: 409 }).ErrorClass).toBe(ConflictError);
    expect(fromIssueArray([issue('477')], { httpStatus: 400 }).ErrorClass).toBe(ValidationError);
    expect(fromIssueArray([issue('39397')]).empty).toBe(true);
  });

  it('falls back to a status-driven ApiError for unknown codes', () => {
    const bad = fromIssueArray([issue(45455)], { httpStatus: 400 });
    expect(bad.ErrorClass).toBe(ApiError);
    expect(bad.problem.code).toBe('BAD_REQUEST');
    expect(new ApiError(...bad.errorArgs)).toMatchObject({
      status: 400,
      retryable: false,
      code: 'BAD_REQUEST',
    });

    const boom = fromIssueArray([issue(45455, { status: 500 })], { httpStatus: 500 });
    expect(boom.problem.code).toBe('INTERNAL_ERROR');
    expect(new ApiError(...boom.errorArgs)).toMatchObject({ status: 500, retryable: true });

    const nothing = fromIssueArray([{ code: 'WEIRD' }]);
    expect(nothing.ErrorClass).toBe(ApiError);
    expect(nothing.problem).toEqual({
      type: 'about:blank',
      title: 'Request failed',
      status: 0,
      code: 'API_ERROR',
      errors: [{ code: 'WEIRD' }],
    });
    expect(nothing.errorArgs).toEqual([
      'Request failed',
      {
        code: 'API_ERROR',
        status: undefined,
        problem: nothing.problem,
        issues: [{ code: 'WEIRD' }],
      },
    ]);
  });

  it('lets the first mapped issue decide and the first issue supply the texts', () => {
    const errors = [issue(45455), issue(37200), issue(477)];
    const out = fromIssueArray(errors, { httpStatus: 400 });
    expect(out.ErrorClass).toBe(PriceChangedError);
    expect(out.problem.title).toBe('CODE 45455');
    expect(out.errorArgs[0]).toBe('detail 45455');
    expect(out.issues.map((i) => i.code)).toEqual([45455, 37200, 477]);
  });

  it('reads the status from the issues when httpStatus is missing and tolerates other input shapes', () => {
    const only = fromIssueArray({ errors: [issue(1797, { status: 404 })] });
    expect(only.problem.status).toBe(404);
    expect(only.ErrorClass).toBe(NotFoundError);
    expect(only.problem).not.toHaveProperty('requestId');
    expect(only.errorArgs[1]).not.toHaveProperty('requestId');

    const single = fromIssueArray(issue(2552, { status: 409 }));
    expect(single.ErrorClass).toBe(ConflictError);
    expect(single.problem.errors).toHaveLength(1);

    for (const junk of [undefined, null, [], 'x', 7, [null, 'y']]) {
      const out = fromIssueArray(junk);
      expect(out.ErrorClass).toBe(ApiError);
      expect(out.problem.errors).toEqual([]);
      expect(out.problem.title).toBe('Request failed');
      expect(out.issues).toEqual([]);
      expect(() => new out.ErrorClass(...out.errorArgs)).not.toThrow();
    }
  });

  it('derives the title from the detail when the issue has no title, and omits a duplicate detail', () => {
    const out = fromIssueArray([{ code: 1797, detail: 'Order not found' }], { httpStatus: 404 });
    expect(out.problem.title).toBe('Order not found');
    expect(out.problem).not.toHaveProperty('detail');
    expect(out.errorArgs[0]).toBe('Order not found');
    const titled = fromIssueArray([{ code: 1797, title: 'NOT FOUND' }], { httpStatus: 404 });
    expect(titled.errorArgs[0]).toBe('NOT FOUND');
  });
});

describe('fromWarnings', () => {
  it('turns Issue-shaped warnings into readable strings', () => {
    expect(
      fromWarnings([
        { code: 10151, title: 'PRICE CHANGED', detail: 'fare recalculated' },
        { title: 'ONLY TITLE' },
        { detail: 'only detail' },
        { code: 12345 },
        { title: 'SAME', detail: 'SAME' },
        { title: '  ', detail: ' spaced ' },
        {},
        'plain string',
        '  ',
        null,
        7,
      ])
    ).toEqual([
      'PRICE CHANGED: fare recalculated',
      'ONLY TITLE',
      'only detail',
      '12345',
      'SAME',
      'spaced',
      'plain string',
    ]);
  });

  it('gives an empty list for non-arrays', () => {
    expect(fromWarnings(undefined)).toEqual([]);
    expect(fromWarnings(null)).toEqual([]);
    expect(fromWarnings({ title: 'x' })).toEqual([]);
    expect(fromWarnings('x')).toEqual([]);
  });
});

describe('readEither', () => {
  it('returns the first own key that is defined', () => {
    const order = { ticketingAggreement: { option: 'DELAY_TO_CANCEL' } };
    expect(readEither(order, 'ticketingAgreement', 'ticketingAggreement')).toEqual({
      option: 'DELAY_TO_CANCEL',
    });
    expect(readEither({ a: undefined, b: null, c: 0 }, 'a', 'b', 'c')).toBeNull();
    expect(readEither({ a: undefined, c: 0 }, 'a', 'b', 'c')).toBe(0);
    expect(
      readEither(
        { fareDetailsBySegment: [], fareDetailBySegment: [1] },
        'fareDetailsBySegment',
        'fareDetailBySegment'
      )
    ).toEqual([]);
  });

  it('gives undefined when nothing matches, for non-objects and for prototype members', () => {
    expect(readEither({ a: 1 }, 'b')).toBeUndefined();
    expect(readEither({ a: 1 })).toBeUndefined();
    expect(readEither(undefined, 'a')).toBeUndefined();
    expect(readEither(null, 'a')).toBeUndefined();
    expect(readEither([1], '0')).toBeUndefined();
    expect(readEither('str', 'length')).toBeUndefined();
    expect(readEither({}, 'constructor', 'toString')).toBeUndefined();
  });

  it('reads every misspelt example key of C-35 next to its schema spelling', () => {
    const cases = [
      [['ticketingAgreement', 'ticketingAggreement'], { option: 'CONFIRM' }],
      [['creationDate', 'creationDateTime'], '2026-11-02T06:45:00.000'],
      [['fareDetailsBySegment', 'fareDetailBySegment'], [{ segmentId: '1' }]],
      [['availabilityClasses', 'classAvailabilities'], [{ class: 'Y' }]],
      [['numberOfBookableSeats', 'availabilty'], 9],
    ];
    for (const [[schema, example], value] of cases) {
      expect(readEither({ [schema]: value }, schema, example)).toBe(value);
      expect(readEither({ [example]: value }, schema, example)).toBe(value);
      // The schema spelling wins when a payload carries both.
      expect(readEither({ [example]: 'example', [schema]: value }, schema, example)).toBe(value);
      expect(readEither({ other: value }, schema, example)).toBeUndefined();
    }
    // Falsy values are values: a zero seat count or an empty list must not fall through.
    expect(
      readEither(
        { numberOfBookableSeats: 0, availabilty: 9 },
        'numberOfBookableSeats',
        'availabilty'
      )
    ).toBe(0);
    expect(readEither({ a: '', b: 'x' }, 'a', 'b')).toBe('');
    expect(readEither({ a: false, b: true }, 'a', 'b')).toBe(false);
  });

  it('accepts the keys as one array and skips keys that are not strings', () => {
    const tp = { fareDetailBySegment: [1] };
    expect(readEither(tp, ['fareDetailsBySegment', 'fareDetailBySegment'])).toEqual([1]);
    expect(readEither(tp, ['fareDetailsBySegment'], 'fareDetailBySegment')).toEqual([1]);
    expect(readEither({ 1: 'one', undefined: 'u' }, 1, undefined, null, {})).toBeUndefined();
    expect(readEither(tp, [])).toBeUndefined();
  });

  it('never reads through the prototype chain', () => {
    const proto = { ticketingAgreement: 'inherited' };
    const order = Object.create(proto);
    order.ticketingAggreement = 'own';
    expect(readEither(order, 'ticketingAgreement', 'ticketingAggreement')).toBe('own');
    const bare = Object.create(null);
    bare.a = 1;
    expect(readEither(bare, 'a')).toBe(1);
    expect(readEither({ ['__proto__']: 1 }, '__proto__')).toBe(1);
  });
});
