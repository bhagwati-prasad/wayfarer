/**
 * Shared Amadeus ↔ SDK conversion helpers (docs/BACKEND-MAPPING.md §6 `common.js`, §4 C‑1/C‑2/C‑3/C‑5/
 * C‑24/C‑25/C‑35, §3.16): money and timestamp normalisation (`toMoney`, `toDateTime`), ISO‑8601
 * durations and dates, the bidirectional enum maps (pax type, cabin, gender, document type, amenity,
 * service name, additional service type) with their `toWire` / `fromWire` helpers, dictionary lookups
 * (`resolveCarrier`, `resolveAircraft`, `resolvePlace`), id scoping (`scopeId` / `unscopeId`), offer
 * renumbering for multi‑offer requests (`renumberOffers`), the Amadeus `errors[]` → RFC 9457 problem +
 * SDK error class mapping (`fromIssue`, `fromIssueArray`, `fromWarnings`) and the tolerant `readEither`
 * getter for the spec's misspelt example keys. Everything is a pure function: no I/O, no timers, no
 * DOM, no logging; the only module‑level state is a bounded memo of `Intl.DateTimeFormat` instances
 * (looked up on `globalThis` at call time, so the file is SSR‑safe). Inputs are never mutated and the
 * untouched wire payload is left for the caller to keep on `raw`. Unknown enum values pass through
 * (C‑35) and malformed wire values degrade gracefully instead of throwing; the only errors ever
 * constructed are the SDK classes handed back as `ErrorClass` by `fromIssueArray` (never thrown here).
 */

import {
  ApiError,
  BookingError,
  ConflictError,
  NotFoundError,
  OfferUnavailableError,
  PaymentError,
  PriceChangedError,
  ValidationError,
} from '../../errors/index.js';
import { money } from '../../utils/money.js';
import { clone } from '../../utils/object.js';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').DateTime} DateTime */
/** @typedef {import('../../types.js').DateStr} DateStr */
/** @typedef {import('../../types.js').IATA} IATA */
/** @typedef {import('../../types.js').Place} Place */
/** @typedef {import('../../types.js').Airline} Airline */
/** @typedef {import('../../types.js').Aircraft} Aircraft */
/** @typedef {import('../../types.js').Problem} Problem */
/** @typedef {import('../../types.js').Issue} Issue */
/** @typedef {import('../../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../../types.js').PaxType} PaxType */
/** @typedef {import('../../types.js').CabinClass} CabinClass */
/** @typedef {import('../../types.js').AncillaryType} AncillaryType */

/**
 * A `Money` read from the wire; `additionalCollection` is set only when the Amadeus amount carried the
 * `'A'` suffix (`ElementaryPrice` "additional collection", C‑2).
 * @typedef {Money & { additionalCollection?: true }} WireMoney
 */

/**
 * Result of `toDateTime`: the ISO‑8601 value (with offset when the zone is known), the offset in
 * minutes (`null` when unknown) and the `localTimeOnly` flag (C‑1).
 * @typedef {{ value: string, offsetMinutes: number|null, localTimeOnly: boolean }} WireDateTime
 */

/**
 * Where airport time zones come from: a function of the IATA code, a `Map`, a plain record of
 * `code → IANA zone` or `code → { tz }` (a `Place`), or a bare IANA zone string applied to every input
 * (office stamps, C‑1). A zone may also be a fixed UTC offset (`'+05:30'`).
 * @typedef {((iata: string) => string|{ tz?: string }|undefined) | Map<string, string|{ tz?: string }> | Record<string, string|{ tz?: string }> | string} TzLookup
 */

/**
 * Bidirectional enum map: `toWire` (SDK → Amadeus) and `fromWire` (Amadeus → SDK, aliases included).
 * `fallback` normalises an Amadeus value no entry covers (`undefined` = pass through unchanged).
 * @typedef {Object} EnumMap
 * @property {Readonly<Record<string, string>>} toWire
 * @property {Readonly<Record<string, string>>} fromWire
 * @property {((value: string) => string)|undefined} fallback
 */

/**
 * Response `dictionaries` (`Dictionaries` in every Amadeus spec): `code → name` tables plus
 * `locations[code] → { cityCode, countryCode }`. The bogus `key` property of the schema is ignored.
 * @typedef {{ locations?: Record<string, { cityCode?: string, countryCode?: string }>, aircraft?: Record<string, string>, currencies?: Record<string, string>, carriers?: Record<string, string> }} Dictionaries
 */

/**
 * Optional hydration source for `resolvePlace`: full `Place`s by IATA code.
 * @typedef {((iata: string) => Partial<Place>|undefined) | Map<string, Partial<Place>> | Record<string, Partial<Place>>} PlacesLookup
 */

/**
 * One converted `Issue` (`fromIssue`): the Amadeus code as a number when numeric, the HTTP status, the
 * texts, the SDK‑rebased `path` (from `source.pointer` or `source.parameter`) and the raw locators.
 * @typedef {Object} WireIssue
 * @property {number|string|undefined} code
 * @property {number|undefined} status
 * @property {string|undefined} title
 * @property {string|undefined} detail
 * @property {string|undefined} path
 * @property {string|undefined} pointer
 * @property {string|undefined} parameter
 * @property {string|undefined} example
 */

/**
 * Result of `fromIssueArray`: the RFC 9457 document (with the `errors` extension), the SDK error class
 * chosen per the C‑5 table and the `[message, options]` arguments that build it
 * (`new ErrorClass(...errorArgs)`). `empty` is `true` for the upsell "no upsell" code 39397, which is
 * an empty result rather than a failure. `issues` are the converted entries.
 * @typedef {Object} IssueMapping
 * @property {Problem} problem
 * @property {typeof ValidationError | typeof ApiError} ErrorClass
 * @property {[string, Record<string, unknown>]} errorArgs
 * @property {boolean} empty
 * @property {WireIssue[]} issues
 */

/**
 * Result of `renumberOffers`: the renumbered copies and how the new ids relate to the input. The
 * reverse direction (ids of a response → what was sent) is `map.offers[newOfferId]` → `{ index, id }`
 * (position in the input, wire id) and `map.segments[newSegId]` → `{ index, offerId, id }` (input
 * position, new offer id, wire segment id); the forward direction is `map.byIndex[i]` → the new offer
 * id and the `oldSegmentId → newSegmentId` table of input offer `i`. `byIndex` is aligned with the
 * input, so `map.byIndex[map.offers[newId].index]` always resolves; an input entry that was skipped
 * (not an object) leaves `undefined` at its position.
 * @typedef {{
 *   offers: Record<string, unknown>[],
 *   map: {
 *     offers: Record<string, { index: number, id: string|undefined }>,
 *     segments: Record<string, { index: number, offerId: string, id: string|undefined }>,
 *     byIndex: ({ id: string, segments: Record<string, string> }|undefined)[],
 *   },
 * }} RenumberResult
 */

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, unknown>} */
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

/** Own‑property read that never hits the prototype (`constructor`, `__proto__` as wire keys). */
function own(table, key) {
  return isObject(table) && Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : undefined;
}

/** Entries as a safe `Object.fromEntries` record (a hostile key never re‑points the prototype). */
function record(entries) {
  return Object.fromEntries(entries);
}

/** Resolve a lookup given as a function, a `Map` or a plain record. */
function lookup(source, key) {
  if (source === null || source === undefined || typeof key !== 'string' || key === '') {
    return undefined;
  }
  if (typeof source === 'function') {
    try {
      return source(key);
    } catch {
      return undefined;
    }
  }
  if (source instanceof Map) return source.get(key);
  return own(source, key);
}

