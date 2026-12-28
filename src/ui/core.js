/**
 * Foundation of the optional Wayfarer UI layer (docs/api/10-ui.md "Common contract", §1 and §15;
 * docs/CONTRIBUTING.md §5). It holds the tiny virtual DOM every builder renders through (`h`, the
 * escaping `html` tag, `render` with keyed diffing that keeps focus, selection and scroll of
 * surviving nodes, `bind`), `createUI(client, options)` (i18n with English defaults, formatters,
 * BEM classes, icons, templates, components, theming / direction / density, style injection with a
 * CSP nonce, mounting and teardown), the headless builder contract `createBuilder` (state, actions,
 * events, store / event subscriptions, timers and child handles in a controller that works without
 * a DOM, with the default DOM view as a replaceable layer on top) and the accessibility helpers
 * (`delegate`, `focusTrap`, `tabbable`, `announce`, `portal`, `resolveContainer`, `formatters`,
 * `safeUrl`, `classNames`, `toElement`). It must not import any other UI script (builders are
 * handed in through `options.components`), must only call the public client API
 * (`client.<module>`, `client.store`, `client.events`, `client.i18n`, `client.auth`,
 * `client.payments`, `client.logger`) and the public utils, must not touch `window` / `document`
 * at import time (every DOM access happens inside a function, so importing it in Node is safe),
 * must keep no state at module level beyond the renderer's weak per-node bookkeeping (what a ui
 * or a builder owns lives in it, what a document shares lives on the document), must never set
 * `innerHTML`, create `<script>` elements, write inline event-handler or `style` attributes, use
 * `eval` / `new Function`, or set presentational inline styles (only `--wf-*` tokens and computed
 * geometry go through the CSSOM; the clip of the two screen-reader live regions is the one
 * documented exception), never logs through `console` and never throws anything but the classes
 * of `src/errors/index.js`.
 */

import {
  AbortError,
  ConfigError,
  ValidationError,
  isSdkError,
  toUserMessage,
  wrap,
} from '../errors/index.js';
import { formatMoney } from '../utils/money.js';
import {
  formatDate,
  formatDateRange,
  formatDateTime,
  formatDuration,
  formatTime,
} from '../utils/datetime.js';
import { createI18n } from '../utils/i18n.js';
import { shallowEqual } from '../utils/object.js';

/** @typedef {import('../core/client.js').OtaClient} OtaClient */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').ValidationResult} ValidationResult */
/** @typedef {import('../errors/index.js').SdkError} SdkError */

// ── types ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Anything accepted as a child by `h`, `html` and `render`: text (strings, numbers), virtual
 * nodes, real DOM nodes (placed as they are and never looked into: this is how a nested builder's
 * `handle.el` or a gateway-hosted element is embedded), arrays of those (flattened) and
 * `null` / `undefined` / booleans (skipped, so `cond && h(...)` works). Plain objects and functions
 * are never rendered.
 * @typedef {string|number|bigint|boolean|null|undefined|VNode|Node|Array<any>} VChild
 */

/**
 * Props of a virtual element.
 * - `key`: identity among siblings for the keyed diff (string or number; `1` and `'1'` are the
 *   same key). Give one to every item of a list and to siblings that come and go, so that focus,
 *   typed text and scroll stay with the element they belong to.
 * - `ref`: `(el | null) => void`, called with the element once it exists and with `null` when it
 *   is removed.
 * - `class` / `className`: string, array or `{ name: boolean }` map (see `classNames`).
 * - `style`: object of CSS properties (camelCase or kebab-case, `--custom` properties allowed), or
 *   a declaration string, applied through the CSSOM (never as a `style` attribute) so a strict CSP
 *   is honoured. Reserve it for tokens and computed geometry.
 * - `dataset`: `{ name: value }` written as `data-*` attributes.
 * - `onClick`, `onKeyDown`, `onInput`, …: `on` + capitalised DOM event name, attached with
 *   `addEventListener` (one stable listener per element and event; replacing the function never
 *   adds a second listener). A non-function value is ignored and no `on*` attribute is ever set.
 * - `value`, `checked`, `selected`, `indeterminate`: set as DOM properties and re-applied on
 *   every render only when they differ from the live value (a caret is never reset needlessly, and
 *   a number field that already holds the same number, typed as `1.` or `1.0`, is left alone);
 *   `value` is applied after every other prop, so `type` / `min` / `max` / `step` are in place.
 *   `defaultValue` / `defaultChecked` / `defaultSelected` set the initial value of an uncontrolled
 *   field and never touch what the user did since.
 * - Listener options (`passive`, `capture`) are not supported here: use `ctx.onDom` / `delegate`.
 * - `aria-*`, `data-*`, `draggable`, `spellcheck`, `contenteditable`: `true` / `false` become the
 *   strings `"true"` / `"false"`; any other attribute is boolean (`true` → present, `false` /
 *   `null` / `undefined` → removed).
 * - URL attributes (`href`, `src`, `action`, `formaction`, `poster`, `srcset`, `xlink:href`, …) are
 *   dropped unless `safeUrl` accepts them, and so is an SVG animation aimed at a link target
 *   (`attributeName="href"`); `innerHTML`, `outerHTML`, `srcdoc` are never applied;
 *   `target="_blank"` gets `rel="noopener noreferrer"` when no `rel` is given.
 * @typedef {Record<string, any>} Props
 */

/**
 * A virtual node, created by `h` or `html` only (it carries a symbol brand, so a JSON object that
 * merely looks like one is never rendered).
 * @typedef {Object} VNode
 * @property {string|symbol} tag  Element name (`'div'`, `'svg'`, …) or `Fragment`.
 * @property {Props} props  Props without `key`.
 * @property {Array<string|VNode|Node>} children  Flattened, normalised children.
 * @property {string|number|null} key  Sibling identity for the keyed diff.
 */

/**
 * Function component accepted as the first argument of `h` (and as `<${Component}>` in `html`):
 * called at once with its props plus `children` (already flattened); whatever it returns takes its
 * place. It is a plain function: no state, no lifecycle.
 * @typedef {(props: Props & { children: Array<string|VNode|Node> }) => VChild} Component
 */

/** Sibling identity of a rendered child: a key, the DOM node itself, or none. @typedef {string|number|Node|null} ChildKey */
/** One rendered child of a parent. @typedef {{ v: string|VNode|Node, dom: Node, key: ChildKey, managed: boolean }} ChildRecord */
/** Private data of a DOM node the renderer touched. @typedef {{ vnode: VNode|null, listeners: Map<string, { fn: Function, proxy: (e: Event) => void }>|null, kids: ChildRecord[]|null }} NodeMeta */

// ── constants ───────────────────────────────────────────────────────────────────────────────────

const VNODE = Symbol.for('wayfarer.ui.vnode');
const DOC_STATE = Symbol.for('wayfarer.ui.document');

/**
 * Tag of a virtual node that renders only its children: `h(Fragment, null, a, b)`. `html` returns
 * one when a template has several roots.
 * @type {symbol}
 */
export const Fragment = Symbol.for('wayfarer.ui.fragment');

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const TAG_RE = /^[A-Za-z][\w.:-]*$/;
const ATTR_RE = /^[^\s"'<>/=]+$/;
const NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EMPTY_PROPS = Object.freeze({});
const EMPTY_LIST = Object.freeze([]);
const noop = () => {};
const hasOwn = Object.prototype.hasOwnProperty;

/** Schemes a URL attribute may carry (relative URLs are always allowed). */
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
const DATA_IMAGE_RE =
  /^data:image\/(?:png|gif|jpe?g|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)[;,]/i;
const URL_ATTRS = new Set([
  'href',
  'src',
  'action',
  'formaction',
  'poster',
  'cite',
  'ping',
  'data',
  'background',
  'manifest',
  'longdesc',
  'xlink:href',
]);
const IMAGE_TAGS = new Set(['img', 'image', 'source', 'video', 'input']);
/**
 * Elements that run code, load documents or restyle / re-base the host page: never created. The
 * check is made on the local name, so a namespace prefix (`svg:script`) does not get around it.
 */
const BLOCKED_TAGS = new Set(['script', 'style', 'base', 'meta', 'link', 'object', 'embed']);
/** Attributes an SVG animation may never target (`<set attributeName="href" to="javascript:…">`). */
const LINK_ATTR_RE = /^(?:xlink:)?href$/i;
/** Props that would parse markup or run code: never applied. */
const BLOCKED_PROPS = new Set([
  'innerhtml',
  'outerhtml',
  'dangerouslysetinnerhtml',
  'srcdoc',
  'textcontent',
  'innertext',
]);
/** Props written as DOM properties (the attribute only carries the default). */
const BOOLEAN_DOM_PROPS = new Set(['checked', 'selected', 'indeterminate', 'muted']);
/** Props the user changes by interacting: compared with the live element on every render. */
const LIVE_PROPS = new Set(['checked', 'selected', 'indeterminate']);
/** Attributes whose `false` must be written as the string "false". */
const ENUMERATED_ATTRS = new Set(['draggable', 'spellcheck', 'contenteditable']);
/** CSS properties whose numeric value is not a length (no `px` is appended). */
const UNITLESS = new Set([
  'opacity',
  'z-index',
  'flex',
  'flex-grow',
  'flex-shrink',
  'order',
  'line-height',
  'font-weight',
  'zoom',
  'scale',
  'aspect-ratio',
  'column-count',
  'grid-row',
  'grid-column',
  'grid-row-start',
  'grid-row-end',
  'grid-column-start',
  'grid-column-end',
  'fill-opacity',
  'stroke-opacity',
  'stroke-width',
]);
/** Elements laid out as blocks: whitespace around and at the edges inside them means nothing. */
const BLOCK_TAGS = new Set(
  (
    'address article aside blockquote body br caption center col colgroup dd details dialog dir ' +
    'div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr ' +
    'html legend li main menu nav ol optgroup option p search section summary table tbody td ' +
    'tfoot th thead tr ul'
  ).split(' ')
);
/** Inline-block elements: whitespace at the edges inside them means nothing. */
const INLINE_BLOCK_TAGS = new Set([
  'button',
  'select',
  'meter',
  'progress',
  'object',
  'video',
  'audio',
]);
/** Elements whose text is kept exactly as written. */
const PRE_TAGS = new Set(['pre', 'textarea', 'listing', 'plaintext', 'xmp']);
/** SVG elements whose whitespace is part of the rendered text. */
const SVG_TEXT_TAGS = new Set(['text', 'tspan', 'textpath', 'title', 'desc', 'a']);
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
const ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  times: '\u00d7',
  middot: '\u00b7',
  bull: '\u2022',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  rarr: '\u2192',
  larr: '\u2190',
  copy: '\u00a9',
  deg: '\u00b0',
});

/** Private data of DOM nodes the renderer created or rendered into (never shared state). @type {WeakMap<Node, NodeMeta>} */
const META = new WeakMap();
/** Parsed `html` templates, keyed by the template strings object. @type {WeakMap<object, TemplateNode[]>} */
const TEMPLATES = new WeakMap();
/**
 * Per render container, the element that had the focus when a render made it unfocusable (a button
 * disabled while its action runs): it gets the focus back once it can take it again.
 * @type {WeakMap<Node, Element>}
 */
const PARKED = new WeakMap();

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * A real DOM element, text or comment node (duck-typed so nodes of another realm pass; a JSON
 * object cannot, because it cannot carry the `cloneNode` function).
 * @param {unknown} v
 * @returns {v is Node}
 */
function isDomNode(v) {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (/** @type {any} */ (v).nodeType) === 'number' &&
    typeof (/** @type {any} */ (v).cloneNode) === 'function'
  );
}

/** @param {unknown} v @returns {v is Element} */
function isElement(v) {
  return isDomNode(v) && v.nodeType === 1;
}

/** @param {unknown} v @returns {v is Element|DocumentFragment} */
function isParentNode(v) {
  return isDomNode(v) && (v.nodeType === 1 || v.nodeType === 11);
}

/** The global document, or `null` outside a browser. @returns {Document|null} */
function globalDocument() {
  return typeof document !== 'undefined' && document ? document : null;
}

/**
 * @param {string} message @param {string} path @param {string} code
 * @returns {ValidationError}
 */
function invalid(message, path, code) {
  return new ValidationError(message, { issues: [{ path, code, message }] });
}

/**
 * Run `fn` in a microtask.
 * @param {() => void} fn
 */
function microtask(fn) {
  if (typeof queueMicrotask === 'function') queueMicrotask(fn);
  else Promise.resolve().then(fn);
}

/**
 * Write to the client's logger when it has one (the UI never uses `console`).
 * @param {any} client @param {'debug'|'info'|'warn'|'error'} level @param {string} message @param {unknown} [data]
 */
function log(client, level, message, data) {
  const logger = client && client.logger;
  if (!logger || typeof logger[level] !== 'function') return;
  try {
    logger[level](`ui: ${message}`, data);
  } catch {
    // a broken log sink must never break rendering
  }
}

/**
 * Per-document bookkeeping shared by every copy of this script: the focus-trap stack, the id slots
 * of the live UIs and those UIs themselves (kept on the document under a symbol, so nothing is
 * stored at module level).
 * @param {Document} doc
 * @returns {{ traps: Array<{ onKey: (e: any) => void, onFocus: (e: any) => void }>, ids: Set<number>, uis: Set<any> }}
 */
function docState(doc) {
  const host = /** @type {any} */ (doc);
  if (!host[DOC_STATE]) {
    Object.defineProperty(host, DOC_STATE, {
      value: { traps: [], ids: new Set(), uis: new Set() },
      configurable: true,
      enumerable: false,
    });
  }
  const state = host[DOC_STATE];
  if (!state.uis) state.uis = new Set(); // bookkeeping created by an older copy of this script
  return state;
}

/**
 * `true` for a virtual node made by `h` / `html`.
 * @param {unknown} v
 * @returns {v is VNode}
 */
export function isVNode(v) {
  return typeof v === 'object' && v !== null && /** @type {any} */ (v).$$typeof === VNODE;
}

/**
 * Build a class string from strings, arrays and `{ name: condition }` maps (falsy entries are
 * skipped, nested arrays are flattened): `classNames('a', cond && 'b', { c: isC }, ['d'])`.
 * Effects: none.
 * @param {...unknown} parts
 * @returns {string}
 */
export function classNames(...parts) {
  /** @type {string[]} */
  const out = [];
  /** @param {unknown} v */
  const add = (v) => {
    if (!v) return;
    if (typeof v === 'string') {
      const s = v.trim();
      if (s) out.push(s);
    } else if (typeof v === 'number') {
      out.push(String(v));
    } else if (Array.isArray(v)) {
      for (const item of v) add(item);
    } else if (typeof v === 'object') {
      for (const key of Object.keys(v)) {
        if (/** @type {Record<string, unknown>} */ (v)[key]) out.push(key);
      }
    }
  };
  for (const part of parts) add(part);
  return out.join(' ');
}

/**
 * `raw` without the characters browsers ignore inside a URL scheme (C0 / C1 controls, every kind of
 * space, zero-width and bidi marks), so a disguised `java\tscript:` is seen for what it is.
 * @param {string} raw
 * @returns {string}
 */
function withoutUrlNoise(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const noise =
      code <= 0x20 ||
      (code >= 0x7f && code <= 0xa0) ||
      code === 0x1680 ||
      code === 0x180e ||
      (code >= 0x2000 && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202f) ||
      code === 0x205f ||
      code === 0x2060 ||
      code === 0x3000 ||
      code === 0xfeff;
    if (!noise) out += raw[i];
  }
  return out;
}

/**
 * Check a URL against the allow-list before it reaches `href` / `src`: relative URLs (no scheme)
 * and `http:`, `https:`, `mailto:`, `tel:` pass; `data:image/*` passes only with `image: true`;
 * everything else (`javascript:`, `vbscript:`, other `data:`, `blob:`, `file:`, …) is rejected,
 * however the scheme is disguised with whitespace, control or zero-width characters.
 * Effects: none.
 * @param {unknown} url
 * @param {{ image?: boolean }} [options]  `image: true` for image sources (`<img src>`, `poster`, …).
 * @returns {string|null}  The trimmed URL, or `null` when it must not be used.
 */
export function safeUrl(url, options = {}) {
  if (url === null || url === undefined) return null;
  if (typeof url !== 'string') {
    if (typeof url !== 'object' || typeof (/** @type {any} */ (url).href) !== 'string') return null;
    url = /** @type {any} */ (url).href;
  }
  const raw = /** @type {string} */ (url).trim();
  const probe = withoutUrlNoise(raw);
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(probe);
  if (!scheme) return raw;
  const name = scheme[1].toLowerCase();
  if (SAFE_SCHEMES.has(name)) return raw;
  if (name === 'data' && options && options.image === true && DATA_IMAGE_RE.test(probe)) {
    return raw;
  }
  return null;
}

/**
 * `srcset` passes only when every candidate URL is an allowed non-`data:` URL.
 * @param {unknown} value
 * @returns {string|null}
 */
function safeSrcset(value) {
  if (typeof value !== 'string') return null;
  for (const candidate of value.split(',')) {
    const first = candidate.trim().split(/\s+/)[0];
    if (first && safeUrl(first) === null) return null;
  }
  return value;
}

// ── h ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Flatten children into `out`: text, virtual nodes and DOM nodes are kept, fragments are spliced
 * in, everything else is dropped.
 * @param {unknown} input @param {Array<string|VNode|Node>} out
 * @returns {Array<string|VNode|Node>}
 */
function flattenChildren(input, out) {
  if (input === null || input === undefined || typeof input === 'boolean') return out;
  if (typeof input === 'string') {
    if (input !== '') out.push(input);
  } else if (typeof input === 'number' || typeof input === 'bigint') {
    out.push(String(input));
  } else if (Array.isArray(input)) {
    for (const child of input) flattenChildren(child, out);
  } else if (isVNode(input)) {
    if (input.tag === Fragment) for (const child of input.children) out.push(child);
    else out.push(input);
  } else if (isDomNode(input) && input.nodeType !== 11 && input.nodeType !== 9) {
    out.push(input);
  }
  return out;
}

/**
 * Create a virtual node. `props` may be omitted (`h('p', 'text')`, `h('ul', items.map(...))`).
 * `tag` is an element name, `Fragment`, or a function component (called at once; a `key` given to
 * it becomes the key of the element it returns). The props object is kept as it is, not copied:
 * build a new one for every render instead of mutating the last one, or the diff sees no change.
 * Nothing touches the DOM until `render`. Effects: none.
 * @param {string|symbol|Component} tag
 * @param {Props|VChild|null} [props]
 * @param {...VChild} children
 * @returns {VNode}
 * @throws {ValidationError} when `tag` is not an element name, `Fragment` or a function
 */
export function h(tag, props, ...children) {
  /** @type {Props} */
  let p = EMPTY_PROPS;
  /** @type {unknown[]} */
  let kids = children;
  if (isObject(props) && !isVNode(props) && !isDomNode(props)) p = props;
  else if (props !== null && props !== undefined) kids = [props, ...children];
  const flat = flattenChildren(kids, []);

  if (typeof tag === 'function') {
    const out = tag({ ...p, children: flat });
    if (!isVNode(out)) return makeVNode(Fragment, EMPTY_PROPS, flattenChildren(out, []), null);
    // `h(Row, { key })`: the key names the element the component renders (a copy: the component
    // may hand out one shared vnode), unless the component chose a key itself
    const given = validKey(p.key);
    if (given !== null && out.key === null && out.tag !== Fragment) {
      return makeVNode(out.tag, out.props, out.children, given);
    }
    return out;
  }
  if (tag !== Fragment && (typeof tag !== 'string' || !TAG_RE.test(tag))) {
    throw invalid(
      'h: tag must be an element name, Fragment or a component function',
      'tag',
      'type'
    );
  }
  let key = null;
  if (p !== EMPTY_PROPS && hasOwn.call(p, 'key')) {
    const { key: k, ...rest } = p;
    key = validKey(k);
    p = rest;
  }
  return makeVNode(tag, p, flat, key);
}

/** @param {unknown} k @returns {string|number|null} a usable sibling key, else `null` */
function validKey(k) {
  return typeof k === 'string' || (typeof k === 'number' && !Number.isNaN(k)) ? k : null;
}

/**
 * @param {string|symbol} tag @param {Props} props @param {Array<string|VNode|Node>} children
 * @param {string|number|null} key
 * @returns {VNode}
 */
function makeVNode(tag, props, children, key) {
  return /** @type {VNode} */ (
    /** @type {unknown} */ ({ $$typeof: VNODE, tag, props, children, key })
  );
}

// ── html ────────────────────────────────────────────────────────────────────────────────────────

/** @typedef {{ i: number }} Slot  Index of an interpolated value. */
/** @typedef {{ n: string, v: true|string|Array<string|Slot> } | { s: number }} TemplateAttr */
/** @typedef {{ t: 0, v: string } | { t: 1, i: number } | { t: 2, tag: string|Slot, attrs: TemplateAttr[], kids: TemplateNode[] }} TemplateNode */

/** @param {string} s @returns {string} */
function decodeEntities(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === '#') {
      const code =
        name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (
        Number.isInteger(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff)
      ) {
        return String.fromCodePoint(code);
      }
      return match;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, name)
      ? /** @type {Record<string, string>} */ (ENTITIES)[name]
      : match;
  });
}

