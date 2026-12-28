/**
 * Stripe gateway adapter — `@wayfarer/sdk/payments/stripe` (docs/api/07-booking.md §2).
 * `stripeAdapter({ publishableKey, appearance?, locale? })` returns a `GatewayAdapter` named
 * `'stripe'` that loads Stripe.js v3 at call time (never bundled), mounts a Payment Element — or the
 * Express Checkout Element for Apple Pay / Google Pay — against `intent.clientSecret`, confirms with
 * `stripe.confirmPayment({ …, redirect: 'if_required' })` (3‑DS is driven by Stripe itself) and
 * reads the outcome of a redirect return with `stripe.retrievePaymentIntent`. Results are reduced to
 * `{ status, payload: { paymentIntentId, error?, code?, reason?, message? } }` for the payments
 * port; Stripe's error codes become `PaymentError` reasons. A confirmation is never repeated by this
 * script: a double submit shares the one in flight, and a confirmation that ended in a connection /
 * API error is looked up once (`retrievePaymentIntent`, a read) instead of being reported as failed
 * on a guess. This script must not call the OTA backend, must not read or keep card data (the hosted
 * iframes own it; only ids, statuses and error codes pass through here), must not let the client
 * secret leak into an error message, must not touch `window` / `document` at import time, must not
 * log, and must never let a vendor exception escape as anything but an `SdkError` subclass.
 */

import {
  ConfigError,
  NetworkError,
  PaymentError,
  ValidationError,
  isSdkError,
  wrap,
} from '../../errors/index.js';
import { currentUrlParams, parseQuery } from '../../utils/url.js';
import { loadScript } from './loader.js';

/** @typedef {import('../../types.js').GatewayAdapter} GatewayAdapter */
/** @typedef {import('../../types.js').GatewayElement} GatewayElement */
/** @typedef {import('../../types.js').PaymentAction} PaymentAction */
/** @typedef {import('../../types.js').PaymentIntent} PaymentIntent */
/** @typedef {import('../../errors/index.js').PaymentReason} PaymentReason */

/**
 * @typedef {Object} StripeAdapterOptions
 * @property {string} [publishableKey]  Stripe publishable key (`pk_…`); required unless `stripe` is
 *   an already initialised Stripe instance.
 * @property {object} [appearance]      Elements Appearance API object.
 * @property {string} [locale]          Stripe locale (`'auto'`, `'en'`, `'fr'` …) for Stripe.js and Elements.
 * @property {Function|object} [stripe] Injected vendor object: the `Stripe` global (a function, called
 *   with the publishable key) or an initialised instance — for tests and for hosts that load
 *   Stripe.js themselves. Nothing is loaded when given.
 * @property {string} [scriptUrl]       Stripe.js URL (default `https://js.stripe.com/v3/`).
 * @property {string} [nonce]           CSP nonce for the injected `<script>`.
 * @property {string} [stripeAccount]   Connected account id, passed to `Stripe()`.
 * @property {string} [apiVersion]      API version override, passed to `Stripe()`.
 * @property {number} [timeoutMs]       Time budget of the script load.
 */

/**
 * @typedef {Object} StripeMountOptions
 * @property {PaymentIntent} [intent]      Intent to pay; its `clientSecret` binds the Elements group.
 * @property {string} [clientSecret]       Client secret, when no intent object is at hand.
 * @property {boolean|object} [expressCheckout]  Mount the Express Checkout Element (Apple Pay /
 *   Google Pay / Link) instead of the Payment Element; an object is passed as its options.
 * @property {object} [appearance]         Appearance override (alias: `style`, as `payments.mount` names it).
 * @property {object} [style]              See `appearance`.
 * @property {string} [locale]             Locale override.
 * @property {string|object} [layout]      Payment Element `layout`.
 * @property {object} [fields]             Payment Element `fields` (which billing details Stripe collects).
 * @property {object} [elementOptions]     Further options of the created element.
 * @property {string} [returnUrl]          Where Stripe sends the customer back after a redirect‑only
 *   method, when the intent names none (the payments port passes its configured return URL).
 */

