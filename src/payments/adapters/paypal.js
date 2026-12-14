/**
 * PayPal gateway adapter — `@wayfarer/sdk/payments/paypal` (docs/api/07-booking.md §2).
 * `paypalAdapter({ clientId, currency?, intent? })` returns a `GatewayAdapter` named `'paypal'` that
 * loads the PayPal JS SDK at call time (never bundled) and mounts Smart Buttons — PayPal's stack
 * (PayPal, Pay Later / Venmo when eligible), or one standalone button per requested funding source
 * that PayPal reports as eligible. `createOrder` hands PayPal the order the backend created for the
 * intent. `onApprove` hands `{ orderID, payerID }` to the `payments.confirm` that is waiting in
 * `confirm()`, and when none is waiting submits it itself with `payments.confirm(intent.id, {
 * gatewayPayload })` on the port the payments package passes to `mount` — never both; `onCancel`
 * resolves a waiting `confirm()` as `cancelled` and `onError` rejects it with
 * `PaymentError{reason:'gateway'}`. This script must not call the OTA backend except through that
 * port, must never capture or authorise an order itself (`actions.order.capture()` is the server's
 * job), must not submit one approval twice, must not see card or account data (PayPal's popup owns
 * it), must not touch `window` / `document` at import time, must not log, and must never let a
 * vendor exception escape as anything but an `SdkError` subclass.
 */

import {
  ConfigError,
  ConflictError,
  PaymentError,
  ValidationError,
  isSdkError,
  wrap,
} from '../../errors/index.js';
import { deferred } from '../../utils/async.js';
import { buildQuery } from '../../utils/url.js';
import { loadScript } from './loader.js';

/** @typedef {import('../../types.js').GatewayAdapter} GatewayAdapter */
/** @typedef {import('../../types.js').GatewayElement} GatewayElement */
/** @typedef {import('../../types.js').PaymentIntent} PaymentIntent */

/**
 * The part of the payments port the adapter calls back (`createPayments()` hands the whole port to
 * `load` / `mount` as `payments`).
 * @typedef {Object} PaypalPaymentsPort
 * @property {(intentId: string, params: { gatewayPayload: object }) => Promise<PaymentIntent>} confirm
 * @property {() => PaymentIntent|null} [intent]  the intent the port is working on
 */

/**
 * @typedef {Object} PaypalAdapterOptions
 * @property {string} [clientId]     PayPal REST client id; required unless `paypal` is injected.
 * @property {string} [currency]     Currency the SDK is loaded for (default: the currency of the
 *   intent being paid; an intent in another currency gets an SDK of its own).
 * @property {'capture'|'authorize'} [intent]  PayPal order intent the SDK is loaded for.
 * @property {string|string[]} [components]  SDK components (default: PayPal's own default, `buttons`).
 * @property {string|string[]} [fundingSources]  Funding sources to render a button for (`'paypal'`,
 *   `'paylater'`, `'venmo'`, `'card'` …); non‑default ones are also sent as `enable-funding`. Omit
 *   for PayPal's smart button stack, loaded with `enable-funding=paylater,venmo` so that Pay Later
 *   and Venmo show up when the payer is eligible.
 * @property {boolean} [autoConfirm]  `false` keeps an approval nobody is waiting for until the
 *   host calls `payments.confirm(id, { element })` (review‑then‑pay); by default the adapter
 *   submits it at once with `payments.confirm(id, { gatewayPayload })`.
 * @property {object} [paypal]       Injected vendor global (`window.paypal`), for tests and for
 *   hosts that load the SDK themselves. Nothing is loaded when given.
 * @property {string} [scriptUrl]    SDK URL (default `https://www.paypal.com/sdk/js`); the query
 *   (`client-id`, `currency`, …) is appended unless the URL already carries a `client-id`.
 * @property {string} [nonce]        CSP nonce for the injected `<script>` (also sent as `data-csp-nonce`).
 * @property {string} [locale]       SDK locale (`en_US`).
 * @property {string} [merchantId]   Merchant id, for partner integrations.
 * @property {(intent: PaymentIntent|undefined, data: object) => string|Promise<string>} [createOrder]
 *   Fallback that creates the PayPal order when the intent carries no order id.
 * @property {number} [timeoutMs]    Time budget of the script load.
 */

