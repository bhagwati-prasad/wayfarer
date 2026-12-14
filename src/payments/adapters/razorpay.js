/**
 * Razorpay gateway adapter — `@wayfarer/sdk/payments/razorpay` (docs/api/07-booking.md §2).
 * `razorpayAdapter({ keyId, theme?, prefill? })` returns a `GatewayAdapter` named `'razorpay'` that
 * loads Checkout.js at call time (never bundled) and, on `confirm(intent)`, opens Razorpay Checkout
 * (cards / UPI / net‑banking / wallets / EMI, narrowed to `intent.method.type`) for the order the
 * backend created for the intent. The checkout `handler` resolves `confirm()` with `{
 * razorpay_payment_id, razorpay_order_id, razorpay_signature }` — the `gatewayPayload` the waiting
 * `payments.confirm` posts for the server to verify — closing the modal resolves it as `cancelled`
 * (which the payments port turns into a cancelled payment), and `payment.failed` is mapped to a
 * `PaymentError`. Razorpay renders its own modal, so `mount` only returns a lightweight
 * `GatewayElement`. This script must not call the OTA backend, must not verify signatures or capture
 * payments (server‑side work), must not open two checkouts at once or round the amount it shows,
 * must not see card / UPI / bank data (the Razorpay iframe owns it), must not touch `window` /
 * `document` at import time, must not log, and must never let a vendor exception escape as anything
 * but an `SdkError` subclass.
 */

import {
  ConfigError,
  ConflictError,
  PaymentError,
  ValidationError,
  isSdkError,
  wrap,
} from '../../errors/index.js';
import { fromMinor, toMinor } from '../../utils/money.js';
import { loadScript } from './loader.js';

/** @typedef {import('../../types.js').GatewayAdapter} GatewayAdapter */
/** @typedef {import('../../types.js').GatewayElement} GatewayElement */
/** @typedef {import('../../types.js').PaymentIntent} PaymentIntent */
/** @typedef {import('../../errors/index.js').PaymentReason} PaymentReason */

/**
 * @typedef {Object} RazorpayAdapterOptions
 * @property {string} keyId          Razorpay key id (`rzp_live_…` / `rzp_test_…`).
 * @property {{ color?: string, backdrop_color?: string, hide_topbar?: boolean }} [theme]  Checkout theme.
 * @property {{ name?: string, email?: string, contact?: string }} [prefill]  Customer details to prefill.
 * @property {string} [name]         Business name shown in the checkout.
 * @property {Function} [Razorpay]   Injected vendor constructor (`window.Razorpay`), for tests and
 *   for hosts that load Checkout.js themselves. Nothing is loaded when given.
 * @property {string} [scriptUrl]    Checkout.js URL (default `https://checkout.razorpay.com/v1/checkout.js`).
 * @property {string} [nonce]        CSP nonce for the injected `<script>`.
 * @property {object} [checkout]     Further Checkout options (`description`, `image`, `notes`,
 *   `config`, `retry`, `timeout`, `modal` …); the keys this adapter computes always win.
 * @property {number} [timeoutMs]    Time budget of the script load.
 */

/**
 * @typedef {Object} RazorpayMountOptions
 * @property {PaymentIntent} [intent]                 Intent the element belongs to.
 * @property {RazorpayAdapterOptions['prefill']} [prefill]  Per‑payment prefill, merged over the adapter's.
 * @property {RazorpayAdapterOptions['theme']} [theme]      Per‑payment theme, merged over the adapter's.
 */

/**
 * What `confirm` resolves with. A `failed` payload (and a `cancelled` one after a cancelled attempt)
 * carries the mapped `PaymentError` as `error` plus its `code` (`PAYMENT_…`), `reason` and `message`
 * as plain strings, which is what the payments port reads.
 * @typedef {Object} RazorpayResult
 * @property {'processing'|'cancelled'|'failed'} status
 * @property {{ razorpay_payment_id?: string, razorpay_order_id?: string, razorpay_signature?: string, error?: PaymentError, code?: string, reason?: PaymentReason, message?: string }} [payload]
 */

/**
 * One `confirm()` in flight.
 * @typedef {Object} CheckoutSession
 * @property {string} key                       the intent (else the order) it was opened for
 * @property {Promise<RazorpayResult>} promise  what every `confirm()` call made meanwhile returns
 * @property {object} [el]                      the element it was opened for
 * @property {boolean} cancelled                set by `unmount` (before or after the modal opened)
 * @property {() => void} cancel                resolve as `cancelled` and close the modal
 */

