/**
 * MSW handlers for the CMS backend behind `content` (docs/api/04-reference-data.md §2,
 * docs/BACKEND-MAPPING.md §2.10; every route is backend‑defined, none is Amadeus‑shaped).
 * `createHandlers(options)` returns the handlers of one in‑memory backend: banners per slot, fare
 * deals (dates computed from the clock, so they are always ahead), bank / coupon offers, FAQ with a
 * word search, versioned policies, static pages, destination guides, travel requirements derived
 * from per‑country rules (domestic trip, citizen of the destination, visa by nationality, transit
 * countries, health and document rules, a note when the stay exceeds the visa), airline policies,
 * airport information and service announcements. The records are the state: they live in the
 * `content.banners`, `content.deals`, `content.offers`, `content.faq`, `content.policies`,
 * `content.pages`, `content.destinations`, `content.travelRules`, `content.airlinePolicies`,
 * `content.airports` and `content.announcements` collections of the mock db (`options.db`, else a
 * private one), seeded from the fixtures without overwriting what is there and read on every
 * request — so a test can add, change or remove a record at run time, and the travel requirements
 * resolve an airport they do not know through the `places.catalog` collection when the places
 * handlers share the db. Records carrying `i18n` are answered in the language of the `locale` query
 * parameter, else of `Accept-Language` (`en` and `hi` here; English otherwise), named in
 * `Content-Language`; records carrying `markets` are answered only to those markets (`market`
 * query parameter, else `X-Market`); `startsAt` / `endsAt` and `validFrom` / `validUntil` windows
 * are checked against the clock. Prices are in the currency of the record (`X-Currency` is not
 * applied). URLs are `baseUrl` + the path of `createEndpoints().get(key)`; successes answer
 * `{ data }` envelopes with a `Cache-Control` header per route (travel requirements `no-store`,
 * announcements `no-cache`), failures RFC 9457 `application/problem+json` documents
 * `{ type, title, status, detail, code, requestId }`.
 *
 * Error scenarios: an unknown policy / page / destination / airline / airport (or a destination
 * airport without a known country) answers `404 NOT_FOUND`; a missing or malformed parameter (no
 * `slot`, a bad `limit`, an unknown `page`, a return before the departure, …) answers
 * `422 VALIDATION_FAILED` with `fieldErrors`; `options.scenarios` (endpoint key or `'*'` →
 * scenario) or the request header `X-Mock-Scenario` select `server-error` (500), `unavailable`
 * (503 + `Retry-After`), `rate-limited` (429 + `Retry-After`) or `empty` (an empty list, `null` for
 * a single record); `options.cacheControl` (endpoint key or `'*'` → header value, `null` = no
 * header) replaces the `Cache-Control` of a route. Dev / test only: no module‑level mutable state
 * (everything lives in the db of one `createHandlers()` call), never imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { createMockDb, isMockDb } from '../db.js';
import bannersFixture from '../fixtures/content/banners.json';
import dealsFixture from '../fixtures/content/deals.json';
import offersFixture from '../fixtures/content/offers.json';
import faqFixture from '../fixtures/content/faq.json';
import policiesFixture from '../fixtures/content/policies.json';
import pagesFixture from '../fixtures/content/pages.json';
import destinationsFixture from '../fixtures/content/destinations.json';
import travelFixture from '../fixtures/content/travel-requirements.json';
import airlinePoliciesFixture from '../fixtures/content/airline-policies.json';
import airportsFixture from '../fixtures/content/airports.json';
import announcementsFixture from '../fixtures/content/announcements.json';

/** @typedef {'server-error'|'unavailable'|'rate-limited'|'empty'} ContentMockScenario */

