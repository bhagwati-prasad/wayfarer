/**
 * MSW handlers for the OTA post‑booking backend (docs/api/08-trips.md §1, docs/BACKEND-MAPPING.md
 * §2.9, §5.2; every route here is backend‑defined — the Amadeus‑shaped order routes under
 * `/v1/booking/flight-orders` that `trips.get` / `byReference` / `void` / `requests.updateContact|
 * updateDocuments` call belong to the booking handlers). `createHandlers(options)` returns the
 * handlers of one stateful, in‑memory backend: the customer's trips per phase with cursors
 * (`GET /v1/me/trips`: three upcoming, two past and one cancelled trip built from the Amadeus order
 * fixtures and `fixtures/trips/trips.json`, plus every record of `db.collection('bookings')`),
 * change options / quote / confirm, cancellation quote / confirm for the whole booking or a scope of
 * travelers and slices, refunds and their status, disruptions and the answer to one, amendment
 * quote / confirm for post‑booking add‑ons, service requests, alerts, rating, invoice, check‑in,
 * boarding passes and flight status. Trips are domain `Trip`s (`src/types.js`), converted from the
 * wire orders with the order adapter; successes answer `{ data, meta? }` envelopes, failures RFC 9457
 * `application/problem+json` documents `{ type, title, status, detail, code, requestId }`.
 * State (all in the mock db — `options.db`, else a private one): the fixture trips and every booking
 * this file had to change structurally live in `trips.trips`; quotes in `trips.quotes`, refunds in
 * `trips.refunds`, disruptions in `trips.disruptions`, service requests in `trips.requests`, alert
 * subscriptions in `trips.alerts`, ratings in `trips.ratings`, invoices in `trips.invoices`, paid
 * add‑ons in `trips.amendments`. Read from other files' collections: `bookings` (what the booking
 * routes created; a cancellation sets the `status` of its record to `cancelled`), `selections` (the
 * add‑ons the ancillaries routes selected for a booking), `search.sessions` and
 * `offers.flightOffers` (the offer a change quote names). An id found nowhere is served as a demo
 * booking (ticketed, not listed), like the payments and ancillaries handlers do.
 * Money: a change costs `fareDifference` (2500.00) + `changePenalty` (3000.00); a cancellation
 * refunds the scope's share of what was paid minus 1500.00 per traveler and 8 % non‑refundable
 * taxes, or everything inside the free void window; an amendment costs the selections not yet paid.
 * A confirm whose total is above zero needs the `paymentIntentId` of the payment. A booking, or a
 * part of one, is refunded once: the share of a partial scope leaves the ledger of the booking
 * when its cancellation is confirmed, a confirmed quote replays its answer, and a second quote or
 * confirm for what is already cancelled answers `409 CANCEL_NOT_ALLOWED
 * {reason:'already_cancelled'}` (as any confirm does whose booking was cancelled since its quote).
 * Time: the clock is `options.now`, else the clock of the db. Instants the backend sets itself
 * (quote expiry, void deadline, refund ETA, respond‑by) are UTC; what is counted from a flight
 * (check‑in window, change deadline, estimated times) is written like the departure it comes from
 * — airport‑local, with its offset or without one, never turned into a UTC instant.
 * Error scenarios: booking `bkg_missing` → `404 NOT_FOUND`; `bkg_restricted` (and any cancelled or
 * flown booking) → `409 CHANGE_NOT_ALLOWED` / `CANCEL_NOT_ALLOWED` / `SERVICING_NOT_ALLOWED` with
 * `action` and `reason`; `bkg_fresh` is inside the void window (`voidEligible`, full refund); a
 * partial scope on a booking without `cancel_partial` → `409 CANCEL_NOT_ALLOWED
 * {action:'cancel_partial'}`; change‑quote offer ids containing `expired` → `410 OFFER_EXPIRED`,
 * `soldout` → `410 SOLD_OUT`, `cheaper` → a refund instead of a payment, `even` → nothing to pay;
 * a confirm after `expiresAt` (or with the header `X-Mock-Scenario: quote_expired`) → `410
 * OFFER_EXPIRED` for a change, `409 CANCEL_NOT_ALLOWED` / `SERVICING_NOT_ALLOWED {reason:
 * 'quote_expired'}` for a cancellation / amendment; a payable confirm without `paymentIntentId` →
 * `402 PAYMENT_REQUIRED`; an unknown quote, refund or disruption → `404`; a second answer to a
 * disruption or a second rating → `409`; add‑ons priced in several currencies → `409
 * SERVICING_NOT_ALLOWED {reason:'mixed_currencies'}`; malformed input → `422 VALIDATION_FAILED`
 * with `errors[]`;
 * flight number `0` → `404`; `X-Mock-Scenario: error` → `500`, `rate_limited` → `429` with
 * `Retry-After`; without credentials `401 UNAUTHENTICATED` (`/v1/me/trips` needs `Authorization`,
 * the booking routes `Authorization`, `X-Guest-Token` or `X-Booking-Token`; `options.requireAuth`).
 * `GET /v1/bookings/{id}/refunds` is the path of both `trips.refunds` and `payments.refunds`: the
 * payments handlers register it too. Pass `refundsRoute: false` here (or drop it there) when both
 * files are aggregated. Dev / test only: it never talks to a real backend, keeps no module‑level
 * mutable state and must never be imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { fromFlightOrder, toTrip } from '../../adapters/amadeus/orders.js';
import { fromFlightOffer } from '../../adapters/amadeus/search.js';
import { addDays } from '../../utils/datetime.js';
import {
  add,
  allocate,
  compare,
  isNegative,
  isZero,
  money,
  multiply,
  negate,
  subtract,
} from '../../utils/money.js';
import { createMockDb, isMockDb } from '../db.js';
import ticketedOrder from '../fixtures/amadeus/order-ticketed.json';
import heldOrder from '../fixtures/amadeus/order-held.json';
import tripSeeds from '../fixtures/trips/trips.json';
import policies from '../fixtures/trips/policies.json';
import disruptionSeeds from '../fixtures/trips/disruptions.json';
import refundSeeds from '../fixtures/trips/refunds.json';
import requestSeeds from '../fixtures/trips/requests.json';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').Trip} Trip */
/** @typedef {import('../../types.js').Phase} Phase */
/** @typedef {import('../../types.js').Offer} Offer */
/** @typedef {import('../../types.js').Refund} Refund */
/** @typedef {import('../../types.js').Disruption} Disruption */
/** @typedef {import('../../types.js').ServiceRequest} ServiceRequest */
/** @typedef {import('../../types.js').ChangeQuote} ChangeQuote */
/** @typedef {import('../../types.js').CancelQuote} CancelQuote */
/** @typedef {import('../../types.js').FlightStatus} FlightStatus */
/** @typedef {import('../../types.js').SelectedAncillary} SelectedAncillary */

/**
 * Options of `createHandlers`.
 * @typedef {Object} TripsMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default: the clock of `db`, i.e. `Date.now`
 *   unless the db was created with another one).
 * @property {boolean} [requireAuth]  Answer `401` without credentials (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private one).
 * @property {boolean} [seed]  Start with the six fixture trips, their refund, disruption and service
 *   request (default `true`); `false` lists only the bookings of `db.collection('bookings')`.
 * @property {boolean} [refundsRoute]  Register `GET /v1/bookings/{id}/refunds` (default `true`);
 *   `false` leaves that path to the payments handlers, which register it for `payments.refunds`.
 * @property {boolean} [changeable]  `false`: no booking can be changed (`409 CHANGE_NOT_ALLOWED`).
 * @property {boolean} [partialCancel]  `false`: a partial scope is always refused.
 * @property {string[]} [voidable]  Booking ids inside the free void window, besides `bkg_fresh`.
 * @property {number} [quoteTtlMs]  Lifetime of a quote (default 15 minutes).
 * @property {string} [changePenalty]  Penalty of a change, in the booking's currency (`3000.00`).
 * @property {string} [fareDifference]  Fare difference of a change quote (`2500.00`).
 * @property {string} [cancelPenalty]  Cancellation penalty per traveler (`1500.00`).
 * @property {Record<string, number>} [delays]  Minutes of delay by flight (`{ AI865: 45 }`), for the
 *   flight status routes.
 * @property {string[]} [checkedIn]  Booking ids whose open check‑in is already done.
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/** Built‑in booking ids (see the header). */
const MISSING_BOOKING = 'bkg_missing';
const RESTRICTED_BOOKING = 'bkg_restricted';
const FRESH_BOOKING = 'bkg_fresh';

const TRIPS = 'trips.trips';
const QUOTES = 'trips.quotes';
const REFUNDS = 'trips.refunds';
const DISRUPTIONS = 'trips.disruptions';
const REQUESTS = 'trips.requests';
const ALERTS = 'trips.alerts';
const RATINGS = 'trips.ratings';
const INVOICES = 'trips.invoices';
const AMENDMENTS = 'trips.amendments';
const META = 'trips.meta';

