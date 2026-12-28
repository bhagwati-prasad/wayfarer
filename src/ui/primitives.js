/**
 * Primitives of the optional Wayfarer UI layer (docs/api/10-ui.md §2; docs/CONTRIBUTING.md §5):
 * the overlays (`modal`, `sheet`, `confirm`, `toast`, `tooltip`, `popover`, `loadingOverlay`), the
 * small headless builders every other UI script composes (`countdown`, `tabs`, `stepper`,
 * `accordion`, `rangeSlider`, `pagination`, `infiniteScroll`) and the pure atoms that return
 * virtual nodes, so a view nests them and they are diffed (`skeleton`, `emptyState`, `errorState`,
 * `badge`, `airlineLogo`, `priceText`, `durationText`, `formField`, `select`, `checkbox`,
 * `radioGroup`, `phoneInput`, `otpInput`, `dateInput`). Every function takes the ui first and is
 * listed in `components` under its documented name; every string goes through `ui.t` with its
 * English default in `messages`. It must import nothing from `src/ui` but `./core.js`, call only
 * the public client API (`client.store` for the `ui.toasts` / `ui.dialogs` slice, `client.places`
 * for a logo URL, `client.i18n` for the locale), touch the DOM only inside functions (importing
 * it in Node is safe, and a
 * builder without a container creates no node), keep no state at module level (what a ui owns
 * lives on the ui, what a document shares lives on the document), never set `innerHTML`, write
 * inline handlers, use `eval` / `new Function` or log through `console`, never throw anything but
 * the classes of `src/errors/index.js`, and never write a presentational inline style: only
 * computed geometry (the fill of a slider, the position of a floating bubble) and the scroll lock
 * of an open dialog go through the CSSOM, so everything keeps working without the stylesheet and
 * under a strict Content-Security-Policy.
 */

import { createBuilder, h, isVNode, resolveContainer, safeUrl, tabbable } from './core.js';
import { ConfigError, isRetryable, isSdkError, toUserMessage, wrap } from '../errors/index.js';
import { countdown as startCountdown } from '../utils/datetime.js';
import { isPhone } from '../utils/validation.js';

/** @typedef {import('./core.js').UI} UI */
/** @typedef {import('./core.js').VNode} VNode */
/** @typedef {import('./core.js').VChild} VChild */
/** @typedef {import('./core.js').Handle} Handle */
/** @typedef {import('./core.js').BuilderContext} BuilderContext */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */

// ── messages ────────────────────────────────────────────────────────────────────────────────────

/**
 * Default English strings of this script (`components.primitives.<key>`); a host bundle with the
 * same keys overrides them. Generic words (`ui.close`, `ui.cancel`, `ui.confirm`, `ui.retry`,
 * `ui.loading`, `ui.loadMore`, `ui.dismiss`, `ui.step`, `common.perPax`, `validation.*`) come from
 * the client's built-in vocabulary and are not repeated here.
 * @type {Readonly<Record<string, string>>}
 */
export const messages = Object.freeze({
  'components.primitives.dialog': 'Dialog',
  'components.primitives.countdownLabel': 'Time remaining',
  'components.primitives.countdownWarning': 'Only {time} left',
  'components.primitives.countdownExpired': 'Time is up',
  'components.primitives.countdownLong': '{minutes} min {seconds} s',
  'components.primitives.countdownLongHours': '{hours} h {minutes} min {seconds} s',
  'components.primitives.stepperLabel': 'Progress',
  'components.primitives.stepCompleted': 'Completed',
  'components.primitives.stepUpcoming': 'Not started',
  'components.primitives.rangeLow': 'Minimum',
  'components.primitives.rangeHigh': 'Maximum',
  'components.primitives.rangeLowNamed': '{label}, minimum',
  'components.primitives.rangeHighNamed': '{label}, maximum',
  'components.primitives.paginationLabel': 'Pagination',
  'components.primitives.paginationPrevious': 'Previous page',
  'components.primitives.paginationNext': 'Next page',
  'components.primitives.paginationPage': 'Page {page}',
  'components.primitives.paginationStatus': 'Page {page} of {total}',
  'components.primitives.scrollEnd': 'No more results',
  'components.primitives.priceWas': 'Was {price}',
  'components.primitives.priceNow': 'Now {price}',
  'components.primitives.logoAlt': '{name} logo',
  'components.primitives.popoverLabel': 'More information',
  'components.primitives.phoneCountry': 'Country calling code',
  'components.primitives.otpLabel': 'Verification code',
  'components.primitives.otpDigit': 'Digit {index} of {total}',
  'components.primitives.dateFormat': 'Format: {format}',
  'components.primitives.dateMin': 'Enter a date on or after {min}',
  'components.primitives.dateMax': 'Enter a date on or before {max}',
});

// ── shared helpers ──────────────────────────────────────────────────────────────────────────────

const noop = () => {};
const hasOwn = Object.prototype.hasOwnProperty;
/** A private-use character standing in for a value while a message is split around it. */
const SLOT = '\uE000';
/** Per-document scroll-lock bookkeeping (count and the styles to restore), kept on the document. */
const SCROLL_LOCK = Symbol.for('wayfarer.ui.scrollLock');
/** The toast stack of a ui, kept on the ui. */
const TOASTER = Symbol.for('wayfarer.ui.toaster');
/** The loading overlays of a ui by container, kept on the ui. */
const OVERLAYS = Symbol.for('wayfarer.ui.loadingOverlays');
/** Per-document record of who opened each dialog (by its root element), kept on the document. */
const DIALOG_OPENERS = Symbol.for('wayfarer.ui.dialogOpeners');
/** Attribute an atom puts on the element a `formField` label belongs to. */
const CONTROL_ATTR = 'data-wf-control';
/** The longest delay a timer takes (a longer one would fire at once). */
const MAX_TIMEOUT = 2147483647;

const TOAST_TYPES = Object.freeze(['info', 'success', 'warning', 'error']);
/** How long a toast stays, by type (an error is read more slowly and matters more). */
const TOAST_DURATION = Object.freeze({ info: 5000, success: 5000, warning: 8000, error: 10000 });
const TOAST_LABEL = Object.freeze({
  info: 'ui.info',
  success: 'ui.success',
  warning: 'ui.warning',
  error: 'ui.error',
});
/** At most this many toasts are kept; the oldest gives way. */
const TOAST_MAX = 5;
const SKELETON_KINDS = Object.freeze(['card', 'row', 'form', 'seatmap']);
const BADGE_VARIANTS = Object.freeze([
  'neutral',
  'primary',
  'info',
  'success',
  'warning',
  'danger',
]);

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {v is Node} */
function isDomNode(v) {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (/** @type {any} */ (v).nodeType) === 'number' &&
    typeof (/** @type {any} */ (v).cloneNode) === 'function'
  );
}

/** The global document, or `null` outside a browser. @returns {Document|null} */
function globalDocument() {
  return typeof document !== 'undefined' && document ? document : null;
}

/** @template T @param {T[]|unknown} v @returns {T[]} */
function toList(v) {
  return Array.isArray(v) ? v : [];
}

/** @param {unknown} v @returns {boolean} `true` for something a view can show */
function present(v) {
  return v !== undefined && v !== null && v !== false && v !== '';
}

/**
 * A value safe to use as a BEM modifier (letters, digits, `-`, `_`), else the fallback.
 * @param {unknown} v @param {string} fallback
 * @returns {string}
 */
function token(v, fallback) {
  return typeof v === 'string' && /^[\w-]+$/.test(v) ? v : fallback;
}

/** @param {number} n @param {number} lo @param {number} hi @returns {number} */
function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Call an optional host callback.
 * @param {unknown} fn @param {...any} args
 * @returns {any}
 */
function invoke(fn, ...args) {
  return typeof fn === 'function' ? fn(...args) : undefined;
}

/**
 * Check the ui and register this script's default strings (a no-op after the first call).
 * @param {UI} ui @param {string} name
 * @throws {ConfigError} when `ui` is not a ui created by `createUI`
 */
function prime(ui, name) {
  if (
    !ui ||
    typeof ui.addMessages !== 'function' ||
    typeof ui.cls !== 'function' ||
    typeof ui.t !== 'function'
  ) {
    throw new ConfigError(`${name}: a ui created by createUI is required`, {
      details: { path: 'ui' },
    });
  }
  ui.addMessages(messages);
}

/**
 * Something a ui owns, kept on the ui itself under a symbol (never at module level).
 * @template T
 * @param {UI} ui @param {symbol} key @param {() => T} create
 * @returns {T}
 */
function owned(ui, key, create) {
  const host = /** @type {any} */ (ui);
  if (!host[key]) {
    Object.defineProperty(host, key, {
      value: create(),
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }
  return host[key];
}

/**
 * A list of the `ui` store slice (`toasts`, `dialogs`), or `null` when the store has no such
 * slice.
 * @param {UI} ui @param {'toasts'|'dialogs'} key
 * @returns {any[]|null}
 */
function readUiSlice(ui, key) {
  try {
    const slice = /** @type {any} */ (ui.client.store.getState()).ui;
    return slice && Array.isArray(slice[key]) ? slice[key] : null;
  } catch {
    return null;
  }
}

/**
 * Replace a list of the `ui` store slice. Never throws: a store without the slice keeps the
 * builder's own state as the only copy.
 * @param {UI} ui @param {'toasts'|'dialogs'} key @param {(list: any[]) => any[]} updater @param {string} action
 * @returns {boolean} whether the store took the change
 */
function writeUiSlice(ui, key, updater, action) {
  try {
    const store = /** @type {any} */ (ui.client.store);
    if (typeof store.hasSlice === 'function' && !store.hasSlice('ui')) return false;
    store.set(
      'ui',
      (/** @type {any} */ slice) => {
        const base = isObject(slice) ? slice : {};
        const list = toList(base[key]);
        const next = updater(list);
        return next === list && base === slice ? slice : { ...base, [key]: next };
      },
      { action }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * The text of a message split around one interpolated value, so the value can be rendered as an
 * element of its own while translators still decide where it stands.
 * @param {UI} ui @param {string} key @param {string} name
 * @returns {[string, string]}
 */
function around(ui, key, name) {
  const text = ui.t(key, { [name]: SLOT });
  const at = text.indexOf(SLOT);
  return at === -1 ? [`${text} `, ''] : [text.slice(0, at), text.slice(at + SLOT.length)];
}

/**
 * Add an id to (or take it out of) a space-separated id-list attribute such as
 * `aria-describedby`, leaving the ids of others alone.
 * @param {Element} el @param {string} name @param {string} id @param {boolean} on
 */
function idRef(el, name, id, on) {
  const ids = String(el.getAttribute(name) || '')
    .split(/\s+/)
    .filter((part) => part && part !== id);
  if (on) ids.push(id);
  if (ids.length) el.setAttribute(name, ids.join(' '));
  else el.removeAttribute(name);
}

/**
 * Join ids for an id-list attribute; `null` when none is left.
 * @param {...unknown} ids
 * @returns {string|null}
 */
function idList(...ids) {
  /** @type {string[]} */
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    for (const part of id.split(/\s+/)) if (part && !out.includes(part)) out.push(part);
  }
  return out.length ? out.join(' ') : null;
}

/**
 * Stop the page behind an open dialog from scrolling. Locks are counted per document (several
 * dialogs may be open); the first one hides the overflow of the root element and pads it by the
 * width of the scrollbar that disappears, the last release restores both. The count is mirrored
 * in `data-wf-scroll-lock` for host styles. This is behaviour, not presentation, and must work
 * without the stylesheet, so it is written through the CSSOM (allowed by a strict CSP).
 * @param {Document} doc
 * @returns {() => void} release (idempotent)
 */
function lockScroll(doc) {
  const root = /** @type {any} */ (doc.documentElement);
  if (!root || !root.style) return noop;
  const host = /** @type {any} */ (doc);
  if (!host[SCROLL_LOCK]) {
    Object.defineProperty(host, SCROLL_LOCK, {
      value: { count: 0, overflow: '', padding: '', hadStyle: false },
      configurable: true,
      enumerable: false,
    });
  }
  const lock = host[SCROLL_LOCK];
  const style = root.style;
  if (lock.count === 0) {
    lock.hadStyle = root.hasAttribute('style');
    lock.overflow = style.getPropertyValue('overflow');
    lock.padding = style.getPropertyValue('padding-inline-end');
    const view = doc.defaultView;
    const gap = view && root.clientWidth > 0 ? view.innerWidth - root.clientWidth : 0;
    style.setProperty('overflow', 'hidden');
    if (gap > 0) style.setProperty('padding-inline-end', `${gap}px`);
  }
  lock.count += 1;
  root.setAttribute('data-wf-scroll-lock', String(lock.count));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lock.count = Math.max(0, lock.count - 1);
    if (lock.count > 0) {
      root.setAttribute('data-wf-scroll-lock', String(lock.count));
      return;
    }
    root.removeAttribute('data-wf-scroll-lock');
    if (lock.overflow) style.setProperty('overflow', lock.overflow);
    else style.removeProperty('overflow');
    if (lock.padding) style.setProperty('padding-inline-end', lock.padding);
    else style.removeProperty('padding-inline-end');
    if (!lock.hadStyle && root.getAttribute('style') === '') root.removeAttribute('style');
  };
}

/**
 * Who opened the dialogs of a document, by dialog root. A dialog opened from inside another one
 * remembers that one's record, so the focus can still go somewhere sensible when the two are
 * closed in the other order than they were opened.
 * @param {Document} doc
 * @returns {WeakMap<Element, { opener: any, parent: any }>}
 */
function dialogOpeners(doc) {
  const host = /** @type {any} */ (doc);
  if (!host[DIALOG_OPENERS]) {
    Object.defineProperty(host, DIALOG_OPENERS, {
      value: new WeakMap(),
      configurable: true,
      enumerable: false,
    });
  }
  return host[DIALOG_OPENERS];
}

/**
 * Move the focus without scrolling the page.
 * @param {any} el
 */
function focusQuietly(el) {
  if (el && typeof el.focus === 'function') el.focus({ preventScroll: true });
}

/**
 * A button or, with `href`, a link for an action a host passes in as
 * `{ label, onClick?, href?, variant? }`.
 * @param {UI} ui @param {string} block @param {Record<string, any>} action
 * @returns {VNode}
 */
function actionNode(ui, block, action) {
  const variant = token(action.variant, 'primary');
  const cls = ui.cls(block, 'action', [variant]);
  const onClick = typeof action.onClick === 'function' ? action.onClick : undefined;
  // checked here as well as by the renderer: a host may render the virtual node itself
  const href = typeof action.href === 'string' && action.href ? safeUrl(action.href) : null;
  if (href) return h('a', { class: cls, href, onClick }, action.label);
  return h(
    'button',
    { type: 'button', class: cls, disabled: action.disabled === true, onClick },
    action.label
  );
}

/**
 * A heading level from an option.
 * @param {unknown} level @param {number} fallback
 * @returns {number}
 */
function headingLevel(level, fallback) {
  const n = Number(level);
  return Number.isInteger(n) && n >= 1 && n <= 6 ? n : fallback;
}

// ── modal, sheet, confirm ───────────────────────────────────────────────────────────────────────

/**
 * One button of a dialog footer.
 * @typedef {Object} DialogAction
 * @property {VChild} label
 * @property {() => unknown} [onClick]  May be async (the dialog is busy meanwhile); returning
 *   (or resolving) `false` keeps the dialog open.
 * @property {'primary'|'secondary'|'danger'} [variant='secondary']
 * @property {boolean} [close=true]  `false` leaves the dialog open after `onClick`.
 * @property {boolean} [disabled]
 * @property {boolean} [autofocus]  Takes the focus when the dialog opens.
 */

/**
 * Options of `modal` and `sheet`.
 * @typedef {Object} DialogOptions
 * @property {VChild} [title]  Heading of the dialog; the dialog is labelled by it.
 * @property {string} [label]  Accessible name when there is no title.
 * @property {VChild|((api: { close: (reason?: string) => void }) => VChild)} [content]  Text, a
 *   virtual node, a DOM node (a nested builder's `el`) or a function returning one of those.
 * @property {DialogAction[]} [actions]  Footer buttons.
 * @property {string} [size]  Modal: `'sm'|'md'|'lg'|'full'` (default `'md'`); sheet:
 *   `'auto'|'half'|'full'` (default `'auto'`).
 * @property {boolean} [closeOnBackdrop=true]  Close when the backdrop is clicked.
 * @property {boolean} [closeOnEscape=true]
 * @property {boolean} [showClose=true]  Render the close button in the header.
 * @property {boolean} [lockScroll=true]  Stop the page behind from scrolling while open.
 * @property {HTMLElement|string|false} [initialFocus]  Element (or selector inside the dialog)
 *   focused on open. Default: the action marked `autofocus`, else the first field of the content,
 *   else the first button.
 * @property {boolean} [open=false]  Open at creation.
 * @property {(reason: string) => void} [onClose]  Called once per close with `'escape'`,
 *   `'backdrop'`, `'close'` (the header button), `'action'` or `'api'`.
 * @property {() => void} [onOpen]
 * @property {Element|string|null} [container]  Where the dialog is rendered. Default: the ui's
 *   portal. `null` makes it headless (no DOM: drive it through `getState()` and `actions`).
 */

/**
 * The builder behind `modal`, `sheet` and `confirm`.
 * @param {UI} ui @param {'modal'|'sheet'} name @param {Record<string, any>|null|undefined} options
 * @returns {Handle & Record<string, any>}
 */
function buildDialog(ui, name, options) {
  const given = isObject(options) ? options : {};
  // `container: null` asks for a headless dialog; leaving it out means the portal
  const container =
    given.container !== undefined ? given.container : globalDocument() ? ui.portal() : null;
  return createBuilder(ui, name, container, given, (ctx) => {
    const uid = ctx.id('');
    /** @type {() => void} */
    let releaseTrap = noop;
    /** @type {() => void} */
    let unlock = noop;
    let active = false;
    let pressed = false;
    /** @type {HTMLElement|null} */
    let activeRoot = null;
    /** @type {{ opener: any, parent: any }|null} */
    let record = null;
    /** @type {() => void} */
    let forget = noop;

    const register = () => {
      const { title, size, variant } = ctx.options;
      const entry = {
        id: uid,
        kind: token(variant, name),
        title: typeof title === 'string' ? title : null,
        size: token(size, name === 'sheet' ? 'auto' : 'md'),
      };
      writeUiSlice(
        ui,
        'dialogs',
        (list) => [...list.filter((d) => !d || d.id !== uid), entry],
        'ui/dialogOpen'
      );
    };
    const unregister = () => {
      writeUiSlice(
        ui,
        'dialogs',
        (list) => (list.some((d) => d && d.id === uid) ? list.filter((d) => d.id !== uid) : list),
        'ui/dialogClose'
      );
    };

    /**
     * @param {HTMLElement} dialog
     * @returns {any} what the focus trap focuses first
     */
    const firstFocus = (dialog) => {
      const wanted = ctx.options.initialFocus;
      if (wanted === false) return false;
      if (typeof wanted === 'string' || isDomNode(wanted)) return wanted;
      const marked = dialog.querySelector('[data-wf-autofocus]');
      if (marked) return marked;
      for (const part of ['body', 'footer']) {
        const section = dialog.querySelector(`.${ctx.cls(part)}`);
        const first = section ? tabbable(section)[0] : null;
        if (first) return first;
      }
      return null;
    };

    /** @param {any} event */
    const onEscape = (event) => {
      if (ctx.options.closeOnEscape === false) return;
      event.preventDefault();
      actions.close('escape');
    };

    /**
     * The side effects of being open: the dialog opened last sits on top, the page behind stops
     * scrolling and the focus is trapped (the trap gives it back to the opener on release).
     * @param {HTMLElement} root
     */
    const activate = (root) => {
      if (active) return;
      active = true;
      const doc = root.ownerDocument;
      // who gets the focus back; opened from inside another dialog, that one's opener is next in
      // line should the first be gone by then
      const opener = /** @type {any} */ (doc.activeElement);
      const openers = dialogOpeners(doc);
      let outer = null;
      for (let node = opener; node && !outer; node = node.parentElement) {
        if (node !== root) outer = openers.get(node) || null;
      }
      record = { opener, parent: outer };
      openers.set(root, record);
      activeRoot = root;
      const parent = root.parentNode;
      if (parent && parent.lastChild !== root) parent.appendChild(root);
      unlock = ctx.options.lockScroll === false ? noop : lockScroll(doc);
      const dialog = /** @type {HTMLElement} */ (
        root.querySelector('[role="dialog"], [role="alertdialog"]') || root
      );
      releaseTrap = ctx.focusTrap(dialog, { initialFocus: firstFocus(dialog), onEscape });
      // registered after the trap, so on destroy it runs before the trap lets go by itself and
      // still sees where the focus was
      forget = ctx.onDestroy(deactivate);
    };
    const deactivate = () => {
      if (!active) return;
      active = false;
      const release = releaseTrap;
      const free = unlock;
      const drop = forget;
      const root = activeRoot;
      const own = record;
      releaseTrap = noop;
      unlock = noop;
      forget = noop;
      activeRoot = null;
      record = null;
      const doc = root ? root.ownerDocument : null;
      const before = /** @type {any} */ (doc ? doc.activeElement : null);
      release();
      free();
      drop();
      if (!doc || !root) return;
      // a dialog opened from this one keeps the record itself; nobody else looks it up any more
      dialogOpeners(doc).delete(root);
      const now = /** @type {any} */ (doc.activeElement);
      if (
        before &&
        before !== now &&
        before !== doc.body &&
        before.isConnected &&
        !root.contains(before)
      ) {
        // closed underneath another layer (a dialog opened later, a popover) that holds the
        // focus: the focus stays where the user is
        focusQuietly(before);
      } else if (!now || now === doc.body || root.contains(now)) {
        // the trap could not give the focus back (the opener went away with a dialog that was
        // closed first): it goes to whoever opened that one
        for (let from = own ? own.parent : null; from; from = from.parent) {
          const target = from.opener;
          if (target && target !== doc.body && target.isConnected) {
            focusQuietly(target);
            break;
          }
        }
      }
    };

    const actions = {
      /** Show the dialog (synchronously: the focus is inside it when this returns). */
      open() {
        if (ctx.get().open) return;
        ctx.set({ open: true });
        register();
        ctx.flush();
        ctx.emit('open', {});
        invoke(ctx.options.onOpen);
      },
      /** @param {unknown} [reason] */
      close(reason) {
        if (!ctx.get().open) return;
        const why = typeof reason === 'string' && reason ? reason : 'api';
        deactivate();
        ctx.set({ open: false });
        unregister();
        ctx.flush();
        ctx.emit('close', { reason: why });
        invoke(ctx.options.onClose, why);
      },
      toggle() {
        if (ctx.get().open) actions.close('api');
        else actions.open();
      },
      dismiss() {
        actions.close('close');
      },
      /** @param {any} event */
      press(event) {
        pressed = !!event && event.target === event.currentTarget;
      },
      /** @param {any} event */
      backdrop(event) {
        const direct = !!event && event.target === event.currentTarget && pressed;
        pressed = false;
        if (direct && ctx.options.closeOnBackdrop !== false) actions.close('backdrop');
      },
      /**
       * Run the footer action at `index`.
       * @param {number} index
       * @returns {Promise<void>|void}
       */
      run(index) {
        const item = toList(ctx.options.actions)[index];
        if (!isObject(item) || item.disabled === true || ctx.get().busy) return undefined;
        const done = (/** @type {unknown} */ out) => {
          if (out !== false && item.close !== false) actions.close('action');
        };
        const out = invoke(item.onClick);
        if (out && typeof out.then === 'function') return ctx.busy(out).then(done);
        done(out);
        return undefined;
      },
    };

    ctx.set({ open: ctx.options.open === true });
    if (ctx.get().open) register();
    ctx.onDestroy(() => {
      deactivate();
      unregister();
    });

    return {
      actions,
      afterRender: (root, state) => {
        if (state.open) activate(root);
        else deactivate();
      },
      view: (state, act, { h: el, t, cls, id, icon, error, options: o }) => {
        if (!state.open) return null;
        const hasTitle = present(o.title);
        const alert = o.role === 'alertdialog';
        const size = token(o.size, name === 'sheet' ? 'auto' : 'md');
        const variant = token(o.variant, '');
        const body = typeof o.content === 'function' ? o.content({ close: act.close }) : o.content;
        const buttons = toList(o.actions).filter(isObject);
        return el(
          'div',
          { class: cls('backdrop'), onMouseDown: act.press, onClick: act.backdrop },
          el(
            'div',
            {
              class: cls('dialog', [`size-${size}`, variant]),
              role: alert ? 'alertdialog' : 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': hasTitle ? id('title') : null,
              'aria-label': hasTitle ? null : o.label || t('components.primitives.dialog'),
              'aria-describedby': alert ? id('body') : null,
            },
            name === 'sheet' ? el('div', { class: cls('handle'), 'aria-hidden': 'true' }) : null,
            el(
              'div',
              { class: cls('header') },
              hasTitle ? el('h2', { id: id('title'), class: cls('title') }, o.title) : null,
              o.showClose === false
                ? null
                : el(
                    'button',
                    {
                      type: 'button',
                      class: cls('close'),
                      'aria-label': t('ui.a11y.closeDialog'),
                      onClick: act.dismiss,
                    },
                    icon('close')
                  )
            ),
            // a failed action is reported inside the dialog, not behind its backdrop
            error(),
            el('div', { id: id('body'), class: cls('body') }, body),
            buttons.length
              ? el(
                  'div',
                  { class: cls('footer') },
                  buttons.map((item, index) =>
                    el(
                      'button',
                      {
                        key: `action-${index}`,
                        type: 'button',
                        class: cls('action', [token(item.variant, 'secondary')]),
                        disabled: item.disabled === true || state.busy,
                        'data-wf-autofocus': item.autofocus === true ? '' : null,
                        onClick: () => act.run(index),
                      },
                      item.label
                    )
                  )
                )
              : null
          )
        );
      },
    };
  });
}

/**
 * Accessible modal dialog (docs/api/10-ui.md §2). The handle is created closed; `open()` renders
 * the dialog in the ui's portal with `role="dialog"`, `aria-modal` and the title as its name,
 * traps the focus, stops the page behind from scrolling and lists the dialog in state
 * `ui.dialogs`; `close()` (also Escape, the close button, a backdrop click unless
 * `closeOnBackdrop: false`, a footer action) undoes all of it and gives the focus back to the
 * element that had it. Several dialogs stack: the one opened last is on top and is the one Escape
 * closes; closed in another order, the focus stays with the user in the dialog on top and, once
 * that closes, goes to whoever opened the one its own opener was in. `update(options)` changes
 * title, content or actions in place; state is `{ open }`.
 * Effects: dom (portal) · state `ui.dialogs` · focus · scroll lock (all undone by `close()` and
 * `destroy()`).
 * @param {UI} ui
 * @param {DialogOptions} [options]
 * @returns {Handle & { open: () => void, close: (reason?: string) => void, toggle: () => void }}
 * @throws {ConfigError} on a bad or destroyed ui · {ValidationError} when `options.container`
 *   is a selector that matches nothing
 */
export function modal(ui, options = {}) {
  prime(ui, 'modal');
  return /** @type {any} */ (buildDialog(ui, 'modal', options));
}

/**
 * Bottom sheet: the same accessible dialog as `modal` (focus trap, Escape, backdrop, scroll lock,
 * state `ui.dialogs`) laid out for small screens, attached to the bottom edge. Effects: as `modal`.
 * @param {UI} ui
 * @param {DialogOptions} [options]
 * @returns {Handle & { open: () => void, close: (reason?: string) => void, toggle: () => void }}
 * @throws {ConfigError|ValidationError} as `modal`
 */
export function sheet(ui, options = {}) {
  prime(ui, 'sheet');
  return /** @type {any} */ (buildDialog(ui, 'sheet', options));
}

/**
 * Ask a yes / no question in an alert dialog and resolve with the answer: `true` for the confirm
 * button, `false` for cancel, Escape, a destroyed ui, or when the question cannot be asked at all
 * (no document, a bad ui). It never rejects. With `danger` the confirm button is styled as
 * destructive and Cancel takes the initial focus. Effects: as `modal`, removed once answered.
 * @param {UI} ui
 * @param {{ title?: VChild, message?: VChild, confirmLabel?: string, cancelLabel?: string, danger?: boolean, closeOnBackdrop?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export function confirm(ui, options = {}) {
  return new Promise((resolve) => {
    const o = isObject(options) ? options : {};
    let answer = false;
    let settled = false;
    /** @type {any} */
    let handle = null;
    const settle = () => {
      if (settled) return;
      settled = true;
      resolve(answer);
      if (handle && !handle.destroyed) handle.destroy();
    };
    try {
      prime(ui, 'confirm');
      if (!globalDocument()) {
        settle();
        return;
      }
      const danger = o.danger === true;
      handle = buildDialog(ui, 'modal', {
        variant: 'confirm',
        role: 'alertdialog',
        size: 'sm',
        showClose: false,
        closeOnBackdrop: o.closeOnBackdrop === true,
        title: o.title,
        content:
          typeof o.message === 'string'
            ? h('p', { class: ui.cls('modal', 'message') }, o.message)
            : o.message,
        actions: [
          {
            label: o.cancelLabel || ui.t('ui.cancel'),
            variant: 'secondary',
            autofocus: danger,
          },
          {
            label: o.confirmLabel || ui.t('ui.confirm'),
            variant: danger ? 'danger' : 'primary',
            autofocus: !danger,
            onClick: () => {
              answer = true;
            },
          },
        ],
        onClose: settle,
      });
      handle.on('destroy', settle);
      handle.open();
      if (!handle.getState().open) settle();
    } catch {
      settle();
    }
  });
}

