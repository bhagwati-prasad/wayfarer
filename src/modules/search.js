/**
 * Search module of the Wayfarer SDK (docs/api/05-search.md §1, docs/BACKEND-MAPPING.md §2.2, C‑4,
 * C‑8, C‑11, C‑13): `createSearchModule(ctx)` owns the `search` store slice and everything that
 * moves it — opening a session (`POST search.create` through `adapters/amadeus/search.js`), the
 * split fallback (one one‑way search per slice when the backend only answers combined offers),
 * polling (`utils/async.poll`, `Retry-After` honoured) or streaming until the session is complete,
 * merging batches by offer id and recomputing tags, facets, summary and the visible list with the
 * pure engine of `modules/filters.js`, filter / sort setters (local, or a debounced server re‑query
 * when the session says `meta.serverFiltered`), expiry timers, history, the compare tray, per‑slice
 * selection (narrowed with `filters.combinable`, priced through `ctx.modules.offers.combine`),
 * flexible dates / calendar / price graph / explore / nearby alternatives / insights, deep links,
 * form defaults and validation against `bootstrap.limits`. Facade `meta` fields read next to the
 * Amadeus ones: `sessionId`, `expiresAt`, `status`, `providersPending`, `cursor`, `hasMore`,
 * `serverFiltered`, `split` (`'native' | 'unsupported'`) and `params`. Every call is ordered
 * against the ones around it: a newer search under the same tag wins even while an older one is
 * still preparing, a batch that lands after `cancel()`, `destroy()` or the expiry changes nothing,
 * only the latest filtered re‑query replaces the lists, and an expired session stays expired until
 * the backend moves its deadline. Dates are airport‑local and never judged by this device's
 * calendar alone. The API sits behind the access guard; its synchronous functions are gated only
 * by a rule of their own (never by `'search.*'`), and a function that re‑enters another one
 * (`get` / `refresh` → `create`, `poll` → `get`) keeps that one's level. It must not import a sibling
 * module (only `filters.js`; `offers`, `alerts` and `places` are reached through `ctx.modules` at
 * call time), must not build or parse an Amadeus payload itself, must not call `fetch`, touch the
 * DOM, log through `console` or keep module‑level mutable state: timers, pollers and streams live
 * in the factory closure and are released by `destroy()`.
 */

import {
  AbortError,
  ApiError,
  NotFoundError,
  SearchExpiredError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
  errorFromProblem,
  isSdkError,
  wrap,
} from '../errors/index.js';
import {
  toSearchRequest,
  searchRequestIssues,
  fromSearchResponse,
  mergeOneWaySearches,
  toDateGrid,
  matchOfferSignature,
} from '../adapters/amadeus/search.js';
import {
  applyFilters,
  sortOffers,
  tagOffers,
  summarize,
  computeFacets,
  defaultFilters,
  activeChips,
  combinable,
} from './filters.js';
import { poll as pollUntil, combineSignals, isAbort } from '../utils/async.js';
import { validate as runSchema, schemas } from '../utils/validation.js';
import { addDays, diffDays, today } from '../utils/datetime.js';
import { encodeSearchParams, decodeSearchParams, joinUrl } from '../utils/url.js';
import { compare as compareMoney } from '../utils/money.js';
import { clone, deepEqual, stableStringify } from '../utils/object.js';
import { shortId } from '../utils/id.js';

/** @typedef {import('../types.js').SearchParams} SearchParams */
/** @typedef {import('../types.js').SearchSession} SearchSession */
/** @typedef {import('../types.js').Offer} Offer */
/** @typedef {import('../types.js').SliceOffer} SliceOffer */
/** @typedef {import('../types.js').Filters} Filters */
/** @typedef {import('../types.js').Facets} Facets */
/** @typedef {import('../types.js').Sort} Sort */
/** @typedef {import('../types.js').ResultsSummary} ResultsSummary */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').ValidationResult} ValidationResult */
/** @typedef {import('../types.js').DateGrid} DateGrid */
/** @typedef {import('../types.js').CalendarFares} CalendarFares */
/** @typedef {import('../types.js').Destination} Destination */
/** @typedef {import('../types.js').PriceInsight} PriceInsight */
/** @typedef {import('../types.js').PriceAlert} PriceAlert */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').Place} Place */

/**
 * The `search` slice (docs/README.md §5). `offers.byId` holds every offer of the session — combined
 * offers, per‑slice offers and whatever `offers.*` adds (priced combinations, upsells) —;
 * `offers.allIds` lists the combined results, `sliceOffers[i]` the ids of the offers of trip slice
 * `i`, `visibleIds` the filtered and sorted ids (per‑slice mode: slice after slice). `status` is
 * `'idle'` until the first search. `meta` (the `SearchSession.meta` of the session) and `insights`
 * complete the documented shape; only `history` is persisted.
 * @typedef {Object} SearchState
 * @property {'idle'|SearchSession['status']} status
 * @property {string|null} sessionId
 * @property {SearchParams|null} params
 * @property {{ byId: Record<string, Offer|SliceOffer>, allIds: string[] }} offers
 * @property {string[][]} sliceOffers
 * @property {Facets} facets
 * @property {Filters} filters
 * @property {Sort} sort
 * @property {string[]} visibleIds
 * @property {ResultsSummary} summary
 * @property {string|null} expiresAt
 * @property {'per_slice'|'combined'} resultMode
 * @property {import('../errors/index.js').SdkError|null} error
 * @property {SearchParams[]} history
 * @property {string[]} compare
 * @property {(SearchSession['meta'] & { hasMore?: boolean, serverFiltered?: boolean, sessionIds?: string[] })|null} meta
 * @property {PriceInsight|null} insights
 */

/**
 * The API `createSearchModule` returns (`client.search`, docs/api/05-search.md §1). Every network
 * function takes a trailing `RequestOpts`.
 * @typedef {Object} SearchApi
 * @property {(params: SearchParams, options?: { mode?: 'poll'|'single'|'stream', autoPoll?: boolean, tag?: string, keepPrevious?: boolean }, opts?: RequestOpts) => Promise<SearchSession>} create
 * @property {(sessionId: string, options?: { resume?: boolean }, opts?: RequestOpts) => Promise<SearchSession>} get
 * @property {(sessionId?: string, opts?: RequestOpts) => Promise<SearchSession>} poll
 * @property {() => void} stop
 * @property {() => void} cancel
 * @property {(opts?: RequestOpts) => Promise<SearchSession>} refresh
 * @property {() => SearchSession|null} current
 * @property {() => SearchState['status']} status  `'idle'` until the first search
 * @property {() => SearchParams|null} params
 * @property {(partial: Partial<Filters>, options?: { replace?: boolean }) => void} setFilters
 * @property {(keys?: (keyof Filters)[]) => void} resetFilters
 * @property {(sort: Sort) => void} setSort
 * @property {(sliceIndex?: number) => (Offer|SliceOffer)[]} visibleOffers  per‑slice mode: the
 *   offers of the slice being chosen, or of `sliceIndex`
 * @property {() => Facets} facets
 * @property {() => ResultsSummary} summary
 * @property {() => import('./filters.js').Chip[]} activeFilterChips
 * @property {(page?: { cursor?: string, limit?: number }, opts?: RequestOpts) => Promise<(Offer|SliceOffer)[]>} page
 * @property {(sliceIndex: number, sliceOfferId: string|null, opts?: RequestOpts) => Promise<Offer|null>} selectSliceOffer
 * @property {(params?: SearchParams, options?: { days?: number }, opts?: RequestOpts) => Promise<DateGrid>} flexibleDates
 * @property {(params: SearchParams|undefined, options: { month: string, returnMonth?: string }, opts?: RequestOpts) => Promise<CalendarFares>} calendar
 * @property {(params: SearchParams|undefined, options: { from: string, to: string, tripLengthDays?: number }, opts?: RequestOpts) => Promise<{ points: { date: string, price: Money }[] }>} priceGraph
 * @property {(query: { origin: string, dates?: { from: string, to: string } | { month: string }, budget?: Money, tripLengthDays?: number, themes?: string[], region?: string, directOnly?: boolean }, opts?: RequestOpts) => Promise<Destination[]>} explore
 * @property {(sessionId?: string, opts?: RequestOpts) => Promise<{ airports: { place: Place, price: Money }[], dates: { date: string, price: Money }[] }>} nearbyAlternatives
 * @property {(target?: string|SearchParams, opts?: RequestOpts) => Promise<PriceInsight>} insights
 * @property {(params: SearchParams) => ValidationResult} validate
 * @property {() => SearchParams} defaults
 * @property {(params: SearchParams) => SearchParams} normalize
 * @property {(params?: SearchParams, options?: { base?: string }) => string} toUrl
 * @property {(url?: string) => SearchParams|null} fromUrl
 * @property {() => { expiresAt: string, remainingMs: number }|null} expiry
 * @property {{ list: () => SearchParams[], remove: (index: number) => void, clear: () => void }} history
 * @property {{ add: (offerId: string) => void, remove: (offerId: string) => void, list: () => (Offer|SliceOffer)[], clear: () => void }} compare
 * @property {(params?: SearchParams, alertOpts?: { targetPrice?: Money, channels?: string[], frequency?: string }, opts?: RequestOpts) => Promise<PriceAlert>} track
 * @property {() => void} destroy  stop polling and streaming, abort requests, clear timers
 */

/**
 * One search in flight or on screen: what `create` / `get` started and the poller, stream and
 * envelopes that belong to it. Lives in the factory closure; a newer run replaces it.
 * @typedef {Object} Run
 * @property {number} id
 * @property {string} tag
 * @property {AbortController} controller
 * @property {SearchParams|null} params
 * @property {'per_slice'|'combined'|'auto'} wanted
 * @property {'poll'|'single'|'stream'} mode
 * @property {boolean} autoPoll
 * @property {boolean} fresh  the first batch replaces the previous result set
 * @property {boolean} preserve  keep filters and sort (refresh, same‑session reload)
 * @property {number} batches
 * @property {unknown} primary  latest envelope of the session itself
 * @property {unknown[]|null} subs  fan‑out: latest envelope per slice
 * @property {string[]} subIds  fan‑out: session id per slice
 * @property {import('../types.js').Issue[]} subWarnings  fan‑out: one warning per slice whose
 *   search failed
 * @property {string|null} sessionId
 * @property {Record<string, Partial<Place>>} places
 * @property {string} fallbackExpiry
 * @property {boolean} warnedExpiry  an unusable `meta.expiresAt` was reported already
 * @property {string|null} expiresAt
 * @property {string|undefined} sessionMode
 * @property {boolean} paged  the result set arrives in pages: combinations across pages are unknown
 * @property {number|undefined} retryAfterMs
 * @property {boolean} stopped
 * @property {boolean} completed
 * @property {any} poller
 * @property {any} stream
 * @property {unknown} pollError
 * @property {number} startedAt
 * @property {RequestOpts} opts
 */

