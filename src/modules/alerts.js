/**
 * Alerts module of the Wayfarer SDK (docs/api/09-account.md §3, docs/BACKEND-MAPPING.md §2.10; every
 * route is backend‑defined, none is Amadeus‑shaped): the price alerts of the signed‑in customer
 * (create, list, read, patch, pause / resume, delete, observed price history), the client‑side
 * `forSearch` lookup ("is this search already tracked?", comparing normalised params by route, dates,
 * travelers and cabin), e‑mail‑only alerts for anonymous visitors (`createGuest`, and the token
 * based `unsubscribe` behind the link of an alert e‑mail), saved searches (`run` hands the saved
 * params to `ctx.modules.search.create`) and favourite routes / offers. It owns the `alerts` slice
 * `{ items, savedSearches, favorites, loaded }` — memory only, never persisted — and drops it
 * (aborting what is in flight) when the signed‑in user changes. It must not: reach the network
 * other than through `ctx.http` and the `alerts.*` endpoint keys, import another domain module
 * (`search` is reached through `ctx.modules` at call time), keep module‑level mutable state, start
 * timers, log through `console`, keep the e‑mail address or the token of a guest alert anywhere, or
 * throw anything but the classes of `errors/index.js`.
 */

import {
  AbortError,
  ApiError,
  NotFoundError,
  UnsupportedError,
  ValidationError,
} from '../errors/index.js';
import { addDays, today as todayIn } from '../utils/datetime.js';
import { clone, deepEqual, deepFreeze, isPlainObject, stableStringify } from '../utils/object.js';
import { isEmail, isIata } from '../utils/validation.js';

/** @typedef {import('../types.js').DateStr} DateStr */
/** @typedef {import('../types.js').DateTime} DateTime */
/** @typedef {import('../types.js').IATA} IATA */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').PriceAlert} PriceAlert */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').SavedSearch} SavedSearch */
/** @typedef {import('../types.js').SearchParams} SearchParams */
/** @typedef {import('../types.js').SearchSession} SearchSession */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */

/**
 * The route form of `PriceAlert['params']`: a city pair watched over a range of departure dates.
 * @typedef {{ origin: IATA, destination: IATA, dateRange: { from: DateStr, to: DateStr } }} RouteWatch
 */

/** What an alert watches: a whole search, or a route over a date range. @typedef {SearchParams|RouteWatch} AlertParams */

/** @typedef {'email'|'push'|'sms'} AlertChannel */
/** @typedef {'instant'|'daily'|'weekly'} AlertFrequency */

/**
 * Input of `alerts.create`.
 * @typedef {Object} AlertInput
 * @property {AlertParams} params            what to watch; may be the current `SearchParams`
 * @property {Money} [targetPrice]           notify once the price is at or below this
 * @property {AlertChannel[]} [channels]     where to notify (the backend picks a default)
 * @property {AlertFrequency} [frequency]    how often to notify (the backend picks a default)
 */

/**
 * What `alerts.update` accepts: any of the fields below (`targetPrice: null` clears the target).
 * @typedef {Object} AlertPatch
 * @property {AlertParams} [params]
 * @property {Money|null} [targetPrice]
 * @property {AlertChannel[]} [channels]
 * @property {AlertFrequency} [frequency]
 * @property {boolean} [active]  `false` pauses the alert, `true` resumes it
 */

/** One observed price of an alert (`alerts.history`). @typedef {{ date: DateStr, price: Money }} PricePoint */

/** A city pair. @typedef {{ origin: IATA, destination: IATA }} Route */

/**
 * A favourite (`alerts.favorites.*`): a route, or an offer whose route is kept once it expired.
 * @typedef {Object} Favorite
 * @property {string} id            favourite id
 * @property {'offer'|'route'} type what was favourited
 * @property {Route} [route]        the city pair (kept when the offer is gone)
 * @property {string} [offerId]     the favourited offer, while the backend still knows it
 * @property {boolean} [expired]    the offer expired: only the route is left
 * @property {Money} [price]        price of the offer when it was saved
 * @property {DateTime} [expiresAt] when the favourited offer stops being bookable
 * @property {DateTime} [createdAt] creation time
 */

/**
 * State of the `alerts` slice (docs/README.md §5). `loaded` is an addition of this module: whether
 * `items` holds the full list of the signed‑in customer (then `list()` answers from the store).
 * @typedef {Object} AlertsState
 * @property {ReadonlyArray<Readonly<PriceAlert>>} items
 * @property {ReadonlyArray<Readonly<SavedSearch>>} savedSearches
 * @property {ReadonlyArray<Readonly<Favorite>>} favorites
 * @property {boolean} loaded
 */

/**
 * Payload of `alerts:changed`.
 * @typedef {Object} AlertsChange
 * @property {'created'|'updated'|'paused'|'resumed'|'removed'} reason
 * @property {string} id            the alert concerned
 * @property {PriceAlert} [alert]   the alert after the change (absent once removed)
 */

/**
 * Public API of the module (`client.alerts`).
 * @typedef {Object} AlertsApi
 * @property {(input: AlertInput, opts?: RequestOpts) => Promise<PriceAlert>} create
 * @property {(input: { email: string, params: AlertParams, targetPrice?: Money, consent: true }, opts?: RequestOpts) => Promise<{ id: string, verifyRequired: boolean }>} createGuest
 * @property {(token: string, opts?: RequestOpts) => Promise<void>} unsubscribe
 * @property {(options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<PriceAlert[]>} list
 * @property {(id: string, opts?: RequestOpts) => Promise<PriceAlert>} get
 * @property {(id: string, patch: AlertPatch, opts?: RequestOpts) => Promise<PriceAlert>} update
 * @property {(id: string, opts?: RequestOpts) => Promise<PriceAlert>} pause
 * @property {(id: string, opts?: RequestOpts) => Promise<PriceAlert>} resume
 * @property {(id: string, opts?: RequestOpts) => Promise<void>} remove
 * @property {(id: string, opts?: RequestOpts) => Promise<PricePoint[]>} history
 * @property {(params: AlertParams) => PriceAlert|null} forSearch
 * @property {{
 *   save: (params: SearchParams, options?: { name?: string }, opts?: RequestOpts) => Promise<SavedSearch>,
 *   list: (opts?: RequestOpts) => Promise<SavedSearch[]>,
 *   remove: (id: string, opts?: RequestOpts) => Promise<void>,
 *   run: (id: string, opts?: RequestOpts) => Promise<SearchSession>,
 * }} savedSearches
 * @property {{
 *   add: (target: string | { route: Route|string } | { offerId: string }, opts?: RequestOpts) => Promise<Favorite>,
 *   list: (opts?: RequestOpts) => Promise<Favorite[]>,
 *   remove: (id: string, opts?: RequestOpts) => Promise<void>,
 * }} favorites
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'alerts';
/** Tag of the `/v1/me/…` requests: aborted when the signed‑in user changes and by `destroy()`. */
const TAG = 'alerts';
/** Tag of the guest requests (`createGuest`, `unsubscribe`): only `destroy()` aborts them. */
const PUBLIC_TAG = 'alerts.public';

const CHANNELS = Object.freeze(['email', 'push', 'sms']);
const FREQUENCIES = Object.freeze(['instant', 'daily', 'weekly']);
const CABINS = Object.freeze(['economy', 'premium_economy', 'business', 'first']);
const TRIP_TYPES = Object.freeze(['one_way', 'round_trip', 'multi_city']);
/** Members of `PaxCounts` that count travelers. */
const COUNT_KEYS = Object.freeze([
  'adults',
  'children',
  'infants',
  'infantsSeated',
  'youth',
  'seniors',
]);
/** `PriceAlert` fields the backend owns: dropped from an `update` body. */
const ALERT_SERVER_KEYS = Object.freeze([
  'id',
  'createdAt',
  'updatedAt',
  'lastPrice',
  'lowestPrice',
  'raw',
]);
/** Keys that can never name a field (prototype‑pollution vectors). */
const UNSAFE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

