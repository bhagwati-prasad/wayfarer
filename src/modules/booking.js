/**
 * Booking module (docs/api/07-booking.md §1, docs/BACKEND-MAPPING.md §2.7, §4 C‑27 / C‑28 / C‑30 /
 * C‑31): turns the validated, re‑priced cart of the itinerary module into an order (`create`, or
 * `hold` with a backend‑decided `HoldOption`), follows it until it is ticketed (`get`, `resume`,
 * `finalize`, `waitForTicketing` by polling or, when the `bookingStream` flag is on, by stream),
 * releases it (`abandon`), finds one by reference and surname (`retrieve`, keeping the scoped token
 * on `session.scopedTokens`), serves its documents, confirmation resend and timeline, and offers the
 * pure helpers `calendar` (ICS text + calendar links), `share`, `failureInfo` and `clear`. Orders
 * are built and read only through `adapters/amadeus/orders.js`; the order routes are never retried
 * and always carry an `Idempotency-Key`. The `booking` slice holds `{ current, status, polling,
 * error, lastReference }` plus the two resume hints `lastId` / `lastMode`; only those three `last*`
 * values are persisted. It must not import a sibling module (the cart is reached through
 * `ctx.modules.itinerary` at call time), keep module‑level mutable state, start a timer outside
 * `ctx.timers`, touch the DOM, log through `console`, inspect raw status codes, throw anything but
 * the classes of `src/errors/index.js`, or ever persist traveler documents or payment data.
 */

import {
  AbortError,
  ApiError,
  AuthError,
  BookingError,
  ConflictError,
  ItineraryExpiredError,
  NetworkError,
  NotFoundError,
  OfferExpiredError,
  OfferUnavailableError,
  PaymentError,
  PriceChangedError,
  SearchExpiredError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
  isRetryable,
} from '../errors/index.js';
import {
  fromFlightOrder,
  selectOrderByReference,
  toFlightOrderRequest,
  toHoldAgreement,
  toIssuanceRequest,
  toTrip,
} from '../adapters/amadeus/orders.js';
import { combineSignals } from '../utils/async.js';
import { formatDate } from '../utils/datetime.js';
import { formatRoute } from '../utils/format.js';
import { idempotencyKey as deriveKey } from '../utils/id.js';
import { money } from '../utils/money.js';
import { isPlainObject } from '../utils/object.js';
import { withParams } from '../utils/url.js';
import { isEmail } from '../utils/validation.js';

/** @typedef {import('../core/context.js').ModuleContext} ModuleContext */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').Booking} Booking */
/** @typedef {import('../types.js').BookingStatus} BookingStatus */
/** @typedef {import('../types.js').BookingFailure} BookingFailure */
/** @typedef {import('../types.js').Document} Document */
/** @typedef {import('../types.js').HoldOption} HoldOption */
/** @typedef {import('../types.js').Itinerary} Itinerary */
/** @typedef {import('../types.js').Phone} Phone */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../errors/index.js').SdkError} SdkError */

/**
 * Consents the customer gave before booking: `terms` (and `privacy`) name the accepted version,
 * `fareRules` must be `true`.
 * @typedef {{ terms: string, privacy?: string, fareRules: boolean, marketing?: boolean }} BookingConsents
 */

/**
 * The `booking` store slice (docs/README.md §5, plus the resume hints `lastId` / `lastMode`).
 * @typedef {Object} BookingState
 * @property {Booking|null} current  The booking the flow works on.
 * @property {BookingStatus|null} status  Its status (`'processing'` while tickets are awaited).
 * @property {boolean} polling  `waitForTicketing` is running.
 * @property {SdkError|null} error  What the last create / hold / finalize / wait / retrieve failed with.
 * @property {string|null} lastReference  Reference of the last booking created or held here (persisted).
 * @property {string|null} lastId  Its id, which `resume()` reloads (persisted).
 * @property {'create'|'hold'|null} lastMode  How it was made: Amadeus cannot tell a booking awaiting
 *   payment from a hold (persisted).
 */

/**
 * One entry of `booking.timeline()`.
 * @typedef {{ at: string, type: string, detail?: string }} TimelineEntry
 */

/**
 * Result of `booking.calendar()`.
 * @typedef {{ ics: string, links: { google: string, outlook: string, yahoo: string } }} BookingCalendar
 */

/**
 * Public API of the module (`client.booking`). Every network function takes a trailing
 * `opts?: RequestOpts`; `current`, `status`, `calendar`, `share`, `failureInfo` and `clear` are
 * synchronous and never touch the network.
 * @typedef {Object} BookingApi
 * @property {(itineraryId?: string, options?: { consents: BookingConsents, metadata?: Record<string, unknown>, idempotencyKey?: string }, opts?: RequestOpts) => Promise<Booking>} create
 * @property {(itineraryId?: string, opts?: RequestOpts) => Promise<HoldOption[]>} holdOptions
 * @property {(itineraryId: string|undefined, options: { holdOptionId: string, consents: BookingConsents, metadata?: Record<string, unknown>, idempotencyKey?: string }, opts?: RequestOpts) => Promise<Booking>} hold
 * @property {(bookingId: string, options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<Booking>} get
 * @property {() => Booking|null} current
 * @property {() => BookingStatus|null} status
 * @property {(opts?: RequestOpts) => Promise<Booking|null>} resume
 * @property {(bookingId?: string, opts?: RequestOpts) => Promise<Booking>} finalize
 * @property {(bookingId?: string, options?: { timeoutMs?: number, intervalMs?: number }, opts?: RequestOpts) => Promise<Booking>} waitForTicketing
 * @property {(bookingId?: string, opts?: RequestOpts) => Promise<void>} abandon
 * @property {(params: { reference: string, lastName: string, email?: string }, opts?: RequestOpts) => Promise<Booking>} retrieve
 * @property {(bookingId?: string, opts?: RequestOpts) => Promise<Document[]>} documents
 * @property {(bookingId: string|undefined, type: Document['type'], opts?: RequestOpts) => Promise<Blob>} download
 * @property {(bookingId?: string, options?: { email?: string, phone?: string|Phone, channel?: 'email'|'sms'|'whatsapp' }, opts?: RequestOpts) => Promise<void>} resendConfirmation
 * @property {(booking?: Booking|null) => BookingCalendar} calendar
 * @property {(booking?: Booking|null, options?: { base?: string }) => { url: string, text: string }} share
 * @property {(bookingId?: string, opts?: RequestOpts) => Promise<TimelineEntry[]>} timeline
 * @property {(booking?: Booking|null) => BookingFailure|null} failureInfo
 * @property {() => void} clear
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'booking';
const TAG = 'booking';

/** @type {Readonly<BookingState>} */
const INITIAL = Object.freeze({
  current: null,
  status: null,
  polling: false,
  error: null,
  lastReference: null,
  lastId: null,
  lastMode: null,
});

/** Slice keys that survive a reload (never the booking itself: it carries traveler data). */
const PERSISTED = Object.freeze(['lastReference', 'lastId', 'lastMode']);

/**
 * Functions returned unwrapped: the default policy gates `booking.*` at `'guest'`, which would turn
 * a synchronous read into a promise (and a guest login) for an anonymous caller
 * (docs/api/01-core.md §1.1).
 */
const PURE = Object.freeze(['current', 'status', 'calendar', 'share', 'failureInfo', 'clear']);

const DEFAULT_WAIT_MS = 120000;
const DEFAULT_INTERVAL_MS = 2000;
const MIN_INTERVAL_MS = 100;
/** Longest delay `setTimeout` honours; longer waits are chained. */
const MAX_TIMER_MS = 2 ** 31 - 1;
const HOUR_MS = 60 * 60 * 1000;
/** Lead times of `booking:holdExpiring` (docs/api/07-booking.md §1 `booking.hold`). */
const HOLD_WARNINGS_MS = Object.freeze([24 * HOUR_MS, HOUR_MS]);
/** Issuance attempts repeated after a 409 `2552 SIMULTANEOUS UPDATE` (C‑31), and the first pause. */
const CONFLICT_RETRIES = 2;
const CONFLICT_BACKOFF_MS = 1000;
/** Feature flag that makes `waitForTicketing` listen to `booking.stream` before it polls. */
const STREAM_FLAG = 'bookingStream';
/** Header carrying the scoped token `retrieve` was granted for a booking. */
const SCOPED_TOKEN_HEADER = 'X-Booking-Token';
/** System the by‑reference lookup searches (BACKEND-MAPPING §2.7 `booking.retrieve`). */
const ORIGIN_SYSTEM = 'GDS';

