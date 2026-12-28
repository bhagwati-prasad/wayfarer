/**
 * Test helper for the UI layer (docs/CONTRIBUTING.md §5 and §6). `createUiTestClient()` builds a
 * **real** client through `createTestClient` of `./ctx.js` (real store, events, i18n, auth; no
 * network) whose domain modules are the stubs a test hands in, so a builder is exercised against
 * the public client API only; `mountUI()` adds a ui from `src/ui/core.js` and a container in the
 * jsdom document, and cleans both up when the test ends. The rest is what a UI test needs and
 * nothing more: user-like events (`click`, `type`, `change`, `press`, `tab`), `flush()` to settle
 * microtasks, batched renders and fake animation frames, queries by ARIA role and accessible name
 * (`within(el).getByRole('button', { name: 'Search' })`), `expectNoA11yBasics(el)` for the
 * accessibility floor every builder must meet, `trackListeners()` to prove that `destroy()` leaves
 * no DOM listener, and `expectScopedCss(css)` for the rules every stylesheet partial follows. Test
 * code only: never imported by `src/`, no `console.*`, no module-level mutable state, no
 * dependency beyond Vitest and the SDK, SDK error classes only. Every UI test file starts with
 * `// @vitest-environment jsdom`.
 */

import { expect, onTestFinished, vi } from 'vitest';
import { createTestClient, TEST_TOKENS, TEST_USER } from './ctx.js';
import { createUI, tabbable } from '../../src/ui/core.js';
import { ConfigError, ValidationError } from '../../src/errors/index.js';

/** @typedef {import('../../src/core/client.js').OtaClient} OtaClient */
/** @typedef {import('../../src/ui/core.js').UI} UI */
/** @typedef {import('../../src/ui/core.js').UIOptions} UIOptions */

/**
 * Options of `createUiTestClient`.
 * @typedef {Object} UiTestClientOptions
 * @property {Record<string, Record<string, any>|((ctx: any) => Record<string, any>)|null>} [modules]
 *   Stub domain modules, by name: a plain object of `vi.fn()` functions (nested groups allowed)
 *   becomes `client.<name>` with the same function identities plus a `destroy()` when it has none,
 *   so `client.search.create.mockResolvedValue(...)` and `expect(search.create)` both work. A
 *   function is used as a real module factory `(ctx) => api`. Modules not listed do not exist on
 *   the client (`client.wallet === undefined`), which is how "missing optional module" is tested.
 * @property {Record<string, any>} [state]  Initial store slices, by name (`{ search: { status:
 *   'complete', … } }`): registered when the store has no such slice, replaced otherwise.
 * @property {Partial<import('../../src/core/client.js').Prefs>} [prefs]  Presentation preferences
 *   (`{ locale: 'en-IN', currency: 'INR', hour12: true }`).
 * @property {Record<string, any>} [config]  Extra client config (`i18n`, `features`, `access`, …).
 * @property {boolean|Record<string, any>} [payments]  Omitted: the client has the null payments
 *   port (`ui.available('payments')` is `false`). `true` or an object of overrides: a complete stub
 *   port from `stubPaymentsPort(overrides)` becomes `client.payments`.
 * @property {boolean|Record<string, any>} [authenticated]  `true` signs in the test user, an object
 *   signs in that user (through `auth.setTokens`, no network).
 * @property {boolean} [isolate=true]  `false` keeps the real registered modules next to the stubs.
 */

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * @param {string} message @param {string} path
 * @returns {ValidationError}
 */
function failure(message, path) {
  return new ValidationError(message, { issues: [{ path, code: 'test', message }] });
}

/**
 * @template T
 * @param {T} el @param {string} what
 * @returns {NonNullable<T>}
 */
function need(el, what) {
  if (!el || typeof (/** @type {any} */ (el).dispatchEvent) !== 'function') {
    throw failure(`${what}: an element is required (got ${String(el)})`, 'el');
  }
  return /** @type {NonNullable<T>} */ (el);
}

/**
 * A complete stub `PaymentsPort` (docs/api/07-booking.md): every documented member is a `vi.fn()`
 * with a quiet default (async members resolve `undefined`, `methods` / `emiPlans` / `refunds` /
 * `savedMethods.list` resolve `[]`, the synchronous reads return `null` / `[]`), replaced by
 * whatever `overrides` provides (the `credits`, `savedMethods` and `gateways` groups are merged).
 * @param {Record<string, any>} [overrides]
 * @returns {Record<string, any>}
 */
export function stubPaymentsPort(overrides = {}) {
  const o = isObject(overrides) ? overrides : {};
  const async = () => vi.fn().mockResolvedValue(undefined);
  const list = () => vi.fn().mockResolvedValue([]);
  /** @type {Record<string, any>} */
  const port = {
    methods: list(),
    quote: async(),
    emiPlans: list(),
    createIntent: async(),
    mount: async(),
    tokenize: async(),
    confirm: async(),
    handleAction: async(),
    waitForResult: async(),
    pay: async(),
    resumeAfterRedirect: async(),
    cancel: async(),
    retry: async(),
    intent: vi.fn(() => null),
    status: vi.fn(() => null),
    quoteState: vi.fn(() => null),
    receipt: async(),
    refunds: list(),
    clear: vi.fn(),
    ...o,
    credits: { apply: async(), remove: async(), applied: vi.fn(() => []), ...(o.credits || {}) },
    savedMethods: {
      list: list(),
      remove: async(),
      setDefault: async(),
      ...(o.savedMethods || {}),
    },
    gateways: {
      register: vi.fn(),
      get: vi.fn(),
      list: vi.fn(() => []),
      ...(o.gateways || {}),
    },
  };
  return port;
}

/**
 * Build a real client whose domain modules are the given stubs (see `UiTestClientOptions`).
 * Effects: those of `createClient` (state, `client:ready`); no network, no timers.
 * @param {UiTestClientOptions} [options]
 * @returns {OtaClient & Record<string, any>}
 * @throws {ConfigError} on an invalid option
 */
