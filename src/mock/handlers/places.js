/**
 * MSW handlers for the OTA reference‑data backend behind `places` (docs/api/04-reference-data.md §1,
 * docs/BACKEND-MAPPING.md §2.1; every route is backend‑defined, none is Amadeus‑shaped).
 * `createHandlers(options)` returns the handlers of one in‑memory backend: autocomplete over a
 * catalogue of about 40 airports and multi‑airport cities (exact / prefix match on the code, prefix
 * / word / substring match on city and name, typo‑tolerant fuzzy match; a matching city or metro
 * comes with its child `airports` and absorbs them), nearby airports by great‑circle distance,
 * popular places per market, geo‑IP / coordinate lookup, batch lookup by code (50 at most), single
 * lookup, popular routes, airlines (+ logo image), alliances, aircraft, countries, currencies and
 * cross‑computed FX rates. The catalogues are the state: they live in the `places.catalog`,
 * `places.airlines`, `places.alliances`, `places.aircraft`, `places.countries`,
 * `places.currencies`, `places.popular` (`default` / market → codes), `places.routes`
 * (`ORIGIN-DESTINATION` → route) and `places.fx` (currency → units per one fixture base)
 * collections of the mock db (`options.db`, else a private one), seeded once per db from the
 * fixtures without overwriting what is there (again after `db.reset()`), and looked up on every
 * request — so another handlers file sharing the db can resolve a code, and a test can add or
 * remove a record at run time. Request ids come from the id sequence of the db. URLs are
 * `baseUrl` + the path of `createEndpoints().get(key)`; successes answer `{ data, meta? }`
 * envelopes with the shapes of `src/types.js` (and a `Cache-Control` header), failures RFC 9457
 * `application/problem+json` documents `{ type, title, status, detail, code, requestId }`.
 * Error scenarios: an unknown place / airline / aircraft code answers `404 NOT_FOUND`; a missing or
 * malformed parameter (`q` shorter than 2 characters, more than 50 `codes`, a bad `limit`, an
 * unknown FX `base`, …) answers `422 VALIDATION_FAILED` with `fieldErrors`; `options.scenarios`
 * (endpoint key or `'*'` → scenario) or the request header `X-Mock-Scenario` select `server-error`
 * (500), `unavailable` (503 + `Retry-After`), `rate-limited` (429 + `Retry-After`) or `empty` (an
 * empty list / `null`); the header `X-Mock-Geo: <IATA>|none` (or `options.geo`) decides what the
 * geo‑IP route finds. Dev / test only: no module‑level mutable state (everything lives in the db
 * of one `createHandlers()` call), no route outside the `places.*` endpoint keys, never imported
 * by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { createMockDb, isMockDb } from '../db.js';
import placesFixture from '../fixtures/places/places.json';
import airlinesFixture from '../fixtures/places/airlines.json';
import alliancesFixture from '../fixtures/places/alliances.json';
import aircraftFixture from '../fixtures/places/aircraft.json';
import countriesFixture from '../fixtures/places/countries.json';
import currenciesFixture from '../fixtures/places/currencies.json';
import fxFixture from '../fixtures/places/fx.json';
import popularFixture from '../fixtures/places/popular.json';
import routesFixture from '../fixtures/places/popular-routes.json';

/** @typedef {import('../../types.js').Place} Place */
/** @typedef {import('../../types.js').Airline} Airline */

/** @typedef {'server-error'|'unavailable'|'rate-limited'|'empty'} PlacesMockScenario */

