/**
 * The `PaymentsPort` contract of the isolated payments package (docs/api/07-booking.md §2,
 * docs/README.md §3): the only thing domain code ever sees of payments. This script holds the JSDoc
 * typedef (the shape itself lives in `src/types.js`), `createNullPaymentsPort()` — the port a client
 * runs on when no payments package is installed, so booking flows stop cleanly at `pending_payment`
 * — and the `isPaymentsPort()` duck‑type check. It has no state, performs no I/O, touches no DOM and
 * must not know anything about gateways, the store or the backend; it imports nothing but the error
 * classes.
 */

import { UnsupportedError } from '../errors/index.js';

/**
 * Port implemented by `createPayments()` (`./index.js`) and by the null port below.
 * @typedef {import('../types.js').PaymentsPort} PaymentsPort
 */

/**
 * The null port: a `PaymentsPort` whose `isNull` flag is `true`.
 * @typedef {PaymentsPort & { isNull: true, destroy: () => void }} NullPaymentsPort
 */

/** Members every `PaymentsPort` must expose as functions (the duck type `core/config.js` checks). */
const REQUIRED_MEMBERS = Object.freeze(['methods', 'createIntent', 'confirm', 'pay']);

const NOT_CONFIGURED =
  'Payments are not configured: pass createPayments(...) from @wayfarer/sdk/payments as config.payments';

/**
 * Create the port used when no payments package is configured. Every asynchronous operation
 * rejects with `UnsupportedError{feature:'payments'}` (the synchronous registry writes
 * `gateways.register` / `gateways.get` throw it), the synchronous reads report an empty state
 * (`intent()` / `status()` / `quoteState()` → `null`, `credits.applied()` / `gateways.list()` → `[]`)
 * and `clear()` / `destroy()` do nothing. The result is frozen and carries `isNull: true`.
 * Effects: none.
 * @returns {NullPaymentsPort}
 */
export function createNullPaymentsPort() {
  const unsupported = () => new UnsupportedError(NOT_CONFIGURED, { feature: 'payments' });
  const reject = () => Promise.reject(unsupported());
  const fail = () => {
    throw unsupported();
  };
  return /** @type {NullPaymentsPort} */ (
    /** @type {unknown} */ (
      Object.freeze({
        isNull: true,
        methods: reject,
        quote: reject,
        credits: Object.freeze({ apply: reject, remove: reject, applied: () => [] }),
        emiPlans: reject,
        createIntent: reject,
        mount: reject,
        tokenize: reject,
        confirm: reject,
        handleAction: reject,
        waitForResult: reject,
        pay: reject,
        resumeAfterRedirect: reject,
        cancel: reject,
        retry: reject,
        intent: () => null,
        status: () => null,
        quoteState: () => null,
        savedMethods: Object.freeze({ list: reject, remove: reject, setDefault: reject }),
        receipt: reject,
        refunds: reject,
        gateways: Object.freeze({ register: fail, get: fail, list: () => [] }),
        clear: () => {},
        destroy: () => {},
      })
    )
  );
}

/**
 * Duck‑type check for a `PaymentsPort`: an object (or function) exposing `methods`, `createIntent`,
 * `confirm` and `pay` as functions — the same members `defineConfig` requires of `config.payments`.
 * The null port passes too (tell it apart with `port.isNull === true`). Never throws, whatever the
 * input (a getter that throws reads as "not a port"). Effects: none.
 * @param {unknown} x
 * @returns {x is PaymentsPort}
 */
export function isPaymentsPort(x) {
  if (x === null || (typeof x !== 'object' && typeof x !== 'function')) return false;
  try {
    const candidate = /** @type {Record<string, unknown>} */ (x);
    return REQUIRED_MEMBERS.every((name) => typeof candidate[name] === 'function');
  } catch {
    return false;
  }
}
