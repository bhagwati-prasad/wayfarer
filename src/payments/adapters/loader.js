/**
 * Vendor script loader for the payment gateway adapters (docs/api/07-booking.md §2: `adapter.load()`
 * "may inject a script tag"). `loadScript(url, { globalName, nonce, timeoutMs, attributes })` injects
 * one async `<script>` per URL and resolves with the global the script defines. Loads are deduped
 * per URL: the pending / finished load is remembered on the `<script>` element itself (a
 * `Symbol.for` key, so two copies of the SDK on one page share it and nothing lives at module level),
 * a tag the host already placed for the same URL is adopted instead of duplicated, and when the
 * global already exists nothing is injected at all. A failed or timed‑out load removes the injected
 * tag, so the next call starts afresh. This script must not know anything about a particular
 * gateway, must not touch `document` / `window` at import time (it rejects with `UnsupportedError`
 * when called without a DOM), must not keep module‑level mutable state, must not log, never throws
 * synchronously, and only ever rejects with `ValidationError`, `UnsupportedError`, `NetworkError` or
 * `TimeoutError`.
 */

import {
  NetworkError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
} from '../../errors/index.js';

/**
 * @typedef {Object} LoadScriptOptions
 * @property {string} [globalName]  Global the script defines (`'Stripe'`, `'paypal'`; a dotted path
 *   such as `'google.payments'` is followed). The promise resolves with its value; when it already
 *   exists nothing is loaded.
 * @property {string} [nonce]       CSP nonce set on the injected `<script>`.
 * @property {number} [timeoutMs]   Time budget of the load (default 30000; `0` / `Infinity` disable
 *   it; anything that is not a non‑negative number falls back to the default).
 * @property {Record<string, string|number|boolean|null|undefined>} [attributes]  Extra attributes of
 *   the injected tag (`crossorigin`, `integrity`, `data-*` …); `true` writes an empty attribute,
 *   `false` / `null` / `undefined` skip it, `src` is ignored.
 */

/** Element key under which the load of a `<script>` is remembered (`Promise<void>`, or `false` once a host tag failed). */
const STATE = Symbol.for('@wayfarer/sdk/loadScript');
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Value of a (possibly dotted) global, `undefined` when any step is missing.
 * @param {string|undefined} name
 * @returns {unknown}
 */
function readGlobal(name) {
  if (!name) return undefined;
  /** @type {any} */
  let current = globalThis;
  for (const key of name.split('.')) {
    if (current === null || current === undefined) return undefined;
    current = current[key];
  }
  return current === null ? undefined : current;
}

/**
 * Absolute form of `url` against the document, for comparing with `script.src`.
 * @param {Document} doc
 * @param {string} url
 * @returns {string}
 */
function absoluteUrl(doc, url) {
  try {
    return new URL(url, doc.baseURI || undefined).href;
  } catch {
    return url;
  }
}

/**
 * The `<script>` already in the document for `url`: one this loader injected (it carries a load
 * promise) or, when `adoptForeign`, one the host placed itself. Host tags that already failed are
 * skipped.
 * @param {Document} doc
 * @param {string} url
 * @param {boolean} adoptForeign
 * @returns {HTMLScriptElement|null}
 */
function findScript(doc, url, adoptForeign) {
  if (typeof doc.getElementsByTagName !== 'function') return null;
  const absolute = absoluteUrl(doc, url);
  for (const el of Array.from(doc.getElementsByTagName('script'))) {
    const state = /** @type {any} */ (el)[STATE];
    if (state === false || (state === undefined && !adoptForeign)) continue;
    const src = el.getAttribute('src');
    if (src && (src === url || el.src === absolute)) return el;
  }
  return null;
}

/**
 * Promise of the `load` of one `<script>`: resolves on `load`, rejects with `NetworkError` on
 * `error` and with `TimeoutError` after `timeoutMs`. A failure forgets the element (an injected tag
 * is removed, a host tag is marked as failed) so the next `loadScript` call does a fresh load.
 * `attach` (putting the tag into the document) runs once the listeners are in place and before the
 * timer is armed; when it throws, the load fails with `UnsupportedError` and nothing stays behind.
 * @param {HTMLScriptElement} el
 * @param {{ url: string, timeoutMs: number, owned: boolean, globalName?: string }} spec
 * @param {() => void} [attach]
 * @returns {Promise<void>}
 */
function watch(el, { url, timeoutMs, owned, globalName }, attach) {
  return new Promise((resolve, reject) => {
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    const cleanup = () => {
      el.removeEventListener('load', onLoad);
      el.removeEventListener('error', onError);
      if (timer !== undefined) clearTimeout(timer);
    };
    /** @param {Error} error */
    const fail = (error) => {
      cleanup();
      if (owned) {
        delete (/** @type {any} */ (el)[STATE]);
        if (el.parentNode) el.parentNode.removeChild(el);
      } else {
        /** @type {any} */ (el)[STATE] = false;
      }
      reject(error);
    };
    function onLoad() {
      cleanup();
      resolve();
    }
    function onError() {
      fail(new NetworkError(`Failed to load script ${url}`, { details: { url } }));
    }
    el.addEventListener('load', onLoad);
    el.addEventListener('error', onError);
    if (attach) {
      try {
        attach();
      } catch (e) {
        fail(
          new UnsupportedError(`Cannot load ${url}: the document did not accept the script tag`, {
            feature: 'script-loader',
            details: { url },
            cause: e,
          })
        );
        return;
      }
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = undefined;
        // A host tag may have finished before it was adopted: its events are gone, its global is not.
        if (!owned && readGlobal(globalName) !== undefined) {
          cleanup();
          resolve();
          return;
        }
        fail(new TimeoutError(`Timed out loading script ${url}`, { timeoutMs, details: { url } }));
      }, timeoutMs);
    }
  });
}