// ── toast ───────────────────────────────────────────────────────────────────────────────────────

/**
 * The toast stack of a ui: one builder in the portal (headless without a document) that mirrors
 * state `ui.toasts`, owns the auto-dismiss timers and renders the two live regions. Created on the
 * first `toast()`; a ui whose handles were all destroyed gets a new one on the next call.
 * @param {UI} ui
 * @returns {Handle & Record<string, any>}
 */
function toaster(ui) {
  const slot = owned(ui, TOASTER, () => ({ handle: /** @type {any} */ (null) }));
  if (slot.handle && !slot.handle.destroyed) return slot.handle;
  const container = globalDocument() ? ui.portal() : null;
  slot.handle = createBuilder(ui, 'toast', container, {}, (ctx) => {
    /** @type {Map<string, { remaining: number, startedAt: number, timer: any }>} */
    const clocks = new Map();
    /** @type {Map<string, () => unknown>} */
    const callbacks = new Map();
    let seq = 0;
    let hovered = false;
    let focused = false;
    const page = globalDocument();
    /** Nobody sees a toast in a hidden tab: its time does not run there. */
    const away = () => !!page && page.visibilityState === 'hidden';
    const held = () => hovered || focused || away() || ctx.get().paused === true;
    const current = () => readUiSlice(ui, 'toasts') || toList(ctx.get().toasts);

    /** @param {string} id */
    const start = (id) => {
      const clock = clocks.get(id);
      if (!clock || clock.timer !== null || held()) return;
      if (!(clock.remaining > 0) || !Number.isFinite(clock.remaining)) return;
      clock.startedAt = Date.now();
      clock.timer = ctx.timers.setTimeout(
        () => {
          clock.timer = null;
          actions.dismiss(id, 'timeout');
        },
        Math.min(clock.remaining, MAX_TIMEOUT)
      );
    };
    /** @param {string} id */
    const stop = (id) => {
      const clock = clocks.get(id);
      if (!clock || clock.timer === null) return;
      ctx.timers.clearTimeout(clock.timer);
      clock.timer = null;
      clock.remaining = Math.max(1, clock.remaining - (Date.now() - clock.startedAt));
    };
    const settle = () => {
      for (const id of clocks.keys()) {
        if (held()) stop(id);
        else start(id);
      }
    };

    /**
     * Bring timers and the builder's state in step with a list (its own, or one the store got
     * from elsewhere: a restored snapshot, a host writing `ui.toasts` itself).
     * @param {any[]} list
     */
    const sync = (list) => {
      const items = list.filter((item) => isObject(item) && typeof item.id === 'string');
      const ids = new Set(items.map((item) => item.id));
      // the last toast took the pointer and the focus with it; no mouseleave or focusout says so
      if (items.length === 0) {
        hovered = false;
        focused = false;
      }
      for (const id of Array.from(clocks.keys())) {
        if (ids.has(id)) continue;
        stop(id);
        clocks.delete(id);
        callbacks.delete(id);
      }
      for (const item of items) {
        if (clocks.has(item.id)) continue;
        clocks.set(item.id, { remaining: Number(item.durationMs) || 0, startedAt: 0, timer: null });
        start(item.id);
      }
      ctx.set({ toasts: list });
    };
    /** @param {any[]} next @param {string} action */
    const commit = (next, action) => {
      writeUiSlice(ui, 'toasts', () => next, action);
      sync(next);
    };

    const actions = {
      /**
       * @param {unknown} message @param {Record<string, any>} [options]
       * @returns {string} the id of the new toast
       */
      push(message, options) {
        const o = isObject(options) ? options : {};
        seq += 1;
        const id = `${ctx.id('')}-${seq}`;
        const type = TOAST_TYPES.includes(o.type) ? o.type : 'info';
        const wanted = Number(o.durationMs);
        const durationMs =
          o.durationMs === undefined || o.durationMs === null
            ? /** @type {Record<string, number>} */ (TOAST_DURATION)[type]
            : Number.isFinite(wanted) && wanted > 0
              ? wanted
              : 0;
        const action = isObject(o.action) && present(o.action.label) ? o.action : null;
        if (action && typeof action.onClick === 'function') callbacks.set(id, action.onClick);
        const entry = {
          id,
          message: message === null || message === undefined ? '' : String(message),
          type,
          durationMs,
          action: action ? { label: String(action.label) } : null,
        };
        commit([...current(), entry].slice(-TOAST_MAX), 'ui/toast');
        return id;
      },
      /** @param {string} id @param {string} [reason] */
      dismiss(id, reason) {
        const list = current();
        if (!list.some((item) => item && item.id === id)) return;
        commit(
          list.filter((item) => item && item.id !== id),
          'ui/toastDismiss'
        );
        ctx.emit('dismiss', { id, reason: typeof reason === 'string' ? reason : 'api' });
      },
      /** Run the action of a toast, then dismiss it (unless the action returns `false`). */
      activate(/** @type {string} */ id) {
        const out = invoke(callbacks.get(id));
        if (out !== false) actions.dismiss(id, 'action');
      },
      clear() {
        if (current().length) commit([], 'ui/toastClear');
      },
      pause() {
        ctx.set({ paused: true });
        settle();
      },
      resume() {
        ctx.set({ paused: false });
        settle();
      },
      enter() {
        hovered = true;
        settle();
      },
      leave() {
        hovered = false;
        settle();
      },
      focusIn() {
        focused = true;
        settle();
      },
      /** @param {any} event */
      focusOut(event) {
        const next = event && event.relatedTarget;
        const region = event && event.currentTarget;
        if (next && region && typeof region.contains === 'function' && region.contains(next)) {
          return;
        }
        focused = false;
        settle();
      },
      /** @param {any} event */
      key(event) {
        if (!event || (event.key !== 'Escape' && event.key !== 'Esc')) return;
        const item =
          event.target && event.target.closest ? event.target.closest('[data-toast]') : null;
        if (!item) return;
        event.stopPropagation();
        actions.dismiss(item.getAttribute('data-toast'), 'escape');
      },
    };

    ctx.set({ toasts: current(), paused: false });
    ctx.onDom(page, 'visibilitychange', settle);
    ctx.watch(
      (s) => (s.ui ? s.ui.toasts : undefined),
      (list) => {
        if (Array.isArray(list)) sync(list);
      }
    );
    ctx.onDestroy(() => {
      // nothing would time these out any more
      if (clocks.size) writeUiSlice(ui, 'toasts', () => [], 'ui/toastClear');
      clocks.clear();
      callbacks.clear();
      if (slot.handle === ctx.handle) slot.handle = null;
    });

    return {
      actions,
      afterRender: (root) => {
        // a toast dismissed from its own button takes the focus with it, and no focusout follows
        if (focused && !root.contains(root.ownerDocument.activeElement)) {
          focused = false;
          settle();
        }
      },
      view: (state, act, { h: el, t, cls, icon, template }) => {
        const list = toList(state.toasts).filter(isObject);
        /** @param {any} item */
        const row = (item) => {
          const type = TOAST_TYPES.includes(item.type) ? item.type : 'info';
          const dismiss = () => act.dismiss(item.id, 'user');
          const activate = () => act.activate(item.id);
          // hosts replace what a toast looks like with the `toast` partial
          return el(
            'div',
            { key: item.id, class: cls('item', [type]), dataset: { toast: item.id } },
            template('toast', { ...item, type, dismiss, activate }, () => [
              icon(type, { class: cls('icon') }),
              el(
                'span',
                { class: ui.cls('visually-hidden') },
                `${t(/** @type {Record<string, string>} */ (TOAST_LABEL)[type])}: `
              ),
              el('span', { class: cls('message') }, String(item.message)),
              isObject(item.action)
                ? el(
                    'button',
                    { type: 'button', class: cls('action'), onClick: activate },
                    String(item.action.label)
                  )
                : null,
              el(
                'button',
                {
                  type: 'button',
                  class: cls('dismiss'),
                  'aria-label': t('ui.dismiss'),
                  onClick: dismiss,
                },
                icon('close')
              ),
            ])
          );
        };
        return el(
          'div',
          {
            class: cls('region'),
            onMouseEnter: act.enter,
            onMouseLeave: act.leave,
            onFocusin: act.focusIn,
            onFocusout: act.focusOut,
            onKeyDown: act.key,
          },
          el(
            'div',
            {
              class: cls('stack', ['assertive']),
              role: 'alert',
              'aria-live': 'assertive',
              'aria-atomic': 'false',
            },
            list.filter((item) => item.type === 'error').map(row)
          ),
          el(
            'div',
            {
              class: cls('stack', ['polite']),
              role: 'status',
              'aria-live': 'polite',
              'aria-atomic': 'false',
            },
            list.filter((item) => item.type !== 'error').map(row)
          )
        );
      },
    };
  });
  return slot.handle;
}

/**
 * Show a short notification. Toasts stack in state `ui.toasts` (`{ id, message, type, durationMs,
 * action: { label } | null }`, at most five, the oldest gives way) and are rendered in the ui's
 * portal inside a live region: assertive (`role="alert"`) for `'error'`, polite (`role="status"`)
 * for the other types. A toast leaves by itself after `durationMs` (default 5 s; 8 s for a
 * warning, 10 s for an error; `0` keeps it until dismissed); the timers pause while the pointer or
 * the keyboard focus is on the stack and while the page is hidden (a background tab). `action` adds a button that runs `onClick` and dismisses the
 * toast (unless it returns `false`). Hosts restyle a toast with the `toast` partial (`{ id,
 * message, type, action, dismiss(), activate() }`). Without a document the stack is headless:
 * state and timers work, nothing is rendered. The returned function carries the toast's `id` and
 * the `stack`: the handle of the builder behind all toasts of the ui (state `{ toasts, paused }`,
 * actions `dismiss(id)`, `activate(id)`, `clear()`, `pause()`, `resume()`), which is what a host
 * drawing the toasts itself drives. Effects: dom (portal) · state `ui.toasts` · timer (cleared on
 * dismissal and with the ui).
 * @param {UI} ui
 * @param {string} message
 * @param {{ type?: 'info'|'success'|'warning'|'error', durationMs?: number, action?: { label: string, onClick?: () => unknown } }} [options]
 * @returns {(() => void) & { id: string, stack: Handle }} dismiss (idempotent)
 * @throws {ConfigError} on a bad or destroyed ui
 */
export function toast(ui, message, options = {}) {
  prime(ui, 'toast');
  const stack = toaster(ui);
  const id = stack.actions.push(message, options);
  const dismiss = () => {
    if (!stack.destroyed && typeof id === 'string') stack.actions.dismiss(id, 'api');
  };
  return Object.assign(dismiss, { id: typeof id === 'string' ? id : '', stack });
}

