/**
 * Stripe gateway adapter — `@wayfarer/sdk/payments/stripe` (docs/api/07-booking.md §2).
 * `stripeAdapter({ publishableKey, appearance?, locale? })` returns a `GatewayAdapter` named
 * `'stripe'` that loads Stripe.js v3 at call time (never bundled), mounts a Payment Element — or the
 * Express Checkout Element for Apple Pay / Google Pay — against `intent.clientSecret`, confirms with
 * `stripe.confirmPayment({ …, redirect: 'if_required' })` (3‑DS is driven by Stripe itself) and
 * reads the outcome of a redirect return with `stripe.retrievePaymentIntent`. Results are reduced to
 * `{ status, payload: { paymentIntentId, error? } }` for the payments port; Stripe's error codes
 * become `PaymentError` reasons. This script must not call the OTA backend, must not read or keep
 * card data (the hosted iframes own it; only ids, statuses and error codes pass through here), must
 * not touch `window` / `document` at import time, must not log, and must never let a vendor
 * exception escape as anything but an `SdkError` subclass.
 */

import {
  ConfigError,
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
 */

/** @typedef {{ status: 'succeeded'|'processing'|'requires_action'|'failed', payload: { paymentIntentId?: string, error?: PaymentError } }} StripeResult */

const NAME = 'stripe';
const STRIPE_JS_URL = 'https://js.stripe.com/v3/';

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
 * Stripe error object → `PaymentError`. Only codes and ids are kept on `details`; the raw error
 * (which embeds the payment method and the intent with its client secret) is deliberately not
 * attached.
 * @param {Record<string, any>} error  Stripe `error` / `last_payment_error`
 * @param {string} [paymentIntentId]
 * @returns {PaymentError}
 */
function toPaymentError(error, paymentIntentId) {
  const e = isObject(error) ? error : {};
  const code = str(e.code);
  const declineCode = str(e.decline_code);
  /** @type {PaymentReason} */
  const reason =
    (declineCode && DECLINE_REASONS.get(declineCode)) ||
    (code && CODE_REASONS.get(code)) ||
    (e.type === 'card_error' ? 'declined' : 'gateway');
  return new PaymentError(str(e.message) || 'Payment failed', {
    reason,
    details: defined({ gateway: NAME, type: str(e.type), code, declineCode, paymentIntentId }),
  });
}

/**
 * Anything a vendor call threw → `SdkError` (SDK errors pass through, the rest become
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
 * `{ error?, paymentIntent? }` of `confirmPayment` / `retrievePaymentIntent` / `handleNextAction` →
 * adapter result.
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
      const message = str(error.message) || 'payment details are incomplete';
      throw invalid('element', message, str(error.code) || 'incomplete');
    }
    const id = str(error.payment_intent?.id) || intentIdOf(clientSecret);
    return {
      status: 'failed',
      payload: defined({ paymentIntentId: id, error: toPaymentError(error, id) }),
    };
  }
  if (!isObject(pi)) {
    throw new PaymentError('Stripe returned neither a payment intent nor an error', {
      reason: 'gateway',
      details: { gateway: NAME },
    });
  }
  const paymentIntentId = str(pi.id) || intentIdOf(clientSecret);
  const payload = defined({ paymentIntentId });
  switch (pi.status) {
    case 'succeeded':
      return { status: 'succeeded', payload };
    case 'requires_action':
    case 'requires_source_action':
      return { status: 'requires_action', payload };
    case 'requires_payment_method':
    case 'requires_source': {
      const failure = isObject(pi.last_payment_error)
        ? toPaymentError(pi.last_payment_error, paymentIntentId)
        : new PaymentError('Payment failed', {
            reason: 'declined',
            details: defined({ gateway: NAME, paymentIntentId }),
          });
      return { status: 'failed', payload: { ...payload, error: failure } };
    }
    case 'canceled':
      return {
        status: 'failed',
        payload: {
          ...payload,
          error: new PaymentError('Payment was cancelled', {
            reason: 'cancelled',
            details: defined({ gateway: NAME, paymentIntentId }),
          }),
        },
      };
    default:
      // processing, requires_capture (authorised, the server captures), requires_confirmation.
      return { status: 'processing', payload };
  }
}

/**
 * Create the Stripe `GatewayAdapter` for `createPayments({ gateways })`.
 *
 * - `load()` — loads Stripe.js (or uses the injected `stripe`) and creates the Stripe instance once.
 * - `mount(container, { intent, expressCheckout?, appearance?/style?, locale?, layout?, fields? })` —
 *   `stripe.elements({ clientSecret, appearance, locale })`, creates and mounts the Payment Element
 *   (or the Express Checkout Element) and resolves with a `GatewayElement`: `isComplete()` follows
 *   the element's `change` event (for Express Checkout: `true` once the wallet sheet was authorised),
 *   `on('change'|'ready'|'error', fn)` relays the element events (`error` carries a `PaymentError`).
 * - `confirm(intent, el?)` — `stripe.confirmPayment({ elements, clientSecret, confirmParams: {
 *   return_url }, redirect: 'if_required' })`; resolves `{ status: 'succeeded'|'processing'|
 *   'requires_action'|'failed', payload: { paymentIntentId, error? } }` where `error` is the mapped
 *   `PaymentError` (`card_declined` → `declined`, `insufficient_funds`, `authentication_required` →
 *   `authentication_failed`, `expired_card` → `expired`, …). Without `el` the intent is confirmed
 *   with the payment method already attached to it (saved instruments).
 * - `handleAction(action, host?)` — after a redirect return: `stripe.retrievePaymentIntent(
 *   clientSecret)` (secret from `action.params.clientSecret`, `action.url` or the page URL); for a
 *   `native_sdk` action: `stripe.handleNextAction({ clientSecret })`. Same result shape as `confirm`.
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
    const record = { clientSecret, events, complete: false, express, expressEvent: null };
    try {
      const elements = stripe.elements(
        defined({
          clientSecret,
          appearance: o.appearance ?? o.style ?? config.appearance,
          locale: str(o.locale) || str(config.locale),
        })
      );
      const element = express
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
        events.emit('error', toPaymentError(event?.error, intentIdOf(clientSecret)));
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
      throw gatewayError(e, 'Stripe could not mount the payment element');
    }
    /** @type {GatewayElement} */
    const gatewayElement = { el: host, isComplete: () => record.complete, on: events.on };
    mounted.set(gatewayElement, record);
    return gatewayElement;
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
    const clientSecret = str(intent?.clientSecret) || str(record?.clientSecret);
    if (!clientSecret) throw invalid('intent.clientSecret', 'the intent has no clientSecret');
    const stripe = await getStripe();
    const returnUrl = str(intent?.returnUrl) || str(globalThis.location?.href);
    let result;
    try {
      result = await stripe.confirmPayment({
        ...(record ? { elements: record.elements } : {}),
        clientSecret,
        confirmParams: returnUrl ? { return_url: returnUrl } : {},
        redirect: 'if_required',
      });
    } catch (e) {
      throw gatewayError(e, 'Stripe could not confirm the payment');
    }
    const outcome = toResult(result, clientSecret);
    if (outcome.status === 'failed' && typeof record?.expressEvent?.paymentFailed === 'function') {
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
   * @param {PaymentAction} action
   * @param {HTMLElement} [_host]  unused: Stripe renders its own challenge UI
   * @returns {Promise<StripeResult>}
   */
  async function handleAction(action, _host) {
    const a = isObject(action) ? action : {};
    const params = isObject(a.params) ? a.params : {};
    const clientSecret =
      str(params.clientSecret) ||
      str(params.client_secret) ||
      str(parseQuery(str(a.url)).payment_intent_client_secret) ||
      str(currentUrlParams().payment_intent_client_secret);
    if (!clientSecret) {
      throw invalid('action.params.clientSecret', 'the action carries no client secret');
    }
    const stripe = await getStripe();
    let result;
    try {
      result =
        a.type === 'native_sdk' && typeof stripe.handleNextAction === 'function'
          ? await stripe.handleNextAction({ clientSecret })
          : await stripe.retrievePaymentIntent(clientSecret);
    } catch (e) {
      throw gatewayError(e, 'Stripe could not complete the payment action');
    }
    return toResult(result, clientSecret);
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
