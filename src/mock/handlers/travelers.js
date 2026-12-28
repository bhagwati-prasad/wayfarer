/**
 * MSW handlers for the saved‑traveler backend behind `travelers` (docs/api/06-itinerary.md §2,
 * docs/BACKEND-MAPPING.md §2.5; every route is backend‑defined, none is Amadeus‑shaped).
 * `createHandlers(options)` returns the handlers of one stateful, in‑memory backend: the profiles
 * of the signed‑in customer (list, read, create, patch, delete, default), their documents and
 * loyalty sub‑resources (which answer the updated profile), import of the travelers of a past
 * booking, and the public reference lists the traveler form needs (loyalty programmes with their
 * number pattern, special‑assistance codes, meal codes per airline). Profiles live in the
 * `travelers` collection of the mock db (`options.db`, else a private one), seeded once per db with
 * three profiles — a default adult, a child and an infant — unless records are there already; the
 * import route reads the `bookings` collection the booking handlers own (domain `Booking`s or
 * Amadeus flight orders, converted through `fromTravelerRecord`), then `options.bookings`, whose
 * default holds the ticketed‑order fixture as `bkg_sample`; a booking traveler that cannot be a
 * `TravelerProfile` (no name, gender or date of birth) is skipped and counted in `meta.skipped`,
 * and documents / loyalty accounts that are not valid are left out. Document ids are always issued
 * here. URLs are `baseUrl` + the path of `createEndpoints().get(key)`; successes answer
 * `{ data, meta? }` envelopes with the shapes of `src/types.js`, failures RFC 9457
 * `application/problem+json` documents `{ type, title, status, detail, code, requestId }`. Error
 * scenarios: `/v1/me/*` without an `Authorization` header answers `401 UNAUTHENTICATED` (unless
 * `requireAuth: false`); an unknown profile, document, loyalty account or booking answers `404
 * NOT_FOUND`; an invalid body or parameter answers `422 VALIDATION_FAILED` with `errors[]`
 * (`source.pointer` names the field — a missing name, a malformed date, a loyalty number that does
 * not match its programme, an eleventh loyalty account, an unknown `select` id); a profile with the
 * name and date of birth of an existing one, or one more than `maxProfiles`, answers `409
 * CONFLICT`; `options.scenarios` (endpoint key or `'*'` → scenario) or the request header
 * `X-Mock-Scenario` select `server-error` (500), `unavailable` (503 + `Retry-After`),
 * `rate-limited` (429 + `Retry-After`) or `empty` (an empty list; ignored by routes that answer one
 * record). Dev / test only: no module‑level mutable state (everything, the request counter
 * included, lives in the db of one `createHandlers()` call), no route outside the `travelers.*`
 * endpoint keys, never imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { fromTravelerRecord } from '../../adapters/amadeus/orders.js';
import { createMockDb, isMockDb } from '../db.js';
import profilesFixture from '../fixtures/travelers/profiles.json';
import programmesFixture from '../fixtures/travelers/loyalty-programmes.json';
import ssrFixture from '../fixtures/travelers/ssr.json';
import mealsFixture from '../fixtures/travelers/meals.json';
import sampleOrderFixture from '../fixtures/amadeus/order-ticketed.json';

/** @typedef {import('../../types.js').TravelerProfile} TravelerProfile */
/** @typedef {import('../../types.js').TravelDocument} TravelDocument */
/** @typedef {import('../../types.js').Issue} Issue */

/** @typedef {'server-error'|'unavailable'|'rate-limited'|'empty'} TravelersMockScenario */