/**
 * @typedef {Object} PaypalMountOptions
 * @property {PaymentIntent} [intent]       Intent to pay; supplies the PayPal order id.
 * @property {string} [fundingSource]       Render only this funding source.
 * @property {string|string[]} [fundingSources]  Render these funding sources (overrides the adapter's).
 * @property {object} [style]               PayPal button style (`layout`, `color`, `shape`, `label`, `height`).
 * @property {PaypalAdapterOptions['createOrder']} [createOrder]  Overrides the adapter's fallback.
 * @property {string} [currency]            Currency to load the SDK for, when neither the adapter
 *   nor the intent names one.
 * @property {PaypalPaymentsPort} [payments]  The payments port (passed by `payments.mount`): an
 *   approval nobody is waiting for is submitted through its `confirm`.
 * @property {boolean} [autoConfirm]        Overrides the adapter's `autoConfirm` for this element.
 */

/** @typedef {{ status: 'processing'|'cancelled', payload?: { orderID?: string, payerID?: string } }} PaypalResult */

const NAME = 'paypal';
const PAYPAL_SDK_URL = 'https://www.paypal.com/sdk/js';
/** Global the SDK defines unless told otherwise (`data-namespace`). */
const DEFAULT_NAMESPACE = 'paypal';
/** Funding sources enabled next to PayPal itself when the host names none. */
const DEFAULT_FUNDING = ['paylater', 'venmo'];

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
 * Distinct non‑empty strings of a string / list.
 * @param {unknown} v
 * @returns {string[]}
 */
function list(v) {
  const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  const out = items.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  return Array.from(new Set(out));
}

/**
 * @param {string} path @param {string} message @param {string} [code]
 * @returns {ValidationError}
 */