const MAX_NAME_LENGTH = 80;
const MAX_TOKEN_LENGTH = 2048;
const MAX_OFFER_ID_LENGTH = 256;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const AMOUNT_RE = /^\d+(\.\d+)?$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
/** `DEL-BOM`, the string form of a route. */
const ROUTE_RE = /^\s*([A-Za-z]{3})\s*[-–>]+\s*([A-Za-z]{3})\s*$/;

/** @type {Readonly<AlertsState>} */
const INITIAL = Object.freeze({
  items: Object.freeze([]),
  savedSearches: Object.freeze([]),
  favorites: Object.freeze([]),
  loaded: false,
});

// ── small helpers (pure) ─────────────────────────────────────────────────────────────────────────

/** @param {object} o @param {string} key @returns {boolean} */
function hasOwn(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {unknown} v @returns {string|undefined} the trimmed string, `undefined` when blank */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {string|undefined} an id: a non‑blank string or a finite number */
function idOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return str(v);
}

/**
 * One issue; like `utils/validation.js`, the message is the i18n key `validation.<code>`.
 * @param {string} path @param {string} code @param {object} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, params) {
  /** @type {ValidationIssue} */
  const out = { path, code, message: `validation.${code}` };
  if (params !== undefined) out.params = params;
  return out;
}

/** @param {string} message @param {ValidationIssue[]} issues @returns {ValidationError} */
function invalid(message, issues) {
  return new ValidationError(message, { issues });
}

/** The backend answered `2xx` with something that is not the documented shape. @param {string} what */
function malformed(what) {
  return new ApiError(`The alerts backend returned a malformed ${what}`, {
    code: 'INVALID_RESPONSE',
    status: 502,
    retryable: false,
  });
}

/**
 * A required object argument.
 * @param {unknown} value @param {string} name
 * @returns {Record<string, any>}
 * @throws {ValidationError}
 */
function requireObject(value, name) {
  if (!isPlainObject(value)) {
    throw invalid(`${name} must be an object`, [issue(name, 'type', { expected: 'object' })]);
  }
  return value;
}

/**
 * An optional object argument (`undefined` / `null` → `{}`).
 * @param {unknown} value @param {string} name
 * @returns {Record<string, any>}
 * @throws {ValidationError}
 */
function optionalObject(value, name) {
  if (value === undefined || value === null) return {};
  return requireObject(value, name);
}

/** @param {unknown} value @param {string} name @returns {string} @throws {ValidationError} */
function requireId(value, name) {
  const id = idOf(value);
  if (!id) throw invalid(`${name} is required`, [issue(name, 'required')]);
  return id;
}

/** @param {unknown} v @returns {v is string} a real calendar date written `YYYY-MM-DD` */
function isDateStr(v) {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return (
    dt.getUTCFullYear() === Number(m[1]) &&
    dt.getUTCMonth() === Number(m[2]) - 1 &&
    dt.getUTCDate() === Number(m[3])
  );
}

/** @param {unknown} v @returns {unknown} a place code trimmed and upper‑cased; non‑strings as given */
function codeOf(v) {
  return typeof v === 'string' ? v.trim().toUpperCase() : v;
}

/** @param {unknown} v @returns {unknown} a string trimmed; anything else as given */
function trimmed(v) {
  return typeof v === 'string' ? v.trim() : v;
}

/**
 * A passenger count as given: missing → `fallback`, digit strings → numbers, anything else is kept
 * so that validation can name it.
 * @param {unknown} v @param {number} fallback
 * @returns {unknown}
 */
function countOf(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
  return v;
}

/**
 * A deep, unfrozen copy of `input` without `keys` and without the unsafe keys.
 * @param {object} input @param {readonly string[]} [keys]
 * @returns {Record<string, any>}
 */
function copyWithout(input, keys = []) {
  /** @type {Record<string, any>} */
  const out = clone(input);
  for (const key of [...keys, ...UNSAFE_KEYS]) delete out[key];
  return out;
}

// ── what an alert watches (pure) ─────────────────────────────────────────────────────────────────

/**
 * The form of a `params` value: a search (it has `slices`), a route over a date range, or neither.
 * @param {unknown} p
 * @returns {'search'|'route'|null}
 */
function watchKind(p) {
  if (!isPlainObject(p)) return null;
  if (Array.isArray(p.slices)) return 'search';
  if (p.dateRange !== undefined || p.origin !== undefined || p.destination !== undefined) {
    return 'route';
  }
  return null;
}

/**
 * A cabin in canonical spelling (`Premium Economy` → `premium_economy`); missing → `economy`,
 * anything that is no string is kept so that validation can name it.
 * @param {unknown} v
 * @returns {unknown}
 */
function cabinOf(v) {
  if (v === undefined || v === null) return 'economy';
  if (typeof v !== 'string') return v;
  const name = v.trim().toLowerCase();
  return name === '' ? 'economy' : name.replace(/[\s-]+/g, '_');
}

/** `TripType` implied by a slice list. @param {unknown[]} slices @returns {string} */
function inferTripType(slices) {
  if (slices.length <= 1) return 'one_way';
  const [a, b] = /** @type {Record<string, any>[]} */ (slices);
  const mirrored =
    slices.length === 2 &&
    isPlainObject(a) &&
    isPlainObject(b) &&
    b.origin === a.destination &&
    b.destination === a.origin;
  return mirrored ? 'round_trip' : 'multi_city';
}

/**
 * `SearchParams` in the canonical spelling the comparison and the backend need: place codes
 * upper‑cased, dates trimmed, passenger counts as numbers with the defaults of `search.normalize`
 * (one adult unless youth / seniors travel), cabin lower‑cased (default `economy`), trip type taken
 * from the slices when absent, multi‑city legs in chronological order. Every other member
 * (filters, currency, …) is copied as given. Never mutates its input and never throws; what is
 * wrong stays wrong for the validation to name.
 * @param {Record<string, any>} p
 * @returns {Record<string, any>}
 */
function normalizeSearch(p) {
  const out = copyWithout(p);
  out.slices = (Array.isArray(p.slices) ? p.slices : []).map((s) => {
    if (!isPlainObject(s)) return s;
    const slice = copyWithout(s);
    slice.origin = codeOf(s.origin);
    slice.destination = codeOf(s.destination);
    slice.date = trimmed(s.date);
    return slice;
  });
  const pax = isPlainObject(p.passengers) ? p.passengers : {};
  const otherAdults = ['youth', 'seniors'].some((key) => {
    const count = countOf(pax[key], 0);
    return typeof count === 'number' && count > 0;
  });
  /** @type {Record<string, any>} */
  const passengers = {
    adults: countOf(pax.adults, otherAdults ? 0 : 1),
    children: countOf(pax.children, 0),
    infants: countOf(pax.infants, 0),
  };
  for (const key of ['infantsSeated', 'youth', 'seniors']) {
    const value = countOf(pax[key], 0);
    if (value !== 0) passengers[key] = value;
  }
  if (Array.isArray(pax.childAges) && pax.childAges.length > 0) {
    passengers.childAges = [...pax.childAges];
  }
  out.passengers = passengers;
  out.cabin = cabinOf(p.cabin);
  const given = typeof p.tripType === 'string' ? p.tripType.trim().toLowerCase() : '';
  out.tripType = TRIP_TYPES.includes(given) ? given : inferTripType(out.slices);
  if (
    out.tripType === 'multi_city' &&
    out.slices.every((/** @type {unknown} */ s) => isPlainObject(s) && isDateStr(s.date))
  ) {
    out.slices = out.slices
      .map((/** @type {Record<string, any>} */ slice, /** @type {number} */ at) => ({ slice, at }))
      .sort((/** @type {any} */ a, /** @type {any} */ b) =>
        a.slice.date < b.slice.date ? -1 : a.slice.date > b.slice.date ? 1 : a.at - b.at
      )
      .map((/** @type {any} */ entry) => entry.slice);
  }
  return out;
}

