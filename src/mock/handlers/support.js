/**
 * MSW handlers for the customer‑care backend behind `support` (docs/api/08-trips.md §2,
 * docs/BACKEND-MAPPING.md §2.10; every route is backend‑defined, none is Amadeus‑shaped).
 * `createHandlers(options)` returns the handlers of one stateful, in‑memory backend: the contact
 * options of a market (`market` query parameter, else `X-Market`, else the `default` entry) or of
 * a booking (`bookingId`: the priority line overlay of the fixture), the support tickets of the
 * signed‑in customer (create from JSON or multipart form data with files under `attachments` —
 * the line breaks of a multipart text field, which travel as CR LF, are stored as typed —, list by
 * status with cursor paging — most recently updated first —, read, reply, close),
 * callback requests and chat tokens. Tickets live in the `tickets` collection of the mock db
 * (`options.db`, else a private one), seeded once per db with three tickets (pending, resolved,
 * closed) unless records are there already; callbacks and the bookkeeping of this file live in
 * `support.*` collections. A new ticket is `open`; a customer reply re‑opens a `pending` or
 * `resolved` one (with `autoReply` an agent answers at once and the ticket becomes `pending`);
 * closing is idempotent; an `Idempotency-Key` seen before answers the first result again (`200`)
 * without creating anything. URLs are `baseUrl` + the path of `createEndpoints().get(key)`;
 * successes answer `{ data, meta? }` envelopes with the shapes of `src/types.js` (`201` for a
 * created ticket, message or callback), failures RFC 9457 `application/problem+json` documents
 * `{ type, title, status, detail, code, requestId }`.
 *
 * Error scenarios: the ticket routes without an `Authorization` header answer `401
 * UNAUTHENTICATED` (unless `requireAuth: false`); an unknown ticket, or the booking id
 * `bkg_missing` on any route that takes one, answers `404 NOT_FOUND`; an invalid body or parameter
 * answers `422 VALIDATION_FAILED` with `errors[]` (`source.pointer` / `source.parameter` names the
 * field — a missing subject, an unknown status or cursor, a booking id that is neither a string
 * nor a number, a malformed phone (E.164: 7 to 15 digits in all), a `preferredTime` that names no
 * real instant (31 November), lies in the past or more than `maxDaysAhead` days ahead, more than
 * `limits.maxFiles` attachments, a file that is empty, larger than `limits.maxFileBytes` or of a
 * type outside `limits.types` — a part without a media type of its own is judged by the extension
 * of its name —, files larger than `limits.maxTotalBytes` together); a reply to a closed ticket
 * (`reason: 'ticket_closed'`), a callback where the market offers none (`callback_unavailable`)
 * or while one is still scheduled for the same number (`callback_pending`, with `callbackId`) and
 * a chat token where the market has no chat (`chat_unavailable`) answer `409 CONFLICT`;
 * `options.scenarios` (endpoint key or `'*'` → scenario) or the request header `X-Mock-Scenario`
 * select `server-error` (500), `unavailable` (503 + `Retry-After`), `rate-limited` (429 +
 * `Retry-After`) or `empty` (an empty ticket list; ignored by the other routes). Dev / test only:
 * no module‑level mutable state (everything lives in the db of one `createHandlers()` call), it
 * never stores the uploaded bytes and is never imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { createMockDb, isMockDb } from '../db.js';
import contactFixture from '../fixtures/support/contact-options.json';
import ticketsFixture from '../fixtures/support/tickets.json';
import callbackFixture from '../fixtures/support/callback.json';
import chatFixture from '../fixtures/support/chat.json';

/** @typedef {import('../../types.js').Ticket} Ticket */
/** @typedef {import('../../types.js').Issue} Issue */

/** @typedef {'server-error'|'unavailable'|'rate-limited'|'empty'} SupportMockScenario */

/**
 * Contact options of one market, as `support.contactOptions` answers them.
 * @typedef {{ phone?: string, hours?: string, chat: boolean, whatsapp?: string, email?: string, callback: boolean }} MockContactOptions
 */