/** @type {ReadonlySet<string>} */
const BOOKING_STATUSES = new Set([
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
/** Statuses `waitForTicketing` resolves with. */
const SUCCESS_STATUSES = new Set(['ticketed', 'confirmed', 'partially_ticketed']);
/** Statuses `waitForTicketing` rejects with. */
const DEAD_STATUSES = new Set(['failed', 'cancelled', 'refunded', 'expired']);
/** Derived statuses that read as `'processing'` once the customer has paid and tickets are awaited. */
const AWAITING_STATUSES = new Set(['pending_payment', 'on_hold', 'confirmed']);
/** Statuses a booking can be abandoned in. */
const ABANDONABLE_STATUSES = new Set(['draft', 'pending_payment', 'on_hold', 'expired', 'failed']);

const ON_EXPIRY = Object.freeze(['drop', 'charge', 'convert_to_paid', 'queue']);
const RESEND_CHANNELS = Object.freeze(['email', 'sms', 'whatsapp']);
const SUGGESTED_ACTIONS = Object.freeze([
  'retry_payment',
  'search_again',
  'contact_support',
  'wait',
]);

/**
 * A failure that may pass on its own (locked PNR, provider hiccup, time‑out): the customer waits
 * when the money was taken, and simply tries again when it was not.
 */
const TRANSIENT = 'transient';

/**
 * What to offer after a failure, by code (docs/BACKEND-MAPPING.md §4 C‑5): the Amadeus codes found
 * on `error.issues[]` and the canonical SDK codes they are mapped to. `retry_payment` = no money was
 * taken, `search_again` = the inventory is gone, `wait` = queued or locked, `contact_support` = paid
 * but failed; `TRANSIENT` codes resolve to `wait` or `retry_payment` by whether the customer paid.
 * @type {Readonly<Record<string, BookingFailure['suggestedAction']|'transient'>>}
 */
const CODE_ACTIONS = Object.freeze({
  37200: 'retry_payment',
  34651: 'search_again',
  34107: 'search_again',
  1304: 'retry_payment',
  34733: 'retry_payment',
  9112: 'contact_support',
  36870: 'retry_payment',
  2552: TRANSIENT,
  141: TRANSIENT,
  38034: TRANSIENT,
  PRICE_CHANGED: 'retry_payment',
  SOLD_OUT: 'search_again',
  OFFER_WITHDRAWN: 'search_again',
  OFFER_UNAVAILABLE: 'search_again',
  SCHEDULE_CHANGED: 'search_again',
  OFFER_EXPIRED: 'search_again',
  ITINERARY_EXPIRED: 'search_again',
  SEARCH_EXPIRED: 'search_again',
  HOLD_NOT_ALLOWED: 'retry_payment',
  CONFLICT: TRANSIENT,
  SERVICE_UNAVAILABLE: TRANSIENT,
  TIMEOUT: TRANSIENT,
});

/**
 * The action the code table gives for a code.
 * @param {unknown} code @param {boolean} paid whether the customer's money was taken
 * @returns {BookingFailure['suggestedAction']|undefined}
 */
function actionFor(code, paid) {
  const key = String(code);
  if (!Object.prototype.hasOwnProperty.call(CODE_ACTIONS, key)) return undefined;
  const action = CODE_ACTIONS[key];
  if (action === TRANSIENT) return paid ? 'wait' : 'retry_payment';
  return /** @type {BookingFailure['suggestedAction']} */ (action);
}

/** English copy of `BookingFailure.message` per action (hosts translate `errors.booking.<action>.message`). */
const FAILURE_MESSAGES = Object.freeze({
  retry_payment: "We couldn't complete your booking. Please try the payment again.",
  search_again: "We couldn't complete your booking. Please search again for available fares.",
  wait: 'Your booking is still being processed. Please wait a moment and check again.',
  contact_support: "We couldn't complete your booking. Please contact support for help.",
});

/** ISO‑8601 date or date‑time, with or without a UTC offset. */
const STAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
/** A value that is safe as one path segment (`documents/{type}`). */
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} a trimmed, non‑empty string */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {Record<string, any>[]} the plain objects of a list */
function objects(v) {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

/**
 * @param {string} path @param {string} code @param {string} message
 * @param {Record<string, unknown>} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, message, params) {
  return params ? { path, code, message, params } : { path, code, message };
}

/** @param {string} message @param {ValidationIssue[]} issues @returns {ValidationError} */
function invalid(message, issues) {
  return new ValidationError(message, { issues });
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp in UTC */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {unknown} v @returns {Money|undefined} */
function asMoney(v) {
  if (!isObject(v)) return undefined;
  const amount =
    typeof v.amount === 'number' && Number.isFinite(v.amount) ? String(v.amount) : str(v.amount);
  const currency = str(v.currency);
  return amount !== undefined && currency
    ? { amount, currency: currency.toUpperCase() }
    : undefined;
}

/** @param {unknown} v @returns {boolean} whether a `Money` holds more than zero */
function isPositive(v) {
  const m = asMoney(v);
  return m !== undefined && Number(m.amount) > 0;
}

/** @param {string} currency @returns {Money} zero in `currency` */
function zeroOf(currency) {
  try {
    return money('0', currency);
  } catch {
    return { amount: '0', currency };
  }
}

/**
 * Read an ISO‑8601 stamp without shifting it: `wall` is the wall clock as if it were UTC, `offset`
 * the UTC offset in minutes (`null` when the stamp has none) and `ms` the instant — for an
 * offset‑less stamp the wall clock read as UTC, which is the best a client can do without the zone.
 * @param {unknown} value
 * @returns {{ wall: number, offset: number|null, exact: boolean, ms: number, dateOnly: boolean }|undefined}
 */
function parseStamp(value) {
  const text = str(value);
  const m = text ? STAMP_RE.exec(text) : null;
  if (!m) return undefined;
  const wall = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
    Number(m[6] ?? 0)
  );
  if (Number.isNaN(wall)) return undefined;
  /** @type {number|null} */
  let offset = null;
  if (m[7]) {
    if (/^z$/i.test(m[7])) offset = 0;
    else {
      const digits = m[7].slice(1).replace(':', '');
      const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || 0);
      offset = m[7][0] === '-' ? -minutes : minutes;
    }
  }
  return {
    wall,
    offset,
    exact: offset !== null,
    ms: offset === null ? wall : wall - offset * 60000,
    dateOnly: m[4] === undefined,
  };
}

/** @param {unknown} value @returns {boolean} whether a stamp names an instant (it has a UTC offset) */
function isExact(value) {
  return parseStamp(value)?.exact === true;
}

/** @param {number} n @returns {string} two digits */
function pad(n) {
  return String(n).padStart(2, '0');
}

/**
 * Compact calendar stamp of a parsed time: UTC with `Z` for an instant, the floating wall clock
 * otherwise (`20271120T013000Z` / `20271120T070000`). `instant: false` forces the wall clock (both
 * ends of an event must be written the same way).
 * @param {NonNullable<ReturnType<typeof parseStamp>>} p
 * @param {boolean} [instant]
 * @returns {string}
 */
function compactStamp(p, instant = p.exact) {
  const utc = instant && p.exact;
  const d = new Date(utc ? p.ms : p.wall);
  const date = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${date}T${time}${utc ? 'Z' : ''}`;
}

/**
 * Extended ISO stamp of a parsed time, as the Outlook compose link expects it.
 * @param {NonNullable<ReturnType<typeof parseStamp>>} p
 * @param {boolean} [instant]
 * @returns {string}
 */
function extendedStamp(p, instant = p.exact) {
  const utc = instant && p.exact;
  const d = new Date(utc ? p.ms : p.wall);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return `${date}T${time}${utc ? 'Z' : ''}`;
}

/** @param {unknown} value @returns {string} iCalendar TEXT escaping (RFC 5545 §3.3.11) */
function icsText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

/**
 * Fold a content line at 75 octets (RFC 5545 §3.1), never inside a UTF‑8 sequence.
 * @param {string} line
 * @returns {string}
 */
function foldLine(line) {
  /** @type {string[]} */
  const parts = [];
  let current = '';
  let size = 0;
  for (const char of line) {
    const cp = /** @type {number} */ (char.codePointAt(0));
    const bytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    // continuation lines start with one space, which counts towards their 75 octets
    if (size + bytes > 75) {
      parts.push(current);
      current = ' ';
      size = 1;
    }
    current += char;
    size += bytes;
  }
  parts.push(current);
  return parts.join('\r\n');
}

/** @param {unknown} place @returns {string} `Name (CODE)`, or the code alone */
function placeLabel(place) {
  if (!isObject(place)) return '';
  const code = str(place.code) ?? '';
  const name = str(place.name);
  return name && name !== code ? `${name} (${code})` : code;
}

/** @param {Record<string, any>} segment @returns {string} `AI 865` */
function flightLabel(segment) {
  const carrier = isObject(segment.marketingCarrier)
    ? str(segment.marketingCarrier.code)
    : undefined;
  return [carrier, str(segment.flightNumber)].filter(Boolean).join(' ');
}

/** @param {unknown} booking @returns {Record<string, any>[]} every slice of the booked offers */
function slicesOf(booking) {
  const itinerary = isObject(booking) && isObject(booking.itinerary) ? booking.itinerary : {};
  return objects(itinerary.offers).flatMap((offer) => objects(offer.slices));
}

/** @param {unknown} value @returns {string} characters that are safe in a calendar UID */
function uidPart(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '-');
}

/**
 * The `Document`s of a list answer: `{ type, label, available, url? }` plus whatever else the
 * backend says about them (`passengerId`, `number`, …).
 * @param {unknown} raw
 * @returns {Document|undefined}
 */
function toDocument(raw) {
  if (!isObject(raw)) return undefined;
  const type = str(raw.type);
  if (!type) return undefined;
  /** @type {Record<string, any>} */
  const out = { ...raw, type, label: str(raw.label) ?? type, available: raw.available === true };
  const url = str(raw.url);
  if (url) out.url = url;
  else delete out.url;
  return /** @type {Document} */ (out);
}

/**
 * @param {unknown} raw
 * @returns {TimelineEntry|undefined}
 */
function toTimelineEntry(raw) {
  if (!isObject(raw)) return undefined;
  const at = str(raw.at);
  const type = str(raw.type);
  if (!at || !type) return undefined;
  /** @type {TimelineEntry} */
  const out = { ...raw, at, type };
  const detail = str(raw.detail);
  if (detail) out.detail = detail;
  else delete out.detail;
  return out;
}

/**
 * A list out of an answer that is the list itself or wraps it under one of `keys`.
 * @param {unknown} data @param {string[]} keys
 * @returns {unknown[]}
 */
function listOf(data, keys) {
  if (Array.isArray(data)) return data;
  if (isObject(data)) {
    for (const key of keys) if (Array.isArray(data[key])) return data[key];
  }
  return [];
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the booking module. Registers the `booking` slice (persisting `lastReference`, `lastId`
 * and `lastMode` only) and returns the API guarded under `booking.<fn>`; the synchronous helpers
 * are returned unguarded. Effects: state `booking` (registration) · one store subscription that
 * keeps the hold timers in step with `booking.current` (dropped by `destroy()`).
 * @param {ModuleContext} ctx
 * @returns {BookingApi}
 */
export function createBookingModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL, persist: { pick: [...PERSISTED] } });

  // ── resources of this instance (released by destroy) ──
  /** Pending timers. @type {Set<{ cancel: () => void }>} */
  const pending = new Set();
  /** Pauses waiting on a timer. @type {Set<{ abort: (error: unknown) => void }>} */
  const sleepers = new Set();
  /** Running `waitForTicketing` calls. @type {Set<{ id: string, cancel: (reason: string) => void }>} */
  const waiters = new Set();
  /** Bookings whose payment is done and whose tickets are awaited. @type {Set<string>} */
  const awaiting = new Set();
  /** How a booking of this session was made. @type {Map<string, 'create'|'hold'>} */
  const modes = new Map();
  /** Hold options of the cart they were loaded for. @type {{ key: string, options: HoldOption[] }|null} */
  let holdCache = null;
  /** Armed hold timers and the booking + deadline they belong to. */
  const holdWatch = {
    /** @type {string|null} */ key: null,
    /** @type {{ cancel: () => void }[]} */ timers: [],
  };
  let destroyed = false;

  // ── small closures ──

  /** @returns {BookingState} */
  function slice() {
    const s = ctx.store.get(SLICE);
    return isObject(s) ? /** @type {BookingState} */ (s) : INITIAL;
  }

  /** @param {Partial<BookingState>} fields @param {string} action */
  function patch(fields, action) {
    ctx.store.set(SLICE, (s) => ({ ...(isObject(s) ? s : INITIAL), ...fields }), { action });
  }

  /** @param {string} event @param {Record<string, unknown>} payload */
  function emit(event, payload) {
    ctx.events.emit(event, payload);
  }

  /** @param {'debug'|'info'|'warn'|'error'} level @param {string} message @param {unknown} [data] */
  function log(level, message, data) {
    const logger = ctx.logger;
    if (logger && typeof logger[level] === 'function') logger[level](message, data);
  }

  /** @param {string} reason @returns {AbortError} */
  function aborted(reason) {
    return new AbortError('The booking operation was aborted', { reason });
  }

  /** Refuse to work once the module is destroyed. */
  function alive() {
    if (destroyed) throw aborted('destroyed');
  }

  /** @param {unknown} opts @returns {RequestOpts} the caller's options, `{}` when none */
  function given(opts) {
    return isPlainObject(opts) ? /** @type {RequestOpts} */ (opts) : {};
  }

  /**
   * What a sibling call inherits from the caller's options.
   * @param {RequestOpts} opts
   * @returns {RequestOpts}
   */
  function forward(opts) {
    /** @type {RequestOpts} */
    const out = {};
    if (opts.signal) out.signal = opts.signal;
    if (typeof opts.timeoutMs === 'number') out.timeoutMs = opts.timeoutMs;
    return out;
  }

  /** @param {string|undefined} bookingId @returns {Record<string, string>} the scoped token header, if any */
  function scopedHeaders(bookingId) {
    if (!bookingId) return {};
    const session = ctx.store.get('session');
    const tokens = isObject(session) && isObject(session.scopedTokens) ? session.scopedTokens : {};
    const token = Object.prototype.hasOwnProperty.call(tokens, bookingId)
      ? str(tokens[bookingId])
      : undefined;
    return token ? { [SCOPED_TOKEN_HEADER]: token } : {};
  }

  /**
   * Options of one request: the module tag, the caller's options, the scoped token of the booking
   * (the caller's headers win) and whatever the function itself forces.
   * @param {RequestOpts} opts
   * @param {string} [bookingId]
   * @param {Partial<RequestOpts>} [forced]
   * @returns {RequestOpts}
   */
  function requestOpts(opts, bookingId, forced = {}) {
    /** @type {RequestOpts} */
    const out = { tag: TAG, ...opts, ...forced };
    const headers = {
      ...scopedHeaders(bookingId),
      ...(isPlainObject(opts.headers) ? opts.headers : {}),
      ...(isPlainObject(forced.headers) ? forced.headers : {}),
    };
    if (Object.keys(headers).length > 0) out.headers = headers;
    else delete out.headers;
    const query = {
      ...(isPlainObject(opts.query) ? opts.query : {}),
      ...(isPlainObject(forced.query) ? forced.query : {}),
    };
    if (Object.keys(query).length > 0) out.query = query;
    else delete out.query;
    return out;
  }

  /**
   * A tracked timeout that survives delays longer than `setTimeout` allows.
   * @param {() => void} fn @param {number} ms
   * @returns {{ cancel: () => void }}
   */
  function later(fn, ms) {
    /** @type {unknown} */
    let handle = null;
    const entry = {
      cancel() {
        if (handle !== null) ctx.timers.clearTimeout(handle);
        handle = null;
        pending.delete(entry);
      },
    };
    /** @param {number} remaining */
    const arm = (remaining) => {
      const chunk = Math.min(Math.max(0, remaining), MAX_TIMER_MS);
      handle = ctx.timers.setTimeout(() => {
        handle = null;
        if (remaining > chunk) {
          arm(remaining - chunk);
          return;
        }
        pending.delete(entry);
        fn();
      }, chunk);
    };
    pending.add(entry);
    arm(ms);
    return entry;
  }

  /**
   * Wait `ms` on a tracked timer; rejects with `AbortError` when `signal` aborts or the module is
   * destroyed.
   * @param {number} ms @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  function pause(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(aborted('aborted'));
        return;
      }
      const done = () => {
        sleepers.delete(sleeper);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const timer = later(() => {
        done();
        resolve();
      }, ms);
      const sleeper = {
        /** @param {unknown} error */
        abort(error) {
          timer.cancel();
          done();
          reject(error);
        },
      };
      /** Listener of the caller's signal. */
      function onAbort() {
        sleeper.abort(aborted('aborted'));
      }
      sleepers.add(sleeper);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** `Place`s the places module indexed so far (hydrates places and airport offsets of an order). */
  function placesLookup() {
    const places = ctx.store.get('places');
    return isObject(places) && isObject(places.byCode) ? places.byCode : undefined;
  }

  /** @returns {string|undefined} IANA zone of the booking office, when the bootstrap names it */
  function officeTzHint() {
    const bootstrap = ctx.store.get('bootstrap');
    const limits = isObject(bootstrap) && isObject(bootstrap.limits) ? bootstrap.limits : {};
    return str(limits.officeTz);
  }

  /**
   * Translate through `ctx.i18n` with an English default.
   * @param {string} key @param {string} fallback
   * @returns {string}
   */
  function translate(key, fallback) {
    try {
      const i18n = ctx.i18n;
      if (i18n && typeof i18n.t === 'function') {
        const text = i18n.t(key, {}, { default: fallback });
        if (str(text) && text !== key) return text;
      }
    } catch (e) {
      log('debug', 'booking: translation failed', { key, error: e });
    }
    return fallback;
  }

  // ── argument checks ──

  /**
   * @param {unknown} value @param {string} path
   * @returns {string}
   * @throws {ValidationError} when `value` is not a non‑empty id
   */
  function requireId(value, path) {
    const id = typeof value === 'number' && Number.isFinite(value) ? String(value) : str(value);
    if (!id) {
      const code = value === undefined || value === null || value === '' ? 'required' : 'type';
      throw invalid(`${path} is required`, [
        issue(path, code, `${path} must be a non-empty string`),
      ]);
    }
    return id;
  }

  /**
   * The booking a function works on: the id given, else the current booking.
   * @param {unknown} bookingId
   * @returns {string}
   * @throws {ValidationError} when there is neither
   */
  function bookingIdOf(bookingId) {
    if (bookingId !== undefined && bookingId !== null) return requireId(bookingId, 'bookingId');
    const current = slice().current;
    const id = isObject(current) ? str(current.id) : undefined;
    if (!id) {
      throw invalid('There is no current booking: pass a bookingId', [
        issue('bookingId', 'required', 'bookingId is required when there is no current booking'),
      ]);
    }
    return id;
  }

  /**
   * @param {unknown} options @param {string} path
   * @returns {Record<string, any>}
   * @throws {ValidationError} when `options` is neither absent nor a plain object
   */
  function optionsOf(options, path) {
    if (options === undefined || options === null) return {};
    if (!isPlainObject(options)) {
      throw invalid(`${path} must be an object`, [
        issue(path, 'type', `${path} must be an object`),
      ]);
    }
    return /** @type {Record<string, any>} */ (options);
  }

  /**
   * @param {unknown} consents @param {ValidationIssue[]} issues
   * @returns {BookingConsents|undefined}
   */
  function readConsents(consents, issues) {
    if (!isPlainObject(consents)) {
      issues.push(issue('consents', 'required', 'The booking consents are required'));
      return undefined;
    }
    const c = /** @type {Record<string, unknown>} */ (consents);
    const terms = str(c.terms);
    if (!terms) {
      issues.push(issue('consents.terms', 'required', 'The terms and conditions must be accepted'));
    }
    if (c.fareRules !== true) {
      issues.push(issue('consents.fareRules', 'required', 'The fare rules must be accepted'));
    }
    const privacy = c.privacy === undefined || c.privacy === null ? undefined : str(c.privacy);
    if (c.privacy !== undefined && c.privacy !== null && !privacy) {
      issues.push(
        issue('consents.privacy', 'type', 'consents.privacy must name the accepted policy')
      );
    }
    if (c.marketing !== undefined && c.marketing !== null && typeof c.marketing !== 'boolean') {
      issues.push(issue('consents.marketing', 'type', 'consents.marketing must be a boolean'));
    }
    /** @type {BookingConsents} */
    const out = { terms: terms ?? '', fareRules: true };
    if (privacy) out.privacy = privacy;
    if (typeof c.marketing === 'boolean') out.marketing = c.marketing;
    return out;
  }

  // ── the cart ──

  /**
   * @returns {Record<string, any>} the itinerary module
   * @throws {UnsupportedError} when the client has none
   */
  function cartModule() {
    const cart = ctx.modules.itinerary;
    if (!isObject(cart) || typeof cart.current !== 'function') {
      throw new UnsupportedError('Booking needs the itinerary module', { feature: 'itinerary' });
    }
    return cart;
  }

  /** @param {Record<string, any>} cart @returns {Itinerary|undefined} its current itinerary */
  function currentCart(cart) {
    const current = cart.current();
    return isObject(current) && str(current.id) ? /** @type {Itinerary} */ (current) : undefined;
  }

  /**
   * The itinerary to book: the current one, or `itineraryId` loaded as the current one (validation
   * and re‑pricing always act on the current itinerary).
   * @param {Record<string, any>} cart @param {string|undefined} itineraryId @param {RequestOpts} opts
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} without an itinerary, or when `itineraryId` cannot become the current one
   */
  async function resolveCart(cart, itineraryId, opts) {
    let current = currentCart(cart);
    if (itineraryId && (!current || current.id !== itineraryId)) {
      if (typeof cart.get === 'function') await cart.get(itineraryId, {}, forward(opts));
      alive();
      current = currentCart(cart);
      if (!current || current.id !== itineraryId) {
        throw invalid(`Itinerary ${itineraryId} is not the current itinerary`, [
          issue('itineraryId', 'not_current', 'Only the current itinerary can be booked'),
        ]);
      }
    }
    if (!current) {
      throw invalid('There is no itinerary to book', [
        issue('itineraryId', 'required', 'Create an itinerary before booking'),
      ]);
    }
    return current;
  }

  /**
   * Refuse a cart that cannot be booked any more or whose new price was not accepted.
   * @param {Itinerary} itinerary
   * @throws {ItineraryExpiredError|PriceChangedError}
   */
  function assertBookable(itinerary) {
    const expiry = parseStamp(itinerary.expiresAt);
    if (itinerary.status === 'expired' || (expiry && expiry.exact && expiry.ms <= ctx.now())) {
      throw new ItineraryExpiredError('The itinerary has expired', { itineraryId: itinerary.id });
    }
    const change = isObject(itinerary.priceChange) ? itinerary.priceChange : undefined;
    if (change && !str(change.acceptedAt)) throw priceChanged(itinerary, change);
  }

  /**
   * @param {Itinerary} itinerary @param {Record<string, any>} [change] `{ from, to }`
   * @returns {PriceChangedError}
   */
  function priceChanged(itinerary, change = {}) {
    return new PriceChangedError('The price changed: accept the new price before booking', {
      from: asMoney(change.from),
      to: asMoney(change.to),
      itineraryId: itinerary.id,
      details: { itineraryId: itinerary.id },
    });
  }

  /**
   * Whether the backend lets this cart be held (`Offer.hold`, decided per flight; the most
   * restrictive offer wins) — also `false` when ticketing is required at booking.
   * @param {Record<string, any>|undefined} cart @param {Itinerary} itinerary
   * @returns {boolean}
   */
  function holdAllowed(cart, itinerary) {
    const offers = objects(itinerary.offers);
    if (offers.some((offer) => offer.instantTicketingRequired === true)) return false;
    if (offers.some((offer) => isObject(offer.hold) && offer.hold.allowed === false)) return false;
    const current = cart ? currentCart(cart) : undefined;
    if (cart && typeof cart.holdPolicy === 'function' && current && current.id === itinerary.id) {
      const policy = cart.holdPolicy();
      if (isObject(policy) && policy.allowed === false) return false;
    }
    return true;
  }

  /** @returns {BookingError} the error of a fare that cannot be held */
  function holdNotAllowed() {
    return new BookingError('This fare cannot be held', {
      code: 'HOLD_NOT_ALLOWED',
      stage: 'hold',
      recoverable: false,
      suggestedAction: 'retry_payment',
    });
  }

  /** @param {Itinerary} itinerary @returns {string} what the hold options of a cart depend on */
  function holdKey(itinerary) {
    const offers = objects(itinerary.offers).map((offer) => String(offer.id));
    const total = isObject(itinerary.price) ? asMoney(itinerary.price.total) : undefined;
    return [itinerary.id, offers.join('+'), total ? `${total.amount}${total.currency}` : ''].join(
      '|'
    );
  }

  /**
   * @param {unknown} raw @param {string|undefined} currency
   * @returns {HoldOption|undefined}
   */
  function toHoldOption(raw, currency) {
    if (!isObject(raw)) return undefined;
    const id = str(raw.id);
    const holdUntil = str(raw.holdUntil);
    if (!id || !holdUntil || !parseStamp(holdUntil)) return undefined;
    const onExpiry = ON_EXPIRY.includes(raw.onExpiry) ? raw.onExpiry : 'drop';
    /** @type {Record<string, any>} */
    const out = {
      ...raw,
      id,
      label: str(raw.label) ?? id,
      fee: asMoney(raw.fee) ?? zeroOf(currency ?? 'XXX'),
      holdUntil,
      refundableFee: raw.refundableFee === true,
      onExpiry,
    };
    if (!isObject(raw.ticketingAgreement)) delete out.ticketingAgreement;
    return /** @type {HoldOption} */ (out);
  }

  /**
   * Load the hold options of a cart (`GET …/hold-options`), remembering them for `hold`.
   * @param {Itinerary} itinerary @param {RequestOpts} opts
   * @returns {Promise<HoldOption[]>}
   */
  async function fetchHoldOptions(itinerary, opts) {
    const res = await ctx.http.get(
      ctx.endpoints.get('booking.holdOptions', { id: itinerary.id }),
      requestOpts(opts)
    );
    alive();
    const data = res.data;
    const meta = isObject(res.meta) ? res.meta : {};
    const refused = meta.allowed === false || (isObject(data) && data.allowed === false);
    const currency = isObject(itinerary.price)
      ? asMoney(itinerary.price.total)?.currency
      : undefined;
    /** @type {HoldOption[]} */
    const options = [];
    if (!refused) {
      for (const raw of listOf(data, ['options', 'items'])) {
        const option = toHoldOption(raw, currency);
        if (option) options.push(option);
      }
    }
    holdCache = { key: holdKey(itinerary), options };
    return options;
  }

  // ── orders ──

  /** @param {string|undefined} id @returns {'on_hold'|'pending_payment'} how an un‑ticketed order reads */
  function pendingFor(id) {
    const state = slice();
    const mode = (id && modes.get(id)) || (id && state.lastId === id ? state.lastMode : null);
    return mode === 'create' ? 'pending_payment' : 'on_hold';
  }

  /** @param {unknown} v @returns {BookingStatus|undefined} */
  function statusOf(v) {
    const s = str(v)?.toLowerCase();
    return s && BOOKING_STATUSES.has(s) ? /** @type {BookingStatus} */ (s) : undefined;
  }

  /** Mark office stamps as local‑only exactly when one of them has no UTC offset. */
  function restamp(/** @type {Record<string, any>} */ booking) {
    const stamps = [booking.createdAt, booking.holdExpiresAt].filter((s) => str(s) !== undefined);
    if (stamps.some((s) => !isExact(s))) booking.localTimeOnly = true;
    else delete booking.localTimeOnly;
  }

  /**
   * Finish a converted order with what only the facade and this module know: the facade's own
   * figures (`meta.payment` / `meta.total` — an order priced in several currencies cannot be summed
   * by the adapter), `meta.createdAt`, `meta.holdExpiresAt`, `meta.voidUntil`,
   * `meta.availableActions`, `meta.failure`, `meta.protections`, `meta.metadata`; and `'processing'`
   * while tickets are awaited after payment, unless the facade states the status itself (C‑28,
   * C‑30).
   * @param {Record<string, any>} booking @param {Record<string, any>} meta
   * @returns {Booking}
   */
  function refine(booking, meta) {
    const raw = isObject(booking.raw) ? booking.raw : {};
    const stated = statusOf(meta.status) ?? statusOf(raw.status);
    if (!stated && awaiting.has(booking.id) && AWAITING_STATUSES.has(booking.status)) {
      booking.status = 'processing';
    }

    const payment = isObject(booking.payment) ? { ...booking.payment } : {};
    const said = isObject(meta.payment) ? meta.payment : {};
    const total = asMoney(said.total) ?? asMoney(meta.total);
    if (total) {
      const settled = isPositive(payment.paid);
      const zero = zeroOf(total.currency);
      payment.total = total;
      payment.paid = settled ? { ...total } : zero;
      payment.due = settled || DEAD_STATUSES.has(booking.status) ? zero : { ...total };
    }
    const paid = asMoney(said.paid);
    if (paid) payment.paid = paid;
    const due = asMoney(said.due);
    if (due) payment.due = due;
    if (str(said.dueBy)) payment.dueBy = str(said.dueBy);
    booking.payment = payment;

    let stamped = false;
    if (str(meta.createdAt) && parseStamp(meta.createdAt)) {
      booking.createdAt = str(meta.createdAt);
      if (isObject(booking.itinerary)) {
        booking.itinerary = { ...booking.itinerary, createdAt: booking.createdAt };
      }
      stamped = true;
    }
    const unticketed = !objects(booking.tickets).some((t) => (t.status ?? 'issued') === 'issued');
    const statedHold = str(meta.holdExpiresAt) && parseStamp(meta.holdExpiresAt);
    if (statedHold && unticketed) {
      booking.holdExpiresAt = str(meta.holdExpiresAt);
      stamped = true;
    }
    if (stamped) {
      restamp(booking);
      if (payment.dueBy !== undefined && booking.holdExpiresAt && !str(said.dueBy)) {
        payment.dueBy = booking.holdExpiresAt;
      }
    }

    if (str(meta.voidUntil)) booking.voidUntil = str(meta.voidUntil);
    if (Array.isArray(meta.availableActions)) {
      booking.availableActions = meta.availableActions.filter((a) => typeof a === 'string');
    }
    if (Array.isArray(meta.protections)) booking.protections = objects(meta.protections);
    if (isObject(meta.failure)) booking.failure = meta.failure;
    if (isObject(meta.metadata)) booking.metadata = { ...meta.metadata, ...booking.metadata };
    return /** @type {Booking} */ (booking);
  }

  /**
   * An order answer (create 201, GET, issuance 200, a by‑reference envelope) → `Booking`.
   * @param {unknown} res  the resolved response (its `meta` is the facade's)
   * @param {{ id?: string, pending?: 'on_hold'|'pending_payment', envelope?: unknown }} [hints]
   * @returns {Booking|undefined} `undefined` when the answer holds no order
   */
  function readOrder(res, hints = {}) {
    const meta = isObject(res) && isObject(res.meta) ? res.meta : {};
    /** @type {Record<string, any>} */
    const context = { now: ctx.now(), pending: hints.pending ?? pendingFor(hints.id) };
    const places = placesLookup();
    if (places) {
      context.places = places;
      context.tz = places;
    }
    const officeTz = str(meta.officeTz) ?? officeTzHint();
    if (officeTz) context.officeTz = officeTz;
    const booking = fromFlightOrder(/** @type {any} */ (hints.envelope ?? res), context);
    return booking && str(booking.id) ? refine(booking, meta) : undefined;
  }

  /**
   * `GET` an order.
   * @param {string} key endpoint key of the calling function @param {string} id @param {RequestOpts} opts
   * @returns {Promise<Booking>}
   * @throws {NotFoundError} when the answer holds no order
   */
  async function fetchBooking(key, id, opts) {
    const endpoint = ctx.endpoints.has(key) ? key : 'booking.get';
    const res = await ctx.http.get(ctx.endpoints.get(endpoint, { id }), requestOpts(opts, id));
    const booking = readOrder(res, { id });
    if (!booking) {
      throw new NotFoundError(`Booking ${id} was not found`, { details: { bookingId: id } });
    }
    return booking;
  }

  // ── failures ──

  /** @param {Booking|null|undefined} booking @returns {boolean} whether the customer has paid */
  function moneyTaken(booking) {
    if (!isObject(booking)) return false;
    if (isObject(booking.payment) && isPositive(booking.payment.paid)) return true;
    if (awaiting.has(booking.id)) return true;
    try {
      const intent =
        ctx.payments && typeof ctx.payments.intent === 'function' ? ctx.payments.intent() : null;
      return isObject(intent) && intent.bookingId === booking.id && intent.status === 'succeeded';
    } catch {
      return false;
    }
  }

  /**
   * @param {string} code @param {BookingFailure['suggestedAction']} action @param {boolean} [recoverable]
   * @returns {BookingFailure}
   */
  function failure(code, action, recoverable) {
    return {
      code,
      message: translate(`errors.booking.${action}.message`, FAILURE_MESSAGES[action]),
      recoverable: recoverable ?? (action === 'retry_payment' || action === 'wait'),
      suggestedAction: action,
    };
  }

  /**
   * What an error means for the booking flow, per the C‑5 code table.
   * @param {unknown} error @param {Booking|null|undefined} booking
   * @returns {BookingFailure|null} `null` for errors that are not booking failures
   */
  function failureFromError(error, booking) {
    const paid = moneyTaken(booking);
    if (error instanceof TimeoutError) {
      return failure(error.code, paid ? 'wait' : 'retry_payment');
    }
    const isApi = error instanceof ApiError;
    if (!isApi && !(error instanceof NetworkError)) return null;
    if (error instanceof AuthError) return null;
    const e = /** @type {Record<string, any>} */ (error);
    const explicit = isObject(e.problem) ? e.problem.suggestedAction : undefined;
    if (SUGGESTED_ACTIONS.includes(explicit)) {
      return failure(
        e.code,
        explicit,
        typeof e.recoverable === 'boolean' ? e.recoverable : undefined
      );
    }
    /** @type {BookingFailure['suggestedAction']|undefined} */
    let action =
      objects(e.issues)
        .map((entry) => actionFor(entry.code, paid))
        .find((found) => found !== undefined) ?? actionFor(e.code, paid);
    if (!action) {
      if (
        error instanceof OfferUnavailableError ||
        error instanceof OfferExpiredError ||
        error instanceof ItineraryExpiredError ||
        error instanceof SearchExpiredError
      ) {
        action = 'search_again';
      } else if (error instanceof PaymentError || error instanceof PriceChangedError) {
        action = 'retry_payment';
      } else if (error instanceof ConflictError) {
        action = paid ? 'wait' : 'retry_payment';
      } else if (error instanceof BookingError) {
        action = e.stage === 'ticketing' || paid ? 'contact_support' : 'retry_payment';
      } else if (e.retryable === true) {
        action = paid ? 'wait' : 'retry_payment';
      } else {
        action = paid ? 'contact_support' : 'retry_payment';
      }
    }
    // a booking that failed after the money was taken is never the customer's to retry
    if (paid && action === 'retry_payment' && error instanceof BookingError) {
      action = 'contact_support';
    }
    return failure(e.code, action);
  }

  /** @type {BookingApi['failureInfo']} */
  function failureInfo(booking) {
    const state = slice();
    const explicit = booking !== undefined && booking !== null;
    const target = explicit ? booking : state.current;
    if (target !== null && !isObject(target)) {
      throw invalid('booking must be a Booking', [
        issue('booking', 'type', 'booking must be a Booking object'),
      ]);
    }
    const said = isObject(target) && isObject(target.failure) ? target.failure : undefined;
    if (said) {
      const code = str(said.code) ?? 'BOOKING_FAILED';
      const paid = moneyTaken(target);
      const action = SUGGESTED_ACTIONS.includes(said.suggestedAction)
        ? said.suggestedAction
        : (actionFor(code, paid) ?? (paid ? 'contact_support' : 'retry_payment'));
      const base = failure(
        code,
        action,
        typeof said.recoverable === 'boolean' ? said.recoverable : undefined
      );
      return { ...base, message: str(said.message) ?? base.message };
    }
    // the last error belongs to the current flow, not to a booking handed in from elsewhere
    const mine = !explicit || (isObject(state.current) && state.current.id === target.id);
    if (mine && state.error) {
      const fromError = failureFromError(state.error, target);
      if (fromError) return fromError;
    }
    if (!isObject(target)) return null;
    const paid = moneyTaken(target);
    if (target.status === 'failed') {
      return failure('BOOKING_FAILED', paid ? 'contact_support' : 'search_again');
    }
    if (target.status === 'expired') {
      return failure('BOOKING_EXPIRED', paid ? 'contact_support' : 'search_again');
    }
    if (
      target.status === 'pending_payment' &&
      isObject(ctx.payments) &&
      ctx.payments.isNull === true
    ) {
      // no payments package installed: the flow stops here (docs/api/07-booking.md §2)
      return failure('UNSUPPORTED', 'retry_payment');
    }
    return null;
  }

  // ── state ──

  /** Cancel the hold timers. */
  function disarmHold() {
    for (const timer of holdWatch.timers.splice(0)) timer.cancel();
    holdWatch.key = null;
  }

  /**
   * Keep the hold timers in step with a booking: `booking:holdExpiring` 24 h and 1 h before the
   * deadline of an `on_hold` booking, `booking:holdExpired` at the deadline. A deadline without a UTC
   * offset (office time, zone unknown) is read as UTC. Thresholds already behind are skipped.
   * @param {unknown} booking
   */
  function syncHold(booking) {
    const held = isObject(booking) && booking.status === 'on_hold' ? booking : null;
    const deadline = held ? parseStamp(held.holdExpiresAt) : undefined;
    const key = held && deadline ? `${held.id}|${deadline.ms}` : null;
    if (key === holdWatch.key) return;
    disarmHold();
    if (!held || !deadline || destroyed) return;
    const now = ctx.now();
    if (deadline.ms <= now) return;
    const bookingId = held.id;
    const holdExpiresAt = held.holdExpiresAt;
    /** The booking as the store has it now, when it is still the one on hold. */
    const live = () => {
      const current = slice().current;
      return !destroyed && isObject(current) && current.id === bookingId ? current : null;
    };
    holdWatch.key = key;
    for (const lead of HOLD_WARNINGS_MS) {
      const at = deadline.ms - lead;
      if (at <= now) continue;
      holdWatch.timers.push(
        later(() => {
          const current = live();
          if (!current) return;
          emit('booking:holdExpiring', {
            bookingId,
            booking: current,
            holdExpiresAt,
            remainingMs: Math.max(0, deadline.ms - ctx.now()),
          });
        }, at - now)
      );
    }
    holdWatch.timers.push(
      later(() => {
        holdWatch.key = null;
        holdWatch.timers.length = 0;
        const current = live();
        if (current) emit('booking:holdExpired', { bookingId, booking: current, holdExpiresAt });
      }, deadline.ms - now)
    );
  }

  /**
   * Publish a status change of the current booking: `booking:statusChanged`, then
   * `booking:confirmed` when the order becomes good, `booking:ticketed` when it is fully ticketed,
   * `booking:failed` when it failed.
   * @param {Booking} booking @param {BookingStatus} previous
   */
  function announce(booking, previous) {
    const base = { bookingId: booking.id, booking };
    emit('booking:statusChanged', { ...base, status: booking.status, previous });
    if (SUCCESS_STATUSES.has(booking.status) && !SUCCESS_STATUSES.has(previous)) {
      emit('booking:confirmed', base);
    }
    if (booking.status === 'ticketed') emit('booking:ticketed', base);
    if (booking.status === 'failed') {
      emit('booking:failed', { ...base, failure: failureInfo(booking) });
    }
  }

  /**
   * Make `booking` the current booking. Effects: state `booking` · hold timers · the status events
   * when the status of the booking already in the store changed. `assumed` is the status a booking
   * the store does not hold yet is taken to have had (a wait started for a booking that was never
   * loaded here: tickets were awaited), so that its outcome is still announced.
   * @param {Booking} booking @param {string} action @param {Partial<BookingState>} [fields]
   * @param {BookingStatus|null} [assumed]
   * @returns {Booking}
   */
  function commit(booking, action, fields = {}, assumed = null) {
    const before = slice();
    const previous =
      isObject(before.current) && before.current.id === booking.id
        ? before.current.status
        : assumed;
    /** @type {Partial<BookingState>} */
    const next = { current: booking, status: booking.status, ...fields };
    if (before.lastId === booking.id && next.lastReference === undefined) {
      next.lastReference = booking.reference;
    }
    if (SUCCESS_STATUSES.has(booking.status) || DEAD_STATUSES.has(booking.status)) {
      awaiting.delete(booking.id);
    }
    patch(next, action);
    syncHold(booking);
    if (previous && previous !== booking.status) announce(booking, previous);
    return booking;
  }

  /** @param {unknown} error @returns {unknown} the same error, recorded on the slice unless it is an abort */
  function record(error) {
    if (!destroyed && !(error instanceof AbortError) && error instanceof Error) {
      patch({ error: /** @type {any} */ (error) }, 'booking/error');
    }
    return error;
  }

  /** Forget the previous failure before a new attempt. */
  function begin() {
    if (slice().error !== null) patch({ error: null }, 'booking/begin');
  }

  /** Reset the slice and remove its persisted copy. */
  function forget() {
    ctx.store.reset(SLICE);
    try {
      if (ctx.store.persist && typeof ctx.store.persist.clear === 'function') {
        ctx.store.persist.clear(SLICE);
      }
    } catch (e) {
      log('debug', 'booking: could not clear the persisted slice', { error: e });
    }
  }

  /** `itinerary.status = 'booked'` for the cart that was just booked. */
  function markCartBooked(/** @type {string} */ itineraryId) {
    try {
      if (!ctx.store.hasSlice('itinerary')) return;
      const state = ctx.store.get('itinerary');
      if (!isObject(state) || !isObject(state.current) || state.current.id !== itineraryId) return;
      if (state.status === 'booked' && state.current.status === 'booked') return;
      ctx.store.set(
        'itinerary',
        (s) =>
          isObject(s) && isObject(s.current) && s.current.id === itineraryId
            ? { ...s, status: 'booked', current: { ...s.current, status: 'booked' } }
            : s,
        { action: 'booking/created' }
      );
    } catch (e) {
      log('debug', 'booking: could not mark the itinerary as booked', { error: e });
    }
  }

  /** `trips.byId[id]` for a booking found by reference, when the trips module is there. */
  function rememberTrip(/** @type {Booking} */ booking) {
    try {
      if (!ctx.store.hasSlice('trips')) return;
      const trip = toTrip(booking, ctx.now());
      if (!trip) return;
      ctx.store.set(
        'trips',
        (s) => {
          const base = isObject(s) ? s : {};
          return {
            ...base,
            byId: { ...(isObject(base.byId) ? base.byId : {}), [booking.id]: trip },
          };
        },
        { action: 'booking/retrieve' }
      );
    } catch (e) {
      log('debug', 'booking: could not index the trip', { error: e });
    }
  }

  /** `session.scopedTokens[bookingId]`: the token a retrieval was granted for servicing that booking. */
  function keepScopedToken(/** @type {string} */ bookingId, /** @type {string} */ token) {
    if (!ctx.store.hasSlice('session')) return;
    ctx.store.set(
      'session',
      (s) => {
        const base = isObject(s) ? s : {};
        const tokens = isObject(base.scopedTokens) ? base.scopedTokens : {};
        return { ...base, scopedTokens: { ...tokens, [bookingId]: token } };
      },
      { action: 'booking/retrieve' }
    );
  }

  // ── create / hold ──

  /**
   * What makes two booking attempts the same attempt: the cart and who travels (and, for a hold,
   * the option chosen). Only its hash ever leaves this function.
   * @param {Itinerary} itinerary @param {string} [holdOptionId]
   */
  function fingerprint(itinerary, holdOptionId) {
    const travelers = objects(itinerary.travelers).map((t) => ({
      slotId: t.slotId ?? null,
      type: t.type ?? null,
      firstName: t.firstName ?? null,
      middleName: t.middleName ?? null,
      lastName: t.lastName ?? null,
      dob: t.dob ?? null,
      gender: t.gender ?? null,
      documents: objects(t.documents).map((d) => ({
        type: d.type ?? null,
        number: d.number ?? null,
      })),
    }));
    return { itineraryId: itinerary.id, travelers, holdOptionId: holdOptionId ?? null };
  }

  /** The ancillary catalogue the cart was filled from, when the ancillaries slice still describes it. */
  function catalogFor(/** @type {string} */ itineraryId) {
    const state = ctx.store.get('ancillaries');
    if (!isObject(state) || !isObject(state.catalog)) return undefined;
    if (isObject(state.context) && state.context.id !== itineraryId) return undefined;
    return state.catalog;
  }

  /**
   * The shared pipeline of `create` and `hold`: check the arguments, gate on the cart
   * (`itinerary.validate`), pick the hold option, re‑price (`itinerary.reprice`; an unaccepted
   * change stops here with `PriceChangedError`), then `POST` the order once — never retried, always
   * with an `Idempotency-Key`.
   * @param {'create'|'hold'} mode @param {unknown} itineraryId @param {unknown} options @param {unknown} opts
   * @returns {Promise<Booking>}
   */
  async function place(mode, itineraryId, options, opts) {
    alive();
    const o = optionsOf(options, 'options');
    const request = given(opts);
    /** @type {ValidationIssue[]} */
    const issues = [];
    const wanted =
      itineraryId === undefined || itineraryId === null
        ? undefined
        : requireId(itineraryId, 'itineraryId');
    const consents = readConsents(o.consents, issues);
    const metadata = o.metadata === undefined || o.metadata === null ? undefined : o.metadata;
    if (metadata !== undefined && !isPlainObject(metadata)) {
      issues.push(issue('metadata', 'type', 'metadata must be a plain object'));
    }
    const explicitKey =
      o.idempotencyKey ??
      (typeof request.idempotencyKey === 'string' ? request.idempotencyKey : undefined);
    if (explicitKey !== undefined && (!str(explicitKey) || CONTROL_RE.test(String(explicitKey)))) {
      issues.push(
        issue('idempotencyKey', 'type', 'idempotencyKey must be a non-empty header-safe string')
      );
    }
    const holdOptionId = mode === 'hold' ? str(o.holdOptionId) : undefined;
    if (mode === 'hold' && !holdOptionId) {
      issues.push(issue('holdOptionId', 'required', 'holdOptionId is required to hold a booking'));
    }
    if (issues.length > 0 || !consents) throw invalid('The booking request is invalid', issues);

    const cart = cartModule();
    let itinerary = await resolveCart(cart, wanted, request);
    assertBookable(itinerary);
    if (typeof cart.validate === 'function') {
      const verdict = await cart.validate({ consents });
      // the consents are this module's to check; everything else the cart reports blocks the booking
      const blocking = objects(isObject(verdict) ? verdict.issues : undefined).filter(
        (entry) => !String(entry.path ?? '').startsWith('consents')
      );
      if (blocking.some((entry) => entry.path === 'itinerary' && entry.code === 'expired')) {
        throw new ItineraryExpiredError('The itinerary has expired', {
          itineraryId: itinerary.id,
        });
      }
      const moved = blocking.find((entry) => entry.code === 'price_change_pending');
      if (moved) throw priceChanged(itinerary, isObject(moved.params) ? moved.params : {});
      if (blocking.length > 0) {
        throw invalid(
          'The itinerary is not ready to be booked',
          /** @type {ValidationIssue[]} */ (blocking)
        );
      }
    }

    /** @type {HoldOption|undefined} */
    let option;
    if (mode === 'hold') {
      if (!holdAllowed(cart, itinerary)) throw holdNotAllowed();
      const cached = holdCache && holdCache.key === holdKey(itinerary) ? holdCache.options : null;
      const offered = cached ?? (await fetchHoldOptions(itinerary, request));
      if (offered.length === 0) throw holdNotAllowed();
      option = offered.find((entry) => entry.id === holdOptionId);
      if (!option) {
        throw invalid(`Hold option ${holdOptionId} is not offered for this itinerary`, [
          issue('holdOptionId', 'unknown', 'The hold option is not offered for this itinerary'),
        ]);
      }
      const until = parseStamp(option.holdUntil);
      if (until && until.exact && until.ms <= ctx.now()) {
        throw invalid(`Hold option ${holdOptionId} is no longer available`, [
          issue('holdOptionId', 'expired', 'The hold option is no longer available'),
        ]);
      }
    }

    if (typeof cart.reprice === 'function') {
      const repriced = await cart.reprice({}, forward(request));
      alive();
      const next =
        (isObject(repriced) && isObject(repriced.itinerary) ? repriced.itinerary : undefined) ??
        currentCart(cart);
      if (isObject(next) && next.id === itinerary.id) itinerary = /** @type {Itinerary} */ (next);
      if (isObject(repriced) && repriced.changed === true) {
        const change = isObject(itinerary.priceChange) ? itinerary.priceChange : {};
        throw priceChanged(itinerary, {
          from: repriced.from ?? change.from,
          to: repriced.to ?? change.to,
        });
      }
      assertBookable(itinerary);
    }

    const now = ctx.now();
    // host data set on the cart (`itinerary.setMetadata`) travels with the booking; what is passed
    // here wins
    const carried = /** @type {Record<string, any>} */ (itinerary).metadata;
    const hostData = { ...(isPlainObject(carried) ? carried : {}), ...(metadata ?? {}) };
    const withData = Object.keys(hostData).length > 0;
    /** @type {Record<string, any>} */
    const orderOptions = { now };
    if (withData) orderOptions.metadata = hostData;
    const catalog = catalogFor(itinerary.id);
    if (catalog) orderOptions.catalog = catalog;
    if (option) orderOptions.ticketingAgreement = toHoldAgreement(option, now) ?? option;
    /** @type {Record<string, any>} */
    const body = toFlightOrderRequest(itinerary, orderOptions);
    const key =
      str(explicitKey) ??
      deriveKey(mode === 'hold' ? 'booking-hold' : 'booking', fingerprint(itinerary, holdOptionId));
    /** @type {Record<string, any>} */
    const meta = {
      itineraryId: itinerary.id,
      consents: { ...consents, acceptedAt: iso(now) },
      idempotencyKey: key,
    };
    if (withData) meta.metadata = hostData;
    if (mode === 'hold') {
      meta.mode = 'hold';
      meta.holdOptionId = holdOptionId;
    }
    body.meta = meta;

    begin();
    let res;
    try {
      res = await ctx.http.post(
        ctx.endpoints.get(mode === 'hold' ? 'booking.hold' : 'booking.create'),
        body,
        // never retried: replaying a create is a second PNR (C‑31)
        requestOpts(request, undefined, {
          retries: 0,
          idempotencyKey: key,
          query: { issue: false },
        })
      );
    } catch (e) {
      if (e instanceof PriceChangedError && !e.itineraryId) e.itineraryId = itinerary.id;
      throw record(e);
    }
    alive();
    const booking = readOrder(res, { pending: mode === 'hold' ? 'on_hold' : 'pending_payment' });
    if (!booking) {
      throw record(
        new BookingError('The backend answered without an order', {
          stage: mode === 'hold' ? 'hold' : 'create',
          details: { itineraryId: itinerary.id },
        })
      );
    }
    if (withData) booking.metadata = { ...hostData, ...booking.metadata };
    modes.set(booking.id, mode);
    markCartBooked(itinerary.id);
    commit(booking, `booking/${mode}`, {
      error: null,
      lastReference: booking.reference,
      lastId: booking.id,
      lastMode: mode,
    });
    emit('booking:created', { bookingId: booking.id, booking, itineraryId: itinerary.id, mode });
    if (mode === 'hold') {
      emit('booking:held', {
        bookingId: booking.id,
        booking,
        itineraryId: itinerary.id,
        holdOption: option,
        holdExpiresAt: booking.holdExpiresAt,
      });
    }
    return booking;
  }

  /**
   * Book the current itinerary (or `itineraryId`, loaded as the current one): run
   * `itinerary.validate()` and `itinerary.reprice()`, then create the order, which then owes its
   * price (`pending_payment`). Idempotent: the key defaults to a hash of the itinerary id and its
   * travelers. `metadata` is merged over the host data of the cart (`itinerary.setMetadata`) and
   * travels as `META <KEY> <value>` remarks. A price that moved (at re‑pricing, or at the backend:
   * 37200) rejects with `PriceChangedError` and nothing is created.
   * Effects: net `POST /v1/shopping/flight-offers/pricing` (through `itinerary.reprice`),
   * `POST /v1/booking/flight-orders?issue=false` (`Idempotency-Key`, never retried) · state
   * `booking.current`, `itinerary.status = 'booked'` · storage `booking.lastReference` · emit
   * `booking:created` (telemetry `begin_checkout`).
   * @type {BookingApi['create']}
   * @throws {ValidationError|PriceChangedError|ItineraryExpiredError|OfferUnavailableError|BookingError|UnsupportedError}
   */
  function create(itineraryId, options, opts) {
    return place('create', itineraryId, options, opts);
  }

  /**
   * Book‑now‑pay‑later options of an itinerary. The backend decides per flight whether a hold is
   * free or paid, how long it lasts and what happens when it lapses; `[]` when holding is not
   * allowed (`Offer.hold.allowed === false`, ticketing required at booking, a refusing
   * `itinerary.holdPolicy()`, or a backend that offers none).
   * Effects: net `GET /v1/itineraries/{id}/hold-options` (skipped when holding is not allowed).
   * @type {BookingApi['holdOptions']}
   * @throws {ValidationError} without an itinerary
   */
  async function holdOptions(itineraryId, opts) {
    alive();
    const request = given(opts);
    const wanted =
      itineraryId === undefined || itineraryId === null
        ? undefined
        : requireId(itineraryId, 'itineraryId');
    const cart = cartModule();
    const itinerary = await resolveCart(cart, wanted, request);
    if (!holdAllowed(cart, itinerary)) return [];
    return fetchHoldOptions(itinerary, request);
  }

  /**
   * Create an `on_hold` booking with the chosen hold option (`toHoldAgreement`: `drop` →
   * `DELAY_TO_CANCEL`, anything else → `DELAY_TO_QUEUE`, whole days). A hold fee, if any, is paid
   * through `payments.*`. While the booking is on hold a timer emits `booking:holdExpiring` 24 h and
   * 1 h before `holdExpiresAt` and `booking:holdExpired` at it; the backend then applies the
   * option's `onExpiry`.
   * Effects: net as `create` (body `meta.mode: 'hold'`), `GET …/hold-options` when the options were
   * not loaded yet · state `booking.current`, `itinerary.status` · storage · timer · emit
   * `booking:created`, `booking:held`.
   * @type {BookingApi['hold']}
   * @throws {BookingError} `HOLD_NOT_ALLOWED` when the fare cannot be held, plus those of `create`
   */
  function hold(itineraryId, options, opts) {
    return place('hold', itineraryId, options, opts);
  }

  // ── reads ──

  /**
   * Load a booking and make it the current one. The current booking is answered from the store
   * unless `fresh` is set.
   * Effects: net `GET /v1/booking/flight-orders/{id}` (fresh or miss) · state `booking.current` ·
   * emit the status events when the status of the current booking changed.
   * @type {BookingApi['get']}
   * @throws {ValidationError|NotFoundError}
   */
  async function get(bookingId, options, opts) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const o = optionsOf(options, 'options');
    const current = slice().current;
    if (o.fresh !== true && isObject(current) && current.id === id) return current;
    const booking = await fetchBooking('booking.get', id, given(opts));
    alive();
    return commit(booking, 'booking/get');
  }

  /** The current booking. Effects: none. @type {BookingApi['current']} */
  function current() {
    return slice().current;
  }

  /** Status of the current booking. Effects: none. @type {BookingApi['status']} */
  function status() {
    return slice().status;
  }

  /**
   * Reload the last booking created or held here (page reload, return from a payment redirect);
   * `null` when there is none or it is gone.
   * Effects: net `GET /v1/booking/flight-orders/{id}` · state `booking.current` (the persisted
   * reference is dropped when the booking no longer exists).
   * @type {BookingApi['resume']}
   */
  async function resume(opts) {
    alive();
    const id = str(slice().lastId);
    if (!id) return null;
    let booking;
    try {
      booking = await fetchBooking('booking.resume', id, given(opts));
    } catch (e) {
      if (e instanceof NotFoundError && !destroyed) {
        if (slice().lastId === id) forget();
        return null;
      }
      throw e;
    }
    alive();
    return commit(booking, 'booking/resume');
  }

  // ── ticketing ──

  /**
   * `POST …/issuance`, repeated after a pause when the PNR is locked (409 `2552`, re‑read first).
   * @param {string} id @param {RequestOpts} opts
   * @returns {Promise<Booking>}
   */
  async function issue_(id, opts) {
    const key = typeof opts.idempotencyKey === 'string' ? str(opts.idempotencyKey) : undefined;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await ctx.http.post(
          ctx.endpoints.get('booking.finalize', { id }),
          // no body: the form of payment is the facade's to translate (C‑29); it is optional for GDS content
          toIssuanceRequest(),
          requestOpts(opts, id, {
            retries: 0,
            idempotencyKey: key ?? deriveKey('booking-finalize', { id }),
          })
        );
        alive();
        return readOrder(res, { id }) ?? (await fetchBooking('booking.get', id, opts));
      } catch (e) {
        const locked = e instanceof ConflictError && e.retryable === true;
        if (!locked || attempt >= CONFLICT_RETRIES || destroyed) throw e;
        const fresh = await fetchBooking('booking.get', id, opts);
        alive();
        if (fresh.status === 'ticketed') return fresh;
        await pause(CONFLICT_BACKOFF_MS * 2 ** attempt, opts.signal);
      }
    }
  }

  /**
   * Whether `waitForTicketing` should listen to the booking stream before polling.
   * @returns {boolean}
   */
  function streamEnabled() {
    try {
      return (
        typeof ctx.http.stream === 'function' &&
        ctx.endpoints.has('booking.stream') &&
        isObject(ctx.features) &&
        typeof ctx.features.isEnabled === 'function' &&
        ctx.features.isEnabled(STREAM_FLAG, false) === true
      );
    } catch {
      return false;
    }
  }

  /** @param {Booking} booking @returns {BookingError} the rejection of a booking that will not be ticketed */
  function ticketingFailed(booking) {
    const info = failureInfo(booking) ?? failure('BOOKING_FAILED', 'contact_support');
    return new BookingError(`Booking ${booking.id} is ${booking.status}`, {
      stage: 'ticketing',
      recoverable: info.recoverable,
      suggestedAction: info.suggestedAction,
      details: { bookingId: booking.id, status: booking.status, failure: info },
    });
  }

  /**
   * Follow a booking until it is ticketed, confirmed or dead. `seed` is a reading taken just now
   * (the issuance answer), which saves the first request.
   * @param {string} id @param {{ timeoutMs: number, intervalMs: number }} timing
   * @param {RequestOpts} opts @param {Booking} [seed]
   * @returns {Promise<Booking>}
   */
  function awaitTicketing(id, timing, opts, seed) {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      const signal = combineSignals(opts.signal, controller.signal);
      const request = { ...opts, signal };
      /** @type {{ cancel: () => void }|null} */
      let wait = null;
      /** @type {{ close: () => void }|null} */
      let stream = null;
      let settled = false;

      /** @param {() => void} outcome */
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (wait) wait.cancel();
        deadline.cancel();
        if (stream) stream.close();
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        waiters.delete(waiter);
        controller.abort();
        if (!destroyed) patch({ polling: waiters.size > 0 }, 'booking/polling');
        outcome();
      };
      /** @param {unknown} error */
      const fail = (error) => finish(() => reject(record(error)));
      const onAbort = () => finish(() => reject(aborted('aborted')));
      const waiter = {
        id,
        /** @param {string} reason */
        cancel: (reason) => finish(() => reject(aborted(reason))),
      };

      /** @param {Booking} booking @returns {boolean} whether the wait is over */
      const conclude = (booking) => {
        if (SUCCESS_STATUSES.has(booking.status)) {
          finish(() => resolve(booking));
          return true;
        }
        if (DEAD_STATUSES.has(booking.status)) {
          fail(ticketingFailed(booking));
          return true;
        }
        return false;
      };

      const schedule = () => {
        wait = later(() => {
          wait = null;
          void poll();
        }, timing.intervalMs);
      };

      const poll = async () => {
        if (settled) return;
        let booking;
        try {
          booking = await fetchBooking('booking.waitForTicketing', id, request);
        } catch (e) {
          if (settled) return;
          // a blip must not end a wait that has minutes left: only a definite answer does
          if (isRetryable(e) && !(e instanceof AbortError)) schedule();
          else fail(e);
          return;
        }
        if (settled) return;
        if (!conclude(commit(booking, 'booking/poll', {}, 'processing'))) schedule();
      };

      const listen = () => {
        /** @type {any} */
        let source;
        try {
          source = ctx.http.stream(ctx.endpoints.get('booking.stream', { id }), {
            ...requestOpts(request, id),
            reconnect: false,
          });
        } catch (e) {
          log('debug', 'booking: stream unavailable, polling instead', { error: e });
          void poll();
          return;
        }
        stream = source;
        (async () => {
          try {
            for (;;) {
              const step = await source.next();
              if (settled) return;
              if (step.done) break;
              const type = String(step.value.type ?? '').toLowerCase();
              if (type === 'error' || type === 'end') break;
              const data = step.value.data;
              const carried = isObject(data) ? readOrder(data, { id }) : undefined;
              // an event without the order is a nudge: read the order now
              const booking =
                carried && carried.id === id
                  ? carried
                  : await fetchBooking('booking.waitForTicketing', id, request);
              if (settled) return;
              if (conclude(commit(booking, 'booking/stream', {}, 'processing'))) return;
            }
          } catch (e) {
            if (settled) return;
            log('debug', 'booking: stream failed, polling instead', { error: e });
          }
          source.close();
          stream = null;
          void poll();
        })();
      };

      const deadline = later(() => {
        const state = slice();
        const last =
          isObject(state.current) && state.current.id === id ? state.current.status : undefined;
        fail(
          new TimeoutError('Ticketing is taking longer than expected', {
            timeoutMs: timing.timeoutMs,
            details: { bookingId: id, status: last },
          })
        );
      }, timing.timeoutMs);

      waiters.add(waiter);
      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      patch({ polling: true }, 'booking/polling');
      if (seed && conclude(seed)) return;
      if (streamEnabled()) listen();
      else if (seed) schedule();
      else void poll();
    });
  }

  /**
   * Poll a booking until it is `ticketed`, `confirmed` or `partially_ticketed` (resolves) or
   * `failed` / `cancelled` / `refunded` / `expired` (rejects). With the `bookingStream` flag on, the
   * booking stream is listened to first and polling takes over when it ends. Calling it says the
   * customer has paid: until tickets (or a status stated by the backend) arrive, an order that still
   * reads `pending_payment`, `on_hold` or `confirmed` is shown as `processing`. Requests that fail
   * transiently are polled again.
   * Effects: net `GET /v1/booking/flight-orders/{id}` ×n | `GET /v1/bookings/{id}/stream` · state
   * `booking.current`, `booking.polling`, `booking.error` · timer · emit `booking:statusChanged`,
   * `booking:confirmed`, `booking:ticketed` | `booking:failed` (telemetry `purchase`).
   * @type {BookingApi['waitForTicketing']}
   * @throws {BookingError} `stage: 'ticketing'` with a `suggestedAction`
   * @throws {TimeoutError} after `timeoutMs` (default 120 s); the status stays `processing`
   */
  async function waitForTicketing(bookingId, options, opts) {
    alive();
    const id = bookingIdOf(bookingId);
    const o = optionsOf(options, 'options');
    /** @type {ValidationIssue[]} */
    const issues = [];
    for (const name of ['timeoutMs', 'intervalMs']) {
      const value = o[name];
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
      ) {
        issues.push(issue(name, 'type', `${name} must be a positive number of milliseconds`));
      }
    }
    if (issues.length > 0) throw invalid('The wait options are invalid', issues);
    const timing = {
      timeoutMs: o.timeoutMs ?? DEFAULT_WAIT_MS,
      intervalMs: Math.max(MIN_INTERVAL_MS, o.intervalMs ?? DEFAULT_INTERVAL_MS),
    };
    awaiting.add(id);
    begin();
    return awaitTicketing(id, timing, given(opts));
  }

  /**
   * Tell the backend the payment is complete and have the order issued, then wait for the tickets.
   * Resolves at once when the booking is already ticketed (nothing is sent) or when the issuance
   * answer carries every ticket (C‑30); otherwise it continues as `waitForTicketing`. Never retried,
   * except after a 409 `2552` (PNR locked): the order is read again and issuance is repeated after a
   * pause, at most twice.
   * Effects: net `POST /v1/booking/flight-orders/{id}/issuance` (`Idempotency-Key`), then as
   * `waitForTicketing` · state `booking` · emit `booking:statusChanged` (+ those of
   * `waitForTicketing`), `booking:failed` when ticketing is refused.
   * @type {BookingApi['finalize']}
   * @throws {BookingError} `stage: 'ticketing'` (400 `9112`)
   * @throws {ConflictError|TimeoutError}
   */
  async function finalize(bookingId, opts) {
    alive();
    const id = bookingIdOf(bookingId);
    const request = given(opts);
    const known = slice().current;
    if (isObject(known) && known.id === id && known.status === 'ticketed') return known;
    awaiting.add(id);
    begin();
    let booking;
    try {
      booking = await issue_(id, request);
    } catch (e) {
      record(e);
      if (e instanceof BookingError && !destroyed) {
        const current = slice().current;
        const mine = isObject(current) && current.id === id ? current : undefined;
        emit('booking:failed', {
          bookingId: id,
          booking: mine,
          error: e,
          failure: failureFromError(e, mine),
        });
      }
      throw e;
    }
    alive();
    commit(booking, 'booking/finalize', {}, 'processing');
    if (booking.status === 'ticketed') return booking;
    return awaitTicketing(
      id,
      { timeoutMs: DEFAULT_WAIT_MS, intervalMs: DEFAULT_INTERVAL_MS },
      request,
      booking
    );
  }

  /** Stop the waits on one booking (or on all of them). */
  function cancelWaiters(/** @type {string} */ reason, /** @type {string} */ id) {
    for (const waiter of Array.from(waiters)) {
      if (id === undefined || waiter.id === id) waiter.cancel(reason);
    }
  }

  /**
   * Cancel a booking that was not paid (`pending_payment` / `on_hold`), releasing the inventory. An
   * order the backend no longer knows (404) counts as abandoned.
   * Effects: net `DELETE /v1/booking/flight-orders/{id}` · state `booking` reset · storage remove ·
   * timer clear · emit `booking:abandoned`.
   * @type {BookingApi['abandon']}
   * @throws {ValidationError} without a booking, or for a booking that is already paid or ticketed
   */
  async function abandon(bookingId, opts) {
    alive();
    const id = bookingIdOf(bookingId);
    const before = slice();
    const known = isObject(before.current) && before.current.id === id ? before.current : null;
    if (known && !ABANDONABLE_STATUSES.has(known.status)) {
      throw invalid(`A ${known.status} booking cannot be abandoned`, [
        issue('bookingId', 'not_abandonable', 'Only an unpaid booking can be abandoned', {
          status: known.status,
        }),
      ]);
    }
    try {
      await ctx.http.delete(
        ctx.endpoints.get('booking.abandon', { id }),
        requestOpts(given(opts), id)
      );
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
    alive();
    cancelWaiters('abandoned', id);
    awaiting.delete(id);
    modes.delete(id);
    const state = slice();
    if ((isObject(state.current) && state.current.id === id) || state.lastId === id) {
      disarmHold();
      forget();
    }
    emit('booking:abandoned', { bookingId: id, booking: known });
  }

  /**
   * Find a booking by PNR (or OTA reference) and surname, without an account. The backend checks
   * the surname (and the e‑mail when given) and grants a token scoped to that booking, kept on
   * `session.scopedTokens[bookingId]` and sent as `X-Booking-Token` with this module's later requests
   * for it.
   * Effects: net `GET /v1/booking/flight-orders/by-reference?reference=&originSystemCode=GDS&lastName=`
   * · state `booking.current`, `trips.byId`, `session.scopedTokens[bookingId]`.
   * @type {BookingApi['retrieve']}
   * @throws {ValidationError}
   * @throws {NotFoundError} for an unknown reference or a surname that does not match
   */
  async function retrieve(params, opts) {
    alive();
    const p = optionsOf(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const reference = str(p.reference);
    if (!reference)
      issues.push(issue('reference', 'required', 'The booking reference is required'));
    else if (!SEGMENT_RE.test(reference) || reference.length > 64) {
      issues.push(issue('reference', 'format', 'The booking reference is not valid'));
    }
    const lastName = str(p.lastName);
    if (!lastName) issues.push(issue('lastName', 'required', 'The last name is required'));
    const email = p.email === undefined || p.email === null ? undefined : str(p.email);
    if (p.email !== undefined && p.email !== null && (!email || !isEmail(email))) {
      issues.push(issue('email', 'format', 'The e-mail address is not valid'));
    }
    if (issues.length > 0 || !reference || !lastName) {
      throw invalid('The booking lookup is invalid', issues);
    }

    /** @type {Record<string, unknown>} */
    const query = { reference: reference.toUpperCase(), originSystemCode: ORIGIN_SYSTEM, lastName };
    if (email) query.email = email;
    begin();
    let res;
    try {
      res = await ctx.http.get(
        ctx.endpoints.get('booking.retrieve'),
        requestOpts(given(opts), undefined, { query, cache: false, dedupe: false })
      );
    } catch (e) {
      throw record(e);
    }
    alive();
    const meta = isObject(res.meta) ? res.meta : {};
    const found = listOf(res.data, ['orders']).filter(isObject);
    const lone = isObject(res.data) ? res.data : found.length === 1 ? found[0] : undefined;
    // an OTA reference is on no provider record: the facade resolved it and answers that one order
    const facadeResolved =
      lone &&
      [meta.reference, lone.reference].some((r) => str(r)?.toUpperCase() === query.reference)
        ? lone
        : undefined;
    const order =
      selectOrderByReference(/** @type {any} */ (res.data), reference) ?? facadeResolved;
    const envelope = isObject(res.raw) ? { ...res.raw, data: order } : { data: order };
    const booking = order ? readOrder(res, { id: str(order.id), envelope }) : undefined;
    if (!booking) {
      throw record(
        new NotFoundError('No booking matches this reference and last name', {
          details: { reference: query.reference },
        })
      );
    }
    const token = str(meta.accessToken) ?? str(meta.scopedToken) ?? str(meta.token);
    if (token) keepScopedToken(booking.id, token);
    rememberTrip(booking);
    return commit(booking, 'booking/retrieve', { error: null });
  }

  // ── documents, resend, timeline ──

  /**
   * Documents of a booking: e‑tickets, invoice, receipt, … with whether each is ready.
   * Effects: net `GET /v1/bookings/{id}/documents`.
   * @type {BookingApi['documents']}
   */
  async function documents(bookingId, opts) {
    alive();
    const id = bookingIdOf(bookingId);
    const res = await ctx.http.get(
      ctx.endpoints.get('booking.documents', { id }),
      requestOpts(given(opts), id)
    );
    /** @type {Document[]} */
    const out = [];
    for (const raw of listOf(res.data, ['documents', 'items'])) {
      const entry = toDocument(raw);
      if (entry) out.push(entry);
    }
    return out;
  }

  /**
   * Download one document of a booking.
   * Effects: net `GET /v1/bookings/{id}/documents/{type}`.
   * @type {BookingApi['download']}
   * @throws {ValidationError} for a missing booking or document type
   */
  async function download(bookingId, type, opts) {
    alive();
    const id = bookingIdOf(bookingId);
    const kind = str(type);
    if (!kind || !SEGMENT_RE.test(kind)) {
      throw invalid('The document type is invalid', [
        issue(
          'type',
          kind ? 'format' : 'required',
          'type must name a document kind such as eticket'
        ),
      ]);
    }
    return ctx.http.download(
      ctx.endpoints.get('booking.download', { id, type: kind }),
      requestOpts(given(opts), id)
    );
  }

  /**
   * Send the booking confirmation again, to the booking contact or to the address / number given.
   * Effects: net `POST /v1/bookings/{id}/resend`.
   * @type {BookingApi['resendConfirmation']}
   * @throws {ValidationError} for a malformed e‑mail, phone or channel
   */
  async function resendConfirmation(bookingId, options, opts) {
    alive();
    const id = bookingIdOf(bookingId);
    const o = optionsOf(options, 'options');
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {Record<string, unknown>} */
    const body = {};
    if (o.email !== undefined && o.email !== null) {
      const email = str(o.email);
      if (!email || !isEmail(email)) {
        issues.push(issue('email', 'format', 'The e-mail address is not valid'));
      } else body.email = email;
    }
    if (o.phone !== undefined && o.phone !== null) {
      const phone = isObject(o.phone)
        ? str(o.phone.number) && str(o.phone.countryCode)
          ? { countryCode: str(o.phone.countryCode), number: str(o.phone.number) }
          : undefined
        : str(o.phone);
      if (!phone) issues.push(issue('phone', 'format', 'The phone number is not valid'));
      else body.phone = phone;
    }
    if (o.channel !== undefined && o.channel !== null) {
      if (!RESEND_CHANNELS.includes(o.channel)) {
        issues.push(
          issue('channel', 'enum', `channel must be one of ${RESEND_CHANNELS.join(', ')}`)
        );
      } else body.channel = o.channel;
    }
    if (issues.length > 0) throw invalid('The resend request is invalid', issues);
    await ctx.http.post(
      ctx.endpoints.get('booking.resendConfirmation', { id }),
      body,
      requestOpts(given(opts), id)
    );
  }

  /**
   * Audit trail of a booking: created, paid, ticketed, changed, cancelled, …
   * Effects: net `GET /v1/bookings/{id}/timeline`.
   * @type {BookingApi['timeline']}
   */
  async function timeline(bookingId, opts) {
    alive();
    const id = bookingIdOf(bookingId);
    const res = await ctx.http.get(
      ctx.endpoints.get('booking.timeline', { id }),
      requestOpts(given(opts), id)
    );
    /** @type {TimelineEntry[]} */
    const out = [];
    for (const raw of listOf(res.data, ['events', 'timeline', 'items'])) {
      const entry = toTimelineEntry(raw);
      if (entry) out.push(entry);
    }
    return out;
  }

  // ── pure helpers ──

  /**
   * @param {unknown} booking
   * @returns {Booking} the booking given, else the current one
   * @throws {ValidationError} when there is neither
   */
  function bookingOf(booking) {
    const target = booking === undefined || booking === null ? slice().current : booking;
    if (!isObject(target)) {
      throw invalid('There is no booking to describe', [
        issue('booking', booking ? 'type' : 'required', 'Pass a Booking or load one first'),
      ]);
    }
    return /** @type {Booking} */ (target);
  }

  /** `Booking reference` / `PNR` / airline locator lines of a booking. */
  function referenceLines(/** @type {Booking} */ booking) {
    /** @type {string[]} */
    const lines = [];
    if (str(booking.reference)) lines.push(`Booking reference: ${booking.reference}`);
    if (str(booking.pnr)) lines.push(`PNR: ${booking.pnr}`);
    for (const locator of objects(booking.airlineLocators)) {
      if (str(locator.locator)) {
        lines.push(
          `Airline reference: ${[str(locator.airline), locator.locator].filter(Boolean).join(' ')}`
        );
      }
    }
    return lines;
  }

  /**
   * Calendar entries of a booking (default: the current one): an iCalendar text with one `VEVENT`
   * per flight — PNR, terminals and a check‑in reminder 24 h before departure — and "add to
   * calendar" links (Google, Outlook, Yahoo) for the first slice. A departure with a UTC offset is
   * written as a UTC instant; one without (airport zone unknown) as floating local time.
   * Effects: none.
   * @type {BookingApi['calendar']}
   * @throws {ValidationError} without a booking
   */
  function calendar(booking) {
    const target = bookingOf(booking);
    const references = referenceLines(target);
    const stamp = compactStamp(/** @type {any} */ (parseStamp(iso(ctx.now()))));
    const travelers = objects(target.travelers).length;
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Wayfarer//Flights SDK//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
    ];
    /** @param {Record<string, any>} segment */
    const describe = (segment) => {
      const terminals = isObject(segment.terminals) ? segment.terminals : {};
      const from = [
        placeLabel(segment.origin),
        str(terminals.from) && `Terminal ${terminals.from}`,
      ];
      const to = [placeLabel(segment.destination), str(terminals.to) && `Terminal ${terminals.to}`];
      const operated =
        isObject(segment.operatingCarrier) &&
        isObject(segment.marketingCarrier) &&
        str(segment.operatingCarrier.code) !== str(segment.marketingCarrier.code)
          ? (str(segment.operatingCarrier.name) ?? str(segment.operatingCarrier.code))
          : undefined;
      return {
        flight: flightLabel(segment),
        from: from.filter(Boolean).join(', '),
        to: to.filter(Boolean).join(', '),
        route: `${str(segment.origin?.code) ?? ''} → ${str(segment.destination?.code) ?? ''}`,
        operated,
      };
    };
    for (const slice_ of slicesOf(target)) {
      for (const segment of objects(slice_.segments)) {
        const start = parseStamp(segment.departureAt);
        const end = parseStamp(segment.arrivalAt);
        if (!start) continue;
        // an event is written as instants only when both of its ends are
        const instant = start.exact && (!end || end.exact);
        const segmentId = String(segment.id ?? '');
        const uid = segmentId.startsWith(String(target.id))
          ? uidPart(segmentId)
          : `${uidPart(target.id)}-${uidPart(segmentId)}`;
        const info = describe(segment);
        const description = [
          ...references,
          `Flight: ${info.flight}${info.operated ? ` (operated by ${info.operated})` : ''}`,
          `From: ${info.from}`,
          `To: ${info.to}`,
          str(segment.cabin) ? `Cabin: ${String(segment.cabin).replace(/_/g, ' ')}` : undefined,
          travelers > 0 ? `Travelers: ${travelers}` : undefined,
        ].filter(Boolean);
        lines.push(
          'BEGIN:VEVENT',
          `UID:${uid}@wayfarer`,
          `DTSTAMP:${stamp}`,
          `DTSTART:${compactStamp(start, instant)}`
        );
        if (end) lines.push(`DTEND:${compactStamp(end, instant)}`);
        lines.push(
          `SUMMARY:${icsText(`Flight ${info.flight} ${info.route}`.replace(/\s+/g, ' ').trim())}`,
          `LOCATION:${icsText(info.from)}`,
          `DESCRIPTION:${icsText(description.join('\n'))}`,
          `STATUS:${segment.status === 'cancelled' ? 'CANCELLED' : 'CONFIRMED'}`,
          'TRANSP:OPAQUE',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          `DESCRIPTION:${icsText(`Check in for flight ${info.flight}`)}`,
          'TRIGGER:-PT24H',
          'END:VALARM',
          'END:VEVENT'
        );
      }
    }
    lines.push('END:VCALENDAR');
    const ics = `${lines.map(foldLine).join('\r\n')}\r\n`;

    const links = { google: '', outlook: '', yahoo: '' };
    const first = slicesOf(target).find((entry) =>
      objects(entry.segments).some((segment) => segment.status !== 'cancelled')
    );
    const legs = first
      ? objects(first.segments).filter((segment) => segment.status !== 'cancelled')
      : [];
    const start = legs.length ? parseStamp(legs[0].departureAt) : undefined;
    if (start) {
      const last = legs[legs.length - 1];
      const end = parseStamp(last.arrivalAt) ?? start;
      const instant = start.exact && end.exact;
      const flights = legs.map(flightLabel).filter(Boolean).join(', ');
      const route = `${str(legs[0].origin?.code) ?? ''} → ${str(last.destination?.code) ?? ''}`;
      const title = `Flight ${route}${flights ? ` (${flights})` : ''}`;
      const details = [...references, flights ? `Flights: ${flights}` : undefined]
        .filter(Boolean)
        .join('\n');
      const terminals = isObject(legs[0].terminals) ? legs[0].terminals : {};
      const location = [
        placeLabel(legs[0].origin),
        str(terminals.from) && `Terminal ${terminals.from}`,
      ]
        .filter(Boolean)
        .join(', ');
      /** @type {Record<string, unknown>} */
      const google = {
        action: 'TEMPLATE',
        text: title,
        dates: `${compactStamp(start, instant)}/${compactStamp(end, instant)}`,
        details,
        location,
      };
      const zone = isObject(legs[0].origin) ? str(legs[0].origin.tz) : undefined;
      if (!instant && zone) google.ctz = zone;
      links.google = withParams('https://calendar.google.com/calendar/render', google);
      links.outlook = withParams('https://outlook.live.com/calendar/0/deeplink/compose', {
        path: '/calendar/action/compose',
        rru: 'addevent',
        subject: title,
        startdt: extendedStamp(start, instant),
        enddt: extendedStamp(end, instant),
        body: details,
        location,
      });
      links.yahoo = withParams('https://calendar.yahoo.com/', {
        v: 60,
        title,
        st: compactStamp(start, instant),
        et: compactStamp(end, instant),
        desc: details,
        in_loc: location,
      });
    }
    return { ics, links };
  }

  /** Current page URL without query and fragment (`''` outside a browser). */
  function currentPage() {
    const location = /** @type {any} */ (globalThis).location;
    if (!isObject(location) || typeof location.href !== 'string') return '';
    return location.href.split('#')[0].split('?')[0];
  }

  /**
   * A link and a one‑line text to share a booking (default: the current one). The link is `base`
   * (default: the current page) with `?booking=<reference>`; it carries no traveler data — whoever
   * opens it still needs the surname to `retrieve` the booking.
   * Effects: none.
   * @type {BookingApi['share']}
   * @throws {ValidationError} without a booking
   */
  function share(booking, options) {
    const target = bookingOf(booking);
    const base = isPlainObject(options) ? str(options.base) : undefined;
    const reference = str(target.reference) ?? str(target.pnr) ?? target.id;
    const slices = slicesOf(target);
    let locale;
    try {
      locale = ctx.i18n.getLocale();
    } catch {
      locale = undefined;
    }
    /** @type {string[]} */
    const parts = [];
    /** @param {() => string|undefined} fn */
    const attempt = (fn) => {
      try {
        const text = fn();
        if (str(text)) parts.push(/** @type {string} */ (text));
      } catch {
        // a part that cannot be rendered is left out
      }
    };
    attempt(() => formatRoute(/** @type {any} */ (slices)));
    attempt(() =>
      [...new Set(slices.map((s) => formatDate(s.departureAt, { style: 'medium', locale })))].join(
        ' – '
      )
    );
    parts.push(`Booking reference ${reference}`);
    return {
      url: withParams(base ?? currentPage(), { booking: reference }),
      text: parts.join(' · '),
    };
  }

  /**
   * Forget the booking flow: the slice, the persisted reference, the hold timers and every wait
   * (which rejects with `AbortError{reason:'cleared'}`), and the payment state of the payments port.
   * Effects: state `booking`, `payment` reset · storage remove · timer clear.
   * @type {BookingApi['clear']}
   */
  function clear() {
    cancelWaiters('cleared', /** @type {any} */ (undefined));
    disarmHold();
    awaiting.clear();
    modes.clear();
    holdCache = null;
    if (!destroyed) forget();
    try {
      if (isObject(ctx.payments) && typeof ctx.payments.clear === 'function') ctx.payments.clear();
    } catch (e) {
      log('debug', 'booking: could not clear the payment state', { error: e });
    }
  }

  /**
   * Stop the module: reject every wait with `AbortError{reason:'destroyed'}`, clear every timer,
   * drop the store subscription and abort the module's requests. The slice is left to the store.
   * Effects: net abort · timer clear · listeners removed.
   * @type {BookingApi['destroy']}
   */
  function destroy() {
    if (destroyed) return;
    cancelWaiters('destroyed', /** @type {any} */ (undefined));
    destroyed = true;
    for (const sleeper of Array.from(sleepers)) sleeper.abort(aborted('destroyed'));
    disarmHold();
    for (const timer of Array.from(pending)) timer.cancel();
    pending.clear();
    try {
      offCurrent();
    } catch (e) {
      log('debug', 'booking: unsubscribe failed', { error: e });
    }
    try {
      ctx.http.abort(TAG, aborted('destroyed'));
    } catch (e) {
      log('debug', 'booking: abort on destroy failed', { error: e });
    }
  }

  // Whoever writes `booking.current` (this module, a restored snapshot after a payment redirect,
  // `itinerary.lock`, a reset), the hold timers follow it.
  const offCurrent = ctx.store.subscribe(
    (root) => {
      const state = /** @type {Record<string, any>} */ (root)[SLICE];
      return isObject(state) ? state.current : null;
    },
    (value) => {
      if (!destroyed) syncHold(value);
    }
  );
  syncHold(slice().current);

  /** @type {BookingApi} */
  const api = {
    create,
    holdOptions,
    hold,
    get,
    current,
    status,
    resume,
    finalize,
    waitForTicketing,
    abandon,
    retrieve,
    documents,
    download,
    resendConfirmation,
    calendar,
    share,
    timeline,
    failureInfo,
    clear,
    destroy,
  };
  const guarded = /** @type {Record<string, any>} */ (ctx.access.wrap(SLICE, api));
  for (const name of PURE) guarded[name] = /** @type {Record<string, any>} */ (api)[name];
  return /** @type {BookingApi} */ (guarded);
}