/**
 * A `RouteWatch` in canonical spelling (codes upper‑cased, dates trimmed); other members as given.
 * @param {Record<string, any>} p
 * @returns {Record<string, any>}
 */
function normalizeRoute(p) {
  const out = copyWithout(p);
  out.origin = codeOf(p.origin);
  out.destination = codeOf(p.destination);
  if (isPlainObject(p.dateRange)) {
    out.dateRange = { from: trimmed(p.dateRange.from), to: trimmed(p.dateRange.to) };
  }
  return out;
}

/**
 * The canonical copy of a `params` value with its form; `null` when it is no object.
 * @param {unknown} params
 * @returns {{ kind: 'search'|'route', value: Record<string, any> }|null}
 */
function normalizeWatch(params) {
  if (!isPlainObject(params)) return null;
  return watchKind(params) === 'route'
    ? { kind: 'route', value: normalizeRoute(params) }
    : { kind: 'search', value: normalizeSearch(params) };
}

/**
 * @param {unknown} code @param {string} path @param {ValidationIssue[]} issues
 * @returns {boolean} whether `code` is an IATA place code (an issue is pushed when it is not)
 */
function checkPlace(code, path, issues) {
  if (code === undefined || code === null || code === '') {
    issues.push(issue(path, 'required'));
    return false;
  }
  if (!isIata(code)) {
    issues.push(issue(path, 'iata'));
    return false;
  }
  return true;
}

/**
 * Issues of a canonical search: slices (places, real dates that are not over yet and do not go
 * back in time), passenger counts, cabin.
 * @param {Record<string, any>} n  output of `normalizeSearch`
 * @param {string} prefix          path of the value (`params`)
 * @param {DateStr} earliest       first date that may still depart somewhere
 * @returns {ValidationIssue[]}
 */
function searchIssues(n, prefix, earliest) {
  /** @type {ValidationIssue[]} */
  const issues = [];
  if (n.slices.length === 0) issues.push(issue(`${prefix}.slices`, 'required'));
  let previous = '';
  n.slices.forEach((/** @type {unknown} */ s, /** @type {number} */ i) => {
    const at = `${prefix}.slices[${i}]`;
    if (!isPlainObject(s)) {
      issues.push(issue(at, 'type', { expected: 'object' }));
      return;
    }
    const origin = checkPlace(s.origin, `${at}.origin`, issues);
    const destination = checkPlace(s.destination, `${at}.destination`, issues);
    if (origin && destination && s.origin === s.destination) {
      issues.push(issue(`${at}.destination`, 'sameAirport'));
    }
    if (s.date === undefined || s.date === null || s.date === '') {
      issues.push(issue(`${at}.date`, 'required'));
    } else if (!isDateStr(s.date)) {
      issues.push(issue(`${at}.date`, 'date'));
    } else {
      if (s.date < earliest) issues.push(issue(`${at}.date`, 'future', { min: earliest }));
      else if (previous !== '' && s.date < previous) issues.push(issue(`${at}.date`, 'dateOrder'));
      previous = s.date;
    }
  });

  const pax = n.passengers;
  let countable = true;
  let total = 0;
  for (const key of COUNT_KEYS) {
    const value = pax[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value)) {
      issues.push(issue(`${prefix}.passengers.${key}`, 'type', { expected: 'integer' }));
      countable = false;
    } else if (value < 0) {
      issues.push(issue(`${prefix}.passengers.${key}`, 'min', { min: 0 }));
      countable = false;
    } else total += value;
  }
  if (countable) {
    if (total < 1) issues.push(issue(`${prefix}.passengers`, 'min', { min: 1 }));
    const carers = pax.adults + (pax.youth || 0) + (pax.seniors || 0);
    if (pax.infants > carers) issues.push(issue(`${prefix}.passengers.infants`, 'infantsPerAdult'));
  }
  if (!CABINS.includes(n.cabin)) {
    issues.push(issue(`${prefix}.cabin`, 'enum', { values: [...CABINS] }));
  }
  return issues;
}

/**
 * Issues of a canonical route watch: two different places and a date range that is not over.
 * @param {Record<string, any>} n  output of `normalizeRoute`
 * @param {string} prefix @param {DateStr} earliest
 * @returns {ValidationIssue[]}
 */
function routeIssues(n, prefix, earliest) {
  /** @type {ValidationIssue[]} */
  const issues = [];
  const origin = checkPlace(n.origin, `${prefix}.origin`, issues);
  const destination = checkPlace(n.destination, `${prefix}.destination`, issues);
  if (origin && destination && n.origin === n.destination) {
    issues.push(issue(`${prefix}.destination`, 'sameAirport'));
  }
  const range = n.dateRange;
  if (range === undefined || range === null) {
    issues.push(issue(`${prefix}.dateRange`, 'required'));
    return issues;
  }
  if (!isPlainObject(range)) {
    issues.push(issue(`${prefix}.dateRange`, 'type', { expected: 'object' }));
    return issues;
  }
  let dated = true;
  for (const end of ['from', 'to']) {
    const value = range[end];
    if (value === undefined || value === null || value === '') {
      issues.push(issue(`${prefix}.dateRange.${end}`, 'required'));
      dated = false;
    } else if (!isDateStr(value)) {
      issues.push(issue(`${prefix}.dateRange.${end}`, 'date'));
      dated = false;
    }
  }
  if (dated) {
    if (range.to < range.from) issues.push(issue(`${prefix}.dateRange.to`, 'dateOrder'));
    else if (range.to < earliest) {
      issues.push(issue(`${prefix}.dateRange.to`, 'future', { min: earliest }));
    }
  }
  return issues;
}

/**
 * Validate and canonicalise a `params` value.
 * @param {unknown} params
 * @param {{ prefix: string, earliest: DateStr, searchOnly?: boolean }} rule  `searchOnly`: a route
 *   watch is refused (a saved search must be runnable)
 * @returns {{ value: Record<string, any>|null, issues: ValidationIssue[] }}
 */
function checkWatch(params, rule) {
  const { prefix, earliest } = rule;
  if (params === undefined || params === null) {
    return { value: null, issues: [issue(prefix, 'required')] };
  }
  const watch = normalizeWatch(params);
  if (!watch) return { value: null, issues: [issue(prefix, 'type', { expected: 'object' })] };
  if (watch.kind === 'route') {
    if (rule.searchOnly) return { value: null, issues: [issue(`${prefix}.slices`, 'required')] };
    return { value: watch.value, issues: routeIssues(watch.value, prefix, earliest) };
  }
  return { value: watch.value, issues: searchIssues(watch.value, prefix, earliest) };
}

/**
 * Validate a `Money` value; the canonical copy (`amount` as a string, currency upper‑cased) is
 * returned when it is valid.
 * @param {unknown} value @param {string} path @param {ValidationIssue[]} issues
 * @returns {Money|undefined}
 */
