/**
 * Amadeus Flight Offers Search ↔ SDK conversions (docs/BACKEND-MAPPING.md §6 `search.js`, §2.2,
 * §3.1–3.8, §4 C‑4/C‑6/C‑8/C‑9/C‑10/C‑11/C‑12/C‑13/C‑15/C‑16/C‑17/C‑18/C‑19): the request builders
 * for the POST body (`toSearchRequest`, with `searchRequestIssues` naming what it drops rather than
 * sends), the GET fast path (`toQuickSearchQuery`), flexible dates and nearby alternatives, and the
 * response converters that turn `FlightOffer`s into the domain model
 * (`SearchSession`, `Offer`, `Slice`, `Segment`, `PriceBreakdown`, `PaxPrice`, `BaggageAllowance`,
 * `Conditions`, `Amenity`, `DateGrid`), plus the fan‑out merge of per‑slice one‑way searches and the
 * segment‑signature matcher used by `search.refresh`. Everything is a pure function: no I/O, no state,
 * no timers, no clock, no DOM, no logging, no module or network access; inputs are never mutated and
 * the untouched `FlightOffer` is kept on `Offer.raw`. Facets, summary highlights and tags are left to
 * `modules/filters.js` (placeholders here); the only error ever thrown is `ValidationError`.
 */

import { ValidationError } from '../../errors/index.js';
import {
  sum as sumMoney,
  compare as compareMoney,
  subtract as subtractMoney,
} from '../../utils/money.js';
import { durationBetween, dayDiff } from '../../utils/datetime.js';
import {
  toMoney,
  toDateTime,
  parseIsoDuration,
  normalizeDate,
  PAX_TYPE,
  CABIN,
  AMENITY_TYPE,
  ADDITIONAL_SERVICE_TYPE,
  toWire,
  fromWire,
  resolveCarrier,
  resolveAircraft,
  resolvePlace,
  scopeId,
  readEither,
} from './common.js';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').DateStr} DateStr */
/** @typedef {import('../../types.js').DateTime} DateTime */
/** @typedef {import('../../types.js').CabinClass} CabinClass */
/** @typedef {import('../../types.js').PaxType} PaxType */
/** @typedef {import('../../types.js').SearchParams} SearchParams */
/** @typedef {import('../../types.js').SliceRequest} SliceRequest */
/** @typedef {import('../../types.js').PaxCounts} PaxCounts */
/** @typedef {import('../../types.js').SearchSession} SearchSession */
/** @typedef {import('../../types.js').Offer} Offer */
/** @typedef {import('../../types.js').SliceOffer} SliceOffer */
/** @typedef {import('../../types.js').Slice} Slice */
/** @typedef {import('../../types.js').Segment} Segment */
/** @typedef {import('../../types.js').Layover} Layover */
/** @typedef {import('../../types.js').Amenity} Amenity */
/** @typedef {import('../../types.js').PriceBreakdown} PriceBreakdown */
/** @typedef {import('../../types.js').PaxPrice} PaxPrice */
/** @typedef {import('../../types.js').BaggageAllowance} BaggageAllowance */
/** @typedef {import('../../types.js').BagRule} BagRule */
/** @typedef {import('../../types.js').Conditions} Conditions */
/** @typedef {import('../../types.js').FareRules} FareRules */
/** @typedef {import('../../types.js').DateGrid} DateGrid */
/** @typedef {import('../../types.js').Facets} Facets */
/** @typedef {import('../../types.js').Issue} Issue */
/** @typedef {import('../../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('./common.js').Dictionaries} Dictionaries */
/** @typedef {import('./common.js').PlacesLookup} PlacesLookup */
/** @typedef {import('./common.js').TzLookup} TzLookup */

/**
 * Amadeus `GetFlightOffersQuery` request body (`POST /v2/shopping/flight-offers`); the facade adds the
 * vendor media type and the `X-HTTP-Method-Override: GET` header (C‑5).
 * @typedef {Record<string, any>} GetFlightOffersQuery
 */

/**
 * Amadeus Flight Offers Search response envelope: `{ data: FlightOffer[], meta, dictionaries, warnings }`
 * (the facade may add `meta.sessionId` / `meta.expiresAt`, C‑4).
 * @typedef {{ data?: Record<string, any>[], meta?: Record<string, any>, dictionaries?: Dictionaries, warnings?: Issue[] }} SearchEnvelope
 */

/**
 * Config‑level inputs of the request builders (what `modules/search.js` reads from `ctx.config` and
 * `bootstrap.limits` and hands over).
 * @typedef {Object} SearchRequestOptions
 * @property {string[]} [sources] content sources (`GDS`, `LTC`, `PYTON`, `EAC`, `NDC`), default `['GDS']`
 * @property {number} [maxUpsellOffers] inline branded upsells per best offer, 0..6 (default 0)
 * @property {'per_slice'|'combined'} [resultMode] default when `params.resultMode` is absent
 * @property {{ maxFlightOffers?: number, nearbyRadiusKm?: number, maxLegs?: number, maxSeated?: number, maxTotal?: number }} [limits]
 *   bootstrap limits (C‑6); the caps only ever narrow the Amadeus ones (250 offers, 6 legs, 9 seated,
 *   18 travelers); `nearbyRadiusKm` is the market's default radius when the params name none (the
 *   Amadeus cap of 300 km always applies)
 * @property {string} [currency] default currency when `params.currency` is absent
 * @property {string[]} [corporateCodes] negotiated‑fare codes from bootstrap (`fareTypes` corporate)
 * @property {Record<string, string[]>} [alliances] alliance → carrier codes for the C‑15 expansion
 * @property {boolean} [oneFlightOfferPerDay] ask for at least one offer per day of a date window
 * @property {boolean} [crossBorderAllowed] allow nearby airports across a border (radius searches)
 * @property {number} [maxPrice] maximum price per traveler, a positive integer (server‑side
 *   pre‑filter): `searchCriteria.maxPrice` on the POST body, `maxPrice` on the GET path
 */

/**
 * Conversion context shared by the response converters: the session the ids are scoped to, the
 * response `dictionaries`, the optional `places` hydration source (C‑19; its `tz` values also attach the
 * UTC offsets, C‑1) or an explicit `tz` lookup, the facade expiry copied to every offer, and the search
 * params (requested cabin fallback, seated‑pax count for `seatsLeft`). `fromFlightOffer` adds `offerId`,
 * `travelerPricings` and `tp0` for the slice / segment converters.
 * @typedef {Object} ConvertContext
 * @property {string} [sessionId]
 * @property {Dictionaries} [dictionaries]
 * @property {PlacesLookup} [places]
 * @property {TzLookup} [tz]
 * @property {DateTime} [expiresAt]
 * @property {SearchParams} [params]
 * @property {CabinClass} [cabin]
 * @property {string} [offerId]
 * @property {number} [sliceIndex]
 * @property {number} [segmentIndex]
 * @property {Record<string, any>[]} [travelerPricings]
 * @property {Record<string, any>} [tp0]
 */

/**
 * Options of `fromSearchResponse` / `mergeOneWaySearches`: `ConvertContext` fields plus the facade TTL
 * inputs (`expiresAt` directly, or `now` + `ttlMs` when the envelope carries no expiry) and, for the
 * fan‑out merge, one session id per slice response.
 * @typedef {ConvertContext & { resultMode?: 'per_slice'|'combined', now?: number, ttlMs?: number, sessionIds?: string[] }} SessionOptions
 */

// ── constants ───────────────────────────────────────────────────────────────────────────────────