export function createUiTestClient(options = {}) {
  if (!isObject(options)) {
    throw new ConfigError('createUiTestClient: options must be a plain object', {
      details: { path: 'options' },
    });
  }
  const { modules = {}, state = {}, prefs, config, authenticated, isolate, payments } = options;
  if (!isObject(modules) || !isObject(state)) {
    throw new ConfigError('createUiTestClient: modules and state must be objects', {
      details: { path: isObject(modules) ? 'state' : 'modules' },
    });
  }
  /** @type {Record<string, any>} */
  const factories = {};
  for (const [name, api] of Object.entries(modules)) {
    if (api === null || api === undefined) {
      factories[name] = null;
    } else if (typeof api === 'function') {
      factories[name] = api;
    } else if (isObject(api)) {
      factories[name] = () => (typeof api.destroy === 'function' ? api : { ...api, destroy() {} });
    } else {
      throw new ConfigError(`createUiTestClient: modules.${name} must be an object or a factory`, {
        details: { path: `modules.${name}` },
      });
    }
  }
  const fullConfig = payments
    ? { ...(config || {}), payments: stubPaymentsPort(isObject(payments) ? payments : {}) }
    : config;
  const client = /** @type {OtaClient & Record<string, any>} */ (
    createTestClient({ modules: factories, config: fullConfig, isolate: isolate !== false })
  );
  for (const [slice, value] of Object.entries(state)) {
    if (client.store.hasSlice(slice)) client.store.set(slice, () => value, { action: 'test/seed' });
    else client.store.registerSlice(slice, { initial: value });
  }
  if (isObject(prefs)) {
    const { locale, currency, market, ...rest } = prefs;
    if (locale) client.setLocale(locale);
    if (currency) client.setCurrency(currency);
    if (market) client.setMarket(market);
    if (Object.keys(rest).length > 0) client.store.set('prefs', rest, { action: 'test/prefs' });
  }
  if (authenticated) {
    client.auth.setTokens({
      ...TEST_TOKENS,
      user: /** @type {any} */ (isObject(authenticated) ? authenticated : TEST_USER),
    });
  }
  return client;
}

/**
 * Create a ui (from `src/ui/core.js`, with `injectStyles: false` unless overridden) on a test
 * client and a container `<div>` appended to `document.body`. The first argument is a client, or
 * the options of `createUiTestClient`. Builders are called directly
 * (`buildSearchForm(ui, container, options)`) or registered with `uiOptions.components`.
 * `cleanup()` destroys the ui (and with it every handle, the portal, the live regions and an
 * injected stylesheet), destroys the client and removes the container. It is idempotent and runs
 * by itself when the test that called `mountUI` finishes (also from a `beforeEach`), so calling it
 * is only needed to tear down earlier, or when `mountUI` is used outside a test (`beforeAll`).
 * Effects: dom.
 * @param {(OtaClient & Record<string, any>)|UiTestClientOptions} [clientOrOptions]
 * @param {UIOptions} [uiOptions]
 * @returns {{ ui: UI & Record<string, any>, client: OtaClient & Record<string, any>, container: HTMLDivElement, cleanup: () => void }}
 * @throws {ConfigError|ValidationError} as `createUiTestClient` and `createUI` do (nothing is left
 *   behind then)
 */
export function mountUI(clientOrOptions = {}, uiOptions = {}) {
  const given = /** @type {any} */ (clientOrOptions);
  const own = !(given && given.store && given.events && given.i18n);
  const client = own ? createUiTestClient(given) : given;
  const container = document.createElement('div');
  container.setAttribute('data-test-container', '');
  document.body.appendChild(container);
  /** @type {UI & Record<string, any>} */
  let ui;
  try {
    ui = /** @type {UI & Record<string, any>} */ (
      createUI(client, { injectStyles: false, ...uiOptions })
    );
  } catch (error) {
    container.remove();
    if (own) client.destroy();
    throw error;
  }
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    try {
      ui.destroy();
    } finally {
      try {
        client.destroy();
      } finally {
        container.remove();
      }
    }
  };
  try {
    onTestFinished(cleanup);
  } catch {
    // not inside a running test (a `beforeAll`, a plain script): the caller calls cleanup()
  }
  return { ui, client, container, cleanup };
}

// ── events ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Settle everything a UI interaction leaves pending: promise chains (microtasks), the batched
 * re-render of builders and, with fake timers, animation frames. With real timers one macrotask
 * turn is awaited (enough for `setTimeout(fn, 0)`, not for a real animation frame or a debounce:
 * use `vi.useFakeTimers()` for anything that waits); with `vi.useFakeTimers()` nothing real is
 * awaited and, when timers are pending, the fake clock moves to the next animation frame (at most
 * 16 ms, so shorter fake timers fire too; `vi.advanceTimersByTime(ms)` covers longer waits). Use
 * `flush(n)` to repeat for chains that schedule again.
 * @param {number} [rounds=1]
 * @returns {Promise<void>}
 */
export async function flush(rounds = 1) {
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  for (let round = 0; round < Math.max(1, rounds); round++) {
    await settle();
    if (vi.isFakeTimers()) {
      if (vi.getTimerCount() > 0) vi.advanceTimersToNextFrame();
    } else {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await settle();
  }
}

/**
 * Click like a user: `pointerdown`, `mousedown`, focus (when the element can take it),
 * `pointerup`, `mouseup`, `click` (which toggles a checkbox, follows a label, submits a form, as
 * in a browser). A disabled control receives nothing.
 * @template {Element} T
 * @param {T|null|undefined} el
 * @param {MouseEventInit} [init]
 * @returns {T}
 */
export function click(el, init = {}) {
  const target = /** @type {any} */ (need(el, 'click'));
  if (target.disabled === true) return target;
  const base = { bubbles: true, cancelable: true, composed: true, ...init };
  /** @param {string} kind */
  const pointer = (kind) => {
    if (typeof PointerEvent !== 'function') return;
    target.dispatchEvent(
      new PointerEvent(kind, { pointerId: 1, pointerType: 'mouse', isPrimary: true, ...base })
    );
  };
  pointer('pointerdown');
  const down = new MouseEvent('mousedown', base);
  target.dispatchEvent(down);
  if (!down.defaultPrevented && typeof target.focus === 'function') target.focus();
  pointer('pointerup');
  target.dispatchEvent(new MouseEvent('mouseup', base));
  target.dispatchEvent(new MouseEvent('click', base));
  return target;
}

/**
 * Type into a text control like a user: focuses it, then for every character fires `keydown`,
 * appends the character, fires `input` and `keyup`. Existing text is kept unless `replace` is set
 * (default `true`: the field is cleared first, with one `input` event when it had content).
 * `change` is not fired (browsers fire it on blur): use `change(el, value)` for that, and for
 * controls whose value is not free text (`type="number"`, `date`, `time`, `range`, `<select>`): a
 * half-typed number or date is not a value such a control can hold.
 * @template {HTMLInputElement|HTMLTextAreaElement} T
 * @param {T|null|undefined} input
 * @param {string} text
 * @param {{ replace?: boolean }} [options]
 * @returns {T}
 */
export function type(input, text, options = {}) {
  const target = /** @type {any} */ (need(input, 'type'));
  if (target.disabled === true || target.readOnly === true) return target;
  if (typeof target.focus === 'function') target.focus();
  if (options.replace !== false && target.value !== '') {
    target.value = '';
    target.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })
    );
  }
  for (const char of String(text)) {
    const key = { key: char, bubbles: true, cancelable: true };
    const down = new KeyboardEvent('keydown', key);
    target.dispatchEvent(down);
    if (!down.defaultPrevented) {
      target.value = `${target.value}${char}`;
      target.dispatchEvent(
        new InputEvent('input', { bubbles: true, data: char, inputType: 'insertText' })
      );
    }
    target.dispatchEvent(new KeyboardEvent('keyup', key));
  }
  return target;
}