/**
 * Options of `createHandlers`.
 * @typedef {Object} TravelersMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`); stamps `updatedAt` and
 *   decides the passenger type of a profile saved without one.
 * @property {boolean} [requireAuth]  Answer `401` on `/v1/me/*` without an `Authorization` header
 *   (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db).
 * @property {TravelerProfile[]} [profiles]  Profiles seeded instead of the fixture (`[]`: none).
 * @property {Record<string, Record<string, any>>} [bookings]  Bookings the import route knows next
 *   to the `bookings` collection of the db: id → a domain `Booking` or an Amadeus flight order
 *   (default `{ bkg_sample: <ticketed order fixture> }`).
 * @property {{ airline: string, name: string, pattern: string }[]} [programmes]  Loyalty programmes
 *   (default: the fixture).
 * @property {number} [maxProfiles]  Profiles one customer may save (default `20`).
 * @property {Record<string, TravelersMockScenario>} [scenarios]  Endpoint key (`'travelers.list'`)
 *   or `'*'` → scenario forced on that route.
 * @property {number} [retryAfterSec]  `Retry-After` of the `unavailable` / `rate-limited`
 *   scenarios (default `1`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const COLLECTION = 'travelers';
const META = 'travelers.meta';
const DEFAULT_MAX_PROFILES = 20;
const MAX_LOYALTY = 10;
const SCENARIOS = Object.freeze(['server-error', 'unavailable', 'rate-limited', 'empty']);
const PAX_TYPES = Object.freeze(['ADT', 'CHD', 'INF', 'INS', 'YTH', 'SRC', 'STU']);
const GENDERS = Object.freeze(['M', 'F', 'X']);
const DOCUMENT_TYPES = Object.freeze([
  'passport',
  'national_id',
  'visa',
  'driving_licence',
  'other',
]);
/** Fields a client can never set. */
const READ_ONLY = Object.freeze([
  'id',
  'updatedAt',
  'createdAt',
  '__proto__',
  'constructor',
  'prototype',
]);
/** Booking traveler fields that do not belong on a saved profile. */
const BOOKING_ONLY = Object.freeze(['id', 'slotId', 'associatedAdultId', 'raw']);
/** Endpoint keys of the public reference routes (everything else is under `/v1/me`). */
const PUBLIC_KEYS = Object.freeze([
  'travelers.loyalty.programmes',
  'travelers.options.assistanceCodes',
  'travelers.options.mealCodes',
]);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const AIRLINE_RE = /^[A-Za-z0-9]{2}$/;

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

/** @param {unknown} v @returns {boolean} a real `YYYY-MM-DD` calendar date */
function isDate(v) {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return dt.toISOString().slice(0, 10) === v;
}

/** Completed years between two `YYYY-MM-DD` dates. @param {string} dob @param {string} on */
function ageOn(dob, on) {
  const [by, bm, bd] = dob.split('-').map(Number);
  const [oy, om, od] = on.split('-').map(Number);
  return oy - by - (om < bm || (om === bm && od < bd) ? 1 : 0);
}