// ── countdown ───────────────────────────────────────────────────────────────────────────────────

/**
 * Hours, minutes and seconds left, rounded up to the second (a ten-second countdown starts at
 * `00:10` and shows `00:00` only when it is over).
 * @param {number} ms
 * @returns {{ hours: number, minutes: number, seconds: number }}
 */
function clockParts(ms) {
  const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  return {
    hours: Math.floor(total / 3600),
    minutes: Math.floor((total % 3600) / 60),
    seconds: total % 60,
  };
}

/**
 * @param {UI} ui @param {number} ms @param {unknown} format
 * @returns {string}
 */
function clockText(ui, ms, format) {
  const parts = clockParts(ms);
  if (typeof format === 'function') return String(format(ms, parts));
  if (format === 'long') {
    return parts.hours > 0
      ? ui.t('components.primitives.countdownLongHours', parts)
      : ui.t('components.primitives.countdownLong', parts);
  }
  const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
  const tail = `${two(parts.minutes)}:${two(parts.seconds)}`;
  return parts.hours > 0 ? `${parts.hours}:${tail}` : tail;
}

/**
 * Countdown to a deadline (docs/api/10-ui.md §2; used by expiry banners). It ticks once a second
 * on the injectable clock (`options.now`, default `Date.now`), shows the time left in a
 * `role="timer"` element, switches to the warning state (and announces it once) when no more than
 * `warnAtMs` is left, and at the deadline shows the expired state, announces it and calls
 * `onExpire` exactly once; the interval stops by itself then, and on `destroy()`. State:
 * `{ remainingMs, expired, warning }`; events: `tick`, `warn`, `expire`. `update({ until })`
 * starts over with a new deadline. A deadline that has already passed at creation expires in the
 * next microtask, so the caller holds the handle when `onExpire` runs (and not at all when the
 * countdown got another deadline or was stopped before that). Effects: dom · timer.
 * @param {UI} ui
 * @param {Element|string|null} container  `null` for headless use.
 * @param {{ until?: string|number|Date|null, onExpire?: () => void, onWarn?: (remainingMs: number) => void, format?: 'clock'|'long'|((remainingMs: number, parts: { hours: number, minutes: number, seconds: number }) => string), warnAtMs?: number, label?: string, expiredText?: string, intervalMs?: number, now?: () => number }} [options]
 *   `until`: ISO timestamp, `Date` or epoch ms (`null`: nothing to count, nothing rendered).
 *   `format`: `'clock'` (`04:59`, `1:04:59`; default), `'long'` (`4 min 59 s`) or a function.
 * @returns {Handle & { restart: (until?: string|number|Date) => void, stop: () => void }}
 *   `getValue()` is the time left in ms.
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function countdown(ui, container, options = {}) {
  prime(ui, 'countdown');
  return /** @type {any} */ (
    createBuilder(ui, 'countdown', container, options, (ctx) => {
      /** @type {() => void} */
      let halt = noop;
      let warned = false;
      let fired = false;
      let starting = false;
      /** Counts the deadlines: what was put off for one is dropped once another took its place. */
      let run = 0;

      /**
       * Run host-facing work now, or (while the countdown is being started) in the next
       * microtask, unless the countdown was started over or stopped by then: a deadline that is
       * no longer the one counted to neither warns nor expires.
       * @param {() => void} fn @param {string} source
       */
      const report = (fn, source) => {
        if (!starting) {
          fn();
          return;
        }
        const mine = run;
        const later = ctx.action(() => {
          if (mine === run) fn();
        }, source);
        Promise.resolve().then(later);
      };

      /** @param {number} remaining */
      const tick = (remaining) => {
        const expired = remaining <= 0;
        const warnAt = Number(ctx.options.warnAtMs);
        const warning = !expired && warnAt > 0 && remaining <= warnAt;
        ctx.set({ remainingMs: remaining, expired, warning, idle: false });
        ctx.emit('tick', { remainingMs: remaining });
        if (warning && !warned) {
          warned = true;
          report(() => {
            const time = clockText(ui, remaining, ctx.options.format);
            ctx.announce(ctx.t('components.primitives.countdownWarning', { time }));
            ctx.emit('warn', { remainingMs: remaining });
            invoke(ctx.options.onWarn, remaining);
          }, 'onWarn');
        }
        if (expired && !fired) {
          fired = true;
          report(() => {
            ctx.announce(
              ctx.options.expiredText || ctx.t('components.primitives.countdownExpired'),
              'assertive'
            );
            ctx.emit('expire', {});
            invoke(ctx.options.onExpire);
          }, 'onExpire');
        }
      };

      const start = () => {
        halt();
        halt = noop;
        run += 1;
        warned = false;
        fired = false;
        const until = ctx.options.until;
        if (until === null || until === undefined || until === '') {
          ctx.set({ remainingMs: 0, expired: false, warning: false, idle: true });
          return;
        }
        const now = ctx.options.now;
        const interval = Number(ctx.options.intervalMs);
        starting = true;
        try {
          halt = startCountdown(
            /** @type {any} */ (until instanceof Date ? until.getTime() : until),
            tick,
            {
              timers: ctx.timers,
              now: typeof now === 'function' ? now : () => Date.now(),
              intervalMs: interval > 0 ? interval : 1000,
            }
          );
        } catch (error) {
          ctx.set({ remainingMs: 0, expired: false, warning: false, idle: true });
          ctx.setError(error);
        } finally {
          starting = false;
        }
      };

      const actions = {
        /** @param {string|number|Date} [until] */
        restart(until) {
          if (until !== undefined) ctx.handle.update({ until });
          else start();
        },
        stop() {
          halt();
          halt = noop;
          run += 1;
        },
      };

      ctx.onDestroy(() => halt());
      start();

      return {
        actions,
        getValue: () => ctx.get().remainingMs,
        onUpdate: (next, prev) => {
          const same =
            next.until === prev.until ||
            (next.until instanceof Date &&
              prev.until instanceof Date &&
              next.until.getTime() === prev.until.getTime());
          if (!same || next.now !== prev.now || next.intervalMs !== prev.intervalMs) {
            ctx.setError(null);
            start();
          }
        },
        view: (state, act, { h: el, t, cls, options: o }) => {
          if (state.idle) return null;
          const parts = clockParts(state.remainingMs);
          const text = clockText(ui, state.remainingMs, o.format);
          return el(
            'span',
            {
              class: cls('clock', { warning: state.warning, expired: state.expired }),
              role: 'timer',
              'aria-label': o.label || t('components.primitives.countdownLabel'),
            },
            state.expired
              ? el(
                  'span',
                  { class: cls('expired') },
                  o.expiredText || t('components.primitives.countdownExpired')
                )
              : el(
                  'time',
                  {
                    class: cls('value'),
                    datetime: `PT${parts.hours}H${parts.minutes}M${parts.seconds}S`,
                  },
                  text
                )
          );
        },
      };
    })
  );
}

// ── tabs ────────────────────────────────────────────────────────────────────────────────────────

/**
 * The index a roving focus moves to from `from`, skipping disabled entries.
 * @param {Array<{ disabled?: boolean }>} items @param {number} from @param {'next'|'prev'|'first'|'last'} to
 * @returns {number} `-1` when nothing can take the focus
 */
function rove(items, from, to) {
  const n = items.length;
  if (n === 0) return -1;
  const step = to === 'next' || to === 'first' ? 1 : -1;
  let at = to === 'first' ? 0 : to === 'last' ? n - 1 : (((from + step) % n) + n) % n;
  for (let seen = 0; seen < n; seen++) {
    if (items[at] && items[at].disabled !== true) return at;
    at = (((at + step) % n) + n) % n;
  }
  return -1;
}

/**
 * Which way an arrow key moves a roving focus.
 * @param {string} key @param {boolean} vertical @param {boolean} rtl
 * @returns {'next'|'prev'|'first'|'last'|null}
 */
function roveKey(key, vertical, rtl) {
  if (key === 'Home') return 'first';
  if (key === 'End') return 'last';
  if (vertical) {
    if (key === 'ArrowDown') return 'next';
    if (key === 'ArrowUp') return 'prev';
    return null;
  }
  if (key === 'ArrowRight') return rtl ? 'prev' : 'next';
  if (key === 'ArrowLeft') return rtl ? 'next' : 'prev';
  return null;
}

/**
 * The index of the element an event started on, read from its `data-index`.
 * @param {any} event @param {string} selector
 * @returns {number} `-1` when the event did not start on such an element
 */
function eventIndex(event, selector) {
  const target =
    event && event.target && event.target.closest ? event.target.closest(selector) : null;
  const index = target ? Number(target.getAttribute('data-index')) : NaN;
  return Number.isInteger(index) ? index : -1;
}

/**
 * Tabs following the ARIA tabs pattern: a `tablist` of `tab` buttons with a roving `tabindex`
 * (Arrow keys move along the list and honour right-to-left, Home / End jump to the ends, disabled
 * tabs are skipped) and, when the items carry `content`, one `tabpanel` per tab labelled by it.
 * Selection follows the focus unless `activation: 'manual'` (then Enter / Space select). State:
 * `{ active }`; `getValue()` / `setValue(id)`; emits `change` `{ value, item }` and calls
 * `onChange(id, item)` when the user picks another tab. Effects: dom.
 * @param {UI} ui
 * @param {Element|string|null} container
 * @param {{ items?: Array<{ id: string, label: VChild, content?: VChild|((item: any) => VChild), disabled?: boolean, badge?: string|number, controls?: string }>, active?: string, onChange?: (id: string, item: any) => void, label?: string, labelledBy?: string, orientation?: 'horizontal'|'vertical', activation?: 'auto'|'manual', keepMounted?: boolean }} [options]
 *   Without `content` the tabs are a switcher only: the host shows what belongs to the active one
 *   (`controls` names the id of its panel). `keepMounted` renders every panel, not just the active.
 * @returns {Handle & { select: (id: string) => void }}
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function tabs(ui, container, options = {}) {
  prime(ui, 'tabs');
  return /** @type {any} */ (
    createBuilder(ui, 'tabs', container, options, (ctx) => {
      const items = () => toList(ctx.options.items).filter(isObject);
      /** @param {unknown} id @returns {string|null} the id itself when it can be active, else the first that can */
      const valid = (id) => {
        const list = items();
        const hit = list.find((item) => item.id === id && item.disabled !== true);
        if (hit) return hit.id;
        const first = list.find((item) => item.disabled !== true);
        return first ? first.id : null;
      };
      /** @param {number} index */
      const focusTab = (index) => {
        if (!ctx.el) return;
        ctx.flush();
        const node = ctx.el.ownerDocument.getElementById(ctx.id(`tab-${index}`));
        if (node) node.focus();
      };

      const actions = {
        /** @param {string} id */
        select(id) {
          const item = items().find((entry) => entry.id === id);
          if (!item || item.disabled === true || ctx.get().active === id) return;
          ctx.set({ active: id });
          ctx.emit('change', { value: id, item });
          invoke(ctx.options.onChange, id, item);
        },
        /**
         * Move the focus along the tab list (and, unless activation is manual, the selection).
         * @param {'next'|'prev'|'first'|'last'} to @param {number} [from]
         */
        move(to, from) {
          const list = items();
          const start =
            typeof from === 'number' && from >= 0
              ? from
              : list.findIndex((item) => item.id === ctx.get().active);
          const index = rove(list, start, to);
          if (index === -1) return;
          if (ctx.options.activation !== 'manual') actions.select(list[index].id);
          focusTab(index);
        },
        /** @param {any} event */
        key(event) {
          // Alt + Arrow is the browser's back / forward, not ours
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          const vertical = ctx.options.orientation === 'vertical';
          const to = roveKey(event.key, vertical, ui.direction(ctx.el) === 'rtl');
          if (!to) return;
          event.preventDefault();
          actions.move(to, eventIndex(event, '[role="tab"]'));
        },
      };

      ctx.set({ active: valid(ctx.options.active) });

      return {
        actions,
        getValue: () => ctx.get().active,
        setValue: (id) => ctx.set({ active: valid(id) }),
        onUpdate: (next, prev) => {
          const wanted = next.active !== prev.active ? next.active : ctx.get().active;
          ctx.set({ active: valid(wanted) });
        },
        view: (state, act, { h: el, cls, id, options: o }) => {
          const list = items();
          if (list.length === 0) return null;
          const vertical = o.orientation === 'vertical';
          const panels = list.some((item) => present(item.content));
          return el(
            'div',
            { class: cls('wrap', { vertical }) },
            el(
              'div',
              {
                class: cls('list'),
                role: 'tablist',
                'aria-label': o.label || null,
                'aria-labelledby': o.labelledBy || null,
                'aria-orientation': vertical ? 'vertical' : 'horizontal',
                onKeyDown: act.key,
              },
              list.map((item, index) => {
                const selected = item.id === state.active;
                return el(
                  'button',
                  {
                    key: `tab-${item.id}`,
                    type: 'button',
                    role: 'tab',
                    id: id(`tab-${index}`),
                    class: cls('tab', { active: selected }),
                    'aria-selected': selected,
                    'aria-controls': panels ? id(`panel-${index}`) : item.controls || null,
                    tabindex: selected ? 0 : -1,
                    disabled: item.disabled === true,
                    'data-index': index,
                    onClick: () => act.select(item.id),
                  },
                  el('span', { class: cls('label') }, item.label),
                  present(item.badge) ? ' ' : null,
                  present(item.badge) ? el('span', { class: cls('count') }, item.badge) : null
                );
              })
            ),
            panels
              ? list.map((item, index) => {
                  const selected = item.id === state.active;
                  const shown = selected || o.keepMounted === true;
                  return el(
                    'div',
                    {
                      key: `panel-${item.id}`,
                      role: 'tabpanel',
                      id: id(`panel-${index}`),
                      class: cls('panel'),
                      'aria-labelledby': id(`tab-${index}`),
                      tabindex: 0,
                      hidden: !selected,
                    },
                    shown
                      ? typeof item.content === 'function'
                        ? item.content(item)
                        : item.content
                      : null
                  );
                })
              : null
          );
        },
      };
    })
  );
}

// ── stepper ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Progress through a sequence of steps, in the accepted pattern: a `nav` landmark holding an
 * ordered list, the current step marked with `aria-current="step"`, completed and upcoming steps
 * told apart in text as well as in style, and a "Step 2 of 4" summary for screen readers. With
 * `onNavigate` the completed steps (every other step with `linear: false`) are buttons. State:
 * `{ current }` (an index); `getValue()` is the current step's id, `setValue(idOrIndex)` moves.
 * A click emits `change` `{ value, index }` and calls `onNavigate(id, index)`; unless that returns
 * `false` the stepper moves there (`update({ current })` always wins). Effects: dom.
 * @param {UI} ui
 * @param {Element|string|null} container
 * @param {{ steps?: Array<string|{ id: string, label: VChild, description?: VChild, disabled?: boolean }>, current?: string|number, onNavigate?: (id: string, index: number) => boolean|void, linear?: boolean, label?: string, orientation?: 'horizontal'|'vertical' }} [options]
 *   A step given as a string is its own id and label.
 * @returns {Handle & { go: (idOrIndex: string|number) => void }}
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function stepper(ui, container, options = {}) {
  prime(ui, 'stepper');
  return /** @type {any} */ (
    createBuilder(ui, 'stepper', container, options, (ctx) => {
      const steps = () =>
        toList(ctx.options.steps)
          .map((step) => (typeof step === 'string' ? { id: step, label: step } : step))
          .filter(isObject);
      /** @param {unknown} current @returns {number} */
      const indexOf = (current) => {
        const list = steps();
        if (typeof current === 'number' && Number.isInteger(current)) {
          return clamp(current, 0, Math.max(0, list.length - 1));
        }
        const at = list.findIndex((step) => step.id === current);
        return at === -1 ? 0 : at;
      };
      /** @param {number} index @param {number} current @returns {boolean} */
      const reachable = (index, current) => {
        if (typeof ctx.options.onNavigate !== 'function' || index === current) return false;
        const step = steps()[index];
        if (!step || step.disabled === true) return false;
        return ctx.options.linear === false || index < current;
      };

      const actions = {
        /** @param {string|number} target */
        go(target) {
          const list = steps();
          const index =
            typeof target === 'number' ? target : list.findIndex((step) => step.id === target);
          const current = ctx.get().current;
          if (!list[index] || !reachable(index, current)) return;
          ctx.emit('change', { value: list[index].id, index });
          if (invoke(ctx.options.onNavigate, list[index].id, index) !== false) {
            ctx.set({ current: index });
          }
        },
      };

      ctx.set({ current: indexOf(ctx.options.current) });

      return {
        actions,
        getValue: () => {
          const step = steps()[ctx.get().current];
          return step ? step.id : undefined;
        },
        setValue: (value) => ctx.set({ current: indexOf(value) }),
        onUpdate: (next, prev) => {
          const wanted = next.current !== prev.current ? next.current : ctx.get().current;
          ctx.set({ current: indexOf(wanted) });
        },
        view: (state, act, { h: el, t, cls, icon, options: o }) => {
          const list = steps();
          if (list.length === 0) return null;
          const current = clamp(state.current, 0, list.length - 1);
          return el(
            'nav',
            {
              class: cls('nav', { vertical: o.orientation === 'vertical' }),
              'aria-label': o.label || t('components.primitives.stepperLabel'),
            },
            el(
              'p',
              { class: ui.cls('visually-hidden') },
              t('ui.step', { current: current + 1, total: list.length })
            ),
            el(
              'ol',
              { class: cls('list', { vertical: o.orientation === 'vertical' }) },
              list.map((step, index) => {
                const status =
                  index < current ? 'complete' : index === current ? 'current' : 'upcoming';
                const inner = [
                  el(
                    'span',
                    { class: cls('marker'), 'aria-hidden': 'true' },
                    status === 'complete' ? icon('check') : String(index + 1)
                  ),
                  el('span', { class: cls('label') }, step.label),
                  status === 'current'
                    ? null
                    : el(
                        'span',
                        { class: ui.cls('visually-hidden') },
                        ` (${t(
                          status === 'complete'
                            ? 'components.primitives.stepCompleted'
                            : 'components.primitives.stepUpcoming'
                        )})`
                      ),
                ];
                return el(
                  'li',
                  {
                    key: `step-${step.id}`,
                    class: cls('step', [status]),
                    'aria-current': status === 'current' ? 'step' : null,
                  },
                  reachable(index, current)
                    ? el(
                        'button',
                        { type: 'button', class: cls('button'), onClick: () => act.go(index) },
                        inner
                      )
                    : el('span', { class: cls('button') }, inner),
                  present(step.description)
                    ? el('span', { class: cls('description') }, step.description)
                    : null
                );
              })
            )
          );
        },
      };
    })
  );
}

// ── accordion ───────────────────────────────────────────────────────────────────────────────────

