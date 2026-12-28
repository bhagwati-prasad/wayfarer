/**
 * MSW handlers for the price‑alert backend behind `alerts` (docs/api/09-account.md §3,
 * docs/BACKEND-MAPPING.md §2.10; every route is backend‑defined, none is Amadeus‑shaped).
 * `createHandlers(options)` returns the handlers of one stateful, in‑memory backend for ONE
 * signed‑in customer: price alerts (list, read, create, patch — which is also pause / resume —,
 * delete, observed price history), e‑mail‑only guest alerts with their unsubscribe token, saved
 * searches and favourite routes / offers. Records live in the mock db (`options.db`, else a private
 * one): the collections `alerts`, `savedSearches` and `favorites`, plus `alerts.history` (alert id →
 * price points), `alerts.guest` (guest alerts), `alerts.meta` (seed flag, spent tokens); they are
 * seeded once per db from `fixtures/alerts/*.json` unless records are there already. A created
 * alert gets a deterministic current price (`options.quote`, default: derived from the city pair
 * and the travelers) as `lastPrice` / `lowestPrice` and as its first history point. A favourited
 * offer takes its route from the request, `options.offers` or the `offers.flightOffers` collection
 * the offers handlers own; once `offerTtlMs` passed it reads back as an expired route favourite
 * (the offer is gone, the route is kept). The unsubscribe token of an alert is `unsub_<alert id>`
 * (seeded guest alert: `unsub_demo`): it deletes a guest alert, pauses an alert of the customer and
 * may be replayed (once its alert is gone it still answers `204`; an alert resumed meanwhile is
 * paused again). URLs are `baseUrl` + the path of `createEndpoints().get(key)`; successes answer
 * `{ data, meta? }` envelopes with the shapes of `src/types.js` (or `204`), failures RFC 9457
 * `application/problem+json` documents `{ type, title, status, detail, code, requestId }`. Error
 * scenarios: `/v1/me/*` without an `Authorization` header answers `401 UNAUTHENTICATED` (unless
 * `requireAuth: false`); an unknown alert, saved search, favourite, offer or token answers `404
 * NOT_FOUND`; an invalid body answers `422 VALIDATION_FAILED` with `errors[]` (`source.pointer`
 * names the field — a missing slice, a malformed date, an unknown channel, a guest alert without
 * consent, …); an alert that watches what another one already watches, or one more alert / saved
 * search / favourite than `maxAlerts` / `maxSavedSearches` / `maxFavorites`, answers `409
 * CONFLICT`; `options.scenarios` (endpoint key or `'*'` → scenario) or the request header
 * `X-Mock-Scenario` select `server-error` (500), `unavailable` (503 + `Retry-After`),
 * `rate-limited` (429 + `Retry-After`), `empty` (an empty list; ignored by routes that answer one
 * record) or `price-drop` (reads of alerts first lower the price of every active alert by 5 % and
 * record the new point; ignored elsewhere). Dev / test only: no module‑level mutable state
 * (everything, the request id sequence included, lives in the db of one `createHandlers()` call),
 * never imported by `src/index.js`; it must not answer a route of another module, keep a record
 * outside the db, or compute a price other than in whole units and through `utils/money.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { compare, money, multiply } from '../../utils/money.js';
import { isEmail } from '../../utils/validation.js';
import { createMockDb, isMockDb } from '../db.js';
import alertsFixture from '../fixtures/alerts/alerts.json';
import savedSearchesFixture from '../fixtures/alerts/saved-searches.json';
import favoritesFixture from '../fixtures/alerts/favorites.json';
import priceHistoryFixture from '../fixtures/alerts/price-history.json';
import guestAlertsFixture from '../fixtures/alerts/guest-alerts.json';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').PriceAlert} PriceAlert */
/** @typedef {import('../../types.js').SavedSearch} SavedSearch */
/** @typedef {import('../../types.js').Issue} Issue */

/** @typedef {'server-error'|'unavailable'|'rate-limited'|'empty'|'price-drop'} AlertsMockScenario */

