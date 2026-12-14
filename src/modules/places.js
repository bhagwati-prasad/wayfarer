/**
 * `places` module of the Wayfarer SDK (docs/api/04-reference-data.md §1, docs/BACKEND-MAPPING.md
 * §2.1): airport / city / metro autocomplete (plain, and debounced with cancellation of the
 * superseded call), place lookup by code (single, batched 50 codes per request, metro → airports),
 * nearby and popular places, popular routes, home‑airport detection (geo‑IP, or the browser
 * geolocation looked up at call time only), the airline / alliance / aircraft / country / currency /
 * FX reference lists and the most‑recently‑used places kept in storage. Every read is a GET through
 * `ctx.http` with explicit `cache` options (logical keys `places:<name>:…`, scoped by the locale /
 * market / currency the answer depends on; 24 h by default, 1 h for FX, none for the caller‑specific
 * geo‑IP lookup; a caller's `opts.cache` wins, `false` forces a fresh read, and an answer the server
 * marks `no-store` is dropped again) and the client's in‑flight dedupe. Full places seen in any
 * answer are indexed in the `places` slice (`{ byCode }`, memory only, dropped when the locale
 * changes) so `get` / `getMany` skip codes that are already known and other modules can hydrate the
 * partial places of Amadeus responses. It must not keep module‑level mutable state, touch
 * `navigator` / `window` at import time, call `fetch` itself, persist anything but `recentPlaces`,
 * log through `console`, or throw anything but the classes of `src/errors/index.js`; every timer
 * and listener it starts is released by `destroy()`.
 */

import { AbortError, NotFoundError, ValidationError, isSdkError } from '../errors/index.js';
import { combineSignals, debounce } from '../utils/async.js';
import { chunk, deepEqual, isPlainObject, stableStringify } from '../utils/object.js';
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
const NO_STORE_RE = /(^|[\s,])(no-store|no-cache|max-age=0)($|[\s,])/i;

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
 * Whether a place is hydrated (BACKEND-MAPPING §2.1: partial places have no `name`).
 * @param {Place} place
 * @returns {boolean}
 */