/**
 * What `confirm` / `handleAction` resolve with. A `failed` / `cancelled` payload carries the mapped
 * `PaymentError` as `error` plus its `code` (`PAYMENT_…`), `reason` and `message` as plain strings,
 * which is what the payments port reads.
 * @typedef {Object} StripeResult
 * @property {'succeeded'|'processing'|'requires_action'|'failed'|'cancelled'} status
 * @property {{ paymentIntentId?: string, error?: PaymentError, code?: string, reason?: PaymentReason, message?: string }} payload
 */

const NAME = 'stripe';
const STRIPE_JS_URL = 'https://js.stripe.com/v3/';
const REDACTED = '[redacted]';
/** Anything shaped like a Stripe client secret (`pi_…_secret_…`, `seti_…_secret_…`). */
const CLIENT_SECRET_RE = /\b[A-Za-z]+_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/g;

/** Error types after which the confirmation may still have reached Stripe (the answer got lost). */
const INDETERMINATE_TYPES = new Set(['api_connection_error', 'api_error', 'rate_limit_error']);
/** PaymentIntent statuses that mean money is taken, authorised or on its way. */
const PAID_STATUSES = new Set(['succeeded', 'processing', 'requires_capture']);
/** PaymentIntent statuses a confirmation leaves behind once it took effect. */
const PROGRESSED_STATUSES = new Set([
  ...PAID_STATUSES,
  'requires_action',
  'requires_source_action',
  'canceled',
]);

/** Stripe `decline_code` → PaymentError reason (checked before `code`). @type {Map<string, PaymentReason>} */
const DECLINE_REASONS = new Map([
  ['insufficient_funds', 'insufficient_funds'],
  ['expired_card', 'expired'],
  ['authentication_required', 'authentication_failed'],
  ['fraudulent', 'fraud'],
  ['stolen_card', 'fraud'],
  ['lost_card', 'fraud'],
  ['pickup_card', 'fraud'],
  ['merchant_blacklist', 'fraud'],
  ['card_not_supported', 'method_unavailable'],
  ['currency_not_supported', 'method_unavailable'],
]);

/** Stripe error `code` → PaymentError reason. @type {Map<string, PaymentReason>} */
const CODE_REASONS = new Map([
  ['card_declined', 'declined'],
  ['incorrect_cvc', 'declined'],
  ['incorrect_number', 'declined'],
  ['incorrect_zip', 'declined'],
  ['invalid_cvc', 'declined'],
  ['invalid_number', 'declined'],
  ['invalid_expiry_month', 'declined'],
  ['invalid_expiry_year', 'declined'],
  ['insufficient_funds', 'insufficient_funds'],
  ['authentication_required', 'authentication_failed'],
  ['payment_intent_authentication_failure', 'authentication_failed'],
  ['setup_intent_authentication_failure', 'authentication_failed'],
  ['expired_card', 'expired'],
  ['payment_intent_payment_attempt_expired', 'expired'],
  ['payment_method_not_available', 'method_unavailable'],
  ['payment_method_unactivated', 'method_unavailable'],
  ['payment_method_unsupported_type', 'method_unavailable'],
  ['payment_method_currency_mismatch', 'method_unavailable'],
  ['processing_error', 'gateway'],
]);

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
  return new ValidationError(`stripe: ${message}`, { issues: [{ path, code, message }] });
}

/**
 * The element to mount into: an element, or the first match of a selector.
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
 * Listener registry behind `GatewayElement.on`. `ready` is sticky: a listener added after the
 * element became ready is called on the next microtask. A failing `change` / `ready` listener is
 * reported to the `error` listeners instead of breaking the Stripe callback it runs in; a failing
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
 * PaymentIntent id embedded in a client secret (`pi_123_secret_abc` → `pi_123`).
 * @param {string|undefined} clientSecret
 * @returns {string|undefined}
 */
function intentIdOf(clientSecret) {
  const at = typeof clientSecret === 'string' ? clientSecret.indexOf('_secret_') : -1;
  return at > 0 ? /** @type {string} */ (clientSecret).slice(0, at) : undefined;
}

/**
 * Vendor message without client secrets: Stripe echoes the value it was given in some integration
 * errors ("… You specified: pi_…_secret_…"), and error messages end up in the store, in events and
 * in logs.
 * @param {unknown} message
 * @param {string} [clientSecret]  the secret in use, redacted whatever its shape
 * @returns {string|undefined}
 */