/**
 * Options of `createHandlers`.
 * @typedef {Object} AlertsMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default: the clock of `db`, else `Date.now`);
 *   stamps `createdAt` / `updatedAt`, dates price points and expires favourited offers.
 * @property {boolean} [requireAuth]  Answer `401` on `/v1/me/*` without an `Authorization` header
 *   (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db).
 * @property {PriceAlert[]} [alerts]  Alerts seeded instead of the fixture (`[]`: none).
 * @property {SavedSearch[]} [savedSearches]  Saved searches seeded instead of the fixture.
 * @property {Record<string, any>[]} [favorites]  Favourites seeded instead of the fixture.
 * @property {Record<string, { date: string, price: Money }[]>} [history]  Price points by alert id
 *   seeded instead of the fixture.
 * @property {Record<string, any>[]} [guestAlerts]  Guest alerts seeded instead of the fixture.
 * @property {(params: Record<string, any>) => Money} [quote]  Current price of what an alert
 *   watches (default: deterministic, from the city pair and the number of travelers, in INR).
 * @property {Record<string, { route: { origin: string, destination: string }, price?: Money, expiresAt?: string }>} [offers]
 *   Offers a favourite may name, next to the `offers.flightOffers` collection of the db.
 * @property {number} [offerTtlMs]  How long a favourited offer stays bookable when nothing says
 *   otherwise (default 30 min); afterwards the favourite reads as an expired route favourite.
 * @property {string[]} [verifiedEmails]  Addresses whose guest alerts need no verification
 *   (default `['verified@example.com']`); every other one answers `verifyRequired: true`.
 * @property {number} [maxAlerts]  Alerts one customer may keep (default `20`).
 * @property {number} [maxSavedSearches]  Saved searches one customer may keep (default `50`).
 * @property {number} [maxFavorites]  Favourites one customer may keep (default `100`).
 * @property {Record<string, AlertsMockScenario>} [scenarios]  Endpoint key (`'alerts.list'`) or
 *   `'*'` → scenario forced on that route.
 * @property {number} [retryAfterSec]  `Retry-After` of the `unavailable` / `rate-limited`
 *   scenarios (default `1`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const ALERTS = 'alerts';
const SAVED_SEARCHES = 'savedSearches';
const FAVORITES = 'favorites';
const HISTORY = 'alerts.history';
const GUEST_ALERTS = 'alerts.guest';
const META = 'alerts.meta';
/** Collection the offers handlers own: SDK offer id → raw Amadeus `FlightOffer` (read only here). */
const KNOWN_OFFERS = 'offers.flightOffers';

const DEFAULT_MAX_ALERTS = 20;
const DEFAULT_MAX_SAVED_SEARCHES = 50;
const DEFAULT_MAX_FAVORITES = 100;
const DEFAULT_OFFER_TTL_MS = 30 * 60 * 1000;
const DEFAULT_VERIFIED_EMAILS = Object.freeze(['verified@example.com']);
const DEFAULT_CHANNELS = Object.freeze(['email']);
const DEFAULT_FREQUENCY = 'instant';
const TOKEN_PREFIX = 'unsub_';
/** Factor applied to the price of an active alert by the `price-drop` scenario. */
const PRICE_DROP = '0.95';

const SCENARIOS = Object.freeze([
  'server-error',
  'unavailable',
  'rate-limited',
  'empty',
  'price-drop',
]);
const CHANNELS = Object.freeze(['email', 'push', 'sms']);
const FREQUENCIES = Object.freeze(['instant', 'daily', 'weekly']);
const CABINS = Object.freeze(['economy', 'premium_economy', 'business', 'first']);
const COUNT_KEYS = Object.freeze([
  'adults',
  'children',
  'infants',
  'infantsSeated',
  'youth',
  'seniors',
]);
/** Alert fields a client may patch. */
const PATCHABLE = Object.freeze(['params', 'targetPrice', 'channels', 'frequency', 'active']);
/** Endpoint keys of the routes that need no login (everything else is under `/v1/me`). */
const PUBLIC_KEYS = Object.freeze(['alerts.createGuest', 'alerts.unsubscribe']);
/** Endpoint keys whose reads apply the `price-drop` scenario. */
const PRICED_KEYS = Object.freeze(['alerts.list', 'alerts.get', 'alerts.history']);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const IATA_RE = /^[A-Za-z]{3}$/;
const AMOUNT_RE = /^\d+(\.\d+)?$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const MAX_NAME_LENGTH = 80;

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  INTERNAL_ERROR: 'Internal error',
  SERVER_UNAVAILABLE: 'Service unavailable',
  RATE_LIMITED: 'Too many requests',
});

/** Deep copy of JSON data (fixtures are shared module values and must never be mutated). */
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

/** @param {unknown} v @returns {v is string} a real calendar date written `YYYY-MM-DD` */
function isDate(v) {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.getUTCMonth() === Number(m[2]) - 1 && dt.getUTCDate() === Number(m[3]);
}

/** @param {unknown} v @returns {string} a place code upper‑cased (`''` when it is no string) */
function code(v) {
  return typeof v === 'string' ? v.trim().toUpperCase() : '';
}

/** @param {string} pointer @param {string} issueCode @param {string} detail @returns {Issue} */
function fieldError(pointer, issueCode, detail) {
  return { code: issueCode, detail, source: { pointer } };
}

/**
 * Issues of a city pair at `pointer` (`origin` / `destination`: two different IATA codes).
 * @param {Record<string, any>} value @param {string} pointer @param {Issue[]} errors
 */
function placeErrors(value, pointer, errors) {
  for (const end of ['origin', 'destination']) {
    if (!str(value[end])) {
      errors.push(fieldError(`${pointer}/${end}`, 'required', `${end} is required`));
    } else if (!IATA_RE.test(value[end].trim())) {
      errors.push(fieldError(`${pointer}/${end}`, 'iata', `${end} must be a 3-letter IATA code`));
    }
  }
  if (code(value.origin) !== '' && code(value.origin) === code(value.destination)) {
    errors.push(
      fieldError(`${pointer}/destination`, 'sameAirport', 'origin and destination must differ')
    );
  }
}