/** @type {ReadonlyArray<Phase>} */
const PHASES = Object.freeze(['upcoming', 'past', 'cancelled']);
const BOOKING_STATUSES = Object.freeze([
  'draft',
  'pending_payment',
  'on_hold',
  'processing',
  'confirmed',
  'ticketed',
  'partially_ticketed',
  'failed',
  'cancelled',
  'refunded',
  'expired',
]);
const DEAD_STATUSES = Object.freeze(['cancelled', 'refunded', 'expired', 'failed']);
const UNPAID_STATUSES = Object.freeze(['on_hold', 'pending_payment', 'draft']);
const ALERT_CHANNELS = Object.freeze(['push', 'sms', 'email', 'whatsapp']);
/** Request types that are self‑service actions of a booking (`availableActions`). */
const REQUEST_ACTIONS = Object.freeze({
  name_correction: 'name_correction',
  special_assistance: 'special_assistance',
  split_pnr: 'split_pnr',
});
/** Keys of a wire order whose values are travel dates (never a birth date or a document date). */
const TRAVEL_DATE_KEYS = new Set([
  'at',
  'creationDate',
  'dateTime',
  'lastTicketingDate',
  'lastTicketingDateTime',
]);
const GSTIN_RE = /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  CHANGE_NOT_ALLOWED: 'Change not allowed',
  CANCEL_NOT_ALLOWED: 'Cancellation not allowed',
  SERVICING_NOT_ALLOWED: 'Action not allowed for this booking',
  OFFER_EXPIRED: 'Offer expired',
  SOLD_OUT: 'Sold out',
  PAYMENT_REQUIRED: 'Payment required',
  RATE_LIMITED: 'Too many requests',
  INTERNAL_ERROR: 'Internal server error',
});