/**
 * Set the value of a control in one step and fire `input` and `change`: a `<select>` option, a
 * date field, a range, or (with a boolean) the checked state of a checkbox / radio.
 * @template {Element} T
 * @param {T|null|undefined} el
 * @param {string|number|boolean} value
 * @returns {T}
 */
export function change(el, value) {
  const target = /** @type {any} */ (need(el, 'change'));
  if (target.disabled === true) return target;
  if (typeof value === 'boolean' && 'checked' in target) target.checked = value;
  else target.value = String(value);
  target.dispatchEvent(new Event('input', { bubbles: true }));
  target.dispatchEvent(new Event('change', { bubbles: true }));
  return target;
}

/**
 * Press a key on an element: `keydown` then `keyup` (both bubble). Like a browser, an unprevented
 * Enter or Space on a button or link clicks it, and an unprevented Enter in a single-line input
 * submits its form. Returns the `keydown` event, so `expect(press(el, 'ArrowDown').defaultPrevented)`
 * works.
 * @param {Element|null|undefined} el
 * @param {string} key  `KeyboardEvent.key` (`'Enter'`, `'Escape'`, `'ArrowDown'`, `' '`, `'a'`, …).
 * @param {KeyboardEventInit} [init]  Modifiers and the like (`{ shiftKey: true }`).
 * @returns {KeyboardEvent}
 */
export function press(el, key, init = {}) {
  const target = /** @type {any} */ (need(el, 'press'));
  const base = { key, bubbles: true, cancelable: true, composed: true, ...init };
  const down = new KeyboardEvent('keydown', base);
  target.dispatchEvent(down);
  if (!down.defaultPrevented && target.disabled !== true && target.isConnected) {
    const tag = target.localName;
    const role = target.getAttribute('role');
    const buttonLike = tag === 'button' || tag === 'summary' || role === 'button';
    const inputType = tag === 'input' ? String(target.getAttribute('type') || 'text') : '';
    const inputButton = ['button', 'submit', 'reset', 'checkbox', 'radio'].includes(inputType);
    if ((key === 'Enter' || key === ' ') && (buttonLike || inputButton)) {
      if (key === ' ' || !['checkbox', 'radio'].includes(inputType)) target.click();
    } else if (key === 'Enter' && tag === 'a' && target.hasAttribute('href')) {
      target.click();
    } else if (key === 'Enter' && tag === 'input' && target.form) {
      target.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }
  }
  target.dispatchEvent(new KeyboardEvent('keyup', base));
  return down;
}

/**
 * Press Tab (or Shift+Tab) like a user: `keydown` goes to the focused element and, unless a
 * handler prevents it (a focus trap does), the focus moves to the next (previous) tabbable element
 * of the document, wrapping around. Returns the element focused afterwards.
 * @param {{ shift?: boolean }} [options]
 * @returns {Element|null}
 */
export function tab(options = {}) {
  const shift = options.shift === true;
  const active = /** @type {any} */ (document.activeElement || document.body);
  const base = { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true };
  const down = new KeyboardEvent('keydown', base);
  active.dispatchEvent(down);
  if (!down.defaultPrevented) {
    const items = tabbable(document.body);
    if (items.length > 0) {
      const at = items.indexOf(active);
      const next = shift
        ? items[at <= 0 ? items.length - 1 : at - 1]
        : items[at === -1 || at === items.length - 1 ? 0 : at + 1];
      next.focus();
    }
  }
  /** @type {any} */ (document.activeElement || document.body).dispatchEvent(
    new KeyboardEvent('keyup', base)
  );
  return document.activeElement;
}

// ── queries ─────────────────────────────────────────────────────────────────────────────────────

const INPUT_ROLES = Object.freeze({
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
  email: 'textbox',
  tel: 'textbox',
  text: 'textbox',
  url: 'textbox',
});
const TAG_ROLES = Object.freeze({
  button: 'button',
  summary: 'button',
  textarea: 'textbox',
  option: 'option',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  ul: 'list',
  ol: 'list',
  li: 'listitem',
  nav: 'navigation',
  main: 'main',
  form: 'form',
  table: 'table',
  tr: 'row',
  td: 'cell',
  th: 'columnheader',
  fieldset: 'group',
  dialog: 'dialog',
  progress: 'progressbar',
  meter: 'meter',
  output: 'status',
  hr: 'separator',
  article: 'article',
});
/** Roles whose accessible name may come from their text content. */
const NAME_FROM_CONTENT = new Set([
  'button',
  'link',
  'heading',
  'option',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'cell',
  'gridcell',
  'columnheader',
  'rowheader',
  'row',
  'listitem',
  'treeitem',
  'tooltip',
  'status',
  'alert',
]);

/**
 * The ARIA role of an element: its `role` attribute, else the implicit role of the common HTML
 * elements (`button`, `a[href]` → `link`, text inputs → `textbox`, `select` → `combobox` /
 * `listbox`, `h1`–`h6` → `heading`, `img`, lists, tables, `dialog`, `nav`, …). `null` when it has
 * none (password inputs included, as in ARIA).
 * @param {Element} el
 * @returns {string|null}
 */