/**
 * Issues of what an alert watches (or of the params of a saved search).
 * @param {unknown} params
 * @param {{ searchOnly?: boolean }} [rule]  `searchOnly`: the route form is refused
 * @returns {Issue[]}
 */
function paramsErrors(params, rule = {}) {
  /** @type {Issue[]} */
  const errors = [];
  if (!isObject(params)) {
    errors.push(fieldError('/params', 'required', 'params is required'));
    return errors;
  }
  if (!Array.isArray(params.slices)) {
    if (rule.searchOnly || (params.origin === undefined && params.dateRange === undefined)) {
      errors.push(fieldError('/params/slices', 'required', 'params.slices is required'));
      return errors;
    }
    placeErrors(params, '/params', errors);
    const range = params.dateRange;
    if (!isObject(range)) {
      errors.push(fieldError('/params/dateRange', 'required', 'params.dateRange is required'));
      return errors;
    }
    for (const end of ['from', 'to']) {
      if (!isDate(range[end])) {
        errors.push(
          fieldError(`/params/dateRange/${end}`, 'date', `dateRange.${end} must be YYYY-MM-DD`)
        );
      }
    }
    if (isDate(range.from) && isDate(range.to) && range.to < range.from) {
      errors.push(
        fieldError('/params/dateRange/to', 'dateOrder', 'dateRange.to is before dateRange.from')
      );
    }
    return errors;
  }
  if (params.slices.length === 0) {
    errors.push(fieldError('/params/slices', 'required', 'At least one slice is required'));
  }
  params.slices.forEach((slice, i) => {
    const pointer = `/params/slices/${i}`;
    if (!isObject(slice)) {
      errors.push(fieldError(pointer, 'type', 'A slice must be an object'));
      return;
    }
    placeErrors(slice, pointer, errors);
    if (!isDate(slice.date)) {
      errors.push(fieldError(`${pointer}/date`, 'date', 'date must be YYYY-MM-DD'));
    }
  });
  if (params.passengers !== undefined) {
    const pax = isObject(params.passengers) ? params.passengers : {};
    let total = 0;
    for (const key of COUNT_KEYS) {
      if (pax[key] === undefined) continue;
      if (!Number.isInteger(pax[key]) || pax[key] < 0) {
        errors.push(
          fieldError(`/params/passengers/${key}`, 'min', `${key} must be a whole number >= 0`)
        );
      } else total += pax[key];
    }
    if (!isObject(params.passengers) || total < 1) {
      errors.push(fieldError('/params/passengers', 'min', 'At least one traveler is required'));
    }
  }
  if (params.cabin !== undefined && !CABINS.includes(params.cabin)) {
    errors.push(fieldError('/params/cabin', 'enum', `cabin must be one of ${CABINS.join(', ')}`));
  }
  return errors;
}

/**
 * Issues of a `Money` value at `pointer` (a positive decimal amount and a 3‑letter currency).
 * @param {unknown} value @param {string} pointer
 * @returns {Issue[]}
 */
function moneyErrors(value, pointer) {
  if (!isObject(value)) return [fieldError(pointer, 'type', 'Expected { amount, currency }')];
  /** @type {Issue[]} */
  const errors = [];
  const amount = typeof value.amount === 'number' ? String(value.amount) : value.amount;
  if (typeof amount !== 'string' || !AMOUNT_RE.test(amount) || !/[1-9]/.test(amount)) {
    errors.push(fieldError(`${pointer}/amount`, 'min', 'amount must be a positive decimal'));
  }
  if (typeof value.currency !== 'string' || !CURRENCY_RE.test(value.currency)) {
    errors.push(fieldError(`${pointer}/currency`, 'pattern', 'currency must be an ISO-4217 code'));
  }
  return errors;
}

/**
 * Issues of the settings of an alert (`targetPrice`, `channels`, `frequency`, `active`).
 * @param {Record<string, any>} body
 * @returns {Issue[]}
 */
function settingsErrors(body) {
  /** @type {Issue[]} */
  const errors = [];
  if (body.targetPrice !== undefined && body.targetPrice !== null) {
    errors.push(...moneyErrors(body.targetPrice, '/targetPrice'));
  }
  if (body.channels !== undefined) {
    if (!Array.isArray(body.channels) || body.channels.length === 0) {
      errors.push(fieldError('/channels', 'required', 'channels must list at least one channel'));
    } else {
      body.channels.forEach((channel, i) => {
        if (!CHANNELS.includes(channel)) {
          errors.push(
            fieldError(`/channels/${i}`, 'enum', `channel must be one of ${CHANNELS.join(', ')}`)
          );
        }
      });
    }
  }
  if (body.frequency !== undefined && !FREQUENCIES.includes(body.frequency)) {
    errors.push(
      fieldError('/frequency', 'enum', `frequency must be one of ${FREQUENCIES.join(', ')}`)
    );
  }
  if (body.active !== undefined && typeof body.active !== 'boolean') {
    errors.push(fieldError('/active', 'type', 'active must be a boolean'));
  }
  return errors;
}

/**
 * What identifies a watch: city pairs, dates, travelers and cabin (or the pair and the date range
 * of the route form). Two alerts with the same key watch the same thing.
 * @param {Record<string, any>} params
 * @returns {string}
 */