/**
 * Accordion following the ARIA accordion pattern: every header is a heading holding a button with
 * `aria-expanded` and `aria-controls`, every panel is labelled by its header (a `region` landmark
 * while there are at most six), Enter / Space toggle, Arrow Up / Down and Home / End move between
 * the headers. Several panels may be open unless `multiple: false`. State: `{ open: string[] }`;
 * `getValue()` / `setValue(ids)`; a toggle emits `change` `{ value, id, expanded }` and calls
 * `onToggle(id, expanded)` and `onChange(openIds)`. Effects: dom.
 * @param {UI} ui
 * @param {Element|string|null} container
 * @param {{ items?: Array<{ id: string, title: VChild, content?: VChild|((item: any) => VChild), open?: boolean, disabled?: boolean }>, multiple?: boolean, headingLevel?: number, keepMounted?: boolean, onToggle?: (id: string, expanded: boolean) => void, onChange?: (open: string[]) => void }} [options]
 *   `headingLevel` (default 3) is the level of the header headings; `keepMounted` renders the
 *   content of closed panels too (hidden).
 * @returns {Handle & { toggle: (id: string, expanded?: boolean) => void }}
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function accordion(ui, container, options = {}) {
  prime(ui, 'accordion');
  return /** @type {any} */ (
    createBuilder(ui, 'accordion', container, options, (ctx) => {
      const items = () => toList(ctx.options.items).filter(isObject);
      /** @param {unknown} ids @returns {string[]} the ids that exist, one at most unless `multiple` */
      const valid = (ids) => {
        const known = items().map((item) => item.id);
        const open = toList(ids).filter((id) => known.includes(id));
        return ctx.options.multiple === false ? open.slice(0, 1) : open;
      };

      const actions = {
        /** @param {string} id @param {boolean} [expanded] */
        toggle(id, expanded) {
          const item = items().find((entry) => entry.id === id);
          if (!item || item.disabled === true) return;
          const open = toList(ctx.get().open);
          const was = open.includes(id);
          const now = typeof expanded === 'boolean' ? expanded : !was;
          if (now === was) return;
          const next = now
            ? ctx.options.multiple === false
              ? [id]
              : [...open, id]
            : open.filter((entry) => entry !== id);
          ctx.set({ open: next });
          ctx.emit('change', { value: next, id, expanded: now });
          invoke(ctx.options.onToggle, id, now);
          invoke(ctx.options.onChange, next);
        },
        /** @param {any} event */
        key(event) {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          const to = roveKey(event.key, true, false);
          if (!to || !ctx.el) return;
          const index = rove(items(), eventIndex(event, 'button'), to);
          if (index === -1) return;
          event.preventDefault();
          const node = ctx.el.ownerDocument.getElementById(ctx.id(`header-${index}`));
          if (node) node.focus();
        },
      };

      ctx.set({
        open: valid(
          items()
            .filter((item) => item.open === true)
            .map((item) => item.id)
        ),
      });

      return {
        actions,
        getValue: () => ctx.get().open,
        setValue: (ids) => ctx.set({ open: valid(ids) }),
        onUpdate: () => ctx.set({ open: valid(ctx.get().open) }),
        view: (state, act, { h: el, cls, id, icon, options: o }) => {
          const list = items();
          if (list.length === 0) return null;
          const level = headingLevel(o.headingLevel, 3);
          const open = toList(state.open);
          return el(
            'div',
            { class: cls('list') },
            list.map((item, index) => {
              const expanded = open.includes(item.id);
              return el(
                'div',
                { key: `item-${item.id}`, class: cls('item', { open: expanded }) },
                el(
                  `h${level}`,
                  { class: cls('heading') },
                  el(
                    'button',
                    {
                      type: 'button',
                      id: id(`header-${index}`),
                      class: cls('trigger'),
                      'aria-expanded': expanded,
                      'aria-controls': id(`panel-${index}`),
                      disabled: item.disabled === true,
                      'data-index': index,
                      onClick: () => act.toggle(item.id),
                      onKeyDown: act.key,
                    },
                    el('span', { class: cls('title') }, item.title),
                    icon(expanded ? 'chevron-up' : 'chevron-down', { class: cls('icon') })
                  )
                ),
                el(
                  'div',
                  {
                    id: id(`panel-${index}`),
                    class: cls('panel'),
                    role: list.length <= 6 ? 'region' : null,
                    'aria-labelledby': id(`header-${index}`),
                    hidden: !expanded,
                  },
                  expanded || o.keepMounted === true
                    ? typeof item.content === 'function'
                      ? item.content(item)
                      : item.content
                    : null
                )
              );
            })
          );
        },
      };
    })
  );
}

// ── rangeSlider ─────────────────────────────────────────────────────────────────────────────────

/**
 * The numbers a range slider works with, from its options: a valid `min < max`, a positive
 * `step`, the smallest gap the thumbs keep and the step of PageUp / PageDown.
 * @param {Readonly<Record<string, any>>} o
 * @returns {{ min: number, max: number, step: number, gap: number, page: number, decimals: number }}
 */
function rangeBounds(o) {
  const a = Number.isFinite(Number(o.min)) ? Number(o.min) : 0;
  const b = Number.isFinite(Number(o.max)) ? Number(o.max) : 100;
  const min = Math.min(a, b);
  const max = a === b ? a + 1 : Math.max(a, b);
  const step = Number(o.step) > 0 && Number.isFinite(Number(o.step)) ? Number(o.step) : 1;
  const places = (/** @type {number} */ n) => {
    const text = String(n);
    const exp = /e-(\d+)$/.exec(text);
    if (exp) return Number(exp[1]);
    return text.includes('.') ? text.length - text.indexOf('.') - 1 : 0;
  };
  const decimals = Math.min(10, Math.max(places(step), places(min)));
  const gap = clamp(Number(o.minGap) > 0 ? Number(o.minGap) : 0, 0, max - min);
  const wanted = Number(o.pageStep);
  const page =
    wanted > 0 && Number.isFinite(wanted)
      ? wanted
      : step * Math.max(1, Math.round((max - min) / step / 10));
  return { min, max, step, gap, page, decimals };
}

/**
 * `value` on the step grid of the slider, inside `[lo, hi]`.
 * @param {number} value @param {ReturnType<typeof rangeBounds>} bounds @param {number} lo @param {number} hi
 * @returns {number}
 */
function snapToStep(value, bounds, lo, hi) {
  const raw = Number.isFinite(value) ? value : lo;
  const stepped = bounds.min + Math.round((raw - bounds.min) / bounds.step) * bounds.step;
  return Number(clamp(stepped, lo, hi).toFixed(bounds.decimals));
}

/**
 * Dual-thumb range slider (docs/api/10-ui.md §2). The two thumbs are native range inputs on one
 * track, so they are sliders to assistive technology, work with touch and mouse, and stay usable
 * without the stylesheet (two sliders, one below the other). Keyboard on either thumb: Arrow
 * Right / Up one step up and Arrow Left / Down one step down (Left / Right swap in right-to-left),
 * PageUp / PageDown a tenth of the range (`pageStep`), Home / End as far as it goes. The thumbs
 * cannot cross: each stops at the other (less `minGap`). A click on the track moves the nearer
 * thumb. State: `{ low, high }`; `getValue()` is `[low, high]`, `setValue([low, high])` moves
 * silently; `change` `{ value }` is emitted and `onChange([low, high])` called only when a value
 * really changed. Effects: dom.
 * @param {UI} ui
 * @param {Element|string|null} container
 * @param {{ min?: number, max?: number, value?: [number, number], step?: number, format?: (value: number) => string, onChange?: (value: [number, number]) => void, label?: string, lowLabel?: string, highLabel?: string, minGap?: number, pageStep?: number, disabled?: boolean, showValues?: boolean }} [options]
 *   `format` turns a value into its text (`aria-valuetext` and the visible values); `label` names
 *   the group and, with "minimum" / "maximum", the thumbs.
 * @returns {Handle & { move: (thumb: 'low'|'high', value: number) => void, nudge: (thumb: 'low'|'high', key: string) => boolean }}
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function rangeSlider(ui, container, options = {}) {
  prime(ui, 'rangeSlider');
  return /** @type {any} */ (
    createBuilder(ui, 'range-slider', container, options, (ctx) => {
      /**
       * @param {unknown} value
       * @returns {{ low: number, high: number }} a valid pair for the current bounds
       */
      const normalize = (value) => {
        const bounds = rangeBounds(ctx.options);
        const pair = Array.isArray(value) ? value : [];
        const a =
          Number.isFinite(Number(pair[0])) && pair[0] !== null ? Number(pair[0]) : bounds.min;
        const b =
          Number.isFinite(Number(pair[1])) && pair[1] !== null ? Number(pair[1]) : bounds.max;
        const low = snapToStep(Math.min(a, b), bounds, bounds.min, bounds.max - bounds.gap);
        const high = snapToStep(Math.max(a, b), bounds, low + bounds.gap, bounds.max);
        return { low, high };
      };
      /** @param {number} value @returns {string} */
      const text = (value) => {
        const format = ctx.options.format;
        return typeof format === 'function' ? String(format(value)) : ui.fmt.number(value);
      };

      const actions = {
        /**
         * Move one thumb; the other one is the limit.
         * @param {'low'|'high'} thumb @param {number} value
         * @returns {number} where the thumb is afterwards
         */
        move(thumb, value) {
          const bounds = rangeBounds(ctx.options);
          const { low, high } = ctx.get();
          if (ctx.options.disabled === true) return thumb === 'high' ? high : low;
          const next =
            thumb === 'high'
              ? { low, high: snapToStep(Number(value), bounds, low + bounds.gap, bounds.max) }
              : { low: snapToStep(Number(value), bounds, bounds.min, high - bounds.gap), high };
          if (next.low !== low || next.high !== high) {
            ctx.set(next);
            /** @type {[number, number]} */
            const pair = [next.low, next.high];
            ctx.emit('change', { value: pair, thumb });
            invoke(ctx.options.onChange, pair);
          }
          return thumb === 'high' ? next.high : next.low;
        },
        /**
         * Apply a key to a thumb.
         * @param {'low'|'high'} thumb @param {string} key
         * @returns {boolean} whether the key is one the slider handles
         */
        nudge(thumb, key) {
          const bounds = rangeBounds(ctx.options);
          const rtl = ui.direction(ctx.el) === 'rtl';
          const at = thumb === 'high' ? ctx.get().high : ctx.get().low;
          /** @type {number} */
          let to;
          if (key === 'ArrowRight') to = at + (rtl ? -bounds.step : bounds.step);
          else if (key === 'ArrowLeft') to = at + (rtl ? bounds.step : -bounds.step);
          else if (key === 'ArrowUp') to = at + bounds.step;
          else if (key === 'ArrowDown') to = at - bounds.step;
          else if (key === 'PageUp') to = at + bounds.page;
          else if (key === 'PageDown') to = at - bounds.page;
          else if (key === 'Home') to = bounds.min;
          else if (key === 'End') to = bounds.max;
          else return false;
          actions.move(thumb, to);
          return true;
        },
        /** @param {any} event */
        key(event) {
          const thumb = event.target && event.target.getAttribute('data-thumb');
          if (thumb !== 'low' && thumb !== 'high') return;
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          if (actions.nudge(thumb, event.key)) event.preventDefault();
        },
        /** @param {any} event */
        input(event) {
          const field = event.target;
          const thumb = field && field.getAttribute('data-thumb');
          if (thumb !== 'low' && thumb !== 'high') return;
          const settled = String(actions.move(thumb, Number(field.value)));
          // a thumb dragged past the other one is put back where it may be
          if (field.value !== settled) field.value = settled;
        },
        /** @param {any} event */
        track(event) {
          const track = event.currentTarget;
          if (!track || (event.target && event.target.localName === 'input')) return;
          if (typeof event.button === 'number' && event.button !== 0) return;
          const rect = track.getBoundingClientRect();
          if (!(rect.width > 0)) return;
          const bounds = rangeBounds(ctx.options);
          const rtl = ui.direction(track) === 'rtl';
          const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
          const value = bounds.min + (rtl ? 1 - ratio : ratio) * (bounds.max - bounds.min);
          const { low, high } = ctx.get();
          const thumb = Math.abs(value - low) <= Math.abs(value - high) ? 'low' : 'high';
          actions.move(thumb, value);
          const field = track.querySelector(`[data-thumb="${thumb}"]`);
          if (field) field.focus();
        },
      };

      ctx.set(normalize(ctx.options.value));

      return {
        actions,
        getValue: () => [ctx.get().low, ctx.get().high],
        setValue: (value) => ctx.set(normalize(value)),
        onUpdate: (next, prev) => {
          const given = next.value !== prev.value ? next.value : [ctx.get().low, ctx.get().high];
          ctx.set(normalize(given));
        },
        view: (state, act, { h: el, t, cls, id, options: o }) => {
          const bounds = rangeBounds(o);
          const span = bounds.max - bounds.min;
          const from = ((state.low - bounds.min) / span) * 100;
          const to = ((state.high - bounds.min) / span) * 100;
          const disabled = o.disabled === true;
          const label = typeof o.label === 'string' && o.label ? o.label : '';
          const lowName =
            o.lowLabel ||
            (label
              ? t('components.primitives.rangeLowNamed', { label })
              : t('components.primitives.rangeLow'));
          const highName =
            o.highLabel ||
            (label
              ? t('components.primitives.rangeHighNamed', { label })
              : t('components.primitives.rangeHigh'));
          /** @param {'low'|'high'} thumb @param {number} value @param {string} name */
          const field = (thumb, value, name) =>
            el('input', {
              key: thumb,
              type: 'range',
              id: id(thumb),
              // the low thumb is on top where both sit at the far end, so it can be dragged back
              class: cls('input', {
                [thumb]: true,
                top: thumb === 'low' && state.low >= bounds.max - bounds.gap,
              }),
              min: bounds.min,
              max: bounds.max,
              step: bounds.step,
              value: String(value),
              disabled,
              'aria-label': name,
              'aria-valuetext': text(value),
              'data-thumb': thumb,
              onInput: act.input,
              onKeyDown: act.key,
            });
          return el(
            'div',
            { class: cls('group', { disabled }), role: 'group', 'aria-label': label || null },
            el(
              'div',
              { class: cls('track'), onMouseDown: act.track },
              el('div', {
                class: cls('fill'),
                style: { insetInlineStart: `${from}%`, inlineSize: `${Math.max(0, to - from)}%` },
              }),
              field('low', state.low, lowName),
              field('high', state.high, highName)
            ),
            o.showValues === false
              ? null
              : el(
                  'div',
                  { class: cls('values'), 'aria-hidden': 'true' },
                  el('span', { class: cls('value', ['low']) }, text(state.low)),
                  el('span', { class: cls('dash') }, '\u2013'),
                  el('span', { class: cls('value', ['high']) }, text(state.high))
                )
          );
        },
      };
    })
  );
}

// ── pagination ──────────────────────────────────────────────────────────────────────────────────

/**
 * The page numbers a pagination shows: the first and last `boundaries` pages, `siblings` pages on
 * each side of the current one, and `0` where pages are left out.
 * @param {number} page @param {number} count @param {number} siblings @param {number} boundaries
 * @returns {number[]}
 */
function pageList(page, count, siblings, boundaries) {
  /** @type {Set<number>} */
  const shown = new Set();
  for (let i = 1; i <= Math.min(boundaries, count); i++) shown.add(i);
  for (let i = Math.max(1, count - boundaries + 1); i <= count; i++) shown.add(i);
  for (let i = Math.max(1, page - siblings); i <= Math.min(count, page + siblings); i++)
    shown.add(i);
  const sorted = Array.from(shown).sort((a, b) => a - b);
  /** @type {number[]} */
  const out = [];
  let last = 0;
  for (const n of sorted) {
    // a gap of one page shows that page rather than an ellipsis
    if (n - last === 2) out.push(n - 1);
    else if (n - last > 2) out.push(0);
    out.push(n);
    last = n;
  }
  return out;
}

/**
 * Page navigation: a `nav` landmark with previous / next buttons and the page numbers around the
 * current one (which carries `aria-current="page"`); pages left out show as an ellipsis. State:
 * `{ page }` (1-based); `getValue()` / `setValue(page)`; a user change emits `change` `{ value }`,
 * calls `onChange(page)` and announces "Page 3 of 10". Nothing is rendered for a single page.
 * `siblings` and `boundaries` (both 1 by default) are capped at 50, so the list stays a list
 * however many pages there are. Effects: dom.
 * @param {UI} ui
 * @param {Element|string|null} container
 * @param {{ page?: number, pageCount?: number, onChange?: (page: number) => void, siblings?: number, boundaries?: number, label?: string, disabled?: boolean }} [options]
 * @returns {Handle & { go: (page: number) => void, next: () => void, prev: () => void }}
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function pagination(ui, container, options = {}) {
  prime(ui, 'pagination');
  return /** @type {any} */ (
    createBuilder(ui, 'pagination', container, options, (ctx) => {
      const count = () => Math.max(1, Math.floor(Number(ctx.options.pageCount)) || 1);
      /** @param {unknown} page @returns {number} */
      const valid = (page) => clamp(Math.floor(Number(page)) || 1, 1, count());

      const actions = {
        /** @param {number} page */
        go(page) {
          const next = valid(page);
          if (ctx.options.disabled === true || next === ctx.get().page) return;
          ctx.set({ page: next });
          ctx.emit('change', { value: next });
          invoke(ctx.options.onChange, next);
          ctx.announce(
            ctx.t('components.primitives.paginationStatus', { page: next, total: count() })
          );
        },
        next() {
          actions.go(ctx.get().page + 1);
        },
        prev() {
          actions.go(ctx.get().page - 1);
        },
      };

      ctx.set({ page: valid(ctx.options.page) });

      return {
        actions,
        getValue: () => ctx.get().page,
        setValue: (page) => ctx.set({ page: valid(page) }),
        onUpdate: (next, prev) => {
          ctx.set({ page: valid(next.page !== prev.page ? next.page : ctx.get().page) });
        },
        view: (state, act, { h: el, t, cls, icon, fmt, options: o }) => {
          const total = count();
          if (total <= 1) return null;
          const page = clamp(state.page, 1, total);
          // bounded, so a careless option cannot ask for a button per page of a huge result
          const siblings = Number(o.siblings) >= 0 ? Math.floor(Math.min(o.siblings, 50)) : 1;
          const boundaries = Number(o.boundaries) >= 1 ? Math.floor(Math.min(o.boundaries, 50)) : 1;
          const off = o.disabled === true;
          let gaps = 0;
          /** @param {'prev'|'next'} kind @param {boolean} blocked */
          const arrow = (kind, blocked) =>
            el(
              'li',
              { key: kind, class: cls('item') },
              el(
                'button',
                {
                  type: 'button',
                  class: cls('button', [kind]),
                  'aria-label': t(
                    kind === 'prev'
                      ? 'components.primitives.paginationPrevious'
                      : 'components.primitives.paginationNext'
                  ),
                  // aria-disabled, not disabled: the button keeps the focus at the first / last page
                  'aria-disabled': blocked || off ? 'true' : null,
                  onClick: kind === 'prev' ? act.prev : act.next,
                },
                icon(kind === 'prev' ? 'chevron-left' : 'chevron-right')
              )
            );
          return el(
            'nav',
            {
              class: cls('nav'),
              'aria-label': o.label || t('components.primitives.paginationLabel'),
            },
            el(
              'ul',
              { class: cls('list') },
              arrow('prev', page <= 1),
              pageList(page, total, siblings, boundaries).map((n) => {
                if (n === 0) {
                  gaps += 1;
                  return el(
                    'li',
                    { key: `gap-${gaps}`, class: cls('gap'), 'aria-hidden': 'true' },
                    '\u2026'
                  );
                }
                return el(
                  'li',
                  { key: `page-${n}`, class: cls('item') },
                  el(
                    'button',
                    {
                      type: 'button',
                      class: cls('button', { current: n === page }),
                      'aria-label': t('components.primitives.paginationPage', { page: n }),
                      'aria-current': n === page ? 'page' : null,
                      'aria-disabled': off ? 'true' : null,
                      onClick: () => act.go(n),
                    },
                    fmt.number(n)
                  )
                );
              }),
              arrow('next', page >= total)
            )
          );
        },
      };
    })
  );
}

// ── infiniteScroll ──────────────────────────────────────────────────────────────────────────────