/**
 * Give the static text of a parsed template the whitespace meaning it has in HTML, which is also
 * what a code formatter assumes when it re-indents an `html` template: every run of whitespace
 * (line breaks included) is one space; that space disappears at the start and end of a block-level
 * or inline-block element (and of the template itself) and next to a block-level sibling, and it
 * is kept between inline content (`<b>a</b> <i>b</i>`, `${a} ${b}`). Text inside `<pre>` and
 * `<textarea>` is left as written; whitespace-only text between SVG shapes is dropped.
 * @param {TemplateNode[]} kids
 * @param {string|null|undefined} parent  Lower-case tag of the parent, `null` for the template
 *   root, `undefined` for a dynamic tag.
 * @param {boolean} svg
 * @returns {TemplateNode[]}
 */
function tidyTemplate(kids, parent, svg) {
  const preserve = typeof parent === 'string' && PRE_TAGS.has(parent);
  const trimInside =
    parent === null ||
    (typeof parent === 'string' && (BLOCK_TAGS.has(parent) || INLINE_BLOCK_TAGS.has(parent)));
  const svgText = svg && typeof parent === 'string' && SVG_TEXT_TAGS.has(parent);
  /** @param {TemplateNode|undefined} node */
  const isBlock = (node) =>
    node !== undefined &&
    node.t === 2 &&
    typeof node.tag === 'string' &&
    BLOCK_TAGS.has(node.tag.toLowerCase());
  /** @type {TemplateNode[]} */
  const out = [];
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i];
    if (node.t === 2) {
      const tag = typeof node.tag === 'string' ? node.tag.toLowerCase() : undefined;
      const inSvg = tag === 'svg' || (svg && tag !== 'foreignobject');
      node.kids = tidyTemplate(node.kids, tag, inSvg);
      out.push(node);
    } else if (node.t !== 0) {
      out.push(node);
    } else if (preserve) {
      out.push({ t: 0, v: decodeEntities(node.v) });
    } else {
      let text = node.v.replace(/[ \t\n\r\f]+/g, ' ');
      if ((i === 0 && trimInside) || isBlock(kids[i - 1])) text = text.replace(/^ /, '');
      if ((i === kids.length - 1 && trimInside) || isBlock(kids[i + 1])) {
        text = text.replace(/ $/, '');
      }
      if (text === '' || (text === ' ' && svg && !svgText)) continue;
      out.push({ t: 0, v: decodeEntities(text) });
    }
  }
  return out;
}

/**
 * Whether the `<` at `str[at]` opens a tag, a closing tag or a comment (`<p`, `</`, `<!--`, or a
 * dynamic `<${tag}`); any other `<` (as in `a < b`) is literal text.
 * @param {string} str @param {number} at @param {boolean} valueFollows  A value follows this chunk.
 * @returns {boolean}
 */
function startsTag(str, at, valueFollows) {
  const next = str[at + 1];
  if (next === undefined) return valueFollows;
  return /[A-Za-z/!]/.test(next);
}

/** @param {string} c @returns {boolean} */
function isSpace(c) {
  return c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f';
}

/**
 * Parse the static parts of an `html` template into a tree with slots for the interpolations.
 * Markup can only come from these static strings; interpolated values land in slots and are never
 * parsed.
 * @param {ReadonlyArray<string>} strings
 * @returns {TemplateNode[]}
 */
function parseTemplate(strings) {
  const TEXT = 0;
  const TAG = 1;
  const CLOSE = 2;
  const ATTRS = 3;
  const ATTR_NAME = 4;
  const VALUE_START = 5;
  const VALUE_QUOTED = 6;
  const VALUE_BARE = 7;
  const COMMENT = 8;

  /** @type {{ t: 2, tag: string|Slot, attrs: TemplateAttr[], kids: TemplateNode[] }} */
  const root = { t: 2, tag: '', attrs: [], kids: [] };
  const stack = [root];
  let current = root;
  /** @type {{ t: 2, tag: string|Slot, attrs: TemplateAttr[], kids: TemplateNode[] }} */
  let el = root;
  let mode = TEXT;
  let buf = '';
  let quote = '';
  let attrName = '';
  /** @type {Array<string|Slot>} */
  let parts = [];

  const flushText = () => {
    if (buf) current.kids.push({ t: 0, v: buf });
    buf = '';
  };
  /** @param {boolean} selfClosing */
  const open = (selfClosing) => {
    current.kids.push(el);
    const isVoid = typeof el.tag === 'string' && VOID_TAGS.has(el.tag.toLowerCase());
    if (!selfClosing && !isVoid) {
      stack.push(el);
      current = el;
    }
    mode = TEXT;
    buf = '';
  };
  /** @param {string} name */
  const close = (name) => {
    if (stack.length === 1) return;
    let depth = stack.length - 1;
    if (name && name !== '/') {
      const wanted = name.toLowerCase();
      let at = depth;
      while (at > 0) {
        const tag = stack[at].tag;
        if (typeof tag === 'string' && tag.toLowerCase() === wanted) break;
        at -= 1;
      }
      if (at === 0) return; // no such open element: ignore the stray closing tag
      depth = at;
    }
    stack.length = depth;
    current = stack[depth - 1];
  };
  const finishValue = () => {
    if (buf) parts.push(buf);
    buf = '';
    if (parts.length === 1 && typeof parts[0] !== 'string') {
      el.attrs.push({ n: attrName, v: parts });
    } else if (parts.every((part) => typeof part === 'string')) {
      el.attrs.push({ n: attrName, v: decodeEntities(parts.join('')) });
    } else {
      el.attrs.push({
        n: attrName,
        v: parts.map((part) => (typeof part === 'string' ? decodeEntities(part) : part)),
      });
    }
    parts = [];
  };

  for (let s = 0; s < strings.length; s++) {
    const str = strings[s];
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      switch (mode) {
        case TEXT:
          if (c !== '<' || !startsTag(str, i, s < strings.length - 1)) {
            buf += c;
          } else if (str.startsWith('!--', i + 1)) {
            flushText();
            mode = COMMENT;
            i += 3;
          } else if (str[i + 1] === '/') {
            flushText();
            mode = CLOSE;
            i += 1;
          } else {
            flushText();
            mode = TAG;
            el = { t: 2, tag: '', attrs: [], kids: [] };
          }
          break;
        case COMMENT:
          if (c === '-' && str.startsWith('->', i + 1)) {
            mode = TEXT;
            i += 2;
          }
          break;
        case CLOSE:
          if (c === '>') {
            close(buf.trim());
            buf = '';
            mode = TEXT;
          } else {
            buf += c;
          }
          break;
        case TAG:
          if (isSpace(c)) {
            if (buf) el.tag = buf;
            buf = '';
            if (el.tag !== '') mode = ATTRS;
          } else if (c === '>') {
            if (buf) el.tag = buf;
            open(false);
          } else if (c === '/' && str[i + 1] === '>') {
            if (buf) el.tag = buf;
            i += 1;
            open(true);
          } else {
            buf += c;
          }
          break;
        case ATTRS:
          if (isSpace(c)) break;
          if (c === '>') {
            open(false);
          } else if (c === '/') {
            if (str[i + 1] === '>') {
              i += 1;
              open(true);
            }
          } else {
            mode = ATTR_NAME;
            buf = c;
          }
          break;
        case ATTR_NAME:
          if (c === '=') {
            attrName = buf;
            buf = '';
            mode = VALUE_START;
          } else if (isSpace(c)) {
            el.attrs.push({ n: buf, v: true });
            buf = '';
            mode = ATTRS;
          } else if (c === '>') {
            el.attrs.push({ n: buf, v: true });
            open(false);
          } else if (c === '/' && str[i + 1] === '>') {
            el.attrs.push({ n: buf, v: true });
            i += 1;
            open(true);
          } else {
            buf += c;
          }
          break;
        case VALUE_START:
          if (c === '"' || c === "'") {
            quote = c;
            mode = VALUE_QUOTED;
          } else if (isSpace(c)) {
            el.attrs.push({ n: attrName, v: '' });
            mode = ATTRS;
          } else if (c === '>') {
            el.attrs.push({ n: attrName, v: '' });
            open(false);
          } else {
            buf = c;
            mode = VALUE_BARE;
          }
          break;
        case VALUE_QUOTED:
          if (c === quote) {
            finishValue();
            mode = ATTRS;
          } else {
            buf += c;
          }
          break;
        case VALUE_BARE:
          if (isSpace(c)) {
            finishValue();
            mode = ATTRS;
          } else if (c === '>') {
            finishValue();
            open(false);
          } else if (c === '/' && str[i + 1] === '>') {
            finishValue();
            i += 1;
            open(true);
          } else {
            buf += c;
          }
          break;
        default:
          break;
      }
    }
    if (s === strings.length - 1) break;
    // the interpolated value number `s` sits here
    switch (mode) {
      case TEXT:
        flushText();
        current.kids.push({ t: 1, i: s });
        break;
      case TAG:
        if (!buf) el.tag = { i: s };
        break;
      case ATTRS:
        el.attrs.push({ s });
        break;
      case ATTR_NAME:
        if (buf === '...') {
          el.attrs.push({ s });
          buf = '';
          mode = ATTRS;
        }
        break;
      case VALUE_START:
        parts.push({ i: s });
        mode = VALUE_BARE;
        break;
      case VALUE_QUOTED:
      case VALUE_BARE:
        if (buf) parts.push(buf);
        buf = '';
        parts.push({ i: s });
        break;
      default:
        break; // CLOSE (`</${Tag}>`) and COMMENT ignore the value
    }
  }
  if (mode === TEXT) flushText();
  return tidyTemplate(root.kids, null, false);
}

/**
 * @param {TemplateNode[]} nodes @param {unknown[]} values @param {unknown[]} out
 * @returns {unknown[]}
 */
function evalTemplate(nodes, values, out) {
  for (const node of nodes) {
    if (node.t === 0) {
      if (node.v === ' ') {
        // whitespace collapses across values that render nothing (`${a} ${null} ${b}`)
        let at = out.length - 1;
        while (at >= 0 && (out[at] === null || out[at] === undefined || out[at] === false)) at -= 1;
        if (at >= 0 && out[at] === ' ') continue;
      }
      out.push(node.v);
    } else if (node.t === 1) {
      out.push(values[node.i]);
    } else {
      const tag = typeof node.tag === 'string' ? node.tag : values[node.tag.i];
      if (typeof tag !== 'string' && typeof tag !== 'function' && tag !== Fragment) continue;
      /** @type {Props} */
      const props = {};
      for (const attr of node.attrs) {
        if ('s' in attr) {
          const spread = values[attr.s];
          if (isObject(spread) && !isVNode(spread) && !isDomNode(spread)) {
            for (const key of Object.keys(spread)) {
              if (!UNSAFE_KEYS.has(key)) props[key] = spread[key];
            }
          }
        } else if (UNSAFE_KEYS.has(attr.n)) {
          continue;
        } else if (attr.v === true || typeof attr.v === 'string') {
          props[attr.n] = attr.v;
        } else if (attr.v.length === 1) {
          props[attr.n] = values[/** @type {Slot} */ (attr.v[0]).i];
        } else {
          let text = '';
          for (const part of attr.v) {
            if (typeof part === 'string') {
              text += part;
            } else {
              const value = values[part.i];
              if (typeof value === 'string' || typeof value === 'number') text += value;
            }
          }
          props[attr.n] = text;
        }
      }
      out.push(h(/** @type {any} */ (tag), props, ...evalTemplate(node.kids, values, [])));
    }
  }
  return out;
}

/**
 * Tagged template that builds virtual nodes from markup:
 * ``html`<a class=${cls} href=${url} onClick=${fn}>${label}</a>` ``. Only the literal parts of the
 * template are parsed as markup; an interpolated value is always data: in child position a string
 * becomes a text node (virtual nodes, DOM nodes and arrays of them are nested, `null` / `false` are
 * skipped), in attribute position it becomes that attribute's value (functions for `on*` props,
 * booleans, objects for `class` / `style` are passed through; inside quotes strings and numbers are
 * concatenated) and still goes through the prop rules of `Props` (URL allow-list, no `on*`
 * attributes). So neither markup nor attributes can be injected through a value. Supported syntax:
 * elements, void and self-closing tags, quoted / bare / boolean attributes, `...${props}` spread,
 * `<${Component} …>` with `</>` or `<//>` to close, comments, and the entities `&amp; &lt; &gt;
 * &quot; &apos; &nbsp;` plus numeric ones (a `<` that is not followed by a tag name is text). Whitespace means what
 * it means in HTML, so re-indenting a template (Prettier does) never changes the result: runs
 * collapse to one space, which is dropped at the edges of block-level elements and of the template
 * and kept between inline content. A template with one root returns that node, otherwise a
 * `Fragment`. Parsed templates are cached per call site. Effects: none.
 * @param {TemplateStringsArray} strings
 * @param {...unknown} values
 * @returns {VNode}
 */
export function html(strings, ...values) {
  if (!Array.isArray(strings)) {
    throw invalid('html must be used as a tagged template: html`<p>...</p>`', 'strings', 'type');
  }
  let template = TEMPLATES.get(strings);
  if (!template) {
    template = parseTemplate(strings);
    TEMPLATES.set(strings, template);
  }
  const out = evalTemplate(template, values, []);
  if (out.length === 1 && isVNode(out[0])) return out[0];
  return makeVNode(Fragment, EMPTY_PROPS, flattenChildren(out, []), null);
}

// ── render ──────────────────────────────────────────────────────────────────────────────────────

/** @param {Node} node @returns {NodeMeta} */
function metaOf(node) {
  let meta = META.get(node);
  if (!meta) {
    meta = { vnode: null, listeners: null, kids: null };
    META.set(node, meta);
  }
  return meta;
}

/** @param {unknown} ref @param {Element|null} el */
function callRef(ref, el) {
  if (typeof ref === 'function') ref(el);
}

/** @param {string} name @returns {string} */
function cssName(name) {
  if (name.startsWith('--') || name.indexOf('-') !== -1) return name;
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * Apply a style prop through the CSSOM (never the `style` attribute, so a CSP without
 * `unsafe-inline` styles keeps working).
 * @param {any} el @param {unknown} next @param {unknown} prev
 */
function applyStyle(el, next, prev) {
  const style = el.style;
  if (!style) return;
  if (typeof next === 'string') {
    if (style.cssText !== next) style.cssText = next;
    return;
  }
  if (typeof prev === 'string') style.cssText = '';
  const before = isObject(prev) ? prev : EMPTY_PROPS;
  const after = isObject(next) ? next : EMPTY_PROPS;
  for (const key of Object.keys(before)) {
    if (!hasOwn.call(after, key)) style.removeProperty(cssName(key));
  }
  for (const key of Object.keys(after)) {
    const value = after[key];
    if (hasOwn.call(before, key) && value === before[key]) continue;
    const name = cssName(key);
    if (value === null || value === undefined || value === false || value === '') {
      style.removeProperty(name);
    } else if (typeof value === 'number') {
      const unitless = name.startsWith('--') || UNITLESS.has(name) || value === 0;
      style.setProperty(name, unitless ? String(value) : `${value}px`);
    } else if (typeof value === 'string') {
      style.setProperty(name, value);
    }
  }
}

/**
 * @param {Element} el @param {string} type @param {unknown} fn
 */
function setListener(el, type, fn) {
  const meta = metaOf(el);
  const current = meta.listeners ? meta.listeners.get(type) : undefined;
  if (typeof fn === 'function') {
    if (current) {
      current.fn = fn;
      return;
    }
    const slot = {
      fn,
      /** @param {Event} event */
      proxy: (event) => slot.fn.call(el, event),
    };
    if (!meta.listeners) meta.listeners = new Map();
    meta.listeners.set(type, slot);
    el.addEventListener(type, slot.proxy);
  } else if (current && meta.listeners) {
    el.removeEventListener(type, current.proxy);
    meta.listeners.delete(type);
  }
}

/**
 * @param {Element} el @param {string} name @param {string|null} value
 */
function setAttr(el, name, value) {
  if (!ATTR_RE.test(name)) return;
  try {
    if (name === 'xlink:href') {
      if (value === null) el.removeAttributeNS(XLINK_NS, 'href');
      else el.setAttributeNS(XLINK_NS, 'xlink:href', value);
    } else if (value === null) {
      el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  } catch {
    // an attribute name the DOM rejects is skipped rather than breaking the render
  }
}

/**
 * Apply one prop (see `Props` for the rules).
 * @param {any} el @param {string} name @param {unknown} value @param {unknown} prev @param {boolean} svg
 */
function setProp(el, name, value, prev, svg) {
  if (name === 'key' || name === 'children' || name === 'ref') return;
  const lower = name.toLowerCase();
  if (lower.startsWith('on')) {
    // listeners only: an `on*` attribute is never written, whatever the value is
    if (/^on[A-Z]/.test(name)) setListener(el, name.slice(2).toLowerCase(), value);
    return;
  }
  if (BLOCKED_PROPS.has(lower)) return;
  if (name === 'class' || name === 'className') {
    setAttr(el, 'class', classNames(value) || null);
    return;
  }
  if (lower === 'style') {
    // whatever its case (`STYLE` from spread data), a style never becomes a `style` attribute
    applyStyle(el, value, prev);
    return;
  }
  if (name === 'dataset') {
    const before = isObject(prev) ? prev : EMPTY_PROPS;
    const after = isObject(value) ? value : EMPTY_PROPS;
    for (const key of Object.keys(before)) {
      if (!hasOwn.call(after, key)) setAttr(el, `data-${cssName(key)}`, null);
    }
    for (const key of Object.keys(after)) {
      const v = after[key];
      const ok = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
      setAttr(el, `data-${cssName(key)}`, ok ? String(v) : null);
    }
    return;
  }
  const tag = svg ? '' : String(el.tagName).toUpperCase();
  if (name === 'value' && (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')) {
    if (tag === 'SELECT') return; // applied after the options exist (applyValue)
    const text = value === null || value === undefined || value === false ? '' : String(value);
    if (el.value !== text && !sameNumber(el, text)) {
      try {
        el.value = text;
      } catch {
        // e.g. a file input only accepts the empty string
      }
    }
    return;
  }
  if (!svg && BOOLEAN_DOM_PROPS.has(name)) {
    const flag = value === true || value === '' || value === name;
    if (el[name] !== flag) el[name] = flag;
    return;
  }
  if (
    !svg &&
    (name === 'defaultValue' || name === 'defaultChecked' || name === 'defaultSelected') &&
    name in el
  ) {
    // the initial value of an uncontrolled field: never touches what the user has typed since
    const initial =
      name === 'defaultValue'
        ? value === null || value === undefined
          ? ''
          : String(value)
        : value === true;
    if (el[name] !== initial) el[name] = initial;
    return;
  }
  const attr = name === 'htmlFor' ? 'for' : name;
  if (lower === 'attributename' && typeof value === 'string' && LINK_ATTR_RE.test(value.trim())) {
    // an SVG animation that rewrites a link target would get around the URL allow-list
    setAttr(el, attr, null);
    return;
  }
  if (URL_ATTRS.has(lower) || lower === 'srcset') {
    if (value === null || value === undefined || value === false) {
      setAttr(el, attr, null);
    } else if (lower === 'srcset') {
      setAttr(el, attr, safeSrcset(value));
    } else {
      const image =
        IMAGE_TAGS.has(String(el.localName || '').toLowerCase()) &&
        (lower === 'src' || lower === 'poster' || lower === 'href' || lower === 'xlink:href');
      setAttr(el, attr, safeUrl(value, { image }));
    }
    return;
  }
  if (value === null || value === undefined) {
    setAttr(el, attr, null);
  } else if (typeof value === 'boolean') {
    const enumerated =
      lower.startsWith('aria-') || lower.startsWith('data-') || ENUMERATED_ATTRS.has(lower);
    if (enumerated) setAttr(el, attr, value ? 'true' : 'false');
    else setAttr(el, attr, value ? '' : null);
  } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    setAttr(el, attr, String(value));
  } else {
    setAttr(el, attr, null); // objects, functions and symbols are never stringified into the DOM
  }
}

/**
 * `true` when a number field already shows the number `text` stands for, only written differently
 * (`1.` or `1.0` while the state says `1`): rewriting it would take the characters the user is
 * typing away.
 * @param {any} el @param {string} text
 * @returns {boolean}
 */
function sameNumber(el, text) {
  if (el.type !== 'number' || text === '' || el.value === '') return false;
  return Number(el.value) === Number(text);
}

/**
 * @param {Element} el @param {Props} prev @param {Props} next @param {boolean} svg
 */
function applyProps(el, prev, next, svg) {
  for (const name of Object.keys(prev)) {
    if (!hasOwn.call(next, name)) setProp(el, name, undefined, prev[name], svg);
  }
  for (const name of Object.keys(next)) {
    const value = next[name];
    const before = hasOwn.call(prev, name) ? prev[name] : undefined;
    // `checked` and its like follow the user's clicks, so they are compared with the element
    if (name !== 'value' && (value !== before || LIVE_PROPS.has(name))) {
      setProp(el, name, value, before, svg);
    }
  }
  // last, once `type`, `min`, `max` and `step` are in place (they decide what a value may be),
  // and on every render: the live value may have moved away from the last rendered one
  if (hasOwn.call(next, 'value')) {
    setProp(el, 'value', next.value, hasOwn.call(prev, 'value') ? prev.value : undefined, svg);
  }
  const blank = typeof next.target === 'string' && next.target.toLowerCase() === '_blank';
  if (blank && (next.rel === null || next.rel === undefined)) {
    setAttr(el, 'rel', 'noopener noreferrer');
  }
}

/**
 * `<select value>` can only be applied once its options exist.
 * @param {any} el @param {Props} props
 */
function applyValue(el, props) {
  if (!hasOwn.call(props, 'value') || String(el.tagName).toUpperCase() !== 'SELECT') return;
  const value = props.value;
  if (Array.isArray(value)) {
    const wanted = new Set(value.map(String));
    for (const option of Array.from(el.options || [])) {
      const selected = wanted.has(option.value);
      if (option.selected !== selected) option.selected = selected;
    }
    return;
  }
  const text = value === null || value === undefined ? '' : String(value);
  if (el.value !== text) el.value = text;
}

/**
 * Sibling identity of a child: its key (a number and the same digits as a string are one key, as
 * ids often arrive both ways), the DOM node itself, or none.
 * @param {string|VNode|Node} v
 * @returns {ChildKey}
 */
function keyOf(v) {
  if (typeof v === 'string') return null;
  if (!isVNode(v)) return v;
  return typeof v.key === 'number' ? String(v.key) : v.key;
}

/**
 * @param {string|VNode|Node} v @param {boolean} svg @param {Document} doc
 * @returns {Node}
 */
function createNode(v, svg, doc) {
  if (typeof v === 'string') return doc.createTextNode(v);
  if (!isVNode(v)) return v;
  const tag = /** @type {string} */ (v.tag);
  const lower = tag.toLowerCase();
  // the local name decides what an element is: `svg:script` is a script
  if (BLOCKED_TAGS.has(lower.slice(lower.lastIndexOf(':') + 1))) {
    throw invalid(
      `render: <${lower}> elements are never rendered by the UI layer`,
      'tag',
      'blocked'
    );
  }
  const isSvg = svg || lower === 'svg';
  const el = isSvg ? doc.createElementNS(SVG_NS, tag) : doc.createElement(tag);
  metaOf(el).vnode = v;
  applyProps(el, EMPTY_PROPS, v.props, isSvg);
  reconcile(el, v.children, isSvg && lower !== 'foreignobject', doc);
  applyValue(el, v.props);
  callRef(v.props.ref, el);
  return el;
}

/**
 * @param {Element} el @param {VNode} prev @param {VNode} next @param {boolean} svg @param {Document} doc
 */
function patchElement(el, prev, next, svg, doc) {
  if (prev === next) return;
  const lower = /** @type {string} */ (next.tag).toLowerCase();
  const isSvg = svg || lower === 'svg';
  metaOf(el).vnode = next;
  applyProps(el, prev.props, next.props, isSvg);
  reconcile(el, next.children, isSvg && lower !== 'foreignobject', doc);
  applyValue(el, next.props);
  if (prev.props.ref !== next.props.ref) {
    callRef(prev.props.ref, null);
    callRef(next.props.ref, el);
  }
}

/**
 * Release everything the renderer attached below (and on) `dom`: listeners, refs, bookkeeping.
 * DOM nodes that were handed in as children are not looked into.
 * @param {Node} dom
 */
function release(dom) {
  const meta = META.get(dom);
  if (!meta) return;
  if (meta.kids) {
    for (const record of meta.kids) if (record.managed) release(record.dom);
  }
  if (meta.listeners) {
    for (const [type, slot] of meta.listeners) dom.removeEventListener(type, slot.proxy);
  }
  META.delete(dom);
  if (meta.vnode) callRef(meta.vnode.props.ref, null);
}

/**
 * Indices of a longest increasing subsequence of `source` (entries `< 0` are skipped), as a
 * boolean mask: the children that keep their place while the others are moved around them.
 * @param {number[]} source
 * @returns {boolean[]}
 */
function stableMask(source) {
  const n = source.length;
  const keep = new Array(n).fill(false);
  /** @type {number[]} */
  const tails = [];
  const before = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const value = source[i];
    if (value < 0) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (source[tails[mid]] < value) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) before[i] = tails[lo - 1];
    tails[lo] = i;
  }
  let at = tails.length ? tails[tails.length - 1] : -1;
  while (at >= 0) {
    keep[at] = true;
    at = before[at];
  }
  return keep;
}

