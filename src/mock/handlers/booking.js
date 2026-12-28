/**
 * MSW handlers for the booking routes of the OTA backend (docs/api/07-booking.md §1,
 * docs/BACKEND-MAPPING.md §2.7, §4 C‑27 … C‑32): the Amadeus‑shaped order routes this file owns —
 * `POST /v1/booking/flight-orders` (create and hold), `GET` / `PATCH` / `DELETE
 * /v1/booking/flight-orders/{id}`, `POST …/{id}/issuance` and `GET …/by-reference` — and the
 * OTA‑defined `booking.*` routes: `GET /v1/bookings/{id}/documents`, `…/documents/{type}`,
 * `POST …/resend`, `GET …/timeline`, `GET …/stream` and `GET /v1/itineraries/{id}/hold-options`.
 * `createHandlers(options)` returns the handlers of one stateful backend. Behaviour:
 *
 * - **create** answers `order-created.json` — `order-held.json` for a hold body (`meta.mode ===
 *   'hold'`, or a `data.ticketingAgreement` when no mode is given) — as the facade wraps it: `{ data,
 *   dictionaries, included?, meta: { reference, createdAt, officeTz, availableActions,
 *   holdExpiresAt? } }`. An order for another trip or party than the fixture's carries the offers,
 *   travelers, contacts and remarks that were sent. Every order gets its own id and record locators
 *   (the first fixture trip of each kind keeps the fixture's), its creation date and ticketing deadline are
 *   stamped from the backend clock (office time, Asia/Kolkata), and it is stored in
 *   `db.collection('bookings')` as `{ id, order, status, polls, createdAt }` (`status`: `created` |
 *   `held` | `ticketed` | `partially_ticketed` | `failed` | `cancelled`; plus `reference`, `mode`,
 *   `events` and what the envelope needs). A replay with the same `Idempotency-Key` answers the same
 *   order and creates nothing.
 * - **get** counts a poll; a `created` order becomes `ticketed` on its second poll
 *   (`options.ticketAfterPolls`) and is then answered as `order-ticketed.json` (tickets for every
 *   traveler, the fare rules of the fixture trip). A held order stays held until it is issued.
 * - **issuance** tickets the order at once and answers it as `issuance.json`; **patch** merges
 *   travelers (by id), contacts, remarks and traveler pricings; **delete** answers `204`, keeps the
 *   record as `cancelled` for the trips routes and makes the order routes answer `404` from then on.
 *   A record another handlers file marked `cancelled` / `refunded` / `expired` stays readable, with
 *   that status stated as `meta.status`.
 * - **by‑reference** answers `order-by-reference.json` for a record locator (or OTA reference) and
 *   the matching `lastName` (+ `email`): an order of this backend, else the fixture booking
 *   (`Q8ZX4M` / `SHARMA`), which is then registered as a ticketed booking. `meta.accessToken` is a
 *   token scoped to that booking, accepted afterwards as `X-Booking-Token` for its routes only and
 *   until `meta.accessTokenExpiresAt` (one hour on the backend clock).
 * - **documents / download / resend / timeline / stream / hold‑options** answer `{ data }` built
 *   from the fixtures of `fixtures/booking/` and the state of the booking: e‑tickets are available
 *   once issued, the download is a small PDF, the timeline grows with what happened, the stream is
 *   an SSE of the order until it is ticketed, and the hold options are re‑stamped from the clock
 *   and remembered per itinerary (a hold must name one of them).
 *
 * Error scenarios are selected per route with `options.scenarios` (`{ create, ticketing, issuance,
 * patch, retrieve, holdOptions }`), per request with the header `X-Mock-Scenario`, or — on create — by a
 * marker: a flight offer id or `meta.itineraryId` ending with `-changed` / `-soldout` /
 * `-withdrawn` / `-failed`, or `meta.metadata.mock` naming the scenario. Create: `price_changed`
 * (also `37200`, `PRICE_CHANGED`; `400` with `from` / `to`) · `sold_out` (`34651`, `SOLD_OUT`) ·
 * `withdrawn` (`34107`) · `failed` (`36870`) · `hold_not_allowed` (`422`; also any hold of an offer
 * with `instantTicketingRequired`) · `error` (`500`). Get: `never` (stays `created`) · `failed`
 * (segments `DENIED`, `meta.failure`) · `partial` (one traveler ticketed) · `error`. Issuance:
 * `ticketing_failed` (`9112`) · `locked` (`409` / `2552` on the first call for an order) ·
 * `locked_always` · `pending` (answers the order un‑ticketed) · `partial` · `error`. Patch: `locked`
 * · `error`. By‑reference:
 * `empty` (`200` with no order, as Amadeus) · `rate_limited` (`429`; also for a minute after five
 * failed lookups in a row) · `error`; a wrong last name or an unknown reference answers `404`. Hold
 * options: `none`
 * (also an itinerary id ending with `-nohold`) · `free` (the free option only). Unknown bookings
 * answer `404`, a document that is not ready `409`, the fourth resend `429`, an invalid resend
 * `422`, itinerary `itn_missing` `404`, `itn_expired` `410`; a scoped token that is unknown, expired
 * or used for another booking `403`; without `Authorization` or `X-Guest-Token` every route answers
 * `401` (`options.requireAuth`) — a scoped `X-Booking-Token` alone opens the routes of one booking,
 * never create, by‑reference or hold‑options. Failures are RFC 9457 `application/problem+json`
 * documents `{ type,
 * title, status, detail, code, requestId }` with the Amadeus `errors[]` extension where an Amadeus
 * code applies (C‑5). Dev / test only: it books nothing for real, keeps no module‑level mutable
 * state (the state lives in the db of one `createHandlers()` call) and must never be imported by
 * `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { fromIssueArray } from '../../adapters/amadeus/common.js';
import { add, money, multiply } from '../../utils/money.js';
import { createMockDb, isMockDb } from '../db.js';
import createdFixture from '../fixtures/amadeus/order-created.json';
import heldFixture from '../fixtures/amadeus/order-held.json';
import ticketedFixture from '../fixtures/amadeus/order-ticketed.json';
import issuanceFixture from '../fixtures/amadeus/issuance.json';
import byReferenceFixture from '../fixtures/amadeus/order-by-reference.json';
import priceDiscrepancyError from '../fixtures/amadeus/errors/37200-price-discrepancy.json';
import sellFailureError from '../fixtures/amadeus/errors/34651-segment-sell-failure.json';
import fareWithdrawnError from '../fixtures/amadeus/errors/34107-not-applicable-fare.json';
import bookingFailedError from '../fixtures/amadeus/errors/36870-booking-failed.json';
import ticketingFailedError from '../fixtures/amadeus/errors/9112-ticketing-tkt.json';
import simultaneousUpdateError from '../fixtures/amadeus/errors/2552-simultaneous-update.json';
import documentsFixture from '../fixtures/booking/documents.json';
import resendFixture from '../fixtures/booking/resend.json';
import timelineFixture from '../fixtures/booking/timeline.json';
import holdOptionsFixture from '../fixtures/booking/hold-options.json';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').HoldOption} HoldOption */
/** @typedef {import('../../types.js').Document} Document */
/** @typedef {Record<string, any>} FlightOrder  Raw Amadeus `FlightOrder`. */