function invalid(path, message, code = 'required') {
  return new ValidationError(`paypal: ${message}`, { issues: [{ path, code, message }] });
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
 * buttons rendered is called on the next microtask. A failing `change` / `ready` listener is
 * reported to the `error` listeners instead of breaking the PayPal callback it runs in; a failing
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
 * Anything PayPal reported or threw → `SdkError` (SDK errors pass through, the rest become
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
 * Id of the PayPal order the backend created for the intent: `intent.gatewayOrderId`, else
 * `intent.action.params.orderId` (`orderID` / `order_id`).
 * @param {any} intent
 * @returns {string|undefined}
 */
function orderIdOf(intent) {
  const params = isObject(intent?.action?.params) ? intent.action.params : {};
  return (
    str(intent?.gatewayOrderId) ||
    str(params.orderId) ||
    str(params.orderID) ||
    str(params.order_id)
  );
}

/**
 * Create the PayPal `GatewayAdapter` for `createPayments({ gateways })`.
 *
 * - `load({ intent?, currency?, payments? })` — loads `https://www.paypal.com/sdk/js?client-id=…
 *   &currency=…` (plus `intent`, `components`, `enable-funding`, `locale`, `merchant-id` when
 *   configured) once per currency, or uses the injected `paypal`. The currency is the adapter's,
 *   else the intent's, else the `currency` hint. The first currency owns PayPal's default `paypal`
 *   global; an intent in another currency loads a second SDK under its own `data-namespace`
 *   (`paypal_<CURRENCY>`), because an SDK only accepts orders in the currency it was loaded for.
 * - `mount(container, { intent, fundingSource?/fundingSources?, style?, createOrder?, payments?,
 *   autoConfirm? })` — renders `paypal.Buttons({ createOrder, onApprove, onCancel, onError,
 *   fundingSource })` into the container for every requested funding source whose `isEligible()` is
 *   true (no funding source → PayPal's smart stack). Rejects with
 *   `PaymentError{reason:'method_unavailable'}` when none is eligible. The `GatewayElement` reports
 *   `isComplete()` once the payer approved; `on('ready')` fires when the buttons rendered (payload
 *   `{ fundingSources }`: the sources that got a button), `on('change')` on approve / cancel (and
 *   with `{ complete: true, submitted: true, status }` once the adapter's own `payments.confirm`
 *   went through), `on('error')` with the `PaymentError` (or whatever `payments.confirm` rejected
 *   with).
 * - `confirm(intent, el)` — waits for the payer: `{ status: 'processing', payload: { orderID,
 *   payerID } }` after approval (the server captures; the approval of an intent stays available to
 *   later calls), `{ status: 'cancelled', payload?: { orderID } }` when the payer closes the popup
 *   while a call is waiting, rejection with `PaymentError{reason:'gateway'}` on a PayPal error
 *   while a call is waiting. A cancel or an error nobody was waiting for is only emitted; the next
 *   call waits for the payer's next attempt. Rejects with `ConflictError{code:
 *   'PAYMENT_IN_PROGRESS'}` when the adapter already submitted that approval itself.
 * - `unmount(el)` — closes the buttons; a `confirm` still waiting resolves as `cancelled`, and
 *   whatever PayPal reports afterwards is ignored.
 *
 * `createOrder` answers PayPal with `intent.gatewayOrderId`, else `intent.action.params.orderId`,
 * else the result of the `createOrder` callback (mount option, then adapter option), else
 * `intent.clientSecret` (the gateway handle a `PaymentIntent` carries).
 *
 * `onApprove` → `payments.confirm`: when a `confirm()` call is waiting (`payments.confirm(id, {
 * element })`, `payments.pay`), the approval resolves it and the port posts it as `gatewayPayload`.
 * When none is waiting — the payer used a button the host merely mounted — the adapter calls
 * `payments.confirm(intent.id, { gatewayPayload: { orderID, payerID } })` itself, once, and keeps
 * PayPal's button busy until that settles; if it fails the approval can still be confirmed through
 * `confirm()`. `autoConfirm: false`, no `payments` port, or a port that has meanwhile moved on to
 * another intent (`payments.intent()`) leave the approval to the host.
 *
 * Effects: dom (PayPal iframes inside the container) · gateway script load · gateway network calls
 * (not through `http`) · core `payments.confirm` (an approval nobody is waiting for).
 * @param {PaypalAdapterOptions} options
 * @returns {GatewayAdapter}
 * @throws {ConfigError} when neither `clientId` nor an injected `paypal` global is given
 */
export function paypalAdapter(options) {
  const config = isObject(options) ? options : {};
  const injected =
    isObject(config.paypal) || typeof config.paypal === 'function' ? config.paypal : undefined;
  const clientId = str(config.clientId);
  if (!injected && !clientId) {
    throw new ConfigError('paypalAdapter: clientId is required', {
      details: {
        issues: [{ path: 'clientId', code: 'required', message: 'clientId is required' }],
      },
    });
  }
  const configuredSources = list(config.fundingSources);

  /** The SDK namespaces loaded so far, by currency (`''`: PayPal's default). @type {Map<string, Promise<any>>} */
  const sdks = new Map();
  /** The currency that owns PayPal's default `paypal` global. @type {string|null} */
  let primary = null;
  /** The payments port, as last handed to `load` / `mount`. @type {PaypalPaymentsPort|undefined} */
  let port;
  /** Internals of the elements this adapter mounted. @type {WeakMap<object, Record<string, any>>} */
  const mounted = new WeakMap();

  /**
   * SDK URL for `currency`: the configured `scriptUrl` (default PayPal's) plus the SDK query.
   * @param {string|undefined} currency
   * @returns {string}
   */
  function sdkUrl(currency) {
    const base = str(config.scriptUrl) || PAYPAL_SDK_URL;
    if (/[?&]client-id=/.test(base)) return base;
    const query = buildQuery(
      {
        'client-id': clientId,
        currency: currency || undefined,
        intent: str(config.intent)?.toLowerCase(),
        components: list(config.components),
        'enable-funding': configuredSources.length
          ? configuredSources.filter((source) => source !== 'paypal')
          : DEFAULT_FUNDING,
        locale: str(config.locale),
        'merchant-id': str(config.merchantId),
      },
      { arrayFormat: 'comma' }
    );
    return `${base}${base.includes('?') ? '&' : '?'}${query}`;
  }

  /**
   * The payments port in a `load` / `mount` context, when it can confirm.
   * @param {any} context
   * @returns {PaypalPaymentsPort|undefined}
   */
  function portOf(context) {
    const candidate = isObject(context) ? context.payments : undefined;
    return isObject(candidate) && typeof candidate.confirm === 'function'
      ? /** @type {PaypalPaymentsPort} */ (/** @type {unknown} */ (candidate))
      : undefined;
  }

  /**
   * The SDK for the currency of the payment at hand. The charge currency (adapter option, else the
   * intent's) wins over the customer's display currency, which is only a hint.
   * @param {{ currency?: string, intent?: PaymentIntent, amount?: { currency?: string } }} [hint]
   * @returns {Promise<any>}
   */
  function getSdk(hint) {
    if (injected) return Promise.resolve(injected);
    const h = isObject(hint) ? hint : {};
    // A complete `scriptUrl` fixes the currency: there is one SDK, whatever the intent says.
    const fixed = /[?&]client-id=/.test(str(config.scriptUrl) || '');
    const currency = fixed
      ? ''
      : (
          str(config.currency) ||
          str(h.intent?.amount?.currency) ||
          str(h.amount?.currency) ||
          str(h.currency) ||
          ''
        ).toUpperCase();
    const known = sdks.get(currency);
    if (known) return known;
    // No currency to go by: any SDK already loaded will do (`load()` just wants the script).
    const anyLoaded = currency === '' ? sdks.values().next().value : undefined;
    if (anyLoaded) return anyLoaded;
    if (primary === null) primary = currency;
    const namespace =
      primary === currency
        ? DEFAULT_NAMESPACE
        : `${DEFAULT_NAMESPACE}_${currency.replace(/\W/g, '') || 'default'}`;
    const nonce = str(config.nonce);
    const pending = loadScript(sdkUrl(currency), {
      globalName: namespace,
      nonce,
      timeoutMs: config.timeoutMs,
      attributes: {
        'data-csp-nonce': nonce,
        'data-namespace': namespace === DEFAULT_NAMESPACE ? undefined : namespace,
      },
    });
    sdks.set(currency, pending);
    // A failed load must not poison the adapter: the next call starts over.
    pending.catch(() => {
      if (sdks.get(currency) === pending) sdks.delete(currency);
    });
    return pending;
  }

  /**
   * Whether the port is (still) working on this intent. An approval is only submitted on the
   * adapter's own initiative for the payment the host is on: buttons left over from an earlier
   * intent must not pay it behind the host's back.
   * @param {PaypalPaymentsPort} payments
   * @param {string} intentId
   * @returns {boolean}
   */
  function isCurrent(payments, intentId) {
    if (typeof payments.intent !== 'function') return true;
    let current;
    try {
      current = payments.intent();
    } catch {
      return true;
    }
    const id = str(/** @type {any} */ (current)?.id);
    return !id || id === intentId;
  }

  /** @type {GatewayAdapter['load']} */
  async function load(opts) {
    port = portOf(opts) || port;
    await getSdk(/** @type {any} */ (opts));
  }

  /**
   * Hand the approval to the payments port, because no `confirm()` call is waiting for it. Never
   * rejects: the outcome goes to the element's listeners (the port records it in the store and
   * emits the `payment:*` events itself).
   * @param {Record<string, any>} record
   * @param {Record<string, any>} approval  the approval being handed over (`record.approval`)
   * @param {string} intentId
   * @returns {Promise<void>}
   */
  async function submit(record, approval, intentId) {
    approval.submitted = true;
    try {
      const intent = await record.payments.confirm(intentId, {
        gatewayPayload: approval.result.payload,
      });
      if (record.closed || record.approval !== approval) return;
      record.events.emit(
        'change',
        defined({ complete: true, submitted: true, status: str(intent?.status) })
      );
    } catch (e) {
      // Not submitted after all: the approval can still be confirmed through `confirm()`.
      approval.submitted = false;
      if (record.closed || record.approval !== approval) return;
      record.events.emit('error', isSdkError(e) ? e : gatewayError(e, 'The payment failed'));
    }
  }

  /**
   * @param {HTMLElement|string} container
   * @param {PaypalMountOptions} [opts]
   * @returns {Promise<GatewayElement>}
   */
  async function mount(container, opts) {
    const o = isObject(opts) ? opts : {};
    const host = resolveContainer(container);
    port = portOf(o) || port;
    const paypal = await getSdk({ currency: o.currency, intent: o.intent });
    if (typeof paypal?.Buttons !== 'function') {
      throw new ConfigError(
        'paypalAdapter: the PayPal SDK was loaded without the "buttons" component',
        {
          details: { gateway: NAME },
        }
      );
    }
    const events = createEvents();
    /** @type {Record<string, any>} */
    const record = {
      events,
      intent: o.intent,
      /** The intent `createOrder` last answered for: an approval belongs to it. */
      ordered: undefined,
      /**
       * `{ result, intentId, claimed, submitted }` once the payer approved: `claimed` when a
       * `confirm()` call got it (the port posts it), `submitted` while / once the adapter's own
       * `payments.confirm` has it.
       */
      approval: null,
      /** The outcome a `confirm()` call is waiting for, if any. */
      waiting: null,
      payments: portOf(o) || port,
      auto: (o.autoConfirm ?? config.autoConfirm) !== false,
      closed: false,
      buttons: [],
    };

    const callbacks = {
      /** @param {any} data */
      createOrder: async (data) => {
        const intent = record.intent;
        record.ordered = intent;
        const known = orderIdOf(intent);
        if (known) return known;
        const create = typeof o.createOrder === 'function' ? o.createOrder : config.createOrder;
        if (typeof create === 'function') {
          const created = await create(intent, isObject(data) ? data : {});
          const id = str(created) || str(created?.id) || str(created?.orderID);
          if (id) return id;
        }
        const handle = str(intent?.clientSecret);
        if (handle) return handle;
        // PayPal reports this through onError, which rejects confirm().
        throw new PaymentError('The payment intent carries no PayPal order id', {
          reason: 'gateway',
          details: { gateway: NAME },
        });
      },
      /** @param {any} data */
      onApprove: async (data) => {
        if (record.closed) return;
        const payload = defined({ orderID: str(data?.orderID), payerID: str(data?.payerID) });
        const orderedFor = str(record.ordered?.id);
        const intentId = str(record.intent?.id) || orderedFor;
        record.ordered = undefined;
        // The host moved on to another intent while the popup was open: the order that was just
        // approved is not the one being paid any more, so it is neither confirmed nor submitted.
        if (orderedFor && orderedFor !== intentId) return;
        const previous = record.approval;
        if (
          previous &&
          (previous.claimed || previous.submitted) &&
          previous.intentId === intentId &&
          previous.result.payload.orderID === payload.orderID
        ) {
          // The same order approved once more: it is already on its way to the backend.
          return;
        }
        /** @type {PaypalResult} */
        const result = { status: 'processing', payload };
        const approval = { result, intentId, claimed: false, submitted: false };
        record.approval = approval;
        const waiting = record.waiting;
        record.waiting = null;
        /** @type {Promise<void>|undefined} */
        let submitting;
        if (waiting) {
          approval.claimed = true;
          waiting.resolve(result);
        } else if (
          record.auto &&
          record.payments &&
          intentId &&
          isCurrent(record.payments, intentId)
        ) {
          submitting = submit(record, approval, intentId);
        }
        events.emit('change', { complete: true });
        // PayPal keeps its button busy until this settles.
        await submitting;
      },
      /** @param {any} data */
      onCancel: (data) => {
        // Nothing PayPal reports after an approval takes it back.
        if (record.closed || record.approval) return;
        const orderID = str(data?.orderID);
        const waiting = record.waiting;
        record.waiting = null;
        if (waiting) {
          waiting.resolve(
            orderID ? { status: 'cancelled', payload: { orderID } } : { status: 'cancelled' }
          );
        }
        events.emit('change', { complete: false, cancelled: true });
      },
      /** @param {unknown} err */
      onError: (err) => {
        if (record.closed) return;
        const error = gatewayError(err, 'PayPal reported an error');
        if (!record.approval) {
          const waiting = record.waiting;
          record.waiting = null;
          if (waiting) waiting.reject(error);
        }
        events.emit('error', error);
      },
    };

    const requested = list(o.fundingSource ?? o.fundingSources ?? configuredSources);
    /** Funding sources that got a button (empty for the smart stack). @type {string[]} */
    const rendered = [];
    try {
      for (const fundingSource of requested.length ? requested : [undefined]) {
        const buttons = paypal.Buttons(
          defined({ ...callbacks, fundingSource, style: isObject(o.style) ? o.style : undefined })
        );
        if (typeof buttons?.isEligible === 'function' && !buttons.isEligible()) continue;
        record.buttons.push(buttons);
        if (fundingSource) rendered.push(fundingSource);
      }
      if (!record.buttons.length) {
        throw new PaymentError('PayPal is not available for this payment', {
          reason: 'method_unavailable',
          details: { gateway: NAME, fundingSources: requested },
        });
      }
      await Promise.all(record.buttons.map((/** @type {any} */ buttons) => buttons.render(host)));
    } catch (e) {
      record.closed = true;
      closeButtons(record);
      throw gatewayError(e, 'PayPal could not render its buttons');
    }
    /** @type {GatewayElement} */
    const gatewayElement = {
      el: host,
      isComplete: () => record.approval !== null,
      on: events.on,
    };
    mounted.set(gatewayElement, record);
    events.emit('ready', { fundingSources: rendered });
    return gatewayElement;
  }

  /**
   * Close every rendered button of an element; never throws.
   * @param {Record<string, any>} record
   */
  function closeButtons(record) {
    for (const buttons of record.buttons.splice(0)) {
      try {
        const closing = typeof buttons?.close === 'function' ? buttons.close() : undefined;
        if (typeof closing?.catch === 'function') closing.catch(() => {});
      } catch {
        // Already torn down together with its container.
      }
    }
  }

  /**
   * @param {PaymentIntent} intent
   * @param {GatewayElement} [el]
   * @returns {Promise<PaypalResult>}
   */
  async function confirm(intent, el) {
    const record = el ? mounted.get(el) : undefined;
    if (!record) {
      throw invalid(
        'element',
        'confirm needs the buttons element mounted by this adapter',
        'invalid'
      );
    }
    if (isObject(intent)) record.intent = intent;
    const approval = record.approval;
    const intentId = str(intent?.id);
    if (approval && approval.intentId && intentId && approval.intentId !== intentId) {
      // The payer approved the order of another intent: this one needs an approval of its own.
      record.approval = null;
    } else if (approval && approval.submitted) {
      // `payments.confirm` already has (or is being handed) this approval: never post it twice.
      throw new ConflictError('This PayPal approval was already submitted for confirmation', {
        code: 'PAYMENT_IN_PROGRESS',
        details: defined({
          gateway: NAME,
          intentId: approval.intentId,
          ...approval.result.payload,
        }),
      });
    } else if (approval) {
      approval.claimed = true;
      return approval.result;
    }
    if (!record.waiting) {
      record.waiting = deferred();
      // PayPal may report an error before the caller attached a handler.
      record.waiting.promise.catch(() => {});
    }
    return record.waiting.promise;
  }

  /** @type {NonNullable<GatewayAdapter['unmount']>} */
  function unmount(el) {
    const record = el ? mounted.get(el) : undefined;
    if (!record) return;
    mounted.delete(el);
    record.closed = true;
    closeButtons(record);
    const waiting = record.waiting;
    record.waiting = null;
    if (waiting) waiting.resolve({ status: 'cancelled' });
    record.events.clear();
  }

  return { name: NAME, load, mount, confirm, unmount };
}