/**
 * Keyed child reconciliation. Children with a `key` (and DOM nodes, by identity) are matched to
 * their previous element wherever it was; unkeyed children are matched in order with the next
 * unused sibling of the same tag. Matched elements are patched in place and only those outside the
 * longest stable run are moved, so a surviving element keeps its focus, selection, scroll offset
 * and listeners. Nodes the renderer did not put there are left alone.
 * @param {Element|DocumentFragment} parent @param {ReadonlyArray<string|VNode|Node>} next
 * @param {boolean} svg @param {Document} doc
 */
function reconcile(parent, next, svg, doc) {
  const meta = metaOf(parent);
  const old = meta.kids || /** @type {ChildRecord[]} */ (/** @type {unknown} */ (EMPTY_LIST));
  if (old.length === 0 && next.length === 0) return;

  /** @type {Node|null} */
  let tail = null;
  if (old.length > 0) {
    const last = old[old.length - 1].dom;
    tail = last.parentNode === parent ? last.nextSibling : null;
  }

  /** @type {Map<ChildKey, number>|null} */
  let keyed = null;
  /** @type {number[]} */
  const loose = [];
  for (let i = 0; i < old.length; i++) {
    const key = old[i].key;
    if (key === null) loose.push(i);
    else if (!keyed) keyed = new Map([[key, i]]);
    else if (!keyed.has(key)) keyed.set(key, i); // a duplicate key: the first one keeps its node
  }
  const used = new Array(old.length).fill(false);
  /** @type {ChildRecord[]} */
  const kids = new Array(next.length);
  /** @type {number[]} */
  const source = new Array(next.length);
  let cursor = 0;

  for (let i = 0; i < next.length; i++) {
    const v = next[i];
    const key = keyOf(v);
    let from = -1;
    if (key !== null) {
      const hit = keyed ? keyed.get(key) : undefined;
      if (hit !== undefined && !used[hit] && sameKind(old[hit].v, v)) from = hit;
    } else {
      while (cursor < loose.length && used[loose[cursor]]) cursor += 1;
      for (let j = cursor; j < loose.length; j++) {
        const candidate = loose[j];
        if (!used[candidate] && sameKind(old[candidate].v, v)) {
          from = candidate;
          break;
        }
      }
    }
    if (from >= 0) {
      used[from] = true;
      const record = old[from];
      if (typeof v === 'string') {
        if (record.v !== v) /** @type {Text} */ (record.dom).data = v;
      } else if (isVNode(v)) {
        patchElement(
          /** @type {Element} */ (record.dom),
          /** @type {VNode} */ (record.v),
          v,
          svg,
          doc
        );
      }
      kids[i] = { v, dom: record.dom, key, managed: record.managed };
    } else {
      kids[i] = {
        v,
        dom: createNode(v, svg, doc),
        key,
        managed: typeof v === 'string' || isVNode(v),
      };
    }
    source[i] = from;
  }

  for (let i = 0; i < old.length; i++) {
    if (used[i]) continue;
    const record = old[i];
    if (record.managed) release(record.dom);
    if (record.dom.parentNode === parent) parent.removeChild(record.dom);
  }

  const keep = stableMask(source);
  /** @type {Node|null} */
  let anchor = tail && tail.parentNode === parent ? tail : null;
  for (let i = kids.length - 1; i >= 0; i--) {
    const dom = kids[i].dom;
    if (!keep[i] || dom.parentNode !== parent) move(parent, dom, anchor);
    anchor = dom;
  }
  meta.kids = kids.length ? kids : null;
  if (!meta.kids && !meta.vnode && !meta.listeners) META.delete(parent);
}

/**
 * @param {string|VNode|Node} a @param {string|VNode|Node} b
 * @returns {boolean}
 */
function sameKind(a, b) {
  if (typeof a === 'string' || typeof b === 'string') return typeof a === typeof b;
  if (isVNode(a) && isVNode(b)) return a.tag === b.tag;
  return a === b;
}

/**
 * Insert or move `dom` before `anchor`, keeping the scroll offset of a node that is only moved.
 * @param {Node} parent @param {any} dom @param {Node|null} anchor
 */
function move(parent, dom, anchor) {
  const attached = dom.parentNode === parent && dom.nodeType === 1;
  const top = attached ? dom.scrollTop : 0;
  const left = attached ? dom.scrollLeft : 0;
  parent.insertBefore(dom, anchor);
  if (top) dom.scrollTop = top;
  if (left) dom.scrollLeft = left;
}

/**
 * The focused element as seen from `container`: inside a shadow tree the document only reports
 * the shadow host, the shadow root knows the element itself.
 * @param {Document} doc @param {any} container
 * @returns {any}
 */
function activeElementFor(doc, container) {
  const root = typeof container.getRootNode === 'function' ? container.getRootNode() : null;
  if (root && root !== doc && root.nodeType === 11 && 'activeElement' in root) {
    return root.activeElement;
  }
  return doc.activeElement;
}

/**
 * Remember the focused element inside `container` and its text selection.
 * @param {Document} doc @param {Node} container
 * @returns {{ el: any, start: number|null, end: number|null, direction: string|undefined }|null}
 */
function captureFocus(doc, container) {
  const el = activeElementFor(doc, container);
  if (!el || el === doc.body || el === container || !container.contains(el)) return null;
  let start = null;
  let end = null;
  let direction;
  try {
    if (typeof el.selectionStart === 'number') {
      start = el.selectionStart;
      end = el.selectionEnd;
      direction = el.selectionDirection;
    }
  } catch {
    // input types without a text selection throw on access
  }
  return { el, start, end, direction };
}

/**
 * The element whose focus an earlier render of `container` had to give up, when it is still there
 * and the focus went nowhere else in the meantime (the browser drops it to the page when the
 * focused control is disabled; a user who moved on is left alone).
 * @param {Document} doc @param {Node} container
 * @returns {ReturnType<typeof captureFocus>}
 */
function parkedFocus(doc, container) {
  const el = PARKED.get(container);
  if (!el) return null;
  const active = activeElementFor(doc, container);
  const idle = !active || active === doc.body || active === doc.documentElement || active === el;
  if (!idle || !container.contains(el)) {
    PARKED.delete(container);
    return null;
  }
  return { el, start: null, end: null, direction: undefined };
}

/**
 * Give the focus (and selection) back to an element that survived the render but lost them
 * because it was moved or its value was rewritten. When it cannot take the focus right now (the
 * render disabled it), it is remembered for the render that makes it focusable again.
 * @param {Document} doc @param {Node} container @param {ReturnType<typeof captureFocus>} saved
 */
function restoreFocus(doc, container, saved) {
  if (!saved || !container.contains(saved.el)) {
    PARKED.delete(container);
    return;
  }
  const el = saved.el;
  const unfocusable =
    el.disabled === true || (typeof el.matches === 'function' && el.matches(':disabled'));
  if (unfocusable) PARKED.set(container, el);
  else PARKED.delete(container);
  if (activeElementFor(doc, container) !== el && typeof el.focus === 'function') {
    el.focus({ preventScroll: true });
  }
  if (saved.start === null || activeElementFor(doc, container) !== el) return;
  try {
    if (el.selectionStart !== saved.start || el.selectionEnd !== saved.end) {
      const max = typeof el.value === 'string' ? el.value.length : 0;
      el.setSelectionRange(
        Math.min(saved.start, max),
        Math.min(saved.end === null ? saved.start : saved.end, max),
        saved.direction
      );
    }
  } catch {
    // not a text control after all
  }
}

/**
 * Render `vnode` (a virtual node, an array of children, text, a DOM node, or `null` to clear) as
 * the content of `container`, diffing against what the previous `render` call put there: elements
 * are reused by `key` (or by position and tag), their props, listeners and children are patched
 * and only what changed is touched, so the focused element, its selection, form values and scroll
 * positions survive; a focused control that a render disables (a button while its action runs)
 * gets the focus back from the render that enables it again, unless the user moved on meanwhile.
 * Children of `container` that were not rendered by this function are left in
 * place (new content is appended after them on the first render). `render(container, null)`
 * removes everything it rendered and releases listeners and refs. Effects: dom.
 * @param {Element|DocumentFragment} container
 * @param {VChild} vnode
 * @returns {void}
 * @throws {ValidationError} when `container` is not an element, or the tree holds an element the
 *   UI layer never creates (`script`, `style`, `base`, `meta`, `link`, `object`, `embed`)
 */
export function render(container, vnode) {
  if (!isParentNode(container)) {
    throw invalid('render: container must be a DOM element', 'container', 'type');
  }
  const doc = /** @type {Document} */ (container.ownerDocument || globalDocument());
  const svg =
    /** @type {any} */ (container).namespaceURI === SVG_NS &&
    String(/** @type {any} */ (container).localName).toLowerCase() !== 'foreignobject';
  const saved = captureFocus(doc, container) || parkedFocus(doc, container);
  reconcile(container, flattenChildren(vnode, []), svg, doc);
  restoreFocus(doc, container, saved);
}

/**
 * Turn a virtual node into a real, detached DOM element (listeners and refs attached): what a pure
 * renderer hands to a host that is not using the virtual DOM (`ui.renderOfferCard(offer)` returns
 * an `HTMLElement`). A tree with exactly one root element gives that element; anything else
 * (several roots, text only, nothing) comes wrapped in a `<div>`. Inside a builder's view use the
 * virtual node itself instead, so it is diffed rather than rebuilt. Effects: dom (creates nodes,
 * inserts nothing into the document).
 * @param {VChild} vnode
 * @returns {HTMLElement}
 * @throws {ValidationError} without a document, or as `render`
 */
export function toElement(vnode) {
  const doc = globalDocument();
  if (!doc) throw invalid('toElement: no document to create elements in', 'vnode', 'no_document');
  const holder = doc.createElement('div');
  render(holder, vnode);
  const only = holder.childNodes.length === 1 ? holder.firstChild : null;
  if (only && only.nodeType === 1) {
    holder.removeChild(only);
    META.delete(holder);
    return /** @type {HTMLElement} */ (only);
  }
  return holder;
}

// ── bind ────────────────────────────────────────────────────────────────────────────────────────

/**
 * The store behind a store, a client or a `UI`.
 * @param {any} source
 * @returns {import('../state/store.js').Store}
 */
function storeOf(source) {
  const candidates = [
    source,
    source && source.store,
    source && source.client && source.client.store,
  ];
  for (const candidate of candidates) {
    if (
      candidate &&
      typeof candidate.subscribe === 'function' &&
      typeof candidate.getState === 'function'
    ) {
      return candidate;
    }
  }
  throw new ConfigError('bind: the first argument must be a store, a client or a ui', {
    details: { path: 'source' },
  });
}

/**
 * Options of `bind`.
 * @typedef {Object} BindOptions
 * @property {Element} [container]  When given, the value `renderFn` returns is `render`ed into it.
 * @property {(a: any, b: any) => boolean} [equality]  Skips a run when the selected value is equal
 *   to the previous one. Defaults to shallow equality.
 * @property {'microtask'|'frame'|'sync'} [schedule='microtask']  How runs are batched: once per
 *   microtask (default), once per animation frame, or immediately.
 * @property {boolean} [immediate=true]  Run once at once with the current value.
 */

/**
 * The one live ui of the document, for the short form of `bind`.
 * @returns {UI}
 * @throws {ConfigError} when the document has no live ui, or more than one
 */
function soleUi() {
  const doc = globalDocument();
  const live = doc ? Array.from(docState(doc).uis) : [];
  if (live.length === 1) return live[0];
  throw new ConfigError(
    live.length === 0
      ? 'bind(selector, renderFn): no ui to bind to; create one with createUI, or pass a store, a client or a ui first'
      : 'bind(selector, renderFn): several uis are live; use ui.bind, or pass a store, a client or a ui first',
    { details: { path: 'source', live: live.length } }
  );
}

/**
 * Re-run `renderFn(value, previous)` whenever the value `selector(state)` picks from the store
 * changes. Two call forms:
 *
 * - `bind(selector, renderFn, options?)` (the form of docs/api/10-ui.md) binds to the store of the
 *   document's ui and ends with it; it needs exactly one live ui in the document.
 * - `bind(source, selector, renderFn, options?)` names the store, client or ui itself: use it with
 *   several uis, without a DOM, or for a store of your own. `ui.bind(selector, renderFn, options?)`
 *   is the same bound to that ui (and ends with `ui.destroy()`).
 *
 * Runs are batched (several store commits in one tick produce one run with the latest value),
 * nothing runs when the selected value is equal to the one last rendered, and nothing ever runs
 * after the returned `off()`. With `options.container` the returned virtual node is rendered into
 * it (and removed again by `off()`). A selector that throws (for instance because an optional
 * module registered no slice) selects `undefined`. Effects: dom (with `container`) · store
 * subscription.
 * @template T
 * @param {object|((state: Record<string, any>) => T)} source  A store, a client or a `UI`; or the
 *   selector, in the short form (every following argument then moves up one place).
 * @param {((state: Record<string, any>) => T)|((value: T, previous: T|undefined) => VChild|void)} selector
 * @param {((value: T, previous: T|undefined) => VChild|void)|BindOptions} [renderFn]
 * @param {BindOptions} [options]
 * @returns {() => void} off (idempotent)
 * @throws {ConfigError} when there is no store to bind to or an argument is not a function
 */
export function bind(source, selector, renderFn, options = {}) {
  if (
    typeof source === 'function' &&
    typeof (/** @type {any} */ (source).subscribe) !== 'function'
  ) {
    return soleUi().bind(
      /** @type {any} */ (source),
      /** @type {any} */ (selector),
      /** @type {any} */ (renderFn)
    );
  }
  const store = storeOf(source);
  if (typeof selector !== 'function' || typeof renderFn !== 'function') {
    throw new ConfigError('bind: selector and renderFn must be functions', {
      details: { path: typeof selector !== 'function' ? 'selector' : 'renderFn' },
    });
  }
  const o = isObject(options) ? options : {};
  const container = isParentNode(o.container) ? o.container : null;
  const equality = typeof o.equality === 'function' ? o.equality : shallowEqual;
  const mode = o.schedule === 'frame' || o.schedule === 'sync' ? o.schedule : 'microtask';
  /** @param {Record<string, any>} state */
  const pick = (state) => {
    try {
      return selector(state);
    } catch {
      return undefined;
    }
  };

  let stopped = false;
  let scheduled = false;
  let ran = false;
  /** @type {number|null} */
  let frame = null;
  let value = pick(store.getState());
  /** @type {any} */
  let rendered;

  const run = () => {
    scheduled = false;
    frame = null;
    if (stopped) return;
    // the value may have gone there and back again since the run was scheduled
    if (ran && equality(value, rendered)) return;
    const previous = rendered;
    rendered = value;
    ran = true;
    const out = /** @type {Function} */ (renderFn)(value, previous);
    if (container && !stopped) render(container, /** @type {VChild} */ (out));
  };
  const schedule = () => {
    if (stopped || scheduled) return;
    if (mode === 'sync') {
      run();
      return;
    }
    scheduled = true;
    if (mode === 'frame' && typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(run);
    } else {
      microtask(run);
    }
  };
  const unsubscribe = store.subscribe(
    pick,
    (next) => {
      value = next;
      schedule();
    },
    { equality }
  );
  if (o.immediate !== false) run();

  return () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    if (container) render(container, null);
  };
}

// ── DOM helpers ─────────────────────────────────────────────────────────────────────────────────

/**
 * Resolve what a builder was given as its container: an element (or `DocumentFragment`) is
 * returned as is, a selector string is looked up in the document, `null` / `undefined` mean
 * "headless" and give `null`. Effects: none.
 * @param {Element|DocumentFragment|string|null|undefined} container
 * @param {Document} [doc]  Document a selector is resolved in; defaults to the global one.
 * @returns {Element|DocumentFragment|null}
 * @throws {ValidationError} when the selector matches nothing (or there is no document), or
 *   `container` is neither an element, a string nor nullish
 */
export function resolveContainer(container, doc) {
  if (container === null || container === undefined) return null;
  if (isParentNode(container)) return container;
  if (typeof container === 'string') {
    const root = doc || globalDocument();
    /** @type {Element|null} */
    let found;
    try {
      found = root ? root.querySelector(container) : null;
    } catch {
      found = null; // an invalid selector is reported like one that matches nothing
    }
    if (!found) {
      throw invalid(`container: no element matches "${container}"`, 'container', 'not_found');
    }
    return found;
  }
  throw invalid('container must be an element, a selector string or null', 'container', 'type');
}

/**
 * Event delegation: one listener on `root` that calls `handler(event, match)` (with `this` set to
 * `match`) when the event started on, or inside, a descendant of `root` matching `selector`.
 * `focus` / `blur` are listened to in the capture phase because they do not bubble. Effects: dom
 * (one listener, removed by the returned function).
 * @param {Element|Document} root
 * @param {string} event  DOM event name (`'click'`, `'keydown'`, …).
 * @param {string} selector  CSS selector of the elements to act on.
 * @param {(event: Event, match: Element) => void} handler
 * @param {boolean|AddEventListenerOptions} [options]
 * @returns {() => void} off (idempotent)
 * @throws {ValidationError} when an argument has the wrong type
 */
export function delegate(root, event, selector, handler, options) {
  if (!root || typeof (/** @type {any} */ (root).addEventListener) !== 'function') {
    throw invalid('delegate: root must be an element', 'root', 'type');
  }
  if (typeof event !== 'string' || typeof selector !== 'string' || typeof handler !== 'function') {
    throw invalid(
      'delegate: event and selector must be strings, handler a function',
      'event',
      'type'
    );
  }
  /** @param {Event} e */
  const listener = (e) => {
    let node = /** @type {any} */ (e.target);
    if (node && node.nodeType !== 1) node = node.parentElement;
    if (!node || typeof node.closest !== 'function') return;
    const match = node.closest(selector);
    if (match && match !== root && root.contains(match)) handler.call(match, e, match);
  };
  const capture =
    event === 'focus' || event === 'blur' || event === 'mouseenter' || event === 'mouseleave';
  const opts = options === undefined ? capture : options;
  root.addEventListener(event, listener, opts);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    root.removeEventListener(event, listener, opts);
  };
}

const TABBABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'iframe',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]',
  '[tabindex]',
].join(',');

/**
 * `true` when `el` or one of its ancestors up to `root` is hidden (`hidden`, `inert`,
 * `display: none`, `visibility: hidden`, or the content of a closed `<details>`).
 * @param {any} el @param {Element} root
 * @returns {boolean}
 */
function isHidden(el, root) {
  const view = el.ownerDocument && el.ownerDocument.defaultView;
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.hasAttribute('inert')) return true;
    const parent = node.parentElement;
    if (parent && node !== root && parent.localName === 'details' && !parent.hasAttribute('open')) {
      // only the first <summary> of a closed <details> is shown
      const summary = Array.from(parent.children).find((c) => c.localName === 'summary');
      if (node !== summary) return true;
    }
    if (view && typeof view.getComputedStyle === 'function') {
      const style = view.getComputedStyle(node);
      if (style && style.display === 'none') return true;
      if (
        node === el &&
        style &&
        (style.visibility === 'hidden' || style.visibility === 'collapse')
      ) {
        return true;
      }
    }
    if (node === root) break;
  }
  return false;
}

/**
 * The elements inside `root` a user can reach with the Tab key, in document order: links, buttons,
 * form controls, `[tabindex]` ≥ 0 and editable content, minus everything disabled (also through a
 * disabled `fieldset`), `type="hidden"`, `tabindex="-1"`, `hidden`, `inert`, not displayed or
 * folded away in a closed `<details>`.
 * Effects: none.
 * @param {Element} root
 * @returns {HTMLElement[]}
 */
export function tabbable(root) {
  if (!isElement(root)) return [];
  /** @type {HTMLElement[]} */
  const out = [];
  for (const node of Array.from(root.querySelectorAll(TABBABLE_SELECTOR))) {
    const el = /** @type {any} */ (node);
    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) < 0) continue;
    if (el.getAttribute('contenteditable') === 'false') continue;
    if (el.localName === 'input' && String(el.getAttribute('type')).toLowerCase() === 'hidden')
      continue;
    let disabled = el.disabled === true;
    if (!disabled && typeof el.matches === 'function') {
      try {
        disabled = el.matches(':disabled');
      } catch {
        disabled = false;
      }
    }
    if (disabled || isHidden(el, root)) continue;
    out.push(el);
  }
  return out;
}

/**
 * Options of `focusTrap`.
 * @typedef {Object} FocusTrapOptions
 * @property {HTMLElement|string|null|false} [initialFocus]  Element (or selector inside the trap)
 *   focused on activation; `false` leaves the focus where it is. Default: the first tabbable
 *   element, else the trap element itself.
 * @property {HTMLElement|null|false} [returnFocus]  Element focused on release; `false` restores
 *   nothing. Default: the element that had the focus when the trap was activated.
 * @property {(event: KeyboardEvent) => void} [onEscape]  Called when Escape is pressed in the trap.
 */

/**
 * Keep keyboard focus inside `el` (dialogs, sheets, popovers): Tab and Shift+Tab cycle through its
 * tabbable descendants (hidden and disabled ones are skipped, the list is re-read on every key
 * press so content may change), focus that escapes is pulled back, and the returned `release()`
 * restores the focus to where it was. Traps stack per document: only the most recent one is
 * active, and releasing it re-activates the one below. Effects: dom (focus, two document
 * listeners while active, `tabindex="-1"` on `el` when it has none).
 * @param {HTMLElement} el
 * @param {FocusTrapOptions} [options]
 * @returns {() => void} release (idempotent)
 * @throws {ValidationError} when `el` is not an element
 */