function scrub(message, clientSecret) {
  const text = str(message);
  if (!text) return undefined;
  const known = clientSecret ? text.split(clientSecret).join(REDACTED) : text;
  return known.replace(CLIENT_SECRET_RE, REDACTED);
}

/**
 * Absolute form of a return URL (Stripe rejects relative ones); unchanged when it cannot be resolved.
 * @param {string|undefined} url
 * @returns {string|undefined}
 */
function absoluteUrl(url) {
  if (!url) return undefined;
  try {
    return new URL(url, str(globalThis.location?.href)).href;
  } catch {
    return url;
  }
}

/**
 * Run `run` unless a call for the same `key` is still in flight, in which case that one is shared.
 * @template T
 * @param {Map<string, Promise<T>>} flights
 * @param {string} key
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
function shared(flights, key, run) {
  const running = flights.get(key);
  if (running) return running;
  const pending = run();
  flights.set(key, pending);
  const release = () => {
    if (flights.get(key) === pending) flights.delete(key);
  };
  pending.then(release, release);
  return pending;
}

/**
 * Stripe error object → `PaymentError`. Only codes and ids are kept on `details`; the raw error
 * (which embeds the payment method and the intent with its client secret) is deliberately not
 * attached.
 * @param {Record<string, any>} error  Stripe `error` / `last_payment_error`
 * @param {string} [paymentIntentId]
 * @param {string} [clientSecret]  redacted from the message
 * @returns {PaymentError}
 */
function toPaymentError(error, paymentIntentId, clientSecret) {
  const e = isObject(error) ? error : {};
  const code = str(e.code);
  const declineCode = str(e.decline_code);
  /** @type {PaymentReason} */
  const reason =
    (declineCode && DECLINE_REASONS.get(declineCode)) ||
    (code && CODE_REASONS.get(code)) ||
    (e.type === 'card_error' ? 'declined' : 'gateway');
  return new PaymentError(scrub(e.message, clientSecret) || 'Payment failed', {
    reason,
    details: defined({ gateway: NAME, type: str(e.type), code, declineCode, paymentIntentId }),
  });
}

/**
 * Result of a payment that did not go through. The payments port reads `code` / `reason` /
 * `message` off the payload (it maps `PAYMENT_…` codes back to the reason), hosts using the adapter
 * directly get the `PaymentError` itself.
 * @param {'failed'|'cancelled'} status
 * @param {PaymentError} error
 * @param {string} [paymentIntentId]
 * @returns {StripeResult}
 */
function unpaid(status, error, paymentIntentId) {
  return {
    status,
    payload: defined({
      paymentIntentId,
      error,
      code: error.code,
      reason: error.reason,
      message: error.message,
    }),
  };
}

/**
 * Anything a vendor call threw → `SdkError` (SDK errors pass through, the rest become
 * `PaymentError{reason:'gateway'}` with the original as `cause`).
 * @param {unknown} e
 * @param {string} message
 * @param {string} [clientSecret]  redacted from the vendor message
 * @returns {Error}
 */
function gatewayError(e, message, clientSecret) {
  if (isSdkError(e)) return /** @type {Error} */ (e);
  return new PaymentError(scrub(/** @type {any} */ (e)?.message, clientSecret) || message, {
    reason: 'gateway',
    details: { gateway: NAME },
    cause: e,
  });
}

/**
 * PaymentIntent → adapter result, by its status.
 * @param {Record<string, any>} pi
 * @param {string} clientSecret
 * @returns {StripeResult}
 */
function fromIntent(pi, clientSecret) {
  const paymentIntentId = str(pi.id) || intentIdOf(clientSecret);
  const payload = defined({ paymentIntentId });
  switch (pi.status) {
    case 'succeeded':
      return { status: 'succeeded', payload };
    case 'requires_action':
    case 'requires_source_action':
      return { status: 'requires_action', payload };
    case 'requires_payment_method':
    case 'requires_source':
      return unpaid(
        'failed',
        isObject(pi.last_payment_error)
          ? toPaymentError(pi.last_payment_error, paymentIntentId, clientSecret)
          : new PaymentError('Payment failed', {
              reason: 'declined',
              details: defined({ gateway: NAME, paymentIntentId }),
            }),
        paymentIntentId
      );
    case 'canceled':
      return unpaid(
        'cancelled',
        new PaymentError('Payment was cancelled', {
          reason: 'cancelled',
          details: defined({ gateway: NAME, paymentIntentId }),
        }),
        paymentIntentId
      );
    default:
      // processing, requires_capture (authorised, the server captures), requires_confirmation.
      return { status: 'processing', payload };
  }
}