export function roleOf(el) {
  const explicit = el.getAttribute('role');
  if (explicit && explicit.trim()) return explicit.trim().split(/\s+/)[0];
  const tag = el.localName;
  if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : null;
  if (tag === 'input') {
    const kind = String(el.getAttribute('type') || 'text').toLowerCase();
    const role = /** @type {Record<string, string>} */ (INPUT_ROLES)[kind] || null;
    if (el.hasAttribute('list') && (role === 'textbox' || role === 'searchbox')) return 'combobox';
    return Object.prototype.hasOwnProperty.call(INPUT_ROLES, kind) ? role : null;
  }
  if (tag === 'select') {
    const select = /** @type {HTMLSelectElement} */ (el);
    return select.multiple || select.size > 1 ? 'listbox' : 'combobox';
  }
  if (tag === 'img') return el.getAttribute('alt') === '' ? 'presentation' : 'img';
  if (tag === 'section') return accessibleNameOf(el, false) ? 'region' : null;
  if (tag === 'th' && el.getAttribute('scope') === 'row') return 'rowheader';
  return Object.prototype.hasOwnProperty.call(TAG_ROLES, tag)
    ? /** @type {Record<string, string>} */ (TAG_ROLES)[tag]
    : null;
}

/** @param {string} s @returns {string} */
function squash(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * `true` when the element is not exposed to assistive technology: `hidden`, `aria-hidden="true"`,
 * `inert`, `display: none` or `visibility: hidden` on it or an ancestor.
 * @param {Element} el
 * @param {Map<Element, boolean>} [cache]  Answers already known, shared by the checks of one
 *   synchronous pass over a tree (computed styles are slow in jsdom); never keep it across renders.
 * @returns {boolean}
 */
export function isInaccessible(el, cache) {
  const view = el.ownerDocument.defaultView;
  /** @type {Element[]} */
  const walked = [];
  let hidden = false;
  for (let node = /** @type {Element|null} */ (el); node; node = node.parentElement) {
    const known = cache ? cache.get(node) : undefined;
    if (known !== undefined) {
      hidden = known;
      break;
    }
    walked.push(node);
    if (node.hasAttribute('hidden') || node.hasAttribute('inert')) hidden = true;
    else if (node.getAttribute('aria-hidden') === 'true') hidden = true;
    else if (view) {
      const style = view.getComputedStyle(node);
      hidden = style.display === 'none' || style.visibility === 'hidden';
    }
    if (hidden) break;
  }
  // every element walked sits at or below the one that decided the answer
  if (cache) for (const node of walked) cache.set(node, hidden);
  return hidden;
}

/**
 * Text an element contributes to a name: its text nodes, `alt` of images and `aria-label`s, minus
 * hidden subtrees (an element referenced by `aria-labelledby` counts even when it is hidden itself:
 * `referenced`).
 * @param {Node} node @param {Element|null} skip @param {boolean} [referenced]
 * @returns {string}
 */
function textOf(node, skip, referenced) {
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.nodeType !== 1 || node === skip) return '';
  const el = /** @type {Element} */ (node);
  const hidden = el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden');
  if (hidden && !referenced) return '';
  if (['script', 'style', 'template'].includes(el.localName)) return '';
  const label = el.getAttribute('aria-label');
  if (label && label.trim()) return ` ${label} `;
  if (el.localName === 'img') return ` ${el.getAttribute('alt') || ''} `;
  let out = '';
  for (const child of Array.from(el.childNodes)) out += textOf(child, skip);
  const block = /^(div|p|li|tr|td|th|h[1-6]|label|section|option|button|br)$/.test(el.localName);
  return block ? ` ${out} ` : out;
}

/**
 * @param {Element} el @param {boolean} allowContent
 * @returns {string}
 */
function accessibleNameOf(el, allowContent) {
  const doc = el.ownerDocument;
  const labelledby = el.getAttribute('aria-labelledby');
  if (labelledby) {
    const parts = labelledby
      .split(/\s+/)
      .map((id) => doc.getElementById(id))
      .filter(Boolean)
      .map((ref) => squash(textOf(/** @type {Element} */ (ref), null, true)));
    const joined = squash(parts.join(' '));
    if (joined) return joined;
  }
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel && ariaLabel.trim()) return squash(ariaLabel);
  const tag = el.localName;
  if (['input', 'select', 'textarea', 'meter', 'progress', 'output'].includes(tag)) {
    const kind = String(el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && ['button', 'submit', 'reset'].includes(kind)) {
      const value = el.getAttribute('value');
      if (value) return squash(value);
    }
    if (tag === 'input' && kind === 'image' && el.getAttribute('alt')) {
      return squash(String(el.getAttribute('alt')));
    }
    const id = el.getAttribute('id');
    /** @type {Element[]} */
    const labels = [];
    if (id) {
      for (const label of Array.from(doc.querySelectorAll('label'))) {
        if (label.getAttribute('for') === id) labels.push(label);
      }
    }
    const wrapping = el.closest('label');
    if (wrapping && !labels.includes(wrapping)) labels.push(wrapping);
    const text = squash(labels.map((label) => textOf(label, el)).join(' '));
    if (text) return text;
  }
  if (tag === 'img') {
    const alt = el.getAttribute('alt');
    if (alt && alt.trim()) return squash(alt);
  }
  if (tag === 'fieldset') {
    const legend = el.querySelector(':scope > legend');
    if (legend) return squash(textOf(legend, null));
  }
  if (tag === 'table') {
    const caption = el.querySelector(':scope > caption');
    if (caption) return squash(textOf(caption, null));
  }
  if (allowContent) {
    const content = squash(textOf(el, null));
    if (content) return content;
  }
  const title = el.getAttribute('title');
  if (title && title.trim()) return squash(title);
  const placeholder = el.getAttribute('placeholder');
  if (placeholder && placeholder.trim()) return squash(placeholder);
  return '';
}

/**
 * The accessible name of an element, computed the way browsers do for the common cases:
 * `aria-labelledby`, `aria-label`, `<label for>` / a wrapping `<label>`, `alt`, `<legend>`,
 * `<caption>`, the text content for roles named by their content (buttons, links, headings,
 * options, tabs, …), then `title` and `placeholder`. `''` when it has none.
 * @param {Element} el
 * @returns {string}
 */
export function accessibleName(el) {
  const role = roleOf(el);
  return accessibleNameOf(el, role !== null && NAME_FROM_CONTENT.has(role));
}

/**
 * @param {string} actual @param {string|RegExp|((text: string) => boolean)|undefined} matcher @param {boolean} exact
 * @returns {boolean}
 */