function checkMoney(value, path, issues) {
  if (!isPlainObject(value)) {
    issues.push(issue(path, 'type', { expected: 'Money' }));
    return undefined;
  }
  const amount =
    typeof value.amount === 'number' && Number.isFinite(value.amount)
      ? String(value.amount)
      : str(value.amount);
  const currency = str(value.currency);
  let ok = true;
  if (amount === undefined) {
    issues.push(issue(`${path}.amount`, 'required'));
    ok = false;
  } else if (!AMOUNT_RE.test(amount)) {
    issues.push(issue(`${path}.amount`, 'invalid'));
    ok = false;
  } else if (!/[1-9]/.test(amount)) {
    issues.push(issue(`${path}.amount`, 'min', { min: 0, exclusive: true }));
    ok = false;
  }
  if (currency === undefined) {
    issues.push(issue(`${path}.currency`, 'required'));
    ok = false;
  } else if (!CURRENCY_RE.test(currency)) {
    issues.push(issue(`${path}.currency`, 'invalid'));
    ok = false;
  }
  return ok
    ? { amount: /** @type {string} */ (amount), currency: String(currency).toUpperCase() }
    : undefined;
}

/**
 * Validate notification channels; the de‑duplicated list is returned when it is valid.
 * @param {unknown} value @param {ValidationIssue[]} issues
 * @returns {string[]|undefined}
 */
function checkChannels(value, issues) {
  if (!Array.isArray(value)) {
    issues.push(issue('channels', 'type', { expected: 'array' }));
    return undefined;
  }
  if (value.length === 0) {
    issues.push(issue('channels', 'required'));
    return undefined;
  }
  /** @type {string[]} */
  const out = [];
  let ok = true;
  value.forEach((channel, i) => {
    const name = typeof channel === 'string' ? channel.trim().toLowerCase() : '';
    if (!CHANNELS.includes(name)) {
      issues.push(issue(`channels[${i}]`, 'enum', { values: [...CHANNELS] }));
      ok = false;
    } else if (!out.includes(name)) out.push(name);
  });
  return ok ? out : undefined;
}

/**
 * @param {unknown} value @param {ValidationIssue[]} issues
 * @returns {string|undefined} the frequency when it is valid
 */
function checkFrequency(value, issues) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!FREQUENCIES.includes(name)) {
    issues.push(issue('frequency', 'enum', { values: [...FREQUENCIES] }));
    return undefined;
  }
  return name;
}

/**
 * A city pair out of `{ origin, destination }` or `'DEL-BOM'`; issues are pushed when it is none.
 * @param {unknown} value @param {string} path @param {ValidationIssue[]} issues
 * @returns {Route|undefined}
 */
function checkRoute(value, path, issues) {
  /** @type {unknown} */
  let origin;
  /** @type {unknown} */
  let destination;
  if (typeof value === 'string') {
    const m = ROUTE_RE.exec(value);
    if (!m) {
      issues.push(issue(path, 'invalid'));
      return undefined;
    }
    origin = m[1].toUpperCase();
    destination = m[2].toUpperCase();
  } else if (isPlainObject(value)) {
    origin = codeOf(value.origin);
    destination = codeOf(value.destination);
  } else {
    issues.push(issue(path, value === undefined || value === null ? 'required' : 'type'));
    return undefined;
  }
  const a = checkPlace(origin, `${path}.origin`, issues);
  const b = checkPlace(destination, `${path}.destination`, issues);
  if (!a || !b) return undefined;
  if (origin === destination) {
    issues.push(issue(`${path}.destination`, 'sameAirport'));
    return undefined;
  }
  return { origin: String(origin), destination: String(destination) };
}

/**
 * What identifies a watch for `forSearch`: route, dates, travelers and cabin of a search (filters,
 * currency and the like are left out), or the city pair and date range of a route watch.
 * @param {'search'|'route'} kind @param {Record<string, any>} n  the canonical value
 * @returns {string}
 */
function watchKey(kind, n) {
  if (kind === 'route') {
    const range = isPlainObject(n.dateRange) ? n.dateRange : {};
    return stableStringify({
      kind,
      route: [n.origin, n.destination],
      dates: [range.from, range.to],
    });
  }
  const slices = /** @type {unknown[]} */ (n.slices).map((s) => (isPlainObject(s) ? s : {}));
  /** @type {Record<string, unknown>} */
  const travelers = {};
  for (const key of COUNT_KEYS) travelers[key] = n.passengers[key] ?? 0;
  return stableStringify({
    kind,
    route: slices.map((s) => [s.origin, s.destination]),
    dates: slices.map((s) => s.date),
    travelers,
    cabin: n.cabin,
  });
}

/**
 * Whether a route watch covers a search: same city pair as the outbound slice, which departs
 * within the watched date range.
 * @param {Record<string, any>} route  canonical route watch
 * @param {Record<string, any>} search canonical search
 * @returns {boolean}
 */
function routeCovers(route, search) {
  const first = search.slices[0];
  const range = route.dateRange;
  if (!isPlainObject(first) || !isPlainObject(range)) return false;
  if (!isDateStr(first.date) || !isDateStr(range.from) || !isDateStr(range.to)) return false;
  return (
    typeof route.origin === 'string' &&
    route.origin !== '' &&
    route.origin === first.origin &&
    route.destination === first.destination &&
    first.date >= range.from &&
    first.date <= range.to
  );
}

// ── backend answers (pure) ───────────────────────────────────────────────────────────────────────

/** The rows of a list payload (an array, or `{ items }`); `null` when it is neither. @param {unknown} data */
function rowsOf(data) {
  if (Array.isArray(data)) return data;
  return isPlainObject(data) && Array.isArray(data.items) ? data.items : null;
}

/**
 * A frozen `PriceAlert` out of a backend record: `channels`, `frequency` and `active` always
 * present; `null` when the record has no id or watches nothing.
 * @param {unknown} row
 * @returns {Readonly<PriceAlert>|null}
 */
function toAlert(row) {
  if (!isPlainObject(row)) return null;
  const id = idOf(row.id);
  if (!id || !isPlainObject(row.params)) return null;
  const out = copyWithout(row);
  out.id = id;
  /** @type {string[]} */
  const channels = [];
  for (const channel of Array.isArray(row.channels) ? row.channels : []) {
    const name = str(channel);
    if (name && !channels.includes(name)) channels.push(name);
  }
  out.channels = channels;
  out.frequency = str(row.frequency) || 'instant';
  out.active = row.active !== false;
  return /** @type {Readonly<PriceAlert>} */ (deepFreeze(out));
}

/**
 * A frozen `SavedSearch` out of a backend record; `null` without an id or runnable params.
 * @param {unknown} row
 * @returns {Readonly<SavedSearch>|null}
 */
function toSavedSearch(row) {
  if (!isPlainObject(row)) return null;
  const id = idOf(row.id);
  if (!id || !isPlainObject(row.params) || !Array.isArray(row.params.slices)) return null;
  const out = copyWithout(row);
  out.id = id;
  const name = str(row.name);
  if (name) out.name = name;
  else delete out.name;
  return /** @type {Readonly<SavedSearch>} */ (deepFreeze(out));
}

/**
 * A frozen `Favorite` out of a backend record (`type` derived when absent); `null` without an id.
 * @param {unknown} row
 * @returns {Readonly<Favorite>|null}
 */
function toFavorite(row) {
  if (!isPlainObject(row)) return null;
  const id = idOf(row.id);
  if (!id) return null;
  const out = copyWithout(row);
  out.id = id;
  const offerId = idOf(row.offerId);
  if (offerId) out.offerId = offerId;
  else delete out.offerId;
  if (isPlainObject(row.route)) {
    out.route = {
      ...out.route,
      origin: codeOf(row.route.origin),
      destination: codeOf(row.route.destination),
    };
  } else delete out.route;
  out.type = row.type === 'offer' || row.type === 'route' ? row.type : offerId ? 'offer' : 'route';
  return /** @type {Readonly<Favorite>} */ (deepFreeze(out));
}

