/**
 * `places` module of the Wayfarer SDK (docs/api/04-reference-data.md §1, docs/BACKEND-MAPPING.md
 * §2.1): airport / city / metro autocomplete (plain, and debounced per `opts.tag` with cancellation
 * of the superseded call), place lookup by code (single, batched 50 codes per request, metro →
 * airports), nearby and popular places, popular routes, home‑airport detection (geo‑IP, or the
 * browser geolocation looked up at call time only), the airline / alliance / aircraft / country /
 * currency / FX reference lists and the most‑recently‑used places kept in storage. Every read is a
 * GET through `ctx.http` with explicit `cache` options: logical keys `places:<name>:…`, scoped by the
 * locale / market / currency the answer depends on (the caller's `Accept-Language` / `X-Market` /
 * `X-Currency` header when it overrides the preference); 24 h by default, 1 h for FX, less when the
 * server grants less (`Cache-Control: max-age`, `no-store`), and none for a read that carries a
 * position (the geo‑IP lookup, `near`, a `{ lat, lng }` origin) so that a location is never
 * persisted unless the caller asks with `opts.cache`. A caller's `opts.cache` wins and `false`
 * forces a fresh read. Identical concurrent reads share one request (the dedupe of `http`), except
 * a read that carries a `signal`: its abort must not reject another caller. Full places seen in any
 * answer are indexed in the `places` slice (`{ byCode }`, memory only, dropped when the locale
 * changes) so `get` / `getMany` skip codes that are already known and other modules can hydrate the
 * partial places of Amadeus responses. It must not keep module‑level mutable state, touch
 * `navigator` / `window` at import time, call `fetch` itself, persist anything of its own but
 * `recentPlaces` (the response cache belongs to `http`; the module only shortens or drops its
 * entries there), index names of another language than the client's, log through `console`, or
 * throw anything but the classes of `src/errors/index.js`; every timer (through `ctx.timers`) and
 * listener it starts is released by `destroy()`.
 */

import { AbortError, NotFoundError, ValidationError, isSdkError } from '../errors/index.js';
import { money } from '../utils/money.js';
import { chunk, deepEqual, hash, isPlainObject, stableStringify } from '../utils/object.js';
import { joinUrl, withParams } from '../utils/url.js';
import { isIata } from '../utils/validation.js';

/** @typedef {import('../core/context.js').ModuleContext} ModuleContext */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').IATA} IATA */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').Place} Place */
/** @typedef {import('../types.js').Airline} Airline */
/** @typedef {import('../types.js').Aircraft} Aircraft */
/** @typedef {import('../types.js').Country} Country */
/** @typedef {import('../types.js').Currency} Currency */

/**
 * Options of `places.search` / `places.searchDebounced`.
 * @typedef {Object} PlaceSearchOptions
 * @property {Place['type'][]} [types]  Kinds of place wanted (default: all).
 * @property {number} [limit=8]  Maximum number of results (1–50).
 * @property {string} [country]  ISO‑3166 alpha‑2 filter.
 * @property {{ lat: number, lng: number }} [near]  Rank places close to this point first.
 * @property {string} [lang]  Language of the names (default: the `Accept-Language` of the client).
 */

/**
 * An airline alliance (`places.alliances`).
 * @typedef {Object} Alliance
 * @property {string} code  alliance code
 * @property {string} name  display name
 * @property {string[]} airlines  IATA codes of the member airlines
 */

/**
 * A popular route (`places.popularRoutes`).
 * @typedef {Object} PopularRoute
 * @property {Place} origin
 * @property {Place} destination
 * @property {Money} [price]  indicative lowest price
 */

/**
 * Display‑only exchange rates (`places.exchangeRates`), usable with `utils.money.convert`.
 * @typedef {Object} ExchangeRates
 * @property {string} base  ISO‑4217 code the rates are quoted against
 * @property {Record<string, number>} rates  currency code → units of that currency per one `base`
 * @property {string} [asOf]  ISO‑8601 timestamp of the quotes
 */

/**
 * The `places` slice: every full `Place` seen so far, by IATA code (memory only).
 * @typedef {Object} PlacesState
 * @property {Readonly<Record<IATA, Place>>} byCode
 */

/**
 * A caller of `searchDebounced` waiting for the surviving search (`release` drops its abort
 * listener).
 * @typedef {{ resolve: (places: Place[]) => void, reject: (error: unknown) => void, release: () => void }} Waiter
 */

/**
 * Validated arguments of `search` / `searchDebounced`.
 * @typedef {Object} SearchInput
 * @property {Record<string, unknown>} params  query of the request
 * @property {number} limit
 * @property {string|undefined} lang  language asked for through `options.lang`
 * @property {boolean} belowMin  the query is shorter than 2 characters
 * @property {boolean} positioned  the query carries a position (`options.near`)
 */

/**
 * One debounce lane of `searchDebounced` (one per `opts.tag`; lives in the factory closure and is
 * dropped when idle).
 * @typedef {Object} Lane
 * @property {Waiter[]} waiters  callers waiting for the surviving search
 * @property {Waiter|null} driver  the latest caller: its arguments are the ones searched
 * @property {{ input: SearchInput, opts: RequestOpts }|null} pending  arguments of the latest call
 * @property {unknown} timer  pending debounce timer (`null` when none)
 * @property {AbortController|null} inflight  abort handle of the search in flight
 * @property {number} sequence  bumped by every call: a search started under an older value is superseded
 */

/**
 * What a read may do with the index of known places, decided before its request goes out.
 * @typedef {Object} IndexUse
 * @property {number} generation  generation of the index the read started under
 * @property {boolean} own  the names asked for are in the language of the client
 */

/**
 * Public API of the module (`client.places`).
 * @typedef {Object} PlacesApi
 * @property {(query: string, options?: PlaceSearchOptions, opts?: RequestOpts) => Promise<Place[]>} search
 * @property {(query: string, options?: PlaceSearchOptions, opts?: RequestOpts) => Promise<Place[]>} searchDebounced
 * @property {(code: IATA, opts?: RequestOpts) => Promise<Place>} get
 * @property {(codes: IATA[], opts?: RequestOpts) => Promise<Record<IATA, Place>>} getMany
 * @property {(origin: IATA | { lat: number, lng: number }, options?: { radiusKm?: number, limit?: number }, opts?: RequestOpts) => Promise<Place[]>} nearby
 * @property {(options?: { via?: 'ip'|'geolocation'|'auto' }, opts?: RequestOpts) => Promise<Place|null>} detectLocation
 * @property {(options?: { from?: IATA, market?: string, limit?: number }, opts?: RequestOpts) => Promise<Place[]>} popular
 * @property {(options?: { from?: IATA, limit?: number }, opts?: RequestOpts) => Promise<PopularRoute[]>} popularRoutes
 * @property {(code: IATA, opts?: RequestOpts) => Promise<Place[]>} resolveMetro
 * @property {{ list: (opts?: RequestOpts) => Promise<Airline[]>, get: (code: string, opts?: RequestOpts) => Promise<Airline>, logoUrl: (code: string, options?: { size?: number }) => string }} airlines
 * @property {(opts?: RequestOpts) => Promise<Alliance[]>} alliances
 * @property {{ get: (code: string, opts?: RequestOpts) => Promise<Aircraft> }} aircraft
 * @property {(opts?: RequestOpts) => Promise<Country[]>} countries
 * @property {(opts?: RequestOpts) => Promise<Currency[]>} currencies
 * @property {(base?: string, opts?: RequestOpts) => Promise<ExchangeRates>} exchangeRates
 * @property {{ list: () => Place[], add: (place: Place) => void, remove: (code: IATA) => void, clear: () => void }} recent
 * @property {() => void} destroy
 */

const SLICE = 'places';
const TAG = 'places';
const CACHE_PREFIX = 'places:';
/** Storage namespace of the response cache of `http` (docs: storage `cache:*`). */
const HTTP_CACHE_PREFIX = 'cache:';
const RECENT_KEY = 'recentPlaces';
const RECENT_MAX = 10;
const MIN_CHARS = 2;
const MAX_QUERY_LENGTH = 100;
const DEFAULT_SEARCH_LIMIT = 8;
const DEFAULT_NEARBY_LIMIT = 5;
const DEFAULT_RADIUS_KM = 200;
const MAX_RADIUS_KM = 20000;
const MAX_LIMIT = 50;
const BATCH_SIZE = 50;
const DEBOUNCE_MS = 200;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How long a browser position is awaited (the permission prompt included) before the fallback. */
const GEO_TIMEOUT_MS = 10000;
/** A cached browser position this recent is good enough to suggest an airport. */
const GEO_MAX_AGE_MS = 10 * 60 * 1000;
/** Endpoint key of the airline logo image (not in the default table: added by the factory). */
const LOGO_KEY = 'places.airlines.logoUrl';
const LOGO_PATH = '/v1/airlines/{code}/logo';
const MIN_LOGO_SIZE = 8;
const MAX_LOGO_SIZE = 1024;