/**
 * Options of `createHandlers`.
 * @typedef {Object} PlacesMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`); stamps FX `asOf`.
 * @property {boolean} [requireAuth]  Accepted for uniformity with the other handlers files; every
 *   route here is public reference data, so it changes nothing.
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db).
 * @property {Place[]} [places]  Catalogue seeded instead of the fixture (flat: airports carry
 *   `cityCode`, cities / metros are entries of their own, without `airports`). Like every seed it
 *   applies once per db: a db another handler set seeded already keeps its catalogue.
 * @property {string|null} [geo]  Code the geo‑IP route finds for a request without coordinates
 *   (default `'DEL'`); `null` = the caller cannot be located (`data: null`).
 * @property {Record<string, PlacesMockScenario>} [scenarios]  Endpoint key (`'places.search'`) or
 *   `'*'` → scenario forced on that route.
 * @property {number} [retryAfterSec]  `Retry-After` of the `unavailable` / `rate-limited`
 *   scenarios (default `1`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const DEFAULT_GEO = 'DEL';
const MIN_QUERY = 2;
const MAX_LIMIT = 50;
const MAX_CODES = 50;
const DEFAULT_SEARCH_LIMIT = 8;
const DEFAULT_NEARBY_LIMIT = 5;
const DEFAULT_POPULAR_LIMIT = 10;
const DEFAULT_RADIUS_KM = 200;
const MAX_RADIUS_KM = 20000;
const EARTH_RADIUS_KM = 6371;
const PLACE_TYPES = Object.freeze(['airport', 'city', 'metro']);
const SCENARIOS = Object.freeze(['server-error', 'unavailable', 'rate-limited', 'empty']);
const LOGO_KEY = 'places.airlines.logoUrl';
const LOGO_PATH = '/v1/airlines/{code}/logo';
/** Collections of the mock db this file owns. */
const CATALOG = 'places.catalog';
const AIRLINES = 'places.airlines';
const ALLIANCES = 'places.alliances';
const AIRCRAFT = 'places.aircraft';
const COUNTRIES = 'places.countries';
const CURRENCIES = 'places.currencies';
const POPULAR = 'places.popular';
const ROUTES = 'places.routes';
const FX = 'places.fx';
const META = 'places.meta';
const CACHE_DAY = 'public, max-age=86400';
const CACHE_HOUR = 'public, max-age=3600';
const CACHE_NONE = 'private, no-store';

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  VALIDATION_FAILED: 'Validation failed',
  RATE_LIMITED: 'Too many requests',
  INTERNAL_ERROR: 'Internal server error',
  SERVER_UNAVAILABLE: 'Service unavailable',
});

/** Deep copy of JSON data (fixtures and db records must never leak by reference). */
function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Lower‑cased, accent‑free, single‑spaced text for matching. @param {unknown} s @returns {string} */
function fold(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Optimal‑string‑alignment distance (insert / delete / substitute / adjacent transposition).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function editDistance(a, b) {
  const rows = a.length + 1;
  const cols = b.length + 1;
  /** @type {number[][]} */
  const d = Array.from({ length: rows }, (_, i) => {
    const row = new Array(cols).fill(0);
    row[0] = i;
    return row;
  });
  for (let j = 0; j < cols; j++) d[0][j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[rows - 1][cols - 1];
}

/**
 * How well a place matches a folded query: 100 exact code · 90 code prefix · 80 city prefix ·
 * 75 name prefix · 60 prefix of a word of the city / name · 40 substring · 30 − 5 × edits for a
 * fuzzy match (1 edit from 4 characters, 2 from 8; against a whole word or its prefix) · 0 none.
 * @param {Place} place
 * @param {string} q
 * @returns {number}
 */
function matchScore(place, q) {
  const code = String(place.code).toLowerCase();
  if (q === code) return 100;
  if (q.length < 3 && code.startsWith(q)) return 90;
  const city = fold(place.city);
  const name = fold(place.name);
  if (city.startsWith(q)) return 80;
  if (name.startsWith(q)) return 75;
  const words = `${city} ${name}`.split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => w.startsWith(q))) return 60;
  if (city.includes(q) || name.includes(q)) return 40;
  if (q.length >= 4) {
    const allowed = q.length >= 8 ? 2 : 1;
    let best = Infinity;
    for (const candidate of [city, name, ...words]) {
      best = Math.min(
        best,
        editDistance(q, candidate),
        editDistance(q, candidate.slice(0, q.length))
      );
    }
    if (best <= allowed) return 30 - best * 5;
  }
  return 0;
}

