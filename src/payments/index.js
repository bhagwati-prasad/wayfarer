/**
 * ISOLATED payments package, entry `@wayfarer/sdk/payments` (docs/api/07-booking.md §2,
 * docs/BACKEND-MAPPING.md §2.8). `createPayments({ gateways, returnUrl })` returns a `PaymentsPort`;
 * the host hands it to `createClient({ payments })`, which calls `port.attach({ http, store, events,
 * config, endpoints, storage, … })`. Once attached the port owns the `payment` store slice and the
 * whole payment conversation with the backend: methods, quotes, stored‑value credits, EMI plans,
 * idempotent intents, gateway adapters (hosted elements, tokenisation, gateway confirm), customer
 * actions (3‑DS iframe, full‑page redirect, UPI collect / intent, OTP, polling), result polling, the
 * `pay` / `retry` pipelines, the redirect round trip (`payment.intent.id` + `payment.returnState` in
 * storage), saved instruments, receipt and refunds, and it emits the `payment:*` events. It must
 * stay isolated: nothing under `src/modules` may import it and it imports nothing from there (the
 * booking step after a successful payment is the optional `onPaid` callback); it only uses
 * `src/errors`, `src/utils` and type references. Card numbers, CVCs and gateway tokens never enter
 * the store, storage or a log line; the gateway client secret stays in memory (on the current
 * intent) and is never persisted or logged. The port never calls `fetch` itself (the injected
 * `http` does), touches `window` / `document` at call time only (SSR‑safe), keeps no module‑level
 * mutable state and raises only the error classes of `src/errors/index.js`.
 */

import {
  AbortError,
  ApiError,
  ConfigError,
  ConflictError,
  NetworkError,
  NotFoundError,
  PaymentError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
  isSdkError,
  wrap,
} from '../errors/index.js';
import { combineSignals, isAbort } from '../utils/async.js';
import { idempotencyKey as makeIdempotencyKey, uuid } from '../utils/id.js';
import { isPlainObject } from '../utils/object.js';
import { currentUrlParams, parseQuery } from '../utils/url.js';
import { cardBrand as detectCardBrand, schemas, validate } from '../utils/validation.js';

/** @typedef {import('./port.js').PaymentsPort} PaymentsPort */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').Address} Address */
/** @typedef {import('../types.js').Booking} Booking */
/** @typedef {import('../types.js').Document} Document */
/** @typedef {import('../types.js').Refund} Refund */
/** @typedef {import('../types.js').EmiPlan} EmiPlan */
/** @typedef {import('../types.js').SavedMethod} SavedMethod */
/** @typedef {import('../types.js').PaymentMethod} PaymentMethod */
/** @typedef {import('../types.js').PaymentMethodType} PaymentMethodType */
/** @typedef {import('../types.js').PaymentQuote} PaymentQuote */
/** @typedef {import('../types.js').PaymentQuoteParams} PaymentQuoteParams */
/** @typedef {import('../types.js').PaymentCreditsInput} PaymentCreditsInput */
/** @typedef {import('../types.js').PaymentIntent} PaymentIntent */
/** @typedef {import('../types.js').PaymentAction} PaymentAction */
/** @typedef {import('../types.js').PaymentUiOptions} PaymentUiOptions */
/** @typedef {import('../types.js').PaymentResult} PaymentResult */
/** @typedef {import('../types.js').CreateIntentParams} CreateIntentParams */
/** @typedef {import('../types.js').ConfirmParams} ConfirmParams */
/** @typedef {import('../types.js').GatewayAdapter} GatewayAdapter */
/** @typedef {import('../types.js').GatewayElement} GatewayElement */
/** @typedef {import('../types.js').ValidationResult} ValidationResult */
/** @typedef {import('../errors/index.js').SdkError} SdkError */
/** @typedef {import('../errors/index.js').PaymentReason} PaymentReason */

/**
 * Called once a payment has succeeded, to run the booking step the payments package must not know
 * about (typically `(intent) => client.booking.waitForTicketing(intent.bookingId)`); what it
 * resolves with becomes `booking` in the result of `pay` / `retry` / `resumeAfterRedirect`.
 * @typedef {(intent: PaymentIntent) => (Booking | null | undefined | Promise<Booking | null | undefined>)} OnPaid
 */

/**
 * Timers the port polls and counts down with (the globals, looked up at call time, by default).
 * @typedef {Object} PaymentsTimers
 * @property {(fn: () => void, ms: number) => unknown} setTimeout
 * @property {(handle: unknown) => void} clearTimeout
 * @property {(fn: () => void, ms: number) => unknown} setInterval
 * @property {(handle: unknown) => void} clearInterval
 */

/**
 * What `port.attach()` needs. `createClient` passes its own parts (plus `auth`, `i18n`, `telemetry`
 * and `features`, which the port ignores).
 * @typedef {Object} PaymentsAttachment
 * @property {import('../http/client.js').Http} http  HTTP client (the only network path).
 * @property {import('../state/store.js').Store} store  Store; the `payment` slice is registered on it.
 * @property {import('../events/emitter.js').Emitter} events  Emitter for `payment:*` / `wallet:updated`.
 * @property {Readonly<import('../types.js').ClientConfig>} [config]  Client configuration (accepted
 *   for symmetry with `createClient`; the port reads nothing from it).
 * @property {import('../core/endpoints.js').Endpoints} [endpoints]  Endpoint table (the documented
 *   default paths when absent; a missing `payments.*` key is registered with its default).
 * @property {{ get: (key: string) => unknown, set: (key: string, value: unknown, options?: { ttlMs?: number }) => void, remove: (key: string) => void }} [storage]
 *   Storage facade for the redirect round trip (in memory when absent: nothing survives a reload).
 * @property {{ guard: (key: string, fn: Function) => Function }} [access]  Access guard; network
 *   functions are gated under `payments.<fn>` (docs/README.md §1).
 * @property {{ debug?: Function, info?: Function, warn?: Function, error?: Function }} [logger]
 * @property {Partial<PaymentsTimers>} [timers]  Injectable timers.
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`).
 * @property {OnPaid} [onPaid]  Booking step the composition root wires in (used when neither
 *   `ui.onPaid` nor `createPayments({ onPaid })` is given), e.g. a lazy `booking.waitForTicketing`.
 */

/**
 * Options of `createPayments`.
 * @typedef {Object} PaymentsOptions
 * @property {GatewayAdapter[]} [gateways]  Adapters to register (`stripeAdapter()`, `paypalAdapter()`, …).
 * @property {string} [returnUrl]  Where gateways send the customer back after a redirect (default:
 *   the current page URL, read when the intent is created).
 * @property {(url: string) => void} [navigate]  Performs the full‑page redirect (default:
 *   `window.location.assign`, looked up at call time).
 * @property {string} [storageKey]  Prefix of the storage keys (default `'payment'`, giving
 *   `payment.intent.id` and `payment.returnState`).
 * @property {OnPaid} [onPaid]  Default booking step after a successful payment (`ui.onPaid` wins).
 * @property {number} [pollIntervalMs]  Delay between two status polls (default `2000`).
 * @property {PaymentsAttachment['http']} [http]  Stand‑alone use: with `http`, `store` and `events`
 *   the port attaches itself at creation (any other `PaymentsAttachment` member may be given too).
 * @property {PaymentsAttachment['store']} [store]
 * @property {PaymentsAttachment['events']} [events]
 */

/**
 * UI hooks of `pay` / `retry` / `handleAction` (`PaymentUiOptions` plus the booking step).
 * @typedef {PaymentUiOptions & { onPaid?: OnPaid }} PaymentsUi
 */

/**
 * The port `createPayments` returns: the `PaymentsPort` plus its lifecycle.
 * @typedef {PaymentsPort & {
 *   attach: (deps: PaymentsAttachment) => PaymentsClientPort,
 *   destroy: () => void,
 *   isAttached: () => boolean,
 *   validateCard: (card: { number: string|number, expMonth: string|number, expYear: string|number, cvc: string, name?: string }) => ValidationResult,
 *   cardBrand: (number: string|number) => string,
 * }} PaymentsClientPort
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'payment';
/** `tag` of every request, so `http.abort('payments')` cancels them. */
const TAG = 'payments';
const DEFAULT_STORAGE_KEY = 'payment';
const DEFAULT_WAIT_MS = 180000;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const COUNTDOWN_STEP_MS = 1000;
/** Largest delay a single `setTimeout` can represent. */
const MAX_TIMER_MS = 2147483647;
/** The persisted redirect state is useless after a day. */
const RETURN_STATE_TTL_MS = 24 * 60 * 60 * 1000;
/** Nested `requires_action` rounds one `handleAction` call may drive. */
const MAX_ACTION_ROUNDS = 3;

/** Initial `payment` slice (docs/README.md §5). */
const INITIAL = Object.freeze({
  methods: null,
  quote: null,
  intent: null,
  credits: Object.freeze([]),
  action: null,
  status: null,
  savedMethods: null,
  error: null,
});

/** Default endpoint templates (the `payments.*` rows of `core/endpoints.js`). */
const PATHS = Object.freeze({
  'payments.cancel': Object.freeze(['POST', '/v1/payments/{id}/cancel']),
  'payments.confirm': Object.freeze(['POST', '/v1/payments/{id}/confirm']),
  'payments.createIntent': Object.freeze(['POST', '/v1/bookings/{id}/payments']),
  'payments.credits.apply': Object.freeze(['POST', '/v1/bookings/{id}/credits']),
  'payments.credits.remove': Object.freeze(['DELETE', '/v1/bookings/{id}/credits']),
  'payments.emiPlans': Object.freeze(['GET', '/v1/bookings/{id}/emi-plans']),
  'payments.methods': Object.freeze(['GET', '/v1/bookings/{id}/payment-methods']),
  'payments.quote': Object.freeze(['POST', '/v1/bookings/{id}/payment-quote']),
  'payments.receipt': Object.freeze(['GET', '/v1/bookings/{id}/receipt']),
  'payments.refunds': Object.freeze(['GET', '/v1/bookings/{id}/refunds']),
  'payments.resumeAfterRedirect': Object.freeze(['GET', '/v1/payments/{id}']),
  'payments.savedMethods.list': Object.freeze(['GET', '/v1/me/payment-methods']),
  'payments.savedMethods.remove': Object.freeze(['DELETE', '/v1/me/payment-methods/{id}']),
  'payments.savedMethods.setDefault': Object.freeze([
    'POST',
    '/v1/me/payment-methods/{id}/default',
  ]),
  'payments.waitForResult': Object.freeze(['GET', '/v1/payments/{id}']),
});

/** @type {ReadonlySet<string>} `PaymentMethodType` */
const METHOD_TYPES = new Set([
  'card',
  'upi',
  'netbanking',
  'wallet',
  'apple_pay',
  'google_pay',
  'paypal',
  'bnpl',
  'emi',
  'bank_transfer',
  'pay_later',
  'loyalty_points',
  'gift_card',
  'ota_wallet',
  'voucher',
]);

/** @type {ReadonlySet<string>} terminal `PaymentIntent.status` values */
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

/** `createIntent` parameters sent to the backend. */
const CREATE_KEYS = Object.freeze([
  'method',
  'gateway',
  'savedMethodId',
  'saveMethod',
  'emiPlanId',
  'billingAddress',
  'returnUrl',
  'currency',
  'metadata',
]);

/** `confirm` parameters sent to the backend (`element` never leaves the browser). */
const CONFIRM_KEYS = Object.freeze([
  'token',
  'vpa',
  'bankCode',
  'walletProvider',
  'upiFlow',
  'deviceData',
  'consent',
  'gatewayPayload',
]);

/** `confirm` parameters that name an instrument; without any, `pay` lets the gateway collect one. */
const INSTRUMENT_KEYS = Object.freeze([
  'token',
  'vpa',
  'bankCode',
  'walletProvider',
  'upiFlow',
  'gatewayPayload',
]);

/** Actions the SDK watches itself (the customer acts elsewhere); never handed to a gateway adapter. */
const WATCHED_ACTIONS = Object.freeze(['upi_collect', 'upi_intent', 'otp', 'poll']);

/** `quote` parameters sent to the backend. */
const QUOTE_KEYS = Object.freeze(['method', 'savedMethodId', 'credits', 'emiPlanId', 'currency']);

/** Return‑URL parameters that may carry the intent id when storage is empty (another tab / webview). */
const INTENT_PARAMS = Object.freeze([
  'intentId',
  'intent_id',
  'paymentIntentId',
  'payment_intent_id',
  'wf_intent',
]);

/** Slices saved for the redirect round trip (the search result set is too large and re‑fetchable). */
const SNAPSHOT_SLICES = Object.freeze(['payment', 'booking', 'itinerary', 'ancillaries', 'offers']);

/** Keys that are never written to storage, wherever they sit in the snapshot. */
const SECRET_KEYS = new Set([
  'clientSecret',
  'gatewayToken',
  'token',
  'cvc',
  'cvv',
  'securityCode',
  'cardNumber',
  'pan',
  'knownTravelerNumber',
  'redressNumber',
]);