/** Case‑ and separator‑insensitive form of a name. @param {unknown} v */
function nameKey(v) {
  return typeof v === 'string' ? v.replace(/[\s'’-]/g, '').toLowerCase() : '';
}

/** @param {Record<string, any>} p @returns {string} identity of a person: names + date of birth */
function personKey(p) {
  return `${nameKey(p.firstName)}|${nameKey(p.lastName)}|${typeof p.dob === 'string' ? p.dob : ''}`;
}

/** @param {string} pointer @param {string} code @param {string} detail @returns {Issue} */
function fieldError(pointer, code, detail) {
  return { code, detail, source: { pointer } };
}

/**
 * Create the MSW handlers of one stateful, in‑memory travelers backend. Effects: seeds the
 * `travelers` collection of the db once; then in‑memory state of that db only (and a timer when
 * `delayMs` is set).
 * @param {TravelersMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const requireAuth = o.requireAuth !== false;
  const db = isMockDb(o.db) ? o.db : createMockDb({ now });
  const seeds = Array.isArray(o.profiles) ? o.profiles : profilesFixture;
  const bookingSeeds = isObject(o.bookings) ? o.bookings : { bkg_sample: sampleOrderFixture.data };
  /** @type {{ airline: string, name: string, pattern: string }[]} */
  const programmes = copy(Array.isArray(o.programmes) ? o.programmes : programmesFixture);
  const maxProfiles =
    typeof o.maxProfiles === 'number' && o.maxProfiles >= 0 ? o.maxProfiles : DEFAULT_MAX_PROFILES;
  const scenarios = isObject(o.scenarios) ? { ...o.scenarios } : {};
  const retryAfterSec =
    typeof o.retryAfterSec === 'number' && o.retryAfterSec >= 0 ? o.retryAfterSec : 1;

  // ── state: the profiles, in the shared db ──

  /**
   * The profile collection, seeded once per db (again after `db.reset()`) and only while it is
   * empty, so records another file or a test put there are never replaced.
   * @returns {Map<string, TravelerProfile>}
   */
  function profiles() {
    const collection = db.collection(COLLECTION);
    const meta = db.collection(META);
    if (!meta.get('seeded')) {
      meta.set('seeded', true);
      if (collection.size === 0) {
        for (const seed of seeds) {
          if (!isObject(seed)) continue;
          const record = copy(seed);
          record.id = str(record.id) || newProfileId(collection);
          if (Array.isArray(record.documents)) {
            record.documents = record.documents.map((d) => ({
              ...d,
              id: str(d.id) || newDocumentId(),
            }));
          }
          if (!str(record.type) && isDate(record.dob)) record.type = typeFor(record.dob);
          record.isDefault = record.isDefault === true;
          if (!str(record.updatedAt)) record.updatedAt = iso(now());
          collection.set(record.id, record);
        }
      }
    }
    return collection;
  }

  /** @param {Map<string, TravelerProfile>} collection @returns {string} an unused profile id */
  function newProfileId(collection) {
    let id = db.nextId('trv');
    while (collection.has(id)) id = db.nextId('trv');
    return id;
  }

  /** @returns {string} a document id no stored profile uses */
  function newDocumentId() {
    const used = new Set();
    for (const p of db.collection(COLLECTION).values()) {
      for (const d of Array.isArray(p.documents) ? p.documents : []) if (d.id) used.add(d.id);
    }
    let id = db.nextId('doc');
    while (used.has(id)) id = db.nextId('doc');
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
   * @param {unknown} data @param {number} [status] @param {Record<string, unknown>} [meta]
   */
  function ok(data, status = 200, meta) {
    return HttpResponse.json(meta ? { data, meta } : { data }, { status });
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
   * @returns {TravelersMockScenario|undefined}
   */
  function scenarioOf(request, key) {
    const wanted = str(request.headers.get('x-mock-scenario')) || scenarios[key] || scenarios['*'];
    return SCENARIOS.includes(wanted) ? /** @type {TravelersMockScenario} */ (wanted) : undefined;
  }

  /**
   * Wrap a resolver: optional latency, forced scenario, `Reply` → problem document.
   * @param {string} key  endpoint key of the route
   * @param {(info: { request: Request, params: Record<string, any>, query: URLSearchParams }) => unknown} resolver
   * @param {boolean} [list]  the route answers a list (so the `empty` scenario applies)
   */
  function handle(key, resolver, list = false) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const { request } = info;
      const retry = { 'Retry-After': String(retryAfterSec) };
      const scenario = scenarioOf(request, key);
      if (scenario === 'server-error') {
        return problem(request, 500, 'INTERNAL_ERROR', 'The travelers service failed');
      }
      if (scenario === 'unavailable') {
        return problem(
          request,
          503,
          'SERVER_UNAVAILABLE',
          'The travelers service is down for maintenance',
          {},
          retry
        );
      }
      if (scenario === 'rate-limited') {
        return problem(
          request,
          429,
          'RATE_LIMITED',
          'Too many travelers requests',
          { retryAfter: retryAfterSec },
          retry
        );
      }
      try {
        if (scenario === 'empty' && list) {
          if (isUserRoute(key)) requireUser(request);
          return ok([]);
        }
        return await resolver({
          request,
          params: info.params,
          query: new URL(request.url).searchParams,
        });
      } catch (e) {
        if (e instanceof Reply) return problem(request, e.status, e.code, e.detail, e.extensions);
        throw e;
      }
    };
  }

  /** @param {string} key @returns {boolean} whether the route is under `/v1/me` (needs a login) */
  function isUserRoute(key) {
    return !PUBLIC_KEYS.includes(key);
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints
      .get(key, { id: '__id__', docId: '__docId__' })
      .replace('__id__', ':id')
      .replace('__docId__', ':docId');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /** @param {Request} request @returns {Promise<unknown>} the JSON body, `undefined` when absent */
  async function bodyOf(request) {
    try {
      return await request.json();
    } catch {
      return undefined;
    }
  }

  /** @param {Request} request @returns {Promise<Record<string, any>>} @throws {Reply} 422 when not an object */
  async function objectBody(request) {
    const body = await bodyOf(request);
    if (!isObject(body)) {
      throw invalid([fieldError('', 'type', 'The request body must be a JSON object')]);
    }
    return body;
  }

  /** @param {Request} request @throws {Reply} 401 without credentials */
  function requireUser(request) {
    if (requireAuth && !request.headers.get('authorization')) {
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in to manage saved travelers', {
        reason: 'unauthenticated',
      });
    }
  }

  // ── profiles ──

  /** @param {unknown} id @returns {TravelerProfile} @throws {Reply} 404 */
  function profileOf(id) {
    const hit = profiles().get(String(id));
    if (!hit) throw new Reply(404, 'NOT_FOUND', `Traveler ${String(id)} was not found`);
    return hit;
  }

  /** @param {string} airline @returns {{ airline: string, name: string, pattern: string }|undefined} */
  function programmeOf(airline) {
    return programmes.find((p) => String(p.airline).toUpperCase() === airline.toUpperCase());
  }

  /**
   * @param {Record<string, any>} account @param {string} pointer
   * @returns {Issue[]} what is wrong with one loyalty account
   */
  function loyaltyErrors(account, pointer) {
    /** @type {Issue[]} */
    const errors = [];
    if (!isObject(account))
      return [fieldError(pointer, 'type', 'A loyalty account must be an object')];
    const airline = str(account.airline);
    const number = str(account.number);
    if (!airline) errors.push(fieldError(`${pointer}/airline`, 'required', 'airline is required'));
    else if (!AIRLINE_RE.test(airline)) {
      errors.push(
        fieldError(`${pointer}/airline`, 'pattern', 'airline must be a 2-character code')
      );
    }
    if (!number) errors.push(fieldError(`${pointer}/number`, 'required', 'number is required'));
    if (airline && number && AIRLINE_RE.test(airline)) {
      const programme = programmeOf(airline);
      let matches = true;
      if (programme && programme.pattern) {
        try {
          matches = new RegExp(programme.pattern).test(number.replace(/\s+/g, '').toUpperCase());
        } catch {
          matches = true;
        }
      }
      if (!matches) {
        errors.push(
          fieldError(
            `${pointer}/number`,
            'pattern',
            `number is not a valid ${/** @type {any} */ (programme).name} membership number`
          )
        );
      }
    }
    return errors;
  }

  /**
   * @param {Record<string, any>} doc @param {string} pointer @param {boolean} partial
   * @returns {Issue[]} what is wrong with one travel document (a patch checks the given fields only)
   */
  function documentErrors(doc, pointer, partial) {
    if (!isObject(doc)) return [fieldError(pointer, 'type', 'A document must be an object')];
    /** @type {Issue[]} */
    const errors = [];
    const given = (/** @type {string} */ key) => Object.prototype.hasOwnProperty.call(doc, key);
    for (const key of ['type', 'number', 'issuingCountry', 'expiry']) {
      if ((!partial || given(key)) && !str(doc[key])) {
        errors.push(fieldError(`${pointer}/${key}`, 'required', `${key} is required`));
      }
    }
    if (str(doc.type) && !DOCUMENT_TYPES.includes(doc.type)) {
      errors.push(
        fieldError(`${pointer}/type`, 'enum', `type must be one of ${DOCUMENT_TYPES.join(', ')}`)
      );
    }
    for (const key of ['issuingCountry', 'nationality', 'birthCountry', 'validityCountry']) {
      if (str(doc[key]) && !COUNTRY_RE.test(doc[key])) {
        errors.push(
          fieldError(`${pointer}/${key}`, 'pattern', `${key} must be an ISO alpha-2 code`)
        );
      }
    }
    for (const key of ['expiry', 'issueDate']) {
      if (str(doc[key]) && !isDate(doc[key])) {
        errors.push(fieldError(`${pointer}/${key}`, 'date', `${key} must be a YYYY-MM-DD date`));
      }
    }
    return errors;
  }

  /**
   * @param {Record<string, any>} body @param {boolean} partial
   * @returns {Issue[]} what is wrong with a profile body (a patch checks the given fields only)
   */
  function profileErrors(body, partial) {
    /** @type {Issue[]} */
    const errors = [];
    const given = (/** @type {string} */ key) => Object.prototype.hasOwnProperty.call(body, key);
    for (const key of ['firstName', 'lastName', 'gender', 'dob']) {
      if ((!partial || given(key)) && !str(body[key])) {
        errors.push(fieldError(`/${key}`, 'required', `${key} is required`));
      }
    }
    if (str(body.gender) && !GENDERS.includes(body.gender)) {
      errors.push(fieldError('/gender', 'enum', `gender must be one of ${GENDERS.join(', ')}`));
    }
    if (str(body.dob)) {
      if (!isDate(body.dob))
        errors.push(fieldError('/dob', 'date', 'dob must be a YYYY-MM-DD date'));
      else if (body.dob > today())
        errors.push(fieldError('/dob', 'past', 'dob must not be in the future'));
    }
    if (str(body.type) && !PAX_TYPES.includes(body.type)) {
      errors.push(fieldError('/type', 'enum', `type must be one of ${PAX_TYPES.join(', ')}`));
    }
    if (str(body.nationality) && !COUNTRY_RE.test(body.nationality)) {
      errors.push(fieldError('/nationality', 'pattern', 'nationality must be an ISO alpha-2 code'));
    }
    if (given('documents') && body.documents !== null) {
      if (!Array.isArray(body.documents)) {
        errors.push(fieldError('/documents', 'type', 'documents must be a list'));
      } else {
        body.documents.forEach((doc, i) =>
          errors.push(...documentErrors(doc, `/documents/${i}`, false))
        );
      }
    }
    if (given('loyalty') && body.loyalty !== null) {
      if (!Array.isArray(body.loyalty)) {
        errors.push(fieldError('/loyalty', 'type', 'loyalty must be a list'));
      } else {
        if (body.loyalty.length > MAX_LOYALTY) {
          errors.push(
            fieldError('/loyalty', 'maxLength', `at most ${MAX_LOYALTY} loyalty accounts`)
          );
        }
        body.loyalty.forEach((a, i) => errors.push(...loyaltyErrors(a, `/loyalty/${i}`)));
      }
    }
    return errors;
  }

  /** @param {string} dob @returns {string} passenger type of a date of birth today */
  function typeFor(dob) {
    const age = ageOn(dob, today());
    if (age < 2) return 'INF';
    return age < 12 ? 'CHD' : 'ADT';
  }

  /**
   * Apply a (validated) body to a profile record: `null` clears a field, documents keep the id they
   * had on this profile and get a new one otherwise (ids are issued here, never by the client),
   * airline codes are upper‑cased, `updatedAt` is stamped.
   * @param {Record<string, any>} target @param {Record<string, any>} body
   */
  function assign(target, body) {
    const onFile = new Set(
      (Array.isArray(target.documents) ? target.documents : []).map((d) => d.id)
    );
    for (const [key, value] of Object.entries(body)) {
      if (READ_ONLY.includes(key)) continue;
      if (value === null || value === undefined) delete target[key];
      else target[key] = copy(value);
    }
    if (Array.isArray(target.documents)) {
      const kept = new Set();
      target.documents = target.documents.map((d) => {
        const own = str(d.id) && onFile.has(d.id) && !kept.has(d.id);
        const id = own ? d.id : newDocumentId();
        kept.add(id);
        return { ...d, id };
      });
    }
    if (Array.isArray(target.loyalty)) {
      target.loyalty = target.loyalty.map((a) => ({
        ...a,
        airline: String(a.airline).toUpperCase(),
      }));
    }
    if (!str(target.type) && isDate(target.dob)) target.type = typeFor(target.dob);
    target.isDefault = target.isDefault === true;
    target.updatedAt = iso(now());
  }

  /** Make `id` the only default profile (the first profile when `id` is gone). @param {string} [id] */
  function setDefault(id) {
    const collection = profiles();
    const chosen = id && collection.has(id) ? id : collection.keys().next().value;
    for (const p of collection.values()) p.isDefault = p.id === chosen;
  }

  /** @param {Record<string, any>} body @param {string} [exceptId] @throws {Reply} 409 for a person already saved */
  function rejectDuplicate(body, exceptId) {
    const key = personKey(body);
    for (const p of profiles().values()) {
      if (p.id !== exceptId && personKey(p) === key) {
        throw new Reply(409, 'CONFLICT', `${p.firstName} ${p.lastName} is already saved`, {
          existingId: p.id,
        });
      }
    }
  }

  /** @throws {Reply} 409 once the customer holds `maxProfiles` profiles */
  function rejectOverLimit() {
    if (profiles().size >= maxProfiles) {
      throw new Reply(409, 'CONFLICT', `No more than ${maxProfiles} travelers can be saved`, {
        limit: maxProfiles,
      });
    }
  }

  /**
   * Create a profile from a validated body.
   * @param {Record<string, any>} body
   * @returns {TravelerProfile}
   */
  function insert(body) {
    const collection = profiles();
    /** @type {Record<string, any>} */
    const record = { id: newProfileId(collection) };
    assign(record, body);
    collection.set(record.id, /** @type {TravelerProfile} */ (record));
    if (record.isDefault || ![...collection.values()].some((p) => p.isDefault))
      setDefault(record.id);
    return /** @type {TravelerProfile} */ (record);
  }

  // ── import ──

  /**
   * The travelers of a booking as domain travelers: from the `bookings` collection of the db (what
   * the booking routes created), else from `options.bookings`. The record may be a domain `Booking`
   * or an Amadeus flight order, bare or under `order` / `booking` / `data` / `raw`.
   * @param {string} bookingId
   * @returns {Record<string, any>[]|undefined} `undefined` for an unknown booking
   */
  function bookingTravelers(bookingId) {
    const stored = db.has('bookings') ? db.collection('bookings').get(bookingId) : undefined;
    const record =
      stored ||
      (Object.prototype.hasOwnProperty.call(bookingSeeds, bookingId)
        ? bookingSeeds[bookingId]
        : undefined);
    if (!isObject(record)) return undefined;
    const candidates = [record, record.order, record.booking, record.data, record.raw];
    const holder = candidates.find((c) => isObject(c) && Array.isArray(c.travelers));
    if (!holder) return [];
    const pricings = (Array.isArray(holder.flightOffers) ? holder.flightOffers : []).flatMap(
      (offer) =>
        isObject(offer) && Array.isArray(offer.travelerPricings) ? offer.travelerPricings : []
    );
    return holder.travelers.filter(isObject).map((t) => {
      const wire = isObject(t.name) || t.dateOfBirth !== undefined;
      return wire ? copy(fromTravelerRecord(t, pricings)) : copy(t);
    });
  }

  /**
   * What a booking traveler would be saved as: the fields a profile takes, without the documents
   * and loyalty accounts the profile routes would refuse (at most ten accounts). `null` for a
   * traveler who cannot be a `TravelerProfile` at all (no name, gender or date of birth).
   * @param {Record<string, any>} traveler
   * @returns {Record<string, any>|null}
   */
  function importBody(traveler) {
    /** @type {Record<string, any>} */
    const body = {};
    for (const [key, value] of Object.entries(traveler)) {
      if (!BOOKING_ONLY.includes(key) && !READ_ONLY.includes(key)) body[key] = value;
    }
    if (Array.isArray(body.documents)) {
      body.documents = body.documents.filter((d) => documentErrors(d, '', false).length === 0);
    } else delete body.documents;
    if (Array.isArray(body.loyalty)) {
      body.loyalty = body.loyalty
        .filter((a) => loyaltyErrors(a, '').length === 0)
        .slice(0, MAX_LOYALTY);
    } else delete body.loyalty;
    return profileErrors(body, false).length > 0 ? null : body;
  }

  /** @param {Record<string, any>} body @returns {TravelerProfile|undefined} the saved profile of the same person */
  function samePerson(body) {
    return [...profiles().values()].find((p) => personKey(p) === personKey(body));
  }

  /**
   * Save an import body: a profile of the same person is completed (documents by type + number,
   * loyalty by airline), anyone else becomes a new profile.
   * @param {Record<string, any>} body
   * @returns {{ profile: TravelerProfile, created: boolean }}
   */
  function importTraveler(body) {
    const existing = samePerson(body);
    if (!existing) return { profile: insert(body), created: true };
    /** @type {Record<string, any>} */
    const patch = {};
    const documents = Array.isArray(existing.documents) ? copy(existing.documents) : [];
    for (const doc of Array.isArray(body.documents) ? body.documents : []) {
      if (!documents.some((d) => d.type === doc.type && d.number === doc.number))
        documents.push(doc);
    }
    if (documents.length > 0) patch.documents = documents;
    const loyalty = Array.isArray(existing.loyalty) ? copy(existing.loyalty) : [];
    for (const account of Array.isArray(body.loyalty) ? body.loyalty : []) {
      const airline = String(account.airline).toUpperCase();
      if (!loyalty.some((a) => String(a.airline).toUpperCase() === airline)) loyalty.push(account);
    }
    if (loyalty.length > 0) patch.loyalty = loyalty.slice(0, MAX_LOYALTY);
    for (const key of ['nationality', 'email', 'phone', 'knownTravelerNumber', 'redressNumber']) {
      if (existing[key] === undefined && body[key] !== undefined) patch[key] = body[key];
    }
    assign(existing, patch);
    return { profile: existing, created: false };
  }

  // ── routes ──

  /** @type {import('msw').HttpHandler[]} */
  const routes = [];
  const registered = new Set();
  const table = endpoints.all();

  /**
   * Register the route of an endpoint key once (two keys overridden to one method + path share it).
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

  // The import route comes first so that no `:id` pattern can ever shadow it.
  route(
    'travelers.importFromBooking',
    async ({ request }) => {
      requireUser(request);
      const body = await objectBody(request);
      const bookingId = str(body.bookingId);
      if (!bookingId)
        throw invalid([fieldError('/bookingId', 'required', 'bookingId is required')]);
      const travelers = bookingTravelers(bookingId);
      if (!travelers) throw new Reply(404, 'NOT_FOUND', `Booking ${bookingId} was not found`);
      let chosen = travelers;
      if (body.select !== undefined && body.select !== null) {
        if (!Array.isArray(body.select) || body.select.some((s) => !str(s))) {
          throw invalid([fieldError('/select', 'type', 'select must be a list of traveler ids')]);
        }
        const wanted = body.select.map((s) => String(s).trim());
        const unknown = wanted.findIndex(
          (id) => !travelers.some((t) => t.id === id || t.slotId === id)
        );
        if (unknown >= 0) {
          throw invalid([
            fieldError(
              `/select/${unknown}`,
              'unknown',
              `Traveler ${wanted[unknown]} is not on booking ${bookingId}`
            ),
          ]);
        }
        chosen = travelers.filter((t) => wanted.includes(t.id) || wanted.includes(t.slotId));
      }
      const bodies = chosen.map(importBody).filter((body) => body !== null);
      // All or nothing: the limit is checked before the first profile is touched.
      const fresh = new Set(bodies.filter((body) => !samePerson(body)).map(personKey));
      if (profiles().size + fresh.size > maxProfiles) {
        throw new Reply(409, 'CONFLICT', `No more than ${maxProfiles} travelers can be saved`, {
          limit: maxProfiles,
        });
      }
      const results = bodies.map(importTraveler);
      return ok(copy(results.map((r) => r.profile)), 201, {
        bookingId,
        created: results.filter((r) => r.created).length,
        updated: results.filter((r) => !r.created).length,
        skipped: chosen.length - bodies.length,
      });
    },
    true
  );

  route(
    'travelers.list',
    ({ request }) => {
      requireUser(request);
      return ok(copy([...profiles().values()]));
    },
    true
  );

  route('travelers.create', async ({ request }) => {
    requireUser(request);
    const body = await objectBody(request);
    const errors = profileErrors(body, false);
    if (errors.length > 0) throw invalid(errors);
    rejectOverLimit();
    rejectDuplicate(body);
    return ok(copy(insert(body)), 201);
  });

  route('travelers.get', ({ request, params }) => {
    requireUser(request);
    return ok(copy(profileOf(params.id)));
  });

  route('travelers.update', async ({ request, params }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    const body = await objectBody(request);
    const errors = profileErrors(body, true);
    if (errors.length > 0) throw invalid(errors);
    rejectDuplicate({ ...profile, ...body }, profile.id);
    assign(profile, body);
    if (body.isDefault === true) setDefault(profile.id);
    return ok(copy(profile));
  });

  route('travelers.remove', ({ request, params }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    profiles().delete(profile.id);
    return new HttpResponse(null, { status: 204 });
  });

  route('travelers.setDefault', ({ request, params }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    setDefault(profile.id);
    profile.updatedAt = iso(now());
    return ok(copy(profile));
  });

  route('travelers.documents.add', async ({ request, params }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    const body = await objectBody(request);
    const errors = documentErrors(body, '', false);
    if (errors.length > 0) throw invalid(errors);
    const documents = Array.isArray(profile.documents) ? profile.documents : [];
    if (documents.some((d) => d.type === body.type && d.number === body.number)) {
      throw new Reply(409, 'CONFLICT', `This ${body.type} is already saved`);
    }
    /** @type {Record<string, any>} */
    const doc = {};
    for (const [key, value] of Object.entries(body)) {
      if (!READ_ONLY.includes(key) && value !== null) doc[key] = copy(value);
    }
    doc.id = newDocumentId();
    profile.documents = [...documents, /** @type {TravelDocument} */ (doc)];
    profile.updatedAt = iso(now());
    return ok(copy(profile), 201);
  });

  /** @param {TravelerProfile} profile @param {unknown} docId @returns {TravelDocument} @throws {Reply} 404 */
  function documentOf(profile, docId) {
    const hit = (Array.isArray(profile.documents) ? profile.documents : []).find(
      (d) => d.id === String(docId)
    );
    if (!hit) {
      throw new Reply(404, 'NOT_FOUND', `Document ${String(docId)} was not found on ${profile.id}`);
    }
    return hit;
  }

  route('travelers.documents.update', async ({ request, params }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    const doc = documentOf(profile, params.docId);
    const body = await objectBody(request);
    const errors = documentErrors(body, '', true);
    if (errors.length > 0) throw invalid(errors);
    for (const [key, value] of Object.entries(body)) {
      if (READ_ONLY.includes(key)) continue;
      if (value === null) delete (/** @type {Record<string, any>} */ (doc)[key]);
      else /** @type {Record<string, any>} */ (doc)[key] = copy(value);
    }
    profile.updatedAt = iso(now());
    return ok(copy(profile));
  });

  route('travelers.documents.remove', ({ request, params }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    const doc = documentOf(profile, params.docId);
    profile.documents = (profile.documents || []).filter((d) => d !== doc);
    profile.updatedAt = iso(now());
    return ok(copy(profile));
  });

  route('travelers.loyalty.add', async ({ request, params }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    const body = await objectBody(request);
    const errors = loyaltyErrors(body, '');
    if (errors.length > 0) throw invalid(errors);
    const airline = String(body.airline).trim().toUpperCase();
    const accounts = Array.isArray(profile.loyalty) ? profile.loyalty : [];
    const others = accounts.filter((a) => String(a.airline).toUpperCase() !== airline);
    if (others.length >= MAX_LOYALTY) {
      throw invalid([
        fieldError('/loyalty', 'maxLength', `at most ${MAX_LOYALTY} loyalty accounts`),
      ]);
    }
    const programme = programmeOf(airline);
    /** @type {import('../../types.js').LoyaltyAccount} */
    const account = { airline, number: String(body.number).trim() };
    const name = str(body.programme) || (programme ? programme.name : undefined);
    if (name) account.programme = name;
    const at = accounts.findIndex((a) => String(a.airline).toUpperCase() === airline);
    profile.loyalty =
      at >= 0 ? accounts.map((a, i) => (i === at ? account : a)) : [...accounts, account];
    profile.updatedAt = iso(now());
    return ok(copy(profile), 201);
  });

  route('travelers.loyalty.remove', ({ request, params, query }) => {
    requireUser(request);
    const profile = profileOf(params.id);
    const airline = str(query.get('airline'));
    if (!airline || !AIRLINE_RE.test(airline)) {
      throw invalid([
        {
          code: airline ? 'pattern' : 'required',
          detail: 'airline must be a 2-character airline code',
          source: { parameter: 'airline' },
        },
      ]);
    }
    const accounts = Array.isArray(profile.loyalty) ? profile.loyalty : [];
    const kept = accounts.filter((a) => String(a.airline).toUpperCase() !== airline.toUpperCase());
    if (kept.length === accounts.length) {
      throw new Reply(
        404,
        'NOT_FOUND',
        `No ${airline.toUpperCase()} loyalty account on ${profile.id}`
      );
    }
    profile.loyalty = kept;
    profile.updatedAt = iso(now());
    return ok(copy(profile));
  });

  // ── reference lists (public) ──

  route('travelers.loyalty.programmes', () => ok(copy(programmes)), true);

  route('travelers.options.assistanceCodes', () => ok(copy(ssrFixture)), true);

  route(
    'travelers.options.mealCodes',
    ({ query }) => {
      const airline = str(query.get('airline'));
      if (airline && !AIRLINE_RE.test(airline)) {
        throw invalid([
          {
            code: 'pattern',
            detail: 'airline must be a 2-character airline code',
            source: { parameter: 'airline' },
          },
        ]);
      }
      const code = airline ? airline.toUpperCase() : undefined;
      const rows = mealsFixture
        .filter((m) => !code || !Array.isArray(m.airlines) || m.airlines.includes(code))
        .map((m) => ({ code: m.code, label: m.label }));
      return ok(rows);
    },
    true
  );

  // Seed now, so that a file sharing the db sees the profiles before the first request.
  profiles();
  return routes;
}

/** Handlers of one default travelers backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