function matches(actual, matcher, exact) {
  if (matcher === undefined) return true;
  if (typeof matcher === 'function') return matcher(actual) === true;
  if (matcher instanceof RegExp) return matcher.test(actual);
  const wanted = squash(String(matcher));
  return exact ? actual === wanted : actual.toLowerCase().includes(wanted.toLowerCase());
}

/**
 * Options of the role queries.
 * @typedef {Object} RoleQuery
 * @property {string|RegExp|((name: string) => boolean)} [name]  Accessible name: a string matches
 *   exactly (whitespace-normalised), or as a case-insensitive substring with `exact: false`.
 * @property {boolean} [exact=true]
 * @property {boolean} [hidden=false]  Also return elements hidden from assistive technology.
 * @property {number} [level]  Heading level (`h2` or `aria-level="2"`).
 * @property {boolean} [checked]  `checked` property or `aria-checked`.
 * @property {boolean} [selected]  `selected` property or `aria-selected`.
 * @property {boolean} [pressed]  `aria-pressed`.
 * @property {boolean} [expanded]  `aria-expanded`.
 * @property {boolean} [disabled]  `disabled` property or `aria-disabled`.
 */

/**
 * @param {any} el @param {string} prop @param {string} attr
 * @returns {boolean}
 */
function stateOf(el, prop, attr) {
  if (prop && typeof el[prop] === 'boolean' && el.localName !== 'div') {
    if (el[prop]) return true;
  }
  return el.getAttribute(attr) === 'true';
}

/**
 * @param {Element} root @param {string} role @param {RoleQuery} query
 * @returns {Element[]}
 */
function findByRole(root, role, query) {
  /** @type {Element[]} */
  const out = [];
  const exact = query.exact !== false;
  /** @type {Map<Element, boolean>} */
  const hidden = new Map();
  for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
    if (roleOf(el) !== role) continue;
    if (query.hidden !== true && isInaccessible(el, hidden)) continue;
    if (query.name !== undefined && !matches(accessibleName(el), query.name, exact)) continue;
    if (query.level !== undefined) {
      const level = Number(el.getAttribute('aria-level') || el.localName.slice(1));
      if (level !== query.level) continue;
    }
    if (query.checked !== undefined && stateOf(el, 'checked', 'aria-checked') !== query.checked) {
      continue;
    }
    if (
      query.selected !== undefined &&
      stateOf(el, 'selected', 'aria-selected') !== query.selected
    ) {
      continue;
    }
    if (query.pressed !== undefined && stateOf(el, '', 'aria-pressed') !== query.pressed) continue;
    if (query.expanded !== undefined && stateOf(el, '', 'aria-expanded') !== query.expanded) {
      continue;
    }
    if (
      query.disabled !== undefined &&
      stateOf(el, 'disabled', 'aria-disabled') !== query.disabled
    ) {
      continue;
    }
    out.push(el);
  }
  return out;
}

/**
 * @param {Element} root
 * @returns {string}
 */
function describeRoles(root) {
  /** @type {string[]} */
  const lines = [];
  /** @type {Map<Element, boolean>} */
  const hidden = new Map();
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const role = roleOf(el);
    if (!role || role === 'presentation' || isInaccessible(el, hidden)) continue;
    lines.push(`  ${role} "${accessibleName(el)}"`);
    if (lines.length >= 40) break;
  }
  return lines.length ? `Accessible elements:\n${lines.join('\n')}` : 'No accessible elements.';
}

/**
 * @template T
 * @param {T[]} found @param {string} what @param {Element} root
 * @returns {T}
 */
function one(found, what, root) {
  if (found.length === 1) return found[0];
  const problem = found.length === 0 ? 'no element' : `${found.length} elements`;
  throw failure(`Expected one ${what}, found ${problem}.\n${describeRoles(root)}`, 'query');
}

/**
 * Queries scoped to an element, in the spirit of Testing Library (no dependency): `getBy…` returns
 * the single match and throws (listing the accessible elements) for none or several, `queryBy…`
 * returns the match or `null` (still throwing for several), `getAllBy…` / `queryAllBy…` return
 * arrays. `…ByRole(role, { name, … })` matches the ARIA role (see `roleOf`) and the accessible name
 * (see `accessibleName`) and skips elements hidden from assistive technology; `…ByText(text)`
 * matches the element whose own text is `text`; `…ByLabelText(text)` returns the form control a
 * label names.
 * @param {Element|null|undefined} [root]  Defaults to `document.body`.
 * @returns {{
 *   getByRole: (role: string, query?: RoleQuery) => HTMLElement,
 *   getAllByRole: (role: string, query?: RoleQuery) => HTMLElement[],
 *   queryByRole: (role: string, query?: RoleQuery) => HTMLElement|null,
 *   queryAllByRole: (role: string, query?: RoleQuery) => HTMLElement[],
 *   getByText: (text: string|RegExp|((text: string) => boolean), query?: { exact?: boolean, selector?: string }) => HTMLElement,
 *   getAllByText: (text: string|RegExp|((text: string) => boolean), query?: { exact?: boolean, selector?: string }) => HTMLElement[],
 *   queryByText: (text: string|RegExp|((text: string) => boolean), query?: { exact?: boolean, selector?: string }) => HTMLElement|null,
 *   queryAllByText: (text: string|RegExp|((text: string) => boolean), query?: { exact?: boolean, selector?: string }) => HTMLElement[],
 *   getByLabelText: (text: string|RegExp|((text: string) => boolean), query?: { exact?: boolean }) => HTMLElement,
 *   queryByLabelText: (text: string|RegExp|((text: string) => boolean), query?: { exact?: boolean }) => HTMLElement|null,
 * }}
 */