const PLACE_TYPES = Object.freeze(['airport', 'city', 'metro']);
const VIA = Object.freeze(['ip', 'geolocation', 'auto']);
const PLACE_TEXT_FIELDS = Object.freeze([
  'name',
  'city',
  'cityCode',
  'country',
  'countryCode',
  'tz',
]);
const PLACE_NUMBER_FIELDS = Object.freeze(['lat', 'lng', 'distanceKm']);
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const MARKET_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;
const AIRLINE_RE = /^[A-Za-z0-9]{2,3}$/;
const AIRCRAFT_RE = /^[A-Za-z0-9]{3,4}$/;
const MAX_AGE_RE = /^max-age\s*=\s*"?(\d+)"?$/;

/** @type {Readonly<PlacesState>} */
const INITIAL = Object.freeze({ byCode: Object.freeze({}) });

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {string|undefined} trimmed non‑empty string */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {number|undefined} finite number */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** @param {unknown} v @returns {boolean} */
function isNil(v) {
  return v === undefined || v === null;
}

/**
 * @param {string} path
 * @param {string} code
 * @param {string} message
 * @param {object} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, message, params) {
  return params ? { path, code, message, params } : { path, code, message };
}

/**
 * Throw the `ValidationError` for `issues` (the first message is the error message).
 * @param {ValidationIssue[]} issues
 * @returns {never}
 */
function fail(issues) {
  throw new ValidationError(issues[0].message, { issues });
}

/**
 * An options bag: `undefined` / `null` → `{}`; anything but a plain object is reported.
 * @param {unknown} value
 * @param {string} path
 * @param {ValidationIssue[]} issues
 * @returns {Record<string, any>}
 */
function bag(value, path, issues) {
  if (isNil(value)) return {};
  if (isPlainObject(value)) return value;
  issues.push(issue(path, 'type', `${path} must be an object`));
  return {};
}

/**
 * The trailing `RequestOpts` of a network function (never mutated).
 * @param {unknown} opts
 * @returns {RequestOpts}
 */