/**
 * Load more when the end of a list comes near. The builder's element is a sentinel appended to
 * `container` (place it after the list): when it comes within `threshold` pixels of the viewport
 * (or of `root`, a scrolling ancestor), `onMore()` is called; while its promise is pending the
 * builder is busy and nothing else is asked for; resolving `false` means there is no more. An
 * `IntersectionObserver` watches the sentinel; where there is none, scroll and resize events and
 * a position check do. A "Load more" button is always there as well, for keyboard and screen
 * reader users and as the way to try again after a failure (which stops the automatic loading).
 * State: `{ loading, done, failed }`. Effects: dom · observer / listeners (released by `destroy()`).
 * @param {UI} ui
 * @param {Element|string|null} container
 * @param {{ onMore?: () => unknown, threshold?: number, root?: Element|null, hasMore?: boolean, disabled?: boolean, showButton?: boolean, endText?: VChild }} [options]
 *   `threshold` defaults to 200 (`update({ threshold })` and `update({ root })` take effect at
 *   once). `hasMore: false` (or `update({ hasMore: false })`) ends the list; `endText` is shown
 *   then.
 * @returns {Handle & { load: () => Promise<void>, check: () => void, reset: () => void }}
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function infiniteScroll(ui, container, options = {}) {
  prime(ui, 'infiniteScroll');
  return /** @type {any} */ (
    createBuilder(ui, 'infinite-scroll', container, options, (ctx) => {
      /** @type {any} */
      let observer = null;
      let armed = false;
      let queued = false;
      const threshold = () => {
        const n = Number(ctx.options.threshold);
        return Number.isFinite(n) && n >= 0 ? n : 200;
      };
      const idle = () => {
        const s = ctx.get();
        return !s.loading && !s.done && !s.failed && ctx.options.disabled !== true;
      };

      /** Whether the sentinel is laid out and within the threshold of the viewport (or root). */
      const near = () => {
        const el = ctx.el;
        const view = el && el.ownerDocument.defaultView;
        if (!el || !view || !el.isConnected) return false;
        const rect = el.getBoundingClientRect();
        // not laid out (hidden, or an ancestor is): nothing is near anything
        if (!rect.width && !rect.height && !rect.top && !rect.bottom) return false;
        const root = ctx.options.root;
        const limit =
          root && typeof root.getBoundingClientRect === 'function'
            ? root.getBoundingClientRect().bottom
            : view.innerHeight || el.ownerDocument.documentElement.clientHeight;
        return rect.top - threshold() <= limit;
      };

      const onScroll = () => {
        if (queued) return;
        queued = true;
        ctx.timers.requestAnimationFrame(() => {
          queued = false;
          actions.check();
        });
      };

      /**
       * Look again after a load: the new content may not have pushed the sentinel away. Never in
       * the same turn (a frame later, or when the observer reports), so a host whose `onMore`
       * adds nothing cannot keep the page busy.
       */
      const recheck = () => {
        if (!armed || !idle()) return;
        if (observer) {
          observer.unobserve(ctx.el);
          observer.observe(ctx.el);
        } else {
          onScroll();
        }
      };

      const actions = {
        /** Ask for more now (the "Load more" button; also clears a failure). */
        async load() {
          const s = ctx.get();
          if (s.loading || s.done || ctx.options.disabled === true) return;
          ctx.set({ loading: true, failed: false });
          try {
            const more = await ctx.busy(() => invoke(ctx.options.onMore));
            ctx.set({ loading: false, done: more === false || ctx.options.hasMore === false });
          } catch (error) {
            ctx.set({ loading: false, failed: true });
            throw error;
          }
          recheck();
        },
        /** Position check of the fallback (and of a host that knows the layout changed). */
        check() {
          if (idle() && near()) actions.load();
        },
        /** Start over after the list was replaced. */
        reset() {
          ctx.setError(null);
          ctx.set({ done: ctx.options.hasMore === false, failed: false });
          recheck();
        },
      };

      /**
       * Watch the sentinel with an observer made for the current `root` and `threshold` (in
       * place of the one before).
       * @returns {boolean} `false` where there is no `IntersectionObserver`
       */
      const observe = () => {
        const el = ctx.el;
        const view = el && el.ownerDocument.defaultView;
        const Observer = view ? /** @type {any} */ (view).IntersectionObserver : null;
        if (!el || typeof Observer !== 'function') return false;
        if (observer) observer.disconnect();
        const root = ctx.options.root;
        observer = new Observer(
          (/** @type {any[]} */ entries) => {
            if (entries.some((entry) => entry && entry.isIntersecting) && idle()) actions.load();
          },
          {
            root: root && root.nodeType === 1 ? root : null,
            rootMargin: `0px 0px ${threshold()}px 0px`,
          }
        );
        observer.observe(el);
        return true;
      };

      /** Start watching once the sentinel is in the document. */
      const arm = () => {
        const el = ctx.el;
        const view = el && el.ownerDocument.defaultView;
        if (!el || !view) return;
        armed = true;
        if (observe()) return;
        ctx.onDom(view, 'scroll', onScroll, { capture: true, passive: true });
        ctx.onDom(view, 'resize', onScroll, { passive: true });
        actions.check();
        // and once more a frame later: a parent builder places the sentinel after creating it
        onScroll();
      };

      ctx.set({ loading: false, done: ctx.options.hasMore === false, failed: false });
      ctx.onDestroy(() => {
        if (observer) observer.disconnect();
        observer = null;
      });

      return {
        actions,
        onUpdate: (next, prev) => {
          if (next.hasMore !== prev.hasMore) ctx.set({ done: next.hasMore === false });
          if (armed && (next.root !== prev.root || next.threshold !== prev.threshold)) {
            // the observer carries both: a new one reports from scratch; the fallback reads them
            // at every check, so it only looks again
            if (!observe()) onScroll();
          } else if (next.hasMore !== prev.hasMore || next.disabled !== prev.disabled) {
            recheck();
          }
        },
        afterRender: () => {
          if (!armed) arm();
        },
        view: (state, act, { h: el, t, cls, icon, options: o }) => {
          if (state.done) {
            return present(o.endText) ? el('p', { class: cls('end') }, o.endText) : null;
          }
          // the button stays while loading (disabled), so the focus a click left on it survives
          return el(
            'div',
            { class: cls('sentinel', { loading: state.loading }) },
            o.showButton === false
              ? null
              : el(
                  'button',
                  {
                    key: 'more',
                    type: 'button',
                    class: cls('more'),
                    disabled: o.disabled === true || state.loading,
                    onClick: act.load,
                  },
                  t(state.failed ? 'ui.tryAgain' : 'ui.loadMore')
                ),
            el(
              'p',
              { key: 'status', class: cls('status'), role: 'status' },
              state.loading
                ? [icon('spinner'), ' ', el('span', { class: cls('label') }, t('ui.loading'))]
                : null
            )
          );
        },
      };
    })
  );
}

// ── skeleton, loadingOverlay ────────────────────────────────────────────────────────────────────

/** The bones of one skeleton item, by kind: `[element, count]`. */
const SKELETON_BONES = Object.freeze({
  card: [
    ['media', 1],
    ['title', 1],
    ['line', 2],
    ['price', 1],
  ],
  row: [
    ['avatar', 1],
    ['line', 2],
  ],
  form: [
    ['label', 1],
    ['field', 1],
  ],
  seatmap: [['seat', 24]],
});

/**
 * Placeholder shown while content loads: `n` grey shapes of a card, a list row, a form field or a
 * seat map. Screen readers get one "Loading" status instead of the shapes. A pure atom: returns a
 * virtual node for a view (or `ui.mount`). Effects: none.
 * @param {UI} ui
 * @param {'card'|'row'|'form'|'seatmap'} [kind='card']
 * @param {number} [n=1]  How many items (1 to 50).
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function skeleton(ui, kind = 'card', n = 1) {
  prime(ui, 'skeleton');
  const type = SKELETON_KINDS.includes(kind) ? kind : 'card';
  const count = clamp(Math.floor(Number(n)) || 1, 1, 50);
  const bones = /** @type {Record<string, Array<[string, number]>>} */ (
    /** @type {unknown} */ (SKELETON_BONES)
  )[type];
  /** @type {VNode[]} */
  const items = [];
  for (let i = 0; i < count; i++) {
    /** @type {VNode[]} */
    const parts = [];
    for (const [bone, times] of bones) {
      for (let j = 0; j < times; j++) {
        parts.push(h('span', { key: `${bone}-${j}`, class: ui.cls('skeleton', 'bone', [bone]) }));
      }
    }
    items.push(
      h(
        'div',
        { key: `item-${i}`, class: ui.cls('skeleton', 'item', [type]), 'aria-hidden': 'true' },
        parts
      )
    );
  }
  return h(
    'div',
    { class: ui.cls('skeleton', null, [type]), role: 'status', 'aria-busy': 'true' },
    h('span', { class: ui.cls('visually-hidden') }, ui.t('ui.a11y.loading')),
    items
  );
}

/**
 * Cover a container with a loading indicator, or take it away again: `loadingOverlay(container,
 * true)` appends a `role="status"` overlay (spinner and "Loading…"), marks the container
 * `aria-busy` and gives it the host class the stylesheet positions the overlay against;
 * `loadingOverlay(container, false)` removes all of that. There is one overlay per container:
 * turning it on twice returns the same handle. Without a container the handle is headless
 * (state `{ on: true }`). Effects: dom.
 * @param {UI} ui
 * @param {Element|string|null} container
 * @param {boolean|{ on?: boolean, label?: string }} [on=true]  `false` removes the overlay; an
 *   object also sets its text.
 * @returns {Handle|null}  The overlay's handle, or `null` after turning it off.
 * @throws {ConfigError} on a bad ui · {ValidationError} when the container selector matches nothing
 */
export function loadingOverlay(ui, container, on = true) {
  prime(ui, 'loadingOverlay');
  const given = isObject(on) ? on : { on: on !== false };
  const host = /** @type {any} */ (resolveContainer(container));
  /** @type {WeakMap<object, Handle>} */
  const overlays = owned(ui, OVERLAYS, () => new WeakMap());
  const existing = host ? overlays.get(host) : undefined;
  if (given.on === false) {
    if (existing && !existing.destroyed) existing.destroy();
    return null;
  }
  if (existing && !existing.destroyed) {
    if (given.label !== undefined) existing.update({ label: given.label });
    return existing;
  }
  const handle = createBuilder(ui, 'loading-overlay', host, { label: given.label }, (ctx) => {
    ctx.set({ on: true });
    if (host && host.nodeType === 1) {
      const hostClass = ui.cls('loading-overlay-host');
      const hadClass = host.classList.contains(hostClass);
      const before = host.getAttribute('aria-busy');
      host.classList.add(hostClass);
      host.setAttribute('aria-busy', 'true');
      ctx.onDestroy(() => {
        if (!hadClass) host.classList.remove(hostClass);
        if (before === null) host.removeAttribute('aria-busy');
        else host.setAttribute('aria-busy', before);
        if (host.getAttribute('class') === '') host.removeAttribute('class');
      });
    }
    if (host) ctx.onDestroy(() => overlays.delete(host));
    return {
      view: (state, act, { h: el, t, cls, icon, options: o }) =>
        el(
          'div',
          { class: cls('backdrop'), role: 'status' },
          icon('spinner', { class: cls('spinner') }),
          el('span', { class: cls('label') }, o.label || t('ui.loading'))
        ),
    };
  });
  if (host) overlays.set(host, handle);
  return handle;
}

// ── emptyState, errorState ──────────────────────────────────────────────────────────────────────

/**
 * "Nothing here" notice: an icon, a title, a sentence and one action. A pure atom (returns a
 * virtual node); hosts replace its markup with the `emptyState` partial. Effects: none.
 * @param {UI} ui
 * @param {{ icon?: string|VChild, title?: VChild, text?: VChild, action?: { label: VChild, onClick?: (event: Event) => void, href?: string, variant?: string }, headingLevel?: number }} [options]
 *   `icon`: an icon name of `ui.icon`, or a node. `action` with `href` renders a link.
 * @returns {VChild}
 * @throws {ConfigError} on a bad ui
 */
export function emptyState(ui, options = {}) {
  prime(ui, 'emptyState');
  const o = isObject(options) ? options : {};
  return ui.template('emptyState', o, () =>
    h(
      'div',
      { class: ui.cls('empty-state') },
      present(o.icon)
        ? h(
            'div',
            { class: ui.cls('empty-state', 'icon'), 'aria-hidden': 'true' },
            typeof o.icon === 'string' ? ui.icon(o.icon, { size: 48 }) : o.icon
          )
        : null,
      present(o.title)
        ? h(
            `h${headingLevel(o.headingLevel, 3)}`,
            { class: ui.cls('empty-state', 'title') },
            o.title
          )
        : null,
      present(o.text) ? h('p', { class: ui.cls('empty-state', 'text') }, o.text) : null,
      isObject(o.action) && present(o.action.label) ? actionNode(ui, 'empty-state', o.action) : null
    )
  );
}

/**
 * User-safe copy and retryability of whatever was thrown: an `SdkError` (or anything `wrap`
 * understands) goes through `toUserMessage`, a builder's `state.error` is used as it is, a string
 * is shown as given.
 * @param {unknown} err @param {UI['t']} t
 * @returns {{ title: string, message: string, retryable: boolean }}
 */
function errorCopy(err, t) {
  if (typeof err === 'string') return { title: '', message: err, retryable: false };
  if (
    isObject(err) &&
    !isSdkError(err) &&
    !(err instanceof Error) &&
    typeof err.message === 'string' &&
    Array.isArray(err.issues) &&
    'source' in err &&
    'error' in err &&
    'retryable' in err
  ) {
    // a UiError of createBuilder (by its whole shape, so no server payload passes for one): its
    // copy is user-safe already
    return {
      title: typeof err.title === 'string' ? err.title : '',
      message: err.message,
      retryable: err.retryable === true,
    };
  }
  const error = isSdkError(err) ? err : wrap(err);
  const copy = toUserMessage(error, t);
  return { title: copy.title, message: copy.message, retryable: isRetryable(error) };
}

/**
 * Error notice for a failed load: the title and message of `errors.toUserMessage(err, t)` (never
 * the raw or server text) in a `role="alert"` block, with a Retry button only when `retry` is
 * given and the error is retryable. `err` may also be a builder's `state.error` or a ready string.
 * A pure atom; hosts replace its markup with the `errorState` partial. Effects: none.
 * @param {UI} ui
 * @param {unknown} err
 * @param {{ retry?: (event: Event) => void, t?: UI['t'], retryLabel?: string, headingLevel?: number }} [options]
 *   `t` overrides the translate function (default `ui.t`).
 * @returns {VChild}
 * @throws {ConfigError} on a bad ui
 */
export function errorState(ui, err, options = {}) {
  prime(ui, 'errorState');
  const o = isObject(options) ? options : {};
  const t = typeof o.t === 'function' ? o.t : ui.t;
  const copy = errorCopy(err, t);
  const retry = typeof o.retry === 'function' && copy.retryable ? o.retry : null;
  return ui.template('errorState', { error: err, ...copy, retry }, () =>
    h(
      'div',
      { class: ui.cls('error-state'), role: 'alert' },
      h('div', { class: ui.cls('error-state', 'icon') }, ui.icon('error', { size: 32 })),
      copy.title
        ? h(
            `h${headingLevel(o.headingLevel, 3)}`,
            { class: ui.cls('error-state', 'title') },
            copy.title
          )
        : null,
      h('p', { class: ui.cls('error-state', 'text') }, copy.message),
      retry
        ? actionNode(ui, 'error-state', { label: o.retryLabel || t('ui.retry'), onClick: retry })
        : null
    )
  );
}

// ── badge, airlineLogo, priceText, durationText ─────────────────────────────────────────────────

/**
 * Small label: a status, a tag, a count. A pure atom; hosts replace its markup with the `badge`
 * partial. Effects: none.
 * @param {UI} ui
 * @param {VChild} text
 * @param {'neutral'|'primary'|'info'|'success'|'warning'|'danger'} [variant='neutral']
 * @returns {VChild}
 * @throws {ConfigError} on a bad ui
 */
export function badge(ui, text, variant = 'neutral') {
  prime(ui, 'badge');
  const kind = BADGE_VARIANTS.includes(variant) ? variant : 'neutral';
  return ui.template('badge', { text, variant: kind }, () =>
    h('span', { class: ui.cls('badge', null, [kind]) }, text)
  );
}

/**
 * The URL of an airline logo: `options.src`, else the ui's logo URL template, else the client's
 * `places.airlines.logoUrl`. The template is a ui option: the `airlineLogoUrl` partial
 * (`createUI(client, { templates: { airlineLogoUrl: ({ code, size }) => url } })`, or
 * `ui.registerTemplate`), and `ui.options.airlineLogoUrl` (a string with `{code}` and `{size}`,
 * or a function) where the ui carries one. Checked against the URL allow-list for images.
 * @param {UI} ui @param {string} code @param {number} size @param {Record<string, any>} o
 * @returns {string|null}
 */
function logoUrl(ui, code, size, o) {
  /** @type {unknown} */
  let url = o.src;
  const template = /** @type {any} */ (ui.options).airlineLogoUrl;
  try {
    if (!url && typeof template === 'function') url = template(code, { size });
    if (!url && typeof template === 'string') {
      url = template
        .replace(/\{code\}/g, encodeURIComponent(code))
        .replace(/\{size\}/g, String(size));
    }
    if (!url) url = ui.template('airlineLogoUrl', { code, size });
    if (!url && ui.available('places.airlines.logoUrl')) {
      url = /** @type {any} */ (ui.client).places.airlines.logoUrl(code, { size });
    }
  } catch {
    url = null;
  }
  return typeof url === 'string' && url ? safeUrl(url, { image: true }) : null;
}

/**
 * Airline logo with a text fallback: an image when a logo URL is known, and the airline code in
 * its place when there is none or the image fails to load. The URL comes from the ui's logo URL
 * template, a ui option: `createUI(client, { templates: { airlineLogoUrl: ({ code, size }) =>
 * url } })` (or `ui.registerTemplate('airlineLogoUrl', fn)`); without one, from the client's
 * `places.airlines.logoUrl(code, { size })`; `options.src` overrides both for one logo. The image's
 * text alternative is "<name> logo" (the name defaults to the code); `decorative: true` hides
 * the logo from assistive technology when the name is printed next to it. A pure atom.
 * Effects: none (the browser loads the image).
 * @param {UI} ui
 * @param {string} code  IATA airline code.
 * @param {{ size?: number, name?: string, src?: string, decorative?: boolean }} [options]
 *   `size` in pixels (default 24).
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function airlineLogo(ui, code, options = {}) {
  prime(ui, 'airlineLogo');
  const o = isObject(options) ? options : {};
  const id = typeof code === 'string' ? code.trim().toUpperCase() : '';
  const size = Number(o.size) > 0 ? Math.round(Number(o.size)) : 24;
  const name = typeof o.name === 'string' && o.name ? o.name : id;
  const decorative = o.decorative === true;
  const src = id ? logoUrl(ui, id, size, o) : null;
  /** @param {boolean} shown */
  const fallback = (shown) =>
    h(
      'span',
      {
        key: `text-${id}-${src || ''}`,
        class: ui.cls('airline-logo', 'fallback'),
        hidden: !shown,
        title: decorative || name === id ? null : name,
        'aria-hidden': decorative ? 'true' : null,
      },
      id
    );
  return h(
    'span',
    { class: ui.cls('airline-logo', null, { text: !src }), 'data-code': id || null },
    src
      ? h('img', {
          key: `img-${id}-${src}`,
          class: ui.cls('airline-logo', 'image'),
          src,
          alt: decorative ? '' : ui.t('components.primitives.logoAlt', { name }),
          width: size,
          height: size,
          loading: 'lazy',
          decoding: 'async',
          // the logo did not load: the code takes its place
          onError: (/** @type {any} */ event) => {
            const img = event && event.currentTarget;
            if (!img || !img.parentNode) return;
            img.hidden = true;
            const text = img.parentNode.querySelector(`.${ui.cls('airline-logo', 'fallback')}`);
            if (text) text.hidden = false;
          },
        })
      : null,
    fallback(!src)
  );
}

/**
 * A price: the amount through `ui.fmt.money`, an optional "per passenger" label and an optional
 * struck-through earlier price that screen readers hear as "Was …" (and the current one as
 * "Now …"). `strike: true` strikes through the price itself (it is the earlier one). A pure atom;
 * hosts replace its markup with the `priceTag` partial. Effects: none.
 * @param {UI} ui
 * @param {Money|null|undefined} money
 * @param {{ perPax?: boolean|'pax'|'total', strike?: Money|boolean|null, label?: VChild, display?: 'symbol'|'code'|'narrow' }} [options]
 *   `perPax: true` (or `'pax'`) adds the "per passenger" label, `'total'` the "total" label
 *   (`label` replaces the text); `strike` is the earlier, higher price shown struck through
 *   before this one, or `true` when `money` itself is that earlier price.
 * @returns {VChild}
 * @throws {ConfigError} on a bad ui
 */