/**
 * Create the `<script>` for `url`, start watching it and append it to the document.
 * @param {Document} doc
 * @param {string} url
 * @param {{ nonce?: string, timeoutMs: number, attributes?: LoadScriptOptions['attributes'] }} spec
 * @returns {Promise<void>}
 */
function inject(doc, url, { nonce, timeoutMs, attributes }) {
  const parent = doc.head || doc.body || doc.documentElement;
  if (!parent) {
    return Promise.reject(
      new UnsupportedError(
        `Cannot load ${url}: the document has no element to attach a script to`,
        {
          feature: 'script-loader',
          details: { url },
        }
      )
    );
  }
  const el = doc.createElement('script');
  el.async = true;
  if (attributes && typeof attributes === 'object') {
    for (const [name, value] of Object.entries(attributes)) {
      if (name.toLowerCase() === 'src') continue;
      if (value === undefined || value === null || value === false) continue;
      el.setAttribute(name, value === true ? '' : String(value));
    }
  }
  if (typeof nonce === 'string' && nonce) {
    el.setAttribute('nonce', nonce);
    el.nonce = nonce;
  }
  el.src = url;
  // Listeners are attached before the tag enters the document, so no event can be missed.
  const loaded = watch(el, { url, timeoutMs, owned: true }, () => parent.appendChild(el));
  // Remembered only while the tag is in the document (a refused tag was already dropped).
  if (el.parentNode) /** @type {any} */ (el)[STATE] = loaded;
  return loaded;
}

/**
 * Load a vendor script once and resolve with the global it defines.
 *
 * - The global named by `globalName` already exists → resolves with it, nothing is injected.
 * - A load of the same `url` is pending or done → that load is shared (one `<script>` per URL; the
 *   `timeoutMs` / `nonce` / `attributes` of the call that injected the tag apply).
 * - The host placed its own `<script src=url>` and `globalName` is given → that tag is awaited
 *   instead of adding a second one (without a `globalName` its progress cannot be observed, so a
 *   tag of our own is injected).
 * - Otherwise an async `<script>` is appended to `<head>`.
 *
 * Resolves with the global, or `undefined` when no `globalName` was given.
 * Effects: dom (one `<script>` per URL) · network (the browser fetches the script) · timer (cleared
 * when the load settles).
 * @param {string} url  absolute or document‑relative script URL
 * @param {LoadScriptOptions} [options]
 * @returns {Promise<any>}
 * @throws {ValidationError} (rejection) when `url` is not a non‑empty string
 * @throws {UnsupportedError} (rejection, `feature: 'script-loader'`) when there is no `document`
 *   (SSR) or the document does not accept the tag (e.g. a Trusted Types policy)
 * @throws {NetworkError} (rejection) when the script fails to load, or loads without defining
 *   `globalName` (then `retryable: false`)
 * @throws {TimeoutError} (rejection) when the load takes longer than `timeoutMs`
 */
export function loadScript(url, options = {}) {
  const o = options && typeof options === 'object' ? options : {};
  if (typeof url !== 'string' || url.trim() === '') {
    return Promise.reject(
      new ValidationError('loadScript: url must be a non-empty string', {
        issues: [{ path: 'url', code: 'required', message: 'url must be a non-empty string' }],
      })
    );
  }
  const globalName = typeof o.globalName === 'string' && o.globalName ? o.globalName : undefined;
  const existing = readGlobal(globalName);
  if (existing !== undefined) return Promise.resolve(existing);

  const doc = /** @type {Document|undefined} */ (globalThis.document);
  if (!doc || typeof doc.createElement !== 'function') {
    return Promise.reject(
      new UnsupportedError(`Cannot load ${url}: no document in this runtime`, {
        feature: 'script-loader',
        details: { url },
      })
    );
  }

  // A misconfigured budget (`null`, `'30s'`, `-1`) must not silently switch the timeout off.
  const given = /** @type {unknown} */ (o.timeoutMs);
  const budget =
    typeof given === 'number' || (typeof given === 'string' && given.trim() !== '')
      ? Number(given)
      : NaN;
  const timeoutMs = Number.isNaN(budget) || budget < 0 ? DEFAULT_TIMEOUT_MS : budget;
  /** @type {Promise<void>} */
  let loaded;
  try {
    const el = findScript(doc, url, globalName !== undefined);
    if (el && /** @type {any} */ (el)[STATE]) {
      loaded = /** @type {any} */ (el)[STATE];
    } else if (el) {
      loaded = watch(el, { url, timeoutMs, owned: false, globalName });
      /** @type {any} */ (el)[STATE] = loaded;
    } else {
      loaded = inject(doc, url, { nonce: o.nonce, timeoutMs, attributes: o.attributes });
    }
  } catch (e) {
    // The document refused the tag (Trusted Types policy, an invalid attribute name, a frozen DOM).
    return Promise.reject(
      new UnsupportedError(`Cannot load ${url}: the document did not accept the script tag`, {
        feature: 'script-loader',
        details: { url },
        cause: e,
      })
    );
  }

  return loaded.then(() => {
    if (globalName === undefined) return undefined;
    const value = readGlobal(globalName);
    if (value === undefined) {
      throw new NetworkError(`Script ${url} loaded but did not define ${globalName}`, {
        retryable: false,
        details: { url, globalName },
      });
    }
    return value;
  });
}