/**
 * Great‑circle distance in km.
 * @param {{ lat: number, lng: number }} a
 * @param {{ lat: number, lng: number }} b
 * @returns {number}
 */
function distanceKm(a, b) {
  const rad = (/** @type {number} */ deg) => (deg * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** @param {number} km @returns {number} one decimal */
function roundKm(km) {
  return Math.round(km * 10) / 10;
}

/** Minimal airline logo: the code on a rounded square. @param {string} code @param {number} size */
function logoSvg(code, size) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">` +
    `<rect width="64" height="64" rx="12" fill="#1f3a5f"/>` +
    `<text x="32" y="40" font-family="sans-serif" font-size="22" font-weight="700" ` +
    `text-anchor="middle" fill="#ffffff">${code}</text></svg>`
  );
}

/**
 * Create the MSW handlers of one in‑memory reference‑data backend. Effects: seeds the `places.*`
 * collections of the db (once per record); nothing else until a request is handled (a timer when
 * `delayMs` is set).
 * @param {PlacesMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  if (!endpoints.has(LOGO_KEY)) endpoints.set(LOGO_KEY, { method: 'GET', path: LOGO_PATH });
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const db = isMockDb(o.db) ? o.db : createMockDb({ now });
  const defaultGeo = o.geo === null ? null : (str(o.geo) || DEFAULT_GEO).toUpperCase();
  const scenarios = isObject(o.scenarios) ? { ...o.scenarios } : {};
  const retryAfterSec =
    typeof o.retryAfterSec === 'number' && o.retryAfterSec >= 0 ? o.retryAfterSec : 1;

  // ── state: the catalogues, in the shared db ──

  /**
   * Add `entries` to a collection without replacing what another handlers file or a test already
   * put there.
   * @param {string} name
   * @param {Array<[string, unknown]>} entries
   */
  function seed(name, entries) {
    const target = db.collection(name);
    for (const [key, value] of entries) if (!target.has(key)) target.set(key, copy(value));
  }

  /**
   * Records keyed by their `code`.
   * @param {unknown} records
   * @param {(code: string) => string} [keyOf]
   * @returns {Array<[string, unknown]>}
   */
  function byCode(records, keyOf = (code) => code.toUpperCase()) {
    /** @type {Array<[string, unknown]>} */
    const out = [];
    for (const record of Array.isArray(records) ? records : []) {
      const code = isObject(record) ? str(record.code) : undefined;
      if (code) out.push([keyOf(code), record]);
    }
    return out;
  }

  /**
   * A collection of this file, seeded from the fixtures once per db — and again after
   * `db.reset()`, which drops the marker along with the data. Looked up on every use, never held.
   * @param {string} name
   * @returns {Map<string, any>}
   */
  function collection(name) {
    const meta = db.collection(META);
    if (meta.get('seeded') !== true) {
      meta.set('seeded', true);
      seed(CATALOG, byCode(Array.isArray(o.places) ? o.places : placesFixture));
      seed(AIRLINES, byCode(airlinesFixture));
      seed(
        ALLIANCES,
        byCode(alliancesFixture, (code) => code.toLowerCase())
      );
      seed(AIRCRAFT, byCode(aircraftFixture));
      seed(COUNTRIES, byCode(countriesFixture));
      seed(CURRENCIES, byCode(currenciesFixture));
      seed(POPULAR, [
        ['default', popularFixture.default],
        ...Object.entries(popularFixture.markets),
      ]);
      seed(
        ROUTES,
        routesFixture.map((r) => [`${r.origin}-${r.destination}`, r])
      );
      seed(FX, Object.entries(fxFixture.rates));
    }
    return db.collection(name);
  }

  collection(CATALOG); // seed now, so the records are there before the first request

  /** @returns {Place[]} every catalogue entry, in insertion order */
  function allPlaces() {
    return Array.from(collection(CATALOG).values());
  }

  /** @param {Place} place @returns {boolean} a city / metro entry (a group of airports) */
  function isGroup(place) {
    return place.type === 'city' || place.type === 'metro';
  }

  /** @param {Place} group @returns {Place[]} the airports listed under a city / metro */
  function childrenOf(group) {
    return allPlaces().filter(
      (p) => p.type === 'airport' && p.cityCode === group.code && p.code !== group.code
    );
  }

  /**
   * The wire view of a catalogue entry: a copy, a group with its `airports`, `distanceKm` when a
   * reference point is given.
   * @param {Place} place
   * @param {{ lat: number, lng: number }|null} [from]
   * @returns {Place}
   */
  function view(place, from = null) {
    /** @type {Place} */
    const out = copy(place);
    delete out.airports;
    if (isGroup(place)) out.airports = childrenOf(place).map((a) => view(a, from));
    if (from && typeof place.lat === 'number' && typeof place.lng === 'number') {
      out.distanceKm = roundKm(distanceKm(from, /** @type {any} */ (place)));
    }
    return out;
  }

  /** @param {unknown} code @returns {Place|undefined} */
  function placeByCode(code) {
    const key = str(code);
    return key ? collection(CATALOG).get(key.toUpperCase()) : undefined;
  }

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`NOT_FOUND`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   * @param {Record<string, string>} [headers]
   */
  function problem(request, status, code, detail, extensions = {}, headers = {}) {
    const requestId = request.headers.get('x-request-id') || db.nextId('req_mock');
    return HttpResponse.json(
      {
        type: `${DEFAULT_BASE_URL}/problems/${code.toLowerCase().replace(/_/g, '-')}`,
        title: TITLES[code] || code,
        status,
        detail,
        code,
        requestId,
        ...extensions,
      },
      {
        status,
        headers: {
          'Content-Type': 'application/problem+json',
          'X-Request-Id': requestId,
          ...headers,
        },
      }
    );
  }

  /**
   * `{ data, meta? }` envelope.
   * @param {unknown} data
   * @param {{ meta?: Record<string, unknown>, cache?: string }} [extra]
   */
  function ok(data, extra = {}) {
    const body = extra.meta ? { data, meta: extra.meta } : { data };
    return HttpResponse.json(body, {
      status: 200,
      headers: { 'Cache-Control': extra.cache || CACHE_DAY },
    });
  }

  /** Marker thrown by the helpers below to answer with a problem document. */
  class Reply {
    /** @param {number} status @param {string} code @param {string} detail @param {Record<string, unknown>} [extensions] */
    constructor(status, code, detail, extensions) {
      this.status = status;
      this.code = code;
      this.detail = detail;
      this.extensions = extensions;
    }
  }

  /** @param {string} field @param {string} message @returns {Reply} a 422 naming one parameter */
  function invalid(field, message) {
    return new Reply(422, 'VALIDATION_FAILED', `${field} ${message}`, {
      fieldErrors: { [field]: [message] },
    });
  }

  /** @param {string} what @param {string} code @returns {Reply} */
  function notFound(what, code) {
    return new Reply(404, 'NOT_FOUND', `Unknown ${what} ${code}`);
  }

  /**
   * The scenario forced on a request: the `X-Mock-Scenario` header, else `options.scenarios[key]`,
   * else `options.scenarios['*']`.
   * @param {Request} request
   * @param {string} key
   * @returns {PlacesMockScenario|undefined}
   */
  function scenarioOf(request, key) {
    const wanted = str(request.headers.get('x-mock-scenario')) || scenarios[key] || scenarios['*'];
    return SCENARIOS.includes(wanted) ? /** @type {PlacesMockScenario} */ (wanted) : undefined;
  }

  /**
   * Wrap a resolver: optional latency, forced scenario, `Reply` → problem document.
   * @param {string} key  endpoint key of the route
   * @param {(info: { request: Request, params: Record<string, any>, query: URLSearchParams }) => unknown} resolver
   * @param {unknown} [empty]  what the `empty` scenario answers (default `[]`)
   */
  function handle(key, resolver, empty = []) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const { request } = info;
      const retry = { 'Retry-After': String(retryAfterSec) };
      switch (scenarioOf(request, key)) {
        case 'server-error':
          return problem(request, 500, 'INTERNAL_ERROR', 'The reference data service failed');
        case 'unavailable':
          return problem(
            request,
            503,
            'SERVER_UNAVAILABLE',
            'The reference data service is down for maintenance',
            {},
            retry
          );
        case 'rate-limited':
          return problem(
            request,
            429,
            'RATE_LIMITED',
            'Too many reference data requests',
            { retryAfter: retryAfterSec },
            retry
          );
        case 'empty':
          return ok(copy(empty), { cache: CACHE_NONE });
        default:
      }
      try {
        return await resolver({ ...info, query: new URL(request.url).searchParams });
      } catch (e) {
        if (e instanceof Reply) {
          return problem(request, e.status, e.code, e.detail, e.extensions);
        }
        throw e;
      }
    };
  }

  /**
   * @param {string} key endpoint key
   * @returns {string} MSW URL pattern (`{code}` → `:code`)
   */
  function url(key) {
    const path = endpoints.get(key, { code: '__code__' }).replace('__code__', ':code');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  // ── parameter readers ──

  /**
   * @param {URLSearchParams} query
   * @param {string} name
   * @param {number} fallback
   * @returns {number} an integer in `[1, 50]`
   */
  function limitOf(query, name, fallback) {
    const raw = query.get(name);
    if (raw === null || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
      throw invalid(name, `must be an integer between 1 and ${MAX_LIMIT}`);
    }
    return value;
  }

  /**
   * @param {URLSearchParams} query
   * @returns {{ lat: number, lng: number }|null} the `lat` / `lng` pair, `null` when neither is sent
   */
  function pointOf(query) {
    const rawLat = query.get('lat');
    const rawLng = query.get('lng');
    if (rawLat === null && rawLng === null) return null;
    const lat = rawLat === null || rawLat === '' ? NaN : Number(rawLat);
    const lng = rawLng === null || rawLng === '' ? NaN : Number(rawLng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw invalid('lat', 'must be a number between -90 and 90');
    }
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      throw invalid('lng', 'must be a number between -180 and 180');
    }
    return { lat, lng };
  }

  /**
   * @param {URLSearchParams} query
   * @param {string} name
   * @returns {string[]} comma‑separated and / or repeated values, trimmed, empty ones dropped
   */
  function listOf(query, name) {
    return query
      .getAll(name)
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter(Boolean);
  }

  /**
   * Airports ordered by distance from `from`.
   * @param {{ lat: number, lng: number }} from
   * @returns {Array<{ place: Place, km: number }>}
   */
  function airportsByDistance(from) {
    return allPlaces()
      .filter((p) => p.type === 'airport' && typeof p.lat === 'number' && typeof p.lng === 'number')
      .map((place) => ({ place, km: distanceKm(from, /** @type {any} */ (place)) }))
      .sort((a, b) => a.km - b.km);
  }

  // ── resolvers ──

  /** `GET /v1/places/search?q=&types=&limit=&country=&lat=&lng=&lang=` */
  const search = handle('places.search', ({ request, query }) => {
    const q = fold(query.get('q'));
    if (Array.from(q).length < MIN_QUERY) {
      throw invalid('q', `must be at least ${MIN_QUERY} characters`);
    }
    const types = listOf(query, 'types');
    const unknownType = types.find((t) => !PLACE_TYPES.includes(t));
    if (unknownType) throw invalid('types', `must list ${PLACE_TYPES.join(', ')}`);
    const wants = (/** @type {string} */ type) => types.length === 0 || types.includes(type);
    const limit = limitOf(query, 'limit', DEFAULT_SEARCH_LIMIT);
    const country = str(query.get('country'));
    if (country && !/^[A-Za-z]{2}$/.test(country)) {
      throw invalid('country', 'must be an ISO-3166 alpha-2 code');
    }
    const near = pointOf(query);

    const scored = allPlaces()
      .filter((p) => !country || p.countryCode === country.toUpperCase())
      .map((place) => ({ place, score: matchScore(place, q) }))
      .filter((m) => m.score > 0);
    // A matching city / metro comes with its airports and absorbs the ones that matched too.
    const groups = scored.filter((m) => isGroup(m.place) && wants(m.place.type));
    const absorbed = new Set(groups.map((m) => m.place.code));
    const singles = scored.filter(
      (m) => m.place.type === 'airport' && wants('airport') && !absorbed.has(m.place.cityCode)
    );
    const km = (/** @type {Place} */ p) =>
      near && typeof p.lat === 'number' ? distanceKm(near, /** @type {any} */ (p)) : 0;
    const ranked = [...groups, ...singles].sort(
      (a, b) =>
        b.score - a.score ||
        km(a.place) - km(b.place) ||
        Number(isGroup(b.place)) - Number(isGroup(a.place)) ||
        String(a.place.name).localeCompare(String(b.place.name))
    );
    const data = ranked.slice(0, limit).map((m) => view(m.place, near));
    /** @type {Record<string, unknown>} */
    const meta = { query: q, count: data.length, total: ranked.length };
    const lang = str(query.get('lang')) || str(request.headers.get('accept-language'));
    if (lang) meta.lang = lang;
    return ok(data, { meta });
  });

  /** `GET /v1/places/nearby?code=|lat=&lng=&radiusKm=&limit=` */
  const nearby = handle('places.nearby', ({ query }) => {
    const code = str(query.get('code'));
    let from = pointOf(query);
    /** @type {Place|undefined} */
    let origin;
    if (code) {
      origin = placeByCode(code);
      if (!origin) throw notFound('place', code.toUpperCase());
      if (typeof origin.lat !== 'number' || typeof origin.lng !== 'number') {
        throw invalid('code', 'must name a place with coordinates');
      }
      from = { lat: origin.lat, lng: origin.lng };
    }
    if (!from) throw invalid('code', 'or lat and lng is required');
    let radiusKm = DEFAULT_RADIUS_KM;
    const rawRadius = query.get('radiusKm');
    if (rawRadius !== null && rawRadius !== '') {
      radiusKm = Number(rawRadius);
      if (!Number.isFinite(radiusKm) || radiusKm <= 0 || radiusKm > MAX_RADIUS_KM) {
        throw invalid('radiusKm', `must be a number between 0 and ${MAX_RADIUS_KM}`);
      }
    }
    const limit = limitOf(query, 'limit', DEFAULT_NEARBY_LIMIT);
    const point = from;
    const data = airportsByDistance(point)
      .filter((m) => m.km <= radiusKm && (!origin || m.place.code !== origin.code))
      .slice(0, limit)
      .map((m) => view(m.place, point));
    /** @type {Record<string, unknown>} */
    const meta = { origin: origin ? { code: origin.code, ...point } : point, radiusKm };
    return ok(data, { meta });
  });

  /** `GET /v1/places/popular?from=&market=&limit=` (market also from `X-Market`) */
  const popular = handle('places.popular', ({ request, query }) => {
    const limit = limitOf(query, 'limit', DEFAULT_POPULAR_LIMIT);
    const fromCode = str(query.get('from'));
    const from = fromCode ? placeByCode(fromCode) : undefined;
    if (fromCode && !from) throw notFound('place', fromCode.toUpperCase());
    const market = (str(query.get('market')) || str(request.headers.get('x-market')) || '')
      .slice(0, 2)
      .toUpperCase();
    const lists = collection(POPULAR);
    const known = market !== '' && Array.isArray(lists.get(market));
    const listed = known ? lists.get(market) : lists.get('default');
    const exclude = new Set(from ? [from.code, from.cityCode].filter(Boolean) : []);
    const data = (Array.isArray(listed) ? listed : [])
      .map((code) => placeByCode(code))
      .filter((p) => p && !exclude.has(p.code))
      .slice(0, limit)
      .map((p) => view(/** @type {Place} */ (p)));
    return ok(data, { meta: { market: known ? market : null } });
  });

  /** `GET /v1/places/geoip[?lat=&lng=]` (header `X-Mock-Geo: <IATA>|none`) */
  const geoip = handle(
    'places.detectLocation',
    ({ request, query }) => {
      const point = pointOf(query);
      if (point) {
        const nearest = airportsByDistance(point)[0];
        return ok(nearest ? view(nearest.place, point) : null, {
          meta: { via: 'coordinates' },
          cache: CACHE_NONE,
        });
      }
      const marker = str(request.headers.get('x-mock-geo'));
      const code = marker ? (marker.toLowerCase() === 'none' ? null : marker) : defaultGeo;
      const place = code ? placeByCode(code) : undefined;
      return ok(place ? view(place) : null, { meta: { via: 'ip' }, cache: CACHE_NONE });
    },
    null
  );

  /** `GET /v1/places?codes=A,B,C` (50 codes at most) */
  const many = handle('places.getMany', ({ query }) => {
    const codes = [...new Set(listOf(query, 'codes').map((c) => c.toUpperCase()))];
    if (codes.length === 0) throw invalid('codes', 'is required');
    if (codes.length > MAX_CODES) throw invalid('codes', `must list at most ${MAX_CODES} codes`);
    const malformed = codes.find((c) => !/^[A-Z]{3}$/.test(c));
    if (malformed) throw invalid('codes', 'must be three-letter IATA codes');
    const found = codes.map((c) => placeByCode(c)).filter(Boolean);
    const data = found.map((p) => view(/** @type {Place} */ (p)));
    const missing = codes.filter((c) => !placeByCode(c));
    return ok(data, { meta: { missing } });
  });

  /** `GET /v1/places/{code}` */
  const one = handle(
    'places.get',
    ({ params }) => {
      const code = String(params.code || '').toUpperCase();
      const place = placeByCode(code);
      if (!place) throw notFound('place', code);
      return ok(view(place));
    },
    null
  );

  /** `GET /v1/routes/popular?from=&limit=` */
  const routes = handle('places.popularRoutes', ({ query }) => {
    const limit = limitOf(query, 'limit', DEFAULT_POPULAR_LIMIT);
    const fromCode = str(query.get('from'));
    const from = fromCode ? placeByCode(fromCode) : undefined;
    if (fromCode && !from) throw notFound('place', fromCode.toUpperCase());
    const origins = new Set(from ? [from.code, from.cityCode].filter(Boolean) : []);
    const data = Array.from(collection(ROUTES).values())
      .filter((r) => isObject(r) && (origins.size === 0 || origins.has(r.origin)))
      .map((r) => ({
        origin: placeByCode(r.origin),
        destination: placeByCode(r.destination),
        price: r.price,
      }))
      .filter((r) => r.origin && r.destination)
      .slice(0, limit)
      .map((r) => ({
        origin: view(/** @type {Place} */ (r.origin)),
        destination: view(/** @type {Place} */ (r.destination)),
        price: copy(r.price),
      }));
    return ok(data);
  });

  /** `GET /v1/airlines` */
  const airlineList = handle('places.airlines.list', () =>
    ok(Array.from(collection(AIRLINES).values()).map(copy))
  );

  /** `GET /v1/airlines/{code}` */
  const airlineOne = handle(
    'places.airlines.get',
    ({ params }) => {
      const code = String(params.code || '').toUpperCase();
      const airline = collection(AIRLINES).get(code);
      if (!airline) throw notFound('airline', code);
      return ok(copy(airline));
    },
    null
  );

  /** `GET /v1/airlines/{code}/logo[?size=]` → SVG image (ignores the `empty` scenario) */
  const airlineLogo = async (
    /** @type {{ request: Request, params: Record<string, any> }} */ info
  ) => {
    if (delayMs > 0) await delay(delayMs);
    const code = String(info.params.code || '').toUpperCase();
    if (!collection(AIRLINES).has(code)) {
      return problem(info.request, 404, 'NOT_FOUND', `Unknown airline ${code}`);
    }
    const size = Number(new URL(info.request.url).searchParams.get('size')) || 64;
    return new HttpResponse(logoSvg(code, Math.min(Math.max(Math.round(size), 8), 1024)), {
      status: 200,
      headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': CACHE_DAY },
    });
  };

  /** `GET /v1/alliances` */
  const allianceList = handle('places.alliances', () =>
    ok(Array.from(collection(ALLIANCES).values()).map(copy))
  );

  /** `GET /v1/aircraft/{code}` */
  const aircraftOne = handle(
    'places.aircraft.get',
    ({ params }) => {
      const code = String(params.code || '').toUpperCase();
      const type = collection(AIRCRAFT).get(code);
      if (!type) throw notFound('aircraft', code);
      return ok(copy(type));
    },
    null
  );

  /** `GET /v1/countries` */
  const countryList = handle('places.countries', () =>
    ok(Array.from(collection(COUNTRIES).values()).map(copy))
  );

  /** `GET /v1/currencies` */
  const currencyList = handle('places.currencies', () =>
    ok(Array.from(collection(CURRENCIES).values()).map(copy))
  );

  /** `GET /v1/fx?base=` (base also from `X-Currency`; default the fixture's base) */
  const fx = handle(
    'places.exchangeRates',
    ({ request, query }) => {
      const base = (
        str(query.get('base')) ||
        str(request.headers.get('x-currency')) ||
        fxFixture.base
      ).toUpperCase();
      const table = collection(FX);
      const perBase = table.get(base);
      if (typeof perBase !== 'number' || !(perBase > 0)) {
        throw invalid('base', 'must be a supported currency code');
      }
      /** @type {Record<string, number>} */
      const rates = {};
      for (const [code, rate] of table.entries()) {
        if (typeof rate !== 'number' || !(rate > 0)) continue;
        rates[code] = code === base ? 1 : Number((rate / perBase).toPrecision(8));
      }
      return ok({ base, rates, asOf: iso(now()) }, { cache: CACHE_HOUR });
    },
    { base: fxFixture.base, rates: {}, asOf: fxFixture.asOf }
  );

  // ── routes (static paths before `/v1/places/:code`; one handler per distinct URL) ──

  /** @type {Array<[string, Function]>} */
  const table = [
    ['places.search', search],
    ['places.nearby', nearby],
    ['places.popular', popular],
    ['places.detectLocation', geoip],
    ['places.getMany', many],
    ['places.popularRoutes', routes],
    ['places.airlines.list', airlineList],
    [LOGO_KEY, airlineLogo],
    ['places.airlines.get', airlineOne],
    ['places.alliances', allianceList],
    ['places.aircraft.get', aircraftOne],
    ['places.countries', countryList],
    ['places.currencies', currencyList],
    ['places.exchangeRates', fx],
    ['places.get', one],
    ['places.resolveMetro', one],
  ];
  const registered = new Set();
  /** @type {import('msw').HttpHandler[]} */
  const handlers = [];
  for (const [key, resolver] of table) {
    const pattern = url(key);
    if (registered.has(pattern)) continue;
    registered.add(pattern);
    handlers.push(http.get(pattern, /** @type {any} */ (resolver)));
  }
  return handlers;
}

/** Handlers of a default reference‑data backend (private state, default options). */
export const handlers = createHandlers();