const SLICE = 'search';
const OFFERS_SLICE = 'offers';
const DEFAULT_TAG = 'search';
const HISTORY_MAX = 10;
const COMPARE_MAX = 4;
const EXPIRING_LEAD_MS = 60 * 1000;
const REQUERY_DEBOUNCE_MS = 250;
const CALENDAR_CACHE_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 20 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_MAX_POLL_MS = 45000;
const STREAM_MAX_RECONNECTS = 3;
/** Prefix of the session id minted for a response whose facade names none. */
const LOCAL_PREFIX = 'local-';
const MAX_FLEX_DAYS = 3;
/** Largest delay `setTimeout` honours (2^31 − 1 ms). */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** UTC−12, the last zone on earth to leave a calendar day, in ms behind UTC. */
const LAST_ZONE_LAG_MS = 12 * 60 * 60 * 1000;
/** Synchronous functions of the API: never turned into promises by a wildcard access rule. */
const SYNC_FUNCTIONS = Object.freeze([
  'stop',
  'cancel',
  'current',
  'status',
  'params',
  'setFilters',
  'resetFilters',
  'setSort',
  'visibleOffers',
  'facets',
  'summary',
  'activeFilterChips',
  'validate',
  'defaults',
  'normalize',
  'toUrl',
  'fromUrl',
  'expiry',
]);
const MODES = Object.freeze(['poll', 'single', 'stream']);
const TRIP_TYPES = Object.freeze(['one_way', 'round_trip', 'multi_city']);
const RESULT_MODES = Object.freeze(['per_slice', 'combined']);
const FLAGS = Object.freeze([
  'directOnly',
  'includeNearby',
  'refundableOnly',
  'baggageIncluded',
  'allowSelfTransfer',
  'allowMixedCabin',
]);
const OPTIONAL_COUNTS = Object.freeze(['infantsSeated', 'youth', 'seniors']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A timestamp with a time and `Z` or a UTC offset at its end. */
const INSTANT_RE = /T\d{2}:\d{2}.*(Z|[+-]\d{2}(:?\d{2})?)$/i;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const IATA_RE = /^[A-Z]{3}$/;
/** @type {Readonly<Sort>} */
const DEFAULT_SORT = Object.freeze({ key: 'best', dir: 'asc' });

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObj(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} trimmed non‑empty string */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {string} lower‑cased trimmed text (`''` when not a string) */
function lower(v) {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

/** @param {unknown} v @returns {number|undefined} finite number out of a number or numeric string */
function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** @param {Record<string, any>} o @param {string} key @returns {boolean} */
function hasOwn(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {unknown} v @returns {boolean} a `YYYY-MM-DD` string that names a real calendar day */
function isDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  try {
    return addDays(v, 0) === v;
  } catch {
    return false;
  }
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp in UTC */
function iso(ms) {
  return new Date(ms).toISOString();
}

/**
 * Whether `v` is an ISO‑8601 timestamp that names an instant: a time with `Z` or a UTC offset.
 * @param {unknown} v
 * @returns {boolean}
 */
function isInstant(v) {
  return typeof v === 'string' && INSTANT_RE.test(v.trim()) && Number.isFinite(Date.parse(v));
}

/**
 * @param {string} path @param {string} code @param {string} message
 * @param {Record<string, unknown>} [params]
 * @returns {ValidationError}
 */
function invalid(path, code, message, params) {
  /** @type {ValidationIssue} */
  const issue = { path, code, message };
  if (params) issue.params = params;
  return new ValidationError(message, { issues: [issue] });
}

/**
 * Upper‑cased, trimmed, de‑duplicated code list; `undefined` when nothing is left.
 * @param {unknown} v
 * @returns {string[]|undefined}
 */
function codeList(v) {
  if (!Array.isArray(v)) return undefined;
  const out = [];
  for (const item of v) {
    const code = str(item)?.toUpperCase();
    if (code && !out.includes(code)) out.push(code);
  }
  return out.length ? out : undefined;
}

/**
 * A passenger count as given: missing → `fallback`, digit strings → numbers, anything else is kept
 * so that validation can name it.
 * @param {unknown} v @param {number} fallback
 */
function countOf(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
  return v;
}

/** `TripType` implied by a slice list. @param {{ origin: string, destination: string }[]} slices */
function inferTripType(slices) {
  if (slices.length <= 1) return 'one_way';
  const mirrored =
    slices.length === 2 &&
    slices[1].origin === slices[0].destination &&
    slices[1].destination === slices[0].origin;
  return mirrored ? 'round_trip' : 'multi_city';
}

/**
 * Canonical `SearchParams` (docs/api/05-search.md `search.normalize`): defaults filled (one adult,
 * economy, trip type from the slices), codes upper‑cased, multi‑city legs in chronological order,
 * carrier lists de‑duplicated, `maxStops` clamped to 0..2, empty and unknown members dropped. Never
 * mutates its input and never throws; what is wrong stays wrong for `validate` to report.
 * @param {unknown} input
 * @returns {SearchParams}
 */
function normalizeParams(input) {
  const p = isObj(input) ? input : {};
  let slices = (Array.isArray(p.slices) ? p.slices : []).filter(isObj).map((s) => {
    /** @type {Record<string, any>} */
    const slice = {
      origin: (str(s.origin) || '').toUpperCase(),
      destination: (str(s.destination) || '').toUpperCase(),
      date: str(s.date) || '',
    };
    const flex = num(s.flexDays);
    if (flex !== undefined && flex > 0) slice.flexDays = flex;
    if (isObj(s.timeWindow)) {
      const from = str(s.timeWindow.from);
      const to = str(s.timeWindow.to);
      if (from || to) {
        slice.timeWindow = {};
        if (from) slice.timeWindow.from = from;
        if (to) slice.timeWindow.to = to;
      }
    }
    return slice;
  });
  slices = slices.filter((s) => s.origin !== '' || s.destination !== '' || s.date !== '');
  const given = lower(p.tripType);
  const tripType = TRIP_TYPES.includes(given) ? given : inferTripType(slices);
  if (tripType === 'multi_city' && slices.every((s) => isDate(s.date))) {
    slices = slices
      .map((slice, at) => ({ slice, at }))
      .sort((a, b) =>
        a.slice.date < b.slice.date ? -1 : a.slice.date > b.slice.date ? 1 : a.at - b.at
      )
      .map((entry) => entry.slice);
  }

  const pax = isObj(p.passengers) ? p.passengers : {};
  const otherAdults = ['youth', 'seniors'].some((key) => (num(pax[key]) ?? 0) > 0);
  /** @type {Record<string, any>} */
  const passengers = {
    adults: countOf(pax.adults, otherAdults ? 0 : 1),
    children: countOf(pax.children, 0),
    infants: countOf(pax.infants, 0),
  };
  for (const key of OPTIONAL_COUNTS) {
    const value = countOf(pax[key], 0);
    if (value !== 0) passengers[key] = value;
  }
  if (Array.isArray(pax.childAges) && pax.childAges.length)
    passengers.childAges = [...pax.childAges];

  /** @type {Record<string, any>} */
  const out = {
    tripType,
    slices,
    passengers,
    cabin: lower(p.cabin).replace(/[\s-]+/g, '_') || 'economy',
  };
  if (Array.isArray(p.fareTypes)) {
    const fareTypes = [...new Set(p.fareTypes.map(lower).filter((t) => t !== ''))];
    if (fareTypes.length) out.fareTypes = fareTypes;
  }
  for (const flag of FLAGS) if (typeof p[flag] === 'boolean') out[flag] = p[flag];
  const maxStops = num(p.maxStops);
  if (maxStops !== undefined) out.maxStops = Math.min(2, Math.max(0, Math.trunc(maxStops)));
  if (isObj(p.airlines)) {
    const include = codeList(p.airlines.include);
    const exclude = codeList(p.airlines.exclude);
    if (include || exclude) {
      out.airlines = {};
      if (include) out.airlines.include = include;
      if (exclude) out.airlines.exclude = exclude;
    }
  }
  if (Array.isArray(p.alliances)) {
    const alliances = [...new Set(p.alliances.map(str).filter((a) => a !== undefined))];
    if (alliances.length) out.alliances = alliances;
  }
  const maxDuration = num(p.maxDurationMinutes);
  if (maxDuration !== undefined && maxDuration > 0)
    out.maxDurationMinutes = Math.trunc(maxDuration);
  const currency = str(p.currency);
  if (currency) out.currency = currency.toUpperCase();
  if (RESULT_MODES.includes(p.resultMode)) out.resultMode = p.resultMode;
  if (isObj(p.context)) {
    /** @type {Record<string, any>} */
    const context = {};
    const bookingId = str(p.context.bookingId);
    if (bookingId) context.bookingId = bookingId;
    if (Array.isArray(p.context.sliceIds) && p.context.sliceIds.length) {
      context.sliceIds = p.context.sliceIds.map(String);
    }
    if (Object.keys(context).length) out.context = context;
  }
  const radius = num(p.nearbyRadiusKm);
  if (radius !== undefined && radius > 0) out.nearbyRadiusKm = radius;
  const corporateCodes = codeList(p.corporateCodes);
  if (corporateCodes) out.corporateCodes = corporateCodes;
  const sources = codeList(p.sources);
  if (sources) out.sources = sources;
  if (isObj(p.via)) {
    const include = codeList(p.via.include);
    const exclude = codeList(p.via.exclude);
    if (include || exclude) {
      out.via = {};
      if (include) out.via.include = include;
      if (exclude) out.via.exclude = exclude;
    }
  }
  return /** @type {SearchParams} */ (out);
}

/**
 * History with `params` moved to the front (structural duplicates removed, capped).
 * @param {unknown} history @param {SearchParams} params
 * @returns {SearchParams[]}
 */
function pushHistory(history, params) {
  const key = stableStringify(params);
  const rest = historyOf(history).filter((entry) => stableStringify(entry) !== key);
  return [params, ...rest].slice(0, HISTORY_MAX);
}

/** @param {unknown} history @returns {SearchParams[]} the stored entries that are objects */
function historyOf(history) {
  return Array.isArray(history) ? history.filter(isObj) : [];
}

/**
 * The envelope `meta` of what a request resolved with: the unwrapped `HttpResponse` (untouched
 * envelope on `raw`) or a plain `{ data, meta }` envelope (stream events).
 * @param {unknown} envelope
 * @returns {Record<string, any>}
 */
function envelopeMeta(envelope) {
  if (!isObj(envelope)) return {};
  if (isObj(envelope.raw) && Array.isArray(envelope.raw.data)) {
    return isObj(envelope.raw.meta) ? envelope.raw.meta : {};
  }
  return isObj(envelope.meta) ? envelope.meta : {};
}

/** @param {unknown} envelope @returns {Record<string, any>[]} the raw offers of an envelope */
function envelopeData(envelope) {
  if (Array.isArray(envelope)) return envelope.filter(isObj);
  if (!isObj(envelope)) return [];
  if (isObj(envelope.raw) && Array.isArray(envelope.raw.data))
    return envelope.raw.data.filter(isObj);
  return Array.isArray(envelope.data) ? envelope.data.filter(isObj) : [];
}

/** @param {unknown} envelope @returns {Record<string, any>|undefined} `dictionaries.locations` */
function envelopeLocations(envelope) {
  if (!isObj(envelope)) return undefined;
  const raw = isObj(envelope.raw) ? envelope.raw : envelope;
  const dictionaries = isObj(raw.dictionaries)
    ? raw.dictionaries
    : envelopeMeta(envelope).dictionaries;
  return isObj(dictionaries) && isObj(dictionaries.locations) ? dictionaries.locations : undefined;
}

/**
 * Providers still answering according to the facade `meta`: `0` when `status` is `complete`, else
 * `providersPending`, else `1` for a `pending` / `streaming` status without a count.
 * @param {Record<string, any>} meta
 * @returns {number}
 */
function pendingOf(meta) {
  const status = lower(meta.status);
  if (status === 'complete') return 0;
  const pending = num(meta.providersPending);
  if (pending !== undefined && pending > 0) return Math.floor(pending);
  return status === 'pending' || status === 'streaming' ? 1 : 0;
}

/**
 * `Retry-After` of a response in ms (delta seconds or an HTTP date), `undefined` when absent.
 * @param {unknown} response @param {number} now
 * @returns {number|undefined}
 */
function retryAfterOf(response, now) {
  const headers = isObj(response) ? response.headers : undefined;
  const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(String(raw));
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * One‑way params of trip slice `i`, for the fan‑out of a split search.
 * @param {SearchParams} params @param {number} i
 * @returns {SearchParams}
 */
function sliceParams(params, i) {
  return { ...params, tripType: 'one_way', slices: [params.slices[i]], resultMode: 'combined' };
}

/**
 * Filters without their empty members and without the members that still hold their default, as
 * sent to a server‑filtered session.
 * @param {Filters} filters
 * @param {Filters} defaults  `defaultFilters(facets)`
 * @returns {Record<string, unknown>|undefined}
 */
function compactFilters(filters, defaults) {
  /** @type {Record<string, unknown>} */
  const out = {};
  const base = /** @type {Record<string, unknown>} */ (isObj(defaults) ? defaults : {});
  for (const [key, value] of Object.entries(isObj(filters) ? filters : {})) {
    if (value === undefined || value === null) continue;
    if (hasOwn(base, key) && deepEqual(base[key], value)) continue;
    if (Array.isArray(value)) {
      if (value.length) out[key] = value;
    } else if (isObj(value)) {
      /** @type {Record<string, unknown>} */
      const inner = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) continue;
        inner[k] = v;
      }
      if (Object.keys(inner).length) out[key] = inner;
    } else {
      out[key] = value;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Alliance → carrier codes table out of `bootstrap.limits.alliances` (a record) or the list
 * `places.alliances()` resolves with (`{ code, name, airlines }[]`, keyed by code and by name).
 * @param {unknown} value
 * @returns {Record<string, string[]>|undefined}
 */
function allianceTable(value) {
  /** @type {Record<string, string[]>} */
  const out = {};
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!isObj(entry) || !Array.isArray(entry.airlines)) continue;
      for (const key of [str(entry.code), str(entry.name)]) if (key) out[key] = entry.airlines;
    }
  } else if (isObj(value)) {
    for (const [key, list] of Object.entries(value)) if (Array.isArray(list)) out[key] = list;
  }
  // The adapter looks a name up as given, lower-cased and upper-cased: index the lower-case form too.
  for (const key of Object.keys(out)) {
    const folded = key.toLowerCase();
    if (!hasOwn(out, folded)) out[folded] = out[key];
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Whether two totals differ (exactly, within one currency; another currency always differs).
 * @param {Money|undefined} a @param {Money|undefined} b
 */
function priceDiffers(a, b) {
  if (!isObj(a) || !isObj(b)) return false;
  if (a.currency !== b.currency) return true;
  try {
    return compareMoney(a, b) !== 0;
  } catch {
    return a.amount !== b.amount;
  }
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the `search` module (`client.search`): registers the `search` slice (only `history` is
 * persisted) and returns its API behind the access guard (`search.*` is `'open'` by default). The
 * network functions are guarded under `search.<name>`; the synchronous ones (reads, pure helpers,
 * local setters, `stop` / `cancel`) only by a rule that names them, never by a `'search.*'`
 * wildcard, so they keep returning values instead of promises.
 * Effects: state `search` (initial) · storage read (history) · a store subscription on
 * `offers.selection.bySlice`, released by `destroy()`.
 * @param {import('../core/context.js').ModuleContext} ctx
 * @returns {SearchApi}  the API of docs/api/05-search.md §1 plus `destroy()`
 */
export function createSearchModule(ctx) {
  const { store, events, http, endpoints, timers } = ctx;

  /** @returns {Record<string, any>} `config.search`, tolerant of a config without it */
  const searchConfig = () =>
    isObj(ctx.config) && isObj(ctx.config.search) ? ctx.config.search : {};
  /** @returns {'per_slice'|'combined'|'auto'} the configured default result mode */
  const configuredResultMode = () => {
    const mode = searchConfig().resultMode;
    return mode === 'combined' || mode === 'auto' ? mode : 'per_slice';
  };

  const emptyFacets = computeFacets([]);
  /** @type {SearchState} */
  const initial = {
    status: 'idle',
    sessionId: null,
    params: null,
    offers: { byId: {}, allIds: [] },
    sliceOffers: [],
    facets: emptyFacets,
    filters: defaultFilters(emptyFacets),
    sort: DEFAULT_SORT,
    visibleIds: [],
    summary: { count: 0 },
    expiresAt: null,
    resultMode: configuredResultMode() === 'combined' ? 'combined' : 'per_slice',
    error: null,
    history: [],
    compare: [],
    meta: null,
    insights: null,
  };
  store.registerSlice(SLICE, { initial, persist: { pick: ['history'] } });

  // ── resources of this instance (released by destroy) ──
  /** @type {Set<unknown>} */
  const handles = new Set();
  /** @type {Set<{ cancel: (reason?: string) => void }>} */
  const pollers = new Set();
  /** @type {Set<{ close: () => void }>} */
  const streams = new Set();
  /** @type {Set<string>} */
  const tags = new Set();
  /**
   * Searches still preparing their request (alliance lookup): their run has not begun, so a newer
   * search, `cancel()` and `destroy()` reach them here.
   * @type {Set<{ tag: string, controller: AbortController }>}
   */
  const preparing = new Set();
  /** @type {Run|null} */
  let active = null;
  let seq = 0;
  let destroyed = false;
  /** @type {unknown} */
  let expiringTimer = null;
  /** @type {unknown} */
  let expiredTimer = null;
  /** @type {unknown} */
  let requeryTimer = null;
  /** The filtered re‑query in flight; a newer one aborts it. @type {AbortController|null} */
  let requeryInFlight = null;

  // ── small closures ──

  /** @returns {SearchState} */
  const state = () => /** @type {SearchState} */ (store.getState()[SLICE]);

  // A function that re-enters another public one (`get` → `create` when the session is gone,
  // `poll` → `get` for another session, `refresh` → the `create` request) keeps the access level
  // of the function it stands in for.
  const guardedCreate = ctx.access.guard('search.create', create);
  const guardedGet = ctx.access.guard('search.get', get);
  const guardedRerun = ctx.access.guard('search.create', rerun);
  /** @param {string} key @returns {boolean} whether calling `key` now passes the access check */
  const allowed = (key) => ctx.access.can(key);

  /** @param {string} event @param {Record<string, unknown>} payload */
  const emit = (event, payload) => events.emit(event, payload);

  /** @param {'debug'|'info'|'warn'|'error'} level @param {string} message @param {unknown} [data] */
  function log(level, message, data) {
    const logger = ctx.logger;
    if (logger && typeof logger[level] === 'function') logger[level](message, data);
  }

  /** @param {string} event @param {Record<string, unknown>} props */
  function track(event, props) {
    try {
      if (ctx.telemetry && typeof ctx.telemetry.track === 'function')
        ctx.telemetry.track(event, props);
    } catch (e) {
      log('debug', 'search: telemetry failed', { error: e });
    }
  }

  /** @param {() => void} fn @param {number} ms @returns {unknown} a tracked timeout handle */
  function later(fn, ms) {
    const handle = timers.setTimeout(
      () => {
        handles.delete(handle);
        fn();
      },
      Math.min(Math.max(0, ms), MAX_TIMER_MS)
    );
    handles.add(handle);
    return handle;
  }

  /** @param {unknown} handle */
  function clear(handle) {
    if (handle === null || handle === undefined) return;
    timers.clearTimeout(handle);
    handles.delete(handle);
  }

  function clearExpiry() {
    clear(expiringTimer);
    clear(expiredTimer);
    expiringTimer = expiredTimer = null;
  }

  function clearRequery() {
    clear(requeryTimer);
    requeryTimer = null;
  }

  /** @param {string} reason @returns {AbortError} the rejection of a search that never began */
  const abandoned = (reason) =>
    new AbortError(
      reason === 'destroyed' ? 'The search module was destroyed' : `Search ${reason}`,
      {
        reason,
      }
    );

  /**
   * Give up the searches that are still preparing their request — those under `tag`, or all of
   * them — so that an older call can never take the slice from a newer one.
   * @param {string|undefined} tag @param {'superseded'|'cancelled'|'destroyed'} reason
   */
  function abandonPreparing(tag, reason) {
    for (const entry of Array.from(preparing)) {
      if (tag !== undefined && entry.tag !== tag) continue;
      preparing.delete(entry);
      entry.controller.abort(reason);
    }
  }

  /** @param {Run|null} run @returns {boolean} whether `run` still owns the slice */
  const isLive = (run) => !destroyed && run !== null && active === run;

  /** @returns {Record<string, any>} `bootstrap.limits` */
  function limitsOf() {
    const bootstrap = store.getState().bootstrap;
    return isObj(bootstrap) && isObj(bootstrap.limits) ? bootstrap.limits : {};
  }

  /** @returns {string|undefined} the display currency (prefs, else config) */
  function defaultCurrency() {
    const prefs = store.getState().prefs;
    const currency =
      (isObj(prefs) && str(prefs.currency)) || str(ctx.config && ctx.config.currency);
    return currency ? currency.toUpperCase() : undefined;
  }

  /**
   * Config‑level inputs of the request builders (`SearchRequestOptions` of the adapter).
   * @returns {Record<string, any>}
   */
  function requestOptions() {
    const limits = limitsOf();
    const cfg = searchConfig();
    /** @type {Record<string, any>} */
    const options = { limits };
    const sources = codeList(cfg.sources) || codeList(limits.sources);
    if (sources) options.sources = sources;
    const upsells = num(cfg.maxUpsellOffers ?? limits.maxUpsellOffers);
    if (upsells !== undefined) options.maxUpsellOffers = upsells;
    const currency = defaultCurrency();
    if (currency) options.currency = currency;
    const corporateCodes = codeList(limits.corporateCodes);
    if (corporateCodes) options.corporateCodes = corporateCodes;
    const alliances = allianceTable(limits.alliances);
    if (alliances) options.alliances = alliances;
    return options;
  }

  /** @param {ValidationIssue} issue @returns {ValidationIssue} with a translated message when one exists */
  function localize(issue) {
    const i18n = ctx.i18n;
    if (!i18n || typeof i18n.t !== 'function' || typeof i18n.hasKey !== 'function') return issue;
    if (typeof issue.message !== 'string' || !issue.message.startsWith('validation.')) return issue;
    try {
      if (!i18n.hasKey(issue.message)) return issue;
      return { ...issue, message: i18n.t(issue.message, isObj(issue.params) ? issue.params : {}) };
    } catch {
      return issue;
    }
  }

  /**
   * Validate normalised params: the `searchParams` schema under `bootstrap.limits` (seated versus
   * total travelers, infants per adult, legs, advance days, enumerations), what the provider request
   * would drop (`searchRequestIssues`: unsupported fare types, flex dates next to nearby airports,
   * unknown alliances) and whatever the request builder itself refuses. Dates are airport‑local:
   * one is past only when it is past in every time zone, never by this device's calendar alone.
   * @param {SearchParams} params  normalised
   * @param {Record<string, any>} [options]  request options (default: `requestOptions()`)
   * @returns {ValidationResult}
   */
  function validateParams(params, options = requestOptions()) {
    const context = { today: today(undefined, ctx.now()) };
    let base;
    try {
      base = runSchema(schemas.searchParams(limitsOf()), params, context);
    } catch (e) {
      // Inconsistent limits from the backend must not make every search invalid.
      log('warn', 'search: bootstrap.limits are unusable, validating with the defaults', {
        error: e,
      });
      base = runSchema(schemas.searchParams({}), params, context);
    }
    // A departure date is local to its airport, the reference day above to this device: a date is
    // only refused as past once it is past everywhere on earth (the day in UTC−12), so a traveler
    // ahead of the origin's zone can still search its "today".
    const lastToday = iso(ctx.now() - LAST_ZONE_LAG_MS).slice(0, 10);
    const slices = Array.isArray(params.slices) ? params.slices : [];
    /** @type {ValidationIssue[]} */
    const issues = base.issues
      .filter((issue) => {
        if (issue.code !== 'past') return true;
        const match = /^slices\[(\d+)\]\.date$/.exec(issue.path);
        const slice = match ? slices[Number(match[1])] : undefined;
        return !(isObj(slice) && isDate(slice.date) && slice.date >= lastToday);
      })
      .map(localize);
    const schemaValid = issues.length === 0;
    const seen = new Set(issues.map((i) => `${i.path}|${i.code}`));
    const paths = new Set(issues.map((i) => i.path));
    /** @param {ValidationIssue[]} list */
    const add = (list) => {
      for (const issue of list) {
        const key = `${issue.path}|${issue.code}`;
        if (seen.has(key)) continue;
        seen.add(key);
        issues.push(issue);
      }
    };
    add(searchRequestIssues(params, { alliances: options.alliances, limits: options.limits }));
    if (schemaValid) {
      try {
        toSearchRequest(params, options);
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        add(e.issues.filter((issue) => !paths.has(issue.path)));
      }
    }
    return { valid: issues.length === 0, issues };
  }

  // ── selection (lives in the `offers` slice) ──

  /** @returns {{ offerId: string|undefined, bySlice: Record<string, any> }} */
  function readSelection() {
    const offers = store.getState()[OFFERS_SLICE];
    const selection = isObj(offers) && isObj(offers.selection) ? offers.selection : {};
    return {
      offerId: str(selection.offerId),
      bySlice: isObj(selection.bySlice) ? selection.bySlice : {},
    };
  }

  /**
   * Merge `patch` into `offers.selection`. The slice belongs to the offers module; when no such
   * module registered it (an isolated context), a minimal one in the documented shape is added.
   * @param {Record<string, unknown>} patch @param {string} action
   */
  function writeSelection(patch, action) {
    // Reading the sibling first lets a lazily created offers module register its own slice.
    void ctx.modules.offers;
    if (!store.hasSlice(OFFERS_SLICE)) {
      store.registerSlice(OFFERS_SLICE, {
        initial: {
          selection: { offerId: null, bySlice: {} },
          detailsById: {},
          fareFamiliesById: {},
          repriceById: {},
        },
      });
    }
    store.set(
      OFFERS_SLICE,
      (o) => {
        const base = isObj(o) ? o : {};
        const selection = isObj(base.selection) ? base.selection : {};
        return { ...base, selection: { ...selection, ...patch } };
      },
      { action }
    );
  }

  /**
   * The chosen offer per trip slice, restricted to choices that belong to the current result set.
   * @param {{ offers: SearchState['offers'], sliceOffers: string[][] }} s
   * @param {Record<string, any>} bySlice
   * @returns {Map<number, SliceOffer>}
   */
  function chosenOffers(s, bySlice) {
    /** @type {Map<number, SliceOffer>} */
    const chosen = new Map();
    for (const [key, value] of Object.entries(bySlice)) {
      const index = Number(key);
      const id = str(value);
      if (!Number.isInteger(index) || index < 0 || !id) continue;
      const list = s.sliceOffers[index];
      if (!Array.isArray(list) || !list.includes(id) || !hasOwn(s.offers.byId, id)) continue;
      chosen.set(index, /** @type {SliceOffer} */ (s.offers.byId[id]));
    }
    return chosen;
  }

  /**
   * Whether the offers of two trip slices can be booked together (`filters.combinable`, the
   * earlier slice first: the lists know the slice of an offer even when the offer object, replaced
   * by a priced copy, no longer says).
   * @param {number} i @param {SliceOffer} a @param {number} j @param {SliceOffer} b
   */
  function canCombine(i, a, j, b) {
    return i < j ? combinable(a, b) : combinable(b, a);
  }

  /**
   * The slice the user is choosing now: the first one without a choice, else the last.
   * @param {string[][]} sliceIds @param {Map<number, SliceOffer>} chosen
   */
  function activeSlice(sliceIds, chosen) {
    for (let i = 0; i < sliceIds.length; i += 1) if (!chosen.has(i)) return i;
    return Math.max(0, sliceIds.length - 1);
  }

  // ── derived state ──

  /**
   * Default filters of a result set: nothing hidden, except the requested `maxDurationMinutes`
   * (the provider cannot filter on it, C‑14).
   * @param {Facets} facets @param {SearchParams|null} params
   * @returns {Filters}
   */
  function baseFilters(facets, params) {
    const filters = defaultFilters(facets);
    if (params && typeof params.maxDurationMinutes === 'number') {
      filters.durationMax = params.maxDurationMinutes;
    }
    return filters;
  }

  /**
   * Visible ids and summary of a result set under `filters`, `sort` and the per‑slice selection.
   * Combined mode: the filtered, sorted combined offers. Per‑slice mode: each slice's offers
   * filtered, narrowed to those combinable with the offers chosen for the other slices, sorted;
   * the summary describes the slice being chosen. A server‑filtered session is only sorted.
   * @param {{ offers: SearchState['offers'], sliceOffers: string[][], resultMode: string, filters: Filters, sort: Sort, serverFiltered?: boolean }} s
   * @returns {{ visibleIds: string[], summary: ResultsSummary }}
   */
  function derive(s) {
    const { byId, allIds } = s.offers;
    /** @param {string[]} ids */
    const pick = (ids) => ids.map((id) => byId[id]).filter(isObj);
    /** @param {any[]} list */
    const narrow = (list) => (s.serverFiltered ? list : applyFilters(list, s.filters));
    if (s.resultMode !== 'per_slice') {
      const all = pick(allIds);
      return {
        visibleIds: sortOffers(narrow(all), s.sort).map((o) => o.id),
        summary: summarize(all),
      };
    }
    const chosen = chosenOffers(s, readSelection().bySlice);
    /** @type {string[]} */
    const visibleIds = [];
    s.sliceOffers.forEach((ids, i) => {
      let list = narrow(pick(ids));
      for (const [j, other] of chosen) {
        if (j !== i) list = list.filter((offer) => canCombine(j, other, i, offer));
      }
      for (const offer of sortOffers(list, s.sort)) visibleIds.push(offer.id);
    });
    const current = s.sliceOffers[activeSlice(s.sliceOffers, chosen)] || [];
    return { visibleIds, summary: summarize(pick(current)) };
  }

  /** @param {ResultsSummary} a @param {ResultsSummary} b */
  function sameSummary(a, b) {
    return (
      a.count === b.count &&
      ['cheapest', 'fastest', 'best', 'earliest'].every((key) => a[key] === b[key])
    );
  }

  /** Recompute `visibleIds` / `summary` from the state as it stands. @param {string} action */
  function refreshDerived(action) {
    const s = state();
    const next = derive({ ...s, serverFiltered: s.meta ? s.meta.serverFiltered === true : false });
    if (deepEqual(next.visibleIds, s.visibleIds) && sameSummary(next.summary, s.summary)) return;
    store.set(SLICE, { visibleIds: next.visibleIds, summary: next.summary }, { action });
  }

  /**
   * `SearchSession` view of the slice, `null` while there is no session.
   * @returns {SearchSession|null}
   */
  function current() {
    const s = state();
    if (!s.sessionId) return null;
    const { byId, allIds } = s.offers;
    /** @param {string[]} ids */
    const pick = (ids) => ids.map((id) => byId[id]).filter(isObj);
    /** @type {SearchSession} */
    const session = {
      id: s.sessionId,
      status: s.status === 'idle' ? 'pending' : s.status,
      params: /** @type {SearchParams} */ (s.params),
      resultMode: s.resultMode,
      offers: /** @type {Offer[]} */ (pick(allIds)),
      facets: s.facets,
      summary: s.summary,
      meta: {
        total: 0,
        currency: '',
        expiresAt: s.expiresAt || '',
        providersPending: 0,
        ...(s.meta || {}),
      },
    };
    if (s.resultMode === 'per_slice') {
      session.sliceOffers = s.sliceOffers.map((ids) => /** @type {SliceOffer[]} */ (pick(ids)));
    }
    if (s.insights) session.insights = s.insights;
    return session;
  }

  // ── runs ──

  /**
   * Stop the background work of a run (poller, stream); `abort` also aborts its requests.
   * @param {Run} run @param {boolean} abort
   */
  function halt(run, abort) {
    run.stopped = true;
    if (run.poller) run.poller.cancel('stopped');
    if (run.stream) run.stream.close();
    if (abort && !run.controller.signal.aborted) run.controller.abort('superseded');
  }

  /**
   * Start a run: the previous one stops (its requests are aborted when it shares the tag), timers
   * of the previous session are cleared and in‑flight requests with `tag` are aborted. After
   * `destroy()` nothing starts any more.
   * @param {{ tag: string, params: SearchParams|null, wanted: Run['wanted'], mode: Run['mode'], autoPoll: boolean, fresh: boolean, preserve: boolean, opts: RequestOpts }} spec
   * @returns {Run}
   * @throws {AbortError} once the module is destroyed
   */
  function begin(spec) {
    if (destroyed) throw abandoned('destroyed');
    abandonPreparing(spec.tag, 'superseded');
    if (active) halt(active, active.tag === spec.tag);
    clearExpiry();
    clearRequery();
    tags.add(spec.tag);
    http.abort(spec.tag, 'superseded');
    const {
      query: _query,
      idempotencyKey: _key,
      cache: _cache,
      responseType: _type,
      ...carried
    } = isObj(spec.opts) ? spec.opts : {};
    /** @type {Run} */
    const run = {
      id: (seq += 1),
      tag: spec.tag,
      controller: new AbortController(),
      params: spec.params,
      wanted: spec.wanted,
      mode: spec.mode,
      autoPoll: spec.autoPoll,
      fresh: spec.fresh,
      preserve: spec.preserve,
      batches: 0,
      primary: null,
      subs: null,
      subIds: [],
      subWarnings: [],
      sessionId: null,
      places: {},
      fallbackExpiry: iso(ctx.now() + SESSION_TTL_MS),
      warnedExpiry: false,
      expiresAt: null,
      sessionMode: undefined,
      paged: false,
      retryAfterMs: undefined,
      stopped: false,
      completed: false,
      poller: null,
      stream: null,
      pollError: undefined,
      startedAt: ctx.now(),
      opts: /** @type {RequestOpts} */ (carried),
    };
    active = run;
    return run;
  }

  /** Remember the session id of an envelope (a local one when the facade names none). */
  function adoptSessionId(/** @type {Run} */ run, /** @type {unknown} */ envelope) {
    const id = str(envelopeMeta(envelope).sessionId);
    if (id) run.sessionId = id;
    else if (!run.sessionId) run.sessionId = `${LOCAL_PREFIX}${shortId(10)}`;
  }

  /**
   * Hydrate the places of the envelopes through `ctx.modules.places.getMany` (C‑19); failures and
   * a missing places module leave the partial places of the dictionaries.
   * @param {Run} run
   */
  async function hydratePlaces(run) {
    const places = ctx.modules.places;
    if (!places || typeof places.getMany !== 'function') return;
    /** @type {string[]} */
    const codes = [];
    for (const envelope of [run.primary, ...(run.subs || [])]) {
      const locations = envelopeLocations(envelope);
      if (!locations) continue;
      for (const code of Object.keys(locations)) {
        if (!hasOwn(run.places, code) && !codes.includes(code)) codes.push(code);
      }
    }
    if (codes.length === 0) return;
    try {
      const found = await places.getMany(codes, { signal: run.controller.signal });
      for (const code of codes) {
        run.places[code] = isObj(found) && isObj(found[code]) ? found[code] : {};
      }
    } catch (e) {
      for (const code of codes) run.places[code] = {};
      log('debug', 'search: places could not be hydrated', { error: e });
    }
  }

  /**
   * Convert the envelopes of a run into one `SearchSession` through the adapter: the session itself,
   * or — fan‑out — the per‑slice searches merged, with the combined offers of the first response
   * kept as a fallback (C‑8).
   * @param {Run} run
   * @returns {Promise<SearchSession>}
   */
  async function build(run) {
    await hydratePlaces(run);
    /** @type {Record<string, Partial<Place>>} */
    const known = {};
    for (const [code, place] of Object.entries(run.places)) {
      if (Object.keys(place).length) known[code] = place;
    }
    /**
     * Adapter options; `expiresAt` overrides what the envelopes say and is only given when they
     * name no usable deadline.
     * @param {string} [expiresAt]
     */
    const optionsFor = (expiresAt) => {
      /** @type {Record<string, any>} */
      const options = {
        resultMode: run.wanted === 'combined' ? 'combined' : 'per_slice',
        now: ctx.now(),
        ttlMs: SESSION_TTL_MS,
      };
      if (run.params) options.params = run.params;
      if (run.sessionId) options.sessionId = run.sessionId;
      if (Object.keys(known).length) options.places = known;
      if (expiresAt) options.expiresAt = expiresAt;
      return options;
    };
    // A deadline without a UTC offset names no instant: read in this device's zone it would be
    // hours off, so the session then lives for the SDK's own lifetime instead.
    /** @param {unknown} envelope @returns {string|undefined} */
    const deadlineOf = (envelope) => {
      const stamp = str(envelopeMeta(envelope).expiresAt);
      if (stamp && !isInstant(stamp) && !run.warnedExpiry) {
        run.warnedExpiry = true;
        log('warn', 'search: meta.expiresAt carries no UTC offset and is ignored', { stamp });
      }
      return stamp && isInstant(stamp) ? stamp : undefined;
    };
    const primary = fromSearchResponse(
      /** @type {any} */ (run.primary ?? []),
      optionsFor(deadlineOf(run.primary) ? undefined : run.fallbackExpiry)
    );
    if (!run.subs) return primary;
    const answered = run.subs.filter((sub) => sub !== undefined && sub !== null);
    const deadlines = /** @type {string[]} */ (answered.map(deadlineOf).filter(Boolean));
    // Every slice names its deadline: the adapter takes the earliest. Otherwise the earliest
    // usable one, else the SDK's own lifetime.
    const override =
      deadlines.length === answered.length && deadlines.length > 0
        ? undefined
        : deadlines.sort((x, y) => Date.parse(x) - Date.parse(y))[0] || run.fallbackExpiry;
    const merged = mergeOneWaySearches(/** @type {any} */ (run.subs), {
      ...optionsFor(override),
      sessionIds: run.subIds,
    });
    merged.offers = primary.offers;
    merged.meta.total += primary.meta.total;
    const warnings = [
      ...(primary.meta.warnings || []),
      ...(merged.meta.warnings || []),
      ...run.subWarnings,
    ];
    if (warnings.length) merged.meta.warnings = warnings;
    const a = Date.parse(primary.meta.expiresAt);
    const b = Date.parse(merged.meta.expiresAt);
    if (Number.isFinite(a) && (!Number.isFinite(b) || a < b))
      merged.meta.expiresAt = primary.meta.expiresAt;
    return merged;
  }

  /** @param {Run} run @returns {number} providers still pending across the run's sessions */
  function runPending(run) {
    if (run.mode === 'single') return 0;
    if (run.subs) {
      return run.subs.reduce((n, sub) => {
        const meta = envelopeMeta(sub);
        return n + (str(meta.sessionId) ? pendingOf(meta) : 0);
      }, 0);
    }
    // Without a facade session there is nothing to ask again.
    if (!run.sessionId || run.sessionId.startsWith(LOCAL_PREFIX)) return 0;
    return pendingOf(envelopeMeta(run.primary));
  }

  /**
   * Merge a converted batch into the slice: offers by id, tags, facets, filters (defaults on a
   * fresh result set), visible ids, summary and meta.
   * @param {Run} run
   * @param {SearchSession} session
   * @param {{ action: string, status?: SearchState['status'], replaceLists?: boolean, pending?: number }} how
   * @returns {{ ids: string[], added: number }}  the ids of the batch and how many were new
   */
  function applyBatch(run, session, how) {
    const prev = state();
    const fresh = run.fresh && run.batches === 0;
    run.batches += 1;
    const reset = fresh || how.replaceLists === true;
    /** @type {Record<string, any>} */
    const byId = fresh ? {} : { ...prev.offers.byId };
    /** @type {string[]} */
    const allIds = reset ? [] : [...prev.offers.allIds];
    /** @type {string[][]} */
    const sliceIds = reset ? [] : prev.sliceOffers.map((ids) => [...ids]);
    /** @type {string[]} */
    const batchIds = [];
    let added = 0;

    /** @param {any[]} list @param {string[]} into */
    const merge = (list, into) => {
      const seen = new Set(into);
      for (const offer of Array.isArray(list) ? list : []) {
        if (!isObj(offer) || !str(offer.id)) continue;
        if (!hasOwn(byId, offer.id)) added += 1;
        byId[offer.id] = offer;
        batchIds.push(offer.id);
        // Inline upsells are siblings of a listed offer (reached through `upsellOfferIds`).
        if (offer.isUpsell === true || seen.has(offer.id)) continue;
        seen.add(offer.id);
        into.push(offer.id);
      }
    };
    merge(session.offers, allIds);
    const lists = Array.isArray(session.sliceOffers) ? session.sliceOffers : [];
    const sliceCount = Math.max(
      lists.length,
      sliceIds.length,
      run.wanted !== 'combined' && lists.length && run.params ? run.params.slices.length : 0
    );
    for (let i = 0; i < sliceCount; i += 1) {
      if (!Array.isArray(sliceIds[i])) sliceIds[i] = [];
      merge(lists[i], sliceIds[i]);
    }

    // A page names the combinations among its own offers only: across pages they are unknown.
    // No such list may hide an offer of another page — the pair is validated by pricing (C‑8).
    const facade = envelopeMeta(run.primary);
    if (facade.hasMore === true || str(facade.cursor)) run.paged = true;
    if (run.paged) {
      for (const id of sliceIds.flat()) {
        const offer = byId[id];
        if (!isObj(offer) || offer.combinableWith === undefined) continue;
        const { combinableWith: _partial, ...rest } = offer;
        byId[id] = rest;
      }
    }

    let resultMode = /** @type {'per_slice'|'combined'} */ ('combined');
    if (
      run.wanted !== 'combined' &&
      (sliceIds.some((ids) => ids.length > 0) ||
        (lists.length > 0 && session.resultMode === 'per_slice') ||
        (!fresh && prev.resultMode === 'per_slice' && prev.sliceOffers.length > 0))
    ) {
      resultMode = 'per_slice';
    }

    for (const ids of [allIds, ...sliceIds]) {
      for (const tagged of tagOffers(ids.map((id) => byId[id]))) byId[tagged.id] = tagged;
    }

    const params = run.params || session.params || prev.params;
    const previousMeta = !fresh && prev.meta ? prev.meta : null;
    const currency =
      str(session.meta.currency) || (previousMeta && str(previousMeta.currency)) || '';
    const resultIds = resultMode === 'per_slice' ? sliceIds.flat() : allIds;
    const facets = computeFacets(
      resultIds.map((id) => byId[id]),
      {
        ...(currency ? { currency } : {}),
        sliceCount: params && Array.isArray(params.slices) ? params.slices.length : 1,
      }
    );
    const keep = !fresh || run.preserve;
    const filters = keep ? prev.filters : baseFilters(facets, params);
    const sort = keep ? prev.sort : DEFAULT_SORT;

    if (fresh || !run.sessionMode) run.sessionMode = session.meta.sessionMode;
    /** @type {NonNullable<SearchState['meta']>} */
    const meta = {
      total: reset
        ? session.meta.total
        : Math.max(session.meta.total, previousMeta ? previousMeta.total : 0),
      currency,
      expiresAt: str(session.meta.expiresAt) || prev.expiresAt || '',
      providersPending: how.pending === undefined ? runPending(run) : how.pending,
      sessionMode: /** @type {any} */ (run.sessionMode),
    };
    const cursor = str(facade.cursor);
    if (cursor) meta.cursor = cursor;
    if (typeof facade.hasMore === 'boolean') meta.hasMore = facade.hasMore;
    if (facade.serverFiltered === true) meta.serverFiltered = true;
    const warnings = session.meta.warnings || (previousMeta && previousMeta.warnings);
    if (warnings && warnings.length) meta.warnings = warnings;
    if (run.subs && run.subIds.length) meta.sessionIds = [...run.subIds];
    else if (previousMeta && previousMeta.sessionIds) meta.sessionIds = previousMeta.sessionIds;

    const derived = derive({
      offers: { byId, allIds },
      sliceOffers: sliceIds,
      resultMode,
      filters,
      sort,
      serverFiltered: meta.serverFiltered === true,
    });
    store.set(
      SLICE,
      (s) => ({
        ...s,
        status: how.status || s.status,
        sessionId: str(session.id) || s.sessionId,
        params,
        offers: { byId, allIds },
        sliceOffers: sliceIds,
        facets,
        filters,
        sort,
        visibleIds: derived.visibleIds,
        summary: derived.summary,
        expiresAt: meta.expiresAt || null,
        resultMode,
        error: null,
        compare: fresh ? [] : s.compare.filter((id) => hasOwn(byId, id)),
        meta,
        insights: fresh ? null : s.insights,
      }),
      { action: how.action }
    );
    return { ids: batchIds, added };
  }

  /**
   * Arm `search:expiring` (60 s before) and `search:expired` for the session of `run`. A deadline
   * beyond what one timer can wait for (2^31 − 1 ms) is reached in several legs, never early.
   */
  function armExpiry(/** @type {Run} */ run, /** @type {string|null} */ expiresAt) {
    if (!expiresAt || run.expiresAt === expiresAt) return;
    const at = Date.parse(expiresAt);
    if (!Number.isFinite(at)) return;
    run.expiresAt = expiresAt;
    clearExpiry();
    /**
     * @param {number} due  epoch ms
     * @param {() => void} fn
     * @param {(handle: unknown) => void} keep  stores the pending handle (`null` once fired)
     */
    const schedule = (due, fn, keep) => {
      const wait = due - ctx.now();
      keep(
        later(() => {
          if (wait > MAX_TIMER_MS) {
            schedule(due, fn, keep);
            return;
          }
          keep(null);
          fn();
        }, wait)
      );
    };
    // A session that is past its deadline already is not announced as about to expire.
    if (at > ctx.now()) {
      schedule(
        at - EXPIRING_LEAD_MS,
        () => {
          if (!isLive(run)) return;
          emit('search:expiring', {
            sessionId: state().sessionId,
            expiresAt,
            remainingMs: Math.max(0, at - ctx.now()),
          });
        },
        (handle) => {
          expiringTimer = handle;
        }
      );
    }
    schedule(
      at,
      () => expire(run),
      (handle) => {
        expiredTimer = handle;
      }
    );
  }

  /**
   * The session is gone (timer, or the backend said so): polling stops, results stay visible.
   * Announced once per session, however many requests find it gone.
   * @param {Run} run @param {unknown} [error]
   */
  function expire(run, error) {
    if (!isLive(run)) return;
    halt(run, false);
    clearExpiry();
    clearRequery();
    const s = state();
    const next = isSdkError(error) ? error : s.error;
    const already = s.status === 'expired';
    if (already && next === s.error) return;
    store.set(SLICE, { status: 'expired', error: next }, { action: 'search/expired' });
    if (!already) emit('search:expired', { sessionId: s.sessionId, expiresAt: s.expiresAt });
  }

  /** Mark the run complete and announce it once. */
  function finish(/** @type {Run} */ run, /** @type {Record<string, unknown>} */ extra = {}) {
    if (run.completed) return;
    run.completed = true;
    if (state().status !== 'complete') {
      store.set(SLICE, { status: 'complete' }, { action: 'search/complete' });
    }
    const s = state();
    emit('search:complete', {
      sessionId: s.sessionId,
      session: current(),
      count: s.resultMode === 'per_slice' ? s.sliceOffers.flat().length : s.offers.allIds.length,
      total: s.meta ? s.meta.total : 0,
      durationMs: Math.max(0, ctx.now() - run.startedAt),
      ...extra,
    });
  }

  /**
   * Apply a batch, arm the expiry and emit `search:results` (+ `search:complete` once).
   * @param {Run} run @param {SearchSession} session
   * @param {{ action: string, complete: boolean, keepStatus?: boolean, replaceLists?: boolean, pending?: number }} how
   * @returns {{ ids: string[], added: number }}
   */
  function commit(run, session, how) {
    // A batch that lands after the expiry (a request in flight when the timer fired, a manual
    // poll) does not revive the session — unless the backend moved its deadline.
    const deadline = Date.parse(session.meta.expiresAt);
    const lapsed =
      state().status === 'expired' && !(Number.isFinite(deadline) && deadline > ctx.now());
    const keepStatus = how.keepStatus === true || lapsed;
    // A stopped run takes no further batches on its own: what it holds is the result.
    const status = keepStatus ? undefined : how.complete || run.stopped ? 'complete' : 'streaming';
    const batch = applyBatch(run, session, {
      action: how.action,
      status,
      replaceLists: how.replaceLists,
      pending: how.pending,
    });
    const s = state();
    armExpiry(run, s.expiresAt);
    emit('search:results', {
      sessionId: s.sessionId,
      offers: batch.ids.map((id) => s.offers.byId[id]).filter(isObj),
      added: batch.added,
      count: s.resultMode === 'per_slice' ? s.sliceOffers.flat().length : s.offers.allIds.length,
      total: s.meta ? s.meta.total : 0,
      status: s.status,
      providersPending: s.meta ? s.meta.providersPending : 0,
      resultMode: s.resultMode,
      batch: run.batches,
    });
    if (how.complete && !keepStatus) finish(run);
    return batch;
  }

  /**
   * A run failed. Aborts of a live run read as a cancellation, a vanished session as an expiry,
   * anything else as `search:error`. Returns the normalised error for the caller to throw.
   * @param {Run} run @param {unknown} error
   * @returns {import('../errors/index.js').SdkError}
   */
  function fail(run, error) {
    const err = isSdkError(error) ? error : wrap(error);
    if (!isLive(run)) return err;
    if (isAbort(error) || isAbort(err)) {
      halt(run, false);
      const s = state();
      if (s.status === 'pending' || s.status === 'streaming') {
        store.set(SLICE, { status: 'cancelled' }, { action: 'search/cancelled' });
        emit('search:cancelled', { sessionId: s.sessionId, tag: run.tag, reason: 'aborted' });
      }
      keepExpiry(run);
      return err;
    }
    if (err instanceof SearchExpiredError && state().sessionId) {
      expire(run, err);
      return err;
    }
    halt(run, false);
    const s = state();
    store.set(SLICE, { status: 'error', error: err }, { action: 'search/error' });
    emit('search:error', { error: err, sessionId: s.sessionId, params: s.params });
    keepExpiry(run);
    return err;
  }

  /**
   * A run that failed may leave an earlier session on screen (a refresh, a reload of the current
   * session, `keepPrevious`): its results still expire, so the timers its start cleared come back.
   * @param {Run} run
   */
  function keepExpiry(run) {
    const s = state();
    if (s.sessionId && s.status !== 'expired') armExpiry(run, s.expiresAt);
  }

  /**
   * What every GET of a server‑filtered session asks under — the re‑query, but also its polls and
   * pages, which would otherwise bring back the offers the filters on screen exclude. Empty for a
   * session filtered locally.
   * @returns {Record<string, unknown>}
   */
  function serverQuery() {
    const s = state();
    if (!s.meta || s.meta.serverFiltered !== true) return {};
    return {
      filters: compactFilters(s.filters, defaultFilters(s.facets)),
      sort: s.sort.key,
      dir: s.sort.dir || 'asc',
    };
  }

  /**
   * One poll of the run's pending sessions, merged into the slice.
   * @param {Run} run @param {RequestOpts} opts
   * @returns {Promise<{ complete: boolean, retryAfterMs?: number }>}
   */
  async function pollOnce(run, opts) {
    const signal = combineSignals(opts.signal, run.controller.signal);
    /** @type {number|undefined} */
    let retryAfterMs;
    /** @param {string} id @param {Record<string, unknown>} [query] */
    const request = async (id, query = {}) => {
      const res = await http.get(endpoints.get('search.poll', { id }), {
        ...opts,
        tag: run.tag,
        signal,
        query: { ...query, ...(isObj(opts.query) ? opts.query : {}) },
      });
      const wait = retryAfterOf(res, ctx.now());
      if (wait !== undefined) retryAfterMs = Math.max(retryAfterMs ?? 0, wait);
      return res;
    };
    if (run.subs) {
      const subs = run.subs;
      await Promise.all(
        subs.map(async (sub, i) => {
          const meta = envelopeMeta(sub);
          const id = str(meta.sessionId);
          if (!id || pendingOf(meta) === 0) return;
          subs[i] = await request(id);
        })
      );
    } else {
      const id = run.sessionId;
      if (!id || id.startsWith(LOCAL_PREFIX)) return { complete: true };
      run.primary = await request(id, serverQuery());
      adoptSessionId(run, run.primary);
    }
    if (!isLive(run)) return { complete: true };
    const session = await build(run);
    if (!isLive(run)) return { complete: true };
    const complete = runPending(run) === 0;
    commit(run, session, { action: 'search/poll', complete });
    return retryAfterMs === undefined ? { complete } : { complete, retryAfterMs };
  }

  /**
   * A failed poll of a live session: 404 / 410 mean the session is gone.
   * @param {Run} run @param {unknown} error
   * @returns {import('../errors/index.js').SdkError}
   */
  function pollFailure(run, error) {
    const err = isSdkError(error) ? error : wrap(error);
    if (!(err instanceof NotFoundError) && !(err instanceof SearchExpiredError)) return err;
    const expired =
      err instanceof SearchExpiredError
        ? err
        : new SearchExpiredError('Search session expired', {
            sessionId: run.sessionId || undefined,
            requestId: err.requestId,
            cause: err,
          });
    expire(run, expired);
    return expired;
  }

  /** Poll in the background until the run is complete (`utils/async.poll`). */
  function startPolling(/** @type {Run} */ run) {
    const cfg = searchConfig();
    const poller = pollUntil(
      async (attempt, { signal }) => {
        // Attempt 1 stands for the response already in hand: wait one interval (or its
        // Retry-After) before the first GET.
        if (attempt === 1) {
          return run.retryAfterMs === undefined
            ? { complete: false }
            : { complete: false, retryAfterMs: run.retryAfterMs };
        }
        try {
          return await pollOnce(run, {
            ...run.opts,
            signal: combineSignals(run.opts.signal, signal),
          });
        } catch (e) {
          if (!signal.aborted) run.pollError = e;
          throw e;
        }
      },
      {
        intervalMs: num(cfg.pollIntervalMs) ?? DEFAULT_POLL_INTERVAL_MS,
        maxMs: num(cfg.maxPollMs) ?? DEFAULT_MAX_POLL_MS,
        until: (result) => result.complete === true || run.stopped || !isLive(run),
        signal: run.controller.signal,
      }
    );
    run.poller = poller;
    pollers.add(poller);
    poller.then(
      () => {
        pollers.delete(poller);
        if (run.poller === poller) run.poller = null;
      },
      (/** @type {unknown} */ error) => {
        pollers.delete(poller);
        if (run.poller === poller) run.poller = null;
        if (run.stopped || !isLive(run)) return;
        if (error !== run.pollError && error instanceof TimeoutError) {
          // The providers that did not answer in time are given up on: what arrived is the result.
          finish(run, { timedOut: true });
          return;
        }
        const err = pollFailure(run, error);
        if (!(err instanceof SearchExpiredError)) fail(run, err);
      }
    );
  }

  /** Follow the session's event stream until it completes (`search.mode: 'stream'`). */
  function openStream(/** @type {Run} */ run, /** @type {string} */ sessionId) {
    const stream = http.stream(endpoints.get('search.stream', { id: sessionId }), {
      ...run.opts,
      tag: run.tag,
      signal: combineSignals(run.opts.signal, run.controller.signal),
      maxReconnects: STREAM_MAX_RECONNECTS,
    });
    run.stream = stream;
    streams.add(stream);
    (async () => {
      try {
        for (;;) {
          const step = await stream.next();
          if (step.done || run.stopped || !isLive(run)) break;
          const event = step.value;
          const type = lower(event.type);
          const data = event.data;
          if (type === 'error') {
            throw isObj(data) && typeof data.status === 'number'
              ? errorFromProblem(/** @type {any} */ (data), {})
              : new ApiError('Search stream failed', { status: 502, retryable: true });
          }
          const isBatch = Array.isArray(data) || (isObj(data) && Array.isArray(data.data));
          if (isBatch) {
            run.primary = data;
            adoptSessionId(run, data);
            const session = await build(run);
            if (run.stopped || !isLive(run)) break;
            // A batch may come without meta: only an explicit signal ends the stream early.
            const meta = envelopeMeta(data);
            const pending = pendingOf(meta);
            const done =
              type === 'complete' ||
              type === 'done' ||
              lower(meta.status) === 'complete' ||
              (num(meta.providersPending) === 0 && pending === 0);
            commit(run, session, {
              action: 'search/stream',
              complete: done,
              pending: done ? 0 : Math.max(1, pending),
            });
            if (done) break;
          } else if (type === 'complete' || type === 'done') {
            finish(run);
            break;
          }
        }
        if (!run.stopped && isLive(run)) finish(run);
      } catch (e) {
        if (!run.stopped && isLive(run)) {
          const err = pollFailure(run, e);
          if (!(err instanceof SearchExpiredError)) fail(run, err);
        }
      } finally {
        stream.close();
        streams.delete(stream);
        if (run.stream === stream) run.stream = null;
      }
    })();
  }

  /** Keep a run that is not complete moving: stream when asked for and possible, else poll. */
  function background(/** @type {Run} */ run) {
    const id = run.sessionId;
    if (run.mode === 'stream' && !run.subs && id && !id.startsWith(LOCAL_PREFIX))
      openStream(run, id);
    else startPolling(run);
  }

  /**
   * Whether a split search must fan out (C‑8): per‑slice results were asked for, the trip has
   * several slices and the response holds no one‑way offers — unless the facade vouches for its
   * native split — or the facade flags the split as unsupported.
   * @param {Run} run @param {unknown} response
   */
  function needsFanout(run, response) {
    if (run.wanted !== 'per_slice' || !run.params || run.params.slices.length < 2) return false;
    const split = lower(envelopeMeta(response).split);
    if (split === 'unsupported') return true;
    if (split === 'native') return false;
    return !envelopeData(response).some((offer) => offer.oneWay === true);
  }

  /**
   * Alliance table for the request: `bootstrap.limits.alliances`, else `places.alliances()`.
   * @param {SearchParams} params @param {Record<string, any>} options @param {RequestOpts} opts
   */
  async function resolveAlliances(params, options, opts) {
    if (options.alliances || !Array.isArray(params.alliances) || params.alliances.length === 0)
      return;
    const places = ctx.modules.places;
    if (!places || typeof places.alliances !== 'function') return;
    try {
      const table = allianceTable(
        await places.alliances(opts.signal ? { signal: opts.signal } : {})
      );
      if (table) options.alliances = table;
    } catch (e) {
      if (isAbort(e)) throw isSdkError(e) ? e : wrap(e);
      log('debug', 'search: alliances could not be expanded', { error: e });
    }
  }

  /**
   * Shared body of `create` and `refresh`.
   * @param {unknown} input
   * @param {{ tag: string, mode: Run['mode'], autoPoll: boolean, keepPrevious: boolean, preserve: boolean, history: boolean, action: string }} how
   * @param {RequestOpts} opts
   * @returns {Promise<SearchSession>}
   */
  async function launch(input, how, opts) {
    const o = isObj(opts) ? opts : {};
    const params = normalizeParams(input);
    const options = requestOptions();
    const checked = validateParams(params, options);
    if (!checked.valid) {
      throw new ValidationError('Invalid search parameters', { issues: checked.issues });
    }
    if (destroyed) throw abandoned('destroyed');
    // This call is the latest under its tag from here on, whatever it still has to wait for.
    abandonPreparing(how.tag, 'superseded');
    if (Array.isArray(params.alliances) && params.alliances.length && !options.alliances) {
      const entry = { tag: how.tag, controller: new AbortController() };
      preparing.add(entry);
      const signal = combineSignals(o.signal, entry.controller.signal);
      // The lookup may ignore its signal: the wait ends on the abort itself, not on its answer.
      let wake = () => {};
      const aborted = new Promise((resolve) => {
        wake = () => resolve(undefined);
        if (signal.aborted) wake();
        else signal.addEventListener('abort', wake, { once: true });
      });
      try {
        await Promise.race([resolveAlliances(params, options, { signal }), aborted]);
      } catch (e) {
        if (!signal.aborted) throw e;
      } finally {
        signal.removeEventListener('abort', wake);
        preparing.delete(entry);
      }
      // A newer search, `cancel()` or `destroy()` came first: this one must not take the slice.
      if (entry.controller.signal.aborted) {
        const reason = entry.controller.signal.reason;
        throw abandoned(typeof reason === 'string' ? reason : 'superseded');
      }
      if (signal.aborted) throw abandoned('aborted');
      const unknown = searchRequestIssues(params, options).filter(
        (i) => i.code === 'alliance_unknown'
      );
      if (unknown.length)
        throw new ValidationError('Invalid search parameters', { issues: unknown });
    }
    const wanted = /** @type {Run['wanted']} */ (params.resultMode || configuredResultMode());
    const wireMode = wanted === 'combined' ? 'combined' : 'per_slice';
    const body = toSearchRequest(params, { ...options, resultMode: wireMode });

    const run = begin({
      tag: how.tag,
      params,
      wanted,
      mode: how.mode,
      autoPoll: how.autoPoll,
      fresh: true,
      preserve: how.preserve,
      opts: o,
    });
    const recordable = how.history && !(params.context && params.context.bookingId);
    store.set(
      SLICE,
      (s) => ({
        ...s,
        ...(how.keepPrevious
          ? {}
          : {
              sessionId: null,
              offers: { byId: {}, allIds: [] },
              sliceOffers: [],
              facets: emptyFacets,
              visibleIds: [],
              summary: { count: 0 },
              expiresAt: null,
              resultMode: wireMode,
              compare: [],
              meta: null,
              insights: null,
              ...(how.preserve
                ? {}
                : { filters: baseFilters(emptyFacets, params), sort: DEFAULT_SORT }),
            }),
        status: 'pending',
        params,
        error: null,
        history: recordable ? pushHistory(s.history, params) : s.history,
      }),
      { action: how.action }
    );
    emit('search:start', { params, tag: run.tag, resultMode: wireMode, mode: run.mode });

    try {
      const signal = combineSignals(o.signal, run.controller.signal);
      const url = endpoints.get('search.create');
      /** @param {unknown} payload */
      const send = (payload) => http.post(url, payload, { ...o, tag: run.tag, signal });
      const response = await send(body);
      run.primary = response;
      run.retryAfterMs = retryAfterOf(response, ctx.now());
      adoptSessionId(run, response);
      if (needsFanout(run, response)) {
        const settled = await Promise.allSettled(
          params.slices.map((_, i) =>
            send(toSearchRequest(sliceParams(params, i), { ...options, resultMode: 'combined' }))
          )
        );
        const failures = /** @type {PromiseRejectedResult[]} */ (
          settled.filter((r) => r.status === 'rejected')
        );
        const aborted = failures.find((r) => isAbort(r.reason));
        if (aborted) throw aborted.reason;
        if (failures.length === settled.length) throw failures[0].reason;
        run.subWarnings = [];
        settled.forEach((r, i) => {
          if (r.status !== 'rejected') return;
          log('warn', 'search: a per-slice search failed', { error: r.reason, sliceIndex: i });
          // An empty slice list must not read as "no flights": the session says what failed.
          const cause = isSdkError(r.reason) ? r.reason : wrap(r.reason);
          run.subWarnings.push({
            code: 'SLICE_SEARCH_FAILED',
            title: 'A per-slice search failed',
            detail: cause.message,
            source: { parameter: `slices[${i}]` },
          });
        });
        run.subs = settled.map((r) => (r.status === 'fulfilled' ? r.value : undefined));
        run.subIds = run.subs.map(
          (sub, i) => str(envelopeMeta(sub).sessionId) || `${run.sessionId}-${i}`
        );
      }
      const session = await build(run);
      // Superseded by a search under another tag: hand the result back, leave the slice alone.
      if (!isLive(run)) return session;
      const complete = runPending(run) === 0;
      commit(run, session, { action: 'search/results', complete });
      if (!complete && run.autoPoll && !run.stopped) background(run);
      return current() || session;
    } catch (e) {
      throw fail(run, e);
    }
  }

  /** @param {unknown} mode @returns {Run['mode']} the requested or configured transport */
  function resolveMode(mode) {
    if (mode === undefined || mode === null) {
      const configured = searchConfig().mode;
      return MODES.includes(configured) ? configured : 'poll';
    }
    if (!MODES.includes(/** @type {string} */ (mode))) {
      throw invalid('mode', 'enum', `mode must be one of ${MODES.join(', ')}`, {
        allowed: [...MODES],
      });
    }
    return /** @type {Run['mode']} */ (mode);
  }

  // ── public: sessions ──

  /**
   * Validate, abort any previous search with the same `tag`, open a session and keep it moving
   * (poll / stream per `mode`) until complete. Resolves on the first batch; later batches arrive
   * through `search:results`. `resultMode` defaults to `per_slice`: when the backend answers
   * combined offers only, one one‑way search per slice is issued in parallel (C‑8); a slice whose
   * search failed is named by a `SLICE_SEARCH_FAILED` entry of `meta.warnings`. A call superseded,
   * cancelled or made after `destroy()` rejects with `AbortError`.
   * Effects: net `POST search.create` (+ one per slice on fan‑out), then `GET search.poll` or
   * `GET search.stream` · state `search` · storage `search.history` · timer poll + expiry · emit
   * `search:start`, `search:results`×n, `search:complete|search:error`.
   * @param {SearchParams} params
   * @param {{ mode?: 'poll'|'single'|'stream', autoPoll?: boolean, tag?: string, keepPrevious?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<SearchSession>}
   * @throws {ValidationError|SearchExpiredError}
   */
  async function create(params, options = {}, opts = {}) {
    const o = isObj(options) ? options : {};
    return launch(
      params,
      {
        tag: str(o.tag) || DEFAULT_TAG,
        mode: resolveMode(o.mode),
        autoPoll: o.autoPoll !== false,
        keepPrevious: o.keepPrevious === true,
        preserve: false,
        history: true,
        action: 'search/create',
      },
      opts
    );
  }

  /**
   * Load an existing session (back navigation, shared link) and resume polling when it is not
   * complete. A session the backend no longer knows is searched again when its params are known
   * and the caller may call `search.create`; otherwise it reads as expired.
   * Effects: net `GET search.get` · state `search` · timer · emit `search:results`.
   * @param {string} sessionId
   * @param {{ resume?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<SearchSession>}
   * @throws {ValidationError|SearchExpiredError}
   */
  async function get(sessionId, options = {}, opts = {}) {
    const id = str(sessionId);
    if (!id) throw invalid('sessionId', 'required', 'sessionId is required');
    const o = isObj(options) ? options : {};
    const req = isObj(opts) ? opts : {};
    const prev = state();
    const same = prev.sessionId === id;
    const previous = active;
    const tag = (same && previous ? previous.tag : undefined) || DEFAULT_TAG;
    const run = begin({
      tag,
      params: same ? prev.params : null,
      wanted: same && previous ? previous.wanted : configuredResultMode(),
      mode: resolveMode(undefined),
      autoPoll: o.resume !== false,
      fresh: !same,
      preserve: same,
      opts: req,
    });
    run.sessionId = id;
    if (same && previous) {
      // Same result set: keep what the run knows (fan-out sessions, hydrated places).
      run.sessionMode = previous.sessionMode;
      run.places = previous.places;
      run.subs = previous.subs;
      run.subIds = previous.subIds;
      run.subWarnings = previous.subWarnings;
      run.paged = previous.paged;
    } else {
      store.set(
        SLICE,
        (s) => ({
          ...s,
          status: 'pending',
          sessionId: null,
          params: null,
          offers: { byId: {}, allIds: [] },
          sliceOffers: [],
          facets: emptyFacets,
          filters: baseFilters(emptyFacets, null),
          sort: DEFAULT_SORT,
          visibleIds: [],
          summary: { count: 0 },
          expiresAt: null,
          error: null,
          compare: [],
          meta: null,
          insights: null,
        }),
        { action: 'search/get' }
      );
    }
    try {
      const signal = combineSignals(req.signal, run.controller.signal);
      const response = await http.get(endpoints.get('search.get', { id }), {
        ...req,
        tag,
        signal,
        // reloading the session on screen keeps asking under its filters (server mode)
        query: { ...(same ? serverQuery() : {}), ...(isObj(req.query) ? req.query : {}) },
      });
      run.primary = response;
      run.retryAfterMs = retryAfterOf(response, ctx.now());
      adoptSessionId(run, response);
      const echoed = envelopeMeta(response).params;
      if (!run.params && isObj(echoed)) {
        run.params = normalizeParams(echoed);
        if (run.params.resultMode) run.wanted = run.params.resultMode;
      }
      const session = await build(run);
      if (!isLive(run)) return session;
      if (!run.params) run.params = session.params;
      const complete = runPending(run) === 0;
      commit(run, session, { action: 'search/get', complete });
      if (!complete && run.autoPoll && !run.stopped) background(run);
      return current() || session;
    } catch (e) {
      const gone = e instanceof NotFoundError || e instanceof SearchExpiredError;
      if (gone && isLive(run)) {
        // The facade's cache is gone: run the same search again when we know what it was — as
        // `search.create`, so behind its access level.
        if (same && prev.params && allowed('search.create')) {
          return guardedCreate(prev.params, { tag }, req);
        }
        const expired =
          e instanceof SearchExpiredError
            ? e
            : new SearchExpiredError('Search session expired', {
                sessionId: id,
                requestId: e.requestId,
                cause: e,
              });
        halt(run, false);
        store.set(SLICE, { status: 'expired', error: expired }, { action: 'search/expired' });
        emit('search:expired', { sessionId: id, expiresAt: null });
        throw expired;
      }
      throw fail(run, e);
    }
  }

  /**
   * One manual poll of the session (for `autoPoll: false`).
   * Effects: net `GET search.poll` · state `search` · emit `search:results|search:complete`.
   * @param {string} [sessionId]  default: the current session
   * @param {RequestOpts} [opts]
   * @returns {Promise<SearchSession>}
   * @throws {ValidationError|SearchExpiredError}
   */
  async function poll(sessionId, opts = {}) {
    const s = state();
    const id = str(sessionId) || s.sessionId;
    if (!id) throw invalid('sessionId', 'no_session', 'there is no search session to poll');
    const run = active;
    if (id !== s.sessionId || !run) return guardedGet(id, { resume: false }, opts);
    try {
      await pollOnce(run, isObj(opts) ? opts : {});
    } catch (e) {
      if (isAbort(e) || !isLive(run)) throw isSdkError(e) ? e : wrap(e);
      throw pollFailure(run, e);
    }
    return /** @type {SearchSession} */ (current());
  }

  /**
   * End polling / streaming and keep the results.
   * Effects: timer clear · state `search.status`.
   * @returns {void}
   */
  function stop() {
    const run = active;
    if (!run) return;
    halt(run, false);
    run.autoPoll = false;
    clearRequery();
    if (state().status === 'streaming') {
      store.set(SLICE, { status: 'complete' }, { action: 'search/stop' });
    }
  }

  /**
   * Abort the search in flight — one that is still preparing its request included — and clear its
   * results (params and history stay).
   * Effects: net abort tag · timer clear · state `search` · emit `search:cancelled`.
   * @returns {void}
   */
  function cancel() {
    abandonPreparing(undefined, 'cancelled');
    const run = active;
    const s = state();
    if (!run && !s.sessionId) return;
    const tag = run ? run.tag : DEFAULT_TAG;
    if (run) halt(run, true);
    active = null;
    clearExpiry();
    clearRequery();
    http.abort(tag, 'cancelled');
    store.set(
      SLICE,
      (prev) => ({
        ...prev,
        status: 'cancelled',
        sessionId: null,
        offers: { byId: {}, allIds: [] },
        sliceOffers: [],
        facets: emptyFacets,
        visibleIds: [],
        summary: { count: 0 },
        expiresAt: null,
        error: null,
        compare: [],
        meta: null,
        insights: null,
      }),
      { action: 'search/cancel' }
    );
    emit('search:cancelled', { sessionId: s.sessionId, tag });
  }

  /**
   * The offers a refresh must find again: the per‑slice choices, the selected combined offer and
   * the compare tray.
   * @param {SearchState} s
   */
  function selectionSnapshot(s) {
    const selection = readSelection();
    const chosen = chosenOffers(s, selection.bySlice);
    const selected =
      selection.offerId && s.offers.allIds.includes(selection.offerId)
        ? s.offers.byId[selection.offerId]
        : undefined;
    return {
      hadSelection: chosen.size > 0 || selection.offerId !== undefined,
      chosen,
      selected,
      // each with the slice list it sits in (`-1`: the combined results)
      compare: s.compare
        .filter((id) => isObj(s.offers.byId[id]))
        .map((id) => ({
          offer: s.offers.byId[id],
          sliceIndex: s.sliceOffers.findIndex((ids) => ids.includes(id)),
        })),
    };
  }

  /**
   * After a refresh: ids are new, so the selection and the compare tray are matched again by
   * flights (`matchOfferSignature`); a different total emits `offer:priceChanged`, a choice that
   * is gone `offer:deselected`.
   * @param {ReturnType<typeof selectionSnapshot>} snapshot
   */
  function rematch(snapshot) {
    const s = state();
    /** @param {string[]|undefined} ids */
    const pick = (ids) => (ids || []).map((id) => s.offers.byId[id]).filter(isObj);
    /** @param {any} old @param {any[]} candidates */
    const find = (old, candidates) => {
      const matches = candidates.filter((candidate) => matchOfferSignature(old, candidate));
      if (matches.length === 0) return undefined;
      const brand = isObj(old.fareFamily) ? old.fareFamily.code : undefined;
      return matches.find((m) => isObj(m.fareFamily) && m.fareFamily.code === brand) || matches[0];
    };
    const compare = [];
    for (const { offer, sliceIndex } of snapshot.compare) {
      const pool = sliceIndex >= 0 ? pick(s.sliceOffers[sliceIndex]) : pick(s.offers.allIds);
      const match = find(offer, pool);
      if (match && !compare.includes(match.id)) compare.push(match.id);
    }
    if (!deepEqual(compare, s.compare)) store.set(SLICE, { compare }, { action: 'search/refresh' });

    if (!snapshot.hadSelection) return;
    /** @type {Array<() => void>} */
    const announce = [];
    /** @param {any} old @param {any} match @param {number} [sliceIndex] */
    const note = (old, match, sliceIndex) => {
      const extra = sliceIndex === undefined ? {} : { sliceIndex };
      if (!match) {
        announce.push(() =>
          emit('offer:deselected', { offerId: old.id, reason: 'unavailable', ...extra })
        );
        return;
      }
      const from = isObj(old.price) ? old.price.total : undefined;
      const to = isObj(match.price) ? match.price.total : undefined;
      if (priceDiffers(from, to)) {
        announce.push(() =>
          emit('offer:priceChanged', {
            offerId: match.id,
            previousOfferId: old.id,
            offer: match,
            from,
            to,
            ...extra,
          })
        );
      }
    };
    /** @type {Record<number, string>} */
    const bySlice = {};
    for (const [index, old] of snapshot.chosen) {
      const match = find(old, pick(s.sliceOffers[index]));
      if (match) bySlice[index] = match.id;
      note(old, match, index);
    }
    let offerId = null;
    if (snapshot.selected) {
      const match = find(snapshot.selected, pick(s.offers.allIds));
      if (match) offerId = match.id;
      note(snapshot.selected, match);
    }
    writeSelection({ bySlice, offerId }, 'search/refresh');
    refreshDerived('search/refresh');
    for (const fn of announce) fn();
  }

  /**
   * Run the current params again (after expiry or a price change); filters and sort are kept, the
   * previous results stay visible until the new ones arrive (and keep their own expiry should the
   * re‑run fail), and the selection is matched again by flights. It issues the `search.create`
   * request, so it also needs that function's access level. Effects: as `create` (no history
   * entry) · emit `offer:priceChanged|offer:deselected`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<SearchSession>}
   * @throws {ValidationError|SearchExpiredError}
   */
  async function refresh(opts = {}) {
    if (!state().params) throw invalid('params', 'no_search', 'there is no search to refresh');
    // The re-run is a `search.create` request: it stays behind that access level too.
    return guardedRerun(opts);
  }

  /** Body of `refresh`. @param {RequestOpts} opts @returns {Promise<SearchSession>} */
  async function rerun(opts) {
    const prev = state();
    if (!prev.params) throw invalid('params', 'no_search', 'there is no search to refresh');
    const snapshot = selectionSnapshot(prev);
    const run = active;
    const session = await launch(
      prev.params,
      {
        tag: run ? run.tag : DEFAULT_TAG,
        mode: run ? run.mode : resolveMode(undefined),
        autoPoll: true,
        keepPrevious: true,
        preserve: true,
        history: false,
        action: 'search/refresh',
      },
      opts
    );
    if (state().sessionId !== session.id) return session;
    rematch(snapshot);
    return current() || session;
  }

  /** @returns {'idle'|SearchSession['status']} the status of the slice. Effects: none. */
  function status() {
    return state().status;
  }

  /** @returns {SearchParams|null} the params of the current search. Effects: none. */
  function paramsOf() {
    return state().params;
  }

  // ── public: filters, sort, derived reads ──

  /**
   * Store `filters`, recompute the visible list, announce the change and — for a server‑filtered
   * session — schedule the debounced re‑query.
   * @param {Filters} filters @param {string[]} keys @param {string} action
   */
  function commitFilters(filters, keys, action) {
    const s = state();
    const serverFiltered = s.meta ? s.meta.serverFiltered === true : false;
    const derived = derive({ ...s, filters, serverFiltered });
    store.set(
      SLICE,
      { filters, visibleIds: derived.visibleIds, summary: derived.summary },
      { action }
    );
    emit('search:filtersChange', { filters, keys, visibleCount: derived.visibleIds.length });
    track('search_filter', { keys, visible: derived.visibleIds.length });
    if (serverFiltered && s.sessionId && active && !active.subs) {
      clearRequery();
      requeryTimer = later(() => {
        requeryTimer = null;
        requery();
      }, REQUERY_DEBOUNCE_MS);
    }
  }

  /** Ask a server‑filtered session for the result set under the current filters. */
  async function requery() {
    const run = active;
    const s = state();
    if (!run || !isLive(run) || !s.sessionId) return;
    // Answers may overtake each other: only the latest re-query may replace the lists.
    if (requeryInFlight) requeryInFlight.abort('superseded');
    const own = new AbortController();
    requeryInFlight = own;
    /** @returns {boolean} whether this answer is still the one the filters on screen ask for */
    const latest = () => isLive(run) && requeryInFlight === own && requeryTimer === null;
    try {
      const response = await http.get(endpoints.get('search.setFilters', { id: s.sessionId }), {
        ...run.opts,
        tag: run.tag,
        signal: combineSignals(run.opts.signal, run.controller.signal, own.signal),
        query: serverQuery(),
      });
      if (!latest()) return;
      run.primary = response;
      adoptSessionId(run, response);
      const session = await build(run);
      if (!latest()) return;
      commit(run, session, {
        action: 'search/filtered',
        complete: runPending(run) === 0,
        keepStatus: true,
        replaceLists: true,
      });
    } catch (e) {
      if (isAbort(e) || own.signal.aborted || !isLive(run)) return;
      const err = pollFailure(run, e);
      if (err instanceof SearchExpiredError) return;
      log('warn', 'search: the filtered re-query failed', { error: err });
      emit('search:error', {
        error: err,
        sessionId: s.sessionId,
        params: s.params,
        recoverable: true,
      });
    } finally {
      if (requeryInFlight === own) requeryInFlight = null;
    }
  }

  /**
   * Update filters (`replace: true` swaps the whole set, otherwise the given keys replace theirs;
   * a key set to `undefined` is removed) and recompute `visibleIds` locally; a server‑filtered
   * session (`meta.serverFiltered`) is also re‑queried, debounced 250 ms.
   * Effects: state `search.filters`, `search.visibleIds` · emit `search:filtersChange` · net
   * `GET search.setFilters` (server mode only) · timer · telemetry.
   * @param {Partial<Filters>} partial
   * @param {{ replace?: boolean }} [options]
   * @returns {void}
   * @throws {ValidationError} when `partial` is not an object
   */
  function setFilters(partial, options = {}) {
    if (!isObj(partial)) throw invalid('filters', 'type', 'filters must be an object');
    const replace = isObj(options) && options.replace === true;
    /** @type {Record<string, any>} */
    const next = replace ? {} : { ...state().filters };
    for (const [key, value] of Object.entries(partial)) {
      if (value === undefined) delete next[key];
      // a copy: the caller's arrays and objects must not stay wired into the store
      else next[key] = clone(value);
    }
    commitFilters(/** @type {Filters} */ (next), Object.keys(partial), 'search/setFilters');
  }

  /**
   * Reset every filter — or only `keys` — to the defaults of the current result set.
   * Effects: as `setFilters`.
   * @param {(keyof Filters)[]} [keys]
   * @returns {void}
   */
  function resetFilters(keys) {
    const s = state();
    const defaults = /** @type {Record<string, any>} */ (baseFilters(s.facets, s.params));
    if (!Array.isArray(keys) || keys.length === 0) {
      commitFilters(
        /** @type {Filters} */ (defaults),
        Object.keys(s.filters),
        'search/resetFilters'
      );
      return;
    }
    /** @type {Record<string, any>} */
    const next = { ...s.filters };
    for (const key of keys) {
      if (hasOwn(defaults, key)) next[key] = defaults[key];
      else delete next[key];
    }
    commitFilters(/** @type {Filters} */ (next), keys.map(String), 'search/resetFilters');
  }

  /**
   * Change the sort order and recompute `visibleIds`.
   * Effects: state `search.sort`, `search.visibleIds` · emit `search:sortChange`.
   * @param {Sort} sort
   * @returns {void}
   * @throws {ValidationError} for an unknown `key` / `dir`
   */
  function setSort(sort) {
    if (!isObj(sort)) throw invalid('sort', 'type', 'sort must be { key, dir? }');
    sortOffers([], sort);
    /** @type {Sort} */
    const next = { key: sort.key === undefined ? 'best' : sort.key, dir: sort.dir || 'asc' };
    const s = state();
    const derived = derive({
      ...s,
      sort: next,
      serverFiltered: s.meta ? s.meta.serverFiltered === true : false,
    });
    store.set(SLICE, { sort: next, visibleIds: derived.visibleIds }, { action: 'search/setSort' });
    emit('search:sortChange', { sort: next, visibleCount: derived.visibleIds.length });
  }

  /**
   * The offers to show, filtered and sorted. Combined mode: the combined offers. Per‑slice mode:
   * the offers of the slice being chosen (the first one without a choice), or of `sliceIndex`.
   * Effects: none.
   * @param {number} [sliceIndex]
   * @returns {(Offer|SliceOffer)[]}
   */
  function visibleOffers(sliceIndex) {
    const s = state();
    const list = s.visibleIds.map((id) => s.offers.byId[id]).filter(isObj);
    if (s.resultMode !== 'per_slice') return list;
    const index = Number.isInteger(sliceIndex)
      ? /** @type {number} */ (sliceIndex)
      : activeSlice(s.sliceOffers, chosenOffers(s, readSelection().bySlice));
    const ofSlice = new Set(s.sliceOffers[index] || []);
    return list.filter((offer) => ofSlice.has(offer.id));
  }

  /** @returns {Facets} facets of the current result set. Effects: none. */
  function facets() {
    return state().facets;
  }

  /** @returns {ResultsSummary} highlights of the current result set. Effects: none. */
  function summary() {
    return state().summary;
  }

  /**
   * Chips of the active filters (`filters.activeChips` with the client's translations).
   * Effects: none.
   * @returns {import('./filters.js').Chip[]}
   */
  function activeFilterChips() {
    const s = state();
    const i18n = ctx.i18n;
    /** @type {{ locale?: string, currency?: string }} */
    const options = {};
    if (i18n && typeof i18n.getLocale === 'function') options.locale = i18n.getLocale();
    if (s.meta && s.meta.currency) options.currency = s.meta.currency;
    return activeChips(
      s.filters,
      s.facets,
      i18n && typeof i18n.t === 'function' ? i18n.t : null,
      options
    );
  }

  /**
   * Fetch the next page when the backend paginates; resolves the offers of that page (`[]` when
   * there is nothing more). Effects: net `GET search.page` · state `search.offers` · emit
   * `search:results`.
   * @param {{ cursor?: string, limit?: number }} [page]
   * @param {RequestOpts} [opts]
   * @returns {Promise<(Offer|SliceOffer)[]>}
   * @throws {ValidationError} without a session
   */
  async function page(page = {}, opts = {}) {
    const s = state();
    const run = active;
    if (!s.sessionId || !run)
      throw invalid('sessionId', 'no_session', 'there is no search session');
    const p = isObj(page) ? page : {};
    const o = isObj(opts) ? opts : {};
    const cursor = str(p.cursor) || (s.meta ? s.meta.cursor : undefined);
    if (!cursor && !(s.meta && s.meta.hasMore === true)) return [];
    /** @type {Record<string, unknown>} */
    const query = { ...serverQuery(), ...(isObj(o.query) ? o.query : {}) };
    if (cursor) query.cursor = cursor;
    const limit = num(p.limit);
    if (limit !== undefined && limit > 0) query.limit = Math.trunc(limit);
    let response;
    try {
      response = await http.get(endpoints.get('search.page', { id: s.sessionId }), {
        ...o,
        tag: run.tag,
        signal: combineSignals(o.signal, run.controller.signal),
        query,
      });
    } catch (e) {
      if (isAbort(e) || !isLive(run)) throw isSdkError(e) ? e : wrap(e);
      throw pollFailure(run, e);
    }
    if (!isLive(run)) return [];
    run.primary = response;
    adoptSessionId(run, response);
    const session = await build(run);
    if (!isLive(run)) return [];
    const batch = commit(run, session, {
      action: 'search/page',
      complete: false,
      keepStatus: true,
    });
    const after = state();
    return batch.ids.map((id) => after.offers.byId[id]).filter(isObj);
  }

  // ── public: per‑slice selection ──

  /**
   * Per‑slice mode: record the choice for one slice (the other slices' lists narrow to what can
   * be combined with it); when every slice is chosen, `offers.combine` prices the combination and
   * the promise resolves that offer (otherwise `null`). `null` clears the slice and later ones.
   * Effects: state `offers.selection` (`bySlice`, and `offerId` once priced), `search.visibleIds`
   * · emit `offer:selected|offer:deselected` · net (via `offers.combine`).
   * @param {number} sliceIndex
   * @param {string|null} sliceOfferId
   * @param {RequestOpts} [opts]  forwarded to `offers.combine`
   * @returns {Promise<Offer|null>}
   * @throws {ValidationError|SearchExpiredError|UnsupportedError}
   */
  async function selectSliceOffer(sliceIndex, sliceOfferId, opts = {}) {
    const s = state();
    if (s.resultMode !== 'per_slice' || !s.sessionId) {
      throw invalid('resultMode', 'not_per_slice', 'slice selection needs per-slice results');
    }
    const count = s.sliceOffers.length;
    if (!Number.isInteger(sliceIndex) || sliceIndex < 0 || sliceIndex >= count) {
      throw invalid('sliceIndex', 'range', `sliceIndex must be between 0 and ${count - 1}`, {
        min: 0,
        max: count - 1,
      });
    }
    const selection = readSelection();
    const chosen = chosenOffers(s, selection.bySlice);

    if (sliceOfferId === null || sliceOfferId === undefined) {
      /** @type {Record<number, string>} */
      const kept = {};
      /** @type {[number, string][]} */
      const removed = [];
      for (const [index, offer] of chosen) {
        if (index < sliceIndex) kept[index] = offer.id;
        else removed.push([index, offer.id]);
      }
      if (
        removed.length ||
        selection.offerId ||
        Object.keys(selection.bySlice).length !== chosen.size
      ) {
        writeSelection({ bySlice: kept, offerId: null }, 'search/selectSliceOffer');
      }
      refreshDerived('search/selectSliceOffer');
      for (const [index, offerId] of removed)
        emit('offer:deselected', { offerId, sliceIndex: index });
      return null;
    }

    const id = String(sliceOfferId);
    const offer = hasOwn(s.offers.byId, id) ? s.offers.byId[id] : undefined;
    if (!offer || !s.sliceOffers[sliceIndex].includes(id)) {
      throw invalid(
        'sliceOfferId',
        'not_found',
        'this offer is not one of the offers of the slice',
        {
          sliceIndex,
          offerId: id,
        }
      );
    }
    const expiresAt = s.expiresAt ? Date.parse(s.expiresAt) : NaN;
    if (s.status === 'expired' || (Number.isFinite(expiresAt) && expiresAt <= ctx.now())) {
      throw new SearchExpiredError('Search session expired', { sessionId: s.sessionId });
    }
    for (const [index, other] of chosen) {
      if (index === sliceIndex) continue;
      if (canCombine(index, other, sliceIndex, /** @type {SliceOffer} */ (offer))) continue;
      throw invalid('sliceOfferId', 'not_combinable', 'these flights cannot be booked together', {
        sliceIndex: index,
        offerId: other.id,
      });
    }
    /** @type {Record<number, string>} */
    const bySlice = {};
    for (const [index, other] of chosen) bySlice[index] = other.id;
    bySlice[sliceIndex] = id;
    writeSelection({ bySlice, offerId: null }, 'search/selectSliceOffer');
    refreshDerived('search/selectSliceOffer');
    emit('offer:selected', { offerId: id, offer, sliceIndex });

    /** @type {string[]} */
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      if (!bySlice[i]) return null;
      ids.push(bySlice[i]);
    }
    const offers = ctx.modules.offers;
    if (!offers || typeof offers.combine !== 'function') {
      throw new UnsupportedError('The offers module is required to price a combination', {
        feature: 'offers.combine',
      });
    }
    const combined = await offers.combine(ids, opts);
    if (!isObj(combined) || !str(combined.id)) return combined || null;
    // Only the combination of what is still chosen becomes the selection — and nothing is written
    // once the module is destroyed or another session took the slice.
    const now = readSelection().bySlice;
    if (
      !destroyed &&
      ids.every((offerId, i) => now[i] === offerId) &&
      state().sessionId === s.sessionId
    ) {
      if (!hasOwn(state().offers.byId, combined.id)) {
        store.set(
          SLICE,
          (st) => ({
            ...st,
            offers: { ...st.offers, byId: { ...st.offers.byId, [combined.id]: combined } },
          }),
          { action: 'search/combined' }
        );
      }
      writeSelection({ offerId: combined.id }, 'search/combined');
    }
    return /** @type {Offer} */ (combined);
  }

  // ── public: prices around a search ──

  /**
   * Flat query of a route for the price endpoints.
   * @param {SearchParams} p  normalised
   * @returns {Record<string, unknown>}
   */
  function routeQuery(p) {
    const first = p.slices[0] || { origin: '', destination: '', date: '' };
    const back = p.tripType === 'round_trip' ? p.slices[1] : undefined;
    const pax = /** @type {Record<string, any>} */ (p.passengers || {});
    /** @type {Record<string, unknown>} */
    const query = {
      origin: first.origin,
      destination: first.destination,
      tripType: p.tripType,
      adults: pax.adults,
      cabin: p.cabin,
    };
    if (first.date) query.departureDate = first.date;
    if (back && back.date) query.returnDate = back.date;
    for (const key of ['children', 'infants', ...OPTIONAL_COUNTS])
      if (pax[key]) query[key] = pax[key];
    const currency = p.currency || defaultCurrency();
    if (currency) query.currency = currency;
    if (p.directOnly === true) query.directOnly = true;
    if (p.maxStops !== undefined) query.maxStops = p.maxStops;
    if (p.airlines && p.airlines.include) query.airlines = p.airlines.include.join(',');
    return query;
  }

  /**
   * Normalised params of a price query: the given ones, else the current search; the route must
   * name two different airports.
   * @param {unknown} input @param {{ date?: boolean }} [need]
   * @returns {SearchParams}
   */
  function routeParams(input, need = {}) {
    const source = isObj(input) ? input : state().params;
    if (!isObj(source)) throw invalid('params', 'required', 'search params are required');
    const p = normalizeParams(source);
    const first = p.slices[0];
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (!first || !IATA_RE.test(first.origin)) {
      issues.push({
        path: 'slices[0].origin',
        code: 'iata',
        message: 'origin must be an IATA code',
      });
    }
    if (!first || !IATA_RE.test(first.destination)) {
      issues.push({
        path: 'slices[0].destination',
        code: 'iata',
        message: 'destination must be an IATA code',
      });
    }
    if (need.date && (!first || !isDate(first.date))) {
      issues.push({ path: 'slices[0].date', code: 'date', message: 'date must be YYYY-MM-DD' });
    }
    if (issues.length) throw new ValidationError('Invalid search parameters', { issues });
    return p;
  }

  /**
   * GET of an auxiliary endpoint under its own tag (never the tag a new search aborts).
   * @param {string} key @param {Record<string, string>|undefined} pathParams
   * @param {Record<string, unknown>} query @param {RequestOpts} opts @param {RequestOpts} [defaults]
   */
  function fetchAux(key, pathParams, query, opts, defaults = {}) {
    const o = isObj(opts) ? opts : {};
    const tag = str(o.tag) || key;
    tags.add(tag);
    return http.get(endpoints.get(key, pathParams), {
      ...defaults,
      ...o,
      tag,
      query: { ...query, ...(isObj(o.query) ? o.query : {}) },
    });
  }

  /**
   * ±N‑day price matrix around the dates of a search: a grid (outbound × return) for a round trip,
   * a row for a one‑way. Effects: net `GET search.flexibleDates`.
   * @param {SearchParams} [params]  default: the current search
   * @param {{ days?: number }} [options]  1..3 (default 3)
   * @param {RequestOpts} [opts]
   * @returns {Promise<DateGrid>}
   * @throws {ValidationError} for a bad route or `days`, or next to nearby airports — `includeNearby`
   *   or a radius that `includeNearby: false` does not switch off (C‑13)
   */
  async function flexibleDates(params, options = {}, opts = {}) {
    const p = routeParams(params, { date: true });
    const given = isObj(options) ? options.days : undefined;
    const days = given === undefined ? MAX_FLEX_DAYS : given;
    const max = Math.min(MAX_FLEX_DAYS, num(limitsOf().flexDays) ?? MAX_FLEX_DAYS);
    if (!Number.isInteger(days) || days < 1 || days > max) {
      throw invalid('days', 'range', `days must be an integer between 1 and ${max}`, {
        min: 1,
        max,
      });
    }
    // A radius switches nearby airports on unless `includeNearby: false` switches it off (C‑13).
    const radius = typeof p.nearbyRadiusKm === 'number' && p.nearbyRadiusKm > 0;
    if (p.includeNearby === true || (radius && p.includeNearby !== false)) {
      throw invalid(
        p.includeNearby === true ? 'includeNearby' : 'nearbyRadiusKm',
        'incompatible',
        'flexible dates cannot be combined with nearby airports'
      );
    }
    const response = await fetchAux(
      'search.flexibleDates',
      undefined,
      { ...routeQuery(p), days },
      opts
    );
    const data = response.data;
    // A facade that passes the provider's offers through is folded into the grid here.
    if (Array.isArray(data)) return toDateGrid(fromSearchResponse(response, { params: p }).offers);
    const grid = isObj(data) ? data : {};
    /** @type {DateGrid} */
    const out = {
      rows: Array.isArray(grid.rows) ? grid.rows : [],
      cells: Array.isArray(grid.cells) ? grid.cells : [],
    };
    if (Array.isArray(grid.cols)) out.cols = grid.cols;
    return out;
  }

  /**
   * Lowest fare per day of a month. Effects: net `GET search.calendar` · storage cache (15 min).
   * @param {SearchParams} [params]  default: the current search
   * @param {{ month: string, returnMonth?: string }} [options]  `YYYY-MM`
   * @param {RequestOpts} [opts]
   * @returns {Promise<CalendarFares>}
   * @throws {ValidationError}
   */
  async function calendar(params, options = /** @type {any} */ ({}), opts = {}) {
    const p = routeParams(params);
    const o = isObj(options) ? options : {};
    if (typeof o.month !== 'string' || !MONTH_RE.test(o.month)) {
      throw invalid('month', 'format', 'month must be YYYY-MM');
    }
    if (
      o.returnMonth !== undefined &&
      (typeof o.returnMonth !== 'string' || !MONTH_RE.test(o.returnMonth))
    ) {
      throw invalid('returnMonth', 'format', 'returnMonth must be YYYY-MM');
    }
    const { departureDate: _out, returnDate: _back, ...route } = routeQuery(p);
    /** @type {Record<string, unknown>} */
    const query = { ...route, month: o.month };
    if (o.returnMonth) query.returnMonth = o.returnMonth;
    const response = await fetchAux('search.calendar', undefined, query, opts, {
      cache: { ttlMs: CALENDAR_CACHE_MS },
    });
    const data = isObj(response.data) ? response.data : {};
    return { month: str(data.month) || o.month, days: isObj(data.days) ? data.days : {} };
  }

  /**
   * Lowest price per departure date across a range. Effects: net `GET search.priceGraph`.
   * @param {SearchParams} [params]  default: the current search
   * @param {{ from: string, to: string, tripLengthDays?: number }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ points: { date: string, price: Money }[] }>}
   * @throws {ValidationError}
   */
  async function priceGraph(params, options = /** @type {any} */ ({}), opts = {}) {
    const p = routeParams(params);
    const o = isObj(options) ? options : {};
    if (!isDate(o.from)) throw invalid('from', 'date', 'from must be YYYY-MM-DD');
    if (!isDate(o.to)) throw invalid('to', 'date', 'to must be YYYY-MM-DD');
    if (o.to < o.from) throw invalid('to', 'dateOrder', 'to cannot precede from', { min: o.from });
    const { departureDate: _out, returnDate: _back, ...route } = routeQuery(p);
    /** @type {Record<string, unknown>} */
    const query = { ...route, from: o.from, to: o.to };
    const length = num(o.tripLengthDays);
    if (length !== undefined && length > 0) query.tripLengthDays = Math.trunc(length);
    const response = await fetchAux('search.priceGraph', undefined, query, opts);
    const data = response.data;
    const points = Array.isArray(data)
      ? data
      : isObj(data) && Array.isArray(data.points)
        ? data.points
        : [];
    return { points };
  }

  /**
   * "Anywhere" destination discovery from an origin. Effects: net `GET search.explore`.
   * @param {{ origin: string, dates?: { from: string, to: string } | { month: string }, budget?: Money, tripLengthDays?: number, themes?: string[], region?: string, directOnly?: boolean }} query
   * @param {RequestOpts} [opts]
   * @returns {Promise<Destination[]>}
   * @throws {ValidationError}
   */
  async function explore(query, opts = {}) {
    const q = isObj(query) ? query : {};
    const origin = (str(q.origin) || '').toUpperCase();
    if (!IATA_RE.test(origin)) throw invalid('origin', 'iata', 'origin must be an IATA code');
    /** @type {Record<string, unknown>} */
    const out = { origin };
    if (isObj(q.dates)) {
      const dates = /** @type {Record<string, any>} */ (q.dates);
      if (dates.month !== undefined) {
        if (typeof dates.month !== 'string' || !MONTH_RE.test(dates.month)) {
          throw invalid('dates.month', 'format', 'dates.month must be YYYY-MM');
        }
        out.month = dates.month;
      } else {
        if (!isDate(dates.from))
          throw invalid('dates.from', 'date', 'dates.from must be YYYY-MM-DD');
        if (!isDate(dates.to)) throw invalid('dates.to', 'date', 'dates.to must be YYYY-MM-DD');
        if (dates.to < dates.from) {
          throw invalid('dates.to', 'dateOrder', 'dates.to cannot precede dates.from', {
            min: dates.from,
          });
        }
        out.from = dates.from;
        out.to = dates.to;
      }
    }
    if (isObj(q.budget)) {
      const budget = /** @type {Record<string, any>} */ (q.budget);
      if (num(budget.amount) === undefined || !str(budget.currency)) {
        throw invalid('budget', 'money', 'budget must be { amount, currency }');
      }
      out.budget = String(budget.amount);
      out.currency = String(budget.currency).toUpperCase();
    } else {
      const currency = defaultCurrency();
      if (currency) out.currency = currency;
    }
    const length = num(q.tripLengthDays);
    if (length !== undefined && length > 0) out.tripLengthDays = Math.trunc(length);
    if (Array.isArray(q.themes) && q.themes.length) out.themes = q.themes.map(String).join(',');
    const region = str(q.region);
    if (region) out.region = region;
    if (q.directOnly === true) out.directOnly = true;
    const response = await fetchAux('search.explore', undefined, out, opts);
    return Array.isArray(response.data) ? response.data : [];
  }

  /**
   * Cheaper options from nearby airports and adjacent dates for a search session.
   * Effects: net `GET search.nearbyAlternatives`.
   * @param {string} [sessionId]  default: the current session
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ airports: { place: Place, price: Money }[], dates: { date: string, price: Money }[] }>}
   * @throws {ValidationError} without a session the backend opened (a backend without sessions
   *   has nothing to look up)
   */
  async function nearbyAlternatives(sessionId, opts = {}) {
    const id = str(sessionId) || state().sessionId;
    // An id minted here (a backend without sessions) names nothing the backend could look up.
    if (!id || id.startsWith(LOCAL_PREFIX)) {
      throw invalid('sessionId', 'no_session', 'there is no search session');
    }
    const response = await fetchAux('search.nearbyAlternatives', { id }, {}, opts);
    const data = isObj(response.data) ? response.data : {};
    return {
      airports: Array.isArray(data.airports) ? data.airports : [],
      dates: Array.isArray(data.dates) ? data.dates : [],
    };
  }

  /**
   * Typical price range, trend and buy / wait advice for a session or for params (default: the
   * current search — by its session when the backend opened one, else by its route). Effects: net
   * `GET search.insights` · state `search.insights` (when the answer is about the current search).
   * @param {string|SearchParams} [target]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceInsight>}
   * @throws {ValidationError} without a session or params
   */
  async function insights(target, opts = {}) {
    const s = state();
    /** @type {Record<string, unknown>} */
    let query;
    let aboutCurrent;
    if (typeof target === 'string' && str(target)) {
      query = { sessionId: str(target) };
      aboutCurrent = str(target) === s.sessionId;
    } else if (isObj(target)) {
      const p = routeParams(target, { date: true });
      query = routeQuery(p);
      aboutCurrent = s.params !== null && deepEqual(p, s.params);
    } else if (s.sessionId && !s.sessionId.startsWith(LOCAL_PREFIX)) {
      query = { sessionId: s.sessionId };
      aboutCurrent = true;
    } else {
      query = routeQuery(routeParams(undefined, { date: true }));
      aboutCurrent = true;
    }
    const before = s.sessionId;
    const response = await fetchAux('search.insights', undefined, query, opts);
    const insight = /** @type {PriceInsight} */ (response.data);
    if (aboutCurrent && isObj(insight) && state().sessionId === before && !destroyed) {
      store.set(SLICE, { insights: insight }, { action: 'search/insights' });
    }
    return insight;
  }

  // ── public: params helpers ──

  /**
   * Check params against `bootstrap.limits` (seated and total travelers, infants per adult, legs,
   * advance days) and against what the flight provider can express (fare types, flexible dates
   * next to nearby airports). The params are normalised first. A departure date is airport‑local:
   * it is `past` only once it is past in every time zone. Effects: none.
   * @param {SearchParams} params
   * @returns {ValidationResult}
   */
  function validate(params) {
    return validateParams(normalizeParams(params));
  }

  /**
   * Fill defaults, upper‑case codes, sort multi‑city legs chronologically, drop empties.
   * Effects: none.
   * @param {SearchParams} params
   * @returns {SearchParams}
   */
  function normalize(params) {
    return normalizeParams(params);
  }

  /**
   * Seed for the search form: the last search when there is one (dates moved forward when they
   * are past), else a one‑way from the home airport in a week, one adult, economy. Effects: none.
   * @returns {SearchParams}
   */
  function defaults() {
    const prefs = store.getState().prefs;
    const now = today(undefined, ctx.now());
    const inAWeek = addDays(now, 7);
    const home = isObj(prefs) ? str(prefs.homeAirport) : undefined;
    /** @type {SearchParams} */
    const base = {
      tripType: 'one_way',
      slices: [{ origin: home ? home.toUpperCase() : '', destination: '', date: inAWeek }],
      passengers: { adults: 1, children: 0, infants: 0 },
      cabin: 'economy',
    };
    const currency = defaultCurrency();
    if (currency) base.currency = currency;
    const last = historyOf(state().history)[0];
    if (!last) return base;
    const seeded = normalizeParams(last);
    if (seeded.slices.length === 0) return base;
    const first = seeded.slices[0].date;
    if (!isDate(first) || first < now) {
      const shift = isDate(first) ? diffDays(first, inAWeek) : 0;
      seeded.slices = seeded.slices.map((slice) => ({
        ...slice,
        date: isDate(first) && isDate(slice.date) ? addDays(slice.date, shift) : inAWeek,
      }));
    }
    delete seeded.context;
    if (!seeded.currency && currency) seeded.currency = currency;
    return seeded;
  }

  /**
   * Deep link of a search (`utils/url.encodeSearchParams`), joined to `base` when given.
   * Effects: none.
   * @param {SearchParams} [params]  default: the current search
   * @param {{ base?: string }} [options]
   * @returns {string}
   * @throws {ValidationError} without params, or as `encodeSearchParams`
   */
  function toUrl(params, options = {}) {
    const source = isObj(params) ? params : state().params;
    if (!isObj(source)) throw invalid('params', 'required', 'search params are required');
    const path = encodeSearchParams(normalizeParams(source));
    const base = isObj(options) ? str(options.base) : undefined;
    return base ? joinUrl(base, path) : path;
  }

  /**
   * Params of a deep link (default: the current page, outside a browser `null`). Effects: none.
   * @param {string} [url]
   * @returns {SearchParams|null}
   */
  function fromUrl(url) {
    let input = url;
    if (input === undefined || input === null) {
      const location = /** @type {any} */ (globalThis).location;
      input = isObj(location) && typeof location.href === 'string' ? location.href : undefined;
    }
    return typeof input === 'string' ? decodeSearchParams(input) : null;
  }

  /**
   * When the results expire. Effects: none.
   * @returns {{ expiresAt: string, remainingMs: number }|null}
   */
  function expiry() {
    const expiresAt = state().expiresAt;
    if (!expiresAt) return null;
    const at = Date.parse(expiresAt);
    if (!Number.isFinite(at)) return null;
    return { expiresAt, remainingMs: Math.max(0, at - ctx.now()) };
  }

  // ── public: history, compare, track ──

  const history = {
    /** @returns {SearchParams[]} recent searches, newest first. Effects: none. */
    list() {
      return historyOf(state().history).slice();
    },
    /**
     * Forget one recent search. Effects: storage `search.history` · state `search.history`.
     * @param {number} index
     * @returns {void}
     */
    remove(index) {
      const list = historyOf(state().history);
      if (!Number.isInteger(index) || index < 0 || index >= list.length) return;
      store.set(
        SLICE,
        { history: list.filter((_, i) => i !== index) },
        { action: 'search/history.remove' }
      );
    },
    /** Forget every recent search. Effects: storage `search.history` · state `search.history`. */
    clear() {
      if (historyOf(state().history).length === 0 && Array.isArray(state().history)) return;
      store.set(SLICE, { history: [] }, { action: 'search/history.clear' });
    },
  };

  const compare = {
    /**
     * Put an offer on the compare tray (at most 4; adding one twice changes nothing).
     * Effects: state `search.compare`.
     * @param {string} offerId
     * @returns {void}
     * @throws {ValidationError} for an unknown offer or a full tray
     */
    add(offerId) {
      const s = state();
      const id = str(offerId);
      if (!id || !hasOwn(s.offers.byId, id)) {
        throw invalid('offerId', 'not_found', 'this offer is not part of the current results');
      }
      if (s.compare.includes(id)) return;
      if (s.compare.length >= COMPARE_MAX) {
        throw invalid('offerId', 'compare_full', `at most ${COMPARE_MAX} offers can be compared`, {
          max: COMPARE_MAX,
        });
      }
      store.set(SLICE, { compare: [...s.compare, id] }, { action: 'search/compare.add' });
    },
    /**
     * Take an offer off the tray. Effects: state `search.compare`.
     * @param {string} offerId
     * @returns {void}
     */
    remove(offerId) {
      const s = state();
      if (!s.compare.includes(offerId)) return;
      store.set(
        SLICE,
        { compare: s.compare.filter((id) => id !== offerId) },
        { action: 'search/compare.remove' }
      );
    },
    /** @returns {(Offer|SliceOffer)[]} the offers on the tray. Effects: none. */
    list() {
      const s = state();
      return s.compare.map((id) => s.offers.byId[id]).filter(isObj);
    },
    /** Empty the tray. Effects: state `search.compare`. */
    clear() {
      if (state().compare.length === 0) return;
      store.set(SLICE, { compare: [] }, { action: 'search/compare.clear' });
    },
  };

  /**
   * Shortcut to `alerts.create` for a search (default: the current one).
   * Effects: see `alerts.create`.
   * @param {SearchParams} [params]
   * @param {{ targetPrice?: Money, channels?: string[], frequency?: string }} [alertOpts]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceAlert>}
   * @throws {ValidationError|UnsupportedError}
   */
  async function trackSearch(params, alertOpts, opts) {
    const source = isObj(params) ? normalizeParams(params) : state().params;
    if (!source) throw invalid('params', 'required', 'there is no search to track');
    const alerts = ctx.modules.alerts;
    if (!alerts || typeof alerts.create !== 'function') {
      throw new UnsupportedError('The alerts module is required to track a search', {
        feature: 'alerts.create',
      });
    }
    return alerts.create({ ...(isObj(alertOpts) ? alertOpts : {}), params: source }, opts);
  }

  // ── lifecycle ──

  // A choice made through `offers.select` narrows the other slices just like `selectSliceOffer`.
  const offSelection = store.subscribe(
    (root) => {
      const offers = /** @type {Record<string, any>} */ (root)[OFFERS_SLICE];
      return isObj(offers) && isObj(offers.selection) ? offers.selection.bySlice : undefined;
    },
    () => {
      if (!destroyed && state().resultMode === 'per_slice') refreshDerived('search/selection');
    }
  );

  /**
   * Stop polling and streaming, abort the module's requests, clear every timer and listener.
   * Effects: net abort · timer clear.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    abandonPreparing(undefined, 'destroyed');
    if (requeryInFlight) requeryInFlight.abort('destroyed');
    requeryInFlight = null;
    if (active) halt(active, true);
    active = null;
    for (const poller of Array.from(pollers)) poller.cancel('destroyed');
    pollers.clear();
    for (const stream of Array.from(streams)) stream.close();
    streams.clear();
    for (const handle of Array.from(handles)) timers.clearTimeout(handle);
    handles.clear();
    expiringTimer = expiredTimer = requeryTimer = null;
    for (const tag of tags) {
      try {
        http.abort(tag, 'destroyed');
      } catch (e) {
        log('debug', 'search: abort on destroy failed', { error: e });
      }
    }
    tags.clear();
    offSelection();
  }

  /** @type {SearchApi} */
  const api = {
    create,
    get,
    poll,
    stop,
    cancel,
    refresh,
    current,
    status,
    params: paramsOf,
    setFilters,
    resetFilters,
    setSort,
    visibleOffers,
    facets,
    summary,
    activeFilterChips,
    page,
    selectSliceOffer,
    flexibleDates,
    calendar,
    priceGraph,
    explore,
    nearbyAlternatives,
    insights,
    validate,
    defaults,
    normalize,
    toUrl,
    fromUrl,
    expiry,
    history,
    compare,
    track: trackSearch,
    destroy,
  };
  const gated = ctx.access.wrap('search', api);

  /** @param {string} key @returns {boolean} whether the access policy has a rule naming `key` */
  function hasExplicitRule(key) {
    const policy = typeof ctx.access.policy === 'function' ? ctx.access.policy() : null;
    const rules = isObj(policy) && isObj(policy.rules) ? policy.rules : {};
    if (hasOwn(rules, key)) return true;
    const parts = key.split('.');
    for (let i = parts.length - 1; i >= 2; i -= 1) {
      if (hasOwn(rules, `${parts.slice(0, i).join('.')}.*`)) return true;
    }
    return false;
  }

  /**
   * Synchronous functions (reads of the store, pure helpers, local setters, `stop` / `cancel`)
   * stay callable under a `'search.*'` rule: a guard would turn their return value into a promise
   * — a rejected one for an anonymous caller — and could keep `stop` / `cancel` from releasing a
   * running search (docs/api/01-core.md §1.1). They are guarded only by a rule of their own.
   * @template {(...args: any[]) => any} F
   * @param {string} key @param {F} fn @param {F} guarded
   * @returns {F}
   */
  function open(key, fn, guarded) {
    /** @this {unknown} @param {...any} args */
    function opened(...args) {
      return hasExplicitRule(key) ? guarded.apply(this, args) : fn.apply(this, args);
    }
    return /** @type {F} */ (/** @type {unknown} */ (opened));
  }

  /** @type {Record<string, any>} */
  const out = { ...gated, history: { ...gated.history }, compare: { ...gated.compare } };
  for (const name of SYNC_FUNCTIONS) {
    out[name] = open(`${SLICE}.${name}`, /** @type {any} */ (api)[name], out[name]);
  }
  for (const group of /** @type {const} */ (['history', 'compare'])) {
    for (const name of Object.keys(api[group])) {
      out[group][name] = open(
        `${SLICE}.${group}.${name}`,
        /** @type {any} */ (api[group])[name],
        out[group][name]
      );
    }
  }
  return /** @type {SearchApi} */ (out);
}