/** `lookup` by a code as given, then trimmed and upper‑cased (`'del'`, `' DEL '` → `'DEL'`). */
function lookupCode(source, code) {
  if (typeof code !== 'string') return undefined;
  const found = lookup(source, code);
  if (found !== undefined && found !== null) return found;
  const canonical = code.trim().toUpperCase();
  return canonical === code ? undefined : (lookup(source, canonical) ?? undefined);
}

// ── money (C‑2) ─────────────────────────────────────────────────────────────────────────────────

const AMOUNT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;

/**
 * Currency code out of a bare string or an enclosing Amadeus object (`Price.currency`,
 * `ElementaryPrice.currencyCode`, `Price.billingCurrency`).
 * @param {unknown} source
 * @returns {string|undefined}
 */
function currencyOf(source) {
  const candidates = isObject(source)
    ? [source.currency, source.currencyCode, source.billingCurrency]
    : [source];
  for (const candidate of candidates) {
    const code = str(candidate)?.trim();
    if (code && CURRENCY_RE.test(code)) return code.toUpperCase();
  }
  return undefined;
}

/**
 * Amadeus amount string → `Money`. Amounts are decimal strings (`'514.13'`, `'6'`) or numbers; the
 * value is normalised to the currency's minor units through `utils/money` (`'6'` → `'6.00'` for EUR,
 * `'1234'` for JPY; excess precision rounds half away from zero) in exact decimal arithmetic — never
 * through a float, whatever the magnitude. An `'A'` suffix on a decimal (`'514.13A'`, `ElementaryPrice`
 * additional collection) is stripped and reported as `additionalCollection: true`; a trailing `A` on
 * anything else (`'N/A'`) is not a suffix. `currency` is the ISO code or the enclosing object that
 * carries it (the first valid of `currency` / `currencyCode` / `billingCurrency`). In place of the
 * amount an `ElementaryPrice` / `Money`‑like object (`{ amount, currencyCode }`) is accepted; its own
 * currency applies when the second argument gives none. A missing or empty amount, a non‑finite number
 * and any other type give `undefined`; an unparseable amount string or unknown currency is kept
 * verbatim (trimmed, upper‑cased currency or `''`) so no figure is silently dropped (C‑35).
 * @param {string|number|bigint|{ amount?: string|number, currency?: string, currencyCode?: string }|null|undefined} amount
 * @param {string|{ currency?: string, currencyCode?: string, billingCurrency?: string }|null|undefined} [currency]
 * @returns {WireMoney|undefined}
 */
export function toMoney(amount, currency) {
  const value = isObject(amount) ? amount.amount : amount;
  const code = currencyOf(currency) ?? (isObject(amount) ? currencyOf(amount) : undefined);
  /** @type {string} */
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    text = String(value);
  } else if (typeof value === 'bigint') {
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    return undefined;
  }
  if (text === '') return undefined;

  let additionalCollection = false;
  const suffixed = /^(.*\d\.?)\s*[aA]$/.exec(text);
  if (suffixed && AMOUNT_RE.test(suffixed[1])) {
    text = suffixed[1];
    additionalCollection = true;
  }
  let normalised = text;
  // A number goes to `utils/money` as it is, so exponent notation (`1e21`) is expanded exactly.
  if (code && (typeof value === 'number' || AMOUNT_RE.test(text))) {
    try {
      normalised = money(typeof value === 'number' ? value : text, code).amount;
    } catch {
      normalised = text;
    }
  }
  /** @type {WireMoney} */
  const out = { amount: normalised, currency: code ?? '' };
  if (additionalCollection) out.additionalCollection = true;
  return out;
}

// ── timestamps (C‑1) ────────────────────────────────────────────────────────────────────────────

/** `YYYY-MM-DD[THH:mm[:ss[.fff]]][Z|±HH[:]MM]` (the offset is tolerated even after a bare date). */
const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s?([Zz]|[+-]\d{2}(?::?\d{2})?)?$/;

const ZONE_FORMATTER_CACHE_SIZE = 64;
/**
 * Zone → formatter, or `null` for a zone the runtime rejected (so it is not retried on every call).
 * @type {Map<string, Intl.DateTimeFormat|null>}
 */
const zoneFormatters = new Map();

/**
 * Memoised `Intl.DateTimeFormat` for a zone; `undefined` when `Intl` is missing or the zone is unknown.
 * @param {string} zone
 * @returns {Intl.DateTimeFormat|undefined}
 */
