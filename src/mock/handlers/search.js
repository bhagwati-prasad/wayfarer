/**
 * MSW handlers for the search routes of the OTA backend (docs/api/05-search.md §1,
 * docs/BACKEND-MAPPING.md §2.2, C‑4, C‑8). `createHandlers(options)` returns the handlers of one
 * in‑memory facade: `POST /v2/shopping/flight-offers` (and its GET fast path) answers an Amadeus
 * search fixture wrapped the way the facade does — `meta.sessionId`, `meta.expiresAt`,
 * `meta.status`, `meta.providersPending`, `meta.hasMore`, `meta.split` — and caches it as a session;
 * `GET /v1/flights/search/{id}` serves that cached session, `providersPending` counting down by one
 * per call (2 → 1 → 0 by default), with cursor paging and `filters` re‑queries on request;
 * `…/stream` plays the same countdown as server‑sent events; `…/alternatives`,
 * `/v1/flights/prices/{grid,calendar,graph,insights}` and `/v1/flights/explore` answer the fixtures
 * of `fixtures/search/` — grid, calendar and graph re‑keyed to the dates asked for, the adjacent
 * dates of the alternatives to the first departure date of the session, insights and explore as
 * they are. Fixture choice: one slice →
 * `search-oneway-out` (`search-oneway-in` from the return origin), three or more →
 * `search-multicity`, two → `search-international` when the route leaves the country, else
 * `search-roundtrip`; one‑way offers are only kept when the body asks for them
 * (`addOneWayOffers`) and `options.split` is `'native'`. Scenarios — options: `pending`, `split`
 * (`'unsupported'` flags `meta.split` and drops the one‑way offers, `'none'` drops them silently),
 * `pageSize`, `serverFiltered`, `retryAfter`, `ttlMs`, `scenario.create`
 * (`'empty' | 'invalid' | 'error' | 'rate_limited'`), `scenario.poll` (`'expired' | 'error'`);
 * request markers: a first origin of `ZZN` (no results), `ZZV` (400), `ZZE` (500), `ZZR` (429) on
 * the search and price routes, session id `srch_expired` (410) and any unknown id (404). Sessions
 * live in `db.collection('search.sessions')` as `{ id, envelope: { data, meta, dictionaries },
 * pending, expiresAt, request }`, so other handler files sharing the db can resolve
 * `<sessionId>:<offerId>`. Successes answer `{ data, meta? }` envelopes, failures RFC 9457
 * `application/problem+json` (Amadeus‑style ones with the `errors[]` extension) — a malformed
 * request is always answered with a 400, never with an exception. Dev / test only: all state lives
 * in the db (sessions, id sequences), there is no module‑level mutable state, it is never imported
 * by `src/index.js`, and it must only serve the routes of the `search.*` keys this file owns
 * (availability belongs to the offers handlers).
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { addDays, diffDays } from '../../utils/datetime.js';
import { createMockDb, isMockDb } from '../db.js';
import roundtripFixture from '../fixtures/amadeus/search-roundtrip.json';
import onewayOutFixture from '../fixtures/amadeus/search-oneway-out.json';
import onewayInFixture from '../fixtures/amadeus/search-oneway-in.json';
import internationalFixture from '../fixtures/amadeus/search-international.json';
import multicityFixture from '../fixtures/amadeus/search-multicity.json';
import invalidFormatFixture from '../fixtures/amadeus/errors/477-invalid-format.json';
import gridFixture from '../fixtures/search/grid.json';
import calendarFixture from '../fixtures/search/calendar.json';
import graphFixture from '../fixtures/search/graph.json';
import exploreFixture from '../fixtures/search/explore.json';
import insightsFixture from '../fixtures/search/insights.json';
import alternativesFixture from '../fixtures/search/alternatives.json';

/**
 * Options of `createHandlers`.
 * @typedef {Object} SearchMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints`.
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`).
 * @property {boolean} [requireAuth]  Answer `401` without an `Authorization` header (default
 *   `false`: search is open).
 * @property {import('../db.js').MockDb} [db]  Shared backend state; sessions are kept in its
 *   `search.sessions` collection (default: a private db).
 * @property {number} [pending]  Providers still answering after the search POST (default `2`); each
 *   `GET /v1/flights/search/{id}` lowers it by one. `0` is the synchronous Amadeus behaviour.
 * @property {'native'|'unsupported'|'none'} [split]  Per‑slice results: `'native'` (default) keeps
 *   the one‑way offers the body asks for; `'unsupported'` drops them and flags `meta.split`;
 *   `'none'` drops them without a flag.
 * @property {number} [pageSize]  Offers per page (default `0`: everything at once). Pages are
 *   addressed by `meta.cursor`.
 * @property {boolean} [serverFiltered]  Flag sessions `meta.serverFiltered` and apply the
 *   `filters` query (`stops`, `airlines`, `price`) on `GET /v1/flights/search/{id}`.
 * @property {number} [retryAfter]  `Retry-After` seconds sent while providers are pending.
 * @property {number} [ttlMs]  Lifetime of a session (default 20 minutes).
 * @property {{ create?: 'ok'|'empty'|'invalid'|'error'|'rate_limited', poll?: 'ok'|'expired'|'error' }} [scenario]
 *   Forced outcome of the search POST / of the session GETs.
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const SESSIONS = 'search.sessions';
const DEFAULT_PENDING = 2;
const DEFAULT_TTL_MS = 20 * 60 * 1000;
const MAX_SLICES = 6;
const MAX_GRAPH_POINTS = 120;
const MAX_FLEX_DAYS = 3;
/** Departure date the adjacent dates of `fixtures/search/alternatives.json` are centred on. */
const ALTERNATIVES_DATE = '2027-11-20';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const IATA_RE = /^[A-Z]{3}$/;

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  SEARCH_EXPIRED: 'Search expired',
  RATE_LIMITED: 'Too many requests',
  INTERNAL_ERROR: 'Internal error',
  SERVER_UNAVAILABLE: 'Service unavailable',
});