export function focusTrap(el, options = {}) {
  if (!isElement(el)) throw invalid('focusTrap: el must be an element', 'el', 'type');
  const o = isObject(options) ? options : {};
  const doc = /** @type {Document} */ (el.ownerDocument);
  const state = docState(doc);
  const previous = /** @type {any} */ (doc.activeElement);
  const addedTabindex = !el.hasAttribute('tabindex');
  if (addedTabindex) el.setAttribute('tabindex', '-1');

  /** @param {any} target */
  const focusOn = (target) => {
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  };
  /** @param {any} e */
  const onKey = (e) => {
    if (e.key === 'Escape' || e.key === 'Esc') {
      if (typeof o.onEscape === 'function') o.onEscape(e);
      return;
    }
    if (e.key !== 'Tab') return;
    const items = tabbable(el);
    if (items.length === 0) {
      e.preventDefault();
      focusOn(el);
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = doc.activeElement;
    if (e.shiftKey && (active === first || active === el || !el.contains(active))) {
      e.preventDefault();
      focusOn(last);
    } else if (!e.shiftKey && (active === last || !el.contains(active))) {
      e.preventDefault();
      focusOn(first);
    }
  };
  /** @param {any} e */
  const onFocus = (e) => {
    const target = e.target;
    if (target && target.nodeType === 1 && !el.contains(target)) focusOn(tabbable(el)[0] || el);
  };
  const entry = {
    /** @param {any} e */
    onKey: (e) => {
      if (state.traps[state.traps.length - 1] === entry) onKey(e);
    },
    /** @param {any} e */
    onFocus: (e) => {
      if (state.traps[state.traps.length - 1] === entry) onFocus(e);
    },
  };
  state.traps.push(entry);
  doc.addEventListener('keydown', entry.onKey, true);
  doc.addEventListener('focusin', entry.onFocus, true);

  if (o.initialFocus !== false) {
    let target = null;
    if (typeof o.initialFocus === 'string') target = el.querySelector(o.initialFocus);
    else if (isElement(o.initialFocus)) target = o.initialFocus;
    focusOn(target || tabbable(el)[0] || el);
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    doc.removeEventListener('keydown', entry.onKey, true);
    doc.removeEventListener('focusin', entry.onFocus, true);
    const at = state.traps.indexOf(entry);
    if (at !== -1) state.traps.splice(at, 1);
    if (addedTabindex) el.removeAttribute('tabindex');
    if (o.returnFocus === false) return;
    const back = isElement(o.returnFocus) ? o.returnFocus : previous;
    if (back && back !== doc.body && back.isConnected !== false) focusOn(back);
  };
}

/**
 * Find or create the live region of one politeness in `doc.body`.
 * @param {Document} doc @param {'polite'|'assertive'} politeness
 * @returns {{ region: any, created: boolean }}
 */
function liveRegion(doc, politeness) {
  let region = doc.querySelector(`[data-wf-live="${politeness}"]`);
  if (region) return { region, created: false };
  region = doc.createElement('div');
  region.setAttribute('data-wf-live', politeness);
  region.setAttribute('aria-live', politeness);
  region.setAttribute('aria-atomic', 'true');
  region.setAttribute('role', politeness === 'assertive' ? 'alert' : 'status');
  region.className = 'wf-visually-hidden';
  // The one inline style of the UI layer: a live region must stay invisible even when the host
  // opted out of the stylesheet. It goes through the CSSOM, so a strict CSP allows it.
  const style = /** @type {any} */ (region).style;
  if (style) {
    style.setProperty('position', 'absolute');
    style.setProperty('width', '1px');
    style.setProperty('height', '1px');
    style.setProperty('margin', '-1px');
    style.setProperty('padding', '0');
    style.setProperty('border', '0');
    style.setProperty('overflow', 'hidden');
    style.setProperty('clip-path', 'inset(50%)');
    style.setProperty('white-space', 'nowrap');
  }
  doc.body.appendChild(region);
  return { region, created: true };
}

/**
 * Say `message` to screen-reader users without moving the focus. There is one polite and one
 * assertive live region per document (`[data-wf-live]`, appended to `<body>` on first use and
 * visually hidden); each call replaces the region's content with a fresh node, so repeating the
 * same message is announced again. An empty message clears the region. Does nothing without a
 * document. Effects: dom.
 * @param {string} message
 * @param {'polite'|'assertive'} [politeness='polite']  `'assertive'` interrupts; keep it for errors.
 * @returns {void}
 */
export function announce(message, politeness = 'polite') {
  const doc = globalDocument();
  if (!doc || !doc.body) return;
  const { region } = liveRegion(doc, politeness === 'assertive' ? 'assertive' : 'polite');
  const text = message === null || message === undefined ? '' : String(message);
  while (region.firstChild) region.removeChild(region.firstChild);
  if (!text) return;
  const node = doc.createElement('div');
  node.appendChild(doc.createTextNode(text));
  region.appendChild(node);
}

/**
 * Append `node` to the overlay container, outside any clipping or stacking context of the page:
 * `target` when given, else the document's shared `[data-wf-portal]` container (created at the end
 * of `<body>` on first use). `ui.portal(node)` does the same with the ui's own themed container
 * (`options.portal` or a lazily created one that `ui.destroy()` removes). Effects: dom.
 * @param {Node} node
 * @param {HTMLElement|null} [target]
 * @returns {HTMLElement}  The container `node` now lives in.
 * @throws {ValidationError} when `node` is not a DOM node or there is no document
 */
export function portal(node, target) {
  if (!isDomNode(node)) throw invalid('portal: node must be a DOM node', 'node', 'type');
  /** @type {any} */
  let host = isElement(target) ? target : null;
  if (!host) {
    const doc = node.ownerDocument || globalDocument();
    if (!doc || !doc.body) throw invalid('portal: no document to append to', 'node', 'no_document');
    host = doc.querySelector('[data-wf-portal=""]');
    if (!host) {
      host = doc.createElement('div');
      host.setAttribute('data-wf-portal', '');
      host.className = 'wf-root wf-portal';
      doc.body.appendChild(host);
    }
  }
  host.appendChild(node);
  return host;
}

// ── formatters ──────────────────────────────────────────────────────────────────────────────────

/**
 * Display formatters bound to a ui (`ui.fmt`). Every function reads the locale, the 12 / 24-hour
 * preference and the options at call time, so a re-render after `prefs:change` shows the new
 * format. `null` / `undefined` give `''` and a malformed value gives `''` plus a logger warning:
 * a formatter never throws inside a view.
 * @typedef {Object} Formatters
 * @property {(m: Money|null|undefined, options?: { display?: 'symbol'|'code'|'narrow', fraction?: 'auto'|number, signDisplay?: string, locale?: string }) => string} money
 *   `{ amount, currency }` → `₹1,234.50`. `display` defaults to the ui's `currencyDisplay`.
 * @property {(dt: string|Date|number|null|undefined, options?: { hour12?: boolean, tz?: 'airport'|'local'|string, locale?: string }) => string} time
 *   Time of day. An ISO string is shown as the wall clock it spells out, whatever its offset
 *   (the airport's local time), never converted to the viewer's zone; pass `tz: 'local'` only
 *   for instants that are not airport times (expiry, "booked at"). A `Date` or a timestamp is an
 *   instant without a wall clock of its own and is always shown in the viewer's zone.
 * @property {(d: string|Date|number|null|undefined, options?: { style?: 'short'|'medium'|'long'|'weekday', locale?: string }) => string} date
 *   Calendar date, `style` defaulting to the ui's `dateFormat`. Reads the date as written (no zone shift).
 * @property {(dt: string|Date|number|null|undefined, options?: { style?: 'short'|'medium'|'long'|'weekday', hour12?: boolean, tz?: 'airport'|'local'|string, locale?: string }) => string} dateTime
 *   Date and time together, same rules as `date` and `time`.
 * @property {(a: string|Date|number|null|undefined, b?: string|Date|number|null, options?: { style?: 'short'|'medium'|'long'|'weekday', locale?: string }) => string} dateRange
 *   `2 – 9 Nov 2026`.
 * @property {(minutes: number|null|undefined, options?: { style?: 'short'|'long'|'compact', locale?: string }) => string} duration
 *   Minutes → `2h 35m`.
 * @property {(n: number|string|null|undefined, options?: Intl.NumberFormatOptions) => string} number
 *   Locale-aware number.
 */

/**
 * Build the display formatters of a ui (also available as `ui.fmt`): `money`, `time`, `date`,
 * `dateTime`, `dateRange`, `duration`, `number`. They honour the client's locale
 * (`client.i18n.getLocale()`), `prefs.hour12` (overridden by the ui's `hour12` option), the ui's
 * `dateFormat` and `currencyDisplay`, and keep airport-local times intact. Effects: none.
 * @param {UI} ui
 * @returns {Formatters}
 * @throws {ConfigError} when `ui` is not a ui created by `createUI`
 */
export function formatters(ui) {
  if (!ui || !ui.client || !ui.options) {
    throw new ConfigError('formatters: a ui created by createUI is required', {
      details: { path: 'ui' },
    });
  }
  const client = /** @type {any} */ (ui.client);
  const locale = () => {
    try {
      return client.i18n.getLocale();
    } catch {
      return undefined;
    }
  };
  const hour12 = () => {
    if (typeof ui.options.hour12 === 'boolean') return ui.options.hour12;
    try {
      const prefs = typeof client.getPrefs === 'function' ? client.getPrefs() : null;
      return prefs && typeof prefs.hour12 === 'boolean' ? prefs.hour12 : undefined;
    } catch {
      return undefined;
    }
  };
  /**
   * @param {string} what @param {unknown} value @param {() => string} fn
   * @returns {string}
   */
  const guard = (what, value, fn) => {
    if (value === null || value === undefined || value === '') return '';
    try {
      return fn();
    } catch (error) {
      log(client, 'warn', `fmt.${what} could not format a value`, { error });
      return '';
    }
  };
  /** @param {Record<string, any>|undefined} o @returns {Record<string, any>} */
  const opts = (o) => (isObject(o) ? o : {});

  return Object.freeze({
    money: (m, options) =>
      guard('money', m, () => {
        const o = opts(options);
        return formatMoney(/** @type {Money} */ (m), {
          display: ui.options.currencyDisplay,
          ...o,
          locale: o.locale || locale(),
        });
      }),
    time: (dt, options) =>
      guard('time', dt, () => {
        const o = opts(options);
        const h12 = typeof o.hour12 === 'boolean' ? o.hour12 : hour12();
        /** @type {Record<string, any>} */
        const out = { locale: o.locale || locale(), tz: o.tz || 'airport' };
        if (h12 !== undefined) out.hour12 = h12;
        return formatTime(/** @type {any} */ (dt), out);
      }),
    date: (d, options) =>
      guard('date', d, () => {
        const o = opts(options);
        return formatDate(/** @type {any} */ (d), {
          style: o.style || ui.options.dateFormat,
          locale: o.locale || locale(),
        });
      }),
    dateTime: (dt, options) =>
      guard('dateTime', dt, () => {
        const o = opts(options);
        const h12 = typeof o.hour12 === 'boolean' ? o.hour12 : hour12();
        /** @type {Record<string, any>} */
        const out = {
          style: o.style || ui.options.dateFormat,
          locale: o.locale || locale(),
          tz: o.tz || 'airport',
        };
        if (h12 !== undefined) out.hour12 = h12;
        return formatDateTime(/** @type {any} */ (dt), out);
      }),
    dateRange: (a, b, options) =>
      guard('dateRange', a, () => {
        const o = opts(options);
        return formatDateRange(/** @type {any} */ (a), /** @type {any} */ (b), {
          style: o.style || ui.options.dateFormat,
          locale: o.locale || locale(),
        });
      }),
    duration: (minutes, options) =>
      guard('duration', minutes, () => {
        const o = opts(options);
        return formatDuration(/** @type {number} */ (minutes), {
          style: o.style || 'short',
          locale: o.locale || locale(),
        });
      }),
    number: (n, options) =>
      guard('number', n, () => client.i18n.formatNumber(/** @type {any} */ (n), options)),
  });
}

// ── icons ───────────────────────────────────────────────────────────────────────────────────────

const CIRCLE = 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18z';

/**
 * Built-in icons: 24 × 24 stroke paths drawn with `currentColor`. Replace or extend them with
 * `ui.setIcons` / `options.icons`.
 * @type {Readonly<Record<string, string|string[]>>}
 */
const ICONS = Object.freeze({
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  'chevron-down': 'M6 9l6 6 6-6',
  'chevron-up': 'M6 15l6-6 6 6',
  'chevron-left': 'M15 6l-6 6 6 6',
  'chevron-right': 'M9 6l6 6-6 6',
  'arrow-left': 'M19 12H5M11 6l-6 6 6 6',
  'arrow-right': 'M5 12h14M13 6l6 6-6 6',
  swap: 'M7 4L3 8l4 4M3 8h14M17 12l4 4-4 4M21 16H7',
  search: 'M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM20 20l-4-4',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  clock: [CIRCLE, 'M12 7v5l3 2'],
  user: 'M12 12a4 4 0 1 0 0-8a4 4 0 0 0 0 8zM4 20c0-3.3 3.6-6 8-6s8 2.7 8 6',
  plane:
    'M10.5 3.5a1.5 1.5 0 0 1 3 0V9l7.5 4.5v2L13.5 13v5l2 1.5V21L12 20l-3.5 1v-1.5l2-1.5v-5L3 15.5v-2L10.5 9V3.5z',
  bag: 'M7 8h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1zM9 8V5h6v3M10 12v5M14 12v5',
  seat: 'M7 4v9a2 2 0 0 0 2 2h7v5M7 11h8M5 20h13',
  meal: 'M7 3v8M5 3v5a2 2 0 0 0 4 0V3M7 11v10M17 3c-2 2-2 7 0 9v9',
  filter: 'M4 5h16l-6 7v6l-4 2v-8L4 5z',
  sort: 'M7 5v14M4 16l3 3 3-3M17 19V5M14 8l3-3 3 3',
  edit: 'M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
  download: 'M12 4v11M7 11l5 5 5-5M5 20h14',
  share: 'M12 15V4M8 8l4-4 4 4M6 12v7a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-7',
  external: 'M14 5h5v5M19 5l-8 8M17 14v5H5V7h5',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  shield: 'M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6l8-3z',
  card: 'M3 6h18v12H3zM3 10h18M7 15h3',
  wallet: 'M3 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zM3 7l12-3v3M16 13.5h2',
  ticket:
    'M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4V8zM14 6v12',
  tag: 'M3 12V4h8l10 10-8 8L3 12zM7.5 8.5h.01',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4l2-2zM10 20a2 2 0 0 0 4 0',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9L3.5 9.7l5.9-.8L12 3.5z',
  heart: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z',
  phone:
    'M6 3h4l1.5 5-2 1.5a12 12 0 0 0 5 5l1.5-2 5 1.5v4a2 2 0 0 1-2 2A16 16 0 0 1 4 5a2 2 0 0 1 2-2z',
  mail: 'M3 6h18v12H3zM3 7l9 6 9-6',
  globe: [CIRCLE, 'M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18'],
  location:
    'M12 21s-7-6.3-7-11a7 7 0 0 1 14 0c0 4.7-7 11-7 11zM12 8a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5z',
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4v-9z',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6z',
  menu: 'M4 7h16M4 12h16M4 17h16',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  info: [CIRCLE, 'M12 11v5M12 8h.01'],
  help: [CIRCLE, 'M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.7M12 17h.01'],
  warning: 'M12 4L2.5 20h19L12 4zM12 10v4M12 17h.01',
  error: [CIRCLE, 'M9 9l6 6M15 9l-6 6'],
  success: [CIRCLE, 'M8 12.5l3 3 5-6'],
  spinner: 'M12 3a9 9 0 1 0 9 9',
});

/** Icons that point in the reading direction and are mirrored in right-to-left layouts. */
const DIRECTIONAL_ICONS = new Set(['chevron-left', 'chevron-right', 'arrow-left', 'arrow-right']);

// ── createUI ────────────────────────────────────────────────────────────────────────────────────

/**
 * A partial renderer: receives the data of the partial, `h` and the ui, returns what to render.
 * @typedef {(ctx: any, h: typeof import('./core.js').h, ui: UI) => VChild} TemplateFn
 */

/**
 * An icon definition for `ui.setIcons`: SVG path data for a 24 × 24 stroke icon, several paths, a
 * ready virtual node, or a function returning one.
 * @typedef {string|string[]|VNode|((props: { name: string, label?: string, size?: number|string, class?: unknown }, h: typeof import('./core.js').h, ui: UI) => VChild)} IconDef
 */

/**
 * A component factory: `ui.registerComponent('buildX', factory)` makes `ui.buildX(...args)` call
 * `factory(ui, ...args)`. Builders have the shape `(ui, container, options) => Handle`, pure
 * renderers `(ui, data, options) => HTMLElement | VNode`.
 * @typedef {(ui: UI, ...args: any[]) => any} ComponentFactory
 */

/**
 * Replacement for the built-in `render` (`options.renderer`): draws `vnode` into `container` and
 * clears it when `vnode` is `null`.
 * @typedef {(container: Element|DocumentFragment, vnode: VChild) => void} RendererFn
 */

/**
 * Options of `createUI`.
 * @typedef {Object} UIOptions
 * @property {string|Record<string, string|number|null>} [theme]  Initial theme, as for `ui.setTheme`.
 * @property {string} [classPrefix='wf']  Prefix of every class the UI writes (`wf-search-form`).
 *   The shipped stylesheet is written for `wf`; another prefix means the host styles everything.
 * @property {boolean} [injectStyles=true]  When `true` and `cssText` (or `stylesHref`) is given, add
 *   the stylesheet to the document once, as the first child of `<head>` so that the host's own
 *   stylesheets override it. With `false`, or without either, nothing is injected and the DOM
 *   stays fully functional (the host links `@wayfarer/sdk/styles.css` or styles it itself).
 * @property {string} [cssText]  Stylesheet text injected as one `<style data-wf-styles>`.
 * @property {string} [stylesHref]  Stylesheet URL injected as one `<link data-wf-styles>` (used
 *   when `cssText` is absent).
 * @property {string} [nonce]  CSP nonce set on the injected `<style>` / `<link>`.
 * @property {Record<string, TemplateFn>} [templates]  Partials registered at creation.
 * @property {Record<string, IconDef>} [icons]  Icons registered at creation.
 * @property {Record<string, ComponentFactory>} [components]  Components registered at creation.
 * @property {Record<string, any>} [messages]  Default English strings registered at creation.
 * @property {'short'|'medium'|'long'|'weekday'} [dateFormat='medium']  Default style of `fmt.date`.
 * @property {boolean} [hour12]  Force a 12 / 24-hour clock; default `prefs.hour12`, else the locale's.
 * @property {'symbol'|'code'|'narrow'} [currencyDisplay='symbol']  Default of `fmt.money`.
 * @property {'ltr'|'rtl'|'auto'} [direction='auto']  As `ui.setDirection`.
 * @property {'comfortable'|'compact'} [density='comfortable']  As `ui.setDensity`.
 * @property {RendererFn|{ render: RendererFn }} [renderer]  Replaces the built-in DOM renderer for
 *   every builder and `ui.mount`.
 * @property {HTMLElement} [portal]  Container overlays are appended to; default: a lazily created
 *   `<div data-wf-portal>` at the end of `<body>`.
 * @property {Element|string} [root]  An element (or selector) of the host that wraps its whole
 *   flights UI. It gets the scope class (`wf-scope`), theme, density, direction and tokens, so the
 *   host's own markup inside can use the `--wf-*` tokens; unlike a builder root (`wf-root`) it
 *   gets none of the stylesheet's element rules, so the host's headings, lists and links inside it
 *   stay as they are.
 */

/**
 * The ui object returned by `createUI`. Registered components are added as further members
 * (`ui.buildSearchForm(container, options)`, `ui.modal(options)`, …).
 * @typedef {Object} UI
 * @property {OtaClient} client  The client every builder talks to (public API only).
 * @property {Readonly<{ classPrefix: string, injectStyles: boolean, dateFormat: 'short'|'medium'|'long'|'weekday', hour12: boolean|undefined, currencyDisplay: 'symbol'|'code'|'narrow', nonce: string|undefined, renderer: unknown, portal: HTMLElement|null, root: Element|null }>} options
 *   The resolved options.
 * @property {string} prefix  The class prefix (`'wf'`).
 * @property {boolean} destroyed  `true` after `destroy()`.
 * @property {typeof import('./core.js').h} h  The `h` export (for hosts without a module import).
 * @property {typeof import('./core.js').html} html  The `html` export.
 * @property {(key: string, vars?: Record<string, unknown>, opts?: { count?: number, default?: string }) => string} t
 *   Translate: a message of the client's i18n bundles wins (so a host bundle overrides any UI
 *   string), else the English default registered with `addMessages`, else `opts.default`, else
 *   the key. ICU-lite syntax (`{name}`, plurals, select) as in `client.i18n.t`. Never throws.
 * @property {(map: Record<string, any>) => void} addMessages  Register default English strings.
 *   `map` is flat (`{ 'components.searchForm.submit': 'Search flights' }`) or nested; registering
 *   the same object again is a no-op, so every builder may call it first thing. Throws
 *   `ConfigError` (and registers nothing) when a key would sit under, or on top of, another
 *   message (`ui.filters.title` under the built-in `ui.filters`): a nested translation bundle
 *   could not hold both. Effects: none.
 * @property {() => Record<string, string>} messages  Every registered default, flat (for translators).
 * @property {Formatters} fmt  `formatters(ui)`.
 * @property {(block: string, element?: string|null|Record<string, unknown>|unknown[], modifiers?: string|unknown[]|Record<string, unknown>) => string} cls
 *   BEM class string with the prefix: `cls('card')` → `wf-card`; `cls('card', 'title')` →
 *   `wf-card__title`; `cls('card', 'title', { active: true, size: 'lg' })` → `wf-card__title
 *   wf-card__title--active wf-card__title--size-lg`; `cls('card', ['compact'])` → `wf-card
 *   wf-card--compact`. Modifiers: a string (space separated), an array or a `{ name: value }` map
 *   (`true` → `name`, a string / number → `name-value`, falsy → skipped).
 * @property {(suffix?: string) => string} id  A new document-unique id (`wf-email-3`) from a
 *   per-ui counter (deterministic: no randomness). Inside a builder prefer `ctx.id(name)`, which
 *   returns the same id on every render.
 * @property {(name: string, props?: { label?: string, size?: number|string, class?: unknown }) => VChild} icon
 *   Inline SVG icon as a virtual node; decorative (`aria-hidden`) unless `label` is given
 *   (`role="img"` + `aria-label`). `size` becomes its `width` / `height` (a number is pixels;
 *   default `1.25em`). Unknown names render an empty icon. Built-in names: close,
 *   check, plus, minus, chevron-down|up|left|right, arrow-left|right, swap, search, calendar, clock,
 *   user, plane, bag, seat, meal, filter, sort, edit, trash, download, share, external, copy,
 *   refresh, lock, shield, card, wallet, ticket, tag, bell, star, heart, phone, mail, globe,
 *   location, home, eye, menu, more, info, help, warning, error, success, spinner.
 * @property {(map: Record<string, IconDef>) => void} setIcons  Replace or add icons. Effects: re-render.
 * @property {(name: string, ctx?: any, fallback?: TemplateFn) => VChild} template  Render the
 *   partial `name`: the template registered by the host when there is one (a template that throws
 *   or returns `undefined` falls through), else `fallback(ctx, h, ui)`, else `null`.
 * @property {(name: string, fn: TemplateFn|null) => void} registerTemplate  Override a partial
 *   (`offerCard`, `segmentRow`, `priceTag`, `badge`, `error`, `unavailable`, …); `null` removes the
 *   override. Effects: re-render.
 * @property {(name: string, factory: ComponentFactory) => void} registerComponent  Make
 *   `ui[name](...args)` call `factory(ui, ...args)`. Throws `ConfigError` for a name of the core
 *   ui members. Effects: none.
 * @property {(name: string) => boolean} hasComponent
 * @property {(path: string) => boolean} available  Whether the client offers a module or function:
 *   `available('alerts')`, `available('search.calendar')`; `available('payments')` is `false` for
 *   the null payments port. Builders use it to render `ui.unavailable()` instead of throwing.
 * @property {(feature?: string) => VChild} unavailable  The shared "not available" notice (partial
 *   `unavailable`, message `components.core.unavailable`).
 * @property {(theme: string|Record<string, string|number|null>|null) => void} setTheme
 *   A string names the colour scheme written to `data-wf-theme` on every root (`'light'`, `'dark'`,
 *   `'auto'` to follow the system, or a custom name the host's stylesheet keys on). An object sets
 *   design tokens: keys are `--wf-*` custom properties, with or without the `--wf-` prefix
 *   (`'color-primary'`, `colorPrimary`, `'--wf-color-primary'`); `null` / `''` removes a token and
 *   the key `scheme` sets the colour scheme. `null` clears everything. Effects: dom.
 * @property {(dir: 'ltr'|'rtl'|'auto') => void} setDirection  Write `dir` on every root; `'auto'`
 *   (default) follows the locale: `dir="rtl"` for right-to-left languages, no attribute otherwise
 *   (the roots then take the direction of the page around them).
 * @property {(density: 'comfortable'|'compact') => void} setDensity  `data-wf-density` on every root.
 * @property {(el?: Element|null) => 'ltr'|'rtl'} direction  The direction in effect (for arrow-key
 *   handling): the one set with `setDirection`, else `'rtl'` for a right-to-left locale, else the
 *   direction the page gives `el` through a `dir` attribute on it or an ancestor (default: the
 *   host wrapper, else `<html>`). Pass the builder's element when it may sit in a region of its own.
 * @property {() => 'comfortable'|'compact'} density
 * @property {() => boolean} reducedMotion  Whether the user asked for reduced motion: check it
 *   before any motion driven from script (smooth scrolling, auto-advancing content); CSS
 *   transitions and animations inside a root are already switched off by the stylesheet.
 * @property {(container: Element|string, node: VChild|Handle) => () => void} mount  Render a
 *   virtual node (or place a DOM node / a handle's element) into a host container, which becomes a
 *   themed root. Calling it again for the same container re-renders. Returns `unmount`. Effects: dom.
 * @property {() => void} unmountAll  Destroy every live handle created through this ui and clear
 *   every `mount`ed container. The ui stays usable. Effects: dom.
 * @property {() => void} destroy  `unmountAll()`, then remove the injected stylesheet, the portal
 *   container and its nodes, the root classes / attributes / tokens this ui wrote and every
 *   subscription. Idempotent; the ui cannot be used afterwards. Also runs on `client:destroyed`.
 * @property {(node?: Node|null) => HTMLElement} portal  Append `node` to the ui's overlay container
 *   (`options.portal`, or a themed `<div data-wf-portal>` created on first use) and return the
 *   container. Without a node it only returns the container, which is what an overlay builder
 *   passes to `createBuilder` as its container.
 * @property {(message: string, politeness?: 'polite'|'assertive') => void} announce  As `announce`.
 * @property {<T>(selector: (state: Record<string, any>) => T, renderFn: (value: T, previous: T|undefined) => VChild|void, options?: BindOptions) => () => void} bind
 *   `bind` on this ui's store; the subscription also ends with `ui.destroy()`. Throws
 *   `ConfigError` on a destroyed ui.
 * @property {(disposable: (() => void)|{ destroy: () => void }) => () => void} adopt  Tie something
 *   to the ui's lifetime: it is destroyed (or called) by `unmountAll()` / `destroy()`. Returns
 *   `release`. `createBuilder` adopts every handle; hand-written components must do the same.
 * @property {(el: Element) => () => void} adoptRoot  Make `el` a themed root of SDK markup (root
 *   class, theme, density, direction, tokens; kept up to date). Returns `release`, which undoes it.
 * @property {(fn: (reason: 'locale'|'messages'|'prefs'|'templates'|'icons') => void) => () => void} onRefresh
 *   Called when something every view depends on changed. `createBuilder` re-renders on it.
 * @property {RendererFn} draw  Render through the configured renderer (`options.renderer` or `render`).
 */

/**
 * Default English strings of this script. Key rule of the UI layer: `components.<script>.<key>`, a
 * namespace of its own, because the client's built-in `ui.*` vocabulary has plain strings at
 * `ui.filters`, `ui.results`, … that no script namespace could sit under.
 */
const CORE_MESSAGES = Object.freeze({
  'components.core.unavailable': 'This feature is not available right now.',
});

/**
 * Initial value of the `ui` store slice (docs/README.md §5, "UI layer only"): a fresh object for
 * every client, so two clients never share the nested containers.
 * @returns {{ busy: Record<string, any>, toasts: any[], dialogs: any[], forms: Record<string, any> }}
 */
function uiSlice() {
  return { busy: {}, toasts: [], dialogs: [], forms: {} };
}

/**
 * Flatten a nested message tree into dotted keys.
 * @param {Record<string, any>} map @param {string} base @param {Map<string, string>} out
 */
function flattenMessages(map, base, out) {
  for (const key of Object.keys(map)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const value = map[key];
    const path = base ? `${base}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else if (typeof value === 'number' && Number.isFinite(value)) out.set(path, String(value));
    else if (isObject(value)) flattenMessages(value, path, out);
  }
}

/**
 * Names from a modifier argument of `ui.cls`.
 * @param {unknown} modifiers
 * @returns {string[]}
 */
function modifierNames(modifiers) {
  /** @type {string[]} */
  const out = [];
  if (!modifiers) return out;
  if (typeof modifiers === 'string') {
    for (const name of modifiers.split(/\s+/)) if (name) out.push(name);
  } else if (Array.isArray(modifiers)) {
    for (const item of modifiers) for (const name of modifierNames(item)) out.push(name);
  } else if (typeof modifiers === 'object') {
    for (const key of Object.keys(modifiers)) {
      const value = /** @type {Record<string, unknown>} */ (modifiers)[key];
      if (value === true) out.push(key);
      else if ((typeof value === 'string' && value) || typeof value === 'number') {
        out.push(`${key}-${value}`);
      }
    }
  }
  return out;
}

/**
 * `--wf-*` custom property name of a token key.
 * @param {string} key
 * @returns {string|null}
 */
function tokenName(key) {
  if (typeof key !== 'string' || !key) return null;
  if (key.startsWith('--')) return /^--[\w-]+$/.test(key) ? key : null;
  const kebab = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^wf-/, '');
  return /^[\w-]+$/.test(kebab) ? `--wf-${kebab}` : null;
}

/**
 * Create the ui every builder is bound to (docs/api/10-ui.md §1). It wires `client.i18n` (plus
 * the English defaults UI scripts register), the formatters, BEM classes, icons, templates and
 * components, applies theme / direction / density to every root element, optionally injects the
 * stylesheet (once per document, with the CSP nonce; the text comes in as `options.cssText`, or a
 * URL as `options.stylesHref`: the `@wayfarer/sdk/ui` entry supplies it, this script ships none)
 * and tracks everything it creates so that `ui.destroy()` leaves nothing behind. It registers the
 * `ui` store slice
 * (`{ busy, toasts, dialogs, forms }`) when the store has none, and re-renders every builder when
 * the locale, a message bundle or `prefs` change. Works without a DOM (headless builders only).
 * Effects: dom (`<style>` / `<link>`, root attributes) · state `ui` (initial) · store, i18n and
 * event subscriptions (released by `destroy()`).
 * @param {OtaClient} client  A client from `createClient` (only its public API is used).
 * @param {UIOptions} [options]
 * @returns {UI}
 * @throws {ConfigError} on an invalid client or option · {ValidationError} when `options.root` is
 *   a selector that matches nothing
 */
export function createUI(client, options = {}) {
  const c = /** @type {any} */ (client);
  if (
    !isObject(c) ||
    !c.store ||
    typeof c.store.subscribe !== 'function' ||
    typeof c.store.getState !== 'function' ||
    !c.i18n ||
    typeof c.i18n.t !== 'function' ||
    !c.events ||
    typeof c.events.on !== 'function'
  ) {
    throw new ConfigError('createUI: a client created by createClient is required', {
      details: { path: 'client' },
    });
  }
  if (options !== null && options !== undefined && !isObject(options)) {
    throw new ConfigError('createUI: options must be an object', { details: { path: 'options' } });
  }
  const o = /** @type {Record<string, any>} */ (options || {});
  const prefix = o.classPrefix === undefined ? 'wf' : o.classPrefix;
  if (typeof prefix !== 'string' || !/^[A-Za-z][\w-]*$/.test(prefix)) {
    throw new ConfigError('createUI: classPrefix must be a CSS identifier such as "wf"', {
      details: { path: 'classPrefix' },
    });
  }
  for (const name of ['templates', 'icons', 'components', 'messages']) {
    if (o[name] !== undefined && o[name] !== null && !isObject(o[name])) {
      throw new ConfigError(`createUI: ${name} must be an object`, { details: { path: name } });
    }
  }
  if (
    o.renderer !== undefined &&
    o.renderer !== null &&
    typeof o.renderer !== 'function' &&
    !(isObject(o.renderer) && typeof o.renderer.render === 'function')
  ) {
    throw new ConfigError('createUI: renderer must be a function or an object with render()', {
      details: { path: 'renderer' },
    });
  }

  const doc = globalDocument();
  const rootClass = `${prefix}-root`;
  const scopeClass = `${prefix}-scope`;
  let destroyed = false;
  let closing = false;
  let seq = 0;

  /** Index of this ui among the live ones of the document: keeps generated ids unique. */
  let slot = 0;
  if (doc) {
    const taken = docState(doc).ids;
    while (taken.has(slot)) slot += 1;
    taken.add(slot);
  }
  const idBase = slot === 0 ? prefix : `${prefix}${slot + 1}`;

  /** @type {Map<string, string>} default English messages, by dotted key */
  const defaults = new Map();
  /** @type {Set<string>} every proper prefix of a default key (`a`, `a.b` for `a.b.c`) */
  const branches = new Set();
  const registeredMaps = new WeakSet();
  /** @type {import('../utils/i18n.js').I18n|null} renders the defaults (ICU-lite) without touching the client's bundles */
  let own = null;
  /** @type {Map<string, TemplateFn>} */
  const templates = new Map();
  /** @type {Map<string, IconDef>} */
  const icons = new Map();
  /** @type {Map<string, ComponentFactory>} */
  const components = new Map();
  /** @type {Set<(() => void)|{ destroy: () => void }>} */
  const disposables = new Set();
  /**
   * Every element this ui themes. `full` counts the adoptions as a root of SDK markup; an element
   * adopted only as the host's wrapper (`options.root`) carries the scope class instead of the
   * root class, so the stylesheet gives it tokens but none of its element rules.
   * @type {Map<Element, { count: number, full: number, hadRoot: boolean, hadScope: boolean, hadClass: boolean, hadStyle: boolean, attrs: Map<string, string|null>, tokens: Set<string> }>}
   */
  const roots = new Map();
  /** @type {Map<Element|DocumentFragment, () => void>} mounted container → release of its root */
  const mounts = new Map();
  /** @type {Set<(reason: any) => void>} */
  const refreshListeners = new Set();
  /** @type {Array<() => void>} */
  const offs = [];
  /** @type {Set<Node>} nodes this ui appended to a host-supplied portal */
  const portalNodes = new Set();

  /** @type {string|null} */
  let scheme = null;
  /** @type {Map<string, string>} */
  const tokens = new Map();
  /** @type {'comfortable'|'compact'} */
  let density = 'comfortable';
  /** @type {'ltr'|'rtl'|null} */
  let explicitDir = null;
  /** @type {Element|null} the host's wrapper element (`options.root`) */
  let wrapperEl = null;
  /** @type {HTMLElement|null} */
  let portalEl = null;
  let portalOwned = false;
  /** @type {(() => void)|null} */
  let releasePortal = null;
  /** @type {any} */
  let styleEl = null;

  /** @param {() => void} fn */
  const safely = (fn) => {
    try {
      fn();
    } catch (error) {
      log(c, 'warn', 'a teardown or listener step failed', { error });
    }
  };

  // ── i18n ──

  /** @returns {'ltr'|'rtl'} */
  function localeDir() {
    try {
      return c.i18n.dir() === 'rtl' ? 'rtl' : 'ltr';
    } catch {
      return 'ltr';
    }
  }

  /** @returns {import('../utils/i18n.js').I18n} */
  function ownI18n() {
    if (own) return own;
    try {
      own = createI18n({ locale: c.i18n.getLocale() });
    } catch {
      own = createI18n();
    }
    return own;
  }

  /** @type {UI['addMessages']} */
  function addMessages(map) {
    if (!isObject(map)) {
      throw new ConfigError('ui.addMessages: an object of key to message is required', {
        details: { path: 'map' },
      });
    }
    if (destroyed || registeredMaps.has(map)) return;
    /** @type {Map<string, string>} */
    const flat = new Map();
    flattenMessages(map, '', flat);
    for (const key of flat.keys()) {
      const clash = messageClash(key, flat);
      if (clash) {
        throw new ConfigError(
          `ui.addMessages: '${key}' and the message '${clash}' cannot both exist (one is a string where the other needs a group); UI scripts keep their strings under components.<script>.<key>`,
          { details: { path: key, clash } }
        );
      }
    }
    registeredMaps.add(map);
    if (flat.size === 0) return;
    /** @type {Record<string, string>} */
    const bundle = {};
    for (const [key, value] of flat) {
      defaults.set(key, value);
      bundle[key] = value;
      const segments = key.split('.');
      for (let i = 1; i < segments.length; i++) branches.add(segments.slice(0, i).join('.'));
    }
    ownI18n().addMessages('en', bundle);
  }

  /**
   * The message a new default key cannot live next to, if any: a string where the key needs a
   * group (`ui.filters` for `ui.filters.title`; among the client's messages, the registered
   * defaults or the same map), or a group where the key is a string.
   * @param {string} key @param {Map<string, string>} incoming
   * @returns {string|null}
   */
  function messageClash(key, incoming) {
    const segments = key.split('.');
    for (let i = 1; i < segments.length; i++) {
      const above = segments.slice(0, i).join('.');
      if (defaults.has(above) || incoming.has(above)) return above;
      try {
        if (c.i18n.hasKey(above)) return above;
      } catch {
        // a key the client's i18n rejects is not a message of it
      }
    }
    return branches.has(key) ? `${key}.*` : null;
  }

  /** @type {UI['t']} */
  function t(key, vars, opts) {
    try {
      if (!defaults.has(key) || c.i18n.hasKey(key)) return c.i18n.t(key, vars, opts);
      return ownI18n().t(key, vars, opts);
    } catch {
      const fallback = defaults.get(key);
      if (typeof fallback === 'string') return fallback;
      return opts && typeof opts.default === 'string' ? opts.default : String(key);
    }
  }

  // ── classes, ids ──

  /** @type {UI['cls']} */
  function cls(block, element, modifiers) {
    let el = element;
    let mods = modifiers;
    if (el !== null && typeof el === 'object') {
      mods = el;
      el = null;
    }
    const base = `${prefix}-${block}${el ? `__${el}` : ''}`;
    const names = modifierNames(mods);
    if (names.length === 0) return base;
    return `${base} ${names.map((name) => `${base}--${name}`).join(' ')}`;
  }

  /** @type {UI['id']} */
  function id(suffix) {
    seq += 1;
    const part = typeof suffix === 'string' && suffix ? `${suffix.replace(/[^\w-]+/g, '-')}-` : '';
    return `${idBase}-${part}${seq}`;
  }

  // ── roots: theme, direction, density ──

  /** @returns {'ltr'|'rtl'|null} the `dir` attribute to write, or `null` for none */
  function dirAttr() {
    if (explicitDir) return explicitDir;
    return localeDir() === 'rtl' ? 'rtl' : null;
  }

  /**
   * The direction the page gives `el` (default: the host wrapper, else the document element): the
   * nearest `dir="rtl"` / `dir="ltr"` on it or an ancestor. This is what the stylesheet sees when
   * the ui writes no `dir` of its own, so script (arrow keys) and style agree.
   * @param {unknown} el
   * @returns {'ltr'|'rtl'}
   */
  function inheritedDir(el) {
    /** @type {any} */
    let node = isElement(el) ? el : wrapperEl || (doc ? doc.documentElement : null);
    for (; node && node.nodeType === 1; node = node.parentElement) {
      const value = String(node.getAttribute('dir') || '').toLowerCase();
      if (value === 'rtl' || value === 'ltr') return value;
    }
    return 'ltr';
  }

  /** @type {UI['direction']} */
  function direction(el) {
    if (explicitDir) return explicitDir;
    return localeDir() === 'rtl' ? 'rtl' : inheritedDir(el);
  }

  /**
   * Write an attribute this ui owns on a root, remembering what was there before.
   * @param {Element} el @param {Map<string, string|null>} saved @param {string} name @param {string|null} value
   */
  function ownAttr(el, saved, name, value) {
    if (value === null) {
      if (!saved.has(name)) return;
      const before = /** @type {string|null} */ (saved.get(name));
      saved.delete(name);
      if (before === null) el.removeAttribute(name);
      else el.setAttribute(name, before);
      return;
    }
    if (!saved.has(name)) saved.set(name, el.getAttribute(name));
    if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  }

  /** @param {Element} el */
  function paintRoot(el) {
    const record = roots.get(el);
    if (!record) return;
    ownAttr(el, record.attrs, 'data-wf-theme', scheme);
    ownAttr(el, record.attrs, 'data-wf-density', density === 'compact' ? 'compact' : null);
    ownAttr(el, record.attrs, 'dir', dirAttr());
    const style = /** @type {any} */ (el).style;
    if (!style) return;
    for (const name of Array.from(record.tokens)) {
      if (!tokens.has(name)) {
        style.removeProperty(name);
        record.tokens.delete(name);
      }
    }
    for (const [name, value] of tokens) {
      if (style.getPropertyValue(name) !== value) style.setProperty(name, value);
      record.tokens.add(name);
    }
  }

  function paintRoots() {
    for (const el of roots.keys()) paintRoot(el);
  }

  /**
   * Give a themed element the class its adoptions call for: the root class while at least one of
   * them is a root of SDK markup, else the scope class of a host wrapper. A class the host had put
   * there itself is never taken away.
   * @param {Element} el
   */
  function classRoot(el) {
    const record = roots.get(el);
    if (!record) return;
    const full = record.full > 0;
    if (full || record.hadRoot) el.classList.add(rootClass);
    else el.classList.remove(rootClass);
    if (!full || record.hadScope) el.classList.add(scopeClass);
    else el.classList.remove(scopeClass);
  }

  /**
   * @param {Element} el @param {boolean} wrapper  `true` for the host's own wrapper element.
   * @returns {() => void} release (idempotent)
   */
  function themeRoot(el, wrapper) {
    if (destroyed || !isElement(el)) return noop;
    let record = roots.get(el);
    if (!record) {
      record = {
        count: 0,
        full: 0,
        hadRoot: el.classList.contains(rootClass),
        hadScope: el.classList.contains(scopeClass),
        hadClass: el.hasAttribute('class'),
        hadStyle: el.hasAttribute('style'),
        attrs: new Map(),
        tokens: new Set(),
      };
      roots.set(el, record);
    }
    record.count += 1;
    if (!wrapper) record.full += 1;
    classRoot(el);
    if (record.count === 1) paintRoot(el);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseRoot(el, wrapper);
    };
  }

  /** @type {UI['adoptRoot']} */
  function adoptRoot(el) {
    return themeRoot(el, false);
  }

  /** @param {Element} el @param {boolean} wrapper @param {boolean} [force] */
  function releaseRoot(el, wrapper, force) {
    const record = roots.get(el);
    if (!record) return;
    record.count -= 1;
    if (!wrapper) record.full -= 1;
    if (record.count > 0 && !force) {
      classRoot(el);
      return;
    }
    roots.delete(el);
    if (!record.hadRoot) el.classList.remove(rootClass);
    if (!record.hadScope) el.classList.remove(scopeClass);
    if (!record.hadClass && el.getAttribute('class') === '') el.removeAttribute('class');
    for (const [name, before] of record.attrs) {
      if (before === null) el.removeAttribute(name);
      else el.setAttribute(name, before);
    }
    const style = /** @type {any} */ (el).style;
    if (style) {
      for (const name of record.tokens) style.removeProperty(name);
      if (!record.hadStyle && el.getAttribute('style') === '') el.removeAttribute('style');
    }
  }

  /** @type {UI['setTheme']} */
  function setTheme(theme) {
    if (destroyed) return;
    /** @param {unknown} value */
    const setScheme = (value) => {
      if (value === null || value === undefined || value === '') scheme = null;
      else if (typeof value === 'string' && /^[\w-]+$/.test(value)) scheme = value;
      else {
        throw new ConfigError('ui.setTheme: a scheme must be a name such as "dark"', {
          details: { path: 'theme.scheme' },
        });
      }
    };
    if (theme === null || theme === undefined) {
      scheme = null;
      tokens.clear();
    } else if (typeof theme === 'string') {
      setScheme(theme);
    } else if (isObject(theme)) {
      for (const key of Object.keys(theme)) {
        const value = theme[key];
        if (key === 'scheme') {
          setScheme(value);
          continue;
        }
        const name = tokenName(key);
        if (!name) continue;
        if (value === null || value === undefined || value === '') tokens.delete(name);
        else if (typeof value === 'string' || typeof value === 'number') {
          tokens.set(name, String(value));
        }
      }
    } else {
      throw new ConfigError('ui.setTheme: a scheme name or an object of tokens is required', {
        details: { path: 'theme' },
      });
    }
    paintRoots();
  }

  /** @type {UI['setDirection']} */
  function setDirection(dir) {
    if (destroyed) return;
    if (dir === 'ltr' || dir === 'rtl') explicitDir = dir;
    else if (dir === 'auto' || dir === null || dir === undefined) explicitDir = null;
    else {
      throw new ConfigError("ui.setDirection: expected 'ltr', 'rtl' or 'auto'", {
        details: { path: 'dir' },
      });
    }
    paintRoots();
  }

  /** @type {UI['setDensity']} */
  function setDensity(value) {
    if (destroyed) return;
    if (value !== 'comfortable' && value !== 'compact') {
      throw new ConfigError("ui.setDensity: expected 'comfortable' or 'compact'", {
        details: { path: 'density' },
      });
    }
    density = value;
    paintRoots();
  }

  // ── templates, icons, components ──

  /** @param {'locale'|'messages'|'prefs'|'templates'|'icons'} reason */
  function refresh(reason) {
    if (destroyed) return;
    for (const fn of Array.from(refreshListeners)) safely(() => fn(reason));
  }

  /** @type {UI['registerTemplate']} */
  function registerTemplate(name, fn) {
    if (typeof name !== 'string' || !name) {
      throw new ConfigError('ui.registerTemplate: name must be a non-empty string', {
        details: { path: 'name' },
      });
    }
    if (fn === null || fn === undefined) {
      templates.delete(name);
    } else if (typeof fn === 'function') {
      templates.set(name, fn);
    } else {
      throw new ConfigError(`ui.registerTemplate('${name}'): fn must be a function`, {
        details: { path: 'fn' },
      });
    }
    refresh('templates');
  }

  /** @type {UI['template']} */
  function template(name, ctx, fallback) {
    const fn = templates.get(name);
    if (fn) {
      try {
        const out = fn(ctx, h, ui);
        if (out !== undefined) return out;
      } catch (error) {
        log(c, 'warn', `template '${name}' failed; the default partial is used`, { error });
      }
    }
    return typeof fallback === 'function' ? fallback(ctx, h, ui) : null;
  }

  /** @type {UI['setIcons']} */
  function setIcons(map) {
    if (!isObject(map)) {
      throw new ConfigError('ui.setIcons: an object of name to icon is required', {
        details: { path: 'map' },
      });
    }
    for (const name of Object.keys(map)) {
      if (UNSAFE_KEYS.has(name)) continue;
      const def = map[name];
      if (def === null || def === undefined) icons.delete(name);
      else icons.set(name, def);
    }
    refresh('icons');
  }

  /** @type {UI['icon']} */
  function icon(name, props) {
    const p = isObject(props) ? props : {};
    const key = String(name);
    /** @type {any} */
    let def = icons.get(key);
    if (def === undefined && Object.prototype.hasOwnProperty.call(ICONS, key)) {
      def = /** @type {Record<string, string|string[]>} */ (ICONS)[key];
    }
    if (typeof def === 'function') {
      try {
        const out = def({ ...p, name: key }, h, ui);
        if (out !== undefined) return out;
      } catch (error) {
        log(c, 'warn', `icon '${key}' failed`, { error });
      }
      def = undefined;
    }
    if (isVNode(def)) return def;
    const paths = typeof def === 'string' ? [def] : Array.isArray(def) ? def : [];
    const label = typeof p.label === 'string' && p.label ? p.label : null;
    const size = typeof p.size === 'number' || typeof p.size === 'string' ? p.size : '1.25em';
    return h(
      'svg',
      {
        class: classNames(
          cls('icon', null, [/^[\w-]+$/.test(key) ? key : 'custom']),
          DIRECTIONAL_ICONS.has(key) && `${prefix}-icon--directional`,
          p.class
        ),
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 2,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        focusable: 'false',
        ...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': 'true' }),
      },
      paths.filter((d) => typeof d === 'string').map((d) => h('path', { d }))
    );
  }

  /** @type {UI['registerComponent']} */
  function registerComponent(name, factory) {
    if (typeof name !== 'string' || !IDENT_RE.test(name) || UNSAFE_KEYS.has(name)) {
      throw new ConfigError('ui.registerComponent: name must be an identifier such as "modal"', {
        details: { path: 'name', received: name },
      });
    }
    if (typeof factory !== 'function') {
      throw new ConfigError(`ui.registerComponent('${name}'): factory must be a function`, {
        details: { path: 'factory' },
      });
    }
    if (reserved.has(name)) {
      throw new ConfigError(`ui.registerComponent: '${name}' is a core member of the ui`, {
        details: { path: 'name', received: name },
      });
    }
    components.set(name, factory);
    /** @type {Record<string, any>} */ (/** @type {unknown} */ (ui))[name] = (
      /** @type {any[]} */ ...args
    ) => factory(ui, ...args);
  }

  /** @type {UI['available']} */
  function available(path) {
    if (typeof path !== 'string' || !path) return false;
    const segments = path.split('.');
    if (segments[0] === 'payments') {
      const port = c.payments;
      if (!port || port.isNull === true) return false;
    }
    /** @type {any} */
    let node = c;
    for (const segment of segments) {
      // what every object inherits (`toString`, `constructor`, …) is not something the client offers
      if (UNSAFE_KEYS.has(segment) || segment in Object.prototype) return false;
      if (node === null || node === undefined) return false;
      if (typeof node !== 'object' && typeof node !== 'function') return false;
      node = node[segment];
    }
    return typeof node === 'function' || (typeof node === 'object' && node !== null);
  }

  /** @type {UI['unavailable']} */
  function unavailable(feature) {
    return template('unavailable', { feature: feature || null }, () =>
      h('div', { class: cls('unavailable'), role: 'note' }, t('components.core.unavailable'))
    );
  }

  // ── rendering, mounting ──

  /** @type {RendererFn} */
  function draw(container, vnode) {
    const custom = o.renderer;
    if (typeof custom === 'function') custom(container, vnode);
    else if (custom && typeof custom.render === 'function') custom.render(container, vnode);
    else render(container, vnode);
  }

  /** @type {UI['adopt']} */
  function adopt(disposable) {
    const ok =
      typeof disposable === 'function' ||
      (isObject(disposable) && typeof disposable.destroy === 'function');
    if (!ok) {
      throw new ConfigError('ui.adopt: a function or an object with destroy() is required', {
        details: { path: 'disposable' },
      });
    }
    if (destroyed) {
      dispose(disposable);
      return noop;
    }
    disposables.add(disposable);
    return () => {
      disposables.delete(disposable);
    };
  }

  /** @param {(() => void)|{ destroy: () => void }} disposable */
  function dispose(disposable) {
    safely(() => {
      if (typeof disposable === 'function') disposable();
      else disposable.destroy();
    });
  }

  function assertAlive() {
    if (destroyed) {
      throw new ConfigError('ui: this ui has been destroyed', { details: { path: 'ui' } });
    }
  }

  /** @type {UI['mount']} */
  function mount(container, node) {
    assertAlive();
    const target = resolveContainer(container, doc || undefined);
    if (!target) throw invalid('ui.mount: a container is required', 'container', 'required');
    if (!mounts.has(target)) {
      mounts.set(target, isElement(target) ? adoptRoot(target) : noop);
    }
    const content =
      isObject(node) && !isVNode(node) && !isDomNode(node) && 'el' in node ? node.el : node;
    draw(target, /** @type {VChild} */ (content));
    return () => unmount(target);
  }

  /** @param {Element|DocumentFragment} target */
  function unmount(target) {
    const releaseTarget = mounts.get(target);
    if (!releaseTarget) return;
    mounts.delete(target);
    safely(() => draw(target, null));
    releaseTarget();
  }

  /** @type {UI['unmountAll']} */
  function unmountAll() {
    // a teardown may adopt something new (a closing overlay): go round until nothing is left
    for (let round = 0; disposables.size > 0 && round < 10; round++) {
      for (const disposable of Array.from(disposables).reverse()) {
        disposables.delete(disposable);
        dispose(disposable);
      }
    }
    for (const target of Array.from(mounts.keys())) unmount(target);
  }

  /** @returns {HTMLElement} */
  function ensurePortal() {
    if (portalEl) return portalEl;
    if (isElement(o.portal)) {
      portalEl = /** @type {HTMLElement} */ (o.portal);
      portalOwned = false;
    } else {
      if (!doc || !doc.body)
        throw invalid('ui.portal: no document to append to', 'node', 'no_document');
      portalEl = doc.createElement('div');
      portalEl.setAttribute('data-wf-portal', idBase);
      portalEl.className = cls('portal');
      doc.body.appendChild(portalEl);
      portalOwned = true;
    }
    releasePortal = adoptRoot(portalEl);
    return portalEl;
  }

  /** @type {UI['portal']} */
  function portalNode(node) {
    assertAlive();
    if (node === undefined || node === null) return ensurePortal();
    if (!isDomNode(node)) throw invalid('ui.portal: node must be a DOM node', 'node', 'type');
    const host = ensurePortal();
    host.appendChild(node);
    if (!portalOwned) portalNodes.add(node);
    return host;
  }

  /** @type {UI['bind']} */
  function bindToStore(selector, renderFn, bindOptions) {
    assertAlive();
    const off = bind(c.store, selector, renderFn, bindOptions);
    const releaseBinding = adopt(off);
    return () => {
      releaseBinding();
      off();
    };
  }

  // ── styles ──

  function injectStyles() {
    if (!doc || o.injectStyles === false) return;
    const css = typeof o.cssText === 'string' && o.cssText ? o.cssText : null;
    const href = css ? null : safeUrl(o.stylesHref);
    if (!css && !href) return;
    const existing = doc.querySelector('[data-wf-styles]');
    if (existing) {
      const count = Number(existing.getAttribute('data-wf-styles'));
      if (count > 0) {
        existing.setAttribute('data-wf-styles', String(count + 1));
        styleEl = existing;
      }
      return; // a stylesheet the host placed itself is used as it is and never removed
    }
    /** @type {any} */
    const el = doc.createElement(css ? 'style' : 'link');
    el.setAttribute('data-wf-styles', '1');
    if (typeof o.nonce === 'string' && o.nonce) {
      el.setAttribute('nonce', o.nonce);
      el.nonce = o.nonce;
    }
    if (css) {
      el.appendChild(doc.createTextNode(css));
    } else {
      el.setAttribute('rel', 'stylesheet');
      el.setAttribute('href', /** @type {string} */ (href));
    }
    // first in <head>: the host's own stylesheets come later and win every tie
    const parent = doc.head || doc.documentElement;
    parent.insertBefore(el, parent.firstChild);
    styleEl = el;
  }

  function removeStyles() {
    if (!styleEl) return;
    const el = styleEl;
    styleEl = null;
    const count = Number(el.getAttribute('data-wf-styles'));
    if (count > 1) el.setAttribute('data-wf-styles', String(count - 1));
    else if (el.parentNode) el.parentNode.removeChild(el);
  }

  // ── teardown ──

  /** @type {UI['destroy']} */
  function destroy() {
    // `closing`: a handle torn down by unmountAll() may call ui.destroy() again
    if (destroyed || closing) return;
    closing = true;
    unmountAll();
    destroyed = true;
    while (offs.length) safely(/** @type {() => void} */ (offs.pop()));
    refreshListeners.clear();
    if (releasePortal) releasePortal();
    if (portalEl) {
      if (portalOwned) {
        if (portalEl.parentNode) portalEl.parentNode.removeChild(portalEl);
      } else {
        for (const node of portalNodes) {
          if (node.parentNode === portalEl) portalEl.removeChild(node);
        }
      }
    }
    portalNodes.clear();
    portalEl = null;
    for (const el of Array.from(roots.keys())) releaseRoot(el, true, true);
    removeStyles();
    if (doc) {
      const taken = docState(doc).ids;
      taken.delete(slot);
      docState(doc).uis.delete(ui);
      if (taken.size === 0) {
        for (const region of Array.from(doc.querySelectorAll('[data-wf-live]'))) {
          if (region.parentNode) region.parentNode.removeChild(region);
        }
      }
    }
    if (own) own.destroy();
    own = null;
    templates.clear();
    icons.clear();
    defaults.clear();
  }

  // ── the ui object ──

  /** @type {UI} */
  const ui = /** @type {any} */ ({
    client,
    options: Object.freeze({
      classPrefix: prefix,
      injectStyles: o.injectStyles !== false,
      dateFormat: ['short', 'medium', 'long', 'weekday'].includes(o.dateFormat)
        ? o.dateFormat
        : 'medium',
      hour12: typeof o.hour12 === 'boolean' ? o.hour12 : undefined,
      currencyDisplay: ['symbol', 'code', 'narrow'].includes(o.currencyDisplay)
        ? o.currencyDisplay
        : 'symbol',
      nonce: typeof o.nonce === 'string' && o.nonce ? o.nonce : undefined,
      renderer: o.renderer || null,
      portal: isElement(o.portal) ? o.portal : null,
      root: null,
    }),
    prefix,
    get destroyed() {
      return destroyed;
    },
    h,
    html,
    t,
    addMessages,
    messages: () => Object.fromEntries(defaults),
    fmt: null,
    cls,
    id,
    icon,
    setIcons,
    template,
    registerTemplate,
    registerComponent,
    hasComponent: (/** @type {string} */ name) => components.has(name),
    available,
    unavailable,
    setTheme,
    setDirection,
    setDensity,
    direction,
    density: () => density,
    reducedMotion: () => {
      try {
        const view = doc && doc.defaultView;
        return !!(
          view &&
          typeof view.matchMedia === 'function' &&
          view.matchMedia('(prefers-reduced-motion: reduce)').matches
        );
      } catch {
        return false;
      }
    },
    mount,
    unmountAll,
    destroy,
    portal: portalNode,
    announce: (/** @type {string} */ message, /** @type {'polite'|'assertive'} */ politeness) => {
      if (!destroyed) announce(message, politeness);
    },
    bind: bindToStore,
    adopt,
    adoptRoot,
    onRefresh: (/** @type {(reason: any) => void} */ fn) => {
      if (typeof fn !== 'function' || destroyed) return noop;
      refreshListeners.add(fn);
      return () => {
        refreshListeners.delete(fn);
      };
    },
    draw,
  });
  const reserved = new Set(Object.keys(ui));
  /** @type {any} */ (ui).fmt = formatters(ui);
  if (doc) docState(doc).uis.add(ui);

  // ── wiring ──

  try {
    if (typeof c.store.registerSlice === 'function' && typeof c.store.hasSlice === 'function') {
      if (!c.store.hasSlice('ui')) c.store.registerSlice('ui', { initial: uiSlice() });
    }
    addMessages(CORE_MESSAGES);
    if (o.messages) addMessages(o.messages);
    if (o.templates) {
      for (const name of Object.keys(o.templates)) {
        if (typeof o.templates[name] === 'function') templates.set(name, o.templates[name]);
      }
    }
    if (o.icons) setIcons(o.icons);
    if (o.components) {
      for (const name of Object.keys(o.components)) registerComponent(name, o.components[name]);
    }
    if (o.density !== undefined) setDensity(o.density);
    if (o.direction !== undefined) setDirection(o.direction);
    if (o.theme !== undefined) setTheme(o.theme);
    if (o.root !== undefined && o.root !== null) {
      const rootEl = resolveContainer(o.root, doc || undefined);
      if (isElement(rootEl)) {
        themeRoot(rootEl, true);
        wrapperEl = rootEl;
        /** @type {any} */ (ui).options = Object.freeze({ ...ui.options, root: rootEl });
      }
    }
    injectStyles();

    if (typeof c.i18n.onChange === 'function') {
      offs.push(
        c.i18n.onChange((/** @type {any} */ change) => {
          if (change && change.type === 'locale') {
            if (own) safely(() => /** @type {any} */ (own).setLocale(change.locale));
            paintRoots();
            refresh('locale');
          } else {
            refresh('messages');
          }
        })
      );
    }
    offs.push(
      c.store.subscribe(
        (/** @type {any} */ state) => (state ? state.prefs : undefined),
        () => refresh('prefs')
      )
    );
    offs.push(c.events.on('client:destroyed', () => destroy()));
  } catch (error) {
    destroy();
    throw error;
  }

  return ui;
}

// ── createBuilder ───────────────────────────────────────────────────────────────────────────────

/**
 * The error state of a builder (`state.error`): user-safe copy plus the error it came from.
 * @typedef {Object} UiError
 * @property {string} title  Short heading (`''` when the error was given as a plain string).
 * @property {string} message  User-safe text: `toUserMessage` copy for errors (server text is
 *   never shown), the string itself when `setError('…')` was given one.
 * @property {string|null} code  `SdkError.code`, when known.
 * @property {ValidationIssue[]} issues  Field issues of a `ValidationError` (else empty).
 * @property {boolean} retryable  `SdkError.retryable`.
 * @property {string} [action]  Suggested next step from `toUserMessage`, when it has one.
 * @property {string|null} source  Name of the action (or `'view'`, `'afterRender'`, `'watch'`,
 *   `'listen'`, `'timer'`, `'update'`, `'refresh'`, `'setValue'`, `'focus'`) that failed; `null`
 *   when set through `setError`. An error of the view or of `afterRender` clears itself as soon as
 *   that step works again; an action's error clears when the action runs again.
 * @property {SdkError|null} error  The normalised error, `null` for a plain string.
 */

/**
 * The state snapshot of a builder: whatever its setup put there with `ctx.set`, plus the two keys
 * the contract owns. Frozen; a new object is created for every change, so `getState()` returns the
 * same reference until something changed.
 * @typedef {Readonly<Record<string, any> & { busy: boolean, error: UiError|null }>} BuilderState
 */

/**
 * Helpers handed to a view (third argument of `view` and of `options.render`).
 * @typedef {Object} ViewHelpers
 * @property {typeof import('./core.js').h} h
 * @property {typeof import('./core.js').html} html
 * @property {UI} ui
 * @property {UI['t']} t
 * @property {Formatters} fmt
 * @property {(element?: string|null|Record<string, unknown>|unknown[], modifiers?: string|unknown[]|Record<string, unknown>) => string} cls
 *   BEM classes of this builder's block: `cls()` → `wf-search-form`, `cls('row')` →
 *   `wf-search-form__row`, `cls('row', { active })`.
 * @property {(name: string) => string} id  The same id for the same `name` on every render (label
 *   `for` / input `id`, `aria-describedby`, `aria-controls`, …).
 * @property {(name: string, data?: any, fallback?: TemplateFn) => VChild} template  Render a partial:
 *   `options.templates[name]` of this instance, else the ui-wide override, else `fallback`.
 * @property {UI['icon']} icon
 * @property {Readonly<Record<string, any>>} options  The current options.
 * @property {HTMLElement|null} el  The builder's root element.
 * @property {() => VChild} error  The live region that shows `state.error`. A view calls it to
 *   place the region itself; when it does not, the region is rendered above the view.
 * @property {() => VChild} defaultView  What the builder's own `view` renders: lets a host's
 *   `options.render` wrap or extend the default markup instead of replacing it.
 */

/**
 * What `setup` returns. Only `view` is required.
 * @typedef {Object} BuilderDefinition
 * @property {(state: BuilderState, actions: Record<string, (...args: any[]) => any>, helpers: ViewHelpers) => VChild} view
 *   Pure function of the state: returns the markup of the builder (rendered inside its root
 *   element). Use the `actions` it is given for event handlers: they are the guarded ones.
 * @property {Record<string, (...args: any[]) => any>} [actions]  Everything the user (or the host)
 *   can do. Each one is wrapped: a thrown error or rejected promise becomes `state.error`, is
 *   emitted as `'error'` and never escapes (the wrapped action then returns / resolves
 *   `undefined`); calls after `destroy()` do nothing. Exposed as `handle.actions` and, when the
 *   name is free, as `handle.<name>`. Once `setup` has returned, the functions of this very
 *   object are replaced by their guarded versions (called with the object as `this`), so
 *   `actions.save` is guarded wherever the builder refers to it afterwards; an action that needs
 *   another one's error should share a plain helper function instead of calling the action.
 *   Inside `setup` itself they are still the plain functions: what `setup` starts (a first load)
 *   is guarded there with `ctx.action(fn, 'load')`, and may be returned as an action too.
 * @property {() => any} [getValue]  Value of a form-like builder.
 * @property {(value: any) => void} [setValue]
 * @property {() => ValidationResult} [validate]  Validate and show field errors.
 * @property {() => void} [focus]  Focus the builder's first field (default: first tabbable
 *   element). Never called for a headless builder.
 * @property {(next: Readonly<Record<string, any>>, prev: Readonly<Record<string, any>>) => void} [onUpdate]
 *   Called by `handle.update(options)` before the re-render, to move option changes into state.
 * @property {(reason: 'locale'|'messages'|'prefs'|'templates'|'icons') => void} [onRefresh]  Called
 *   before the re-render the ui triggers when locale, messages, prefs, templates or icons change.
 * @property {(el: HTMLElement, state: BuilderState) => void} [afterRender]  Called after every DOM
 *   render that drew the view: the place for computed geometry (measuring, positioning a thumb,
 *   virtual lists). Read and write the DOM here, not the state: a failure is shown as the error
 *   state (source `'afterRender'`) and cleared by the next run that succeeds.
 * @property {Record<string, any>} [methods]  Extra members copied onto the handle as they are
 *   (`open`, `close`, …); they cannot replace a member of the contract.
 */

/**
 * The context `setup` receives: everything a builder needs to hold state and react, all of it
 * released by `handle.destroy()`. Nothing here needs a DOM.
 * @typedef {Object} BuilderContext
 * @property {UI} ui
 * @property {OtaClient} client  `ui.client`: call the public API only (`client.search.create(…)`).
 * @property {string} name  The builder's name, which is also its BEM block (`'search-form'`).
 * @property {Readonly<Record<string, any>>} options  The current options (updated by `handle.update`).
 * @property {boolean} headless  `true` when the builder was created without a container: no DOM is
 *   created or touched, `view` never runs, state / actions / events work as usual.
 * @property {HTMLElement|null} el  The root element (`null` when headless).
 * @property {Handle} handle  The handle being built (complete once `setup` has returned).
 * @property {AbortSignal|undefined} signal  Aborted by `destroy()`: pass it as `{ signal }` in the
 *   request options of client calls so they are cancelled with the builder.
 * @property {boolean} destroyed
 * @property {() => BuilderState} get  The current state snapshot.
 * @property {(patch: Record<string, any>|((state: BuilderState) => Record<string, any>|null|undefined)) => BuilderState} set
 *   Merge a patch (or what an updater returns) into the state. Shallow: replace nested objects,
 *   never mutate them. Subscribers are notified at once, the DOM re-renders once per microtask
 *   however many `set` calls happened. `busy` and `error` are ignored here (use `setBusy` /
 *   `setError`). Call it during `setup` to seed the initial state.
 * @property {(event: string, payload?: any) => void} emit  Notify `handle.on(event)` listeners
 *   (`'change'`, `'submit'`, `'error'` and custom events). It does not call `options.onChange` and
 *   the like: do that yourself where the option is documented.
 * @property {<T>(selector: (state: Record<string, any>) => T, fn?: (value: T, prev: T|undefined) => void, options?: { equality?: (a: any, b: any) => boolean, immediate?: boolean }) => () => void} watch
 *   Subscribe to the store. `fn` runs at once with the current value (unless `immediate: false`)
 *   and whenever the selected value changes (shallow equality by default); the builder re-renders
 *   after every change. A selector that throws selects `undefined`, so `(s) => s.search.status` is
 *   safe when the module is missing. Copy what the view needs into state
 *   (`ctx.watch(sel, (v) => ctx.set({ offers: v }))`) so headless consumers see it too.
 * @property {(event: string|string[], fn: (payload: any) => void) => () => void} listen
 *   Subscribe to client events (`'offer:priceChanged'`, `'search:*'`).
 * @property {{ setTimeout: (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => any, clearTimeout: (id: any) => void, setInterval: (fn: (...args: any[]) => void, ms?: number, ...args: any[]) => any, clearInterval: (id: any) => void, requestAnimationFrame: (fn: (time: number) => void) => any, cancelAnimationFrame: (id: any) => void }} timers
 *   Timers that are cleared by `destroy()` and never fire after it. The shape fits the `timers`
 *   option of the utils (`countdown`, …).
 * @property {<F extends (...args: any[]) => void>(fn: F, ms: number) => F & { cancel: () => void, flush: () => void, pending: () => boolean }} debounce
 *   `fn` runs `ms` after the last call, with the last arguments (typing in an autocomplete,
 *   autosave). Built on `timers`: a pending call is dropped by `destroy()`, a failing one becomes
 *   the error state. `cancel()` drops the pending call, `flush()` runs it now.
 * @property {<T>(child: T) => T} track  Tie a nested builder's handle (or any `{ destroy }` /
 *   function) to this builder: it is destroyed first when this one is. A handle that is destroyed
 *   on its own is dropped from the list.
 * @property {(child: unknown) => void} untrack
 * @property {() => DocumentFragment|null} childContainer  The container to create a nested builder
 *   with: a detached fragment (place the child's `handle.el` in the view as a child node), or
 *   `null` when this builder is headless, so the child is headless too.
 * @property {(fn: () => void) => () => void} onDestroy  Run `fn` on `destroy()` (last registered first).
 * @property {(target: EventTarget|null|undefined, type: string, fn: (event: any) => void, options?: boolean|AddEventListenerOptions) => () => void} onDom
 *   Listen on something outside the view (`document`, `window`, a media query list); removed on `destroy()`.
 * @property {(el: HTMLElement, options?: FocusTrapOptions) => () => void} focusTrap  `focusTrap`
 *   tied to the builder: an overlay that is destroyed while open releases its trap (and gives the
 *   focus back) instead of leaving the document's Tab key captured. Returns `release`.
 * @property {(flag: boolean) => void} setBusy  As `handle.setBusy`.
 * @property {(error: unknown) => void} setError  As `handle.setError`.
 * @property {<T>(promise: Promise<T>|(() => Promise<T>|T)) => Promise<T>} busy  Keep the builder
 *   busy (`aria-busy`, `state.busy`) until the promise settles; calls may overlap. Returns the
 *   promise's own outcome, except that it rejects with an `AbortError` once the builder is
 *   destroyed (before or while waiting): the code after `await ctx.busy(…)` then never runs for a
 *   dead builder, so no `options.on…` callback fires after `destroy()`. Inside an action that
 *   rejection is swallowed like any abort; anywhere else, catch it.
 * @property {<F extends (...args: any[]) => any>(fn: F, name?: string) => F} action  Guard an ad-hoc
 *   function the way `actions` are guarded (`name` is the `source` of its error; default
 *   `'action'`). Usable at once, also inside `setup`: `ctx.action(load, 'load')()` for a first load.
 * @property {UI['t']} t
 * @property {ViewHelpers['cls']} cls
 * @property {ViewHelpers['id']} id
 * @property {ViewHelpers['template']} template
 * @property {(message: string, politeness?: 'polite'|'assertive') => void} announce  Screen-reader
 *   announcement (nothing when headless).
 * @property {() => void} render  Ask for a re-render (batched).
 * @property {() => void} flush  Render now if a render is pending.
 */

/**
 * What every builder returns (docs/api/10-ui.md "Common contract"), plus the headless surface a
 * framework wrapper binds to. Every function is bound: it can be passed around without its handle.
 * @typedef {Object} Handle
 * @property {string} name  Builder name.
 * @property {HTMLElement|null} el  Root element: `<div class="wf-root wf-<name>" data-wf-builder="<name>"
 *   aria-busy="…">`, appended to the container. `null` when headless.
 * @property {(options: Record<string, any>) => void} update  Merge new options and re-render.
 * @property {() => Readonly<Record<string, any>>} getOptions
 * @property {() => any} getValue  Form-like builders; `undefined` otherwise.
 * @property {(value: any) => void} setValue
 * @property {() => ValidationResult} validate  `{ valid: true, issues: [] }` when the builder has nothing to validate.
 * @property {(flag: boolean) => void} setBusy  Sets `state.busy` and `aria-busy` on `el`.
 * @property {(error: unknown) => void} setError  `null` clears. A string is shown as it is (pass a
 *   translated one); an error is shown through `toUserMessage` (never its raw message) in the
 *   builder's live region.
 * @property {(event: string, fn: (payload: any) => void) => () => void} on  Builder-local events:
 *   `'change'`, `'submit'`, `'error'` (`{ error, title, message, source }`), `'destroy'` and custom
 *   ones. Returns `off`.
 * @property {(event: string, fn?: (payload: any) => void) => void} off  Remove one listener, or all of an event.
 * @property {() => void} focus
 * @property {() => void} destroy  Removes the DOM, listeners, store / event subscriptions, timers
 *   and child handles. Idempotent; nothing renders or is emitted afterwards.
 * @property {() => BuilderState} getState  Current snapshot (stable reference until a change):
 *   the `getSnapshot` of React's `useSyncExternalStore`.
 * @property {(fn: (state: BuilderState, prev: BuilderState) => void) => () => void} subscribe
 *   Called synchronously after every state change; returns `unsubscribe`. With `getState` this is
 *   all a React / Vue / Angular wrapper needs: `useSyncExternalStore(handle.subscribe, handle.getState)`.
 * @property {Record<string, (...args: any[]) => any>} actions  The guarded actions (stable identities).
 * @property {() => void} flush  Apply a pending render synchronously.
 * @property {boolean} destroyed
 */

/** Members of the contract that actions and `methods` cannot replace. */
const HANDLE_MEMBERS = new Set([
  'name',
  'el',
  'update',
  'getOptions',
  'getValue',
  'setValue',
  'validate',
  'setBusy',
  'setError',
  'on',
  'off',
  'focus',
  'destroy',
  'getState',
  'subscribe',
  'actions',
  'flush',
  'destroyed',
]);

/**
 * The headless builder contract every `build<X>` goes through. `setup(ctx)` runs once and returns
 * the builder's definition (`view`, `actions`, `getValue`, …); state, actions, events,
 * subscriptions and timers live in the controller and work without a DOM, while the view is a
 * replaceable layer on top:
 *
 * - `container` is an element, a selector, or `null` / `undefined` for headless use (what a
 *   framework wrapper does: it renders itself from `handle.getState()` / `handle.subscribe()` and
 *   calls `handle.actions`). With a container the builder appends its own root element
 *   (`handle.el`) and renders into it; the first render is synchronous, later ones are batched per
 *   microtask (`handle.flush()` applies one at once).
 * - `options.render(state, actions, helpers)` replaces the default view (`helpers.defaultView()`
 *   gives the default markup back; a `render` that throws is logged and the default view is used),
 *   `options.templates` overrides partials for this instance, `options.className` adds classes to
 *   the root element.
 * - A failing action, view, `afterRender`, watcher, listener or timer never throws into the page
 *   and never makes the builder render in a loop: the error becomes `state.error` (shown in a
 *   `role="alert"` live region through `toUserMessage`), is emitted as `'error'`, and is cleared
 *   when the action that caused it runs again (or the view renders again). An aborted request
 *   (`AbortError`) is not an error.
 * - `handle.destroy()` (also run by `ui.unmountAll()` / `ui.destroy()`) releases everything.
 *
 * Effects: dom (root element, unless headless) · store and event subscriptions made through `ctx`.
 * @param {UI} ui
 * @param {string} name  kebab-case builder name, used as BEM block and in `data-wf-builder`.
 * @param {Element|DocumentFragment|string|null|undefined} container
 * @param {Record<string, any>|null|undefined} options  The host's options, kept as they are.
 * @param {(ctx: BuilderContext) => BuilderDefinition} setup
 * @returns {Handle}
 * @throws {ConfigError} on a bad `ui`, `name`, `setup` or definition, or a destroyed ui ·
 *   {ValidationError} when the container selector matches nothing · whatever `setup` throws
 */
export function createBuilder(ui, name, container, options, setup) {
  if (!ui || typeof ui.adopt !== 'function' || typeof ui.draw !== 'function' || !ui.client) {
    throw new ConfigError('createBuilder: a ui created by createUI is required', {
      details: { path: 'ui' },
    });
  }
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new ConfigError('createBuilder: name must be kebab-case, such as "search-form"', {
      details: { path: 'name', received: name },
    });
  }
  if (typeof setup !== 'function') {
    throw new ConfigError(`createBuilder('${name}'): setup must be a function`, {
      details: { path: 'setup' },
    });
  }
  if (options !== null && options !== undefined && !isObject(options)) {
    throw new ConfigError(`createBuilder('${name}'): options must be an object`, {
      details: { path: 'options' },
    });
  }
  if (ui.destroyed) {
    throw new ConfigError(`createBuilder('${name}'): the ui has been destroyed`, {
      details: { path: 'ui' },
    });
  }
  const client = /** @type {any} */ (ui.client);
  const host = resolveContainer(container);
  const headless = host === null;
  const doc = host ? host.ownerDocument || globalDocument() : null;
  const uid = ui.id(name);

  /** @type {Readonly<Record<string, any>>} */
  let opts = Object.freeze({ ...(options || {}) });
  /** @type {BuilderState} */
  let state = Object.freeze({ busy: false, error: null });
  let destroyed = false;
  let closing = false;
  let ready = false;
  let scheduled = false;
  let manualBusy = false;
  let pendingBusy = 0;
  /** @type {BuilderDefinition|null} */
  let def = null;
  /** @type {Map<string, Set<(payload: any) => void>>} */
  const listeners = new Map();
  /** @type {Set<(state: BuilderState, prev: BuilderState) => void>} */
  const subscribers = new Set();
  /** @type {Array<() => void>} */
  const cleanups = [];
  /** @type {Set<any>} */
  const children = new Set();
  /** @type {Set<any>} */
  const timeouts = new Set();
  /** @type {Set<any>} */
  const intervals = new Set();
  /** @type {Map<any, boolean>} frame id → `true` when it is a timeout fallback */
  const frames = new Map();
  /** @type {Map<string, string>} */
  const ids = new Map();
  /** @type {Record<string, (...args: any[]) => any>} */
  const actions = {};
  const controller = typeof AbortController === 'function' ? new AbortController() : null;

  /** @type {HTMLElement|null} */
  const el = doc ? doc.createElement('div') : null;
  /** @type {() => void} */
  let releaseRoot = noop;

  // ── state ──

  /**
   * Tell the subscribers about a new snapshot.
   * @param {BuilderState} prev
   */
  function notify(prev) {
    if (el) el.setAttribute('aria-busy', state.busy ? 'true' : 'false');
    for (const fn of Array.from(subscribers)) {
      try {
        fn(state, prev);
      } catch (error) {
        log(client, 'warn', `${name}: a subscriber threw`, { error });
      }
    }
  }

  /** @param {BuilderState} prev */
  function changed(prev) {
    notify(prev);
    schedule();
  }

  /**
   * Replace part of the state from inside a render pass: subscribers hear about it, but no further
   * render is asked for (the pass that is running draws it), so a failure that repeats on every
   * render can never keep the builder rendering in a loop.
   * @param {Record<string, any>} delta
   */
  function patchInRender(delta) {
    const prev = state;
    state = Object.freeze({ ...prev, ...delta });
    notify(prev);
  }

  /** @param {Record<string, any>} delta */
  function commit(delta) {
    const prev = state;
    let differs = false;
    for (const key of Object.keys(delta)) {
      if (!Object.is(prev[key], delta[key])) {
        differs = true;
        break;
      }
    }
    if (!differs) return;
    state = Object.freeze({ ...prev, ...delta });
    changed(prev);
  }

  /** @type {BuilderContext['set']} */
  function set(patch) {
    if (destroyed) return state;
    const delta = typeof patch === 'function' ? patch(state) : patch;
    if (!isObject(delta)) return state;
    if ('busy' in delta || 'error' in delta) {
      const { busy: _busy, error: _error, ...rest } = delta;
      commit(rest);
    } else {
      commit(delta);
    }
    return state;
  }

  function syncBusy() {
    commit({ busy: manualBusy || pendingBusy > 0 });
  }

  /** @type {Handle['setBusy']} */
  function setBusy(flag) {
    if (destroyed) return;
    manualBusy = flag === true;
    syncBusy();
  }

  /** @returns {AbortError} what awaiting code gets once the builder is gone */
  function gone() {
    return new AbortError(`${name}: the builder was destroyed`, { reason: 'destroyed' });
  }

  /** @type {BuilderContext['busy']} */
  function busy(promise) {
    if (destroyed) {
      // nothing is started for a dead builder; work that was handed in is left to finish unobserved
      if (typeof promise !== 'function') Promise.resolve(promise).then(noop, noop);
      return Promise.reject(gone());
    }
    pendingBusy += 1;
    syncBusy();
    const done = () => {
      pendingBusy = Math.max(0, pendingBusy - 1);
      if (!destroyed) syncBusy();
    };
    let pending;
    try {
      pending = Promise.resolve(typeof promise === 'function' ? promise() : promise);
    } catch (error) {
      pending = Promise.reject(error);
    }
    return pending.then(
      (value) => {
        done();
        // destroyed while waiting: the code after `await ctx.busy(…)` must not go on (it would call
        // the host's callbacks for a builder that no longer exists)
        if (destroyed) throw gone();
        return value;
      },
      (error) => {
        done();
        throw error;
      }
    );
  }

  // ── errors ──

  /**
   * @param {unknown} e @param {string|null} source
   * @returns {UiError|null}
   */
  function toUiError(e, source) {
    if (e === null || e === undefined || e === false || e === '') return null;
    if (typeof e === 'string') {
      return Object.freeze({
        title: '',
        message: e,
        code: null,
        issues: [],
        retryable: false,
        source,
        error: null,
      });
    }
    const err = isSdkError(e) ? e : wrap(e);
    const copy = toUserMessage(err, ui.t);
    /** @type {UiError} */
    const out = {
      title: copy.title,
      message: copy.message,
      code: err.code || null,
      issues: Array.isArray(/** @type {any} */ (err).issues) ? /** @type {any} */ (err).issues : [],
      retryable: err.retryable === true,
      source,
      error: err,
    };
    if (copy.action) out.action = String(copy.action);
    return Object.freeze(out);
  }

  /** @type {Handle['setError']} */
  function setError(e) {
    if (destroyed) return;
    commit({ error: toUiError(e, null) });
  }

  /** @param {unknown} e @returns {boolean} */
  function isAbort(e) {
    return isObject(e) && (e.name === 'AbortError' || e.code === 'ABORTED');
  }

  /**
   * Turn a failure into the error state and the `'error'` event.
   * @param {unknown} e @param {string} source
   */
  function fail(e, source) {
    if (destroyed || isAbort(e)) return;
    // wrapped first: whatever was thrown (also a bare string or nothing at all) is shown through
    // the user-safe copy, never as it is
    const uiError = /** @type {UiError} */ (toUiError(wrap(e), source));
    log(client, 'debug', `${name}: ${source} failed`, { error: uiError.error || uiError.message });
    commit({ error: uiError });
    emit('error', {
      error: uiError.error,
      title: uiError.title,
      message: uiError.message,
      source,
    });
  }

  /**
   * Run a callback of the builder; a throw, or the rejection of a promise it returns, becomes the
   * error state.
   * @param {string} source @param {() => unknown} fn
   */
  function guarded(source, fn) {
    try {
      const out = /** @type {any} */ (fn());
      if (out && typeof out.then === 'function') {
        out.then(undefined, (/** @type {unknown} */ error) => fail(error, source));
      }
    } catch (error) {
      fail(error, source);
    }
  }

  /**
   * @param {string} key @param {(...args: any[]) => any} fn
   * @returns {(...args: any[]) => any}
   */
  function wrapAction(key, fn) {
    return function action(...args) {
      if (destroyed) return undefined;
      if (state.error && state.error.source === key) commit({ error: null });
      let out;
      try {
        out = fn.apply(def && def.actions ? def.actions : undefined, args);
      } catch (error) {
        fail(error, key);
        return undefined;
      }
      if (out && typeof out.then === 'function') {
        return Promise.resolve(out).then(
          (value) => value,
          (error) => {
            fail(error, key);
            return undefined;
          }
        );
      }
      return out;
    };
  }

  // ── events ──

  /** @type {BuilderContext['emit']} */
  function emit(event, payload) {
    if (destroyed) return;
    const set_ = listeners.get(event);
    if (!set_) return;
    /** @param {unknown} error */
    const report = (error) =>
      log(client, 'warn', `${name}: a '${event}' listener failed`, { error });
    for (const fn of Array.from(set_)) {
      try {
        const out = /** @type {any} */ (fn(payload));
        if (out && typeof out.then === 'function') out.then(undefined, report);
      } catch (error) {
        report(error);
      }
    }
  }

  /** @type {Handle['on']} */
  function on(event, fn) {
    if (destroyed || typeof event !== 'string' || typeof fn !== 'function') return noop;
    let set_ = listeners.get(event);
    if (!set_) {
      set_ = new Set();
      listeners.set(event, set_);
    }
    set_.add(fn);
    return () => off(event, fn);
  }

  /** @type {Handle['off']} */
  function off(event, fn) {
    const set_ = listeners.get(event);
    if (!set_) return;
    if (fn === undefined) set_.clear();
    else set_.delete(fn);
    if (set_.size === 0) listeners.delete(event);
  }

  // ── subscriptions, timers, children ──

  /**
   * Register a cleanup and return a function that runs it early (once).
   * @param {() => void} fn
   * @returns {() => void}
   */
  function own(fn) {
    cleanups.push(fn);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const at = cleanups.indexOf(fn);
      if (at !== -1) cleanups.splice(at, 1);
      fn();
    };
  }

  /** @type {BuilderContext['watch']} */
  function watch(selector, fn, watchOptions) {
    if (destroyed) return noop;
    if (typeof selector !== 'function') {
      throw new ConfigError(`${name}: ctx.watch needs a selector function`, {
        details: { path: 'selector' },
      });
    }
    const w = isObject(watchOptions) ? watchOptions : {};
    /** @param {Record<string, any>} s */
    const pick = (s) => {
      try {
        return selector(s);
      } catch {
        return undefined;
      }
    };
    const unsubscribe = client.store.subscribe(
      pick,
      (/** @type {any} */ value, /** @type {any} */ prev) => {
        if (destroyed) return;
        if (typeof fn === 'function') guarded('watch', () => fn(value, prev));
        schedule();
      },
      { equality: typeof w.equality === 'function' ? w.equality : shallowEqual }
    );
    const stop = own(unsubscribe);
    if (typeof fn === 'function' && w.immediate !== false) {
      guarded('watch', () => fn(pick(client.store.getState()), undefined));
    }
    return stop;
  }

  /** @type {BuilderContext['listen']} */
  function listen(event, fn) {
    if (destroyed || typeof fn !== 'function') return noop;
    const unsubscribe = client.events.on(event, (/** @type {any} */ payload) => {
      if (!destroyed) guarded('listen', () => fn(payload));
    });
    return own(unsubscribe);
  }

  /** @type {BuilderContext['onDom']} */
  function onDom(target, type, fn, listenerOptions) {
    if (destroyed || !target || typeof target.addEventListener !== 'function') return noop;
    /** @param {any} event */
    const listener = (event) => {
      if (!destroyed) guarded('listen', () => fn(event));
    };
    target.addEventListener(type, listener, listenerOptions);
    return own(() => target.removeEventListener(type, listener, listenerOptions));
  }

  /** @type {BuilderContext['timers']} */
  const timers = Object.freeze({
    setTimeout(fn, ms, ...args) {
      if (destroyed) return undefined;
      const id = globalThis.setTimeout(() => {
        timeouts.delete(id);
        if (!destroyed) guarded('timer', () => fn(...args));
      }, ms);
      timeouts.add(id);
      return id;
    },
    clearTimeout(id) {
      if (timeouts.delete(id)) globalThis.clearTimeout(id);
    },
    setInterval(fn, ms, ...args) {
      if (destroyed) return undefined;
      const id = globalThis.setInterval(() => {
        if (!destroyed) guarded('timer', () => fn(...args));
      }, ms);
      intervals.add(id);
      return id;
    },
    clearInterval(id) {
      if (intervals.delete(id)) globalThis.clearInterval(id);
    },
    requestAnimationFrame(fn) {
      if (destroyed) return undefined;
      const native = typeof globalThis.requestAnimationFrame === 'function';
      /** @param {number} time */
      const run = (time) => {
        frames.delete(id);
        if (!destroyed) guarded('timer', () => fn(time));
      };
      /** @type {any} */
      const id = native
        ? globalThis.requestAnimationFrame(run)
        : globalThis.setTimeout(() => run(Date.now()), 16);
      frames.set(id, !native);
      return id;
    },
    cancelAnimationFrame(id) {
      if (!frames.has(id)) return;
      const fallback = frames.get(id);
      frames.delete(id);
      if (fallback) globalThis.clearTimeout(id);
      else if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
      }
    },
  });

  /** @type {BuilderContext['debounce']} */
  function debounce(fn, ms) {
    /** @type {any} */
    let timer;
    /** @type {any[]|null} */
    let pending = null;
    const run = () => {
      timer = undefined;
      const args = pending;
      pending = null;
      // returned, so the guard around a timer also catches the rejection of an async `fn`
      return args ? fn(...args) : undefined;
    };
    /** @param {...any} args */
    const debounced = (...args) => {
      if (destroyed) return;
      pending = args;
      timers.clearTimeout(timer);
      timer = timers.setTimeout(run, ms);
    };
    debounced.cancel = () => {
      timers.clearTimeout(timer);
      timer = undefined;
      pending = null;
    };
    debounced.flush = () => {
      if (!pending || destroyed) return;
      timers.clearTimeout(timer);
      guarded('timer', run);
    };
    debounced.pending = () => pending !== null;
    return debounced;
  }

  /** @param {any} child */
  function disposeChild(child) {
    try {
      if (typeof child === 'function') child();
      else if (child && typeof child.destroy === 'function') child.destroy();
    } catch (error) {
      log(client, 'warn', `${name}: a child failed to destroy`, { error });
    }
  }

  // ── view ──

  /** @type {ViewHelpers['cls']} */
  const cls = (element, modifiers) => ui.cls(name, element, modifiers);

  /** @type {ViewHelpers['id']} */
  function id(key) {
    const k = String(key === undefined || key === null ? '' : key);
    let value = ids.get(k);
    if (!value) {
      value = k ? `${uid}-${k.replace(/[^\w-]+/g, '-')}` : uid;
      ids.set(k, value);
    }
    return value;
  }

  /** @type {ViewHelpers['template']} */
  function template(partial, data, fallback) {
    const local =
      isObject(opts.templates) && hasOwn.call(opts.templates, partial)
        ? opts.templates[partial]
        : undefined;
    if (typeof local === 'function') {
      try {
        const out = local(data, h, ui);
        if (out !== undefined) return out;
      } catch (error) {
        log(client, 'warn', `${name}: template '${partial}' failed; the default is used`, {
          error,
        });
      }
    }
    return ui.template(partial, data, fallback);
  }

  /** @returns {VNode} the live region that shows `state.error` */
  function errorRegion() {
    const error = state.error;
    return h(
      'div',
      {
        key: `${uid}-error`,
        class: classNames(ui.cls('builder-error'), cls('error')),
        role: 'alert',
        'aria-live': 'assertive',
        'aria-atomic': 'true',
      },
      error
        ? template('error', error, () => [
            error.title
              ? h('strong', { class: ui.cls('builder-error', 'title') }, error.title)
              : null,
            error.title ? ' ' : null,
            h('span', { class: ui.cls('builder-error', 'message') }, error.message),
          ])
        : null
    );
  }

  /**
   * A failure met while rendering (the view, the draw, `afterRender`): it becomes the error state
   * and the `'error'` event without asking for another render.
   * @param {unknown} error @param {'view'|'afterRender'} source
   */
  function renderFault(error, source) {
    if (isAbort(error)) return;
    const uiError = /** @type {UiError} */ (toUiError(wrap(error), source));
    log(client, 'error', `${name}: ${source === 'view' ? 'the view' : 'afterRender'} failed`, {
      error: uiError.error,
    });
    patchInRender({ error: uiError });
    emit('error', {
      error: uiError.error,
      title: uiError.title,
      message: uiError.message,
      source,
    });
  }

  /**
   * Run the view (the host's `options.render`, else the builder's own) on the current state.
   * @returns {{ content: VChild[], failed: boolean }} what to draw, and whether the view threw
   */
  function compose() {
    let placed = false;
    /** @type {ViewHelpers} */
    const helpers = {
      h,
      html,
      ui,
      t: ui.t,
      fmt: ui.fmt,
      cls,
      id,
      template,
      icon: ui.icon,
      options: opts,
      el,
      error: () => {
        placed = true;
        return errorRegion();
      },
      defaultView: () => /** @type {BuilderDefinition} */ (def).view(state, actions, helpers),
    };
    /** @type {VChild} */
    let tree = null;
    let failed = false;
    let custom = typeof opts.render === 'function';
    if (custom) {
      try {
        tree = opts.render(state, actions, helpers);
      } catch (error) {
        log(client, 'warn', `${name}: options.render failed; the default view is used`, { error });
        custom = false;
        placed = false;
      }
    }
    if (!custom) {
      try {
        tree = helpers.defaultView();
      } catch (error) {
        tree = null;
        placed = false;
        failed = true;
        renderFault(error, 'view');
      }
    }
    return { content: placed ? [tree] : [errorRegion(), tree], failed };
  }

  /**
   * @param {VChild[]} content
   * @returns {boolean} `false` when the renderer refused the tree (the error region is drawn instead)
   */
  function paint(content) {
    if (!el) return false;
    try {
      ui.draw(el, content);
      return true;
    } catch (error) {
      // e.g. an element the renderer refuses: show the error instead of a half-drawn view
      renderFault(error, 'view');
      try {
        ui.draw(el, [errorRegion()]);
      } catch (again) {
        log(client, 'error', `${name}: the error region could not be drawn`, { error: again });
      }
      return false;
    }
  }

  /**
   * Draw the current state. `hook: false` skips `afterRender` (used for the pass that only shows
   * or clears what `afterRender` itself reported).
   * @param {boolean} [hook=true]
   */
  function renderNow(hook = true) {
    scheduled = false;
    if (destroyed || !el || !def) return;
    let pass = compose();
    if (destroyed) return;
    let drawn = paint(pass.content);
    if (drawn && !pass.failed && state.error && state.error.source === 'view') {
      // the view works again: what an earlier pass reported is over, draw once more without it
      patchInRender({ error: null });
      pass = compose();
      if (destroyed) return;
      drawn = paint(pass.content);
    }
    if (hook && drawn && !pass.failed && def.afterRender && !destroyed)
      afterRender(def.afterRender);
  }

  /**
   * Run the `afterRender` hook. Its failure is shown like a failing view, by one more draw that
   * does not run the hook again; its next success clears that error the same way.
   * @param {(el: HTMLElement, state: BuilderState) => any} hook
   */
  function afterRender(hook) {
    /** @param {unknown} error */
    const failed = (error) => {
      if (destroyed || isAbort(error)) return;
      renderFault(error, 'afterRender');
      renderNow(false);
    };
    const passed = () => {
      if (destroyed || !state.error || state.error.source !== 'afterRender') return;
      patchInRender({ error: null });
      renderNow(false);
    };
    /** @type {any} */
    let out;
    try {
      out = hook(/** @type {HTMLElement} */ (el), state);
    } catch (error) {
      failed(error);
      return;
    }
    if (out && typeof out.then === 'function') out.then(passed, failed);
    else passed();
  }

  function schedule() {
    if (destroyed || !el || !ready || scheduled) return;
    scheduled = true;
    microtask(() => {
      if (scheduled) renderNow();
    });
  }

  function flush() {
    if (scheduled) renderNow();
  }

  // ── handle ──

  /** @type {Handle['update']} */
  function update(patch) {
    if (destroyed) return;
    const prev = opts;
    opts = Object.freeze({ ...prev, ...(isObject(patch) ? patch : {}) });
    if (el && opts.className !== prev.className) applyRootClass();
    if (def && def.onUpdate) {
      const hook = def.onUpdate;
      guarded('update', () => hook(opts, prev));
    }
    schedule();
  }

  function applyRootClass() {
    if (!el) return;
    el.className = classNames(`${ui.prefix}-root`, ui.cls(name), opts.className);
  }

  /** @type {Handle['focus']} */
  function focus() {
    // nothing to focus without a DOM: a headless builder's hook is not asked to find an element
    if (destroyed || !el) return;
    if (def && def.focus) {
      const hook = def.focus;
      guarded('focus', () => hook());
      return;
    }
    flush();
    const first = tabbable(el)[0];
    if (first) {
      first.focus();
      return;
    }
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    el.focus();
  }

  /** @type {Handle['destroy']} */
  function destroy() {
    // `closing`: a 'destroy' listener may destroy this builder again (two builders that take each
    // other down), which must not start the teardown a second time
    if (destroyed || closing) return;
    closing = true;
    emit('destroy', {});
    destroyed = true;
    scheduled = false;
    if (controller) controller.abort();
    for (const id_ of timeouts) globalThis.clearTimeout(id_);
    for (const id_ of intervals) globalThis.clearInterval(id_);
    for (const [id_, fallback] of frames) {
      if (fallback) globalThis.clearTimeout(id_);
      else if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id_);
      }
    }
    timeouts.clear();
    intervals.clear();
    frames.clear();
    for (const child of Array.from(children).reverse()) disposeChild(child);
    children.clear();
    while (cleanups.length) {
      const fn = /** @type {() => void} */ (cleanups.pop());
      try {
        fn();
      } catch (error) {
        log(client, 'warn', `${name}: a cleanup failed`, { error });
      }
    }
    if (el) {
      try {
        ui.draw(el, null);
      } catch (error) {
        log(client, 'warn', `${name}: unmounting failed`, { error });
      }
      releaseRoot();
      if (el.parentNode) el.parentNode.removeChild(el);
    }
    listeners.clear();
    subscribers.clear();
    releaseUi();
  }

  /** @type {Handle} */
  const handle = /** @type {any} */ ({
    name,
    el,
    update,
    getOptions: () => opts,
    getValue: () => (def && def.getValue ? def.getValue() : undefined),
    setValue: (/** @type {any} */ value) => {
      if (destroyed || !def || !def.setValue) return;
      const hook = def.setValue;
      guarded('setValue', () => hook(value));
    },
    validate: () =>
      !destroyed && def && def.validate ? def.validate() : { valid: true, issues: [] },
    setBusy,
    setError,
    on,
    off,
    focus,
    destroy,
    getState: () => state,
    subscribe: (/** @type {(state: BuilderState, prev: BuilderState) => void} */ fn) => {
      if (destroyed || typeof fn !== 'function') return noop;
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
    actions,
    flush,
    get destroyed() {
      return destroyed;
    },
  });

  /** @type {BuilderContext} */
  const ctx = /** @type {any} */ ({
    ui,
    client,
    name,
    get options() {
      return opts;
    },
    headless,
    el,
    handle,
    signal: controller ? controller.signal : undefined,
    get destroyed() {
      return destroyed;
    },
    get: () => state,
    set,
    emit,
    watch,
    listen,
    timers,
    debounce,
    track: (/** @type {any} */ child) => {
      if (destroyed) {
        disposeChild(child);
      } else if (child) {
        children.add(child);
        // a child that is destroyed on its own is forgotten, so a long-lived parent keeps no list
        // of dead handles
        if (typeof child.on === 'function' && typeof child.destroy === 'function') {
          try {
            child.on('destroy', () => children.delete(child));
          } catch (error) {
            log(client, 'debug', `${name}: a tracked child has no 'destroy' event`, { error });
          }
        }
      }
      return child;
    },
    untrack: (/** @type {any} */ child) => {
      children.delete(child);
    },
    childContainer: () => (doc ? doc.createDocumentFragment() : null),
    onDestroy: (/** @type {() => void} */ fn) => (typeof fn === 'function' ? own(fn) : noop),
    onDom,
    focusTrap: (/** @type {HTMLElement} */ target, /** @type {FocusTrapOptions} */ trapOptions) =>
      destroyed ? noop : own(focusTrap(target, trapOptions)),
    setBusy,
    setError,
    busy,
    action: (/** @type {(...args: any[]) => any} */ fn, /** @type {string} */ label) =>
      wrapAction(typeof label === 'string' && label ? label : 'action', fn),
    t: ui.t,
    cls,
    id,
    template,
    announce: (/** @type {string} */ message, /** @type {'polite'|'assertive'} */ politeness) => {
      if (!destroyed && el) ui.announce(message, politeness);
    },
    render: schedule,
    flush,
  });

  const releaseUi = ui.adopt(handle);
  const offRefresh = ui.onRefresh((reason) => {
    if (destroyed) return;
    if (def && def.onRefresh) {
      const hook = def.onRefresh;
      guarded('refresh', () => hook(reason));
    }
    // a new snapshot, so headless consumers re-render with the new locale / formats as well
    const prev = state;
    state = Object.freeze({ ...prev });
    changed(prev);
  });
  cleanups.push(offRefresh);

  try {
    if (el) {
      applyRootClass();
      el.setAttribute('data-wf-builder', name);
      el.setAttribute('aria-busy', 'false');
      releaseRoot = ui.adoptRoot(el);
    }
    const definition = setup(ctx);
    if (!isObject(definition) || (typeof definition.view !== 'function' && !headless)) {
      throw new ConfigError(`createBuilder('${name}'): setup must return { view, ... }`, {
        details: { path: 'setup' },
      });
    }
    def = /** @type {BuilderDefinition} */ (definition);
    if (isObject(def.actions)) {
      for (const key of Object.keys(def.actions)) {
        const fn = def.actions[key];
        if (typeof fn !== 'function' || UNSAFE_KEYS.has(key)) continue;
        actions[key] = wrapAction(key, fn);
        if (!HANDLE_MEMBERS.has(key)) /** @type {any} */ (handle)[key] = actions[key];
      }
      // The author's own object now holds the guarded functions too, so `actions.save` is safe
      // wherever setup code refers to it (an event handler, a timer, another action).
      for (const key of Object.keys(actions)) {
        try {
          def.actions[key] = actions[key];
        } catch {
          // a frozen actions object keeps its raw functions; the view still gets the guarded ones
        }
      }
    }
    Object.freeze(actions);
    if (isObject(def.methods)) {
      for (const key of Object.keys(def.methods)) {
        if (!HANDLE_MEMBERS.has(key) && !UNSAFE_KEYS.has(key)) {
          /** @type {any} */ (handle)[key] = def.methods[key];
        }
      }
    }
    ready = true;
    if (el && host) {
      host.appendChild(el);
      renderNow();
    }
  } catch (error) {
    destroy();
    throw error;
  }
  return handle;
}