const NAME = 'razorpay';
const RAZORPAY_CHECKOUT_URL = 'https://checkout.razorpay.com/v1/checkout.js';
/** `intent.method.type` values Razorpay Checkout can be narrowed to. */
const RESTRICTABLE = ['card', 'upi', 'netbanking', 'wallet', 'emi'];
/** Every method switch of Checkout's `method` option; the ones not chosen are turned off. */
const METHOD_SWITCHES = [...RESTRICTABLE, 'paylater'];

/** Razorpay `error.reason` → PaymentError reason, first match wins (checked before `error.code`). @type {[RegExp, PaymentReason][]} */
const REASON_RULES = [
  [/cancel/, 'cancelled'],
  [/insufficient/, 'insufficient_funds'],
  [/risk|fraud/, 'fraud'],
  [/authentication|otp|incorrect_pin|pin_attempts/, 'authentication_failed'],
  [/expired|timed_out|timeout/, 'expired'],
  [/not_supported|not_enabled|not_allowed|unsupported/, 'method_unavailable'],
];

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Copy of `o` without `undefined` / `null` values.
 * @param {Record<string, unknown>} o
 * @returns {Record<string, any>}
 */
function defined(o) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(o)) {
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/**
 * @param {string} path @param {string} message @param {string} [code]
 * @returns {ValidationError}
 */
function invalid(path, message, code = 'required') {
  return new ValidationError(`razorpay: ${message}`, { issues: [{ path, code, message }] });
}

/**
 * The element the lightweight `GatewayElement` is anchored to: an element, or the first match of a
 * selector.
 * @param {unknown} container
 * @returns {HTMLElement}
 * @throws {ValidationError} when nothing usable is found
 */
function resolveContainer(container) {
  /** @type {any} */
  let el = container;
  if (typeof container === 'string') {
    const doc = globalThis.document;
    try {
      el = doc && typeof doc.querySelector === 'function' ? doc.querySelector(container) : null;
    } catch {
      el = null;
    }
  }
  if (!isObject(el) || el.nodeType !== 1) {
    throw invalid(
      'container',
      'container must be an element or a selector matching one',
      'invalid'
    );
  }
  return /** @type {HTMLElement} */ (/** @type {unknown} */ (el));
}

/**
 * Listener registry behind `GatewayElement.on`. `ready` is sticky: a listener added after
 * Checkout.js loaded is called on the next microtask. A failing `change` / `ready` listener is
 * reported to the `error` listeners instead of breaking the Razorpay callback it runs in; a failing
 * `error` listener is dropped.
 * @returns {{ on: GatewayElement['on'], emit: (evt: string, payload?: unknown) => void, clear: () => void }}
 */
function createEvents() {
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map();
  /** @type {{ payload: unknown }|null} */
  let ready = null;
  /** @param {Function} fn @param {string} evt @param {unknown} payload */
  function call(fn, evt, payload) {
    try {
      fn(payload);
    } catch (e) {
      if (evt !== 'error') emit('error', wrap(e));
    }
  }
  /** @param {string} evt @param {unknown} [payload] */
  function emit(evt, payload) {
    if (evt === 'ready') ready = { payload };
    for (const fn of Array.from(listeners.get(evt) || [])) call(fn, evt, payload);
  }
  /** @type {GatewayElement['on']} */
  function on(evt, fn) {
    if (typeof fn !== 'function') return () => {};
    const set = listeners.get(evt) || new Set();
    listeners.set(evt, set);
    set.add(fn);
    if (evt === 'ready' && ready) {
      const { payload } = ready;
      Promise.resolve().then(() => {
        if (set.has(fn)) call(fn, evt, payload);
      });
    }
    return () => {
      set.delete(fn);
    };
  }
  return {
    on,
    emit,
    clear: () => {
      ready = null;
      listeners.forEach((set) => set.clear());
      listeners.clear();
    },
  };
}

/**
 * Anything Razorpay threw → `SdkError` (SDK errors pass through, the rest become
 * `PaymentError{reason:'gateway'}` with the original as `cause`).
 * @param {unknown} e
 * @param {string} message
 * @returns {Error}
 */
function gatewayError(e, message) {
  if (isSdkError(e)) return /** @type {Error} */ (e);
  return new PaymentError(str(/** @type {any} */ (e)?.message) || message, {
    reason: 'gateway',
    details: { gateway: NAME },
    cause: e,
  });
}

/**
 * `payment.failed` response → `PaymentError`. The failure `reason` decides first (`payment_failed`
 * and anything unlisted fall through), then the error class: `GATEWAY_ERROR` / `SERVER_ERROR` →
 * `gateway`, `BAD_REQUEST_ERROR` and the rest → `declined`.
 * @param {any} response  `{ error: { code, description, source, step, reason, metadata } }`
 * @returns {PaymentError}
 */
function toPaymentError(response) {
  const e = isObject(response?.error) ? response.error : {};
  const code = str(e.code);
  const failure = (str(e.reason) || '').toLowerCase();
  const rule = REASON_RULES.find(([pattern]) => pattern.test(failure));
  /** @type {PaymentReason} */
  const reason = rule
    ? rule[1]
    : code === 'GATEWAY_ERROR' || code === 'SERVER_ERROR'
      ? 'gateway'
      : 'declined';
  const metadata = isObject(e.metadata) ? e.metadata : {};
  return new PaymentError(str(e.description) || 'Payment failed', {
    reason,
    details: defined({
      gateway: NAME,
      code,
      reason: str(e.reason),
      source: str(e.source),
      step: str(e.step),
      paymentId: str(metadata.payment_id),
      orderId: str(metadata.order_id),
    }),
  });
}

/**
 * Id of the Razorpay order the backend created for the intent: `intent.gatewayOrderId`, else
 * `intent.action.params.orderId` (`order_id`), else `intent.clientSecret` (the gateway handle a
 * `PaymentIntent` carries).
 * @param {any} intent
 * @returns {string|undefined}
 */
function orderIdOf(intent) {
  const params = isObject(intent?.action?.params) ? intent.action.params : {};
  return (
    str(intent?.gatewayOrderId) ||
    str(params.orderId) ||
    str(params.order_id) ||
    str(intent?.clientSecret)
  );
}

/**
 * Canonical form of a plain decimal (`"012.50"` → `"12.5"`), `undefined` for anything else.
 * @param {unknown} value
 * @returns {string|undefined}
 */
function plainDecimal(value) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';
  const m = /^\+?(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  const int = m[1].replace(/^0+(?=\d)/, '') || '0';
  const frac = (m[2] || '').replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

/**
 * Amount of the intent in the currency's minor units, as Checkout expects it. The conversion is
 * exact: an amount with more decimals than the currency has (which `toMinor` would round) is
 * refused, so the checkout never shows a figure that differs from the intent.
 * @param {PaymentIntent} intent
 * @returns {{ amount: number, currency: string }}
 * @throws {ValidationError} when the intent has no valid amount
 */
function amountOf(intent) {
  if (!isObject(intent?.amount)) throw invalid('intent.amount', 'the intent has no amount');
  const minor = toMinor(intent.amount);
  const amount = Number(minor);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw invalid('intent.amount', 'the intent amount must be a positive amount', 'invalid');
  }
  const currency = String(intent.amount.currency).trim().toUpperCase();
  const given = plainDecimal(intent.amount.amount);
  if (given !== undefined && given !== plainDecimal(fromMinor(minor, currency).amount)) {
    throw invalid(
      'intent.amount',
      `the intent amount has more decimals than ${currency} allows`,
      'precision'
    );
  }
  return { amount, currency };
}

/**
 * Create the Razorpay `GatewayAdapter` for `createPayments({ gateways })`.
 *
 * - `load()` — loads Checkout.js once, or uses the injected `Razorpay` constructor.
 * - `mount(container, { intent?, prefill?, theme? })` — loads Checkout.js and resolves with a
 *   lightweight `GatewayElement` anchored to the container (`isComplete()` is always `true`: there
 *   is nothing to fill in before the modal opens; `on('ready')` fires once Checkout.js is loaded,
 *   `on('error')` for every failed attempt inside the modal).
 * - `confirm(intent, el?)` — `new Razorpay({ key, order_id, amount, currency, name, prefill, theme,
 *   method, handler, modal: { ondismiss } }).open()`, with `order_id` from `intent.gatewayOrderId`
 *   (else `intent.action.params.orderId`, else `intent.clientSecret`), `amount` in exact minor
 *   units and, when `intent.method.type` is `card | upi | netbanking | wallet | emi`, only that
 *   method enabled and preselected. Resolves `{ status: 'processing', payload: {
 *   razorpay_payment_id, razorpay_order_id, razorpay_signature } }` from the handler (the proof
 *   `payments.confirm` posts as `gatewayPayload`), `{ status: 'cancelled' }` when the payer
 *   dismisses the modal, and `{ status: 'failed', payload: { razorpay_payment_id?,
 *   razorpay_order_id?, error, code, reason, message } }` (`error` = mapped `PaymentError`, the
 *   rest repeats it as plain strings; `cancelled` when the last attempt was cancelled) when the
 *   payer dismisses it after a failed attempt — or at once when in‑modal retry is switched off
 *   (`checkout.retry.enabled === false`). One checkout at a time: while one is open, further
 *   `confirm` calls for the same intent return the same promise and a call for another intent
 *   rejects with `ConflictError{code:'PAYMENT_IN_PROGRESS'}`. The checkout is never reopened or
 *   retried by this script.
 * - `unmount(el)` — closes a checkout opened for the element; its `confirm` resolves as `cancelled`.
 *
 * Effects: dom (Razorpay's modal iframe) · gateway script load · gateway network calls (not through
 * `http`).
 * @param {RazorpayAdapterOptions} options
 * @returns {GatewayAdapter}
 * @throws {ConfigError} when `keyId` is missing
 */
export function razorpayAdapter(options) {
  const config = isObject(options) ? options : {};
  const keyId = str(config.keyId);
  if (!keyId) {
    throw new ConfigError('razorpayAdapter: keyId is required', {
      details: { issues: [{ path: 'keyId', code: 'required', message: 'keyId is required' }] },
    });
  }
  const injected = typeof config.Razorpay === 'function' ? config.Razorpay : undefined;
  const extra = isObject(config.checkout) ? config.checkout : {};

  /** The Razorpay constructor, loaded once per adapter. @type {Promise<any>|null} */
  let checkout = null;
  /** The checkout currently opening / open, if any. @type {CheckoutSession|null} */
  let active = null;
  /** Internals of the elements this adapter mounted. @type {WeakMap<object, Record<string, any>>} */
  const mounted = new WeakMap();

  /** @returns {Promise<any>} */
  function getCheckout() {
    if (injected) return Promise.resolve(injected);
    if (checkout) return checkout;
    const pending = loadScript(str(config.scriptUrl) || RAZORPAY_CHECKOUT_URL, {
      globalName: 'Razorpay',
      nonce: str(config.nonce),
      timeoutMs: config.timeoutMs,
    });
    checkout = pending;
    // A failed load must not poison the adapter: the next call starts over.
    pending.catch(() => {
      if (checkout === pending) checkout = null;
    });
    return pending;
  }

  /** @type {GatewayAdapter['load']} */
  async function load() {
    await getCheckout();
  }

  /**
   * @param {HTMLElement|string} container
   * @param {RazorpayMountOptions} [opts]
   * @returns {Promise<GatewayElement>}
   */
  async function mount(container, opts) {
    const o = isObject(opts) ? opts : {};
    const host = resolveContainer(container);
    await getCheckout();
    const events = createEvents();
    /** @type {GatewayElement} */
    const gatewayElement = { el: host, isComplete: () => true, on: events.on };
    mounted.set(gatewayElement, {
      events,
      prefill: isObject(o.prefill) ? o.prefill : undefined,
      theme: isObject(o.theme) ? o.theme : undefined,
    });
    events.emit('ready', {});
    return gatewayElement;
  }

  /**
   * Checkout options for one intent, without the callbacks.
   * @param {PaymentIntent} intent
   * @param {Record<string, any>|undefined} record  internals of the mounted element, if any
   * @returns {Record<string, any>}
   * @throws {ValidationError} when the intent has no Razorpay order id or no valid amount
   */
  function checkoutOptions(intent, record) {
    const orderId = orderIdOf(intent);
    if (!orderId) {
      throw invalid('intent.gatewayOrderId', 'the intent carries no Razorpay order id');
    }
    const { amount, currency } = amountOf(intent);
    const type = str(intent?.method?.type);
    const restricted = type !== undefined && RESTRICTABLE.includes(type);
    const prefill = {
      ...(isObject(extra.prefill) ? extra.prefill : {}),
      ...(isObject(config.prefill) ? config.prefill : {}),
      ...(record?.prefill || {}),
      ...(restricted ? { method: type } : {}),
    };
    const theme = {
      ...(isObject(extra.theme) ? extra.theme : {}),
      ...(isObject(config.theme) ? config.theme : {}),
      ...(record?.theme || {}),
    };
    return {
      ...extra,
      key: keyId,
      order_id: orderId,
      amount,
      currency,
      ...defined({ name: str(config.name) || str(extra.name) }),
      ...(Object.keys(prefill).length ? { prefill } : {}),
      ...(Object.keys(theme).length ? { theme } : {}),
      ...(restricted
        ? { method: Object.fromEntries(METHOD_SWITCHES.map((method) => [method, method === type])) }
        : {}),
    };
  }

  /**
   * Open Razorpay Checkout for the intent and wait for its outcome.
   * @param {PaymentIntent} intent
   * @param {GatewayElement|undefined} el
   * @param {CheckoutSession} session
   * @returns {Promise<RazorpayResult>}
   */
  async function open(intent, el, session) {
    const record = el ? mounted.get(el) : undefined;
    if (el && !record) {
      throw invalid('element', 'the element was not mounted by this adapter', 'invalid');
    }
    const base = checkoutOptions(intent, record);
    const Razorpay = await getCheckout();
    if (typeof Razorpay !== 'function') {
      throw new PaymentError('Checkout.js did not expose the Razorpay constructor', {
        reason: 'gateway',
        details: { gateway: NAME },
      });
    }
    // Unmounted while Checkout.js was still loading: never open the modal.
    if (session.cancelled) return { status: 'cancelled' };
    const retryDisabled = isObject(extra.retry) && extra.retry.enabled === false;

    return new Promise((resolve, reject) => {
      let settled = false;
      /** Last failed attempt inside the modal. @type {{ error: PaymentError, ids: Record<string, any> }|null} */
      let failure = null;
      /** @type {any} */
      let instance;
      /** @param {RazorpayResult} result */
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      /** @param {{ error: PaymentError, ids: Record<string, any> }} last */
      const fail = (last) =>
        finish({
          // An attempt the payer cancelled is a cancellation, not a decline.
          status: last.error.reason === 'cancelled' ? 'cancelled' : 'failed',
          payload: {
            ...last.ids,
            error: last.error,
            code: last.error.code,
            reason: last.error.reason,
            message: last.error.message,
          },
        });
      const close = () => {
        try {
          if (typeof instance?.close === 'function') instance.close();
        } catch {
          // The modal is already gone.
        }
      };
      session.cancel = () => {
        session.cancelled = true;
        finish({ status: 'cancelled' });
        close();
      };

      try {
        instance = new Razorpay({
          ...base,
          // Razorpay only calls this for a payment it accepted: always handed on as `processing`
          // (never as a failure, which would invite a second payment); the server verifies it.
          /** @param {any} response */
          handler: (response) =>
            finish({
              status: 'processing',
              payload: defined({
                razorpay_payment_id: str(response?.razorpay_payment_id),
                razorpay_order_id: str(response?.razorpay_order_id) || base.order_id,
                razorpay_signature: str(response?.razorpay_signature),
              }),
            }),
          modal: {
            ...(isObject(extra.modal) ? extra.modal : {}),
            ondismiss: () => (failure ? fail(failure) : finish({ status: 'cancelled' })),
          },
        });
        instance.on('payment.failed', (/** @type {any} */ response) => {
          if (settled) return;
          const error = toPaymentError(response);
          const metadata = isObject(response?.error?.metadata) ? response.error.metadata : {};
          failure = {
            error,
            ids: defined({
              razorpay_payment_id: str(metadata.payment_id),
              razorpay_order_id: str(metadata.order_id),
            }),
          };
          record?.events.emit('error', error);
          // With in-modal retry off there is no second attempt (and no dismiss to wait for).
          if (retryDisabled) {
            fail(failure);
            close();
          }
        });
        instance.open();
      } catch (e) {
        settled = true;
        reject(gatewayError(e, 'Razorpay Checkout could not be opened'));
      }
    });
  }

  /**
   * @param {PaymentIntent} intent
   * @param {GatewayElement} [el]
   * @returns {Promise<RazorpayResult>}
   */
  function confirm(intent, el) {
    const key = str(intent?.id) || orderIdOf(intent) || '';
    if (active) {
      // A double submit shares the checkout on screen; another payment has to wait for it.
      if (active.key === key) return active.promise;
      return Promise.reject(
        new ConflictError('Another Razorpay checkout is still open', {
          code: 'PAYMENT_IN_PROGRESS',
          retryable: true,
          details: defined({ gateway: NAME, intentId: str(intent?.id), open: active.key }),
        })
      );
    }
    /** @type {CheckoutSession} */
    const session = {
      key,
      promise: /** @type {any} */ (null),
      el,
      cancelled: false,
      cancel: () => {
        session.cancelled = true;
      },
    };
    const release = () => {
      if (active === session) active = null;
    };
    active = session;
    session.promise = open(intent, el, session).then(
      (result) => {
        release();
        return result;
      },
      (e) => {
        release();
        throw e;
      }
    );
    return session.promise;
  }

  /** @type {NonNullable<GatewayAdapter['unmount']>} */
  function unmount(el) {
    const record = el ? mounted.get(el) : undefined;
    if (!record) return;
    mounted.delete(el);
    if (active && active.el === el) active.cancel();
    record.events.clear();
  }

  return { name: NAME, load, mount, confirm, unmount };
}