/**
 * A booking as this file keeps it in `db.collection('bookings')`.
 * @typedef {Object} BookingRecord
 * @property {string} id  Order id (the key of the record).
 * @property {FlightOrder} order  The Amadeus order in its current state.
 * @property {'created'|'held'|'ticketed'|'partially_ticketed'|'failed'|'cancelled'|string} status
 * @property {number} polls  How many times the order was read.
 * @property {string} createdAt  ISO‑8601 creation time (UTC).
 * @property {string} [reference]  OTA booking reference.
 * @property {'create'|'hold'} [mode]  How it was made.
 * @property {string} [itineraryId]  The cart it was made from (`meta.itineraryId`).
 * @property {{ at: string, type: string, detail: string }[]} [events]  Its timeline.
 * @property {Record<string, any>} [dictionaries]  `dictionaries` of its envelope.
 * @property {Record<string, any>} [included]  `included` of its envelope.
 * @property {(Record<string, any>|undefined)[]} [fareRules]  Fare rules per offer, served once ticketed.
 * @property {string} [holdExpiresAt]  Deadline of the hold option it was held with.
 * @property {Record<string, any>} [failure]  `BookingFailure` stated by the backend.
 * @property {boolean} [deleted]  Removed through `DELETE`: the order routes answer `404`.
 * @property {boolean} [template]  The order is the fixture order (same trip and party).
 * @property {number} [resends]  Confirmations sent again.
 * @property {boolean} [locked]  A `locked` issuance was answered for it already.
 */

/**
 * Options of `createHandlers`.
 * @typedef {Object} BookingMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default: the clock of the db).
 * @property {boolean} [requireAuth]  Answer `401` without an `Authorization`, `X-Guest-Token` or
 *   `X-Booking-Token` header (default `true`: the booking routes are `'guest'` level).
 * @property {import('../db.js').MockDb} [db]  Shared mock state; a private one otherwise.
 * @property {{ create?: string, ticketing?: string, issuance?: string, patch?: string, retrieve?: string, holdOptions?: string }} [scenarios]
 *   Scenario answered by a route for every request (see the file header); a request header
 *   `X-Mock-Scenario` wins.
 * @property {number} [ticketAfterPolls]  Reads after which a `created` order is ticketed (default
 *   `2`; `0` never tickets it by reading).
 * @property {HoldOption[]} [holdOptions]  Hold options template (default: the fixture); `holdUntil`
 *   keeps its distance to the fixture clock (2027‑10‑18T09:12Z) from the backend clock.
 * @property {string|false} [officeTz]  `meta.officeTz` of the order answers (default
 *   `'Asia/Kolkata'`, the zone the office stamps are written in; `false` leaves it out).
 * @property {number} [maxResends]  Confirmation resends accepted per booking (default `3`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
/** Collection this file owns in the shared db (see `src/mock/db.js`). */
const BOOKINGS = 'bookings';
/** `Idempotency-Key` → order id. */
const KEYS = 'booking.idempotency';
/** Itinerary id → the hold options it was last offered. */
const HOLD_OFFERS = 'booking.holdOptions';
/** Scoped token → order id. */
const TOKENS = 'booking.tokens';
/** Scoped token → the epoch ms it stops being accepted at. */
const TOKEN_EXPIRY = 'booking.tokenExpiry';
/** Counters of the by-reference lookups (`failed`: failures in a row; `lockedUntil`: epoch ms). */
const LOOKUPS = 'booking.lookups';
/** Carts of the itinerary routes (read only, when a shared db has them). */
const ITINERARIES = 'itineraries';
/** The moment the fixtures were "recorded": creation time of `order-created.json`, in UTC. */
const FIXTURE_NOW = Date.parse('2027-10-18T09:12:00Z');
/** Zone and offset the booking office of the fixtures (`DELI12345`) writes its stamps in. */
const OFFICE_TZ = 'Asia/Kolkata';
const OFFICE_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_OFFERS = 6;
const MAX_RETRIEVE_FAILURES = 5;
/** How long the lookups stay refused once they failed too often. */
const RETRIEVE_LOCK_MS = 60 * 1000;
const TOKEN_TTL_MS = 60 * 60 * 1000;
/** What a `price_changed` create adds per traveler (as the pricing mock does). */
const CHANGE_PER_TRAVELER = '598.50';
const LOCATOR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESEND_CHANNELS = Object.freeze(['email', 'sms', 'whatsapp']);

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  FORBIDDEN: 'Access denied',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  RATE_LIMITED: 'Too many requests',
  HOLD_NOT_ALLOWED: 'Hold not available',
  ITINERARY_EXPIRED: 'Itinerary expired',
  INTERNAL_ERROR: 'Internal error',
});

/** Self‑service actions the facade allows per state (`meta.availableActions`). */
const ACTIONS = Object.freeze({
  created: ['pay_now', 'support'],
  held: ['pay_now', 'support'],
  ticketed: [
    'download_eticket',
    'invoice',
    'resend',
    'change',
    'cancel',
    'add_seats',
    'add_bags',
    'add_meals',
    'update_contact',
    'update_documents',
    'support',
  ],
  partially_ticketed: ['download_eticket', 'resend', 'support'],
  failed: ['support'],
  cancelled: ['support'],
});

/** Record statuses the order itself may not show, which the facade therefore states as `meta.status`. */
const STATED_STATUSES = new Set(['cancelled', 'refunded', 'expired']);

/** Accepted spellings of a scenario → its canonical name. */
const SCENARIO_ALIASES = Object.freeze({
  37200: 'price_changed',
  price_change: 'price_changed',
  price_discrepancy: 'price_changed',
  changed: 'price_changed',
  34651: 'sold_out',
  soldout: 'sold_out',
  segment_sell_failure: 'sold_out',
  34107: 'withdrawn',
  offer_withdrawn: 'withdrawn',
  36870: 'failed',
  booking_failed: 'failed',
  9112: 'ticketing_failed',
  2552: 'locked',
  500: 'error',
  429: 'rate_limited',
});

/** Create scenarios selected by the suffix of an offer id or of `meta.itineraryId`. */
const CREATE_MARKERS = Object.freeze({
  '-changed': 'price_changed',
  '-soldout': 'sold_out',
  '-withdrawn': 'withdrawn',
  '-failed': 'failed',
});

/** Timeline wording per event type (the fixture supplies `created`, `paid` and `ticketed`). */
const EVENT_DETAILS = Object.freeze({
  ...Object.fromEntries(timelineFixture.map((entry) => [entry.type, entry.detail])),
  held: 'Booking placed on hold',
  changed: 'Booking details updated',
  cancelled: 'Booking cancelled',
  failed: 'Booking could not be confirmed',
  confirmation_resent: 'Confirmation sent again',
});

/** Amadeus issue for a failure of the provider itself. */
const SYSTEM_ERROR = Object.freeze({
  status: 500,
  code: 141,
  title: 'SYSTEM ERROR HAS OCCURRED',
  detail: 'The provider did not answer',
});

