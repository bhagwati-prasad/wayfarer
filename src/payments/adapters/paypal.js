/**
 * PayPal gateway adapter — `@wayfarer/sdk/payments/paypal` (docs/api/07-booking.md §2).
 * `paypalAdapter({ clientId, currency?, intent? })` returns a `GatewayAdapter` named `'paypal'` that
 * loads the PayPal JS SDK at call time (never bundled) and mounts Smart Buttons — one standalone
 * button per requested funding source (PayPal, Pay Later, Venmo …) that PayPal reports as eligible.
 * `createOrder` hands PayPal the order the backend created for the intent, `onApprove` resolves
 * `confirm()` with `{ orderID, payerID }` for the server to capture, `onCancel` resolves it as
 * `cancelled` and `onError` rejects it with `PaymentError{reason:'gateway'}`. This script must not
 * call the OTA backend, must never capture or authorise an order itself (`actions.order.capture()`
 * is the server's job), must not see card or account data (PayPal's popup owns it), must not touch
 * `window` / `document` at import time, must not log, and must never let a vendor exception escape
 * as anything but an `SdkError` subclass.
 */

import {
  ConfigError,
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
 * @typedef {Object} PaypalAdapterOptions
 * @property {string} [clientId]     PayPal REST client id; required unless `paypal` is injected.
 * @property {string} [currency]     Currency the SDK is loaded for (default: the first intent's currency).
 * @property {'capture'|'authorize'} [intent]  PayPal order intent the SDK is loaded for.
 * @property {string|string[]} [components]  SDK components (default: PayPal's own default, `buttons`).
 * @property {string[]} [fundingSources]     Funding sources to render a button for (`'paypal'`,
 *   `'paylater'`, `'venmo'`, `'card'` …); non‑default ones are also sent as `enable-funding`. Omit
 *   for PayPal's smart button stack.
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
 * @property {string[]} [fundingSources]    Render these funding sources (overrides the adapter's).
 * @property {object} [style]               PayPal button style (`layout`, `color`, `shape`, `label`, `height`).
 * @property {PaypalAdapterOptions['createOrder']} [createOrder]  Overrides the adapter's fallback.
 * @property {string} [currency]            Currency to load the SDK for, when not configured.
 */

/** @typedef {{ status: 'processing'|'cancelled', payload?: { orderID?: string, payerID?: string } }} PaypalResult */

const NAME = 'paypal';
const PAYPAL_SDK_URL = 'https://www.paypal.com/sdk/js';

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
 * Create the PayPal `GatewayAdapter` for `createPayments({ gateways })`.
 *
 * - `load({ currency?, intent? })` — loads `https://www.paypal.com/sdk/js?client-id=…&currency=…`
 *   (plus `intent`, `components`, `enable-funding`, `locale`, `merchant-id` when configured) once,
 *   or uses the injected `paypal`.
 * - `mount(container, { intent, fundingSource?/fundingSources?, style?, createOrder? })` — renders
 *   `paypal.Buttons({ createOrder, onApprove, onCancel, onError, fundingSource })` into the container
 *   for every requested funding source whose `isEligible()` is true (no funding source → PayPal's
 *   smart stack). Rejects with `PaymentError{reason:'method_unavailable'}` when none is eligible.
 *   The `GatewayElement` reports `isComplete()` once the payer approved; `on('ready')` fires when the
 *   buttons rendered (payload `{ fundingSources }`: the sources that got a button), `on('change')` on
 *   approve / cancel, `on('error')` with the `PaymentError`.
 * - `confirm(intent, el)` — the promise those callbacks settle: `{ status: 'processing', payload: {
 *   orderID, payerID } }` after approval (the server captures; repeated calls return the same
 *   approval), `{ status: 'cancelled', payload?: { orderID } }` when the payer closed the popup,
 *   rejection with `PaymentError{reason:'gateway'}` on a PayPal error. After a cancel or an error
 *   the next call waits for the payer's next attempt.
 * - `unmount(el)` — closes the buttons; a `confirm` still waiting resolves as `cancelled`.
 *
 * `createOrder` answers PayPal with `intent.gatewayOrderId`, else `intent.action.params.orderId`,
 * else the result of the `createOrder` callback (mount option, then adapter option).
 *
 * Effects: dom (PayPal iframes inside the container) · gateway script load · gateway network calls
 * (not through `http`).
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

  /** The PayPal SDK namespace, loaded once per adapter. @type {Promise<any>|null} */
  let sdk = null;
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
        currency: currency ? currency.toUpperCase() : undefined,
        intent: str(config.intent)?.toLowerCase(),
        components: list(config.components),
        'enable-funding': configuredSources.filter((source) => source !== 'paypal'),
        locale: str(config.locale),
        'merchant-id': str(config.merchantId),
      },
      { arrayFormat: 'comma' }
    );
    return `${base}${base.includes('?') ? '&' : '?'}${query}`;
  }

  /**
   * @param {{ currency?: string, intent?: PaymentIntent }} [hint]  where the currency comes from when not configured
   * @returns {Promise<any>}
   */
  function getSdk(hint) {
    if (injected) return Promise.resolve(injected);
    if (sdk) return sdk;
    const h = isObject(hint) ? hint : {};
    const currency = str(config.currency) || str(h.currency) || str(h.intent?.amount?.currency);
    const nonce = str(config.nonce);
    const pending = loadScript(sdkUrl(currency), {
      globalName: 'paypal',
      nonce,
      timeoutMs: config.timeoutMs,
      attributes: { 'data-csp-nonce': nonce },
    });
    sdk = pending;
    // A failed load must not poison the adapter: the next call starts over.
    pending.catch(() => {
      if (sdk === pending) sdk = null;
    });
    return pending;
  }

  /** @type {GatewayAdapter['load']} */
  async function load(opts) {
    await getSdk(/** @type {any} */ (opts));
  }

  /**
   * Start a fresh outcome for the element: the promise the next `confirm()` waits on.
   * @param {Record<string, any>} record
   */
  function renew(record) {
    record.outcome = deferred();
    record.handedOut = false;
    // Nobody may be waiting yet when PayPal reports an error; `confirm()` surfaces it later.
    record.outcome.promise.catch(() => {});
  }

  /**
   * Settle the element's outcome from a PayPal callback. An approval is final; an outcome of an
   * earlier attempt that is already settled is superseded by the new one.
   * @param {Record<string, any>} record
   * @param {(outcome: import('../../utils/async.js').Deferred<PaypalResult>) => void} apply
   */
  function settle(record, apply) {
    if (record.approved) return;
    if (record.outcome.settled) renew(record);
    apply(record.outcome);
  }

  /**
   * @param {HTMLElement|string} container
   * @param {PaypalMountOptions} [opts]
   * @returns {Promise<GatewayElement>}
   */
  async function mount(container, opts) {
    const o = isObject(opts) ? opts : {};
    const host = resolveContainer(container);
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
    const record = { events, intent: o.intent, approved: false, buttons: [] };
    renew(record);

    const callbacks = {
      /** @param {any} data */
      createOrder: async (data) => {
        // A new click after a cancel / error starts a new attempt.
        if (record.outcome.settled && !record.approved) renew(record);
        const intent = record.intent;
        const known =
          str(intent?.gatewayOrderId) ||
          str(intent?.action?.params?.orderId) ||
          str(intent?.action?.params?.orderID);
        if (known) return known;
        const create = typeof o.createOrder === 'function' ? o.createOrder : config.createOrder;
        if (typeof create === 'function') {
          const created = await create(intent, isObject(data) ? data : {});
          const id = str(created) || str(created?.id) || str(created?.orderID);
          if (id) return id;
        }
        // PayPal reports this through onError, which rejects confirm().
        throw new PaymentError('The payment intent carries no PayPal order id', {
          reason: 'gateway',
          details: { gateway: NAME },
        });
      },
      /** @param {any} data */
      onApprove: async (data) => {
        const payload = defined({ orderID: str(data?.orderID), payerID: str(data?.payerID) });
        settle(record, (outcome) => {
          record.approved = true;
          outcome.resolve({ status: 'processing', payload });
        });
        events.emit('change', { complete: true });
      },
      /** @param {any} data */
      onCancel: (data) => {
        const orderID = str(data?.orderID);
        settle(record, (outcome) =>
          outcome.resolve(
            orderID ? { status: 'cancelled', payload: { orderID } } : { status: 'cancelled' }
          )
        );
        events.emit('change', { complete: false, cancelled: true });
      },
      /** @param {unknown} err */
      onError: (err) => {
        const error = gatewayError(err, 'PayPal reported an error');
        settle(record, (outcome) => outcome.reject(error));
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
      closeButtons(record);
      throw gatewayError(e, 'PayPal could not render its buttons');
    }
    /** @type {GatewayElement} */
    const gatewayElement = { el: host, isComplete: () => record.approved, on: events.on };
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
    // The outcome of a finished attempt was already delivered: wait for the payer's next one.
    if (record.outcome.settled && record.handedOut && !record.approved) renew(record);
    record.handedOut = true;
    return record.outcome.promise;
  }

  /** @type {NonNullable<GatewayAdapter['unmount']>} */
  function unmount(el) {
    const record = el ? mounted.get(el) : undefined;
    if (!record) return;
    mounted.delete(el);
    closeButtons(record);
    if (!record.outcome.settled) record.outcome.resolve({ status: 'cancelled' });
    record.events.clear();
  }

  return { name: NAME, load, mount, confirm, unmount };
}