/** Regions of the explore fixture by country code (`region` query). */
const REGIONS = Object.freeze({
  south_asia: ['IN'],
  middle_east: ['AE', 'QA'],
  southeast_asia: ['TH', 'SG'],
  europe: ['GB'],
});
/** Destinations of the explore fixture that have no direct flight. */
const CONNECTING_ONLY = Object.freeze(['LHR']);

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

/** @param {unknown} v @returns {string} upper‑cased code (`''` when absent) */
function code(v) {
  return (str(v) || '').toUpperCase();
}

/** @param {unknown} v @returns {v is string} a `YYYY-MM-DD` string that names a real calendar day */
function isDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  try {
    return addDays(v, 0) === v;
  } catch {
    return false;
  }
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * First departure date of a cached search request: the POST body or the query of the GET fast path.
 * @param {unknown} request
 * @returns {string|undefined}
 */
function firstDateOf(request) {
  if (!isObject(request)) return undefined;
  const first = Array.isArray(request.originDestinations) ? request.originDestinations[0] : null;
  const range = isObject(first) ? first.departureDateTimeRange : null;
  const date = isObject(range) ? range.date : request.departureDate;
  return isDate(date) ? date : undefined;
}

/** Origin of the first offer of a fixture. @param {{ data: any[] }} fixture */
function originOf(fixture) {
  return fixture.data[0].itineraries[0].segments[0].departure.iataCode;
}

/** Carriers flown by a raw `FlightOffer`. @param {Record<string, any>} offer @returns {string[]} */
function carriersOf(offer) {
  return offer.itineraries.flatMap((it) => it.segments.map((seg) => seg.carrierCode));
}

/** Most connections of any itinerary of a raw `FlightOffer`. @param {Record<string, any>} offer */
function stopsOf(offer) {
  return Math.max(...offer.itineraries.map((it) => it.segments.length - 1));
}