/** Event emitted when an intent reaches a status. */
const STATUS_EVENTS = Object.freeze({
  requires_action: 'payment:actionRequired',
  processing: 'payment:processing',
  succeeded: 'payment:succeeded',
  failed: 'payment:failed',
  cancelled: 'payment:cancelled',
});

/** Backend / gateway failure codes (upper snake case, `PAYMENT_` prefix dropped) → `PaymentError.reason`. */
const FAILURE_REASONS = Object.freeze({
  DECLINED: 'declined',
  CARD_DECLINED: 'declined',
  GENERIC_DECLINE: 'declined',
  DO_NOT_HONOR: 'declined',
  EXPIRED_CARD: 'declined',
  FAILED: 'declined',
  INSUFFICIENT_FUNDS: 'insufficient_funds',
  INSUFFICIENT_BALANCE: 'insufficient_funds',
  AUTHENTICATION_FAILED: 'authentication_failed',
  AUTHENTICATION_FAILURE: 'authentication_failed',
  THREE_DS_FAILED: 'authentication_failed',
  OTP_FAILED: 'authentication_failed',
  OTP_INVALID: 'authentication_failed',
  EXPIRED: 'expired',
  TIMEOUT: 'expired',
  TIMED_OUT: 'expired',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  USER_CANCELLED: 'cancelled',
  ABANDONED: 'cancelled',
  GATEWAY: 'gateway',
  GATEWAY_ERROR: 'gateway',
  PROCESSING_ERROR: 'gateway',
  FRAUD: 'fraud',
  FRAUDULENT: 'fraud',
  RISK: 'fraud',
  RISK_REJECTED: 'fraud',
  METHOD_UNAVAILABLE: 'method_unavailable',
  REQUIRES_ACTION: 'requires_action',
  AUTHENTICATION_REQUIRED: 'requires_action',
});

/** Statuses a gateway adapter may report → the SDK's vocabulary. */
const GATEWAY_STATUSES = Object.freeze({
  succeeded: 'succeeded',
  success: 'succeeded',
  paid: 'succeeded',
  captured: 'succeeded',
  authorized: 'succeeded',
  authorised: 'succeeded',
  completed: 'succeeded',
  processing: 'processing',
  pending: 'processing',
  requires_action: 'requires_action',
  failed: 'failed',
  error: 'failed',
  declined: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  dismissed: 'cancelled',
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {string|undefined} a trimmed, non‑empty string */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {v is Function} */
function isFn(v) {
  return typeof v === 'function';
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObjectLike(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Run `fn`, swallowing whatever it throws (teardown and best‑effort side effects).
 * @template T
 * @param {() => T} fn
 * @returns {T|undefined}
 */
function safe(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * A `ValidationError` with one issue.
 * @param {string} fn  public function name (`createIntent`)
 * @param {string} path
 * @param {string} code
 * @param {string} message
 * @returns {ValidationError}
 */
function invalid(fn, path, code, message) {
  return new ValidationError(`payments.${fn}: ${message}`, {
    issues: [{ path, code, message }],
  });
}

/**
 * Own, defined members of `source` named in `keys`.
 * @param {Record<string, any>} source
 * @param {readonly string[]} keys
 * @returns {Record<string, any>}
 */
function pickDefined(source, keys) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      out[key] = source[key];
    }
  }
  return out;
}

/**
 * Body of an HTTP result with a `{ data }` envelope removed when the envelope interceptor did not
 * already do it (a host may attach a bare `http`).
 * @param {unknown} res
 * @returns {unknown}
 */
function unwrap(res) {
  const body = isObjectLike(res) && 'data' in res ? res.data : res;
  if (
    isPlainObject(body) &&
    Object.prototype.hasOwnProperty.call(body, 'data') &&
    Object.keys(body).every((k) => ['data', 'meta', 'dictionaries', 'warnings'].includes(k))
  ) {
    return body.data;
  }
  return body;
}

/**
 * The backend answered `2xx` with something that is not the documented shape.
 * @param {string} what
 * @returns {ApiError}
 */
function malformed(what) {
  return new ApiError(`The payments backend returned a malformed ${what}`, {
    code: 'INVALID_RESPONSE',
    status: 502,
    retryable: false,
  });
}

/** @param {unknown} data @returns {PaymentIntent} */
function asIntent(data) {
  if (!isPlainObject(data) || !str(data.id) || !str(data.status)) throw malformed('payment intent');
  return /** @type {PaymentIntent} */ (/** @type {unknown} */ (data));
}

/** @param {unknown} data @returns {PaymentQuote} */
function asQuote(data) {
  if (!isPlainObject(data) || !isPlainObject(data.payable)) throw malformed('payment quote');
  return /** @type {PaymentQuote} */ (/** @type {unknown} */ (data));
}

/** @param {unknown} data @param {string} what @returns {any[]} */
function asList(data, what) {
  if (Array.isArray(data)) return data;
  if (isPlainObject(data) && Array.isArray(data.items)) return data.items;
  throw malformed(what);
}

/** @param {unknown} code @returns {PaymentReason} */
function reasonOf(code) {
  const key = String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^PAYMENT_/, '');
  return /** @type {PaymentReason} */ (FAILURE_REASONS[key] || 'gateway');
}

/** @param {unknown} result @returns {'succeeded'|'processing'|'requires_action'|'failed'|'cancelled'} */
function gatewayStatus(result) {
  const raw = isObjectLike(result) ? String(result.status ?? '').toLowerCase() : '';
  return GATEWAY_STATUSES[raw] || 'processing';
}

/**
 * Anything a gateway adapter threw → an `SdkError` (`PaymentError{reason:'gateway'}` unless the
 * error already says more: SDK errors, card declines, network failures, aborts and timeouts keep
 * their class).
 * @param {unknown} e
 * @returns {SdkError}
 */
function gatewayError(e) {
  if (isSdkError(e)) return /** @type {SdkError} */ (e);
  const wrapped = wrap(e, { message: 'The payment gateway reported an error' });
  if (
    wrapped instanceof PaymentError ||
    wrapped instanceof NetworkError ||
    wrapped instanceof AbortError ||
    wrapped instanceof TimeoutError
  ) {
    return wrapped;
  }
  return new PaymentError(wrapped.message, { reason: 'gateway', cause: e });
}

/** @param {PaymentIntent} intent @returns {PaymentError} the error of a `failed` intent */
function failureError(intent) {
  const f = isPlainObject(intent.failure) ? intent.failure : {};
  const reason = reasonOf(f.code);
  /** @type {Record<string, unknown>} */
  const options = {
    reason,
    details: { intentId: intent.id, bookingId: intent.bookingId, failureCode: f.code },
  };
  if (typeof f.retryable === 'boolean') options.retryable = f.retryable && reason !== 'fraud';
  return new PaymentError(str(f.message) || 'The payment failed', options);
}

/** @param {{ id?: string, bookingId?: string }} intent @returns {PaymentError} */
function cancelledError(intent) {
  return new PaymentError('The payment was cancelled', {
    reason: 'cancelled',
    details: { intentId: intent.id, bookingId: intent.bookingId },
  });
}

/** @param {unknown} action @returns {number|null} expiry of an action in epoch ms */
function expiryOf(action) {
  if (!isPlainObject(action) || !str(action.expiresAt)) return null;
  const at = Date.parse(String(action.expiresAt));
  return Number.isFinite(at) ? at : null;
}

/** @param {unknown} x @param {unknown} y whether two actions are the same customer step */
function sameAction(x, y) {
  return (
    isPlainObject(x) &&
    isPlainObject(y) &&
    x.type === y.type &&
    x.url === y.url &&
    x.deepLink === y.deepLink &&
    x.expiresAt === y.expiresAt
  );
}

/** @param {unknown} url @returns {string|undefined} an `http(s)` or same‑site URL, never a script URL */
function safeWebUrl(url) {
  const u = str(url);
  if (!u) return undefined;
  return /^https?:\/\//i.test(u) || (/^\//.test(u) && !/^\/\//.test(u)) ? u : undefined;
}

/** @param {unknown} url @returns {string|undefined} an app deep link (`upi://…`), never a script URL */
function safeDeepLink(url) {
  const u = str(url);
  if (!u || !/^[a-z][a-z0-9+.-]*:/i.test(u)) return undefined;
  return /^(javascript|data|vbscript|file|blob|about):/i.test(u) ? undefined : u;
}

/** @param {number} ms @returns {string} `m:ss` */
function clock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * JSON‑safe copy of store data for storage: class instances (errors, DOM nodes) and functions are
 * dropped, secrets (`SECRET_KEYS`) and the travel documents of travelers are removed.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown} `undefined` when the value must not be stored
 */