/**
 * `{ error?, paymentIntent? }` of `confirmPayment` / `retrievePaymentIntent` / `handleNextAction` →
 * adapter result. An error that comes with an intent which is already paid, authorised, cancelled —
 * or, for `payment_intent_unexpected_state`, simply further along (a second confirmation of the same
 * intent) — is reported by that intent's status, never as a failure.
 * @param {any} result
 * @param {string} clientSecret
 * @returns {StripeResult}
 * @throws {ValidationError} when Stripe reports incomplete / invalid input in the element
 * @throws {PaymentError} when Stripe answers with neither an error nor an intent
 */
function toResult(result, clientSecret) {
  const error = isObject(result) ? result.error : undefined;
  const pi = isObject(result) ? result.paymentIntent : undefined;
  if (isObject(error)) {
    if (error.type === 'validation_error') {
      const message = scrub(error.message, clientSecret) || 'payment details are incomplete';
      throw invalid('element', message, str(error.code) || 'incomplete');
    }
    const attached = isObject(error.payment_intent) ? error.payment_intent : undefined;
    if (
      attached &&
      (PAID_STATUSES.has(attached.status) ||
        attached.status === 'canceled' ||
        (error.code === 'payment_intent_unexpected_state' &&
          PROGRESSED_STATUSES.has(attached.status)))
    ) {
      return fromIntent(attached, clientSecret);
    }
    const id = str(attached?.id) || intentIdOf(clientSecret);
    return unpaid('failed', toPaymentError(error, id, clientSecret), id);
  }
  if (!isObject(pi)) {
    throw new PaymentError('Stripe returned neither a payment intent nor an error', {
      reason: 'gateway',
      details: { gateway: NAME },
    });
  }
  return fromIntent(pi, clientSecret);
}

/**
 * Look a confirmation up when its answer got lost. `confirmPayment` / `handleNextAction` ended in a
 * connection / API error without an intent, so the request may or may not have reached Stripe:
 * `retrievePaymentIntent` (a read, safe to repeat) says which. An intent that moved on is reported
 * by its status. When the intent did not move, an API error stays the failure it was; when it did
 * not move after a connection error, or cannot be read either, nothing is known — that rejects with
 * a retryable `NetworkError` (the payment stays open and the same confirmation can be sent again),
 * because calling it `failed` would invite a second payment.
 * @param {any} stripe
 * @param {any} result  what `confirmPayment` / `handleNextAction` resolved with
 * @param {string} clientSecret
 * @returns {Promise<any>} the result to map with `toResult`
 * @throws {NetworkError} when the state of the payment cannot be determined
 */
async function reconcile(stripe, result, clientSecret) {
  const error = isObject(result) ? result.error : undefined;
  if (
    !isObject(error) ||
    !INDETERMINATE_TYPES.has(error.type) ||
    isObject(error.payment_intent) ||
    typeof stripe?.retrievePaymentIntent !== 'function'
  ) {
    return result;
  }
  /** @type {any} */
  let fresh;
  try {
    fresh = await stripe.retrievePaymentIntent(clientSecret);
  } catch {
    fresh = undefined;
  }
  const pi = isObject(fresh) && isObject(fresh.paymentIntent) ? fresh.paymentIntent : undefined;
  if (pi && PROGRESSED_STATUSES.has(pi.status)) return { paymentIntent: pi };
  if (pi && error.type !== 'api_connection_error') return result;
  throw new NetworkError(
    scrub(error.message, clientSecret) || 'The payment gateway could not be reached',
    {
      details: defined({
        gateway: NAME,
        type: str(error.type),
        code: str(error.code),
        paymentIntentId: str(pi?.id) || intentIdOf(clientSecret),
      }),
    }
  );
}