export function within(root) {
  const scope = /** @type {Element} */ (root === undefined || root === null ? document.body : root);
  need(scope, 'within');
  /** @param {string} role @param {RoleQuery} [query] */
  const allByRole = (role, query = {}) =>
    /** @type {HTMLElement[]} */ (findByRole(scope, role, query));
  /** @param {any} text @param {{ exact?: boolean, selector?: string }} [query] */
  const allByText = (text, query = {}) => {
    /** @type {HTMLElement[]} */
    const out = [];
    for (const el of Array.from(scope.querySelectorAll(query.selector || '*'))) {
      if (['script', 'style'].includes(el.localName)) continue;
      let own = '';
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 3) own += child.nodeValue;
      }
      own = squash(own);
      if (own && matches(own, text, query.exact !== false))
        out.push(/** @type {HTMLElement} */ (el));
    }
    return out;
  };
  /** @param {any} text @param {{ exact?: boolean }} [query] */
  const allByLabel = (text, query = {}) => {
    /** @type {HTMLElement[]} */
    const out = [];
    const controls = scope.querySelectorAll(
      'input, select, textarea, meter, progress, output, [role], [aria-label], [aria-labelledby]'
    );
    for (const el of Array.from(controls)) {
      const name = accessibleNameOf(el, false);
      if (name && matches(name, text, query.exact !== false))
        out.push(/** @type {HTMLElement} */ (el));
    }
    return out;
  };
  /** @param {string} role @param {RoleQuery} query */
  const roleLabel = (role, query) =>
    `element with role "${role}"${query.name !== undefined ? ` and name ${String(query.name)}` : ''}`;
  /**
   * @template T
   * @param {T[]} found @param {string} what
   * @returns {T|null}
   */
  const maybe = (found, what) => (found.length === 0 ? null : one(found, what, scope));

  return {
    getByRole: (role, query = {}) => one(allByRole(role, query), roleLabel(role, query), scope),
    getAllByRole: (role, query = {}) => {
      const found = allByRole(role, query);
      if (found.length === 0) one(found, roleLabel(role, query), scope);
      return found;
    },
    queryByRole: (role, query = {}) => maybe(allByRole(role, query), roleLabel(role, query)),
    queryAllByRole: allByRole,
    getByText: (text, query) =>
      one(allByText(text, query), `element with text ${String(text)}`, scope),
    getAllByText: (text, query) => {
      const found = allByText(text, query);
      if (found.length === 0) one(found, `element with text ${String(text)}`, scope);
      return found;
    },
    queryByText: (text, query) =>
      maybe(allByText(text, query), `element with text ${String(text)}`),
    queryAllByText: allByText,
    getByLabelText: (text, query) =>
      one(allByLabel(text, query), `control labelled ${String(text)}`, scope),
    queryByLabelText: (text, query) =>
      maybe(allByLabel(text, query), `control labelled ${String(text)}`),
  };
}

// ── accessibility floor ─────────────────────────────────────────────────────────────────────────

/** Roles that need an accessible name. */
const NAMED_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'img',
  'dialog',
  'alertdialog',
  'tab',
  'tabpanel',
  'radiogroup',
  'progressbar',
  'meter',
  'region',
  'navigation',
  'form',
  'grid',
  'table',
]);
/** Widget roles that must be reachable by keyboard when put on a non-interactive element. */
const FOCUSABLE_ROLES = new Set([
  'button',
  'link',
  'checkbox',
  'switch',
  'slider',
  'spinbutton',
  'textbox',
  'searchbox',
  'combobox',
]);
const NATIVELY_FOCUSABLE = 'a[href], button, input, select, textarea, summary';
/** The state a role is meaningless without, when the element does not have it natively. */
const REQUIRED_STATES = Object.freeze({
  checkbox: 'aria-checked',
  radio: 'aria-checked',
  switch: 'aria-checked',
  menuitemcheckbox: 'aria-checked',
  menuitemradio: 'aria-checked',
  combobox: 'aria-expanded',
  slider: 'aria-valuenow',
  scrollbar: 'aria-valuenow',
  heading: 'aria-level',
});
/** Elements that carry such a state themselves (`checked`, the selected option, the heading level). */
const NATIVE_STATE =
  'input[type="checkbox"], input[type="radio"], input[type="range"], select, h1, h2, h3, h4, h5, h6';
const ID_REFS = [
  'aria-labelledby',
  'aria-describedby',
  'aria-activedescendant',
  'aria-errormessage',
];

/**
 * @param {Element} el
 * @returns {string}
 */
function describe(el) {
  const id = el.getAttribute('id');
  const cls = el.getAttribute('class');
  return `<${el.localName}${id ? `#${id}` : ''}${cls ? `.${cls.trim().split(/\s+/).join('.')}` : ''}>`;
}

/**
 * The basic accessibility problems inside `root`, as readable strings (empty when there are none):
 * a form control, button, link, image, dialog, tab, landmark … without an accessible name; a
 * password field without a label; duplicate `id`s; `aria-labelledby` / `aria-describedby` /
 * `aria-activedescendant` / `<label for>` pointing at nothing; a widget role on an element the
 * keyboard cannot reach; a custom `checkbox` / `radio` / `switch` / `combobox` / `slider` /
 * `heading` role without the state it exists for (`aria-checked`, `aria-expanded`,
 * `aria-valuenow`, `aria-level`); a positive `tabindex`; nested interactive elements; a focusable
 * element that is, or sits inside, `aria-hidden="true"`; and an `on*` attribute or a
 * `javascript:` URL in the markup. Elements hidden from assistive technology are not checked for
 * names.
 * @param {Element|null|undefined} [root]  Defaults to `document.body`.
 * @returns {string[]}
 */