/** Amadeus issue for an order the provider does not know. */
const ORDER_NOT_FOUND = Object.freeze({
  status: 404,
  code: 1797,
  title: 'NOT FOUND',
  detail: 'No flight order found for the given id',
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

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

/** @param {unknown} v @returns {Record<string, any>[]} the plain objects of a list */
function objects(v) {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp in UTC */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {number} ms @returns {string} the office wall clock, as Amadeus writes it (`…T14:42:00.000`) */
function officeStamp(ms) {
  return new Date(ms + OFFICE_OFFSET_MS).toISOString().slice(0, 23);
}

/** @param {number} ms @param {number} days @returns {string} office midnight `days` days later */
function officeMidnight(ms, days) {
  return `${new Date(ms + OFFICE_OFFSET_MS + days * DAY_MS).toISOString().slice(0, 10)}T00:00:00.000`;
}

/** @param {unknown} delay `'3D'` @returns {number|undefined} */
function delayDays(delay) {
  const m = /^(\d+)D$/i.exec(String(delay ?? ''));
  return m ? Number(m[1]) : undefined;
}

/** @param {unknown} value @returns {string|undefined} canonical scenario name */
function scenarioName(value) {
  const name = str(typeof value === 'number' ? String(value) : value);
  if (name === undefined) return undefined;
  const key = name.toLowerCase().replace(/[\s-]+/g, '_');
  return Object.prototype.hasOwnProperty.call(SCENARIO_ALIASES, key) ? SCENARIO_ALIASES[key] : key;
}

/** @param {FlightOrder} order @returns {Record<string, any>[]} every segment of the order */
function segmentsOf(order) {
  return objects(order.flightOffers).flatMap((offer) =>
    objects(offer.itineraries).flatMap((itinerary) => objects(itinerary.segments))
  );
}

/** @param {Record<string, any>} offer @returns {string} the flights of an offer, as one key */
function flightsOf(offer) {
  return objects(offer.itineraries)
    .flatMap((itinerary) => objects(itinerary.segments))
    .map((s) => `${s.carrierCode}${s.number}@${isObject(s.departure) ? s.departure.at : ''}`)
    .join('|');
}

/** Whether what was sent is the trip and party the fixture order describes. */
function isFixtureTrip(sent, travelers, template) {
  const offers = objects(template.flightOffers);
  return (
    sent.length === offers.length &&
    sent.every((offer, i) => flightsOf(offer) === flightsOf(offers[i])) &&
    travelers.length === objects(template.travelers).length
  );
}

/** @param {number} n @returns {string} a six‑character record locator, stable for `n` */
function locatorFor(n) {
  let x = (n * 48271 + 11) % 2147483647;
  let out = '';
  for (let i = 0; i < 6; i += 1) {
    out += LOCATOR_ALPHABET[x % LOCATOR_ALPHABET.length];
    x = Math.floor(x / LOCATOR_ALPHABET.length);
  }
  return out;
}

/** @param {string} email @returns {string} `r****@example.com` */
function maskEmail(email) {
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}${'*'.repeat(Math.max(1, local.length - 1))}@${domain}`;
}

/** @param {string} number @returns {string} all but the last two digits masked */
function maskPhone(number) {
  const digits = number.replace(/\D/g, '');
  return `${'*'.repeat(Math.max(1, digits.length - 2))}${digits.slice(-2)}`;
}

/** @param {string} event @param {unknown} data @returns {string} one SSE frame */
function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the MSW handlers of one stateful booking backend. Effects: none until a request is
 * handled; then in‑memory state in the db of this call only (and a timer when `delayMs` is set).
 * @param {BookingMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const db = isMockDb(o.db)
    ? o.db
    : createMockDb(typeof o.now === 'function' ? { now: o.now } : {});
  const now = typeof o.now === 'function' ? o.now : () => db.now();
  const requireAuth = o.requireAuth !== false;
  const scenarios = isObject(o.scenarios) ? o.scenarios : {};
  const ticketAfterPolls =
    typeof o.ticketAfterPolls === 'number' && o.ticketAfterPolls >= 0 ? o.ticketAfterPolls : 2;
  const holdTemplate = Array.isArray(o.holdOptions) ? o.holdOptions : holdOptionsFixture;
  const officeTz = o.officeTz === false ? undefined : str(o.officeTz) || OFFICE_TZ;
  const maxResends = typeof o.maxResends === 'number' && o.maxResends >= 0 ? o.maxResends : 3;

  // ── state of this backend (collections are looked up per use: `db.reset()` replaces them) ──
  /** @returns {Map<string, BookingRecord>} */
  const bookings = () => db.collection(BOOKINGS);
  /** @returns {Map<string, string>} `Idempotency-Key` → order id */
  const keys = () => db.collection(KEYS);
  /** @returns {Map<string, HoldOption[]>} itinerary id → the options it was offered */
  const holdOffers = () => db.collection(HOLD_OFFERS);
  /** @returns {Map<string, string>} scoped token → order id */
  const tokens = () => db.collection(TOKENS);
  /** @returns {Map<string, number>} scoped token → epoch ms of its expiry */
  const tokenExpiry = () => db.collection(TOKEN_EXPIRY);
  /** @returns {Map<string, number>} counters of the by-reference lookups */
  const lookups = () => db.collection(LOOKUPS);

  // ── responses ──

  /** @param {Request} request @returns {string} */
  function requestIdOf(request) {
    return request.headers.get('x-request-id') || db.nextId('req_mock');
  }

  /** @param {string} code @returns {string} problem type URL */
  function typeOf(code) {
    return `${DEFAULT_BASE_URL}/problems/${code.toLowerCase().replace(/_/g, '-')}`;
  }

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
    const requestId = requestIdOf(request);
    return HttpResponse.json(
      {
        type: typeOf(code),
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
   * Problem response for an Amadeus failure: `title` / `detail` from the first issue, the canonical
   * SDK `code` (and `reason` / `stage`) of the C‑5 table, the issues verbatim as `errors`.
   * @param {Request} request
   * @param {number} status
   * @param {Record<string, unknown>[]} errors  Amadeus `Issue[]`
   * @param {Record<string, unknown>} [extensions]
   */
  function amadeusProblem(request, status, errors, extensions = {}) {
    const requestId = requestIdOf(request);
    const mapped = fromIssueArray(copy(errors), { httpStatus: status, requestId }).problem;
    const { type: _blank, ...rest } = mapped;
    return HttpResponse.json(
      {
        type: typeOf(String(mapped.code)),
        ...rest,
        detail: mapped.detail ?? mapped.title,
        ...extensions,
      },
      { status, headers: { 'Content-Type': 'application/problem+json', 'X-Request-Id': requestId } }
    );
  }

  /** Marker thrown by the helpers below to answer with a problem document. */
  class Reply {
    /**
     * @param {number} status @param {string} code @param {string} detail
     * @param {Record<string, unknown>} [extensions] @param {Record<string, unknown>[]} [errors]
     */
    constructor(status, code, detail, extensions, errors) {
      this.status = status;
      this.code = code;
      this.detail = detail;
      this.extensions = extensions;
      this.errors = errors;
    }
  }

  /** @returns {Reply} the answer for an order nobody knows */
  function orderNotFound() {
    return new Reply(404, 'NOT_FOUND', ORDER_NOT_FOUND.detail, undefined, [ORDER_NOT_FOUND]);
  }

  /**
   * Wrap a resolver: optional latency, the auth gate, `Reply` → problem document. A session
   * credential (`Authorization` or `X-Guest-Token`) opens every route; a scoped `X-Booking-Token`
   * alone only the routes of one booking (`scoped`), where `recordOf` then checks it.
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   * @param {boolean} scoped  whether the route serves one booking
   */
  function handle(resolver, scoped) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const headers = info.request.headers;
      if (
        requireAuth &&
        !headers.get('authorization') &&
        !headers.get('x-guest-token') &&
        !(scoped && headers.get('x-booking-token'))
      ) {
        return problem(info.request, 401, 'UNAUTHENTICATED', 'Sign in or continue as a guest', {
          reason: 'unauthenticated',
        });
      }
      try {
        return await resolver(info);
      } catch (e) {
        if (e instanceof Reply) {
          return e.errors
            ? amadeusProblem(info.request, e.status, e.errors, e.extensions)
            : problem(info.request, e.status, e.code, e.detail, e.extensions);
        }
        throw e;
      }
    };
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern (`{id}` → `:id`) */
  function url(key) {
    const path = String(endpoints.all()[key].path).replace(/\{([A-Za-z_$][\w$]*)\}/g, ':$1');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /**
   * One handler per distinct method + URL among `keys` (several keys share the order paths).
   * @param {string[]} names
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   * @param {{ scoped?: boolean }} [access]  `scoped`: the route serves one booking, so the scoped
   *   token of that booking is a credential for it (default `false`)
   * @returns {import('msw').HttpHandler[]}
   */
  function route(names, resolver, access = {}) {
    const table = endpoints.all();
    const seen = new Set();
    /** @type {import('msw').HttpHandler[]} */
    const out = [];
    for (const key of names) {
      if (!table[key]) continue;
      const method = String(table[key].method ?? 'GET').toLowerCase();
      const target = url(key);
      if (seen.has(`${method} ${target}`) || typeof http[method] !== 'function') continue;
      seen.add(`${method} ${target}`);
      out.push(http[method](target, handle(resolver, access.scoped === true)));
    }
    return out;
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

  /** Scenario of a request: the `X-Mock-Scenario` header, else the option of the route. */
  function scenarioOf(request, name) {
    return scenarioName(request.headers.get('x-mock-scenario')) ?? scenarioName(scenarios[name]);
  }

  // ── records ──

  /** @param {BookingRecord} record @param {string} type @param {number} [at] */
  function logEvent(record, type, at = now()) {
    if (!Array.isArray(record.events)) record.events = [];
    record.events.push({ at: iso(at), type, detail: EVENT_DETAILS[type] ?? type });
  }

  /**
   * The record of an order, provided the caller may see it.
   * @param {string} id @param {Request} request
   * @returns {BookingRecord}
   */
  function recordOf(id, request) {
    const record = bookings().get(String(id));
    if (!isObject(record) || !isObject(record.order) || record.deleted === true) {
      throw orderNotFound();
    }
    const headers = request.headers;
    const scoped = headers.get('x-booking-token');
    if (scoped && !headers.get('authorization') && !headers.get('x-guest-token')) {
      if (tokens().get(scoped) !== record.id) {
        throw new Reply(403, 'FORBIDDEN', 'This token does not grant access to the booking', {
          reason: 'forbidden',
        });
      }
      const expiry = tokenExpiry().get(scoped);
      if (typeof expiry === 'number' && expiry <= now()) {
        throw new Reply(403, 'FORBIDDEN', 'This token has expired: look the booking up again', {
          reason: 'token_expired',
        });
      }
    }
    if (typeof record.polls !== 'number') record.polls = 0;
    return /** @type {BookingRecord} */ (record);
  }

  /** @param {BookingRecord} record @returns {Record<string, any>} the facade `meta` of its answers */
  function metaOf(record) {
    /** @type {Record<string, any>} */
    const meta = {};
    if (record.reference) meta.reference = record.reference;
    // a status another handlers file put on the record (a cancellation by the trips routes) is not
    // written on the order: the facade states it (C‑28)
    if (STATED_STATUSES.has(record.status) && record.deleted !== true) meta.status = record.status;
    if (str(record.createdAt)) meta.createdAt = record.createdAt;
    if (officeTz) meta.officeTz = officeTz;
    meta.availableActions = [...(ACTIONS[record.status] ?? ACTIONS.failed)];
    if (record.status === 'held' && record.holdExpiresAt) meta.holdExpiresAt = record.holdExpiresAt;
    if (isObject(record.failure)) meta.failure = copy(record.failure);
    return meta;
  }

  /**
   * The envelope the facade answers for an order.
   * @param {BookingRecord} record
   * @param {{ fareRules?: boolean }} [how]  `fareRules`: add the fare rules of a ticketed order
   * @returns {Record<string, any>}
   */
  function envelopeOf(record, how = {}) {
    const order = copy(record.order);
    const ticketed = record.status === 'ticketed' || record.status === 'partially_ticketed';
    if (how.fareRules && ticketed && Array.isArray(record.fareRules)) {
      objects(order.flightOffers).forEach((offer, i) => {
        if (isObject(record.fareRules[i])) offer.fareRules = copy(record.fareRules[i]);
      });
    }
    /** @type {Record<string, any>} */
    const envelope = { data: order };
    if (isObject(record.included)) envelope.included = copy(record.included);
    if (isObject(record.dictionaries)) envelope.dictionaries = copy(record.dictionaries);
    envelope.meta = metaOf(record);
    return envelope;
  }

  /** Issue the tickets of an order (all travelers, or the first one only). */
  function ticket(/** @type {BookingRecord} */ record, partial = false) {
    const order = record.order;
    const segmentIds = segmentsOf(order).map((segment) => String(segment.id));
    const travelers = objects(order.travelers);
    if (record.template && !partial) {
      order.tickets = copy(issuanceFixture.data.tickets);
    } else {
      const serial = Number(db.nextId('booking.ticket').split('_').pop());
      order.tickets = (partial ? travelers.slice(0, 1) : travelers).map((traveler, i) => ({
        documentType: 'ETICKET',
        documentNumber: `098214${String(12345 + serial * 100 + i).padStart(7, '0')}`,
        documentStatus: 'ISSUED',
        travelerId: String(traveler.id),
        segmentIds: [...segmentIds],
      }));
    }
    record.status = partial ? 'partially_ticketed' : 'ticketed';
    delete record.holdExpiresAt;
    logEvent(record, 'paid');
    logEvent(record, 'ticketed');
  }

  /** The airline refuses the order: every segment is denied. */
  function deny(/** @type {BookingRecord} */ record) {
    for (const segment of segmentsOf(record.order)) segment.bookingStatus = 'DENIED';
    record.status = 'failed';
    record.failure = {
      code: 'BOOKING_FAILED',
      message: 'The airline could not confirm this booking',
      recoverable: false,
      suggestedAction: 'contact_support',
    };
    logEvent(record, 'failed');
  }

  /** What reading a `created` order does once it was polled often enough. */
  function advance(/** @type {BookingRecord} */ record, /** @type {string|undefined} */ scenario) {
    if (record.status !== 'created' || scenario === 'never') return;
    if (ticketAfterPolls === 0 || record.polls < ticketAfterPolls) return;
    if (scenario === 'failed') deny(record);
    else ticket(record, scenario === 'partial');
  }

  /**
   * A new id and new record locators for an order, unless it is the fixture trip and the fixture's
   * own are still free in this backend.
   * @param {FlightOrder} order @param {boolean} template
   */
  function identify(order, template) {
    if (template && !bookings().has(String(order.id))) return;
    const serial = Number(db.nextId('order').split('_').pop());
    order.id = `eJzTd9f3Mock${String(serial).padStart(4, '0')}%3D`;
    objects(order.associatedRecords).forEach((record, i) => {
      record.reference = locatorFor(serial * 2 + i);
    });
  }

  /**
   * Build and store the order of a create / hold request.
   * @param {Record<string, any>} data  `body.data` @param {Record<string, any>} meta  `body.meta`
   * @param {HoldOption|undefined} option  the hold option chosen, for a hold
   * @param {boolean} hold
   * @returns {BookingRecord}
   */
  function createRecord(data, meta, option, hold) {
    const fixture = hold ? heldFixture : createdFixture;
    const order = copy(fixture.data);
    const sent = objects(data.flightOffers);
    const travelers = objects(data.travelers);
    const template = isFixtureTrip(sent, travelers, order);
    const at = now();
    if (!template) {
      order.flightOffers = copy(sent);
      for (const segment of segmentsOf(order)) {
        segment.bookingStatus = 'CONFIRMED';
        segment.segmentType = 'ACTIVE';
        segment.isFlown = false;
      }
      order.travelers = copy(travelers);
      if (objects(data.contacts).length > 0) order.contacts = copy(objects(data.contacts));
      else delete order.contacts;
      if (isObject(data.remarks)) order.remarks = copy(data.remarks);
      else delete order.remarks;
      const offerIds = sent.map((offer) => String(offer.id));
      order.formOfPayments =
        objects(data.formOfPayments).length > 0
          ? copy(objects(data.formOfPayments))
          : [{ other: { method: 'CASH', flightOfferIds: offerIds } }];
      const airline = objects(order.associatedRecords)[1];
      const validating = Array.isArray(sent[0].validatingAirlineCodes)
        ? str(sent[0].validatingAirlineCodes[0])
        : undefined;
      if (airline && validating) airline.originSystemCode = validating;
      for (const record of objects(order.associatedRecords)) record.flightOfferId = offerIds[0];
    }
    identify(order, template);

    const sentAgreement = isObject(data.ticketingAgreement) ? data.ticketingAgreement : {};
    const agreement = isObject(order.ticketingAgreement) ? order.ticketingAgreement : {};
    if (hold) {
      if (str(sentAgreement.option)) agreement.option = sentAgreement.option;
      if (delayDays(sentAgreement.delay) !== undefined) agreement.delay = sentAgreement.delay;
    }
    const days = Math.max(1, delayDays(agreement.delay) ?? 1);
    agreement.delay = `${days}D`;
    agreement.dateTime = officeMidnight(at, days);
    agreement.segmentIds = segmentsOf(order).map((segment) => String(segment.id));
    order.ticketingAgreement = agreement;
    for (const process of objects(order.automatedProcess)) {
      if (process.code === 'DELAYED') process.delay = agreement.delay;
    }
    for (const record of objects(order.associatedRecords)) record.creationDate = officeStamp(at);

    const pnr = str(objects(order.associatedRecords)[0]?.reference) ?? String(order.id);
    /** @type {BookingRecord} */
    const record = {
      id: String(order.id),
      order,
      status: hold ? 'held' : 'created',
      polls: 0,
      createdAt: iso(at),
      reference: `WF-${pnr}`,
      mode: hold ? 'hold' : 'create',
      events: [],
      template,
      resends: 0,
    };
    if (template) {
      record.dictionaries = copy(fixture.dictionaries);
      if (isObject(fixture.included)) record.included = copy(fixture.included);
      record.fareRules = ticketedFixture.data.flightOffers.map((offer) => copy(offer.fareRules));
    }
    if (hold) {
      record.holdExpiresAt = option ? option.holdUntil : iso(at + days * DAY_MS);
    }
    if (str(meta.itineraryId)) record.itineraryId = meta.itineraryId;
    logEvent(record, 'created', at);
    if (hold) logEvent(record, 'held', at);
    bookings().set(record.id, record);
    return record;
  }

  /** Register the fixture booking (`Q8ZX4M`, ticketed) so its other routes work. */
  function seedFixtureBooking() {
    const order = copy(byReferenceFixture.data[0]);
    /** @type {BookingRecord} */
    const record = {
      id: String(order.id),
      order,
      status: 'ticketed',
      polls: 0,
      createdAt: iso(FIXTURE_NOW),
      reference: `WF-${order.associatedRecords[0].reference}`,
      mode: 'create',
      events: copy(timelineFixture),
      dictionaries: copy(byReferenceFixture.dictionaries),
      fareRules: ticketedFixture.data.flightOffers.map((offer) => copy(offer.fareRules)),
      template: true,
      resends: 0,
    };
    bookings().set(record.id, record);
    return record;
  }

  // ── create / hold ──

  /** Whether a create body asks for a hold. */
  function isHold(data, meta) {
    const mode = str(meta.mode);
    return mode ? mode.toLowerCase() === 'hold' : isObject(data.ticketingAgreement);
  }

  /** Scenario a create body asks for through a marker (see the file header). */
  function markerOf(sent, meta) {
    const named = scenarioName(isObject(meta.metadata) ? meta.metadata.mock : undefined);
    if (named) return named;
    const ids = [...sent.map((offer) => String(offer.id ?? '')), String(meta.itineraryId ?? '')];
    for (const id of ids) {
      for (const [suffix, scenario] of Object.entries(CREATE_MARKERS)) {
        if (id.endsWith(suffix)) return scenario;
      }
    }
    return undefined;
  }

  /** `400` / 37200 with what the fare costs now (`from` → `to`), as the facade re‑prices it. */
  function priceChanged(request, sent, travelers, meta) {
    const currency = str(sent[0].price?.currency) ?? 'INR';
    /** @type {Money|undefined} */
    let from;
    /** @type {Money|undefined} */
    let to;
    try {
      from = sent.reduce(
        (sum, offer) => add(sum, money(String(offer.price?.grandTotal ?? '0'), currency)),
        money('0', currency)
      );
      to = add(from, multiply(money(CHANGE_PER_TRAVELER, currency), Math.max(1, travelers)));
    } catch {
      from = undefined;
      to = undefined;
    }
    const errors = copy(priceDiscrepancyError.errors);
    if (from && to) {
      errors[0].detail = `Current grandTotal price (${to.amount}) is different from request (${from.amount})`;
    }
    /** @type {Record<string, unknown>} */
    const extensions = {};
    if (from && to) Object.assign(extensions, { from, to });
    if (str(meta.itineraryId)) extensions.itineraryId = meta.itineraryId;
    return amadeusProblem(request, 400, errors, extensions);
  }

  /** @param {string} pointer @param {string} detail @returns {Record<string, unknown>} issue 32171 */
  function missing(pointer, detail) {
    return {
      status: 400,
      code: 32171,
      title: 'MANDATORY DATA MISSING',
      detail,
      source: pointer.startsWith('/') ? { pointer } : { parameter: pointer },
    };
  }

  const create = route(['booking.create', 'booking.hold'], async ({ request }) => {
    const body = await bodyOf(request);
    const data = isObject(body.data) ? body.data : {};
    const meta = isObject(body.meta) ? body.meta : {};
    const sent = objects(data.flightOffers);
    const travelers = objects(data.travelers);
    if (sent.length === 0) {
      return amadeusProblem(request, 400, [
        missing('/data/flightOffers', 'At least one flight offer is required'),
      ]);
    }
    if (sent.length > MAX_OFFERS) {
      return amadeusProblem(request, 400, [
        {
          status: 400,
          code: 4926,
          title: 'INVALID DATA RECEIVED',
          detail: `At most ${MAX_OFFERS} flight offers can be booked in one order`,
          source: { pointer: '/data/flightOffers' },
        },
      ]);
    }
    if (travelers.length === 0) {
      return amadeusProblem(request, 400, [
        missing('/data/travelers', 'At least one traveler is required'),
      ]);
    }
    const key = str(request.headers.get('idempotency-key')) ?? str(meta.idempotencyKey);
    const replayed = key ? bookings().get(String(keys().get(key))) : undefined;
    if (isObject(replayed) && replayed.deleted !== true) {
      return HttpResponse.json(envelopeOf(replayed), {
        status: 201,
        headers: { 'Idempotent-Replayed': 'true' },
      });
    }

    const hold = isHold(data, meta);
    const scenario = scenarioOf(request, 'create') ?? markerOf(sent, meta);
    if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
    if (scenario === 'price_changed') return priceChanged(request, sent, travelers.length, meta);
    if (scenario === 'sold_out') return amadeusProblem(request, 400, sellFailureError.errors);
    if (scenario === 'withdrawn') return amadeusProblem(request, 400, fareWithdrawnError.errors);
    if (scenario === 'failed') return amadeusProblem(request, 400, bookingFailedError.errors);

    /** @type {HoldOption|undefined} */
    let option;
    if (hold) {
      if (
        scenario === 'hold_not_allowed' ||
        sent.some((offer) => offer.instantTicketingRequired === true)
      ) {
        throw new Reply(422, 'HOLD_NOT_ALLOWED', 'This fare must be ticketed when it is booked', {
          stage: 'hold',
          recoverable: false,
          suggestedAction: 'retry_payment',
        });
      }
      const wanted = str(meta.holdOptionId);
      if (wanted) {
        const offered = holdOffers().get(String(meta.itineraryId)) ?? offerHolds(now());
        option = offered.find((entry) => entry.id === wanted);
        if (!option) {
          throw new Reply(422, 'VALIDATION_FAILED', `Hold option ${wanted} is not offered`, {
            errors: [
              {
                status: 422,
                code: 'unknown',
                title: 'UNKNOWN HOLD OPTION',
                detail: `Hold option ${wanted} is not offered for this itinerary`,
                source: { pointer: '/meta/holdOptionId' },
              },
            ],
          });
        }
      }
    }
    const record = createRecord(data, meta, option, hold);
    if (key) keys().set(key, record.id);
    return HttpResponse.json(envelopeOf(record), { status: 201 });
  });

  // ── by reference ──

  /** The record holding `reference` on a provider record (of `system`, when given) or as OTA reference. */
  function findByReference(reference, system) {
    for (const record of bookings().values()) {
      if (!isObject(record) || !isObject(record.order) || record.deleted === true) continue;
      if (str(record.reference)?.toUpperCase() === reference) return record;
      const hit = objects(record.order.associatedRecords).some(
        (entry) =>
          str(entry.reference)?.toUpperCase() === reference &&
          (!system || str(entry.originSystemCode)?.toUpperCase() === system)
      );
      if (hit) return /** @type {BookingRecord} */ (record);
    }
    return undefined;
  }

  /** Whether a surname (and an e‑mail, when given) belongs to an order. */
  function belongsTo(order, lastName, email) {
    const names = objects(order.travelers).map((t) => str(t.name?.lastName)?.toUpperCase());
    if (!names.includes(lastName.toUpperCase())) return false;
    if (!email) return true;
    const emails = [
      ...objects(order.contacts).map((c) => str(c.emailAddress)),
      ...objects(order.travelers).map((t) => str(t.contact?.emailAddress)),
    ].filter(Boolean);
    return emails.some((known) => String(known).toLowerCase() === email.toLowerCase());
  }

  const retrieve = route(['booking.retrieve'], ({ request }) => {
    const query = new URL(request.url).searchParams;
    const reference = str(query.get('reference'))?.toUpperCase();
    const system = str(query.get('originSystemCode'))?.toUpperCase();
    const lastName = str(query.get('lastName'));
    const email = str(query.get('email'));
    if (!reference) {
      return amadeusProblem(request, 400, [missing('reference', 'A reference is required')]);
    }
    if (!lastName) {
      throw new Reply(400, 'VALIDATION_FAILED', 'The last name of a traveler is required', {
        errors: [
          {
            status: 400,
            code: 'required',
            title: 'MANDATORY DATA MISSING',
            detail: 'lastName is required',
            source: { parameter: 'lastName' },
          },
        ],
      });
    }
    const scenario = scenarioOf(request, 'retrieve');
    if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
    // five failures in a row lock the lookups for a minute, then the count starts again
    let failures = lookups().get('failed') ?? 0;
    const lockedUntil = lookups().get('lockedUntil') ?? 0;
    if (failures >= MAX_RETRIEVE_FAILURES && lockedUntil <= now()) {
      failures = 0;
      lookups().set('failed', 0);
    }
    if (scenario === 'rate_limited' || failures >= MAX_RETRIEVE_FAILURES) {
      const wait =
        failures >= MAX_RETRIEVE_FAILURES
          ? Math.max(1, Math.ceil((lockedUntil - now()) / 1000))
          : RETRIEVE_LOCK_MS / 1000;
      return problem(
        request,
        429,
        'RATE_LIMITED',
        'Too many lookups: try again in a minute',
        { retryAfter: wait },
        { 'Retry-After': String(wait) }
      );
    }
    if (scenario === 'empty') {
      return HttpResponse.json({ meta: { count: 0, links: { self: request.url } }, data: [] });
    }
    const fixtureReference = byReferenceFixture.data[0].associatedRecords[0].reference;
    const fixtureId = String(byReferenceFixture.data[0].id);
    let record = findByReference(reference, system);
    if (
      !record &&
      [fixtureReference, `WF-${fixtureReference}`].includes(reference) &&
      (!system || system === 'GDS') &&
      !bookings().has(fixtureId) &&
      belongsTo(byReferenceFixture.data[0], lastName, email)
    ) {
      record = seedFixtureBooking();
    }
    if (!record || !belongsTo(record.order, lastName, email)) {
      lookups().set('failed', failures + 1);
      if (failures + 1 >= MAX_RETRIEVE_FAILURES) {
        lookups().set('lockedUntil', now() + RETRIEVE_LOCK_MS);
      }
      throw new Reply(404, 'NOT_FOUND', 'No booking matches this reference and last name');
    }
    lookups().set('failed', 0);
    const token = db.nextId('bkt');
    const expiresAt = now() + TOKEN_TTL_MS;
    tokens().set(token, record.id);
    tokenExpiry().set(token, expiresAt);
    const envelope = envelopeOf(record);
    return HttpResponse.json({
      meta: {
        count: 1,
        links: { self: request.url },
        ...envelope.meta,
        accessToken: token,
        accessTokenExpiresAt: iso(expiresAt),
      },
      data: [envelope.data],
      ...(envelope.dictionaries ? { dictionaries: envelope.dictionaries } : {}),
    });
  });

  // ── order by id ──

  /**
   * The handlers of a route that serves one booking: the scoped token of that booking is a
   * credential for it.
   * @param {string[]} names
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   * @returns {import('msw').HttpHandler[]}
   */
  function bookingRoute(names, resolver) {
    return route(names, resolver, { scoped: true });
  }

  const get = bookingRoute(
    ['booking.get', 'booking.resume', 'booking.waitForTicketing'],
    ({ request, params }) => {
      const record = recordOf(params.id, request);
      const scenario = scenarioOf(request, 'ticketing');
      if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
      record.polls += 1;
      advance(record, scenario);
      return HttpResponse.json(envelopeOf(record, { fareRules: true }));
    }
  );

  const patch = bookingRoute(['booking.patch'], async ({ request, params }) => {
    const record = recordOf(params.id, request);
    const scenario = scenarioOf(request, 'patch');
    if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
    if (scenario === 'locked') return amadeusProblem(request, 409, simultaneousUpdateError.errors);
    const body = await bodyOf(request);
    const data = isObject(body.data) ? body.data : {};
    const changes = Object.keys(data).filter((key) => key !== 'type' && key !== 'id');
    if (changes.length === 0) {
      return amadeusProblem(request, 400, [missing('/data', 'Nothing to change was sent')]);
    }
    const order = record.order;
    const sentTravelers = objects(data.travelers);
    for (let i = 0; i < sentTravelers.length; i += 1) {
      const target = objects(order.travelers).find(
        (traveler) => String(traveler.id) === String(sentTravelers[i].id)
      );
      if (!target) {
        return amadeusProblem(request, 400, [
          {
            status: 400,
            code: 4926,
            title: 'INVALID DATA RECEIVED',
            detail: `Traveler ${String(sentTravelers[i].id)} is not on this order`,
            source: { pointer: `/data/travelers/${i}/id` },
          },
        ]);
      }
    }
    for (const sent of sentTravelers) {
      const target = objects(order.travelers).find(
        (traveler) => String(traveler.id) === String(sent.id)
      );
      Object.assign(target, copy(sent));
    }
    if (Array.isArray(data.contacts)) order.contacts = copy(objects(data.contacts));
    if (isObject(data.remarks)) {
      const remarks = isObject(order.remarks) ? order.remarks : {};
      for (const [kind, entries] of Object.entries(data.remarks)) {
        if (!Array.isArray(entries)) continue;
        remarks[kind] = [...(Array.isArray(remarks[kind]) ? remarks[kind] : []), ...copy(entries)];
      }
      order.remarks = remarks;
    }
    for (const sent of objects(data.flightOffers)) {
      const target = objects(order.flightOffers).find(
        (offer) => String(offer.id) === String(sent.id)
      );
      if (target && Array.isArray(sent.travelerPricings)) {
        target.travelerPricings = copy(sent.travelerPricings);
      }
    }
    logEvent(record, 'changed');
    return HttpResponse.json(envelopeOf(record));
  });

  const remove = bookingRoute(['booking.abandon'], ({ request, params }) => {
    const record = recordOf(params.id, request);
    for (const segment of segmentsOf(record.order)) segment.bookingStatus = 'CANCELLED';
    for (const doc of objects(record.order.tickets)) doc.documentStatus = 'VOID';
    record.status = 'cancelled';
    record.deleted = true;
    delete record.holdExpiresAt;
    logEvent(record, 'cancelled');
    return new HttpResponse(null, { status: 204 });
  });

  const issuance = bookingRoute(['booking.finalize', 'booking.issue'], ({ request, params }) => {
    const record = recordOf(params.id, request);
    const scenario = scenarioOf(request, 'issuance');
    if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
    if (scenario === 'locked_always' || (scenario === 'locked' && record.locked !== true)) {
      record.locked = true;
      return amadeusProblem(request, 409, simultaneousUpdateError.errors);
    }
    if (
      scenario === 'ticketing_failed' ||
      record.status === 'cancelled' ||
      record.status === 'failed'
    ) {
      return amadeusProblem(request, 400, ticketingFailedError.errors);
    }
    if (scenario !== 'pending' && record.status !== 'ticketed') {
      ticket(record, scenario === 'partial');
    }
    return HttpResponse.json(envelopeOf(record));
  });

  // ── OTA‑defined routes of a booking ──

  /** @param {BookingRecord} record @param {string} type @returns {string} download URL of a document */
  function documentUrl(record, type) {
    const path = endpoints.get('booking.download', { id: record.id, type });
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /** @param {BookingRecord} record @returns {Document[]} the documents of a booking, as they stand */
  function documentsOf(record) {
    const order = record.order;
    const settled = record.status === 'ticketed' || record.status === 'partially_ticketed';
    /** @type {Record<string, any>[]} */
    const out = [];
    const flightTickets = objects(order.tickets).filter(
      (doc) => doc.documentType === 'ETICKET' || doc.documentType === 'PTICKET'
    );
    for (const doc of flightTickets) {
      const available = doc.documentStatus === 'ISSUED';
      /** @type {Record<string, any>} */
      const entry = { type: 'eticket', label: `E-ticket ${doc.documentNumber}`, available };
      if (available) entry.url = documentUrl(record, 'eticket');
      entry.passengerId = String(doc.travelerId);
      entry.number = String(doc.documentNumber);
      out.push(entry);
    }
    if (flightTickets.length === 0)
      out.push({ type: 'eticket', label: 'E-ticket', available: false });
    const invoiced = objects(order.contacts).some((contact) => contact.purpose === 'INVOICE');
    for (const template of documentsFixture) {
      if (template.type === 'eticket') continue;
      if (template.type === 'gst_invoice' && !invoiced) continue;
      /** @type {Record<string, any>} */
      const entry = { type: template.type, label: template.label, available: settled };
      if (settled) entry.url = documentUrl(record, template.type);
      out.push(entry);
    }
    return /** @type {Document[]} */ (out);
  }

  const documents = bookingRoute(['booking.documents'], ({ request, params }) => {
    const record = recordOf(params.id, request);
    return HttpResponse.json({ data: documentsOf(record) });
  });

  const download = bookingRoute(['booking.download'], ({ request, params }) => {
    const record = recordOf(params.id, request);
    const type = String(params.type);
    const matching = documentsOf(record).filter((doc) => doc.type === type);
    if (matching.length === 0) {
      throw new Reply(404, 'NOT_FOUND', `This booking has no ${type} document`);
    }
    if (!matching.some((doc) => doc.available)) {
      throw new Reply(409, 'CONFLICT', `The ${type} document is not ready yet`, {
        retryable: true,
      });
    }
    const name = `${type}-${record.reference ?? record.id}.pdf`.replace(/[^A-Za-z0-9._-]+/g, '-');
    const text = `%PDF-1.4\n% Wayfarer mock ${type} for booking ${record.reference ?? record.id}\n%%EOF\n`;
    return new HttpResponse(new TextEncoder().encode(text), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${name}"`,
      },
    });
  });

  const resend = bookingRoute(['booking.resendConfirmation'], async ({ request, params }) => {
    const record = recordOf(params.id, request);
    const body = await bodyOf(request);
    /** @type {Record<string, unknown>[]} */
    const errors = [];
    const invalid = (/** @type {string} */ field, /** @type {string} */ detail) =>
      errors.push({
        status: 422,
        code: 'format',
        title: 'INVALID FORMAT',
        detail,
        source: { pointer: `/${field}` },
      });
    const channel = body.channel === undefined ? undefined : str(body.channel);
    if (body.channel !== undefined && !RESEND_CHANNELS.includes(String(channel))) {
      invalid('channel', `channel must be one of ${RESEND_CHANNELS.join(', ')}`);
    }
    const email = body.email === undefined ? undefined : str(body.email);
    if (body.email !== undefined && (!email || !EMAIL_RE.test(email))) {
      invalid('email', 'email is not a valid address');
    }
    const phone = isObject(body.phone)
      ? `${str(body.phone.countryCode) ?? ''}${str(body.phone.number) ?? ''}`
      : str(body.phone);
    if (body.phone !== undefined && (!phone || phone.replace(/\D/g, '').length < 6)) {
      invalid('phone', 'phone is not a valid number');
    }
    if (errors.length > 0) {
      throw new Reply(422, 'VALIDATION_FAILED', 'The resend request is invalid', { errors });
    }
    if ((record.resends ?? 0) >= maxResends) {
      return problem(
        request,
        429,
        'RATE_LIMITED',
        'The confirmation was sent several times already: try again later',
        { retryAfter: 60 },
        { 'Retry-After': '60' }
      );
    }
    // the booking contact, else the contact details of the lead traveler
    const contact =
      objects(record.order.contacts)[0] ??
      objects(record.order.travelers)
        .map((traveler) => traveler.contact)
        .find(isObject) ??
      {};
    const via = channel ?? (phone && !email ? 'sms' : resendFixture.channel);
    const contactPhone = objects(contact.phones)[0];
    const target =
      via === 'email'
        ? (email ?? str(contact.emailAddress))
        : (phone ??
          (contactPhone
            ? `${contactPhone.countryCallingCode ?? ''}${contactPhone.number ?? ''}`
            : undefined));
    if (!target) {
      throw new Reply(422, 'VALIDATION_FAILED', `This booking has no ${via} contact`, {
        errors: [
          {
            status: 422,
            code: 'required',
            title: 'MANDATORY DATA MISSING',
            detail: `No ${via === 'email' ? 'email' : 'phone'} to send the confirmation to`,
            source: { pointer: via === 'email' ? '/email' : '/phone' },
          },
        ],
      });
    }
    record.resends = (record.resends ?? 0) + 1;
    logEvent(record, 'confirmation_resent');
    return HttpResponse.json(
      {
        data: {
          ...copy(resendFixture),
          channel: via,
          sentTo: via === 'email' ? maskEmail(target) : maskPhone(target),
          at: iso(now()),
        },
      },
      { status: 202 }
    );
  });

  const timeline = bookingRoute(['booking.timeline'], ({ request, params }) => {
    const record = recordOf(params.id, request);
    const events = objects(record.events).map((entry, index) => ({ entry, index }));
    events.sort((a, b) => Date.parse(a.entry.at) - Date.parse(b.entry.at) || a.index - b.index);
    return HttpResponse.json({ data: events.map(({ entry }) => copy(entry)) });
  });

  const stream = bookingRoute(['booking.stream'], ({ request, params }) => {
    const record = recordOf(params.id, request);
    const scenario = scenarioOf(request, 'ticketing');
    const frames = [sseFrame('booking', envelopeOf(record, { fareRules: true }))];
    if (record.status === 'created' && scenario !== 'never' && ticketAfterPolls > 0) {
      record.polls = Math.max(record.polls, ticketAfterPolls);
      advance(record, scenario);
      frames.push(sseFrame('booking', envelopeOf(record, { fareRules: true })));
    }
    frames.push(sseFrame('end', {}));
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    });
    return new HttpResponse(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
    });
  });

  // ── hold options ──

  /** The hold options template, deadlines measured from `at`. */
  function offerHolds(/** @type {number} */ at) {
    return objects(copy(holdTemplate)).map((option) => {
      const until = Date.parse(String(option.holdUntil));
      const lead = Number.isNaN(until) ? DAY_MS : Math.max(0, until - FIXTURE_NOW);
      return /** @type {HoldOption} */ ({ ...option, holdUntil: iso(at + lead) });
    });
  }

  /** The raw offers of a cart another handlers file keeps in the shared db, whatever its shape. */
  function cartOffers(cart) {
    const itinerary = isObject(cart) && isObject(cart.itinerary) ? cart.itinerary : cart;
    return objects(isObject(itinerary) ? itinerary.offers : undefined).map((offer) =>
      isObject(offer.raw) ? offer.raw : offer
    );
  }

  const holdOptions = route(['booking.holdOptions'], ({ request, params }) => {
    const id = String(params.id);
    const cart = db.has(ITINERARIES) ? db.collection(ITINERARIES).get(id) : undefined;
    if (id === 'itn_missing' || id.endsWith('-missing')) {
      throw new Reply(404, 'NOT_FOUND', `Itinerary ${id} was not found`);
    }
    const stored = isObject(cart) && isObject(cart.itinerary) ? cart.itinerary : cart;
    const status = isObject(stored) ? str(stored.status) : undefined;
    const expiry = isObject(stored) ? Date.parse(String(stored.expiresAt ?? '')) : NaN;
    const lapsed = !Number.isNaN(expiry) && expiry <= now();
    if (id === 'itn_expired' || id.endsWith('-expired') || status === 'expired' || lapsed) {
      throw new Reply(410, 'ITINERARY_EXPIRED', `Itinerary ${id} has expired`, {
        itineraryId: id,
      });
    }
    const scenario = scenarioOf(request, 'holdOptions');
    const offers = cartOffers(cart);
    const refused =
      scenario === 'none' ||
      id.endsWith('-nohold') ||
      offers.some((offer) => offer.instantTicketingRequired === true);
    if (refused) {
      holdOffers().set(id, []);
      return HttpResponse.json({ data: [], meta: { allowed: false } });
    }
    let offered = offerHolds(now());
    // a hold never outlasts the ticketing deadline of the fare
    const limit = offers
      .map((offer) => str(offer.lastTicketingDate))
      .filter(Boolean)
      .sort()[0];
    if (limit) offered = offered.filter((option) => option.holdUntil.slice(0, 10) <= limit);
    if (scenario === 'free') offered = offered.filter((option) => Number(option.fee.amount) === 0);
    holdOffers().set(id, offered);
    const free = offered.find((option) => Number(option.fee.amount) === 0);
    /** @type {Record<string, any>} */
    const meta = { allowed: offered.length > 0 };
    if (free) meta.freeUntil = free.holdUntil;
    return HttpResponse.json({ data: copy(offered), meta });
  });

  // by-reference is registered before the `{id}` routes: its path would match them too
  return [
    ...create,
    ...retrieve,
    ...issuance,
    ...get,
    ...patch,
    ...remove,
    ...download,
    ...documents,
    ...resend,
    ...timeline,
    ...stream,
    ...holdOptions,
  ];
}

/** Handlers of a default booking backend (aggregated by `src/mock/handlers/index.js`). */
export const handlers = createHandlers();