/**
 * Options of `createHandlers`.
 * @typedef {Object} SupportMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`); stamps messages and
 *   `updatedAt`, dates callbacks and chat tokens.
 * @property {boolean} [requireAuth]  Answer `401` on the ticket routes without an `Authorization`
 *   header (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db).
 * @property {Ticket[]} [tickets]  Tickets seeded instead of the fixture (`[]`: none).
 * @property {Record<string, MockContactOptions>} [contactOptions]  Market code (upper case) →
 *   contact options, with a `default` entry for every other market (default: the fixture).
 * @property {Partial<MockContactOptions>} [bookingContact]  What a `bookingId` changes in the
 *   options of its market (default: the fixture's priority line, which also offers a callback).
 * @property {{ maxFiles?: number, maxFileBytes?: number, maxTotalBytes?: number, types?: string[] }} [limits]
 *   Attachment limits (default: 5 files, 10 MiB each, 25 MiB together; JPEG, PNG, GIF, WebP, HEIC,
 *   PDF and plain text — the defaults of the SDK).
 * @property {{ etaMinutes?: number, maxDaysAhead?: number }} [callback]  When an agent calls back
 *   without a preferred time, and how far ahead one may be asked for (default: the fixture).
 * @property {{ provider?: string, ttlSec?: number }} [chat]  Chat vendor and lifetime of a token
 *   (default: the fixture).
 * @property {boolean|string} [autoReply]  Append an agent message (this text, or a stock
 *   acknowledgement for `true`) after every customer message and leave the ticket `pending`.
 * @property {number} [pageSize]  Tickets per page when the request names no `limit` (default `20`).
 * @property {Record<string, SupportMockScenario>} [scenarios]  Endpoint key
 *   (`'support.tickets.list'`) or `'*'` → scenario forced on that route.
 * @property {number} [retryAfterSec]  `Retry-After` of the `unavailable` / `rate-limited`
 *   scenarios (default `1`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const ATTACHMENT_BASE_URL = 'https://cdn.ota.com/support/attachments';
const COLLECTION = 'tickets';
const META = 'support.meta';
const ORDER = 'support.order';
const CALLBACKS = 'support.callbacks';
const REPLAYS = 'support.idempotency';
const MISSING_BOOKING = 'bkg_missing';
const SCENARIOS = Object.freeze(['server-error', 'unavailable', 'rate-limited', 'empty']);
const STATUSES = Object.freeze(['open', 'pending', 'resolved', 'closed']);
const PHONE_TYPES = Object.freeze(['mobile', 'landline', 'fax']);
const TICKET_KEYS = Object.freeze([
  'support.tickets.create',
  'support.tickets.list',
  'support.tickets.get',
  'support.tickets.reply',
  'support.tickets.close',
]);
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const MAX_CATEGORY_LENGTH = 64;
const MAX_SUBJECT_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 5000;
const MAX_TOPIC_LENGTH = 200;
const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMITS = Object.freeze({
  maxFiles: 5,
  maxFileBytes: 10 * MIB,
  maxTotalBytes: 25 * MIB,
  types: Object.freeze([
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/heic',
    'application/pdf',
    'text/plain',
  ]),
});
/** Media type of an uploaded file that came without one, by the extension of its name. */
const EXTENSION_TYPES = Object.freeze({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
  txt: 'text/plain',
});
const AUTO_REPLY_TEXT = 'Thanks for getting in touch. An agent will reply here shortly.';
const MARKET_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;
const DIAL_CODE_RE = /^\+?[1-9]\d{0,2}$/;
const NATIONAL_NUMBER_RE = /^\d{4,14}$/;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;
const MIN_PHONE_DIGITS = 7;
const MAX_PHONE_DIGITS = 15;
const ATTACHMENT_ID_RE = /\/attachments\/(att_\d+)\//;

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  INTERNAL_ERROR: 'Internal server error',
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