function watchKey(params) {
  if (!Array.isArray(params.slices)) {
    const range = isObject(params.dateRange) ? params.dateRange : {};
    return JSON.stringify([
      'route',
      code(params.origin),
      code(params.destination),
      range.from,
      range.to,
    ]);
  }
  const pax = isObject(params.passengers) ? params.passengers : {};
  return JSON.stringify([
    'search',
    params.slices.map((s) => (isObject(s) ? [code(s.origin), code(s.destination), s.date] : null)),
    COUNT_KEYS.map((key) => (key === 'adults' ? (pax[key] ?? 1) : pax[key] || 0)),
    params.cabin || 'economy',
  ]);
}

/** @param {Record<string, any>} params @returns {number} seats the watched search prices */
function seatsOf(params) {
  const pax = isObject(params.passengers) ? params.passengers : {};
  const seats =
    (pax.adults ?? 1) +
    (pax.children || 0) +
    (pax.infantsSeated || 0) +
    (pax.youth || 0) +
    (pax.seniors || 0);
  return Math.max(1, seats);
}

/**
 * Deterministic current price of a watch: a fare per seat and direction derived from the letters of
 * the city pair, times seats and directions, in the currency the search asks for (default INR).
 * @param {Record<string, any>} params
 * @returns {Money}
 */
function defaultQuote(params) {
  const legs = Array.isArray(params.slices) ? params.slices : [params];
  let total = 0;
  for (const leg of legs) {
    if (!isObject(leg)) continue;
    const pair = `${code(leg.origin)}${code(leg.destination)}`;
    let sum = 0;
    for (const letter of pair) sum += letter.charCodeAt(0);
    total += 3200 + (sum % 40) * 150;
  }
  const currency = CURRENCY_RE.test(String(params.currency)) ? params.currency : 'INR';
  return money(String(total * seatsOf(params)), currency);
}