export function a11yIssues(root) {
  const scope = /** @type {Element} */ (root === undefined || root === null ? document.body : root);
  need(scope, 'a11yIssues');
  const doc = scope.ownerDocument;
  /** @type {string[]} */
  const issues = [];
  /** @type {Map<string, number>} */
  const ids = new Map();
  /** @type {Map<Element, boolean>} */
  const hidden = new Map();
  const all = [scope, ...Array.from(scope.querySelectorAll('*'))];

  for (const el of all) {
    const id = el.getAttribute('id');
    if (id !== null) ids.set(id, (ids.get(id) || 0) + 1);
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name)) issues.push(`${describe(el)} has an inline handler ${attr.name}`);
      if (/^\s*javascript:/i.test(attr.value) && ['href', 'src', 'action'].includes(attr.name)) {
        issues.push(`${describe(el)} has a javascript: URL in ${attr.name}`);
      }
    }
    for (const attr of ID_REFS) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      for (const ref of value.split(/\s+/).filter(Boolean)) {
        if (!doc.getElementById(ref))
          issues.push(`${describe(el)} ${attr} points at missing #${ref}`);
      }
    }
    if (el.localName === 'label') {
      const target = el.getAttribute('for');
      if (target && !doc.getElementById(target)) {
        issues.push(`${describe(el)} for points at missing #${target}`);
      }
    }
    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) > 0) {
      issues.push(`${describe(el)} has a positive tabindex (${tabindex})`);
    }
    if (el.getAttribute('aria-hidden') === 'true') {
      if (tabbable(el).length > 0) {
        issues.push(`${describe(el)} is aria-hidden but contains focusable elements`);
      }
      if (el.parentElement && tabbable(el.parentElement).includes(/** @type {any} */ (el))) {
        issues.push(`${describe(el)} is aria-hidden but focusable itself`);
      }
    }
    if (isInaccessible(el, hidden)) continue;

    const role = roleOf(el);
    const isPassword =
      el.localName === 'input' && String(el.getAttribute('type')).toLowerCase() === 'password';
    if (isPassword && !accessibleNameOf(el, false)) {
      issues.push(`${describe(el)} (password field) has no label`);
    }
    if (!role) continue;
    if (NAMED_ROLES.has(role) && !accessibleName(el)) {
      issues.push(`${describe(el)} (role ${role}) has no accessible name`);
    }
    if (
      el.hasAttribute('role') &&
      FOCUSABLE_ROLES.has(role) &&
      !el.matches(NATIVELY_FOCUSABLE) &&
      !el.hasAttribute('tabindex') &&
      el.getAttribute('aria-disabled') !== 'true'
    ) {
      issues.push(`${describe(el)} (role ${role}) cannot be reached by keyboard (no tabindex)`);
    }
    const state = Object.prototype.hasOwnProperty.call(REQUIRED_STATES, role)
      ? /** @type {Record<string, string>} */ (REQUIRED_STATES)[role]
      : null;
    if (state && el.hasAttribute('role') && !el.matches(NATIVE_STATE) && !el.hasAttribute(state)) {
      issues.push(`${describe(el)} (role ${role}) has no ${state}`);
    }
    if (role === 'button' || role === 'link') {
      const inner = el.querySelector(
        'a[href], button, input:not([type="hidden"]), select, textarea'
      );
      if (inner)
        issues.push(`${describe(el)} (role ${role}) contains interactive ${describe(inner)}`);
    }
  }
  for (const [id, count] of ids) {
    if (count > 1) issues.push(`id "${id}" is used ${count} times`);
    else if (id && doc.querySelectorAll(`[id="${id.replace(/["\\]/g, '\\$&')}"]`).length > 1) {
      issues.push(`id "${id}" is used more than once in the document`);
    }
  }
  return issues;
}

/**
 * Assert the accessibility floor of docs/CONTRIBUTING.md §5: `a11yIssues(root)` must be empty. The
 * failure lists every problem. Call it once per builder state worth checking (initial, open,
 * error).
 * @param {Element|null|undefined} [root]  Defaults to `document.body`.
 * @returns {void}
 */
export function expectNoA11yBasics(root) {
  expect(a11yIssues(root)).toEqual([]);
}

// ── leaks ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Record every DOM listener added from now on (on any element, the document, the window, a media
 * query list …), so a test can prove that `handle.destroy()` leaves none: `live()` lists the event
 * types still listening. A listener counts as gone once it is removed, has fired with `once: true`,
 * or its `signal` aborted. `restore()` stops recording (Vitest's `restoreMocks` does it after the
 * test anyway).
 *
 *     const tracker = trackListeners();
 *     const handle = buildX(ui, container);
 *     handle.destroy();
 *     expect(tracker.live()).toEqual([]);
 *
 * @returns {{ live: () => string[], restore: () => void }}
 */
export function trackListeners() {
  /** @type {Array<{ target: unknown, type: string, fn: unknown, capture: boolean }>} */
  const entries = [];
  /** @param {unknown} o @returns {boolean} */
  const captureOf = (o) => o === true || (isObject(o) && o.capture === true);
  /** @param {unknown} target @param {string} type @param {unknown} fn @param {boolean} capture */
  const find = (target, type, fn, capture) =>
    entries.findIndex(
      (e) => e.target === target && e.type === type && e.fn === fn && e.capture === capture
    );
  /** @type {any[]} window methods are own, bound copies in the jsdom environment of Vitest */
  const hosts = [EventTarget.prototype];
  if (Object.prototype.hasOwnProperty.call(globalThis, 'addEventListener')) hosts.push(globalThis);
  /** @type {Array<{ mockRestore: () => void }>} */
  const spies = [];
  /** `true` while the tracker adds a listener of its own, which is not one to report. */
  let internal = false;
  /** @param {any} target @param {string} type @param {() => void} fn */
  const watch = (target, type, fn) => {
    internal = true;
    try {
      target.addEventListener(type, fn, { once: true });
    } finally {
      internal = false;
    }
  };
  for (const host of hosts) {
    const add = host.addEventListener;
    const remove = host.removeEventListener;
    spies.push(
      vi.spyOn(host, 'addEventListener').mockImplementation(function (type, fn, options) {
        const target = this === undefined || this === null ? globalThis : this;
        const capture = captureOf(options);
        if (!internal && fn && find(target, type, fn, capture) === -1) {
          const entry = { target, type, fn, capture };
          entries.push(entry);
          const drop = () => {
            const at = entries.indexOf(entry);
            if (at !== -1) entries.splice(at, 1);
          };
          // registered after the listener itself, so it runs after it
          if (isObject(options) && options.once === true) {
            add.call(target, type, fn, options);
            add.call(target, type, drop, { capture, once: true });
            return undefined;
          }
          if (isObject(options) && options.signal) watch(options.signal, 'abort', drop);
        }
        return add.call(target, type, fn, options);
      }),
      vi.spyOn(host, 'removeEventListener').mockImplementation(function (type, fn, options) {
        const target = this === undefined || this === null ? globalThis : this;
        const at = find(target, type, fn, captureOf(options));
        if (at !== -1) entries.splice(at, 1);
        return remove.call(target, type, fn, options);
      })
    );
  }
  return {
    live: () => entries.map((e) => e.type),
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

// ── stylesheets ─────────────────────────────────────────────────────────────────────────────────

/** Colour written out in a declaration instead of taken from a token. */
const LITERAL_COLOUR_RE = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;
const PHYSICAL_PROPERTY_RE =
  /^(?:left|right|(?:margin|padding|border|inset|scroll-margin|scroll-padding)-(?:left|right)(?:-\w+)*|border-(?:top|bottom)-(?:left|right)-radius)$/;
const PHYSICAL_VALUE_RE = /^(?:text-align|float|clear)$/;
/** At-rules whose block holds rules again. */
const GROUP_RULE_RE = /^@(?:media|supports|container|layer|scope|starting-style)\b/;

/**
 * Split on the commas (or semicolons) that are not inside brackets or quotes.
 * @param {string} text @param {string} separator
 * @returns {string[]}
 */
function splitTopLevel(text, separator) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let quote = '';
  let part = '';
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '(' || c === '[') {
      depth += 1;
    } else if (c === ')' || c === ']') {
      depth -= 1;
    } else if (c === separator && depth === 0) {
      parts.push(part);
      part = '';
      continue;
    }
    part += c;
  }
  parts.push(part);
  return parts.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/**
 * The text inside the first pair of parentheses of `text` (`:where(a, b) c` → `a, b`).
 * @param {string} text
 * @returns {string}
 */