/** @param {unknown} v @returns {number|undefined} a positive integer */
function positiveInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {unknown} v @returns {number} epoch ms of a timestamp, `0` when unreadable */
function time(v) {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Epoch ms of an ISO‑8601 timestamp with a UTC offset that names a real instant (a day its month
 * has, an hour up to 23, an offset within a day); `NaN` for anything else — `Date.parse` alone
 * would roll 31 November over into December.
 * @param {unknown} v
 * @returns {number}
 */
function instant(v) {
  const m = typeof v === 'string' ? DATE_TIME_RE.exec(v.trim()) : null;
  if (!m) return NaN;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return NaN;
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return NaN;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return NaN;
  return Date.parse(String(v).trim());
}

/**
 * The media type of an uploaded file: its own (parameters dropped), else the one the extension of
 * its name stands for.
 * @param {string} name @param {unknown} type
 * @returns {string} `''` when unknown
 */
function mediaTypeOf(name, type) {
  const own = String(type || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  // a part without a Content-Type reads as application/octet-stream: go by the name instead
  if (own && own !== 'application/octet-stream') return own;
  const dot = name.lastIndexOf('.');
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(EXTENSION_TYPES, extension)
    ? EXTENSION_TYPES[extension]
    : own;
}

/**
 * One entry of a problem's `errors[]`.
 * @param {string} pointer  JSON pointer into the body (`/phone`), or a query parameter name
 * @param {string} code @param {string} detail
 * @param {'pointer'|'parameter'} [kind]
 * @returns {Issue}
 */
function fieldError(pointer, code, detail, kind = 'pointer') {
  return { code, detail, source: { [kind]: pointer } };
}

/**
 * Create the MSW handlers of one stateful, in‑memory support backend. Effects: none until a
 * request is handled; then the `tickets` collection of the db is seeded once and only in‑memory
 * state of that db changes (and a timer runs when `delayMs` is set).
 * @param {SupportMockOptions} [options]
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
  const seeds = Array.isArray(o.tickets) ? o.tickets : ticketsFixture;
  /** @type {Record<string, MockContactOptions>} */
  const markets = copy(isObject(o.contactOptions) ? o.contactOptions : contactFixture.markets);
  /** @type {Partial<MockContactOptions>} */
  const bookingContact = copy(
    isObject(o.bookingContact) ? o.bookingContact : contactFixture.booking
  );
  const givenLimits = isObject(o.limits) ? o.limits : {};
  const limits = {
    maxFiles: positiveInt(givenLimits.maxFiles) ?? DEFAULT_LIMITS.maxFiles,
    maxFileBytes: positiveInt(givenLimits.maxFileBytes) ?? DEFAULT_LIMITS.maxFileBytes,
    maxTotalBytes: positiveInt(givenLimits.maxTotalBytes) ?? DEFAULT_LIMITS.maxTotalBytes,
    types: Array.isArray(givenLimits.types)
      ? givenLimits.types.map((t) => String(t).toLowerCase())
      : [...DEFAULT_LIMITS.types],
  };
  const givenCallback = isObject(o.callback) ? o.callback : {};
  const etaMinutes = positiveInt(givenCallback.etaMinutes) ?? callbackFixture.etaMinutes;
  const maxDaysAhead = positiveInt(givenCallback.maxDaysAhead) ?? callbackFixture.maxDaysAhead;
  const givenChat = isObject(o.chat) ? o.chat : {};
  const chatProvider = str(givenChat.provider) || chatFixture.provider;
  const chatTtlSec = positiveInt(givenChat.ttlSec) ?? chatFixture.ttlSec;
  const autoReply = o.autoReply === true ? AUTO_REPLY_TEXT : str(o.autoReply);
  const pageSize = Math.min(positiveInt(o.pageSize) ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const scenarios = isObject(o.scenarios) ? { ...o.scenarios } : {};
  const retryAfterSec =
    typeof o.retryAfterSec === 'number' && o.retryAfterSec >= 0 ? o.retryAfterSec : 1;
  let requestSeq = 0;

  // ── state: the tickets, in the shared db ──

  /**
   * The ticket collection, seeded once per db (again after `db.reset()`) and only while it is
   * empty, so records another file or a test put there are never replaced.
   * @returns {Map<string, Ticket>}
   */
  function tickets() {
    const collection = db.collection(COLLECTION);
    const meta = db.collection(META);
    if (!meta.get('seeded')) {
      meta.set('seeded', true);
      if (collection.size === 0) {
        for (const seed of seeds) {
          if (!isObject(seed)) continue;
          const record = copy(seed);
          record.id = str(record.id) || newTicketId(collection);
          record.status = STATUSES.includes(record.status) ? record.status : 'open';
          record.messages = Array.isArray(record.messages) ? record.messages : [];
          if (!str(record.updatedAt)) record.updatedAt = iso(now());
          collection.set(record.id, record);
        }
      }
    }
    return collection;
  }

  /** @param {Map<string, Ticket>} collection @returns {string} an unused ticket id */
  function newTicketId(collection) {
    let id = db.nextId('tkt');
    while (collection.has(id)) id = db.nextId('tkt');
    return id;
  }

  /** @returns {string} a message id no stored ticket uses */
  function newMessageId() {
    const used = new Set();
    for (const t of tickets().values()) {
      for (const m of Array.isArray(t.messages) ? t.messages : []) if (m && m.id) used.add(m.id);
    }
    let id = db.nextId('msg');
    while (used.has(id)) id = db.nextId('msg');
    return id;
  }

  /** @returns {string} an attachment id no stored message refers to */
  function newAttachmentId() {
    const used = new Set();
    for (const t of tickets().values()) {
      for (const m of Array.isArray(t.messages) ? t.messages : []) {
        for (const a of m && Array.isArray(m.attachments) ? m.attachments : []) {
          const hit = ATTACHMENT_ID_RE.exec(String(a));
          if (hit) used.add(hit[1]);
        }
      }
    }
    let id = db.nextId('att');
    while (used.has(id)) id = db.nextId('att');
    return id;
  }

  /** Remember that `id` was just written, so it sorts first among tickets of the same instant. */
  function touch(id) {
    const meta = db.collection(META);
    const seq = (meta.get('touch') || 0) + 1;
    meta.set('touch', seq);
    db.collection(ORDER).set(id, seq);
  }

  /** @returns {Ticket[]} every ticket, most recently updated first */
  function sorted() {
    const order = db.collection(ORDER);
    return [...tickets().values()].sort(
      (a, b) =>
        time(b.updatedAt) - time(a.updatedAt) || (order.get(b.id) || 0) - (order.get(a.id) || 0)
    );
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
   * `{ data, meta? }` envelope.
   * @param {unknown} data @param {number} [status] @param {Record<string, unknown>} [meta]
   * @param {Record<string, string>} [headers]
   */
  function ok(data, status = 200, meta, headers) {
    return HttpResponse.json(meta ? { data, meta } : { data }, { status, headers });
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
   * @returns {SupportMockScenario|undefined}
   */
  function scenarioOf(request, key) {
    const wanted = str(request.headers.get('x-mock-scenario')) || scenarios[key] || scenarios['*'];
    return SCENARIOS.includes(wanted) ? /** @type {SupportMockScenario} */ (wanted) : undefined;
  }

  /**
   * Wrap a resolver: optional latency, forced scenario, `Reply` → problem document.
   * @param {string} key  endpoint key of the route
   * @param {(info: { request: Request, params: Record<string, any>, query: URLSearchParams }) => unknown} resolver
   */
  function handle(key, resolver) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const { request } = info;
      const retry = { 'Retry-After': String(retryAfterSec) };
      const scenario = scenarioOf(request, key);
      if (scenario === 'server-error') {
        return problem(request, 500, 'INTERNAL_ERROR', 'The support service failed');
      }
      if (scenario === 'unavailable') {
        return problem(
          request,
          503,
          'SERVER_UNAVAILABLE',
          'The support service is down for maintenance',
          {},
          retry
        );
      }
      if (scenario === 'rate-limited') {
        return problem(
          request,
          429,
          'RATE_LIMITED',
          'Too many support requests',
          { retryAfter: retryAfterSec },
          retry
        );
      }
      try {
        if (TICKET_KEYS.includes(key)) requireUser(request);
        if (scenario === 'empty' && key === 'support.tickets.list') {
          return ok([], 200, { hasMore: false, total: 0 });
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

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints.get(key, { id: '__id__' }).replace('__id__', ':id');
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
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in to use support tickets', {
        reason: 'unauthenticated',
      });
    }
  }

  /**
   * @param {unknown} value
   * @returns {string|undefined} the booking id (`undefined` when absent or blank)
   * @throws {Reply} 422 for anything but a string or a number, 404 for `bkg_missing`
   */
  function bookingOf(value) {
    if (
      value !== undefined &&
      value !== null &&
      typeof value !== 'string' &&
      !(typeof value === 'number' && Number.isFinite(value))
    ) {
      throw invalid([fieldError('/bookingId', 'type', 'bookingId must be a string')]);
    }
    const id = typeof value === 'number' ? String(value) : str(value);
    if (id === MISSING_BOOKING) {
      throw new Reply(404, 'NOT_FOUND', `Booking ${MISSING_BOOKING} was not found`);
    }
    return id;
  }

  /**
   * The first result of a request that carries an `Idempotency-Key` seen before on this route.
   * @param {Request} request @param {string} scope
   * @returns {{ key: string|undefined, seen: any }}
   */
  function replayOf(request, scope) {
    const header = str(request.headers.get('idempotency-key'));
    const key = header ? `${scope}:${header}` : undefined;
    return { key, seen: key ? db.collection(REPLAYS).get(key) : undefined };
  }

  /** @param {string|undefined} key @param {unknown} value */
  function remember(key, value) {
    if (key) db.collection(REPLAYS).set(key, value);
  }

  // ── contact options ──

  /**
   * The contact options of the market a request is for, with the booking overlay when it names a
   * booking.
   * @param {Request} request @param {unknown} market @param {string|undefined} bookingId
   * @returns {MockContactOptions}
   */
  function contactFor(request, market, bookingId) {
    const code = (str(market) || str(request.headers.get('x-market')) || '').toUpperCase();
    const base =
      (code && Object.prototype.hasOwnProperty.call(markets, code) && markets[code]) ||
      markets.default ||
      {};
    /** @type {MockContactOptions} */
    const out = { chat: false, callback: false, ...copy(base) };
    return bookingId ? { ...out, ...copy(bookingContact) } : out;
  }

  // ── ticket messages ──

  /** @param {string} type @returns {boolean} whether the limits accept this media type */
  function typeAllowed(type) {
    if (limits.types.includes('*') || limits.types.includes('*/*')) return true;
    if (!type) return false;
    return limits.types.some(
      (a) => a === type || (a.endsWith('/*') && type.startsWith(a.slice(0, -1)))
    );
  }

  /**
   * The fields and files of a ticket message: multipart form data (files under `attachments`) or
   * a JSON object (whose `attachments`, when present, are references kept as they are).
   * @param {Request} request
   * @returns {Promise<{ fields: Record<string, any>, attachments: string[] }>}
   * @throws {Reply} 422 for an unreadable body or attachments beyond the limits
   */
  async function messageBody(request) {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    /** @type {Issue[]} */
    const errors = [];
    if (!contentType.includes('multipart/form-data')) {
      const fields = await objectBody(request);
      /** @type {string[]} */
      let refs = [];
      if (fields.attachments !== undefined && fields.attachments !== null) {
        if (!Array.isArray(fields.attachments) || fields.attachments.some((a) => !str(a))) {
          errors.push(
            fieldError('/attachments', 'type', 'attachments must be a list of file references')
          );
        } else if (fields.attachments.length > limits.maxFiles) {
          errors.push(
            fieldError(
              '/attachments',
              'max_files',
              `At most ${limits.maxFiles} files can be attached`
            )
          );
        } else {
          refs = fields.attachments.map((a) => String(a).trim());
        }
      }
      if (errors.length > 0) throw invalid(errors);
      return { fields, attachments: refs };
    }

    /** @type {FormData} */
    let form;
    try {
      form = await request.formData();
    } catch {
      throw invalid([fieldError('', 'type', 'The multipart body could not be read')]);
    }
    /** @type {Record<string, any>} */
    const fields = {};
    /** @type {{ name: string, size: number, type: string }[]} */
    const files = [];
    for (const [key, value] of form.entries()) {
      // a multipart encoder writes every line break of a field as CR LF: read it back as typed
      if (typeof value === 'string') fields[key] = value.replace(/\r\n?/g, '\n');
      else if (key === 'attachments') {
        const name = str(value.name) || `attachment-${files.length + 1}`;
        files.push({ name, size: value.size, type: mediaTypeOf(name, value.type) });
      } else {
        errors.push(fieldError(`/${key}`, 'type', `${key} must not be a file`));
      }
    }
    if (files.length > limits.maxFiles) {
      errors.push(
        fieldError('/attachments', 'max_files', `At most ${limits.maxFiles} files can be attached`)
      );
    }
    let total = 0;
    files.forEach((file, i) => {
      total += file.size;
      if (file.size === 0) {
        errors.push(fieldError(`/attachments/${i}`, 'file_empty', `${file.name} is empty`));
      } else if (file.size > limits.maxFileBytes) {
        errors.push(
          fieldError(
            `/attachments/${i}`,
            'file_size',
            `${file.name} is larger than ${limits.maxFileBytes} bytes`
          )
        );
      }
      if (!typeAllowed(file.type)) {
        errors.push(
          fieldError(
            `/attachments/${i}`,
            'file_type',
            `${file.name} is of a type that cannot be attached`
          )
        );
      }
    });
    if (total > limits.maxTotalBytes) {
      errors.push(
        fieldError(
          '/attachments',
          'total_size',
          `The attachments are larger than ${limits.maxTotalBytes} bytes together`
        )
      );
    }
    if (errors.length > 0) throw invalid(errors);
    return {
      fields,
      attachments: files.map(
        (file) => `${ATTACHMENT_BASE_URL}/${newAttachmentId()}/${encodeURIComponent(file.name)}`
      ),
    };
  }

  /**
   * A text field of a body.
   * @param {Record<string, any>} body @param {string} name @param {number} max
   * @param {boolean} required @param {Issue[]} errors
   * @returns {string|undefined}
   */
  function textOf(body, name, max, required, errors) {
    const value = body[name];
    if (value === undefined || value === null || value === '') {
      if (required) errors.push(fieldError(`/${name}`, 'required', `${name} is required`));
      return undefined;
    }
    const text = str(value);
    if (!text) {
      errors.push(fieldError(`/${name}`, 'type', `${name} must be a non-empty string`));
      return undefined;
    }
    if (text.length > max) {
      errors.push(
        fieldError(`/${name}`, 'max_length', `${name} must be at most ${max} characters`)
      );
      return undefined;
    }
    return text;
  }

  /**
   * Append a message to a ticket and stamp the ticket.
   * @param {Ticket} ticket @param {'user'|'agent'} from @param {string} text
   * @param {string[]} [attachments]
   */
  function addMessage(ticket, from, text, attachments) {
    const at = iso(now());
    /** @type {Ticket['messages'][number]} */
    const message = { id: newMessageId(), from, text, at };
    if (attachments && attachments.length > 0) message.attachments = attachments;
    ticket.messages.push(message);
    ticket.updatedAt = at;
    touch(ticket.id);
  }

  /** @param {unknown} id @returns {Ticket} @throws {Reply} 404 */
  function ticketOf(id) {
    const hit = tickets().get(String(id));
    if (!hit) throw new Reply(404, 'NOT_FOUND', `Ticket ${String(id)} was not found`);
    return hit;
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
   */
  function route(key, resolver) {
    const method = table[key].method.toLowerCase();
    const pattern = url(key);
    const id = `${method} ${pattern}`;
    if (registered.has(id)) return;
    registered.add(id);
    routes.push(http[method](pattern, handle(key, resolver)));
  }

  route('support.contactOptions', ({ request, query }) => {
    const market = query.get('market');
    if (market !== null && !MARKET_RE.test(market.trim())) {
      throw invalid([fieldError('market', 'format', 'market must be a market code', 'parameter')]);
    }
    const bookingId = bookingOf(query.get('bookingId'));
    return ok(contactFor(request, market, bookingId));
  });

  route('support.tickets.create', async ({ request }) => {
    const { key, seen } = replayOf(request, 'ticket');
    if (seen && tickets().has(seen)) return ok(copy(tickets().get(seen)));
    const { fields, attachments } = await messageBody(request);
    /** @type {Issue[]} */
    const errors = [];
    const category = textOf(fields, 'category', MAX_CATEGORY_LENGTH, true, errors);
    const subject = textOf(fields, 'subject', MAX_SUBJECT_LENGTH, true, errors);
    const message = textOf(fields, 'message', MAX_MESSAGE_LENGTH, true, errors);
    if (errors.length > 0) throw invalid(errors);
    const bookingId = bookingOf(fields.bookingId);
    const collection = tickets();
    /** @type {Ticket} */
    const ticket = {
      id: newTicketId(collection),
      subject: /** @type {string} */ (subject),
      category: /** @type {string} */ (category),
      status: 'open',
      ...(bookingId ? { bookingId } : {}),
      messages: [],
      updatedAt: iso(now()),
    };
    collection.set(ticket.id, ticket);
    addMessage(ticket, 'user', /** @type {string} */ (message), attachments);
    if (autoReply) {
      addMessage(ticket, 'agent', autoReply);
      ticket.status = 'pending';
    }
    remember(key, ticket.id);
    return ok(copy(ticket), 201);
  });

  route('support.tickets.list', ({ query }) => {
    /** @type {Issue[]} */
    const errors = [];
    const status = query.get('status');
    if (status !== null && !STATUSES.includes(status)) {
      errors.push(
        fieldError('status', 'enum', `status must be one of ${STATUSES.join(', ')}`, 'parameter')
      );
    }
    let limit = pageSize;
    if (query.get('limit') !== null) {
      const wanted = Number(query.get('limit'));
      if (!Number.isInteger(wanted) || wanted < 1 || wanted > MAX_PAGE_SIZE) {
        errors.push(
          fieldError(
            'limit',
            'range',
            `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`,
            'parameter'
          )
        );
      } else {
        limit = wanted;
      }
    }
    const rows = sorted().filter((t) => status === null || t.status === status);
    const cursor = query.get('cursor');
    let start = 0;
    if (cursor !== null) {
      const at = rows.findIndex((t) => t.id === cursor);
      if (at < 0) errors.push(fieldError('cursor', 'invalid', 'cursor is not valid', 'parameter'));
      else start = at + 1;
    }
    if (errors.length > 0) throw invalid(errors);
    const page = rows.slice(start, start + limit);
    const hasMore = start + limit < rows.length;
    return ok(copy(page), 200, {
      ...(hasMore ? { cursor: page[page.length - 1].id } : {}),
      hasMore,
      total: rows.length,
    });
  });

  route('support.tickets.get', ({ params }) => ok(copy(ticketOf(params.id))));

  route('support.tickets.reply', async ({ request, params }) => {
    const ticket = ticketOf(params.id);
    const { key, seen } = replayOf(request, `reply:${ticket.id}`);
    if (seen) return ok(copy(ticket));
    const { fields, attachments } = await messageBody(request);
    /** @type {Issue[]} */
    const errors = [];
    const message = textOf(fields, 'message', MAX_MESSAGE_LENGTH, true, errors);
    if (errors.length > 0) throw invalid(errors);
    if (ticket.status === 'closed') {
      throw new Reply(409, 'CONFLICT', `Ticket ${ticket.id} is closed and cannot be answered`, {
        reason: 'ticket_closed',
        ticketId: ticket.id,
      });
    }
    addMessage(ticket, 'user', /** @type {string} */ (message), attachments);
    ticket.status = 'open';
    if (autoReply) {
      addMessage(ticket, 'agent', autoReply);
      ticket.status = 'pending';
    }
    remember(key, true);
    return ok(copy(ticket), 201);
  });

  route('support.tickets.close', ({ params }) => {
    const ticket = ticketOf(params.id);
    if (ticket.status !== 'closed') {
      ticket.status = 'closed';
      ticket.updatedAt = iso(now());
      touch(ticket.id);
    }
    return ok(copy(ticket));
  });

  route('support.callback.request', async ({ request }) => {
    const callbacks = db.collection(CALLBACKS);
    const { key, seen } = replayOf(request, 'callback');
    if (seen && callbacks.has(seen)) {
      const first = callbacks.get(seen);
      return ok({ id: first.id, eta: first.eta });
    }
    const body = await objectBody(request);
    /** @type {Issue[]} */
    const errors = [];
    const phone = isObject(body.phone) ? body.phone : null;
    const countryCode = phone ? String(phone.countryCode ?? '').trim() : '';
    const number = phone ? String(phone.number ?? '').replace(/[\s().-]/g, '') : '';
    const digits = countryCode.replace(/^\+/, '').length + number.length;
    if (body.phone === undefined || body.phone === null) {
      errors.push(fieldError('/phone', 'required', 'phone is required'));
    } else if (
      !phone ||
      !DIAL_CODE_RE.test(countryCode) ||
      !NATIONAL_NUMBER_RE.test(number) ||
      digits < MIN_PHONE_DIGITS ||
      digits > MAX_PHONE_DIGITS
    ) {
      errors.push(
        fieldError(
          '/phone',
          'format',
          `phone must be { countryCode, number } with ${MIN_PHONE_DIGITS} to ${MAX_PHONE_DIGITS} digits in all`
        )
      );
    } else if (
      phone.type !== undefined &&
      phone.type !== null &&
      !PHONE_TYPES.includes(phone.type)
    ) {
      errors.push(
        fieldError('/phone/type', 'enum', `phone.type must be one of ${PHONE_TYPES.join(', ')}`)
      );
    }
    /** @type {number|undefined} */
    let preferred;
    if (body.preferredTime !== undefined && body.preferredTime !== null) {
      const at = instant(body.preferredTime);
      if (!Number.isFinite(at)) {
        errors.push(
          fieldError(
            '/preferredTime',
            'format',
            'preferredTime must be an ISO-8601 timestamp with a UTC offset'
          )
        );
      } else if (at <= now()) {
        errors.push(fieldError('/preferredTime', 'past', 'preferredTime must be in the future'));
      } else if (at > now() + maxDaysAhead * DAY_MS) {
        errors.push(
          fieldError(
            '/preferredTime',
            'too_far',
            `preferredTime must be within the next ${maxDaysAhead} days`
          )
        );
      } else {
        preferred = at;
      }
    }
    const topic = textOf(body, 'topic', MAX_TOPIC_LENGTH, false, errors);
    if (errors.length > 0) throw invalid(errors);
    const bookingId = bookingOf(body.bookingId);
    if (!contactFor(request, body.market, bookingId).callback) {
      throw new Reply(409, 'CONFLICT', 'Callbacks are not available in this market', {
        reason: 'callback_unavailable',
      });
    }
    const dial = `${countryCode.replace(/^\+/, '')}${number}`;
    for (const pending of callbacks.values()) {
      if (pending.dial === dial && time(pending.eta) > now()) {
        throw new Reply(409, 'CONFLICT', 'A callback is already scheduled for this number', {
          reason: 'callback_pending',
          callbackId: pending.id,
        });
      }
    }
    let id = db.nextId('cb');
    while (callbacks.has(id)) id = db.nextId('cb');
    const record = {
      id,
      eta: iso(preferred ?? now() + etaMinutes * 60 * 1000),
      dial,
      phone: { countryCode, number, ...(phone && phone.type ? { type: phone.type } : {}) },
      ...(bookingId ? { bookingId } : {}),
      ...(topic ? { topic } : {}),
      status: 'scheduled',
      createdAt: iso(now()),
    };
    callbacks.set(id, record);
    remember(key, id);
    return ok({ id: record.id, eta: record.eta }, 201);
  });

  route('support.chat.token', async ({ request }) => {
    const body = await bodyOf(request);
    if (body !== undefined && body !== null && !isObject(body)) {
      throw invalid([fieldError('', 'type', 'The request body must be a JSON object')]);
    }
    const given = isObject(body) ? body : {};
    const bookingId = bookingOf(given.bookingId);
    if (!contactFor(request, given.market, bookingId).chat) {
      throw new Reply(409, 'CONFLICT', 'Live chat is not available in this market', {
        reason: 'chat_unavailable',
      });
    }
    const serial = db.nextId('chat').replace('chat_', '');
    const audience = request.headers.get('authorization') ? 'user' : 'visitor';
    return ok(
      {
        token: `mock-chat-${audience}-${serial}-${now().toString(36)}`,
        provider: chatProvider,
        expiresAt: iso(now() + chatTtlSec * 1000),
      },
      200,
      undefined,
      { 'Cache-Control': 'no-store' }
    );
  });

  return routes;
}

/** Handlers of a default support backend (`https://api.ota.com`, fixtures, no latency). */
export const handlers = createHandlers();