function zoneFormatter(zone) {
  const IntlRef = globalThis.Intl;
  if (!IntlRef || typeof IntlRef.DateTimeFormat !== 'function') return undefined;
  const cached = zoneFormatters.get(zone);
  if (cached !== undefined) return cached ?? undefined;
  /** @type {Intl.DateTimeFormat|null} */
  let formatter;
  try {
    // `hour12: false` rather than `hourCycle`: every engine honours it; the ones that then print
    // midnight as 24 are handled in `offsetAtInstant`.
    formatter = new IntlRef.DateTimeFormat('en-US', {
      timeZone: zone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    formatter = null;
  }
  if (zoneFormatters.size >= ZONE_FORMATTER_CACHE_SIZE) {
    zoneFormatters.delete(zoneFormatters.keys().next().value);
  }
  zoneFormatters.set(zone, formatter);
  return formatter ?? undefined;
}

/**
 * UTC offset (minutes) of `zone` at the instant `utcMs`.
 * @param {Intl.DateTimeFormat} formatter
 * @param {number} utcMs
 * @returns {number}
 */
function offsetAtInstant(formatter, utcMs) {
  /** @type {Record<string, number>} */
  const p = {};
  for (const part of formatter.formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  const hour = p.hour === 24 ? 0 : p.hour;
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, hour, p.minute, p.second);
  return Math.round((asUtc - utcMs) / 60000);
}

const DAY_MS = 86400000;
/** A zone given as a fixed offset (`+05:30`, `-0400`, `+05`) rather than an IANA name. */
const FIXED_OFFSET_RE = /^[+-]\d{2}(?::?\d{2})?$/;
/** The widest UTC offsets in use are −12:00 and +14:00; anything beyond ±18:00 is not an offset. */
const MAX_OFFSET_MINUTES = 18 * 60;

/**
 * UTC offset (minutes) in force in `zone` at the given wall‑clock time, DST‑aware and deterministic on
 * both sides of the meridian. The offsets a day before and a day after bracket any transition near
 * the wall time; when they agree that is the answer. Otherwise the candidate that really shows this
 * wall time wins, the earlier one first: a wall time that occurs twice (clocks set back) takes its
 * first occurrence, and one that never occurs (clocks set forward) takes the offset in force before
 * the jump, i.e. the instant the skipped time would have been — the `'compatible'` disambiguation of
 * `Temporal` / `java.time`. `undefined` when the zone is unknown to the runtime.
 * @param {string} zone  IANA name, or a fixed offset (`+05:30`)
 * @param {number} wallMs  Local components read as if they were UTC (`wallClockMs`)
 * @returns {number|undefined}
 */
function offsetForWall(zone, wallMs) {
  const fixed = FIXED_OFFSET_RE.test(zone) ? parseOffset(zone) : undefined;
  if (fixed !== undefined) return fixed;
  const formatter = zoneFormatter(zone);
  if (!formatter) return undefined;
  try {
    const before = offsetAtInstant(formatter, wallMs - DAY_MS);
    const after = offsetAtInstant(formatter, wallMs + DAY_MS);
    if (before === after) return before;
    const showsWall = (offset) => offsetAtInstant(formatter, wallMs - offset * 60000) === offset;
    if (showsWall(before)) return before;
    if (showsWall(after)) return after;
    return before;
  } catch {
    return undefined;
  }
}

/** `330` → `+05:30`, `-240` → `-04:00`, `0` → `+00:00`. @param {number} minutes */
function formatOffset(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/**
 * `+05:30` / `+0530` / `+05` / `Z` → minutes (never `-0`); `undefined` when it is not an offset or
 * lies outside ±18:00.
 * @param {string} text
 * @returns {number|undefined}
 */
function parseOffset(text) {
  if (/^[Zz]$/.test(text)) return 0;
  const m = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(text);
  if (!m) return undefined;
  const mm = Number(m[3] || '0');
  const minutes = Number(m[2]) * 60 + mm;
  if (mm > 59 || minutes > MAX_OFFSET_MINUTES) return undefined;
  return m[1] === '-' && minutes !== 0 ? -minutes : minutes;
}

/** Days in a month of the proleptic Gregorian calendar. @param {number} year @param {number} month */
function daysInMonth(year, month) {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * Wall‑clock components read as if they were UTC (`Date.UTC` would move years 0–99 into the 1900s).
 * @param {number[]} parts  `[year, month, day, hour, minute, second]`
 * @returns {number}
 */
function wallClockMs([year, month, day, hour, minute, second]) {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

/** Whether `year‑month‑day` is a real calendar date. */
function isCalendarDate(year, month, day) {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/**
 * IANA zone for `iata` from a `TzLookup` (string zone, function, `Map`, record of zones or `Place`s);
 * the code is tried as given, then trimmed and upper‑cased.
 * @param {string|undefined} iata
 * @param {TzLookup|undefined} tzLookup
 * @returns {string|undefined}
 */
function zoneFor(iata, tzLookup) {
  if (typeof tzLookup === 'string') return str(tzLookup.trim());
  const found = lookupCode(tzLookup, iata);
  if (typeof found === 'string') return str(found.trim());
  if (isObject(found)) return str(found.tz)?.trim() || undefined;
  return undefined;
}

/**
 * Amadeus local wall‑clock time (`2026-11-02T06:45:00`, `…ss.sss`, or a bare date) → SDK `DateTime`
 * with the UTC offset of the airport attached (C‑1). The offset is the one in force in the IANA zone
 * resolved for `iata` at that wall time, computed with `Intl` and DST‑aware: a wall time that occurs
 * twice (clocks set back) takes its first occurrence, one that is skipped (clocks set forward) takes
 * the offset in force before the jump. Unknown zone or no `Intl` ⇒ the wall time is kept,
 * `offsetMinutes: null`, `localTimeOnly: true`. An input that already carries an offset (`Z`,
 * `±HH:MM`, `±HHMM`) keeps it — it is parsed, never recomputed — and comes back in canonical form
 * (`T` separator, seconds, `±HH:MM` or `Z`). A bare date is read as local midnight (`T00:00:00`) when
 * the zone is known. A zone given as a fixed offset (`'+05:30'`) is applied as is. Strings that are not
 * a date‑time, or whose components are out of range (month 13, 30 February, hour 24, offset `+99:99`),
 * pass through unchanged as local‑time‑only; a `Date` is an instant and gives its UTC ISO string;
 * `null` / `undefined` / `''` / an invalid `Date` give `undefined`.
 * @param {string|Date|null|undefined} localIso
 * @param {string} [iata]  Airport whose zone applies (ignored when `tzLookup` is a zone string)
 * @param {TzLookup} [tzLookup]
 * @returns {WireDateTime|undefined}
 */
export function toDateTime(localIso, iata, tzLookup) {
  if (localIso === null || localIso === undefined) return undefined;
  if (localIso instanceof Date) {
    if (Number.isNaN(localIso.getTime())) return undefined;
    return { value: localIso.toISOString(), offsetMinutes: 0, localTimeOnly: false };
  }
  const text = String(localIso).trim();
  if (text === '') return undefined;
  /** @type {WireDateTime} */
  const localOnly = { value: text, offsetMinutes: null, localTimeOnly: true };
  const m = DATETIME_RE.exec(text);
  if (!m) return localOnly;
  const [, year, month, day, hh, mm, ss, frac, offset] = m;
  const hasTime = hh !== undefined;
  const parts = [year, month, day, hh || '0', mm || '0', ss || '0'].map(Number);
  if (!isCalendarDate(parts[0], parts[1], parts[2])) return localOnly;
  if (parts[3] > 23 || parts[4] > 59 || parts[5] > 59) return localOnly;
  const date = `${year}-${month}-${day}`;
  const time = `${hh || '00'}:${mm || '00'}:${ss || '00'}${frac ? `.${frac}` : ''}`;

  if (offset) {
    const given = parseOffset(offset);
    if (given === undefined) return localOnly;
    const suffix = /^[Zz]$/.test(offset) ? 'Z' : formatOffset(given);
    return { value: `${date}T${time}${suffix}`, offsetMinutes: given, localTimeOnly: false };
  }
  const zone = zoneFor(iata, tzLookup);
  const wallMs = wallClockMs(parts);
  const offsetMinutes = zone ? offsetForWall(zone, wallMs) : undefined;
  if (offsetMinutes === undefined) {
    return hasTime ? { ...localOnly, value: `${date}T${time}` } : localOnly;
  }
  return {
    value: `${date}T${time}${formatOffset(offsetMinutes)}`,
    offsetMinutes,
    localTimeOnly: false,
  };
}

// ── durations and dates ─────────────────────────────────────────────────────────────────────────

const DURATION_RE =
  /^([+-])?P(?:(\d+(?:[.,]\d+)?)W)?(?:(\d+(?:[.,]\d+)?)D)?(?:T(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?)?$/i;

/**
 * ISO‑8601 duration (`PT18H30M`, `P1DT2H`, `P2D`, `PT90M`, `PT1H30M30S`) → whole minutes: weeks and
 * days count as 7 × 24 h and 24 h, any part may be missing, seconds round to the nearest minute. A
 * finite number is taken as minutes already (C‑35 coercion). Missing, empty or malformed input
 * (`'PT'`, `'P'`, `'18h'`, `'PT1H30'`), the calendar units `Y` / `M` (months), which have no fixed
 * length, and values too large to be a number give `undefined`. The result is never `-0`.
 * @param {string|number|null|undefined} str
 * @returns {number|undefined}
 */
export function parseIsoDuration(str) {
  if (typeof str === 'number') return Number.isFinite(str) ? Math.round(str) || 0 : undefined;
  if (typeof str !== 'string') return undefined;
  const m = DURATION_RE.exec(str.trim());
  if (!m) return undefined;
  const [, sign, weeks, days, hours, minutes, seconds] = m;
  if (!weeks && !days && !hours && !minutes && !seconds) return undefined;
  const n = (v) => (v ? Number(v.replace(',', '.')) : 0);
  const total =
    n(weeks) * 7 * 24 * 60 + n(days) * 24 * 60 + n(hours) * 60 + n(minutes) + n(seconds) / 60;
  if (!Number.isFinite(total)) return undefined;
  const rounded = Math.round(total);
  return (sign === '-' ? -rounded : rounded) || 0;
}

/** A calendar date at the start of a string, alone or followed by a time, `Z` or a UTC offset. */
const DATE_PREFIX_RE =
  /^\s*(\d{4})-(\d{2})-(\d{2})(?:\s*$|[Tt\s]|[Zz]\s*$|[+-]\d{2}(?::?\d{2})?\s*$)/;

/**
 * `YYYY-MM-DD` out of a date or date‑time string (`2026-11-02`, `2026-11-02T00:00:00.000Z`,
 * `2026-11-02T06:45:00`, `2026-11-02Z`): the calendar date as written, never shifted to another zone.
 * A `Date` gives its UTC calendar date. Anything else — including a date that does not exist
 * (`2026-02-30`, month 13) — gives `undefined`.
 * @param {string|Date|null|undefined} str
 * @returns {DateStr|undefined}
 */
export function normalizeDate(str) {
  if (str instanceof Date) {
    if (Number.isNaN(str.getTime())) return undefined;
    const iso = str.toISOString();
    return /^\d{4}-/.test(iso) ? iso.slice(0, 10) : undefined;
  }
  if (typeof str !== 'string') return undefined;
  const m = DATE_PREFIX_RE.exec(str);
  if (!m || !isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

// ── enum maps (C‑24, §3.4, §3.6, §3.7) ──────────────────────────────────────────────────────────

/**
 * Build a frozen `EnumMap` from `[sdk, wire]` pairs plus extra wire → SDK aliases.
 * @param {[string, string][]} pairs
 * @param {{ aliases?: Record<string, string>, fallback?: (value: string) => string }} [options]
 * @returns {Readonly<EnumMap>}
 */
function enumMap(pairs, options = {}) {
  const toWireTable = record(pairs);
  const fromWireTable = record([
    ...pairs.map(([sdk, wire]) => [wire, sdk]),
    ...Object.entries(options.aliases || {}),
  ]);
  return Object.freeze({
    toWire: Object.freeze(toWireTable),
    fromWire: Object.freeze(fromWireTable),
    fallback: options.fallback,
  });
}

/** Lower‑case fallback for open wire enums (`PRE_RESERVED_SEAT` → `pre_reserved_seat`). */
const lowerCase = (value) => value.toLowerCase();

/** `PaxType` ↔ `TravelerType`. */
export const PAX_TYPE = enumMap([
  ['ADT', 'ADULT'],
  ['CHD', 'CHILD'],
  ['INF', 'HELD_INFANT'],
  ['INS', 'SEATED_INFANT'],
  ['YTH', 'YOUNG'],
  ['SRC', 'SENIOR'],
  ['STU', 'STUDENT'],
]);

/** `CabinClass` ↔ `TravelClass`. */
export const CABIN = enumMap(
  [
    ['economy', 'ECONOMY'],
    ['premium_economy', 'PREMIUM_ECONOMY'],
    ['business', 'BUSINESS'],
    ['first', 'FIRST'],
  ],
  { fallback: lowerCase }
);

/** `Traveler.gender` ↔ `StakeholderGender` (`UNDISCLOSED` also reads as `X`; C‑24). */
export const GENDER = enumMap(
  [
    ['M', 'MALE'],
    ['F', 'FEMALE'],
    ['X', 'UNSPECIFIED'],
  ],
  { aliases: { UNDISCLOSED: 'X' } }
);

/**
 * `TravelDocument.type` ↔ `DocumentType`. `KNOWN_TRAVELER` / `REDRESS` are documents on the wire but
 * traveler fields in the SDK (`TRAVELER_FIELD_DOCUMENTS`); `driving_licence` has no wire value (C‑24).
 */
export const DOCUMENT_TYPE = enumMap([
  ['passport', 'PASSPORT'],
  ['national_id', 'IDENTITY_CARD'],
  ['visa', 'VISA'],
  ['known_traveler', 'KNOWN_TRAVELER'],
  ['redress', 'REDRESS'],
]);

/** Wire document types that the SDK keeps as `Traveler` fields rather than `documents[]` (C‑24). */
export const TRAVELER_FIELD_DOCUMENTS = Object.freeze({
  KNOWN_TRAVELER: 'knownTravelerNumber',
  REDRESS: 'redressNumber',
});

/**
 * `Amenity.type` ↔ `AmenityType` — every value of the search / upsell / orders enums, so both
 * directions are exact: the named kinds first (§3.4, §3.17), then the remaining values under their
 * lower‑cased name. `BEVERAGE` also reads as `meal`; a value Amadeus adds later is lower‑cased.
 */
export const AMENITY_TYPE = enumMap(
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
  { aliases: { BEVERAGE: 'meal' }, fallback: lowerCase }
);

/** `AncillaryType` ↔ `ServiceName` (`otherServices[].name`; §3.7). */
export const SERVICE_NAME = enumMap(
  [
    ['priority_boarding', 'PRIORITY_BOARDING'],
    ['airport_checkin', 'AIRPORT_CHECKIN'],
    ['fast_track', 'FAST_TRACK'],
  ],
  { fallback: lowerCase }
);

/** `AncillaryType` ↔ `AdditionalServiceType` (`price.additionalServices[].type`; §3.5). */
export const ADDITIONAL_SERVICE_TYPE = enumMap(
  [
    ['baggage', 'CHECKED_BAGS'],
    ['cabin_baggage', 'CABIN_BAGS'],
    ['meal', 'MEALS'],
    ['seat', 'SEATS'],
    ['other', 'OTHER_SERVICES'],
  ],
  { fallback: lowerCase }
);

/** Exact, then case‑variant, table lookup. */
function lookupEnum(table, value) {
  return own(table, value) ?? own(table, value.toUpperCase()) ?? own(table, value.toLowerCase());
}

/**
 * SDK enum value → Amadeus value through `map` (`toWire(CABIN, 'business')` → `'BUSINESS'`), whatever
 * its letter case. A value that already is a wire value of the map comes back in its wire spelling
 * (`toWire(GENDER, 'undisclosed')` → `'UNDISCLOSED'`). Unknown values pass through unchanged (trimmed)
 * so the backend's validation decides — `driving_licence` has no Amadeus document type (C‑24);
 * `null` / `undefined` / blank and non‑strings give `undefined`.
 * @param {Readonly<EnumMap>} map
 * @param {string|null|undefined} value
 * @returns {string|undefined}
 */
export function toWire(map, value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return undefined;
  const mapped = lookupEnum(map.toWire, text);
  if (mapped !== undefined) return mapped;
  const wire = text.toUpperCase();
  return own(map.fromWire, wire) !== undefined ? wire : text;
}

/**
 * Amadeus enum value → SDK value through `map` (`fromWire(PAX_TYPE, 'HELD_INFANT')` → `'INF'`), aliases
 * included (`UNDISCLOSED` → `'X'`), whatever its letter case. Values no entry covers go through the
 * map's fallback (lower‑casing for the open enums) or pass through unchanged (trimmed; C‑35), so an
 * SDK value fed back in comes out as it went in; `null` / `undefined` / blank and non‑strings give
 * `undefined`.
 * @param {Readonly<EnumMap>} map
 * @param {string|null|undefined} value
 * @returns {string|undefined}
 */
export function fromWire(map, value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return undefined;
  const mapped = lookupEnum(map.fromWire, text);
  if (mapped !== undefined) return mapped;
  // Already an SDK value (`'ADT'`, `'seat_pitch'`): keep its canonical spelling.
  const sdk = Object.keys(map.toWire).find((key) => key.toLowerCase() === text.toLowerCase());
  if (sdk !== undefined) return sdk;
  return map.fallback ? map.fallback(text) : text;
}

// ── dictionaries (§3.16) ────────────────────────────────────────────────────────────────────────

/**
 * Entry of a `code → value` dictionary table for a code as given, else for its upper‑case form
 * (dictionary keys are upper‑case IATA / ICAO codes): `[matchedKey, value]`, value `undefined` on a miss.
 * @param {unknown} table
 * @param {string} code
 * @returns {[string, unknown]}
 */
function dictEntry(table, code) {
  const exact = own(table, code);
  if (exact !== undefined && exact !== null) return [code, exact];
  const upper = code.toUpperCase();
  const found = upper === code ? undefined : own(table, upper);
  return found !== undefined && found !== null ? [upper, found] : [code, undefined];
}

/**
 * Carrier code → `Airline` using `dictionaries.carriers` (`code → name`); the name falls back to the
 * code when the dictionary does not know it. The code is trimmed and, when only its upper‑case form is
 * a dictionary key, upper‑cased. Empty / non‑string codes give `undefined`.
 * @param {string|null|undefined} code
 * @param {Dictionaries|null|undefined} dict
 * @returns {Airline|undefined}
 */
export function resolveCarrier(code, dict) {
  const given = str(code)?.trim();
  if (!given) return undefined;
  const [key, value] = dictEntry(isObject(dict) ? dict.carriers : undefined, given);
  return { code: key, name: str(value) ?? key };
}

/**
 * Aircraft code → `Aircraft` using `dictionaries.aircraft` (`code → manufacturer/model`); the name falls
 * back to the code. The code is trimmed and, when only its upper‑case form is a dictionary key,
 * upper‑cased. Empty / non‑string codes give `undefined`.
 * @param {string|null|undefined} code
 * @param {Dictionaries|null|undefined} dict
 * @returns {Aircraft|undefined}
 */
export function resolveAircraft(code, dict) {
  const given = str(code)?.trim();
  if (!given) return undefined;
  const [key, value] = dictEntry(isObject(dict) ? dict.aircraft : undefined, given);
  return { code: key, name: str(value) ?? key };
}

/**
 * IATA code → `Place`, partial until hydrated (C‑19, §2.1): `code` plus `cityCode` / `countryCode` from
 * `dictionaries.locations` and `type` (`'city'` when the code is its own city code, else `'airport'`),
 * overlaid with the full `Place` from the optional `places` lookup (function, `Map` or record) when it
 * knows the code — the hydrated `type`, `name`, `tz`, … win, the requested `code` stays. The code is
 * trimmed and, when the sources only know its upper‑case form, upper‑cased. Empty / non‑string codes
 * give `undefined`.
 * @param {string|null|undefined} iata
 * @param {Dictionaries|null|undefined} dict
 * @param {PlacesLookup} [places]
 * @returns {(Partial<Place> & { code: IATA })|undefined}
 */
export function resolvePlace(iata, dict, places) {
  const given = str(iata)?.trim();
  if (!given) return undefined;
  const table = isObject(dict) ? dict.locations : undefined;
  const sourcesFor = (key) => ({ entry: own(table, key), hydrated: lookup(places, key) });
  const knows = (found) => isObject(found.entry) || isObject(found.hydrated);
  // The spelling the sources know the place under: as given first, upper‑cased otherwise.
  let code = given;
  let sources = sourcesFor(given);
  const upper = given.toUpperCase();
  if (!knows(sources) && upper !== given) {
    const upperSources = sourcesFor(upper);
    if (knows(upperSources)) {
      code = upper;
      sources = upperSources;
    }
  }
  const { entry, hydrated } = sources;

  /** @type {Partial<Place> & { code: IATA }} */
  const place = { code };
  if (isObject(entry)) {
    const cityCode = str(entry.cityCode);
    const countryCode = str(entry.countryCode);
    if (cityCode) place.cityCode = cityCode;
    if (countryCode) place.countryCode = countryCode;
  }
  if (isObject(hydrated)) {
    for (const [key, value] of Object.entries(hydrated)) {
      if (value !== undefined && value !== null && key !== '__proto__') place[key] = value;
    }
    place.code = code;
  }
  if (place.type === undefined) place.type = place.cityCode === code ? 'city' : 'airport';
  return place;
}

// ── identifiers (C‑3) ───────────────────────────────────────────────────────────────────────────

/**
 * Response‑scoped wire id → SDK id `"<sessionId>:<id>"` (offers under the search session, segments
 * under the offer id — scopes nest). Without a scope the id is returned as a string; a missing id is
 * the empty string, never the text `"undefined"`. Not idempotent on purpose: the id is taken as a
 * wire id whatever it looks like, so for any non‑empty scope `unscopeId(scopeId(s, id), s)` gives
 * exactly `{ sessionId: s, id }` back.
 * @param {string|number|null|undefined} sessionId
 * @param {string|number|null|undefined} id
 * @returns {string}
 */
export function scopeId(sessionId, id) {
  const scope = sessionId === null || sessionId === undefined ? '' : String(sessionId);
  const local = id === null || id === undefined ? '' : String(id);
  return scope === '' ? local : `${scope}:${local}`;
}

/**
 * SDK id → `{ sessionId, id }`. Without `scope` the split is on the **first** `':'`, so an inner id may
 * itself contain `':'` (`'sess:1:40'` → `{ sessionId: 'sess', id: '1:40' }`; unscope again for the
 * segment) — exact as long as the session id has no `':'` of its own. When the scope is known, pass it:
 * an id that starts with `"<scope>:"` is split right after it, whatever either part contains
 * (`unscopeId('urn:s:7:1', 'urn:s:7')` → `{ sessionId: 'urn:s:7', id: '1' }`); an id outside that scope
 * falls back to the first‑colon split. An id without `':'` gives `sessionId: undefined`; `null` /
 * `undefined` give both fields `undefined`.
 * @param {string|number|null|undefined} id
 * @param {string|number|null} [scope]  The session (or offer) id the id was scoped under, when known
 * @returns {{ sessionId: string|undefined, id: string|undefined }}
 */
export function unscopeId(id, scope) {
  if (id === null || id === undefined) return { sessionId: undefined, id: undefined };
  const text = String(id);
  const known = scope === null || scope === undefined ? '' : String(scope);
  if (known !== '' && text.startsWith(`${known}:`)) {
    return { sessionId: known, id: text.slice(known.length + 1) };
  }
  const at = text.indexOf(':');
  if (at < 0) return { sessionId: undefined, id: text };
  return { sessionId: text.slice(0, at), id: text.slice(at + 1) };
}

/** Wire id as a string (`flightOfferIds` arrive as integers in some examples, C‑35). */
function wireId(v) {
  return v === null || v === undefined ? undefined : String(v);
}

/**
 * Make offer and segment ids unique across several `FlightOffer`s before a multi‑offer pricing / upsell
 * / order request (C‑3, C‑8): offers become `'1'..'n'` in input order, segments are numbered `'1'..'m'`
 * across all offers, and every reference to a segment inside the offer follows —
 * `travelerPricings[].fareDetailsBySegment[].segmentId` (also the example spelling
 * `fareDetailBySegment`, C‑35) and `fareRules.rules[].applicability.segmentIds[]` (order management).
 * References to ids the offer does not define are left alone, as are traveler ids and
 * `upsellFlightOfferIds` (they point into the response the offer came from, not into the request).
 * The input is deep‑copied, never mutated; a single offer is accepted in place of an array; non‑object
 * entries are skipped. `map` relates the new ids to the input in both directions (`RenumberResult`).
 * @param {Record<string, unknown>[]|Record<string, unknown>} rawOffers
 * @returns {RenumberResult}
 */
export function renumberOffers(rawOffers) {
  const input = Array.isArray(rawOffers) ? rawOffers : isObject(rawOffers) ? [rawOffers] : [];
  /** @type {RenumberResult} */
  const result = { offers: [], map: { offers: {}, segments: {}, byIndex: [] } };
  let segmentCounter = 0;
  for (let index = 0; index < input.length; index++) {
    const source = input[index];
    if (!isObject(source)) {
      result.map.byIndex[index] = undefined;
      continue;
    }
    const offer = /** @type {Record<string, any>} */ (clone(source));
    const newOfferId = String(result.offers.length + 1);
    // Old → new segment ids of this offer; a `Map`, so a hostile wire id is only ever a key.
    /** @type {Map<string, string>} */
    const segmentIds = new Map();
    const remap = (v) => {
      const oldId = wireId(v);
      return oldId === undefined ? undefined : segmentIds.get(oldId);
    };
    const itineraries = Array.isArray(offer.itineraries) ? offer.itineraries : [];
    for (const itinerary of itineraries) {
      if (!isObject(itinerary) || !Array.isArray(itinerary.segments)) continue;
      for (const segment of itinerary.segments) {
        if (!isObject(segment)) continue;
        const oldId = wireId(segment.id);
        const newId = String(++segmentCounter);
        // A wire id repeated inside one offer keeps its first target; references cannot tell them apart.
        if (oldId !== undefined && !segmentIds.has(oldId)) segmentIds.set(oldId, newId);
        segment.id = newId;
        result.map.segments[newId] = { index, offerId: newOfferId, id: oldId };
      }
    }
    const pricings = Array.isArray(offer.travelerPricings) ? offer.travelerPricings : [];
    for (const pricing of pricings) {
      if (!isObject(pricing)) continue;
      for (const key of ['fareDetailsBySegment', 'fareDetailBySegment']) {
        const details = pricing[key];
        if (!Array.isArray(details)) continue;
        for (const detail of details) {
          if (!isObject(detail)) continue;
          const mapped = remap(detail.segmentId);
          if (mapped !== undefined) detail.segmentId = mapped;
        }
      }
    }
    const rules =
      isObject(offer.fareRules) && Array.isArray(offer.fareRules.rules)
        ? offer.fareRules.rules
        : [];
    for (const rule of rules) {
      const applicability = isObject(rule) ? rule.applicability : undefined;
      if (!isObject(applicability) || !Array.isArray(applicability.segmentIds)) continue;
      applicability.segmentIds = applicability.segmentIds.map((v) => remap(v) ?? v);
    }
    result.map.offers[newOfferId] = { index, id: wireId(offer.id) };
    result.map.byIndex[index] = { id: newOfferId, segments: record([...segmentIds]) };
    offer.id = newOfferId;
    result.offers.push(offer);
  }
  return result;
}

// ── errors (C‑5, C‑25, §3.16) ───────────────────────────────────────────────────────────────────

/** Amadeus body member → SDK path segment (outside `flightOffers`, whose wire names are kept). */
const SEGMENT_RENAMES = Object.freeze({
  originDestinations: 'slices',
  flightOffers: 'offers',
  originLocationCode: 'origin',
  destinationLocationCode: 'destination',
  dateOfBirth: 'dob',
  expiryDate: 'expiry',
  issuanceDate: 'issueDate',
  issuanceCountry: 'issuingCountry',
  documentType: 'type',
  travelerType: 'type',
  emailAddress: 'email',
  countryCallingCode: 'countryCode',
  deviceType: 'type',
  phones: 'phone',
  contacts: 'contact',
  loyaltyPrograms: 'loyalty',
  programOwner: 'airline',
  cityName: 'city',
  stateName: 'state',
  companyName: 'company',
});

/** Members of `originDestinations[].departureDateTimeRange` → `SliceRequest` fields (§3.1). */
const DATE_RANGE_RENAMES = Object.freeze({
  date: 'date',
  time: 'timeWindow.from',
  timeWindow: 'timeWindow',
  dateWindow: 'flexDays',
});

/**
 * Members of the POST search body with a direct `SearchParams` counterpart (§3.1): wire path, SDK
 * path, and whether a following index is kept (lists).
 * @type {ReadonlyArray<readonly [string, string, boolean]>}
 */
const SEARCH_BODY_PATHS = Object.freeze([
  ['searchCriteria/flightFilters/cabinRestrictions', 'cabin', false],
  ['searchCriteria/flightFilters/connectionRestriction/maxNumberOfConnections', 'maxStops', false],
  [
    'searchCriteria/flightFilters/carrierRestrictions/includedCarrierCodes',
    'airlines.include',
    true,
  ],
  [
    'searchCriteria/flightFilters/carrierRestrictions/excludedCarrierCodes',
    'airlines.exclude',
    true,
  ],
  ['searchCriteria/pricingOptions/refundableFare', 'refundableOnly', false],
  ['searchCriteria/pricingOptions/includedCheckedBagsOnly', 'baggageIncluded', false],
  ['currencyCode', 'currency', false],
]);

/** GET query parameter → SDK `SearchParams` path (`fromIssue` on `source.parameter`). */
const PARAMETER_PATHS = Object.freeze({
  originLocationCode: 'slices[0].origin',
  destinationLocationCode: 'slices[0].destination',
  departureDate: 'slices[0].date',
  returnDate: 'slices[1].date',
  adults: 'passengers.adults',
  children: 'passengers.children',
  infants: 'passengers.infants',
  travelClass: 'cabin',
  currencyCode: 'currency',
  nonStop: 'directOnly',
  includedAirlineCodes: 'airlines.include',
  excludedAirlineCodes: 'airlines.exclude',
  maxPrice: 'maxPrice',
  max: 'limit',
});

const INDEX_RE = /^\d+$/;

/**
 * Amadeus JSON pointer into the request body → SDK dotted path (§3.16), so a server‑side issue lands on
 * the field the SDK model calls it (`/originDestinations/0/originLocationCode` → `slices[0].origin`,
 * `/data/travelers/1/documents/0/expiryDate` → `travelers[1].documents[0].expiry`). The leading `data`
 * wrapper is dropped, indices become `[n]`, and Amadeus members take their SDK names:
 * - travelers: `name/*` is flattened (`travelers[0].firstName`), `contact/phones/0/*` and
 *   `contact/emailAddress` are the traveler's own `phone.*` / `email` (C‑25, §3.10), `dateOfBirth` →
 *   `dob`, document and loyalty members as in §3.10 (`loyaltyPrograms/0/id` → `loyalty[0].number`);
 * - contacts: the first entry is the SDK `contact` itself (`/data/contacts/0/phones/0/number` →
 *   `contact.phone.number`, `address/lines/0` → `address.line1`, `cityName` → `city`); later entries
 *   keep their index (`contact[1]`, the invoice contact);
 * - search body: `departureDateTimeRange/date|time|dateWindow` → `date` / `timeWindow.from` /
 *   `flexDays`, and the criteria with a `SearchParams` counterpart (`cabin`, `maxStops`,
 *   `airlines.include|exclude`, `refundableOnly`, `baggageIncluded`, `currency`);
 * - `flightOffers/n/…` → `offers[n].…` with the wire names untouched (they index `Offer.raw`).
 * Unknown members are kept as they are. `undefined` for an empty, wrapper‑only or non‑string pointer.
 * @param {string|null|undefined} pointer
 * @returns {string|undefined}
 */
export function pointerToSdkPath(pointer) {
  if (typeof pointer !== 'string' || pointer === '') return undefined;
  const segments = pointer
    .replace(/^#/, '')
    .split('/')
    .filter((s) => s !== '')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (segments[0] === 'data') segments.shift();
  if (segments.length === 0) return undefined;

  const wirePath = segments.join('/');
  for (const [wire, sdk, list] of SEARCH_BODY_PATHS) {
    if (wirePath !== wire && !wirePath.startsWith(`${wire}/`)) continue;
    const next = segments[wire.split('/').length];
    return list && next !== undefined && INDEX_RE.test(next) ? `${sdk}[${next}]` : sdk;
  }

  /** @type {string[]} */
  const tokens = [];
  let raw = false; // inside `flightOffers`: wire names are kept
  let parent = ''; // the last named wire segment
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const next = segments[i + 1];
    if (INDEX_RE.test(segment)) {
      // SDK `Contact` and `Phone` are single objects: the first wire entry is the object itself.
      const single = !raw && segment === '0' && (parent === 'contacts' || parent === 'phones');
      if (!single) tokens.push(`[${segment}]`);
      continue;
    }
    if (raw) {
      tokens.push(segment);
      continue;
    }
    const ofTraveler = segments[i - 2] === 'travelers' && INDEX_RE.test(segments[i - 1] ?? '');
    const previous = parent;
    parent = segment;
    if (segment === 'departureDateTimeRange') continue;
    if (ofTraveler && segment === 'name') continue;
    if (ofTraveler && segment === 'contact' && (next === 'phones' || next === 'emailAddress')) {
      continue;
    }
    if (segment === 'lines' && previous === 'address' && INDEX_RE.test(next ?? '')) {
      tokens.push(`line${Number(next) + 1}`);
      i += 1;
      continue;
    }
    if (segment === 'flightOffers') raw = true;
    if (previous === 'departureDateTimeRange') {
      tokens.push(own(DATE_RANGE_RENAMES, segment) ?? segment);
    } else if (previous === 'loyaltyPrograms' && segment === 'id') {
      tokens.push('number');
    } else {
      tokens.push(own(SEGMENT_RENAMES, segment) ?? segment);
    }
  }
  let path = '';
  for (const token of tokens) path += token.startsWith('[') || path === '' ? token : `.${token}`;
  return path === '' ? undefined : path;
}

/** Amadeus `Issue.code` (int64, sometimes a numeric string) → number, else the string, else undefined. */
function issueCode(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') {
    const text = v.trim();
    if (text === '') return undefined;
    return /^\d+$/.test(text) ? Number(text) : text;
  }
  return undefined;
}

/**
 * One Amadeus `Issue` → `WireIssue`: numeric `code` (numbers and numeric strings alike), `status`
 * (the issue's own, else `httpStatus`), `title` / `detail`, the SDK‑rebased `path` (`source.pointer`
 * through `pointerToSdkPath`, else `source.parameter` mapped to the `SearchParams` field it names) and
 * `example`. Non‑object input gives an issue with every field `undefined` except `status`.
 * @param {Issue|Record<string, unknown>|null|undefined} issue
 * @param {{ httpStatus?: number }} [options]
 * @returns {WireIssue}
 */
export function fromIssue(issue, options = {}) {
  const o = isObject(options) ? options : {};
  const i = isObject(issue) ? issue : {};
  const source = isObject(i.source) ? i.source : {};
  const pointer = str(source.pointer);
  const parameter = str(source.parameter);
  const status = num(i.status) ?? num(o.httpStatus);
  return {
    code: issueCode(i.code),
    status: status === undefined ? undefined : Math.trunc(status),
    title: str(i.title),
    detail: str(i.detail),
    path:
      pointerToSdkPath(pointer) ??
      (parameter ? (own(PARAMETER_PATHS, parameter) ?? parameter) : undefined),
    pointer,
    parameter,
    example: str(source.example),
  };
}

/** Amadeus codes answered with `ValidationError` (C‑5, all HTTP 400). */
const VALIDATION_CODES = new Set([425, 477, 572, 2668, 2781, 4926, 9880, 10661, 32171]);

/** The "no upsell available" code (C‑5, C‑20): an empty result, not a failure. */
const NO_UPSELL_CODE = 39397;

/**
 * Canonical SDK code for an HTTP status, as `ApiError` derives it (`400` → `BAD_REQUEST`, `0` →
 * `API_ERROR`), without duplicating that table here.
 * @param {number} status
 * @returns {string}
 */
function codeForStatus(status) {
  return new ApiError('', { status, at: 0 }).code;
}

/** HTTP status as a non‑negative integer; `0` (unknown) for anything else. */
function httpStatusOf(v) {
  const n = num(v);
  return n !== undefined && n >= 0 ? Math.trunc(n) : 0;
}

/**
 * @typedef {Object} CodeMapping
 * @property {typeof ValidationError | typeof ApiError} ErrorClass
 * @property {string} code                     Canonical SDK code for `Problem.code`
 * @property {Record<string, unknown>} fields  Class‑specific constructor options
 * @property {boolean} [retryable]             Set only when the C‑5 table overrides the class default
 * @property {boolean} [empty]
 */

/**
 * The C‑5 table: Amadeus code → SDK class and options. `status` only matters for the default code.
 * @param {number|string|undefined} code
 * @param {number} status
 * @returns {CodeMapping|undefined}
 */
function mappingFor(code, status) {
  if (typeof code !== 'number') return undefined;
  if (VALIDATION_CODES.has(code)) {
    return { ErrorClass: ValidationError, code: 'VALIDATION_FAILED', fields: {} };
  }
  switch (code) {
    case 37200:
      return { ErrorClass: PriceChangedError, code: 'PRICE_CHANGED', fields: {} };
    case 34651:
      return {
        ErrorClass: OfferUnavailableError,
        code: 'SOLD_OUT',
        fields: { reason: 'sold_out' },
      };
    case 34107:
      return {
        ErrorClass: OfferUnavailableError,
        code: 'OFFER_WITHDRAWN',
        fields: { reason: 'withdrawn' },
      };
    case 38034:
      // "One or more services are not available": asking again for the same extra cannot succeed, so
      // retryability is left to the HTTP status (400 → not retryable).
      return { ErrorClass: ApiError, code: 'SERVICE_UNAVAILABLE', fields: {} };
    case 1304:
      return { ErrorClass: PaymentError, code: 'PAYMENT_DECLINED', fields: { reason: 'declined' } };
    case 34733:
      return {
        ErrorClass: PaymentError,
        code: 'PAYMENT_GATEWAY_ERROR',
        fields: { reason: 'gateway' },
      };
    case 9112:
      return { ErrorClass: BookingError, code: 'BOOKING_FAILED', fields: { stage: 'ticketing' } };
    case 36870:
      return { ErrorClass: BookingError, code: 'BOOKING_FAILED', fields: { stage: 'create' } };
    case NO_UPSELL_CODE:
      return { ErrorClass: NotFoundError, code: 'NOT_FOUND', fields: {}, empty: true };
    case 1797:
      return { ErrorClass: NotFoundError, code: 'NOT_FOUND', fields: {} };
    case 2552:
      return { ErrorClass: ConflictError, code: 'CONFLICT', fields: {}, retryable: true };
    case 141:
      return { ErrorClass: ApiError, code: codeForStatus(status), fields: {}, retryable: true };
    default:
      return undefined;
  }
}

/**
 * Amadeus `errors[]` (`Error_400` … `Error_500`, `application/vnd.amadeus+json`) → RFC 9457 `Problem`
 * plus the SDK error to raise, per the C‑5 table: 400 codes 425 / 477 / 572 / 2668 / 2781 / 4926 /
 * 9880 / 10661 / 32171 → `ValidationError` (issue paths from `source.pointer` / `source.parameter`);
 * 37200 → `PriceChangedError`; 34651 → `OfferUnavailableError{sold_out}`; 34107 →
 * `OfferUnavailableError{withdrawn}`; 38034 → `ApiError{SERVICE_UNAVAILABLE}`; 1304 →
 * `PaymentError{declined}`; 34733 → `PaymentError{gateway}`; 9112 → `BookingError{ticketing}`; 36870 →
 * `BookingError{create}`; 39397 → `NotFoundError` with `empty: true` (no upsell); 1797 →
 * `NotFoundError`; 2552 → retryable `ConflictError`; 141 → retryable `ApiError`; any other code →
 * `ApiError` whose code and retryability follow the HTTP status (5xx / 408 / 425 / 429 retryable, a
 * 4xx never). Codes may be numbers or numeric strings; the first issue carrying a mapped code decides,
 * the first issue that has any text supplies `title` / `detail`. The problem is `about:blank` typed
 * with `status` ← `httpStatus` (else the envelope's own `status`, else the first issue's), `code` ←
 * canonical SDK code, `errors` ← the issues verbatim, `requestId` when given (option, else envelope),
 * and — as extension members, so `errorFromProblem(problem)` (the facade path) yields the same error —
 * the class‑specific `reason` / `stage` and `retryable` where the table overrides the class default.
 * The input may be the array, the `{ errors }` envelope (also a problem document carrying the `errors`
 * extension) or a single issue. Nothing is thrown or constructed here: callers do
 * `new ErrorClass(...errorArgs)`.
 * @param {Issue[]|{ errors?: Issue[] }|Issue|null|undefined} errors
 * @param {{ httpStatus?: number, requestId?: string }} [options]
 * @returns {IssueMapping}
 */
export function fromIssueArray(errors, options = {}) {
  const o = isObject(options) ? options : {};
  const envelope = isObject(errors) && Array.isArray(errors.errors) ? errors : undefined;
  const list = Array.isArray(errors) ? errors : envelope ? envelope.errors : [errors];
  const raw = /** @type {Issue[]} */ (list.filter(isObject));
  const httpStatus = num(o.httpStatus) ?? num(envelope?.status);
  const issues = raw.map((issue) => fromIssue(issue, { httpStatus }));
  const first = issues[0];
  const status = httpStatusOf(httpStatus ?? first?.status);
  const requestId = str(o.requestId) ?? str(envelope?.requestId);

  /** @type {CodeMapping|undefined} */
  let mapping;
  for (const issue of issues) {
    mapping = mappingFor(issue.code, status);
    if (mapping) break;
  }
  if (!mapping) mapping = { ErrorClass: ApiError, code: codeForStatus(status), fields: {} };

  const worded = issues.find((issue) => issue.title !== undefined || issue.detail !== undefined);
  const title = worded?.title ?? worded?.detail ?? 'Request failed';
  const message = worded?.detail ?? worded?.title ?? 'Request failed';
  /** @type {Problem} */
  const problem = { type: 'about:blank', title, status, code: mapping.code };
  if (worded?.detail && worded.detail !== title) problem.detail = worded.detail;
  // Class‑specific fields travel as extension members too, so `errorFromProblem(problem)` (the facade
  // path) rebuilds the very same error: `reason` for offer / payment errors, `stage` for booking ones,
  // `retryable` where the table overrides the class default.
  Object.assign(problem, mapping.fields);
  if (mapping.retryable !== undefined) problem.retryable = mapping.retryable;
  problem.errors = raw;
  if (requestId) problem.requestId = requestId;

  /** @type {Record<string, unknown>} */
  let errorOptions;
  if (mapping.ErrorClass === ValidationError) {
    /** @type {ValidationIssue[]} */
    const validationIssues = issues.map((issue) => {
      /** @type {Record<string, unknown>} */
      const params = {};
      if (issue.status !== undefined) params.status = issue.status;
      if (issue.example !== undefined) params.example = issue.example;
      if (issue.pointer !== undefined) params.pointer = issue.pointer;
      if (issue.parameter !== undefined) params.parameter = issue.parameter;
      return {
        path: issue.path ?? '',
        code: issue.code === undefined ? 'invalid' : String(issue.code),
        message: issue.detail ?? issue.title ?? 'Invalid request',
        params,
      };
    });
    errorOptions = {
      code: mapping.code,
      issues: validationIssues,
      requestId,
      details: { problem, status },
    };
  } else {
    errorOptions = {
      code: mapping.code,
      status: status || undefined,
      problem,
      issues: raw,
      requestId,
      ...mapping.fields,
    };
    if (mapping.retryable !== undefined) errorOptions.retryable = mapping.retryable;
  }
  if (errorOptions.requestId === undefined) delete errorOptions.requestId;

  return {
    problem,
    ErrorClass: mapping.ErrorClass,
    errorArgs: [message, errorOptions],
    empty: mapping.empty === true,
    issues,
  };
}

/**
 * `warnings[]` of a successful response (`Issue`‑shaped) → human‑readable strings for
 * `SearchSession.meta.warnings` / `Booking.warnings` (C‑5): `"<title>: <detail>"`, or whichever of the
 * two exists, or the bare code; plain strings pass through; empty entries and non‑arrays give nothing.
 * @param {(Issue|string)[]|null|undefined} warnings
 * @returns {string[]}
 */
export function fromWarnings(warnings) {
  if (!Array.isArray(warnings)) return [];
  /** @type {string[]} */
  const out = [];
  for (const warning of warnings) {
    if (typeof warning === 'string') {
      if (warning.trim() !== '') out.push(warning.trim());
      continue;
    }
    if (!isObject(warning)) continue;
    const title = str(warning.title)?.trim();
    const detail = str(warning.detail)?.trim();
    if (title && detail && title !== detail) out.push(`${title}: ${detail}`);
    else if (detail || title) out.push(/** @type {string} */ (detail || title));
    else if (warning.code !== undefined && warning.code !== null) out.push(String(warning.code));
  }
  return out;
}

/**
 * Tolerant getter for the spec's inconsistent spellings (C‑35): the value of the first own key of `obj`
 * that is not `undefined` (`readEither(order, 'ticketingAgreement', 'ticketingAggreement')`,
 * `readEither(tp, 'fareDetailsBySegment', 'fareDetailBySegment')`), else `undefined`. The preferred
 * (schema) spelling goes first; `null` counts as a value. The keys may also be given as one array.
 * Prototype members are never read, and arrays / primitives have no keys to read.
 * @template T
 * @param {Record<string, T>|null|undefined} obj
 * @param {...(string|string[])} keys
 * @returns {T|undefined}
 */
export function readEither(obj, ...keys) {
  if (!isObject(obj)) return undefined;
  for (const key of keys.flat()) {
    if (typeof key !== 'string') continue;
    const value = own(obj, key);
    if (value !== undefined) return /** @type {T} */ (value);
  }
  return undefined;
}