/**
 * Create the MSW handlers of one stateful, in‑memory alerts backend. Effects: seeds the `alerts`,
 * `savedSearches`, `favorites`, `alerts.history` and `alerts.guest` collections of the db once;
 * then in‑memory state of that db only (and a timer when `delayMs` is set).
 * @param {AlertsMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const sharedDb = isMockDb(o.db) ? o.db : null;
  const now =
    typeof o.now === 'function' ? o.now : sharedDb ? () => sharedDb.now() : () => Date.now();
  const db = sharedDb || createMockDb({ now });
  const requireAuth = o.requireAuth !== false;
  const positive = (/** @type {unknown} */ v, /** @type {number} */ fallback) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  const maxAlerts = positive(o.maxAlerts, DEFAULT_MAX_ALERTS);
  const maxSavedSearches = positive(o.maxSavedSearches, DEFAULT_MAX_SAVED_SEARCHES);
  const maxFavorites = positive(o.maxFavorites, DEFAULT_MAX_FAVORITES);
  const offerTtlMs = positive(o.offerTtlMs, DEFAULT_OFFER_TTL_MS);
  const retryAfterSec = positive(o.retryAfterSec, 1);
  const quote = typeof o.quote === 'function' ? o.quote : defaultQuote;
  const offerSeeds = isObject(o.offers) ? o.offers : {};
  const verifiedEmails = (
    Array.isArray(o.verifiedEmails) ? o.verifiedEmails : DEFAULT_VERIFIED_EMAILS
  ).map((e) => String(e).toLowerCase());
  const scenarios = isObject(o.scenarios) ? { ...o.scenarios } : {};

  // ── state: everything in the shared db ──

  /**
   * Fill a collection from seed rows, only while it is empty (records another file or a test put
   * there are never replaced).
   * @param {string} name @param {unknown} rows @param {string} prefix
   */
  function seedRows(name, rows, prefix) {
    const collection = db.collection(name);
    if (collection.size > 0) return;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!isObject(row)) continue;
      const record = copy(row);
      record.id = str(record.id) || newId(collection, prefix);
      if (!str(record.createdAt)) record.createdAt = iso(now());
      collection.set(record.id, record);
    }
  }

  /** Seed every collection once per db (again after `db.reset()`). */
  function seed() {
    const meta = db.collection(META);
    if (meta.get('seeded')) return;
    meta.set('seeded', true);
    seedRows(ALERTS, Array.isArray(o.alerts) ? o.alerts : alertsFixture, 'alr');
    seedRows(
      SAVED_SEARCHES,
      Array.isArray(o.savedSearches) ? o.savedSearches : savedSearchesFixture,
      'ssr'
    );
    seedRows(FAVORITES, Array.isArray(o.favorites) ? o.favorites : favoritesFixture, 'fav');
    seedRows(
      GUEST_ALERTS,
      Array.isArray(o.guestAlerts) ? o.guestAlerts : guestAlertsFixture,
      'galr'
    );
    const history = db.collection(HISTORY);
    if (history.size === 0) {
      const points = isObject(o.history) ? o.history : priceHistoryFixture;
      for (const [id, rows] of Object.entries(points)) {
        if (Array.isArray(rows)) history.set(id, copy(rows));
      }
    }
  }

  /** @param {string} name @returns {Map<string, any>} a seeded collection */
  function bag(name) {
    seed();
    return db.collection(name);
  }

  /** @param {Map<string, any>} collection @param {string} prefix @returns {string} an unused id */
  function newId(collection, prefix) {
    let id = db.nextId(prefix);
    while (collection.has(id)) id = db.nextId(prefix);
    return id;
  }

  /** @returns {string} today on the backend clock, `YYYY-MM-DD` */
  function today() {
    return new Date(now()).toISOString().slice(0, 10);
  }

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} problemCode  canonical SDK code (`NOT_FOUND`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   * @param {Record<string, string>} [headers]
   */
  function problem(request, status, problemCode, detail, extensions = {}, headers = {}) {
    const requestId = request.headers.get('x-request-id') || db.nextId('req_mock');
    return HttpResponse.json(
      {
        type: `${DEFAULT_BASE_URL}/problems/${problemCode.toLowerCase().replace(/_/g, '-')}`,
        title: TITLES[problemCode] || problemCode,
        status,
        detail,
        code: problemCode,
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
   * @param {unknown} data @param {number} [status] @param {Record<string, unknown>} [meta]
   */
  function ok(data, status = 200, meta) {
    return HttpResponse.json(meta ? { data, meta } : { data }, { status });
  }

  /** `204 No Content`. */
  function noContent() {
    return new HttpResponse(null, { status: 204 });
  }

  /** Marker thrown by the helpers below to answer with a problem document. */
  class Reply {
    /** @param {number} status @param {string} problemCode @param {string} detail @param {Record<string, unknown>} [extensions] */
    constructor(status, problemCode, detail, extensions) {
      this.status = status;
      this.code = problemCode;
      this.detail = detail;
      this.extensions = extensions;
    }
  }

  /** @param {Issue[]} errors @returns {Reply} a 422 listing every invalid field */
  function invalid(errors) {
    return new Reply(422, 'VALIDATION_FAILED', errors[0].detail || 'The request is invalid', {
      errors,
    });
  }

  /**
   * The scenario forced on a request: the `X-Mock-Scenario` header, else `options.scenarios[key]`,
   * else `options.scenarios['*']`.
   * @param {Request} request
   * @param {string} key
   * @returns {AlertsMockScenario|undefined}
   */
  function scenarioOf(request, key) {
    const wanted = str(request.headers.get('x-mock-scenario')) || scenarios[key] || scenarios['*'];
    return SCENARIOS.includes(wanted) ? /** @type {AlertsMockScenario} */ (wanted) : undefined;
  }

  /**
   * Wrap a resolver: optional latency, forced scenario, `Reply` → problem document.
   * @param {string} key  endpoint key of the route
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   * @param {boolean} [list]  the route answers a list (so the `empty` scenario applies)
   */
  function handle(key, resolver, list = false) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const { request } = info;
      const retry = { 'Retry-After': String(retryAfterSec) };
      const scenario = scenarioOf(request, key);
      if (scenario === 'server-error') {
        return problem(request, 500, 'INTERNAL_ERROR', 'The alerts service failed');
      }
      if (scenario === 'unavailable') {
        return problem(
          request,
          503,
          'SERVER_UNAVAILABLE',
          'The alerts service is down for maintenance',
          {},
          retry
        );
      }
      if (scenario === 'rate-limited') {
        return problem(
          request,
          429,
          'RATE_LIMITED',
          'Too many alerts requests',
          { retryAfter: retryAfterSec },
          retry
        );
      }
      try {
        if (!PUBLIC_KEYS.includes(key)) requireUser(request);
        if (scenario === 'empty' && list) return ok([]);
        if (scenario === 'price-drop' && PRICED_KEYS.includes(key)) dropPrices();
        return await resolver({ request, params: info.params });
      } catch (e) {
        if (e instanceof Reply) return problem(request, e.status, e.code, e.detail, e.extensions);
        throw e;
      }
    };
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints.get(key, { id: '__id__' }).replace('__id__', ':id');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /** @param {Request} request @returns {Promise<Record<string, any>>} @throws {Reply} 422 when not an object */
  async function objectBody(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      body = undefined;
    }
    if (!isObject(body)) {
      throw invalid([fieldError('', 'type', 'The request body must be a JSON object')]);
    }
    return body;
  }

  /** @param {Request} request @throws {Reply} 401 without credentials */
  function requireUser(request) {
    if (requireAuth && !request.headers.get('authorization')) {
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in to manage price alerts', {
        reason: 'unauthenticated',
      });
    }
  }

  // ── price alerts ──

  /** @param {unknown} id @returns {Record<string, any>} @throws {Reply} 404 */
  function alertOf(id) {
    const hit = bag(ALERTS).get(String(id));
    if (!hit) throw new Reply(404, 'NOT_FOUND', `Price alert ${String(id)} was not found`);
    return hit;
  }

  /** @param {Record<string, any>} params @param {string} [exceptId] @throws {Reply} 409 when another alert watches the same */
  function rejectDuplicate(params, exceptId) {
    const key = watchKey(params);
    for (const alert of bag(ALERTS).values()) {
      if (alert.id !== exceptId && isObject(alert.params) && watchKey(alert.params) === key) {
        throw new Reply(409, 'CONFLICT', 'A price alert already watches this search', {
          alertId: alert.id,
        });
      }
    }
  }

  /**
   * The current price of a watch (`options.quote`), `undefined` when the quote is unusable.
   * @param {Record<string, any>} params
   * @returns {Money|undefined}
   */
  function priceOf(params) {
    try {
      const quoted = quote(copy(params));
      return isObject(quoted) ? money(quoted.amount, quoted.currency) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Record a price point of an alert (the point of the same day is replaced).
   * @param {string} id @param {Money} price
   */
  function recordPrice(id, price) {
    const history = bag(HISTORY);
    const points = Array.isArray(history.get(id)) ? history.get(id) : [];
    const date = today();
    const rest = points.filter((/** @type {{ date: string }} */ p) => p.date !== date);
    rest.push({ date, price: copy(price) });
    history.set(id, rest);
  }

  /** The `price-drop` scenario: every active alert gets 5 % cheaper, and the point is recorded. */
  function dropPrices() {
    for (const alert of bag(ALERTS).values()) {
      if (alert.active === false || !isObject(alert.lastPrice)) continue;
      try {
        const price = multiply(alert.lastPrice, PRICE_DROP);
        const lowest =
          isObject(alert.lowestPrice) && compare(alert.lowestPrice, price) <= 0
            ? alert.lowestPrice
            : copy(price);
        alert.lastPrice = price;
        alert.lowestPrice = lowest;
        alert.updatedAt = iso(now());
        recordPrice(alert.id, price);
      } catch {
        // a seeded price the money helpers refuse (or two currencies) stays as it is
      }
    }
  }

  // ── favourites ──

  /**
   * What the backend knows about an offer: `options.offers`, else the raw `FlightOffer` the offers
   * handlers registered in the shared db.
   * @param {string} offerId
   * @returns {{ route?: { origin: string, destination: string }, price?: Money, expiresAt?: string }|undefined}
   */
  function knownOffer(offerId) {
    const seeded = Object.prototype.hasOwnProperty.call(offerSeeds, offerId)
      ? offerSeeds[offerId]
      : undefined;
    if (isObject(seeded)) return copy(seeded);
    const raw = db.has(KNOWN_OFFERS) ? db.collection(KNOWN_OFFERS).get(offerId) : undefined;
    if (!isObject(raw)) return undefined;
    const segments =
      Array.isArray(raw.itineraries) && isObject(raw.itineraries[0])
        ? raw.itineraries[0].segments
        : undefined;
    /** @type {{ route?: { origin: string, destination: string }, price?: Money }} */
    const out = {};
    if (Array.isArray(segments) && segments.length > 0) {
      const origin = code(segments[0]?.departure?.iataCode);
      const destination = code(segments[segments.length - 1]?.arrival?.iataCode);
      if (origin && destination) out.route = { origin, destination };
    }
    if (isObject(raw.price) && raw.price.grandTotal !== undefined && str(raw.price.currency)) {
      try {
        out.price = money(String(raw.price.grandTotal), raw.price.currency);
      } catch {
        // a price the money helpers refuse is left out
      }
    }
    return out;
  }

  /**
   * A favourite as a client reads it: an offer favourite whose offer expired is a route favourite
   * flagged `expired` (the offer id is gone, the route is kept).
   * @param {Record<string, any>} record
   * @returns {Record<string, any>}
   */
  function presentFavorite(record) {
    const out = copy(record);
    const expiry = str(out.expiresAt) ? Date.parse(out.expiresAt) : NaN;
    if (out.type === 'offer' && Number.isFinite(expiry) && expiry <= now()) {
      delete out.offerId;
      delete out.expiresAt;
      out.type = 'route';
      out.expired = true;
    }
    return out;
  }

  // ── routes ──

  /** @type {import('msw').HttpHandler[]} */
  const routes = [];
  const registered = new Set();
  const table = endpoints.all();

  /**
   * Register the route of an endpoint key once (keys that share a method + path, such as
   * `alerts.update` / `alerts.pause` / `alerts.resume`, share one handler).
   * @param {string} key
   * @param {Parameters<typeof handle>[1]} resolver
   * @param {boolean} [list]
   */
  function route(key, resolver, list = false) {
    const method = table[key].method.toLowerCase();
    const pattern = url(key);
    const id = `${method} ${pattern}`;
    if (registered.has(id)) return;
    registered.add(id);
    routes.push(http[method](pattern, handle(key, resolver, list)));
  }

  // Guest routes first: no `:id` pattern of a host with custom paths can ever shadow them.
  route('alerts.createGuest', async ({ request }) => {
    const body = await objectBody(request);
    /** @type {Issue[]} */
    const errors = [];
    const email = str(body.email);
    if (!email) errors.push(fieldError('/email', 'required', 'email is required'));
    else if (!isEmail(email)) errors.push(fieldError('/email', 'email', 'email is not valid'));
    errors.push(...paramsErrors(body.params));
    if (body.targetPrice !== undefined && body.targetPrice !== null) {
      errors.push(...moneyErrors(body.targetPrice, '/targetPrice'));
    }
    if (body.consent !== true) {
      errors.push(fieldError('/consent', 'consent', 'Consent to alert e-mails is required'));
    }
    if (errors.length > 0) throw invalid(errors);
    const guests = bag(GUEST_ALERTS);
    const id = newId(guests, 'galr');
    const verified = verifiedEmails.includes(String(email).toLowerCase());
    /** @type {Record<string, any>} */
    const record = {
      id,
      email,
      params: copy(body.params),
      verified,
      token: `${TOKEN_PREFIX}${id}`,
      createdAt: iso(now()),
    };
    if (isObject(body.targetPrice)) {
      record.targetPrice = money(String(body.targetPrice.amount), body.targetPrice.currency);
    }
    guests.set(id, record);
    return ok({ id, verifyRequired: !verified }, 201);
  });

  route('alerts.unsubscribe', async ({ request }) => {
    const body = await objectBody(request);
    const token = str(body.token);
    if (!token) throw invalid([fieldError('/token', 'required', 'token is required')]);
    const meta = bag(META);
    /** @type {string[]} */
    const spent = Array.isArray(meta.get('spentTokens')) ? meta.get('spentTokens') : [];
    const guests = bag(GUEST_ALERTS);
    const guest = [...guests.values()].find((g) => g.token === token);
    const own = token.startsWith(TOKEN_PREFIX)
      ? bag(ALERTS).get(token.slice(TOKEN_PREFIX.length))
      : undefined;
    if (guest) guests.delete(guest.id);
    else if (own) {
      // The link keeps working: followed again after the alert was resumed, it pauses it again.
      if (own.active !== false) {
        own.active = false;
        own.updatedAt = iso(now());
      }
    } else if (!spent.includes(token)) {
      throw new Reply(404, 'NOT_FOUND', 'This unsubscribe link is not valid');
    }
    // A token whose alert is gone by now (the guest alert it deleted) still answers 204.
    if (!spent.includes(token)) meta.set('spentTokens', [...spent, token]);
    return noContent();
  });

  route('alerts.list', () => ok(copy([...bag(ALERTS).values()])), true);

  route('alerts.create', async ({ request }) => {
    const body = await objectBody(request);
    const errors = [...paramsErrors(body.params), ...settingsErrors(body)];
    if (errors.length > 0) throw invalid(errors);
    const alerts = bag(ALERTS);
    if (alerts.size >= maxAlerts) {
      throw new Reply(409, 'CONFLICT', `No more than ${maxAlerts} price alerts can be kept`, {
        limit: maxAlerts,
      });
    }
    rejectDuplicate(body.params);
    const id = newId(alerts, 'alr');
    const at = iso(now());
    /** @type {Record<string, any>} */
    const alert = { id, params: copy(body.params) };
    if (isObject(body.targetPrice)) {
      alert.targetPrice = money(String(body.targetPrice.amount), body.targetPrice.currency);
    }
    const price = priceOf(alert.params);
    if (price) {
      alert.lastPrice = price;
      alert.lowestPrice = copy(price);
    }
    alert.channels = Array.isArray(body.channels)
      ? [...new Set(body.channels)]
      : [...DEFAULT_CHANNELS];
    alert.frequency = body.frequency || DEFAULT_FREQUENCY;
    alert.active = body.active !== false;
    alert.createdAt = at;
    alert.updatedAt = at;
    alerts.set(id, alert);
    if (price) recordPrice(id, price);
    return ok(copy(alert), 201);
  });

  route('alerts.history', ({ params }) => {
    const alert = alertOf(params.id);
    const points = bag(HISTORY).get(alert.id);
    return ok(copy(Array.isArray(points) ? points : []));
  });

  route('alerts.get', ({ params }) => ok(copy(alertOf(params.id))));

  /**
   * The resolver of a patch. By default one PATCH route serves `alerts.update`, `alerts.pause` and
   * `alerts.resume`; when a host gives pause / resume a route of their own, `forced` is what that
   * route changes whatever the body says.
   * @param {Record<string, unknown>} [forced]
   * @returns {Parameters<typeof handle>[1]}
   */
  function patchAlert(forced) {
    return async ({ request, params }) => {
      const alert = alertOf(params.id);
      const body = forced ? { ...forced } : await objectBody(request);
      const errors = settingsErrors(body);
      if (body.params !== undefined) errors.unshift(...paramsErrors(body.params));
      if (!PATCHABLE.some((key) => body[key] !== undefined)) {
        errors.push(fieldError('', 'required', 'The patch changes nothing'));
      }
      if (errors.length > 0) throw invalid(errors);
      if (body.params !== undefined) {
        rejectDuplicate(body.params, alert.id);
        alert.params = copy(body.params);
        const price = priceOf(alert.params);
        if (price) {
          // Another search is watched now: its price history starts over.
          alert.lastPrice = price;
          alert.lowestPrice = copy(price);
          bag(HISTORY).delete(alert.id);
          recordPrice(alert.id, price);
        }
      }
      if (body.targetPrice === null) delete alert.targetPrice;
      else if (isObject(body.targetPrice)) {
        alert.targetPrice = money(String(body.targetPrice.amount), body.targetPrice.currency);
      }
      if (Array.isArray(body.channels)) alert.channels = [...new Set(body.channels)];
      if (body.frequency !== undefined) alert.frequency = body.frequency;
      if (typeof body.active === 'boolean') alert.active = body.active;
      alert.updatedAt = iso(now());
      return ok(copy(alert));
    };
  }

  route('alerts.update', patchAlert());
  route('alerts.pause', patchAlert({ active: false }));
  route('alerts.resume', patchAlert({ active: true }));

  route('alerts.remove', ({ params }) => {
    const alert = alertOf(params.id);
    bag(ALERTS).delete(alert.id);
    bag(HISTORY).delete(alert.id);
    return noContent();
  });

  route('alerts.savedSearches.list', () => ok(copy([...bag(SAVED_SEARCHES).values()])), true);

  route('alerts.savedSearches.save', async ({ request }) => {
    const body = await objectBody(request);
    const errors = paramsErrors(body.params, { searchOnly: true });
    if (body.name !== undefined && body.name !== null) {
      if (typeof body.name !== 'string') {
        errors.push(fieldError('/name', 'type', 'name must be a string'));
      } else if (body.name.trim().length > MAX_NAME_LENGTH) {
        errors.push(
          fieldError('/name', 'maxLength', `name must be at most ${MAX_NAME_LENGTH} characters`)
        );
      }
    }
    if (errors.length > 0) throw invalid(errors);
    const saved = bag(SAVED_SEARCHES);
    if (saved.size >= maxSavedSearches) {
      throw new Reply(409, 'CONFLICT', `No more than ${maxSavedSearches} searches can be saved`, {
        limit: maxSavedSearches,
      });
    }
    const id = newId(saved, 'ssr');
    /** @type {Record<string, any>} */
    const record = { id };
    if (str(body.name)) record.name = str(body.name);
    record.params = copy(body.params);
    record.createdAt = iso(now());
    saved.set(id, record);
    return ok(copy(record), 201);
  });

  route('alerts.savedSearches.remove', ({ params }) => {
    const saved = bag(SAVED_SEARCHES);
    const id = String(params.id);
    if (!saved.has(id)) throw new Reply(404, 'NOT_FOUND', `Saved search ${id} was not found`);
    saved.delete(id);
    return noContent();
  });

  route('alerts.favorites.list', () => ok([...bag(FAVORITES).values()].map(presentFavorite)), true);

  route('alerts.favorites.add', async ({ request }) => {
    const body = await objectBody(request);
    const offerId = str(body.offerId);
    /** @type {Issue[]} */
    const errors = [];
    if (body.route !== undefined && body.route !== null) {
      if (!isObject(body.route)) {
        errors.push(fieldError('/route', 'type', 'route must be { origin, destination }'));
      } else placeErrors(body.route, '/route', errors);
    } else if (!offerId) {
      errors.push(fieldError('', 'required', 'Either offerId or route is required'));
    }
    if (errors.length > 0) throw invalid(errors);
    const favorites = bag(FAVORITES);
    const live = [...favorites.values()].filter((f) => presentFavorite(f).expired !== true);
    // The same offer again answers the favourite that exists, even when the offer is gone by now.
    const sameOffer = offerId ? live.find((f) => f.offerId === offerId) : undefined;
    if (sameOffer) return ok(presentFavorite(sameOffer));
    const offer = offerId ? knownOffer(offerId) : undefined;
    const pair = isObject(body.route)
      ? { origin: code(body.route.origin), destination: code(body.route.destination) }
      : offer?.route;
    if (!pair) {
      throw new Reply(404, 'NOT_FOUND', `Offer ${offerId} is not known; it may have expired`);
    }
    const sameRoute = offerId
      ? undefined
      : live.find(
          (f) =>
            f.type === 'route' &&
            isObject(f.route) &&
            f.route.origin === pair.origin &&
            f.route.destination === pair.destination
        );
    if (sameRoute) return ok(presentFavorite(sameRoute));
    if (favorites.size >= maxFavorites) {
      throw new Reply(409, 'CONFLICT', `No more than ${maxFavorites} favourites can be kept`, {
        limit: maxFavorites,
      });
    }
    const id = newId(favorites, 'fav');
    /** @type {Record<string, any>} */
    const record = { id, type: offerId ? 'offer' : 'route' };
    if (offerId) record.offerId = offerId;
    record.route = pair;
    if (offerId) {
      if (offer?.price) record.price = offer.price;
      record.expiresAt = str(offer?.expiresAt) || iso(now() + offerTtlMs);
    }
    record.createdAt = iso(now());
    favorites.set(id, record);
    return ok(presentFavorite(record), 201);
  });

  route('alerts.favorites.remove', ({ params }) => {
    const favorites = bag(FAVORITES);
    const id = String(params.id);
    if (!favorites.has(id)) throw new Reply(404, 'NOT_FOUND', `Favourite ${id} was not found`);
    favorites.delete(id);
    return noContent();
  });

  // Seed now, so that a file sharing the db sees the records before the first request.
  seed();
  return routes;
}

/** Handlers of one default alerts backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
