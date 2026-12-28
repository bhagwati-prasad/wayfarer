/**
 * ISOLATED payments package, entry `@wayfarer/sdk/payments` (docs/api/07-booking.md §2,
 * docs/BACKEND-MAPPING.md §2.8). `createPayments({ gateways, returnUrl })` returns a `PaymentsPort`;
 * the host hands it to `createClient({ payments })`, which calls `port.attach({ http, store, events,
 * config, endpoints, storage, … })`. Once attached the port owns the `payment` store slice and the
 * whole payment conversation with the backend: methods, quotes, stored‑value credits, EMI plans,
 * idempotent intents, gateway adapters (hosted elements, tokenisation, gateway confirm), customer
 * actions (3‑DS iframe, full‑page redirect, UPI collect / intent, OTP, polling), result polling, the
 * `pay` / `retry` pipelines, the redirect round trip (`payment.intent.id` + `payment.returnState` in
 * storage: ids, the intent, the picked offers and ancillaries — never a booking or traveler record,
 * never a catalogue), saved instruments, receipt and refunds, and it emits the `payment:*` events.
 * Challenge markup the backend sends (`action.html`) is never given the page's origin unless the
 * host opts in (`actionHtmlMode`). It must stay isolated: nothing under `src/modules` may import
 * it and it imports nothing from there (the booking step after a successful payment is the
 * optional `onPaid` callback); it only uses `src/errors`, `src/utils` and type references. Card
 * numbers, CVCs and gateway tokens never enter the store, storage or a log line; the gateway
 * client secret stays in memory (on the current intent) and is never persisted or logged. Money
 * is never moved twice by the SDK: intent creation carries a deterministic `Idempotency-Key`, a
 * confirm is never retried automatically (and a double submit shares the confirm in flight), and
 * what a gateway adapter reports is mapped to the SDK's statuses and `PaymentError` reasons before
 * anything is recorded. The port never calls `fetch` itself (the injected `http` does), touches
 * `window` / `document` at call time only (SSR‑safe), keeps no module‑level mutable state and
 * raises only the error classes of `src/errors/index.js`.
 */