/** Deep copy of JSON data (fixtures are shared module values and must never be mutated). */
function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Deep copy of JSON data without the wire payloads kept on `raw` (the list stays light). */
function withoutRaw(value) {
  return value === undefined
    ? undefined
    : JSON.parse(JSON.stringify(value, (key, v) => (key === 'raw' ? undefined : v)));
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {any[]} */
function list(v) {
  return Array.isArray(v) ? v : [];
}

/** @param {unknown} v @returns {string[]} the non‑empty strings of a list */
function strings(v) {
  return /** @type {string[]} */ (list(v).map(str).filter(Boolean));
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Epoch ms of a timestamp; an airport‑local one (no offset) is read as if it were UTC, which is all
 * a mock needs to place "now" before or after a flight.
 * @param {unknown} stamp
 * @returns {number|undefined}
 */
function ms(stamp) {
  const text = str(stamp);
  if (!text) return undefined;
  const value = Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : `${text}Z`);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * A timestamp `minutes` later (earlier when negative), written like the one given: the wall clock
 * moves and the notation stays — an airport‑local time keeps its UTC offset, or stays without one;
 * it is never turned into a UTC instant.
 * @param {string} stamp @param {number} minutes
 * @returns {string}
 */
function shiftStamp(stamp, minutes) {
  const offset = /(Z|[+-]\d{2}:?\d{2})$/i.exec(stamp);
  const wall = offset ? stamp.slice(0, -offset[0].length) : stamp;
  const at = Date.parse(`${wall}Z`);
  if (!Number.isFinite(at)) return stamp;
  const moved = new Date(at + minutes * MINUTE_MS).toISOString().slice(0, 19);
  return offset ? `${moved}${offset[0]}` : moved;
}

/**
 * A wire order with every travel date moved by `days` (birth and document dates stay).
 * @param {any} node @param {number} days
 * @returns {any}
 */
function shiftTravelDates(node, days) {
  if (Array.isArray(node)) return node.map((entry) => shiftTravelDates(entry, days));
  if (!isObject(node)) return node;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    out[key] =
      typeof value === 'string' && TRAVEL_DATE_KEYS.has(key) && /^\d{4}-\d{2}-\d{2}/.test(value)
        ? `${addDays(value.slice(0, 10), days)}${value.slice(10)}`
        : shiftTravelDates(value, days);
  }
  return out;
}

/** @param {Record<string, any>} trip @returns {Record<string, any>[]} */
function slicesOf(trip) {
  return list(trip.itinerary && trip.itinerary.offers).flatMap((offer) =>
    list(offer && offer.slices)
  );
}

/** @param {Record<string, any>} trip @returns {Record<string, any>[]} */
function segmentsOf(trip) {
  return slicesOf(trip).flatMap((slice) => list(slice && slice.segments));
}

/** @param {Record<string, any>} place @returns {string} */
function codeOf(place) {
  return isObject(place) && typeof place.code === 'string' ? place.code : '';
}

/** @param {Record<string, any>} segment @returns {string} `AI865` */
function flightOf(segment) {
  const carrier = isObject(segment.marketingCarrier)
    ? str(segment.marketingCarrier.code) || ''
    : '';
  const number = str(String(segment.flightNumber ?? '')) || '';
  return number.startsWith(carrier) ? number : `${carrier}${number}`;
}

/**
 * Create the MSW handlers of one stateful, in‑memory post‑booking backend. Effects: none until a
 * request is handled; then state in `options.db` (or a private db) and a timer when `delayMs` is set.
 * @param {TripsMockOptions} [options]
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
  // one clock per backend: the one given, else the clock of the (shared) db
  const now = typeof o.now === 'function' ? o.now : () => db.now();
  const requireAuth = o.requireAuth !== false;
  const seeded = o.seed !== false;
  const quoteTtlMs =
    typeof o.quoteTtlMs === 'number' && o.quoteTtlMs > 0
      ? o.quoteTtlMs
      : policies.quoteTtlMinutes * MINUTE_MS;
  const voidable = new Set([FRESH_BOOKING, ...strings(o.voidable)]);
  const checkedIn = new Set(strings(o.checkedIn));
  const delays = isObject(o.delays) ? o.delays : {};
  const changePenalty = str(o.changePenalty) || policies.changePenalty;
  const fareDifference = str(o.fareDifference) || policies.fareDifference;
  const cancelPenalty = str(o.cancelPenalty) || policies.cancelPenaltyPerPassenger;

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`CANCEL_NOT_ALLOWED`)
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

  /** @param {unknown} data @param {Record<string, unknown>} [meta] @param {number} [status] */
  function ok(data, meta, status = 200) {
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

  /**
   * `422 VALIDATION_FAILED` for one field.
   * @param {string} detail @param {string} pointer  JSON pointer or query parameter name
   * @returns {Reply}
   */
  function invalid(detail, pointer) {
    const source = pointer.startsWith('/') ? { pointer } : { parameter: pointer };
    return new Reply(422, 'VALIDATION_FAILED', detail, {
      errors: [{ code: 'invalid', detail, source }],
    });
  }

  /**
   * Wrap a resolver: optional latency, the generic `X-Mock-Scenario` failures, `Reply` → problem.
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   */
  function handle(resolver) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const scenario = info.request.headers.get('x-mock-scenario');
      if (scenario === 'error') {
        return problem(info.request, 500, 'INTERNAL_ERROR', 'The mock backend failed on purpose');
      }
      if (scenario === 'rate_limited') {
        return problem(
          info.request,
          429,
          'RATE_LIMITED',
          'Too many requests; retry in a moment',
          { retryAfter: 1 },
          { 'Retry-After': '1' }
        );
      }
      try {
        return await resolver(info);
      } catch (e) {
        if (e instanceof Reply) {
          return problem(info.request, e.status, e.code, e.detail, e.extensions);
        }
        throw e;
      }
    };
  }

  /**
   * MSW URL pattern of an endpoint key: `{id}` → `:id`, `{quoteId}` → `:quoteId`, …
   * @param {string} key
   * @returns {string}
   */
  function url(key) {
    const template = endpoints.all()[key].path;
    /** @type {Record<string, string>} */
    const params = {};
    for (const match of template.matchAll(/\{([A-Za-z_$][\w$]*)\}/g)) {
      params[match[1]] = `__${match[1]}__`;
    }
    const path = endpoints.get(key, params).replace(/__([A-Za-z_$][\w$]*?)__/g, ':$1');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /**
   * JSON body of a request (`{}` when absent); a multipart body is read as its fields, files
   * described by `{ name, size, type }`.
   * @param {Request} request
   * @returns {Promise<Record<string, any>>}
   */
  async function bodyOf(request) {
    const type = request.headers.get('content-type') || '';
    try {
      if (/multipart\/form-data/i.test(type)) {
        const form = await request.formData();
        /** @type {Map<string, any[]>} */
        const fields = new Map();
        for (const [key, value] of form.entries()) {
          const entry =
            typeof value === 'string'
              ? value
              : { name: value.name, size: value.size, type: value.type };
          fields.set(key, [...(fields.get(key) || []), entry]);
        }
        /** @type {Record<string, any>} */
        const out = {};
        for (const [key, values] of fields) {
          if (key === '__proto__') continue;
          const many = key === 'attachments' || key === 'attachmentRefs' || values.length > 1;
          out[key] = many ? values : values[0];
        }
        return out;
      }
      const body = await request.json();
      return isObject(body) ? body : {};
    } catch {
      return {};
    }
  }

  /** @param {Request} request @throws {Reply} `401` without an `Authorization` header */
  function requireUser(request) {
    if (requireAuth && !request.headers.get('authorization')) {
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in to see your trips', {
        reason: 'unauthenticated',
      });
    }
  }

  /** @param {Request} request @throws {Reply} `401` without an account, guest or booking token */
  function requireSession(request) {
    const headers = request.headers;
    if (
      requireAuth &&
      !headers.get('authorization') &&
      !headers.get('x-guest-token') &&
      !headers.get('x-booking-token')
    ) {
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in or retrieve the booking to manage it', {
        reason: 'unauthenticated',
      });
    }
  }

  // ── trips ──

  /**
   * Facade policy for a booking that states no `availableActions`.
   * @param {Record<string, any>} trip @param {Phase} phase
   * @returns {string[]}
   */
  function defaultActions(trip, phase) {
    const sets = policies.defaultActions;
    if (phase === 'cancelled') return [...sets.cancelled];
    if (phase === 'past') return [...sets.past];
    return UNPAID_STATUSES.includes(trip.status) ? [...sets.unpaid] : [...sets.active];
  }

  /**
   * Phase of a stored trip right now: a dead status is cancelled, else the phase its seed states,
   * else the one the dates give.
   * @param {Record<string, any>} trip
   * @returns {Phase}
   */
  function phaseOf(trip) {
    if (DEAD_STATUSES.includes(trip.status)) return 'cancelled';
    if (PHASES.includes(trip.phase)) return trip.phase;
    const derived = toTrip(/** @type {any} */ (trip), now());
    return derived ? derived.phase : 'upcoming';
  }

  /**
   * A wire order as a stored trip (a domain `Booking` without `raw`).
   * @param {Record<string, any>} order @param {Record<string, any>} [dictionaries]
   * @param {{ status?: string }} [how]
   * @returns {Record<string, any>|undefined}
   */
  function fromOrder(order, dictionaries, how = {}) {
    const booking = fromFlightOrder(
      /** @type {any} */ ({ data: order, dictionaries }),
      /** @type {any} */ ({ now: now(), status: how.status })
    );
    return booking ? withoutRaw(booking) : undefined;
  }

  /**
   * One of the fixture trips: the Amadeus order fixture it names, its dates moved, its records
   * renamed, flown or cancelled as the seed says.
   * @param {Record<string, any>} seed
   * @returns {Record<string, any>}
   */
  function tripFromSeed(seed) {
    const fixture = seed.order === 'held' ? heldOrder : ticketedOrder;
    let order = copy(fixture.data);
    if (typeof seed.shiftDays === 'number') order = shiftTravelDates(order, seed.shiftDays);
    order.id = seed.id;
    const records = list(order.associatedRecords);
    if (seed.pnr && records[0]) records[0].reference = seed.pnr;
    if (seed.airlineLocator && records[1]) records[1].reference = seed.airlineLocator;
    for (const offer of list(order.flightOffers)) {
      for (const itinerary of list(offer.itineraries)) {
        for (const segment of list(itinerary.segments)) {
          if (seed.flown) segment.isFlown = true;
          if (seed.cancelled) segment.bookingStatus = 'CANCELLED';
        }
      }
    }
    if (seed.cancelled) {
      for (const ticket of list(order.tickets)) ticket.documentStatus = 'REFUNDED';
    }
    const trip = /** @type {Record<string, any>} */ (
      fromOrder(order, fixture.dictionaries, { status: seed.status })
    );
    trip.reference = seed.reference || trip.reference;
    trip.availableActions = strings(seed.availableActions);
    if (PHASES.includes(seed.phase)) trip.phase = seed.phase;
    return trip;
  }

  /** Seed the fixture state once per db (several handler sets may share one). */
  function seed() {
    const meta = db.collection(META);
    if (meta.get('seeded')) return;
    meta.set('seeded', true);
    if (!seeded) return;
    const trips = db.collection(TRIPS);
    for (const entry of tripSeeds) {
      if (!trips.has(entry.id)) trips.set(entry.id, tripFromSeed(entry));
    }
    const refunds = db.collection(REFUNDS);
    for (const entry of refundSeeds) {
      const { etaDays, ...refund } = copy(entry);
      refunds.set(refund.id, {
        ...refund,
        eta: iso(now() + etaDays * DAY_MS),
        updatedAt: iso(now() - DAY_MS),
      });
    }
    const disruptions = db.collection(DISRUPTIONS);
    for (const [bookingId, entries] of Object.entries(disruptionSeeds)) {
      const trip = trips.get(bookingId);
      if (!trip) continue;
      const segments = segmentsOf(trip);
      disruptions.set(
        bookingId,
        entries.map((entry) => {
          const { segmentIndexes, respondWithinHours, ...rest } = copy(entry);
          return {
            ...rest,
            segmentIds: list(segmentIndexes)
              .map((index) => segments[index] && segments[index].id)
              .filter(Boolean),
            respondBy: iso(now() + respondWithinHours * HOUR_MS),
          };
        })
      );
    }
    const requests = db.collection(REQUESTS);
    for (const [bookingId, entries] of Object.entries(requestSeeds)) {
      requests.set(
        bookingId,
        copy(entries).map((entry) => ({ ...entry, bookingId }))
      );
    }
  }

  /**
   * A record of `db.collection('bookings')` as a stored trip. The record may be a domain `Booking`
   * or an Amadeus flight order, bare or under `booking` / `trip` / `order` / `data` / `raw` /
   * `envelope.data`; a `status`, `reference`, `availableActions` or `voidUntil` stated on the
   * record wins.
   * @param {unknown} record @param {string} id
   * @returns {Record<string, any>|undefined}
   */
  function tripFromRecord(record, id) {
    if (!isObject(record)) return undefined;
    const envelope = isObject(record.envelope) ? record.envelope : {};
    const status = BOOKING_STATUSES.includes(record.status) ? record.status : undefined;
    const domain = [record, record.booking, record.trip].find(
      (c) => isObject(c) && isObject(c.itinerary) && !Array.isArray(c.flightOffers)
    );
    /** @type {Record<string, any>|undefined} */
    let trip;
    if (domain) trip = withoutRaw(domain);
    else {
      const order = [record, record.order, record.data, record.raw, envelope.data].find(
        (c) => isObject(c) && Array.isArray(c.flightOffers)
      );
      if (!order) return undefined;
      const dictionaries = [record.dictionaries, envelope.dictionaries].find(isObject);
      trip = fromOrder(order, dictionaries, { status });
    }
    if (!trip) return undefined;
    trip.id = id;
    if (status) trip.status = status;
    for (const key of ['reference', 'voidUntil']) {
      if (str(record[key])) trip[key] = str(record[key]);
    }
    // `type` of a bare wire order is `flight-order`: only a booking kind is taken over
    if (record.type === 'price_lock' || record.type === 'flight') trip.type = record.type;
    if (Array.isArray(record.availableActions)) {
      trip.availableActions = strings(record.availableActions);
    }
    return trip;
  }

  /** @param {string} id @returns {Record<string, any>} a demo booking under `id` (not listed) */
  function demoTrip(id) {
    const trip = tripFromSeed({ id, order: 'ticketed' });
    trip.reference = `WF${id
      .replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase()
      .slice(-6)}`;
    trip.listed = false;
    if (id === RESTRICTED_BOOKING) {
      trip.availableActions = [...policies.defaultActions.restricted];
    }
    return trip;
  }

  /**
   * The booking of a request: the trip this file keeps, else the record of the booking routes,
   * else a demo booking created on first use.
   * @param {string} id
   * @returns {{ trip: Record<string, any>, stored: boolean }}
   * @throws {Reply} `404` for `bkg_missing`
   */
  function tripOf(id) {
    seed();
    if (id === MISSING_BOOKING) throw new Reply(404, 'NOT_FOUND', `Booking ${id} was not found`);
    const trips = db.collection(TRIPS);
    const kept = trips.get(id);
    if (kept) return { trip: kept, stored: true };
    const record = db.has('bookings') ? db.collection('bookings').get(id) : undefined;
    const converted = tripFromRecord(record, id);
    if (converted) return { trip: converted, stored: false };
    const demo = demoTrip(id);
    trips.set(id, demo);
    return { trip: demo, stored: true };
  }

  /**
   * The booking of a request as an object this file may change: a booking of the booking routes is
   * copied into `trips.trips` first.
   * @param {string} id
   * @returns {Record<string, any>}
   */
  function mutableTrip(id) {
    const { trip, stored } = tripOf(id);
    if (!stored) db.collection(TRIPS).set(id, trip);
    return trip;
  }

  /** @param {string} id @returns {Record<string, any>[]} open and answered disruptions of a booking */
  function disruptionsOf(id) {
    seed();
    return list(db.collection(DISRUPTIONS).get(id));
  }

  /**
   * A stored trip as the `Trip` the API answers: phase, next segment and booking‑level flight
   * statuses from the order adapter, the facade's `availableActions` and `voidUntil`, open
   * disruptions.
   * @param {Record<string, any>} stored
   * @returns {Trip}
   */
  function present(stored) {
    const base = copy(stored);
    delete base.listed;
    delete base.phase;
    delete base.cancelledScopes;
    const derived = /** @type {Record<string, any>} */ (toTrip(base, now()));
    const phase = phaseOf(stored);
    derived.phase = phase;
    if (phase !== 'upcoming') delete derived.nextSegment;
    if (!Array.isArray(stored.availableActions) || stored.availableActions.length === 0) {
      derived.availableActions = defaultActions(stored, phase);
    }
    if (phase === 'cancelled') {
      derived.availableActions = derived.availableActions.filter((a) =>
        policies.defaultActions.cancelled.includes(a)
      );
    }
    if (voidable.has(stored.id) && phase === 'upcoming') {
      derived.voidUntil = iso(now() + (policies.voidWindowHours - 4) * HOUR_MS);
      if (!derived.availableActions.includes('void')) derived.availableActions.push('void');
    }
    const open = disruptionsOf(stored.id).filter((d) => d.status === 'open');
    if (open.length) derived.disruptions = copy(open);
    return /** @type {Trip} */ (derived);
  }

  /** @param {string} id @returns {Trip} the presented trip of a request */
  function presentedTrip(id) {
    return present(tripOf(id).trip);
  }

  /** Every listed trip: what this file keeps, then the bookings of the booking routes. */
  function allTrips() {
    seed();
    /** @type {Trip[]} */
    const out = [];
    const kept = db.collection(TRIPS);
    for (const trip of kept.values()) {
      if (trip.listed !== false) out.push(present(trip));
    }
    if (db.has('bookings')) {
      for (const [id, record] of db.collection('bookings')) {
        if (kept.has(id)) continue;
        const trip = tripFromRecord(record, id);
        if (trip) out.push(present(trip));
      }
    }
    return out;
  }

  /** @param {Trip} trip @returns {string} first departure, for ordering */
  function departureOf(trip) {
    const first = slicesOf(trip)[0];
    return (first && str(first.departureAt)) || '';
  }

  /**
   * Whether a booking can still be serviced, and why not.
   * @param {Trip} trip
   * @returns {string|undefined} the reason it cannot
   */
  function blocked(trip) {
    if (trip.phase === 'cancelled') return 'already_cancelled';
    if (trip.phase === 'past') return 'flown';
    return undefined;
  }

  /**
   * Mark a booking cancelled: the trip this file keeps and the record of the booking routes.
   * @param {string} id
   */
  function cancelBooking(id) {
    const trip = mutableTrip(id);
    trip.status = 'cancelled';
    for (const segment of segmentsOf(trip)) segment.status = 'cancelled';
    if (isObject(trip.payment)) {
      const total = moneyOf(trip.payment.total) || money('0', 'INR');
      trip.payment = { ...trip.payment, due: money('0', total.currency) };
      delete trip.payment.dueBy;
    }
    delete trip.holdExpiresAt;
    if (db.has('bookings')) {
      const record = db.collection('bookings').get(id);
      if (isObject(record)) record.status = 'cancelled';
    }
  }

  // ── money ──

  /** @param {unknown} v @returns {Money|undefined} */
  function moneyOf(v) {
    if (!isObject(v)) return undefined;
    try {
      return money(v.amount, v.currency);
    } catch {
      return undefined;
    }
  }

  /** @param {Trip|Record<string, any>} trip @returns {Money} what was paid for the booking */
  function paidOf(trip) {
    const payment = isObject(trip.payment) ? trip.payment : {};
    return moneyOf(payment.paid) || money('0', (moneyOf(payment.total) || {}).currency || 'INR');
  }

  /** @param {Trip|Record<string, any>} trip @returns {string} currency of the booking */
  function currencyOf(trip) {
    return paidOf(trip).currency;
  }

  /** @param {Money} a @param {Money} b @returns {Money} the smaller of the two */
  function least(a, b) {
    return compare(a, b) <= 0 ? a : b;
  }

  // ── refunds ──

  /**
   * A refund as it is now: `processing` until its ETA has passed, then `completed`.
   * @param {Record<string, any>} refund
   * @returns {Refund}
   */
  function refundNow(refund) {
    const out = copy(refund);
    const eta = ms(out.eta);
    if (out.status === 'processing' && eta !== undefined && now() >= eta) {
      out.status = 'completed';
      out.updatedAt = out.eta;
    }
    return out;
  }

  /**
   * Record a refund. Wallet and voucher refunds are instant, a refund to the original payment
   * method takes `refundEtaDays`.
   * @param {string} bookingId @param {Money} amount @param {string} method
   * @returns {Refund|undefined} `undefined` when there is nothing to refund
   */
  function createRefund(bookingId, amount, method) {
    if (isZero(amount) || isNegative(amount)) return undefined;
    const instant = method !== 'original';
    /** @type {Record<string, any>} */
    const refund = {
      id: db.nextId('rf'),
      bookingId,
      amount,
      method,
      status: instant ? 'completed' : 'processing',
      updatedAt: iso(now()),
    };
    if (!instant) refund.eta = iso(now() + policies.refundEtaDays * DAY_MS);
    db.collection(REFUNDS).set(refund.id, refund);
    return refundNow(refund);
  }

  // ── quotes ──

  /**
   * The quote a confirm names.
   * @param {string} quoteId @param {string} bookingId @param {'change'|'cancel'|'amendment'} kind
   * @returns {Record<string, any>}
   * @throws {Reply} `404` for a quote that is unknown, of another kind or of another booking
   */
  function quoteOf(quoteId, bookingId, kind) {
    const quote = db.collection(QUOTES).get(quoteId);
    if (!isObject(quote) || quote.kind !== kind || quote.bookingId !== bookingId) {
      throw new Reply(404, 'NOT_FOUND', `Quote ${quoteId} was not found for this booking`);
    }
    return quote;
  }

  /** @param {Record<string, any>} quote @param {Request} request @returns {boolean} */
  function expired(quote, request) {
    if (request.headers.get('x-mock-scenario') === 'quote_expired') return true;
    const at = ms(quote.expiresAt);
    return at !== undefined && now() >= at;
  }

  /** @param {Record<string, any>} quote @returns {Record<string, any>} the quote as answered */
  function publicQuote(quote) {
    const { kind: _kind, status: _status, result: _result, share: _share, ...rest } = quote;
    return copy(rest);
  }

  /**
   * The payment of a confirm that costs money.
   * @param {Money} total @param {Record<string, any>} body
   * @throws {Reply} `402` when something is due and no payment intent is named
   */
  function requirePayment(total, body) {
    if (isZero(total) || isNegative(total) || str(body.paymentIntentId)) return;
    throw new Reply(402, 'PAYMENT_REQUIRED', 'This confirmation needs a payment first', {
      amount: total,
    });
  }

  // ── changes ──

  /**
   * The offer a change quote names: the one the offers or search routes of a shared db served, else
   * the booked flights a day later under the id asked for.
   * @param {string} offerId @param {Trip} trip
   * @returns {Offer}
   */
  function replacementOffer(offerId, trip) {
    const known = db.has('offers.flightOffers')
      ? db.collection('offers.flightOffers').get(offerId)
      : undefined;
    const at = offerId.indexOf(':');
    const sessionId = at > 0 ? offerId.slice(0, at) : undefined;
    if (isObject(known) && Array.isArray(known.itineraries)) {
      return withoutRaw(fromFlightOffer(known, { sessionId }));
    }
    const session =
      sessionId && db.has('search.sessions')
        ? db.collection('search.sessions').get(sessionId)
        : undefined;
    const envelope = isObject(session) && isObject(session.envelope) ? session.envelope : {};
    const raw = list(envelope.data).find(
      (offer) => isObject(offer) && String(offer.id) === offerId.slice(at + 1)
    );
    if (raw) {
      return withoutRaw(fromFlightOffer(raw, { sessionId, dictionaries: envelope.dictionaries }));
    }
    const booked = copy(list(trip.itinerary && trip.itinerary.offers)[0]) || {};
    booked.id = offerId;
    for (const slice of list(booked.slices)) {
      for (const key of ['departureAt', 'arrivalAt']) {
        if (str(slice[key])) slice[key] = shiftStamp(slice[key], 24 * 60);
      }
      for (const segment of list(slice.segments)) {
        for (const key of ['departureAt', 'arrivalAt']) {
          if (str(segment[key])) segment[key] = shiftStamp(segment[key], 24 * 60);
        }
      }
    }
    return booked;
  }

  /**
   * Put the flights of a confirmed change on the booking: each new slice replaces the booked slice
   * of the same origin and destination.
   * @param {Record<string, any>} trip @param {Record<string, any>} quote
   */
  function applyChange(trip, quote) {
    const fresh = list(quote.newOffer && quote.newOffer.slices);
    for (const offer of list(trip.itinerary && trip.itinerary.offers)) {
      offer.slices = list(offer.slices).map((slice) => {
        const match = fresh.find(
          (candidate) =>
            codeOf(candidate.origin) === codeOf(slice.origin) &&
            codeOf(candidate.destination) === codeOf(slice.destination)
        );
        return match ? { ...copy(match), id: slice.id } : slice;
      });
    }
    if (isObject(trip.payment)) {
      const total = moneyOf(trip.payment.total);
      if (total) {
        const next = add(total, quote.total);
        trip.payment = { ...trip.payment, total: next, paid: next };
      }
    }
  }

  // ── cancellation ──

  /**
   * Amounts of a cancellation of `scope`: the scope's share of what was paid, minus the penalty per
   * traveler and the non‑refundable taxes — or all of it inside the void window.
   * @param {Trip} trip @param {{ passengerIds: string[], sliceIds: string[] }} scope
   * @param {boolean} voidEligible
   */
  function cancellationAmounts(trip, scope, voidEligible) {
    const travelers = list(trip.travelers);
    const slices = slicesOf(trip);
    const pax = scope.passengerIds.length || travelers.length || 1;
    const legs = scope.sliceIds.length || slices.length || 1;
    const all = (travelers.length || 1) * (slices.length || 1);
    const paid = paidOf(trip);
    const zero = money('0', paid.currency);
    const share = isZero(paid)
      ? zero
      : allocate(paid, [pax * legs, Math.max(0, all - pax * legs)])[0];
    if (voidEligible) return { share, refund: share, penalty: zero, nonRefundable: zero };
    const penalty = least(share, multiply(money(cancelPenalty, paid.currency), pax));
    const nonRefundable = least(
      subtract(share, penalty),
      multiply(share, `0.${String(policies.nonRefundablePct).padStart(2, '0')}`)
    );
    return {
      share,
      refund: subtract(subtract(share, penalty), nonRefundable),
      penalty,
      nonRefundable,
    };
  }

  /**
   * Whether `scope` was cancelled before: one of its slices has no live segment left, or the very
   * same travelers × slices were cancelled already (a scope must not be refunded twice).
   * @param {Record<string, any>} stored  the trip as this file keeps it
   * @param {{ passengerIds: string[], sliceIds: string[] }} scope
   * @returns {boolean}
   */
  function cancelledBefore(stored, scope) {
    const gone = slicesOf(stored).filter(
      (slice) =>
        scope.sliceIds.includes(String(slice.id)) &&
        list(slice.segments).length > 0 &&
        list(slice.segments).every((segment) => segment.status === 'cancelled')
    );
    if (gone.length) return true;
    const key = (/** @type {Record<string, any>} */ entry) =>
      JSON.stringify([
        [...strings(entry.passengerIds)].sort(),
        [...strings(entry.sliceIds)].sort(),
      ]);
    return list(stored.cancelledScopes).some((entry) => key(entry) === key(scope));
  }

  /**
   * Take the scope of a partial cancellation off the booking: the travelers named leave it, or the
   * segments of the slices named are cancelled for everyone; what was paid for the scope leaves
   * the ledger, so it cannot be refunded a second time by a later cancellation.
   * @param {Record<string, any>} trip @param {{ passengerIds: string[], sliceIds: string[] }} scope
   * @param {Money|undefined} share  the scope's share of what was paid
   */
  function applyPartialCancellation(trip, scope, share) {
    if (share && isObject(trip.payment)) {
      for (const key of ['total', 'paid']) {
        const before = moneyOf(trip.payment[key]);
        if (!before || before.currency !== share.currency) continue;
        const left = subtract(before, share);
        trip.payment = {
          ...trip.payment,
          [key]: isNegative(left) ? money('0', before.currency) : left,
        };
      }
    }
    if (scope.passengerIds.length && !scope.sliceIds.length) {
      const gone = new Set(scope.passengerIds);
      trip.travelers = list(trip.travelers).filter((traveler) => !gone.has(traveler.id));
      trip.tickets = list(trip.tickets).filter((ticket) => !gone.has(ticket.passengerId));
      if (isObject(trip.itinerary)) {
        trip.itinerary.travelers = list(trip.itinerary.travelers).filter((t) => !gone.has(t.id));
        trip.itinerary.slots = list(trip.itinerary.slots).filter((s) => !gone.has(s.travelerId));
      }
    } else if (scope.sliceIds.length && !scope.passengerIds.length) {
      const gone = new Set(scope.sliceIds);
      for (const slice of slicesOf(trip)) {
        if (!gone.has(slice.id)) continue;
        for (const segment of list(slice.segments)) segment.status = 'cancelled';
      }
    }
    trip.cancelledScopes = [...list(trip.cancelledScopes), copy(scope)];
  }

  // ── flight status and check‑in ──

  /**
   * Operational status of one flight right now.
   * @param {Record<string, any>} segment  `{ id, departureAt, arrivalAt, status?, flown?, terminals? }`
   * @param {string} flight  `AI865`
   * @param {boolean} dead  the booking is cancelled
   * @returns {FlightStatus}
   */
  function statusOf(segment, flight, dead) {
    const delayMinutes = typeof delays[flight] === 'number' ? delays[flight] : 0;
    const shift = delayMinutes * MINUTE_MS;
    const departure = ms(segment.departureAt);
    const arrival = ms(segment.arrivalAt);
    const at = now();
    /** @type {FlightStatus['status']} */
    let status = 'scheduled';
    if (dead || segment.status === 'cancelled') status = 'cancelled';
    else if (segment.flown === true || (arrival !== undefined && at >= arrival + shift)) {
      status = 'landed';
    } else if (departure !== undefined && at >= departure + shift) status = 'departed';
    else if (departure !== undefined && departure - at <= DAY_MS) {
      status = delayMinutes > 0 ? 'delayed' : 'on_time';
    }
    /** @type {FlightStatus} */
    const out = { segmentId: segment.id, status };
    if (status === 'scheduled' || status === 'cancelled') return out;
    if (str(segment.departureAt)) {
      out.estimatedDeparture = shiftStamp(segment.departureAt, delayMinutes);
    }
    if (str(segment.arrivalAt)) out.estimatedArrival = shiftStamp(segment.arrivalAt, delayMinutes);
    const digits = Number(flight.replace(/\D/g, '')) || 0;
    out.gate = `${String.fromCharCode(65 + (digits % 4))}${(digits % 20) + 1}`;
    const terminal = isObject(segment.terminals) ? str(segment.terminals.from) : undefined;
    if (terminal) out.terminal = terminal;
    if (delayMinutes > 0) out.delayMinutes = delayMinutes;
    if (status === 'landed') out.baggageBelt = String((digits % 9) + 1);
    return out;
  }

  /**
   * Check‑in window of each flown‑able segment of a booking.
   * @param {Trip} trip
   */
  function checkInOf(trip) {
    const rules = policies.checkIn;
    const lastName = (list(trip.travelers)[0] || {}).lastName || '';
    const at = now();
    return segmentsOf(trip)
      .filter((segment) => segment.status !== 'cancelled' && ms(segment.departureAt) !== undefined)
      .map((segment) => {
        const departure = /** @type {number} */ (ms(segment.departureAt));
        const opens = departure - rules.opensHoursBefore * HOUR_MS;
        const closes = departure - rules.closesMinutesBefore * MINUTE_MS;
        const carrier = isObject(segment.marketingCarrier) ? segment.marketingCarrier.code : '';
        const template = rules.links[carrier] || rules.links.default;
        const open = at >= opens && at < closes;
        return {
          segmentId: segment.id,
          // airport‑local, like the departure they are counted back from
          opensAt: shiftStamp(segment.departureAt, -rules.opensHoursBefore * 60),
          closesAt: shiftStamp(segment.departureAt, -rules.closesMinutesBefore),
          url: template
            .replace('{carrier}', encodeURIComponent(carrier))
            .replace('{pnr}', encodeURIComponent(trip.pnr || trip.reference || ''))
            .replace('{lastName}', encodeURIComponent(lastName)),
          status:
            at < opens
              ? 'not_open'
              : open
                ? checkedIn.has(trip.id)
                  ? 'done'
                  : 'open'
                : segment.flown === true || checkedIn.has(trip.id)
                  ? 'done'
                  : 'closed',
        };
      });
  }

  // ── servicing rules ──

  /**
   * @param {Trip} trip @param {string} action @param {string} code @param {string} what
   * @throws {Reply} `409` when the booking is cancelled, flown or does not offer `action`
   */
  function requireAction(trip, action, code, what) {
    const reason =
      blocked(trip) || (trip.availableActions.includes(action) ? undefined : 'not_allowed');
    if (!reason) return;
    throw new Reply(409, code, `${what} is not possible for this booking`, {
      action,
      reason,
      bookingId: trip.id,
    });
  }

  /**
   * A confirm arrives after its quote: the booking must still be one that can be serviced (it may
   * have been cancelled, or flown, since the quote was given).
   * @param {string} bookingId @param {string} action @param {string} code
   * @throws {Reply} `409` with the reason
   */
  function requireLive(bookingId, action, code) {
    const reason = blocked(presentedTrip(bookingId));
    if (!reason) return;
    throw new Reply(409, code, 'This booking can no longer be serviced', {
      action,
      reason,
      bookingId,
    });
  }

  /**
   * The ids of `wanted` that are not among `known`, as a `422`.
   * @param {unknown} wanted @param {string[]} known @param {string} pointer
   * @returns {string[]}
   * @throws {Reply}
   */
  function knownIds(wanted, known, pointer) {
    if (wanted === undefined || wanted === null) return [];
    if (!Array.isArray(wanted)) throw invalid(`${pointer.slice(1)} must be an array`, pointer);
    const ids = wanted.map((entry) => String(entry));
    ids.forEach((id, index) => {
      if (!known.includes(id)) {
        throw invalid(`${id} is not part of this booking`, `${pointer}/${index}`);
      }
    });
    return [...new Set(ids)];
  }

  // ── handlers ──

  const tripsList = http.get(
    url('trips.list'),
    handle(({ request }) => {
      requireUser(request);
      const query = new URL(request.url).searchParams;
      const phase = query.get('phase') || 'upcoming';
      if (phase !== 'all' && !PHASES.includes(/** @type {Phase} */ (phase))) {
        throw invalid('phase must be upcoming, past, cancelled or all', 'phase');
      }
      const limit = query.has('limit') ? Number(query.get('limit')) : DEFAULT_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw invalid(`limit must be an integer between 1 and ${MAX_LIMIT}`, 'limit');
      }
      const cursor = query.get('cursor');
      const offset = cursor === null ? 0 : Number(/^cur_(\d+)$/.exec(cursor)?.[1] ?? NaN);
      if (!Number.isInteger(offset)) throw invalid('cursor is not valid', 'cursor');
      const includeHolds = query.get('includeHolds') !== 'false';
      const includeLocks = query.get('includeLocks') === 'true';
      const rows = allTrips()
        .filter((trip) => phase === 'all' || trip.phase === phase)
        .filter((trip) => includeHolds || !UNPAID_STATUSES.includes(trip.status))
        .filter((trip) => includeLocks || trip.type !== 'price_lock')
        .sort((a, b) => {
          // upcoming, then past, then cancelled (only `phase=all` mixes them)
          const rank = PHASES.indexOf(a.phase) - PHASES.indexOf(b.phase);
          if (rank !== 0) return rank;
          const x = departureOf(a);
          const y = departureOf(b);
          const order = x < y ? -1 : x > y ? 1 : 0;
          // what comes next first; what is over, most recent first (ties keep their order)
          return (a.phase === 'upcoming' ? 1 : -1) * order;
        });
      const items = rows.slice(offset, offset + limit);
      const hasMore = offset + limit < rows.length;
      /** @type {Record<string, unknown>} */
      const page = { items, hasMore, total: rows.length };
      if (hasMore) page.cursor = `cur_${offset + limit}`;
      return ok(page);
    })
  );

  const flightStatus = http.get(
    url('trips.flightStatus'),
    handle(({ request }) => {
      const query = new URL(request.url).searchParams;
      const bookingId = str(query.get('bookingId'));
      if (bookingId) {
        requireSession(request);
        const trip = presentedTrip(bookingId);
        return ok(
          segmentsOf(trip).map((segment) =>
            statusOf(segment, flightOf(segment), trip.phase === 'cancelled')
          )
        );
      }
      const carrier = (str(query.get('carrier')) || '').toUpperCase();
      const number = (str(query.get('flightNumber')) || '').toUpperCase();
      const date = str(query.get('date')) || '';
      if (!/^[A-Z0-9]{2,3}$/.test(carrier)) throw invalid('carrier is required', 'carrier');
      if (!/^\d{1,4}[A-Z]?$/.test(number)) {
        throw invalid('flightNumber is required', 'flightNumber');
      }
      if (!DATE_RE.test(date)) throw invalid('date must be YYYY-MM-DD', 'date');
      if (Number(number.replace(/\D/g, '')) === 0) {
        throw new Reply(404, 'NOT_FOUND', `Flight ${carrier}${number} was not found on ${date}`);
      }
      const flight = `${carrier}${number}`;
      const booked = allTrips()
        .flatMap((trip) => segmentsOf(trip))
        .find(
          (segment) =>
            flightOf(segment) === flight && String(segment.departureAt).slice(0, 10) === date
        );
      const segment = booked
        ? { ...booked, id: `${flight}:${date}`, status: undefined, flown: undefined }
        : {
            id: `${flight}:${date}`,
            departureAt: `${date}T09:00:00`,
            arrivalAt: `${date}T11:15:00`,
          };
      return ok([statusOf(segment, flight, false)]);
    })
  );

  const checkIn = http.get(
    url('trips.checkIn'),
    handle(({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      return ok({ perSegment: trip.phase === 'cancelled' ? [] : checkInOf(trip) });
    })
  );

  const boardingPasses = http.get(
    url('trips.boardingPasses'),
    handle(({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      if (trip.phase !== 'upcoming') return ok([]);
      const at = now();
      const ready = new Set(
        checkInOf(trip)
          .filter((slot) => {
            const segment = segmentsOf(trip).find((s) => s.id === slot.segmentId);
            const departure = ms(segment && segment.departureAt);
            return at >= (ms(slot.opensAt) ?? Infinity) && at < (departure ?? 0);
          })
          .map((slot) => slot.segmentId)
      );
      const passes = segmentsOf(trip)
        .filter((segment) => ready.has(segment.id))
        .flatMap((segment) =>
          list(trip.travelers).map((traveler) => ({
            type: 'boarding_pass',
            label: `Boarding pass ${flightOf(segment)} ${traveler.firstName} ${traveler.lastName}`,
            url: `${baseUrl}/v1/bookings/${encodeURIComponent(trip.id)}/boarding-passes/${encodeURIComponent(
              segment.id
            )}/${encodeURIComponent(traveler.id)}`,
            available: true,
            passengerId: traveler.id,
            segmentId: segment.id,
          }))
        );
      return ok(passes);
    })
  );

  const invoice = http.post(
    url('trips.invoice.request'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      const body = await bodyOf(request);
      const gst = isObject(body.gst) ? body.gst : undefined;
      if (body.gst !== undefined && !gst) throw invalid('gst must be an object', '/gst');
      if (gst && !GSTIN_RE.test(String(gst.number || '').toUpperCase())) {
        throw invalid('gst.number is not a valid GSTIN', '/gst/number');
      }
      if (gst && !str(gst.company)) throw invalid('gst.company is required', '/gst/company');
      if (body.email !== undefined && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(body.email))) {
        throw invalid('email is not valid', '/email');
      }
      if (UNPAID_STATUSES.includes(trip.status)) {
        throw new Reply(409, 'SERVICING_NOT_ALLOWED', 'An unpaid booking has no invoice yet', {
          action: gst ? 'gst_invoice' : 'invoice',
          reason: 'not_paid',
          bookingId: trip.id,
        });
      }
      const type = gst ? 'gst_invoice' : 'invoice';
      const key = `${trip.id}|${type}`;
      const invoices = db.collection(INVOICES);
      // the first request starts the generation, the document is ready from the second one on
      const ready = invoices.has(key);
      invoices.set(key, { type, bookingId: trip.id, requestedAt: iso(now()) });
      /** @type {Record<string, unknown>} */
      const invoiceDoc = {
        type,
        label: gst ? `GST invoice ${trip.reference}` : `Invoice ${trip.reference}`,
        available: ready,
      };
      if (ready) {
        invoiceDoc.url = `${baseUrl}/v1/bookings/${encodeURIComponent(trip.id)}/documents/${type}`;
      }
      return ok(invoiceDoc, undefined, ready ? 200 : 202);
    })
  );

  const changeOptions = http.get(
    url('trips.changes.options'),
    handle(({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      const allowed =
        o.changeable !== false && !blocked(trip) && trip.availableActions.includes('change');
      const penalty = money(changePenalty, currencyOf(trip));
      const at = now();
      const slices = slicesOf(trip).map((slice) => {
        const departure = ms(slice.departureAt);
        const flown = list(slice.segments).some(
          (s) => s.flown === true || s.status === 'cancelled'
        );
        const open = allowed && !flown && (departure === undefined || departure - 2 * HOUR_MS > at);
        /** @type {Record<string, unknown>} */
        const entry = { sliceId: slice.id, changeable: open };
        if (open) {
          entry.penalty = penalty;
          if (departure !== undefined) entry.deadline = shiftStamp(slice.departureAt, -2 * 60);
        }
        return entry;
      });
      const changeable = slices.some((slice) => slice.changeable === true);
      return ok({
        changeable,
        slices,
        passengers: list(trip.travelers).map((traveler) => ({
          passengerId: traveler.id,
          changeable,
        })),
        notes: changeable
          ? [
              'Changes are allowed up to 2 hours before departure.',
              'The fare difference applies on top of the change penalty.',
            ]
          : ['This booking cannot be changed online.'],
      });
    })
  );

  const changeQuote = http.post(
    url('trips.changes.quote'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      const body = await bodyOf(request);
      const offerId = str(body.offerId);
      if (!offerId) throw invalid('offerId is required', '/offerId');
      if (o.changeable === false) {
        throw new Reply(409, 'CHANGE_NOT_ALLOWED', 'Changes are not possible for this booking', {
          action: 'change',
          reason: 'not_allowed',
          bookingId: trip.id,
        });
      }
      requireAction(trip, 'change', 'CHANGE_NOT_ALLOWED', 'A change');
      if (/expired/i.test(offerId)) {
        throw new Reply(410, 'OFFER_EXPIRED', `Offer ${offerId} has expired`, { offerId });
      }
      if (/soldout/i.test(offerId)) {
        throw new Reply(410, 'SOLD_OUT', `Offer ${offerId} is sold out`, {
          offerId,
          reason: 'sold_out',
        });
      }
      const currency = currencyOf(trip);
      const even = /even/i.test(offerId);
      const difference = money(
        even ? '0' : /cheaper/i.test(offerId) ? policies.cheaperFareDifference : fareDifference,
        currency
      );
      const penalty = money(even ? '0' : changePenalty, currency);
      const total = add(difference, penalty);
      /** @type {Record<string, any>} */
      const quote = {
        id: db.nextId('chq'),
        kind: 'change',
        status: 'open',
        bookingId: trip.id,
        newOffer: replacementOffer(offerId, trip),
        fareDifference: difference,
        penalty,
        total,
        expiresAt: iso(now() + quoteTtlMs),
      };
      if (isNegative(total)) quote.refundDue = negate(total);
      db.collection(QUOTES).set(quote.id, quote);
      return ok(publicQuote(quote), undefined, 201);
    })
  );

  const changeConfirm = http.post(
    url('trips.changes.confirm'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const bookingId = String(params.id);
      tripOf(bookingId);
      const quote = quoteOf(String(params.quoteId), bookingId, 'change');
      if (quote.status === 'confirmed') return ok(copy(quote.result));
      if (expired(quote, request)) {
        throw new Reply(410, 'OFFER_EXPIRED', 'The change quote has expired', {
          offerId: quote.newOffer && quote.newOffer.id,
          quoteId: quote.id,
          bookingId,
        });
      }
      requireLive(bookingId, 'change', 'CHANGE_NOT_ALLOWED');
      const body = await bodyOf(request);
      requirePayment(quote.total, body);
      const trip = mutableTrip(bookingId);
      applyChange(trip, quote);
      /** @type {Record<string, unknown>} */
      const result = { booking: present(trip) };
      const refund = quote.refundDue
        ? createRefund(bookingId, quote.refundDue, 'original')
        : undefined;
      if (refund) result.refund = refund;
      quote.status = 'confirmed';
      quote.result = copy(result);
      return ok(result);
    })
  );

  const cancelQuote = http.post(
    url('trips.cancellation.quote'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      const body = await bodyOf(request);
      const allPassengers = list(trip.travelers).map((traveler) => String(traveler.id));
      const allSlices = slicesOf(trip).map((slice) => String(slice.id));
      let passengerIds = knownIds(body.passengerIds, allPassengers, '/passengerIds');
      let sliceIds = knownIds(body.sliceIds, allSlices, '/sliceIds');
      // a scope that names everyone, or every slice, narrows nothing
      if (passengerIds.length === allPassengers.length) passengerIds = [];
      if (sliceIds.length === allSlices.length) sliceIds = [];
      const partial = passengerIds.length > 0 || sliceIds.length > 0;
      const action = partial ? 'cancel_partial' : 'cancel';
      if (partial && o.partialCancel === false) {
        throw new Reply(
          409,
          'CANCEL_NOT_ALLOWED',
          'This booking can only be cancelled as a whole',
          {
            action,
            reason: 'partial_not_allowed',
            bookingId: trip.id,
          }
        );
      }
      requireAction(trip, action, 'CANCEL_NOT_ALLOWED', 'This cancellation');
      if (partial && cancelledBefore(tripOf(trip.id).trip, { passengerIds, sliceIds })) {
        throw new Reply(
          409,
          'CANCEL_NOT_ALLOWED',
          'This part of the booking is already cancelled',
          {
            action,
            reason: 'already_cancelled',
            bookingId: trip.id,
          }
        );
      }
      const voidEligible =
        !partial && ms(trip.voidUntil) !== undefined && now() < ms(trip.voidUntil);
      const amounts = cancellationAmounts(trip, { passengerIds, sliceIds }, voidEligible);
      /** @type {Record<string, any>} */
      const scope = {};
      if (passengerIds.length) scope.passengerIds = passengerIds;
      if (sliceIds.length) scope.sliceIds = sliceIds;
      /** @type {Record<string, any>} */
      const quote = {
        id: db.nextId('cnq'),
        kind: 'cancel',
        status: 'open',
        bookingId: trip.id,
        scope,
        ...amounts,
        refundMethods: isZero(amounts.refund) ? ['original'] : [...policies.refundMethods],
        eta: policies.refundEtaText,
        voidEligible,
        expiresAt: iso(now() + quoteTtlMs),
      };
      db.collection(QUOTES).set(quote.id, quote);
      return ok(publicQuote(quote), undefined, 201);
    })
  );

  const cancelConfirm = http.post(
    url('trips.cancellation.confirm'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const bookingId = String(params.id);
      tripOf(bookingId);
      const quote = quoteOf(String(params.quoteId), bookingId, 'cancel');
      const meta = () => ({ booking: presentedTrip(bookingId) });
      if (quote.status === 'confirmed') return ok(copy(quote.result), meta());
      const scope = {
        passengerIds: strings(quote.scope.passengerIds),
        sliceIds: strings(quote.scope.sliceIds),
      };
      const partial = scope.passengerIds.length > 0 || scope.sliceIds.length > 0;
      if (expired(quote, request)) {
        throw new Reply(409, 'CANCEL_NOT_ALLOWED', 'The cancellation quote has expired', {
          action: partial ? 'cancel_partial' : 'cancel',
          reason: 'quote_expired',
          quoteId: quote.id,
          bookingId,
        });
      }
      // two quotes for one booking: only the first one confirmed cancels (and refunds) it
      requireLive(bookingId, partial ? 'cancel_partial' : 'cancel', 'CANCEL_NOT_ALLOWED');
      const body = await bodyOf(request);
      if (body.acknowledge !== true) {
        throw invalid('acknowledge must be true to cancel', '/acknowledge');
      }
      if (!quote.refundMethods.includes(body.refundMethod)) {
        throw invalid('refundMethod is not offered by this quote', '/refundMethod');
      }
      if (partial) {
        const stored = mutableTrip(bookingId);
        // two quotes for the same scope: only the first one confirmed cancels (and refunds) it
        if (cancelledBefore(stored, scope)) {
          throw new Reply(
            409,
            'CANCEL_NOT_ALLOWED',
            'This part of the booking is already cancelled',
            {
              action: 'cancel_partial',
              reason: 'already_cancelled',
              quoteId: quote.id,
              bookingId,
            }
          );
        }
        applyPartialCancellation(stored, scope, moneyOf(quote.share));
      } else cancelBooking(bookingId);
      /** @type {Record<string, unknown>} */
      const cancellation = { id: db.nextId('cxl'), bookingId, status: 'cancelled' };
      const refund = createRefund(bookingId, quote.refund, body.refundMethod);
      if (refund) cancellation.refund = refund;
      quote.status = 'confirmed';
      quote.result = copy(cancellation);
      return ok(cancellation, meta());
    })
  );

  const refundsOfBooking = http.get(
    url('trips.refunds'),
    handle(({ request, params }) => {
      requireSession(request);
      const { trip } = tripOf(String(params.id));
      const rows = [...db.collection(REFUNDS).values()]
        .filter((refund) => refund.bookingId === trip.id)
        .map(refundNow);
      return ok(rows);
    })
  );

  const refundStatus = http.get(
    url('trips.refundStatus'),
    handle(({ request, params }) => {
      requireSession(request);
      seed();
      const refund = db.collection(REFUNDS).get(String(params.id));
      if (!refund) throw new Reply(404, 'NOT_FOUND', `Refund ${params.id} was not found`);
      return ok(refundNow(refund));
    })
  );

  /** @param {Record<string, any>} disruption @param {Trip} trip @returns {Disruption} */
  function presentDisruption(disruption, trip) {
    const { shiftMinutes: _shift, ...rest } = copy(disruption);
    const refund = paidOf(trip);
    rest.options = list(rest.options).map((option) =>
      option.type === 'refund' || option.type === 'voucher' ? { ...option, refund } : option
    );
    return rest;
  }

  const disruptions = http.get(
    url('trips.disruptions'),
    handle(({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      return ok(disruptionsOf(trip.id).map((entry) => presentDisruption(entry, trip)));
    })
  );

  const disruptionRespond = http.post(
    url('trips.disruptions.respond'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const bookingId = String(params.id);
      const before = presentedTrip(bookingId);
      const disruption = disruptionsOf(bookingId).find((entry) => entry.id === String(params.did));
      if (!disruption) {
        throw new Reply(404, 'NOT_FOUND', `Disruption ${params.did} was not found`);
      }
      const body = await bodyOf(request);
      const option = list(disruption.options).find((entry) => entry.id === body.optionId);
      if (!option) throw invalid('optionId is not an option of this disruption', '/optionId');
      const closed = ms(disruption.respondBy) !== undefined && now() >= ms(disruption.respondBy);
      if (disruption.status !== 'open' || closed) {
        throw new Reply(409, 'SERVICING_NOT_ALLOWED', 'This disruption can no longer be answered', {
          action: 'support',
          reason: disruption.status !== 'open' ? 'already_responded' : 'response_window_closed',
          bookingId,
        });
      }
      /** @type {Refund|undefined} */
      let refund;
      if (option.type === 'refund' || option.type === 'voucher') {
        refund = createRefund(
          bookingId,
          paidOf(before),
          option.type === 'voucher' ? 'voucher' : 'original'
        );
        cancelBooking(bookingId);
      } else {
        // accept: the new times of the airline; alternative: the same flights a day later
        const minutes =
          option.type === 'alternative' ? 24 * 60 : Number(disruption.shiftMinutes) || 0;
        const affected = new Set(strings(disruption.segmentIds));
        for (const slice of slicesOf(mutableTrip(bookingId))) {
          const hit = list(slice.segments).filter((segment) => affected.has(segment.id));
          for (const segment of hit) {
            segment.departureAt = shiftStamp(segment.departureAt, minutes);
            segment.arrivalAt = shiftStamp(segment.arrivalAt, minutes);
          }
          if (hit.length) {
            const segments = list(slice.segments);
            slice.departureAt = segments[0].departureAt;
            slice.arrivalAt = segments[segments.length - 1].arrivalAt;
          }
        }
      }
      disruption.status = 'responded';
      disruption.response = { optionId: option.id, at: iso(now()) };
      /** @type {Record<string, unknown>} */
      const meta = { disruptionId: disruption.id, optionId: option.id };
      if (refund) meta.refund = refund;
      return ok(presentedTrip(bookingId), meta);
    })
  );

  /** @param {string} bookingId @returns {SelectedAncillary[]} add‑ons selected and not yet paid */
  function unpaidSelections(bookingId) {
    const selected = db.has('selections') ? db.collection('selections').get(bookingId) : undefined;
    const paid = new Set(list(db.collection(AMENDMENTS).get(bookingId)));
    return copy(list(selected).filter((entry) => isObject(entry) && !paid.has(entry.id)));
  }

  const amendmentQuote = http.post(
    url('trips.amendment.quote'),
    handle(({ request, params }) => {
      requireSession(request);
      const trip = presentedTrip(String(params.id));
      const reason = blocked(trip);
      const items = unpaidSelections(trip.id);
      if (reason || items.length === 0) {
        throw new Reply(
          409,
          'SERVICING_NOT_ALLOWED',
          'There is nothing to pay for on this booking',
          {
            action: 'add_bags',
            reason: reason || 'nothing_to_amend',
            bookingId: trip.id,
          }
        );
      }
      const currency = (moneyOf(items[0].price) || paidOf(trip)).currency;
      const prices = items.map((item) => moneyOf(item.price) || money('0', currency));
      if (prices.some((price) => price.currency !== currency)) {
        throw new Reply(
          409,
          'SERVICING_NOT_ALLOWED',
          'The add-ons are priced in several currencies',
          {
            action: 'add_bags',
            reason: 'mixed_currencies',
            bookingId: trip.id,
          }
        );
      }
      const total = prices.reduce((acc, price) => add(acc, price), money('0', currency));
      const quote = {
        id: db.nextId('amq'),
        kind: 'amendment',
        status: 'open',
        bookingId: trip.id,
        total,
        items,
        expiresAt: iso(now() + quoteTtlMs),
      };
      db.collection(QUOTES).set(quote.id, quote);
      return ok(publicQuote(quote), undefined, 201);
    })
  );

  const amendmentConfirm = http.post(
    url('trips.amendment.confirm'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const bookingId = String(params.id);
      tripOf(bookingId);
      const body = await bodyOf(request);
      const named = str(body.quoteId);
      const latest = [...db.collection(QUOTES).values()]
        .filter((q) => q.kind === 'amendment' && q.bookingId === bookingId)
        .pop();
      const quote = named ? quoteOf(named, bookingId, 'amendment') : latest;
      if (!quote) {
        throw new Reply(409, 'SERVICING_NOT_ALLOWED', 'Request an amendment quote first', {
          action: 'add_bags',
          reason: 'quote_required',
          bookingId,
        });
      }
      if (quote.status === 'confirmed') return ok(copy(quote.result));
      if (expired(quote, request)) {
        throw new Reply(409, 'SERVICING_NOT_ALLOWED', 'The amendment quote has expired', {
          action: 'add_bags',
          reason: 'quote_expired',
          quoteId: quote.id,
          bookingId,
        });
      }
      requireLive(bookingId, 'add_bags', 'SERVICING_NOT_ALLOWED');
      requirePayment(quote.total, body);
      const trip = mutableTrip(bookingId);
      const paid = db.collection(AMENDMENTS);
      paid.set(bookingId, [...list(paid.get(bookingId)), ...quote.items.map((item) => item.id)]);
      if (isObject(trip.itinerary)) {
        const known = new Set(list(trip.itinerary.ancillaries).map((entry) => entry.id));
        trip.itinerary.ancillaries = [
          ...list(trip.itinerary.ancillaries),
          ...copy(quote.items).filter((item) => !known.has(item.id)),
        ];
      }
      const total = isObject(trip.payment) ? moneyOf(trip.payment.total) : undefined;
      if (total && total.currency === quote.total.currency) {
        const next = add(total, quote.total);
        trip.payment = { ...trip.payment, total: next, paid: next };
      }
      const result = { booking: present(trip) };
      quote.status = 'confirmed';
      quote.result = copy(result);
      return ok(result);
    })
  );

  const requestsList = http.get(
    url('trips.requests.list'),
    handle(({ request, params }) => {
      requireSession(request);
      const { trip } = tripOf(String(params.id));
      return ok(copy(list(db.collection(REQUESTS).get(trip.id))));
    })
  );

  /** One resolver for the four request keys that post to the same path. */
  const submitRequest = handle(async ({ request, params }) => {
    requireSession(request);
    const trip = presentedTrip(String(params.id));
    const body = await bodyOf(request);
    const type = str(body.type);
    if (!type) throw invalid('type is required', '/type');
    const action = REQUEST_ACTIONS[type] || 'support';
    const reason =
      trip.phase === 'cancelled'
        ? 'already_cancelled'
        : REQUEST_ACTIONS[type] && !trip.availableActions.includes(action)
          ? 'not_allowed'
          : undefined;
    if (reason) {
      throw new Reply(
        409,
        'SERVICING_NOT_ALLOWED',
        'This request is not possible for this booking',
        {
          action,
          reason,
          bookingId: trip.id,
        }
      );
    }
    const passengers = list(trip.travelers).map((traveler) => String(traveler.id));
    /** @type {Record<string, unknown>} */
    const details = {};
    if (type === 'name_correction' || type === 'special_assistance') {
      if (!passengers.includes(String(body.passengerId))) {
        throw invalid('passengerId is not a traveler of this booking', '/passengerId');
      }
      details.passengerId = String(body.passengerId);
    }
    if (type === 'name_correction') {
      if (!isObject(body.fields) || Object.keys(body.fields).length === 0) {
        throw invalid('fields must name what to correct', '/fields');
      }
      details.fields = copy(body.fields);
    }
    if (type === 'special_assistance') {
      if (!Array.isArray(body.codes) || body.codes.length === 0) {
        throw invalid('codes must list at least one assistance code', '/codes');
      }
      details.codes = strings(body.codes);
    }
    if (type === 'split_pnr') {
      const ids = knownIds(body.passengerIds, passengers, '/passengerIds');
      if (ids.length === 0 || ids.length === passengers.length) {
        throw invalid('passengerIds must name some, not all, of the travelers', '/passengerIds');
      }
      details.passengerIds = ids;
    }
    if (!REQUEST_ACTIONS[type] && !str(body.note)) throw invalid('note is required', '/note');
    const attachments = list(body.attachments).length + list(body.attachmentRefs).length;
    if (attachments) details.attachments = attachments;
    /** @type {Record<string, unknown>} */
    const record = {
      id: db.nextId('srq'),
      bookingId: trip.id,
      type,
      // a split needs an agent at once; everything else waits in the queue
      status: type === 'split_pnr' ? 'in_progress' : 'submitted',
      createdAt: iso(now()),
      ...details,
    };
    const note = str(body.note) || str(body.reason);
    if (note) record.note = note;
    const requests = db.collection(REQUESTS);
    requests.set(trip.id, [...list(requests.get(trip.id)), record]);
    return ok(copy(record), undefined, 201);
  });

  /** The request keys resolve to one path by default: each distinct path is registered once. */
  const requestRoutes = [
    ...new Set(
      [
        'trips.requests.nameCorrection',
        'trips.requests.specialAssistance',
        'trips.requests.splitPnr',
        'trips.requests.other',
      ].map(url)
    ),
  ].map((path) => http.post(path, submitRequest));

  const alertsSubscribe = http.post(
    url('trips.alerts.subscribe'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const { trip } = tripOf(String(params.id));
      const body = await bodyOf(request);
      const channels = [...new Set(strings(body.channels))];
      if (channels.length === 0)
        throw invalid('channels must list at least one channel', '/channels');
      channels.forEach((channel, index) => {
        if (!ALERT_CHANNELS.includes(channel)) {
          throw invalid(`${channel} is not a notification channel`, `/channels/${index}`);
        }
      });
      db.collection(ALERTS).set(trip.id, channels);
      return ok({ bookingId: trip.id, channels, subscribed: true });
    })
  );

  const alertsUnsubscribe = http.delete(
    url('trips.alerts.unsubscribe'),
    handle(({ request, params }) => {
      requireSession(request);
      const { trip } = tripOf(String(params.id));
      db.collection(ALERTS).delete(trip.id);
      return new HttpResponse(null, { status: 204 });
    })
  );

  const rate = http.post(
    url('trips.rate'),
    handle(async ({ request, params }) => {
      requireSession(request);
      const { trip } = tripOf(String(params.id));
      const body = await bodyOf(request);
      if (!Number.isInteger(body.score) || body.score < 1 || body.score > 5) {
        throw invalid('score must be an integer from 1 to 5', '/score');
      }
      const ratings = db.collection(RATINGS);
      if (ratings.has(trip.id)) {
        throw new Reply(409, 'CONFLICT', 'This trip was already rated', { bookingId: trip.id });
      }
      ratings.set(trip.id, { score: body.score, comment: str(body.comment), at: iso(now()) });
      return new HttpResponse(null, { status: 204 });
    })
  );

  return [
    tripsList,
    flightStatus,
    checkIn,
    boardingPasses,
    invoice,
    changeOptions,
    changeQuote,
    changeConfirm,
    cancelQuote,
    cancelConfirm,
    ...(o.refundsRoute === false ? [] : [refundsOfBooking]),
    refundStatus,
    disruptions,
    disruptionRespond,
    amendmentQuote,
    amendmentConfirm,
    requestsList,
    ...requestRoutes,
    alertsSubscribe,
    alertsUnsubscribe,
    rate,
  ];
}

/** Handlers of one default post‑booking backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
