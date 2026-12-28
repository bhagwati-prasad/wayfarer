/**
 * Trips module of the Wayfarer SDK (docs/api/08-trips.md §1, docs/BACKEND-MAPPING.md §2.9, §4 C‑33):
 * a booking seen after purchase. It lists the trips of the signed‑in customer per phase with cursor
 * paging (`/v1/me/trips`), loads one trip from the Amadeus‑shaped order route through the order
 * adapter (`fromFlightOrder` + `toTrip`), offers the pure view helpers (`phaseOf`, `nextSegment`,
 * `summary`, `canDo`, `rebookParams`) and runs every servicing flow as quote → confirm: changes
 * (options, reshop through the search module, quote, confirm with payment or refund), cancellation
 * (whole booking or a scope of travelers / slices), refunds, airline disruptions, post‑booking
 * ancillaries and their payable amendment, service requests, flight status, check‑in, boarding
 * passes, documents, invoices, alerts, pay‑now, void and rating. It owns the `trips` slice `{ byId,
 * byPhase, current, changeOptions, changeQuote, cancelQuote, refunds, disruptions,
 * pendingAmendment }`, which is memory‑only and flagged `secret` because a trip carries traveler
 * documents. Safety rules it keeps: every request runs under an abort handle of the module (so
 * `destroy()` and a change of the signed‑in user stop it whatever tag the caller gave it, and an
 * answer that still arrives is never stored or announced), is never cached nor answered by an
 * identical request in flight; a read that was asked for before a servicing action changed the
 * booking does not overwrite its result; only the latest `get` / `byReference` chooses
 * `trips.current`; a confirm (change, cancellation, amendment, disruption answer, void, pay‑now)
 * called twice while it runs is sent once; money is collected once per quote and a confirm is only
 * sent for a payment that went through. It must not: reach the network other than through
 * `ctx.http` and the endpoint keys of `core/endpoints.js`, import another domain module (siblings —
 * `booking`, `search`, `ancillaries` — are reached lazily through `ctx.modules`, payments only
 * through the `ctx.payments` port), build or parse Amadeus payloads itself (that is the adapters'
 * job), report an order change as done that the order route cannot carry, keep module‑level
 * mutable state, start a timer outside `ctx.timers` (the only timers are the quote expiries,
 * cleared by `destroy()`), persist anything, log through `console` or throw anything but the
 * classes of `errors/index.js`.
 */

import {
  AbortError,
  ApiError,
  NotFoundError,
  OfferExpiredError,
  OfferUnavailableError,
  PaymentError,
  ServicingError,
  UnsupportedError,
  ValidationError,
} from '../errors/index.js';
import { unscopeId } from '../adapters/amadeus/common.js';
import {
  fromFlightOrder,
  fromRebookRules,
  fromRefundPreview,
  fromRemarks,
  toPatchRequest,
  toTrip,
} from '../adapters/amadeus/orders.js';
import { fromFlightOffer } from '../adapters/amadeus/search.js';
import { combineSignals } from '../utils/async.js';
import { addDays, diffDays, today as todayIn } from '../utils/datetime.js';
import { isNegative, isZero, money } from '../utils/money.js';
import { isPlainObject } from '../utils/object.js';
import { documentValid, isEmail, isGstin, isNameValid, isPhone } from '../utils/validation.js';

/** @typedef {import('../types.js').Booking} Booking */
/** @typedef {import('../types.js').BookingStatus} BookingStatus */
/** @typedef {import('../types.js').CabinClass} CabinClass */
/** @typedef {import('../types.js').CancelQuote} CancelQuote */
/** @typedef {import('../types.js').Cancellation} Cancellation */
/** @typedef {import('../types.js').ChangeOptions} ChangeOptions */
/** @typedef {import('../types.js').ChangeQuote} ChangeQuote */
/** @typedef {import('../types.js').CheckInInfo} CheckInInfo */
/** @typedef {import('../types.js').Contact} Contact */
/** @typedef {import('../types.js').DateStr} DateStr */
/** @typedef {import('../types.js').DateTime} DateTime */
/** @typedef {import('../types.js').Disruption} Disruption */
/** @typedef {import('../types.js').Document} Document */
/** @typedef {import('../types.js').FlightStatus} FlightStatus */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').Offer} Offer */
/** @typedef {import('../types.js').PaxCounts} PaxCounts */
/** @typedef {import('../types.js').PaymentIntent} PaymentIntent */
/** @typedef {import('../types.js').PaymentUiOptions} PaymentUiOptions */
/** @typedef {import('../types.js').Phase} Phase */
/** @typedef {import('../types.js').Refund} Refund */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').SearchParams} SearchParams */
/** @typedef {import('../types.js').SearchSession} SearchSession */
/** @typedef {import('../types.js').Segment} Segment */
/** @typedef {import('../types.js').SelectedAncillary} SelectedAncillary */
/** @typedef {import('../types.js').ServiceRequest} ServiceRequest */
/** @typedef {import('../types.js').Slice} Slice */
/** @typedef {import('../types.js').TravelDocument} TravelDocument */
/** @typedef {import('../types.js').Traveler} Traveler */
/** @typedef {import('../types.js').Trip} Trip */
/** @typedef {import('../types.js').TripAction} TripAction */
/** @typedef {import('../types.js').TripType} TripType */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').CreateIntentParams & import('../types.js').ConfirmParams} PayParams */

/**
 * A trip as this module keeps it: the `Trip` of docs/api/00-types.md plus the service requests
 * raised on it (`trips.requests.*`) and, when it was read from the order route, the wire order.
 * @typedef {Trip & { requests?: ServiceRequest[], raw?: Record<string, unknown> }} TripRecord
 */

/**
 * What `trips.summary` returns: the facts a trip card shows, with the labels already translated.
 * @typedef {Object} TripSummary
 * @property {string} bookingId
 * @property {string} reference  OTA booking reference
 * @property {string} [pnr]
 * @property {BookingStatus} status
 * @property {string} statusLabel  `common.bookingStatuses.<status>`
 * @property {Phase} phase  computed at call time (`trips.phaseOf`)
 * @property {string} phaseLabel  `common.tripPhases.<phase>`
 * @property {TripType} tripType
 * @property {string} tripTypeLabel  `common.tripTypes.<tripType>`
 * @property {string} title  `DEL → BOM` (`DEL ⇄ BOM` for a round trip, every stop of a multi‑city trip)
 * @property {string} origin  IATA code of the first departure (`''` when the trip has no flight)
 * @property {string} destination  IATA code of the destination (the turnaround of a round trip)
 * @property {string} originName  city or airport name when known, else the code
 * @property {string} destinationName
 * @property {DateTime} [departureAt]  first departure (airport‑local)
 * @property {DateTime} [arrivalAt]  last arrival (airport‑local)
 * @property {DateTime} [returnAt]  departure of the return slice of a round trip
 * @property {number} sliceCount
 * @property {number} segmentCount
 * @property {number} stops  most stops on one slice
 * @property {string[]} carriers  marketing airline codes, in order of travel, without repeats
 * @property {string[]} flightNumbers  `AI865`, in order of travel
 * @property {number} travelerCount
 * @property {string[]} travelerNames  `Rohan Sharma`
 * @property {Money} [total]
 * @property {Money} [due]
 * @property {Segment|null} nextSegment
 * @property {TripAction[]} actions  the `availableActions` that `trips.canDo` allows right now
 * @property {boolean} hasDisruption  an open disruption is known for the trip
 */

/**
 * Cached page state of one phase (docs/README.md §5).
 * @typedef {Object} PhaseBucket
 * @property {ReadonlyArray<string>} ids  booking ids loaded so far, in backend order
 * @property {string} [cursor]  cursor of the next page
 * @property {boolean} loaded  at least one page was loaded
 * @property {boolean} hasMore
 * @property {number} [total]
 */

/**
 * The amendment (post‑booking add‑ons) waiting to be paid. `quoted: false` while it only mirrors
 * what the ancillaries module selected; `amendment.quote` makes it a priced quote with an expiry.
 * @typedef {Object} PendingAmendment
 * @property {string} bookingId
 * @property {string} [id]  quote id, when the backend issues one
 * @property {SelectedAncillary[]} items
 * @property {Money} [total]
 * @property {DateTime} [expiresAt]
 * @property {boolean} quoted
 * @property {boolean} [expired]
 */

/**
 * State of the `trips` slice (docs/README.md §5; `changeOptions` and `pendingAmendment` per
 * docs/api/08-trips.md). `refunds` and `disruptions` are keyed by booking id; a quote whose expiry
 * passed stays in place flagged `expired: true` until it is replaced, confirmed or invalidated.
 * @typedef {Object} TripsState
 * @property {Readonly<Record<string, TripRecord>>} byId
 * @property {Readonly<Record<Phase, PhaseBucket>>} byPhase
 * @property {TripRecord|null} current
 * @property {(ChangeOptions & { bookingId: string })|null} changeOptions
 * @property {(ChangeQuote & { expired?: boolean })|null} changeQuote
 * @property {(CancelQuote & { expired?: boolean })|null} cancelQuote
 * @property {Readonly<Record<string, Refund[]>>} refunds
 * @property {Readonly<Record<string, Disruption[]>>} disruptions
 * @property {PendingAmendment|null} pendingAmendment
 */