export function priceText(ui, money, options = {}) {
  prime(ui, 'priceText');
  const o = isObject(options) ? options : {};
  const display = o.display ? { display: o.display } : undefined;
  const amount = ui.fmt.money(money, display);
  const struck = o.strike === true && amount !== '';
  const was = struck
    ? amount
    : isObject(o.strike)
      ? ui.fmt.money(/** @type {Money} */ (o.strike), display)
      : '';
  const perPax = o.perPax === true || o.perPax === 'pax';
  const per = perPax ? ui.t('common.perPax') : o.perPax === 'total' ? ui.t('common.total') : null;
  const label = present(o.label) ? o.label : per;
  const data = { money, strike: o.strike || null, perPax, amount, was, label, struck };
  return ui.template('priceTag', data, () => {
    const hide = ui.cls('visually-hidden');
    /** @param {string} key @param {VNode} value */
    const spoken = (key, value) => {
      const [before, after] = around(ui, key, 'price');
      return [
        before ? h('span', { class: hide }, before) : null,
        value,
        after ? h('span', { class: hide }, after) : null,
      ];
    };
    const value = h(
      'data',
      {
        class: ui.cls('price-text', 'amount'),
        value: isObject(money) ? String(money.amount) : null,
      },
      amount
    );
    const earlier = (/** @type {VNode} */ shown) =>
      h(
        'del',
        { class: ui.cls('price-text', 'strike') },
        spoken('components.primitives.priceWas', shown)
      );
    return h(
      'span',
      { class: ui.cls('price-text', null, { sale: !!was && !struck, struck }) },
      was && !struck ? earlier(h('span', null, was)) : null,
      was && !struck ? ' ' : null,
      struck
        ? earlier(value)
        : was
          ? h(
              'span',
              { class: ui.cls('price-text', 'now') },
              spoken('components.primitives.priceNow', value)
            )
          : value,
      present(label) ? ' ' : null,
      present(label) ? h('span', { class: ui.cls('price-text', 'per') }, label) : null
    );
  });
}

/**
 * A duration: minutes as `2h 35m` in a `<time>` element (machine-readable `datetime`), read out
 * in the long form (`2 hr 35 min`). A pure atom. Effects: none.
 * @param {UI} ui
 * @param {number|null|undefined} minutes
 * @param {{ style?: 'short'|'long'|'compact' }} [options]
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function durationText(ui, minutes, options = {}) {
  prime(ui, 'durationText');
  const o = isObject(options) ? options : {};
  const total =
    Number.isFinite(Number(minutes)) && minutes !== null ? Math.round(Number(minutes)) : null;
  const text = total === null ? '' : ui.fmt.duration(total, { style: o.style });
  const long = total === null ? '' : ui.fmt.duration(total, { style: 'long' });
  const abs = total === null ? 0 : Math.abs(total);
  return h(
    'time',
    {
      class: ui.cls('duration-text'),
      datetime: total === null ? null : `PT${Math.floor(abs / 60)}H${abs % 60}M`,
      'aria-label': long && long !== text ? long : null,
    },
    text
  );
}

// ── tooltip, popover ────────────────────────────────────────────────────────────────────────────

/**
 * Where a floating bubble goes: on the wanted side of its anchor when it fits there, else on the
 * opposite side, kept inside the viewport. Sides are logical: `'start'` / `'end'` are left / right
 * in left-to-right and swap in right-to-left, and so does the alignment along the edge.
 * @param {{ top: number, left: number, right: number, bottom: number, width: number, height: number }} anchor
 * @param {{ width: number, height: number }} bubble
 * @param {{ width: number, height: number }} viewport
 * @param {{ placement?: string, align?: string, rtl?: boolean, gap?: number }} [options]
 * @returns {{ x: number, y: number, placement: 'top'|'bottom'|'start'|'end' }}  Viewport
 *   coordinates of the bubble's top left corner, and the side it ended up on.
 */
function placeFloating(anchor, bubble, viewport, options = {}) {
  const rtl = options.rtl === true;
  const gap = Number.isFinite(Number(options.gap)) ? Number(options.gap) : 8;
  const wanted = ['top', 'bottom', 'start', 'end'].includes(String(options.placement))
    ? String(options.placement)
    : 'top';
  const align = ['start', 'center', 'end'].includes(String(options.align))
    ? String(options.align)
    : 'center';
  const opposite = { top: 'bottom', bottom: 'top', start: 'end', end: 'start' };
  /** @param {string} side @returns {boolean} */
  const fits = (side) => {
    if (side === 'top') return anchor.top - gap - bubble.height >= 0;
    if (side === 'bottom') return anchor.bottom + gap + bubble.height <= viewport.height;
    const left = (side === 'start') !== rtl;
    return left
      ? anchor.left - gap - bubble.width >= 0
      : anchor.right + gap + bubble.width <= viewport.width;
  };
  const other = /** @type {Record<string, string>} */ (opposite)[wanted];
  const side = fits(wanted) || !fits(other) ? wanted : other;
  /** @param {number} from @param {number} to @param {number} size @param {boolean} flip */
  const along = (from, to, size, flip) => {
    if (align === 'center') return from + (to - from - size) / 2;
    return (align === 'start') !== flip ? from : to - size;
  };
  let x;
  let y;
  if (side === 'top' || side === 'bottom') {
    x = along(anchor.left, anchor.right, bubble.width, rtl);
    y = side === 'top' ? anchor.top - gap - bubble.height : anchor.bottom + gap;
  } else {
    const left = (side === 'start') !== rtl;
    x = left ? anchor.left - gap - bubble.width : anchor.right + gap;
    y = along(anchor.top, anchor.bottom, bubble.height, false);
  }
  const pad = 4;
  x = clamp(x, pad, Math.max(pad, viewport.width - bubble.width - pad));
  y = clamp(y, pad, Math.max(pad, viewport.height - bubble.height - pad));
  return { x: Math.round(x), y: Math.round(y), placement: /** @type {any} */ (side) };
}

/**
 * The builder behind `tooltip` and `popover`: a bubble in the ui's portal, tied to an anchor
 * element of the host.
 * @param {UI} ui @param {'tooltip'|'popover'} kind @param {unknown} anchor @param {Record<string, any>} options
 * @returns {Handle & Record<string, any>}
 */
function buildFloating(ui, kind, anchor, options) {
  const resolved = /** @type {any} */ (resolveContainer(/** @type {any} */ (anchor)));
  if (resolved && resolved.nodeType !== 1) {
    throw new ConfigError(`${kind}: the anchor must be an element`, { details: { path: 'el' } });
  }
  /** @type {HTMLElement|null} */
  const target = resolved;
  const container = !target
    ? null
    : options.container !== undefined
      ? options.container
      : ui.portal();
  return createBuilder(ui, kind, container, options, (ctx) => {
    const bubbleId = ctx.id('bubble');
    const hover = kind === 'tooltip' || ctx.options.trigger === 'hover';
    const manual = ctx.options.trigger === 'manual';
    const trapped = !hover && ctx.options.trapFocus !== false;
    /** @type {any} */
    let showTimer;
    /** @type {any} */
    let hideTimer;
    /** @type {Array<() => void>} */
    let whileOpen = [];
    /** @type {() => void} */
    let releaseTrap = noop;

    const cancel = () => {
      ctx.timers.clearTimeout(showTimer);
      ctx.timers.clearTimeout(hideTimer);
      showTimer = undefined;
      hideTimer = undefined;
    };
    const bubble = () =>
      ctx.el
        ? /** @type {HTMLElement|null} */ (ctx.el.ownerDocument.getElementById(bubbleId))
        : null;
    const empty = () => kind === 'tooltip' && !present(ctx.options.text);

    /** Put the bubble next to its anchor (computed geometry: the one inline style it gets). */
    const position = () => {
      const node = bubble();
      const view = node && node.ownerDocument.defaultView;
      if (!node || !view || !target) return;
      const style = node.style;
      style.setProperty('position', 'fixed');
      style.setProperty('top', '0px');
      style.setProperty('left', '0px');
      const box = node.getBoundingClientRect();
      const spot = placeFloating(
        target.getBoundingClientRect(),
        { width: box.width, height: box.height },
        { width: view.innerWidth, height: view.innerHeight },
        {
          placement: ctx.options.placement || (kind === 'tooltip' ? 'top' : 'bottom'),
          align: ctx.options.align || (kind === 'tooltip' ? 'center' : 'start'),
          rtl: ui.direction(target) === 'rtl',
          gap: ctx.options.gap,
        }
      );
      style.setProperty('top', `${spot.y}px`);
      style.setProperty('left', `${spot.x}px`);
      node.setAttribute('data-placement', spot.placement);
    };

    /**
     * Escape dismisses the bubble, and only the bubble: it is the top layer, so the key stops
     * here and a dialog the anchor sits in stays open (WCAG 1.4.13: dismissible without moving
     * the focus).
     * @param {any} event
     */
    const onEscapeKey = (event) => {
      if (event.key !== 'Escape' && event.key !== 'Esc') return;
      event.stopPropagation();
      actions.hide('escape');
    };
    /** @param {any} event */
    const onOutside = (event) => {
      const node = bubble();
      const at = event.target;
      if ((node && node.contains(at)) || (target && target.contains(at))) return;
      actions.hide('outside');
    };

    const open = () => {
      showTimer = undefined;
      if (ctx.get().open || ctx.options.disabled === true || empty()) return;
      ctx.set({ open: true });
      if (target && !hover) target.setAttribute('aria-expanded', 'true');
      if (ctx.el) {
        const doc = ctx.el.ownerDocument;
        const view = doc.defaultView;
        whileOpen = [
          // on the window, ahead of the document listener of a dialog's focus trap
          trapped ? noop : ctx.onDom(view || doc, 'keydown', onEscapeKey, true),
          hover ? noop : ctx.onDom(doc, 'mousedown', onOutside, true),
          ctx.onDom(view, 'scroll', position, { capture: true, passive: true }),
          ctx.onDom(view, 'resize', position, { passive: true }),
        ];
        ctx.flush();
      }
      ctx.emit('open', {});
      invoke(ctx.options.onOpen);
    };
    /** @param {string} reason */
    const close = (reason) => {
      hideTimer = undefined;
      if (!ctx.get().open) return;
      for (const off of whileOpen) off();
      whileOpen = [];
      const release = releaseTrap;
      releaseTrap = noop;
      release();
      ctx.set({ open: false });
      if (target && !hover) target.setAttribute('aria-expanded', 'false');
      ctx.flush();
      ctx.emit('close', { reason });
      invoke(ctx.options.onClose, reason);
    };

    const actions = {
      /** @param {number} [delayMs] */
      show(delayMs) {
        cancel();
        const ms = Number(delayMs);
        if (ms > 0 && !ctx.get().open) showTimer = ctx.timers.setTimeout(open, ms);
        else open();
      },
      /** @param {number|string} [delayOrReason] */
      hide(delayOrReason) {
        cancel();
        const ms = Number(delayOrReason);
        const reason = typeof delayOrReason === 'string' ? delayOrReason : 'api';
        if (ms > 0 && ctx.get().open) hideTimer = ctx.timers.setTimeout(() => close('leave'), ms);
        else close(reason);
      },
      toggle() {
        if (ctx.get().open) actions.hide('toggle');
        else actions.show();
      },
      /** The pointer is on the bubble itself: it stays (WCAG 1.4.13 "hoverable"). */
      stay() {
        if (hover) cancel();
      },
      leave() {
        if (!hover || manual) return;
        const wait = Number(ctx.options.hideDelayMs);
        actions.hide(wait >= 0 ? wait : 100);
      },
    };

    ctx.set({ open: false });

    if (target && ctx.el) {
      const delay = () =>
        Number(ctx.options.delayMs) >= 0
          ? Number(ctx.options.delayMs)
          : kind === 'tooltip'
            ? 300
            : 150;
      if (hover) {
        idRef(target, 'aria-describedby', bubbleId, true);
        ctx.onDestroy(() => idRef(target, 'aria-describedby', bubbleId, false));
      } else {
        /** @type {Array<[string, string|null]>} */
        const before = ['aria-haspopup', 'aria-expanded', 'aria-controls'].map((name) => [
          name,
          target.getAttribute(name),
        ]);
        target.setAttribute('aria-haspopup', 'dialog');
        target.setAttribute('aria-expanded', 'false');
        target.setAttribute('aria-controls', bubbleId);
        ctx.onDestroy(() => {
          for (const [name, value] of before) {
            if (value === null) target.removeAttribute(name);
            else target.setAttribute(name, value);
          }
        });
      }
      if (hover && !manual) {
        ctx.onDom(target, 'mouseenter', () => actions.show(delay()));
        ctx.onDom(target, 'mouseleave', () => actions.leave());
        ctx.onDom(target, 'focusin', () => actions.show());
        ctx.onDom(target, 'focusout', () => actions.hide('blur'));
      } else if (!manual) {
        ctx.onDom(target, 'click', () => actions.toggle());
      }
    }

    return {
      actions,
      onUpdate: () => {
        if (ctx.get().open && (ctx.options.disabled === true || empty())) actions.hide('api');
      },
      afterRender: (root, state) => {
        if (!state.open) return;
        position();
        const node = bubble();
        if (trapped && node && releaseTrap === noop) {
          releaseTrap = ctx.focusTrap(node, {
            returnFocus: target,
            onEscape: (event) => {
              event.preventDefault();
              actions.hide('escape');
            },
          });
        }
      },
      view: (state, act, { h: el, t, cls, icon, options: o }) => {
        const body =
          kind === 'tooltip'
            ? o.text
            : state.open || hover
              ? typeof o.content === 'function'
                ? o.content({ close: () => act.hide('api') })
                : o.content
              : null;
        return el(
          'div',
          {
            id: bubbleId,
            class: cls('bubble', { open: state.open }),
            role: hover ? 'tooltip' : 'dialog',
            'aria-label': hover ? null : o.label || t('components.primitives.popoverLabel'),
            hidden: !state.open,
            onMouseEnter: act.stay,
            onMouseLeave: act.leave,
          },
          el('div', { class: cls('content') }, body),
          !hover && o.showClose === true
            ? el(
                'button',
                {
                  type: 'button',
                  class: cls('close'),
                  'aria-label': t('ui.close'),
                  onClick: () => act.hide('close'),
                },
                icon('close')
              )
            : null,
          el('span', { class: cls('arrow'), 'aria-hidden': 'true' })
        );
      },
    };
  });
}

/**
 * Tooltip for an element of the host: a `role="tooltip"` bubble in the ui's portal that describes
 * `el` (`aria-describedby`), shows on hover (after `delayMs`, default 300) and on keyboard focus
 * (at once), and goes on pointer leave, blur or Escape (which closes the tooltip only, not a
 * dialog it is shown in); the pointer may move onto the bubble itself. It is placed on the `placement` side (`'top'` by default; `'bottom'`, `'start'`, `'end'`;
 * logical, so start / end follow the text direction) and flips to the opposite side when it does
 * not fit. State: `{ open }`; `show()` / `hide()`; `update({ text })` changes the text.
 * `destroy()` takes the listeners and the description off the element. Effects: dom (portal,
 * `aria-describedby` on `el`) · listeners · timer.
 * @param {UI} ui
 * @param {Element|string|null} el  The element described (`null`: headless).
 * @param {string} text
 * @param {{ placement?: 'top'|'bottom'|'start'|'end', align?: 'start'|'center'|'end', delayMs?: number, hideDelayMs?: number, gap?: number, disabled?: boolean, trigger?: 'hover'|'manual', container?: Element|string }} [options]
 *   `trigger: 'manual'` leaves showing and hiding to `show()` / `hide()`; `container` is where
 *   the bubble is rendered (default: the ui's portal).
 * @returns {Handle & { show: (delayMs?: number) => void, hide: () => void }}
 * @throws {ConfigError} on a bad ui or an anchor that is not an element · {ValidationError} when
 *   the selector matches nothing
 */
export function tooltip(ui, el, text, options = {}) {
  prime(ui, 'tooltip');
  const o = isObject(options) ? options : {};
  return /** @type {any} */ (buildFloating(ui, 'tooltip', el, { ...o, text }));
}

/**
 * Popover for an element of the host: richer content than a tooltip (text, a virtual node, a DOM
 * node or a function returning one) in a bubble in the ui's portal, placed like a tooltip
 * (`placement` defaults to `'bottom'`, aligned to the start edge) with the same flipping. By
 * default a click on `el` toggles it: `el` gets `aria-haspopup`, `aria-expanded` and
 * `aria-controls`, the bubble is a `role="dialog"` that takes the focus while open, and Escape or
 * a click outside closes it and gives the focus back. With `trigger: 'hover'` it behaves like a
 * tooltip instead (hover and focus, `aria-describedby`, Escape). State: `{ open }`; `show()`,
 * `hide()`, `toggle()`; `update({ content })`. Effects: dom (portal, ARIA attributes on `el`) ·
 * listeners · timer · focus.
 * @param {UI} ui
 * @param {Element|string|null} el  The element the popover belongs to (`null`: headless).
 * @param {VChild|((api: { close: () => void }) => VChild)} content
 * @param {{ trigger?: 'click'|'hover'|'manual', placement?: 'top'|'bottom'|'start'|'end', align?: 'start'|'center'|'end', label?: string, showClose?: boolean, trapFocus?: boolean, delayMs?: number, hideDelayMs?: number, gap?: number, disabled?: boolean, onOpen?: () => void, onClose?: (reason: string) => void, container?: Element|string }} [options]
 *   `label` names the dialog (default "More information"); `trapFocus: false` leaves the focus
 *   where it is; `container` is where the bubble is rendered (default: the ui's portal).
 * @returns {Handle & { show: () => void, hide: () => void, toggle: () => void }}
 * @throws {ConfigError|ValidationError} as `tooltip`
 */
export function popover(ui, el, content, options = {}) {
  prime(ui, 'popover');
  const o = isObject(options) ? options : {};
  return /** @type {any} */ (buildFloating(ui, 'popover', el, { ...o, content }));
}

// ── form atoms ──────────────────────────────────────────────────────────────────────────────────

const CONTROL_TAGS = Object.freeze(['input', 'select', 'textarea']);
const GROUP_ROLES = Object.freeze(['group', 'radiogroup']);

/**
 * Rebuild a virtual tree with new props on the one node `pick` chooses (depth first, document
 * order); everything else is shared with the original.
 * @param {unknown} node @param {(node: VNode) => boolean} pick @param {(node: VNode) => Record<string, any>} patch
 * @returns {VNode|null} the new tree, or `null` when no node was picked
 */
function patchVNode(node, pick, patch) {
  if (!isVNode(node) || typeof node.tag !== 'string') return null;
  if (pick(node)) return h(node.tag, { ...patch(node), key: node.key }, node.children);
  for (let i = 0; i < node.children.length; i++) {
    const out = patchVNode(node.children[i], pick, patch);
    if (!out) continue;
    const children = node.children.slice();
    children[i] = out;
    return h(node.tag, { ...node.props, key: node.key }, children);
  }
  return null;
}