function leadingGroup(text) {
  const open = text.indexOf('(');
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') depth -= 1;
    if (depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/**
 * What a stylesheet partial of the UI layer gets wrong, as readable strings (empty when it follows
 * the rules of docs/CONTRIBUTING.md §5): a selector that does not start with a `.wf-` class (so it
 * could reach the host page) or uses an id, a nested rule, a custom property or `@keyframes` name
 * outside the `--wf-` / `wf-` namespace, a physical left / right property or value where a logical
 * one exists (right-to-left layouts), a colour written out instead of taken from a `--wf-*` token,
 * `!important`, and anything loaded from elsewhere (`@import`, `url()`, `@font-face`).
 * @param {string} css  The text of the partial.
 * @param {{ prefix?: string, tokens?: boolean }} [options]  `prefix`: the class prefix (`'wf'`).
 *   `tokens: true` for the partial that defines the tokens and the base rules (`styles/core.css`):
 *   literal colours are then allowed in `--wf-*` definitions (and only there), and `!important`
 *   where the base rules need it.
 * @returns {string[]}
 */
export function cssIssues(css, options = {}) {
  if (typeof css !== 'string') throw failure('cssIssues: the stylesheet text is required', 'css');
  const prefix = typeof options.prefix === 'string' && options.prefix ? options.prefix : 'wf';
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  /** @type {string[]} */
  const issues = [];
  if (/@import\b/i.test(code)) issues.push('@import loads another stylesheet');
  if (/@font-face\b/i.test(code)) issues.push('@font-face loads a font');
  if (/url\(/i.test(code)) issues.push('url() loads an external resource');

  /**
   * An alternative is scoped when it starts at a class of the UI layer: `.wf-card …`, or one
   * attribute of an ancestor followed by such a class (`[dir='rtl'] .wf-root`,
   * `[data-wf-theme='dark'] .wf-root`).
   * @param {string} alt
   */
  const scoped = (alt) =>
    alt.startsWith(`.${prefix}-`) ||
    (/^\[[^\]]+\] /.test(alt) && alt.split('] ')[1].startsWith(`.${prefix}-`));
  /** @param {string} selector @param {string} body */
  const checkRule = (selector, body) => {
    for (const part of splitTopLevel(selector, ',')) {
      // `:where(.wf-a, .wf-b) …` starts wherever one of its alternatives starts
      const group = part.startsWith(':where(') ? leadingGroup(part) : null;
      const alternatives = group === null ? [part] : splitTopLevel(group, ',');
      if (alternatives.length === 0 || !alternatives.every(scoped)) {
        issues.push(`selector "${part}" does not start with a .${prefix}- class`);
      }
      if (/(^|[\s>+~,(])#[\w-]/.test(part.replace(/\[[^\]]*\]/g, ''))) {
        issues.push(`selector "${part}" uses an id: use a .${prefix}- class`);
      }
    }
    for (const declaration of splitTopLevel(body, ';')) {
      const colon = declaration.indexOf(':');
      if (colon === -1) continue;
      const property = declaration.slice(0, colon).trim().toLowerCase();
      const value = declaration.slice(colon + 1).trim();
      const custom = property.startsWith('--');
      if (custom && !property.startsWith(`--${prefix}-`)) {
        issues.push(`custom property ${property} is outside the --${prefix}- namespace`);
      }
      if (PHYSICAL_PROPERTY_RE.test(property)) {
        issues.push(`${property} is a physical property: use its logical counterpart`);
      }
      if (PHYSICAL_VALUE_RE.test(property) && /^(?:left|right)\b/i.test(value)) {
        issues.push(
          `${property}: ${value} is physical: use start / end (inline-start / inline-end)`
        );
      }
      if (LITERAL_COLOUR_RE.test(value) && !(custom && options.tokens === true)) {
        issues.push(`${property}: ${value} writes a colour out: use a --${prefix}-color-* token`);
      }
      if (/!\s*important/i.test(value) && options.tokens !== true) {
        issues.push(`${property} is !important: a host could no longer override it`);
      }
    }
  };

  /** @param {string} block */
  const walk = (block) => {
    let at = 0;
    while (at < block.length) {
      const open = block.indexOf('{', at);
      if (open === -1) break;
      let depth = 1;
      let close = open + 1;
      while (close < block.length && depth > 0) {
        if (block[close] === '{') depth += 1;
        else if (block[close] === '}') depth -= 1;
        close += 1;
      }
      // what precedes the block, minus the declarations of the enclosing rule
      const prelude = block.slice(at, open).split(';').pop()?.replace(/\s+/g, ' ').trim() || '';
      const body = block.slice(open + 1, close - 1);
      const keyframes = /^@(?:-\w+-)?keyframes\s+(\S+)/.exec(prelude);
      if (keyframes) {
        if (!keyframes[1].startsWith(`${prefix}-`)) {
          issues.push(`@keyframes ${keyframes[1]} is outside the ${prefix}- namespace`);
        }
      } else if (GROUP_RULE_RE.test(prelude)) {
        walk(body);
      } else if (prelude.startsWith('@')) {
        issues.push(`${prelude.split(' ')[0]} is not expected in a UI stylesheet partial`);
      } else if (prelude) {
        checkRule(prelude, body.includes('{') ? body.slice(0, body.indexOf('{')) : body);
        if (body.includes('{')) issues.push(`"${prelude}" nests rules: keep selectors flat`);
      }
      at = close;
    }
  };
  walk(code);
  return issues;
}

/**
 * Assert that a stylesheet partial follows the rules of docs/CONTRIBUTING.md §5: `cssIssues(css,
 * options)` must be empty. The failure lists every problem.
 *
 *     expectScopedCss(readFileSync('src/ui/styles/results.css', 'utf8'));
 *
 * @param {string} css
 * @param {{ prefix?: string, tokens?: boolean }} [options]
 * @returns {void}
 */
export function expectScopedCss(css, options) {
  expect(cssIssues(css, options)).toEqual([]);
}