/**
 * Records out of a list payload; rows the shaper refuses are skipped, duplicate ids dropped.
 * @template {{ id: string }} R
 * @param {unknown} data @param {string} what @param {(row: unknown) => Readonly<R>|null} shape
 * @returns {Readonly<R>[]}
 * @throws {ApiError} when `data` is no list
 */
function asList(data, what, shape) {
  const rows = rowsOf(data);
  if (!rows) throw malformed(`${what} list`);
  /** @type {Readonly<R>[]} */
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const record = shape(row);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    out.push(record);
  }
  return out;
}

/**
 * @template {{ id: string }} R
 * @param {unknown} data @param {string} what @param {(row: unknown) => Readonly<R>|null} shape
 * @returns {Readonly<R>}
 * @throws {ApiError} when `data` is not the record
 */
function asRecord(data, what, shape) {
  const record = shape(data);
  if (!record) throw malformed(what);
  return record;
}

/**
 * The observed prices of an alert, oldest first; points without a date or a price are skipped.
 * @param {unknown} data
 * @returns {PricePoint[]}
 * @throws {ApiError} when `data` is no list
 */
function asPricePoints(data) {
  const rows =
    rowsOf(data) || (isPlainObject(data) && Array.isArray(data.points) ? data.points : null);
  if (!rows) throw malformed('price history');
  /** @type {PricePoint[]} */
  const out = [];
  for (const row of rows) {
    if (!isPlainObject(row) || !isPlainObject(row.price)) continue;
    const date = typeof row.date === 'string' ? row.date.trim().slice(0, 10) : '';
    const amount =
      typeof row.price.amount === 'number' && Number.isFinite(row.price.amount)
        ? String(row.price.amount)
        : str(row.price.amount);
    const currency = str(row.price.currency);
    if (!isDateStr(date) || amount === undefined || currency === undefined) continue;
    out.push({ date, price: { amount, currency } });
  }
  return out
    .map((point, at) => ({ point, at }))
    .sort((a, b) =>
      a.point.date < b.point.date ? -1 : a.point.date > b.point.date ? 1 : a.at - b.at
    )
    .map((entry) => entry.point);
}

/**
 * `list` with `record` inserted, or put in the place of the entry with its id.
 * @template {{ id: string }} R
 * @param {ReadonlyArray<R>} list @param {R} record
 * @returns {ReadonlyArray<R>}
 */