/**
 * Options of `createHandlers`.
 * @typedef {Object} ContentMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`): decides which banners,
 *   offers and announcements are live and dates the deals.
 * @property {boolean} [requireAuth]  Accepted for uniformity with the other handlers files; every
 *   route here is public content, so it changes nothing.
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db).
 * @property {Record<string, ContentMockScenario>} [scenarios]  Endpoint key (`'content.faq'`) or
 *   `'*'` → scenario forced on that route.
 * @property {Record<string, string|null>} [cacheControl]  Endpoint key or `'*'` → `Cache-Control`
 *   value answered instead of the default of the route; `null` sends no such header.
 * @property {number} [retryAfterSec]  `Retry-After` of the `unavailable` / `rate-limited`
 *   scenarios (default `1`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LIMIT = 50;
const DEFAULT_DEALS_LIMIT = 10;
const MAX_QUERY_LENGTH = 200;
const MAX_TRANSIT = 10;
const LANGUAGES = Object.freeze(['en', 'hi']);
const OFFER_PAGES = Object.freeze(['home', 'results', 'checkout']);
const SEVERITY_ORDER = Object.freeze({ critical: 0, warning: 1, info: 2 });
const SCENARIOS = Object.freeze(['server-error', 'unavailable', 'rate-limited', 'empty']);
const IATA_RE = /^[A-Za-z]{3}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const MARKET_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** `Cache-Control` of each route. */
const CACHE_CONTROL = Object.freeze({
  'content.banners': 'public, max-age=300',
  'content.deals': 'public, max-age=600',
  'content.offers': 'public, max-age=300',
  'content.faq': 'public, max-age=3600',
  'content.policy': 'public, max-age=86400',
  'content.page': 'public, max-age=3600',
  'content.destination': 'public, max-age=86400',
  'content.travelRequirements': 'private, no-store',
  'content.airlinePolicies': 'public, max-age=86400',
  'content.airportInfo': 'public, max-age=86400',
  'content.announcements': 'no-cache',
});

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  VALIDATION_FAILED: 'Validation failed',
  RATE_LIMITED: 'Too many requests',
  INTERNAL_ERROR: 'Internal server error',
  SERVER_UNAVAILABLE: 'Service unavailable',
});