/**
 * Create the Stripe `GatewayAdapter` for `createPayments({ gateways })`.
 *
 * - `load()` — loads Stripe.js (or uses the injected `stripe`) and creates the Stripe instance once.
 * - `mount(container, { intent, expressCheckout?, appearance?/style?, locale?, layout?, fields?,
 *   returnUrl? })` — `stripe.elements({ clientSecret, appearance, locale })`, creates and mounts the
 *   Payment Element (or the Express Checkout Element) and resolves with a `GatewayElement`:
 *   `isComplete()` follows the element's `change` event (for Express Checkout: `true` once the
 *   wallet sheet was authorised), `on('change'|'ready'|'error', fn)` relays the element events
 *   (`error` carries a `PaymentError`).
 * - `confirm(intent, el?)` — `stripe.confirmPayment({ elements, clientSecret, confirmParams: {
 *   return_url }, redirect: 'if_required' })`; resolves `{ status: 'succeeded'|'processing'|
 *   'requires_action'|'failed'|'cancelled', payload: { paymentIntentId, error?, code?, reason?,
 *   message? } }` where `error` is the mapped `PaymentError` (`card_declined` → `declined`,
 *   `insufficient_funds`, `authentication_required` → `authentication_failed`, `expired_card` →
 *   `expired`, …) and `code` / `reason` / `message` repeat it as plain strings. Without `el` the
 *   intent is confirmed with the payment method already attached to it (saved instruments). An
 *   element only confirms the intent it was mounted for. Confirming is never repeated: calls made
 *   while one is in flight for the same client secret share its outcome; an error that comes with
 *   an intent already paid (a second confirmation) reports that status; and after a connection /
 *   API error the intent is read once to learn what happened — when that stays unknown the call
 *   rejects with a retryable `NetworkError` instead of resolving `failed`.
 * - `handleAction(action, host?)` — after a redirect return (`action.type === 'redirect'`, return
 *   parameters under `action.params.returnParams`, or a client secret found in `action.url` / the
 *   page URL): `stripe.retrievePaymentIntent(clientSecret)`. For any other action that carries
 *   `action.params.clientSecret` (`native_sdk`, `iframe`): `stripe.handleNextAction({ clientSecret
 *   })`, Stripe's own 3‑DS / next‑action UI. Same result shape as `confirm`.
 * - `unmount(el)` — destroys the element and drops its listeners.
 *
 * Effects: dom (Stripe iframes inside the container) · gateway script load · gateway network calls
 * (not through `http`) · nav (Stripe may redirect for redirect‑only methods).
 * @param {StripeAdapterOptions} options
 * @returns {GatewayAdapter}
 * @throws {ConfigError} when neither `publishableKey` nor an initialised `stripe` instance is given
 */