function upsert(list, record) {
  const next = list.slice();
  const at = next.findIndex((r) => r.id === record.id);
  if (at >= 0) next[at] = record;
  else next.push(record);
  return Object.freeze(next);
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the `alerts` module (`client.alerts`). Registers the `alerts` slice (memory only) and
 * listens to `auth:login|logout|expired` to drop the data of a previous user. Every function is
 * guarded under `alerts.<fn>` (`'auth'` by default, `createGuest` `'guest'`) except `unsubscribe`
 * (documented guest‑ok: the link of an alert e‑mail must work signed out) and the pure
 * `forSearch`: these two pass the guard only when the access policy names them explicitly.
 * Effects: state `alerts` (initial) · listeners on `ctx.events` until `destroy()`.
 * @param {import('../core/context.js').ModuleContext} ctx
 * @returns {AlertsApi}
 */
export function createAlertsModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL });

  let destroyed = false;
  /** Bumped when the signed‑in user changes: an answer of an older generation never reaches the store. */
  let generation = 0;

  // ── session ──

  /** @returns {boolean} */
  function isAuthenticated() {
    return Boolean(
      ctx.auth && typeof ctx.auth.isAuthenticated === 'function' && ctx.auth.isAuthenticated()
    );
  }

  /** The signed‑in user's id (`''` when unknown), `null` when nobody is signed in. */
  function sessionKey() {
    if (!isAuthenticated()) return null;
    const user = typeof ctx.auth.getUser === 'function' ? ctx.auth.getUser() : null;
    return (isPlainObject(user) && idOf(user.id)) || '';
  }

  // ── state ──

  /** @returns {AlertsState} the slice, with every member of the expected kind */
  function slice() {
    let s;
    try {
      s = /** @type {any} */ (ctx.store.get(SLICE));
    } catch {
      return INITIAL;
    }
    if (!isPlainObject(s)) return INITIAL;
    return {
      items: Array.isArray(s.items) ? s.items : INITIAL.items,
      savedSearches: Array.isArray(s.savedSearches) ? s.savedSearches : INITIAL.savedSearches,
      favorites: Array.isArray(s.favorites) ? s.favorites : INITIAL.favorites,
      loaded: s.loaded === true && Array.isArray(s.items),
    };
  }

  /**
   * @param {(s: AlertsState) => AlertsState} updater
   * @param {string} action
   */
  function commit(updater, action) {
    if (destroyed) return;
    ctx.store.set(
      SLICE,
      (prev) => {
        const s = slice();
        const next = updater(s);
        // An updater that changes nothing hands back what it got: keep the stored object as it is.
        return next === s ? prev : next;
      },
      { action }
    );
  }

  /** @param {number} gen @returns {boolean} whether an answer started at `gen` may still be stored */
  function isCurrent(gen) {
    return !destroyed && gen === generation;
  }

  /** Another user (or nobody) is signed in now: forget what belonged to the previous one. */
  function onSessionChange() {
    const next = sessionKey();
    if (next === owner) return;
    owner = next;
    generation += 1;
    try {
      ctx.http.abort(TAG, 'session_changed');
    } catch {
      // nothing in flight to abort
    }
    commit((s) => (deepEqual(s, INITIAL) ? s : INITIAL), 'alerts/session');
  }

  let owner = sessionKey();
  const offSession = ctx.events.on(['auth:login', 'auth:logout', 'auth:expired'], onSessionChange);

  // ── plumbing ──

  /** @throws {AbortError} once the module is destroyed */
  function alive() {
    if (destroyed) {
      throw new AbortError('The alerts module was destroyed', { reason: 'destroyed' });
    }
  }

  /**
   * Options of one request: the module tag, then the caller's `RequestOpts`.
   * @param {RequestOpts|undefined} opts
   * @returns {Record<string, unknown>}
   */
  function requestOpts(opts) {
    return { tag: TAG, ...(isPlainObject(opts) ? opts : {}) };
  }

  /**
   * Options of a guest request: its own tag (a session change does not abort it), then the
   * caller's `RequestOpts`, then what the call fixes.
   * @param {RequestOpts|undefined} opts @param {Record<string, unknown>} [extra]
   * @returns {Record<string, unknown>}
   */
  function publicOpts(opts, extra) {
    return { tag: PUBLIC_TAG, ...(isPlainObject(opts) ? opts : {}), ...(extra || {}) };
  }

  /**
   * The first date that may still depart somewhere on Earth: yesterday on the injected clock (the
   * host can be a day ahead of the departure airport).
   * @returns {DateStr}
   */
  function earliestDate() {
    return addDays(todayIn(undefined, ctx.now()), -1);
  }

  /** @param {AlertsChange} payload */
  function emitChanged(payload) {
    ctx.events.emit('alerts:changed', payload);
  }

  /** @param {string} event @param {Record<string, unknown>} props */
  function track(event, props) {
    try {
      if (ctx.telemetry && typeof ctx.telemetry.track === 'function') {
        ctx.telemetry.track(event, props);
      }
    } catch {
      // telemetry must never break an alert
    }
  }

  /**
   * Store an alert the backend answered and announce the change.
   * @param {Readonly<PriceAlert>} alert @param {number} gen
   * @param {AlertsChange['reason']} reason
   */
  function putAlert(alert, gen, reason) {
    if (!isCurrent(gen)) return;
    commit((s) => ({ ...s, items: upsert(s.items, alert) }), `alerts/${reason}`);
    emitChanged({ reason, id: alert.id, alert: clone(alert) });
  }

  /**
   * Drop an alert from the store and announce it (nothing happens when the store does not hold it).
   * @param {string} id @param {number} gen
   */
  function dropAlert(id, gen) {
    if (!isCurrent(gen) || !slice().items.some((a) => a.id === id)) return;
    commit(
      (s) => ({ ...s, items: Object.freeze(s.items.filter((a) => a.id !== id)) }),
      'alerts/removed'
    );
    emitChanged({ reason: 'removed', id });
  }

  // ── price alerts ──

  /**
   * Watch the price of a search (or of a route over a date range) for the signed‑in customer.
   * `params` may be the current `SearchParams`; they are sent in canonical spelling. Effects: net
   * `POST /v1/me/alerts` · state `alerts.items` · emit `alerts:changed` · telemetry `alert_create`.
   * @param {AlertInput} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceAlert>}
   * @throws {ValidationError} before any request, with one issue per invalid field
   */
  async function create(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    const watch = checkWatch(i.params, { prefix: 'params', earliest: earliestDate() });
    const issues = watch.issues;
    /** @type {Record<string, any>} */
    const body = { params: watch.value };
    if (i.targetPrice !== undefined && i.targetPrice !== null) {
      body.targetPrice = checkMoney(i.targetPrice, 'targetPrice', issues);
    }
    if (i.channels !== undefined && i.channels !== null) {
      body.channels = checkChannels(i.channels, issues);
    }
    if (i.frequency !== undefined && i.frequency !== null) {
      body.frequency = checkFrequency(i.frequency, issues);
    }
    if (issues.length > 0) throw invalid('The price alert is invalid', issues);
    const gen = generation;
    const res = await ctx.http.post(ctx.endpoints.get('alerts.create'), body, requestOpts(opts));
    const alert = asRecord(res.data, 'price alert', toAlert);
    putAlert(alert, gen, 'created');
    const first = watchKind(body.params) === 'route' ? body.params : body.params.slices[0];
    track('alert_create', {
      kind: watchKind(body.params),
      origin: first.origin,
      destination: first.destination,
      has_target: body.targetPrice !== undefined,
      frequency: alert.frequency,
      channels: [...alert.channels],
    });
    return clone(alert);
  }

  /**
   * E‑mail‑only alert for a visitor without an account; the backend e‑mails a verification link
   * when `verifyRequired`. Nothing of it is kept client‑side. Effects: net `POST /v1/alerts/guest`.
   * @param {{ email: string, params: AlertParams, targetPrice?: Money, consent: true }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ id: string, verifyRequired: boolean }>}
   * @throws {ValidationError} before any request: e‑mail, params, target price or missing consent
   */
  async function createGuest(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const email = str(i.email);
    if (!email) issues.push(issue('email', 'required'));
    else if (!isEmail(email)) issues.push(issue('email', 'email'));
    const watch = checkWatch(i.params, { prefix: 'params', earliest: earliestDate() });
    issues.push(...watch.issues);
    /** @type {Record<string, any>} */
    const body = { email, params: watch.value, consent: true };
    if (i.targetPrice !== undefined && i.targetPrice !== null) {
      body.targetPrice = checkMoney(i.targetPrice, 'targetPrice', issues);
    }
    if (i.consent !== true) issues.push(issue('consent', 'consent'));
    if (issues.length > 0) throw invalid('The guest price alert is invalid', issues);
    const res = await ctx.http.post(
      ctx.endpoints.get('alerts.createGuest'),
      body,
      publicOpts(opts)
    );
    const data = /** @type {any} */ (res.data);
    const id = isPlainObject(data) ? idOf(data.id) : undefined;
    if (!id) throw malformed('guest price alert');
    return { id, verifyRequired: data.verifyRequired === true };
  }

  /**
   * Stop an alert through the token of its e‑mail link (works signed out; no credentials are
   * sent). Effects: net `POST /v1/alerts/unsubscribe`.
   * @param {string} token
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `token` is empty or cannot be a token
   */
  async function unsubscribe(token, opts = {}) {
    alive();
    const value = str(token);
    if (!value) throw invalid('token is required', [issue('token', 'required')]);
    if (value.length > MAX_TOKEN_LENGTH || /\s/.test(value)) {
      throw invalid('token is invalid', [issue('token', 'invalid')]);
    }
    await ctx.http.post(
      ctx.endpoints.get('alerts.unsubscribe'),
      { token: value },
      publicOpts(opts, { auth: false })
    );
  }

  /**
   * The price alerts of the signed‑in customer, from the store once listed (`fresh` refetches).
   * Effects: net `GET /v1/me/alerts` (first call or `fresh`) · state `alerts.items`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceAlert[]>}
   */
  async function list(options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    const known = slice();
    if (known.loaded && o.fresh !== true) return known.items.map((a) => clone(a));
    const gen = generation;
    const res = await ctx.http.get(ctx.endpoints.get('alerts.list'), requestOpts(opts));
    const items = asList(res.data, 'price alert', toAlert);
    if (isCurrent(gen)) {
      commit((s) => ({ ...s, items: Object.freeze(items.slice()), loaded: true }), 'alerts/list');
    }
    return items.map((a) => clone(a));
  }

  /**
   * One alert, always read from the backend (its last and lowest price move). Effects: net
   * `GET /v1/me/alerts/{id}` · state `alerts.items`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceAlert>}
   * @throws {ValidationError} when `id` is empty
   */
  async function get(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const gen = generation;
    const res = await ctx.http.get(ctx.endpoints.get('alerts.get', { id: key }), requestOpts(opts));
    const alert = asRecord(res.data, 'price alert', toAlert);
    if (isCurrent(gen)) {
      commit((s) => {
        const held = s.items.find((a) => a.id === alert.id);
        return held && deepEqual(held, alert) ? s : { ...s, items: upsert(s.items, alert) };
      }, 'alerts/get');
    }
    return clone(alert);
  }

  /**
   * `PATCH` an alert and store the answer.
   * @param {'alerts.update'|'alerts.pause'|'alerts.resume'} endpoint
   * @param {string} id @param {Record<string, any>} body
   * @param {AlertsChange['reason']} reason @param {RequestOpts|undefined} opts
   * @returns {Promise<PriceAlert>}
   */
  async function patchAlert(endpoint, id, body, reason, opts) {
    const gen = generation;
    const res = await ctx.http.patch(ctx.endpoints.get(endpoint, { id }), body, requestOpts(opts));
    const alert = asRecord(res.data, 'price alert', toAlert);
    putAlert(alert, gen, reason);
    return clone(alert);
  }

  /**
   * Change an alert: what it watches, its target price (`null` clears it), channels, frequency or
   * `active`. Fields the backend owns are dropped. Effects: net `PATCH /v1/me/alerts/{id}` · state
   * `alerts.items` · emit `alerts:changed`.
   * @param {string} id
   * @param {AlertPatch} patch
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceAlert>}
   * @throws {ValidationError} before any request: empty `id` / patch, or an invalid patched field
   */
  async function update(id, patch, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const body = copyWithout(requireObject(patch, 'patch'), ALERT_SERVER_KEYS);
    for (const field of Object.keys(body)) if (body[field] === undefined) delete body[field];
    if (Object.keys(body).length === 0) {
      throw invalid('patch has nothing to change', [issue('patch', 'required')]);
    }
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (hasOwn(body, 'params')) {
      const watch = checkWatch(body.params, { prefix: 'params', earliest: earliestDate() });
      issues.push(...watch.issues);
      body.params = watch.value;
    }
    if (hasOwn(body, 'targetPrice') && body.targetPrice !== null) {
      body.targetPrice = checkMoney(body.targetPrice, 'targetPrice', issues);
    }
    if (hasOwn(body, 'channels')) body.channels = checkChannels(body.channels, issues);
    if (hasOwn(body, 'frequency')) body.frequency = checkFrequency(body.frequency, issues);
    if (hasOwn(body, 'active') && typeof body.active !== 'boolean') {
      issues.push(issue('active', 'type', { expected: 'boolean' }));
    }
    if (issues.length > 0) throw invalid('The price alert patch is invalid', issues);
    return patchAlert('alerts.update', key, body, 'updated', opts);
  }

  /**
   * Stop the notifications of an alert without deleting it. Effects: net
   * `PATCH /v1/me/alerts/{id}` · state `alerts.items` · emit `alerts:changed`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceAlert>}
   * @throws {ValidationError} when `id` is empty
   */
  async function pause(id, opts = {}) {
    alive();
    return patchAlert('alerts.pause', requireId(id, 'id'), { active: false }, 'paused', opts);
  }

  /**
   * Turn a paused alert back on. Effects: net `PATCH /v1/me/alerts/{id}` · state `alerts.items` ·
   * emit `alerts:changed`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceAlert>}
   * @throws {ValidationError} when `id` is empty
   */
  async function resume(id, opts = {}) {
    alive();
    return patchAlert('alerts.resume', requireId(id, 'id'), { active: true }, 'resumed', opts);
  }

  /**
   * Delete an alert. An alert the backend no longer knows is dropped from the store as well, and
   * the `NotFoundError` still rejects. Effects: net `DELETE /v1/me/alerts/{id}` · state
   * `alerts.items` · emit `alerts:changed`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function remove(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const gen = generation;
    try {
      await ctx.http.delete(ctx.endpoints.get('alerts.remove', { id: key }), requestOpts(opts));
    } catch (e) {
      if (e instanceof NotFoundError) dropAlert(key, gen);
      throw e;
    }
    if (!isCurrent(gen)) return;
    if (slice().items.some((a) => a.id === key)) dropAlert(key, gen);
    else emitChanged({ reason: 'removed', id: key });
  }

  /**
   * The prices the backend observed for an alert, oldest first. Effects: net
   * `GET /v1/me/alerts/{id}/history`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<PricePoint[]>}
   * @throws {ValidationError} when `id` is empty
   */
  async function history(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const res = await ctx.http.get(
      ctx.endpoints.get('alerts.history', { id: key }),
      requestOpts(opts)
    );
    return asPricePoints(res.data);
  }

  /**
   * The alert of the store that already tracks a search: same route, dates, travelers and cabin
   * (filters, currency and the like do not matter), else a route alert whose city pair and date
   * range cover the outbound slice. Active alerts win over paused ones, an exact match over a
   * covering one. Reads only what `list` / `get` / `create` put in the store; never throws.
   * Effects: none.
   * @param {AlertParams} params
   * @returns {PriceAlert|null}
   */
  function forSearch(params) {
    try {
      return tracking(params);
    } catch {
      // a value that cannot be compared (a cyclic member, …) is tracked by nothing
      return null;
    }
  }

  /**
   * The lookup behind `forSearch`.
   * @param {unknown} params
   * @returns {PriceAlert|null}
   */
  function tracking(params) {
    const wanted = normalizeWatch(params);
    if (!wanted) return null;
    // A search without a slice, or a route without an origin, describes nothing to track.
    if (wanted.kind === 'search' ? wanted.value.slices.length === 0 : !str(wanted.value.origin)) {
      return null;
    }
    const key = watchKey(wanted.kind, wanted.value);
    /**
     * Best alert per rank: exact + active, covering + active, exact + paused, covering + paused.
     * @type {(Readonly<PriceAlert>|undefined)[]}
     */
    const best = [];
    for (const alert of slice().items) {
      const own = isPlainObject(alert) ? normalizeWatch(alert.params) : null;
      if (!own) continue;
      const exact = own.kind === wanted.kind && watchKey(own.kind, own.value) === key;
      const covering =
        !exact &&
        own.kind === 'route' &&
        wanted.kind === 'search' &&
        routeCovers(own.value, wanted.value);
      if (!exact && !covering) continue;
      const rank = (alert.active === false ? 2 : 0) + (exact ? 0 : 1);
      if (best[rank] === undefined) best[rank] = alert;
    }
    const found = best.find((alert) => alert !== undefined);
    return found ? clone(found) : null;
  }

  // ── saved searches ──

  /**
   * Save a search under an optional name. Effects: net `POST /v1/me/saved-searches` · state
   * `alerts.savedSearches`.
   * @param {SearchParams} params
   * @param {{ name?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<SavedSearch>}
   * @throws {ValidationError} before any request: params that cannot be searched, or a bad name
   */
  async function saveSearch(params, options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    const watch = checkWatch(params, {
      prefix: 'params',
      earliest: earliestDate(),
      searchOnly: true,
    });
    const issues = watch.issues;
    /** @type {Record<string, any>} */
    const body = { params: watch.value };
    if (o.name !== undefined && o.name !== null) {
      if (typeof o.name !== 'string') issues.push(issue('name', 'type', { expected: 'string' }));
      else if (o.name.trim().length > MAX_NAME_LENGTH) {
        issues.push(issue('name', 'maxLength', { max: MAX_NAME_LENGTH }));
      } else if (o.name.trim() !== '') body.name = o.name.trim();
    }
    if (issues.length > 0) throw invalid('The saved search is invalid', issues);
    const gen = generation;
    const res = await ctx.http.post(
      ctx.endpoints.get('alerts.savedSearches.save'),
      body,
      requestOpts(opts)
    );
    const saved = asRecord(res.data, 'saved search', toSavedSearch);
    if (isCurrent(gen)) {
      commit(
        (s) => ({ ...s, savedSearches: upsert(s.savedSearches, saved) }),
        'alerts/savedSearches/save'
      );
    }
    return clone(saved);
  }

  /**
   * Fetch the saved searches and store them.
   * @param {RequestOpts|undefined} opts
   * @returns {Promise<Readonly<SavedSearch>[]>}
   */
  async function fetchSavedSearches(opts) {
    const gen = generation;
    const res = await ctx.http.get(
      ctx.endpoints.get('alerts.savedSearches.list'),
      requestOpts(opts)
    );
    const rows = asList(res.data, 'saved search', toSavedSearch);
    if (isCurrent(gen)) {
      commit(
        (s) => ({ ...s, savedSearches: Object.freeze(rows.slice()) }),
        'alerts/savedSearches/list'
      );
    }
    return rows;
  }

  /**
   * The saved searches of the signed‑in customer. Effects: net `GET /v1/me/saved-searches` · state
   * `alerts.savedSearches`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<SavedSearch[]>}
   */
  async function listSavedSearches(opts = {}) {
    alive();
    const rows = await fetchSavedSearches(opts);
    return rows.map((r) => clone(r));
  }

  /**
   * Delete a saved search. Effects: net `DELETE /v1/me/saved-searches/{id}` · state
   * `alerts.savedSearches`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function removeSavedSearch(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const gen = generation;
    await ctx.http.delete(
      ctx.endpoints.get('alerts.savedSearches.remove', { id: key }),
      requestOpts(opts)
    );
    if (!isCurrent(gen)) return;
    commit((s) => {
      if (!s.savedSearches.some((r) => r.id === key)) return s;
      return { ...s, savedSearches: Object.freeze(s.savedSearches.filter((r) => r.id !== key)) };
    }, 'alerts/savedSearches/remove');
  }

  /**
   * Run a saved search: its params go to `search.create` (which validates them again — dates may
   * have passed since). The saved search comes from the store, else the list is fetched once.
   * Effects: net `GET /v1/me/saved-searches` (only when the store does not hold `id`) · state
   * `alerts.savedSearches` · then everything `search.create` does.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<SearchSession>}
   * @throws {ValidationError} when `id` is empty
   * @throws {NotFoundError} when no saved search has that id
   * @throws {UnsupportedError} when the client has no `search` module
   */
  async function runSavedSearch(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const search = ctx.modules ? ctx.modules.search : undefined;
    if (!search || typeof search.create !== 'function') {
      throw new UnsupportedError('The search module is required to run a saved search', {
        feature: 'search.create',
      });
    }
    let saved = slice().savedSearches.find((r) => r.id === key);
    if (!saved) saved = (await fetchSavedSearches(opts)).find((r) => r.id === key);
    if (!saved) {
      throw new NotFoundError(`Saved search ${key} was not found`, { details: { id: key } });
    }
    alive();
    return search.create(clone(saved.params), {}, isPlainObject(opts) ? opts : {});
  }

  // ── favourites ──

  /**
   * The city pair of an offer the `search` slice still holds (its first slice), if any: sent along
   * with the offer id so that the backend can keep the route once the offer expired.
   * @param {string} offerId
   * @returns {Route|undefined}
   */
  function routeOfKnownOffer(offerId) {
    try {
      const search = /** @type {any} */ (ctx.store.get('search'));
      const byId =
        isPlainObject(search) && isPlainObject(search.offers) ? search.offers.byId : null;
      const offer = isPlainObject(byId) && hasOwn(byId, offerId) ? byId[offerId] : null;
      const first = isPlainObject(offer) && Array.isArray(offer.slices) ? offer.slices[0] : null;
      if (!isPlainObject(first)) return undefined;
      const origin = isPlainObject(first.origin) ? codeOf(first.origin.code) : codeOf(first.origin);
      const destination = isPlainObject(first.destination)
        ? codeOf(first.destination.code)
        : codeOf(first.destination);
      if (!isIata(origin) || !isIata(destination) || origin === destination) return undefined;
      return { origin: String(origin), destination: String(destination) };
    } catch {
      return undefined;
    }
  }

  /**
   * Favourite an offer (by id) or a route (`{ route: { origin, destination } }` or
   * `{ route: 'DEL-BOM' }`). An offer expires, its route is kept. Effects: net
   * `POST /v1/me/favorites` · state `alerts.favorites`.
   * @param {string | { route: Route|string } | { offerId: string }} target
   * @param {RequestOpts} [opts]
   * @returns {Promise<Favorite>}
   * @throws {ValidationError} before any request: neither an offer id nor a route
   */
  async function addFavorite(target, opts = {}) {
    alive();
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {Record<string, any>} */
    const body = {};
    /** @type {Record<string, any>|null} */
    const named = isPlainObject(target) ? target : null;
    if (named && hasOwn(named, 'route')) {
      body.route = checkRoute(named.route, 'route', issues);
    } else {
      const offerId = idOf(named ? named.offerId : target);
      if (!offerId) issues.push(issue(named ? 'offerId' : 'target', 'required'));
      else if (offerId.length > MAX_OFFER_ID_LENGTH) {
        issues.push(issue('offerId', 'maxLength', { max: MAX_OFFER_ID_LENGTH }));
      } else {
        body.offerId = offerId;
        const route = routeOfKnownOffer(offerId);
        if (route) body.route = route;
      }
    }
    if (issues.length > 0) throw invalid('The favourite is invalid', issues);
    const gen = generation;
    const res = await ctx.http.post(
      ctx.endpoints.get('alerts.favorites.add'),
      body,
      requestOpts(opts)
    );
    const favorite = asRecord(res.data, 'favourite', toFavorite);
    if (isCurrent(gen)) {
      commit((s) => ({ ...s, favorites: upsert(s.favorites, favorite) }), 'alerts/favorites/add');
    }
    return clone(favorite);
  }

  /**
   * The favourites of the signed‑in customer. Effects: net `GET /v1/me/favorites` · state
   * `alerts.favorites`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Favorite[]>}
   */
  async function listFavorites(opts = {}) {
    alive();
    const gen = generation;
    const res = await ctx.http.get(ctx.endpoints.get('alerts.favorites.list'), requestOpts(opts));
    const rows = asList(res.data, 'favourite', toFavorite);
    if (isCurrent(gen)) {
      commit((s) => ({ ...s, favorites: Object.freeze(rows.slice()) }), 'alerts/favorites/list');
    }
    return rows.map((r) => clone(r));
  }

  /**
   * Delete a favourite. Effects: net `DELETE /v1/me/favorites/{id}` · state `alerts.favorites`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function removeFavorite(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const gen = generation;
    await ctx.http.delete(
      ctx.endpoints.get('alerts.favorites.remove', { id: key }),
      requestOpts(opts)
    );
    if (!isCurrent(gen)) return;
    commit((s) => {
      if (!s.favorites.some((r) => r.id === key)) return s;
      return { ...s, favorites: Object.freeze(s.favorites.filter((r) => r.id !== key)) };
    }, 'alerts/favorites/remove');
  }

  // ── lifecycle ──

  /**
   * Stop the module: drop the session listener, abort its requests in flight; later calls reject
   * with `AbortError` (`forSearch` keeps answering from the store) and no late answer reaches the
   * store. Effects: none besides the aborts.
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    offSession();
    for (const tag of [TAG, PUBLIC_TAG]) {
      try {
        ctx.http.abort(tag, 'destroyed');
      } catch {
        // the client may be gone already
      }
    }
  }

  // ── access ──

  /** @param {string} key @returns {boolean} whether the access policy has a rule for `key` itself */
  function hasExplicitRule(key) {
    const policy = typeof ctx.access.policy === 'function' ? ctx.access.policy() : null;
    const rules = policy && isPlainObject(policy.rules) ? policy.rules : {};
    return hasOwn(rules, key);
  }

  /**
   * `unsubscribe` is documented guest‑ok (docs/api/09-account.md §3) and `forSearch` is a pure,
   * synchronous read (docs/api/01-core.md §1.1), although the default policy gates `alerts.*` at
   * `'auth'`. The two go through the guard only when the policy has a rule of their own.
   * @template {(...args: any[]) => any} F
   * @param {string} key
   * @param {F} fn
   * @returns {F}
   */
  function open(key, fn) {
    const guarded = ctx.access.guard(key, fn);
    /** @this {unknown} @param {...any} args */
    function opened(...args) {
      return hasExplicitRule(key) ? guarded.apply(this, args) : fn.apply(this, args);
    }
    return /** @type {F} */ (/** @type {unknown} */ (opened));
  }

  const gated = ctx.access.wrap(SLICE, {
    create,
    createGuest,
    list,
    get,
    update,
    pause,
    resume,
    remove,
    history,
    savedSearches: {
      save: saveSearch,
      list: listSavedSearches,
      remove: removeSavedSearch,
      run: runSavedSearch,
    },
    favorites: { add: addFavorite, list: listFavorites, remove: removeFavorite },
    destroy,
  });

  return {
    ...gated,
    unsubscribe: open('alerts.unsubscribe', unsubscribe),
    forSearch: open('alerts.forSearch', forSearch),
  };
}