const VISA_LABELS = Object.freeze({
  not_required: 'No visa is required',
  visa_on_arrival: 'A visa is issued on arrival',
  e_visa: 'An electronic visa is required',
  visa_required: 'A visa must be obtained before departure',
  unknown: 'Visa rules are not on file',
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

/** @param {number} ms @returns {string} `YYYY-MM-DD` (UTC) */
function dateKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** @param {unknown} value @returns {boolean} a real calendar date written `YYYY-MM-DD` */
function isDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && dateKey(ms) === value;
}

/** Lower‑cased, accent‑free, single‑spaced text for matching. @param {unknown} s @returns {string} */
function fold(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The wire view of a record in one language: a copy with the `i18n[lang]` members merged over it
 * (one level deep for objects such as `cta` and `seo`), without `i18n` and `markets`.
 * @param {Record<string, any>} record
 * @param {string} lang
 * @returns {Record<string, any>}
 */
function localise(record, lang) {
  const out = copy(record);
  const translation = isObject(out.i18n) ? out.i18n[lang] : undefined;
  delete out.i18n;
  delete out.markets;
  if (isObject(translation)) {
    for (const [key, value] of Object.entries(translation)) {
      out[key] = isObject(value) && isObject(out[key]) ? { ...out[key], ...value } : value;
    }
  }
  return out;
}

/**
 * Create the MSW handlers of one in‑memory CMS backend. Effects: seeds the `content.*` collections
 * of the db (once per record); nothing else until a request is handled (a timer when `delayMs` is
 * set).
 * @param {ContentMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const paths = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined).all();
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const db = isMockDb(o.db) ? o.db : createMockDb({ now });
  const scenarios = isObject(o.scenarios) ? { ...o.scenarios } : {};
  const cacheControl = isObject(o.cacheControl) ? { ...o.cacheControl } : {};
  const retryAfterSec =
    typeof o.retryAfterSec === 'number' && o.retryAfterSec >= 0 ? o.retryAfterSec : 1;
  let requestSeq = 0;

  // ── state: the CMS records, in the shared db ──

  /**
   * Seed a collection from `records` (keyed by `field`) without replacing what another handlers
   * file or a test already put there.
   * @param {string} name
   * @param {Array<Record<string, any>>} records
   * @param {string} field
   * @param {(id: string) => string} [keyOf]
   */
  function seed(name, records, field, keyOf = (id) => id) {
    const collection = db.collection(name);
    for (const record of records) {
      const id = isObject(record) ? str(record[field]) : undefined;
      if (id && !collection.has(keyOf(id))) collection.set(keyOf(id), copy(record));
    }
    return collection;
  }

  const upper = (/** @type {string} */ s) => s.toUpperCase();
  const banners = seed('content.banners', bannersFixture, 'id');
  const deals = seed('content.deals', dealsFixture, 'id');
  const promoOffers = seed('content.offers', offersFixture, 'id');
  const faqEntries = seed('content.faq', faqFixture, 'id');
  const policies = seed('content.policies', policiesFixture, 'key');
  const pages = seed('content.pages', pagesFixture, 'slug');
  const destinations = seed('content.destinations', destinationsFixture, 'code', upper);
  const airlinePolicies = seed('content.airlinePolicies', airlinePoliciesFixture, 'code', upper);
  const airports = seed('content.airports', airportsFixture, 'code', upper);
  const announcements = seed('content.announcements', announcementsFixture, 'id');
  const travelRules = seed(
    'content.travelRules',
    Object.entries(travelFixture.countries).map(([code, rules]) => ({ code, ...rules })),
    'code',
    upper
  );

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
    requestSeq += 1;
    const requestId = request.headers.get('x-request-id') || `req_mock_${requestSeq}`;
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
   * `{ data }` envelope with the `Cache-Control` of the route (or its override).
   * @param {string} key  endpoint key of the route
   * @param {unknown} data
   * @param {string} [lang]  language answered (`Content-Language`)
   */
  function ok(key, data, lang) {
    /** @type {Record<string, string>} */
    const headers = { Vary: 'Accept-Language, X-Market' };
    const override = key in cacheControl ? cacheControl[key] : cacheControl['*'];
    const value = override === undefined ? CACHE_CONTROL[key] : override;
    if (str(value)) headers['Cache-Control'] = /** @type {string} */ (value);
    if (lang) headers['Content-Language'] = lang;
    return HttpResponse.json({ data }, { status: 200, headers });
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

  /** @param {string} what @param {string} id @returns {Reply} */
  function notFound(what, id) {
    return new Reply(404, 'NOT_FOUND', `Unknown ${what} ${id}`);
  }

  /**
   * The scenario forced on a request: the `X-Mock-Scenario` header (an unknown name is ignored),
   * else `options.scenarios[key]`, else `options.scenarios['*']`.
   * @param {Request} request
   * @param {string} key
   * @returns {ContentMockScenario|undefined}
   */
  function scenarioOf(request, key) {
    const header = str(request.headers.get('x-mock-scenario'));
    const wanted = SCENARIOS.includes(header) ? header : scenarios[key] || scenarios['*'];
    return SCENARIOS.includes(wanted) ? /** @type {ContentMockScenario} */ (wanted) : undefined;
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
          return problem(request, 500, 'INTERNAL_ERROR', 'The content service failed');
        case 'unavailable':
          return problem(
            request,
            503,
            'SERVER_UNAVAILABLE',
            'The content service is down for maintenance',
            {},
            retry
          );
        case 'rate-limited':
          return problem(
            request,
            429,
            'RATE_LIMITED',
            'Too many content requests',
            { retryAfter: retryAfterSec },
            retry
          );
        case 'empty':
          return HttpResponse.json(
            { data: copy(empty) },
            { status: 200, headers: { 'Cache-Control': 'private, no-store' } }
          );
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
    const path = paths[key].path.replace(/\{([A-Za-z_$][\w$]*)\}/g, ':$1');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  // ── parameter readers ──

  /**
   * Language of the answer: the `locale` query parameter, else the first supported language of
   * `Accept-Language`, else English.
   * @param {Request} request
   * @param {URLSearchParams} query
   * @returns {string}
   */
  function languageOf(request, query) {
    const explicit = str(query.get('locale'));
    if (explicit && !LANG_RE.test(explicit)) throw invalid('locale', 'must be a language tag');
    const header = str(request.headers.get('accept-language')) || '';
    const tags = [explicit, ...header.split(',').map((part) => part.split(';')[0].trim())];
    for (const tag of tags) {
      const language = tag ? tag.toLowerCase().split('-')[0] : '';
      if (LANGUAGES.includes(language)) return language;
    }
    return 'en';
  }

  /**
   * Market of the caller: the `market` query parameter, else `X-Market`.
   * @param {Request} request
   * @param {URLSearchParams} query
   * @returns {string|undefined} upper‑cased
   */
  function marketOf(request, query) {
    const explicit = str(query.get('market'));
    if (explicit && !MARKET_RE.test(explicit)) throw invalid('market', 'must be a market code');
    const market = explicit || str(request.headers.get('x-market'));
    return market ? market.toUpperCase() : undefined;
  }

  /** @param {Record<string, any>} record @param {string|undefined} market @returns {boolean} */
  function soldIn(record, market) {
    if (!Array.isArray(record.markets)) return true;
    return !!market && record.markets.some((m) => String(m).toUpperCase() === market);
  }

  /**
   * @param {unknown} from  ISO timestamp the record starts at (absent = always)
   * @param {unknown} until  ISO timestamp the record ends at (absent = never)
   * @returns {boolean} whether the clock is inside the window
   */
  function live(from, until) {
    const t = now();
    const start = str(from) ? Date.parse(/** @type {string} */ (from)) : NaN;
    const end = str(until) ? Date.parse(/** @type {string} */ (until)) : NaN;
    return !(Number.isFinite(start) && start > t) && !(Number.isFinite(end) && end < t);
  }

  /**
   * A required / optional code parameter.
   * @param {URLSearchParams} query
   * @param {string} name
   * @param {RegExp} re
   * @param {string} what
   * @param {boolean} required
   * @returns {string|undefined} upper‑cased
   */
  function codeOf(query, name, re, what, required) {
    const raw = str(query.get(name));
    if (!raw) {
      if (required) throw invalid(name, 'is required');
      return undefined;
    }
    if (!re.test(raw)) throw invalid(name, `must be ${what}`);
    return raw.toUpperCase();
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
   * @param {string} code  airport / city code
   * @returns {string|undefined} its country: the travel fixture, else the shared places catalogue
   */
  function countryOf(code) {
    const known = travelFixture.airports[code];
    if (known) return known;
    const place = db.has('places.catalog') ? db.collection('places.catalog').get(code) : undefined;
    const country = isObject(place) ? str(place.countryCode) : undefined;
    return country ? country.toUpperCase() : undefined;
  }

  // ── resolvers ──

  /** `GET /v1/content/banners?slot=&market=&locale=` */
  const bannerList = handle('content.banners', ({ request, query }) => {
    const slot = str(query.get('slot'));
    if (!slot) throw invalid('slot', 'is required');
    if (!SLUG_RE.test(slot)) throw invalid('slot', 'must be a slot name');
    const market = marketOf(request, query);
    const lang = languageOf(request, query);
    const list = Array.from(banners.values())
      .filter((b) => b.slot === slot && soldIn(b, market) && live(b.startsAt, b.endsAt))
      .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99) || (a.id < b.id ? -1 : 1))
      .map((b) => localise(b, lang));
    return ok('content.banners', list, lang);
  });

  /** `GET /v1/content/deals?from=&to=&limit=&theme=` (dates relative to the clock) */
  const dealList = handle('content.deals', ({ request, query }) => {
    const iata = 'a three-letter IATA code';
    const from = codeOf(query, 'from', IATA_RE, iata, false);
    const to = codeOf(query, 'to', IATA_RE, iata, false);
    const theme = str(query.get('theme'));
    if (theme && !SLUG_RE.test(theme)) throw invalid('theme', 'must be a theme name');
    const rawLimit = str(query.get('limit'));
    const limit = rawLimit === undefined ? DEFAULT_DEALS_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw invalid('limit', `must be an integer between 1 and ${MAX_LIMIT}`);
    }
    const market = marketOf(request, query);
    const lang = languageOf(request, query);
    const at = (/** @type {Record<string, any>} */ place, /** @type {string} */ code) =>
      place.code === code || place.cityCode === code;
    const today = now();
    const list = Array.from(deals.values())
      .filter(
        (d) =>
          soldIn(d, market) &&
          (!from || at(d.origin, from)) &&
          (!to || at(d.destination, to)) &&
          (!theme || d.theme === theme)
      )
      .slice(0, limit)
      .map((d) => {
        const { departInDays, stayDays, bookByInDays, ...deal } = localise(d, lang);
        if (typeof departInDays === 'number') {
          deal.departureDate = dateKey(today + departInDays * DAY_MS);
          if (typeof stayDays === 'number') {
            deal.returnDate = dateKey(today + (departInDays + stayDays) * DAY_MS);
          }
        }
        if (typeof bookByInDays === 'number') {
          deal.bookBy = `${dateKey(today + bookByInDays * DAY_MS)}T23:59:59Z`;
        }
        return deal;
      });
    return ok('content.deals', list, lang);
  });

  /** `GET /v1/content/offers?page=&paymentMethod=` */
  const offerList = handle('content.offers', ({ request, query }) => {
    const page = str(query.get('page'));
    if (page && !OFFER_PAGES.includes(page)) {
      throw invalid('page', `must be one of ${OFFER_PAGES.join(', ')}`);
    }
    const method = str(query.get('paymentMethod'));
    if (method && !SLUG_RE.test(method)) throw invalid('paymentMethod', 'must be a method type');
    const market = marketOf(request, query);
    const lang = languageOf(request, query);
    const list = Array.from(promoOffers.values())
      .filter(
        (p) =>
          soldIn(p, market) &&
          live(p.validFrom, p.validUntil) &&
          (!page || !Array.isArray(p.pages) || p.pages.includes(page)) &&
          (!method || !Array.isArray(p.paymentMethods) || p.paymentMethods.includes(method))
      )
      .map((p) => localise(p, lang));
    return ok('content.offers', list, lang);
  });

  /** `GET /v1/content/faq?category=&q=` (every word of `q` must occur in the entry) */
  const faqList = handle('content.faq', ({ request, query }) => {
    const category = str(query.get('category'));
    if (category && !SLUG_RE.test(category)) throw invalid('category', 'must be a category name');
    const q = fold(query.get('q'));
    if (q.length > MAX_QUERY_LENGTH) {
      throw invalid('q', `must be at most ${MAX_QUERY_LENGTH} characters`);
    }
    const words = q.split(' ').filter(Boolean);
    const market = marketOf(request, query);
    const lang = languageOf(request, query);
    const list = Array.from(faqEntries.values())
      .filter((entry) => soldIn(entry, market) && (!category || entry.category === category))
      .map((entry) => ({ entry: localise(entry, lang), source: entry }))
      .filter(({ entry, source }) => {
        if (words.length === 0) return true;
        const text = fold(
          [
            entry.question,
            entry.answer,
            source.question,
            source.answer,
            ...(entry.tags || []),
          ].join(' ')
        );
        return words.every((word) => text.includes(word));
      })
      .map(({ entry }) => entry);
    return ok('content.faq', list, lang);
  });

  /**
   * A resolver answering one localised record of a collection (looked up by the path parameter of
   * the route), `404` when it is unknown.
   * @param {string} key  endpoint key
   * @param {Map<string, any>} collection
   * @param {string} what  how a `404` names the record
   * @param {(id: string) => string} [keyOf]
   */
  function single(key, collection, what, keyOf = (id) => id) {
    return handle(
      key,
      ({ request, params, query }) => {
        // The one path parameter of the route, whatever a host override calls it.
        const id = String(Object.values(params)[0] ?? '');
        const found = collection.get(keyOf(id));
        if (!found || !soldIn(found, marketOf(request, query))) throw notFound(what, id);
        const lang = languageOf(request, query);
        return ok(key, localise(found, lang), lang);
      },
      null
    );
  }

  /** `GET /v1/content/policies/:key` */
  const policyOne = single('content.policy', policies, 'policy');
  /** `GET /v1/content/pages/:slug` */
  const pageOne = single('content.page', pages, 'page');
  /** `GET /v1/content/destinations/:code` */
  const destinationOne = single('content.destination', destinations, 'destination', upper);
  /** `GET /v1/content/airlines/:code/policies` */
  const airlineOne = single('content.airlinePolicies', airlinePolicies, 'airline', upper);
  /** `GET /v1/content/airports/:code` */
  const airportOne = single('content.airportInfo', airports, 'airport', upper);

  /** `GET /v1/content/travel-requirements?origin=&destination=&nationality=&departureDate=&returnDate=&transitCountries=` */
  const travel = handle(
    'content.travelRequirements',
    ({ query }) => {
      const iata = 'a three-letter IATA code';
      const origin = /** @type {string} */ (codeOf(query, 'origin', IATA_RE, iata, true));
      const destination = /** @type {string} */ (codeOf(query, 'destination', IATA_RE, iata, true));
      const nationality = /** @type {string} */ (
        codeOf(query, 'nationality', COUNTRY_RE, 'an ISO-3166 alpha-2 country code', true)
      );
      const departureDate = str(query.get('departureDate'));
      if (!departureDate) throw invalid('departureDate', 'is required');
      if (!isDate(departureDate)) throw invalid('departureDate', 'must be a date YYYY-MM-DD');
      const returnDate = str(query.get('returnDate'));
      if (returnDate && !isDate(returnDate))
        throw invalid('returnDate', 'must be a date YYYY-MM-DD');
      if (returnDate && returnDate < departureDate) {
        throw invalid('returnDate', 'must not be before departureDate');
      }
      const transit = Array.from(new Set(listOf(query, 'transitCountries').map(upper)));
      if (transit.some((c) => !COUNTRY_RE.test(c))) {
        throw invalid('transitCountries', 'must list ISO-3166 alpha-2 country codes');
      }
      if (transit.length > MAX_TRANSIT) {
        throw invalid('transitCountries', `must list at most ${MAX_TRANSIT} countries`);
      }

      const country = countryOf(destination);
      if (!country) throw notFound('destination', destination);
      const rules = travelRules.get(country);
      const domestic = countryOf(origin) === country && nationality === country;
      /** @type {Record<string, any>} */
      const out = {
        origin,
        destination,
        nationality,
        destinationCountry: country,
        health: [],
        disclaimer: travelFixture.disclaimer,
        source: travelFixture.source,
        updatedAt: travelFixture.updatedAt,
      };
      if (domestic || nationality === country) {
        const preset = domestic ? travelFixture.domestic : travelFixture.citizen;
        out.visa = { type: 'not_required', required: false };
        out.documents = copy(preset.documents);
        out.summary = preset.summary;
        if (!domestic && rules) out.health = copy(rules.health || []);
      } else if (rules) {
        const visa = copy(rules.visa[nationality] || rules.visa.default);
        out.visa = { ...visa, required: visa.type !== 'not_required' };
        out.health = copy(rules.health || []);
        out.documents = copy(rules.documents || []);
        out.summary = `${VISA_LABELS[visa.type]} for ${nationality} passport holders travelling to ${rules.name}.`;
        const stayDays = returnDate
          ? Math.round((Date.parse(returnDate) - Date.parse(departureDate)) / DAY_MS)
          : 0;
        if (typeof visa.maxStayDays === 'number' && stayDays > visa.maxStayDays) {
          out.summary += ` Your stay of ${stayDays} days exceeds the ${visa.maxStayDays} days allowed.`;
        }
      } else {
        out.visa = {
          type: 'unknown',
          required: true,
          description: 'We have no entry rules for this destination yet; check with the embassy.',
        };
        out.documents = [{ type: 'passport', title: 'Passport', required: true }];
        out.summary = `${VISA_LABELS.unknown} for ${country}.`;
      }
      out.transit = transit
        .filter((c) => c !== nationality && c !== country)
        .map((c) => {
          const via = travelRules.get(c);
          const rule = via && via.transit ? via.transit[nationality] || via.transit.default : null;
          return rule
            ? { country: c, ...copy(rule) }
            : {
                country: c,
                visaRequired: false,
                description: 'No transit rules on file; check with the airline.',
              };
        });
      return ok('content.travelRequirements', out, 'en');
    },
    null
  );

  /** `GET /v1/content/announcements?market=` (live notices, most severe first) */
  const announcementList = handle('content.announcements', ({ request, query }) => {
    const market = marketOf(request, query);
    const lang = languageOf(request, query);
    const list = Array.from(announcements.values())
      .filter((a) => soldIn(a, market) && live(a.startsAt, a.endsAt))
      .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9))
      .map((a) => localise(a, lang));
    return ok('content.announcements', list, lang);
  });

  // ── routes (one handler per distinct URL) ──

  /** @type {Array<[string, Function]>} */
  const table = [
    ['content.banners', bannerList],
    ['content.deals', dealList],
    ['content.offers', offerList],
    ['content.faq', faqList],
    ['content.policy', policyOne],
    ['content.page', pageOne],
    ['content.destination', destinationOne],
    ['content.travelRequirements', travel],
    ['content.airlinePolicies', airlineOne],
    ['content.airportInfo', airportOne],
    ['content.announcements', announcementList],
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

/** Handlers of a default CMS backend (private state, default options). */
export const handlers = createHandlers();