import {
  AbortError,
  ApiError,
  ConfigError,
  ConflictError,
  NetworkError,
  NotFoundError,
  PaymentError,
  StorageError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
  is,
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
 * @property {{ get: (key: string) => unknown, set: (key: string, value: unknown, options?: { ttlMs?: number }) => void, remove: (key: string) => void, isAvailable?: () => boolean }} [storage]
 *   Storage facade for the redirect round trip (in memory when absent: nothing survives a reload).
 *   `isAvailable() === false` says its writes do not outlive the page (the SDK facade after a
 *   fallback to memory): the round‑trip state is then reported as not saved (`persisted: false`).
 * @property {{ guard: (key: string, fn: Function) => Function }} [access]  Access guard; network
 *   functions are gated under `payments.<fn>` (docs/README.md §1).
 * @property {{ debug?: Function, info?: Function, warn?: Function, error?: Function }} [logger]
 * @property {Partial<PaymentsTimers>} [timers]  Injectable timers.
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`).
 * @property {OnPaid} [onPaid]  Booking step the composition root wires in (used when neither
 *   `ui.onPaid` nor `createPayments({ onPaid })` is given), e.g. a lazy `booking.waitForTicketing`.
 *   Attaching the same parts again with an `onPaid` replaces it, so it can be wired after the
 *   modules exist.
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
 * @property {'data'|'sandbox'|'srcdoc'} [actionHtmlMode]  How the markup of a challenge
 *   (`action.html`) is framed when no gateway adapter drives it. `'data'` (default): a `data:` URL
 *   document — an opaque origin that cannot reach the page, while the issuer page it posts to loads
 *   as an ordinary third‑party frame with its own cookies (the page's CSP needs `frame-src data:`;
 *   when the browser reports that it blocked the frame, the markup is shown as `'sandbox'` does).
 *   `'sandbox'`: `srcdoc` in a sandbox without `allow-same-origin`, for a CSP that cannot allow
 *   `data:` frames (the issuer page then runs without cookies or storage, which some issuers need).
 *   `'srcdoc'`: plain `srcdoc`, a frame of the page's own origin — the markup can script the page,
 *   so only for a host that trusts the backend's markup as its own code.
 * @property {PaymentsAttachment['http']} [http]  Stand‑alone use: with `http`, `store` and `events`
 *   the port attaches itself at creation (any other `PaymentsAttachment` member may be given too).
 * @property {PaymentsAttachment['store']} [store]
 * @property {PaymentsAttachment['events']} [events]
 */

/**
 * UI hooks of `pay` / `retry` / `handleAction`: `container`, `onRedirect(url, { persisted })` and
 * the booking step `onPaid`.
 * @typedef {PaymentUiOptions} PaymentsUi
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
/** How `action.html` is framed (`createPayments({ actionHtmlMode })`); the first is the default. */
const ACTION_HTML_MODES = Object.freeze(['data', 'sandbox', 'srcdoc']);
/** Accessible name of a challenge frame. */
const FRAME_TITLE = 'Payment authentication';
/** Nothing about the checkout page is sent to the issuer with the frame's request. */
const FRAME_REFERRER_POLICY = 'no-referrer';
/**
 * Permissions delegated to a challenge frame: what an issuer may use to authenticate the customer
 * (Secure Payment Confirmation, WebAuthn). A frame of another origin gets no other powerful
 * feature of the page.
 */
const FRAME_ALLOW = 'payment *; publickey-credentials-get *';
/**
 * Sandbox of an `actionHtmlMode: 'sandbox'` frame: what a challenge needs (its script, its form
 * post, a help link) and neither the page's origin nor a navigation of the page itself.
 */
const FRAME_SANDBOX = 'allow-forms allow-scripts allow-popups';
/** Nested `requires_action` rounds one `handleAction` call may drive. */
const MAX_ACTION_ROUNDS = 3;
/** Intents whose last announced status is remembered (one event per status change, per intent). */
const ANNOUNCED_MAX = 64;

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

/**
 * What the redirect round trip saves of the store, slice by slice: the minimum a returning page
 * needs to go on. Never a record that carries traveler data (the booking and the cart: their ids
 * travel, the records are fetched again) and never what can be fetched again (search results,
 * payment methods, saved instruments, the quote and the credits with their gift card / voucher
 * references, seat maps, cached details and fare families). Of `offers.byId` only the offers of
 * the pick and of the current cart are kept (`offersToKeep`).
 */
const SNAPSHOT_KEYS = Object.freeze({
  payment: Object.freeze(['intent', 'status', 'action']),
  ancillaries: Object.freeze(['context', 'selected', 'insurance', 'protections', 'total']),
  offers: Object.freeze(['selection', 'byId']),
});

/**
 * Keys that are never written to storage, wherever they sit in the snapshot. Compared without case
 * and separators (`clientSecret`, `client_secret` and `Client-Secret` are one key); any key ending
 * in `token(s)`, `secret` or `password` is dropped as well.
 */
const SECRET_KEYS = new Set([
  'clientsecret',
  'gatewaytoken',
  'gatewaypayload',
  'token',
  'cvc',
  'cvv',
  'cvn',
  'securitycode',
  'cardnumber',
  'pan',
  'otp',
  'devicedata',
  'authorization',
  'knowntravelernumber',
  'redressnumber',
  'certificatenumber',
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

/**
 * Statuses a gateway adapter may report → the SDK's vocabulary. Anything else is `processing`: the
 * backend, which hears of it next, decides.
 */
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
  approved: 'processing',
  created: 'processing',
  requires_capture: 'processing',
  requires_action: 'requires_action',
  payer_action_required: 'requires_action',
  failed: 'failed',
  error: 'failed',
  declined: 'failed',
  rejected: 'failed',
  denied: 'failed',
  refused: 'failed',
  expired: 'failed',
  timeout: 'failed',
  timed_out: 'failed',
  requires_payment_method: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  dismissed: 'cancelled',
  abandoned: 'cancelled',
  voided: 'cancelled',
});

/** Failed statuses that say why by themselves → the failure code used when the payload names none. */
const GATEWAY_STATUS_CODES = Object.freeze({
  declined: 'DECLINED',
  rejected: 'DECLINED',
  denied: 'DECLINED',
  refused: 'DECLINED',
  expired: 'EXPIRED',
  timeout: 'EXPIRED',
  timed_out: 'EXPIRED',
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

/** @param {unknown} e @returns {e is PaymentError} a `PaymentError`, also one from another copy of the SDK */
function isPaymentError(e) {
  return is(e, PaymentError);
}

/** @param {unknown} v @returns {boolean} a plain decimal string above zero (`'250.00'`) */
function positiveAmount(v) {
  return typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) && /[1-9]/.test(v);
}

/** @param {string} key @returns {boolean} whether a snapshot key names a secret (see `SECRET_KEYS`) */
function isSecretKey(key) {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET_KEYS.has(k) || /(tokens?|secret|password)$/.test(k);
}

/** @param {unknown} signal @returns {AbortSignal|undefined} the signal, when it is one */
function signalOf(signal) {
  return isObjectLike(signal) &&
    typeof signal.aborted === 'boolean' &&
    isFn(signal.addEventListener)
    ? /** @type {AbortSignal} */ (/** @type {unknown} */ (signal))
    : undefined;
}

/** @param {AbortSignal} signal @returns {SdkError} what an aborted signal rejects a waiter with */
function abortErrorOf(signal) {
  const reason = signal.reason;
  if (isSdkError(reason)) return /** @type {SdkError} */ (reason);
  const wrapped = reason === undefined || reason === null ? null : wrap(reason);
  return wrapped && isAbort(wrapped)
    ? wrapped
    : new AbortError('The operation was aborted', { reason: 'aborted', cause: reason });
}

/**
 * What a gateway adapter's `confirm` / `handleAction` resolved with, in the SDK's vocabulary: the
 * status, the proof to hand to the backend (the adapter's `error` object never travels) and, for
 * `failed` / `cancelled`, the error to reject with — the adapter's own `PaymentError` when it sent
 * one in `payload.error` (Stripe, Razorpay), else one built from `payload.code` / `payload.message`
 * (or from a status that says why, such as `expired`). An error whose reason is `cancelled` makes
 * the outcome `cancelled`, whatever the status said.
 * @param {unknown} result
 * @param {{ intent: { id?: string, bookingId?: string }, gateway: string, code: string, message: string }} fallback
 *   `code` / `message`: what a failure without details is reported as
 * @returns {{ status: 'succeeded'|'processing'|'requires_action'|'failed'|'cancelled', payload: Record<string, any>|null, error: SdkError|null }}
 */
function gatewayOutcome(result, fallback) {
  const raw = isObjectLike(result) && isObjectLike(result.payload) ? result.payload : null;
  let status = gatewayStatus(result);
  /** @type {Record<string, any>|null} */
  let payload = null;
  if (raw) {
    const proof = { ...raw };
    delete proof.error;
    if (Object.keys(proof).length > 0) payload = proof;
  }
  /** @type {SdkError|null} */
  let error = null;
  if (status === 'failed' || status === 'cancelled') {
    const given = raw ? raw.error : undefined;
    if (isSdkError(given)) {
      error = /** @type {SdkError} */ (given);
    } else if (status === 'cancelled') {
      error = cancelledError(fallback.intent);
    } else {
      const source = isObjectLike(given) ? given : raw || {};
      const said = isObjectLike(result) ? String(result.status ?? '').toLowerCase() : '';
      error = new PaymentError(str(source.message) || fallback.message, {
        reason: reasonOf(
          source.code || source.reason || GATEWAY_STATUS_CODES[said] || fallback.code
        ),
        details: { intentId: fallback.intent.id, gateway: fallback.gateway },
      });
    }
    if (isPaymentError(error) && error.reason === 'cancelled') status = 'cancelled';
  }
  return { status, payload, error };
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

/**
 * Markup as a `data:` URL document. A lone surrogate (which no URL can carry) becomes U+FFFD, as an
 * HTML parser would read it.
 * @param {string} html
 * @returns {string}
 */
function htmlDataUrl(html) {
  // A surrogate pair matches as a whole and stays; what is left over is a lone surrogate.
  const text = html.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (match) =>
    match.length === 2 ? match : '\uFFFD'
  );
  return `data:text/html;charset=utf-8,${encodeURIComponent(text)}`;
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
 * dropped, secrets (`isSecretKey`) and the travel documents of travelers are removed.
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
    if (key === '__proto__' || isSecretKey(key) || (traveler && key === 'documents')) continue;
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

/**
 * Storage used when `attach()` receives none. Nothing in it survives a reload, and it says so
 * (`isAvailable()` is `false`, as for the SDK facade after its fallback to memory): `persist`
 * then reports that the checkout will not be there after a navigation.
 */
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
    isAvailable: () => false,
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

  if (o.actionHtmlMode !== undefined && !ACTION_HTML_MODES.includes(o.actionHtmlMode)) {
    throw new ConfigError("createPayments: actionHtmlMode must be 'data', 'sandbox' or 'srcdoc'", {
      details: { path: 'actionHtmlMode' },
    });
  }

  const prefix = str(o.storageKey) || DEFAULT_STORAGE_KEY;
  const KEYS = Object.freeze({
    intentId: `${prefix}.intent.id`,
    returnState: `${prefix}.returnState`,
  });
  const pollIntervalMs = o.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
  const actionHtmlMode = o.actionHtmlMode || ACTION_HTML_MODES[0];

  /** Registered adapters by name. @type {Map<string, GatewayAdapter>} */
  const registry = new Map();
  /** One `load()` per adapter. @type {Map<GatewayAdapter, Promise<void>>} */
  const loads = new Map();
  /** Mounted elements and the adapter that made them. @type {Map<object, GatewayAdapter>} */
  const mounted = new Map();

  /**
   * Everything bound to one `attach()`: the injected parts plus the bookkeeping of one payment
   * session (pollers, countdowns, DOM clean‑ups, requests in flight, what was announced). `clear()`
   * starts a new session on the same parts, so answers still on their way to the cleared one find
   * it ended and write nothing. `null` while detached.
   * @type {null | {
   *   http: any, store: any, events: any, endpoints: any, storage: any, access: any,
   *   logger: any, timers: PaymentsTimers, now: () => number, onPaid: OnPaid|null,
   *   waits: Map<string, { join: (timeoutMs: number, signal?: AbortSignal) => Promise<PaymentIntent>, stop: (error: unknown) => void }>,
   *   cleanups: Set<() => void>, creating: Map<string, Promise<PaymentIntent>>,
   *   confirming: Map<string, Promise<PaymentIntent>>,
   *   resuming: Promise<(PaymentResult & { state?: object }) | null> | null,
   *   guards: Map<string, Function>, offs: Array<() => void>,
   *   announced: Map<string, string>, unsettled: Set<string>, saving: Set<string>,
   *   pricing: Promise<unknown>, ended: 'cleared'|'destroyed'|null,
   *   methodsFor: string|null, quoteFor: { bookingId: string, method: string|null }|null,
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

  /** @param {NonNullable<typeof a>} at whether `at` is still the live session */
  function live(at) {
    return a === at;
  }

  /**
   * Stop a pipeline whose session ended while it was waiting (`clear()` or `destroy()` ran): it
   * must not go on creating intents, polling or rendering for a checkout that is gone.
   * @param {NonNullable<typeof a>} at
   * @throws {AbortError} `reason: 'cleared' | 'destroyed'`
   */
  function ensureLive(at) {
    if (live(at)) return;
    throw at.ended === 'cleared'
      ? new AbortError('The payment state was cleared', { reason: 'cleared' })
      : new AbortError('The payments port was destroyed', { reason: 'destroyed' });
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

  /**
   * Remove the persisted intent id and return state: all of it, or — given an intent id — only
   * when it is that intent's (the round trip of another payment must survive).
   * @param {NonNullable<typeof a>} at
   * @param {string} [id]
   */
  function forget(at, id) {
    if (id !== undefined) {
      const stored = str(read(at, KEYS.intentId));
      if (stored && stored !== id) return;
    }
    safe(() => at.storage.remove(KEYS.intentId));
    safe(() => at.storage.remove(KEYS.returnState));
  }

  /**
   * The offers a returning page needs: those of the pick (`offers.selection`) and those of the
   * current cart, out of the up to 200 the `offers` slice keeps.
   * @param {NonNullable<typeof a>} at
   * @param {Record<string, any>} slice  the `offers` slice
   * @returns {Record<string, unknown>}
   */
  function offersToKeep(at, slice) {
    /** @type {Set<string>} */
    const ids = new Set();
    const pick = isPlainObject(slice.selection) ? slice.selection : {};
    for (const id of [
      pick.offerId,
      ...Object.values(isPlainObject(pick.bySlice) ? pick.bySlice : {}),
    ]) {
      if (str(id)) ids.add(/** @type {string} */ (str(id)));
    }
    const cart = safe(() => at.store.get('itinerary.current'));
    for (const offer of isPlainObject(cart) && Array.isArray(cart.offers) ? cart.offers : []) {
      if (isPlainObject(offer) && str(offer.id)) ids.add(/** @type {string} */ (str(offer.id)));
    }
    const table = isPlainObject(slice.byId) ? slice.byId : {};
    /** @type {Record<string, unknown>} */
    const kept = {};
    for (const id of [...ids].sort()) {
      if (Object.prototype.hasOwnProperty.call(table, id)) kept[id] = table[id];
    }
    return kept;
  }

  /**
   * The part of one slice that travels through storage (`SNAPSHOT_KEYS`): the listed keys, with
   * the offer table cut down when the slice comes from the store (`at` given) rather than from
   * storage.
   * @param {string} name
   * @param {unknown} slice
   * @param {NonNullable<typeof a>} [at]
   * @returns {Record<string, unknown>|undefined} `undefined` when the slice has nothing to keep
   */
  function sliceToKeep(name, slice, at) {
    if (!isPlainObject(slice)) return undefined;
    const kept = pickDefined(slice, SNAPSHOT_KEYS[name]);
    if (at && name === 'offers') kept.byId = offersToKeep(at, slice);
    return Object.keys(kept).length > 0 ? kept : undefined;
  }

  /**
   * Persist the intent id and a scrubbed snapshot of what the checkout needs after a full‑page
   * redirect (`SNAPSHOT_KEYS`; `resumeAfterRedirect` reads it back). A storage failure is logged
   * and reported, never thrown: the id is written first, so a payment whose snapshot did not fit
   * can still be resumed.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @returns {StorageError|null} why the state will not be there after a navigation, `null` when
   *   it was saved
   */
  function persist(at, intent) {
    if (!live(at) || !str(intent.id)) return null;
    /** @type {Record<string, unknown>} */
    const slices = {};
    const snapshot = safe(() => at.store.snapshot());
    if (isObjectLike(snapshot) && isPlainObject(snapshot.slices)) {
      for (const name of Object.keys(SNAPSHOT_KEYS)) {
        if (!Object.prototype.hasOwnProperty.call(snapshot.slices, name)) continue;
        const clean = scrub(sliceToKeep(name, snapshot.slices[name], at));
        if (clean !== undefined) slices[name] = clean;
      }
    }
    /** @type {unknown} */
    let cause;
    /** @type {string|null} */
    let lost = null;
    try {
      lost = KEYS.intentId;
      at.storage.set(KEYS.intentId, intent.id, { ttlMs: RETURN_STATE_TTL_MS });
      lost = KEYS.returnState;
      at.storage.set(
        KEYS.returnState,
        { v: 1, at: at.now(), intentId: intent.id, bookingId: intent.bookingId, slices },
        { ttlMs: RETURN_STATE_TTL_MS }
      );
      lost = null;
    } catch (e) {
      cause = e;
    }
    if (lost === null) {
      // A storage that does not throw may still have lost the write: the SDK facade falls back to
      // memory when its driver fails (quota, private mode), and memory does not survive the page.
      const back = read(at, KEYS.returnState);
      if (read(at, KEYS.intentId) !== intent.id) lost = KEYS.intentId;
      else if (!isPlainObject(back) || back.intentId !== intent.id) lost = KEYS.returnState;
      else if (isFn(at.storage.isAvailable) && safe(() => at.storage.isAvailable()) === false) {
        lost = KEYS.returnState;
      }
    }
    if (lost === null) return null;
    const error = new StorageError(
      'The payment state could not be saved: it will not be there after a page navigation',
      { cause, details: { key: lost, intentId: intent.id } }
    );
    log(at, 'warn', `payments: could not persist '${lost}'`, { error: cause || error });
    return error;
  }

  // ── intent bookkeeping ──

  /**
   * Make `intent` the current one in the slice (`status`, `action` and `error` follow it); a
   * terminal intent has nothing left to resume, so its persisted keys go. `background` news (a
   * poll, a cancellation) of an intent that is not the current one never replaces a payment that
   * is still under way in the slice.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @param {string} action
   * @param {unknown} [error]
   * @param {boolean} [background]
   */
  function track(at, intent, action, error = null, background = false) {
    if (!live(at)) return;
    at.unsettled.delete(intent.id);
    if (TERMINAL.has(intent.status)) forget(at, intent.id);
    if (intent.status === 'succeeded' && at.saving.delete(intent.id)) {
      // The instrument was saved with this payment: the cached lists no longer show everything.
      at.methodsFor = null;
      if (stateOf(at).savedMethods !== null)
        commit(at, { savedMethods: null }, 'savedMethods/stale');
    }
    const s = stateOf(at);
    if (
      background &&
      isPlainObject(s.intent) &&
      s.intent.id !== intent.id &&
      !TERMINAL.has(s.intent.status)
    ) {
      return;
    }
    const previous = s.action;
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
  }

  /**
   * Remember the last thing announced for an intent (the newest `ANNOUNCED_MAX` intents).
   * @param {NonNullable<typeof a>} at
   * @param {unknown} id
   * @param {string} key
   * @returns {boolean} `false` when that is what was announced last for it
   */
  function mark(at, id, key) {
    const intentId = String(id ?? '');
    if (at.announced.get(intentId) === key) return false;
    at.announced.delete(intentId);
    at.announced.set(intentId, key);
    if (at.announced.size > ANNOUNCED_MAX) {
      at.announced.delete(/** @type {string} */ (at.announced.keys().next().value));
    }
    return true;
  }

  /**
   * Emit the event of the intent's status once per status (and once per distinct action), per
   * intent.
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
    if (!mark(at, intent.id, `${intent.status}|${step}`)) return;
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
   * @param {boolean} [background]  see `track`
   * @returns {PaymentIntent}
   * @throws {PaymentError}
   */
  function settle(at, intent, action, background = false) {
    if (intent.status === 'failed' || intent.status === 'cancelled') {
      const error = intent.status === 'failed' ? failureError(intent) : cancelledError(intent);
      track(at, intent, action, error, background);
      announce(at, intent, error);
      throw error;
    }
    track(at, intent, action, null, background);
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
    if (!mark(at, intent && intent.id, 'failed|')) return;
    emit(at, 'payment:failed', { intent: intent || null, error });
  }

  /**
   * Normalise the error of a payment step and record it. A `PaymentError` on the current, still
   * open intent marks that intent `failed` (or `cancelled`) in the slice. `local` says the backend
   * has not heard of the failure (the gateway reported it): the intent may still be open there, so
   * `retry` aborts it before replacing it.
   * @param {NonNullable<typeof a>} at
   * @param {string|undefined} intentId
   * @param {unknown} e
   * @param {boolean} [local]
   * @returns {SdkError}
   */
  function flowError(at, intentId, e, local = false) {
    const error = /** @type {SdkError} */ (isSdkError(e) ? e : wrap(e));
    if (!live(at) || isAbort(error)) return error;
    const current = stateOf(at).intent;
    const mine = isPlainObject(current) && (!intentId || current.id === intentId) ? current : null;
    if (
      isPaymentError(error) &&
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
        if (local) at.unsettled.add(String(mine.id));
      } else {
        failed(at, mine || (intentId ? { id: intentId } : null), error);
      }
      return error;
    }
    commit(at, { error }, 'error');
    return error;
  }

  /**
   * The signed‑in identity changed (login, logout, account switch): saved instruments belong to
   * whoever was signed in, so they leave the slice and the caches — the next `savedMethods.list()`
   * / `methods()` asks the backend again, for the new identity.
   * @param {NonNullable<typeof a>} at
   */
  function forgetIdentity(at) {
    if (!live(at)) return;
    at.methodsFor = null;
    const s = stateOf(at);
    /** @type {Record<string, unknown>} */
    const partial = {};
    if (s.savedMethods !== null) partial.savedMethods = null;
    if (Array.isArray(s.methods) && s.methods.some((m) => isPlainObject(m) && 'saved' in m)) {
      partial.methods = s.methods.map((m) => {
        if (!isPlainObject(m) || !('saved' in m)) return m;
        const anonymous = { ...m };
        delete anonymous.saved;
        return anonymous;
      });
    }
    if (Object.keys(partial).length > 0) commit(at, partial, 'identity');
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
    // The gateway charges in the currency of the intent, whatever the display currency is.
    if (isPlainObject(context.amount) && str(context.amount.currency)) {
      context.currency = context.amount.currency;
    }
    return context;
  }

  /**
   * The action as a gateway adapter gets it: with the client secret of the intent among its
   * `params` when the backend did not repeat it there (a copy, in memory only — the slice and the
   * events keep the action as the backend sent it).
   * @param {PaymentIntent} intent
   * @param {PaymentAction} action
   * @returns {PaymentAction}
   */
  function forGateway(intent, action) {
    const secret = str(intent.clientSecret);
    const params = isPlainObject(action.params) ? action.params : {};
    if (!secret || str(params.clientSecret) || str(params.client_secret)) return action;
    return { ...action, params: { ...params, clientSecret: secret } };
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
   * Mount the gateway's hosted payment element for `intent.method.gateway` (`adapter.load()` first,
   * once per adapter). The adapter gets `mount(container, opts)` with `mountOptions` over the
   * port's context (`clientSecret`, `amount`, `currency`, `returnUrl`, `locale`), plus `intent`
   * and `payments`. Effects: dom · gateway script load.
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
      element = await adapter.mount(host, {
        ...adapterContext(target),
        ...given,
        intent: target,
        payments: port,
      });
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
   * Run a request that prices the booking (`quote`, `credits.apply`, `credits.remove`) after the
   * ones issued before it. The quote in the slice is what the next intent is keyed to, so it must
   * be the answer to the last request made — never an older answer that happened to arrive later.
   * @template T
   * @param {NonNullable<typeof a>} at
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function priced(at, task) {
    const run = at.pricing.then(task, task);
    at.pricing = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Payable total after surcharges, credits and FX for the chosen method. Requests that price a
   * booking are answered in the order they were made. Effects: net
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
    return priced(at, async () => {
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
    });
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
    // The quote in the slice is this booking's from now on: an intent created next is for its amount.
    at.quoteFor = {
      bookingId: id,
      method: at.quoteFor && at.quoteFor.bookingId === id ? at.quoteFor.method : null,
    };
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
      if (w !== 'max' && !(isPlainObject(w) && positiveAmount(w.amount) && str(w.currency))) {
        throw invalid(
          'credits.apply',
          'wallet',
          'type',
          "wallet must be a Money above zero or 'max'"
        );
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
    return priced(at, async () => {
      // The method the booking was last quoted for travels along, so the surcharge stays right.
      if (at.quoteFor && at.quoteFor.bookingId === id && at.quoteFor.method) {
        body.method = at.quoteFor.method;
      }
      const res = await at.http.post(
        at.endpoints.get('payments.credits.apply', { id }),
        body,
        requestOpts(opts)
      );
      const quote = asQuote(unwrap(res));
      creditsChanged(at, id, quote, 'credits/apply');
      return quote;
    });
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
    return priced(at, async () => {
      const res = await at.http.delete(
        at.endpoints.get('payments.credits.remove', { id }),
        requestOpts(opts, { query: { type: str(type) } })
      );
      const quote = asQuote(unwrap(res));
      creditsChanged(at, id, quote, 'credits/remove');
      return quote;
    });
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
   * method (+ the amount last quoted for the booking, credits included): the same call returns the
   * same intent, a changed amount is a new one. The round‑trip state is saved for an intent that
   * is still open; `payment:intentCreated` then says whether that worked (`persisted`, with the
   * `StorageError` as `error` when it did not). Effects: net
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
    /** The method of that kind — on the named gateway when it is listed — an available one first. */
    let method;
    if (known) {
      const ofType = known.filter((m) => isPlainObject(m) && m.type === p.method);
      const onGateway = str(p.gateway) ? ofType.filter((m) => m.gateway === str(p.gateway)) : [];
      const candidates = onGateway.length > 0 ? onGateway : ofType;
      method = candidates.find((m) => m.available !== false) || candidates[0];
    }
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
      at.announced.delete(intent.id);
      if (body.saveMethod === true) at.saving.add(intent.id);
      track(at, intent, 'intent/created');
      /** @type {Record<string, unknown>} */
      const created = { intent };
      if (!TERMINAL.has(intent.status)) {
        // A gateway may take the customer away by itself: the host learns here, before anything
        // is mounted, whether the checkout would be there on the way back.
        const lost = persist(at, intent);
        created.persisted = lost === null;
        if (lost) created.error = lost;
      }
      emit(at, 'payment:intentCreated', created);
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
   * `POST /payments/{id}/confirm` and the bookkeeping of its answer. A confirm moves money and is
   * not idempotent, so it is sent once: no `Idempotency-Key` of the SDK's making and `retries: 0`,
   * unless the caller vouches for a retry with an `idempotencyKey` (or `retries`) of their own. A
   * confirm whose answer was lost is settled by `waitForResult`, never by sending it again.
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {Record<string, unknown>} body
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   */
  async function confirmServer(at, id, body, opts) {
    const given = isPlainObject(opts) ? opts : {};
    const once = given.idempotencyKey === undefined && given.retries === undefined;
    let res;
    try {
      res = await at.http.post(
        at.endpoints.get('payments.confirm', { id }),
        body,
        requestOpts(opts, once ? { retries: 0 } : {})
      );
    } catch (e) {
      throw flowError(at, id, e);
    }
    const intent = asIntent(unwrap(res));
    if (!live(at)) return intent;
    return settle(at, intent, 'intent/confirmed');
  }

  /**
   * The customer backed out at the gateway (closed the checkout, cancelled the challenge): abort
   * the intent on the backend too, so nothing stays reserved for it, and hand back the error to
   * reject with. When the backend cannot be told, the intent is closed in the slice only. A
   * gateway UI that closed because the session ended (`destroy()` unmounts it) is not a dismissal:
   * nothing is cancelled and the pipeline's `AbortError` is raised instead.
   * @param {NonNullable<typeof a>} at
   * @param {PaymentIntent} intent
   * @param {SdkError} error
   * @param {RequestOpts} [opts]
   * @returns {Promise<SdkError>}
   * @throws {AbortError} when the session ended meanwhile
   */
  async function dismissed(at, intent, error, opts) {
    ensureLive(at);
    try {
      await cancelOn(at, String(intent.id), opts, error);
    } catch (e) {
      log(at, 'debug', 'payments: the dismissed intent could not be cancelled', {
        intentId: intent.id,
        error: e,
      });
      // Already final on the backend (paid elsewhere, expired): only the error is recorded.
      if (is(e, ConflictError)) commit(at, { error }, 'error');
      else flowError(at, String(intent.id), error, true);
    }
    return error;
  }

  /**
   * One confirm of one intent (see `confirmImpl`).
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {Record<string, any>} p  validated `ConfirmParams`
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   */
  async function confirmOnce(at, id, p, opts) {
    const current = stateOf(at).intent;
    /** @type {PaymentIntent|null} */
    let intent = isPlainObject(current) && current.id === id ? current : null;
    // Already paid: there is nothing to submit a second time.
    if (intent && intent.status === 'succeeded') return intent;
    // A new attempt announces its own outcome, even when it ends like the previous one.
    at.announced.delete(id);
    const body = pickDefined(p, CONFIRM_KEYS);
    const element = p.element;
    if (isObjectLike(element) && body.token === undefined && body.gatewayPayload === undefined) {
      // The gateway needs the whole intent (client secret, gateway name): fetch one that is not current.
      if (!intent) {
        intent = await fetchIntent(at, id, 'payments.waitForResult', opts);
        ensureLive(at);
      }
      const adapter = adapterFor(intent, element);
      if (isFn(adapter.confirm)) {
        let result;
        try {
          await loaded(adapter, intent);
          result = await adapter.confirm(intent, /** @type {GatewayElement} */ (element));
        } catch (e) {
          throw flowError(at, id, gatewayError(e), true);
        }
        const outcome = gatewayOutcome(result, {
          intent,
          gateway: adapter.name,
          code: 'declined',
          message: 'The gateway declined the payment',
        });
        if (outcome.status === 'cancelled') {
          throw await dismissed(at, intent, /** @type {SdkError} */ (outcome.error), opts);
        }
        if (outcome.status === 'failed') throw flowError(at, id, outcome.error, true);
        // What the gateway did is done, whatever happened to the session meanwhile: the backend
        // must hear of it.
        body.gatewayPayload = outcome.payload || { status: outcome.status };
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

  /**
   * Submit the instrument: a gateway token, a mounted element (confirmed or tokenized by its
   * adapter first), a UPI address, a bank, a wallet, or the proof a gateway handed back. Resolves
   * with status `processing | requires_action | succeeded`. The confirm is sent once — never
   * retried automatically — and a second call for the same intent while one is in flight (a double
   * submit) shares it instead of paying twice; an intent that already succeeded resolves as it is.
   * A gateway that reports the customer backed out cancels the intent (`payment:cancelled`).
   * Effects: net `POST /payments/{id}/confirm` (and / or the gateway's own confirm; possibly
   * `POST /payments/{id}/cancel`) · state `payment.intent` · emit `payment:processing |
   * payment:actionRequired | payment:succeeded` (`payment:failed` on a decline).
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
    const running = at.confirming.get(id);
    if (running) return running;
    const run = confirmOnce(at, id, p, opts);
    at.confirming.set(id, run);
    const done = () => {
      if (at.confirming.get(id) === run) at.confirming.delete(id);
    };
    run.then(done, done);
    return run;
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
   * The poller of one intent: started by the first waiter, shared by the others (one request
   * stream per intent), stopped as soon as it has a final answer, when its last waiter has left, or
   * by `cancel` / `clear` / `destroy`. Every waiter keeps a deadline and an abort signal of its
   * own; the poller's requests carry neither. A poll that fails with a retryable error is not the
   * result of the payment: the poller keeps going.
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {number} intervalMs  of the first waiter
   * @param {RequestOpts} [opts]  of the first waiter (without its `signal`)
   * @returns {{ join: (timeoutMs: number, signal?: AbortSignal) => Promise<PaymentIntent>, stop: (error: unknown) => void }}
   */
  function watch(at, id, intervalMs, opts) {
    const running = at.waits.get(id);
    if (running) return running;
    /**
     * One caller of `waitForResult` on this poller: its promise, its own deadline and the clean‑up
     * of its abort listener.
     * @typedef {{ resolve: (intent: PaymentIntent) => void, reject: (error: unknown) => void,
     *   timeoutMs: number, deadline: unknown, overdue: boolean, detach: () => void }} Waiter
     */
    /** @type {Set<Waiter>} */
    const waiters = new Set();
    /** @type {unknown} */
    let timer = null;
    let busy = false;
    let done = false;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    /** @type {Record<string, any>} */
    const shared = { ...(isPlainObject(opts) ? opts : {}) };
    delete shared.signal;

    /** @param {Waiter} w */
    const release = (w) => {
      if (w.deadline !== null) at.timers.clearTimeout(w.deadline);
      w.deadline = null;
      w.detach();
      waiters.delete(w);
    };
    /** @param {(w: Waiter) => void} outcome */
    const finish = (outcome) => {
      if (done) return;
      done = true;
      if (timer !== null) at.timers.clearTimeout(timer);
      timer = null;
      if (at.waits.get(id) === entry) at.waits.delete(id);
      for (const w of [...waiters]) {
        release(w);
        outcome(w);
      }
      // Release a request still in flight (a stopped poller must not keep the network busy).
      if (busy && controller) safe(() => controller.abort());
    };
    /** One waiter leaves with an error; the last one to leave takes the poller with it. */
    const drop = (/** @type {Waiter} */ w, /** @type {unknown} */ error) => {
      if (!waiters.has(w)) return;
      release(w);
      w.reject(error);
      if (waiters.size === 0) finish(() => {});
    };
    /** @param {Waiter} w */
    const expire = (w) =>
      drop(
        w,
        new TimeoutError(`Payment ${id} did not reach a final status within ${w.timeoutMs} ms`, {
          timeoutMs: w.timeoutMs,
          details: { intentId: id },
        })
      );
    /** After a poll without a final answer: waiters out of time leave, the others poll on. */
    const proceed = () => {
      for (const w of [...waiters]) if (w.overdue) expire(w);
      if (done) return;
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
          shared,
          controller ? controller.signal : undefined
        );
      } catch (e) {
        busy = false;
        if (done) return;
        const error = /** @type {SdkError} */ (isSdkError(e) ? e : wrap(e));
        if (!isAbort(error) && error.retryable === true) proceed();
        else finish((w) => w.reject(error));
        return;
      }
      busy = false;
      if (done) return;
      if (!live(at)) {
        finish((w) =>
          w.reject(new AbortError('The payments port was detached', { reason: 'destroyed' }))
        );
        return;
      }
      try {
        const settled = settle(at, intent, 'intent/polled', true);
        if (settled.status === 'succeeded') {
          finish((w) => w.resolve(settled));
          return;
        }
      } catch (e) {
        finish((w) => w.reject(e));
        return;
      }
      proceed();
    };
    const entry = {
      /** @param {number} timeoutMs @param {AbortSignal} [signal] @returns {Promise<PaymentIntent>} */
      join: (timeoutMs, signal) =>
        new Promise((resolve, reject) => {
          if (done || (signal && signal.aborted)) {
            reject(
              signal && signal.aborted
                ? abortErrorOf(signal)
                : new AbortError('The payment is no longer being watched', { reason: 'stopped' })
            );
            if (waiters.size === 0) finish(() => {});
            return;
          }
          /** @type {Waiter} */
          const w = {
            resolve,
            reject,
            timeoutMs,
            deadline: null,
            overdue: false,
            detach: () => {},
          };
          waiters.add(w);
          if (signal) {
            const onAbort = () => drop(w, abortErrorOf(signal));
            signal.addEventListener('abort', onAbort, { once: true });
            w.detach = () => signal.removeEventListener('abort', onAbort);
          }
          if (Number.isFinite(timeoutMs)) {
            w.deadline = at.timers.setTimeout(
              () => {
                w.deadline = null;
                w.overdue = true;
                // A poll in flight is allowed to finish: its answer decides between result and timeout.
                if (!busy) expire(w);
              },
              Math.min(timeoutMs, MAX_TIMER_MS)
            );
          }
        }),
      stop: (/** @type {unknown} */ error) => finish((w) => w.reject(error)),
    };
    at.waits.set(id, entry);
    step();
    return entry;
  }

  /**
   * `waitForResult` on a given session (see `waitImpl`).
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {{ timeoutMs?: number, intervalMs?: number }} [waitOptions]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   */
  async function waitOn(at, id, waitOptions, opts) {
    ensureLive(at);
    const w = isPlainObject(waitOptions) ? waitOptions : {};
    const timeoutMs = w.timeoutMs === undefined ? DEFAULT_WAIT_MS : w.timeoutMs;
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs <= 0) {
      throw invalid('waitForResult', 'timeoutMs', 'type', 'timeoutMs must be a positive number');
    }
    const intervalMs = w.intervalMs === undefined ? pollIntervalMs : w.intervalMs;
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw invalid('waitForResult', 'intervalMs', 'type', 'intervalMs must be a positive number');
    }
    const signal = signalOf(isPlainObject(opts) ? opts.signal : undefined);
    try {
      return await watch(at, id, intervalMs, opts).join(timeoutMs, signal);
    } catch (e) {
      if (live(at) && !isAbort(e) && !isPaymentError(e)) commit(at, { error: e }, 'error');
      throw e;
    }
  }

  /**
   * Poll until the intent is terminal: resolves on `succeeded`, rejects with `PaymentError` on
   * `failed` / `cancelled` and with `TimeoutError` after `timeoutMs` (the status then stays as it
   * was). Concurrent waits for one intent share one poller (the interval and request options of
   * the first), each with its own `timeoutMs` and `opts.signal`; polling stops with the last of
   * them. Effects: net `GET /payments/{id}` ×n · state `payment.intent`, `payment.status` · timer ·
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
    return waitOn(at, id, waitOptions, opts);
  }

  // ── customer actions ──

  /**
   * Render a 3‑DS challenge as an iframe into the host: `action.url` (http(s) only) as an ordinary
   * frame, else `action.html` framed as `actionHtmlMode` says — by default a `data:` document,
   * whose opaque origin keeps the markup away from the page that embeds it. Every frame gets a
   * title, sends no referrer and is delegated only what an issuer needs (`FRAME_ALLOW`). A page
   * whose Content‑Security‑Policy blocks `data:` frames would leave the customer in front of an
   * empty frame until the challenge expires: the violation the browser reports is taken as the
   * cue to show the markup in a sandboxed `srcdoc` frame instead (as `actionHtmlMode: 'sandbox'`
   * — still an opaque origin, never the page's own).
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
    /** @param {'data'|'sandbox'|'srcdoc'} mode how the markup is framed (unused for a URL) */
    const build = (mode) => {
      const el = doc.createElement('iframe');
      el.className = 'wf-payment-action__frame';
      el.setAttribute('title', FRAME_TITLE);
      el.setAttribute('referrerpolicy', FRAME_REFERRER_POLICY);
      el.setAttribute('allow', FRAME_ALLOW);
      el.setAttribute('data-wf-payment-action', String(action.type));
      if (url) {
        el.setAttribute('src', url);
      } else if (mode === 'data') {
        el.setAttribute('src', htmlDataUrl(/** @type {string} */ (html)));
      } else {
        if (mode === 'sandbox') el.setAttribute('sandbox', FRAME_SANDBOX);
        el.setAttribute('srcdoc', /** @type {string} */ (html));
      }
      return el;
    };
    let frame = build(actionHtmlMode);
    /** @type {(() => void)|null} */
    let unlisten = null;
    if (!url && actionHtmlMode === 'data' && isFn(doc.addEventListener)) {
      const onViolation = (/** @type {any} */ event) => {
        const e = isObjectLike(event) ? event : {};
        const directive = String(e.effectiveDirective || e.violatedDirective || '');
        if (
          e.disposition === 'report' ||
          !/^data(:|$)/i.test(String(e.blockedURI ?? '')) ||
          !/^(frame-src|child-src|default-src)\b/.test(directive)
        ) {
          return;
        }
        if (unlisten) unlisten();
        log(at, 'warn', 'payments: the Content-Security-Policy of the page blocks data: frames', {
          directive,
          hint: "allow `frame-src data:` or set createPayments({ actionHtmlMode: 'sandbox' })",
        });
        const sandboxed = build('sandbox');
        const parent = frame.parentNode;
        if (parent && isFn(parent.replaceChild)) {
          safe(() => parent.replaceChild(sandboxed, frame));
          frame = sandboxed;
        }
      };
      doc.addEventListener('securitypolicyviolation', onViolation);
      unlisten = () => {
        unlisten = null;
        safe(() => doc.removeEventListener('securitypolicyviolation', onViolation));
      };
    }
    host.appendChild(frame);
    const remove = () => {
      if (unlisten) unlisten();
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
      return await waitOn(at, intent.id, { timeoutMs }, undefined);
    } catch (e) {
      if (until !== null && is(e, TimeoutError) && live(at)) {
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
   * `payment:redirecting` (`{ intent, url, persisted }`, plus the `StorageError` as `error` when
   * the state could not be saved) and navigates, resolving with the still pending intent;
   * `onRedirect(url, { persisted })` returning `false` suppresses the navigation and polls
   * instead — the host opened the page itself, or will not leave without a way back. `iframe` /
   * `native_sdk` go to the gateway adapter's `handleAction(action, container|null)`, with the
   * intent's client secret in `action.params.clientSecret` — its proof is handed to the backend,
   * its failure rejects with the gateway's own `PaymentError`, and a customer who backed out
   * cancels the intent (`payment:cancelled`) — or, for an iframe without such an adapter, are
   * rendered into `container`: `action.url` (http(s)) as an ordinary frame, `action.html` isolated
   * from the page as `actionHtmlMode` says (a `data:` frame by default; a sandboxed one when the
   * page's Content‑Security‑Policy turns out to block `data:` frames). `upi_collect` /
   * `upi_intent` / `otp` / `poll` are watched by the SDK with a countdown from `action.expiresAt`
   * (`payment.action.remainingMs`; a UPI intent is rendered into `container`, or — the state
   * saved first, `onRedirect(link, { persisted })` not returning `false` — its deep link
   * opened). A step still open when the action expires rejects with
   * `PaymentError{reason:'expired'}`. Effects: dom (iframe / QR) · nav · storage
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
    if (!action) return waitOn(at, current.id, {}, undefined);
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
          }),
          true
        );
      }
      const lost = persist(at, current);
      /** @type {Record<string, unknown>} */
      const leaving = { intent: current, url, persisted: lost === null };
      if (lost) leaving.error = lost;
      emit(at, 'payment:redirecting', leaving);
      if (isFn(u.onRedirect) && u.onRedirect(url, { persisted: lost === null }) === false) {
        // The host opened the page itself (popup, webview) or will not leave without a way back:
        // keep watching the result.
        return waitForAction(at, current, action);
      }
      navigateTo(url);
      return current;
    }

    if (adapter && isFn(adapter.handleAction) && !WATCHED_ACTIONS.includes(action.type)) {
      let result;
      try {
        await loaded(adapter, current);
        result = await adapter.handleAction(forGateway(current, action), host);
      } catch (e) {
        const error = gatewayError(e);
        if (!isAbort(error)) failed(at, current, error);
        throw error;
      }
      const outcome = gatewayOutcome(result, {
        intent: current,
        gateway: adapter.name,
        code: 'authentication_failed',
        message: 'The payment could not be authenticated',
      });
      if (outcome.status === 'cancelled') {
        throw await dismissed(at, current, /** @type {SdkError} */ (outcome.error));
      }
      if (outcome.status === 'failed') {
        failed(at, current, outcome.error);
        throw outcome.error;
      }
      if (outcome.payload) {
        // The proof goes to the backend whatever happened to the session meanwhile.
        const next = await confirmServer(at, current.id, { gatewayPayload: outcome.payload });
        ensureLive(at);
        if (next.status === 'succeeded') return next;
        if (next.status === 'requires_action' && isPlainObject(next.action)) {
          return round < MAX_ACTION_ROUNDS
            ? handleActionImpl(next, u, round + 1)
            : waitForAction(at, next, next.action);
        }
        // The step is done and the payment is being processed: the action's expiry no longer applies.
        return waitOn(at, next.id, {}, undefined);
      }
      ensureLive(at);
      // No proof to hand over: the backend hears of the outcome from the gateway itself.
      return outcome.status === 'requires_action'
        ? waitForAction(at, current, action)
        : waitOn(at, current.id, {}, undefined);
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
        // The app switch may cost the page (a mobile browser discards it): the state is saved as
        // for a redirect, and `onRedirect` hears the same `{ persisted }`.
        const info = link ? { persisted: persist(at, current) === null } : null;
        if (info && !(isFn(u.onRedirect) && u.onRedirect(link, info) === false)) {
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
   * `booking: null` (the page is leaving — continue with `resumeAfterRedirect`; `ui.onRedirect`
   * hears first whether the state for the way back was saved). Without an
   * `onPaid` callback `booking` is the store's current booking, or `null`. A pipeline that is
   * still running when `clear()` / `destroy()` is called stops at its next step with `AbortError`
   * (a proof the gateway already produced is still handed to the backend). Effects: union of the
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
      ensureLive(at);
      intent = await createIntentImpl(
        id,
        /** @type {CreateIntentParams} */ (p),
        undefined,
        internal
      );
      ensureLive(at);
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
          ensureLive(at);
          if (element && instrument.token === undefined) {
            const adapter = adapterFor(intent, element);
            if (!isFn(adapter.confirm) && isFn(adapter.tokenize)) {
              instrument.token = (await tokenize(element, p.billingAddress)).token;
              ensureLive(at);
            } else {
              instrument.element = element;
            }
          }
          intent = await confirmImpl(intent.id, instrument);
        } finally {
          if (own) unmount(own);
        }
        ensureLive(at);
      }
      if (intent.status === 'requires_action') {
        intent = await handleActionImpl(intent, u);
        // A full-page redirect is under way: the page is leaving, nothing more to wait for here.
        if (intent.status === 'requires_action') {
          return { intent, booking: null };
        }
      }
      if (!TERMINAL.has(intent.status)) intent = await waitOn(at, intent.id, {}, undefined);
      ensureLive(at);
    } catch (e) {
      // Whatever step failed, the pipeline's error is readable from the slice.
      if (live(at) && !isAbort(e) && stateOf(at).error !== e) commit(at, { error: e }, 'error');
      throw e;
    }
    const booking = await bookingAfter(at, intent, u.onPaid);
    return { intent, booking };
  }

  /**
   * New intent after a failure: same as `pay`, but it first checks the booking is still payable
   * (fresh `methods`), cancels a previous intent that is still open — also one that only the
   * gateway reported as failed, which the backend may still hold open — stops watching it, and
   * keeps the credits already applied. Effects: as `pay`, plus net
   * `GET /bookings/{id}/payment-methods` and possibly `POST /payments/{id}/cancel`.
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
    if (previous) {
      const open = !TERMINAL.has(previous.status);
      const previousId = String(previous.id);
      if (open || at.unsettled.has(previousId)) {
        try {
          // An intent closed on this side only is aborted quietly: its failure was announced already.
          if (open) await cancelOn(at, previousId);
          else await cancelRequest(at, previousId);
          at.unsettled.delete(previousId);
        } catch (e) {
          log(at, 'debug', 'payments.retry: the previous intent could not be cancelled', {
            intentId: previous.id,
            error: e,
          });
        }
        // Whatever the backend answered, nothing keeps watching the attempt that is being replaced.
        const wait = at.waits.get(previousId);
        if (wait) wait.stop(cancelledError(previous));
      }
    }
    ensureLive(at);
    await methodsImpl(id, { fresh: true });
    ensureLive(at);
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
      (!str(record.intentId) || record.intentId === id) &&
      // A storage without expiry must not bring back a checkout from days ago.
      !(typeof record.at === 'number' && at.now() - record.at > RETURN_STATE_TTL_MS)
    ) {
      // Storage is not trusted: only what `persist` saves is ever put back.
      /** @type {Record<string, unknown>} */
      const slices = {};
      for (const name of Object.keys(SNAPSHOT_KEYS)) {
        if (!Object.prototype.hasOwnProperty.call(record.slices, name)) continue;
        const kept = sliceToKeep(name, record.slices[name]);
        if (kept) slices[name] = kept;
      }
      try {
        at.store.restore({ slices });
        restored = slices;
      } catch (e) {
        log(at, 'warn', 'payments: the saved checkout state could not be restored', { error: e });
      }
    }
    safe(() => at.storage.remove(KEYS.returnState));

    let intent;
    try {
      intent = await fetchIntent(at, id, 'payments.resumeAfterRedirect', opts);
    } catch (e) {
      if (is(e, NotFoundError)) {
        if (live(at)) forget(at, id);
        return null;
      }
      const error = /** @type {SdkError} */ (isSdkError(e) ? e : wrap(e));
      if (live(at) && !isAbort(error)) commit(at, { error }, 'error');
      throw error;
    }
    if (!live(at)) return null;
    // The backend's view replaces the restored one before anything else is decided.
    track(at, intent, 'intent/resumed');

    // Let the gateway adapter read what the gateway appended to the return URL.
    /** @type {Record<string, string|string[]>} */
    const returned = {};
    for (const [name, value] of Object.entries(params)) {
      if (!INTENT_PARAMS.includes(name)) returned[name] = value;
    }
    const adapter = adapterOf(intent);
    const awaited = intent.status === 'requires_action' && isPlainObject(intent.action);
    // Never confirmed as far as the backend knows: the gateway's own script may have taken the
    // customer away before the port could post the confirmation (a redirect‑only method).
    const unconfirmed =
      intent.status === 'requires_confirmation' || intent.status === 'requires_method';
    /** The gateway holds a payment for the unconfirmed intent (its proof, if any, was posted). */
    let proven = false;
    if (
      (awaited || unconfirmed) &&
      adapter &&
      isFn(adapter.handleAction) &&
      Object.keys(returned).length > 0
    ) {
      /** @type {Record<string, any>} */
      const step = awaited ? /** @type {PaymentAction} */ (intent.action) : { type: 'redirect' };
      /** @type {ReturnType<typeof gatewayOutcome>|null} */
      let outcome = null;
      try {
        await loaded(adapter, intent);
        const result = await adapter.handleAction(
          forGateway(
            intent,
            /** @type {PaymentAction} */ ({
              ...step,
              params: {
                ...(isPlainObject(step.params) ? step.params : {}),
                returnParams: returned,
              },
            })
          ),
          /** @type {any} */ (null)
        );
        outcome = gatewayOutcome(result, {
          intent,
          gateway: adapter.name,
          code: 'declined',
          message: 'The payment was not completed',
        });
      } catch (e) {
        // The backend stays the authority: without the gateway's reading the result is polled.
        log(at, 'warn', 'payments: the gateway adapter could not process the return URL', {
          gateway: adapter.name,
          error: e,
        });
      }
      // A payment the gateway holds: it says so, or it is processing one it can name (a bare
      // `processing` is also how an answer without a status reads).
      const paid =
        outcome !== null &&
        (outcome.status === 'succeeded' ||
          (outcome.status === 'processing' && outcome.payload !== null));
      if (unconfirmed && outcome && !paid) {
        // Only a payment moves an intent nobody confirmed: a gateway session that is unpaid, or
        // still waits for the customer (who came back without completing the step), is also what
        // a page that was merely reloaded finds, so the intent stays open and is handed back.
        log(at, 'debug', 'payments: the gateway holds no payment for the unconfirmed intent', {
          gateway: adapter.name,
          intentId: id,
        });
        outcome = null;
      }
      // The gateway holds a payment for an intent the backend never saw confirmed: from here on
      // the checkout must not be handed back as unpaid, whatever becomes of the request below.
      if (unconfirmed && outcome) proven = true;
      if (outcome && outcome.payload) {
        try {
          intent = await confirmServer(at, id, { gatewayPayload: outcome.payload }, opts);
        } catch (e) {
          if (isPaymentError(e)) throw e;
          log(at, 'warn', 'payments: the backend did not take the proof of the return URL', {
            gateway: adapter.name,
            error: e,
          });
        }
      }
      ensureLive(at);
      if (outcome && outcome.error && !TERMINAL.has(intent.status)) {
        // The gateway knows the customer did not complete the step: no other result is coming.
        if (outcome.status === 'cancelled') throw await dismissed(at, intent, outcome.error, opts);
        throw flowError(at, id, outcome.error, true);
      }
    }

    let final = settle(at, intent, 'intent/resumed');
    if (
      !proven &&
      (final.status === 'requires_method' || final.status === 'requires_confirmation')
    ) {
      // Never confirmed (the page was reloaded before the customer paid): no result is coming.
      // The checkout is handed back as it is; the intent id stays persisted for a later return.
      // An intent the gateway holds a payment for is never handed back like this, even when the
      // backend could not be told just now: it is watched until the backend has settled it, so
      // the customer is not asked to pay a second time.
      /** @type {PaymentResult & { state?: object }} */
      const pending = { intent: final, booking: null };
      if (restored) pending.state = restored;
      return pending;
    }
    if (final.status !== 'succeeded') {
      /** @type {{ timeoutMs?: number }} */
      const wait = {};
      if (resumeOptions.timeoutMs !== undefined) wait.timeoutMs = resumeOptions.timeoutMs;
      final = await waitOn(at, id, wait, opts);
    }
    ensureLive(at);
    const booking = await bookingAfter(at, final, resumeOptions.onPaid);
    /** @type {PaymentResult & { state?: object }} */
    const out = { intent: final, booking };
    if (restored) out.state = restored;
    return out;
  }

  /**
   * `POST /payments/{id}/cancel`, idempotent (the key is derived from the intent id).
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<unknown>}
   */
  function cancelRequest(at, id, opts) {
    return at.http.post(
      at.endpoints.get('payments.cancel', { id }),
      undefined,
      requestOpts(opts, { idempotencyKey: makeIdempotencyKey('payment-cancel', id) })
    );
  }

  /**
   * Cancel an intent on a given session and record the answer (see `cancelImpl`).
   * @param {NonNullable<typeof a>} at
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @param {SdkError|null} [cause]  the error behind it, when the gateway reported the customer
   *   backed out (kept in `payment.error`, sent with `payment:cancelled`)
   * @returns {Promise<PaymentIntent>}
   */
  async function cancelOn(at, id, opts, cause = null) {
    const res = await cancelRequest(at, id, opts);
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
      const gone = cancelled.status === 'cancelled';
      track(at, cancelled, 'intent/cancelled', gone ? cause : null, true);
      announce(at, cancelled, gone && cause ? cause : undefined);
      const wait = at.waits.get(id);
      if (wait && gone) wait.stop(cause || cancelledError(cancelled));
    }
    return cancelled;
  }

  /**
   * Abort an unconfirmed / awaiting‑action intent (e.g. the customer closed the UPI prompt); a
   * pending `waitForResult` of that intent rejects with `PaymentError{reason:'cancelled'}`. The
   * request is idempotent. Cancelling an intent other than the current one leaves a payment that
   * is still under way in the slice alone. Effects: net `POST /payments/{id}/cancel` · state
   * `payment.intent`, `payment.status` · storage remove · emit `payment:cancelled`.
   * @param {string} [intentId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PaymentIntent>}
   */
  async function cancelImpl(intentId, opts) {
    const at = need('cancel');
    const id = intentIdOf(intentId, 'cancel');
    return cancelOn(at, id, opts);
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
   * Idempotent for the same parts — only a given `onPaid` is taken over, so the booking step can
   * be wired once the modules exist; other parts re‑bind the port (the previous attachment is torn
   * down first). Returns the port itself. Effects: state (slice registration) · listeners on
   * `client:destroyed` (the port destroys itself with its client) and on `auth:login` /
   * `auth:logout` (saved instruments leave the slice and the caches with the identity they
   * belong to).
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
    if (a && a.http === http && a.store === store && a.events === events) {
      if (isFn(deps.onPaid)) a.onPaid = deps.onPaid;
      return port;
    }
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
    /** @type {Array<() => void>} */
    const offs = [];
    /** @type {NonNullable<typeof a>} */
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
      confirming: new Map(),
      resuming: null,
      guards: new Map(),
      offs,
      announced: new Map(),
      unsettled: new Set(),
      saving: new Set(),
      pricing: Promise.resolve(),
      ended: null,
      methodsFor: null,
      quoteFor: null,
    };
    a = at;
    store.registerSlice(SLICE, { initial: INITIAL });
    if (isFn(events.on)) {
      // The listeners follow this attachment, whatever session `clear()` has started on it since.
      const mine = () => a !== null && a.offs === offs;
      const listen = (/** @type {string} */ type, /** @type {() => void} */ fn) => {
        const off = events.on(type, () => {
          if (mine()) fn();
        });
        if (isFn(off)) offs.push(off);
      };
      listen('client:destroyed', destroy);
      listen('auth:login', () => forgetIdentity(/** @type {NonNullable<typeof a>} */ (a)));
      listen('auth:logout', () => forgetIdentity(/** @type {NonNullable<typeof a>} */ (a)));
    }
    return port;
  }

  /**
   * Reset the payment state and start a new session: pending `waitForResult` promises and
   * pipelines (`pay`, `retry`, `handleAction`, `resumeAfterRedirect`) reject with
   * `AbortError{reason:'cleared'}`, and an answer still on its way to a request made before the
   * call no longer writes to the slice, the storage or the events. Requests in flight are not
   * aborted (a confirm must reach the backend). Effects: state `payment` reset · storage remove
   * `payment.intent.id`, `payment.returnState` · timer clear · dom (rendered actions removed).
   * @returns {void}
   */
  function clear() {
    const at = a;
    if (!at) return;
    at.ended = 'cleared';
    stopAll(at, new AbortError('The payment state was cleared', { reason: 'cleared' }));
    /** @type {NonNullable<typeof a>} */
    const next = {
      ...at,
      waits: new Map(),
      cleanups: new Set(),
      creating: new Map(),
      confirming: new Map(),
      resuming: null,
      announced: new Map(),
      unsettled: new Set(),
      saving: new Set(),
      pricing: Promise.resolve(),
      ended: null,
      methodsFor: null,
      quoteFor: null,
    };
    a = next;
    forget(next);
    if (safe(() => next.store.hasSlice(SLICE)) === false) return;
    try {
      next.store.reset(SLICE);
    } catch {
      commit(next, { ...INITIAL }, 'clear');
    }
  }

  /**
   * Detach the port: stop every poller and countdown (pending `waitForResult` promises and
   * pipelines reject with `AbortError{reason:'destroyed'}`), remove rendered actions, unmount
   * gateway elements, abort the port's in‑flight requests and drop its listeners. The store slice
   * and the persisted redirect state are left alone (a redirect in progress must survive the
   * page). The port can be attached again. Effects: timer clear · dom · listeners removed.
   * @returns {void}
   */
  function destroy() {
    for (const element of [...mounted.keys()]) unmount(element);
    const at = a;
    if (!at) return;
    at.ended = 'destroyed';
    a = null;
    stopAll(at, new AbortError('The payments port was destroyed', { reason: 'destroyed' }));
    at.creating.clear();
    at.confirming.clear();
    for (const off of at.offs.splice(0)) safe(off);
    safe(() => at.http.abort(TAG, 'destroyed'));
  }

  /**
   * Wrap a network function: rejects with `ConfigError` while detached, and runs behind the access
   * guard of the attachment (`payments.<key>`) when there is one — a guard that cannot be built
   * rejects the call, it never lets it through unguarded. Never throws synchronously.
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
            guard = at.access.guard(`payments.${key}`, fn);
            if (!isFn(guard)) {
              throw new ConfigError(`payments.${key}: access.guard did not return a function`, {
                details: { path: 'payments.access', fn: key },
              });
            }
            at.guards.set(key, guard);
          }
          run = guard;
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
   * what was saved of the store before the redirect (`payment`, the picked `offers`, the chosen
   * `ancillaries`; the booking is fetched again by `onPaid`), fetches the intent, lets the gateway
   * adapter read the return parameters and continues `waitForResult`. The adapter is asked for an
   * intent that awaits an action and for one the backend never saw confirmed (a gateway that took
   * the customer away itself): its proof is posted as `gatewayPayload`; a gateway that reports the
   * awaited step as not completed rejects. For an unconfirmed intent only a payment counts
   * (`succeeded`, or `processing` with a payload): one the gateway holds no payment for — failed,
   * cancelled, or a step the customer left open — stays open, and nothing is posted. Resolves
   * `null` — without any network call or guest session — when there is nothing to resume, and
   * `{ intent, booking: null, state? }` at once for an intent that is still unconfirmed (the page
   * was reloaded mid‑checkout: there is no result to wait for; its id stays persisted) — never
   * for one the gateway proved paid: that one is watched until the backend has settled it, also
   * when the backend could not be told (`TimeoutError` when it never does). Calls made while one
   * is running share it, so the saved state is consumed exactly once. Effects: net
   * `GET /payments/{id}` ×n, possibly `POST /payments/{id}/confirm` · state restore + `payment` ·
   * storage consume `payment.returnState` · timer · emit per outcome.
   * @param {{ url?: string, timeoutMs?: number, onPaid?: OnPaid }} [resumeOptions]  `url`: the
   *   return URL (default: the current page)
   * @param {RequestOpts} [opts]
   * @returns {Promise<(PaymentResult & { state?: object }) | null>}
   * @throws {PaymentError|TimeoutError}
   */
  function resumeAfterRedirect(resumeOptions = {}, opts) {
    try {
      const at = need('resumeAfterRedirect');
      // A page that asks twice (two components, an effect that runs twice) resumes once.
      if (at.resuming) return at.resuming;
      const given = isPlainObject(resumeOptions) ? resumeOptions : {};
      const found = resumable(at, given);
      if (!found) return Promise.resolve(null);
      const run = resumeGated(found, given, opts);
      at.resuming = run;
      const done = () => {
        if (at.resuming === run) at.resuming = null;
      };
      run.then(done, done);
      return run;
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