export function stripeAdapter(options) {
  const config = isObject(options) ? options : {};
  const injected = config.stripe;
  const injectedInstance =
    isObject(injected) && typeof injected.confirmPayment === 'function' ? injected : undefined;
  const publishableKey = str(config.publishableKey);
  if (!injectedInstance && !publishableKey) {
    throw new ConfigError('stripeAdapter: publishableKey is required', {
      details: {
        issues: [
          { path: 'publishableKey', code: 'required', message: 'publishableKey is required' },
        ],
      },
    });
  }

  /** The Stripe instance, created once per adapter. @type {Promise<any>|null} */
  let instance = null;
  /** Internals of the elements this adapter mounted. @type {WeakMap<object, Record<string, any>>} */
  const mounted = new WeakMap();
  /** Confirmations in flight, by client secret. @type {Map<string, Promise<StripeResult>>} */
  const confirming = new Map();
  /** Next actions in flight, by client secret. @type {Map<string, Promise<StripeResult>>} */
  const acting = new Map();

  /** @returns {Promise<any>} */
  function getStripe() {
    if (instance) return instance;
    const pending = Promise.resolve()
      .then(() => {
        if (injectedInstance) return injectedInstance;
        if (typeof injected === 'function') return injected;
        return loadScript(str(config.scriptUrl) || STRIPE_JS_URL, {
          globalName: 'Stripe',
          nonce: str(config.nonce),
          timeoutMs: config.timeoutMs,
        });
      })
      .then((vendor) => {
        if (injectedInstance) return injectedInstance;
        if (typeof vendor !== 'function') {
          throw new PaymentError('Stripe.js did not expose the Stripe factory', {
            reason: 'gateway',
            details: { gateway: NAME },
          });
        }
        const stripeOptions = defined({
          locale: str(config.locale),
          stripeAccount: str(config.stripeAccount),
          apiVersion: str(config.apiVersion),
        });
        try {
          return Object.keys(stripeOptions).length
            ? vendor(publishableKey, stripeOptions)
            : vendor(publishableKey);
        } catch (e) {
          throw gatewayError(e, 'Stripe could not be initialised');
        }
      });
    instance = pending;
    // A failed load must not poison the adapter: the next call starts over.
    pending.catch(() => {
      if (instance === pending) instance = null;
    });
    return pending;
  }

  /** @type {GatewayAdapter['load']} */
  async function load() {
    await getStripe();
  }

  /**
   * @param {HTMLElement|string} container
   * @param {StripeMountOptions} [opts]
   * @returns {Promise<GatewayElement>}
   */
  async function mount(container, opts) {
    const o = isObject(opts) ? opts : {};
    const host = resolveContainer(container);
    const clientSecret = str(o.clientSecret) || str(o.intent?.clientSecret);
    if (!clientSecret) throw invalid('intent.clientSecret', 'the intent has no clientSecret');
    const stripe = await getStripe();
    const express =
      o.expressCheckout !== undefined && o.expressCheckout !== null && o.expressCheckout !== false;
    const events = createEvents();
    const record = {
      clientSecret,
      events,
      complete: false,
      express,
      expressEvent: null,
      returnUrl: str(o.returnUrl),
    };
    /** @type {any} */
    let element;
    try {
      const elements = stripe.elements(
        defined({
          clientSecret,
          appearance: o.appearance ?? o.style ?? config.appearance,
          locale: str(o.locale) || str(config.locale),
        })
      );
      element = express
        ? elements.create('expressCheckout', {
            ...(isObject(o.elementOptions) ? o.elementOptions : {}),
            ...(isObject(o.expressCheckout) ? o.expressCheckout : {}),
          })
        : elements.create(
            'payment',
            defined({
              ...(isObject(o.elementOptions) ? o.elementOptions : {}),
              layout: o.layout,
              fields: o.fields,
            })
          );
      Object.assign(record, { elements, element });

      element.on('ready', (/** @type {any} */ event) => {
        events.emit('ready', defined({ availablePaymentMethods: event?.availablePaymentMethods }));
      });
      element.on('loaderror', (/** @type {any} */ event) => {
        events.emit('error', toPaymentError(event?.error, intentIdOf(clientSecret), clientSecret));
      });
      if (express) {
        // The wallet sheet was authorised: the host now confirms (`payments.confirm`).
        element.on('confirm', (/** @type {any} */ event) => {
          record.complete = true;
          record.expressEvent = event;
          events.emit(
            'change',
            defined({ complete: true, expressPaymentType: event?.expressPaymentType })
          );
        });
        element.on('cancel', () => {
          record.complete = false;
          record.expressEvent = null;
          events.emit('change', { complete: false });
        });
      } else {
        element.on('change', (/** @type {any} */ event) => {
          record.complete = event?.complete === true;
          events.emit(
            'change',
            defined({
              complete: record.complete,
              empty: event?.empty,
              methodType: event?.value?.type,
            })
          );
        });
      }
      element.mount(host);
    } catch (e) {
      // Do not leave a half-created element (and its iframes) behind.
      try {
        if (typeof element?.destroy === 'function') element.destroy();
      } catch {
        // Nothing was attached yet.
      }
      events.clear();
      throw gatewayError(e, 'Stripe could not mount the payment element', clientSecret);
    }
    /** @type {GatewayElement} */
    const gatewayElement = { el: host, isComplete: () => record.complete, on: events.on };
    mounted.set(gatewayElement, record);
    return gatewayElement;
  }

  /**
   * One `stripe.confirmPayment` call and the mapping of its answer.
   * @param {PaymentIntent} intent
   * @param {Record<string, any>|undefined} record  internals of the mounted element, if any
   * @param {string} clientSecret
   * @returns {Promise<StripeResult>}
   */
  async function confirmOnce(intent, record, clientSecret) {
    const stripe = await getStripe();
    const returnUrl = absoluteUrl(
      str(intent?.returnUrl) || str(record?.returnUrl) || str(globalThis.location?.href)
    );
    let result;
    try {
      result = await stripe.confirmPayment({
        ...(record ? { elements: record.elements } : {}),
        clientSecret,
        confirmParams: returnUrl ? { return_url: returnUrl } : {},
        redirect: 'if_required',
      });
    } catch (e) {
      throw gatewayError(e, 'Stripe could not confirm the payment', clientSecret);
    }
    const outcome = toResult(await reconcile(stripe, result, clientSecret), clientSecret);
    if (
      (outcome.status === 'failed' || outcome.status === 'cancelled') &&
      typeof record?.expressEvent?.paymentFailed === 'function'
    ) {
      // Tell the wallet sheet, which is still open, that the charge did not go through.
      try {
        record.expressEvent.paymentFailed({ reason: 'fail' });
      } catch {
        // The sheet may already be gone; the result below is what matters.
      }
    }
    return outcome;
  }

  /**
   * @param {PaymentIntent} intent
   * @param {GatewayElement} [el]
   * @returns {Promise<StripeResult>}
   */
  async function confirm(intent, el) {
    const record = el ? mounted.get(el) : undefined;
    if (el && !record) {
      throw invalid('element', 'the element was not mounted by this adapter', 'invalid');
    }
    const given = str(intent?.clientSecret);
    if (record && given && given !== record.clientSecret) {
      // The element collects for the intent it was mounted with: confirming would pay that one.
      throw invalid(
        'element',
        'the element was mounted for another payment intent; mount it again for this one',
        'intent_mismatch'
      );
    }
    const clientSecret = given || str(record?.clientSecret);
    if (!clientSecret) throw invalid('intent.clientSecret', 'the intent has no clientSecret');
    // A double submit must not confirm twice: it shares the confirmation in flight.
    return shared(confirming, clientSecret, () => confirmOnce(intent, record, clientSecret));
  }

  /**
   * @param {PaymentAction} action
   * @param {HTMLElement|null} [_host]  unused: Stripe renders its own challenge UI
   * @returns {Promise<StripeResult>}
   */
  async function handleAction(action, _host) {
    const a = isObject(action) ? action : {};
    const params = isObject(a.params) ? a.params : {};
    // What the gateway appended to the return URL, as `payments.resumeAfterRedirect` hands it over.
    const returned = isObject(params.returnParams) ? params.returnParams : {};
    const explicit = str(params.clientSecret) || str(params.client_secret);
    const clientSecret =
      explicit ||
      str(returned.payment_intent_client_secret) ||
      str(parseQuery(str(a.url)).payment_intent_client_secret) ||
      str(currentUrlParams().payment_intent_client_secret);
    if (!clientSecret) {
      throw invalid('action.params.clientSecret', 'the action carries no client secret');
    }
    const stripe = await getStripe();
    const isReturn = !explicit || a.type === 'redirect' || Object.keys(returned).length > 0;
    if (isReturn || typeof stripe.handleNextAction !== 'function') {
      let result;
      try {
        result = await stripe.retrievePaymentIntent(clientSecret);
      } catch (e) {
        throw gatewayError(e, 'Stripe could not complete the payment action', clientSecret);
      }
      return toResult(result, clientSecret);
    }
    // One challenge at a time: a second call for the same intent shares the one on screen.
    return shared(acting, clientSecret, async () => {
      let result;
      try {
        result = await stripe.handleNextAction({ clientSecret });
      } catch (e) {
        throw gatewayError(e, 'Stripe could not complete the payment action', clientSecret);
      }
      return toResult(await reconcile(stripe, result, clientSecret), clientSecret);
    });
  }

  /** @type {NonNullable<GatewayAdapter['unmount']>} */
  function unmount(el) {
    const record = el ? mounted.get(el) : undefined;
    if (!record) return;
    mounted.delete(el);
    record.events.clear();
    record.complete = false;
    record.expressEvent = null;
    try {
      if (typeof record.element?.destroy === 'function') record.element.destroy();
      else if (typeof record.element?.unmount === 'function') record.element.unmount();
    } catch {
      // Already detached by the host (container removed): nothing left to clean up.
    }
  }

  return { name: NAME, load, mount, confirm, handleAction, unmount };
}