const DEFAULT_SOURCES = Object.freeze(['GDS']);
/** `FlightOfferSource` values of the search spec. */
const SOURCES = new Set(['GDS', 'LTC', 'PYTON', 'EAC', 'NDC']);
const MAX_SLICES = 6;
const MAX_SEATED = 9;
const MAX_TRAVELERS = 18;
const MAX_FLIGHT_OFFERS = 250;
const MAX_UPSELL_OFFERS = 6;
const MAX_CORPORATE_CODES = 6;
const MAX_CARRIER_CODES = 99;
const MAX_RADIUS_KM = 300;
const DEFAULT_NEARBY_RADIUS_KM = 100;
const MAX_FLEX_DAYS = 3;
const MAX_TIME_WINDOW_HOURS = 12;
const MINUTES_PER_DAY = 24 * 60;
const MAX_INCLUDED_CONNECTION_POINTS = 2;
const MAX_EXCLUDED_CONNECTION_POINTS = 3;
const MAX_GET_PAX = 9;
const DEFAULT_SESSION_TTL_MS = 20 * 60 * 1000;
/** Largest time value a `Date` can hold (±100 000 000 days around the epoch). */
const MAX_DATE_MS = 8.64e15;
const LB_TO_KG = 0.4536;
const SEATS_UNLIMITED = 9;
/** A flight never makes more technical stops than this; bounds a junk `numberOfStops`. */
const MAX_TECHNICAL_STOPS = 9;
/** Longest digit string still read as an amount by the exact decimal fallback. */
const MAX_DECIMAL_DIGITS = 60;
const IATA_RE = /^[A-Z]{3}$/;
const CARRIER_RE = /^[0-9A-Z]{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const CORPORATE_CODE_RE = /^[0-9A-Z]{6}$/;
const CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
/** A timestamp that ends in a UTC offset (`Z`, `+05:30`, `-0400`). */
const OFFSET_RE = /(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/;

/** `FareType` → Amadeus traveler type when the fare is a traveler category (C‑11). */
const FARE_TYPE_TRAVELER = Object.freeze({ student: 'STUDENT', youth: 'YOUNG', senior: 'SENIOR' });
/**
 * Fare types the request can express (C‑11). Anything else — `armed_forces`, `doctor`, a market value
 * Amadeus does not know — is dropped by the request builders and named by `searchRequestIssues` as a
 * `ValidationIssue{ code: 'fare_type_unsupported' }` for `search.validate` to reject.
 */
const SUPPORTED_FARE_TYPES = new Set(['regular', 'corporate', 'student', 'youth', 'senior']);
const REFUND_CATEGORIES = new Set(['REFUND', 'CANCELLATION']);
const CHANGE_CATEGORIES = new Set(['EXCHANGE', 'REISSUE', 'REBOOK', 'REVALIDATION']);

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** @param {unknown} v @returns {number|undefined} */
function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Non‑negative whole count out of a loosely typed value (`'2'`, `2.0`), `0` otherwise. */
function count(v) {
  const n = num(v);
  return n !== undefined && n > 0 ? Math.floor(n) : 0;
}

/** Integer clamped to `[min, max]`, `undefined` when not a number. */
function clampInt(v, min, max) {
  const n = num(v);
  if (n === undefined) return undefined;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Whole number ≥ 1 out of a loosely typed value (truncated), `undefined` for anything else. */
function positiveInt(v) {
  const n = num(v);
  return n !== undefined && n >= 1 ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(n)) : undefined;
}

/** Own‑property read that never hits the prototype (`'constructor'` as a caller‑supplied key). */
function own(table, key) {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/** Array of objects out of anything. @returns {Record<string, any>[]} */
function objects(v) {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

/** Distinct values, first occurrence wins. @template T @param {T[]} list @returns {T[]} */
function uniq(list) {
  return [...new Set(list)];
}

/** Upper‑cased trimmed code or `undefined`. */
function code(v) {
  const s = str(v)?.trim().toUpperCase();
  return s || undefined;
}

/** A session / scope id as text: a non‑empty string or a finite number, else `undefined`. */
function idText(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : undefined;
  return str(v);
}

/** Whether an optional value was really given (`null` and `''` read as absent, like `undefined`). */
function given(v) {
  return v !== undefined && v !== null && v !== '';
}

/** A duration that can never be negative (a wall‑clock difference across zones may be). */
function nonNegative(minutes) {
  return minutes > 0 ? minutes : 0;
}

/** `YYYY-MM-DD` of a date or date‑time string when it names a real calendar day, else `undefined`. */
function calendarDate(v) {
  const date = normalizeDate(/** @type {string} */ (v));
  if (!date) return undefined;
  const [year, month, day] = date.split('-').map(Number);
  const probe = new Date(Date.UTC(year, month - 1, day));
  const real =
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day;
  return real ? date : undefined;
}

/** ISO‑4217 shaped currency code (upper‑cased) or `undefined`; a malformed one is reported. */
function currencyCode(v, issues) {
  const value = code(v);
  if (value === undefined) return undefined;
  if (!CURRENCY_RE.test(value)) {
    issues.push(issue('currency', 'invalid_currency', 'currency must be a three-letter ISO code'));
    return undefined;
  }
  return value;
}

/** One decimal place. */
function round1(n) {
  return Math.round(n * 10) / 10;
}

/** Exact weight in kg from an Amadeus `{ weight, weightUnit }` (LB × 0.4536), unrounded. */
function exactKg(weight, unit) {
  const w = num(weight);
  if (w === undefined) return undefined;
  return code(unit) === 'LB' ? w * LB_TO_KG : w;
}

/** Weight in kg from an Amadeus `{ weight, weightUnit }` (LB → kg to one decimal, C‑16). */
function weightKg(weight, unit) {
  const kg = exactKg(weight, unit);
  return kg === undefined ? undefined : code(unit) === 'LB' ? round1(kg) : kg;
}

/** @returns {ValidationIssue} */
function issue(path, issueCode, message, params) {
  /** @type {ValidationIssue} */
  const out = { path, code: issueCode, message };
  if (params) out.params = params;
  return out;
}

/** Zero `Money` in `currency` (`{ amount: '0', currency: '' }` when the currency is unknown). */
function zero(currency) {
  return toMoney('0', currency) ?? { amount: '0', currency: '' };
}

/**
 * Plain decimal text (`'12'`, `'-0.50'`, `'.5'`) → exact `{ units, scale }` (value = units / 10^scale).
 * `undefined` for anything else, so no amount ever goes through a float (C‑2).
 * @param {unknown} text
 * @returns {{ units: bigint, scale: number }|undefined}
 */
function decimalOf(text) {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(typeof text === 'string' ? text.trim() : '');
  if (!m) return undefined;
  const digits = `${m[2]}${m[3] ?? ''}`;
  if (digits === '' || digits.length > MAX_DECIMAL_DIGITS) return undefined;
  const units = BigInt(digits);
  return { units: m[1] === '-' ? -units : units, scale: (m[3] ?? '').length };
}

/** `units` of a decimal at a wider `scale`. */
function unitsAt(decimal, scale) {
  return decimal.units * 10n ** BigInt(scale - decimal.scale);
}

/** Exact three‑way comparison of two `Money` amounts as decimals; `undefined` when either is none. */
function compareAmounts(a, b) {
  const x = decimalOf(a.amount);
  const y = decimalOf(b.amount);
  if (!x || !y) return undefined;
  const scale = Math.max(x.scale, y.scale);
  const left = unitsAt(x, scale);
  const right = unitsAt(y, scale);
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Exact signed sum of `Money` figures `utils/money` rejects for want of a currency: they must share
 * one currency text (usually `''`) and be plain decimals; the result keeps the widest scale of the
 * terms. `undefined` when the figures cannot be added (mixed currencies, verbatim text).
 * @param {[Money, 1|-1][]} terms
 * @returns {Money|undefined}
 */
function plainSum(terms) {
  if (terms.length === 0) return undefined;
  const currency = terms[0][0].currency;
  /** @type {{ units: bigint, scale: number }[]} */
  const decimals = [];
  for (const [money, sign] of terms) {
    const decimal = money.currency === currency ? decimalOf(money.amount) : undefined;
    if (!decimal) return undefined;
    decimals.push({ units: sign < 0 ? -decimal.units : decimal.units, scale: decimal.scale });
  }
  const scale = Math.max(...decimals.map((d) => d.scale));
  const total = decimals.reduce((acc, d) => acc + unitsAt(d, scale), 0n);
  const digits = String(total < 0n ? -total : total).padStart(scale + 1, '0');
  const text = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  return { amount: total < 0n ? `-${text}` : text, currency };
}

/**
 * Σ of Amadeus `{ amount }` entries (fees, taxes, discounts, additional services) in `currency`; a
 * `currencyCode` on an entry wins over the enclosing currency. Zero when nothing sums. Figures
 * `utils/money` rejects for want of a currency are still added exactly as decimals; only when they do
 * not add at all (mixed currencies, verbatim text) does the first readable amount stand in.
 * @param {unknown} entries
 * @param {string} currency
 * @returns {Money}
 */
function sumAmounts(entries, currency) {
  const monies = objects(entries)
    .map((entry) => toMoney(entry.amount, str(entry.currencyCode) ?? currency))
    .filter((m) => m !== undefined);
  if (monies.length === 0) return zero(currency);
  try {
    return sumMoney(monies, currency || undefined);
  } catch {
    return (
      plainSum(monies.map((m) => [m, 1])) ?? {
        amount: monies[0].amount,
        currency: monies[0].currency,
      }
    );
  }
}

/** `a − b − c`, exact with or without a known currency; `undefined` when the figures do not compute. */
function safeDifference(a, b, c) {
  try {
    return subtractMoney(subtractMoney(a, b), c);
  } catch {
    return plainSum([
      [a, 1],
      [b, -1],
      [c, -1],
    ]);
  }
}

/**
 * `a < b` by value, never through a float: `utils/money` first, the exact decimal comparison when it
 * rejects the operands for want of a currency. Amounts in different currencies, or that are no
 * decimals, do not compare: `false`.
 */
function lessThan(a, b) {
  try {
    return compareMoney(a, b) < 0;
  } catch {
    return a.currency === b.currency && compareAmounts(a, b) === -1;
  }
}

/** Minutes from `a` to `b` (offset‑aware when both carry one, else wall clock); `undefined` on bad input. */
function safeMinutesBetween(a, b) {
  try {
    return durationBetween(a, b);
  } catch {
    return undefined;
  }
}

/**
 * Minutes from instant `a` to instant `b`, only when BOTH timestamps carry a UTC offset (C‑1);
 * `undefined` otherwise. The wall clocks of two airports are never subtracted: without the zones the
 * difference is a guess (DEL 13:15 → LHR 18:05 reads 290 min for a 620 min flight).
 */
function instantMinutesBetween(a, b) {
  return hasOffset(a) && hasOffset(b) ? safeMinutesBetween(a, b) : undefined;
}

/** Local calendar days from `a` to `b`; `0` on bad input. */
function safeDayDiff(a, b) {
  try {
    return dayDiff(a, b);
  } catch {
    return 0;
  }
}

/**
 * ISO expiry `now + ttlMs` (default 20 min) when the caller hands over its clock value — the fallback
 * for a facade that sends no `meta.expiresAt` (C‑4). `undefined` without a clock or out of `Date` range.
 */
function expiryFrom(now, ttlMs) {
  const at = num(now);
  if (at === undefined) return undefined;
  const ms = at + (num(ttlMs) ?? DEFAULT_SESSION_TTL_MS);
  return Math.abs(ms) <= MAX_DATE_MS ? new Date(ms).toISOString() : undefined;
}

/**
 * Earliest of a list of ISO timestamps, `undefined` when none: by instant when every value carries a
 * UTC offset (`…Z` and `…+05:30` forms mix correctly), else by text (same‑format wall‑clock values).
 * The first of equal values wins.
 */
function earliest(values) {
  const list = values.filter((v) => typeof v === 'string' && v !== '');
  if (list.length === 0) return undefined;
  const instants = list.map((v) => (hasOffset(v) ? Date.parse(v) : NaN));
  if (instants.every((ms) => Number.isFinite(ms))) {
    let best = 0;
    for (let i = 1; i < list.length; i++) if (instants[i] < instants[best]) best = i;
    return list[best];
  }
  return list.reduce((min, v) => (v < min ? v : min));
}

/** Placeholder `Facets` until `filters.computeFacets` runs. @returns {Facets} */
function emptyFacets() {
  return {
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
}

// ── request side (§2.2, §3.1) ───────────────────────────────────────────────────────────────────

/** The supported fare type a `fareTypes[]` entry names (any letter case), else `undefined` (C‑11). */
function supportedFareType(value) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SUPPORTED_FARE_TYPES.has(name) ? name : undefined;
}

/**
 * Lower‑cased `fareTypes` the request can express; armed_forces / doctor and every other value Amadeus
 * has no equivalent for are dropped (C‑11). @returns {string[]}
 */
function fareTypesOf(params) {
  if (!Array.isArray(params.fareTypes)) return [];
  return uniq(params.fareTypes.map(supportedFareType).filter((t) => t !== undefined));
}

/** `HH:mm[:ss]` → minutes of day (`'24:00'` → 1440), `undefined` when malformed. */
function parseClock(text) {
  const m = CLOCK_RE.exec(String(text ?? '').trim());
  if (!m) return undefined;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3] ?? '0');
  if (hh > 24 || mm > 59 || ss > 59 || (hh === 24 && (mm > 0 || ss > 0))) return undefined;
  return hh * 60 + mm + (ss >= 30 ? 1 : 0);
}

/** Minutes of day → `hh:mm:ss`. */
function clock(minutes) {
  const m = Math.min(MINUTES_PER_DAY - 1, Math.max(0, Math.round(minutes)));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
}

/** Whether a `SliceRequest.timeWindow` names a bound at all (`null` / `''` bounds read as open). */
function hasTimeBounds(bounds) {
  return isObject(bounds) && (given(bounds.from) || given(bounds.to));
}

/**
 * `SliceRequest.timeWindow` (`{ from, to }`, local `HH:mm`) → the symmetric Amadeus window: `time` is
 * the centre of the range and `timeWindow` half its span in hours, rounded up (1..12 H) — Amadeus
 * reads `timeWindow` as ± around `time`, so anchoring `time` on `from` would search before the range
 * and miss its second half. An open bound means midnight (`{ from: '18:00' }` ⇒ 18:00–24:00 ⇒
 * `21:00:00` ± `3H`). Malformed clocks and empty ranges are reported as issues.
 * @returns {{ time: string, timeWindow: string }|undefined}
 */
function timeRange(bounds, path, issues) {
  if (!hasTimeBounds(bounds)) return undefined;
  const from = given(bounds.from) ? parseClock(bounds.from) : 0;
  const to = given(bounds.to) ? parseClock(bounds.to) : MINUTES_PER_DAY;
  if (from === undefined || to === undefined) {
    issues.push(issue(path, 'invalid_time', 'timeWindow bounds must be HH:mm local times'));
    return undefined;
  }
  if (to <= from) {
    issues.push(issue(path, 'invalid_range', 'timeWindow.to must be later than timeWindow.from'));
    return undefined;
  }
  const span = to - from;
  const hours = Math.min(MAX_TIME_WINDOW_HOURS, Math.max(1, Math.ceil(span / 120)));
  return { time: clock(from + span / 2), timeWindow: `${hours}H` };
}

/**
 * Nearby‑airport radius in km, or `undefined` when the search does not ask for nearby airports:
 * `includeNearby: true` (radius = `nearbyRadiusKm`, else `limits.nearbyRadiusKm`, else 100 km) or a
 * positive `nearbyRadiusKm` on its own; `includeNearby: false` always switches it off. Clamped to the
 * Amadeus limit of 300 km.
 */
function nearbyRadius(params, options) {
  if (params.includeNearby === false) return undefined;
  const given = num(params.nearbyRadiusKm);
  const explicit = given !== undefined && given > 0 ? given : undefined;
  if (params.includeNearby !== true && explicit === undefined) return undefined;
  const limits = isObject(options.limits) ? options.limits : {};
  const fallback = num(limits.nearbyRadiusKm);
  const radius = explicit ?? (fallback !== undefined && fallback > 0 ? fallback : undefined);
  return Math.min(MAX_RADIUS_KM, Math.max(1, radius ?? DEFAULT_NEARBY_RADIUS_KM));
}

/** Whether the search asks for nearby airports at all (C‑13 checks). */
function wantsNearby(params) {
  if (params.includeNearby === false) return false;
  const radius = num(params.nearbyRadiusKm);
  return params.includeNearby === true || (radius !== undefined && radius > 0);
}

/** Validated IATA code list (upper‑cased, deduped) with a size cap; issues on bad codes / overflow. */
function iataList(values, path, max, issues) {
  if (!Array.isArray(values)) return undefined;
  const codes = uniq(values.map(code).filter((c) => c !== undefined));
  const bad = codes.filter((c) => !IATA_RE.test(c));
  if (bad.length) issues.push(issue(path, 'invalid_iata', 'IATA codes are three letters', { bad }));
  if (codes.length > max) {
    issues.push(issue(path, 'too_many', `at most ${max} codes are supported`, { max }));
  }
  return codes.length ? codes : undefined;
}

/**
 * `slices[]` → `originDestinations[]` (§2.2, §3.1): ids `'1'..`, codes upper‑cased, the departure
 * range with `time` / `timeWindow` / `dateWindow` (`I{n}D`), nearby radii when asked for, connection
 * points from `via`. Radii exclude date / time windows on Amadeus (C‑13): with a radius the windows
 * are dropped from the request (§2.2; `searchRequestIssues` names them), though a malformed one is
 * still an issue. Slices must follow each other in time (the spec's chronological‑order rule).
 */
function buildOriginDestinations(params, options, issues) {
  const slices = Array.isArray(params.slices) ? params.slices : [];
  const limits = isObject(options.limits) ? options.limits : {};
  const maxLegs = clampInt(limits.maxLegs, 1, MAX_SLICES) ?? MAX_SLICES;
  if (slices.length === 0)
    issues.push(issue('slices', 'required', 'at least one slice is required'));
  if (slices.length > maxLegs) {
    issues.push(
      issue('slices', 'too_many', `at most ${maxLegs} slices are supported`, { max: maxLegs })
    );
  }
  const radius = nearbyRadius(params, options);
  const via = isObject(params.via) ? params.via : {};
  const included = iataList(via.include, 'via.include', MAX_INCLUDED_CONNECTION_POINTS, issues);
  const excluded = iataList(via.exclude, 'via.exclude', MAX_EXCLUDED_CONNECTION_POINTS, issues);

  /** @type {string|undefined} */
  let previousDate;
  return slices.map((slice, i) => {
    const path = `slices[${i}]`;
    const s = isObject(slice) ? slice : {};
    const origin = code(s.origin);
    const destination = code(s.destination);
    const date = calendarDate(s.date);
    if (date && previousDate && date < previousDate) {
      issues.push(
        issue(`${path}.date`, 'not_chronological', 'slices must be in chronological order', {
          date,
          previous: previousDate,
        })
      );
    }
    if (date) previousDate = date;
    if (!origin || !IATA_RE.test(origin)) {
      issues.push(
        issue(`${path}.origin`, 'invalid_iata', 'origin must be a three-letter IATA code')
      );
    }
    if (!destination || !IATA_RE.test(destination)) {
      issues.push(
        issue(`${path}.destination`, 'invalid_iata', 'destination must be a three-letter IATA code')
      );
    }
    if (!date) issues.push(issue(`${path}.date`, 'invalid_date', 'date must be YYYY-MM-DD'));

    /** @type {Record<string, any>} */
    const range = { date };
    const flexDays = count(s.flexDays);
    if (flexDays > MAX_FLEX_DAYS) {
      issues.push(issue(`${path}.flexDays`, 'max', `flexDays cannot exceed ${MAX_FLEX_DAYS}`));
    }
    const timeWindow = timeRange(s.timeWindow, `${path}.timeWindow`, issues);
    // A radius and a date / time window are mutually exclusive: the radius wins, the windows go.
    if (radius === undefined) {
      if (flexDays > 0) range.dateWindow = `I${Math.min(MAX_FLEX_DAYS, flexDays)}D`;
      if (timeWindow) Object.assign(range, timeWindow);
    }

    /** @type {Record<string, any>} */
    const od = {
      id: String(i + 1),
      originLocationCode: origin ?? '',
      destinationLocationCode: destination ?? '',
      departureDateTimeRange: range,
    };
    if (radius !== undefined) {
      od.originRadius = radius;
      od.destinationRadius = radius;
    }
    if (included) od.includedConnectionPoints = included;
    if (excluded) od.excludedConnectionPoints = excluded;
    return od;
  });
}

/**
 * `PaxCounts` → `travelers[]` (§2.2, §3.1, C‑6): ids `'1'..'N'` in the order adults (typed STUDENT /
 * YOUNG / SENIOR when `fareTypes` says so), children, held infants (each tied to the n‑th adult through
 * `associatedAdultId`), seated infants, youth, seniors. `fareOptions: ['STANDARD']` is sent for regular
 * fares (the default). More lap infants than adults, more than 9 seated travelers, more than 18
 * travelers in total (or the narrower `limits.maxSeated` / `limits.maxTotal`) and no traveler at all
 * are issues. `childAges` has no Amadeus field (fixed age bands) and is dropped.
 */
function buildTravelers(passengers, fareTypes, limits, issues) {
  const p = isObject(passengers) ? passengers : {};
  const adultFare = fareTypes.find((t) => own(FARE_TYPE_TRAVELER, t) !== undefined);
  const adultType = adultFare ? own(FARE_TYPE_TRAVELER, adultFare) : 'ADULT';
  const standard = fareTypes.length === 0 || fareTypes.includes('regular');
  const counts = {
    adults: count(p.adults),
    children: count(p.children),
    infants: count(p.infants),
    infantsSeated: count(p.infantsSeated),
    youth: count(p.youth),
    seniors: count(p.seniors),
  };
  const seated =
    counts.adults + counts.children + counts.infantsSeated + counts.youth + counts.seniors;
  const total = seated + counts.infants;
  const maxSeated = clampInt(limits.maxSeated, 1, MAX_SEATED) ?? MAX_SEATED;
  const maxTotal = clampInt(limits.maxTotal, 1, MAX_TRAVELERS) ?? MAX_TRAVELERS;
  let valid = true;
  if (total === 0) {
    issues.push(issue('passengers', 'required', 'at least one traveler is required'));
    valid = false;
  }
  if (seated > maxSeated) {
    issues.push(
      issue('passengers', 'max_seated', `at most ${maxSeated} seated travelers are supported`, {
        max: maxSeated,
        seated,
      })
    );
    valid = false;
  }
  if (total > maxTotal) {
    issues.push(
      issue('passengers', 'max_total', `at most ${maxTotal} travelers are supported`, {
        max: maxTotal,
        total,
      })
    );
    valid = false;
  }
  if (counts.infants > counts.adults) {
    issues.push(
      issue('passengers.infants', 'infants_exceed_adults', 'each lap infant needs one adult', {
        infants: counts.infants,
        adults: counts.adults,
      })
    );
    valid = false;
  }
  // Nothing is built from counts that were rejected (they may be absurdly large).
  if (!valid) return [];

  /** @type {Record<string, any>[]} */
  const travelers = [];
  const push = (travelerType, n, associate) => {
    for (let i = 0; i < n; i++) {
      /** @type {Record<string, any>} */
      const t = { id: String(travelers.length + 1), travelerType };
      // Adults are built first, so the n‑th adult's id is simply `n` (1‑based).
      if (associate) t.associatedAdultId = String(i + 1);
      if (standard) t.fareOptions = ['STANDARD'];
      travelers.push(t);
    }
  };
  push(adultType, counts.adults);
  push('CHILD', counts.children);
  push('HELD_INFANT', counts.infants, true);
  push('SEATED_INFANT', counts.infantsSeated);
  push('YOUNG', counts.youth);
  push('SENIOR', counts.seniors);
  return travelers;
}

/** Carrier code list (upper‑cased, deduped) with the alliance expansion folded in (C‑15). */
function carrierList(values, allianceCodes, path, issues) {
  const raw = [...(Array.isArray(values) ? values : []), ...allianceCodes];
  const codes = uniq(raw.map(code).filter((c) => c !== undefined));
  const bad = codes.filter((c) => !CARRIER_RE.test(c));
  if (bad.length) {
    issues.push(issue(path, 'invalid_carrier', 'carrier codes are two alphanumerics', { bad }));
  }
  if (codes.length > MAX_CARRIER_CODES) {
    issues.push(
      issue(path, 'too_many', `at most ${MAX_CARRIER_CODES} carrier codes are supported`, {
        max: MAX_CARRIER_CODES,
      })
    );
  }
  return codes.length ? codes : undefined;
}

/** Carrier codes of one alliance in the `options.alliances` table (name in any letter case). */
function allianceEntry(table, name) {
  const key = typeof name === 'string' ? name.trim() : '';
  if (key === '') return undefined;
  const entry = own(table, key) ?? own(table, key.toLowerCase()) ?? own(table, key.toUpperCase());
  return Array.isArray(entry) ? entry : undefined;
}

/** Carrier codes of the requested alliances through the optional `options.alliances` lookup. */
function allianceCarriers(params, options) {
  if (!Array.isArray(params.alliances) || !isObject(options.alliances)) return [];
  return params.alliances.flatMap((name) => allianceEntry(options.alliances, name) ?? []);
}

/**
 * Wire `TravelClass` of `params.cabin` (any letter case, spaces or hyphens for the underscore). No
 * cabin is fine (C‑10: no restriction is sent); a value that is none of the four cabins is reported
 * instead of being sent to fail as a 400.
 */
function cabinWire(value, issues) {
  if (!given(value)) return undefined;
  const text = typeof value === 'string' ? value.trim().replace(/[\s-]+/g, '_') : '';
  const wire = toWire(CABIN, text);
  if (wire !== undefined && own(CABIN.fromWire, wire) !== undefined) return wire;
  issues.push(
    issue('cabin', 'invalid_cabin', 'cabin must be economy, premium_economy, business or first', {
      value,
    })
  );
  return undefined;
}

/**
 * `searchCriteria` (§2.2): offer / upsell caps, the price cap, `addOneWayOffers` (C‑8), the
 * `additionalInformation` flags, `pricingOptions` (corporate fares, refundable, bags included) and
 * `flightFilters` (cabin with coverage, carriers, connections, cross‑border).
 */
function buildSearchCriteria(params, options, fareTypes, odIds, issues) {
  const limits = isObject(options.limits) ? options.limits : {};
  /** @type {Record<string, any>} */
  const criteria = {
    maxFlightOffers: clampInt(limits.maxFlightOffers, 1, MAX_FLIGHT_OFFERS) ?? MAX_FLIGHT_OFFERS,
    maxUpsellOffers: clampInt(options.maxUpsellOffers, 0, MAX_UPSELL_OFFERS) ?? 0,
  };
  const maxPrice = positiveInt(options.maxPrice);
  if (maxPrice !== undefined) criteria.maxPrice = maxPrice;
  const resultMode = params.resultMode ?? options.resultMode ?? 'per_slice';
  criteria.addOneWayOffers = resultMode !== 'combined';
  if (options.oneFlightOfferPerDay === true) criteria.oneFlightOfferPerDay = true;
  criteria.additionalInformation = {
    chargeableCheckedBags: true,
    brandedFares: true,
    fareRules: true,
  };

  /** @type {Record<string, any>} */
  const pricingOptions = {};
  if (fareTypes.includes('corporate')) {
    pricingOptions.fareType = ['CORPORATE'];
    const codes = uniq(
      [
        ...(Array.isArray(params.corporateCodes) ? params.corporateCodes : []),
        ...(Array.isArray(options.corporateCodes) ? options.corporateCodes : []),
      ]
        .map(code)
        .filter((c) => c !== undefined)
    );
    const bad = codes.filter((c) => !CORPORATE_CODE_RE.test(c));
    if (bad.length) {
      issues.push(
        issue('corporateCodes', 'invalid_corporate_code', 'corporate codes are six alphanumerics', {
          bad,
        })
      );
    }
    if (codes.length > MAX_CORPORATE_CODES) {
      issues.push(
        issue(
          'corporateCodes',
          'too_many',
          `at most ${MAX_CORPORATE_CODES} corporate codes are supported`,
          { max: MAX_CORPORATE_CODES }
        )
      );
    }
    if (codes.length) pricingOptions.corporateCodes = codes;
  }
  if (params.refundableOnly === true) pricingOptions.refundableFare = true;
  if (params.baggageIncluded === true) pricingOptions.includedCheckedBagsOnly = true;
  if (Object.keys(pricingOptions).length) criteria.pricingOptions = pricingOptions;

  /** @type {Record<string, any>} */
  const filters = {};
  const cabin = cabinWire(params.cabin, issues);
  if (cabin) {
    filters.cabinRestrictions = [
      {
        cabin,
        coverage: params.allowMixedCabin === true ? 'MOST_SEGMENTS' : 'ALL_SEGMENTS',
        originDestinationIds: odIds,
      },
    ];
  }
  const airlines = isObject(params.airlines) ? params.airlines : {};
  const includedCarrierCodes = carrierList(
    airlines.include,
    allianceCarriers(params, options),
    'airlines.include',
    issues
  );
  const excludedCarrierCodes = carrierList(airlines.exclude, [], 'airlines.exclude', issues);
  if (includedCarrierCodes || excludedCarrierCodes) {
    filters.carrierRestrictions = {};
    if (includedCarrierCodes)
      filters.carrierRestrictions.includedCarrierCodes = includedCarrierCodes;
    if (excludedCarrierCodes)
      filters.carrierRestrictions.excludedCarrierCodes = excludedCarrierCodes;
  }
  /** @type {Record<string, any>} */
  const connection = {};
  const maxStops = clampInt(params.maxStops, 0, 2);
  if (params.directOnly === true) connection.maxNumberOfConnections = 0;
  else if (maxStops !== undefined) connection.maxNumberOfConnections = maxStops;
  if (typeof params.allowSelfTransfer === 'boolean') {
    connection.airportChangeAllowed = params.allowSelfTransfer;
  }
  if (Object.keys(connection).length) filters.connectionRestriction = connection;
  if (options.crossBorderAllowed === true) filters.crossBorderAllowed = true;
  if (Object.keys(filters).length) criteria.flightFilters = filters;
  return criteria;
}

/**
 * `sources[]` (defaults to `['GDS']`), upper‑cased and deduped; a value outside the Amadeus
 * `FlightOfferSource` enum is reported.
 */
function sourceList(values, issues) {
  const list = Array.isArray(values) ? uniq(values.map(code).filter((c) => c !== undefined)) : [];
  const bad = list.filter((source) => !SOURCES.has(source));
  if (bad.length) {
    issues.push(
      issue('sources', 'invalid_source', 'sources are GDS, LTC, PYTON, EAC or NDC', { bad })
    );
  }
  return list.length ? list : [...DEFAULT_SOURCES];
}

/**
 * `SearchParams` → `GetFlightOffersQuery` body for `POST /v2/shopping/flight-offers` (§2.2, §3.1, C‑6,
 * C‑8, C‑10, C‑11, C‑12, C‑13, C‑15): `slices[]` → `originDestinations[]` (ids `'1'..`, `date`, the
 * symmetric `time` ± `timeWindow` that covers `timeWindow.from..to`, `dateWindow 'I{n}D'`, or nearby
 * radii), `passengers` → `travelers[]` (ids `'1'..'N'`, `associatedAdultId` for lap infants, STUDENT /
 * YOUNG / SENIOR traveler types for those fare types, `fareOptions ['STANDARD']`), `cabin` →
 * `cabinRestrictions` with coverage (`MOST_SEGMENTS` when mixed cabins are allowed, else
 * `ALL_SEGMENTS`) over every OD — omitted without a cabin, `airlines` (+ `alliances` expanded through
 * `options.alliances`) → `carrierRestrictions`, `directOnly` / `maxStops` / `allowSelfTransfer` →
 * `connectionRestriction`, `refundableOnly` / `baggageIncluded` / corporate → `pricingOptions`, `via` →
 * connection points, `currency` → `currencyCode`, `sources` (params, else config, else `['GDS']`),
 * `maxFlightOffers` from `limits` (≤ 250), `maxUpsellOffers` (0..6), `options.maxPrice` →
 * `searchCriteria.maxPrice` (per traveler, a positive integer), `additionalInformation` all on,
 * and `addOneWayOffers: true` unless the result mode is `'combined'` (`per_slice` is the default, C‑8).
 * `maxDurationMinutes`, `context` and `childAges` are not sent; the fare types Amadeus does not know
 * (armed_forces / doctor / unknown values) and, next to nearby airports, `flexDays` / `timeWindow`
 * (mutually exclusive with a radius, C‑13) are dropped — `searchRequestIssues` lists what was. The
 * input is not mutated.
 * @param {SearchParams} params
 * @param {SearchRequestOptions} [options]
 * @returns {GetFlightOffersQuery}
 * @throws {ValidationError} with `issues[]` for missing / malformed slices, dates that are no calendar
 *   day or run backwards (`'not_chronological'`), IATA, carrier, corporate or currency codes, an
 *   unknown cabin or content source, more than 6 slices, more than 9 seated or 18 travelers, more lap
 *   infants than adults, no traveler, `flexDays` > 3 and invalid time windows
 */
export function toSearchRequest(params, options = {}) {
  const p = isObject(params) ? params : {};
  const o = isObject(options) ? options : {};
  /** @type {ValidationIssue[]} */
  const issues = [];
  const fareTypes = fareTypesOf(p);
  const originDestinations = buildOriginDestinations(p, o, issues);
  const travelers = buildTravelers(
    p.passengers,
    fareTypes,
    isObject(o.limits) ? o.limits : {},
    issues
  );
  const searchCriteria = buildSearchCriteria(
    p,
    o,
    fareTypes,
    originDestinations.map((od) => od.id),
    issues
  );
  const sources = sourceList(p.sources ?? o.sources, issues);
  const currency = currencyCode(p.currency ?? o.currency, issues);
  if (issues.length) throw new ValidationError('Invalid search parameters', { issues });
  /** @type {GetFlightOffersQuery} */
  const body = {};
  if (currency) body.currencyCode = currency;
  body.originDestinations = originDestinations;
  body.travelers = travelers;
  body.sources = sources;
  body.searchCriteria = searchCriteria;
  return body;
}

/**
 * What `toSearchRequest` would drop from `params` instead of sending (§2.2) — the request stays valid,
 * but the search is not quite the one asked for, so `search.validate` rejects these for Amadeus‑backed
 * markets (C‑11, C‑13) and the module can tell the user otherwise:
 * - `fareTypes[i]` with no Amadeus equivalent (`armed_forces`, `doctor`, unknown values) →
 *   `{ code: 'fare_type_unsupported', params: { fareType } }`;
 * - `slices[i].flexDays` / `slices[i].timeWindow` next to nearby airports (a radius and a date / time
 *   window are mutually exclusive, the radius wins) → `{ code: 'incompatible' }`;
 * - `alliances[i]` the `options.alliances` expansion table does not know → `{ code: 'alliance_unknown',
 *   params: { alliance } }` (without a table the caller has expanded them already, C‑15).
 * Pure and never throws; an empty list means nothing is dropped. Malformed input is not its business:
 * that is what `toSearchRequest` throws for.
 * @param {SearchParams} params
 * @param {SearchRequestOptions} [options]
 * @returns {ValidationIssue[]}
 */
export function searchRequestIssues(params, options = {}) {
  const p = isObject(params) ? params : {};
  const o = isObject(options) ? options : {};
  /** @type {ValidationIssue[]} */
  const issues = [];
  (Array.isArray(p.fareTypes) ? p.fareTypes : []).forEach((fareType, i) => {
    if (supportedFareType(fareType) !== undefined) return;
    issues.push(
      issue(
        `fareTypes[${i}]`,
        'fare_type_unsupported',
        'this fare type has no equivalent on the flight provider and is ignored',
        { fareType }
      )
    );
  });
  if (nearbyRadius(p, o) !== undefined) {
    (Array.isArray(p.slices) ? p.slices : []).forEach((slice, i) => {
      if (!isObject(slice)) return;
      if (count(slice.flexDays) > 0) {
        issues.push(
          issue(
            `slices[${i}].flexDays`,
            'incompatible',
            'flexDays cannot be combined with nearby airports'
          )
        );
      }
      if (hasTimeBounds(slice.timeWindow)) {
        issues.push(
          issue(
            `slices[${i}].timeWindow`,
            'incompatible',
            'timeWindow cannot be combined with nearby airports'
          )
        );
      }
    });
  }
  if (isObject(o.alliances)) {
    (Array.isArray(p.alliances) ? p.alliances : []).forEach((alliance, i) => {
      if (allianceEntry(o.alliances, alliance) !== undefined) return;
      issues.push(
        issue(`alliances[${i}]`, 'alliance_unknown', 'this alliance has no carrier expansion', {
          alliance,
        })
      );
    });
  }
  return issues;
}

/**
 * `SearchParams` → query parameters of the GET fast path (`GET /v2/shopping/flight-offers`,
 * `search.createQuick`): one or two bounds between the same airports, adults / children / infants,
 * `travelClass`, included / excluded airline codes (comma‑separated), `nonStop`, `currencyCode`,
 * `maxPrice` (`options.maxPrice`) and `max` (`options.limits.maxFlightOffers`). The GET path has no
 * filters and always answers combined offers: anything it cannot express (multi‑city or open‑jaw trips,
 * seated infants / youth / seniors, date or time windows, nearby airports, connection points,
 * `maxStops` 1–2, refundable / bags‑only, non‑regular fare types, alliances without an expansion table,
 * more than 9 of a passenger type) is reported as an issue with code `'unsupported'` so the module
 * falls back to the POST path; malformed input (codes, dates, a return before the departure, an
 * unknown cabin, no adult, more lap infants than adults, more than 9 seated) gets its own issue codes.
 * @param {SearchParams} params
 * @param {SearchRequestOptions} [options]
 * @returns {Record<string, string|number|boolean>}
 * @throws {ValidationError} with every issue found
 */
export function toQuickSearchQuery(params, options = {}) {
  const p = isObject(params) ? params : {};
  const o = isObject(options) ? options : {};
  /** @type {ValidationIssue[]} */
  const issues = [];
  const unsupported = (path, what) =>
    issues.push(issue(path, 'unsupported', `${what} is not supported by the quick search path`));

  const slices = Array.isArray(p.slices) ? p.slices.filter(isObject) : [];
  const first = slices[0] ?? {};
  const origin = code(first.origin);
  const destination = code(first.destination);
  const departureDate = calendarDate(first.date);
  if (slices.length === 0 || !origin || !destination || !departureDate) {
    issues.push(issue('slices[0]', 'required', 'origin, destination and date are required'));
  }
  if (origin && !IATA_RE.test(origin)) {
    issues.push(
      issue('slices[0].origin', 'invalid_iata', 'origin must be a three-letter IATA code')
    );
  }
  if (destination && !IATA_RE.test(destination)) {
    issues.push(
      issue('slices[0].destination', 'invalid_iata', 'destination must be a three-letter IATA code')
    );
  }
  if (slices.length > 2) unsupported('slices', 'multi-city');
  const second = slices[1];
  const returnDate = second ? calendarDate(second.date) : undefined;
  if (second && (code(second.origin) !== destination || code(second.destination) !== origin)) {
    unsupported('slices[1]', 'an open-jaw return');
  }
  if (second && !returnDate) {
    issues.push(issue('slices[1].date', 'invalid_date', 'date must be YYYY-MM-DD'));
  }
  if (returnDate && departureDate && returnDate < departureDate) {
    issues.push(
      issue('slices[1].date', 'not_chronological', 'the return cannot precede the departure', {
        date: returnDate,
        previous: departureDate,
      })
    );
  }
  slices.forEach((s, i) => {
    if (count(s.flexDays) > 0) unsupported(`slices[${i}].flexDays`, 'flexDays');
    if (hasTimeBounds(s.timeWindow)) unsupported(`slices[${i}].timeWindow`, 'timeWindow');
  });
  if (wantsNearby(p)) unsupported('includeNearby', 'nearby airports');
  const via = isObject(p.via) ? p.via : {};
  if ([via.include, via.exclude].some((list) => Array.isArray(list) && list.length > 0)) {
    unsupported('via', 'connection points');
  }
  const maxStops = clampInt(p.maxStops, 0, 2);
  if (maxStops !== undefined && maxStops > 0 && p.directOnly !== true) {
    unsupported('maxStops', 'maxStops');
  }
  if (p.refundableOnly === true) unsupported('refundableOnly', 'refundableOnly');
  if (p.baggageIncluded === true) unsupported('baggageIncluded', 'baggageIncluded');
  const fareTypes = fareTypesOf(p);
  if (fareTypes.some((t) => t !== 'regular')) unsupported('fareTypes', 'special fare types');

  const pax = isObject(p.passengers) ? p.passengers : {};
  const adults = count(pax.adults);
  const children = count(pax.children);
  const infants = count(pax.infants);
  if (adults < 1) issues.push(issue('passengers.adults', 'min', 'at least one adult is required'));
  if (adults > MAX_GET_PAX || children > MAX_GET_PAX || infants > MAX_GET_PAX) {
    unsupported('passengers', 'more than 9 passengers of one type');
  }
  if (adults + children > MAX_SEATED) {
    issues.push(
      issue('passengers', 'max_seated', `at most ${MAX_SEATED} seated travelers are supported`, {
        max: MAX_SEATED,
        seated: adults + children,
      })
    );
  }
  if (infants > adults) {
    issues.push(
      issue('passengers.infants', 'infants_exceed_adults', 'each lap infant needs one adult', {
        infants,
        adults,
      })
    );
  }
  for (const key of ['infantsSeated', 'youth', 'seniors']) {
    if (count(pax[key]) > 0) unsupported(`passengers.${key}`, key);
  }

  const airlines = isObject(p.airlines) ? p.airlines : {};
  const included = carrierList(
    airlines.include,
    allianceCarriers(p, o),
    'airlines.include',
    issues
  );
  if (Array.isArray(p.alliances) && p.alliances.length && !isObject(o.alliances)) {
    unsupported('alliances', 'alliances without a carrier expansion');
  }
  const excluded = carrierList(airlines.exclude, [], 'airlines.exclude', issues);
  const travelClass = cabinWire(p.cabin, issues);
  const currency = currencyCode(p.currency ?? o.currency, issues);
  if (issues.length) throw new ValidationError('Invalid quick search parameters', { issues });

  /** @type {Record<string, string|number|boolean>} */
  const query = { originLocationCode: origin, destinationLocationCode: destination, departureDate };
  if (returnDate) query.returnDate = returnDate;
  query.adults = adults;
  if (children) query.children = children;
  if (infants) query.infants = infants;
  if (travelClass) query.travelClass = travelClass;
  if (included) query.includedAirlineCodes = included.join(',');
  if (excluded) query.excludedAirlineCodes = excluded.join(',');
  if (p.directOnly === true || maxStops === 0) query.nonStop = true;
  if (currency) query.currencyCode = currency;
  const maxPrice = positiveInt(o.maxPrice);
  if (maxPrice !== undefined) query.maxPrice = maxPrice;
  const limits = isObject(o.limits) ? o.limits : {};
  const max = clampInt(limits.maxFlightOffers, 1, MAX_FLIGHT_OFFERS);
  if (max !== undefined) query.max = max;
  return query;
}

/**
 * Request body of `search.flexibleDates` (§2.2): the whole‑trip search with `dateWindow 'I{days}D'`
 * on every slice (`days` clamped to 1..3, the Amadeus limit; a wider grid needs another backend),
 * `oneFlightOfferPerDay: true` and combined offers only (`addOneWayOffers: false`), so `toDateGrid` can
 * place one price per date pair. Nearby airports cannot be combined with a date window (C‑13).
 * @param {SearchParams} params
 * @param {number} [days=3]
 * @param {SearchRequestOptions} [options]
 * @returns {GetFlightOffersQuery}
 * @throws {ValidationError} when the params ask for nearby airports, or as `toSearchRequest`
 */
export function toFlexibleDatesRequest(params, days = MAX_FLEX_DAYS, options = {}) {
  const p = isObject(params) ? params : {};
  const o = isObject(options) ? options : {};
  if (wantsNearby(p)) {
    throw new ValidationError('Flexible dates cannot be combined with nearby airports', {
      issues: [
        issue(
          'includeNearby',
          'incompatible',
          'a date window cannot be combined with nearby airports (C-13)'
        ),
      ],
    });
  }
  const flexDays = clampInt(days, 1, MAX_FLEX_DAYS) ?? MAX_FLEX_DAYS;
  const slices = (Array.isArray(p.slices) ? p.slices : []).map((s) =>
    isObject(s) ? { ...s, flexDays } : s
  );
  return toSearchRequest(
    { ...p, slices, resultMode: 'combined', includeNearby: false, nearbyRadiusKm: undefined },
    { ...o, oneFlightOfferPerDay: true }
  );
}

/**
 * The two bodies behind `search.nearbyAlternatives` (§2.2, C‑13): `[airportsBody, datesBody]`.
 * The first searches nearby airports (`originRadius` / `destinationRadius` = `nearbyRadiusKm`, else
 * `options.limits.nearbyRadiusKm`, else 100 km; `crossBorderAllowed`) with every date / time window
 * stripped; the second searches adjacent
 * dates (`dateWindow 'I3D'`, `oneFlightOfferPerDay`) without radii. Both ask for combined offers only.
 * Radius and date window are mutually exclusive on Amadeus, hence two calls.
 * @param {SearchParams} params
 * @param {SearchRequestOptions} [options]
 * @returns {[GetFlightOffersQuery, GetFlightOffersQuery]}
 * @throws {ValidationError}
 */
export function toNearbyRequests(params, options = {}) {
  const p = isObject(params) ? params : {};
  const o = isObject(options) ? options : {};
  const slices = Array.isArray(p.slices) ? p.slices : [];
  const base = { ...p, resultMode: 'combined' };
  const airports = toSearchRequest(
    {
      ...base,
      slices: slices.map((s) => {
        if (!isObject(s)) return s;
        const { flexDays: _flexDays, timeWindow: _timeWindow, ...rest } = s;
        return rest;
      }),
      includeNearby: true,
    },
    { ...o, crossBorderAllowed: true }
  );
  const dates = toSearchRequest(
    {
      ...base,
      slices: slices.map((s) => (isObject(s) ? { ...s, flexDays: MAX_FLEX_DAYS } : s)),
      includeNearby: false,
      nearbyRadiusKm: undefined,
    },
    { ...o, oneFlightOfferPerDay: true }
  );
  return [airports, dates];
}

// ── response side: leaf converters (§3.4–3.8) ───────────────────────────────────────────────────

/**
 * `fareDetailsBySegment[].amenities[]` (+ `mealServices[]`) → `Amenity[]` (§3.4): `type` through
 * `AMENITY_TYPE` (WIFI → wifi, SEAT → seat_pitch, BEVERAGE → meal, others lower‑cased), `value` /
 * `label` ← `description`, `paid` ← `isChargeable`, `code` kept; a SEAT entry's `amenitySeat` becomes
 * the value (`'42 inches, normal'`). The optional `mealServices[]` of the same fare detail become
 * `{ type: 'meal', value: label, label }` (informational: a meal is served, `paid` unknown). Non‑array
 * input gives `[]`.
 * @param {Record<string, any>[]|null|undefined} list
 * @param {{ label?: string }[]|null|undefined} [mealServices]
 * @returns {Amenity[]}
 */
export function fromAmenities(list, mealServices) {
  /** @type {Amenity[]} */
  const out = [];
  for (const a of objects(list)) {
    /** @type {Amenity} */
    const amenity = { type: fromWire(AMENITY_TYPE, a.amenityType) ?? 'other' };
    const description = str(a.description);
    if (description) {
      amenity.value = description;
      amenity.label = description;
    }
    if (isObject(a.amenitySeat)) {
      const parts = [];
      const legSpace = num(a.amenitySeat.legSpace);
      if (legSpace !== undefined && legSpace > 0) {
        parts.push(`${legSpace} ${String(a.amenitySeat.spaceUnit ?? '').toLowerCase()}`.trim());
      }
      const tilt = str(a.amenitySeat.tilt);
      if (tilt) parts.push(tilt.toLowerCase().replace(/_/g, ' '));
      if (parts.length) amenity.value = parts.join(', ');
    }
    if (typeof a.isChargeable === 'boolean') amenity.paid = a.isChargeable;
    const amenityCode = str(a.code);
    if (amenityCode) amenity.code = amenityCode;
    out.push(amenity);
  }
  for (const meal of objects(mealServices)) {
    const label = str(meal.label);
    if (label) out.push({ type: 'meal', value: label, label });
  }
  return out;
}

/** `BaggageAllowance` / chargeable bag → `BagRule`, `undefined` when it carries no allowance. */
function bagRule(allowance, included, price) {
  if (!isObject(allowance)) return undefined;
  const quantity = num(allowance.quantity);
  const kg = weightKg(allowance.weight, allowance.weightUnit);
  const hasAllowance = (quantity !== undefined && quantity > 0) || (kg !== undefined && kg > 0);
  if (included && !hasAllowance) return undefined;
  if (!included && !hasAllowance && !price) return undefined;
  /** @type {BagRule} */
  const rule = { included };
  if (quantity !== undefined) rule.quantity = quantity;
  if (kg !== undefined) rule.weightKg = kg;
  if (price) rule.price = { ...price };
  return rule;
}

/** `price.additionalServices[]` amounts by `AdditionalServiceType` (first‑extra‑bag prices, §3.7). */
function additionalServicePrices(price) {
  /** @type {Record<string, Money>} */
  const out = {};
  if (!isObject(price)) return out;
  for (const entry of objects(price.additionalServices)) {
    const type = code(entry.type);
    const money = toMoney(entry.amount, price);
    if (type && money && out[type] === undefined) out[type] = money;
  }
  return out;
}

/**
 * `travelerPricings[]` → `BaggageAllowance` (§3.7, C‑16): one item per passenger type × segment
 * (`bySegment: true`), `checked` from `includedCheckedBags` (piece or weight, LB → kg) plus the
 * chargeable first extra bag (`additionalServices.chargeableCheckedBags` priced from the offer‑level
 * `price.additionalServices[CHECKED_BAGS]`), `cabin` from `includedCabinBags` / `chargeableCabinBags`.
 * `options.offerId` scopes `segmentId` like `Segment.id`; without it the wire segment id is kept.
 * `dimensionsCm` is never known.
 * @param {Record<string, any>[]|null|undefined} tps
 * @param {{ offerId?: string, price?: Record<string, any> }} [options]
 * @returns {BaggageAllowance}
 */
export function fromBaggage(tps, options = {}) {
  const o = isObject(options) ? options : {};
  const prices = additionalServicePrices(o.price);
  const seen = new Set();
  /** @type {BaggageAllowance['items']} */
  const items = [];
  for (const tp of objects(tps)) {
    const paxType = /** @type {PaxType} */ (fromWire(PAX_TYPE, tp.travelerType) ?? 'ADT');
    if (seen.has(paxType)) continue;
    seen.add(paxType);
    for (const fd of objects(readEither(tp, 'fareDetailsBySegment', 'fareDetailBySegment'))) {
      const extra = isObject(fd.additionalServices) ? fd.additionalServices : {};
      const checked = [
        bagRule(fd.includedCheckedBags, true),
        bagRule(extra.chargeableCheckedBags, false, prices.CHECKED_BAGS),
      ].filter((r) => r !== undefined);
      const cabin = [
        bagRule(fd.includedCabinBags, true),
        bagRule(extra.chargeableCabinBags, false, prices.CABIN_BAGS),
      ].filter((r) => r !== undefined);
      /** @type {BaggageAllowance['items'][number]} */
      const item = { paxType, cabin, checked };
      if (fd.segmentId !== undefined && fd.segmentId !== null) {
        item.segmentId = o.offerId ? scopeId(o.offerId, fd.segmentId) : String(fd.segmentId);
      }
      items.push(item);
    }
  }
  return { bySegment: true, items };
}

/** Largest `maxPenaltyAmount` of a rule list as `Money`, `undefined` when none. */
function maxPenalty(rules, currency) {
  let best;
  for (const rule of rules) {
    const amount = toMoney(rule.maxPenaltyAmount, currency);
    if (!amount) continue;
    if (!best || lessThan(best, amount)) best = amount;
  }
  return best;
}

/** `maxPenaltyAmount` > 0, read as an exact decimal (an `'A'` suffix tolerated). */
function positiveAmount(v) {
  const decimal = decimalOf(toMoney(v)?.amount);
  return decimal !== undefined && decimal.units > 0n;
}

/**
 * `FlightOffer.fareRules` (+ `pricingOptions`) → `{ conditions, fareRules }` (§3.8): `refundable`
 * from the REFUND / CANCELLATION rules (`!notApplicable`; `'partial'` when chargeable with a penalty
 * amount), `changeable` from EXCHANGE / REISSUE / REBOOK / REVALIDATION, the largest penalty of each
 * group as `cancelPenalty` / `changePenalty` in `fareRules.currency`, `holdAllowed` ←
 * `!instantTicketingRequired` when that flag is given, `notes` from the rule descriptions and
 * circumstances. Without rules the `pricingOptions` flags decide (`refundableFare`, `noPenaltyFare` /
 * `noRestrictionFare`), else both are `false`. `fareRules.penalties[]` carries every priced rule
 * (`when` ← `circumstances`, default `'before_departure'`) and `raw[]` the description texts.
 * `options.currency` (the offer's price currency) stands in when `fareRules.currency` is absent, so a
 * penalty never comes out without a currency.
 * @param {Record<string, any>|null|undefined} fareRules
 * @param {Record<string, any>|null|undefined} [pricingOptions]
 * @param {{ instantTicketingRequired?: boolean, currency?: string }} [options]
 * @returns {{ conditions: Conditions, fareRules: FareRules }}
 */
export function fromFareRules(fareRules, pricingOptions, options = {}) {
  const fr = isObject(fareRules) ? fareRules : {};
  const po = isObject(pricingOptions) ? pricingOptions : {};
  const o = isObject(options) ? options : {};
  const currency = str(fr.currency) ?? str(o.currency) ?? '';
  const rules = objects(fr.rules);
  const category = (r) => code(r.category) ?? '';
  const applicable = (r) => r.notApplicable !== true;
  const refundRules = rules.filter((r) => REFUND_CATEGORIES.has(category(r)));
  const changeRules = rules.filter((r) => CHANGE_CATEGORIES.has(category(r)));

  /** @type {Conditions['refundable']} */
  let refundable;
  if (refundRules.length) {
    const open = refundRules.filter(applicable);
    if (!open.length) refundable = false;
    else if (open.some((r) => r.isChargeable === true && positiveAmount(r.maxPenaltyAmount))) {
      refundable = 'partial';
    } else refundable = true;
  } else refundable = po.refundableFare === true;
  const changeable = changeRules.length
    ? changeRules.some(applicable)
    : po.noPenaltyFare === true || po.noRestrictionFare === true;

  /** @type {Conditions} */
  const conditions = { refundable, changeable };
  const changePenalty = maxPenalty(changeRules.filter(applicable), currency);
  const cancelPenalty = maxPenalty(refundRules.filter(applicable), currency);
  if (changePenalty) conditions.changePenalty = changePenalty;
  if (cancelPenalty) conditions.cancelPenalty = cancelPenalty;
  if (typeof o.instantTicketingRequired === 'boolean') {
    conditions.holdAllowed = !o.instantTicketingRequired;
  }
  const notes = uniq(
    rules
      .flatMap((r) => [...objects(r.descriptions).map((d) => str(d.text)), str(r.circumstances)])
      .filter((t) => t !== undefined)
  );
  if (notes.length) conditions.notes = notes;

  /** @type {FareRules['penalties']} */
  const penalties = [];
  for (const r of rules) {
    if (!applicable(r)) continue;
    const amount = toMoney(r.maxPenaltyAmount, currency);
    if (!amount) continue;
    const cat = category(r);
    if (!REFUND_CATEGORIES.has(cat) && !CHANGE_CATEGORIES.has(cat)) continue;
    penalties.push({
      type: REFUND_CATEGORIES.has(cat) ? 'cancel' : 'change',
      when: str(r.circumstances) ?? 'before_departure',
      amount,
    });
  }
  /** @type {FareRules} */
  const out = { summary: { ...conditions }, penalties };
  const raw = rules.flatMap((r) =>
    objects(r.descriptions)
      .filter((d) => str(d.text))
      .map((d) => ({
        title: [category(r), str(d.descriptionType)].filter(Boolean).join(' · '),
        text: /** @type {string} */ (str(d.text)),
      }))
  );
  if (raw.length) out.raw = raw;
  return { conditions, fareRules: out };
}

/**
 * The wire `Tax` lines behind a price (§3.5): every traveler's `price.taxes[]` when each traveler
 * itemises them (the offer‑level list is often absent), else the price's own `taxes[]`, else none.
 * @returns {Record<string, any>[]}
 */
function taxLines(p, tps) {
  const itemised =
    tps.length > 0 && tps.every((tp) => isObject(tp.price) && objects(tp.price.taxes).length > 0);
  return itemised ? tps.flatMap((tp) => objects(tp.price.taxes)) : objects(p.taxes);
}

/** Itemised `{ code, label, amount }` lines (§3.5 `items[]`); taxes are aggregated by code. */
function priceItems(p, taxes, currency, servicesCharged) {
  /** @type {NonNullable<PriceBreakdown['items']>} */
  const items = [];
  const push = (itemCode, label, amount) => {
    if (amount) items.push({ code: itemCode, label, amount: { ...amount } });
  };
  /** @type {Map<string, Record<string, any>[]>} */
  const byCode = new Map();
  for (const tax of taxes) {
    const taxCode = str(tax.code) ?? 'TAX';
    if (!byCode.has(taxCode)) byCode.set(taxCode, []);
    byCode.get(taxCode).push(tax);
  }
  for (const [taxCode, entries] of byCode) {
    push(taxCode, `Tax ${taxCode}`, sumAmounts(entries, currency));
  }
  for (const fee of objects(p.fees)) {
    const type = code(fee.type);
    const label = type ? `${type.toLowerCase().replace(/_/g, ' ')} fee` : 'fee';
    push(type ?? 'FEE', label, toMoney(fee.amount, currency));
  }
  if (servicesCharged) {
    for (const service of objects(p.additionalServices)) {
      const type = code(service.type) ?? 'OTHER_SERVICES';
      const amount = toMoney(service.amount, currency);
      const flagged = amount !== undefined && amount.additionalCollection === true;
      const name = (fromWire(ADDITIONAL_SERVICE_TYPE, type) ?? type).replace(/_/g, ' ');
      push(type, `${name}${flagged ? ' (additional collection)' : ''}`, amount);
    }
  }
  for (const margin of objects(p.margins)) {
    const name = code(margin.name) ?? 'MARGIN';
    push(name, name.toLowerCase().replace(/_/g, ' '), toMoney(margin.amount, currency));
  }
  for (const discount of objects(p.discounts)) {
    const name = code(discount.name) ?? 'DISCOUNT';
    push(name, name.toLowerCase().replace(/_/g, ' '), toMoney(discount.amount, currency));
  }
  push('REFUNDABLE_TAXES', 'refundable taxes', toMoney(p.refundableTaxes, currency));
  return items;
}

/** `a` equals `b` by value (`'1.00'` equals `'1'`), exactly; `false` when they do not compare. */
function sameAmount(a, b) {
  try {
    return compareMoney(a, b) === 0;
  } catch {
    if (a.currency !== b.currency) return false;
    const order = compareAmounts(a, b);
    return order === undefined ? a.amount === b.amount : order === 0;
  }
}

/**
 * `billedPrice { currency, grandTotal }` (the amount in the billing currency, §3.5) → `Money`.
 * @param {Record<string, any>|null|undefined} billedPrice
 * @param {Record<string, any>|null|undefined} [price]  enclosing price (`billingCurrency` fallback)
 * @returns {Money|undefined}
 */
function billingOf(billedPrice, price) {
  if (!isObject(billedPrice)) return undefined;
  const currency =
    str(billedPrice.currency) ?? (isObject(price) ? str(price.billingCurrency) : undefined);
  return toMoney(billedPrice.grandTotal ?? billedPrice.total, currency);
}

/**
 * Amadeus `Extended_Price` / `Price` → `PriceBreakdown` (§3.5, C‑2): `total` ← `grandTotal ?? total`,
 * `base`, `fees` = Σ `fees[]`, `taxes` = Σ `travelerPricings[].price.taxes[]` when every traveler
 * itemises them (else the price's own `taxes[]`, else `total − base − fees` on the fare total),
 * `discounts` = Σ `discounts[]`, `perPax` ← the first ADULT traveler's `price.total` (else `total`),
 * `items[]` (those tax lines summed by code, fees, charged additional services, margins, discounts,
 * refundable taxes; `'A'` suffixes flagged in the label), `refundableTaxes` and `margins[]`.
 * `ancillaries` = Σ `additionalServices[]` only when those services are part of the amount due, i.e.
 * a `grandTotal` is given and is not the bare fare `total`: a search response quotes the first extra
 * bag there while `grandTotal` still equals `total`, and a price with a `total` alone never includes
 * them — those entries are a quote (surfaced on the chargeable `BagRule.price`, §3.7), not a charge,
 * and neither `ancillaries` nor their `items[]` lines are produced. Derived taxes are never negative.
 * Every amount gets the enclosing currency attached and every sum is exact decimal arithmetic, with
 * or without a known currency; nothing is ever held as a float. `billing` is added by the callers
 * that hold a `billedPrice` (`fromFlightOffer`, `fromTravelerPricings`).
 * @param {Record<string, any>|null|undefined} price
 * @param {Record<string, any>[]|null|undefined} [travelerPricings]
 * @returns {PriceBreakdown}
 */
export function fromPrice(price, travelerPricings = []) {
  const p = isObject(price) ? price : {};
  const tps = objects(travelerPricings);
  const tp0 = firstAdult(tps);
  const currency =
    str(p.currency) ??
    str(p.currencyCode) ??
    str(isObject(tp0?.price) ? tp0.price.currency : undefined) ??
    '';
  const grand = toMoney(p.grandTotal, currency);
  const fare = toMoney(p.total, currency);
  const total = grand ?? fare ?? zero(currency);
  const services = objects(p.additionalServices);
  // Charged only when a grand total says so: it is given and is not the bare fare total.
  const servicesCharged =
    services.length > 0 && grand !== undefined && (fare === undefined || !sameAmount(grand, fare));
  const ancillaries = servicesCharged ? sumAmounts(services, currency) : undefined;
  // The fare total (base + taxes + fees): `total`, else the grand total less the charged services.
  const fareTotal =
    fare ?? (ancillaries ? safeDifference(total, ancillaries, zero(currency)) : undefined) ?? total;
  const base = toMoney(p.base, currency) ?? zero(currency);
  const fees = sumAmounts(p.fees, currency);
  const lines = taxLines(p, tps);
  const derived = lines.length ? undefined : safeDifference(fareTotal, base, fees);
  const taxes = lines.length
    ? sumAmounts(lines, currency)
    : derived && !lessThan(derived, zero(derived.currency))
      ? derived
      : zero(currency);
  const perPax =
    (isObject(tp0?.price)
      ? toMoney(tp0.price.total, str(tp0.price.currency) ?? currency)
      : undefined) ?? total;

  /** @type {PriceBreakdown} */
  const breakdown = { total, base, taxes, fees, perPax: { ...perPax } };
  if (objects(p.discounts).length) breakdown.discounts = sumAmounts(p.discounts, currency);
  if (ancillaries) breakdown.ancillaries = ancillaries;
  const items = priceItems(p, lines, currency, servicesCharged);
  if (items.length) breakdown.items = items;
  const refundableTaxes = toMoney(p.refundableTaxes, currency);
  if (refundableTaxes) breakdown.refundableTaxes = refundableTaxes;
  const margins = objects(p.margins)
    .map((m) => ({
      type: (code(m.name) ?? 'margin').toLowerCase(),
      amount: toMoney(m.amount, currency),
    }))
    .filter((m) => m.amount !== undefined);
  if (margins.length) breakdown.margins = /** @type {PriceBreakdown['margins']} */ (margins);
  return breakdown;
}

/**
 * `travelerPricings[]` → `PaxPrice[]` (§3.6, C‑17): one entry per `travelerType` in order of first
 * appearance (ADULT → ADT …), `count` = group size, `unit` = the first member's `price` as a
 * `PriceBreakdown` (`perPax` = its total, `billing` from its `billedPrice`), `fareOption` of the first
 * member and every `travelerId` of the group (needed to rebuild `travelerPricings` for pricing /
 * orders; members of one type may still price differently, the per‑traveler figures stay on `raw`).
 * @param {Record<string, any>[]|null|undefined} tps
 * @returns {PaxPrice[]}
 */
export function fromTravelerPricings(tps) {
  /** @type {Map<string, Record<string, any>[]>} */
  const groups = new Map();
  for (const tp of objects(tps)) {
    const type = fromWire(PAX_TYPE, tp.travelerType) ?? 'ADT';
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(tp);
  }
  /** @type {PaxPrice[]} */
  const out = [];
  for (const [type, members] of groups) {
    const first = members[0];
    const unit = fromPrice(first.price);
    const billing = billingOf(first.billedPrice, first.price);
    if (billing) unit.billing = billing;
    /** @type {PaxPrice} */
    const pax = { type: /** @type {PaxType} */ (type), count: members.length, unit };
    const fareOption = str(first.fareOption);
    if (fareOption) pax.fareOption = fareOption;
    const ids = members
      .map((m) =>
        m.travelerId === undefined || m.travelerId === null ? undefined : String(m.travelerId)
      )
      .filter((id) => id !== undefined);
    if (ids.length) pax.travelerIds = ids;
    out.push(pax);
  }
  return out;
}

// ── response side: segments, slices, offers (§3.2–3.4) ──────────────────────────────────────────

/** First ADULT `travelerPricings[]` entry, else the first one (`tp0` in the mapping). */
function firstAdult(tps) {
  const list = objects(tps);
  return list.find((tp) => code(tp.travelerType) === 'ADULT') ?? list[0];
}

/** `fareDetailsBySegment` entry of `tp` for the wire segment id (both spellings, C‑35). */
function fdbsFor(tp, segmentId) {
  if (!isObject(tp) || segmentId === undefined || segmentId === null) return undefined;
  const wanted = String(segmentId);
  return objects(readEither(tp, 'fareDetailsBySegment', 'fareDetailBySegment')).find(
    (d) => String(d.segmentId) === wanted
  );
}

/**
 * IATA code → `Place` (C‑19, §2.1): the full `Place` when `places` knows the code, else the partial
 * one built from `dictionaries.locations` (`code`, `cityCode`, `countryCode`; `name` / `tz` unknown).
 * `type` defaults to `'city'` when the code is its own city code and `'airport'` otherwise, until
 * `places.getMany` hydrates the real one.
 * @param {unknown} iata
 * @param {Dictionaries|undefined} dict
 * @param {PlacesLookup|undefined} places
 * @returns {import('../../types.js').Place}
 */
function placeOf(iata, dict, places) {
  const place = resolvePlace(/** @type {string} */ (iata), dict, places) ?? { code: '' };
  if (place.code && place.type === undefined) {
    place.type = place.cityCode === place.code ? 'city' : 'airport';
  }
  return /** @type {import('../../types.js').Place} */ (place);
}

/** Whether an ISO timestamp carries a UTC offset (C‑1). */
function hasOffset(at) {
  return typeof at === 'string' && at.includes('T') && OFFSET_RE.test(at);
}

/** Operating airline: `operating.carrierCode` (+ `carrierName`), name‑only carriers allowed (C‑18). */
function operatingAirline(operating, marketingCarrier, dict) {
  const op = isObject(operating) ? operating : {};
  const opCode = str(op.carrierCode);
  const opName = str(op.carrierName);
  if (opCode) {
    const resolved = resolveCarrier(opCode, dict) ?? { code: opCode, name: opCode };
    return opName && resolved.name === opCode ? { code: opCode, name: opName } : resolved;
  }
  if (opName) return { code: '', name: opName };
  return { ...marketingCarrier };
}

/**
 * CO₂ of one wire segment in kg for the flown cabin (else the first entry), LB × 0.4536 (§3.2);
 * unrounded, so an offer total is the rounded sum rather than a sum of rounded parts.
 */
function segmentEmissions(seg, cabinWire) {
  const entries = objects(seg.co2Emissions);
  if (!entries.length) return undefined;
  const match = entries.find((e) => code(e.cabin) === cabinWire) ?? entries[0];
  return exactKg(match.weight, match.weightUnit);
}

/** `cabinByPaxType` when travelers of different types fly different cabins on this segment (C‑10). */
function cabinByPaxType(travelerPricings, segmentId) {
  /** @type {Record<string, string>} */
  const map = {};
  for (const tp of objects(travelerPricings)) {
    const cabin = fromWire(CABIN, fdbsFor(tp, segmentId)?.cabin);
    const type = fromWire(PAX_TYPE, tp.travelerType);
    if (cabin && type && map[type] === undefined) map[type] = cabin;
  }
  return new Set(Object.values(map)).size > 1 ? map : undefined;
}

/**
 * Amadeus `Segment` (+ the matching `fareDetailsBySegment` entry) → `Segment` (§3.4, C‑1, C‑10, C‑12):
 * id scoped under `ctx.offerId`, marketing / operating carriers and aircraft through the dictionaries,
 * places from `ctx.places` when it knows the code, else partial ones from `dictionaries.locations`
 * (C‑19), `departureAt` / `arrivalAt` with the airport offset attached when `ctx.tz` / `ctx.places`
 * know the zone — `localTimeOnly: true` as soon as either of the two stays an offset‑less wall‑clock
 * string —, duration from the ISO string, else the difference of the two timestamps when BOTH carry
 * a UTC offset, else `0` = unknown (two airports' wall clocks are never subtracted; never negative),
 * cabin / RBD / fare basis / brand from `fdbs` (cabin falls back to the requested one), terminals,
 * amenities, `technicalStops[]` from `stops[]` (never counted as connections; a stop's wait may come
 * from its two wall‑clock times, both being the stop airport's; stops that `numberOfStops` announces
 * without detail are kept with an unknown airport), `blacklistedInEU`, `emissionsKg`, included checked
 * bags, the post‑booking `status` / `flown` / `segmentType` and `cabinByPaxType` when travelers differ.
 * @param {Record<string, any>} seg
 * @param {Record<string, any>|null|undefined} fdbs
 * @param {ConvertContext} [ctx]
 * @returns {Segment}
 */
export function fromSegment(seg, fdbs, ctx = {}) {
  const s = isObject(seg) ? seg : {};
  const f = isObject(fdbs) ? fdbs : {};
  const c = isObject(ctx) ? ctx : {};
  const dict = c.dictionaries;
  const tz = c.tz ?? c.places;
  const departure = isObject(s.departure) ? s.departure : {};
  const arrival = isObject(s.arrival) ? s.arrival : {};
  const wireId =
    s.id === undefined || s.id === null ? String((num(c.segmentIndex) ?? 0) + 1) : String(s.id);
  const marketingCarrier = resolveCarrier(s.carrierCode, dict) ?? { code: '', name: '' };
  const dep = toDateTime(departure.at, str(departure.iataCode), tz);
  const arr = toDateTime(arrival.at, str(arrival.iataCode), tz);
  const departureAt = dep?.value ?? '';
  const arrivalAt = arr?.value ?? '';
  const localTimeOnly = (dep?.localTimeOnly ?? true) || (arr?.localTimeOnly ?? true);
  const cabinWire = code(f.cabin);

  /** @type {Segment} */
  const segment = {
    id: scopeId(c.offerId, wireId),
    marketingCarrier,
    operatingCarrier: operatingAirline(s.operating, marketingCarrier, dict),
    flightNumber: s.number === undefined || s.number === null ? '' : String(s.number),
    origin: placeOf(departure.iataCode, dict, c.places),
    destination: placeOf(arrival.iataCode, dict, c.places),
    departureAt,
    arrivalAt,
    // Never the wall‑clock difference of two airports: 0 says "unknown" (C‑1).
    durationMinutes: nonNegative(
      parseIsoDuration(s.duration) ?? instantMinutesBetween(departureAt, arrivalAt) ?? 0
    ),
    cabin: /** @type {CabinClass} */ (fromWire(CABIN, cabinWire) ?? c.cabin ?? 'economy'),
  };
  const aircraft = resolveAircraft(isObject(s.aircraft) ? s.aircraft.code : undefined, dict);
  if (aircraft) segment.aircraft = aircraft;
  const bookingClass = str(f.class);
  if (bookingClass) segment.bookingClass = bookingClass;
  const fareBasis = str(f.fareBasis);
  if (fareBasis) segment.fareBasis = fareBasis;
  const brandedFare = str(f.brandedFare);
  if (brandedFare) segment.brandedFare = brandedFare;
  const from = str(departure.terminal);
  const to = str(arrival.terminal);
  if (from || to) {
    segment.terminals = {};
    if (from) segment.terminals.from = from;
    if (to) segment.terminals.to = to;
  }
  const amenities = fromAmenities(f.amenities, f.mealServices);
  if (amenities.length) segment.amenities = amenities;
  if (localTimeOnly) segment.localTimeOnly = true;
  const stops = objects(s.stops);
  // `numberOfStops` may announce stops the payload does not detail: they are kept as unknown ones.
  const announced = Math.min(MAX_TECHNICAL_STOPS, count(s.numberOfStops));
  if (stops.length || announced) {
    segment.technicalStops = stops.map((stop) => {
      const stopArrival = toDateTime(stop.arrivalAt, str(stop.iataCode), tz)?.value ?? '';
      const stopDeparture = toDateTime(stop.departureAt, str(stop.iataCode), tz)?.value ?? '';
      return {
        airport: placeOf(stop.iataCode, dict, c.places),
        arrivalAt: stopArrival,
        departureAt: stopDeparture,
        durationMinutes: nonNegative(
          parseIsoDuration(stop.duration) ?? safeMinutesBetween(stopArrival, stopDeparture) ?? 0
        ),
      };
    });
    while (segment.technicalStops.length < announced) {
      segment.technicalStops.push({
        airport: placeOf(undefined, dict, c.places),
        arrivalAt: '',
        departureAt: '',
        durationMinutes: 0,
      });
    }
  }
  if (typeof s.blacklistedInEU === 'boolean') segment.blacklistedInEU = s.blacklistedInEU;
  const emissions = segmentEmissions(s, cabinWire);
  if (emissions !== undefined) segment.emissionsKg = round1(emissions);
  if (isObject(f.includedCheckedBags)) {
    const quantity = num(f.includedCheckedBags.quantity);
    const kg = weightKg(f.includedCheckedBags.weight, f.includedCheckedBags.weightUnit);
    if (quantity !== undefined || kg !== undefined) {
      segment.includedCheckedBags = {};
      if (quantity !== undefined) segment.includedCheckedBags.quantity = quantity;
      if (kg !== undefined) segment.includedCheckedBags.weightKg = kg;
    }
  }
  const status = str(s.bookingStatus);
  if (status) segment.status = /** @type {Segment['status']} */ (status.toLowerCase());
  if (typeof s.isFlown === 'boolean') segment.flown = s.isFlown;
  const segmentType = str(s.segmentType);
  if (segmentType) {
    segment.segmentType = /** @type {Segment['segmentType']} */ (segmentType.toLowerCase());
  }
  const byPax = cabinByPaxType(c.travelerPricings, wireId);
  if (byPax) segment.cabinByPaxType = byPax;
  return segment;
}

/**
 * Connections between consecutive segments (§3.3, C‑1): the wait runs from the arrival of one flight
 * to the departure of the next, computed from offset‑corrected instants when both timestamps carry an
 * offset, else from the wall clock with `localTimeOnly: true` on the layover (exact unless the two
 * airports sit in different zones, i.e. an airport change across a zone border). `airport` is where
 * the passenger lands, `airportChange` tells that the next flight leaves from another airport,
 * `overnight` compares local dates, `selfTransfer` is always `false` for Amadeus content.
 * @param {Segment[]} segments
 * @returns {Layover[]}
 */
function buildLayovers(segments) {
  /** @type {Layover[]} */
  const layovers = [];
  for (let k = 1; k < segments.length; k++) {
    const prev = segments[k - 1];
    const next = segments[k];
    /** @type {Layover} */
    const layover = {
      airport: { ...prev.destination },
      durationMinutes: nonNegative(safeMinutesBetween(prev.arrivalAt, next.departureAt) ?? 0),
      overnight: safeDayDiff(prev.arrivalAt, next.departureAt) >= 1,
      selfTransfer: false,
      airportChange: prev.destination.code !== next.origin.code,
    };
    if (!hasOffset(prev.arrivalAt) || !hasOffset(next.departureAt)) layover.localTimeOnly = true;
    layovers.push(layover);
  }
  return layovers;
}

/**
 * Σ segment durations + connection times of a slice — the fallback when the itinerary states no
 * duration (§3.3) — or `undefined` as soon as one part is not known for sure (C‑1): a segment without
 * a duration (`0` = unknown), a wait measured on the wall clock across an airport change (two
 * airports, possibly two zones) or at an unknown airport, or timestamps that give no wait at all
 * (unparseable, or the next flight leaving "before" the previous one lands). Guessed parts are never
 * added up. A wall‑clock wait at one and the same airport is read off a single clock and counts.
 * @param {Segment[]} segments
 * @returns {number|undefined}
 */
function summedMinutes(segments) {
  if (segments.length === 0) return undefined;
  let total = 0;
  for (let k = 0; k < segments.length; k++) {
    const flown = segments[k].durationMinutes;
    if (!(flown > 0)) return undefined;
    total += flown;
    if (k === 0) continue;
    const prev = segments[k - 1];
    const next = segments[k];
    const wait = safeMinutesBetween(prev.arrivalAt, next.departureAt);
    if (wait === undefined || wait < 0) return undefined;
    const instants = hasOffset(prev.arrivalAt) && hasOffset(next.departureAt);
    const sameAirport = prev.destination.code !== '' && prev.destination.code === next.origin.code;
    if (!instants && !sameAirport) return undefined;
    total += wait;
  }
  return total;
}

/**
 * One `itineraries[]` entry → `Slice` (§3.3, C‑12): id `${offerId}:${sliceIndex}`, segments through
 * `fromSegment` with the first ADULT's fare details, origin / destination / times from the first and
 * last segment, `stops` = connections (technical stops stay on the segments), `layovers[]`,
 * `fareBrand` ← `brandedFareLabel ?? brandedFare` of the first segment and `dayChange` by local dates.
 * `durationMinutes` comes from the ISO string; without one from segments + layovers when every part
 * is known (`summedMinutes`), else from the first departure and the last arrival when BOTH carry a UTC
 * offset, else it is `0` = unknown — a guess is never reported as a duration (C‑1).
 * @param {Record<string, any>} it
 * @param {ConvertContext} [ctx]
 * @returns {Slice}
 */
export function fromItinerary(it, ctx = {}) {
  const i = isObject(it) ? it : {};
  const c = isObject(ctx) ? ctx : {};
  const sliceIndex = num(c.sliceIndex) ?? 0;
  const tp0 = isObject(c.tp0) ? c.tp0 : firstAdult(c.travelerPricings);
  const wireSegments = objects(i.segments);
  const segments = wireSegments.map((seg, idx) =>
    fromSegment(seg, fdbsFor(tp0, seg.id), { ...c, tp0, segmentIndex: idx })
  );
  const first = segments[0];
  const last = segments[segments.length - 1];
  const layovers = buildLayovers(segments);
  const departureAt = first?.departureAt ?? '';
  const arrivalAt = last?.arrivalAt ?? '';
  /** @type {Slice} */
  const slice = {
    id: scopeId(c.offerId, sliceIndex),
    origin: first ? { ...first.origin } : placeOf(undefined, undefined, undefined),
    destination: last ? { ...last.destination } : placeOf(undefined, undefined, undefined),
    departureAt,
    arrivalAt,
    durationMinutes: nonNegative(
      parseIsoDuration(i.duration) ??
        summedMinutes(segments) ??
        instantMinutesBetween(departureAt, arrivalAt) ??
        0
    ),
    stops: Math.max(0, segments.length - 1),
    segments,
    layovers,
    dayChange: safeDayDiff(departureAt, arrivalAt),
  };
  const firstFdbs = fdbsFor(tp0, wireSegments[0]?.id);
  const fareBrand = str(firstFdbs?.brandedFareLabel) ?? str(firstFdbs?.brandedFare);
  if (fareBrand) slice.fareBrand = fareBrand;
  return slice;
}

/** Seated passengers requested (ADT + CHD + INS + YTH + SRC), `undefined` without params (C‑9). */
function seatedPax(params) {
  if (!isObject(params) || !isObject(params.passengers)) return undefined;
  const p = params.passengers;
  return (
    count(p.adults) + count(p.children) + count(p.infantsSeated) + count(p.youth) + count(p.seniors)
  );
}

/**
 * `FareFamily` of the offer itself from the branded‑fare fields of the first ADULT (§3.2, §3.9):
 * `code` = the distinct `brandedFare` codes joined by `'+'`, `name` ← the `brandedFareLabel` of each
 * of those brands (else its code), distinct ones joined by `' + '` — one label for one brand, and a
 * mixed fare names every brand it is made of, exactly as `upsell.js` names the family of the same
 * offer —, `features` = the union over segments of `amenities[]` (`{ code, label: description, included:
 * isChargeable ? 'fee' : true, detail: amenityType, type }`, keyed by the amenity code, else
 * `amenityType:description`; chargeable on any segment ⇒ `'fee'`), `brandedFareBySegment` keyed by
 * SDK segment id, `isCurrent: true`, a zero `priceDelta` and `tier: 0` (the rank among its siblings
 * is only known once the upsell answers). `undefined` when the offer carries no brand (non‑GDS
 * content).
 */
function offerFareFamily(tp0, offerId, currency) {
  const details = objects(readEither(tp0, 'fareDetailsBySegment', 'fareDetailBySegment'));
  const codes = uniq(details.map((d) => str(d.brandedFare)).filter((b) => b !== undefined));
  if (!codes.length) return undefined;
  /** Label of each brand: the first one a segment of that brand carries. @type {Map<string, string>} */
  const labels = new Map();
  /** @type {Map<string, import('../../types.js').FareFamily['features'][number]>} */
  const features = new Map();
  /** @type {Record<string, string>} */
  const bySegment = {};
  for (const d of details) {
    const brand = str(d.brandedFare);
    const label = str(d.brandedFareLabel);
    if (brand && label && !labels.has(brand)) labels.set(brand, label);
    if (brand && d.segmentId !== undefined && d.segmentId !== null) {
      bySegment[scopeId(offerId, d.segmentId)] = brand;
    }
    for (const a of objects(d.amenities)) {
      const amenityType = str(a.amenityType);
      const description = str(a.description);
      const key = str(a.code) ?? [amenityType, description].filter(Boolean).join(':');
      if (!key) continue;
      const included = a.isChargeable === true ? 'fee' : true;
      const known = features.get(key);
      if (known) {
        // Chargeable on any segment means the brand does not include it everywhere.
        if (included === 'fee') known.included = 'fee';
        continue;
      }
      /** @type {import('../../types.js').FareFamily['features'][number]} */
      const feature = { code: key, label: description ?? key, included };
      if (amenityType) {
        feature.detail = amenityType;
        feature.type = fromWire(AMENITY_TYPE, amenityType);
      }
      features.set(key, feature);
    }
  }
  return {
    code: codes.join('+'),
    name: uniq(codes.map((brand) => labels.get(brand) ?? brand)).join(' + '),
    tier: 0,
    offerId,
    priceDelta: zero(currency),
    features: [...features.values()],
    isCurrent: true,
    brandedFareBySegment: bySegment,
  };
}

/**
 * `tickets[]` of one `FlightOffer` (§3.2): a single group holding every segment under the validating
 * carrier, or — when the offer is `nonHomogeneous` (several records) and names several validating
 * airlines — one group per validating airline, each segment going to the airline that markets or
 * operates it (else staying with the previous segment's group). Empty groups are dropped.
 * @param {string} offerId
 * @param {Slice[]} slices
 * @param {string[]} validating
 * @param {import('../../types.js').Airline} owner
 * @param {boolean} multiple  `nonHomogeneous === true`
 * @param {Dictionaries|undefined} dict
 * @returns {import('../../types.js').TicketGroup[]}
 */
function ticketGroups(offerId, slices, validating, owner, multiple, dict) {
  const segments = slices.flatMap((s) => s.segments);
  const carriers = uniq(validating);
  if (!multiple || carriers.length < 2) {
    return [
      {
        id: scopeId(offerId, 't1'),
        segmentIds: segments.map((seg) => seg.id),
        carrier: { ...owner },
      },
    ];
  }
  /** @type {string[][]} */
  const buckets = carriers.map(() => []);
  let current = 0;
  for (const seg of segments) {
    const marketing = carriers.indexOf(seg.marketingCarrier.code);
    const operating = carriers.indexOf(seg.operatingCarrier.code);
    if (marketing >= 0) current = marketing;
    else if (operating >= 0) current = operating;
    buckets[current].push(seg.id);
  }
  return buckets
    .map((segmentIds, k) => ({
      segmentIds,
      carrier: resolveCarrier(carriers[k], dict) ?? { ...owner },
    }))
    .filter((group) => group.segmentIds.length > 0)
    .map((group, k) => ({ id: scopeId(offerId, `t${k + 1}`), ...group }));
}

/**
 * Amadeus `FlightOffer` → `Offer` (§3.2, C‑3, C‑7, C‑9, C‑17, C‑18); shared by the pricing, upsell and
 * order adapters. `id` = `scopeId(ctx.sessionId, fo.id)`, `owner` ← `validatingAirlineCodes[0]`
 * (else the first marketing carrier) through the dictionaries, `slices[]` via `fromItinerary`,
 * `price` / `passengers` / `baggage` / `conditions` via the leaf converters, `fareFamily` from the
 * branded‑fare fields, `tags: []` (`filters.tagOffers` tags later), `expiresAt` ← `ctx.expiresAt`
 * (the facade TTL, `''` when unknown; never `lastTicketingDate`, C‑7), `tickets[]` (one group, or one
 * per validating airline for a `nonHomogeneous` offer), `selfTransfer: false`, `bookableSeats` ←
 * `numberOfBookableSeats` (1..9, anything above reads as 9 = "9 or more", anything below 1 as
 * unknown) with `seatsLeft` only below 9 and at least the requested seated pax (C‑9),
 * `emissionsKg`, `source` / `sourceReference`, the ticketing flags, `lastTicketingDate` /
 * `ticketingDeadline`, `validatingAirlines`, `oneWayCombinable` ← `oneWay`, `pricingOptions`,
 * `billing` (only when `billedPrice` is in another currency than the price; the figure itself is
 * always on `price.billing`), `fareOptions`, and the untouched `FlightOffer` on `raw`.
 * @param {Record<string, any>} fo
 * @param {ConvertContext} [ctx]
 * @returns {Offer}
 */
export function fromFlightOffer(fo, ctx = {}) {
  const f = isObject(fo) ? fo : {};
  const c = isObject(ctx) ? ctx : {};
  const dict = c.dictionaries;
  const id = scopeId(c.sessionId, f.id === undefined || f.id === null ? '' : f.id);
  const travelerPricings = objects(f.travelerPricings);
  const tp0 = firstAdult(travelerPricings);
  const itineraries = objects(f.itineraries);
  const validating = Array.isArray(f.validatingAirlineCodes)
    ? f.validatingAirlineCodes.filter((v) => typeof v === 'string' && v !== '')
    : [];
  const firstSegment = objects(itineraries[0]?.segments)[0];
  const owner = resolveCarrier(validating[0] ?? firstSegment?.carrierCode, dict) ?? {
    code: '',
    name: '',
  };
  const params = isObject(c.params) ? c.params : undefined;
  const sliceCtx = {
    ...c,
    offerId: id,
    travelerPricings,
    tp0,
    cabin: c.cabin ?? /** @type {CabinClass|undefined} */ (params?.cabin),
  };
  const slices = itineraries.map((it, i) => fromItinerary(it, { ...sliceCtx, sliceIndex: i }));
  const price = fromPrice(f.price, travelerPricings);
  const billing = billingOf(f.billedPrice, f.price);
  if (billing) price.billing = billing;
  const { conditions } = fromFareRules(f.fareRules, f.pricingOptions, {
    instantTicketingRequired:
      typeof f.instantTicketingRequired === 'boolean' ? f.instantTicketingRequired : undefined,
    currency: price.total.currency,
  });

  /** @type {Offer} */
  const offer = {
    id,
    owner,
    slices,
    price,
    passengers: fromTravelerPricings(travelerPricings),
    baggage: fromBaggage(travelerPricings, { offerId: id, price: f.price }),
    conditions,
    tags: [],
    expiresAt: str(c.expiresAt) ?? '',
  };
  const fareFamily = offerFareFamily(tp0, id, price.total.currency);
  if (fareFamily) offer.fareFamily = fareFamily;
  offer.tickets = ticketGroups(id, slices, validating, owner, f.nonHomogeneous === true, dict);
  offer.selfTransfer = false;
  // 1..9 by contract, 9 meaning "9 or more": junk below 1 says nothing, anything above is 9.
  const seats = Math.min(SEATS_UNLIMITED, count(f.numberOfBookableSeats));
  if (seats >= 1) {
    offer.bookableSeats = seats;
    const seated = seatedPax(params);
    if (seats < SEATS_UNLIMITED && (seated === undefined || seats >= seated))
      offer.seatsLeft = seats;
  }
  const emissions = itineraries
    .flatMap((it) => objects(it.segments))
    .map((seg) => segmentEmissions(seg, code(fdbsFor(tp0, seg.id)?.cabin)))
    .filter((kg) => kg !== undefined);
  if (emissions.length) offer.emissionsKg = round1(emissions.reduce((acc, kg) => acc + kg, 0));
  const source = str(f.source);
  if (source) offer.source = source;
  const sourceReference = str(f.sourceReference);
  if (sourceReference) offer.sourceReference = sourceReference;
  if (typeof f.instantTicketingRequired === 'boolean') {
    offer.instantTicketingRequired = f.instantTicketingRequired;
  }
  if (typeof f.paymentCardRequired === 'boolean') offer.paymentCardRequired = f.paymentCardRequired;
  if (typeof f.nonHomogeneous === 'boolean') offer.multiplePnrs = f.nonHomogeneous;
  if (typeof f.isUpsellOffer === 'boolean') offer.isUpsell = f.isUpsellOffer;
  if (Array.isArray(f.upsellFlightOfferIds) && f.upsellFlightOfferIds.length) {
    offer.upsellOfferIds = f.upsellFlightOfferIds.map((u) => scopeId(c.sessionId, u));
  }
  const deadline = normalizeDate(f.lastTicketingDate) ?? normalizeDate(f.lastTicketingDateTime);
  if (deadline) {
    offer.lastTicketingDate = deadline;
    offer.ticketingDeadline = { date: deadline };
    const dateTime = str(f.lastTicketingDateTime);
    if (dateTime) offer.ticketingDeadline.dateTime = dateTime;
  }
  if (validating.length) offer.validatingAirlines = [...validating];
  if (typeof f.oneWay === 'boolean') offer.oneWayCombinable = f.oneWay;
  if (isObject(f.pricingOptions)) {
    const po = f.pricingOptions;
    /** @type {NonNullable<Offer['pricingOptions']>} */
    const pricingOptions = {};
    if (Array.isArray(po.fareType)) {
      pricingOptions.fareType = po.fareType
        .filter((t) => typeof t === 'string')
        .map((t) => /** @type {'published'|'negotiated'|'corporate'} */ (t.toLowerCase()));
    }
    if (Array.isArray(po.corporateCodes)) {
      pricingOptions.corporateCodes = po.corporateCodes.map(String);
    }
    for (const key of [
      'includedCheckedBagsOnly',
      'refundableFare',
      'noRestrictionFare',
      'noPenaltyFare',
    ]) {
      if (typeof po[key] === 'boolean') pricingOptions[key] = po[key];
    }
    offer.pricingOptions = pricingOptions;
  }
  if (billing && billing.currency !== price.total.currency) offer.billing = { ...billing };
  const fareOptions = uniq(
    travelerPricings.map((tp) => str(tp.fareOption)).filter((o) => o !== undefined)
  );
  if (fareOptions.length) offer.fareOptions = fareOptions;
  offer.raw = fo;
  return offer;
}

// ── response side: sessions (§2.2, C‑4, C‑8) ────────────────────────────────────────────────────

/** `TripType` of a slice list: one slice, an out‑and‑back pair, or anything else. */
function tripTypeOf(slices) {
  if (slices.length <= 1) return 'one_way';
  const roundTrip =
    slices.length === 2 &&
    slices[1].origin === slices[0].destination &&
    slices[1].destination === slices[0].origin;
  return roundTrip ? 'round_trip' : 'multi_city';
}

/** Minimal `SearchParams` read back from the response when the caller passes none. */
function inferParams(data, currency) {
  const list = objects(data);
  const fo = list.find((o) => o.oneWay !== true) ?? list[0] ?? {};
  const slices = objects(fo.itineraries).map((it) => {
    const segments = objects(it.segments);
    const first = segments[0] ?? {};
    const last = segments[segments.length - 1] ?? {};
    return {
      origin: code(isObject(first.departure) ? first.departure.iataCode : undefined) ?? '',
      destination: code(isObject(last.arrival) ? last.arrival.iataCode : undefined) ?? '',
      date: normalizeDate(isObject(first.departure) ? first.departure.at : undefined) ?? '',
    };
  });
  /** @type {PaxCounts} */
  const passengers = { adults: 0, children: 0, infants: 0 };
  const tps = objects(fo.travelerPricings);
  for (const tp of tps) {
    switch (code(tp.travelerType)) {
      case 'CHILD':
        passengers.children++;
        break;
      case 'HELD_INFANT':
        passengers.infants++;
        break;
      case 'SEATED_INFANT':
        passengers.infantsSeated = (passengers.infantsSeated ?? 0) + 1;
        break;
      case 'YOUNG':
        passengers.youth = (passengers.youth ?? 0) + 1;
        break;
      case 'SENIOR':
        passengers.seniors = (passengers.seniors ?? 0) + 1;
        break;
      default:
        passengers.adults++;
    }
  }
  const cabin = fromWire(
    CABIN,
    objects(readEither(firstAdult(tps), 'fareDetailsBySegment', 'fareDetailBySegment'))[0]?.cabin
  );
  /** @type {SearchParams} */
  const params = {
    tripType: tripTypeOf(slices),
    slices,
    passengers,
    cabin: /** @type {CabinClass} */ (cabin ?? 'economy'),
  };
  if (currency) params.currency = currency;
  return params;
}

/** Slice index of a one‑way offer missing from `oneWayCombinations`: match its route to `params.slices`. */
function inferSliceIndex(fo, params) {
  const slices = isObject(params) && Array.isArray(params.slices) ? params.slices : [];
  const segments = objects(objects(fo.itineraries)[0]?.segments);
  const first = segments[0];
  const last = segments[segments.length - 1];
  if (!first || !last) return 0;
  const origin = code(isObject(first.departure) ? first.departure.iataCode : undefined);
  const destination = code(isObject(last.arrival) ? last.arrival.iataCode : undefined);
  const date = normalizeDate(isObject(first.departure) ? first.departure.at : undefined);
  let fallback = -1;
  for (let i = 0; i < slices.length; i++) {
    const s = isObject(slices[i]) ? slices[i] : {};
    if (code(s.origin) !== origin || code(s.destination) !== destination) continue;
    if (normalizeDate(s.date) === date) return i;
    if (fallback < 0) fallback = i;
  }
  return fallback < 0 ? 0 : fallback;
}

/**
 * `oneWay` offers + `meta.oneWayCombinations[]` → `sliceOffers[][]` (C‑8): each entry lists the one‑way
 * offers that fulfil one `originDestinationId`; an offer's `combinableWith` is every listed one‑way
 * offer of the other ODs (scoped ids, only those present in the response). Offers no entry names fall
 * back to the slice whose route they fly and keep `combinableWith` undefined (combinability unknown).
 * @returns {SliceOffer[][]}
 */
function groupSliceOffers(oneWay, combinations, ctx, params) {
  /** @type {Map<string, number>} */
  const sliceOfId = new Map();
  /** @type {Map<number, string[]>} */
  const idsBySlice = new Map();
  const maxSlices = Math.max(
    MAX_SLICES,
    isObject(params) && Array.isArray(params.slices) ? params.slices.length : 0
  );
  for (const entry of objects(combinations)) {
    const idx = num(entry.originDestinationId);
    if (idx === undefined || idx < 1 || idx > maxSlices) continue;
    const sliceIndex = Math.trunc(idx) - 1;
    const ids = (Array.isArray(entry.flightOfferIds) ? entry.flightOfferIds : []).map(String);
    if (!idsBySlice.has(sliceIndex)) idsBySlice.set(sliceIndex, []);
    for (const wireId of ids) {
      if (!sliceOfId.has(wireId)) sliceOfId.set(wireId, sliceIndex);
      idsBySlice.get(sliceIndex).push(wireId);
    }
  }
  const present = new Set(oneWay.map((fo) => String(fo.id)));
  const sliceCount = Math.max(
    isObject(params) && Array.isArray(params.slices) ? params.slices.length : 0,
    ...[...idsBySlice.keys()].map((k) => k + 1),
    1
  );
  /** @type {SliceOffer[][]} */
  const lists = Array.from({ length: sliceCount }, () => []);
  for (const fo of oneWay) {
    const wireId = String(fo.id);
    const listed = sliceOfId.has(wireId);
    const sliceIndex = listed ? sliceOfId.get(wireId) : inferSliceIndex(fo, params);
    while (lists.length <= sliceIndex) lists.push([]);
    /** @type {SliceOffer} */
    const sliceOffer = { ...fromFlightOffer(fo, ctx), sliceIndex };
    if (listed) {
      const others = [];
      for (const [idx, ids] of idsBySlice) {
        if (idx === sliceIndex) continue;
        for (const other of ids) if (present.has(other)) others.push(scopeId(ctx.sessionId, other));
      }
      sliceOffer.combinableWith = uniq(others);
    }
    if (sliceOffer.oneWayCombinable === undefined) sliceOffer.oneWayCombinable = true;
    lists[sliceIndex].push(sliceOffer);
  }
  return lists;
}

/**
 * The search envelope out of what the caller holds (C‑5): the plain Amadeus envelope
 * `{ data, meta, dictionaries, warnings }`, the `HttpResponse` the `envelopeInterceptor` unwrapped
 * (untouched envelope on `raw`; `data` is the offer array and `meta.dictionaries` the dictionaries), or
 * a bare `FlightOffer[]`. Anything else reads as an empty envelope.
 * @param {unknown} envelope
 * @returns {{ data: Record<string, any>[], meta: Record<string, any>, dictionaries: Dictionaries|undefined, warnings: Issue[] }}
 */
function unwrapEnvelope(envelope) {
  if (Array.isArray(envelope)) {
    return { data: objects(envelope), meta: {}, dictionaries: undefined, warnings: [] };
  }
  const outer = isObject(envelope) ? envelope : {};
  const e = isObject(outer.raw) && Array.isArray(outer.raw.data) ? outer.raw : outer;
  const meta = isObject(e.meta) ? e.meta : {};
  const dictionaries = isObject(e.dictionaries)
    ? e.dictionaries
    : isObject(meta.dictionaries)
      ? meta.dictionaries
      : undefined;
  return {
    data: objects(e.data),
    meta,
    dictionaries,
    warnings: /** @type {Issue[]} */ (objects(e.warnings)),
  };
}

/**
 * Amadeus search envelope → `SearchSession` (§2.2, C‑4, C‑8): `id` ← `options.sessionId` (else the
 * facade's `meta.sessionId`), `status 'complete'`, `providersPending 0`; the non‑`oneWay` offers become
 * `offers[]`, the `oneWay` ones `sliceOffers[sliceIndex]` grouped through `meta.oneWayCombinations`
 * (`sliceIndex` = `originDestinationId − 1`) with `combinableWith` = the listed one‑way offers of the
 * other origin‑destinations; `resultMode` is `'per_slice'` when slice offers exist and combined
 * results were not asked for, `meta.sessionMode` is `'native_split'` (one‑way offers came back) or
 * `'combined'` (none did, or the facade flags `meta.split: 'unsupported'` and its one‑way offers are
 * left out: the module may fan out, C‑8), `meta.total` ← `meta.count`, `meta.currency`,
 * `meta.expiresAt` ← `options.expiresAt` / facade `meta.expiresAt` / `now + ttlMs` (`''` when none is
 * known), `meta.warnings` ← the envelope `warnings[]` verbatim (`Issue[]`). `facets` and `summary` are
 * placeholders for `filters.computeFacets` / `summarize`; every offer carries `tags: []`, the session
 * expiry and its untouched `FlightOffer` on `raw`. Places come from `options.places` when it knows the
 * code (C‑19; their `tz` attaches the UTC offsets, C‑1) and are partial ones built from
 * `dictionaries.locations` otherwise. The envelope may be the plain Amadeus one, the unwrapped
 * `HttpResponse` (envelope on `raw`) or a bare offer array; it is never mutated.
 * @param {SearchEnvelope|Record<string, any>|Record<string, any>[]} envelope
 * @param {SessionOptions} [options]
 * @returns {SearchSession}
 */
export function fromSearchResponse(envelope, options = {}) {
  const e = unwrapEnvelope(envelope);
  const o = isObject(options) ? options : {};
  const { meta, data } = e;
  const dictionaries = isObject(o.dictionaries) ? o.dictionaries : e.dictionaries;
  const sessionId = idText(o.sessionId) ?? idText(meta.sessionId) ?? '';
  const params = isObject(o.params) ? o.params : undefined;
  const expiresAt = str(o.expiresAt) ?? str(meta.expiresAt) ?? expiryFrom(o.now, o.ttlMs) ?? '';
  /** @type {ConvertContext} */
  const ctx = {
    sessionId,
    dictionaries,
    places: o.places,
    tz: o.tz,
    expiresAt,
    params,
    cabin: o.cabin ?? /** @type {CabinClass|undefined} */ (params?.cabin),
  };
  const combined = data.filter((fo) => fo.oneWay !== true);
  // A facade that flags the split as unsupported vouches for the combined offers only (C‑8).
  const splitUnsupported = str(meta.split)?.trim().toLowerCase() === 'unsupported';
  const oneWay = splitUnsupported ? [] : data.filter((fo) => fo.oneWay === true);
  const offers = combined.map((fo) => fromFlightOffer(fo, ctx));
  // Without params the routes of a combined offer still tell which slice an unlisted one‑way flies.
  const sliceOffers = oneWay.length
    ? groupSliceOffers(oneWay, meta.oneWayCombinations, ctx, params ?? inferParams(data, ''))
    : undefined;
  const split = sliceOffers !== undefined;
  const requestedCombined = (params?.resultMode ?? o.resultMode) === 'combined';
  const resultMode = split && !requestedCombined ? 'per_slice' : 'combined';
  const sliceCount = sliceOffers ? sliceOffers.reduce((acc, list) => acc + list.length, 0) : 0;
  const currency =
    offers[0]?.price.total.currency ||
    sliceOffers?.find((list) => list.length)?.[0].price.total.currency ||
    code(params?.currency) ||
    '';

  /** @type {SearchSession} */
  const session = {
    id: sessionId,
    status: 'complete',
    params: params ?? inferParams(data, currency),
    resultMode,
    offers,
    facets: emptyFacets(),
    summary: { count: resultMode === 'per_slice' ? sliceCount : offers.length },
    meta: {
      total: num(meta.count) ?? data.length,
      currency,
      expiresAt,
      providersPending: 0,
      sessionMode: split ? 'native_split' : 'combined',
    },
  };
  if (sliceOffers) session.sliceOffers = sliceOffers;
  if (e.warnings.length) session.meta.warnings = [...e.warnings];
  return session;
}

/** `SearchParams` read back from the per‑slice responses of a fan‑out (one slice per response). */
function inferFanoutParams(list, currency) {
  const perSlice = list.map((r) => inferParams(r.data, currency));
  const base = perSlice[0] ?? inferParams([], currency);
  const slices = perSlice.map((p) => p.slices[0] ?? { origin: '', destination: '', date: '' });
  return { ...base, tripType: tripTypeOf(slices), slices };
}

/**
 * Fan‑out mode (C‑8): one one‑way search envelope per slice (`responses[i]` ↔ `params.slices[i]`) →
 * one `SearchSession` with `sliceOffers[i]`, `offers: []`, `resultMode 'per_slice'` and
 * `meta.sessionMode 'fanout'`. Offers are converted with `sliceIndex: i`, `oneWayCombinable: true` and
 * `combinableWith` undefined (combinability is unknown until pricing validates a pair); each slice's
 * ids are scoped under its own session id (`options.sessionIds[i]`, else the response's
 * `meta.sessionId`, else `${sessionId}-${i}`; a scope two slices would share gets the `-${i}` suffix)
 * so the response‑scoped wire ids never collide. `meta.total` sums the counts, `meta.warnings`
 * concatenates the envelopes' warnings, `meta.expiresAt` is the earliest expiry. A missing / failed
 * response yields an empty slice list. Each response may come in any form `fromSearchResponse` takes.
 * @param {(SearchEnvelope|Record<string, any>|null|undefined)[]} responses
 * @param {SessionOptions} [options]
 * @returns {SearchSession}
 */
export function mergeOneWaySearches(responses, options = {}) {
  const list = (Array.isArray(responses) ? responses : []).map(unwrapEnvelope);
  const o = isObject(options) ? options : {};
  const params = isObject(o.params) ? o.params : undefined;
  const sessionId =
    idText(o.sessionId) ?? list.map((r) => idText(r.meta.sessionId)).find(Boolean) ?? '';
  const sessionIds = Array.isArray(o.sessionIds) ? o.sessionIds : [];
  const expiresAt =
    str(o.expiresAt) ??
    earliest(list.map((r) => str(r.meta.expiresAt))) ??
    expiryFrom(o.now, o.ttlMs) ??
    '';
  const sliceCount = Math.max(
    list.length,
    params && Array.isArray(params.slices) ? params.slices.length : 0
  );
  /** @type {SliceOffer[][]} */
  const sliceOffers = [];
  /** @type {Issue[]} */
  const warnings = [];
  const scopes = new Set();
  let total = 0;
  let currency = '';
  for (let i = 0; i < sliceCount; i++) {
    const r = list[i] ?? unwrapEnvelope(undefined);
    const fallbackScope = sessionId ? `${sessionId}-${i}` : String(i);
    let scope = idText(sessionIds[i]) ?? idText(r.meta.sessionId) ?? fallbackScope;
    if (scopes.has(scope)) scope = `${scope}-${i}`;
    scopes.add(scope);
    /** @type {ConvertContext} */
    const ctx = {
      sessionId: scope,
      dictionaries: isObject(o.dictionaries) ? o.dictionaries : r.dictionaries,
      places: o.places,
      tz: o.tz,
      expiresAt,
      params,
      cabin: o.cabin ?? /** @type {CabinClass|undefined} */ (params?.cabin),
    };
    const wholeTrip = r.data.filter((fo) => fo.oneWay !== true);
    const source = wholeTrip.length ? wholeTrip : r.data;
    sliceOffers[i] = source.map((fo) => ({
      ...fromFlightOffer(fo, ctx),
      sliceIndex: i,
      oneWayCombinable: true,
    }));
    total += num(r.meta.count) ?? source.length;
    warnings.push(...r.warnings);
    if (!currency && sliceOffers[i][0]) currency = sliceOffers[i][0].price.total.currency;
  }
  /** @type {SearchSession} */
  const session = {
    id: sessionId,
    status: 'complete',
    params: params ?? inferFanoutParams(list, currency),
    resultMode: 'per_slice',
    offers: [],
    sliceOffers,
    facets: emptyFacets(),
    summary: { count: sliceOffers.reduce((acc, l) => acc + l.length, 0) },
    meta: {
      total,
      currency: currency || code(params?.currency) || '',
      expiresAt,
      providersPending: 0,
      sessionMode: 'fanout',
    },
  };
  if (warnings.length) session.meta.warnings = warnings;
  return session;
}

// ── grids and signatures (§2.2 flexibleDates / refresh) ─────────────────────────────────────────

/** Departure dates of an offer's slices (domain `Offer` or raw `FlightOffer`). @returns {(string|undefined)[]} */
function departureDates(offer) {
  if (Array.isArray(offer.slices)) {
    return offer.slices.map((s) => normalizeDate(isObject(s) ? s.departureAt : undefined));
  }
  return objects(offer.itineraries).map((it) => {
    const first = objects(it.segments)[0];
    return normalizeDate(first && isObject(first.departure) ? first.departure.at : undefined);
  });
}

/** Grand total of an offer (domain or raw), `undefined` when unpriced. */
function offerTotal(offer) {
  if (isObject(offer.price) && isObject(offer.price.total)) return offer.price.total;
  if (isObject(offer.price))
    return toMoney(offer.price.grandTotal ?? offer.price.total, offer.price);
  return undefined;
}

/**
 * Offers of a flexible‑dates search → `DateGrid` (§2.2): `rows` = outbound dates, `cols` = return dates
 * (absent for one‑way, every row then has one cell), each cell the cheapest offer of that date pair
 * (`{ price, offerId }`, the first one on a tie) or `null` when no offer covers it (Amadeus returns at
 * most 250 offers, not a full matrix). Prices are compared exactly and only within one currency: an
 * offer priced in another currency than the cell's never replaces it. Accepts converted `Offer`s
 * (preferred) or raw `FlightOffer`s; unpriced offers are skipped, as are offers without a return date
 * once any offer has one. Multi‑city offers contribute their first two slices. The cell prices are
 * copies.
 * @param {(Offer|Record<string, any>)[]} offers
 * @returns {DateGrid}
 */
export function toDateGrid(offers) {
  const priced = objects(offers)
    .map((offer) => {
      const [out, back] = departureDates(offer);
      return { offer, out, back, price: offerTotal(offer) };
    })
    .filter((entry) => entry.out && entry.price);
  // A return grid holds date pairs only: an offer without a return date has no cell in it.
  const hasReturn = priced.some((entry) => entry.back);
  /** @type {Map<string, { price: Money, offerId?: string }>} */
  const cells = new Map();
  const rows = new Set();
  const cols = new Set();
  for (const { offer, out, back, price } of priced) {
    if (hasReturn && !back) continue;
    rows.add(out);
    if (back) cols.add(back);
    const key = `${out}|${back ?? ''}`;
    const current = cells.get(key);
    if (!current || lessThan(price, current.price)) {
      /** @type {{ price: Money, offerId?: string }} */
      const cell = { price: { amount: price.amount, currency: price.currency } };
      const offerId = offer.id === undefined || offer.id === null ? undefined : String(offer.id);
      if (offerId) cell.offerId = offerId;
      cells.set(key, cell);
    }
  }
  const rowList = [...rows].sort();
  const colList = hasReturn ? [...cols].sort() : undefined;
  /** @type {DateGrid} */
  const grid = {
    rows: rowList,
    cells: rowList.map((r) => (colList ?? ['']).map((c) => cells.get(`${r}|${c}`) ?? null)),
  };
  if (colList) grid.cols = colList;
  return grid;
}

/** `YYYY-MM-DDTHH:mm` of a timestamp with or without seconds / offset. */
function wallMinute(at) {
  const text = str(at);
  return text ? text.slice(0, 16) : '';
}

/** One segment's signature part, `undefined` when it names no flight number or no departure time. */
function segmentSignature(carrier, number, at) {
  const flight = number === undefined || number === null ? '' : String(number).trim();
  const minute = wallMinute(at);
  if (flight === '' || minute === '') return undefined;
  return `${code(carrier) ?? ''}${flight}@${minute}`;
}

/**
 * Segment signature of an offer (`carrierCode+number@departure.at` per segment, slices joined),
 * read from `raw` when present so domain and wire offers compare alike. `undefined` when the offer has
 * no segment or one of them cannot be identified (such an offer matches nothing, itself included).
 * @returns {string|undefined}
 */
function offerSignature(offer) {
  if (!isObject(offer)) return undefined;
  const raw = isObject(offer.raw) ? offer.raw : offer;
  /** @type {(string|undefined)[][]} */
  let slices;
  if (Array.isArray(raw.itineraries)) {
    slices = objects(raw.itineraries).map((it) =>
      objects(it.segments).map((s) =>
        segmentSignature(
          s.carrierCode,
          s.number,
          isObject(s.departure) ? s.departure.at : undefined
        )
      )
    );
  } else if (Array.isArray(offer.slices)) {
    slices = objects(offer.slices).map((slice) =>
      objects(slice.segments).map((s) =>
        segmentSignature(
          isObject(s.marketingCarrier) ? s.marketingCarrier.code : undefined,
          s.flightNumber,
          s.departureAt
        )
      )
    );
  } else return undefined;
  const parts = slices.flat();
  if (parts.length === 0 || parts.some((part) => part === undefined)) return undefined;
  return slices.map((segments) => segments.join('>')).join('|');
}

/**
 * Whether two offers (domain `Offer`s or raw `FlightOffer`s, in any mix) fly the very same flights:
 * every slice's `carrierCode + number + departure.at` sequence matches (§2.2 `search.refresh`: ids
 * change on every response, so the selection is re‑matched by this signature). Offers without
 * segments, or with a segment that names no flight number or departure time, never match.
 * @param {Offer|Record<string, any>|null|undefined} a
 * @param {Offer|Record<string, any>|null|undefined} b
 * @returns {boolean}
 */
export function matchOfferSignature(a, b) {
  const sa = offerSignature(a);
  return sa !== undefined && sa === offerSignature(b);
}