function isFullPlace(place) {
  return typeof place.name === 'string' && place.name !== '' && isIata(place.code);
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

/** @param {unknown} raw @returns {Money|undefined} */
function toPrice(raw) {
  if (!isPlainObject(raw)) return undefined;
  const amount = typeof raw.amount === 'number' ? String(raw.amount) : str(raw.amount);
  const currency = str(raw.currency);
  return amount && currency ? { amount, currency: currency.toUpperCase() } : undefined;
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
 * @param {unknown} headers
 * @returns {boolean} whether the server forbids keeping the answer (`Cache-Control: no-store`, …)
 */
function forbidsCaching(headers) {
  const h = /** @type {any} */ (headers);
  const value = h && typeof h.get === 'function' ? h.get('cache-control') : undefined;
  return typeof value === 'string' && NO_STORE_RE.test(value);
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
  /** Guard timers of pending geolocation waits. @type {Set<unknown>} */
  const timers = new Set();
  /** Cancels of pending geolocation waits. @type {Set<() => void>} */
  const geoWaits = new Set();
  /** Callers of `searchDebounced` waiting for the surviving search. @type {Waiter[]} */
  let waiters = [];
  /** Abort handle of the debounced search in flight. @type {AbortController|null} */
  let inflight = null;
  /** Bumped by every `searchDebounced` call: a search started under an older value is superseded. */
  let sequence = 0;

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
   * Index the full places of an answer (nested airports included) in `places.byCode`. A record
   * that brings nothing new is not written; a known city keeps its `airports` when the new record
   * has none. Effects: state `places`.
   * @param {Place[]} places
   */
  function remember(places) {
    if (destroyed || places.length === 0) return;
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
    if (next !== previous) forget();
  });

  // ── network ──

  /**
   * Cache options of one GET: `false` when the caller disabled it or the read is not cached by
   * default, the caller's own `{ ttlMs, key }` when it names a key, else the default TTL under a
   * logical key `places:<name>:<prefs the answer varies with>:<path params + query>`.
   * @param {string} name  logical name of the read
   * @param {Record<string, unknown>|undefined} params  path parameters
   * @param {Record<string, unknown>} query  final query
   * @param {number} ttlMs  default TTL; `0` = not cached unless the caller asks
   * @param {string} vary  prefs the answer varies with: `l`ocale, `m`arket, `c`urrency
   * @param {RequestOpts['cache']} given  the caller's `opts.cache`
   * @returns {RequestOpts['cache']}
   */
  function cacheOptions(name, params, query, ttlMs, vary, given) {
    if (given === false) return false;
    if (!isNil(given) && !isPlainObject(given)) return given; // malformed: `http` reports it
    const custom = /** @type {{ ttlMs: number, key?: string }|undefined} */ (given || undefined);
    if (!custom && !(ttlMs > 0)) return false;
    if (custom && str(custom.key)) return { ...custom };
    const p = prefs();
    const scope = [];
    if (vary.includes('l')) scope.push(str(p.locale) || '-');
    if (vary.includes('m')) scope.push(str(p.market) || '-');
    if (vary.includes('c')) scope.push(str(p.currency) || '-');
    const identity = stableStringify({ p: params || null, q: query });
    return {
      ttlMs: custom ? custom.ttlMs : ttlMs,
      key: `${CACHE_PREFIX}${name}:${scope.join(':')}:${identity}`,
    };
  }

  /**
   * One GET of the module: endpoint key → path, the function's query over the caller's extra
   * `opts.query`, tag `places` unless the caller set one, explicit cache options. An answer the
   * server marks `Cache-Control: no-store | no-cache | max-age=0` is removed from the cache again.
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
    const cacheOpts = cacheOptions(
      cache.name,
      params,
      fullQuery,
      cache.ttlMs,
      cache.vary || 'l',
      given
    );
    const res = await ctx.http.get(ctx.endpoints.get(key, params), {
      tag: TAG,
      ...rest,
      query: fullQuery,
      cache: cacheOpts,
    });
    if (isPlainObject(cacheOpts) && res.fromCache !== true && forbidsCaching(res.headers)) {
      const logicalKey = str(/** @type {{ key?: string }} */ (cacheOpts).key);
      if (logicalKey) ctx.http.cache.invalidate(logicalKey);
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
   * Validate and normalise the arguments of `search` / `searchDebounced`.
   * @param {unknown} query
   * @param {unknown} options
   * @returns {{ params: Record<string, unknown>, limit: number, lang: string|undefined, belowMin: boolean }}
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
    if (!isNil(o.near)) {
      const near = coordsOf(o.near, 'options.near', issues);
      if (near) {
        params.lat = near.lat;
        params.lng = near.lng;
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
    return { params, limit, lang, belowMin: Array.from(q).length < MIN_CHARS };
  }

  /**
   * Airport / city / metro autocomplete; metros and cities carry their `airports`. A query shorter
   * than 2 characters resolves `[]` without a request.
   * Effects: net `GET /v1/places/search` · storage cache (`places:search:*`, 24 h) · state `places`.
   * @param {string} query
   * @param {PlaceSearchOptions} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place[]>}
   * @throws {ValidationError} for a non‑string / over‑long query or an invalid option
   */
  async function search(query, options = {}, opts = {}) {
    const input = searchInput(query, options);
    const r = requestOpts(opts);
    if (input.belowMin) return [];
    const res = await read(
      'places.search',
      undefined,
      input.params,
      { name: 'search', ttlMs: DAY_MS },
      r
    );
    const list = placesOf(res.data).slice(0, input.limit);
    // Names in another language than the client's would poison the index.
    if (!input.lang || sameLanguage(input.lang, str(prefs().locale))) remember(list);
    return list;
  }

  /** Abort the debounced search in flight, if any. @param {string} reason */
  function abortInflight(reason) {
    if (!inflight) return;
    const controller = inflight;
    inflight = null;
    controller.abort(aborted(reason));
  }

  /**
   * Take every waiting caller off the list and settle it.
   * @param {(waiter: Waiter) => void} settle
   */
  function settleWaiters(settle) {
    const list = waiters;
    waiters = [];
    for (const waiter of list) {
      waiter.release();
      settle(waiter);
    }
  }

  /**
   * Add a caller of `searchDebounced` to the waiting list. Its own `signal` rejects it alone, at
   * once, with the `AbortError` of that signal; when it was the last caller waiting, the pending
   * debounce and the search in flight are cancelled too.
   * @param {AbortSignal|undefined} signal
   * @returns {Promise<Place[]>}
   */
  function enlist(signal) {
    return new Promise((resolve, reject) => {
      /** @type {Waiter} */
      const waiter = { resolve, reject, release: () => {} };
      if (signal) {
        const onAbort = () => {
          waiters = waiters.filter((w) => w !== waiter);
          reject(abortErrorOf(signal));
          if (waiters.length === 0) {
            // nobody is left to receive the result: drop the pending and the running search
            runDebounced.cancel();
            abortInflight('aborted');
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.release = () => signal.removeEventListener('abort', onAbort);
      }
      waiters.push(waiter);
    });
  }

  const runDebounced = debounce(
    (/** @type {string} */ query, /** @type {unknown} */ options, /** @type {unknown} */ opts) => {
      const mine = sequence;
      const controller = new AbortController();
      inflight = controller;
      /**
       * Hand the outcome to the waiting callers, unless a newer call superseded this search
       * meanwhile (the newer search settles them).
       * @param {(waiter: Waiter) => void} settle
       */
      const finish = (settle) => {
        if (inflight === controller) inflight = null;
        if (mine === sequence) settleWaiters(settle);
      };
      Promise.resolve()
        .then(() => {
          const r = requestOpts(opts);
          const signal = r.signal ? combineSignals(r.signal, controller.signal) : controller.signal;
          return search(query, /** @type {PlaceSearchOptions} */ (options), { ...r, signal });
        })
        .then(
          (places) => finish((w) => w.resolve(places.slice())),
          (error) => finish((w) => w.reject(error))
        );
    },
    DEBOUNCE_MS
  );

  /**
   * `search` behind a 200 ms trailing debounce. Calls made while one is waiting collapse into a
   * single search with the latest arguments, and a debounced search still in flight is aborted by
   * the next call. A superseded caller is not rejected: its promise settles with the outcome of
   * the call that superseded it (results or error), so every pending promise ends up with the
   * latest results. A query below 2 characters cancels what is pending and resolves every caller
   * with `[]` at once. A caller whose own `opts.signal` aborts is rejected alone with
   * `AbortError` (the signal of the latest call also aborts the shared search, and with it the
   * callers it superseded); `destroy()` rejects pending callers with
   * `AbortError{reason:'destroyed'}`. The debounce timer is the one of `utils/async.debounce`
   * (global `setTimeout`).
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
    sequence += 1;
    abortInflight('superseded');
    if (input.belowMin) {
      runDebounced.cancel();
      settleWaiters((w) => w.resolve([]));
      return Promise.resolve([]);
    }
    const promise = enlist(r.signal);
    runDebounced(query, options, opts);
    return promise;
  }

  // ── lookups by code ──

  /**
   * Fetch one place by code (shared by `get` and `resolveMetro`, same URL and cache entry).
   * @param {string} key  endpoint key
   * @param {IATA} code
   * @param {RequestOpts} opts
   * @returns {Promise<Place>}
   */
  async function fetchPlace(key, code, opts) {
    const res = await read(key, { code }, {}, { name: 'place', ttlMs: DAY_MS }, opts);
    const place = toPlace(isPlainObject(res.data) ? { code, ...res.data } : undefined);
    if (!place) {
      throw new NotFoundError(`Unknown place ${code}`, {
        requestId: res.requestId,
        details: { code },
      });
    }
    remember([place]);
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
    const known = r.cache === false ? undefined : byCode()[c];
    if (known) return copyPlace(known);
    return fetchPlace('places.get', c, r);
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

    const known = r.cache === false ? INITIAL.byCode : byCode();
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
      remember(found);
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
      const place = known[code] ? copyPlace(known[code]) : fetched.get(code);
      if (place) out[code] = place;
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
    const known = r.cache === false ? undefined : byCode()[c];
    const usable =
      known && (known.type === 'airport' || (known.airports && known.airports.length > 0));
    const place = usable ? copyPlace(known) : await fetchPlace('places.resolveMetro', c, r);
    if (Array.isArray(place.airports) && place.airports.length > 0) return place.airports;
    return place.type === 'airport' ? [place] : [];
  }

  // ── nearby / popular ──

  /**
   * Airports around a point or around another airport, nearest first, each with `distanceKm`.
   * Effects: net `GET /v1/places/nearby` · storage cache (24 h) · state `places`.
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
    if (typeof origin === 'string') {
      const code = iata(origin);
      if (code) query.code = code;
      else issues.push(issue('origin', 'iata', 'origin must be a three-letter IATA code'));
    } else if (isPlainObject(origin)) {
      const point = coordsOf(origin, 'origin', issues);
      if (point) {
        query.lat = point.lat;
        query.lng = point.lng;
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
    const res = await read('places.nearby', undefined, query, { name: 'nearby', ttlMs: DAY_MS }, r);
    const list = placesOf(res.data).slice(0, limit);
    remember(list);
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
   * (a `null` answer or a 404). Not cached by default. When `prefs.homeAirport` is still unset
   * the code of the suggestion is written there.
   * Effects: net `GET /v1/places/geoip` · browser geolocation prompt · timer · state `places`,
   * `prefs.homeAirport` only if unset.
   * @param {{ via?: 'ip'|'geolocation'|'auto' }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Place|null>}
   * @throws {ValidationError} for an unknown `via`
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

    /** @type {{ lat: number, lng: number }|null} */
    let position = null;
    if (via === 'geolocation' || (via === 'auto' && (await geolocationGranted()))) {
      position = await currentPosition(r.signal);
    }
    if (destroyed) throw aborted('destroyed');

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
    if (!place) return null;
    remember([place]);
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
    const res = await read(
      'places.popular',
      undefined,
      query,
      { name: 'popular', ttlMs: DAY_MS, vary: 'lm' },
      r
    );
    const list = placesOf(res.data);
    remember(list);
    return limit === undefined ? list : list.slice(0, limit);
  }

  /**
   * Popular routes (optionally from one origin) with an indicative price. A route whose ends come
   * back as bare codes is hydrated through `getMany`.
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
    remember(ends);
    const bare = [
      ...new Set(ends.filter((p) => !isFullPlace(p) && iata(p.code)).map((p) => p.code)),
    ];
    const hydrated = bare.length > 0 ? await getMany(bare, derivedOpts(r)) : {};
    const full = (/** @type {Place} */ p) => (isFullPlace(p) ? p : hydrated[p.code] || p);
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
      { name: 'fx', ttlMs: HOUR_MS, vary: '' },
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
   * Stop everything the module started: the pending debounce, the debounced search in flight and
   * every request tagged `places` (callers reject with `AbortError{reason:'destroyed'}`), pending
   * geolocation waits and their timers, the `prefs:change` listener. Idempotent.
   * Effects: timer clear · net abort tag `places`.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    sequence += 1;
    runDebounced.cancel();
    abortInflight('destroyed');
    settleWaiters((w) => w.reject(aborted('destroyed')));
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