/**
 * Create the MSW handlers of one stateful, in‑memory search facade. Effects: none until a request
 * is handled; then in‑memory state of the db (and a timer when `delayMs` is set).
 * @param {SearchMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const requireAuth = o.requireAuth === true;
  const db = isMockDb(o.db) ? o.db : createMockDb({ now });
  const pendingAfterCreate =
    typeof o.pending === 'number' && o.pending >= 0 ? Math.floor(o.pending) : DEFAULT_PENDING;
  const split = o.split === 'unsupported' || o.split === 'none' ? o.split : 'native';
  const pageSize = typeof o.pageSize === 'number' && o.pageSize > 0 ? Math.floor(o.pageSize) : 0;
  const serverFiltered = o.serverFiltered === true;
  const retryAfter = typeof o.retryAfter === 'number' && o.retryAfter >= 0 ? o.retryAfter : null;
  const ttlMs = typeof o.ttlMs === 'number' && o.ttlMs > 0 ? o.ttlMs : DEFAULT_TTL_MS;
  const scenario = isObject(o.scenario) ? o.scenario : {};

  /** @returns {Map<string, any>} the session records of this backend */
  const sessions = () => db.collection(SESSIONS);

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} problemCode  canonical SDK code (`SEARCH_EXPIRED`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   * @param {Record<string, string>} [headers]
   */
  function problem(request, status, problemCode, detail, extensions = {}, headers = {}) {
    const requestId = request.headers.get('x-request-id') || db.nextId('req_mock_search');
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

  /** Marker thrown by the helpers below to answer with a problem document. */
  class Reply {
    /**
     * @param {number} status @param {string} problemCode @param {string} detail
     * @param {Record<string, unknown>} [extensions] @param {Record<string, string>} [headers]
     */
    constructor(status, problemCode, detail, extensions, headers) {
      this.status = status;
      this.code = problemCode;
      this.detail = detail;
      this.extensions = extensions;
      this.headers = headers;
    }
  }

  /**
   * Wrap a resolver: optional latency, the auth check, `Reply` → problem document.
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   */
  function handle(resolver) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      try {
        if (requireAuth && !info.request.headers.get('authorization')) {
          throw new Reply(401, 'UNAUTHENTICATED', 'A guest or user token is required');
        }
        return await resolver(info);
      } catch (e) {
        if (e instanceof Reply) {
          return problem(info.request, e.status, e.code, e.detail, e.extensions, e.headers);
        }
        throw e;
      }
    };
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints.get(key, { id: '__id__' }).replace('__id__', ':id');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /** @param {Request} request @returns {Promise<Record<string, any>>} JSON body, `{}` when absent */
  async function bodyOf(request) {
    try {
      const body = await request.json();
      return isObject(body) ? body : {};
    } catch {
      return {};
    }
  }

  /** @param {Request} request @returns {URLSearchParams} */
  function queryOf(request) {
    return new URL(request.url).searchParams;
  }

  /** @param {string} detail @param {string} pointer @returns {Reply} Amadeus‑style 400 */
  function invalid(detail, pointer) {
    return new Reply(400, 'VALIDATION_FAILED', detail, {
      errors: invalidFormatFixture.errors.map((issue) => ({
        ...issue,
        detail,
        source: { pointer },
      })),
    });
  }

  /** The failures a request marker (first origin) or `scenario.create` selects. */
  function failFor(/** @type {string} */ marker) {
    const forced = scenario.create;
    if (marker === 'ZZV' || forced === 'invalid') {
      throw invalid(
        'originLocationCode must be a valid IATA code',
        '/originDestinations/0/originLocationCode'
      );
    }
    if (marker === 'ZZE' || forced === 'error') {
      throw new Reply(500, 'INTERNAL_ERROR', 'The flight provider failed to answer', {
        errors: [
          { status: 500, code: 141, title: 'SYSTEM ERROR HAS OCCURRED', detail: 'Provider error' },
        ],
      });
    }
    if (marker === 'ZZR' || forced === 'rate_limited') {
      throw new Reply(429, 'RATE_LIMITED', 'Too many searches, retry shortly', undefined, {
        'Retry-After': '2',
      });
    }
  }

  // ── sessions ──

  /**
   * Fixture of a search: by slice count and by the first route.
   * @param {{ origin: string, destination: string }[]} slices
   */
  function fixtureFor(slices) {
    if (slices.length === 1) {
      return slices[0].origin === originOf(onewayInFixture) ? onewayInFixture : onewayOutFixture;
    }
    if (slices.length >= 3) return multicityFixture;
    const home = roundtripFixture.dictionaries.locations;
    const abroad = internationalFixture.dictionaries.locations;
    const { origin, destination } = slices[0];
    const leavesCountry = [origin, destination].some((c) => !home[c] && abroad[c]);
    return leavesCountry ? internationalFixture : roundtripFixture;
  }

  /**
   * Open a session on a fixture and cache it.
   * @param {{ origin: string, destination: string }[]} slices
   * @param {{ oneWay: boolean, empty: boolean, request: unknown }} how
   */
  function openSession(slices, how) {
    const fixture = copy(fixtureFor(slices));
    const multi = slices.length > 1;
    const keepOneWay = multi && how.oneWay && split === 'native';
    let data = how.empty ? [] : fixture.data;
    /** @type {Record<string, any>} */
    const meta = {};
    if (keepOneWay && fixture.meta.oneWayCombinations) {
      meta.oneWayCombinations = how.empty ? [] : fixture.meta.oneWayCombinations;
    } else {
      data = data.filter((offer) => offer.oneWay !== true);
    }
    if (multi && how.oneWay && split !== 'none') meta.split = split;
    if (serverFiltered) meta.serverFiltered = true;
    const id = db.nextId('srch');
    const session = {
      id,
      createdAt: now(),
      expiresAt: now() + ttlMs,
      pending: pendingAfterCreate,
      request: how.request,
      envelope: {
        data,
        meta,
        dictionaries: fixture.dictionaries,
        ...(fixture.warnings ? { warnings: fixture.warnings } : {}),
      },
    };
    sessions().set(id, session);
    return session;
  }

  /** @param {string} id @returns {any} the live session, or a `Reply` */
  function sessionOf(id) {
    const session = sessions().get(id);
    if (id === 'srch_expired' || scenario.poll === 'expired') {
      throw new Reply(410, 'SEARCH_EXPIRED', `Search session ${id} has expired`, { sessionId: id });
    }
    if (scenario.poll === 'error') {
      throw new Reply(503, 'SERVER_UNAVAILABLE', 'The search cache is unavailable');
    }
    if (!session) throw new Reply(404, 'NOT_FOUND', `Search session ${id} was not found`);
    if (session.expiresAt <= now()) {
      throw new Reply(410, 'SEARCH_EXPIRED', `Search session ${id} has expired`, { sessionId: id });
    }
    return session;
  }

  /**
   * Offers of a session under the `filters` of a server‑filtered re‑query.
   * @param {Record<string, any>[]} data @param {string|null} raw  JSON of `Filters`
   */
  function filtered(data, raw) {
    if (!serverFiltered || !raw) return data;
    let filters;
    try {
      filters = JSON.parse(raw);
    } catch {
      throw invalid('filters must be a JSON object', '/filters');
    }
    if (!isObject(filters)) throw invalid('filters must be a JSON object', '/filters');
    const stops = Array.isArray(filters.stops) ? filters.stops.map(Number) : [];
    const airlines = Array.isArray(filters.airlines) ? filters.airlines.map(code) : [];
    const price = isObject(filters.price) ? filters.price : {};
    return data.filter((offer) => {
      if (stops.length && !stops.includes(stopsOf(offer))) return false;
      if (airlines.length && !carriersOf(offer).every((c) => airlines.includes(c))) return false;
      const total = Number(offer.price.grandTotal);
      if (price.max !== undefined && total > Number(price.max)) return false;
      if (price.min !== undefined && total < Number(price.min)) return false;
      return true;
    });
  }

  /**
   * The facade envelope of a session: the cached Amadeus payload plus the facade `meta`.
   * @param {any} session
   * @param {{ cursor?: string|null, limit?: string|null, filters?: string|null }} [view]
   */
  function envelopeOf(session, view = {}) {
    const all = filtered(session.envelope.data, view.filters ?? null);
    const size = Number(view.limit) > 0 ? Math.floor(Number(view.limit)) : pageSize;
    const offset = Number(view.cursor) > 0 ? Math.floor(Number(view.cursor)) : 0;
    const data = size > 0 ? all.slice(offset, offset + size) : all;
    const next = size > 0 && offset + size < all.length ? String(offset + size) : undefined;
    /** @type {Record<string, any>} */
    const meta = {
      ...session.envelope.meta,
      count: all.length,
      sessionId: session.id,
      expiresAt: iso(session.expiresAt),
      status: session.pending > 0 ? 'streaming' : 'complete',
      providersPending: session.pending,
      hasMore: next !== undefined,
    };
    if (next !== undefined) meta.cursor = next;
    /** @type {Record<string, any>} */
    const envelope = { data, meta, dictionaries: session.envelope.dictionaries };
    if (session.envelope.warnings) envelope.warnings = session.envelope.warnings;
    return envelope;
  }

  /** @param {any} session @param {Record<string, any>} envelope @param {number} [status] */
  function answer(session, envelope, status = 200) {
    /** @type {Record<string, string>} */
    const headers = {};
    if (retryAfter !== null && session.pending > 0) headers['Retry-After'] = String(retryAfter);
    return HttpResponse.json(envelope, { status, headers });
  }

  /** @param {unknown} data @param {Record<string, unknown>} [meta] */
  function ok(data, meta) {
    return HttpResponse.json(meta ? { data, meta } : { data });
  }

  // ── price helpers ──

  /** Route of a price query; a marker origin fails or empties the answer. */
  function routeOf(/** @type {URLSearchParams} */ query) {
    const origin = code(query.get('origin'));
    const destination = code(query.get('destination'));
    if (!IATA_RE.test(origin)) throw invalid('origin must be an IATA code', '/origin');
    if (!IATA_RE.test(destination))
      throw invalid('destination must be an IATA code', '/destination');
    failFor(origin);
    return { origin, destination, empty: origin === 'ZZN' };
  }

  // ── handlers ──

  /** @type {(info: { request: Request, params: Record<string, any> }) => unknown} */
  const readSession = ({ request, params }) => {
    const session = sessionOf(String(params.id));
    const query = queryOf(request);
    if (session.pending > 0) session.pending -= 1;
    return answer(
      session,
      envelopeOf(session, {
        cursor: query.get('cursor'),
        limit: query.get('limit'),
        filters: query.get('filters'),
      })
    );
  };

  /** One handler per distinct URL of several keys that share a route. */
  const sessionUrls = [
    ...new Set(['search.get', 'search.poll', 'search.page', 'search.setFilters'].map(url)),
  ];
  const alternativesUrls = [
    ...new Set(['search.alternatives', 'search.nearbyAlternatives'].map(url)),
  ];
  const quickUrls = [...new Set(['search.createGet', 'search.createQuick'].map(url))];

  return [
    // POST /v2/shopping/flight-offers — search.create
    http.post(
      url('search.create'),
      handle(async ({ request }) => {
        const body = await bodyOf(request);
        const ods = Array.isArray(body.originDestinations)
          ? body.originDestinations.filter(isObject)
          : [];
        if (ods.length < 1 || ods.length > MAX_SLICES) {
          throw invalid(
            `originDestinations must hold 1 to ${MAX_SLICES} entries`,
            '/originDestinations'
          );
        }
        if (!Array.isArray(body.travelers) || body.travelers.length === 0) {
          throw invalid('at least one traveler is required', '/travelers');
        }
        const slices = ods.map((od, i) => {
          const origin = code(od.originLocationCode);
          const destination = code(od.destinationLocationCode);
          const date = isObject(od.departureDateTimeRange) ? od.departureDateTimeRange.date : '';
          if (!IATA_RE.test(origin)) {
            throw invalid(
              'originLocationCode must be an IATA code',
              `/originDestinations/${i}/originLocationCode`
            );
          }
          if (!IATA_RE.test(destination)) {
            throw invalid(
              'destinationLocationCode must be an IATA code',
              `/originDestinations/${i}/destinationLocationCode`
            );
          }
          if (!isDate(date)) {
            throw invalid(
              'date must be YYYY-MM-DD',
              `/originDestinations/${i}/departureDateTimeRange/date`
            );
          }
          return { origin, destination };
        });
        failFor(slices[0].origin);
        const criteria = isObject(body.searchCriteria) ? body.searchCriteria : {};
        const session = openSession(slices, {
          oneWay: criteria.addOneWayOffers === true,
          empty: slices[0].origin === 'ZZN' || scenario.create === 'empty',
          request: body,
        });
        return answer(session, envelopeOf(session));
      })
    ),

    // GET /v2/shopping/flight-offers — search.createQuick (combined offers only)
    ...quickUrls.map((pattern) =>
      http.get(
        pattern,
        handle(({ request }) => {
          const query = queryOf(request);
          const origin = code(query.get('originLocationCode'));
          const destination = code(query.get('destinationLocationCode'));
          if (!IATA_RE.test(origin)) {
            throw invalid('originLocationCode must be an IATA code', '/originLocationCode');
          }
          if (!IATA_RE.test(destination)) {
            throw invalid(
              'destinationLocationCode must be an IATA code',
              '/destinationLocationCode'
            );
          }
          if (!isDate(query.get('departureDate'))) {
            throw invalid('departureDate must be YYYY-MM-DD', '/departureDate');
          }
          if (query.get('returnDate') && !isDate(query.get('returnDate'))) {
            throw invalid('returnDate must be YYYY-MM-DD', '/returnDate');
          }
          if (!(Number(query.get('adults')) >= 1)) {
            throw invalid('adults must be at least 1', '/adults');
          }
          failFor(origin);
          const slices = [{ origin, destination }];
          if (query.get('returnDate')) slices.push({ origin: destination, destination: origin });
          const session = openSession(slices, {
            oneWay: false,
            empty: origin === 'ZZN' || scenario.create === 'empty',
            request: Object.fromEntries(query),
          });
          return answer(session, envelopeOf(session));
        })
      )
    ),

    // GET /v1/flights/search/{id} — search.get / poll / page / setFilters
    ...sessionUrls.map((pattern) => http.get(pattern, handle(readSession))),

    // GET /v1/flights/search/{id}/stream — search.stream (server-sent events)
    http.get(
      url('search.stream'),
      handle(({ params }) => {
        const session = sessionOf(String(params.id));
        /** @type {string[]} */
        const frames = [];
        /** @param {string} event @param {unknown} data */
        const frame = (event, data) => {
          frames.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        do {
          if (session.pending > 0) session.pending -= 1;
          frame('results', envelopeOf(session));
        } while (session.pending > 0);
        frame('complete', { sessionId: session.id, status: 'complete', providersPending: 0 });
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            for (const text of frames) controller.enqueue(encoder.encode(text));
            controller.close();
          },
        });
        return new HttpResponse(body, {
          headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        });
      })
    ),

    // GET /v1/flights/search/{id}/alternatives — search.nearbyAlternatives
    ...alternativesUrls.map((pattern) =>
      http.get(
        pattern,
        handle(({ params }) => {
          const session = sessionOf(String(params.id));
          const alternatives = copy(alternativesFixture);
          // The fixture is centred on ALTERNATIVES_DATE: its adjacent dates follow the session's.
          const date = firstDateOf(session.request);
          if (date) {
            alternatives.dates = alternatives.dates.map((entry) => ({
              ...entry,
              date: addDays(date, diffDays(ALTERNATIVES_DATE, entry.date)),
            }));
          }
          return ok(alternatives);
        })
      )
    ),

    // GET /v1/flights/prices/grid — search.flexibleDates
    http.get(
      url('search.flexibleDates'),
      handle(({ request }) => {
        const query = queryOf(request);
        const route = routeOf(query);
        const out = query.get('departureDate') || '';
        const back = query.get('returnDate') || '';
        if (!isDate(out)) throw invalid('departureDate must be YYYY-MM-DD', '/departureDate');
        if (back && !isDate(back)) throw invalid('returnDate must be YYYY-MM-DD', '/returnDate');
        const days = query.get('days') === null ? MAX_FLEX_DAYS : Number(query.get('days'));
        if (!Number.isInteger(days) || days < 1 || days > MAX_FLEX_DAYS) {
          throw invalid(`days must be between 1 and ${MAX_FLEX_DAYS}`, '/days');
        }
        const offsets = Array.from({ length: 2 * days + 1 }, (_, i) => i - days);
        const centre = (gridFixture.rows.length - 1) / 2;
        const rows = offsets.map((n) => addDays(out, n));
        if (route.empty) {
          return ok(
            back
              ? {
                  rows,
                  cols: offsets.map((n) => addDays(back, n)),
                  cells: rows.map(() => offsets.map(() => null)),
                }
              : { rows, cells: rows.map(() => [null]) }
          );
        }
        if (!back) {
          // One-way: one price per outbound date (one-way fares of the graph fixture).
          return ok({
            rows,
            cells: offsets.map((n) => [{ price: { ...graphFixture.points[centre + n].price } }]),
          });
        }
        const cols = offsets.map((n) => addDays(back, n));
        const cells = offsets.map((r, i) =>
          offsets.map((c, j) => {
            if (cols[j] < rows[i]) return null;
            const cell = gridFixture.cells[centre + r][centre + c];
            return cell ? { price: { ...cell.price } } : null;
          })
        );
        return ok({ rows, cols, cells });
      })
    ),

    // GET /v1/flights/prices/calendar — search.calendar
    http.get(
      url('search.calendar'),
      handle(({ request }) => {
        const query = queryOf(request);
        const route = routeOf(query);
        const month = query.get('month') || '';
        if (!MONTH_RE.test(month)) throw invalid('month must be YYYY-MM', '/month');
        const [year, monthNo] = month.split('-').map(Number);
        const length = new Date(Date.UTC(year, monthNo, 0)).getUTCDate();
        const pattern = Object.values(calendarFixture.days);
        /** @type {Record<string, unknown>} */
        const days = {};
        for (let d = 1; d <= length && !route.empty; d += 1) {
          const sample = pattern[(d - 1) % pattern.length];
          days[`${month}-${String(d).padStart(2, '0')}`] = {
            price: { ...sample.price },
            level: sample.level,
          };
        }
        return ok({ month, days });
      })
    ),

    // GET /v1/flights/prices/graph — search.priceGraph
    http.get(
      url('search.priceGraph'),
      handle(({ request }) => {
        const query = queryOf(request);
        const route = routeOf(query);
        const from = query.get('from') || '';
        const to = query.get('to') || '';
        if (!isDate(from)) throw invalid('from must be YYYY-MM-DD', '/from');
        if (!isDate(to)) throw invalid('to must be YYYY-MM-DD', '/to');
        if (to < from) throw invalid('to cannot precede from', '/to');
        const points = [];
        for (let i = 0, date = from; date <= to && i < MAX_GRAPH_POINTS && !route.empty; i += 1) {
          const sample = graphFixture.points[i % graphFixture.points.length];
          points.push({ date, price: { ...sample.price } });
          date = addDays(date, 1);
        }
        return ok({ points });
      })
    ),

    // GET /v1/flights/prices/insights — search.insights
    http.get(
      url('search.insights'),
      handle(({ request }) => {
        const query = queryOf(request);
        const sessionId = query.get('sessionId');
        if (sessionId) sessionOf(sessionId);
        else routeOf(query);
        return ok(copy(insightsFixture));
      })
    ),

    // GET /v1/flights/explore — search.explore
    http.get(
      url('search.explore'),
      handle(({ request }) => {
        const query = queryOf(request);
        const origin = code(query.get('origin'));
        if (!IATA_RE.test(origin)) throw invalid('origin must be an IATA code', '/origin');
        failFor(origin);
        if (origin === 'ZZN') return ok([]);
        const budget = query.get('budget') === null ? Infinity : Number(query.get('budget'));
        if (Number.isNaN(budget)) throw invalid('budget must be a number', '/budget');
        const region = (query.get('region') || '').toLowerCase();
        const themes = (query.get('themes') || '')
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);
        const directOnly = query.get('directOnly') === 'true';
        const month = query.get('month') || '';
        if (month && !MONTH_RE.test(month)) throw invalid('month must be YYYY-MM', '/month');
        for (const key of ['from', 'to']) {
          const value = query.get(key);
          if (value && !isDate(value)) throw invalid(`${key} must be YYYY-MM-DD`, `/${key}`);
        }
        const from = query.get('from') || (month ? `${month}-01` : '');
        const to = query.get('to') || (month ? `${month}-31` : '');
        const list = copy(exploreFixture).filter((destination) => {
          const place = destination.place;
          if (place.code === origin) return false;
          if (Number(destination.price.amount) > budget) return false;
          if (
            region &&
            region !== place.countryCode.toLowerCase() &&
            !(REGIONS[region] || []).includes(place.countryCode)
          ) {
            return false;
          }
          if (themes.length && !themes.some((t) => (destination.themes || []).includes(t))) {
            return false;
          }
          if (directOnly && CONNECTING_ONLY.includes(place.code)) return false;
          if (from && destination.dates.out < from) return false;
          if (to && destination.dates.out > to) return false;
          return true;
        });
        return ok(list);
      })
    ),
  ];
}

/** Handlers of one default search backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