/**
 * A labelled form row: the label, the control, an optional hint and the error message, wired up
 * for assistive technology. `input` is a virtual node (a plain `h('input')` or one of the atoms
 * below) or a DOM node (a nested builder's `el`). In a virtual node the control is found by itself
 * (the element an atom marks, else the first `input` / `select` / `textarea` or `role="group"` /
 * `"radiogroup"`) and gets what it needs: an `id` for the `<label for>` (a group is labelled with
 * `aria-labelledby` instead), `aria-describedby` for hint and error, `aria-invalid` when there is
 * an error and `required` / `aria-required`. A DOM node is wrapped in a labelled group. The error
 * is a `role="alert"`, so it is announced when it appears. A pure atom: pass `id` (from
 * `helpers.id(name)`) so the ids stay the same from one render to the next. Effects: none.
 * @param {UI} ui
 * @param {{ label?: VChild, input?: VChild, hint?: VChild, error?: VChild|boolean|ValidationIssue, required?: boolean, optional?: boolean, id?: string }} [options]
 *   `error`: the message (a validation issue is shown by its `message`, an error object by its
 *   `toUserMessage` copy); `true` marks the field invalid without one. `optional` adds
 *   "(Optional)".
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function formField(ui, options = {}) {
  prime(ui, 'formField');
  const o = isObject(options) ? options : {};
  const hasError = present(o.error);
  // a validation issue is shown by its message; something thrown by its user-safe copy, never by
  // its own (possibly server-written) text
  const thrown = isSdkError(o.error) || o.error instanceof Error;
  const issue =
    !thrown && isObject(o.error) && !isVNode(o.error) && !isDomNode(o.error) ? o.error : null;
  const errorText =
    o.error === true
      ? null
      : thrown
        ? toUserMessage(isSdkError(o.error) ? o.error : wrap(o.error), ui.t).message
        : issue
          ? issue.message
          : o.error;
  const required = o.required === true;
  let base = typeof o.id === 'string' && o.id ? o.id : '';
  let controlId = '';
  let grouped = false;

  /** @param {VNode} node @returns {Record<string, any>} the control's props with the wiring added */
  const wire = (node) => {
    const props = { ...node.props };
    const tag = String(node.tag).toLowerCase();
    grouped = !CONTROL_TAGS.includes(tag);
    if (!base) base = typeof props.id === 'string' && props.id ? props.id : ui.id('field');
    if (grouped) {
      if (present(o.label)) {
        props['aria-labelledby'] = idList(props['aria-labelledby'], `${base}-label`);
        delete props['aria-label'];
      }
      if (required) props['aria-required'] = 'true';
    } else {
      controlId = typeof props.id === 'string' && props.id ? props.id : base;
      props.id = controlId;
      // the visible label names the control now
      if (present(o.label)) delete props['aria-label'];
      if (required) props.required = true;
    }
    props['aria-describedby'] = idList(
      props['aria-describedby'],
      present(o.hint) ? `${base}-hint` : null,
      hasError && present(errorText) ? `${base}-error` : null
    );
    if (hasError) props['aria-invalid'] = 'true';
    return props;
  };

  /** @type {VChild} */
  let control;
  const marked = patchVNode(o.input, (node) => hasOwn.call(node.props, CONTROL_ATTR), wire);
  const found =
    marked ||
    patchVNode(
      o.input,
      (node) =>
        CONTROL_TAGS.includes(String(node.tag).toLowerCase()) ||
        GROUP_ROLES.includes(node.props.role),
      wire
    );
  if (found) {
    control = found;
  } else {
    // a DOM node (or markup without a control): the row itself becomes the labelled group
    if (!base) base = ui.id('field');
    grouped = true;
    control = h(
      'div',
      {
        class: ui.cls('form-field', 'group'),
        role: 'group',
        'aria-labelledby': present(o.label) ? `${base}-label` : null,
        'aria-describedby': idList(
          present(o.hint) ? `${base}-hint` : null,
          hasError && present(errorText) ? `${base}-error` : null
        ),
      },
      o.input
    );
  }

  const labelBody = [
    o.label,
    required
      ? h('span', { class: ui.cls('form-field', 'required'), 'aria-hidden': 'true' }, ' *')
      : null,
    !required && o.optional === true
      ? h('span', { class: ui.cls('form-field', 'optional') }, ` (${ui.t('ui.optional')})`)
      : null,
  ];
  return h(
    'div',
    { class: ui.cls('form-field', null, { invalid: hasError, required }) },
    present(o.label)
      ? grouped
        ? h('span', { id: `${base}-label`, class: ui.cls('form-field', 'label') }, labelBody)
        : h(
            'label',
            { id: `${base}-label`, class: ui.cls('form-field', 'label'), for: controlId },
            labelBody
          )
      : null,
    h('div', { class: ui.cls('form-field', 'control') }, control),
    present(o.hint)
      ? h('p', { key: 'hint', id: `${base}-hint`, class: ui.cls('form-field', 'hint') }, o.hint)
      : null,
    hasError && present(errorText)
      ? h(
          'p',
          {
            key: 'error',
            id: `${base}-error`,
            class: ui.cls('form-field', 'error'),
            role: 'alert',
          },
          ui.icon('error', { size: '1em' }),
          ' ',
          errorText
        )
      : null
  );
}

/**
 * The ARIA and form attributes every control atom takes from its options.
 * @param {Record<string, any>} o
 * @returns {Record<string, any>}
 */
function controlProps(o) {
  return {
    id: typeof o.id === 'string' && o.id ? o.id : null,
    name: typeof o.name === 'string' && o.name ? o.name : null,
    disabled: o.disabled === true,
    required: o.required === true,
    'aria-label': typeof o.label === 'string' && o.label ? o.label : null,
    'aria-invalid': o.invalid === true ? 'true' : null,
    'aria-describedby': typeof o.describedBy === 'string' && o.describedBy ? o.describedBy : null,
    [CONTROL_ATTR]: '',
  };
}

/**
 * Native select. `options` are strings or `{ value, label, disabled?, group? }` (entries sharing
 * a `group` become an `<optgroup>`); `placeholder` adds an empty first choice. Controlled:
 * `value` is what is selected, `onChange(value, event, option)` receives the option's own value
 * (not its string form). Name it with `formField` or `label`. A pure atom. Effects: none.
 * @param {UI} ui
 * @param {{ options?: Array<string|number|{ value: any, label?: VChild, disabled?: boolean, group?: string }>, value?: any, onChange?: (value: any, event: Event, option: any) => void, placeholder?: string, id?: string, name?: string, label?: string, disabled?: boolean, required?: boolean, invalid?: boolean, describedBy?: string, autocomplete?: string }} [options]
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function select(ui, options = {}) {
  prime(ui, 'select');
  const o = isObject(options) ? options : {};
  const entries = toList(o.options)
    .filter((entry) => entry !== null && entry !== undefined)
    .map((entry) => (isObject(entry) ? entry : { value: entry, label: String(entry) }));
  /** @param {any} entry */
  const option = (entry) =>
    h(
      'option',
      {
        key: `o-${String(entry.value)}`,
        value: String(entry.value),
        disabled: entry.disabled === true,
      },
      present(entry.label) ? entry.label : String(entry.value)
    );
  // entries sharing a group sit together, where the first of them stands
  /** @type {Array<{ group: string|null, members: any[] }>} */
  const sections = [];
  for (const entry of entries) {
    const group = typeof entry.group === 'string' && entry.group ? entry.group : null;
    const section = group ? sections.find((s) => s.group === group) : null;
    if (section) section.members.push(entry);
    else sections.push({ group, members: [entry] });
  }
  const children = sections.map((section) =>
    section.group
      ? h(
          'optgroup',
          { key: `g-${section.group}`, label: section.group },
          section.members.map(option)
        )
      : option(section.members[0])
  );
  const value = o.value === undefined || o.value === null ? '' : String(o.value);
  return h(
    'span',
    {
      class: ui.cls('select', null, { invalid: o.invalid === true, disabled: o.disabled === true }),
    },
    h(
      'select',
      {
        ...controlProps(o),
        class: ui.cls('select', 'control'),
        autocomplete: o.autocomplete || null,
        value,
        onChange: (/** @type {any} */ event) => {
          const picked = entries.find((entry) => String(entry.value) === event.target.value);
          invoke(o.onChange, picked ? picked.value : event.target.value, event, picked || null);
        },
      },
      present(o.placeholder)
        ? h(
            'option',
            { key: 'placeholder', value: '', disabled: o.required === true },
            o.placeholder
          )
        : null,
      children
    ),
    ui.icon('chevron-down', { class: ui.cls('select', 'icon') })
  );
}

/**
 * Native checkbox with its label (`variant: 'switch'` exposes it as a switch). Controlled:
 * `checked` is the state, `onChange(checked, event)` reports a click. The label may hold markup
 * (a link to the terms). A pure atom. Effects: none.
 * @param {UI} ui
 * @param {{ label?: VChild, checked?: boolean, indeterminate?: boolean, onChange?: (checked: boolean, event: Event) => void, hint?: VChild, variant?: 'checkbox'|'switch', value?: string, id?: string, name?: string, disabled?: boolean, required?: boolean, invalid?: boolean, describedBy?: string }} [options]
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function checkbox(ui, options = {}) {
  prime(ui, 'checkbox');
  const o = isObject(options) ? options : {};
  const checked = o.checked === true;
  const asSwitch = o.variant === 'switch';
  return h(
    'label',
    {
      class: ui.cls('checkbox', null, {
        checked,
        switch: asSwitch,
        invalid: o.invalid === true,
        disabled: o.disabled === true,
      }),
    },
    h('input', {
      ...controlProps({ ...o, label: null }),
      ...(typeof o.value === 'string' ? { value: o.value } : null),
      type: 'checkbox',
      class: ui.cls('checkbox', 'input'),
      role: asSwitch ? 'switch' : null,
      checked,
      indeterminate: o.indeterminate === true,
      onChange: (/** @type {any} */ event) =>
        invoke(o.onChange, event.target.checked === true, event),
    }),
    h(
      'span',
      { class: ui.cls('checkbox', 'text') },
      h('span', { class: ui.cls('checkbox', 'label') }, o.label),
      present(o.hint) ? ' ' : null,
      present(o.hint) ? h('span', { class: ui.cls('checkbox', 'hint') }, o.hint) : null
    )
  );
}

/**
 * Radio group following the ARIA radio group pattern on native radios: a `fieldset` with
 * `role="radiogroup"` and its `legend`, one tab stop, Arrow keys move the focus and the selection
 * (Left / Right swap in right-to-left, the ends wrap around, disabled options are skipped), Space
 * selects. Controlled: `value` is the selected option, `onChange(value, event)` reports a new
 * one. `options` are strings or `{ value, label, hint?, disabled? }`. A pure atom. Effects: none.
 * @param {UI} ui
 * @param {{ options?: Array<string|{ value: any, label?: VChild, hint?: VChild, disabled?: boolean }>, value?: any, onChange?: (value: any, event: Event) => void, legend?: VChild, label?: string, name?: string, id?: string, orientation?: 'vertical'|'horizontal', disabled?: boolean, required?: boolean, invalid?: boolean, describedBy?: string }} [options]
 *   `legend` is the visible group label (`label` an invisible one); `name` groups the radios
 *   (default: derived from `id`).
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function radioGroup(ui, options = {}) {
  prime(ui, 'radioGroup');
  const o = isObject(options) ? options : {};
  const entries = toList(o.options)
    .filter((entry) => entry !== null && entry !== undefined)
    .map((entry) => (isObject(entry) ? entry : { value: entry, label: String(entry) }));
  const id = typeof o.id === 'string' && o.id ? o.id : null;
  const name = typeof o.name === 'string' && o.name ? o.name : id ? `${id}-radio` : ui.id('radio');
  const horizontal = o.orientation === 'horizontal';
  const off = o.disabled === true;
  const wanted = o.value === undefined || o.value === null ? null : String(o.value);
  const selected = entries.findIndex((entry) => String(entry.value) === wanted);
  // one tab stop: the checked radio, else the first that can be checked
  const stop = selected !== -1 ? selected : rove(off ? [] : entries, -1, 'first');
  /** @param {any} event */
  const onKeyDown = (event) => {
    const group = event.currentTarget;
    const from = eventIndex(event, 'input[type="radio"]');
    if (from === -1 || !group || event.altKey || event.ctrlKey || event.metaKey) return;
    const rtl = ui.direction(group) === 'rtl';
    const key = event.key;
    /** @type {'next'|'prev'|null} */
    let to = null;
    if (key === 'ArrowDown' || key === (rtl ? 'ArrowLeft' : 'ArrowRight')) to = 'next';
    else if (key === 'ArrowUp' || key === (rtl ? 'ArrowRight' : 'ArrowLeft')) to = 'prev';
    if (!to) return;
    const index = rove(entries, from, to);
    if (index === -1) return;
    event.preventDefault();
    const field = group.querySelectorAll('input[type="radio"]')[index];
    if (field) field.focus();
    if (index !== selected) invoke(o.onChange, entries[index].value, event);
  };
  return h(
    'fieldset',
    {
      id,
      class: ui.cls('radio-group', null, { horizontal, invalid: o.invalid === true }),
      role: 'radiogroup',
      disabled: off,
      'aria-label': typeof o.label === 'string' && o.label && !present(o.legend) ? o.label : null,
      'aria-required': o.required === true ? 'true' : null,
      'aria-invalid': o.invalid === true ? 'true' : null,
      'aria-describedby': typeof o.describedBy === 'string' && o.describedBy ? o.describedBy : null,
      'aria-orientation': horizontal ? 'horizontal' : null,
      [CONTROL_ATTR]: '',
      onKeyDown,
    },
    present(o.legend) ? h('legend', { class: ui.cls('radio-group', 'legend') }, o.legend) : null,
    entries.map((entry, index) => {
      const checked = index === selected;
      return h(
        'label',
        {
          key: `r-${String(entry.value)}`,
          class: ui.cls('radio-group', 'option', {
            checked,
            disabled: off || entry.disabled === true,
          }),
        },
        h('input', {
          type: 'radio',
          class: ui.cls('radio-group', 'input'),
          name,
          value: String(entry.value),
          checked,
          disabled: entry.disabled === true,
          tabindex: index === stop ? 0 : -1,
          'data-index': index,
          onChange: (/** @type {any} */ event) => {
            if (event.target.checked && index !== selected) invoke(o.onChange, entry.value, event);
          },
        }),
        h(
          'span',
          { class: ui.cls('radio-group', 'text') },
          h(
            'span',
            { class: ui.cls('radio-group', 'label') },
            present(entry.label) ? entry.label : String(entry.value)
          ),
          present(entry.hint) ? ' ' : null,
          present(entry.hint)
            ? h('span', { class: ui.cls('radio-group', 'hint') }, entry.hint)
            : null
        )
      );
    })
  );
}

/**
 * The issue a host's `validate` hook reports for a value the atom itself found valid, if any. The
 * hook returns a translated message, or `{ code?, message }`; anything else means "fine".
 * @param {Record<string, any>} o @param {string} path @param {string} value
 * @returns {ValidationIssue|null}
 */
function hookIssue(o, path, value) {
  if (typeof o.validate !== 'function') return null;
  const out = o.validate(value);
  if (typeof out === 'string' && out) return { path, code: 'custom', message: out };
  if (isObject(out) && typeof out.message === 'string' && out.message) {
    const code = typeof out.code === 'string' && out.code ? out.code : 'custom';
    return { path, code, message: out.message };
  }
  return null;
}

/** @param {unknown} text @returns {string} the ASCII digits of a text (other scripts' digits included) */
function digitsOf(text) {
  let out = '';
  for (const char of String(text === null || text === undefined ? '' : text)) {
    const code = /** @type {number} */ (char.codePointAt(0));
    if (code >= 0x30 && code <= 0x39) out += char;
    // Arabic-Indic, Extended Arabic-Indic and Devanagari digits, as typed on those keyboards
    else if (code >= 0x660 && code <= 0x669) out += String(code - 0x660);
    else if (code >= 0x6f0 && code <= 0x6f9) out += String(code - 0x6f0);
    else if (code >= 0x966 && code <= 0x96f) out += String(code - 0x966);
  }
  return out;
}

/**
 * Calling codes of numbering plans without a trunk prefix whose national numbers may begin with a
 * zero that belongs to the number and is dialled from abroad too: Italy and the Vatican (39), San
 * Marino (378), Côte d'Ivoire (225), Benin (229), the Republic of the Congo (242).
 */
const KEEPS_LEADING_ZERO = Object.freeze(['39', '378', '225', '229', '242']);

/**
 * A phone number written in international form, as `+` and whatever follows: one that starts with
 * `+`, or with the international call prefix `00` (no national number starts with two zeros).
 * @param {unknown} text
 * @returns {string|null} `null` for a national number
 */
function internationalForm(text) {
  const source = String(text === null || text === undefined ? '' : text).trim();
  if (source.startsWith('+')) return source;
  return digitsOf(source.slice(0, 2)) === '00' ? `+${source.slice(2)}` : null;
}

/**
 * The country list of a phone input, cleaned up: `{ code, dial, name, trunk }`.
 * @param {unknown} countries
 * @returns {Array<{ code: string, dial: string, name: string, trunk: string }>}
 */
function dialCodes(countries) {
  /** @type {Array<{ code: string, dial: string, name: string, trunk: string }>} */
  const out = [];
  for (const entry of toList(countries)) {
    if (!isObject(entry)) continue;
    const dial = digitsOf(entry.dialCode === undefined ? entry.dial : entry.dialCode);
    const code = typeof entry.code === 'string' ? entry.code.trim().toUpperCase() : '';
    if (!dial || !code || out.some((c) => c.code === code)) continue;
    out.push({
      code,
      dial,
      name: typeof entry.name === 'string' && entry.name ? entry.name : code,
      trunk:
        typeof entry.trunkPrefix === 'string'
          ? digitsOf(entry.trunkPrefix)
          : KEEPS_LEADING_ZERO.includes(dial)
            ? ''
            : '0',
    });
  }
  return out;
}

/**
 * Phone number input: a select of country calling codes (the list is passed in) and a `tel` field
 * for the national number. Controlled: `value` is an E.164 number (`+919876543210`, split by the
 * longest matching calling code, `country` deciding between countries that share one), the
 * domain's `Phone` (`{ countryCode, number }`) or the national number as typed;
 * `onChange(e164, detail)` reports every edit with `detail = { country, dialCode, national, e164,
 * phone, valid, issues }`, `phone` being the same number as a `Phone`: keep `detail.country` next
 * to the value and pass both back. The E.164 form is `+`, the calling code and the national digits
 * without the trunk prefix (`0`; none for the calling codes where a leading zero belongs to the
 * number, such as Italy's +39; `trunkPrefix` on the country entry says otherwise); it is `''`
 * while there is no national number. `issues` holds what is wrong, with translated messages:
 * `required`, `phone` (not a possible E.164 number) or what the `validate` hook returns for a
 * number that passed; `valid` means there is none. A number typed or pasted in international form
 * (`+44 20 …`, `0044 20 …`) selects its country. One whose calling code is not in the list is
 * never put under another country's code: it stays in the field as it is, is reported as
 * `+<digits>` with a `phone` issue, and a `Phone` value with such a code is shown the same way.
 * A pure atom. Effects: none.
 * @param {UI} ui
 * @param {{ countries?: Array<{ code: string, dialCode: string, name?: string, trunkPrefix?: string }>, value?: string|{ countryCode: string, number: string }, country?: string, onChange?: (e164: string, detail: { country: string, dialCode: string, national: string, e164: string, phone: { countryCode: string, number: string }, valid: boolean, issues: ValidationIssue[] }) => void, validate?: (e164: string) => string|{ code?: string, message: string }|null|undefined|void, id?: string, name?: string, label?: string, placeholder?: string, disabled?: boolean, required?: boolean, invalid?: boolean, describedBy?: string }} [options]
 *   `country` is the ISO code of the selected country (default: the first of the list).
 *   `validate` is the host's own check of a possible number: it returns a translated message (or
 *   `{ code, message }`) to reject it.
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function phoneInput(ui, options = {}) {
  prime(ui, 'phoneInput');
  const o = isObject(options) ? options : {};
  const countries = dialCodes(o.countries);
  const phone = isObject(o.value) ? o.value : null;
  const raw = typeof o.value === 'string' ? o.value : '';
  const wanted = typeof o.country === 'string' ? o.country.trim().toUpperCase() : '';
  /**
   * A number in international form, split at its calling code.
   * @param {string} text
   * @returns {{ country: any, national: string, digits: string }|null} `null` for a national
   *   number; `country: null` when no country of the list has the calling code
   */
  const split = (text) => {
    const international = internationalForm(text);
    if (international === null) return null;
    const digits = digitsOf(international);
    const preferred = countries.find((c) => c.code === wanted && digits.startsWith(c.dial));
    const match =
      preferred ||
      countries
        .filter((c) => digits.startsWith(c.dial))
        .sort((a, b) => b.dial.length - a.dial.length)[0];
    return match
      ? { country: match, national: digits.slice(match.dial.length), digits }
      : { country: null, national: '', digits };
  };
  /** @param {Record<string, any>} value @returns {{ country: any, national: string }} a `Phone`, placed in the list */
  const fromPhone = (value) => {
    const dial = digitsOf(value.countryCode);
    const number = value.number === null || value.number === undefined ? '' : String(value.number);
    const country =
      countries.find((c) => c.code === wanted && c.dial === dial) ||
      countries.find((c) => c.dial === dial) ||
      null;
    // a calling code the list does not have stays in front of its number
    return { country, national: !country && dial ? `+${dial}${number}` : number };
  };
  const given = phone ? null : split(raw);
  const parsed = phone ? fromPhone(phone) : given && given.country ? given : null;
  const current =
    (parsed && parsed.country) || countries.find((c) => c.code === wanted) || countries[0] || null;
  const national = parsed ? parsed.national : raw;

  /** @param {any} country @param {string} text @param {any} event */
  const report = (country, text, event) => {
    const international = split(text);
    // international, but to a calling code the list does not have (or one not typed to its end)
    const unresolved = !!international && !international.country;
    const chosen = international && international.country ? international.country : country;
    const typed = international && international.country ? international.national : text;
    let digits = unresolved ? international.digits : digitsOf(typed);
    // the trunk prefix goes: `098…`, and the `(0)` of `+44 (0)20 …`; any other prefix is only
    // taken off a national number (after a calling code the same digit starts the number itself)
    if (
      !unresolved &&
      chosen &&
      chosen.trunk &&
      digits.startsWith(chosen.trunk) &&
      (!international || /^0+$/.test(chosen.trunk))
    ) {
      digits = digits.slice(chosen.trunk.length);
    }
    const e164 = unresolved ? `+${digits}` : chosen && digits ? `+${chosen.dial}${digits}` : '';
    /** @type {ValidationIssue[]} */
    const issues = [];
    const path = typeof o.name === 'string' && o.name ? o.name : 'phone';
    if (unresolved) {
      issues.push({ path, code: 'phone', message: ui.t('validation.phone') });
    } else if (!digits) {
      if (o.required === true) {
        issues.push({ path, code: 'required', message: ui.t('validation.required') });
      }
    } else if (!e164 || !isPhone(e164)) {
      issues.push({ path, code: 'phone', message: ui.t('validation.phone') });
    } else {
      const extra = hookIssue(o, path, e164);
      if (extra) issues.push(extra);
    }
    invoke(
      o.onChange,
      e164,
      {
        country: chosen ? chosen.code : '',
        dialCode: chosen ? `+${chosen.dial}` : '',
        national: typed,
        e164,
        // without a calling code of the list the number is kept whole, so nothing reads it as a
        // national number of the selected country
        phone: unresolved
          ? { countryCode: '', number: e164 }
          : { countryCode: chosen ? `+${chosen.dial}` : '', number: digits },
        valid: issues.length === 0,
        issues,
      },
      event
    );
  };

  const base = controlProps(o);
  return h(
    'div',
    {
      class: ui.cls('phone-input', null, {
        invalid: o.invalid === true,
        disabled: o.disabled === true,
      }),
      role: 'group',
    },
    h(
      'select',
      {
        class: ui.cls('phone-input', 'country'),
        'aria-label': ui.t('components.primitives.phoneCountry'),
        autocomplete: 'tel-country-code',
        disabled: o.disabled === true,
        value: current ? current.code : '',
        onChange: (/** @type {any} */ event) =>
          report(countries.find((c) => c.code === event.target.value) || current, national, event),
      },
      countries.map((c) => h('option', { key: c.code, value: c.code }, `${c.name} (+${c.dial})`))
    ),
    h('input', {
      ...base,
      'aria-label': base['aria-label'] || (base.id ? null : ui.t('ui.phone')),
      type: 'tel',
      class: ui.cls('phone-input', 'number'),
      inputmode: 'tel',
      autocomplete: 'tel-national',
      placeholder: typeof o.placeholder === 'string' ? o.placeholder : null,
      value: national,
      onInput: (/** @type {any} */ event) => report(current, event.target.value, event),
    })
  );
}