function requestOpts(opts) {
  if (isNil(opts)) return {};
  if (!isPlainObject(opts)) fail([issue('opts', 'type', 'opts must be an object')]);
  const o = /** @type {RequestOpts} */ (opts);
  if (!isNil(o.query) && !isPlainObject(o.query)) {
    fail([issue('opts.query', 'type', 'opts.query must be an object')]);
  }
  const signal = /** @type {any} */ (o.signal);
  if (
    !isNil(signal) &&
    (typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')
  ) {
    fail([issue('opts.signal', 'type', 'opts.signal must be an AbortSignal')]);
  }
  return o;
}

/**
 * @param {unknown} value
 * @returns {IATA|undefined} the upper‑cased code when `value` is a three‑letter IATA code
 */
function iata(value) {
  return isIata(value) ? /** @type {string} */ (value).trim().toUpperCase() : undefined;
}

/**
 * A required IATA code argument.
 * @param {unknown} value
 * @param {string} path
 * @returns {IATA}
 */
function requireIata(value, path) {
  const code = iata(value);
  if (!code) fail([issue(path, 'iata', `${path} must be a three-letter IATA code`)]);
  return /** @type {IATA} */ (code);
}

/**
 * A required reference code (airline, aircraft) matching `re`, upper‑cased.
 * @param {unknown} value
 * @param {RegExp} re
 * @param {string} path
 * @param {string} what
 * @returns {string}
 */
function requireCode(value, re, path, what) {
  const code = str(value);
  if (!code || !re.test(code)) fail([issue(path, 'format', `${path} must be ${what}`)]);
  return /** @type {string} */ (code).toUpperCase();
}

/**
 * An optional integer option in `[1, max]`.
 * @param {unknown} value
 * @param {number|undefined} fallback
 * @param {string} path
 * @param {ValidationIssue[]} issues
 * @param {number} [max]
 * @returns {number|undefined}
 */
function intOption(value, fallback, path, issues, max = MAX_LIMIT) {
  if (isNil(value)) return fallback;
  if (!Number.isInteger(value) || /** @type {number} */ (value) < 1 || value > max) {
    issues.push(
      issue(path, 'range', `${path} must be an integer between 1 and ${max}`, { min: 1, max })
    );
    return fallback;
  }
  return /** @type {number} */ (value);
}

/**
 * A `{ lat, lng }` point within the valid ranges.
 * @param {unknown} value
 * @param {string} path
 * @param {ValidationIssue[]} issues
 * @returns {{ lat: number, lng: number }|undefined}
 */
function coordsOf(value, path, issues) {
  if (!isPlainObject(value)) {
    issues.push(issue(path, 'type', `${path} must be { lat, lng }`));
    return undefined;
  }
  const lat = num(value.lat);
  const lng = num(value.lng);
  const before = issues.length;
  if (lat === undefined || lat < -90 || lat > 90) {
    issues.push(issue(`${path}.lat`, 'range', `${path}.lat must be a number between -90 and 90`));
  }
  if (lng === undefined || lng < -180 || lng > 180) {
    issues.push(issue(`${path}.lng`, 'range', `${path}.lng must be a number between -180 and 180`));
  }
  return issues.length === before
    ? { lat: /** @type {number} */ (lat), lng: /** @type {number} */ (lng) }
    : undefined;
}

/**
 * Wire place → `Place` (documented members only, codes upper‑cased, `airports` converted too).
 * `undefined` when `raw` carries no code.
 * @param {unknown} raw
 * @param {IATA} [parentCode]  code of the city / metro `raw` is listed under
 * @returns {Place|undefined}
 */
function toPlace(raw, parentCode) {
  if (!isPlainObject(raw)) return undefined;
  const code = str(raw.code) ?? str(raw.iataCode);
  if (!code) return undefined;
  const airports = Array.isArray(raw.airports) ? raw.airports : undefined;
  const type = PLACE_TYPES.includes(raw.type) ? raw.type : airports ? 'city' : 'airport';
  /** @type {Record<string, any>} */
  const place = { code: code.toUpperCase(), type };
  for (const key of PLACE_TEXT_FIELDS) {
    const value = str(raw[key]);
    if (value) place[key] = value;
  }
  if (place.cityCode) place.cityCode = place.cityCode.toUpperCase();
  else if (parentCode && type === 'airport') place.cityCode = parentCode;
  if (place.countryCode) place.countryCode = place.countryCode.toUpperCase();
  for (const key of PLACE_NUMBER_FIELDS) {
    const value = num(raw[key]);
    if (value !== undefined) place[key] = value;
  }
  if (airports) {
    place.airports = airports.map((a) => toPlace(a, place.code)).filter(Boolean);
  }
  return /** @type {Place} */ (place);
}

/**
 * The places of a list answer: an array, a `{ items }` page or a `code → place` record.
 * @param {unknown} data
 * @returns {Place[]}
 */
function placesOf(data) {
  /** @type {unknown[]} */
  let list = [];
  if (Array.isArray(data)) list = data;
  else if (isPlainObject(data) && Array.isArray(data.items)) list = data.items;
  else if (isPlainObject(data)) {
    list = Object.entries(data).map(([code, value]) =>
      isPlainObject(value) ? { code, ...value } : value
    );
  }
  return /** @type {Place[]} */ (list.map((item) => toPlace(item)).filter(Boolean));
}

/**
 * The items of a list answer (an array or a `{ items }` page).
 * @param {unknown} data
 * @returns {unknown[]}
 */
function itemsOf(data) {
  if (Array.isArray(data)) return data;
  if (isPlainObject(data) && Array.isArray(data.items)) return data.items;
  return [];
}

/**
 * Deep copy of a place (its `airports` included), optionally without the query‑specific
 * `distanceKm`.
 * @param {Place} place
 * @param {boolean} [keepDistance=true]
 * @returns {Place}
 */
function copyPlace(place, keepDistance = true) {
  /** @type {Record<string, any>} */
  const out = { ...place };
  if (!keepDistance) delete out.distanceKm;
  if (Array.isArray(place.airports)) {
    out.airports = place.airports.map((a) => copyPlace(a, keepDistance));
  }
  return /** @type {Place} */ (out);
}

/**
 * Whether a place is hydrated: it carries what the partial places of Amadeus answers lack and
 * `get` / `getMany` exist to supply (BACKEND-MAPPING §2.1: `name` and `tz`). A trimmed
 * autocomplete record without a time zone is not, so it never stands in for the real lookup.
 * @param {Place} place
 * @returns {boolean}
 */
function isFullPlace(place) {
  return !!str(place.name) && !!str(place.tz) && isIata(place.code);
}

/** @param {unknown} raw @returns {Airline|undefined} */
function toAirline(raw) {
  if (!isPlainObject(raw)) return undefined;
  const code = str(raw.code);
  if (!code) return undefined;
  /** @type {Airline} */
  const airline = { code: code.toUpperCase(), name: str(raw.name) || code.toUpperCase() };
  const logo = str(raw.logoUrl);
  const alliance = str(raw.alliance);
  if (logo) airline.logoUrl = logo;
  if (alliance) airline.alliance = alliance;
  if (typeof raw.lowCost === 'boolean') airline.lowCost = raw.lowCost;
  return airline;
}

/** @param {unknown} raw @returns {Aircraft|undefined} */
function toAircraft(raw) {
  if (!isPlainObject(raw)) return undefined;
  const code = str(raw.code);
  if (!code) return undefined;
  return { code: code.toUpperCase(), name: str(raw.name) || code.toUpperCase() };
}

/** @param {unknown} raw @returns {Alliance|undefined} */
function toAlliance(raw) {
  if (!isPlainObject(raw)) return undefined;
  const code = str(raw.code);
  if (!code) return undefined;
  const airlines = Array.isArray(raw.airlines)
    ? raw.airlines.map((a) => str(a)?.toUpperCase()).filter(Boolean)
    : [];
  return { code, name: str(raw.name) || code, airlines: /** @type {string[]} */ (airlines) };
}

/** @param {unknown} raw @returns {Country|undefined} */
function toCountry(raw) {
  if (!isPlainObject(raw)) return undefined;
  const code = str(raw.code);
  if (!code) return undefined;
  /** @type {Country} */
  const country = {
    code: code.toUpperCase(),
    name: str(raw.name) || code.toUpperCase(),
    dialCode: str(raw.dialCode) || '',
    currency: (str(raw.currency) || '').toUpperCase(),
  };
  const flag = str(raw.flag);
  if (flag) country.flag = flag;
  return country;
}

/** @param {unknown} raw @returns {Currency|undefined} */
function toCurrency(raw) {
  if (!isPlainObject(raw)) return undefined;
  const code = str(raw.code);
  if (!code) return undefined;
  const decimals = num(raw.decimals);
  return {
    code: code.toUpperCase(),
    name: str(raw.name) || code.toUpperCase(),
    symbol: str(raw.symbol) || code.toUpperCase(),
    decimals: decimals !== undefined && Number.isInteger(decimals) && decimals >= 0 ? decimals : 2,
  };
}

/**
 * Wire price → `Money`, normalised to the decimals of its currency by `utils/money` (a numeric
 * amount never leaks its float digits); `undefined` for anything that is not a non‑negative
 * decimal amount with an ISO‑4217 code.
 * @param {unknown} raw
 * @returns {Money|undefined}
 */
function toPrice(raw) {
  if (!isPlainObject(raw)) return undefined;
  try {
    const price = money(raw.amount, raw.currency);
    return price.amount.startsWith('-') ? undefined : price;
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} raw
 * @param {string|undefined} requestedBase
 * @returns {ExchangeRates}
 */
function toRates(raw, requestedBase) {
  const o = isPlainObject(raw) ? raw : {};
  /** @type {Record<string, number>} */
  const rates = {};
  if (isPlainObject(o.rates)) {
    for (const [code, value] of Object.entries(o.rates)) {
      const rate = typeof value === 'string' ? Number(value) : value;
      if (CURRENCY_RE.test(code) && typeof rate === 'number' && Number.isFinite(rate) && rate > 0) {
        rates[code.toUpperCase()] = rate;
      }
    }
  }
  /** @type {ExchangeRates} */
  const out = { base: (str(o.base) || requestedBase || '').toUpperCase(), rates };
  const asOf = str(o.asOf);
  if (asOf) out.asOf = asOf;
  return out;
}

/**
 * @param {string|undefined} a
 * @param {string|undefined} b
 * @returns {boolean} whether two locale tags name the same language (`en` ≙ `en-IN`)
 */
function sameLanguage(a, b) {
  if (!a || !b) return false;
  return a.split('-')[0].toLowerCase() === b.split('-')[0].toLowerCase();
}

/**
 * Lifetime the server grants an answer: `Cache-Control: max-age` less `Age`, `0` for `no-store` /
 * `no-cache` (it cannot be revalidated here), `undefined` when the server says nothing.
 * @param {unknown} headers
 * @returns {number|undefined} ms
 */
function serverTtlMs(headers) {
  const h = /** @type {any} */ (headers);
  if (!h || typeof h.get !== 'function') return undefined;
  const value = h.get('cache-control');
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const directives = value
    .toLowerCase()
    .split(',')
    .map((d) => d.trim());
  if (directives.includes('no-store') || directives.includes('no-cache')) return 0;
  const maxAge = directives.map((d) => MAX_AGE_RE.exec(d)).find(Boolean);
  if (!maxAge) return undefined;
  const age = Number(h.get('age'));
  const seconds = Number(maxAge[1]) - (Number.isFinite(age) && age > 0 ? age : 0);
  return Math.max(0, seconds) * 1000;
}

/**
 * A header the caller set in `opts.headers` (a record or a `Headers`), whatever its case.
 * @param {unknown} headers
 * @param {string} name  lower‑cased header name
 * @returns {string|undefined}
 */
function callerHeader(headers, name) {
  const h = /** @type {any} */ (headers);
  if (!h || typeof h !== 'object') return undefined;
  if (typeof h.get === 'function') return str(h.get(name));
  for (const key of Object.keys(h)) {
    if (key.toLowerCase() === name) return str(h[key]);
  }
  return undefined;
}

/**
 * Copy of the caller's `opts` for a request that starts later (the debounce): the containers a
 * caller could change meanwhile are copied, the `signal` is kept.
 * @param {RequestOpts} opts
 * @returns {RequestOpts}
 */
function snapshotOpts(opts) {
  /** @type {Record<string, any>} */
  const out = { ...opts };
  for (const key of ['headers', 'query', 'cache', 'meta']) {
    if (isPlainObject(out[key])) out[key] = { ...out[key] };
  }
  return /** @type {RequestOpts} */ (out);
}

/**
 * The browser geolocation API, looked up at call time only (`undefined` on a server).
 * @returns {{ getCurrentPosition: Function }|undefined}
 */
function geolocationApi() {
  const nav = /** @type {any} */ (globalThis).navigator;
  const geo = nav && typeof nav === 'object' ? nav.geolocation : undefined;
  return geo && typeof geo.getCurrentPosition === 'function' ? geo : undefined;
}

/**
 * Whether the geolocation permission is already granted (so asking does not prompt).
 * @returns {Promise<boolean>}
 */
async function geolocationGranted() {
  if (!geolocationApi()) return false;
  try {
    const nav = /** @type {any} */ (globalThis).navigator;
    const permissions = nav.permissions;
    if (!permissions || typeof permissions.query !== 'function') return false;
    const status = await permissions.query({ name: 'geolocation' });
    return !!status && status.state === 'granted';
  } catch {
    return false;
  }
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the `places` module (`client.places`): registers the `places` slice, adds the
 * `places.airlines.logoUrl` endpoint when the table lacks it, and returns the access‑wrapped API.
 * Effects: state `places` (initial) · listener `prefs:change` (released by `destroy()`).
 * @param {ModuleContext} ctx
 * @returns {PlacesApi}
 */
export function createPlacesModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL });
  if (!ctx.endpoints.has(LOGO_KEY)) ctx.endpoints.set(LOGO_KEY, { method: 'GET', path: LOGO_PATH });

  let destroyed = false;
  /** Every pending timer of the module: debounces and geolocation guards. @type {Set<unknown>} */
  const timers = new Set();
  /** Cancels of pending geolocation waits. @type {Set<() => void>} */
  const geoWaits = new Set();
  /** Debounce lanes of `searchDebounced`, by `opts.tag` (`''` without one). @type {Map<string, Lane>} */
  const lanes = new Map();
  /** Bumped when the locale changes: an answer requested before must not be indexed after. */
  let generation = 0;

  // ── context reads ──

  /** @returns {Record<string, any>} the `prefs` slice (`{}` when it is not registered) */
  function prefs() {
    const value = ctx.store.get('prefs');
    return isPlainObject(value) ? value : {};
  }

  /** @returns {Readonly<Record<IATA, Place>>} */
  function byCode() {
    const state = /** @type {PlacesState|undefined} */ (ctx.store.get(SLICE));
    return state && isPlainObject(state.byCode) ? state.byCode : INITIAL.byCode;
  }

  /** @param {string} reason @returns {AbortError} */
  function aborted(reason) {
    return new AbortError(
      reason === 'destroyed' ? 'The places module was destroyed' : 'Operation aborted',
      { reason }
    );
  }

  /**
   * The error an aborted `signal` stands for: its reason when that is an `SdkError`, else an
   * `AbortError{reason:'aborted'}`.
   * @param {AbortSignal} signal
   * @returns {unknown}
   */
  function abortErrorOf(signal) {
    return isSdkError(signal.reason) ? signal.reason : aborted('aborted');
  }

  // ── index of known places ──

  /**
   * What a read may do with the index: nothing when it asks for names in another language than
   * the client's (`options.lang`, or an `Accept-Language` header of the caller), and nothing any
   * more once the locale changed while its request was in flight.
   * @param {RequestOpts} opts
   * @param {string} [lang]
   * @returns {IndexUse}
   */
  function indexUse(opts, lang) {
    const language = lang || callerHeader(opts.headers, 'accept-language');
    return { generation, own: !language || sameLanguage(language, str(prefs().locale)) };
  }

  /**
   * The index a read may answer from: empty when the caller forces a fresh read or asks for
   * another language.
   * @param {RequestOpts} opts
   * @param {IndexUse} use
   * @returns {Readonly<Record<IATA, Place>>}
   */
  function knownTo(opts, use) {
    return opts.cache === false || !use.own ? INITIAL.byCode : byCode();
  }

  /**
   * Index the full places of an answer (nested airports included) in `places.byCode`. A record
   * that brings nothing new is not written; a known city keeps its `airports` when the new record
   * has none. Nothing is written for another language, after a locale change or after `destroy()`.
   * Effects: state `places`.
   * @param {Place[]} places
   * @param {IndexUse} use
   */
  function remember(places, use) {
    if (destroyed || !use.own || use.generation !== generation || places.length === 0) return;
    const known = byCode();
    /** @type {Record<string, Place>} */
    const added = {};
    let changed = false;
    const visit = (/** @type {Place} */ place) => {
      if (!isFullPlace(place)) return;
      const next = copyPlace(place, false);
      const previous = added[place.code] || known[place.code];
      if (previous && Array.isArray(previous.airports) && !Array.isArray(next.airports)) {
        next.airports = previous.airports.map((a) => copyPlace(a, false));
      }
      if (previous && deepEqual(previous, next)) return;
      added[place.code] = next;
      changed = true;
    };
    for (const place of places) {
      visit(place);
      if (Array.isArray(place.airports)) place.airports.forEach(visit);
    }
    if (!changed) return;
    ctx.store.set(SLICE, (s) => ({ ...s, byCode: Object.freeze({ ...s.byCode, ...added }) }), {
      action: 'places/remember',
    });
  }

  /** Drop the index (the names it holds are in the previous language). Effects: state `places`. */
  function forget() {
    if (Object.keys(byCode()).length === 0) return;
    ctx.store.set(SLICE, () => INITIAL, { action: 'places/reset' });
  }

  const offPrefs = ctx.events.on('prefs:change', (payload) => {
    const p = /** @type {Record<string, any>} */ (payload || {});
    const next = isPlainObject(p.prefs) ? p.prefs.locale : undefined;
    const previous = isPlainObject(p.previous) ? p.previous.locale : undefined;
    if (next === previous) return;
    generation += 1;
    forget();
  });

  // ── network ──

  /**
   * Cache options of one GET: `false` when the caller disabled it or the read is not cached by
   * default, the caller's own `{ ttlMs, key }` when it names a key, else the default TTL under a
   * logical key `places:<name>:<what the answer varies with>:<path + query>`. The scope is the
   * locale / market / currency the request really carries: the caller's `Accept-Language` /
   * `X-Market` / `X-Currency` header when it sets one, else the preference.
   * @param {string} name  logical name of the read
   * @param {string} path  resolved endpoint path
   * @param {Record<string, unknown>} query  final query
   * @param {number} ttlMs  default TTL; `0` = not cached unless the caller asks
   * @param {string} vary  what the answer varies with: `l`ocale, `m`arket, `c`urrency
   * @param {RequestOpts} opts  the caller's `opts` (`cache`, `headers`)
   * @returns {RequestOpts['cache']}
   */
  function cacheOptions(name, path, query, ttlMs, vary, opts) {
    const given = opts.cache;
    if (given === false) return false;
    if (!isNil(given) && !isPlainObject(given)) return given; // malformed: `http` reports it
    const custom = /** @type {{ ttlMs: number, key?: string }|undefined} */ (given || undefined);
    if (!custom && !(ttlMs > 0)) return false;
    if (custom && str(custom.key)) return { ...custom };
    const p = prefs();
    const scope = [];
    for (const [flag, header, pref] of [
      ['l', 'accept-language', p.locale],
      ['m', 'x-market', p.market],
      ['c', 'x-currency', p.currency],
    ]) {
      if (vary.includes(flag)) scope.push(callerHeader(opts.headers, header) || str(pref) || '-');
    }
    const identity = stableStringify({ q: query, u: path });
    return {
      ttlMs: custom ? custom.ttlMs : ttlMs,
      key: `${CACHE_PREFIX}${name}:${scope.join(':')}:${identity}`,
    };
  }

  /**
   * Give the cache entry of a fresh answer the lifetime the server granted, when that is less
   * than the one it was stored with. The response cache of `http` takes its lifetime before the
   * answer is known and offers no way to shorten it, so the entry (`cache:<hash of the logical
   * key>` in `ctx.storage`, carrying its logical `key`) is stored again with the granted lifetime;
   * when it is not where it is expected it is removed instead, so an answer is never served for
   * longer than the server allows. Effects: storage cache.
   * @param {string} logicalKey
   * @param {number} ttlMs  granted lifetime (> 0)
   */
  function shortenLifetime(logicalKey, ttlMs) {
    try {
      const storageKey = `${HTTP_CACHE_PREFIX}${hash(logicalKey)}`;
      const entry = ctx.storage.get(storageKey);
      if (isPlainObject(entry) && entry.key === logicalKey) {
        ctx.storage.set(storageKey, entry, { ttlMs });
        return;
      }
    } catch (e) {
      ctx.logger?.debug?.('places: could not shorten a cache entry', { error: e });
    }
    ctx.http.cache.invalidate(logicalKey);
  }

  /**
   * One GET of the module: endpoint key → path, the function's query over the caller's extra
   * `opts.query`, tag `places` unless the caller set one, explicit cache options. The lifetime the
   * server grants a fresh answer overrules the default one: an answer it forbids keeping
   * (`Cache-Control: no-store | no-cache | max-age=0`) is removed from the cache again, one it
   * grants less for (`max-age` less `Age`) is kept for that long only. A caller's own
   * `opts.cache.ttlMs` is only overruled by a server that forbids keeping. A read that carries
   * the caller's `signal` is sent with `dedupe: false` unless the caller decides otherwise: `http`
   * rejects the followers of an aborted request, and one caller's abort must not fail another
   * caller's identical read.
   * Effects: net · storage cache.
   * @param {string} key  endpoint key
   * @param {Record<string, string>|undefined} params  path parameters
   * @param {Record<string, unknown>} query
   * @param {{ name: string, ttlMs: number, vary?: string }} cache
   * @param {RequestOpts} opts
   * @returns {Promise<import('../http/client.js').HttpResult<any>>}
   */
  async function read(key, params, query, cache, opts) {
    const { cache: given, query: extra, ...rest } = opts;
    const fullQuery = { ...(isPlainObject(extra) ? extra : {}), ...query };
    const path = ctx.endpoints.get(key, params);
    const cacheOpts = cacheOptions(
      cache.name,
      path,
      fullQuery,
      cache.ttlMs,
      cache.vary ?? 'l',
      opts
    );
    /** @type {RequestOpts} */
    const spec = { tag: TAG, ...rest, query: fullQuery, cache: cacheOpts };
    if (!isNil(rest.signal) && isNil(rest.dedupe)) spec.dedupe = false;
    const res = await ctx.http.get(path, spec);
    const logicalKey = isPlainObject(cacheOpts) ? str(cacheOpts.key) : undefined;
    if (logicalKey && res.fromCache !== true) {
      const granted = serverTtlMs(res.headers);
      if (granted === 0) ctx.http.cache.invalidate(logicalKey);
      else if (granted !== undefined && !isPlainObject(given) && granted < cacheOpts.ttlMs) {
        shortenLifetime(logicalKey, granted);
      }
    }
    return res;
  }

  /**
   * The caller's `opts` for a request the function derives itself (a batch of `getMany`, the
   * hydration of bare route ends): same signal / headers / timeouts, but without the cache key
   * (one key cannot name several requests) and, unless `keepQuery`, without the extra query that
   * was meant for the function's own request.
   * @param {RequestOpts} opts
   * @param {boolean} [keepQuery=false]
   * @returns {RequestOpts}
   */
  function derivedOpts(opts, keepQuery = false) {
    /** @type {RequestOpts} */
    const out = { ...opts };
    if (!keepQuery) delete out.query;
    if (isPlainObject(out.cache)) out.cache = { ttlMs: out.cache.ttlMs };
    return out;
  }

  // ── autocomplete ──

  /**
   * Validate and normalise the arguments of `search` / `searchDebounced` (nothing of the caller's
   * `options` is kept by reference).
   * @param {unknown} query
   * @param {unknown} options
   * @returns {SearchInput}
   * @throws {ValidationError}
   */
  function searchInput(query, options) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (typeof query !== 'string') issues.push(issue('query', 'type', 'query must be a string'));
    const q = typeof query === 'string' ? query.trim().replace(/\s+/g, ' ') : '';
    if (q.length > MAX_QUERY_LENGTH) {
      issues.push(
        issue('query', 'max', `query must be at most ${MAX_QUERY_LENGTH} characters`, {
          max: MAX_QUERY_LENGTH,
        })
      );
    }
    const o = bag(options, 'options', issues);
    /** @type {Record<string, unknown>} */
    const params = { q };
    if (!isNil(o.types)) {
      if (!Array.isArray(o.types) || o.types.some((t) => !PLACE_TYPES.includes(t))) {
        issues.push(
          issue('options.types', 'enum', `options.types must list ${PLACE_TYPES.join(' | ')}`, {
            values: PLACE_TYPES,
          })
        );
      } else if (o.types.length > 0) {
        params.types = PLACE_TYPES.filter((t) => o.types.includes(t)).join(',');
      }
    }
    const limit = /** @type {number} */ (
      intOption(o.limit, DEFAULT_SEARCH_LIMIT, 'options.limit', issues)
    );
    params.limit = limit;
    if (!isNil(o.country)) {
      const country = str(o.country);
      if (!country || !COUNTRY_RE.test(country)) {
        issues.push(
          issue('options.country', 'format', 'options.country must be an ISO-3166 alpha-2 code')
        );
      } else params.country = country.toUpperCase();
    }
    let positioned = false;
    if (!isNil(o.near)) {
      const near = coordsOf(o.near, 'options.near', issues);
      if (near) {
        params.lat = near.lat;
        params.lng = near.lng;
        positioned = true;
      }
    }
    /** @type {string|undefined} */
    let lang;
    if (!isNil(o.lang)) {
      lang = str(o.lang);
      if (!lang || !LANG_RE.test(lang)) {
        issues.push(
          issue('options.lang', 'format', 'options.lang must be a language tag such as en-IN')
        );
      } else params.lang = lang;
    }
    if (issues.length > 0) fail(issues);
    return { params, limit, lang, belowMin: Array.from(q).length < MIN_CHARS, positioned };
  }

  /**
   * The autocomplete request behind `search` and `searchDebounced`, from validated arguments.
   * Effects: net `GET /v1/places/search` · storage cache · state `places`.
   * @param {SearchInput} input
   * @param {RequestOpts} opts
   * @returns {Promise<Place[]>}
   */
  async function runSearch(input, opts) {
    if (input.belowMin) return [];
    const use = indexUse(opts, input.lang);
    const res = await read(
      'places.search',
      undefined,
      input.params,
      { name: 'search', ttlMs: input.positioned ? 0 : DAY_MS },
      opts
    );
    const list = placesOf(res.data).slice(0, input.limit);
    remember(list, use);
    return list;
  }

  /**
   * Airport / city / metro autocomplete; metros and cities carry their `airports`. A query shorter
   * than 2 characters resolves `[]` without a request. Names asked for in another language than
   * the client's (`options.lang`) are not indexed in the slice, and a search around a position
   * (`options.near`) is not written to the cache unless the caller asks with `opts.cache`.
   * Effects: net `GET /v1/places/search` · storage cache (`places:search:*`, 24 h) · state `places`.
   * @param {string} query
   * @param {PlaceSearchOptions} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place[]>}
   * @throws {ValidationError} for a non‑string / over‑long query or an invalid option
   */
  async function search(query, options = {}, opts = {}) {
    const input = searchInput(query, options);
    return runSearch(input, requestOpts(opts));
  }

  /**
   * The lane of a tag, created on first use.
   * @param {string} key
   * @returns {Lane}
   */
  function laneFor(key) {
    let lane = lanes.get(key);
    if (!lane) {
      lane = { waiters: [], driver: null, pending: null, timer: null, inflight: null, sequence: 0 };
      lanes.set(key, lane);
    }
    return lane;
  }

  /** Forget a lane nothing is waiting on, pending or running in. @param {string} key @param {Lane} lane */
  function releaseLane(key, lane) {
    const idle = lane.waiters.length === 0 && lane.timer === null && lane.inflight === null;
    if (idle && lanes.get(key) === lane) lanes.delete(key);
  }

  /** Drop the pending debounce of a lane and its timer. Effects: timer clear. @param {Lane} lane */
  function cancelPending(lane) {
    if (lane.timer !== null) {
      ctx.timers.clearTimeout(lane.timer);
      timers.delete(lane.timer);
      lane.timer = null;
    }
    lane.pending = null;
  }

  /** Abort the search a lane has in flight, if any. @param {Lane} lane @param {unknown} error */
  function abortInflight(lane, error) {
    if (!lane.inflight) return;
    const controller = lane.inflight;
    lane.inflight = null;
    controller.abort(error);
  }

  /**
   * Take every waiting caller off a lane and settle it.
   * @param {Lane} lane
   * @param {(waiter: Waiter) => void} settle
   */
  function settleWaiters(lane, settle) {
    const list = lane.waiters;
    lane.waiters = [];
    lane.driver = null;
    for (const waiter of list) {
      waiter.release();
      settle(waiter);
    }
  }

  /**
   * Stop everything in a lane (pending debounce, search in flight) and settle its callers.
   * Effects: timer clear · net abort.
   * @param {string} key
   * @param {Lane} lane
   * @param {unknown} error  abort reason of the search in flight
   * @param {(waiter: Waiter) => void} settle
   */
  function cancelLane(key, lane, error, settle) {
    lane.sequence += 1;
    cancelPending(lane);
    abortInflight(lane, error);
    settleWaiters(lane, settle);
    releaseLane(key, lane);
  }

  /**
   * Add a caller of `searchDebounced` to a lane as its latest caller. When its own `signal`
   * aborts it rejects at once with the `AbortError` of that signal: alone while a newer call
   * drives the lane, together with the callers it superseded (and the pending / running search)
   * when it is still the latest one — nothing is left to search for then.
   * @param {string} key
   * @param {Lane} lane
   * @param {AbortSignal|undefined} signal
   * @returns {Promise<Place[]>}
   */
  function enlist(key, lane, signal) {
    return new Promise((resolve, reject) => {
      /** @type {Waiter} */
      const waiter = { resolve, reject, release: () => {} };
      if (signal) {
        const onAbort = () => {
          const error = abortErrorOf(signal);
          if (lane.driver === waiter) {
            cancelLane(key, lane, error, (w) => w.reject(error));
            return;
          }
          lane.waiters = lane.waiters.filter((w) => w !== waiter);
          reject(error);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.release = () => signal.removeEventListener('abort', onAbort);
      }
      lane.waiters.push(waiter);
      lane.driver = waiter;
    });
  }

  /**
   * The debounce of a lane elapsed: run the search of its latest call and hand the outcome to
   * every waiting caller, unless a newer call superseded this search meanwhile (the newer search
   * settles them). The request follows the lane's own abort handle only, and is therefore never
   * shared with (nor able to fail) an identical read of another caller.
   * @param {string} key
   * @param {Lane} lane
   */
  function runLane(key, lane) {
    timers.delete(lane.timer);
    lane.timer = null;
    const pending = lane.pending;
    lane.pending = null;
    if (!pending) {
      releaseLane(key, lane);
      return;
    }
    const mine = lane.sequence;
    const controller = new AbortController();
    lane.inflight = controller;
    /** @param {(waiter: Waiter) => void} settle */
    const finish = (settle) => {
      if (lane.inflight === controller) lane.inflight = null;
      if (mine === lane.sequence) settleWaiters(lane, settle);
      releaseLane(key, lane);
    };
    runSearch(pending.input, { ...pending.opts, signal: controller.signal }).then(
      (places) => finish((w) => w.resolve(places.map((p) => copyPlace(p)))),
      (error) => finish((w) => w.reject(error))
    );
  }

  /**
   * `search` behind a 200 ms trailing debounce, one lane per `opts.tag` (like `search.create`: a
   * call supersedes only calls with the same tag, so two inputs that pass different tags never
   * cancel each other; without a tag every call shares one lane). Calls made while one is waiting
   * collapse into a single search with the latest arguments (as they were at call time), and a
   * debounced search still in flight is aborted by the next call. A superseded caller is not
   * rejected: its promise settles with the outcome of the call that superseded it (results or
   * error), so every pending promise of a lane ends up with the latest results. A query below 2
   * characters cancels what is pending and resolves every caller with `[]` at once. A caller whose
   * own `opts.signal` aborts is rejected with `AbortError` — alone when a newer call superseded
   * it, together with the callers it superseded when it is the latest one (the search is
   * cancelled then); `destroy()` rejects pending callers with `AbortError{reason:'destroyed'}`.
   * The timer is one of `ctx.timers`.
   * Effects: as `search` · timer.
   * @param {string} query
   * @param {PlaceSearchOptions} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place[]>}
   * @throws {ValidationError} as `search` (rejects only the offending call)
   */
  function searchDebounced(query, options = {}, opts = {}) {
    let input;
    let r;
    try {
      input = searchInput(query, options);
      r = requestOpts(opts);
    } catch (e) {
      return Promise.reject(e);
    }
    if (destroyed) return Promise.reject(aborted('destroyed'));
    if (r.signal && r.signal.aborted) return Promise.reject(abortErrorOf(r.signal));
    const key = str(r.tag) || '';
    const lane = laneFor(key);
    if (input.belowMin) {
      cancelLane(key, lane, aborted('superseded'), (w) => w.resolve([]));
      return Promise.resolve([]);
    }
    lane.sequence += 1;
    cancelPending(lane);
    abortInflight(lane, aborted('superseded'));
    const promise = enlist(key, lane, r.signal);
    lane.pending = { input, opts: snapshotOpts(r) };
    const timer = ctx.timers.setTimeout(() => runLane(key, lane), DEBOUNCE_MS);
    lane.timer = timer;
    timers.add(timer);
    return promise;
  }

  // ── lookups by code ──

  /**
   * Fetch one place by code. `get` and `resolveMetro` share the cache entry as long as their
   * endpoint keys resolve to the same path (the default); an override of one gets its own entry.
   * @param {string} key  endpoint key
   * @param {IATA} code
   * @param {RequestOpts} opts
   * @param {IndexUse} use
   * @returns {Promise<Place>}
   */
  async function fetchPlace(key, code, opts, use) {
    const res = await read(key, { code }, {}, { name: 'place', ttlMs: DAY_MS }, opts);
    const place = toPlace(isPlainObject(res.data) ? { code, ...res.data } : undefined);
    if (!place) {
      throw new NotFoundError(`Unknown place ${code}`, {
        requestId: res.requestId,
        details: { code },
      });
    }
    remember([place], use);
    return place;
  }

  /**
   * One place by IATA code. A code already in `places.byCode` resolves without a request unless
   * `opts.cache === false`.
   * Effects: net `GET /v1/places/{code}` · storage cache (24 h) · state `places`.
   * @param {IATA} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place>}
   * @throws {ValidationError} for a malformed code
   * @throws {NotFoundError} when the backend does not know the code
   */
  async function get(code, opts = {}) {
    const c = requireIata(code, 'code');
    const r = requestOpts(opts);
    const use = indexUse(r);
    const known = knownTo(r, use)[c];
    if (known) return copyPlace(known);
    return fetchPlace('places.get', c, r, use);
  }

  /**
   * Batch resolve codes into full places (deep links, hydration of the partial places of search /
   * pricing / order answers). Codes already in `places.byCode` are not requested again (unless
   * `opts.cache === false`); the others go out 50 per request, in parallel. Codes the backend does
   * not know are absent from the result. Which codes travel depends on what is already known, so
   * a caller's `opts.cache.key` is ignored (its `ttlMs` is kept) and each batch is cached under
   * the key of its own codes.
   * Effects: net `GET /v1/places?codes=` · storage cache (24 h) · state `places`.
   * @param {IATA[]} codes
   * @param {RequestOpts} [opts]
   * @returns {Promise<Record<IATA, Place>>}
   * @throws {ValidationError} when `codes` is not an array of IATA codes
   */
  async function getMany(codes, opts = {}) {
    const r = requestOpts(opts);
    if (!Array.isArray(codes)) fail([issue('codes', 'type', 'codes must be an array')]);
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {IATA[]} */
    const wanted = [];
    codes.forEach((value, i) => {
      const code = iata(value);
      if (!code) {
        issues.push(issue(`codes[${i}]`, 'iata', `codes[${i}] must be a three-letter IATA code`));
      } else if (!wanted.includes(code)) wanted.push(code);
    });
    if (issues.length > 0) fail(issues);

    const use = indexUse(r);
    const known = knownTo(r, use);
    const missing = wanted.filter((code) => !known[code]).sort();
    /** @type {Map<IATA, Place>} */
    const fetched = new Map();
    if (missing.length > 0) {
      const batchOpts = derivedOpts(r, true);
      const answers = await Promise.all(
        chunk(missing, BATCH_SIZE).map((batch) =>
          read(
            'places.getMany',
            undefined,
            { codes: batch.join(',') },
            { name: 'many', ttlMs: DAY_MS },
            batchOpts
          )
        )
      );
      /** @type {Place[]} */
      const found = [];
      for (const res of answers) found.push(...placesOf(res.data));
      remember(found, use);
      for (const place of found) {
        for (const airport of place.airports || []) {
          if (!fetched.has(airport.code)) fetched.set(airport.code, airport);
        }
      }
      for (const place of found) fetched.set(place.code, place);
    }
    /** @type {Record<IATA, Place>} */
    const out = {};
    for (const code of wanted) {
      // every entry is the caller's own copy (an airport is also listed under its metro)
      const place = known[code] || fetched.get(code);
      if (place) out[code] = copyPlace(place);
    }
    return out;
  }

  /**
   * Airports behind a metro / city code (`LON` → `LHR`, `LGW`, …); an airport code resolves to
   * that airport alone. A metro already in `places.byCode` with its airports resolves without a
   * request unless `opts.cache === false`.
   * Effects: net `GET /v1/places/{code}` · storage cache (24 h) · state `places`.
   * @param {IATA} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place[]>}
   * @throws {ValidationError} for a malformed code
   * @throws {NotFoundError} when the backend does not know the code
   */
  async function resolveMetro(code, opts = {}) {
    const c = requireIata(code, 'code');
    const r = requestOpts(opts);
    const use = indexUse(r);
    const known = knownTo(r, use)[c];
    const usable =
      known && (known.type === 'airport' || (known.airports && known.airports.length > 0));
    const place = usable ? copyPlace(known) : await fetchPlace('places.resolveMetro', c, r, use);
    if (Array.isArray(place.airports) && place.airports.length > 0) return place.airports;
    return place.type === 'airport' ? [place] : [];
  }

  // ── nearby / popular ──

  /**
   * Airports around a point or around another airport, nearest first, each with `distanceKm`.
   * Around an airport code the answer is cached for 24 h; around a `{ lat, lng }` point (possibly
   * the user's position) it is not written to the cache unless the caller asks with `opts.cache`.
   * Effects: net `GET /v1/places/nearby` · storage cache (code origin only) · state `places`.
   * @param {IATA | { lat: number, lng: number }} origin
   * @param {{ radiusKm?: number, limit?: number }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place[]>}
   * @throws {ValidationError} for an invalid origin, radius or limit
   */
  async function nearby(origin, options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {Record<string, unknown>} */
    const query = {};
    let positioned = false;
    if (typeof origin === 'string') {
      const code = iata(origin);
      if (code) query.code = code;
      else issues.push(issue('origin', 'iata', 'origin must be a three-letter IATA code'));
    } else if (isPlainObject(origin)) {
      const point = coordsOf(origin, 'origin', issues);
      if (point) {
        query.lat = point.lat;
        query.lng = point.lng;
        positioned = true;
      }
    } else {
      issues.push(issue('origin', 'type', 'origin must be an IATA code or { lat, lng }'));
    }
    const o = bag(options, 'options', issues);
    let radiusKm = DEFAULT_RADIUS_KM;
    if (!isNil(o.radiusKm)) {
      const value = num(o.radiusKm);
      if (value === undefined || value <= 0 || value > MAX_RADIUS_KM) {
        issues.push(
          issue(
            'options.radiusKm',
            'range',
            `options.radiusKm must be a number between 0 and ${MAX_RADIUS_KM}`,
            { max: MAX_RADIUS_KM }
          )
        );
      } else radiusKm = value;
    }
    const limit = /** @type {number} */ (
      intOption(o.limit, DEFAULT_NEARBY_LIMIT, 'options.limit', issues)
    );
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    query.radiusKm = radiusKm;
    query.limit = limit;
    const use = indexUse(r);
    const res = await read(
      'places.nearby',
      undefined,
      query,
      { name: 'nearby', ttlMs: positioned ? 0 : DAY_MS },
      r
    );
    const list = placesOf(res.data).slice(0, limit);
    remember(list, use);
    return list;
  }

  /**
   * Ask the browser for the current position. Resolves `null` when there is no geolocation API
   * (server, old browser), the user denies it, it fails, or nothing came back within 10 s (a
   * prompt left unanswered never times out by itself); rejects with `AbortError` when `signal`
   * aborts or the module is destroyed meanwhile. Effects: browser geolocation prompt · timer.
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ lat: number, lng: number }|null>}
   */
  function currentPosition(signal) {
    if (destroyed) return Promise.reject(aborted('destroyed'));
    const geo = geolocationApi();
    if (!geo) return Promise.resolve(null);
    if (signal && signal.aborted) return Promise.reject(abortErrorOf(signal));
    return new Promise((resolve, reject) => {
      let done = false;
      /** @param {{ lat: number, lng: number }|null} value @param {unknown} [error] */
      function finish(value, error) {
        if (done) return;
        done = true;
        ctx.timers.clearTimeout(timer);
        timers.delete(timer);
        geoWaits.delete(cancel);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(value);
      }
      function cancel() {
        finish(null, aborted('destroyed'));
      }
      function onAbort() {
        finish(null, abortErrorOf(/** @type {AbortSignal} */ (signal)));
      }
      const timer = ctx.timers.setTimeout(() => finish(null), GEO_TIMEOUT_MS);
      timers.add(timer);
      geoWaits.add(cancel);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        geo.getCurrentPosition(
          (/** @type {any} */ position) => {
            const c = position && position.coords;
            const lat = c ? num(c.latitude) : undefined;
            const lng = c ? num(c.longitude) : undefined;
            finish(lat !== undefined && lng !== undefined ? { lat, lng } : null);
          },
          () => finish(null),
          { enableHighAccuracy: false, timeout: GEO_TIMEOUT_MS, maximumAge: GEO_MAX_AGE_MS }
        );
      } catch {
        finish(null);
      }
    });
  }

  /**
   * Suggest a home airport. `via: 'ip'` asks the backend to locate the caller's IP. `'geolocation'`
   * asks the browser for the position (this prompts for the permission) and sends it, rounded to
   * two decimals (≈ 1 km), to the same route; when geolocation is unavailable (server, old
   * browser), denied, fails or stays unanswered for 10 s it falls back to the IP lookup. `'auto'`
   * (default) never prompts: it uses the browser position only when the permission is already
   * granted, the IP lookup otherwise. Resolves `null` when the backend cannot place the caller
   * (a `null` answer, a 404, or an answer without an IATA code). Not cached by default (the
   * answer is the caller's own, and the request may carry its position). When `prefs.homeAirport`
   * is still unset the code of the suggestion is written there. Once the module is destroyed it
   * rejects without prompting, and a suggestion that arrives after `destroy()` is not written.
   * Effects: net `GET /v1/places/geoip` · browser geolocation prompt · timer · state `places`,
   * `prefs.homeAirport` only if unset.
   * @param {{ via?: 'ip'|'geolocation'|'auto' }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place|null>}
   * @throws {ValidationError} for an unknown `via`
   * @throws {AbortError} when the signal aborts or the module is destroyed
   */
  async function detectLocation(options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    const via = isNil(o.via) ? 'auto' : o.via;
    if (!VIA.includes(via)) {
      issues.push(
        issue('options.via', 'enum', `options.via must be one of ${VIA.join(' | ')}`, {
          values: VIA,
        })
      );
    }
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    if (destroyed) throw aborted('destroyed'); // never prompt on behalf of a dead module

    /** @type {{ lat: number, lng: number }|null} */
    let position = null;
    if (via === 'geolocation' || (via === 'auto' && (await geolocationGranted()))) {
      position = await currentPosition(r.signal);
    }
    if (destroyed) throw aborted('destroyed');
    const use = indexUse(r);

    /** @type {Record<string, unknown>} */
    const query = {};
    if (position) {
      query.lat = Math.round(position.lat * 100) / 100;
      query.lng = Math.round(position.lng * 100) / 100;
    }
    /** @type {Place|null} */
    let place = null;
    try {
      const res = await read(
        'places.detectLocation',
        undefined,
        query,
        { name: 'geoip', ttlMs: 0 },
        r
      );
      place = toPlace(res.data) || null;
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
    // a suggestion that is not an IATA code can neither be searched from nor kept as a preference
    if (!place || !iata(place.code)) return null;
    remember([place], use);
    if (!destroyed && ctx.store.hasSlice('prefs') && isNil(prefs().homeAirport)) {
      ctx.store.set('prefs', { homeAirport: place.code }, { action: 'places/detectLocation' });
    }
    return place;
  }

  /**
   * Popular places, optionally as destinations from `from` and / or for a market (default: the
   * market of the client, sent as `X-Market`).
   * Effects: net `GET /v1/places/popular` · storage cache (24 h) · state `places`.
   * @param {{ from?: IATA, market?: string, limit?: number }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place[]>}
   * @throws {ValidationError} for an invalid option
   */
  async function popular(options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    /** @type {Record<string, unknown>} */
    const query = {};
    if (!isNil(o.from)) {
      const from = iata(o.from);
      if (from) query.from = from;
      else {
        issues.push(issue('options.from', 'iata', 'options.from must be a three-letter IATA code'));
      }
    }
    if (!isNil(o.market)) {
      const market = str(o.market);
      if (market && MARKET_RE.test(market)) query.market = market;
      else issues.push(issue('options.market', 'format', 'options.market must be a market code'));
    }
    const limit = intOption(o.limit, undefined, 'options.limit', issues);
    if (limit !== undefined) query.limit = limit;
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const use = indexUse(r);
    const res = await read(
      'places.popular',
      undefined,
      query,
      { name: 'popular', ttlMs: DAY_MS, vary: 'lm' },
      r
    );
    const list = placesOf(res.data);
    remember(list, use);
    return limit === undefined ? list : list.slice(0, limit);
  }

  /**
   * Popular routes (optionally from one origin) with an indicative price (normalised to the
   * decimals of its currency; dropped when it is not a valid amount). A route whose ends come
   * back as bare codes or trimmed records is hydrated through `getMany`.
   * Effects: net `GET /v1/routes/popular` (+ `GET /v1/places?codes=` for bare codes) · storage
   * cache (24 h) · state `places`.
   * @param {{ from?: IATA, limit?: number }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PopularRoute[]>}
   * @throws {ValidationError} for an invalid option
   */
  async function popularRoutes(options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    /** @type {Record<string, unknown>} */
    const query = {};
    if (!isNil(o.from)) {
      const from = iata(o.from);
      if (from) query.from = from;
      else {
        issues.push(issue('options.from', 'iata', 'options.from must be a three-letter IATA code'));
      }
    }
    const limit = intOption(o.limit, undefined, 'options.limit', issues);
    if (limit !== undefined) query.limit = limit;
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const use = indexUse(r);
    const res = await read(
      'places.popularRoutes',
      undefined,
      query,
      { name: 'routes', ttlMs: DAY_MS, vary: 'lmc' },
      r
    );
    const rows = itemsOf(res.data).filter(isPlainObject);
    const end = (/** @type {unknown} */ value) =>
      typeof value === 'string' ? toPlace({ code: value }) : toPlace(value);
    const routes = rows
      .map((row) => ({ origin: end(row.origin), destination: end(row.destination), row }))
      .filter((x) => x.origin && x.destination);
    const ends = routes.flatMap((x) => [
      /** @type {Place} */ (x.origin),
      /** @type {Place} */ (x.destination),
    ]);
    remember(ends, use);
    const bare = [
      ...new Set(ends.filter((p) => !isFullPlace(p) && iata(p.code)).map((p) => p.code)),
    ];
    /** @type {Map<string, Place>} */
    const hydrated = new Map(
      bare.length > 0 ? Object.entries(await getMany(bare, derivedOpts(r))) : []
    );
    const full = (/** @type {Place} */ p) =>
      isFullPlace(p) || !hydrated.has(p.code) ? p : copyPlace(hydrated.get(p.code));
    const out = routes.map((x) => {
      /** @type {PopularRoute} */
      const route = {
        origin: full(/** @type {Place} */ (x.origin)),
        destination: full(/** @type {Place} */ (x.destination)),
      };
      const price = toPrice(x.row.price);
      if (price) route.price = price;
      return route;
    });
    return limit === undefined ? out : out.slice(0, limit);
  }

  // ── reference lists ──

  /**
   * Every airline the OTA sells.
   * Effects: net `GET /v1/airlines` · storage cache (24 h).
   * @param {RequestOpts} [opts]
   * @returns {Promise<Airline[]>}
   */
  async function listAirlines(opts = {}) {
    const r = requestOpts(opts);
    const res = await read(
      'places.airlines.list',
      undefined,
      {},
      { name: 'airlines', ttlMs: DAY_MS },
      r
    );
    return /** @type {Airline[]} */ (itemsOf(res.data).map(toAirline).filter(Boolean));
  }

  /**
   * One airline by IATA (2 characters) or ICAO (3 letters) code.
   * Effects: net `GET /v1/airlines/{code}` · storage cache (24 h).
   * @param {string} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<Airline>}
   * @throws {ValidationError} for a malformed code
   * @throws {NotFoundError} when the backend does not know the airline
   */
  async function getAirline(code, opts = {}) {
    const c = requireCode(code, AIRLINE_RE, 'code', 'a 2-3 character airline code');
    const r = requestOpts(opts);
    const res = await read(
      'places.airlines.get',
      { code: c },
      {},
      { name: 'airline', ttlMs: DAY_MS },
      r
    );
    const airline = toAirline(isPlainObject(res.data) ? { code: c, ...res.data } : undefined);
    if (!airline) {
      throw new NotFoundError(`Unknown airline ${c}`, {
        requestId: res.requestId,
        details: { code: c },
      });
    }
    return airline;
  }

  /**
   * URL of an airline logo: `baseUrl` + the `places.airlines.logoUrl` endpoint (default
   * `/v1/airlines/{code}/logo`, overridable through `config.endpoints`, also with an absolute CDN
   * URL), `?size=<px>` when a size is given. Pure: no request is made.
   * Effects: none.
   * @param {string} code  airline code
   * @param {{ size?: number }} [options]  `size`: edge in CSS pixels (8–1024)
   * @returns {string}
   * @throws {ValidationError} for a malformed code or size
   */
  function logoUrl(code, options = {}) {
    const c = requireCode(code, AIRLINE_RE, 'code', 'a 2-3 character airline code');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    const size = intOption(o.size, undefined, 'options.size', issues, MAX_LOGO_SIZE);
    if (size !== undefined && size < MIN_LOGO_SIZE) {
      issues.push(
        issue('options.size', 'range', `options.size must be at least ${MIN_LOGO_SIZE}`, {
          min: MIN_LOGO_SIZE,
        })
      );
    }
    if (issues.length > 0) fail(issues);
    const url = joinUrl(ctx.config.baseUrl || '', ctx.endpoints.get(LOGO_KEY, { code: c }));
    return size === undefined ? url : withParams(url, { size });
  }

  /**
   * Airline alliances with their member airline codes.
   * Effects: net `GET /v1/alliances` · storage cache (24 h).
   * @param {RequestOpts} [opts]
   * @returns {Promise<Alliance[]>}
   */
  async function alliances(opts = {}) {
    const r = requestOpts(opts);
    const res = await read(
      'places.alliances',
      undefined,
      {},
      { name: 'alliances', ttlMs: DAY_MS },
      r
    );
    return /** @type {Alliance[]} */ (itemsOf(res.data).map(toAlliance).filter(Boolean));
  }

  /**
   * One aircraft type by IATA code (`32N`, `77W`).
   * Effects: net `GET /v1/aircraft/{code}` · storage cache (24 h).
   * @param {string} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<Aircraft>}
   * @throws {ValidationError} for a malformed code
   * @throws {NotFoundError} when the backend does not know the type
   */
  async function getAircraft(code, opts = {}) {
    const c = requireCode(code, AIRCRAFT_RE, 'code', 'a 3-4 character aircraft code');
    const r = requestOpts(opts);
    const res = await read(
      'places.aircraft.get',
      { code: c },
      {},
      { name: 'aircraft', ttlMs: DAY_MS },
      r
    );
    const aircraft = toAircraft(isPlainObject(res.data) ? { code: c, ...res.data } : undefined);
    if (!aircraft) {
      throw new NotFoundError(`Unknown aircraft ${c}`, {
        requestId: res.requestId,
        details: { code: c },
      });
    }
    return aircraft;
  }

  /**
   * Countries (name, dial code, currency, flag).
   * Effects: net `GET /v1/countries` · storage cache (24 h).
   * @param {RequestOpts} [opts]
   * @returns {Promise<Country[]>}
   */
  async function countries(opts = {}) {
    const r = requestOpts(opts);
    const res = await read(
      'places.countries',
      undefined,
      {},
      { name: 'countries', ttlMs: DAY_MS },
      r
    );
    return /** @type {Country[]} */ (itemsOf(res.data).map(toCountry).filter(Boolean));
  }

  /**
   * Currencies (name, symbol, minor‑unit digits).
   * Effects: net `GET /v1/currencies` · storage cache (24 h).
   * @param {RequestOpts} [opts]
   * @returns {Promise<Currency[]>}
   */
  async function currencies(opts = {}) {
    const r = requestOpts(opts);
    const res = await read(
      'places.currencies',
      undefined,
      {},
      { name: 'currencies', ttlMs: DAY_MS },
      r
    );
    return /** @type {Currency[]} */ (itemsOf(res.data).map(toCurrency).filter(Boolean));
  }

  /**
   * Display‑only exchange rates against `base` (default: the currency of the client, else the
   * backend's own default).
   * Effects: net `GET /v1/fx` · storage cache (1 h).
   * @param {string} [base]  ISO‑4217 code
   * @param {RequestOpts} [opts]
   * @returns {Promise<ExchangeRates>}
   * @throws {ValidationError} for a malformed currency code
   */
  async function exchangeRates(base, opts = {}) {
    /** @type {string|undefined} */
    let code;
    if (!isNil(base)) {
      code = str(base);
      if (!code || !CURRENCY_RE.test(code)) {
        fail([issue('base', 'format', 'base must be an ISO-4217 currency code')]);
      }
    } else {
      const preferred = str(prefs().currency);
      if (preferred && CURRENCY_RE.test(preferred)) code = preferred;
    }
    code = code ? code.toUpperCase() : undefined;
    const r = requestOpts(opts);
    const res = await read(
      'places.exchangeRates',
      undefined,
      code ? { base: code } : {},
      // without a base the backend picks one from the currency the request carries
      { name: 'fx', ttlMs: HOUR_MS, vary: code ? '' : 'c' },
      r
    );
    return toRates(res.data, code);
  }

  // ── recent places (storage only) ──

  /** @returns {Place[]} the stored list, sanitised (valid, unique, 10 at most) */
  function readRecent() {
    let stored;
    try {
      stored = ctx.storage.get(RECENT_KEY);
    } catch {
      stored = undefined;
    }
    if (!Array.isArray(stored)) return [];
    /** @type {Place[]} */
    const out = [];
    for (const item of stored) {
      const place = toPlace(item);
      if (!place || !iata(place.code) || out.some((p) => p.code === place.code)) continue;
      out.push(place);
      if (out.length === RECENT_MAX) break;
    }
    return out;
  }

  /** @param {Place[]} list */
  function writeRecent(list) {
    try {
      if (list.length > 0) ctx.storage.set(RECENT_KEY, list);
      else ctx.storage.remove(RECENT_KEY);
    } catch (e) {
      ctx.logger?.warn?.('places: could not persist the recent places', { error: e });
    }
  }

  /**
   * Most‑recently‑used places, latest first (10 at most).
   * Effects: storage `recentPlaces` (read).
   * @returns {Place[]}
   */
  function listRecent() {
    return readRecent();
  }

  /**
   * Put a place at the head of the recent list (a place already listed moves up; the list keeps
   * 10 entries). `airports` and `distanceKm` are not stored.
   * Effects: storage `recentPlaces`.
   * @param {Place} place
   * @returns {void}
   * @throws {ValidationError} when `place` is not a place with an IATA code
   */
  function addRecent(place) {
    const p = toPlace(place);
    if (!p || !iata(p.code)) {
      fail([issue('place', 'type', 'place must be a Place with a three-letter IATA code')]);
    }
    /** @type {Record<string, any>} */
    const entry = { .../** @type {Place} */ (p) };
    delete entry.airports;
    delete entry.distanceKm;
    const rest = readRecent().filter((x) => x.code !== entry.code);
    writeRecent([/** @type {Place} */ (entry), ...rest].slice(0, RECENT_MAX));
  }

  /**
   * Remove one place from the recent list (unknown codes are ignored).
   * Effects: storage `recentPlaces`.
   * @param {IATA} code
   * @returns {void}
   * @throws {ValidationError} for a malformed code
   */
  function removeRecent(code) {
    const c = requireIata(code, 'code');
    const list = readRecent();
    const next = list.filter((p) => p.code !== c);
    if (next.length !== list.length) writeRecent(next);
  }

  /**
   * Empty the recent list.
   * Effects: storage `recentPlaces`.
   * @returns {void}
   */
  function clearRecent() {
    writeRecent([]);
  }

  // ── lifecycle ──

  /**
   * Stop everything the module started: the pending debounces, the debounced searches in flight
   * and every request tagged `places` (callers reject with `AbortError{reason:'destroyed'}`),
   * pending geolocation waits and their timers, the `prefs:change` listener. A request the caller
   * tagged itself is left to finish, but its answer no longer writes the store. Idempotent.
   * Effects: timer clear · net abort tag `places`.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const [key, lane] of Array.from(lanes)) {
      cancelLane(key, lane, aborted('destroyed'), (w) => w.reject(aborted('destroyed')));
    }
    lanes.clear();
    for (const cancel of Array.from(geoWaits)) cancel();
    for (const timer of timers) ctx.timers.clearTimeout(timer);
    timers.clear();
    offPrefs();
    try {
      ctx.http.abort(TAG, aborted('destroyed'));
    } catch (e) {
      ctx.logger?.debug?.('places: abort on destroy failed', { error: e });
    }
  }

  /** @type {PlacesApi} */
  const api = {
    search: search,
    searchDebounced: searchDebounced,
    get: get,
    getMany: getMany,
    nearby: nearby,
    detectLocation: detectLocation,
    popular: popular,
    popularRoutes: popularRoutes,
    resolveMetro: resolveMetro,
    airlines: { list: listAirlines, get: getAirline, logoUrl: logoUrl },
    alliances: alliances,
    aircraft: { get: getAircraft },
    countries: countries,
    currencies: currencies,
    exchangeRates: exchangeRates,
    recent: { list: listRecent, add: addRecent, remove: removeRecent, clear: clearRecent },
    destroy: destroy,
  };
  return ctx.access.wrap('places', api);
}