function scrub(value, depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type !== 'object' || depth > 40) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const clean = scrub(item, depth + 1);
      return clean === undefined ? null : clean;
    });
  }
  if (!isPlainObject(value)) return undefined;
  const traveler = 'firstName' in value || 'lastName' in value;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || SECRET_KEYS.has(key) || (traveler && key === 'documents')) continue;
    const clean = scrub(item, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/**
 * Query parameters of a return URL, fragment parameters included (the query string wins).
 * @param {unknown} url
 * @returns {Record<string, string|string[]>}
 */
function paramsOf(url) {
  const u = str(url);
  if (!u) return {};
  const hashAt = u.indexOf('#');
  const fragment = hashAt === -1 ? '' : u.slice(hashAt + 1);
  const inFragment = fragment.includes('?')
    ? fragment.slice(fragment.indexOf('?') + 1)
    : fragment.includes('=')
      ? fragment
      : '';
  return { ...parseQuery(inFragment ? `?${inFragment}` : ''), ...parseQuery(u) };
}

/** @param {unknown} container @returns {any|null} the host element of a container / selector */
function hostOf(container) {
  if (typeof container === 'string') {
    if (typeof document === 'undefined' || !document || !isFn(document.querySelector)) return null;
    return safe(() => document.querySelector(container)) || null;
  }
  return isObjectLike(container) && isFn(container.appendChild) ? container : null;
}

/** @param {any} host @returns {any|null} the document a host element belongs to */
function documentOf(host) {
  const doc = host && host.ownerDocument;
  if (doc && isFn(doc.createElement)) return doc;
  return typeof document !== 'undefined' && document && isFn(document.createElement)
    ? document
    : null;
}

/** @param {any} node remove a rendered node from its parent */
function detachNode(node) {
  safe(() => {
    if (node && node.parentNode && isFn(node.parentNode.removeChild))
      node.parentNode.removeChild(node);
  });
}

/**
 * Endpoint resolver used when `attach()` receives no `endpoints`: the documented default paths.
 * @returns {{ has: (key: string) => boolean, get: (key: string, params?: Record<string, unknown>) => string }}
 */
function fallbackEndpoints() {
  /** @type {Map<string, string>} */
  const table = new Map(Object.entries(PATHS).map(([key, entry]) => [key, entry[1]]));
  return {
    has: (key) => table.has(key),
    get: (key, params = {}) => {
      const template = table.get(key);
      if (!template) throw new ConfigError(`Unknown endpoint key '${key}'`, { details: { key } });
      return template.replace(/\{([A-Za-z_$][\w$]*)\}/g, (_match, name) => {
        const value = Object.prototype.hasOwnProperty.call(params, name) ? params[name] : undefined;
        if (value === undefined || value === null || value === '') {
          throw new ConfigError(`Cannot build endpoint '${key}' (missing: ${name})`, {
            details: { key, template, missing: [name] },
          });
        }
        return encodeURIComponent(String(value));
      });
    },
  };
}

/** Storage used when `attach()` receives none (nothing survives a reload). */
function memoryStorage() {
  /** @type {Map<string, unknown>} */
  const data = new Map();
  return {
    get: (/** @type {string} */ key) => data.get(key),
    set: (/** @type {string} */ key, /** @type {unknown} */ value) => {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    },
    remove: (/** @type {string} */ key) => {
      data.delete(key);
    },
  };
}

/**
 * Timers with every member present (missing ones fall back to the globals, looked up at call time).
 * @param {Partial<PaymentsTimers>|undefined} timers
 * @returns {PaymentsTimers}
 */
function timersOf(timers) {
  const t = isObjectLike(timers) ? timers : {};
  return {
    setTimeout: isFn(t.setTimeout)
      ? (fn, ms) => /** @type {Function} */ (t.setTimeout)(fn, ms)
      : (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: isFn(t.clearTimeout)
      ? (h) => /** @type {Function} */ (t.clearTimeout)(h)
      : (h) => globalThis.clearTimeout(/** @type {any} */ (h)),
    setInterval: isFn(t.setInterval)
      ? (fn, ms) => /** @type {Function} */ (t.setInterval)(fn, ms)
      : (fn, ms) => globalThis.setInterval(fn, ms),
    clearInterval: isFn(t.clearInterval)
      ? (h) => /** @type {Function} */ (t.clearInterval)(h)
      : (h) => globalThis.clearInterval(/** @type {any} */ (h)),
  };
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the payments port for `createClient({ payments })` (docs/api/07-booking.md §2). Until
 * `attach()` has run — `createClient` calls it; with `http`, `store` and `events` in the options
 * the port attaches itself — every network function rejects with `ConfigError`, the synchronous
 * reads report an empty state, and the gateway registry, `mount`, `tokenize`, `validateCard` and
 * `cardBrand` already work. Network functions accept a trailing `opts` (`RequestOpts`) and are
 * access‑gated under `payments.<fn>` when the attachment carries `access`. Effects: none at creation
 * (registry only); see each member of the returned port.
 * @param {PaymentsOptions} [options]
 * @returns {PaymentsClientPort}
 * @throws {ConfigError} on an invalid option or gateway adapter
 */
export function createPayments(options = {}) {
  if (options !== undefined && options !== null && !isPlainObject(options)) {
    throw new ConfigError('createPayments: options must be a plain object', {
      details: { path: 'options' },
    });
  }
  const o = /** @type {PaymentsOptions & Record<string, any>} */ (options || {});
  if (o.gateways !== undefined && !Array.isArray(o.gateways)) {
    throw new ConfigError('createPayments: gateways must be an array of gateway adapters', {
      details: { path: 'gateways' },
    });
  }
  if (o.returnUrl !== undefined && !str(o.returnUrl)) {
    throw new ConfigError('createPayments: returnUrl must be a non-empty string', {
      details: { path: 'returnUrl' },
    });
  }
  for (const name of ['navigate', 'onPaid']) {
    if (o[name] !== undefined && !isFn(o[name])) {
      throw new ConfigError(`createPayments: ${name} must be a function`, {
        details: { path: name },
      });
    }
  }
  if (o.storageKey !== undefined && !str(o.storageKey)) {
    throw new ConfigError('createPayments: storageKey must be a non-empty string', {
      details: { path: 'storageKey' },
    });
  }
  if (
    o.pollIntervalMs !== undefined &&
    !(
      typeof o.pollIntervalMs === 'number' &&
      Number.isFinite(o.pollIntervalMs) &&
      o.pollIntervalMs > 0
    )
  ) {
    throw new ConfigError('createPayments: pollIntervalMs must be a positive number', {
      details: { path: 'pollIntervalMs' },
    });
  }

  const prefix = str(o.storageKey) || DEFAULT_STORAGE_KEY;
  const KEYS = Object.freeze({
    intentId: `${prefix}.intent.id`,
    returnState: `${prefix}.returnState`,
  });
  const pollIntervalMs = o.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;

  /** Registered adapters by name. @type {Map<string, GatewayAdapter>} */
  const registry = new Map();
  /** One `load()` per adapter. @type {Map<GatewayAdapter, Promise<void>>} */
  const loads = new Map();
  /** Mounted elements and the adapter that made them. @type {Map<object, GatewayAdapter>} */
  const mounted = new Map();

  /**
   * Everything bound to one `attach()`: the injected parts plus the bookkeeping of this attachment
   * (pollers, countdowns, DOM clean‑ups). `null` while detached.
   * @type {null | {
   *   http: any, store: any, events: any, endpoints: any, storage: any, access: any,
   *   logger: any, timers: PaymentsTimers, now: () => number, onPaid: OnPaid|null,
   *   waits: Map<string, { promise: Promise<PaymentIntent>, stop: (error: unknown) => void }>,
   *   cleanups: Set<() => void>, creating: Map<string, Promise<PaymentIntent>>,
   *   guards: Map<string, Function>, offs: Array<() => void>,
   *   announced: string, methodsFor: string|null, quoteFor: { bookingId: string, method: string }|null,
   * }}
   */
  let a = null;

  // ── attachment plumbing ──

  /**
   * The current attachment, or a `ConfigError` telling the host how to get one.
   * @param {string} fn
   */
  function need(fn) {
    if (!a) {
      throw new ConfigError(
        `payments.${fn}: this payments port is not attached to a client — pass it to createClient({ payments }) (or give createPayments http, store and events)`,
        { details: { path: 'payments', fn } }
      );
    }
    return a;
  }

  /** @param {NonNullable<typeof a>} at whether `at` is still the live attachment */
  function live(at) {
    return a === at;
  }

  /** @param {NonNullable<typeof a>} at @returns {typeof INITIAL & Record<string, any>} the slice */
  function stateOf(at) {
    const s = safe(() => at.store.get(SLICE));
    return /** @type {any} */ (isPlainObject(s) ? s : INITIAL);
  }

  /**
   * Write part of the slice (never mutates; skipped once detached).
   * @param {NonNullable<typeof a>} at
   * @param {Record<string, unknown>} partial
   * @param {string} action
   */
  function commit(at, partial, action) {
    if (!live(at)) return;
    at.store.set(SLICE, (s) => ({ ...(isPlainObject(s) ? s : INITIAL), ...partial }), {
      action: `payment/${action}`,
    });
  }

  /** @param {NonNullable<typeof a>} at @param {string} type @param {Record<string, unknown>} payload */
  function emit(at, type, payload) {
    if (!live(at)) return;
    safe(() => at.events.emit(type, payload));
  }

  /** @param {NonNullable<typeof a>} at @param {'debug'|'info'|'warn'|'error'} level @param {string} message @param {Record<string, unknown>} [data] */
  function log(at, level, message, data) {
    const logger = at.logger;
    if (logger && isFn(logger[level])) safe(() => logger[level](message, data));
  }

  /**
   * Request options: the `payments` tag under the caller's `opts`, then what the call itself needs.
   * @param {RequestOpts|undefined} opts
   * @param {Record<string, unknown>} [extra]
   * @returns {Record<string, any>}
   */
  function requestOpts(opts, extra = {}) {
    const given = isPlainObject(opts) ? opts : {};
    /** @type {Record<string, any>} */
    const out = { tag: TAG, ...given, ...extra };
    if (isPlainObject(given.query) && isPlainObject(extra.query)) {
      out.query = { ...given.query, ...extra.query };
    }
    return out;
  }

  // ── storage (redirect round trip) ──

  /** @param {NonNullable<typeof a>} at @param {string} key */
  function read(at, key) {
    return safe(() => at.storage.get(key));
  }

  /** @param {NonNullable<typeof a>} at @param {string} key @param {unknown} value */
  function write(at, key, value) {
    try {
      at.storage.set(key, value, { ttlMs: RETURN_STATE_TTL_MS });
    } catch (e) {
      log(at, 'warn', `payments: could not persist '${key}'`, { error: e });
    }
  }

  /** @param {NonNullable<typeof a>} at remove the persisted intent id and return state */
  function forget(at) {
    safe(() => at.storage.remove(KEYS.intentId));
    safe(() => at.storage.remove(KEYS.returnState));
  }

  /**
   * Persist the intent id and a scrubbed snapshot of the checkout slices, so a full‑page redirect
   * can be resumed (`resumeAfterRedirect`). Storage failures are logged, never thrown.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   */
  function persist(at, intent) {
    if (!live(at) || !str(intent.id)) return;
    /** @type {Record<string, unknown>} */
    const slices = {};
    const snapshot = safe(() => at.store.snapshot());
    if (isObjectLike(snapshot) && isPlainObject(snapshot.slices)) {
      for (const name of SNAPSHOT_SLICES) {
        if (!Object.prototype.hasOwnProperty.call(snapshot.slices, name)) continue;
        const clean = scrub(snapshot.slices[name]);
        if (clean !== undefined) slices[name] = clean;
      }
    }
    write(at, KEYS.intentId, intent.id);
    write(at, KEYS.returnState, {
      v: 1,
      at: at.now(),
      intentId: intent.id,
      bookingId: intent.bookingId,
      slices,
    });
  }

  // ── intent bookkeeping ──

  /**
   * Make `intent` the current one in the slice (`status`, `action` and `error` follow it); a
   * terminal intent has nothing left to resume, so its persisted keys go.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @param {string} action
   * @param {unknown} [error]
   */
  function track(at, intent, action, error = null) {
    if (!live(at)) return;
    const previous = stateOf(at).action;
    /** @type {unknown} */
    let next = null;
    if (intent.status === 'requires_action' && isPlainObject(intent.action)) {
      // A countdown in progress keeps its `remainingMs` across polls of the same action.
      next =
        sameAction(previous, intent.action) && typeof previous.remainingMs === 'number'
          ? { ...intent.action, remainingMs: previous.remainingMs }
          : intent.action;
    }
    commit(at, { intent, status: intent.status, action: next, error }, action);
    if (TERMINAL.has(intent.status)) forget(at);
  }

  /**
   * Emit the event of the intent's status once per status (and once per distinct action).
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @param {unknown} [error]
   */
  function announce(at, intent, error) {
    const type = STATUS_EVENTS[intent.status];
    if (!type || !live(at)) return;
    const act = intent.status === 'requires_action' && isPlainObject(intent.action);
    const step = act
      ? `${intent.action.type}|${intent.action.url || intent.action.deepLink || ''}|${intent.action.expiresAt || ''}`
      : '';
    const key = `${intent.id}|${intent.status}|${step}`;
    if (at.announced === key) return;
    at.announced = key;
    /** @type {Record<string, unknown>} */
    const payload = { intent };
    if (act) payload.action = intent.action;
    if (error) payload.error = error;
    emit(at, type, payload);
  }

  /**
   * Record an intent that came back from the backend: track it, announce its status, and turn a
   * `failed` / `cancelled` one into the `PaymentError` the caller rejects with.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @param {string} action
   * @returns {PaymentIntent}
   * @throws {PaymentError}
   */
  function settle(at, intent, action) {
    if (intent.status === 'failed' || intent.status === 'cancelled') {
      const error = intent.status === 'failed' ? failureError(intent) : cancelledError(intent);
      track(at, intent, action, error);
      announce(at, intent, error);
      throw error;
    }
    track(at, intent, action);
    announce(at, intent);
    return intent;
  }

  /**
   * A payment step failed on the client side of an intent that the backend has not (yet) reported
   * as failed: keep the error in the slice and emit `payment:failed` once.
   * @param {NonNullable<typeof a>} at
   * @param {{ id?: string }|null|undefined} intent
   * @param {unknown} error
   */
  function failed(at, intent, error) {
    if (!live(at)) return;
    commit(at, { error }, 'error');
    const key = `${(intent && intent.id) || ''}|failed|`;
    if (at.announced === key) return;
    at.announced = key;
    emit(at, 'payment:failed', { intent: intent || null, error });
  }

  /**
   * Normalise the error of a payment step and record it. A `PaymentError` from the backend on the
   * current, still open intent marks that intent `failed` locally (the next fetch corrects it).
   * @param {NonNullable<typeof a>} at
   * @param {string|undefined} intentId
   * @param {unknown} e
   * @returns {SdkError}
   */
  function flowError(at, intentId, e) {
    const error = /** @type {SdkError} */ (isSdkError(e) ? e : wrap(e));
    if (!live(at) || isAbort(error)) return error;
    const current = stateOf(at).intent;
    const mine = isPlainObject(current) && (!intentId || current.id === intentId) ? current : null;
    if (
      error instanceof PaymentError &&
      error.reason !== 'requires_action' &&
      error.reason !== 'method_unavailable'
    ) {
      if (mine && !TERMINAL.has(mine.status)) {
        /** @type {Record<string, any>} */
        const closed = {
          ...mine,
          status: error.reason === 'cancelled' ? 'cancelled' : 'failed',
          failure: { code: error.code, message: error.message, retryable: error.retryable },
        };
        delete closed.action;
        if (closed.status === 'cancelled') delete closed.failure;
        track(at, /** @type {PaymentIntent} */ (closed), 'intent/failed', error);
        announce(at, /** @type {PaymentIntent} */ (closed), error);
      } else {
        failed(at, mine || (intentId ? { id: intentId } : null), error);
      }
      return error;
    }
    commit(at, { error }, 'error');
    return error;
  }

  /**
   * @param {unknown} given
   * @param {string} fn
   * @returns {string} the booking to pay: the given id, else the current booking, else the current intent's
   * @throws {ValidationError}
   */
  function bookingIdOf(given, fn) {
    const at = need(fn);
    if (given !== undefined && given !== null) {
      const id = str(given);
      if (!id) throw invalid(fn, 'bookingId', 'type', 'bookingId must be a non-empty string');
      return id;
    }
    const booking = safe(() => at.store.get('booking.current'));
    if (isPlainObject(booking) && str(booking.id)) return /** @type {string} */ (str(booking.id));
    const intent = stateOf(at).intent;
    if (isPlainObject(intent) && str(intent.bookingId)) return String(intent.bookingId);
    throw invalid(
      fn,
      'bookingId',
      'required',
      'bookingId is required (there is no current booking)'
    );
  }

  /**
   * @param {unknown} given
   * @param {string} fn
   * @returns {string} the intent id: the given one, else the current intent's
   * @throws {ValidationError}
   */
  function intentIdOf(given, fn) {
    const at = need(fn);
    if (given !== undefined && given !== null) {
      const id = str(given);
      if (!id) throw invalid(fn, 'intentId', 'type', 'intentId must be a non-empty string');
      return id;
    }
    const intent = stateOf(at).intent;
    if (isPlainObject(intent) && str(intent.id)) return String(intent.id);
    throw invalid(fn, 'intentId', 'required', 'intentId is required (there is no current intent)');
  }

  /**
   * @param {unknown} params
   * @param {string} fn
   * @returns {Record<string, any>} `params` once it is an object naming a known method
   * @throws {ValidationError}
   */
  function methodParams(params, fn) {
    if (!isPlainObject(params)) {
      throw invalid(fn, 'params', 'required', 'params must be an object with a method');
    }
    if (!str(params.method)) throw invalid(fn, 'method', 'required', 'method is required');
    if (!METHOD_TYPES.has(params.method)) {
      throw invalid(fn, 'method', 'enum', `unknown payment method '${String(params.method)}'`);
    }
    return params;
  }

  // ── gateways ──

  /** @type {PaymentsPort['gateways']['register']} */
  function register(adapter) {
    if (!isObjectLike(adapter) || !str(adapter.name) || !isFn(adapter.load)) {
      throw new ConfigError(
        'payments.gateways.register: a gateway adapter must be { name, load(), mount?, tokenize?, confirm?, handleAction?, unmount? }',
        { details: { path: 'gateways' } }
      );
    }
    registry.set(/** @type {string} */ (str(adapter.name)), adapter);
  }

  /** @type {PaymentsPort['gateways']['get']} */
  function gateway(name) {
    const hit = registry.get(String(name));
    if (!hit) {
      throw new ConfigError(
        `payments: gateway '${String(name)}' is not registered — pass its adapter to createPayments({ gateways })`,
        { details: { path: 'gateways', gateway: name, registered: [...registry.keys()] } }
      );
    }
    return hit;
  }

  /** @param {unknown} intent @returns {GatewayAdapter|null} the adapter of the intent's gateway, when registered */
  function adapterOf(intent) {
    const name =
      isPlainObject(intent) && isPlainObject(intent.method) && str(intent.method.gateway);
    return (name && registry.get(name)) || null;
  }

  /**
   * The adapter that serves `element` (the one that mounted it, else the intent's gateway).
   * @param {unknown} intent
   * @param {unknown} element
   * @returns {GatewayAdapter}
   * @throws {ConfigError} when the gateway is not registered
   */
  function adapterFor(intent, element) {
    const owner = isObjectLike(element) ? mounted.get(element) : undefined;
    if (owner) return owner;
    const name =
      isPlainObject(intent) && isPlainObject(intent.method) && str(intent.method.gateway);
    return gateway(name || '');
  }

  /** @param {unknown} [intent] @returns {Record<string, unknown>} what adapters get in `load` / `mount` */
  function adapterContext(intent) {
    const prefs = a
      ? safe(() => /** @type {NonNullable<typeof a>} */ (a).store.get('prefs'))
      : null;
    /** @type {Record<string, unknown>} */
    const context = { payments: port };
    if (isPlainObject(intent)) {
      context.intent = intent;
      if (str(intent.clientSecret)) context.clientSecret = intent.clientSecret;
      if (isPlainObject(intent.amount)) context.amount = intent.amount;
    }
    const back = (isPlainObject(intent) && str(intent.returnUrl)) || returnUrl();
    if (back) context.returnUrl = back;
    if (isPlainObject(prefs)) {
      if (str(prefs.locale)) context.locale = prefs.locale;
      if (str(prefs.currency)) context.currency = prefs.currency;
    }
    return context;
  }

  /**
   * `adapter.load()` once per adapter (a failed load may be tried again).
   * @param {GatewayAdapter} adapter
   * @param {unknown} [intent]
   * @returns {Promise<void>}
   */
  function loaded(adapter, intent) {
    let pending = loads.get(adapter);
    if (!pending) {
      pending = Promise.resolve()
        .then(() => adapter.load(adapterContext(intent)))
        .then(
          () => undefined,
          (e) => {
            loads.delete(adapter);
            throw gatewayError(e);
          }
        );
      loads.set(adapter, pending);
    }
    return pending;
  }

  /** @returns {string|undefined} the configured return URL, else the current page */
  function returnUrl() {
    if (str(o.returnUrl)) return str(o.returnUrl);
    if (typeof window === 'undefined' || !window || !window.location) return undefined;
    return str(window.location.href);
  }

  /**
   * Full‑page navigation: the injected `navigate`, else `window.location.assign` (call time).
   * @param {string} url
   * @throws {UnsupportedError} outside a browser without an injected `navigate`
   */
  function navigateTo(url) {
    if (isFn(o.navigate)) {
      o.navigate(url);
      return;
    }
    const w = typeof window !== 'undefined' ? window : undefined;
    if (!w || !w.location || !isFn(w.location.assign)) {
      throw new UnsupportedError(
        'payments: cannot navigate outside a browser — pass navigate(url) to createPayments',
        { feature: 'payments.navigate' }
      );
    }
    w.location.assign(url);
  }

  /**
   * Mount the gateway's hosted payment element for `intent.method.gateway` (`adapter.load()` first).
   * Effects: dom · gateway script load.
   * @param {PaymentIntent} [intent]  default: the current intent
   * @param {HTMLElement|string} container  host element (or a selector)
   * @param {{ style?: object, fields?: object }} [mountOptions]
   * @returns {Promise<GatewayElement>}
   * @throws {ValidationError|ConfigError|UnsupportedError|PaymentError}
   */
  async function mount(intent, container, mountOptions = {}) {
    const target = isPlainObject(intent) ? intent : a ? stateOf(a).intent : null;
    if (!isPlainObject(target)) {
      throw invalid(
        'mount',
        'intent',
        'required',
        'an intent is required (there is no current one)'
      );
    }
    if (!isPlainObject(target.method) || !str(target.method.gateway)) {
      throw invalid('mount', 'intent.method.gateway', 'required', 'the intent names no gateway');
    }
    const adapter = gateway(target.method.gateway);
    if (!isFn(adapter.mount)) {
      throw new UnsupportedError(
        `payments.mount: gateway '${adapter.name}' has no hosted payment element`,
        { feature: `payments.gateway.${adapter.name}.mount` }
      );
    }
    const host = hostOf(container);
    if (!host) {
      throw invalid('mount', 'container', 'required', 'container must be an element or a selector');
    }
    await loaded(adapter, target);
    const given = isPlainObject(mountOptions) ? mountOptions : {};
    let element;
    try {
      element = await adapter.mount(host, { ...given, ...adapterContext(target) });
    } catch (e) {
      throw gatewayError(e);
    }
    if (!isObjectLike(element)) {
      throw new PaymentError(`Gateway '${adapter.name}' did not return a payment element`, {
        reason: 'gateway',
      });
    }
    mounted.set(element, adapter);
    return /** @type {GatewayElement} */ (element);
  }

  /**
   * Tokenize the instrument entered in a mounted element (gateways that tokenize before confirm).
   * The token is returned to the caller and never stored or logged. Effects: gateway network call.
   * @param {GatewayElement} element
   * @param {Address} [billing]
   * @returns {Promise<{ token: string, brand?: string, last4?: string }>}
   * @throws {ValidationError|UnsupportedError|PaymentError}
   */
  async function tokenize(element, billing) {
    if (!isObjectLike(element)) {
      throw invalid('tokenize', 'element', 'required', 'a mounted gateway element is required');
    }
    let adapter = mounted.get(element);
    if (!adapter) {
      const able = [...registry.values()].filter((g) => isFn(g.tokenize));
      if (able.length === 1) adapter = able[0];
    }
    if (!adapter) {
      throw invalid(
        'tokenize',
        'element',
        'unknown',
        'the element was not mounted by payments.mount'
      );
    }
    if (!isFn(adapter.tokenize)) {
      throw new UnsupportedError(
        `payments.tokenize: gateway '${adapter.name}' does not tokenize before confirm`,
        { feature: `payments.gateway.${adapter.name}.tokenize` }
      );
    }
    let result;
    try {
      result = await adapter.tokenize(/** @type {GatewayElement} */ (element), billing);
    } catch (e) {
      throw gatewayError(e);
    }
    if (!isObjectLike(result) || !str(result.token)) {
      throw new PaymentError(`Gateway '${adapter.name}' returned no token`, { reason: 'gateway' });
    }
    /** @type {{ token: string, brand?: string, last4?: string }} */
    const out = { token: /** @type {string} */ (str(result.token)) };
    if (str(result.brand)) out.brand = str(result.brand);
    if (str(result.last4)) out.last4 = String(result.last4).trim().slice(-4);
    return out;
  }

  /** @param {object} element unmount an element the port mounted (adapter failures are swallowed) */
  function unmount(element) {
    const adapter = mounted.get(element);
    mounted.delete(element);
    if (adapter && isFn(adapter.unmount)) {
      safe(() => /** @type {Function} */ (adapter.unmount)(element));
    }
  }

  // ── methods, quote, credits, EMI ──

  /**
   * Methods available for the booking's amount / currency / market, with fees and saved instruments
   * (cached per booking; `fresh: true` re‑fetches). Effects: net `GET /bookings/{id}/payment-methods`
   * · state `payment.methods`.
   * @param {string} [bookingId]
   * @param {{ fresh?: boolean }} [listOptions]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentMethod[]>}
   */
  async function methodsImpl(bookingId, listOptions = {}, opts) {
    const at = need('methods');
    const id = bookingIdOf(bookingId, 'methods');
    const fresh = isPlainObject(listOptions) && listOptions.fresh === true;
    const cached = stateOf(at).methods;
    if (!fresh && Array.isArray(cached) && at.methodsFor === id) return cached;
    const res = await at.http.get(at.endpoints.get('payments.methods', { id }), requestOpts(opts));
    const list = asList(unwrap(res), 'payment method list');
    if (live(at)) {
      at.methodsFor = id;
      commit(at, { methods: list }, 'methods');
    }
    return list;
  }

  /**
   * Payable total after surcharges, credits and FX for the chosen method. Effects: net
   * `POST /bookings/{id}/payment-quote` · state `payment.quote`, `payment.credits`.
   * @param {string|undefined} bookingId
   * @param {PaymentQuoteParams} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentQuote>}
   * @throws {ValidationError}
   */
  async function quoteImpl(bookingId, params, opts) {
    const at = need('quote');
    const id = bookingIdOf(bookingId, 'quote');
    const p = methodParams(params, 'quote');
    const res = await at.http.post(
      at.endpoints.get('payments.quote', { id }),
      pickDefined(p, QUOTE_KEYS),
      requestOpts(opts)
    );
    const quote = asQuote(unwrap(res));
    if (live(at)) {
      at.quoteFor = { bookingId: id, method: p.method };
      commit(at, { quote, credits: Array.isArray(quote.credits) ? quote.credits : [] }, 'quote');
    }
    return quote;
  }

  /**
   * @param {NonNullable<typeof a>} at
   * @param {string} id booking id
   * @param {PaymentQuote} quote
   * @param {string} action
   */
  function creditsChanged(at, id, quote, action) {
    if (!live(at)) return;
    const credits = Array.isArray(quote.credits) ? quote.credits : [];
    commit(at, { quote, credits }, action);
    emit(at, 'wallet:updated', { bookingId: id, reserved: credits, quote });
  }

  /**
   * Split part of the amount to stored value (wallet, points, gift card, voucher); the remainder
   * goes to the primary method. Effects: net `POST /bookings/{id}/credits` · state `payment.credits`,
   * `payment.quote` · emit `wallet:updated` (reserved balance).
   * @param {string|undefined} bookingId
   * @param {PaymentCreditsInput} credits
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentQuote>}
   * @throws {ValidationError} · `ApiError{code:'GIFT_CARD_INVALID'|'INSUFFICIENT_BALANCE'|'VOUCHER_NOT_APPLICABLE'}`
   */
  async function applyCreditsImpl(bookingId, credits, opts) {
    const at = need('credits.apply');
    const id = bookingIdOf(bookingId, 'credits.apply');
    if (!isPlainObject(credits)) {
      throw invalid('credits.apply', 'credits', 'required', 'credits must be an object');
    }
    /** @type {Record<string, unknown>} */
    const body = {};
    if (credits.wallet !== undefined && credits.wallet !== null) {
      const w = credits.wallet;
      if (w !== 'max' && !(isPlainObject(w) && str(w.amount) && str(w.currency))) {
        throw invalid('credits.apply', 'wallet', 'type', "wallet must be a Money or 'max'");
      }
      body.wallet = w;
    }
    if (credits.points !== undefined && credits.points !== null) {
      const n = credits.points;
      if (n !== 'max' && !(typeof n === 'number' && Number.isInteger(n) && n > 0)) {
        throw invalid(
          'credits.apply',
          'points',
          'type',
          "points must be a positive integer or 'max'"
        );
      }
      body.points = n;
    }
    for (const key of ['giftCardCode', 'voucherId']) {
      if (credits[key] === undefined || credits[key] === null) continue;
      if (!str(credits[key])) {
        throw invalid('credits.apply', key, 'type', `${key} must be a non-empty string`);
      }
      body[key] = str(credits[key]);
    }
    if (Object.keys(body).length === 0) {
      throw invalid(
        'credits.apply',
        'credits',
        'required',
        'one of wallet, points, giftCardCode or voucherId is required'
      );
    }
    if (at.quoteFor && at.quoteFor.bookingId === id) body.method = at.quoteFor.method;
    const res = await at.http.post(
      at.endpoints.get('payments.credits.apply', { id }),
      body,
      requestOpts(opts)
    );
    const quote = asQuote(unwrap(res));
    creditsChanged(at, id, quote, 'credits/apply');
    return quote;
  }

  /**
   * Release one kind of stored value from the booking. Effects: net `DELETE /bookings/{id}/credits`
   * · state `payment.credits`, `payment.quote` · emit `wallet:updated`.
   * @param {string|undefined} bookingId
   * @param {PaymentMethodType} type  `'ota_wallet'`, `'loyalty_points'`, `'gift_card'` or `'voucher'`
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentQuote>}
   * @throws {ValidationError}
   */
  async function removeCreditsImpl(bookingId, type, opts) {
    const at = need('credits.remove');
    const id = bookingIdOf(bookingId, 'credits.remove');
    if (!str(type)) throw invalid('credits.remove', 'type', 'required', 'type is required');
    const res = await at.http.delete(
      at.endpoints.get('payments.credits.remove', { id }),
      requestOpts(opts, { query: { type: str(type) } })
    );
    const quote = asQuote(unwrap(res));
    creditsChanged(at, id, quote, 'credits/remove');
    return quote;
  }

  /** @type {PaymentsPort['credits']['applied']} */
  function appliedCredits() {
    const credits = a ? stateOf(a).credits : null;
    return Array.isArray(credits) ? credits : [];
  }

  /**
   * EMI plans for the booking, optionally narrowed by card BIN / bank. Only the first 8 digits of
   * `bin` are ever sent. Effects: net `GET /bookings/{id}/emi-plans`.
   * @param {string} [bookingId]
   * @param {{ bin?: string, bank?: string }} [params]
   * @param {RequestOpts} [opts]
   * @returns {Promise<EmiPlan[]>}
   */
  async function emiPlansImpl(bookingId, params = {}, opts) {
    const at = need('emiPlans');
    const id = bookingIdOf(bookingId, 'emiPlans');
    const p = isPlainObject(params) ? params : {};
    /** @type {Record<string, string>} */
    const query = {};
    const bin = String(p.bin ?? '')
      .replace(/\D/g, '')
      .slice(0, 8);
    if (bin) query.bin = bin;
    if (str(p.bank)) query.bank = /** @type {string} */ (str(p.bank));
    const res = await at.http.get(
      at.endpoints.get('payments.emiPlans', { id }),
      requestOpts(opts, { query })
    );
    return asList(unwrap(res), 'EMI plan list');
  }

  // ── intents ──

  /**
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {'payments.waitForResult'|'payments.resumeAfterRedirect'} key
   * @param {RequestOpts} [opts]
   * @param {AbortSignal} [signal]
   * @returns {Promise<PaymentIntent>}
   */
  async function fetchIntent(at, id, key, opts, signal) {
    const extra = { cache: false, dedupe: false };
    const given = isPlainObject(opts) ? opts : {};
    if (signal) {
      /** @type {Record<string, unknown>} */ (extra).signal = combineSignals(given.signal, signal);
    }
    const res = await at.http.get(at.endpoints.get(key, { id }), requestOpts(opts, extra));
    return asIntent(unwrap(res));
  }

  /**
   * Create the server‑side intent for the quoted amount (after credits). Idempotent per booking +
   * method (+ quoted amount): the same call returns the same intent. Effects: net
   * `POST /bookings/{id}/payments` (with `Idempotency-Key`) · state `payment.intent`,
   * `payment.status` · storage `payment.intent.id`, `payment.returnState` · emit
   * `payment:intentCreated`.
   * @param {string|undefined} bookingId
   * @param {CreateIntentParams} params
   * @param {RequestOpts} [opts]
   * @param {{ retryOf?: string }} [internal]  set by `retry` so a new intent is created
   * @returns {Promise<PaymentIntent>}
   * @throws {ValidationError} · `PaymentError{reason:'method_unavailable'}` · `BookingError`
   */
  async function createIntentImpl(bookingId, params, opts, internal = {}) {
    const at = need('createIntent');
    const id = bookingIdOf(bookingId, 'createIntent');
    const p = methodParams(params, 'createIntent');
    const s = stateOf(at);
    const known = Array.isArray(s.methods) && at.methodsFor === id ? s.methods : null;
    const method = known ? known.find((m) => isPlainObject(m) && m.type === p.method) : undefined;
    if (known && (!method || method.available === false)) {
      const error = new PaymentError(
        (method && str(method.unavailableReason)) ||
          `Payment method '${p.method}' is not available for this booking`,
        {
          reason: 'method_unavailable',
          status: 422,
          details: { bookingId: id, method: p.method },
        }
      );
      commit(at, { error }, 'error');
      throw error;
    }
    const body = pickDefined(p, CREATE_KEYS);
    if (!str(body.gateway) && method && str(method.gateway)) body.gateway = method.gateway;
    if (!str(body.returnUrl)) {
      const back = returnUrl();
      if (back) body.returnUrl = back;
    }
    const given = isPlainObject(opts) ? opts : {};
    const quoted = at.quoteFor && at.quoteFor.bookingId === id ? s.quote : null;
    const key =
      given.idempotencyKey === true
        ? true
        : str(given.idempotencyKey) ||
          makeIdempotencyKey('payment-intent', {
            bookingId: id,
            method: body.method,
            gateway: body.gateway ?? null,
            savedMethodId: body.savedMethodId ?? null,
            emiPlanId: body.emiPlanId ?? null,
            currency: body.currency ?? null,
            amount: isPlainObject(quoted) ? (quoted.payable ?? null) : null,
            retryOf: internal.retryOf ?? null,
          });
    const flight = typeof key === 'string' ? at.creating.get(key) : undefined;
    if (flight) return flight;
    const run = (async () => {
      let res;
      try {
        res = await at.http.post(
          at.endpoints.get('payments.createIntent', { id }),
          body,
          requestOpts(opts, { idempotencyKey: key })
        );
      } catch (e) {
        const error = /** @type {SdkError} */ (isSdkError(e) ? e : wrap(e));
        if (!isAbort(error)) commit(at, { error }, 'error');
        throw error;
      }
      const intent = asIntent(unwrap(res));
      if (!live(at)) return intent;
      at.announced = '';
      track(at, intent, 'intent/created');
      if (!TERMINAL.has(intent.status)) persist(at, intent);
      emit(at, 'payment:intentCreated', { intent });
      // An idempotent replay may hand back an intent that already failed or was cancelled.
      if (intent.status === 'failed' || intent.status === 'cancelled') {
        return settle(at, intent, 'intent/created');
      }
      announce(at, intent);
      return intent;
    })();
    if (typeof key === 'string') {
      at.creating.set(key, run);
      const done = () => {
        if (at.creating.get(key) === run) at.creating.delete(key);
      };
      run.then(done, done);
    }
    return run;
  }

  /**
   * `POST /payments/{id}/confirm` and the bookkeeping of its answer.
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {Record<string, unknown>} body
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   */
  async function confirmServer(at, id, body, opts) {
    let res;
    try {
      res = await at.http.post(
        at.endpoints.get('payments.confirm', { id }),
        body,
        // One key per attempt: automatic retries of this very call are safe, a later confirm of the
        // same intent (after a challenge) is a new request.
        requestOpts(opts, { idempotencyKey: `payment-confirm-${uuid()}` })
      );
    } catch (e) {
      throw flowError(at, id, e);
    }
    const intent = asIntent(unwrap(res));
    if (!live(at)) return intent;
    return settle(at, intent, 'intent/confirmed');
  }

  /**
   * Submit the instrument: a gateway token, a mounted element (confirmed or tokenized by its
   * adapter first), a UPI address, a bank, a wallet, or the proof a gateway handed back. Resolves
   * with status `processing | requires_action | succeeded`. Effects: net
   * `POST /payments/{id}/confirm` (and / or the gateway's own confirm) · state `payment.intent` ·
   * emit `payment:processing | payment:actionRequired | payment:succeeded` (`payment:failed` on a
   * decline).
   * @param {string} [intentId]
   * @param {ConfirmParams} [params]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   * @throws {ValidationError|PaymentError}
   */
  async function confirmImpl(intentId, params = {}, opts) {
    const at = need('confirm');
    const id = intentIdOf(intentId, 'confirm');
    if (params !== undefined && params !== null && !isPlainObject(params)) {
      throw invalid('confirm', 'params', 'type', 'params must be an object');
    }
    const p = params || {};
    if (p.upiFlow !== undefined && p.upiFlow !== 'collect' && p.upiFlow !== 'intent') {
      throw invalid('confirm', 'upiFlow', 'enum', "upiFlow must be 'collect' or 'intent'");
    }
    const body = pickDefined(p, CONFIRM_KEYS);
    const element = p.element;
    if (isObjectLike(element) && body.token === undefined && body.gatewayPayload === undefined) {
      const current = stateOf(at).intent;
      /** @type {PaymentIntent|null} */
      let intent = isPlainObject(current) && current.id === id ? current : null;
      // The gateway needs the whole intent (client secret, gateway name): fetch one that is not current.
      if (!intent) intent = await fetchIntent(at, id, 'payments.waitForResult', opts);
      const adapter = adapterFor(intent, element);
      if (isFn(adapter.confirm)) {
        let result;
        try {
          await loaded(adapter, intent);
          result = await adapter.confirm(intent, /** @type {GatewayElement} */ (element));
        } catch (e) {
          throw flowError(at, id, gatewayError(e));
        }
        const status = gatewayStatus(result);
        if (status === 'failed' || status === 'cancelled') {
          const payload =
            isObjectLike(result) && isObjectLike(result.payload) ? result.payload : {};
          throw flowError(
            at,
            id,
            status === 'cancelled'
              ? cancelledError(intent)
              : new PaymentError(str(payload.message) || 'The gateway declined the payment', {
                  reason: reasonOf(payload.code || payload.reason || 'declined'),
                  details: { intentId: id, gateway: adapter.name },
                })
          );
        }
        body.gatewayPayload =
          isObjectLike(result) && isObjectLike(result.payload) ? result.payload : { status };
      } else if (isFn(adapter.tokenize)) {
        body.token = (await tokenize(/** @type {GatewayElement} */ (element))).token;
      } else {
        throw new UnsupportedError(
          `payments.confirm: gateway '${adapter.name}' can neither confirm nor tokenize an element`,
          { feature: `payments.gateway.${adapter.name}.confirm` }
        );
      }
    }
    return confirmServer(at, id, body, opts);
  }

  // ── waiting for the result ──

  /**
   * Stop every poller, countdown and rendered action of an attachment.
   * @param {NonNullable<typeof a>} at
   * @param {unknown} error  what pending `waitForResult` promises reject with
   */
  function stopAll(at, error) {
    for (const wait of [...at.waits.values()]) wait.stop(error);
    at.waits.clear();
    for (const cleanup of [...at.cleanups]) safe(cleanup);
    at.cleanups.clear();
  }

  /**
   * Poll one intent until it is terminal. One poller per intent id: a second caller shares it.
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {number} timeoutMs
   * @param {number} intervalMs
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   */
  function poll(at, id, timeoutMs, intervalMs, opts) {
    const running = at.waits.get(id);
    if (running) return running.promise;
    /** @type {unknown} */
    let timer = null;
    /** @type {unknown} */
    let deadline = null;
    let busy = false;
    let overdue = false;
    let done = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    /** @type {(intent: PaymentIntent) => void} */
    let resolveFn = () => {};
    /** @type {(error: unknown) => void} */
    let rejectFn = () => {};
    /** @type {Promise<PaymentIntent>} */
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    /** @param {() => void} outcome */
    const finish = (outcome) => {
      if (done) return;
      done = true;
      if (timer !== null) at.timers.clearTimeout(timer);
      if (deadline !== null) at.timers.clearTimeout(deadline);
      timer = deadline = null;
      if (at.waits.get(id) === entry) at.waits.delete(id);
      outcome();
      // Release a request still in flight (a stopped poller must not keep the network busy).
      if (busy && controller) safe(() => controller.abort());
    };
    const timedOut = () =>
      finish(() =>
        rejectFn(
          new TimeoutError(`Payment ${id} did not reach a final status within ${timeoutMs} ms`, {
            timeoutMs,
            details: { intentId: id },
          })
        )
      );
    const schedule = () => {
      timer = at.timers.setTimeout(() => {
        timer = null;
        step();
      }, intervalMs);
    };
    const step = async () => {
      if (done) return;
      busy = true;
      let intent;
      try {
        intent = await fetchIntent(
          at,
          id,
          'payments.waitForResult',
          opts,
          controller ? controller.signal : undefined
        );
      } catch (e) {
        busy = false;
        if (done) return;
        const error = /** @type {SdkError} */ (isSdkError(e) ? e : wrap(e));
        // A transient failure of one poll is not the result of the payment: keep polling.
        if (!isAbort(error) && error.retryable === true) {
          if (overdue) timedOut();
          else schedule();
          return;
        }
        finish(() => rejectFn(error));
        return;
      }
      busy = false;
      if (done) return;
      if (!live(at)) {
        finish(() =>
          rejectFn(new AbortError('The payments port was detached', { reason: 'destroyed' }))
        );
        return;
      }
      try {
        const settled = settle(at, intent, 'intent/polled');
        if (settled.status === 'succeeded') {
          finish(() => resolveFn(settled));
          return;
        }
      } catch (e) {
        finish(() => rejectFn(e));
        return;
      }
      if (overdue) timedOut();
      else schedule();
    };
    const entry = {
      promise,
      stop: (/** @type {unknown} */ error) => finish(() => rejectFn(error)),
    };
    at.waits.set(id, entry);
    if (Number.isFinite(timeoutMs)) {
      deadline = at.timers.setTimeout(
        () => {
          deadline = null;
          overdue = true;
          // A poll in flight is allowed to finish: its answer decides between result and timeout.
          if (!busy) timedOut();
        },
        Math.min(timeoutMs, MAX_TIMER_MS)
      );
    }
    step();
    return promise;
  }

  /**
   * Poll until the intent is terminal: resolves on `succeeded`, rejects with `PaymentError` on
   * `failed` / `cancelled` and with `TimeoutError` after `timeoutMs` (the status then stays as it
   * was). Effects: net `GET /payments/{id}` ×n · state `payment.intent`, `payment.status` · timer ·
   * emit `payment:succeeded | payment:failed | payment:cancelled`.
   * @param {string} [intentId]
   * @param {{ timeoutMs?: number, intervalMs?: number }} [waitOptions]  defaults `180000` / the
   *   port's `pollIntervalMs`
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   * @throws {ValidationError|PaymentError|TimeoutError}
   */
  async function waitImpl(intentId, waitOptions = {}, opts) {
    const at = need('waitForResult');
    const id = intentIdOf(intentId, 'waitForResult');
    const w = isPlainObject(waitOptions) ? waitOptions : {};
    const timeoutMs = w.timeoutMs === undefined ? DEFAULT_WAIT_MS : w.timeoutMs;
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs <= 0) {
      throw invalid('waitForResult', 'timeoutMs', 'type', 'timeoutMs must be a positive number');
    }
    const intervalMs = w.intervalMs === undefined ? pollIntervalMs : w.intervalMs;
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw invalid('waitForResult', 'intervalMs', 'type', 'intervalMs must be a positive number');
    }
    try {
      return await poll(at, id, timeoutMs, intervalMs, opts);
    } catch (e) {
      if (live(at) && !isAbort(e) && !(e instanceof PaymentError))
        commit(at, { error: e }, 'error');
      throw e;
    }
  }

  // ── customer actions ──

  /**
   * Render a 3‑DS challenge (`url` or `html`) as an iframe into the host.
   * @param {NonNullable<typeof a>} at
   * @param {any} host
   * @param {PaymentAction} action
   * @returns {() => void} remove it
   */
  function renderFrame(at, host, action) {
    const doc = documentOf(host);
    const url = safeWebUrl(action.url);
    const html = str(action.html);
    if (!doc || (!url && !html)) {
      throw new PaymentError('The payment needs an authentication step that cannot be displayed', {
        reason: 'requires_action',
        details: { actionType: action.type },
      });
    }
    const frame = doc.createElement('iframe');
    frame.className = 'wf-payment-action__frame';
    frame.setAttribute('title', 'Payment authentication');
    frame.setAttribute('data-wf-payment-action', String(action.type));
    if (url) frame.setAttribute('src', url);
    else frame.setAttribute('srcdoc', /** @type {string} */ (html));
    host.appendChild(frame);
    const remove = () => {
      detachNode(frame);
      at.cleanups.delete(remove);
    };
    at.cleanups.add(remove);
    return remove;
  }

  /**
   * Render a UPI intent step (QR image or payload, deep link, countdown) into the host.
   * @param {NonNullable<typeof a>} at
   * @param {any} host
   * @param {PaymentAction} action
   * @returns {{ remove: () => void, tick: (remainingMs: number) => void }}
   */
  function renderUpi(at, host, action) {
    const doc = documentOf(host);
    if (!doc) return { remove: () => {}, tick: () => {} };
    const box = doc.createElement('div');
    box.className = 'wf-payment-action wf-payment-action--upi';
    box.setAttribute('data-wf-payment-action', String(action.type));
    const qr = str(action.qr);
    if (qr && /^(https?:\/\/|data:image\/)/i.test(qr)) {
      const image = doc.createElement('img');
      image.className = 'wf-payment-action__qr';
      image.setAttribute('alt', 'UPI QR code');
      image.setAttribute('src', qr);
      box.appendChild(image);
    } else if (qr) {
      // A raw UPI payload: the UI layer draws the code from this attribute.
      box.setAttribute('data-qr', qr);
    }
    const link = safeDeepLink(action.deepLink);
    if (link) {
      const anchor = doc.createElement('a');
      anchor.className = 'wf-payment-action__link';
      anchor.setAttribute('href', link);
      anchor.setAttribute('rel', 'noopener');
      anchor.textContent = 'Open your UPI app';
      box.appendChild(anchor);
    }
    const timer = doc.createElement('span');
    timer.className = 'wf-payment-action__countdown';
    timer.setAttribute('role', 'timer');
    box.appendChild(timer);
    host.appendChild(box);
    const remove = () => {
      detachNode(box);
      at.cleanups.delete(remove);
    };
    at.cleanups.add(remove);
    return {
      remove,
      tick: (remainingMs) => {
        timer.textContent = clock(remainingMs);
      },
    };
  }

  /**
   * Count down to `action.expiresAt`: `payment.action.remainingMs` is refreshed every second while
   * that action is the current one. No expiry → no timer.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentAction} action
   * @param {(remainingMs: number) => void} [onTick]
   * @returns {() => void} stop
   */
  function countdown(at, action, onTick) {
    const until = expiryOf(action);
    if (until === null) return () => {};
    /** @type {unknown} */
    let handle = null;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (handle !== null) at.timers.clearInterval(handle);
      handle = null;
      at.cleanups.delete(stop);
    };
    const tick = () => {
      if (stopped) return;
      const remainingMs = Math.max(0, until - at.now());
      const current = stateOf(at).action;
      if (sameAction(current, action)) {
        commit(at, { action: { ...current, remainingMs } }, 'action/countdown');
      }
      if (onTick) safe(() => onTick(remainingMs));
      if (remainingMs === 0) stop();
    };
    handle = at.timers.setInterval(tick, COUNTDOWN_STEP_MS);
    at.cleanups.add(stop);
    tick();
    return stop;
  }

  /**
   * `waitForResult` bounded by the action's expiry (when it has one).
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @param {PaymentAction} action
   * @returns {Promise<PaymentIntent>}
   */
  async function waitForAction(at, intent, action) {
    const until = expiryOf(action);
    const timeoutMs = until === null ? DEFAULT_WAIT_MS : Math.max(1, until - at.now());
    try {
      return await waitImpl(intent.id, { timeoutMs }, undefined);
    } catch (e) {
      if (until !== null && e instanceof TimeoutError && live(at)) {
        const error = new PaymentError('The payment request expired before it was completed', {
          reason: 'expired',
          cause: e,
          details: { intentId: intent.id, actionType: action.type },
        });
        // The deadline may beat the last tick of the countdown: the action is out of time either way.
        const shown = stateOf(at).action;
        if (sameAction(shown, action)) {
          commit(at, { action: { ...shown, remainingMs: 0 } }, 'action/expired');
        }
        failed(at, intent, error);
        throw error;
      }
      throw e;
    }
  }

  /**
   * Drive `intent.action`, then continue to `waitForResult`: `redirect` persists the state, emits
   * `payment:redirecting` and navigates (resolving with the still pending intent; `onRedirect`
   * returning `false` suppresses the navigation and polls instead); `iframe` / `native_sdk` go to
   * the gateway adapter's `handleAction(action, container|null)`, or — for an iframe — are rendered
   * into `container`; `upi_collect` / `upi_intent` / `otp` / `poll` are watched by the SDK with a
   * countdown from `action.expiresAt` (`payment.action.remainingMs`; a UPI intent is rendered into
   * `container`, or its deep link opened). Effects: dom (iframe / QR) · nav · storage
   * `payment.returnState` · state `payment.action` · timer · emit `payment:actionRequired`,
   * `payment:redirecting` and the outcome's event.
   * @param {PaymentIntent} [intent]  default: the current intent
   * @param {PaymentsUi} [ui]
   * @param {number} [round]  internal: nested action rounds so far
   * @returns {Promise<PaymentIntent>}
   * @throws {ValidationError|PaymentError|TimeoutError}
   */
  async function handleActionImpl(intent, ui = {}, round = 0) {
    const at = need('handleAction');
    const target = isPlainObject(intent) ? intent : stateOf(at).intent;
    if (!isPlainObject(target) || !str(target.id)) {
      throw invalid('handleAction', 'intent', 'required', 'an intent is required (no current one)');
    }
    const current = /** @type {PaymentIntent} */ (/** @type {unknown} */ (target));
    const u = isPlainObject(ui) ? ui : {};
    if (TERMINAL.has(current.status)) return settle(at, current, 'intent/action');
    const action =
      current.status === 'requires_action' && isPlainObject(current.action) ? current.action : null;
    if (!action) return waitImpl(current.id, {}, undefined);
    track(at, current, 'intent/action');
    announce(at, current);
    const adapter = adapterOf(current);
    const host = hostOf(u.container);

    if (action.type === 'redirect') {
      const url = safeWebUrl(action.url);
      if (!url) {
        throw flowError(
          at,
          current.id,
          new PaymentError('The gateway asked for a redirect without a usable URL', {
            reason: 'gateway',
            details: { intentId: current.id },
          })
        );
      }
      persist(at, current);
      emit(at, 'payment:redirecting', { intent: current, url });
      if (isFn(u.onRedirect) && u.onRedirect(url) === false) {
        // The host opened the page itself (popup, webview): keep watching the result.
        return waitForAction(at, current, action);
      }
      navigateTo(url);
      return current;
    }

    if (adapter && isFn(adapter.handleAction) && !WATCHED_ACTIONS.includes(action.type)) {
      let result;
      try {
        await loaded(adapter, current);
        result = await adapter.handleAction(action, host);
      } catch (e) {
        const error = gatewayError(e);
        if (!isAbort(error)) failed(at, current, error);
        throw error;
      }
      const status = gatewayStatus(result);
      if (status === 'failed' || status === 'cancelled') {
        const error =
          status === 'cancelled'
            ? cancelledError(current)
            : new PaymentError('The payment could not be authenticated', {
                reason: 'authentication_failed',
                details: { intentId: current.id, gateway: adapter.name },
              });
        failed(at, current, error);
        throw error;
      }
      if (isObjectLike(result) && isObjectLike(result.payload)) {
        const next = await confirmServer(at, current.id, { gatewayPayload: result.payload });
        if (next.status === 'succeeded') return next;
        if (next.status === 'requires_action' && round < MAX_ACTION_ROUNDS) {
          return handleActionImpl(next, u, round + 1);
        }
      }
      return waitForAction(at, current, action);
    }

    if (action.type === 'iframe') {
      if (!host) {
        const error = new PaymentError(
          'The payment needs an authentication step: pass a container or register a gateway adapter that handles it',
          { reason: 'requires_action', details: { intentId: current.id, actionType: action.type } }
        );
        commit(at, { error }, 'error');
        throw error;
      }
      const remove = renderFrame(at, host, action);
      try {
        return await waitForAction(at, current, action);
      } finally {
        remove();
      }
    }

    if (action.type === 'native_sdk') {
      const error = new PaymentError(
        'The payment needs a native wallet SDK that no registered gateway adapter provides',
        { reason: 'requires_action', details: { intentId: current.id, actionType: action.type } }
      );
      commit(at, { error }, 'error');
      throw error;
    }

    // upi_collect / upi_intent / otp / poll: the customer acts elsewhere, the SDK watches.
    /** @type {{ remove: () => void, tick: (ms: number) => void }|null} */
    let view = null;
    if (action.type === 'upi_intent') {
      if (host) {
        view = renderUpi(at, host, action);
      } else {
        const link = safeDeepLink(action.deepLink);
        if (link && !(isFn(u.onRedirect) && u.onRedirect(link) === false)) {
          // Hand over to the UPI app; outside a browser there is nothing to open.
          safe(() => navigateTo(link));
        }
      }
    }
    const stop = countdown(at, action, view ? view.tick : undefined);
    try {
      return await waitForAction(at, current, action);
    } finally {
      stop();
      if (view) view.remove();
    }
  }

  // ── pipelines ──

  /**
   * The booking step after a successful payment: `ui.onPaid`, else the port's `onPaid`, else the
   * attachment's, else the current booking of the store when it is the one that was paid.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @param {unknown} hook
   * @returns {Promise<Booking|null>}
   */
  async function bookingAfter(at, intent, hook) {
    const fn = isFn(hook) ? hook : isFn(o.onPaid) ? o.onPaid : at.onPaid;
    if (fn) return (await fn(intent)) ?? null;
    const booking = safe(() => at.store.get('booking.current'));
    return isPlainObject(booking) && booking.id === intent.bookingId
      ? /** @type {Booking} */ (/** @type {unknown} */ (booking))
      : null;
  }

  /**
   * Convenience pipeline: `quote → createIntent → (mount / tokenize) → confirm → handleAction →
   * waitForResult → onPaid`. `params` carries the `createIntent` and the `confirm` parameters; a
   * mounted `element` is tokenized first when its gateway tokenizes before confirm, and when no
   * instrument at all is given but `ui.container` is, the gateway's own checkout is mounted there
   * to collect one (and unmounted afterwards). Resolves
   * `{ intent, booking }`; after a full‑page redirect it resolves with the pending intent and
   * `booking: null` (the page is leaving — continue with `resumeAfterRedirect`). Without an
   * `onPaid` callback `booking` is the store's current booking, or `null`. Effects: union of the
   * steps.
   * @param {string|undefined} bookingId
   * @param {CreateIntentParams & ConfirmParams} params
   * @param {PaymentsUi} [ui]
   * @param {{ retryOf?: string }} [internal]
   * @returns {Promise<PaymentResult>}
   * @throws {ValidationError|PaymentError|TimeoutError} · whatever `onPaid` rejects with
   */
  async function payImpl(bookingId, params, ui, internal = {}) {
    const at = need('pay');
    const id = bookingIdOf(bookingId, 'pay');
    const p = methodParams(params, 'pay');
    const u = isPlainObject(ui) ? ui : {};
    let intent;
    try {
      await quoteImpl(id, pickDefined(p, ['method', 'savedMethodId', 'emiPlanId', 'currency']));
      intent = await createIntentImpl(
        id,
        /** @type {CreateIntentParams} */ (p),
        undefined,
        internal
      );
      if (intent.status === 'requires_confirmation' || intent.status === 'requires_method') {
        /** @type {Record<string, any>} */
        const instrument = pickDefined(p, CONFIRM_KEYS);
        let element = isObjectLike(p.element) ? p.element : null;
        /** An element this pipeline mounted itself (and unmounts when the gateway is done). */
        let own = null;
        const collector = adapterOf(intent);
        if (
          !element &&
          !str(p.savedMethodId) &&
          !INSTRUMENT_KEYS.some((key) => instrument[key] !== undefined) &&
          hostOf(u.container) &&
          collector &&
          isFn(collector.mount) &&
          (isFn(collector.confirm) || isFn(collector.tokenize))
        ) {
          // No instrument at all: the gateway's own checkout (popup, buttons) collects it.
          own = await mount(intent, u.container);
          element = own;
        }
        try {
          if (element && instrument.token === undefined) {
            const adapter = adapterFor(intent, element);
            if (!isFn(adapter.confirm) && isFn(adapter.tokenize)) {
              instrument.token = (await tokenize(element, p.billingAddress)).token;
            } else {
              instrument.element = element;
            }
          }
          intent = await confirmImpl(intent.id, instrument);
        } finally {
          if (own) unmount(own);
        }
      }
      if (intent.status === 'requires_action') {
        intent = await handleActionImpl(intent, u);
        // A full-page redirect is under way: the page is leaving, nothing more to wait for here.
        if (intent.status === 'requires_action') {
          return { intent, booking: /** @type {any} */ (null) };
        }
      }
      if (!TERMINAL.has(intent.status)) intent = await waitImpl(intent.id);
    } catch (e) {
      // Whatever step failed, the pipeline's error is readable from the slice.
      if (live(at) && !isAbort(e) && stateOf(at).error !== e) commit(at, { error: e }, 'error');
      throw e;
    }
    const booking = await bookingAfter(at, intent, u.onPaid);
    return { intent, booking: /** @type {Booking} */ (booking) };
  }

  /**
   * New intent after a failure: same as `pay`, but it first checks the booking is still payable
   * (fresh `methods`), cancels a previous intent that is still open and keeps the credits already
   * applied. Effects: as `pay`, plus net `GET /bookings/{id}/payment-methods` and possibly
   * `POST /payments/{id}/cancel`.
   * @param {string|undefined} bookingId
   * @param {CreateIntentParams & ConfirmParams} params
   * @param {PaymentsUi} [ui]
   * @returns {Promise<PaymentResult>}
   * @throws {ValidationError|PaymentError|TimeoutError} · `BookingError` (no longer payable) ·
   *   `ConflictError` (a payment is still processing)
   */
  async function retryImpl(bookingId, params, ui) {
    const at = need('retry');
    const id = bookingIdOf(bookingId, 'retry');
    const p = methodParams(params, 'retry');
    const last = stateOf(at).intent;
    const previous = isPlainObject(last) && last.bookingId === id ? last : null;
    if (previous && previous.status === 'processing') {
      throw new ConflictError('A payment for this booking is still being processed', {
        code: 'PAYMENT_IN_PROGRESS',
        retryable: true,
        details: { intentId: previous.id, bookingId: id },
      });
    }
    if (previous && !TERMINAL.has(previous.status)) {
      try {
        await cancelImpl(previous.id);
      } catch (e) {
        log(at, 'debug', 'payments.retry: the previous intent could not be cancelled', {
          intentId: previous.id,
          error: e,
        });
      }
    }
    await methodsImpl(id, { fresh: true });
    commit(at, { error: null, action: null }, 'retry');
    return payImpl(id, /** @type {any} */ (p), ui, {
      retryOf: previous ? String(previous.id) : uuid(),
    });
  }

  /**
   * What a page load could resume: the persisted intent id, else one named by the return URL.
   * Synchronous and network‑free, so a page with nothing to resume costs nothing.
   * @param {NonNullable<typeof a>} at
   * @param {Record<string, any>} resumeOptions
   * @returns {{ id: string, params: Record<string, string|string[]> }|null}
   */
  function resumable(at, resumeOptions) {
    const params =
      resumeOptions.url !== undefined ? paramsOf(resumeOptions.url) : safe(currentUrlParams) || {};
    let id = str(read(at, KEYS.intentId));
    for (const name of INTENT_PARAMS) {
      if (id) break;
      const value = params[name];
      id = str(Array.isArray(value) ? value[0] : value);
    }
    return id ? { id, params } : null;
  }

  /**
   * @param {{ id: string, params: Record<string, string|string[]> }} found
   * @param {Record<string, any>} resumeOptions
   * @param {RequestOpts} [opts]
   * @returns {Promise<(PaymentResult & { state?: object }) | null>}
   */
  async function resumeImpl(found, resumeOptions, opts) {
    const at = need('resumeAfterRedirect');
    const { id, params } = found;
    const record = read(at, KEYS.returnState);
    /** @type {Record<string, unknown>|undefined} */
    let restored;
    if (
      isPlainObject(record) &&
      isPlainObject(record.slices) &&
      (!str(record.intentId) || record.intentId === id)
    ) {
      try {
        at.store.restore({ slices: record.slices });
        restored = record.slices;
      } catch (e) {
        log(at, 'warn', 'payments: the saved checkout state could not be restored', { error: e });
      }
    }
    safe(() => at.storage.remove(KEYS.returnState));

    let intent;
    try {
      intent = await fetchIntent(at, id, 'payments.resumeAfterRedirect', opts);
    } catch (e) {
      if (e instanceof NotFoundError) {
        forget(at);
        return null;
      }
      const error = /** @type {SdkError} */ (isSdkError(e) ? e : wrap(e));
      if (live(at) && !isAbort(error)) commit(at, { error }, 'error');
      throw error;
    }
    if (!live(at)) return null;

    // Let the gateway adapter read what the gateway appended to the return URL.
    /** @type {Record<string, string|string[]>} */
    const returned = {};
    for (const [name, value] of Object.entries(params)) {
      if (!INTENT_PARAMS.includes(name)) returned[name] = value;
    }
    const adapter = adapterOf(intent);
    if (
      intent.status === 'requires_action' &&
      isPlainObject(intent.action) &&
      adapter &&
      isFn(adapter.handleAction) &&
      Object.keys(returned).length > 0
    ) {
      try {
        await loaded(adapter, intent);
        const result = await adapter.handleAction(
          /** @type {PaymentAction} */ ({
            ...intent.action,
            params: {
              ...(isPlainObject(intent.action.params) ? intent.action.params : {}),
              returnParams: returned,
            },
          }),
          /** @type {any} */ (null)
        );
        if (isObjectLike(result) && isObjectLike(result.payload)) {
          intent = await confirmServer(at, id, { gatewayPayload: result.payload }, opts);
        }
      } catch (e) {
        if (e instanceof PaymentError) throw e;
        log(at, 'warn', 'payments: the gateway adapter could not process the return URL', {
          gateway: adapter.name,
          error: e,
        });
      }
    }

    let final = settle(at, intent, 'intent/resumed');
    if (final.status !== 'succeeded') {
      /** @type {{ timeoutMs?: number }} */
      const wait = {};
      if (resumeOptions.timeoutMs !== undefined) wait.timeoutMs = resumeOptions.timeoutMs;
      final = await waitImpl(id, wait, opts);
    }
    const booking = await bookingAfter(at, final, resumeOptions.onPaid);
    /** @type {PaymentResult & { state?: object }} */
    const out = { intent: final, booking: /** @type {Booking} */ (booking) };
    if (restored) out.state = restored;
    return out;
  }

  /**
   * Abort an unconfirmed / awaiting‑action intent (e.g. the customer closed the UPI prompt); a
   * pending `waitForResult` of that intent rejects with `PaymentError{reason:'cancelled'}`.
   * Effects: net `POST /payments/{id}/cancel` · state `payment.intent`, `payment.status` · storage
   * remove · emit `payment:cancelled`.
   * @param {string} [intentId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   */
  async function cancelImpl(intentId, opts) {
    const at = need('cancel');
    const id = intentIdOf(intentId, 'cancel');
    const res = await at.http.post(
      at.endpoints.get('payments.cancel', { id }),
      undefined,
      requestOpts(opts, { idempotencyKey: makeIdempotencyKey('payment-cancel', id) })
    );
    const data = unwrap(res);
    const current = stateOf(at).intent;
    /** @type {Record<string, any>} */
    let intent;
    if (isPlainObject(data) && str(data.id) && str(data.status)) {
      intent = data;
    } else {
      // `204 No Content`: the backend only acknowledged it.
      intent = {
        ...(isPlainObject(current) && current.id === id ? current : { id }),
        status: 'cancelled',
      };
      delete intent.action;
    }
    const cancelled = /** @type {PaymentIntent} */ (/** @type {unknown} */ (intent));
    if (live(at)) {
      const error = cancelled.status === 'cancelled' ? cancelledError(cancelled) : null;
      track(at, cancelled, 'intent/cancelled');
      announce(at, cancelled);
      const wait = at.waits.get(id);
      if (wait && error) wait.stop(error);
    }
    return cancelled;
  }

  // ── saved instruments, receipt, refunds ──

  /**
   * @param {{ fresh?: boolean }} [listOptions]
   * @param {RequestOpts} [opts]
   * @returns {Promise<SavedMethod[]>}
   */
  async function listSavedImpl(listOptions = {}, opts) {
    const at = need('savedMethods.list');
    const fresh = isPlainObject(listOptions) && listOptions.fresh === true;
    const cached = stateOf(at).savedMethods;
    if (!fresh && Array.isArray(cached)) return cached;
    const res = await at.http.get(
      at.endpoints.get('payments.savedMethods.list'),
      requestOpts(opts)
    );
    const list = asList(unwrap(res), 'saved payment method list');
    commit(at, { savedMethods: list }, 'savedMethods/list');
    return list;
  }

  /**
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   */
  async function removeSavedImpl(id, opts) {
    const at = need('savedMethods.remove');
    if (!str(id)) throw invalid('savedMethods.remove', 'id', 'required', 'id is required');
    await at.http.delete(
      at.endpoints.get('payments.savedMethods.remove', { id: /** @type {string} */ (str(id)) }),
      requestOpts(opts)
    );
    const cached = stateOf(at).savedMethods;
    if (Array.isArray(cached)) {
      commit(
        at,
        { savedMethods: cached.filter((m) => !(isPlainObject(m) && m.id === str(id))) },
        'savedMethods/remove'
      );
    }
  }

  /**
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   */
  async function setDefaultSavedImpl(id, opts) {
    const at = need('savedMethods.setDefault');
    if (!str(id)) throw invalid('savedMethods.setDefault', 'id', 'required', 'id is required');
    const res = await at.http.post(
      at.endpoints.get('payments.savedMethods.setDefault', {
        id: /** @type {string} */ (str(id)),
      }),
      undefined,
      requestOpts(opts)
    );
    const data = unwrap(res);
    const cached = stateOf(at).savedMethods;
    if (Array.isArray(data)) {
      commit(at, { savedMethods: data }, 'savedMethods/setDefault');
    } else if (Array.isArray(cached)) {
      commit(
        at,
        {
          savedMethods: cached.map((m) =>
            isPlainObject(m) ? { ...m, isDefault: m.id === str(id) } : m
          ),
        },
        'savedMethods/setDefault'
      );
    }
  }

  /**
   * Receipt document of a booking. Effects: net `GET /bookings/{id}/receipt`.
   * @param {string} [bookingId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Document>}
   */
  async function receiptImpl(bookingId, opts) {
    const at = need('receipt');
    const id = bookingIdOf(bookingId, 'receipt');
    const res = await at.http.get(at.endpoints.get('payments.receipt', { id }), requestOpts(opts));
    const data = unwrap(res);
    if (!isPlainObject(data) || !str(data.type)) throw malformed('receipt');
    return /** @type {Document} */ (/** @type {unknown} */ (data));
  }

  /**
   * Refunds of a booking. Effects: net `GET /bookings/{id}/refunds` · state `trips.refunds` (only
   * when the `trips` slice exists: the booking's entries are replaced in an array, or set under
   * the booking id in a map).
   * @param {string} [bookingId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Refund[]>}
   */
  async function refundsImpl(bookingId, opts) {
    const at = need('refunds');
    const id = bookingIdOf(bookingId, 'refunds');
    const res = await at.http.get(at.endpoints.get('payments.refunds', { id }), requestOpts(opts));
    const list = asList(unwrap(res), 'refund list');
    if (live(at) && safe(() => at.store.hasSlice('trips')) === true) {
      safe(() =>
        at.store.set(
          'trips',
          (/** @type {any} */ s) => {
            if (!isPlainObject(s)) return s;
            if (Array.isArray(s.refunds)) {
              const others = s.refunds.filter((r) => !(isPlainObject(r) && r.bookingId === id));
              return { ...s, refunds: [...others, ...list] };
            }
            if (isPlainObject(s.refunds)) return { ...s, refunds: { ...s.refunds, [id]: list } };
            return s;
          },
          { action: 'trips/refunds' }
        )
      );
    }
    return list;
  }

  // ── synchronous reads and helpers ──

  /** @type {PaymentsPort['intent']} */
  function currentIntent() {
    const intent = a ? stateOf(a).intent : null;
    return isPlainObject(intent)
      ? /** @type {PaymentIntent} */ (/** @type {unknown} */ (intent))
      : null;
  }

  /** @type {PaymentsPort['status']} */
  function currentStatus() {
    const status = a ? stateOf(a).status : null;
    return /** @type {PaymentIntent['status']|null} */ (str(status) || null);
  }

  /** @type {PaymentsPort['quoteState']} */
  function currentQuote() {
    const quote = a ? stateOf(a).quote : null;
    return isPlainObject(quote)
      ? /** @type {PaymentQuote} */ (/** @type {unknown} */ (quote))
      : null;
  }

  /**
   * Validate a card typed into a non‑hosted form (PCI SAQ‑D merchants only). The card is validated
   * and forgotten: nothing is stored, logged or sent. Effects: none.
   * @param {{ number: string|number, expMonth: string|number, expYear: string|number, cvc: string, name?: string }} card
   * @returns {ValidationResult}
   */
  function validateCard(card) {
    return validate(schemas.card(), card, { now: a ? a.now() : Date.now() });
  }

  /**
   * Card brand of a (partial) number, non‑hosted entry only. Effects: none.
   * @param {string|number} number
   * @returns {string}
   */
  function cardBrand(number) {
    return detectCardBrand(number);
  }

  // ── lifecycle ──

  /**
   * Bind the port to a client's parts (`createClient` calls this) and register the `payment` slice.
   * Idempotent for the same parts; other parts re‑bind the port (the previous attachment is torn
   * down first). Returns the port itself. Effects: state (slice registration) · listener on
   * `client:destroyed` (the port destroys itself with its client).
   * @param {PaymentsAttachment} deps
   * @returns {PaymentsClientPort}
   * @throws {ConfigError} when `http`, `store` or `events` is missing
   */
  function attach(deps) {
    if (!isObjectLike(deps)) {
      throw new ConfigError('payments.attach: expected { http, store, events, … }', {
        details: { path: 'payments' },
      });
    }
    const { http, store, events } = deps;
    if (!isObjectLike(http) || !isFn(http.get) || !isFn(http.post) || !isFn(http.delete)) {
      throw new ConfigError('payments.attach: http must be the SDK HTTP client', {
        details: { path: 'payments.http' },
      });
    }
    if (
      !isObjectLike(store) ||
      !isFn(store.get) ||
      !isFn(store.set) ||
      !isFn(store.registerSlice)
    ) {
      throw new ConfigError('payments.attach: store must be the SDK store', {
        details: { path: 'payments.store' },
      });
    }
    if (!isObjectLike(events) || !isFn(events.emit)) {
      throw new ConfigError('payments.attach: events must be the SDK event emitter', {
        details: { path: 'payments.events' },
      });
    }
    if (a && a.http === http && a.store === store && a.events === events) return port;
    if (a) destroy();

    const endpoints =
      isObjectLike(deps.endpoints) && isFn(deps.endpoints.get) && isFn(deps.endpoints.has)
        ? deps.endpoints
        : fallbackEndpoints();
    for (const [key, [method, path]] of Object.entries(PATHS)) {
      if (!endpoints.has(key) && isFn(endpoints.set))
        safe(() => endpoints.set(key, { method, path }));
    }
    const storage =
      isObjectLike(deps.storage) &&
      isFn(deps.storage.get) &&
      isFn(deps.storage.set) &&
      isFn(deps.storage.remove)
        ? deps.storage
        : memoryStorage();
    const at = {
      http,
      store,
      events,
      endpoints,
      storage,
      access: isObjectLike(deps.access) && isFn(deps.access.guard) ? deps.access : null,
      logger: isObjectLike(deps.logger) ? deps.logger : null,
      timers: timersOf(deps.timers),
      now: isFn(deps.now) ? deps.now : () => Date.now(),
      onPaid: isFn(deps.onPaid) ? deps.onPaid : null,
      waits: new Map(),
      cleanups: new Set(),
      creating: new Map(),
      guards: new Map(),
      offs: [],
      announced: '',
      methodsFor: null,
      quoteFor: null,
    };
    a = at;
    store.registerSlice(SLICE, { initial: INITIAL });
    if (isFn(events.on)) {
      const off = events.on('client:destroyed', () => {
        if (live(at)) destroy();
      });
      if (isFn(off)) at.offs.push(off);
    }
    return port;
  }

  /**
   * Reset the payment state. Pending `waitForResult` promises reject with
   * `AbortError{reason:'cleared'}`. Effects: state `payment` reset · storage remove
   * `payment.intent.id`, `payment.returnState` · timer clear · dom (rendered actions removed).
   * @returns {void}
   */
  function clear() {
    const at = a;
    if (!at) return;
    stopAll(at, new AbortError('The payment state was cleared', { reason: 'cleared' }));
    at.creating.clear();
    at.announced = '';
    at.methodsFor = null;
    at.quoteFor = null;
    forget(at);
    if (safe(() => at.store.hasSlice(SLICE)) === false) return;
    try {
      at.store.reset(SLICE);
    } catch {
      commit(at, { ...INITIAL }, 'clear');
    }
  }

  /**
   * Detach the port: stop every poller and countdown (pending `waitForResult` promises reject with
   * `AbortError{reason:'destroyed'}`), remove rendered actions, unmount gateway elements, abort the
   * port's in‑flight requests and drop its listeners. The store slice and the persisted redirect
   * state are left alone (a redirect in progress must survive the page). The port can be attached
   * again. Effects: timer clear · dom · listeners removed.
   * @returns {void}
   */
  function destroy() {
    for (const element of [...mounted.keys()]) unmount(element);
    const at = a;
    if (!at) return;
    a = null;
    stopAll(at, new AbortError('The payments port was destroyed', { reason: 'destroyed' }));
    at.creating.clear();
    for (const off of at.offs.splice(0)) safe(off);
    safe(() => at.http.abort(TAG, 'destroyed'));
  }

  /**
   * Wrap a network function: rejects with `ConfigError` while detached, and runs behind the access
   * guard of the attachment (`payments.<key>`) when there is one. Never throws synchronously.
   * @template {(...args: any[]) => Promise<any>} F
   * @param {string} key
   * @param {F} fn
   * @returns {F}
   */
  function gated(key, fn) {
    const wrapped = (/** @type {any[]} */ ...args) => {
      try {
        const at = need(key);
        /** @type {Function} */
        let run = fn;
        if (at.access) {
          let guard = at.guards.get(key);
          if (!guard) {
            guard = safe(() => at.access.guard(`payments.${key}`, fn)) || fn;
            at.guards.set(key, /** @type {Function} */ (guard));
          }
          run = /** @type {Function} */ (guard);
        }
        return Promise.resolve(run(...args));
      } catch (e) {
        return Promise.reject(e);
      }
    };
    return /** @type {F} */ (/** @type {unknown} */ (wrapped));
  }

  const resumeGated = gated('resumeAfterRedirect', resumeImpl);

  /**
   * Call on page load: detects the persisted intent id (or one named by the return URL), restores
   * the store snapshot saved before the redirect, fetches the intent and continues
   * `waitForResult`. Resolves `null` — without any network call or guest session — when there is
   * nothing to resume. Effects: net `GET /payments/{id}` ×n · state restore + `payment` · storage
   * consume `payment.returnState` · timer · emit per outcome.
   * @param {{ url?: string, timeoutMs?: number, onPaid?: OnPaid }} [resumeOptions]  `url`: the
   *   return URL (default: the current page)
   * @param {RequestOpts} [opts]
   * @returns {Promise<(PaymentResult & { state?: object }) | null>}
   * @throws {PaymentError|TimeoutError}
   */
  function resumeAfterRedirect(resumeOptions = {}, opts) {
    try {
      const at = need('resumeAfterRedirect');
      const given = isPlainObject(resumeOptions) ? resumeOptions : {};
      const found = resumable(at, given);
      if (!found) return Promise.resolve(null);
      return resumeGated(found, given, opts);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** @type {PaymentsClientPort} */
  const port = {
    attach,
    isAttached: () => a !== null,
    methods: gated('methods', methodsImpl),
    quote: gated('quote', quoteImpl),
    credits: {
      apply: gated('credits.apply', applyCreditsImpl),
      remove: gated('credits.remove', removeCreditsImpl),
      applied: appliedCredits,
    },
    emiPlans: gated('emiPlans', emiPlansImpl),
    createIntent: gated('createIntent', (bookingId, params, opts) =>
      createIntentImpl(bookingId, params, opts)
    ),
    gateways: { register, get: gateway, list: () => [...registry.keys()] },
    mount: /** @type {PaymentsPort['mount']} */ (mount),
    tokenize,
    confirm: gated('confirm', confirmImpl),
    handleAction: gated('handleAction', (intent, ui) => handleActionImpl(intent, ui)),
    waitForResult: gated('waitForResult', waitImpl),
    pay: gated('pay', (bookingId, params, ui) => payImpl(bookingId, params, ui)),
    resumeAfterRedirect,
    cancel: gated('cancel', cancelImpl),
    retry: gated('retry', retryImpl),
    intent: currentIntent,
    status: currentStatus,
    quoteState: currentQuote,
    savedMethods: {
      list: gated('savedMethods.list', listSavedImpl),
      remove: gated('savedMethods.remove', removeSavedImpl),
      setDefault: gated('savedMethods.setDefault', setDefaultSavedImpl),
    },
    receipt: gated('receipt', receiptImpl),
    refunds: gated('refunds', refundsImpl),
    validateCard,
    cardBrand,
    clear,
    destroy,
  };

  for (const adapter of o.gateways || []) register(adapter);
  if (o.http !== undefined || o.store !== undefined || o.events !== undefined) {
    attach(/** @type {PaymentsAttachment} */ (/** @type {unknown} */ (o)));
  }
  return port;
}