/**
 * Public API of the module (`client.trips`).
 * @typedef {Object} TripsApi
 * @property {(params?: { phase?: Phase|'all', cursor?: string, limit?: number, includeLocks?: boolean, includeHolds?: boolean }, opts?: RequestOpts) => Promise<import('../types.js').Page<Trip>>} list
 * @property {(bookingId: string, options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<Trip>} get
 * @property {() => Trip|null} current
 * @property {(params: { reference: string, lastName: string, email?: string }, opts?: RequestOpts) => Promise<Trip>} byReference
 * @property {(booking: Booking) => Phase} phaseOf
 * @property {(trip: Trip) => Segment|null} nextSegment
 * @property {(trip: Trip, t?: (key: string, vars?: Record<string, unknown>, opts?: { default?: string }) => string) => TripSummary} summary
 * @property {(trip: Trip, action: TripAction) => boolean} canDo
 * @property {(trip: Trip) => SearchParams} rebookParams
 * @property {(target: string | { carrier: string, flightNumber: string, date: DateStr }, opts?: RequestOpts) => Promise<FlightStatus[]>} flightStatus
 * @property {(bookingId: string, opts?: RequestOpts) => Promise<CheckInInfo>} checkIn
 * @property {(bookingId: string, opts?: RequestOpts) => Promise<Document[]>} boardingPasses
 * @property {(bookingId: string, opts?: RequestOpts) => Promise<Document[]>} documents
 * @property {(bookingId: string, type: Document['type'], opts?: RequestOpts) => Promise<Blob>} download
 * @property {{ request: (bookingId: string, params?: { gst?: Contact['gst'], email?: string }, opts?: RequestOpts) => Promise<Document> }} invoice
 * @property {{
 *   options: (bookingId: string, opts?: RequestOpts) => Promise<ChangeOptions>,
 *   search: (bookingId: string, params: { sliceIds: string[], dates: Record<string, DateStr>, passengerIds?: string[], cabin?: CabinClass }, opts?: RequestOpts) => Promise<SearchSession>,
 *   quote: (bookingId: string, params: { offerId: string }, opts?: RequestOpts) => Promise<ChangeQuote>,
 *   confirm: (quoteId: string, options?: { payment?: PayParams }, ui?: PaymentUiOptions, opts?: RequestOpts) => Promise<{ booking: Booking, intent?: PaymentIntent, refund?: Refund }>,
 * }} changes
 * @property {{
 *   quote: (bookingId: string, scope?: { passengerIds?: string[], sliceIds?: string[], reason?: string }, opts?: RequestOpts) => Promise<CancelQuote>,
 *   confirm: (quoteId: string, params: { refundMethod: 'original'|'wallet'|'voucher', reason?: string, acknowledge: true }, opts?: RequestOpts) => Promise<Cancellation>,
 * }} cancellation
 * @property {(bookingId: string, options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<Refund[]>} refunds
 * @property {(refundId: string, opts?: RequestOpts) => Promise<Refund>} refundStatus
 * @property {((bookingId: string, opts?: RequestOpts) => Promise<Disruption[]>) & { respond: (bookingId: string, disruptionId: string, params: { optionId: string }, opts?: RequestOpts) => Promise<Trip> }} disruptions
 * @property {(bookingId: string) => Record<string, any>} ancillaries
 * @property {{
 *   quote: (bookingId: string, opts?: RequestOpts) => Promise<{ total: Money, items: SelectedAncillary[], expiresAt: DateTime }>,
 *   confirm: (bookingId: string, options?: { payment?: PayParams }, ui?: PaymentUiOptions, opts?: RequestOpts) => Promise<{ booking: Booking, intent?: PaymentIntent }>,
 * }} amendment
 * @property {{
 *   nameCorrection: (bookingId: string, params: { passengerId: string, fields: Partial<Traveler>, reason?: string }, opts?: RequestOpts) => Promise<ServiceRequest>,
 *   specialAssistance: (bookingId: string, params: { passengerId: string, codes: string[], note?: string }, opts?: RequestOpts) => Promise<ServiceRequest>,
 *   updateContact: (bookingId: string, contact: Partial<Contact>, opts?: RequestOpts) => Promise<ServiceRequest>,
 *   updateDocuments: (bookingId: string, params: { passengerId: string, documents: TravelDocument[] }, opts?: RequestOpts) => Promise<ServiceRequest>,
 *   splitPnr: (bookingId: string, params: { passengerIds: string[] }, opts?: RequestOpts) => Promise<ServiceRequest>,
 *   other: (bookingId: string, params: { type: string, note: string, attachments?: unknown[] }, opts?: RequestOpts) => Promise<ServiceRequest>,
 *   list: (bookingId: string, opts?: RequestOpts) => Promise<ServiceRequest[]>,
 * }} requests
 * @property {{
 *   subscribe: (bookingId: string, params: { channels: ('push'|'sms'|'email'|'whatsapp')[] }, opts?: RequestOpts) => Promise<{ bookingId: string, channels: string[], subscribed: boolean }>,
 *   unsubscribe: (bookingId: string, opts?: RequestOpts) => Promise<void>,
 * }} alerts
 * @property {(bookingId: string, params: PayParams, ui?: PaymentUiOptions) => Promise<{ intent: PaymentIntent, booking: Booking }>} payNow
 * @property {(bookingId: string, opts?: RequestOpts) => Promise<Cancellation>} void
 * @property {(bookingId: string, params: { score: 1|2|3|4|5, comment?: string }, opts?: RequestOpts) => Promise<void>} rate
 * @property {(bookingId?: string) => void} invalidate
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'trips';
/** Tag of every request of this module: aborted by `destroy()` and when the signed‑in user changes. */
const TAG = 'trips';
/** Header that carries the scoped token of a booking found by reference (as `modules/booking.js`). */
const SCOPED_TOKEN_HEADER = 'X-Booking-Token';
/** Tag of the reshop searches of `trips.changes.search` (docs/api/08-trips.md). */
const CHANGE_TAG = 'change';
/** @type {ReadonlyArray<Phase>} */
const PHASES = Object.freeze(['upcoming', 'past', 'cancelled']);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
/** Longest delay a platform timer takes (2^31 − 1 ms); a quote that lives longer gets no timer. */
const MAX_TIMER_MS = 2147483647;
const MAX_NOTE_LENGTH = 2000;
const MAX_ATTACHMENTS = 10;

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
/** Statuses of a booking nobody travels on (as `orders.toTrip` reads them). */
const DEAD_STATUSES = Object.freeze(['cancelled', 'refunded', 'expired', 'failed']);
/** Statuses in which a booking still waits for its payment (`trips.payNow`). */
const PAYABLE_STATUSES = Object.freeze(['on_hold', 'pending_payment']);
/** Statuses in which an order without issued tickets can simply be deleted (`trips.void`). */
const DELETABLE_STATUSES = Object.freeze(['on_hold', 'pending_payment', 'confirmed']);
/** @type {ReadonlyArray<TripAction>} */
const TRIP_ACTIONS = Object.freeze([
  'change',
  'cancel',
  'cancel_partial',
  'add_seats',
  'add_bags',
  'add_meals',
  'check_in',
  'name_correction',
  'special_assistance',
  'update_contact',
  'update_documents',
  'split_pnr',
  'download_eticket',
  'invoice',
  'gst_invoice',
  'resend',
  'pay_now',
  'void',
  'rebook',
  'support',
]);
const REFUND_STATUSES = Object.freeze(['requested', 'processing', 'completed', 'failed']);
const REFUND_METHODS = Object.freeze(['original', 'wallet', 'voucher']);
const CANCELLATION_STATUSES = Object.freeze(['processing', 'cancelled', 'failed']);
const FLIGHT_STATUSES = Object.freeze([
  'scheduled',
  'on_time',
  'delayed',
  'departed',
  'landed',
  'cancelled',
  'diverted',
]);
const CHECK_IN_STATUSES = Object.freeze(['not_open', 'open', 'closed', 'done']);
const DISRUPTION_TYPES = Object.freeze(['schedule_change', 'cancellation', 'reaccommodation']);
const DISRUPTION_OPTION_TYPES = Object.freeze(['accept', 'alternative', 'refund', 'voucher']);
const REQUEST_STATUSES = Object.freeze(['submitted', 'in_progress', 'done', 'rejected']);
const ALERT_CHANNELS = Object.freeze(['push', 'sms', 'email', 'whatsapp']);
const CABINS = Object.freeze(['economy', 'premium_economy', 'business', 'first']);
const DOCUMENT_TYPES = Object.freeze([
  'passport',
  'national_id',
  'visa',
  'driving_licence',
  'other',
]);
/** Traveler fields a name correction may carry. */
const NAME_FIELDS = Object.freeze(['firstName', 'middleName', 'lastName', 'secondLastName']);
const CORRECTION_FIELDS = Object.freeze([...NAME_FIELDS, 'title', 'gender', 'dob']);
/** Contact fields the order route can carry (the emergency contact is not one of them, C‑26). */
const CONTACT_FIELDS = Object.freeze([
  'email',
  'phone',
  'address',
  'gst',
  'language',
  'company',
  'purpose',
]);
/** Passenger type → the `PaxCounts` member it is counted under. */
const PAX_COUNT_KEYS = Object.freeze({
  ADT: 'adults',
  STU: 'adults',
  CHD: 'children',
  INF: 'infants',
  INS: 'infantsSeated',
  YTH: 'youth',
  SRC: 'seniors',
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CARRIER_RE = /^[A-Z0-9]{2,3}$/;
const FLIGHT_NUMBER_RE = /^\d{1,4}[A-Z]?$/;
const SSR_CODE_RE = /^[A-Z0-9]{4}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const REQUEST_TYPE_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** A timestamp that names an instant: it ends with `Z` or a UTC offset. */
const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** @type {Readonly<PhaseBucket>} */
const EMPTY_BUCKET = Object.freeze({
  ids: Object.freeze([]),
  cursor: undefined,
  loaded: false,
  hasMore: false,
});

/** @type {Readonly<TripsState>} */
const INITIAL = Object.freeze({
  byId: Object.freeze({}),
  byPhase: Object.freeze({
    upcoming: EMPTY_BUCKET,
    past: EMPTY_BUCKET,
    cancelled: EMPTY_BUCKET,
  }),
  current: null,
  changeOptions: null,
  changeQuote: null,
  cancelQuote: null,
  refunds: Object.freeze({}),
  disruptions: Object.freeze({}),
  pendingAmendment: null,
});

// ── small helpers ────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {string|undefined} the trimmed string, `undefined` when empty */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {object} o @param {string} key */
function hasOwn(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {unknown} o @param {string} key @returns {any} own property of a plain object */
function own(o, key) {
  return isPlainObject(o) && hasOwn(o, key) ? o[key] : undefined;
}

/** @param {unknown} v @returns {Record<string, any>[]} the plain objects of a list */
function objects(v) {
  return Array.isArray(v) ? v.filter(isPlainObject) : [];
}

/** @param {unknown} v @returns {string[]} the non‑empty strings of a list, trimmed */
function strings(v) {
  return Array.isArray(v) ? /** @type {string[]} */ (v.map(str).filter(Boolean)) : [];
}

/** @param {string[]} list @returns {string[]} without repeats, order kept */
function uniq(list) {
  return [...new Set(list)];
}

/** An id that can be used as a key of a plain object (`__proto__` would re‑point the prototype). */
function safeKey(id) {
  return id !== '__proto__';
}

/** @param {number} ms @returns {DateTime} ISO‑8601 UTC timestamp without milliseconds */
function isoOf(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Epoch milliseconds of a timestamp that names an instant (`Z` or a UTC offset); `undefined` for
 * anything else — an offset‑less wall clock cannot be compared with `now` (C‑1).
 * @param {unknown} stamp
 * @returns {number|undefined}
 */
function instantMs(stamp) {
  const text = str(stamp);
  if (!text || !OFFSET_RE.test(text)) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

/** @param {unknown} v @returns {Money|undefined} a normalised `Money`, `undefined` when it is none */
function asMoney(v) {
  if (!isPlainObject(v)) return undefined;
  try {
    return money(v.amount, v.currency);
  } catch {
    return undefined;
  }
}

/** @param {Money|undefined} m @returns {boolean} strictly above zero */
function isPositive(m) {
  return Boolean(m) && !isZero(/** @type {Money} */ (m)) && !isNegative(/** @type {Money} */ (m));
}

/**
 * @param {string} path @param {string} code @param {string} message @param {object} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, message, params) {
  return params ? { path, code, message, params } : { path, code, message };
}

/** @param {string} message @param {ValidationIssue[]} issues @returns {ValidationError} */
function invalid(message, issues) {
  return new ValidationError(message, { issues });
}

/** @param {ValidationIssue[]} issues @param {string} what @throws {ValidationError} when not empty */
function assertValid(issues, what) {
  if (issues.length) throw invalid(`Invalid ${what}: ${issues[0].message}`, issues);
}

/** @param {string} what @returns {ApiError} */
function malformed(what) {
  return new ApiError(`The trips backend returned a malformed ${what}`, {
    code: 'INVALID_RESPONSE',
  });
}

/**
 * A required id argument.
 * @param {unknown} value @param {string} path
 * @returns {string}
 * @throws {ValidationError}
 */
function requireId(value, path) {
  const id = str(value);
  if (!id || !safeKey(id)) {
    const code = value === undefined || value === null || value === '' ? 'required' : 'type';
    throw invalid(`${path} must be a non-empty string`, [
      issue(path, code, `${path} must be a non-empty string`),
    ]);
  }
  return id;
}

/**
 * An options / params argument that must be a plain object (`undefined` / `null` = `{}`).
 * @param {unknown} value @param {string} path
 * @returns {Record<string, any>}
 * @throws {ValidationError}
 */
function objectArg(value, path) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw invalid(`${path} must be an object`, [issue(path, 'type', `${path} must be an object`)]);
  }
  return value;
}

/**
 * A list of ids out of an optional argument member: issues for a non‑array, an empty entry or a
 * repeat; `undefined` when the member is absent.
 * @param {unknown} value @param {string} path @param {ValidationIssue[]} issues
 * @returns {string[]|undefined}
 */
function idList(value, path, issues) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    issues.push(issue(path, 'type', `${path} must be an array of ids`));
    return undefined;
  }
  /** @type {string[]} */
  const out = [];
  value.forEach((entry, i) => {
    const id = str(entry);
    if (!id)
      issues.push(issue(`${path}[${i}]`, 'type', `${path}[${i}] must be a non-empty string`));
    else if (out.includes(id))
      issues.push(issue(`${path}[${i}]`, 'duplicate', `${id} is repeated`));
    else out.push(id);
  });
  return out;
}

/** @param {unknown} v @returns {boolean} a real calendar date written `YYYY-MM-DD` */
function isDateStr(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** @param {unknown} v @returns {boolean} whether `v` is a `Blob` / `File` (feature‑detected) */
function isBlob(v) {
  return typeof Blob !== 'undefined' && v instanceof Blob;
}

// ── trips: readers of what the backend answers ───────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, any>} a wire `FlightOrder` */
function isWireOrder(v) {
  return isPlainObject(v) && (v.type === 'flight-order' || Array.isArray(v.flightOffers));
}

/** @param {unknown} v @returns {v is Record<string, any>} a domain `Booking` / `Trip` */
function isDomainBooking(v) {
  return isPlainObject(v) && !isWireOrder(v) && str(v.id) !== undefined && safeKey(v.id);
}

/** @param {Record<string, any>} trip @returns {Slice[]} the slices of a trip, in order of travel */
function slicesOf(trip) {
  return /** @type {Slice[]} */ (
    objects(trip.itinerary && trip.itinerary.offers).flatMap((offer) => objects(offer.slices))
  );
}

/** @param {Record<string, any>} trip @returns {Segment[]} */
function segmentsOf(trip) {
  return /** @type {Segment[]} */ (slicesOf(trip).flatMap((slice) => objects(slice.segments)));
}

/** @param {unknown} place @returns {string} the IATA code of a `Place` (or of a bare code) */
function codeOf(place) {
  if (typeof place === 'string') return place.trim().toUpperCase();
  return isPlainObject(place) && typeof place.code === 'string' ? place.code.toUpperCase() : '';
}

/**
 * A domain booking (or trip) as a `TripRecord`: the list members every consumer iterates are
 * arrays, `phase` / `nextSegment` / `flightStatuses` come from `orders.toTrip` unless the backend
 * stated them (its phase and its live flight statuses win over the derived ones; a trip listed
 * under a phase without stating one is of that phase — the backend's index is authoritative).
 * @param {Record<string, any>} booking @param {number} now @param {Phase} [listedPhase]
 * @returns {TripRecord}
 */
function toTripRecord(booking, now, listedPhase) {
  /** @type {Record<string, any>} */
  const base = { ...booking, id: String(booking.id).trim() };
  for (const key of ['airlineLocators', 'tickets', 'travelers', 'documents', 'protections']) {
    if (!Array.isArray(base[key])) base[key] = [];
  }
  base.availableActions = strings(base.availableActions);
  if (!BOOKING_STATUSES.includes(base.status)) base.status = 'confirmed';
  if (!str(base.reference)) base.reference = str(base.pnr) || base.id;
  const derived = /** @type {Record<string, any>} */ (toTrip(/** @type {any} */ (base), now));
  /** @type {Record<string, any>} */
  const trip = { ...derived };
  if (PHASES.includes(booking.phase)) trip.phase = booking.phase;
  else if (listedPhase) trip.phase = listedPhase;
  if (Array.isArray(booking.flightStatuses)) {
    const live = objects(booking.flightStatuses).map(asFlightStatus);
    if (live.length) trip.flightStatuses = live;
  }
  if (trip.phase !== 'upcoming') delete trip.nextSegment;
  else if (isPlainObject(booking.nextSegment)) trip.nextSegment = booking.nextSegment;
  return /** @type {TripRecord} */ (Object.freeze(trip));
}

/**
 * What the facade adds to an Amadeus order it relays (BACKEND-MAPPING §3.12, §5.2, C‑28): the
 * policy fields Amadeus has no source for — `availableActions`, `voidUntil`, `failure`,
 * `protections`, a UTC `createdAt` — and the payment ledger (`meta.payment`, or `meta.total` for an
 * order priced in several currencies), read from the envelope `meta`, else from the order itself.
 * @param {Record<string, any>} booking @param {Record<string, any>} meta
 * @returns {Record<string, any>}
 */
function overlayFacade(booking, meta) {
  const order = isPlainObject(booking.raw) ? booking.raw : {};
  const pick = (/** @type {string} */ key) => (meta[key] !== undefined ? meta[key] : order[key]);
  /** @type {Record<string, any>} */
  const out = { ...booking };
  const actions = pick('availableActions');
  if (Array.isArray(actions)) out.availableActions = strings(actions);
  const voidUntil = str(pick('voidUntil'));
  if (voidUntil) out.voidUntil = voidUntil;
  const createdAt = str(meta.createdAt);
  if (createdAt) out.createdAt = createdAt;
  if (isPlainObject(pick('failure'))) out.failure = pick('failure');
  if (Array.isArray(pick('protections'))) out.protections = objects(pick('protections'));
  if (isPlainObject(booking.payment)) {
    const ledger = isPlainObject(meta.payment) ? meta.payment : {};
    const total = asMoney(ledger.total) || asMoney(meta.total);
    const paid = asMoney(ledger.paid);
    const due = asMoney(ledger.due);
    if (total || paid || due) {
      const before = booking.payment;
      const settled = asMoney(before.due) ? isZero(before.due) : false;
      const nothingPaid = asMoney(before.paid) ? isZero(before.paid) : true;
      out.payment = { ...before };
      if (total) {
        out.payment.total = total;
        // the adapter's paid / due mirror its own total: keep them in step with the facade's
        if (!paid && settled && !nothingPaid) out.payment.paid = { ...total };
        if (!due && !settled) out.payment.due = { ...total };
      }
      if (paid) out.payment.paid = paid;
      if (due) out.payment.due = due;
      const dueBy = str(ledger.dueBy);
      if (dueBy) out.payment.dueBy = dueBy;
    }
  }
  return out;
}

/** @param {Record<string, any>} v @returns {FlightStatus} */
function asFlightStatus(v) {
  /** @type {Record<string, any>} */
  const out = {
    ...v,
    segmentId: str(v.segmentId) || '',
    status: FLIGHT_STATUSES.includes(v.status) ? v.status : 'scheduled',
  };
  if (typeof out.delayMinutes !== 'number' || !Number.isFinite(out.delayMinutes)) {
    delete out.delayMinutes;
  }
  return /** @type {FlightStatus} */ (out);
}

/** @param {unknown} v @param {string} [bookingId] @returns {Refund|undefined} */
function toRefund(v, bookingId) {
  if (!isPlainObject(v)) return undefined;
  const id = str(v.id);
  const amount = asMoney(v.amount);
  if (!id || !amount) return undefined;
  /** @type {Record<string, any>} */
  const out = {
    ...v,
    id,
    bookingId: str(v.bookingId) || bookingId || '',
    amount,
    method: str(v.method) || 'original',
    status: REFUND_STATUSES.includes(v.status) ? v.status : 'requested',
    updatedAt: str(v.updatedAt) || '',
  };
  if (!str(out.eta)) delete out.eta;
  return /** @type {Refund} */ (out);
}

/** @param {unknown} v @returns {Document|undefined} */
function toDocument(v) {
  if (!isPlainObject(v)) return undefined;
  const type = str(v.type);
  if (!type) return undefined;
  /** @type {Record<string, any>} */
  const out = { ...v, type, label: str(v.label) || type, available: v.available === true };
  if (!str(out.url)) delete out.url;
  return /** @type {Document} */ (out);
}

/** @param {unknown} v @param {string} bookingId @returns {ServiceRequest|undefined} */
function toServiceRequest(v, bookingId) {
  if (!isPlainObject(v)) return undefined;
  const id = str(v.id);
  const type = str(v.type);
  if (!id || !type) return undefined;
  /** @type {Record<string, any>} */
  const out = {
    ...v,
    id,
    bookingId: str(v.bookingId) || bookingId,
    type,
    status: REQUEST_STATUSES.includes(v.status) ? v.status : 'submitted',
    createdAt: str(v.createdAt) || '',
  };
  if (!str(out.note)) delete out.note;
  return /** @type {ServiceRequest} */ (out);
}

/** @param {unknown} v @returns {Disruption|undefined} */
function toDisruption(v) {
  if (!isPlainObject(v)) return undefined;
  const id = str(v.id);
  if (!id) return undefined;
  /** @type {Record<string, any>} */
  const out = {
    ...v,
    id,
    type: DISRUPTION_TYPES.includes(v.type) ? v.type : 'schedule_change',
    segmentIds: strings(v.segmentIds),
    summary: str(v.summary) || '',
    options: objects(v.options)
      .filter((option) => str(option.id) && DISRUPTION_OPTION_TYPES.includes(option.type))
      .map((option) => {
        /** @type {Record<string, any>} */
        const entry = { ...option, id: str(option.id) };
        const refund = asMoney(option.refund);
        if (refund) entry.refund = refund;
        else delete entry.refund;
        return entry;
      }),
    status: v.status === 'responded' ? 'responded' : 'open',
  };
  if (!str(out.respondBy)) delete out.respondBy;
  return /** @type {Disruption} */ (out);
}

/** @param {unknown} data @returns {CheckInInfo} @throws {ApiError} */
function asCheckIn(data) {
  const rows = Array.isArray(data) ? data : isPlainObject(data) ? data.perSegment : undefined;
  if (!Array.isArray(rows)) throw malformed('check-in document');
  return {
    perSegment: objects(rows)
      .filter((row) => str(row.segmentId))
      .map((row) => {
        /** @type {Record<string, any>} */
        const entry = {
          ...row,
          segmentId: str(row.segmentId),
          opensAt: str(row.opensAt) || '',
          closesAt: str(row.closesAt) || '',
          status: CHECK_IN_STATUSES.includes(row.status) ? row.status : 'not_open',
        };
        if (!str(entry.url)) delete entry.url;
        return /** @type {CheckInInfo['perSegment'][number]} */ (entry);
      }),
  };
}

/**
 * The rows of a list answer: an array, or a `Page` (`{ items }`).
 * @param {unknown} data @param {string} what
 * @returns {unknown[]}
 * @throws {ApiError} when `data` is neither
 */
function rowsOf(data, what) {
  if (Array.isArray(data)) return data;
  if (isPlainObject(data) && Array.isArray(data.items)) return data.items;
  throw malformed(`${what} list`);
}

/**
 * Trip type of a list of slices: one slice is one way, two slices that come back to where the trip
 * started are a round trip, anything else is multi‑city.
 * @param {{ origin: string, destination: string }[]} legs
 * @returns {TripType}
 */
function tripTypeOf(legs) {
  if (legs.length <= 1) return 'one_way';
  if (
    legs.length === 2 &&
    legs[0].origin !== '' &&
    legs[0].origin === legs[1].destination &&
    legs[0].destination === legs[1].origin
  ) {
    return 'round_trip';
  }
  return 'multi_city';
}

/** @param {unknown} stamp @returns {DateStr|undefined} the local date of a timestamp */
function dateOf(stamp) {
  const text = str(stamp);
  const date = text ? text.slice(0, 10) : undefined;
  return date && isDateStr(date) ? date : undefined;
}

/**
 * Passenger counts of a list of travelers (by passenger type).
 * @param {Record<string, any>[]} travelers
 * @returns {PaxCounts}
 */
function countPax(travelers) {
  /** @type {Record<string, number>} */
  const counts = { adults: 0, children: 0, infants: 0 };
  for (const traveler of travelers) {
    const key = own(PAX_COUNT_KEYS, String(traveler.type)) || 'adults';
    counts[key] = (counts[key] || 0) + 1;
  }
  return /** @type {PaxCounts} */ (/** @type {unknown} */ (counts));
}

// ── module factory ───────────────────────────────────────────────────────────────────────────────

/**
 * Create the `trips` module (`client.trips`). Registers the `trips` slice (memory‑only, flagged
 * `secret`: a trip carries traveler documents, so it stays out of `store.snapshot()` and devtools
 * payloads), listens to `auth:login|logout|expired` to drop the trips of a previous user and to
 * `ancillaries:changed` to mirror post‑booking selections in `trips.pendingAmendment`. The network
 * functions are guarded under `trips.<fn>` (`'auth'` by default, `trips.byReference` `'guest'`); the
 * pure helpers, `current`, `ancillaries` and `invalidate` stay `'open'` unless the access policy
 * names them explicitly (docs/api/01-core.md §1.1). Effects: state `trips` (initial) · listeners on
 * `ctx.events` until `destroy()`.
 * @param {import('../core/context.js').ModuleContext} ctx
 * @returns {TripsApi}
 */
export function createTripsModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL, secret: true });

  let destroyed = false;
  /** Bumped when the signed‑in user changes: an answer of an older generation never reaches the store. */
  let generation = 0;
  /** Quote expiry timers by state key (`changeQuote`, `cancelQuote`, `pendingAmendment`). @type {Map<string, unknown>} */
  const timers = new Map();
  /** Bookings whose cached trip is known to be outdated: the next `get` reads them again. @type {Set<string>} */
  const stale = new Set();
  /** Bookings whose whole refund list was fetched (a refund learnt on the way does not count). @type {Set<string>} */
  const refundsLoaded = new Set();
  /** Abort handles of the requests in flight (see `send`). @type {Set<AbortController>} */
  const inflight = new Set();
  /** Counts the calls that choose `trips.current`: only the latest of them may set it. */
  let selection = 0;
  /** Counts the servicing actions that changed a booking; `written` keeps the count each booking was last changed at. */
  let writes = 0;
  /** @type {Map<string, number>} */
  const written = new Map();
  /** Confirms in flight by what they confirm: a second call (a double submit) shares the first. @type {Map<string, Promise<any>>} */
  const running = new Map();
  /** Payments that went through for a quote whose confirm has not succeeded yet, by quote. @type {Map<string, PaymentIntent>} */
  const collected = new Map();
  /**
   * Facade fields an order answer did not state, by trip read from it (Amadeus has no source for
   * them): what the cached trip says about them stays valid — see `putTrips`.
   * @type {WeakMap<object, { actions: boolean, voidUntil: boolean, reference: boolean }>}
   */
  const unstated = new WeakMap();

  // ── session ──

  /** @returns {boolean} */
  function isAuthenticated() {
    return Boolean(
      ctx.auth && typeof ctx.auth.isAuthenticated === 'function' && ctx.auth.isAuthenticated()
    );
  }

  /** The signed‑in user's id (`''` when unknown), `null` when nobody is signed in. */
  function sessionKey() {
    if (!isAuthenticated()) return null;
    const user = typeof ctx.auth.getUser === 'function' ? ctx.auth.getUser() : null;
    return (user && str(user.id)) || '';
  }

  let owner = sessionKey();

  /** Another user (or nobody) is signed in now: forget the trips of the previous one. */
  function onSessionChange() {
    const next = sessionKey();
    if (next === owner) return;
    owner = next;
    generation += 1;
    // what the previous user had running is not something the next one can share
    running.clear();
    written.clear();
    abortInflight('session_changed');
    try {
      ctx.http.abort(TAG, 'session_changed');
    } catch {
      // nothing in flight to abort
    }
    forgetAll('trips/session');
  }

  /** @param {'destroyed'|'session_changed'} reason @returns {AbortError} */
  function aborted(reason) {
    return new AbortError(
      reason === 'destroyed'
        ? 'The trips module was destroyed'
        : 'The signed-in user changed while the trips request was running',
      { reason }
    );
  }

  /**
   * Abort every request of the module in flight, each with an `AbortError` carrying `reason`.
   * @param {'destroyed'|'session_changed'} reason
   */
  function abortInflight(reason) {
    for (const controller of [...inflight]) {
      inflight.delete(controller);
      try {
        controller.abort(aborted(reason));
      } catch {
        // a listener of the signal failed: the request is aborted all the same
      }
    }
  }

  // ── state ──

  /** @param {unknown} v @returns {PhaseBucket} */
  function bucketOf(v) {
    if (!isPlainObject(v) || !Array.isArray(v.ids)) return EMPTY_BUCKET;
    return /** @type {PhaseBucket} */ (/** @type {unknown} */ (v));
  }

  /** @param {unknown} raw @returns {TripsState} the slice, with every member of the expected kind */
  function normalise(raw) {
    const s = /** @type {Record<string, any>} */ (isPlainObject(raw) ? raw : INITIAL);
    const phases = isPlainObject(s.byPhase) ? s.byPhase : {};
    return {
      byId: isPlainObject(s.byId) ? s.byId : INITIAL.byId,
      byPhase: {
        upcoming: bucketOf(phases.upcoming),
        past: bucketOf(phases.past),
        cancelled: bucketOf(phases.cancelled),
      },
      current: isPlainObject(s.current) ? /** @type {TripRecord} */ (s.current) : null,
      changeOptions: isPlainObject(s.changeOptions) ? /** @type {any} */ (s.changeOptions) : null,
      changeQuote: isPlainObject(s.changeQuote) ? /** @type {any} */ (s.changeQuote) : null,
      cancelQuote: isPlainObject(s.cancelQuote) ? /** @type {any} */ (s.cancelQuote) : null,
      refunds: isPlainObject(s.refunds) ? s.refunds : INITIAL.refunds,
      disruptions: isPlainObject(s.disruptions) ? s.disruptions : INITIAL.disruptions,
      pendingAmendment: isPlainObject(s.pendingAmendment)
        ? /** @type {any} */ (s.pendingAmendment)
        : null,
    };
  }

  /** @returns {TripsState} */
  function read() {
    return normalise(ctx.store.get(SLICE));
  }

  /**
   * @param {(s: TripsState) => TripsState} updater  hands back what it got when nothing changes
   * @param {string} action
   */
  function commit(updater, action) {
    if (destroyed) return;
    ctx.store.set(
      SLICE,
      (prev) => {
        const s = normalise(prev);
        const next = updater(s);
        return next === s ? prev : next;
      },
      { action }
    );
  }

  /** @param {number} gen @returns {boolean} whether an answer started at `gen` may still be stored */
  function isCurrent(gen) {
    return !destroyed && gen === generation;
  }

  /**
   * Announce something on the client's event bus — never once the module is destroyed.
   * @param {string} event @param {Record<string, unknown>} payload
   */
  function emit(event, payload) {
    if (!destroyed) ctx.events.emit(event, payload);
  }

  /** @param {string} id @returns {TripRecord|undefined} the cached trip */
  function cachedTrip(id) {
    const trip = own(read().byId, id);
    return isPlainObject(trip) ? /** @type {TripRecord} */ (trip) : undefined;
  }

  /**
   * The buckets after `trips` were stored: a trip sits in no bucket of another phase, and joins
   * the (already loaded) bucket of its own phase at the front when it was not listed there.
   * @param {TripsState['byPhase']} byPhase @param {TripRecord[]} trips
   * @returns {TripsState['byPhase']}
   */
  function rebucket(byPhase, trips) {
    /** @type {Record<string, PhaseBucket>} */
    const out = { ...byPhase };
    for (const trip of trips) {
      for (const phase of PHASES) {
        const bucket = out[phase];
        const listed = bucket.ids.includes(trip.id);
        if (phase !== trip.phase && listed) {
          out[phase] = { ...bucket, ids: bucket.ids.filter((id) => id !== trip.id) };
        } else if (phase === trip.phase && !listed && bucket.loaded) {
          out[phase] = { ...bucket, ids: [trip.id, ...bucket.ids] };
        }
      }
    }
    return /** @type {TripsState['byPhase']} */ (out);
  }

  /**
   * A trip about to replace the cached one, with what only the cached one knows: the service
   * requests raised on it, and — when the trip was read from an Amadeus order that does not state
   * them — the OTA reference and, while the status is unchanged, the actions and void deadline the
   * backend's policy gave it.
   * @param {TripRecord} trip @param {TripRecord|undefined} before
   * @returns {TripRecord}
   */
  function inherit(trip, before) {
    if (!isPlainObject(before)) return trip;
    /** @type {Record<string, any>} */
    const carried = {};
    if (Array.isArray(before.requests) && !Array.isArray(trip.requests)) {
      carried.requests = before.requests;
    }
    const gaps = unstated.get(trip);
    if (gaps) {
      if (gaps.reference && str(before.reference) && before.reference !== before.id) {
        carried.reference = before.reference;
      }
      if (before.status === trip.status) {
        if (gaps.actions && strings(before.availableActions).length) {
          carried.availableActions = before.availableActions;
        }
        if (gaps.voidUntil && str(before.voidUntil)) carried.voidUntil = before.voidUntil;
      }
    }
    if (Object.keys(carried).length === 0) return trip;
    return /** @type {TripRecord} */ (Object.freeze({ ...trip, ...carried }));
  }

  /**
   * Store trips: `byId`, the phase buckets, and `current` when it is one of them (or `select`ed).
   * What only the cached trip knows survives a re‑read that does not carry it (`inherit`). `how.page`
   * records a page of `trips.list` in the bucket of its phase: the first page replaces the ids
   * listed so far, a page asked with a cursor is appended. `how.since` marks a read (the value of
   * `writes` when it was asked for): a booking a servicing action changed since then keeps its
   * cached trip — the read predates the change — and one that is not cached is stored but stays
   * flagged for a re‑read.
   * @param {TripRecord[]} trips @param {string} action
   * @param {{ select?: boolean, since?: number, page?: { phase: Phase, append: boolean, cursor?: string, hasMore: boolean, total?: number } }} [how]
   * @returns {TripRecord[]} the trips as stored
   */
  function putTrips(trips, action, how = {}) {
    /** @type {TripRecord[]} */
    let stored = trips;
    /** @type {Set<string>} */
    const outdated = new Set();
    commit((s) => {
      const byId = { ...s.byId };
      outdated.clear();
      stored = trips.map((trip) => {
        const cached = own(s.byId, trip.id);
        if (how.since !== undefined && (written.get(trip.id) || 0) > how.since) {
          outdated.add(trip.id);
          if (isPlainObject(cached)) return /** @type {TripRecord} */ (cached);
        }
        const keep = inherit(trip, cached);
        byId[trip.id] = keep;
        return keep;
      });
      let current = s.current;
      if (how.select && stored.length) current = stored[stored.length - 1];
      else if (current) current = stored.find((trip) => trip.id === current.id) || current;
      let byPhase = s.byPhase;
      if (how.page) {
        const { phase, append, cursor, hasMore, total } = how.page;
        /** @type {PhaseBucket} */
        const bucket = {
          ids: uniq([...(append ? s.byPhase[phase].ids : []), ...stored.map((trip) => trip.id)]),
          cursor,
          loaded: true,
          hasMore,
        };
        if (total !== undefined) bucket.total = total;
        byPhase = { ...byPhase, [phase]: bucket };
      }
      return { ...s, byId, byPhase: rebucket(byPhase, stored), current };
    }, action);
    for (const trip of stored) {
      if (outdated.has(trip.id)) stale.add(trip.id);
      else stale.delete(trip.id);
    }
    return stored;
  }

  /**
   * A servicing action changed this booking on the backend: whatever read of it is in flight was
   * asked for before that and must not overwrite what the action leaves in the store.
   * @param {string} id
   */
  function touch(id) {
    writes += 1;
    written.set(id, writes);
  }

  /**
   * Change the cached trip of a booking in place (no‑op when it is not cached).
   * @param {string} id @param {(trip: TripRecord) => Record<string, any>} change @param {string} action
   * @returns {TripRecord|undefined} the trip as stored
   */
  function patchTrip(id, change, action) {
    const before = cachedTrip(id);
    if (!before) return undefined;
    const next = /** @type {TripRecord} */ (Object.freeze({ ...before, ...change(before) }));
    commit((s) => {
      if (own(s.byId, id) !== before) return s;
      return {
        ...s,
        byId: { ...s.byId, [id]: next },
        byPhase: rebucket(s.byPhase, [next]),
        current: s.current && s.current.id === id ? next : s.current,
      };
    }, action);
    return cachedTrip(id);
  }

  // ── timers (quote expiries) ──

  /** @param {string} key */
  function disarm(key) {
    if (!timers.has(key)) return;
    ctx.timers.clearTimeout(timers.get(key));
    timers.delete(key);
  }

  /**
   * Flag the quote under `key` as expired when its `expiresAt` passes (at once when it already
   * has). A quote without a usable expiry, or one further away than a timer can wait, gets none.
   * @param {'changeQuote'|'cancelQuote'|'pendingAmendment'} key
   * @param {{ id?: string, expiresAt?: string }} quote
   */
  function armExpiry(key, quote) {
    disarm(key);
    const at = instantMs(quote.expiresAt);
    if (at === undefined || destroyed) return;
    const expire = () => {
      timers.delete(key);
      commit((s) => {
        const held = /** @type {any} */ (s[key]);
        if (!held || held.expired === true || held.expiresAt !== quote.expiresAt) return s;
        if (held.id !== quote.id) return s;
        return { ...s, [key]: { ...held, expired: true } };
      }, `trips/${key}Expired`);
    };
    const delay = at - ctx.now();
    if (delay <= 0) expire();
    else if (delay <= MAX_TIMER_MS) timers.set(key, ctx.timers.setTimeout(expire, delay));
  }

  /** @param {{ expiresAt?: string, expired?: boolean }} quote @returns {boolean} */
  function hasExpired(quote) {
    if (quote.expired === true) return true;
    const at = instantMs(quote.expiresAt);
    return at !== undefined && at <= ctx.now();
  }

  /** Drop everything the module knows (another user, or `invalidate()` without an id). @param {string} action */
  function forgetAll(action) {
    for (const key of [...timers.keys()]) disarm(key);
    stale.clear();
    refundsLoaded.clear();
    collected.clear();
    // a `get` still in flight must not bring back a selection that was dropped
    selection += 1;
    commit((s) => {
      const empty =
        Object.keys(s.byId).length === 0 &&
        PHASES.every((phase) => !s.byPhase[phase].loaded) &&
        !s.current &&
        !s.changeOptions &&
        !s.changeQuote &&
        !s.cancelQuote &&
        !s.pendingAmendment &&
        Object.keys(s.refunds).length === 0 &&
        Object.keys(s.disruptions).length === 0;
      return empty ? s : INITIAL;
    }, action);
  }

  // ── plumbing ──

  /** @throws {AbortError} once the module is destroyed */
  function alive() {
    if (destroyed) throw aborted('destroyed');
  }

  /**
   * @param {number} gen  the generation a piece of work started in
   * @throws {AbortError} when the module was destroyed or the signed‑in user changed since
   */
  function belongs(gen) {
    alive();
    if (gen !== generation) throw aborted('session_changed');
  }

  /**
   * Send one request and hand its outcome back only while it still belongs. The request runs under
   * an abort handle of the module next to the caller's `opts.signal`, so `destroy()` and a change of
   * the signed‑in user stop it whatever tag it carries (even before it reaches the network — it
   * would otherwise leave with the next user's credentials); an answer or a failure that still
   * arrives afterwards is replaced by an `AbortError`, so nothing of it is stored or announced.
   * @param {'get'|'post'|'patch'|'delete'|'upload'|'download'} method
   * @param {string} path
   * @param {...any} rest  as the `http` method takes them: `(options)` for `get` / `delete` /
   *   `download`, `(body, options)` for the others
   * @returns {Promise<any>}
   * @throws {AbortError}
   * @throws {ValidationError} when `options.signal` is not an abort signal
   */
  async function send(method, path, ...rest) {
    alive();
    const gen = generation;
    const bodiless = method === 'get' || method === 'delete' || method === 'download';
    const options = /** @type {Record<string, any>} */ ((bodiless ? rest[0] : rest[1]) || {});
    const controller = new AbortController();
    const signal = combineSignals(options.signal, controller.signal);
    const request = { ...options, signal };
    const client = /** @type {Record<string, any>} */ (ctx.http);
    inflight.add(controller);
    try {
      const res = bodiless
        ? await client[method](path, request)
        : await client[method](path, rest[0], request);
      belongs(gen);
      return res;
    } catch (e) {
      if (!(e instanceof AbortError)) belongs(gen);
      throw e;
    } finally {
      inflight.delete(controller);
      // settled: aborting the handle only releases what the combined signal holds on the caller's
      controller.abort();
    }
  }

  /**
   * Run a confirm once: while the one registered under `key` is in flight, a second call for the
   * same thing (a double click) gets its outcome instead of confirming — and paying — again.
   * @template T
   * @param {string} key @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  function once(key, run) {
    const shared = running.get(key);
    if (shared) return shared;
    const promise = run();
    running.set(key, promise);
    const done = () => {
      if (running.get(key) === promise) running.delete(key);
    };
    promise.then(done, done);
    return promise;
  }

  /**
   * The token a guest was granted for servicing one booking (`booking.retrieve` keeps it on
   * `session.scopedTokens[bookingId]`), as the header the backend reads it from.
   * @param {string|undefined} bookingId
   * @returns {Record<string, string>}
   */
  function scopedHeaders(bookingId) {
    if (!bookingId) return {};
    let tokens;
    try {
      tokens = ctx.store.get('session.scopedTokens');
    } catch {
      tokens = undefined;
    }
    const token = str(own(tokens, bookingId));
    return token ? { [SCOPED_TOKEN_HEADER]: token } : {};
  }

  /**
   * Keep the token a by‑reference lookup was granted for servicing that booking, where
   * `scopedHeaders` (and the booking module) read it: `session.scopedTokens[bookingId]`.
   * @param {string} bookingId @param {string|undefined} token
   */
  function keepScopedToken(bookingId, token) {
    if (!token || destroyed) return;
    if (typeof ctx.store.hasSlice !== 'function' || !ctx.store.hasSlice('session')) return;
    ctx.store.set(
      'session',
      (s) => {
        const base = /** @type {Record<string, any>} */ (isPlainObject(s) ? s : {});
        const tokens = isPlainObject(base.scopedTokens) ? base.scopedTokens : {};
        return { ...base, scopedTokens: { ...tokens, [bookingId]: token } };
      },
      { action: 'trips/byReference' }
    );
  }

  /**
   * Options of one request: the module tag, then the caller's `RequestOpts`, then what the call
   * fixes; for a request about one booking, the guest's scoped token of that booking (the caller's
   * headers win). Never cached and never answered by an identical request in flight, whatever the
   * caller asks: the HTTP cache is backed by storage and, like the in‑flight dedupe, keyed without
   * the user — a trip carries traveler documents and must neither be persisted nor be answered to
   * the next user, and a `fresh` read must not be handed the answer of an older request.
   * @param {RequestOpts|undefined} opts @param {Record<string, unknown>} [extra]
   * @param {string} [bookingId]
   * @returns {Record<string, any>}
   */
  function requestOpts(opts, extra, bookingId) {
    const given = isPlainObject(opts) ? opts : {};
    /** @type {Record<string, any>} */
    const out = { tag: TAG, ...given, ...(extra || {}), cache: false, dedupe: false };
    const scoped = scopedHeaders(bookingId);
    if (Object.keys(scoped).length) {
      out.headers = { ...scoped, ...(isPlainObject(given.headers) ? given.headers : {}) };
    }
    return out;
  }

  /**
   * Options of a state‑changing `POST` that must not be applied twice: an idempotency key derived
   * from the payload unless the caller brought one (CONTRIBUTING §4).
   * @param {RequestOpts|undefined} opts @param {string} [bookingId]
   */
  function onceOpts(opts, bookingId) {
    const given = isPlainObject(opts) ? opts : {};
    return requestOpts({ idempotencyKey: true, ...given }, undefined, bookingId);
  }

  /**
   * @param {RequestOpts|undefined} opts @param {Record<string, unknown>} query
   * @param {string} [bookingId]
   */
  function withQuery(opts, query, bookingId) {
    const given = isPlainObject(opts) && isPlainObject(opts.query) ? opts.query : {};
    return requestOpts(opts, { query: { ...given, ...query } }, bookingId);
  }

  /** @param {string} name @returns {Record<string, any>|null} a sibling module, when it exists */
  function sibling(name) {
    try {
      const api = /** @type {Record<string, any>} */ (ctx.modules)[name];
      return api && (typeof api === 'object' || typeof api === 'function') ? api : null;
    } catch {
      return null;
    }
  }

  /**
   * The payments port, when a payments package is installed.
   * @returns {import('../types.js').PaymentsPort}
   * @throws {UnsupportedError} for the null port
   */
  function paymentsPort() {
    const port = /** @type {any} */ (ctx.payments);
    if (!port || port.isNull === true || typeof port.pay !== 'function') {
      throw new UnsupportedError(
        'Payments are not configured: this action needs the payments package (config.payments)',
        { feature: 'payments' }
      );
    }
    return port;
  }

  /**
   * A confirm that costs money needs to be told how it is paid.
   * @param {unknown} payment @param {Money} total
   * @throws {ValidationError} when `payment` is missing
   */
  function requirePayment(payment, total) {
    if (isPlainObject(payment)) return;
    const message = `payment is required: ${total.amount} ${total.currency} is due`;
    throw invalid(message, [issue('payment', 'required', message, { amount: total })]);
  }

  /**
   * `payments.pay` parameters for a servicing payment: the caller's, plus what tells the backend
   * which amount the intent is for (a ticketed booking owes nothing by itself).
   * @param {Record<string, any>|undefined} payment @param {string} purpose
   * @param {{ id?: string, total?: Money }} quote
   */
  function payParams(payment, purpose, quote) {
    const given = isPlainObject(payment) ? payment : {};
    /** @type {Record<string, unknown>} */
    const metadata = { ...(isPlainObject(given.metadata) ? given.metadata : {}), purpose };
    if (quote.id) metadata.quoteId = quote.id;
    if (quote.total) metadata.amount = quote.total;
    return { ...given, metadata };
  }

  /**
   * Collect what a quote costs through `payments.pay` — once: the intent of a payment that went
   * through stays on file under `key` until its confirm succeeded, so a confirm that is tried
   * again after a failure does not charge the customer twice. The intent is handed back whatever
   * its status; only a `'succeeded'` one may be confirmed (`unpaid`).
   * @param {string} key @param {string} bookingId @param {Record<string, any>|undefined} payment
   * @param {string} purpose @param {{ id?: string, total?: Money }} quote
   * @param {PaymentUiOptions|undefined} ui @param {number} gen
   * @returns {Promise<PaymentIntent>}
   * @throws {ApiError} when the port answers without an intent
   * @throws {AbortError} when the module was destroyed or the user changed while paying
   */
  async function collect(key, bookingId, payment, purpose, quote, ui, gen) {
    const settled = collected.get(key);
    if (settled) return settled;
    const paid = await paymentsPort().pay(
      bookingId,
      /** @type {any} */ (payParams(payment, purpose, quote)),
      ui
    );
    const intent = isPlainObject(paid) && isPlainObject(paid.intent) ? paid.intent : undefined;
    if (!intent || !str(intent.id)) throw malformed('payment result');
    if (intent.status === 'succeeded' && !destroyed && gen === generation) {
      collected.set(key, /** @type {PaymentIntent} */ (intent));
    }
    belongs(gen);
    return /** @type {PaymentIntent} */ (intent);
  }

  /**
   * What a confirm does with a payment that did not go through: a failed or cancelled one is an
   * error; one that is still open (a full‑page redirect to the bank is under way) is handed back
   * with `booking: null`, as `payments.pay` does — nothing is confirmed without the money.
   * @param {PaymentIntent} intent
   * @returns {{ booking: any, intent: PaymentIntent }|undefined} `undefined` when it succeeded
   * @throws {PaymentError} for a failed or cancelled payment
   */
  function unpaid(intent) {
    if (intent.status === 'succeeded') return undefined;
    if (intent.status === 'failed' || intent.status === 'cancelled') {
      const failure = isPlainObject(intent.failure) ? intent.failure : {};
      throw new PaymentError(str(failure.message) || 'The payment did not go through', {
        reason: intent.status === 'cancelled' ? 'cancelled' : 'declined',
        retryable: failure.retryable !== false,
        details: { intentId: intent.id, status: intent.status },
      });
    }
    return { booking: null, intent };
  }

  /** Conversion context of the order adapter. */
  function orderCtx() {
    return { now: ctx.now() };
  }

  /**
   * An order answer (`HttpResponse` of the order routes) as a trip.
   * @param {Record<string, any>} res  the unwrapped response (`raw` = the envelope)
   * @param {Record<string, unknown>} [extra]  adapter context on top of `orderCtx()`
   * @returns {TripRecord|undefined} `undefined` when the answer holds no order
   */
  function tripFromOrder(res, extra) {
    const booking = fromFlightOrder(/** @type {any} */ (res), { ...orderCtx(), ...(extra || {}) });
    if (!booking || !str(booking.id) || !safeKey(booking.id)) return undefined;
    const meta = isPlainObject(res.meta) ? res.meta : {};
    const order = /** @type {Record<string, any>} */ (
      isPlainObject(booking.raw) ? booking.raw : {}
    );
    const trip = toTripRecord(overlayFacade(booking, meta), ctx.now());
    unstated.set(trip, {
      actions: !Array.isArray(meta.availableActions) && !Array.isArray(order.availableActions),
      voidUntil: !str(meta.voidUntil) && !str(order.voidUntil),
      reference: !str(meta.reference) && !str(order.reference),
    });
    return trip;
  }

  /**
   * A booking out of a servicing answer: the wire order itself (Amadeus‑shaped envelope), a wire or
   * domain booking under `booking` / `trip` / `order` of the data (or `booking` / `trip` of the
   * envelope `meta`), or a domain booking.
   * @param {Record<string, any>} res
   * @returns {TripRecord|undefined}
   */
  function tripFromAnswer(res) {
    const data = res.data;
    if (isWireOrder(data)) return tripFromOrder(res);
    const meta = isPlainObject(res.meta) ? res.meta : {};
    const body = isPlainObject(data) ? data : {};
    const inner = [body.booking, body.trip, body.order, meta.booking, meta.trip].find((v) =>
      isPlainObject(v)
    );
    if (isWireOrder(inner)) {
      return tripFromOrder({
        data: inner,
        meta,
        raw: { data: inner, meta, dictionaries: body.dictionaries || meta.dictionaries },
      });
    }
    if (isDomainBooking(inner)) return toTripRecord(inner, ctx.now());
    if (isDomainBooking(data) && isPlainObject(data.itinerary)) {
      return toTripRecord(data, ctx.now());
    }
    return undefined;
  }

  /**
   * Read a trip from the order route and store it. With `how.selection` (the value `selection`
   * had when the caller chose this trip) it becomes `trips.current` — unless a later call chose
   * another one meanwhile.
   * @param {string} id @param {RequestOpts|undefined} opts @param {{ selection?: number }} [how]
   * @returns {Promise<TripRecord>}
   */
  async function fetchTrip(id, opts, how = {}) {
    const gen = generation;
    const since = writes;
    const res = await send(
      'get',
      ctx.endpoints.get('trips.get', { id }),
      requestOpts(opts, undefined, id)
    );
    const trip = tripFromOrder(res);
    if (!trip) throw malformed('flight order');
    if (!isCurrent(gen)) return trip;
    return putTrips([trip], 'trips/get', { select: how.selection === selection, since })[0];
  }

  /**
   * The trip of a booking: the cached one unless it is outdated (or lacks the wire order a caller
   * needs as adapter context), else read from the order route. `trips.current` is left alone.
   * @param {string} id @param {RequestOpts|undefined} opts @param {{ raw?: boolean }} [need]
   * @returns {Promise<TripRecord>}
   */
  async function loadTrip(id, opts, need = {}) {
    const hit = cachedTrip(id);
    if (hit && !stale.has(id) && (!need.raw || isWireOrder(hit.raw))) return hit;
    return fetchTrip(id, opts);
  }

  /**
   * The trip after a servicing action: the one the backend answered with, else a fresh read. The
   * action went through either way: when that read fails, the cached trip is handed back (it stays
   * flagged for a re‑read) rather than failing an action that cannot be repeated.
   * @param {Record<string, any>} res @param {string} id @param {RequestOpts|undefined} opts
   * @param {number} gen @param {string} action
   * @returns {Promise<TripRecord>}
   */
  async function settleTrip(res, id, opts, gen, action) {
    touch(id);
    const answered = tripFromAnswer(res);
    if (answered && answered.id === id) {
      return isCurrent(gen) ? putTrips([answered], action)[0] : answered;
    }
    stale.add(id);
    try {
      return await fetchTrip(id, opts);
    } catch (e) {
      const known = cachedTrip(id);
      if (e instanceof AbortError || !known) throw e;
      return known;
    }
  }

  /**
   * Insert or replace refunds of a booking; returns the ones that are new or changed.
   * @param {string} bookingId @param {Refund[]} refunds @param {{ replace?: boolean }} [how]
   * @returns {{ refund: Refund, previous?: Refund }[]}
   */
  function putRefunds(bookingId, refunds, how = {}) {
    if (!safeKey(bookingId) || bookingId === '') return [];
    const before = /** @type {Refund[]} */ (own(read().refunds, bookingId) || []);
    /** @type {{ refund: Refund, previous?: Refund }[]} */
    const changed = [];
    for (const refund of refunds) {
      const previous = before.find((r) => r.id === refund.id);
      const same =
        previous &&
        previous.status === refund.status &&
        previous.updatedAt === refund.updatedAt &&
        previous.eta === refund.eta &&
        previous.amount.amount === refund.amount.amount &&
        previous.method === refund.method;
      if (!same) changed.push(previous ? { refund, previous } : { refund });
    }
    const merged = how.replace
      ? refunds
      : [...before.filter((r) => !refunds.some((n) => n.id === r.id)), ...refunds];
    if (changed.length || merged.length !== before.length) {
      commit((s) => ({ ...s, refunds: { ...s.refunds, [bookingId]: merged } }), 'trips/refunds');
    }
    return changed;
  }

  /** @param {{ refund: Refund, previous?: Refund }[]} changes */
  function emitRefunds(changes) {
    for (const { refund, previous } of changes) {
      emit(
        'trip:refundUpdated',
        previous
          ? { bookingId: refund.bookingId, refund, previous }
          : { bookingId: refund.bookingId, refund }
      );
    }
  }

  /**
   * Record a service request on the cached trip (`trips.byId[id].requests`) and announce it.
   * @param {string} bookingId @param {ServiceRequest} request @param {Record<string, unknown>} [extra]
   */
  function recordRequest(bookingId, request, extra) {
    patchTrip(
      bookingId,
      (trip) => ({
        requests: [...(trip.requests || []).filter((r) => r.id !== request.id), request],
      }),
      'trips/request'
    );
    emit('trip:requestSubmitted', { bookingId, request, ...(extra || {}) });
  }

  // ── listing and reading ──

  /**
   * Trips of the signed‑in customer for one phase, a page at a time. The first page of a phase
   * replaces its cached ids, a page asked with `cursor` is appended; `phase: 'all'` only feeds
   * `trips.byId`. Effects: net `GET /v1/me/trips` · state `trips.byPhase[phase]`, `trips.byId` ·
   * emit `trips:loaded`.
   * @param {{ phase?: Phase|'all', cursor?: string, limit?: number, includeLocks?: boolean, includeHolds?: boolean }} [params]
   * @param {RequestOpts} [opts]
   * @returns {Promise<import('../types.js').Page<Trip>>}
   * @throws {ValidationError} for an unknown phase, a bad cursor, limit or flag
   */
  async function list(params = {}, opts = {}) {
    alive();
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const phase = p.phase === undefined || p.phase === null ? 'upcoming' : p.phase;
    if (phase !== 'all' && !PHASES.includes(phase)) {
      issues.push(
        issue('phase', 'enum', 'phase must be upcoming, past, cancelled or all', {
          allowed: [...PHASES, 'all'],
        })
      );
    }
    const cursor = p.cursor === undefined || p.cursor === null ? undefined : str(p.cursor);
    if (p.cursor !== undefined && p.cursor !== null && !cursor) {
      issues.push(issue('cursor', 'type', 'cursor must be a non-empty string'));
    }
    const limit = p.limit === undefined || p.limit === null ? DEFAULT_LIMIT : p.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      issues.push(
        issue('limit', 'range', `limit must be an integer between 1 and ${MAX_LIMIT}`, {
          min: 1,
          max: MAX_LIMIT,
        })
      );
    }
    for (const flag of ['includeLocks', 'includeHolds']) {
      if (p[flag] !== undefined && p[flag] !== null && typeof p[flag] !== 'boolean') {
        issues.push(issue(flag, 'type', `${flag} must be a boolean`));
      }
    }
    assertValid(issues, 'trip list parameters');

    /** @type {Record<string, unknown>} */
    const query = { phase, limit, includeHolds: p.includeHolds !== false };
    if (cursor) query.cursor = cursor;
    if (typeof p.includeLocks === 'boolean') query.includeLocks = p.includeLocks;

    const gen = generation;
    const since = writes;
    const res = await send('get', ctx.endpoints.get('trips.list'), withQuery(opts, query));
    const meta = isPlainObject(res.meta) ? res.meta : {};
    const body = /** @type {Record<string, any>} */ (isPlainObject(res.data) ? res.data : {});
    const now = ctx.now();
    const listed = phase === 'all' ? undefined : /** @type {Phase} */ (phase);
    /** @type {TripRecord[]} */
    const trips = [];
    for (const row of rowsOf(res.data, 'trip')) {
      /** @type {TripRecord|undefined} */
      let trip;
      if (isWireOrder(row)) {
        const booking = fromFlightOrder(row, { ...orderCtx(), dictionaries: meta.dictionaries });
        if (booking && str(booking.id) && safeKey(booking.id)) {
          trip = toTripRecord(overlayFacade(booking, {}), now, listed);
        }
      } else if (isDomainBooking(row)) {
        trip = toTripRecord(row, now, listed);
      }
      const id = trip ? trip.id : undefined;
      if (trip && !trips.some((known) => known.id === id)) trips.push(trip);
    }
    const next = str(body.cursor) || str(meta.cursor) || str(meta.nextCursor);
    const totalValue = [body.total, meta.total].find((v) => Number.isInteger(v) && v >= 0);
    const hasMoreValue = [body.hasMore, meta.hasMore].find((v) => typeof v === 'boolean');
    const hasMore = hasMoreValue === undefined ? Boolean(next) : hasMoreValue;

    let stored = trips;
    if (isCurrent(gen)) {
      stored = putTrips(
        trips,
        'trips/list',
        listed
          ? {
              since,
              page: {
                phase: listed,
                append: Boolean(cursor),
                cursor: next,
                hasMore,
                total: totalValue,
              },
            }
          : { since }
      );
    }
    /** @type {import('../types.js').Page<Trip>} */
    const page = { items: stored, hasMore };
    if (next) page.cursor = next;
    if (totalValue !== undefined) page.total = totalValue;
    emit('trips:loaded', {
      phase,
      trips: stored,
      ids: stored.map((trip) => trip.id),
      cursor: next,
      hasMore,
      total: totalValue,
      append: Boolean(cursor),
    });
    return page;
  }

  /**
   * One trip, from the store when it is there (`fresh` reads it again); it becomes `trips.current`.
   * Effects: net `GET /v1/booking/flight-orders/{id}` (fresh or miss) · state `trips.byId`,
   * `trips.current` · emit `trip:loaded`.
   * @param {string} bookingId
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Trip>}
   * @throws {ValidationError} for a missing booking id
   */
  async function get(bookingId, options = {}, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const o = objectArg(options, 'options');
    // the latest call chooses `trips.current`: a slower, older read must not take it back
    selection += 1;
    const chosen = selection;
    const hit = o.fresh === true || stale.has(id) ? undefined : cachedTrip(id);
    if (hit) {
      commit((s) => (s.current === hit ? s : { ...s, current: hit }), 'trips/current');
      emit('trip:loaded', { bookingId: id, trip: hit, fromCache: true });
      return hit;
    }
    const trip = await fetchTrip(id, opts, { selection: chosen });
    emit('trip:loaded', { bookingId: id, trip, fromCache: false });
    return trip;
  }

  /**
   * The trip last loaded with `get` / `byReference` (synchronous read of the store). Effects: none.
   * @returns {Trip|null}
   */
  function current() {
    return read().current;
  }

  /**
   * Guest manage‑booking: find a booking by reference (PNR or OTA reference) and surname. Delegates
   * to `booking.retrieve`; without a booking module it asks the by‑reference order route itself.
   * Effects: as `booking.retrieve` (net `GET /v1/booking/flight-orders/by-reference`) · state
   * `trips.current`, `trips.byId`.
   * @param {{ reference: string, lastName: string, email?: string }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<Trip>}
   * @throws {ValidationError} for a missing reference or surname, or a malformed e‑mail
   * @throws {NotFoundError} when no booking matches
   */
  async function byReference(params, opts = {}) {
    alive();
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const reference = str(p.reference);
    const lastName = str(p.lastName);
    const email = p.email === undefined || p.email === null ? undefined : str(p.email);
    if (!reference) issues.push(issue('reference', 'required', 'reference is required'));
    if (!lastName) issues.push(issue('lastName', 'required', 'lastName is required'));
    if (p.email !== undefined && p.email !== null && (!email || !isEmail(email))) {
      issues.push(issue('email', 'email', 'email must be a valid e-mail address'));
    }
    assertValid(issues, 'booking lookup');
    /** @type {{ reference: string, lastName: string, email?: string }} */
    const lookup = {
      reference: /** @type {string} */ (reference),
      lastName: /** @type {string} */ (lastName),
    };
    if (email) lookup.email = email;

    const gen = generation;
    const since = writes;
    selection += 1;
    const chosen = selection;
    const booking = sibling('booking');
    /** @type {TripRecord|undefined} */
    let trip;
    if (booking && typeof booking.retrieve === 'function') {
      const found = await booking.retrieve(lookup, opts);
      if (!isDomainBooking(found)) throw malformed('booking');
      trip = toTripRecord(found, ctx.now());
    } else {
      const res = await send(
        'get',
        ctx.endpoints.get('trips.byReference'),
        withQuery(opts, { ...lookup, originSystemCode: 'GDS' })
      );
      trip = tripFromOrder(res, { reference: lookup.reference });
      if (!trip) {
        throw new NotFoundError(`No booking was found for reference ${lookup.reference}`, {
          details: { reference: lookup.reference },
        });
      }
      const meta = isPlainObject(res.meta) ? res.meta : {};
      keepScopedToken(trip.id, str(meta.accessToken) || str(meta.scopedToken) || str(meta.token));
    }
    if (!isCurrent(gen)) return trip;
    return putTrips([trip], 'trips/byReference', { select: chosen === selection, since })[0];
  }

  // ── pure view helpers ──

  /**
   * @param {unknown} value @param {string} path
   * @returns {Record<string, any>}
   * @throws {ValidationError} when `value` is not an object
   */
  function tripArg(value, path) {
    if (!isPlainObject(value)) {
      throw invalid(`${path} must be a booking or trip object`, [
        issue(path, 'type', `${path} must be a booking or trip object`),
      ]);
    }
    return value;
  }

  /**
   * Phase of a booking right now: `'cancelled'` (cancelled / refunded / expired / failed, or every
   * segment cancelled), `'past'` (every remaining flight flown or certainly landed), else
   * `'upcoming'` — computed from the booking, whatever `phase` it carries. Effects: none.
   * @param {Booking} booking
   * @returns {Phase}
   * @throws {ValidationError} when `booking` is not an object
   */
  function phaseOf(booking) {
    const derived = toTrip(/** @type {any} */ (tripArg(booking, 'booking')), ctx.now());
    return derived ? derived.phase : 'upcoming';
  }

  /**
   * The next flight of a trip: the first active segment that is not cancelled, flown or landed;
   * `null` for a past or cancelled trip. Effects: none.
   * @param {Trip} trip
   * @returns {Segment|null}
   * @throws {ValidationError} when `trip` is not an object
   */
  function nextSegment(trip) {
    const derived = toTrip(/** @type {any} */ (tripArg(trip, 'trip')), ctx.now());
    return (derived && derived.nextSegment) || null;
  }

  /**
   * Whether a self‑service action is possible on a trip right now: it is one of the backend's
   * `availableActions`, and its deadline, when the trip states one as an instant, has not passed
   * (`void` → `voidUntil`, `pay_now` → `holdExpiresAt`). Effects: none.
   * @param {Trip} trip
   * @param {TripAction} action
   * @returns {boolean}
   */
  function canDo(trip, action) {
    if (!isPlainObject(trip) || !TRIP_ACTIONS.includes(action)) return false;
    if (!Array.isArray(trip.availableActions) || !trip.availableActions.includes(action)) {
      return false;
    }
    const deadline =
      action === 'void'
        ? instantMs(trip.voidUntil)
        : action === 'pay_now'
          ? instantMs(trip.holdExpiresAt)
          : undefined;
    return deadline === undefined || deadline > ctx.now();
  }

  /**
   * The facts a trip card shows: route, dates, travelers, carriers, money, the next flight and the
   * translated status / phase / trip‑type labels (`t` defaults to `client.i18n.t`). Effects: none.
   * @param {Trip} trip
   * @param {(key: string, vars?: Record<string, unknown>, opts?: { default?: string }) => string} [t]
   * @returns {TripSummary}
   * @throws {ValidationError} when `trip` is not an object
   */
  function summary(trip, t) {
    const source = tripArg(trip, 'trip');
    const translate =
      typeof t === 'function'
        ? t
        : ctx.i18n && typeof ctx.i18n.t === 'function'
          ? ctx.i18n.t
          : undefined;
    const label = (/** @type {string} */ key, /** @type {string} */ fallback) => {
      if (!translate) return fallback;
      try {
        const text = translate(key, {}, { default: fallback });
        return typeof text === 'string' && text !== '' ? text : fallback;
      } catch {
        return fallback;
      }
    };
    const slices = slicesOf(source);
    const segments = segmentsOf(source);
    const legs = slices.map((slice) => ({
      origin: codeOf(slice.origin),
      destination: codeOf(slice.destination),
    }));
    const tripType = tripTypeOf(legs);
    const first = slices[0];
    const last = slices[slices.length - 1];
    const turnaround = tripType === 'round_trip' ? first : last;
    const nameOf = (/** @type {any} */ place) =>
      (isPlainObject(place) && (str(place.city) || str(place.name))) || codeOf(place);
    const title =
      legs.length === 0
        ? ''
        : tripType === 'round_trip'
          ? `${legs[0].origin} ⇄ ${legs[0].destination}`
          : [legs[0].origin, ...legs.map((leg) => leg.destination)].join(' → ');
    const status = BOOKING_STATUSES.includes(source.status) ? source.status : 'confirmed';
    const phase = phaseOf(/** @type {any} */ (source));
    const travelers = objects(source.travelers);
    const payment = isPlainObject(source.payment) ? source.payment : {};
    const known = own(read().disruptions, String(source.id));
    const disruptions = Array.isArray(source.disruptions) ? source.disruptions : known || [];
    /** @type {TripSummary} */
    const out = {
      bookingId: String(source.id || ''),
      reference: str(source.reference) || str(source.pnr) || String(source.id || ''),
      status,
      statusLabel: label(`common.bookingStatuses.${status}`, status),
      phase,
      phaseLabel: label(`common.tripPhases.${phase}`, phase),
      tripType,
      tripTypeLabel: label(`common.tripTypes.${tripType}`, tripType),
      title,
      origin: legs.length ? legs[0].origin : '',
      destination: turnaround ? codeOf(turnaround.destination) : '',
      originName: first ? nameOf(first.origin) : '',
      destinationName: turnaround ? nameOf(turnaround.destination) : '',
      sliceCount: slices.length,
      segmentCount: segments.length,
      stops: slices.reduce(
        (most, slice) =>
          Math.max(
            most,
            typeof slice.stops === 'number'
              ? slice.stops
              : Math.max(0, objects(slice.segments).length - 1)
          ),
        0
      ),
      carriers: uniq(
        segments.map((segment) => codeOf(segment.marketingCarrier)).filter((code) => code !== '')
      ),
      flightNumbers: segments
        .map((segment) => {
          const number = str(segment.flightNumber) || '';
          const carrier = codeOf(segment.marketingCarrier);
          return number.startsWith(carrier) ? number : `${carrier}${number}`;
        })
        .filter((number) => number !== ''),
      travelerCount: travelers.length,
      travelerNames: travelers
        .map((traveler) =>
          [traveler.firstName, traveler.lastName].map(str).filter(Boolean).join(' ')
        )
        .filter((name) => name !== ''),
      nextSegment: nextSegment(/** @type {any} */ (source)),
      actions: TRIP_ACTIONS.filter((action) => canDo(/** @type {any} */ (source), action)),
      hasDisruption: objects(disruptions).some((d) => d.status !== 'responded'),
    };
    const pnr = str(source.pnr);
    if (pnr) out.pnr = pnr;
    if (first && str(first.departureAt)) out.departureAt = first.departureAt;
    if (last && str(last.arrivalAt)) out.arrivalAt = last.arrivalAt;
    if (tripType === 'round_trip' && str(last.departureAt)) out.returnAt = last.departureAt;
    const total = asMoney(payment.total);
    const due = asMoney(payment.due);
    if (total) out.total = total;
    if (due) out.due = due;
    return out;
  }

  /**
   * Search parameters that repeat a trip: the same route, passengers and cabin. Dates still in the
   * future are kept; a trip that has started is moved forward by whole weeks, so weekdays and the
   * length of the stay are preserved. Effects: none.
   * @param {Trip} trip
   * @returns {SearchParams}
   * @throws {ValidationError} when `trip` is not an object or has no flight to repeat
   */
  function rebookParams(trip) {
    const source = tripArg(trip, 'trip');
    const legs = slicesOf(source)
      .map((slice) => ({
        origin: codeOf(slice.origin),
        destination: codeOf(slice.destination),
        date: dateOf(slice.departureAt),
      }))
      .filter((leg) => leg.origin !== '' && leg.destination !== '');
    if (legs.length === 0) {
      throw invalid('trip has no flight to search again', [
        issue('trip.itinerary.offers', 'required', 'trip has no flight to search again'),
      ]);
    }
    const today = todayIn(undefined, ctx.now());
    const firstDate = legs[0].date;
    let shift = 0;
    if (!firstDate) shift = 0;
    else if (firstDate <= today) shift = (Math.floor(diffDays(firstDate, today) / 7) + 1) * 7;
    const slices = legs.map((leg) => ({
      origin: leg.origin,
      destination: leg.destination,
      date: leg.date ? addDays(leg.date, shift) : addDays(today, 7),
    }));
    const itinerary = isPlainObject(source.itinerary) ? source.itinerary : {};
    const counted = isPlainObject(itinerary.passengers)
      ? /** @type {PaxCounts} */ ({ ...itinerary.passengers })
      : countPax(objects(source.travelers));
    if (!(counted.adults > 0) && !(Number(counted.youth) > 0) && !(Number(counted.seniors) > 0)) {
      counted.adults = 1;
    }
    const firstSegment = segmentsOf(source)[0];
    const cabin =
      firstSegment && CABINS.includes(firstSegment.cabin) ? firstSegment.cabin : 'economy';
    return /** @type {SearchParams} */ ({
      tripType: tripTypeOf(legs),
      slices,
      passengers: counted,
      cabin,
    });
  }

  // ── status, check‑in, documents ──

  /**
   * Live status of the flights of a booking, or of one flight by carrier, number and date.
   * Effects: net `GET /v1/flights/status` · state `trips.byId[id].flightStatuses` (by booking).
   * @param {string | { carrier: string, flightNumber: string, date: DateStr }} target
   * @param {RequestOpts} [opts]
   * @returns {Promise<FlightStatus[]>}
   * @throws {ValidationError} for a missing booking id or a malformed flight designator
   */
  async function flightStatus(target, opts = {}) {
    alive();
    /** @type {Record<string, unknown>} */
    let query;
    /** @type {string|undefined} */
    let bookingId;
    if (isPlainObject(target)) {
      /** @type {ValidationIssue[]} */
      const issues = [];
      const carrier = (str(target.carrier) || '').toUpperCase();
      const designator = (str(String(target.flightNumber ?? '')) || '').toUpperCase();
      // `AI865` names the same flight as carrier `AI`, number `865`
      const flightNumber =
        carrier && designator.startsWith(carrier) && designator.length > carrier.length
          ? designator.slice(carrier.length)
          : designator;
      if (!CARRIER_RE.test(carrier)) {
        issues.push(issue('carrier', 'pattern', 'carrier must be an airline code such as AI'));
      }
      if (!FLIGHT_NUMBER_RE.test(flightNumber)) {
        issues.push(issue('flightNumber', 'pattern', 'flightNumber must be 1 to 4 digits'));
      }
      if (!isDateStr(target.date)) {
        issues.push(issue('date', 'date', 'date must be a YYYY-MM-DD date'));
      }
      assertValid(issues, 'flight');
      query = { carrier, flightNumber, date: target.date };
    } else {
      bookingId = requireId(target, 'bookingId');
      query = { bookingId };
    }
    const gen = generation;
    const options = withQuery(opts, query, bookingId);
    if (!bookingId) {
      // a flight looked up by its designator is public data: the caller's cache / dedupe stand
      const given = /** @type {Record<string, any>} */ (isPlainObject(opts) ? opts : {});
      for (const key of ['cache', 'dedupe']) {
        if (hasOwn(given, key)) options[key] = given[key];
        else delete options[key];
      }
    }
    const res = await send('get', ctx.endpoints.get('trips.flightStatus'), options);
    const statuses = objects(rowsOf(res.data, 'flight status')).map(asFlightStatus);
    if (bookingId && isCurrent(gen)) {
      patchTrip(bookingId, () => ({ flightStatuses: statuses }), 'trips/flightStatus');
    }
    return statuses;
  }

  /**
   * Check‑in window and airline deep link per segment. Effects: net `GET /v1/bookings/{id}/check-in`.
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<CheckInInfo>}
   * @throws {ValidationError} for a missing booking id
   */
  async function checkIn(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const res = await send(
      'get',
      ctx.endpoints.get('trips.checkIn', { id }),
      requestOpts(opts, undefined, id)
    );
    return asCheckIn(res.data);
  }

  /**
   * Boarding passes the platform ingested. Effects: net `GET /v1/bookings/{id}/boarding-passes`.
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Document[]>}
   * @throws {ValidationError} for a missing booking id
   */
  async function boardingPasses(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const res = await send(
      'get',
      ctx.endpoints.get('trips.boardingPasses', { id }),
      requestOpts(opts, undefined, id)
    );
    return /** @type {Document[]} */ (
      rowsOf(res.data, 'boarding pass').map(toDocument).filter(Boolean)
    );
  }

  /**
   * Documents of a booking. Delegates to `booking.documents`; without a booking module the same
   * route is asked directly. Effects: as `booking.documents` (net `GET /v1/bookings/{id}/documents`).
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Document[]>}
   * @throws {ValidationError} for a missing booking id
   */
  async function documents(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const booking = sibling('booking');
    if (booking && typeof booking.documents === 'function') return booking.documents(id, opts);
    const res = await send(
      'get',
      ctx.endpoints.get('booking.documents', { id }),
      requestOpts(opts, undefined, id)
    );
    return /** @type {Document[]} */ (rowsOf(res.data, 'document').map(toDocument).filter(Boolean));
  }

  /**
   * Download one document of a booking. Delegates to `booking.download`; without a booking module
   * the same route is asked directly. Effects: as `booking.download` (net `GET
   * /v1/bookings/{id}/documents/{type}`).
   * @param {string} bookingId
   * @param {Document['type']} type
   * @param {RequestOpts} [opts]
   * @returns {Promise<Blob>}
   * @throws {ValidationError} for a missing booking id or document type
   */
  async function download(bookingId, type, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const kind = requireId(type, 'type');
    const booking = sibling('booking');
    if (booking && typeof booking.download === 'function') return booking.download(id, kind, opts);
    return send(
      'download',
      ctx.endpoints.get('booking.download', { id, type: kind }),
      requestOpts(opts, undefined, id)
    );
  }

  /**
   * Ask for an invoice (a GST invoice when `gst` is given). Generation may be asynchronous: the
   * document comes back with `available: false` until it is ready. Effects: net `POST
   * /v1/bookings/{id}/invoice` · emit `trip:requestSubmitted`.
   * @param {string} bookingId
   * @param {{ gst?: Contact['gst'], email?: string }} [params]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Document>}
   * @throws {ValidationError} for a missing booking id, an invalid GSTIN / company or e‑mail
   */
  async function requestInvoice(bookingId, params = {}, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {Record<string, unknown>} */
    const body = {};
    if (p.gst !== undefined && p.gst !== null) {
      if (!isPlainObject(p.gst)) {
        issues.push(issue('gst', 'type', 'gst must be an object such as { number, company }'));
      } else {
        const number = (str(p.gst.number) || '').toUpperCase();
        if (!number) issues.push(issue('gst.number', 'required', 'gst.number is required'));
        else if (!isGstin(number)) {
          issues.push(issue('gst.number', 'gstin', 'gst.number must be a valid GSTIN'));
        }
        if (!str(p.gst.company)) {
          issues.push(issue('gst.company', 'required', 'gst.company is required'));
        }
        if (p.gst.email !== undefined && p.gst.email !== null && !isEmail(p.gst.email)) {
          issues.push(issue('gst.email', 'email', 'gst.email must be a valid e-mail address'));
        }
        body.gst = { ...p.gst, number, company: str(p.gst.company) };
      }
    }
    if (p.email !== undefined && p.email !== null) {
      if (!isEmail(p.email)) {
        issues.push(issue('email', 'email', 'email must be a valid e-mail address'));
      } else body.email = String(p.email).trim();
    }
    assertValid(issues, 'invoice request');
    const res = await send(
      'post',
      ctx.endpoints.get('trips.invoice.request', { id }),
      body,
      requestOpts(opts, undefined, id)
    );
    const invoiceDoc = toDocument(res.data);
    if (!invoiceDoc) throw malformed('invoice document');
    /** @type {ServiceRequest} */
    const request = {
      id: `${id}:rq:${invoiceDoc.type}:${ctx.now()}`,
      bookingId: id,
      type: body.gst ? 'gst_invoice' : 'invoice',
      status: invoiceDoc.available ? 'done' : 'submitted',
      createdAt: isoOf(ctx.now()),
    };
    emit('trip:requestSubmitted', { bookingId: id, request, document: invoiceDoc });
    return invoiceDoc;
  }

  // ── changes ──

  /**
   * Which slices and passengers of a booking can be changed, with penalties and deadlines. An
   * Amadeus‑shaped answer (an order read with `fareRules=rebooks`) goes through `fromRebookRules`.
   * Effects: net `GET /v1/bookings/{id}/change-options` · state `trips.changeOptions`.
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<ChangeOptions>}
   * @throws {ValidationError} for a missing booking id
   */
  async function changeOptions(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const gen = generation;
    const res = await send(
      'get',
      ctx.endpoints.get('trips.changes.options', { id }),
      requestOpts(opts, undefined, id)
    );
    const data = res.data;
    /** @type {ChangeOptions} */
    let options;
    if (isWireOrder(data) || (isPlainObject(data) && Array.isArray(data.rules))) {
      options = fromRebookRules(isWireOrder(data) ? res.raw || data : data, { bookingId: id });
    } else if (isPlainObject(data) && Array.isArray(data.slices)) {
      const slices = objects(data.slices)
        .filter((slice) => str(slice.sliceId))
        .map((slice) => {
          /** @type {Record<string, any>} */
          const entry = {
            ...slice,
            sliceId: str(slice.sliceId),
            changeable: slice.changeable === true,
          };
          const penalty = asMoney(slice.penalty);
          if (penalty) entry.penalty = penalty;
          else delete entry.penalty;
          return /** @type {ChangeOptions['slices'][number]} */ (entry);
        });
      options = {
        ...data,
        changeable:
          typeof data.changeable === 'boolean'
            ? data.changeable
            : slices.some((slice) => slice.changeable),
        slices,
        passengers: objects(data.passengers)
          .filter((pax) => str(pax.passengerId))
          .map((pax) => ({
            passengerId: str(pax.passengerId),
            changeable: pax.changeable === true,
          })),
        notes: strings(data.notes),
      };
    } else {
      throw malformed('change options document');
    }
    if (isCurrent(gen)) {
      commit(
        (s) => ({ ...s, changeOptions: { ...options, bookingId: id } }),
        'trips/changeOptions'
      );
    }
    return options;
  }

  /**
   * Reshop the flights of a booking: a search session for the chosen slices on new dates, run by
   * the search module with `context: { bookingId, sliceIds }` under the `change` tag. Route,
   * passengers (all of them, or `passengerIds`) and cabin come from the trip.
   * Effects: as `search.create` (tag `change`); net `GET /v1/booking/flight-orders/{id}` when the
   * trip is not cached.
   * @param {string} bookingId
   * @param {{ sliceIds: string[], dates: Record<string, DateStr>, passengerIds?: string[], cabin?: CabinClass }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<SearchSession>}
   * @throws {ValidationError} for unknown slices / passengers, a missing or past date, a bad cabin
   * @throws {UnsupportedError} when the client has no search module
   */
  async function changeSearch(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const sliceIds = idList(p.sliceIds, 'sliceIds', issues);
    if (p.sliceIds === undefined || p.sliceIds === null || (sliceIds && sliceIds.length === 0)) {
      issues.push(issue('sliceIds', 'required', 'sliceIds must name at least one slice'));
    }
    const passengerIds = idList(p.passengerIds, 'passengerIds', issues);
    if (passengerIds && passengerIds.length === 0) {
      issues.push(issue('passengerIds', 'required', 'passengerIds must not be empty when given'));
    }
    if (!isPlainObject(p.dates)) {
      issues.push(issue('dates', 'required', 'dates must map each slice id to its new date'));
    }
    if (p.cabin !== undefined && p.cabin !== null && !CABINS.includes(p.cabin)) {
      issues.push(issue('cabin', 'enum', 'cabin is not a known cabin class', { allowed: CABINS }));
    }
    // the dates are checked before the trip is read (which may need the network); whether the
    // slices and travelers named belong to the booking can only be told once it is known
    const today = todayIn(undefined, ctx.now());
    const wanted = sliceIds || [];
    if (isPlainObject(p.dates)) {
      for (const sliceId of wanted) {
        const date = own(p.dates, sliceId);
        if (date === undefined || date === null || date === '') {
          issues.push(
            issue(`dates.${sliceId}`, 'required', `a new date is required for ${sliceId}`)
          );
        } else if (!isDateStr(date)) {
          issues.push(issue(`dates.${sliceId}`, 'date', 'dates must be YYYY-MM-DD dates'));
        } else if (date < today) {
          issues.push(issue(`dates.${sliceId}`, 'past', 'the new date must not be in the past'));
        }
      }
    }
    assertValid(issues, 'change search');
    const search = sibling('search');
    if (!search || typeof search.create !== 'function') {
      throw new UnsupportedError('Changing flights needs the search module', { feature: 'search' });
    }

    const trip = await loadTrip(id, opts);
    const slices = slicesOf(trip);
    wanted.forEach((sliceId, i) => {
      if (!slices.some((slice) => slice.id === sliceId)) {
        issues.push(
          issue(`sliceIds[${i}]`, 'unknown', `${sliceId} is not a slice of this booking`)
        );
      }
    });
    const travelers = objects(trip.travelers);
    (passengerIds || []).forEach((passengerId, i) => {
      if (!travelers.some((traveler) => traveler.id === passengerId)) {
        issues.push(
          issue(`passengerIds[${i}]`, 'unknown', `${passengerId} is not a traveler of this booking`)
        );
      }
    });
    assertValid(issues, 'change search');

    // slices are searched in order of travel, whatever order they were named in
    const chosen = slices.filter((slice) => wanted.includes(slice.id));
    const legs = chosen.map((slice) => ({
      origin: codeOf(slice.origin),
      destination: codeOf(slice.destination),
      date: /** @type {DateStr} */ (own(p.dates, slice.id)),
    }));
    legs.forEach((leg, i) => {
      if (i > 0 && leg.date < legs[i - 1].date) {
        issues.push(
          issue(`dates.${chosen[i].id}`, 'order', 'a slice cannot depart before the previous one')
        );
      }
    });
    assertValid(issues, 'change search');
    const itinerary = isPlainObject(trip.itinerary) ? trip.itinerary : {};
    const passengers = passengerIds
      ? countPax(travelers.filter((traveler) => passengerIds.includes(traveler.id)))
      : isPlainObject(itinerary.passengers)
        ? { ...itinerary.passengers }
        : countPax(travelers);
    const firstSegment = objects(chosen[0] && chosen[0].segments)[0];
    const cabin =
      p.cabin ||
      (firstSegment && CABINS.includes(firstSegment.cabin) ? firstSegment.cabin : 'economy');
    /** @type {SearchParams} */
    const searchParams = /** @type {any} */ ({
      tripType: tripTypeOf(legs),
      slices: legs,
      passengers,
      cabin,
      context: { bookingId: id, sliceIds: chosen.map((slice) => slice.id) },
    });
    return search.create(searchParams, { tag: CHANGE_TAG }, opts);
  }

  /**
   * The offer a change quote names, when the backend did not echo it: the one of the reshop search.
   * @param {string} offerId
   * @returns {Offer|undefined}
   */
  function searchedOffer(offerId) {
    const offer = own(ctx.store.get('search.offers.byId'), offerId);
    return isPlainObject(offer) ? /** @type {Offer} */ (/** @type {unknown} */ (offer)) : undefined;
  }

  /**
   * Price a change to the offer picked from the reshop search: fare difference, penalty and the
   * total to pay (or the refund due), with an expiry. Effects: net `POST
   * /v1/bookings/{id}/changes/quote` · state `trips.changeQuote` · timer quote expiry · emit
   * `trip:changeQuoted`.
   * @param {string} bookingId
   * @param {{ offerId: string }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<ChangeQuote>}
   * @throws {ValidationError} for a missing booking or offer id
   * @throws {ServicingError} `{ action: 'change' }` when the booking cannot be changed
   * @throws {OfferExpiredError} when the offer is gone
   */
  async function changeQuote(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    const offerId = requireId(p.offerId, 'offerId');
    /** @type {Record<string, unknown>} */
    const body = { offerId };
    // the session the offer came from: the current search when it lists the offer, else the scope
    // of the offer id
    const currentSession = str(ctx.store.get('search.sessionId'));
    const searchSessionId =
      (searchedOffer(offerId) && currentSession) ||
      unscopeId(offerId).sessionId ||
      currentSession ||
      undefined;
    if (searchSessionId) body.searchSessionId = searchSessionId;
    const gen = generation;
    const res = await send(
      'post',
      ctx.endpoints.get('trips.changes.quote', { id }),
      body,
      requestOpts(opts, undefined, id)
    );
    const data = res.data;
    const total = isPlainObject(data) ? asMoney(data.total) : undefined;
    const quoteId = isPlainObject(data) ? str(data.id) : undefined;
    if (!isPlainObject(data) || !quoteId || !total) throw malformed('change quote');
    const zero = money('0', total.currency);
    const meta = isPlainObject(res.meta) ? res.meta : {};
    /** @type {any} */
    let newOffer = data.newOffer;
    if (isPlainObject(newOffer) && Array.isArray(newOffer.itineraries)) {
      newOffer = fromFlightOffer(newOffer, {
        sessionId: searchSessionId,
        dictionaries: meta.dictionaries,
      });
    } else if (!isPlainObject(newOffer)) {
      newOffer = searchedOffer(offerId);
    }
    /** @type {Record<string, any>} */
    const quote = {
      ...data,
      id: quoteId,
      bookingId: id,
      fareDifference: asMoney(data.fareDifference) || zero,
      penalty: asMoney(data.penalty) || zero,
      total,
      expiresAt: str(data.expiresAt) || '',
    };
    if (newOffer) quote.newOffer = newOffer;
    else delete quote.newOffer;
    const refundDue = asMoney(data.refundDue);
    if (refundDue) quote.refundDue = refundDue;
    else delete quote.refundDue;
    if (isCurrent(gen)) {
      commit((s) => ({ ...s, changeQuote: /** @type {any} */ (quote) }), 'trips/changeQuote');
      armExpiry('changeQuote', quote);
    }
    emit('trip:changeQuoted', { bookingId: id, quote });
    return /** @type {ChangeQuote} */ (quote);
  }

  /**
   * The quote a confirm call names: the one held in the slice (a quote object is accepted too).
   * @param {'changeQuote'|'cancelQuote'} key @param {unknown} quoteId
   * @returns {Record<string, any>}
   * @throws {ValidationError} when it is missing or not the quote on file
   */
  function heldQuote(key, quoteId) {
    const id = requireId(isPlainObject(quoteId) ? quoteId.id : quoteId, 'quoteId');
    const held = /** @type {Record<string, any>|null} */ (read()[key]);
    if (!held || held.id !== id || !str(held.bookingId)) {
      throw invalid(`${id} is not the quote on file; request a quote first`, [
        issue('quoteId', 'unknown_quote', `${id} is not the quote on file; request a quote first`),
      ]);
    }
    return held;
  }

  /**
   * Flag the quote under `key` as expired (it stays on file until it is replaced or invalidated).
   * @param {'changeQuote'|'cancelQuote'|'pendingAmendment'} key @param {string|undefined} id
   */
  function expireQuote(key, id) {
    disarm(key);
    commit((s) => {
      const held = /** @type {any} */ (s[key]);
      if (!held || held.id !== id || held.expired === true) return s;
      return { ...s, [key]: { ...held, expired: true } };
    }, `trips/${key}Expired`);
  }

  /**
   * Whether a confirm was refused because its quote is no longer valid on the backend.
   * @param {unknown} e
   * @returns {boolean}
   */
  function isQuoteExpiry(e) {
    if (e instanceof OfferExpiredError) return true;
    // sold out / withdrawn flights are gone for another reason than time: not an expiry
    if (e instanceof OfferUnavailableError) return false;
    if (e instanceof ServicingError) return e.reason === 'quote_expired';
    return e instanceof ApiError && (e.code === 'QUOTE_EXPIRED' || e.status === 410);
  }

  /**
   * The documented error of a confirm whose quote expired (docs/api/08-trips.md): `OfferExpiredError`
   * for a change, `ServicingError{ reason: 'quote_expired' }` for a cancellation or an amendment.
   * A backend error that already is the documented one is handed back as it is — unless a payment
   * was collected for the quote: the error then names it (`details.paymentIntentId`), so the host
   * can tell the customer what happens to the money.
   * @param {'changeQuote'|'cancelQuote'|'pendingAmendment'} key
   * @param {Record<string, any>} quote @param {unknown} [cause] @param {string} [intentId]
   * @returns {ApiError}
   */
  function quoteExpiredError(key, quote, cause, intentId) {
    /** @type {Record<string, any>} */
    const details = { quoteId: quote.id, bookingId: quote.bookingId };
    if (intentId) details.paymentIntentId = intentId;
    /** @type {Record<string, any>} */
    const options = { details };
    if (cause instanceof ApiError) {
      options.cause = cause;
      options.requestId = cause.requestId;
      options.problem = cause.problem;
    }
    if (key === 'changeQuote') {
      if (cause instanceof OfferExpiredError && !intentId) return cause;
      return new OfferExpiredError('The change quote expired; request a new one', {
        ...options,
        offerId: isPlainObject(quote.newOffer) ? quote.newOffer.id : undefined,
      });
    }
    if (cause instanceof ServicingError && !intentId) return cause;
    if (key === 'pendingAmendment') {
      return new ServicingError('The amendment quote expired; request a new one', {
        ...options,
        reason: 'quote_expired',
      });
    }
    const scope = isPlainObject(quote.scope) ? quote.scope : {};
    const whole = strings(scope.passengerIds).length === 0 && strings(scope.sliceIds).length === 0;
    return new ServicingError('The cancellation quote expired; request a new one', {
      ...options,
      action: whole ? 'cancel' : 'cancel_partial',
      reason: 'quote_expired',
    });
  }

  /**
   * Send the confirm of a quote; a backend that reports the quote expired flags it on file and
   * rejects with the documented error. Flights that sold out meanwhile end the quote as well, but
   * keep their own error (`OfferUnavailableError`).
   * @param {'changeQuote'|'cancelQuote'|'pendingAmendment'} key @param {Record<string, any>} quote
   * @param {string} path @param {Record<string, unknown>} body @param {Record<string, any>} options
   * @returns {Promise<Record<string, any>>}
   */
  async function postConfirm(key, quote, path, body, options) {
    try {
      return await send('post', path, body, options);
    } catch (e) {
      if (e instanceof OfferUnavailableError) expireQuote(key, quote.id);
      if (!isQuoteExpiry(e)) throw e;
      expireQuote(key, quote.id);
      throw quoteExpiredError(key, quote, e, str(body.paymentIntentId));
    }
  }

  /** @param {'changeQuote'|'cancelQuote'|'pendingAmendment'} key @param {string|undefined} id */
  function dropQuote(key, id) {
    disarm(key);
    commit((s) => {
      const held = /** @type {any} */ (s[key]);
      return held && held.id === id ? { ...s, [key]: null } : s;
    }, `trips/${key}Cleared`);
  }

  /**
   * Apply a quoted change. A total above zero is paid first through `payments.pay` (the payment
   * intent is handed to the backend); a negative one comes back with a refund record. Money is
   * collected once per quote: when the confirm fails after the payment went through, calling it
   * again confirms with that payment instead of charging a second time, and a second call while
   * one is running (a double submit) shares it. Nothing is confirmed without the money: a payment
   * that is still open when `payments.pay` hands it back (a full‑page redirect to the bank is under
   * way) resolves `{ booking: null, intent }`, the quote staying on file.
   * Effects: net `POST /v1/bookings/{id}/changes/{quoteId}/confirm` (+ payments) · state
   * `trips.byId`, `trips.changeQuote` (cleared), `trips.refunds`, `booking.current` · emit
   * `trip:changed`.
   * @param {string} quoteId
   * @param {{ payment?: PayParams }} [options]
   * @param {PaymentUiOptions} [ui]
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ booking: Booking, intent?: PaymentIntent, refund?: Refund }>}
   * @throws {ValidationError} when the quote is not the one on file, or money is due and no
   *   `payment` is given
   * @throws {OfferExpiredError} when the quote expired
   * @throws {PaymentError} when the payment failed or was cancelled
   * @throws {UnsupportedError} when money is due and no payments package is configured
   */
  async function changeConfirm(quoteId, options = {}, ui, opts = {}) {
    alive();
    const o = objectArg(options, 'options');
    if (o.payment !== undefined && o.payment !== null && !isPlainObject(o.payment)) {
      throw invalid('payment must be an object', [
        issue('payment', 'type', 'payment must be the parameters of payments.pay'),
      ]);
    }
    const quote = heldQuote('changeQuote', quoteId);
    const bookingId = /** @type {string} */ (quote.bookingId);
    const key = `change:${quote.id}`;
    const due = isPositive(quote.total);
    // a payment already taken for this quote is confirmed, whatever the clock of this device says
    if (!collected.has(key)) {
      if (hasExpired(quote)) {
        expireQuote('changeQuote', quote.id);
        throw quoteExpiredError('changeQuote', quote);
      }
      if (due) {
        paymentsPort();
        requirePayment(o.payment, quote.total);
      }
    }
    const gen = generation;
    return once(key, async () => {
      /** @type {Record<string, unknown>} */
      const body = {};
      /** @type {PaymentIntent|undefined} */
      let intent;
      if (due) {
        intent = await collect(key, bookingId, o.payment, 'change', quote, ui, gen);
        const open = unpaid(intent);
        if (open) return open;
        body.paymentIntentId = intent.id;
      }
      const res = await postConfirm(
        'changeQuote',
        quote,
        ctx.endpoints.get('trips.changes.confirm', { id: bookingId, quoteId: quote.id }),
        body,
        onceOpts(opts, bookingId)
      );
      collected.delete(key);
      dropQuote('changeQuote', quote.id);
      const trip = await settleTrip(res, bookingId, opts, gen, 'trips/changed');
      const refund = isPlainObject(res.data) ? toRefund(res.data.refund, bookingId) : undefined;
      if (isCurrent(gen)) {
        syncBookingSlice(trip);
        if (refund) emitRefunds(putRefunds(bookingId, [refund]));
      }
      /** @type {{ booking: Booking, intent?: PaymentIntent, refund?: Refund }} */
      const result = { booking: trip };
      if (intent) result.intent = intent;
      if (refund) result.refund = refund;
      emit('trip:changed', {
        bookingId,
        reason: 'change',
        trip,
        booking: trip,
        quote,
        ...(intent ? { intent } : {}),
        ...(refund ? { refund } : {}),
      });
      return result;
    });
  }

  /**
   * Keep `booking.current` in step with a changed trip: written when the booking slice exists and
   * holds this booking (or none), never over another booking in checkout.
   * @param {TripRecord} trip
   */
  function syncBookingSlice(trip) {
    if (destroyed || typeof ctx.store.hasSlice !== 'function' || !ctx.store.hasSlice('booking')) {
      return;
    }
    const held = ctx.store.get('booking.current');
    if (isPlainObject(held) && held.id !== trip.id) return;
    ctx.store.set('booking', (s) => ({ .../** @type {any} */ (s), current: trip }), {
      action: 'trips/changed',
    });
  }

  // ── cancellation and refunds ──

  /**
   * Preview a cancellation of the whole booking, or of some travelers and / or slices: refund,
   * penalty, non‑refundable part, refund methods, void eligibility and the expiry of the quote. An
   * Amadeus‑shaped answer (an order read with `fareRules=refunds`) goes through `fromRefundPreview`.
   * Effects: net `POST /v1/bookings/{id}/cancellations/quote` · state `trips.cancelQuote` · timer
   * quote expiry · emit `trip:cancelQuoted`.
   * @param {string} bookingId
   * @param {{ passengerIds?: string[], sliceIds?: string[], reason?: string }} [scope]
   * @param {RequestOpts} [opts]
   * @returns {Promise<CancelQuote>}
   * @throws {ValidationError} for a malformed scope, or ids the cached trip does not have
   * @throws {ServicingError} `{ action: 'cancel' | 'cancel_partial' }` when it cannot be cancelled
   */
  async function cancelQuote(bookingId, scope = {}, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(scope, 'scope');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const passengerIds = idList(p.passengerIds, 'passengerIds', issues);
    const sliceIds = idList(p.sliceIds, 'sliceIds', issues);
    const reason = p.reason === undefined || p.reason === null ? undefined : str(p.reason);
    if (p.reason !== undefined && p.reason !== null && typeof p.reason !== 'string') {
      issues.push(issue('reason', 'type', 'reason must be a string'));
    } else if (reason && reason.length > MAX_NOTE_LENGTH) {
      issues.push(issue('reason', 'maxLength', 'reason is too long', { max: MAX_NOTE_LENGTH }));
    }
    const known = cachedTrip(id);
    if (known) {
      const travelers = objects(known.travelers);
      (passengerIds || []).forEach((passengerId, i) => {
        if (travelers.length && !travelers.some((traveler) => traveler.id === passengerId)) {
          issues.push(
            issue(
              `passengerIds[${i}]`,
              'unknown',
              `${passengerId} is not a traveler of this booking`
            )
          );
        }
      });
      const slices = slicesOf(known);
      (sliceIds || []).forEach((sliceId, i) => {
        if (slices.length && !slices.some((slice) => slice.id === sliceId)) {
          issues.push(
            issue(`sliceIds[${i}]`, 'unknown', `${sliceId} is not a slice of this booking`)
          );
        }
      });
    }
    assertValid(issues, 'cancellation scope');
    /** @type {{ passengerIds?: string[], sliceIds?: string[] }} */
    const wanted = {};
    if (passengerIds && passengerIds.length) wanted.passengerIds = passengerIds;
    if (sliceIds && sliceIds.length) wanted.sliceIds = sliceIds;
    const partial = Boolean(wanted.passengerIds || wanted.sliceIds);
    /** @type {Record<string, unknown>} */
    const body = { ...wanted };
    if (reason) body.reason = reason;

    const gen = generation;
    const res = await send(
      'post',
      ctx.endpoints.get('trips.cancellation.quote', { id }),
      body,
      requestOpts(opts, undefined, id)
    );
    const data = res.data;
    const meta = isPlainObject(res.meta) ? res.meta : {};
    /** @type {Record<string, any>|undefined} */
    let quote;
    if (isWireOrder(data)) {
      try {
        quote = fromRefundPreview(res.raw || data, {
          bookingId: id,
          id: str(meta.quoteId),
          expiresAt: str(meta.expiresAt),
        });
      } catch (e) {
        // figures in several currencies: the answer is unusable, the caller's input is not at fault
        if (e instanceof ValidationError) throw malformed('refund preview');
        throw e;
      }
      if (!quote) {
        throw new ServicingError('This booking has no refund preview to quote from', {
          action: partial ? 'cancel_partial' : 'cancel',
          reason: 'no_refund_preview',
        });
      }
    } else if (isPlainObject(data)) {
      const refund = asMoney(data.refund);
      const quoteId = str(data.id);
      if (!quoteId || !refund) throw malformed('cancellation quote');
      const zero = money('0', refund.currency);
      const answered = isPlainObject(data.scope) ? data.scope : wanted;
      /** @type {{ passengerIds?: string[], sliceIds?: string[] }} */
      const quotedScope = {};
      if (strings(answered.passengerIds).length) {
        quotedScope.passengerIds = strings(answered.passengerIds);
      }
      if (strings(answered.sliceIds).length) quotedScope.sliceIds = strings(answered.sliceIds);
      quote = {
        ...data,
        id: quoteId,
        bookingId: id,
        scope: quotedScope,
        refund,
        penalty: asMoney(data.penalty) || zero,
        nonRefundable: asMoney(data.nonRefundable) || zero,
        refundMethods: strings(data.refundMethods).filter((m) => REFUND_METHODS.includes(m)),
        voidEligible: data.voidEligible === true,
        expiresAt: str(data.expiresAt) || '',
      };
      const cover = asMoney(data.protectionCover);
      if (cover) quote.protectionCover = cover;
      else delete quote.protectionCover;
    } else {
      throw malformed('cancellation quote');
    }
    const held = quote;
    if (isCurrent(gen)) {
      commit((s) => ({ ...s, cancelQuote: /** @type {any} */ (held) }), 'trips/cancelQuote');
      armExpiry('cancelQuote', held);
    }
    emit('trip:cancelQuoted', { bookingId: id, quote: held });
    return /** @type {CancelQuote} */ (held);
  }

  /**
   * What a cancellation leaves in the store: the trip the backend answered with, else the cached
   * one marked cancelled (whole booking) or flagged for a re‑read (a partial scope, or a
   * cancellation the backend reports as failed — nothing is known to be cancelled then).
   * @param {Record<string, any>} res @param {string} bookingId @param {boolean} whole
   * @param {number} gen @param {boolean} failed
   * @returns {TripRecord|undefined}
   */
  function applyCancellation(res, bookingId, whole, gen, failed) {
    touch(bookingId);
    if (!isCurrent(gen)) return undefined;
    const answered = tripFromAnswer(res);
    if (answered && answered.id === bookingId) return putTrips([answered], 'trips/cancelled')[0];
    stale.add(bookingId);
    if (!whole || failed) return cachedTrip(bookingId);
    return patchTrip(
      bookingId,
      (trip) => ({
        status: DEAD_STATUSES.includes(trip.status) ? trip.status : 'cancelled',
        phase: 'cancelled',
        nextSegment: undefined,
        availableActions: [],
      }),
      'trips/cancelled'
    );
  }

  /**
   * Cancel what a quote covers and choose where the refund goes. A second call for the same quote
   * while one is running (a double submit) shares it. Effects: net `POST
   * /v1/bookings/{id}/cancellations/{quoteId}/confirm` · state `trips.byId` (phase → cancelled),
   * `trips.cancelQuote` (cleared), `trips.refunds` · emit `trip:cancelled` (telemetry `refund`).
   * @param {string} quoteId
   * @param {{ refundMethod: 'original'|'wallet'|'voucher', reason?: string, acknowledge: true }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<Cancellation>}
   * @throws {ValidationError} for a quote that is not on file, a refund method the quote does not
   *   offer, a missing acknowledgement or a reason that is too long
   * @throws {ServicingError} `{ action: 'cancel' | 'cancel_partial', reason: 'quote_expired' }`
   */
  async function cancelConfirm(quoteId, params, opts = {}) {
    alive();
    const p = objectArg(params, 'params');
    const quote = heldQuote('cancelQuote', quoteId);
    const bookingId = /** @type {string} */ (quote.bookingId);
    /** @type {ValidationIssue[]} */
    const issues = [];
    const offered = strings(quote.refundMethods);
    if (!REFUND_METHODS.includes(p.refundMethod)) {
      issues.push(
        issue('refundMethod', 'enum', 'refundMethod must be original, wallet or voucher', {
          allowed: REFUND_METHODS,
        })
      );
    } else if (offered.length && !offered.includes(p.refundMethod)) {
      issues.push(
        issue('refundMethod', 'not_offered', 'this refund method is not offered by the quote', {
          allowed: offered,
        })
      );
    }
    if (p.acknowledge !== true) {
      issues.push(issue('acknowledge', 'required', 'acknowledge must be true to cancel'));
    }
    const reason = optionalNote(p.reason, 'reason', issues);
    assertValid(issues, 'cancellation');
    const scope = isPlainObject(quote.scope) ? quote.scope : {};
    const whole = strings(scope.passengerIds).length === 0 && strings(scope.sliceIds).length === 0;
    if (hasExpired(quote)) {
      expireQuote('cancelQuote', quote.id);
      throw quoteExpiredError('cancelQuote', quote);
    }
    /** @type {Record<string, unknown>} */
    const body = { refundMethod: p.refundMethod, acknowledge: true };
    if (reason) body.reason = reason;
    const gen = generation;
    return once(`cancel:${quote.id}`, async () => {
      const res = await postConfirm(
        'cancelQuote',
        quote,
        ctx.endpoints.get('trips.cancellation.confirm', { id: bookingId, quoteId: quote.id }),
        body,
        onceOpts(opts, bookingId)
      );
      dropQuote('cancelQuote', quote.id);
      const data = /** @type {Record<string, any>} */ (isPlainObject(res.data) ? res.data : {});
      const refund = toRefund(data.refund, bookingId);
      /** @type {Cancellation} */
      const cancellation = {
        id: str(data.id) || `${bookingId}:cancel:${quote.id}`,
        bookingId,
        status: CANCELLATION_STATUSES.includes(data.status) ? data.status : 'processing',
      };
      if (refund) cancellation.refund = refund;
      const failed = cancellation.status === 'failed';
      const trip = applyCancellation(res, bookingId, whole, gen, failed);
      if (refund && isCurrent(gen)) putRefunds(bookingId, [refund]);
      // a cancellation the backend reports as failed cancelled nothing: it is not announced
      if (failed) return cancellation;
      emit('trip:cancelled', {
        bookingId,
        cancellation,
        partial: !whole,
        scope,
        ...(trip ? { trip, booking: trip } : {}),
        ...(refund ? { refund } : {}),
      });
      return cancellation;
    });
  }

  /**
   * Refunds of a booking, from the store once loaded (`fresh` reads them again). Effects: net `GET
   * /v1/bookings/{id}/refunds` (first call or `fresh`) · state `trips.refunds` · emit
   * `trip:refundUpdated` (per new or changed refund).
   * @param {string} bookingId
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Refund[]>}
   * @throws {ValidationError} for a missing booking id
   */
  async function refunds(bookingId, options = {}, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const o = objectArg(options, 'options');
    if (o.fresh !== true && refundsLoaded.has(id)) {
      return /** @type {Refund[]} */ (own(read().refunds, id) || []).slice();
    }
    const gen = generation;
    const res = await send(
      'get',
      ctx.endpoints.get('trips.refunds', { id }),
      requestOpts(opts, undefined, id)
    );
    const rows = /** @type {Refund[]} */ (
      rowsOf(res.data, 'refund')
        .map((row) => toRefund(row, id))
        .filter(Boolean)
    );
    if (isCurrent(gen)) {
      const changes = putRefunds(id, rows, { replace: true });
      refundsLoaded.add(id);
      emitRefunds(changes);
    }
    return rows;
  }

  /**
   * Current state of one refund. Effects: net `GET /v1/refunds/{id}` · state `trips.refunds` ·
   * emit `trip:refundUpdated` (when it is new or changed).
   * @param {string} refundId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Refund>}
   * @throws {ValidationError} for a missing refund id
   */
  async function refundStatus(refundId, opts = {}) {
    alive();
    const id = requireId(refundId, 'refundId');
    const gen = generation;
    const res = await send(
      'get',
      ctx.endpoints.get('trips.refundStatus', { id }),
      requestOpts(opts)
    );
    const state = read();
    const knownBooking = Object.keys(state.refunds).find((bookingId) =>
      /** @type {Refund[]} */ (state.refunds[bookingId]).some((r) => r.id === id)
    );
    const refund = toRefund(res.data, knownBooking);
    if (!refund) throw malformed('refund');
    if (isCurrent(gen) && refund.bookingId) emitRefunds(putRefunds(refund.bookingId, [refund]));
    return refund;
  }

  // ── disruptions ──

  /**
   * Open airline schedule changes / cancellations of a booking, with the responses the airline
   * allows. Effects: net `GET /v1/bookings/{id}/disruptions` · state `trips.disruptions` · emit
   * `trip:disruption` (once per open disruption not seen before).
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Disruption[]>}
   * @throws {ValidationError} for a missing booking id
   */
  async function disruptions(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const gen = generation;
    const res = await send(
      'get',
      ctx.endpoints.get('trips.disruptions', { id }),
      requestOpts(opts, undefined, id)
    );
    const rows = /** @type {Disruption[]} */ (
      rowsOf(res.data, 'disruption').map(toDisruption).filter(Boolean)
    );
    if (!isCurrent(gen)) return rows;
    const before = /** @type {Disruption[]} */ (own(read().disruptions, id) || []);
    const fresh = rows.filter(
      (row) => row.status === 'open' && !before.some((known) => known.id === row.id)
    );
    commit((s) => ({ ...s, disruptions: { ...s.disruptions, [id]: rows } }), 'trips/disruptions');
    for (const disruption of fresh) emit('trip:disruption', { bookingId: id, disruption });
    return rows;
  }

  /**
   * Answer a disruption with one of its options (accept, alternative flights, refund, voucher).
   * Effects: net `POST /v1/bookings/{id}/disruptions/{did}/respond` · state `trips.byId`,
   * `trips.disruptions` · emit `trip:cancelled` (the trip ends up cancelled) | `trip:changed`.
   * @param {string} bookingId
   * @param {string} disruptionId
   * @param {{ optionId: string }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<Trip>}
   * @throws {ValidationError} for missing ids, or an option the known disruption does not offer
   * @throws {ServicingError} when the airline no longer accepts the answer
   */
  async function respondToDisruption(bookingId, disruptionId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const did = requireId(disruptionId, 'disruptionId');
    const p = objectArg(params, 'params');
    const optionId = requireId(p.optionId, 'optionId');
    const known = /** @type {Disruption[]} */ (own(read().disruptions, id) || []).find(
      (d) => d.id === did
    );
    const option = known ? known.options.find((entry) => entry.id === optionId) : undefined;
    if (known && !option) {
      throw invalid(`${optionId} is not an option of this disruption`, [
        issue('optionId', 'unknown', `${optionId} is not an option of this disruption`, {
          allowed: known.options.map((entry) => entry.id),
        }),
      ]);
    }
    const gen = generation;
    // one answer per disruption: a second call while one is running shares it
    return once(`respond:${id}:${did}`, async () => {
      const res = await send(
        'post',
        ctx.endpoints.get('trips.disruptions.respond', { id, did }),
        { optionId },
        onceOpts(opts, id)
      );
      const trip = await settleTrip(res, id, opts, gen, 'trips/disruptionAnswered');
      // the refund of a refund / voucher answer travels beside the trip, in the envelope `meta`
      const answerMeta = /** @type {Record<string, any>} */ (
        isPlainObject(res.meta) ? res.meta : {}
      );
      const refund = toRefund(answerMeta.refund, id);
      if (isCurrent(gen)) {
        commit((s) => {
          const list = /** @type {Disruption[]|undefined} */ (own(s.disruptions, id));
          if (!list || !list.some((d) => d.id === did && d.status !== 'responded')) return s;
          return {
            ...s,
            disruptions: {
              ...s.disruptions,
              [id]: list.map((d) => (d.id === did ? { ...d, status: 'responded' } : d)),
            },
          };
        }, 'trips/disruptionAnswered');
        if (refund) emitRefunds(putRefunds(id, [refund]));
      }
      const cancelled = trip.phase === 'cancelled';
      emit(cancelled ? 'trip:cancelled' : 'trip:changed', {
        bookingId: id,
        reason: 'disruption',
        disruptionId: did,
        optionId,
        trip,
        booking: trip,
        ...(refund ? { refund } : {}),
      });
      return trip;
    });
  }

  // ── post‑booking ancillaries and their amendment ──

  /**
   * The ancillaries module bound to a booking (`catalog`, `seats.*`, `baggage.*`, `meals.*`,
   * `extras.*` against `/v1/bookings/{id}/…`); what is added there becomes a payable amendment,
   * mirrored in `trips.pendingAmendment`. Effects: none by itself (as `ancillaries.*` when used).
   * @param {string} bookingId
   * @returns {Record<string, any>}
   * @throws {ValidationError} for a missing booking id
   * @throws {UnsupportedError} when the client has no ancillaries module
   */
  function ancillaries(bookingId) {
    const id = requireId(bookingId, 'bookingId');
    const api = sibling('ancillaries');
    if (!api) {
      throw new UnsupportedError('Post-booking add-ons need the ancillaries module', {
        feature: 'ancillaries',
      });
    }
    if (typeof api.withContext === 'function') return api.withContext({ bookingId: id });
    // an ancillaries module without `withContext`: the same API, its catalogue read for the booking
    /** @type {Record<string, any>} */
    const bound = { ...api };
    delete bound.destroy;
    if (typeof api.catalog === 'function') {
      bound.catalog = (/** @type {any} */ options, /** @type {any} */ requestOptions) =>
        api.catalog(
          { ...(isPlainObject(options) ? options : {}), context: { bookingId: id } },
          requestOptions
        );
    }
    return bound;
  }

  /** `ancillaries:changed` for a booking: its selections are the amendment waiting for a quote. */
  function onAncillariesChanged(/** @type {any} */ payload) {
    const context = isPlainObject(payload) && isPlainObject(payload.context) ? payload.context : {};
    const bookingId = str(context.bookingId);
    if (!bookingId || destroyed) return;
    disarm('pendingAmendment');
    /** @type {PendingAmendment} */
    const pending = { bookingId, items: objects(payload.selected), quoted: false };
    const total = asMoney(payload.total);
    if (total) pending.total = total;
    commit((s) => ({ ...s, pendingAmendment: pending }), 'trips/pendingAmendment');
  }

  /**
   * Price the add‑ons selected on a booking since it was paid. Effects: net `POST
   * /v1/bookings/{id}/amendments/quote` · state `trips.pendingAmendment` · timer quote expiry.
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ total: Money, items: SelectedAncillary[], expiresAt: DateTime }>}
   * @throws {ValidationError} for a missing booking id
   * @throws {ServicingError} when there is nothing to pay for
   */
  async function amendmentQuote(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const gen = generation;
    const res = await send(
      'post',
      ctx.endpoints.get('trips.amendment.quote', { id }),
      {},
      requestOpts(opts, undefined, id)
    );
    const data = res.data;
    const total = isPlainObject(data) ? asMoney(data.total) : undefined;
    if (!isPlainObject(data) || !total) throw malformed('amendment quote');
    /** @type {Record<string, any>} */
    const quote = {
      ...data,
      total,
      items: objects(data.items),
      expiresAt: str(data.expiresAt) || '',
    };
    if (isCurrent(gen)) {
      /** @type {PendingAmendment} */
      const pending = {
        bookingId: id,
        items: quote.items,
        total,
        expiresAt: quote.expiresAt,
        quoted: true,
      };
      if (str(data.id)) pending.id = str(data.id);
      commit((s) => ({ ...s, pendingAmendment: pending }), 'trips/amendmentQuote');
      armExpiry('pendingAmendment', pending);
    }
    return /** @type {{ total: Money, items: SelectedAncillary[], expiresAt: DateTime }} */ (quote);
  }

  /**
   * Pay for and apply the add‑ons of a booking that `amendment.quote` priced. A total above zero
   * is paid through `payments.pay` — once per quote: a confirm tried again after the payment went
   * through does not charge twice, a second call while one is running shares it, and a payment
   * still open when `payments.pay` hands it back (a full‑page redirect) resolves `{ booking: null,
   * intent }` without confirming. Effects: net `POST /v1/bookings/{id}/amendments/confirm`
   * (+ payments) · state `trips.byId`, `trips.pendingAmendment` (cleared) · emit `trip:changed`.
   * @param {string} bookingId
   * @param {{ payment?: PayParams }} [options]
   * @param {PaymentUiOptions} [ui]
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ booking: Booking, intent?: PaymentIntent }>}
   * @throws {ValidationError} for a missing booking id, a malformed `payment` (or none although
   *   money is due), or no quote on file
   * @throws {ServicingError} `{ reason: 'quote_expired' }` when the quote on file expired
   * @throws {PaymentError} when the payment failed or was cancelled
   * @throws {UnsupportedError} when money is due and no payments package is configured
   */
  async function amendmentConfirm(bookingId, options = {}, ui, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const o = objectArg(options, 'options');
    if (o.payment !== undefined && o.payment !== null && !isPlainObject(o.payment)) {
      throw invalid('payment must be an object', [
        issue('payment', 'type', 'payment must be the parameters of payments.pay'),
      ]);
    }
    const pending = read().pendingAmendment;
    if (!pending || pending.bookingId !== id || pending.quoted !== true) {
      throw invalid('No amendment quote is on file for this booking; request a quote first', [
        issue(
          'bookingId',
          'unknown_quote',
          'No amendment quote is on file for this booking; request a quote first'
        ),
      ]);
    }
    const quote = pending;
    const key = `amendment:${id}:${quote.id || quote.expiresAt || ''}`;
    const due = isPositive(quote.total);
    // a payment already taken for this quote is confirmed, whatever the clock of this device says
    if (!collected.has(key)) {
      if (hasExpired(quote)) {
        expireQuote('pendingAmendment', quote.id);
        throw quoteExpiredError('pendingAmendment', quote);
      }
      if (due) {
        paymentsPort();
        requirePayment(o.payment, /** @type {Money} */ (quote.total));
      }
    }
    const gen = generation;
    return once(key, async () => {
      /** @type {Record<string, unknown>} */
      const body = {};
      if (quote.id) body.quoteId = quote.id;
      /** @type {PaymentIntent|undefined} */
      let intent;
      if (due) {
        intent = await collect(key, id, o.payment, 'amendment', quote, ui, gen);
        const open = unpaid(intent);
        if (open) return open;
        body.paymentIntentId = intent.id;
      }
      const res = await postConfirm(
        'pendingAmendment',
        quote,
        ctx.endpoints.get('trips.amendment.confirm', { id }),
        body,
        Object.keys(body).length ? onceOpts(opts, id) : requestOpts(opts, undefined, id)
      );
      collected.delete(key);
      disarm('pendingAmendment');
      commit(
        (s) =>
          s.pendingAmendment && s.pendingAmendment.bookingId === id
            ? { ...s, pendingAmendment: null }
            : s,
        'trips/amendmentConfirmed'
      );
      const trip = await settleTrip(res, id, opts, gen, 'trips/amended');
      /** @type {{ booking: Booking, intent?: PaymentIntent }} */
      const result = { booking: trip };
      if (intent) result.intent = intent;
      emit('trip:changed', {
        bookingId: id,
        reason: 'amendment',
        trip,
        booking: trip,
        items: quote.items,
        ...(intent ? { intent } : {}),
      });
      return result;
    });
  }

  // ── service requests ──

  /**
   * Check that `passengerId` names a traveler of the cached trip (nothing to check without one).
   * @param {string} bookingId @param {string|undefined} passengerId @param {string} path
   * @param {ValidationIssue[]} issues
   */
  function checkPassenger(bookingId, passengerId, path, issues) {
    if (!passengerId) return;
    const known = cachedTrip(bookingId);
    const travelers = known ? objects(known.travelers) : [];
    if (travelers.length && !travelers.some((traveler) => traveler.id === passengerId)) {
      issues.push(issue(path, 'unknown', `${passengerId} is not a traveler of this booking`));
    }
  }

  /** @param {unknown} value @param {string} path @param {ValidationIssue[]} issues @returns {string|undefined} */
  function optionalNote(value, path, issues) {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      issues.push(issue(path, 'type', `${path} must be a string`));
      return undefined;
    }
    if (value.trim().length > MAX_NOTE_LENGTH) {
      issues.push(issue(path, 'maxLength', `${path} is too long`, { max: MAX_NOTE_LENGTH }));
    }
    return str(value);
  }

  /**
   * Submit a queued service request and record it. Effects: net `POST /v1/bookings/{id}/requests`
   * · state `trips.byId[id].requests` · emit `trip:requestSubmitted`.
   * @param {string} key  endpoint key
   * @param {string} id @param {Record<string, unknown>|FormData} body @param {RequestOpts|undefined} opts
   * @returns {Promise<ServiceRequest>}
   */
  async function submitRequest(key, id, body, opts) {
    const gen = generation;
    const path = ctx.endpoints.get(key, { id });
    const res =
      typeof FormData !== 'undefined' && body instanceof FormData
        ? await send('upload', path, body, requestOpts(opts, undefined, id))
        : await send('post', path, body, requestOpts(opts, undefined, id));
    const request = toServiceRequest(res.data, id);
    if (!request) throw malformed('service request');
    if (isCurrent(gen)) {
      // a request applied at once changed the booking: read it again next time
      if (request.status === 'done') {
        touch(id);
        stale.add(id);
      }
      recordRequest(id, request);
    }
    return request;
  }

  /**
   * Ask for a name correction of one traveler (queued for an agent unless the airline allows it at
   * once). Effects: net `POST /v1/bookings/{id}/requests` · state `trips.byId[id].requests` · emit
   * `trip:requestSubmitted`.
   * @param {string} bookingId
   * @param {{ passengerId: string, fields: Partial<Traveler>, reason?: string }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<ServiceRequest>}
   * @throws {ValidationError} for an unknown traveler, no field, a field that is not a name / title
   *   / gender / birth date, or an invalid value
   * @throws {ServicingError} when the booking does not allow it
   */
  async function nameCorrection(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const passengerId = str(p.passengerId);
    if (!passengerId) issues.push(issue('passengerId', 'required', 'passengerId is required'));
    checkPassenger(id, passengerId, 'passengerId', issues);
    /** @type {Record<string, unknown>} */
    const fields = {};
    if (!isPlainObject(p.fields) || Object.keys(p.fields).length === 0) {
      issues.push(issue('fields', 'required', 'fields must name what to correct'));
    } else {
      for (const [key, value] of Object.entries(p.fields)) {
        const path = `fields.${key}`;
        if (!CORRECTION_FIELDS.includes(key)) {
          issues.push(
            issue(path, 'unsupported', `${key} cannot be corrected through this request`, {
              allowed: CORRECTION_FIELDS,
            })
          );
        } else if (NAME_FIELDS.includes(key)) {
          if (!isNameValid(value)) issues.push(issue(path, 'name', `${key} is not a valid name`));
          else fields[key] = String(value).trim();
        } else if (key === 'gender') {
          if (!['M', 'F', 'X'].includes(/** @type {string} */ (value))) {
            issues.push(
              issue(path, 'enum', 'gender must be M, F or X', { allowed: ['M', 'F', 'X'] })
            );
          } else fields.gender = value;
        } else if (key === 'dob') {
          if (!isDateStr(value) || /** @type {string} */ (value) > todayIn(undefined, ctx.now())) {
            issues.push(issue(path, 'date', 'dob must be a past YYYY-MM-DD date'));
          } else fields.dob = value;
        } else if (!str(value)) {
          issues.push(issue(path, 'type', `${key} must be a non-empty string`));
        } else fields[key] = str(value);
      }
    }
    const reason = optionalNote(p.reason, 'reason', issues);
    assertValid(issues, 'name correction');
    /** @type {Record<string, unknown>} */
    const body = { type: 'name_correction', passengerId, fields };
    if (reason) body.reason = reason;
    return submitRequest('trips.requests.nameCorrection', id, body, opts);
  }

  /**
   * Ask for special assistance (SSR codes such as `WCHR`) for one traveler. Effects: net `POST
   * /v1/bookings/{id}/requests` · state `trips.byId[id].requests` · emit `trip:requestSubmitted`.
   * @param {string} bookingId
   * @param {{ passengerId: string, codes: string[], note?: string }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<ServiceRequest>}
   * @throws {ValidationError} for an unknown traveler, no code or a malformed code
   * @throws {ServicingError} when the booking does not allow it
   */
  async function specialAssistance(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const passengerId = str(p.passengerId);
    if (!passengerId) issues.push(issue('passengerId', 'required', 'passengerId is required'));
    checkPassenger(id, passengerId, 'passengerId', issues);
    /** @type {string[]} */
    const codes = [];
    if (!Array.isArray(p.codes) || p.codes.length === 0) {
      issues.push(issue('codes', 'required', 'codes must list at least one assistance code'));
    } else {
      p.codes.forEach((raw, i) => {
        const code = (str(raw) || '').toUpperCase();
        if (!SSR_CODE_RE.test(code)) {
          issues.push(issue(`codes[${i}]`, 'assistanceCode', 'codes are 4-character SSR codes'));
        } else if (codes.includes(code)) {
          issues.push(issue(`codes[${i}]`, 'duplicate', `${code} is repeated`));
        } else codes.push(code);
      });
    }
    const note = optionalNote(p.note, 'note', issues);
    assertValid(issues, 'special assistance request');
    /** @type {Record<string, unknown>} */
    const body = { type: 'special_assistance', passengerId, codes };
    if (note) body.note = note;
    return submitRequest('trips.requests.specialAssistance', id, body, opts);
  }

  /**
   * Apply an immediate change to the order (Amadeus `PATCH`, no quote — C‑33) and record it as a
   * finished service request. A body that carries nothing (the adapter found nothing in the input
   * the order route can take) is refused: an empty `PATCH` must never be reported as done.
   * @param {string} key  endpoint key
   * @param {string} id @param {string} type @param {{ data: Record<string, unknown> }} body
   * @param {RequestOpts|undefined} opts @param {string} what  issue path of the input
   * @returns {Promise<ServiceRequest>}
   * @throws {ValidationError} when `body` changes nothing
   */
  async function patchOrder(key, id, type, body, opts, what) {
    const data = isPlainObject(body) && isPlainObject(body.data) ? body.data : {};
    if (!Object.keys(data).some((member) => member !== 'type')) {
      const message = `${what} holds nothing that can be changed on the booking`;
      throw invalid(message, [issue(what, 'unsupported', message)]);
    }
    const gen = generation;
    const res = await send(
      'patch',
      ctx.endpoints.get(key, { id }),
      body,
      requestOpts(opts, undefined, id)
    );
    touch(id);
    const answered = tripFromAnswer(res);
    if (isCurrent(gen)) {
      if (answered && answered.id === id) putTrips([answered], `trips/${type}`);
      else stale.add(id);
    }
    /** @type {ServiceRequest} */
    const request = {
      id: `${id}:rq:${type}:${ctx.now()}`,
      bookingId: id,
      type,
      status: 'done',
      createdAt: isoOf(ctx.now()),
    };
    if (isCurrent(gen)) recordRequest(id, request);
    return request;
  }

  /**
   * Update the contact of a booking (applied at once; the fields given replace the current ones).
   * The order route carries the e‑mail, phone, postal address, company, language and GST details
   * of a contact — not the emergency contact (Amadeus keeps one per traveler, C‑26), which is
   * refused rather than reported as done: ask for it with `requests.other`. A `purpose` other than
   * the booking contact's own (`'invoice'`) patches that contact with the fields given only.
   * Effects: net `PATCH /v1/booking/flight-orders/{id}` (+ `GET` when the order is not cached) ·
   * state `trips.byId`, `trips.byId[id].requests` · emit `trip:requestSubmitted`.
   * @param {string} bookingId
   * @param {Partial<Contact>} contact
   * @param {RequestOpts} [opts]
   * @returns {Promise<ServiceRequest>}
   * @throws {ValidationError} for an empty contact, an unknown field, the emergency contact, a bad
   *   e‑mail, phone, address or GST block, or nothing the order route can take
   * @throws {ServicingError} when the booking does not allow it
   */
  async function updateContact(bookingId, contact, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (!isPlainObject(contact) || Object.keys(contact).length === 0) {
      throw invalid('contact must name at least one field to update', [
        issue('contact', 'required', 'contact must name at least one field to update'),
      ]);
    }
    for (const key of Object.keys(contact)) {
      if (key === 'emergency') {
        issues.push(
          issue(
            'contact.emergency',
            'unsupported',
            'the emergency contact cannot be changed on the booking itself; ask for it with requests.other',
            { allowed: CONTACT_FIELDS }
          )
        );
      } else if (!CONTACT_FIELDS.includes(key)) {
        issues.push(
          issue(`contact.${key}`, 'unsupported', `${key} is not a contact field`, {
            allowed: CONTACT_FIELDS,
          })
        );
      }
    }
    if (contact.email !== undefined && !isEmail(contact.email)) {
      issues.push(issue('contact.email', 'email', 'email must be a valid e-mail address'));
    }
    if (contact.phone !== undefined && !isPhone(/** @type {any} */ (contact.phone))) {
      issues.push(issue('contact.phone', 'phone', 'phone must be { countryCode, number }'));
    }
    if (contact.address !== undefined && !isPlainObject(contact.address)) {
      issues.push(issue('contact.address', 'type', 'address must be an object'));
    }
    for (const key of ['language', 'company', 'purpose']) {
      const value = /** @type {Record<string, unknown>} */ (contact)[key];
      if (value !== undefined && !str(value)) {
        issues.push(issue(`contact.${key}`, 'type', `${key} must be a non-empty string`));
      }
    }
    if (contact.gst !== undefined) {
      const gst = isPlainObject(contact.gst) ? contact.gst : {};
      if (!isGstin(gst.number)) {
        issues.push(issue('contact.gst.number', 'gstin', 'gst.number must be a valid GSTIN'));
      }
      if (!str(gst.company)) {
        issues.push(issue('contact.gst.company', 'required', 'gst.company is required'));
      }
    }
    assertValid(issues, 'contact');
    const trip = await loadTrip(id, opts, { raw: true });
    alive();
    // the whole contact travels (a PATCH replaces it); the GST details only when they are changed.
    // Another contact of the order (`purpose: 'invoice'`) gets the fields given and nothing else:
    // the booking contact's own phone and address are not its.
    const before = /** @type {Record<string, any>} */ (
      isPlainObject(trip.contact) ? trip.contact : {}
    );
    const purposeOf = (/** @type {unknown} */ v) => (str(v) || 'standard').toLowerCase();
    const same =
      contact.purpose === undefined || purposeOf(contact.purpose) === purposeOf(before.purpose);
    /** @type {Record<string, any>} */
    const merged = same ? { ...before, ...contact } : { ...contact };
    delete merged.raw;
    if (contact.gst === undefined) delete merged.gst;
    const body = toPatchRequest({ contact: merged }, /** @type {any} */ (trip));
    return patchOrder('trips.requests.updateContact', id, 'update_contact', body, opts, 'contact');
  }

  /**
   * Add travel documents to one traveler of a booking (applied at once). A document must be one
   * an airline booking can hold (passport, national id, visa — C‑24) and be valid on the last day
   * of travel; anything else is refused rather than left out and reported as done. Effects: net
   * `PATCH /v1/booking/flight-orders/{id}` (+ `GET` when the order is not cached) · state
   * `trips.byId`, `trips.byId[id].requests` · emit `trip:requestSubmitted`.
   * @param {string} bookingId
   * @param {{ passengerId: string, documents: TravelDocument[] }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<ServiceRequest>}
   * @throws {ValidationError} for an unknown traveler, no document, an invalid one, one of a type
   *   the booking cannot hold, or one that expires before the trip ends
   * @throws {ServicingError} when the booking does not allow it
   */
  async function updateDocuments(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const passengerId = str(p.passengerId);
    if (!passengerId) issues.push(issue('passengerId', 'required', 'passengerId is required'));
    checkPassenger(id, passengerId, 'passengerId', issues);
    const today = todayIn(undefined, ctx.now());
    /** Issues of one document against a day it must still be valid on. */
    const validOn = (
      /** @type {any} */ doc,
      /** @type {string} */ base,
      /** @type {string} */ day
    ) =>
      documentValid(doc, day).map((found) =>
        issue(
          found.path ? `${base}.${found.path}` : base,
          found.code,
          found.message || `${found.path || 'document'} is invalid`,
          found.params
        )
      );
    if (!Array.isArray(p.documents) || p.documents.length === 0) {
      issues.push(issue('documents', 'required', 'documents must list at least one document'));
    } else {
      p.documents.forEach((doc, i) => {
        const base = `documents[${i}]`;
        if (!isPlainObject(doc)) {
          issues.push(issue(base, 'type', `${base} must be a travel document`));
          return;
        }
        const before = issues.length;
        if (!DOCUMENT_TYPES.includes(doc.type)) {
          issues.push(
            issue(`${base}.type`, 'enum', 'type is not a known document type', {
              allowed: DOCUMENT_TYPES,
            })
          );
        }
        if (!str(doc.number)) {
          issues.push(issue(`${base}.number`, 'required', 'number is required'));
        }
        if (!COUNTRY_RE.test(String(doc.issuingCountry ?? ''))) {
          issues.push(
            issue(`${base}.issuingCountry`, 'pattern', 'issuingCountry must be an ISO country code')
          );
        }
        issues.push(...validOn(doc, base, today));
        // the order adapter is the judge of what an order can hold: a document it leaves out
        // (a driving licence, `other`) would otherwise vanish from the PATCH without a word
        if (issues.length === before && !orderCanHold(doc)) {
          issues.push(
            issue(
              `${base}.type`,
              'unsupported',
              `a document of type ${doc.type} cannot be added to an airline booking`
            )
          );
        }
      });
    }
    assertValid(issues, 'travel documents');
    const trip = await loadTrip(id, opts, { raw: true });
    alive();
    if (!objects(trip.travelers).some((traveler) => traveler.id === passengerId)) {
      throw invalid(`${passengerId} is not a traveler of this booking`, [
        issue('passengerId', 'unknown', `${passengerId} is not a traveler of this booking`),
      ]);
    }
    // a document has to outlast the trip, not just today (airport‑local dates, never converted)
    const lastDay = slicesOf(trip)
      .map((slice) => dateOf(slice.arrivalAt) || dateOf(slice.departureAt))
      .reduce((latest, day) => (day && day > latest ? day : latest), today);
    if (lastDay > today) {
      p.documents.forEach((doc, i) => {
        issues.push(
          ...validOn(doc, `documents[${i}]`, lastDay).filter(
            (found) => found.code === 'documentExpiry'
          )
        );
      });
      assertValid(issues, 'travel documents');
    }
    const body = toPatchRequest(
      { documents: { passengerId, documents: p.documents } },
      /** @type {any} */ (trip)
    );
    return patchOrder(
      'trips.requests.updateDocuments',
      id,
      'update_documents',
      body,
      opts,
      'documents'
    );
  }

  /**
   * Whether the order route can hold a travel document: asked of the order adapter, which leaves
   * out what Amadeus has no document type for (C‑24).
   * @param {Record<string, any>} doc
   * @returns {boolean}
   */
  function orderCanHold(doc) {
    try {
      const probe = toPatchRequest({ documents: { passengerId: '1', documents: [doc] } });
      const travelers = objects(probe.data.travelers);
      return travelers.length === 1 && objects(travelers[0].documents).length === 1;
    } catch {
      return false;
    }
  }

  /**
   * Ask to split some travelers into a booking of their own. Effects: net `POST
   * /v1/bookings/{id}/requests` · state `trips.byId[id].requests` · emit `trip:requestSubmitted`.
   * @param {string} bookingId
   * @param {{ passengerIds: string[] }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<ServiceRequest>}
   * @throws {ValidationError} for no traveler, an unknown one, or every traveler of the booking
   * @throws {ServicingError} when the booking does not allow it
   */
  async function splitPnr(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const passengerIds = idList(p.passengerIds, 'passengerIds', issues);
    if (p.passengerIds === undefined || p.passengerIds === null || passengerIds?.length === 0) {
      issues.push(
        issue('passengerIds', 'required', 'passengerIds must name at least one traveler')
      );
    }
    (passengerIds || []).forEach((passengerId, i) =>
      checkPassenger(id, passengerId, `passengerIds[${i}]`, issues)
    );
    const known = cachedTrip(id);
    const all = known ? objects(known.travelers) : [];
    if (passengerIds && all.length && all.every((traveler) => passengerIds.includes(traveler.id))) {
      issues.push(
        issue('passengerIds', 'all_travelers', 'a split must leave at least one traveler behind')
      );
    }
    assertValid(issues, 'split request');
    return submitRequest('trips.requests.splitPnr', id, { type: 'split_pnr', passengerIds }, opts);
  }

  /**
   * Any other request for an agent, with a note and optional attachments (files travel as
   * multipart form data, references as JSON). Effects: net `POST /v1/bookings/{id}/requests` ·
   * state `trips.byId[id].requests` · emit `trip:requestSubmitted`.
   * @param {string} bookingId
   * @param {{ type: string, note: string, attachments?: unknown[] }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<ServiceRequest>}
   * @throws {ValidationError} for a missing / malformed type or note, or bad attachments
   * @throws {ServicingError} when the booking does not allow it
   */
  async function otherRequest(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const type = (str(p.type) || '').toLowerCase();
    if (!type) issues.push(issue('type', 'required', 'type is required'));
    else if (!REQUEST_TYPE_RE.test(type)) {
      issues.push(issue('type', 'pattern', 'type must be a short identifier such as meal_request'));
    }
    const note = optionalNote(p.note, 'note', issues);
    if (!note && (p.note === undefined || p.note === null || typeof p.note === 'string')) {
      issues.push(issue('note', 'required', 'note is required'));
    }
    /** @type {unknown[]} */
    let attachments = [];
    if (p.attachments !== undefined && p.attachments !== null) {
      if (!Array.isArray(p.attachments)) {
        issues.push(issue('attachments', 'type', 'attachments must be an array'));
      } else if (p.attachments.length > MAX_ATTACHMENTS) {
        issues.push(
          issue('attachments', 'maxLength', 'too many attachments', { max: MAX_ATTACHMENTS })
        );
      } else {
        attachments = p.attachments;
        attachments.forEach((entry, i) => {
          if (!isBlob(entry) && !str(entry) && !isPlainObject(entry)) {
            issues.push(
              issue(
                `attachments[${i}]`,
                'type',
                'an attachment is a file, a reference or an object'
              )
            );
          }
        });
      }
    }
    assertValid(issues, 'service request');
    if (attachments.some(isBlob)) {
      if (typeof FormData === 'undefined') {
        throw new UnsupportedError('File attachments need FormData in this environment', {
          feature: 'FormData',
        });
      }
      const form = new FormData();
      form.append('type', type);
      form.append('note', /** @type {string} */ (note));
      attachments.forEach((entry, i) => {
        if (isBlob(entry)) {
          const file = /** @type {Blob & { name?: string }} */ (entry);
          form.append('attachments', file, str(file.name) || `attachment-${i + 1}`);
        } else {
          form.append('attachmentRefs', typeof entry === 'string' ? entry : JSON.stringify(entry));
        }
      });
      return submitRequest('trips.requests.other', id, form, opts);
    }
    /** @type {Record<string, unknown>} */
    const body = { type, note };
    if (attachments.length) body.attachments = attachments;
    return submitRequest('trips.requests.other', id, body, opts);
  }

  /**
   * Service requests raised on a booking. An Amadeus‑shaped answer (the order's `remarks`) is read
   * back through `fromRemarks`. Effects: net `GET /v1/bookings/{id}/requests` · state
   * `trips.byId[id].requests`.
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<ServiceRequest[]>}
   * @throws {ValidationError} for a missing booking id
   */
  async function listRequests(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const gen = generation;
    const res = await send(
      'get',
      ctx.endpoints.get('trips.requests.list', { id }),
      requestOpts(opts, undefined, id)
    );
    const data = res.data;
    /** @type {ServiceRequest[]} */
    let requests;
    if (
      isPlainObject(data) &&
      !Array.isArray(data.items) &&
      (Array.isArray(data.general) || Array.isArray(data.airline))
    ) {
      requests = fromRemarks(data, { bookingId: id });
    } else {
      requests = /** @type {ServiceRequest[]} */ (
        rowsOf(data, 'service request')
          .map((row) => toServiceRequest(row, id))
          .filter(Boolean)
      );
    }
    if (isCurrent(gen)) patchTrip(id, () => ({ requests }), 'trips/requests');
    return requests;
  }

  // ── misc ──

  /**
   * Subscribe to flight status / gate / delay notifications of a booking. Effects: net `POST
   * /v1/bookings/{id}/alerts`.
   * @param {string} bookingId
   * @param {{ channels: ('push'|'sms'|'email'|'whatsapp')[] }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ bookingId: string, channels: string[], subscribed: boolean }>}
   * @throws {ValidationError} for no channel or an unknown one
   */
  async function subscribeAlerts(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {string[]} */
    const channels = [];
    if (!Array.isArray(p.channels) || p.channels.length === 0) {
      issues.push(issue('channels', 'required', 'channels must list at least one channel'));
    } else {
      p.channels.forEach((channel, i) => {
        if (!ALERT_CHANNELS.includes(channel)) {
          issues.push(
            issue(`channels[${i}]`, 'enum', 'channel must be push, sms, email or whatsapp', {
              allowed: ALERT_CHANNELS,
            })
          );
        } else if (!channels.includes(channel)) channels.push(channel);
      });
    }
    assertValid(issues, 'alert subscription');
    const res = await send(
      'post',
      ctx.endpoints.get('trips.alerts.subscribe', { id }),
      { channels },
      requestOpts(opts, undefined, id)
    );
    const data = /** @type {Record<string, any>} */ (isPlainObject(res.data) ? res.data : {});
    const answered = strings(data.channels).filter((channel) => ALERT_CHANNELS.includes(channel));
    return {
      ...data,
      bookingId: id,
      channels: answered.length ? answered : channels,
      subscribed: data.subscribed !== false,
    };
  }

  /**
   * Stop the notifications of a booking. Effects: net `DELETE /v1/bookings/{id}/alerts`.
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} for a missing booking id
   */
  async function unsubscribeAlerts(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    await send(
      'delete',
      ctx.endpoints.get('trips.alerts.unsubscribe', { id }),
      requestOpts(opts, undefined, id)
    );
  }

  /**
   * Pay a booking that is on hold (or still awaits its payment) before the hold expires; delegates
   * to `payments.pay`. A second call for the same booking while one is running (a double submit)
   * shares it. Effects: as `payments.pay` · state `trips.byId` (the paid booking).
   * @param {string} bookingId
   * @param {PayParams} params
   * @param {PaymentUiOptions} [ui]
   * @returns {Promise<{ intent: PaymentIntent, booking: Booking }>}
   * @throws {ValidationError} for a missing booking id or parameters
   * @throws {UnsupportedError} when no payments package is configured
   * @throws {ServicingError} `{ action: 'pay_now' }` when the cached trip is not payable any more
   */
  async function payNow(bookingId, params, ui) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    if (!isPlainObject(params)) {
      throw invalid('params must be the parameters of payments.pay', [
        issue('params', 'required', 'params must be the parameters of payments.pay'),
      ]);
    }
    const port = paymentsPort();
    const known = stale.has(id) ? undefined : cachedTrip(id);
    if (known) {
      const holdEnd = instantMs(known.holdExpiresAt);
      const reason = !PAYABLE_STATUSES.includes(known.status)
        ? 'not_payable'
        : holdEnd !== undefined && holdEnd <= ctx.now()
          ? 'hold_expired'
          : undefined;
      if (reason) {
        throw new ServicingError(
          reason === 'hold_expired'
            ? 'The hold on this booking expired'
            : 'This booking is not waiting for a payment',
          { action: 'pay_now', reason, details: { bookingId: id, status: known.status } }
        );
      }
    }
    const gen = generation;
    return once(`pay:${id}`, async () => {
      const result = await port.pay(id, /** @type {any} */ (params), ui);
      if (isCurrent(gen)) {
        touch(id);
        const paid = isPlainObject(result) ? result.booking : undefined;
        if (isDomainBooking(paid) && paid.id === id) {
          putTrips([toTripRecord(paid, ctx.now())], 'trips/paid');
        } else stale.add(id);
      }
      return /** @type {{ intent: PaymentIntent, booking: Booking }} */ (result);
    });
  }

  /**
   * Void a booking: an order without issued tickets that nothing was paid for is deleted; a
   * ticketed or paid one is cancelled through a quote that must be void‑eligible (inside
   * `voidUntil`: full refund, no penalty) and is then confirmed with the refund going back to the
   * original payment method — deleting a paid order would leave no refund record. A second call
   * for the same booking while one is running shares it. Effects: net `DELETE
   * /v1/booking/flight-orders/{id}`, or as `cancellation.quote` + `cancellation.confirm` (+ `GET`
   * when the trip is not cached) · state `trips.byId`, `trips.refunds` · emit `trip:cancelled`.
   * @param {string} bookingId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Cancellation>}
   * @throws {ValidationError} for a missing booking id
   * @throws {ServicingError} `{ action: 'void' }` when the booking is already cancelled or the
   *   void window is closed
   */
  async function voidBooking(bookingId, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    return once(`void:${id}`, () => voidOnce(id, opts));
  }

  /**
   * @param {string} id @param {RequestOpts} opts
   * @returns {Promise<Cancellation>}
   */
  async function voidOnce(id, opts) {
    const trip = await loadTrip(id, opts);
    alive();
    if (DEAD_STATUSES.includes(trip.status)) {
      throw new ServicingError('This booking is already cancelled', {
        action: 'void',
        reason: 'already_cancelled',
        details: { bookingId: id, status: trip.status },
      });
    }
    const ticketed = objects(trip.tickets).some(
      (ticket) => (ticket.status || 'issued') === 'issued'
    );
    const paid = isPositive(asMoney(isPlainObject(trip.payment) ? trip.payment.paid : undefined));
    if (!ticketed && !paid && DELETABLE_STATUSES.includes(trip.status)) {
      const gen = generation;
      await send(
        'delete',
        ctx.endpoints.get('trips.void', { id }),
        requestOpts(opts, undefined, id)
      );
      touch(id);
      /** @type {Cancellation} */
      const cancellation = { id: `${id}:void`, bookingId: id, status: 'cancelled' };
      /** @type {TripRecord|undefined} */
      let cancelled;
      if (isCurrent(gen)) {
        cancelled = patchTrip(
          id,
          () => ({
            status: 'cancelled',
            phase: 'cancelled',
            nextSegment: undefined,
            availableActions: [],
          }),
          'trips/voided'
        );
        stale.add(id);
      }
      emit('trip:cancelled', {
        bookingId: id,
        cancellation,
        partial: false,
        scope: {},
        ...(cancelled ? { trip: cancelled, booking: cancelled } : {}),
      });
      return cancellation;
    }
    const quote = await cancelQuote(id, {}, opts);
    if (!quote.voidEligible) {
      dropQuote('cancelQuote', quote.id);
      throw new ServicingError('The free void window of this booking is closed', {
        action: 'void',
        reason: 'void_window_closed',
        details: { bookingId: id },
      });
    }
    const refundMethod =
      quote.refundMethods.length === 0 || quote.refundMethods.includes('original')
        ? 'original'
        : quote.refundMethods[0];
    return cancelConfirm(quote.id, { refundMethod, acknowledge: true, reason: 'void' }, opts);
  }

  /**
   * Rate a trip. Effects: net `POST /v1/bookings/{id}/rating`.
   * @param {string} bookingId
   * @param {{ score: 1|2|3|4|5, comment?: string }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} for a score outside 1…5 or a comment that is too long
   */
  async function rate(bookingId, params, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const p = objectArg(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (!Number.isInteger(p.score) || p.score < 1 || p.score > 5) {
      issues.push(
        issue('score', 'range', 'score must be an integer from 1 to 5', { min: 1, max: 5 })
      );
    }
    const comment = optionalNote(p.comment, 'comment', issues);
    assertValid(issues, 'rating');
    /** @type {Record<string, unknown>} */
    const body = { score: p.score };
    if (comment) body.comment = comment;
    await send(
      'post',
      ctx.endpoints.get('trips.rate', { id }),
      body,
      requestOpts(opts, undefined, id)
    );
  }

  /**
   * Drop cached entries: everything known about one booking (its trip, refunds, disruptions and
   * pending quotes), or the whole slice without an id. Effects: state `trips`.
   * @param {string} [bookingId]
   * @returns {void}
   * @throws {ValidationError} when `bookingId` is given but is not a non‑empty string
   */
  function invalidate(bookingId) {
    if (bookingId === undefined || bookingId === null) {
      forgetAll('trips/invalidate');
      return;
    }
    const id = requireId(bookingId, 'bookingId');
    stale.delete(id);
    refundsLoaded.delete(id);
    const state = read();
    for (const key of /** @type {const} */ (['changeQuote', 'cancelQuote', 'pendingAmendment'])) {
      const held = state[key];
      if (held && held.bookingId === id) disarm(key);
    }
    commit((s) => {
      const drop = (/** @type {Record<string, any>} */ map) => {
        if (!hasOwn(map, id)) return map;
        const next = { ...map };
        delete next[id];
        return next;
      };
      const byId = drop(s.byId);
      const refundsById = drop(s.refunds);
      const disruptionsById = drop(s.disruptions);
      const listed = PHASES.some((phase) => s.byPhase[phase].ids.includes(id));
      const holds = (/** @type {{ bookingId?: string }|null} */ held) =>
        Boolean(held) && /** @type {{ bookingId?: string }} */ (held).bookingId === id;
      const touched =
        byId !== s.byId ||
        refundsById !== s.refunds ||
        disruptionsById !== s.disruptions ||
        listed ||
        (s.current && s.current.id === id) ||
        holds(s.changeOptions) ||
        holds(s.changeQuote) ||
        holds(s.cancelQuote) ||
        holds(s.pendingAmendment);
      if (!touched) return s;
      /** @type {Record<string, PhaseBucket>} */
      const byPhase = {};
      for (const phase of PHASES) {
        const bucket = s.byPhase[phase];
        byPhase[phase] = bucket.ids.includes(id)
          ? { ...bucket, ids: bucket.ids.filter((entry) => entry !== id) }
          : bucket;
      }
      return {
        byId,
        byPhase: /** @type {TripsState['byPhase']} */ (byPhase),
        current: s.current && s.current.id === id ? null : s.current,
        changeOptions: holds(s.changeOptions) ? null : s.changeOptions,
        changeQuote: holds(s.changeQuote) ? null : s.changeQuote,
        cancelQuote: holds(s.cancelQuote) ? null : s.cancelQuote,
        refunds: refundsById,
        disruptions: disruptionsById,
        pendingAmendment: holds(s.pendingAmendment) ? null : s.pendingAmendment,
      };
    }, 'trips/invalidate');
  }

  // ── lifecycle and access ──

  const offSession = ctx.events.on(['auth:login', 'auth:logout', 'auth:expired'], onSessionChange);
  const offAncillaries = ctx.events.on('ancillaries:changed', onAncillariesChanged);

  /**
   * Stop the module: quote timers cleared, listeners removed, every request of the module in
   * flight aborted (whatever tag it carries). The slice is left as it is; nothing writes to it or
   * announces anything afterwards, and later calls reject with `AbortError`. Idempotent.
   * Effects: timers cleared · listeners removed · requests aborted (http abort tag `trips`).
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    for (const key of [...timers.keys()]) disarm(key);
    destroyed = true;
    stale.clear();
    refundsLoaded.clear();
    written.clear();
    collected.clear();
    running.clear();
    for (const off of [offSession, offAncillaries]) {
      if (typeof off === 'function') off();
    }
    abortInflight('destroyed');
    try {
      ctx.http.abort(TAG, 'destroyed');
    } catch {
      // http is already gone
    }
  }

  /** @param {string} key @returns {boolean} whether the access policy has a rule naming `key` */
  function hasExplicitRule(key) {
    const policy = typeof ctx.access.policy === 'function' ? ctx.access.policy() : null;
    const rules = policy && isPlainObject(policy.rules) ? policy.rules : {};
    if (hasOwn(rules, key)) return true;
    const parts = key.split('.');
    for (let i = parts.length - 1; i >= 2; i--) {
      if (hasOwn(rules, `${parts.slice(0, i).join('.')}.*`)) return true;
    }
    return false;
  }

  /**
   * Pure helpers and synchronous reads stay `'open'` (docs/api/01-core.md §1.1) although the
   * default policy gates `trips.*` at `'auth'` — a guard would turn their return value into a
   * rejected promise for an anonymous caller. They go through the guard only when the policy has a
   * rule of their own.
   * @template {(...args: any[]) => any} F
   * @param {string} key
   * @param {F} fn
   * @returns {F}
   */
  function open(key, fn) {
    const guarded = ctx.access.guard(key, fn);
    /** @this {unknown} @param {...any} args */
    function opened(...args) {
      return hasExplicitRule(key) ? guarded.apply(this, args) : fn.apply(this, args);
    }
    return /** @type {F} */ (/** @type {unknown} */ (opened));
  }

  const gated = ctx.access.wrap(SLICE, {
    list,
    get,
    byReference,
    flightStatus,
    checkIn,
    boardingPasses,
    documents,
    download,
    invoice: { request: requestInvoice },
    changes: {
      options: changeOptions,
      search: changeSearch,
      quote: changeQuote,
      confirm: changeConfirm,
    },
    cancellation: { quote: cancelQuote, confirm: cancelConfirm },
    refunds,
    refundStatus,
    disruptions: Object.assign(disruptions, { respond: respondToDisruption }),
    amendment: { quote: amendmentQuote, confirm: amendmentConfirm },
    requests: {
      nameCorrection,
      specialAssistance,
      updateContact,
      updateDocuments,
      splitPnr,
      other: otherRequest,
      list: listRequests,
    },
    alerts: { subscribe: subscribeAlerts, unsubscribe: unsubscribeAlerts },
    payNow,
    void: voidBooking,
    rate,
    destroy,
  });

  return /** @type {TripsApi} */ ({
    ...gated,
    current: open('trips.current', current),
    phaseOf: open('trips.phaseOf', phaseOf),
    nextSegment: open('trips.nextSegment', nextSegment),
    summary: open('trips.summary', summary),
    canDo: open('trips.canDo', canDo),
    rebookParams: open('trips.rebookParams', rebookParams),
    ancillaries: open('trips.ancillaries', ancillaries),
    invalidate: open('trips.invalidate', invalidate),
  });
}