/**
 * One-time-code input: `length` single-character fields that behave as one. Typing a digit moves
 * on to the next field, Backspace in an empty field goes back and clears, Arrow keys, Home and
 * End move, a pasted (or autofilled: the first field is `autocomplete="one-time-code"`) code is
 * spread over the fields; the keypad is numeric (`inputmode="numeric"`). Controlled: `value` is
 * the code so far, `onChange(value, { complete, valid, issues })` reports every edit and
 * `onComplete(value)` the moment the last field is filled; a complete code goes through the
 * `validate` hook, whose message (if any) is the one issue. `type: 'alphanumeric'` also takes
 * letters. The fields always run left to right. A pure atom. Effects: none (its handlers move the
 * focus between its fields).
 * @param {UI} ui
 * @param {{ length?: number, value?: string, onChange?: (value: string, detail: { complete: boolean, valid: boolean, issues: ValidationIssue[] }) => void, onComplete?: (value: string) => void, validate?: (code: string) => string|{ code?: string, message: string }|null|undefined|void, type?: 'numeric'|'alphanumeric', mask?: boolean, id?: string, name?: string, label?: string, disabled?: boolean, invalid?: boolean, describedBy?: string }} [options]
 *   `length` defaults to 6 (1 to 12); `mask` hides the characters like a password.
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function otpInput(ui, options = {}) {
  prime(ui, 'otpInput');
  const o = isObject(options) ? options : {};
  const length = clamp(Math.floor(Number(o.length)) || 6, 1, 12);
  const letters = o.type === 'alphanumeric';
  /** @param {unknown} text @returns {string} the characters a code may hold */
  const clean = (text) =>
    letters
      ? String(text === null || text === undefined ? '' : text).replace(/[^0-9a-z]/gi, '')
      : digitsOf(text);
  const value = clean(o.value).slice(0, length);

  /** @param {any} event @param {number} index */
  const focusCell = (event, index) => {
    const group =
      event.target && event.target.closest ? event.target.closest('[role="group"]') : null;
    const cell = group ? group.querySelectorAll('input')[clamp(index, 0, length - 1)] : null;
    if (!cell) return;
    cell.focus();
    if (typeof cell.select === 'function') cell.select();
  };
  /** @param {string} next @param {any} event @param {number} focus */
  const commit = (next, event, focus) => {
    const code = next.slice(0, length);
    focusCell(event, focus);
    if (code === value) return;
    const complete = code.length === length;
    const path = typeof o.name === 'string' && o.name ? o.name : 'code';
    const extra = complete ? hookIssue(o, path, code) : null;
    invoke(
      o.onChange,
      code,
      { complete, valid: complete && !extra, issues: extra ? [extra] : [] },
      event
    );
    if (complete) invoke(o.onComplete, code);
  };
  /**
   * Put `typed` into the code from the field at `index` on (never leaving a gap before it).
   * @param {number} index @param {string} typed @param {any} event
   * @returns {string} the code afterwards
   */
  const fill = (index, typed, event) => {
    const at = Math.min(index, value.length);
    const next = (value.slice(0, at) + typed + value.slice(at + typed.length)).slice(0, length);
    commit(next, event, at + typed.length);
    return next;
  };

  /** @param {number} index @param {any} event */
  const onInput = (index, event) => {
    const field = event.target;
    const before = value[index] || '';
    let typed = clean(field.value);
    // a second character typed into a filled field replaces the first one
    if (before && typed.length === 2) typed = typed[0] === before ? typed[1] : typed[0];
    let next = value;
    if (typed) {
      next = fill(index, typed, event);
    } else if (field.value === '' && before) {
      next = value.slice(0, index) + value.slice(index + 1);
      commit(next, event, index);
    }
    // the field shows its one character of the code at once, whatever was typed or pasted into
    // it (the render that follows a change brings the other fields in step)
    const shown = next[index] || '';
    if (field.value !== shown) field.value = shown;
  };
  /** @param {number} index @param {any} event */
  const onKeyDown = (index, event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key;
    if (key === 'Backspace' && !value[index] && index > 0) {
      event.preventDefault();
      commit(value.slice(0, index - 1) + value.slice(index), event, index - 1);
    } else if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End') {
      event.preventDefault();
      const last = Math.min(value.length, length - 1);
      focusCell(
        event,
        key === 'Home' ? 0 : key === 'End' ? last : index + (key === 'ArrowLeft' ? -1 : 1)
      );
    }
  };
  /**
   * Backspace as touch keyboards report it (no usable `keydown`): in an empty field it takes the
   * digit before, like the key does.
   * @param {number} index @param {any} event
   */
  const onBeforeInput = (index, event) => {
    if (event.inputType !== 'deleteContentBackward' || value[index] || index === 0) return;
    event.preventDefault();
    commit(value.slice(0, index - 1) + value.slice(index), event, index - 1);
  };
  /** @param {any} event */
  const onPaste = (event) => {
    const data = event.clipboardData;
    const pasted = clean(data && typeof data.getData === 'function' ? data.getData('text') : '');
    if (!pasted) return;
    event.preventDefault();
    const index = eventIndex(event, 'input');
    // a whole code replaces what is there; a part of one goes in at the field it was pasted into
    if (pasted.length >= length) commit(pasted, event, length - 1);
    else fill(index === -1 ? 0 : index, pasted, event);
  };

  /** @type {VNode[]} */
  const cells = [];
  for (let index = 0; index < length; index++) {
    cells.push(
      h('input', {
        key: `cell-${index}`,
        type: o.mask === true ? 'password' : 'text',
        class: ui.cls('otp-input', 'cell', { filled: index < value.length }),
        name: index === 0 && typeof o.name === 'string' && o.name ? o.name : null,
        inputmode: letters ? 'text' : 'numeric',
        pattern: letters ? '[0-9A-Za-z]*' : '[0-9]*',
        autocomplete: index === 0 ? 'one-time-code' : 'off',
        autocapitalize: letters ? 'characters' : null,
        value: value[index] || '',
        disabled: o.disabled === true,
        'aria-label': ui.t('components.primitives.otpDigit', { index: index + 1, total: length }),
        'aria-invalid': o.invalid === true ? 'true' : null,
        'data-index': index,
        onInput: (/** @type {any} */ event) => onInput(index, event),
        onKeyDown: (/** @type {any} */ event) => onKeyDown(index, event),
        onBeforeInput: (/** @type {any} */ event) => onBeforeInput(index, event),
        onFocus: (/** @type {any} */ event) => {
          if (event.target && typeof event.target.select === 'function') event.target.select();
        },
      })
    );
  }
  return h(
    'div',
    {
      id: typeof o.id === 'string' && o.id ? o.id : null,
      class: ui.cls('otp-input', null, { invalid: o.invalid === true }),
      role: 'group',
      dir: 'ltr',
      'aria-label':
        typeof o.label === 'string' && o.label ? o.label : ui.t('components.primitives.otpLabel'),
      'aria-describedby': typeof o.describedBy === 'string' && o.describedBy ? o.describedBy : null,
      [CONTROL_ATTR]: '',
      onPaste,
    },
    cells
  );
}

/**
 * The order and separator dates are typed in for a locale, as a pattern of `DD`, `MM` and `YYYY`
 * (`DD/MM/YYYY`, `MM/DD/YYYY`, `YYYY-MM-DD`, `DD.MM.YYYY`, …).
 * @param {UI} ui @param {unknown} format
 * @returns {{ pattern: string, order: string[], separator: string }}
 */
function datePattern(ui, format) {
  /** @param {string[]} order @param {string} separator */
  const make = (order, separator) => ({ pattern: order.join(separator), order, separator });
  if (typeof format === 'string') {
    const order = format.toUpperCase().match(/DD|MM|YYYY/g) || [];
    const separator = (/[^A-Za-z0-9\s]/.exec(format) || ['/'])[0];
    if (order.length === 3 && new Set(order).size === 3) return make(order, separator);
  }
  try {
    const locale = /** @type {any} */ (ui.client).i18n.getLocale();
    const parts = new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: 'UTC',
    }).formatToParts(new Date(Date.UTC(2026, 10, 22)));
    const names = { day: 'DD', month: 'MM', year: 'YYYY' };
    const order = parts
      .map((part) => /** @type {Record<string, string>} */ (names)[part.type])
      .filter(Boolean);
    const literal = parts.find((part) => part.type === 'literal');
    const separator = (/[^\s\d]/.exec(literal ? literal.value : '') || ['/'])[0];
    if (order.length === 3 && new Set(order).size === 3) return make(order, separator);
  } catch {
    // no Intl, or a locale it rejects: the default below
  }
  return make(['DD', 'MM', 'YYYY'], '/');
}

/**
 * Read a typed date: three groups of digits in the order of the pattern (any separator; a group
 * of four digits in front is the year, as in an ISO date, whatever the pattern), or the same
 * eight digits without separators. Nothing but digits and separators may be there (the year,
 * month and day signs of East Asian dates count as separators): a text with a letter in it is not
 * a date.
 * @param {string} text @param {{ order: string[] }} pattern
 * @returns {string|null} `YYYY-MM-DD` when the text is a real calendar date, else `null`
 */
function parseTypedDate(text, pattern) {
  const source = String(text).trim();
  if (/\p{L}/u.test(source.replace(/[\u5e74\u6708\u65e5]/g, ' '))) return null;
  /** @type {Record<string, string>} */
  const got = {};
  const groups = (source.match(/[0-9\u0660-\u0669\u06f0-\u06f9\u0966-\u096f]+/g) || []).map(
    digitsOf
  );
  if (groups.length === 3) {
    // year first cannot be read any other way (no day or month has four digits)
    const order = groups[0].length === 4 ? ['YYYY', 'MM', 'DD'] : pattern.order;
    order.forEach((name, i) => {
      got[name] = groups[i];
    });
  } else if (groups.length === 1 && groups[0].length === 8) {
    let at = 0;
    for (const name of pattern.order) {
      got[name] = groups[0].slice(at, at + name.length);
      at += name.length;
    }
  } else {
    return null;
  }
  if (!/^\d{4}$/.test(got.YYYY) || !/^\d{1,2}$/.test(got.MM) || !/^\d{1,2}$/.test(got.DD)) {
    return null;
  }
  const year = Number(got.YYYY);
  const month = Number(got.MM);
  const day = Number(got.DD);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > days) return null;
  return `${got.YYYY}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * A `min` / `max` bound as `YYYY-MM-DD`.
 * @param {unknown} bound
 * @returns {string|null}
 */
function dateBound(bound) {
  if (bound instanceof Date && !Number.isNaN(bound.getTime())) {
    const two = (/** @type {number} */ n) => String(n).padStart(2, '0');
    return `${String(bound.getFullYear()).padStart(4, '0')}-${two(bound.getMonth() + 1)}-${two(bound.getDate())}`;
  }
  const match = typeof bound === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(bound.trim()) : null;
  return match ? match[0] : null;
}

/**
 * Date input by typing: a text field (numeric keypad on touch devices) that takes a date in the
 * locale's order, with or without separators (`22/11/2026`, `22112026`) or as an ISO date. It
 * needs no native date picker and validates what was typed: a real calendar date, not before
 * `min`, not after `max`. Controlled: `value` is `YYYY-MM-DD` (shown in the locale's order) or the
 * unfinished text as typed; `onChange(value, detail)` reports every edit with `value` the ISO date
 * once the text is a date (else the text) and `detail = { iso, text, valid, issues }`, the issues
 * carrying translated messages (`required`, `date`, `min`, `max`, or what the `validate` hook
 * returns for a date that passed those); `onCommit` reports the same when the field is left. The field is `aria-invalid` for a complete date outside the range (and
 * with `invalid: true`); the expected format is its placeholder and its description. A pure atom.
 * Effects: none.
 * @param {UI} ui
 * @param {{ min?: string|Date, max?: string|Date, value?: string, onChange?: (value: string, detail: { iso: string|null, text: string, valid: boolean, issues: ValidationIssue[] }) => void, onCommit?: (value: string, detail: { iso: string|null, text: string, valid: boolean, issues: ValidationIssue[] }) => void, validate?: (iso: string) => string|{ code?: string, message: string }|null|undefined|void, format?: string, id?: string, name?: string, label?: string, placeholder?: string, autocomplete?: string, disabled?: boolean, required?: boolean, invalid?: boolean, describedBy?: string }} [options]
 *   `format`: a pattern of `DD`, `MM`, `YYYY` (default: the locale's order). `autocomplete`:
 *   e.g. `'bday'` for a date of birth.
 * @returns {VNode}
 * @throws {ConfigError} on a bad ui
 */
export function dateInput(ui, options = {}) {
  prime(ui, 'dateInput');
  const o = isObject(options) ? options : {};
  const pattern = datePattern(ui, o.format);
  const min = dateBound(o.min);
  const max = dateBound(o.max);
  const path = typeof o.name === 'string' && o.name ? o.name : 'date';

  /**
   * @param {string} text
   * @returns {{ value: string, detail: { iso: string|null, text: string, valid: boolean, issues: ValidationIssue[] } }}
   */
  const check = (text) => {
    const typed = String(text).trim();
    const iso = typed ? parseTypedDate(typed, pattern) : null;
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (!typed) {
      if (o.required === true) {
        issues.push({ path, code: 'required', message: ui.t('validation.required') });
      }
    } else if (!iso) {
      issues.push({ path, code: 'date', message: ui.t('validation.date') });
    } else if (min && iso < min) {
      issues.push({
        path,
        code: 'min',
        message: ui.t('components.primitives.dateMin', { min: ui.fmt.date(min) }),
      });
    } else if (max && iso > max) {
      issues.push({
        path,
        code: 'max',
        message: ui.t('components.primitives.dateMax', { max: ui.fmt.date(max) }),
      });
    } else {
      const extra = hookIssue(o, path, iso);
      if (extra) issues.push(extra);
    }
    return {
      value: iso || typed,
      detail: { iso, text: typed, valid: issues.length === 0, issues },
    };
  };
  /** @param {string} iso @returns {string} the date in the order it is typed in */
  const show = (iso) => {
    const [year, month, day] = iso.split('-');
    const parts = { YYYY: year, MM: month, DD: day };
    return pattern.order
      .map((name) => /** @type {Record<string, string>} */ (parts)[name])
      .join(pattern.separator);
  };

  const given = typeof o.value === 'string' ? o.value : '';
  const isoGiven = /^\d{4}-\d{2}-\d{2}$/.test(given) ? parseTypedDate(given, pattern) : null;
  const display = isoGiven ? show(isoGiven) : given;
  const outOfRange = !!isoGiven && ((!!min && isoGiven < min) || (!!max && isoGiven > max));
  const base = controlProps(o);
  const hintId = base.id ? `${base.id}-format` : ui.id('date-format');
  /** @param {unknown} callback @returns {(event: any) => void} */
  const handler = (callback) => (event) => {
    const { value, detail } = check(event.target.value);
    invoke(callback, value, detail, event);
  };
  return h(
    'span',
    {
      class: ui.cls('date-input', null, {
        invalid: o.invalid === true || outOfRange,
        disabled: o.disabled === true,
      }),
    },
    h('input', {
      ...base,
      type: 'text',
      class: ui.cls('date-input', 'control'),
      inputmode: 'numeric',
      autocomplete: typeof o.autocomplete === 'string' ? o.autocomplete : 'off',
      placeholder: typeof o.placeholder === 'string' ? o.placeholder : pattern.pattern,
      maxlength: 10,
      value: display,
      'aria-invalid': o.invalid === true || outOfRange ? 'true' : null,
      'aria-describedby': idList(base['aria-describedby'], hintId),
      onInput: handler(o.onChange),
      onChange: handler(o.onCommit),
    }),
    // the placeholder shows the format; this says it to assistive technology as well
    h(
      'span',
      { id: hintId, class: [ui.cls('date-input', 'format'), ui.cls('visually-hidden')] },
      ui.t('components.primitives.dateFormat', { format: pattern.pattern })
    )
  );
}

// ── components ──────────────────────────────────────────────────────────────────────────────────

/**
 * Every primitive under its documented name (docs/api/10-ui.md §2): hand the map to `createUI`
 * (`createUI(client, { components })`) and each one becomes `ui.<name>(...args)`.
 * @type {Readonly<Record<string, (ui: UI, ...args: any[]) => any>>}
 */
export const components = Object.freeze({
  modal,
  sheet,
  confirm,
  toast,
  countdown,
  tabs,
  stepper,
  accordion,
  rangeSlider,
  pagination,
  infiniteScroll,
  skeleton,
  loadingOverlay,
  emptyState,
  errorState,
  badge,
  airlineLogo,
  priceText,
  durationText,
  tooltip,
  popover,
  formField,
  select,
  checkbox,
  radioGroup,
  phoneInput,
  otpInput,
  dateInput,
});
