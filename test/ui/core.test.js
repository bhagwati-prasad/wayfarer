// @vitest-environment jsdom
// Tests for src/ui/core.js (docs/api/10-ui.md "Common contract" and §1, docs/CONTRIBUTING.md §5): the
// virtual DOM (h / html escaping, keyed diff, listeners), bind, createUI (i18n, theming, styles,
// templates, components, teardown), the headless builder contract of createBuilder, the DOM and
// accessibility helpers, the formatters, styles/core.css and importing without a DOM. Every ui and
// client is destroyed after each test, so nothing here may leave a timer, listener or node behind.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Fragment,
  announce,
  bind,
  classNames,
  createBuilder,
  createUI,
  delegate,
  focusTrap,
  formatters,
  h,
  html,
  isVNode,
  portal,
  render,
  resolveContainer,
  safeUrl,
  tabbable,
  toElement,
} from '../../src/ui/core.js';
import * as core from '../../src/ui/core.js';
import { AbortError, ConfigError, NetworkError, ValidationError } from '../../src/errors/index.js';
import {
  click,
  createUiTestClient,
  cssIssues,
  expectNoA11yBasics,
  expectScopedCss,
  flush,
  mountUI,
  press,
  tab,
  trackListeners,
  type,
  within,
} from '../helpers/ui.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Vitest runs from the repository root. */
const ROOT = process.cwd();

/** @type {Array<() => void>} */
const cleanups = [];
afterEach(() => {
  while (cleanups.length) /** @type {() => void} */ (cleanups.pop())();
  vi.useRealTimers();
  document.body.replaceChildren();
  document.head.replaceChildren();
  document.documentElement.removeAttribute('dir');
});

/** A ui on a stub client and a container in the document, cleaned up after the test. */
function setup(clientOptions = {}, uiOptions = {}) {
  const mounted = mountUI(clientOptions, uiOptions);
  cleanups.push(mounted.cleanup);
  return mounted;
}

/** A detached-from-any-ui container in the document. */
function box() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

/** Whitespace of every kind (Intl uses no-break and narrow spaces) as a plain space. */
const plain = (/** @type {string} */ s) => s.replace(/\s/g, ' ');

/** A small form-like builder used to exercise the whole contract. */
function buildCounter(ui, container, options = {}) {
  ui.addMessages({ 'components.counter.label': 'Count', 'components.counter.add': 'Add {step}' });
  return createBuilder(ui, 'counter', container, options, (ctx) => {
    ctx.set({ count: Number(ctx.options.value) || 0 });
    const actions = {
      add() {
        ctx.set((s) => ({ count: s.count + (ctx.options.step || 1) }));
        ctx.emit('change', { value: ctx.get().count });
      },
      input: (e) => ctx.set({ count: Number(e.target.value) || 0 }),
      async save() {
        const saved = await ctx.busy(ctx.options.save(ctx.get().count));
        ctx.emit('submit', { saved });
        return saved;
      },
      boom() {
        throw new ValidationError('internal detail', { issues: [{ path: 'count', code: 'x' }] });
      },
    };
    return {
      actions,
      methods: { double: () => ctx.get().count * 2, destroy: 'never used' },
      getValue: () => ctx.get().count,
      setValue: (v) => ctx.set({ count: Number(v) }),
      validate: () =>
        ctx.get().count >= 0
          ? { valid: true, issues: [] }
          : { valid: false, issues: [{ path: 'count', code: 'min', message: 'negative' }] },
      onUpdate: (next, prev) => {
        if (next.value !== prev.value) ctx.set({ count: Number(next.value) });
      },
      view: (state, act, { h: el, t, cls, id }) =>
        el(
          'div',
          { class: cls('row', { busy: state.busy }) },
          el('label', { for: id('value'), class: cls('label') }, t('components.counter.label')),
          el('input', {
            id: id('value'),
            class: cls('input'),
            inputmode: 'numeric',
            value: String(state.count),
            onInput: act.input,
          }),
          el(
            'button',
            { type: 'button', class: cls('add'), onClick: act.add },
            t('components.counter.add', { step: ctx.options.step || 1 })
          ),
          el('button', { type: 'button', class: cls('boom'), onClick: act.boom }, 'Break')
        ),
    };
  });
}

// ── the documented surface ──────────────────────────────────────────────────────────────────────

describe('docs/api/10-ui.md', () => {
  const doc = readFileSync(join(ROOT, 'docs/api/10-ui.md'), 'utf8');

  it('documents nothing in §1 that ui/core.js does not provide', () => {
    const section = doc.slice(doc.indexOf('## 1. `ui/core.js`'), doc.indexOf('## 2. '));
    const names = [];
    for (const line of section.split('\n').filter((l) => l.startsWith('#### '))) {
      // each signature is a code span: `name(args) → result`, a tagged template for `html`
      for (const span of line.matchAll(/`((?:[^`\\]|\\.)+?)`(?= ·|$| →)/g)) {
        const name = /^([A-Za-z_$][\w$.]*)\s*[(\\`]/.exec(span[1]);
        if (name) names.push(name[1]);
      }
    }
    expect(names.sort()).toEqual(
      [
        'announce',
        'bind',
        'createUI',
        'delegate',
        'focusTrap',
        'formatters',
        'h',
        'html',
        'portal',
        'render',
        'ui.destroy',
        'ui.mount',
        'ui.registerComponent',
        'ui.registerTemplate',
        'ui.setDensity',
        'ui.setDirection',
        'ui.setIcons',
        'ui.setTheme',
        'ui.unmountAll',
      ].sort()
    );
    const { ui } = setup();
    for (const name of names) {
      const owner = name.startsWith('ui.') ? ui : /** @type {Record<string, unknown>} */ (core);
      expect(owner[name.replace(/^ui\./, '')], name).toBeTypeOf('function');
    }
    // the options of createUI and the result of formatters, as documented
    for (const key of ['money', 'time', 'date', 'duration'])
      expect(ui.fmt[key]).toBeTypeOf('function');
    expect(Object.keys(formatters(ui))).toEqual(Object.keys(ui.fmt));
    const options = /createUI\(client, \{ ([^}]+) \}/.exec(section);
    const documented = /** @type {RegExpExecArray} */ (options)[1]
      .split(',')
      .map((part) => part.trim().replace(/\?.*$/, ''));
    expect(documented).toEqual([
      'theme',
      'classPrefix',
      'injectStyles',
      'templates',
      'icons',
      'dateFormat',
      'hour12',
      'renderer',
      'portal',
    ]);
    const layer = box();
    const draw = vi.fn();
    const all = setup(
      {},
      {
        theme: 'dark',
        classPrefix: 'acme',
        injectStyles: false,
        templates: { badge: () => null },
        icons: { brand: 'M0 0' },
        dateFormat: 'long',
        hour12: true,
        renderer: draw,
        portal: layer,
      }
    );
    expect(all.ui.options).toMatchObject({
      classPrefix: 'acme',
      injectStyles: false,
      dateFormat: 'long',
      hour12: true,
      renderer: draw,
      portal: layer,
    });
    // the defaults the signature states (mountUI turns the injection off; a bare createUI has it on)
    const client = createUiTestClient();
    const bare = createUI(client);
    cleanups.push(() => client.destroy());
    expect(bare.options).toMatchObject({ classPrefix: 'wf', injectStyles: true });
    expect(document.querySelector('[data-wf-styles]')).toBeNull(); // no stylesheet text was given
  });

  it('gives every builder the handle of the common contract', () => {
    const contract = /Handle = \{([\s\S]*?)\n\}/.exec(doc);
    // `name(…)` and `name:` at the start of a line or after a comma, comments left out
    const members = Array.from(
      /** @type {RegExpExecArray} */ (contract)[1]
        .replace(/\/\/.*$/gm, '')
        .matchAll(/(?:^|,)\s*([a-zA-Z]+)\s*[(:]/gm),
      (m) => m[1]
    );
    expect(members).toEqual([
      'el',
      'update',
      'getValue',
      'setValue',
      'validate',
      'setBusy',
      'setError',
      'on',
      'off',
      'focus',
      'destroy',
    ]);
    const { ui, container } = setup();
    for (const handle of [buildCounter(ui, container), buildCounter(ui, null)]) {
      for (const name of members) {
        if (name === 'el') expect('el' in handle).toBe(true);
        else expect(handle[name], name).toBeTypeOf('function');
      }
      // "on(event, fn): off"
      expect(handle.on('change', () => {})).toBeTypeOf('function');
      expect(handle.validate()).toEqual({ valid: true, issues: [] });
    }
    // container: HTMLElement | string
    container.id = 'by-selector';
    expect(buildCounter(ui, '#by-selector').el?.parentNode).toBe(container);
  });
});

// ── h ───────────────────────────────────────────────────────────────────────────────────────────

describe('h', () => {
  it('normalises props, key and children', () => {
    const child = h('span', null, 'x');
    const node = h(
      'div',
      { key: 'k', id: 'a' },
      'a',
      1,
      null,
      false,
      undefined,
      [child, ['b']],
      2n
    );
    expect(isVNode(node)).toBe(true);
    expect(node.tag).toBe('div');
    expect(node.key).toBe('k');
    expect(node.props).toEqual({ id: 'a' });
    expect(node.children).toEqual(['a', '1', child, 'b', '2']);
  });

  it('accepts children without props and splices fragments', () => {
    expect(h('p', 'text').children).toEqual(['text']);
    expect(h('ul', [h('li', 'a'), h('li', 'b')]).children).toHaveLength(2);
    const frag = h(Fragment, null, 'a', h('b', 'c'));
    expect(h('div', null, frag, 'd').children).toHaveLength(3);
  });

  it('calls function components with props and flattened children', () => {
    const Badge = ({ tone, children }) => h('span', { class: `badge ${tone}` }, children);
    const node = h(Badge, { tone: 'ok' }, 'New', [' ', 'fare']);
    expect(node.tag).toBe('span');
    expect(node.children).toEqual(['New', ' ', 'fare']);
    expect(h(() => 'plain').tag).toBe(Fragment);
  });

  it('rejects anything that is not an element name', () => {
    expect(() => h('', null)).toThrow(ValidationError);
    expect(() => h('a b', null)).toThrow(ValidationError);
    expect(() => h(/** @type {any} */ ({}), null)).toThrow(ValidationError);
    expect(() => h('<img>', null)).toThrow(ValidationError);
  });

  it('never renders plain objects, functions or look-alike vnodes coming from data', () => {
    const container = box();
    const fake = { tag: 'img', props: { src: 'x', onerror: 'alert(1)' }, children: [], key: null };
    render(
      container,
      h('div', null, fake, () => 'fn', { toString: () => '<b>x</b>' }, 'ok')
    );
    expect(container.innerHTML).toBe('<div>ok</div>');
  });
});

describe('classNames and safeUrl', () => {
  it('joins strings, arrays and maps', () => {
    expect(classNames('a', ['b', ['c', null]], { d: true, e: 0 }, false, undefined, 7)).toBe(
      'a b c d 7'
    );
  });

  it('allows relative, http(s), mailto and tel URLs only', () => {
    for (const ok of [
      '/trips/42',
      './a?b=1#c',
      '#top',
      '?page=2',
      'https://example.com/a',
      'HTTP://example.com',
      'mailto:help@example.com',
      'tel:+911234567890',
      '//cdn.example.com/x.png',
    ]) {
      expect(safeUrl(ok)).toBe(ok);
    }
    for (const bad of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      '  javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      `java${String.fromCharCode(0)}script:alert(1)`,
      `${String.fromCharCode(1)}javascript:alert(1)`,
      `java${String.fromCharCode(0x200b)}script:alert(1)`,
      'vbscript:msgbox(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:image/png;base64,AAAA',
      'blob:https://example.com/1',
      'file:///etc/passwd',
      'intent://scan/#Intent;scheme=zxing;end',
    ]) {
      expect(safeUrl(bad)).toBeNull();
    }
    expect(safeUrl(null)).toBeNull();
    expect(safeUrl(42)).toBeNull();
    expect(safeUrl(new URL('https://example.com/x'))).toBe('https://example.com/x');
  });

  it('allows data:image only for images', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    expect(safeUrl(png, { image: true })).toBe(png);
    expect(safeUrl('data:image/svg+xml,%3Csvg/%3E', { image: true })).not.toBeNull();
    expect(safeUrl('data:text/html;base64,PHNjcmlwdD4=', { image: true })).toBeNull();
    expect(safeUrl('data:image/png;base64,AAAA')).toBeNull();
  });
});

// ── html ────────────────────────────────────────────────────────────────────────────────────────

describe('html', () => {
  it('treats interpolated text as text, never as markup', () => {
    const container = box();
    const evil = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
    render(container, html`<p class="msg">Hello ${evil}!</p>`);
    const p = /** @type {Element} */ (container.querySelector('p'));
    expect(p.children).toHaveLength(0);
    expect(p.textContent).toBe(`Hello ${evil}!`);
    expect(container.querySelector('img, script')).toBeNull();
  });

  it('cannot break out of an attribute value', () => {
    const container = box();
    const evil = '" onmouseover="alert(1)" x="';
    render(
      container,
      html`<a title=${evil} class="link ${evil}" data-x="${evil}" href="/a?q=${evil}">x</a>`
    );
    const a = /** @type {Element} */ (container.querySelector('a'));
    expect(a.getAttribute('title')).toBe(evil);
    expect(a.getAttribute('class')).toBe(`link ${evil}`);
    expect(a.getAttribute('data-x')).toBe(evil);
    expect(a.getAttribute('href')).toBe(`/a?q=${evil}`);
    expect(a.getAttributeNames().sort()).toEqual(['class', 'data-x', 'href', 'title']);
  });

  it('never writes an on* attribute and only attaches functions as listeners', () => {
    const container = box();
    const onClick = vi.fn();
    render(
      container,
      html`<div>
        <button id="a" onclick=${'alert(1)'} onClick=${onClick}>a</button>
        <button id="b" onclick="alert(1)" ONLOAD=${'x'} ...${{ onfocus: 'alert(2)', onBlur: 'y' }}>
          b
        </button>
      </div>`
    );
    for (const button of Array.from(container.querySelectorAll('button'))) {
      expect(button.getAttributeNames()).toEqual(['id']);
    }
    click(container.querySelector('#a'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('drops URLs outside the allow-list', () => {
    const container = box();
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    render(
      container,
      html`<div>
        <a id="js" href=${'javascript:alert(1)'}>a</a>
        <a id="js2" href="${' jaVa\tscript:alert(1)'}">a</a>
        <a id="data" href=${png}>a</a>
        <a id="ok" href=${'https://example.com/?a=1&b=2'}>a</a>
        <a id="mail" href="mailto:${'a@example.com'}">a</a>
        <img id="img" alt="" src=${png} />
        <img id="img2" alt="" src=${'data:text/html,<script>1</script>'} />
        <img id="set" alt="" srcset=${'a.png 1x, javascript:alert(1) 2x'} />
        <form id="form" action=${'javascript:alert(1)'}>
          <button formaction=${'javascript:alert(1)'}>go</button>
        </form>
        <iframe
          id="frame"
          title="x"
          src=${'javascript:alert(1)'}
          srcdoc=${'<script>1</script>'}
        ></iframe>
        <a id="blank" href="https://example.com" target="_blank">a</a>
      </div>`
    );
    const get = (/** @type {string} */ sel) =>
      /** @type {Element} */ (container.querySelector(sel));
    expect(get('#js').hasAttribute('href')).toBe(false);
    expect(get('#js2').hasAttribute('href')).toBe(false);
    expect(get('#data').hasAttribute('href')).toBe(false);
    expect(get('#ok').getAttribute('href')).toBe('https://example.com/?a=1&b=2');
    expect(get('#mail').getAttribute('href')).toBe('mailto:a@example.com');
    expect(get('#img').getAttribute('src')).toBe(png);
    expect(get('#img2').hasAttribute('src')).toBe(false);
    expect(get('#set').hasAttribute('srcset')).toBe(false);
    expect(get('#form').hasAttribute('action')).toBe(false);
    expect(get('#form button').hasAttribute('formaction')).toBe(false);
    expect(get('#frame').getAttributeNames()).toEqual(['id', 'title']);
    expect(get('#blank').getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('ignores innerHTML-like props and prototype keys from spread data', () => {
    const container = box();
    const data = JSON.parse(
      '{"id":"x","innerHTML":"<b>1</b>","outerHTML":"<i>","dangerouslySetInnerHTML":{"__html":"<u>"},"__proto__":{"polluted":true},"a b":"1"}'
    );
    render(container, html`<div ...${data}>safe</div>`);
    expect(container.innerHTML).toBe('<div id="x">safe</div>');
    expect(/** @type {any} */ ({}).polluted).toBeUndefined();
  });

  it('refuses to render a script element', () => {
    const container = box();
    expect(() =>
      render(
        container,
        html`<script>
          alert(1);
        </script>`
      )
    ).toThrow(ValidationError);
    expect(() => render(container, h('SCRIPT', null, 'alert(1)'))).toThrow(ValidationError);
    for (const tag of ['style', 'base', 'meta', 'link', 'object', 'embed']) {
      expect(() => render(container, h('div', null, h(tag, { href: '/x' })))).toThrow(
        ValidationError
      );
    }
    expect(() => render(container, html`<svg><script href="/x.js" /></svg>`)).toThrow(
      ValidationError
    );
    expect(container.querySelector('script, style, base, meta, link, object, embed')).toBeNull();
  });

  it('cannot be talked into a script by a namespace prefix, an animation or a style attribute', () => {
    const container = box();
    // the local name decides what an element is: svg:script would be a real SVG script
    for (const tag of ['svg:script', 'x:SCRIPT', 'svg:style', 'a:link']) {
      expect(() =>
        render(container, h('svg', null, h(tag, { href: '/x.js' }, 'alert(1)')))
      ).toThrow(ValidationError);
    }
    expect(container.querySelector('svg')).toBeNull();
    expect(() => render(container, html`<svg><${'svg:script'}>alert(1)</></svg>`)).toThrow(
      ValidationError
    );

    // an SVG animation may not rewrite a link target after the URL check has passed
    render(
      container,
      html`<svg>
        <a href="/fares">
          <animate attributeName="href" to=${'javascript:alert(1)'} dur="1s" />
          <set attributeName=${' XLINK:HREF '} to="javascript:alert(2)" />
          <animate attributeName="opacity" from="0" to="1" dur="1s" />
        </a>
      </svg>`
    );
    const [toHref, toXlink, toOpacity] = Array.from(container.querySelectorAll('animate, set'));
    expect(toHref.hasAttribute('attributeName')).toBe(false);
    expect(toXlink.hasAttribute('attributeName')).toBe(false);
    expect(toOpacity.getAttribute('attributeName')).toBe('opacity');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/fares');

    // a style, whatever the case of its name, goes through the CSSOM (a strict CSP refuses the
    // attribute) and target=_blank is recognised in any case
    const setAttribute = vi.spyOn(Element.prototype, 'setAttribute');
    render(
      container,
      html`<div ...${{ STYLE: 'color: red', Style: 'margin-inline-start: 4px' }}>
        <a href="https://example.com" target="_BLANK" style="display: none">x</a>
      </div>`
    );
    const div = /** @type {HTMLElement} */ (container.querySelector('div'));
    expect(div.style.marginInlineStart || div.style.color).not.toBe('');
    expect(/** @type {HTMLElement} */ (div.querySelector('a')).style.display).toBe('none');
    expect(div.querySelector('a')?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(setAttribute.mock.calls.filter((call) => /^style$/i.test(String(call[0])))).toEqual([]);
  });

  it('nests vnodes, arrays and skips null and booleans', () => {
    const container = box();
    const items = ['DEL', 'BOM', '<b>'];
    render(
      container,
      html`<ul>
        ${items.map((code) => html`<li key=${code}>${code}</li>`)} ${null} ${false}
        ${h('li', null, 'last')}
      </ul>`
    );
    expect(Array.from(container.querySelectorAll('li')).map((li) => li.textContent)).toEqual([
      'DEL',
      'BOM',
      '<b>',
      'last',
    ]);
    const ul = /** @type {Element} */ (container.querySelector('ul'));
    expect(ul.children).toHaveLength(4);
    // the spaces between the values collapse into one text node, as they would in HTML
    expect(Array.from(ul.childNodes).map((n) => n.nodeName)).toEqual([
      'LI',
      'LI',
      'LI',
      '#text',
      'LI',
    ]);
    expect(ul.textContent).toBe('DELBOM<b> last');
  });

  it('parses void, self-closing and boolean attributes, entities and comments', () => {
    const container = box();
    render(
      container,
      html`<form novalidate>
        <!-- a comment with ${'a value'} inside -->
        <input type="checkbox" checked disabled name=agree />
        <br />
        <label>A &amp; B &lt;3 &#169; &#x2192; &nbsp;&unknown;</label>
        <textarea rows=3></textarea>
      </form>`
    );
    const input = /** @type {HTMLInputElement} */ (container.querySelector('input'));
    expect(input.checked).toBe(true);
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('name')).toBe('agree');
    expect(container.querySelector('br')).not.toBeNull();
    expect(/** @type {Element} */ (container.querySelector('label')).textContent).toBe(
      `A & B <3 ${String.fromCharCode(169)} ${String.fromCharCode(0x2192)} ${String.fromCharCode(160)}&unknown;`
    );
    expect(
      /** @type {Element} */ (container.querySelector('form')).hasAttribute('novalidate')
    ).toBe(true);
    expect(container.innerHTML).not.toContain('comment');
  });

  it('keeps a literal < that does not start a tag', () => {
    const container = box();
    render(container, html`<p>2 < 3, 5 <= ${6} and 1 <</p>`);
    expect(container.querySelector('p')?.textContent).toBe('2 < 3, 5 <= 6 and 1 <');
  });

  it('returns a fragment for several roots', () => {
    const container = box();
    const out = html`<b>a</b> and <i>b</i>`;
    expect(out.tag).toBe(Fragment);
    render(container, out);
    expect(container.innerHTML).toBe('<b>a</b> and <i>b</i>');
    render(container, html`just text`);
    expect(container.innerHTML).toBe('just text');
    render(container, html``);
    expect(container.innerHTML).toBe('');
  });

  it('gives whitespace its HTML meaning, so re-indenting a template changes nothing', () => {
    const container = box();
    /** @param {TemplateStringsArray} strings @param {...unknown} values */
    const shown = (strings, ...values) => {
      render(container, html(strings, ...values));
      return container.innerHTML;
    };
    const one = shown`<p>one two ${'three'}</p>`;
    expect(one).toBe('<p>one two three</p>');
    expect(shown(Object.assign([' <p>one two ', '</p> '], {}), 'three')).toBe(one);
    expect(
      shown(Object.assign(['\n  <p>\n    one\n    two\n    ', '\n  </p>\n'], {}), 'three')
    ).toBe(one);

    // inline content keeps one space wherever whitespace was, in any form
    const inline = '<span>a</span> <span>b</span> c <b>d</b>';
    expect(shown(Object.assign(['<span>a</span> <span>b</span> c <b>d</b>'], {}))).toBe(inline);
    expect(shown(Object.assign(['<span>a</span>\n<span>b</span>\n   c\n<b>d</b>\n'], {}))).toBe(
      inline
    );
    expect(shown(Object.assign(['<span>a</span><span>b</span>'], {}))).toBe(
      '<span>a</span><span>b</span>'
    );
    expect(shown(Object.assign(['<span> a </span>'], {}))).toBe('<span> a </span>');
    expect(shown(Object.assign(['', '\n', ' ', '\n\n', ''], {}), 'a', null, false, 'b')).toBe(
      'a b'
    );

    // block-level and inline-block elements swallow the whitespace at their edges and around them
    expect(
      shown(
        Object.assign(
          [
            '<div>\n  <ul>\n    <li> a </li>\n    <li>b</li>\n  </ul>\n  tail\n  <button>\n    Go\n  </button>\n</div>',
          ],
          {}
        )
      )
    ).toBe('<div><ul><li>a</li><li>b</li></ul>tail <button>Go</button></div>');
    expect(
      shown(Object.assign(['<select>\n <option>1</option>\n <option>2</option>\n</select>'], {}))
    ).toBe('<select><option>1</option><option>2</option></select>');

    // preformatted text is left alone, svg shapes get no whitespace nodes
    expect(shown(Object.assign(['<pre>  a\n   b </pre>'], {}))).toBe('<pre>  a\n   b </pre>');
    expect(
      /** @type {HTMLTextAreaElement} */ (
        shown(Object.assign(['<textarea> x\n y</textarea>'], {})),
        container.querySelector('textarea')
      ).textContent
    ).toBe(' x\n y');
    shown(
      Object.assign(['<svg>\n <path d="M0 0" />\n <text> a <tspan>b</tspan> </text>\n</svg>'], {})
    );
    expect(/** @type {Element} */ (container.querySelector('svg')).childNodes).toHaveLength(2);
    expect(/** @type {Element} */ (container.querySelector('text')).textContent).toBe(' a b ');
  });

  it('supports components, dynamic tags and spread props', () => {
    const container = box();
    const Price = ({ amount, children }) =>
      html`<strong class="price">${amount} ${children}</strong>`;
    const tag = 'section';
    render(
      container,
      html`<${tag} ...${{ id: 's', 'aria-label': 'Fare' }}><${Price} amount="42">per person<//></${tag}>`
    );
    expect(container.innerHTML).toBe(
      '<section id="s" aria-label="Fare"><strong class="price">42 per person</strong></section>'
    );
    render(
      container,
      html`<div>
        <${Price} amount=${7} />
        <${null}>skipped</>
      </div>`
    );
    expect(container.innerHTML).toBe('<div><strong class="price">7 </strong> </div>');
    expect(() => html('<p>')).toThrow(ValidationError);
  });

  it('caches the parsed template per call site', () => {
    const make = (/** @type {string} */ v) => html`<i title=${v}>${v}</i>`;
    expect(make('a')).toEqual(make('a'));
    expect(make('b').props.title).toBe('b');
  });
});

// ── render ──────────────────────────────────────────────────────────────────────────────────────

describe('render', () => {
  it('applies classes, styles, dataset, aria and boolean attributes', () => {
    const container = box();
    const view = (/** @type {boolean} */ open) =>
      h(
        'div',
        {
          class: ['card', { 'card--open': open }],
          style: { '--wf-x': '4px', insetInlineStart: 12, opacity: 0.5, width: open ? 10 : null },
          dataset: { offerId: 'o1', open },
          'aria-expanded': open,
          'aria-label': open ? 'Open' : null,
          hidden: !open,
          draggable: false,
          tabIndex: 0,
          htmlFor: 'x',
        },
        'x'
      );
    render(container, view(true));
    const el = /** @type {HTMLElement} */ (container.firstElementChild);
    expect(el.className).toBe('card card--open');
    expect(el.style.getPropertyValue('--wf-x')).toBe('4px');
    expect(el.style.getPropertyValue('inset-inline-start')).toBe('12px');
    expect(el.style.opacity).toBe('0.5');
    expect(el.style.width).toBe('10px');
    expect(el.dataset.offerId).toBe('o1');
    expect(el.getAttribute('data-open')).toBe('true');
    expect(el.getAttribute('aria-expanded')).toBe('true');
    expect(el.getAttribute('aria-label')).toBe('Open');
    expect(el.hasAttribute('hidden')).toBe(false);
    expect(el.getAttribute('draggable')).toBe('false');
    expect(el.getAttribute('tabindex')).toBe('0');
    expect(el.getAttribute('for')).toBe('x');

    render(container, view(false));
    expect(container.firstElementChild).toBe(el);
    expect(el.className).toBe('card');
    expect(el.style.width).toBe('');
    expect(el.getAttribute('aria-expanded')).toBe('false');
    expect(el.hasAttribute('aria-label')).toBe(false);
    expect(el.hasAttribute('hidden')).toBe(true);
    expect(el.getAttribute('data-open')).toBe('false');
  });

  it('keeps focus, value and selection of keyed nodes that are reordered', () => {
    const container = box();
    const view = (/** @type {string[]} */ order) =>
      h(
        'ul',
        null,
        order.map((k) =>
          h('li', { key: k }, h('input', { 'aria-label': k, defaultValue: '', name: k }))
        )
      );
    render(container, view(['a', 'b', 'c', 'd']));
    const before = Array.from(container.querySelectorAll('li'));
    const input = /** @type {HTMLInputElement} */ (container.querySelector('[name=c]'));
    type(input, 'Mumbai');
    input.setSelectionRange(2, 4);
    expect(document.activeElement).toBe(input);

    render(container, view(['d', 'c', 'x', 'a']));
    const after = Array.from(container.querySelectorAll('li'));
    expect(after.map((li) => li.querySelector('input').getAttribute('name'))).toEqual([
      'd',
      'c',
      'x',
      'a',
    ]);
    expect(after[0]).toBe(before[3]);
    expect(after[1]).toBe(before[2]);
    expect(after[3]).toBe(before[0]);
    expect(before[1].isConnected).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Mumbai');
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 4]);
  });

  it('moves as few nodes as possible', () => {
    const container = box();
    const view = (/** @type {string[]} */ order) => order.map((k) => h('p', { key: k }, k));
    render(container, view(['a', 'b', 'c', 'd', 'e']));
    const insert = vi.spyOn(container, 'insertBefore');
    render(container, view(['e', 'a', 'b', 'c', 'd']));
    expect(insert).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('eabcd');
    insert.mockClear();
    render(container, view(['e', 'a', 'new', 'b', 'd']));
    expect(insert).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('eanewbd');
  });

  it('keeps the key given to a component, and treats 1 and "1" as one key', () => {
    const container = box();
    const Row = ({ id }) => h('li', null, h('input', { name: id, 'aria-label': id }));
    const viaH = (/** @type {string[]} */ ids) =>
      h(
        'ul',
        null,
        ids.map((id) => h(Row, { key: id, id }))
      );
    render(container, viaH(['a', 'b', 'c']));
    const before = Array.from(container.querySelectorAll('li'));
    type(/** @type {HTMLInputElement} */ (before[2].firstChild), 'typed');
    render(container, viaH(['c', 'a', 'b']));
    const after = Array.from(container.querySelectorAll('li'));
    expect(after).toEqual([before[2], before[0], before[1]]);
    expect(/** @type {HTMLInputElement} */ (after[0].firstChild).value).toBe('typed');
    expect(document.activeElement).toBe(after[0].firstChild);

    // the same through the html tag, with a component that returns one shared vnode
    const shared = h('hr');
    const Rule = () => shared;
    expect(html`<${Rule} key="x" />`.key).toBe('x');
    expect(shared.key).toBeNull();
    expect(h(() => h('i', { key: 'own' }), { key: 'given' }).key).toBe('own');
    expect(h(() => 'text', { key: 'k' }).key).toBeNull();

    // ids arrive as numbers from one endpoint and as strings from another
    render(container, [h('p', { key: 1 }, 'one'), h('p', { key: 2 }, 'two')]);
    const [one, two] = Array.from(container.children);
    render(container, [h('p', { key: '2' }, 'two'), h('p', { key: '1' }, 'one')]);
    expect(Array.from(container.children)).toEqual([two, one]);
    expect(h('p', { key: NaN }).key).toBeNull();
  });

  it('diffs keyed lists through any mix of reorder, insert and remove', () => {
    const container = box();
    const refs = new Map();
    const row = (/** @type {number} */ k) =>
      h(
        'li',
        {
          key: k,
          'data-k': k,
          ref: (/** @type {Element|null} */ el) => (el ? refs.set(k, el) : refs.delete(k)),
        },
        h('input', { 'aria-label': `row ${k}`, onInput: () => {} }),
        `#${k}`
      );
    const view = (/** @type {number[]} */ keys) => h('ul', null, keys.map(row));
    // a small deterministic generator: the same sequence on every run
    let seed = 20261102;
    const random = (/** @type {number} */ n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const tracker = trackListeners();
    /** @type {number[]} */
    let keys = [1, 2, 3, 4, 5, 6];
    let next = 7;
    render(container, view(keys));
    /** @type {Map<number, Element>} */
    let elements = new Map(refs);
    for (let round = 0; round < 60; round++) {
      const focusKey = keys.length ? keys[random(keys.length)] : null;
      if (focusKey !== null) {
        const input = /** @type {HTMLInputElement} */ (
          /** @type {Element} */ (elements.get(focusKey)).firstChild
        );
        input.focus();
        input.value = `typed in ${focusKey}`;
      }
      const updated = keys.filter(() => random(4) !== 0);
      for (let i = updated.length - 1; i > 0; i--) {
        if (random(2) === 0) continue;
        const j = random(i + 1);
        [updated[i], updated[j]] = [updated[j], updated[i]];
      }
      for (let n = random(3); n > 0; n--) updated.splice(random(updated.length + 1), 0, next++);
      render(container, view(updated));

      const rendered = Array.from(container.querySelectorAll('li'));
      expect(rendered.map((li) => Number(li.getAttribute('data-k')))).toEqual(updated);
      expect(Array.from(refs.keys()).sort((a, b) => a - b)).toEqual(
        updated.slice().sort((a, b) => a - b)
      );
      for (const li of rendered) {
        const k = Number(li.getAttribute('data-k'));
        // a row that was there before is the same element, with what was typed into it
        if (elements.has(k)) expect(li).toBe(elements.get(k));
        expect(li.textContent).toBe(`#${k}`);
      }
      for (const [k, el] of elements) {
        if (!updated.includes(k)) expect(el.isConnected).toBe(false);
      }
      if (focusKey !== null && updated.includes(focusKey)) {
        const input = /** @type {HTMLInputElement} */ (
          /** @type {Element} */ (refs.get(focusKey)).firstChild
        );
        expect(document.activeElement).toBe(input);
        expect(input.value).toBe(`typed in ${focusKey}`);
      }
      // one listener per live row, none for the rows that went away
      expect(tracker.live()).toHaveLength(updated.length);
      keys = updated;
      elements = new Map(refs);
    }
    render(container, null);
    expect(refs.size).toBe(0);
    expect(tracker.live()).toEqual([]);
  });

  it('follows the user on checked-like props and leaves a number being typed alone', () => {
    const container = box();
    const view = () =>
      h(
        'form',
        null,
        h('input', { type: 'checkbox', indeterminate: true, 'aria-label': 'Some' }),
        h(
          'select',
          { 'aria-label': 'Cabin' },
          h('option', { value: 'e', selected: false }, 'Economy'),
          h('option', { value: 'b', selected: true }, 'Business')
        ),
        h(
          'select',
          { 'aria-label': 'Meal' },
          h('option', { value: 'v', defaultSelected: false }, 'Veg'),
          h('option', { value: 'n', defaultSelected: true }, 'Non-veg')
        ),
        h('input', { type: 'number', value: '1', 'aria-label': 'Adults' })
      );
    render(container, view());
    const some = /** @type {HTMLInputElement} */ (container.querySelector('[type=checkbox]'));
    const [cabin, meal] = /** @type {HTMLSelectElement[]} */ (
      Array.from(container.querySelectorAll('select'))
    );
    const adults = /** @type {HTMLInputElement} */ (container.querySelector('[type=number]'));
    expect(some.indeterminate).toBe(true);
    expect(cabin.value).toBe('b');
    expect(meal.value).toBe('n');

    // the user acts; the state (and so the next render) still says what it said
    some.indeterminate = false;
    cabin.value = 'e';
    meal.value = 'v';
    adults.focus();
    adults.value = '1.0';
    const setter = vi.spyOn(adults, 'value', 'set');
    render(container, view());
    expect(some.indeterminate).toBe(true); // controlled: back to the state
    expect(cabin.value).toBe('b'); // controlled
    expect(meal.value).toBe('v'); // uncontrolled default: the user's choice stays
    expect(adults.value).toBe('1.0'); // the same number: not rewritten under the caret
    expect(setter).not.toHaveBeenCalled();
    setter.mockRestore();
    render(
      container,
      h('form', null, h('input', { type: 'number', value: '2', 'aria-label': 'Adults' }))
    );
    expect(/** @type {HTMLInputElement} */ (container.querySelector('[type=number]')).value).toBe(
      '2'
    );
  });

  it('removes props named like Object.prototype members, and restores the caret in a shadow tree', () => {
    const container = box();
    render(container, h('p', { toString: 'a', constructor: 'b', title: 't' }, 'x'));
    const p = /** @type {Element} */ (container.firstChild);
    expect(p.getAttributeNames().sort()).toEqual(['constructor', 'title', 'tostring']);
    render(container, h('p', { title: 't' }, 'x'));
    expect(p.getAttributeNames()).toEqual(['title']);

    const host = box();
    const shadow = host.attachShadow({ mode: 'open' });
    const inside = shadow.appendChild(document.createElement('div'));
    const view = (/** @type {string} */ value) => h('input', { value, 'aria-label': 'Code' });
    render(inside, view('ab12'));
    const input = /** @type {HTMLInputElement} */ (inside.firstChild);
    input.focus();
    input.setSelectionRange(1, 1);
    expect(document.activeElement).toBe(host); // the document only knows the shadow host
    render(inside, view('AB12'));
    expect(input.value).toBe('AB12');
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 1]);
    expect(shadow.activeElement).toBe(input);
  });

  it('gives the focus back to a control that was disabled while it had it', () => {
    const container = box();
    const elsewhere = box().appendChild(document.createElement('button'));
    const view = (/** @type {boolean} */ busy) =>
      h(
        'form',
        null,
        h('input', { 'aria-label': 'Code' }),
        h('button', { type: 'button', disabled: busy }, 'Apply')
      );
    render(container, view(false));
    const button = /** @type {HTMLButtonElement} */ (container.querySelector('button'));
    const input = /** @type {HTMLInputElement} */ (container.querySelector('input'));
    /**
     * What a browser does once the focused control is disabled: the focus falls to the page.
     * (jsdom leaves it on the disabled control, so the test moves it there by hand.)
     */
    const fixup = () => {
      const stand = document.body.appendChild(document.createElement('button'));
      stand.focus();
      stand.remove();
      expect(document.activeElement).toBe(document.body);
    };

    // pressed with the keyboard, disabled while the action runs, enabled again: still focused
    button.focus();
    render(container, view(true));
    fixup();
    render(container, view(true)); // an unrelated render while it is still disabled
    expect(document.activeElement).toBe(document.body);
    render(container, view(false));
    expect(document.activeElement).toBe(button);

    // a user who went somewhere else in the meantime is not pulled back
    render(container, view(true));
    fixup();
    elsewhere.focus();
    render(container, view(false));
    expect(document.activeElement).toBe(elsewhere);
    button.focus();
    render(container, view(true));
    fixup();
    input.focus();
    render(container, view(false));
    expect(document.activeElement).toBe(input);
    // … and nothing is remembered once the control is gone
    button.focus();
    render(container, view(true));
    fixup();
    render(container, null);
    render(container, view(false));
    expect(document.activeElement).toBe(document.body);
  });

  it('does not reset a controlled input the user is editing and restores the caret', () => {
    const container = box();
    const view = (/** @type {string} */ value) =>
      h('div', null, h('span', null, value.length), h('input', { value, 'aria-label': 'City' }));
    render(container, view('Del'));
    const input = /** @type {HTMLInputElement} */ (container.querySelector('input'));
    input.focus();
    input.value = 'Delh';
    input.setSelectionRange(2, 2);
    const setter = vi.spyOn(input, 'value', 'set');
    render(container, view('Delh'));
    expect(setter).not.toHaveBeenCalled();
    expect(input.selectionStart).toBe(2);
    setter.mockRestore();

    render(container, view('DELHI'));
    expect(input.value).toBe('DELHI');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(2);
    render(container, view(''));
    expect(input.value).toBe('');
  });

  it('applies value after the props that constrain it and supports uncontrolled defaults', () => {
    const container = box();
    render(
      container,
      h('form', null, [
        h('input', {
          value: 3000,
          type: 'range',
          min: 0,
          max: 5000,
          step: 500,
          'aria-label': 'Max price',
        }),
        h('input', { defaultValue: 'Delhi', 'aria-label': 'From' }),
        h('input', { type: 'checkbox', defaultChecked: true, 'aria-label': 'Direct' }),
        h('textarea', { defaultValue: 'note', 'aria-label': 'Notes' }),
      ])
    );
    const [range, from, direct] = /** @type {HTMLInputElement[]} */ (
      Array.from(container.querySelectorAll('input'))
    );
    const notes = /** @type {HTMLTextAreaElement} */ (container.querySelector('textarea'));
    expect(range.value).toBe('3000');
    expect(from.value).toBe('Delhi');
    expect(from.getAttribute('value')).toBe('Delhi');
    expect(direct.checked).toBe(true);
    expect(notes.value).toBe('note');
    type(from, 'Mumbai');
    direct.checked = false;
    render(
      container,
      h('form', null, [
        h('input', {
          value: 3000,
          type: 'range',
          min: 0,
          max: 5000,
          step: 500,
          'aria-label': 'Max price',
        }),
        h('input', { defaultValue: 'Delhi', 'aria-label': 'From' }),
        h('input', { type: 'checkbox', defaultChecked: true, 'aria-label': 'Direct' }),
        h('textarea', { defaultValue: 'note', 'aria-label': 'Notes' }),
      ])
    );
    expect(from.value).toBe('Mumbai');
    expect(direct.checked).toBe(false);
  });

  it('applies checked, select values and removes them again', () => {
    const container = box();
    const view = (/** @type {string} */ cabin, /** @type {boolean} */ direct) =>
      h(
        'form',
        null,
        h('input', { type: 'checkbox', checked: direct, 'aria-label': 'Direct' }),
        h(
          'select',
          { value: cabin, 'aria-label': 'Cabin' },
          ['economy', 'business', 'first'].map((c) => h('option', { value: c, key: c }, c))
        ),
        h(
          'select',
          { multiple: true, value: ['a', 'c'], 'aria-label': 'Tags' },
          ['a', 'b', 'c'].map((c) => h('option', { value: c }, c))
        )
      );
    render(container, view('business', true));
    const [single, multi] = /** @type {HTMLSelectElement[]} */ (
      Array.from(container.querySelectorAll('select'))
    );
    const checkbox = /** @type {HTMLInputElement} */ (container.querySelector('input'));
    expect(single.value).toBe('business');
    expect(Array.from(multi.selectedOptions).map((o) => o.value)).toEqual(['a', 'c']);
    expect(checkbox.checked).toBe(true);
    checkbox.checked = false; // the user toggles it, the state says it is still on
    render(container, view('first', true));
    expect(checkbox.checked).toBe(true);
    expect(single.value).toBe('first');
    render(container, view('economy', false));
    expect(checkbox.checked).toBe(false);
  });

  it('replaces listeners without adding a second one and removes them when they go', () => {
    const container = box();
    const first = vi.fn();
    const second = vi.fn();
    const view = (/** @type {Function|null} */ fn) =>
      h('button', { type: 'button', onClick: fn, onKeyDown: fn }, 'go');
    render(container, view(first));
    const button = /** @type {HTMLButtonElement} */ (container.querySelector('button'));
    const add = vi.spyOn(button, 'addEventListener');
    const remove = vi.spyOn(button, 'removeEventListener');
    click(button);
    expect(first).toHaveBeenCalledTimes(1);
    expect(first.mock.contexts[0]).toBe(button);

    for (let i = 0; i < 5; i++)
      render(
        container,
        view(() => second(i))
      );
    expect(add).not.toHaveBeenCalled();
    click(button);
    press(button, 'x');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second.mock.calls).toEqual([[4], [4]]);

    render(container, view(null));
    expect(remove).toHaveBeenCalledTimes(2);
    click(button);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it('leaves no listener behind when the tree is cleared', () => {
    const container = box();
    const tracker = trackListeners();
    const fn = vi.fn();
    render(
      container,
      h('div', { onClick: fn }, h('a', { href: '#', onFocus: fn, onBlur: fn }, 'x'), [
        h('input', { key: 1, onInput: fn, 'aria-label': 'a' }),
        h('input', { key: 2, onInput: fn, 'aria-label': 'b' }),
      ])
    );
    expect(tracker.live().sort()).toEqual(['blur', 'click', 'focus', 'input', 'input']);
    render(
      container,
      h('div', { onClick: fn }, h('input', { key: 2, onInput: fn, 'aria-label': 'b' }))
    );
    expect(tracker.live().sort()).toEqual(['click', 'input']);
    render(container, null);
    expect(tracker.live()).toEqual([]);
    expect(container.childNodes).toHaveLength(0);
  });

  it('calls refs with the element and with null when it leaves', () => {
    const container = box();
    const ref = vi.fn();
    const other = vi.fn();
    render(container, h('div', null, h('input', { ref, key: 'i', 'aria-label': 'x' })));
    const input = container.querySelector('input');
    expect(ref.mock.calls).toEqual([[input]]);
    render(container, h('div', null, h('input', { ref, key: 'i', 'aria-label': 'x' })));
    expect(ref).toHaveBeenCalledTimes(1);
    render(container, h('div', null, h('input', { ref: other, key: 'i', 'aria-label': 'x' })));
    expect(ref.mock.calls[1]).toEqual([null]);
    expect(other.mock.calls).toEqual([[input]]);
    render(container, h('div'));
    expect(other.mock.calls[1]).toEqual([null]);
  });

  it('renders svg in the svg namespace and keeps attribute case', () => {
    const container = box();
    render(
      container,
      html`<svg viewBox="0 0 24 24" class="icon">
        <path d="M0 0h24" stroke-width=${2} />
        <foreignObject><p>html again</p></foreignObject>
      </svg>`
    );
    const svg = /** @type {Element} */ (container.firstElementChild);
    expect(svg.namespaceURI).toBe(SVG_NS);
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.getAttribute('class')).toBe('icon');
    expect(/** @type {Element} */ (svg.querySelector('path')).namespaceURI).toBe(SVG_NS);
    expect(/** @type {Element} */ (svg.querySelector('p')).namespaceURI).toBe(
      'http://www.w3.org/1999/xhtml'
    );
  });

  it('places real DOM nodes without looking into them and leaves foreign content alone', () => {
    const container = box();
    container.appendChild(document.createElement('header')).textContent = 'host content';
    const hosted = document.createElement('div');
    hosted.appendChild(document.createElement('iframe')).setAttribute('title', 'gateway');
    const view = (/** @type {boolean} */ show) =>
      h('section', null, h('h2', null, 'Pay'), show ? hosted : null, h('p', null, 'after'));

    render(container, view(true));
    const section = /** @type {Element} */ (container.querySelector('section'));
    expect(container.firstElementChild?.localName).toBe('header');
    expect(section.children[1]).toBe(hosted);
    section.appendChild(document.createElement('aside')).textContent = 'third party';
    hosted.appendChild(document.createElement('span'));

    render(container, view(true));
    expect(hosted.children).toHaveLength(2);
    expect(section.querySelector('aside')).not.toBeNull();
    render(container, view(false));
    expect(hosted.isConnected).toBe(false);
    expect(hosted.children).toHaveLength(2);
    expect(section.querySelector('aside')).not.toBeNull();
    render(container, null);
    expect(container.innerHTML).toBe('<header>host content</header>');
  });

  it('turns a vnode into a detached element with live listeners', () => {
    const onClick = vi.fn();
    const card = toElement(
      html`<article class="card"><button type="button" onClick=${onClick}>Select</button></article>`
    );
    expect(card.localName).toBe('article');
    expect(card.parentNode).toBeNull();
    click(card.querySelector('button'));
    expect(onClick).toHaveBeenCalledTimes(1);
    const container = box();
    render(container, h('section', null, card));
    expect(container.querySelector('section')?.firstChild).toBe(card);
    render(card, h('p', null, 'replaced'));
    expect(card.innerHTML).toBe('<p>replaced</p>');
    expect(toElement([h('b', null, 'a'), 'text']).outerHTML).toBe('<div><b>a</b>text</div>');
    expect(toElement('only text').outerHTML).toBe('<div>only text</div>');
    expect(toElement(null).outerHTML).toBe('<div></div>');
  });

  it('copes with duplicate keys, a key that changes tag and a node used twice', () => {
    const container = box();
    render(container, [h('p', { key: 'a' }, 1), h('p', { key: 'a' }, 2), h('p', { key: 'b' }, 3)]);
    expect(container.textContent).toBe('123');
    const first = container.firstChild;
    render(container, [h('p', { key: 'b' }, 3), h('p', { key: 'a' }, 1), h('p', { key: 'a' }, 2)]);
    expect(container.textContent).toBe('312');
    expect(container.children[1]).toBe(first);
    render(container, [h('h2', { key: 'a' }, 'now a heading'), h('p', { key: 'b' }, 3)]);
    expect(container.innerHTML).toBe('<h2>now a heading</h2><p>3</p>');
    const node = document.createElement('hr');
    render(container, [node, h('i', null, 'x'), node]);
    expect(container.querySelectorAll('hr')).toHaveLength(1);
    expect(container.querySelector('i')?.textContent).toBe('x');
    render(container, ['only text']);
    expect(container.innerHTML).toBe('only text');
    expect(node.isConnected).toBe(false);
  });

  it('updates text in place and switches element types', () => {
    const container = box();
    render(container, [h('p', null, 'a'), 'text']);
    const p = container.firstChild;
    const text = container.lastChild;
    render(container, [h('p', null, 'b'), 'more']);
    expect(container.firstChild).toBe(p);
    expect(container.lastChild).toBe(text);
    expect(container.textContent).toBe('bmore');
    render(container, [h('h2', null, 'b')]);
    expect(container.innerHTML).toBe('<h2>b</h2>');
    expect(() => render(/** @type {any} */ (null), 'x')).toThrow(ValidationError);
  });
});

// ── bind ────────────────────────────────────────────────────────────────────────────────────────

describe('bind', () => {
  it('runs once at once, then once per batch of commits, and never after off()', async () => {
    const { client } = setup({ state: { demo: { n: 0, other: 0 } } });
    const fn = vi.fn();
    const off = bind(client, (s) => s.demo.n, fn);
    expect(fn.mock.calls).toEqual([[0, undefined]]);

    client.store.set('demo', { n: 1 });
    client.store.set('demo', { n: 2 });
    client.store.set('demo', { n: 3 });
    expect(fn).toHaveBeenCalledTimes(1);
    await flush();
    expect(fn.mock.calls.slice(1)).toEqual([[3, 0]]);

    client.store.set('demo', { other: 5 });
    await flush();
    expect(fn).toHaveBeenCalledTimes(2);

    client.store.set('demo', { n: 4 });
    off();
    off();
    await flush();
    client.store.set('demo', { n: 5 });
    await flush();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('uses shallow equality by default and renders into a container', async () => {
    const { client, ui } = setup({ state: { demo: { ids: ['a'], n: 0 } } });
    const container = box();
    const fn = vi.fn((/** @type {string[]} */ ids) =>
      h(
        'ul',
        null,
        ids.map((id) => h('li', { key: id }, id))
      )
    );
    const off = ui.bind((s) => s.demo.ids.slice(), fn, { container });
    expect(container.innerHTML).toBe('<ul><li>a</li></ul>');
    client.store.set('demo', { n: 1 });
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
    client.store.set('demo', { ids: ['a', 'b'] });
    await flush();
    expect(container.querySelectorAll('li')).toHaveLength(2);
    off();
    expect(container.childNodes).toHaveLength(0);
  });

  it('can batch per animation frame and tolerates a throwing selector', async () => {
    vi.useFakeTimers();
    const { client } = setup({ state: { demo: { n: 0 } } });
    const fn = vi.fn();
    const off = bind(client.store, (s) => s.demo.n, fn, { schedule: 'frame', immediate: false });
    client.store.set('demo', { n: 1 });
    await flush();
    expect(fn.mock.calls).toEqual([[1, undefined]]);
    client.store.set('demo', { n: 2 });
    await Promise.resolve();
    await Promise.resolve();
    off();
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);

    const missing = vi.fn();
    const offMissing = bind(client, (s) => s.nope.deep.value, missing);
    expect(missing).toHaveBeenCalledWith(undefined, undefined);
    offMissing();
    expect(vi.getTimerCount()).toBe(0);
    expect(() =>
      bind(
        {},
        () => 1,
        () => {}
      )
    ).toThrow(ConfigError);
    expect(() => bind(client, /** @type {any} */ (null), () => {})).toThrow(ConfigError);
  });

  it('binds to the ui of the document in its documented short form', async () => {
    const container = box();
    expect(() =>
      bind(
        (s) => s.demo.n,
        () => {}
      )
    ).toThrow(/no ui to bind to/);
    const { client, ui } = setup({ state: { demo: { n: 1 } } });
    const fn = vi.fn((/** @type {number} */ n) => h('output', null, n));
    const off = bind((s) => s.demo.n, fn, { container });
    expect(fn.mock.calls).toEqual([[1, undefined]]);
    expect(container.textContent).toBe('1');
    client.store.set('demo', { n: 2 });
    await flush();
    expect(container.textContent).toBe('2');
    off();
    expect(container.childNodes).toHaveLength(0);

    // it belongs to that ui: destroying the ui ends it
    const later = vi.fn();
    bind((s) => s.demo.n, later);
    const other = setup({ state: { demo: { n: 7 } } });
    expect(() => bind((s) => s.demo.n, later)).toThrow(/several uis are live/);
    expect(() => bind((s) => s.demo.n, later)).toThrow(ConfigError);
    other.ui.destroy();
    ui.destroy();
    client.store.set('demo', { n: 3 });
    await flush();
    expect(later).toHaveBeenCalledTimes(1);
    expect(() => bind((s) => s.demo.n, later)).toThrow(/no ui to bind to/);
  });

  it('does not run again when the value is back to what was rendered', async () => {
    const { client } = setup({ state: { demo: { n: 0 } } });
    const fn = vi.fn();
    const off = bind(client, (s) => s.demo.n, fn);
    // two synchronous batches: away and back before the scheduled run
    client.store.batch(() => client.store.set('demo', { n: 1 }));
    client.store.batch(() => client.store.set('demo', { n: 0 }));
    await flush();
    expect(fn.mock.calls).toEqual([[0, undefined]]);
    client.store.batch(() => client.store.set('demo', { n: 1 }));
    client.store.batch(() => client.store.set('demo', { n: 2 }));
    await flush();
    expect(fn.mock.calls.slice(1)).toEqual([[2, 0]]);
    off();
  });

  it('ends ui.bind subscriptions with the ui', async () => {
    const { client, ui } = setup({ state: { demo: { n: 0 } } });
    const fn = vi.fn();
    ui.bind((s) => s.demo.n, fn);
    ui.destroy();
    client.store.set('demo', { n: 9 });
    await flush();
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

// ── createUI ────────────────────────────────────────────────────────────────────────────────────

describe('createUI', () => {
  it('validates its arguments', () => {
    const client = createUiTestClient();
    cleanups.push(() => client.destroy());
    expect(() => createUI(/** @type {any} */ (null))).toThrow(ConfigError);
    expect(() => createUI(/** @type {any} */ ({ store: {} }))).toThrow(ConfigError);
    expect(() => createUI(client, /** @type {any} */ ('x'))).toThrow(ConfigError);
    expect(() => createUI(client, { classPrefix: '1 bad' })).toThrow(ConfigError);
    expect(() => createUI(client, { components: /** @type {any} */ ([]) })).toThrow(ConfigError);
    expect(() => createUI(client, { renderer: /** @type {any} */ (5) })).toThrow(ConfigError);
    expect(() => createUI(client, { root: '#missing' })).toThrow(ValidationError);
    expect(() => createUI(client, { theme: /** @type {any} */ (5) })).toThrow(ConfigError);
    expect(client.events.listenerCount('client:destroyed')).toBe(0);
  });

  it('exposes the client, resolved options and the ui store slice', () => {
    const { ui, client } = setup({}, { hour12: true, dateFormat: 'long', currencyDisplay: 'code' });
    expect(ui.client).toBe(client);
    expect(ui.prefix).toBe('wf');
    expect(ui.options).toMatchObject({
      classPrefix: 'wf',
      injectStyles: false,
      hour12: true,
      dateFormat: 'long',
      currencyDisplay: 'code',
    });
    expect(Object.isFrozen(ui.options)).toBe(true);
    expect(client.store.get('ui')).toEqual({ busy: {}, toasts: [], dialogs: [], forms: {} });
    expect(ui.h).toBe(h);
    expect(ui.html).toBe(html);
  });

  it('builds prefixed BEM classes', () => {
    const { ui } = setup();
    expect(ui.cls('card')).toBe('wf-card');
    expect(ui.cls('card', 'title')).toBe('wf-card__title');
    expect(ui.cls('card', null, 'active big')).toBe('wf-card wf-card--active wf-card--big');
    expect(ui.cls('card', ['compact', null, ['x']])).toBe('wf-card wf-card--compact wf-card--x');
    expect(ui.cls('card', 'title', { active: true, off: false, size: 'lg', cols: 2 })).toBe(
      'wf-card__title wf-card__title--active wf-card__title--size-lg wf-card__title--cols-2'
    );
    const custom = setup({}, { classPrefix: 'acme' });
    expect(custom.ui.cls('card', 'title')).toBe('acme-card__title');
    expect(custom.ui.icon('close').props.class).toBe('acme-icon acme-icon--close');
  });

  it('generates deterministic ids that never collide between live uis', () => {
    const a = setup();
    expect([a.ui.id(), a.ui.id('email'), a.ui.id('a b')]).toEqual([
      'wf-1',
      'wf-email-2',
      'wf-a-b-3',
    ]);
    const b = setup();
    expect(b.ui.id('email')).toBe('wf2-email-1');
    a.cleanup();
    const c = setup();
    expect(c.ui.id()).toBe('wf-1');
    expect(b.ui.id()).toBe('wf2-2');
  });

  describe('i18n', () => {
    it('serves registered English defaults and lets a host bundle override them', () => {
      const { ui, client } = setup();
      const messages = {
        'ui.demo.title': 'Flights to {city}',
        ui: { demo: { results: '{count, plural, =0{No flights} one{# flight} other{# flights}}' } },
      };
      ui.addMessages(messages);
      ui.addMessages(messages);
      expect(ui.t('ui.demo.title', { city: 'Goa' })).toBe('Flights to Goa');
      expect(ui.t('ui.demo.results', { count: 0 })).toBe('No flights');
      expect(ui.t('ui.demo.results', { count: 1 })).toBe('1 flight');
      expect(ui.t('ui.demo.results', { count: 1200 })).toBe('1,200 flights');
      expect(ui.messages()).toMatchObject({ 'ui.demo.title': 'Flights to {city}' });
      expect(ui.t('ui.close')).toBe('Close');
      expect(ui.t('ui.demo.nope')).toBe('ui.demo.nope');
      expect(ui.t('ui.demo.nope', {}, { default: 'Fallback' })).toBe('Fallback');
      expect(client.i18n.missing()).not.toContain('ui.demo.title');

      client.i18n.addMessages('en', { ui: { demo: { title: 'Host: {city}' } } });
      expect(ui.t('ui.demo.title', { city: 'Goa' })).toBe('Host: Goa');
      client.i18n.addMessages('fr', {
        'ui.demo.results': '{count, plural, one{# vol} other{# vols}}',
      });
      client.setLocale('fr');
      expect(ui.t('ui.demo.results', { count: 2 })).toBe('2 vols');
      expect(ui.t('ui.demo.title', { city: 'Goa' })).toBe('Host: Goa');
    });

    it('keeps UI strings in a namespace that a nested translation can live next to', () => {
      const { ui, client } = setup();
      // the built-in vocabulary has plain strings where a script name would need a group
      for (const leaf of ['ui.filters', 'ui.results', 'ui.confirmation']) {
        expect(client.i18n.hasKey(leaf)).toBe(true);
      }
      const clashing = {
        'ui.filters.title': 'Filter results',
        'components.filters.reset': 'Reset',
      };
      expect(() => ui.addMessages(clashing)).toThrow(ConfigError);
      expect(() => ui.addMessages(clashing)).toThrow(
        /'ui\.filters\.title' and the message 'ui\.filters'/
      );
      // nothing of a refused map is registered
      expect(Object.keys(ui.messages())).not.toContain('components.filters.reset');
      expect(() => ui.addMessages({ ui: { results: { count: '{n} shown' } } })).toThrow(
        ConfigError
      );
      // … and so do the defaults among themselves, in one map or across two, in either order
      expect(() => ui.addMessages({ 'components.a': 'A', 'components.a.b': 'B' })).toThrow(
        ConfigError
      );
      ui.addMessages({ 'components.results.count': '{n} shown' });
      expect(() => ui.addMessages({ 'components.results': 'Results' })).toThrow(
        /'components\.results' and the message 'components\.results\.\*'/
      );
      expect(() => ui.addMessages({ 'components.results.count.short': '{n}' })).toThrow(
        ConfigError
      );

      // under `components` a host translates with an ordinary nested bundle, and nothing built in
      // is lost
      ui.addMessages({ 'components.filters.title': 'Filter results' });
      expect(ui.t('components.filters.title')).toBe('Filter results');
      client.i18n.addMessages('en', {
        components: { filters: { title: 'Narrow down' }, results: { count: '{n} of them' } },
      });
      expect(ui.t('components.filters.title')).toBe('Narrow down');
      expect(ui.t('components.results.count', { n: 3 })).toBe('3 of them');
      expect(ui.t('ui.filters')).toBe('Filters');
      expect(ui.t('ui.results', { count: 2 })).toBe('2 flights found');
      expect(ui.t('components.core.unavailable')).toBe('This feature is not available right now.');
    });

    it('never throws from t and rejects a bad addMessages argument', () => {
      const { ui } = setup();
      expect(ui.t(/** @type {any} */ (undefined))).toBe('undefined');
      expect(ui.t(/** @type {any} */ (''))).toBe('');
      expect(() => ui.addMessages(/** @type {any} */ (null))).toThrow(ConfigError);
      ui.addMessages({
        __proto__: { x: 'y' },
        constructor: { a: 'b' },
        n: 5,
        skip: [1],
        f: () => 1,
      });
      expect(ui.messages()).toMatchObject({ n: '5' });
      expect(Object.keys(ui.messages())).not.toContain('constructor.a');
    });
  });

  describe('theme, direction, density', () => {
    it('writes tokens, scheme, density and direction on every root and keeps them in sync', async () => {
      const wrapper = box();
      wrapper.id = 'app';
      wrapper.setAttribute('data-wf-theme', 'host');
      const { ui, client, container } = setup(
        {},
        { root: '#app', theme: { scheme: 'dark', 'color-primary': '#f60' }, density: 'compact' }
      );
      const handle = buildCounter(ui, container);
      const overlay = ui.portal(document.createElement('div'));
      const roots = [wrapper, /** @type {HTMLElement} */ (handle.el), overlay];
      expect(ui.options.root).toBe(wrapper);
      // the host's wrapper is a scope (tokens only); what the SDK renders is a root
      expect(wrapper.className).toBe('wf-scope');
      for (const el of roots) {
        expect(el.classList.contains('wf-root')).toBe(el !== wrapper);
        expect(el.getAttribute('data-wf-theme')).toBe('dark');
        expect(el.getAttribute('data-wf-density')).toBe('compact');
        expect(el.style.getPropertyValue('--wf-color-primary')).toBe('#f60');
        expect(el.hasAttribute('dir')).toBe(false);
        expect(el.getAttribute('style')).not.toMatch(/color:|background|margin|padding/);
      }
      expect(ui.density()).toBe('compact');
      expect(ui.direction()).toBe('ltr');
      expect(ui.reducedMotion()).toBe(false);
      const matchMedia = vi.fn((query) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
      }));
      vi.stubGlobal('matchMedia', matchMedia);
      /** @type {any} */ (document.defaultView).matchMedia = matchMedia;
      expect(ui.reducedMotion()).toBe(true);
      delete (/** @type {any} */ (document.defaultView).matchMedia);
      vi.unstubAllGlobals();

      ui.setTheme({
        colorPrimary: null,
        '--wf-radius': 0,
        radiusLg: '20px',
        scheme: 'auto',
        'bad key': 'x',
      });
      ui.setDensity('comfortable');
      client.setLocale('ar');
      await flush();
      for (const el of roots) {
        expect(el.style.getPropertyValue('--wf-color-primary')).toBe('');
        expect(el.style.getPropertyValue('--wf-radius')).toBe('0');
        expect(el.style.getPropertyValue('--wf-radius-lg')).toBe('20px');
        expect(el.getAttribute('data-wf-theme')).toBe('auto');
        expect(el.hasAttribute('data-wf-density')).toBe(false);
        expect(el.getAttribute('dir')).toBe('rtl');
      }
      expect(ui.direction()).toBe('rtl');

      ui.setDirection('ltr');
      ui.setTheme('light');
      expect(wrapper.getAttribute('dir')).toBe('ltr');
      expect(wrapper.getAttribute('data-wf-theme')).toBe('light');
      ui.setDirection('auto');
      expect(wrapper.getAttribute('dir')).toBe('rtl');
      client.setLocale('en-IN');
      expect(wrapper.hasAttribute('dir')).toBe(false);
      ui.setTheme(null);
      expect(wrapper.getAttribute('data-wf-theme')).toBe('host');
      expect(wrapper.style.getPropertyValue('--wf-radius')).toBe('');

      expect(() => ui.setDirection(/** @type {any} */ ('up'))).toThrow(ConfigError);
      expect(() => ui.setDensity(/** @type {any} */ ('tiny'))).toThrow(ConfigError);
      expect(() => ui.setTheme('not a name')).toThrow(ConfigError);
      expect(() => ui.setTheme(/** @type {any} */ (5))).toThrow(ConfigError);
    });

    it('gives a host root back exactly as it was on destroy', () => {
      const wrapper = box();
      wrapper.className = 'host';
      wrapper.setAttribute('dir', 'ltr');
      const { ui } = setup(
        { prefs: { locale: 'he' } },
        { root: wrapper, theme: { scheme: 'dark', space: '9px' } }
      );
      expect(wrapper.getAttribute('dir')).toBe('rtl');
      expect(wrapper.className).toBe('host wf-scope');
      // the wrapper also becomes a root while SDK markup is mounted straight into it
      const unmount = ui.mount(wrapper, h('p', null, 'mounted'));
      expect(wrapper.className).toBe('host wf-root');
      unmount();
      expect(wrapper.className).toBe('host wf-scope');
      ui.destroy();
      expect(wrapper.className).toBe('host');
      expect(wrapper.getAttribute('dir')).toBe('ltr');
      expect(wrapper.hasAttribute('data-wf-theme')).toBe(false);
      expect(wrapper.hasAttribute('style')).toBe(false);

      // an element without any attribute gets none back, and a class of the host's own stays
      const bare = box();
      const kept = box();
      kept.className = 'wf-root';
      kept.setAttribute('style', 'color: red');
      const second = setup({}, { root: bare, theme: { space: '9px' } });
      const release = second.ui.adoptRoot(kept);
      expect(kept.style.getPropertyValue('--wf-space')).toBe('9px');
      release();
      release();
      second.ui.destroy();
      expect(bare.getAttributeNames()).toEqual([]);
      expect(kept.className).toBe('wf-root');
      expect(kept.getAttribute('style')).toBe('color: red;');
    });

    it('reports the direction the page gives when it sets none itself', () => {
      const region = box();
      region.setAttribute('dir', 'RTL');
      const inside = region.appendChild(document.createElement('div'));
      const { ui, client } = setup();
      expect(ui.direction()).toBe('ltr');
      expect(ui.direction(inside)).toBe('rtl');
      document.documentElement.setAttribute('dir', 'rtl');
      expect(ui.direction()).toBe('rtl');
      ui.setDirection('ltr');
      expect(ui.direction(inside)).toBe('ltr');
      ui.setDirection('auto');
      document.documentElement.removeAttribute('dir');
      client.setLocale('he');
      expect(ui.direction()).toBe('rtl');
      client.setLocale('en');
      const wrapped = setup({}, { root: region });
      expect(wrapped.ui.direction()).toBe('rtl');
      expect(wrapped.ui.direction(document.body)).toBe('ltr');
    });
  });

  describe('style injection', () => {
    const CSS = '.wf-root{color:red}';
    const sheets = () => Array.from(document.querySelectorAll('[data-wf-styles]'));

    it('injects one nonce-carrying <style> per document and removes it with the last ui', () => {
      const hostSheet = document.head.appendChild(document.createElement('style'));
      const a = setup({}, { injectStyles: true, cssText: CSS, nonce: 'n0nce' });
      const b = setup({}, { injectStyles: true, cssText: CSS, nonce: 'n0nce' });
      expect(sheets()).toHaveLength(1);
      const style = /** @type {HTMLStyleElement} */ (sheets()[0]);
      expect(style.localName).toBe('style');
      expect(style.parentNode).toBe(document.head);
      // before the host's own sheet, which therefore wins every tie
      expect(document.head.firstChild).toBe(style);
      expect(style.nextSibling).toBe(hostSheet);
      expect(style.textContent).toBe(CSS);
      expect(style.nonce).toBe('n0nce');
      expect(style.getAttribute('nonce')).toBe('n0nce');
      a.ui.destroy();
      a.ui.destroy();
      expect(sheets()).toHaveLength(1);
      b.ui.destroy();
      expect(sheets()).toHaveLength(0);
      expect(Array.from(document.head.children)).toEqual([hostSheet]);

      // a ui whose creation fails half-way leaves no stylesheet behind either
      const client = createUiTestClient();
      cleanups.push(() => client.destroy());
      expect(() =>
        createUI(client, { cssText: CSS, icons: { x: 'M0 0' }, root: '#missing' })
      ).toThrow(ValidationError);
      expect(sheets()).toHaveLength(0);
    });

    it('injects nothing without css, with injectStyles false, or next to a host stylesheet', () => {
      setup({}, { injectStyles: true });
      setup({}, { injectStyles: false, cssText: CSS });
      expect(sheets()).toHaveLength(0);
      const own = document.head.appendChild(document.createElement('style'));
      own.setAttribute('data-wf-styles', '');
      const c = setup({}, { injectStyles: true, cssText: CSS });
      expect(sheets()).toEqual([own]);
      c.ui.destroy();
      expect(own.isConnected).toBe(true);
    });

    it('links a stylesheet by href and refuses unsafe ones', () => {
      const a = setup({}, { injectStyles: true, stylesHref: '/assets/wayfarer.css', nonce: 'abc' });
      const link = /** @type {HTMLLinkElement} */ (sheets()[0]);
      expect(link.localName).toBe('link');
      expect(link.getAttribute('rel')).toBe('stylesheet');
      expect(link.getAttribute('href')).toBe('/assets/wayfarer.css');
      expect(link.getAttribute('nonce')).toBe('abc');
      a.ui.destroy();
      expect(sheets()).toHaveLength(0);
      setup({}, { injectStyles: true, stylesHref: 'javascript:alert(1)' });
      expect(sheets()).toHaveLength(0);
    });
  });

  describe('templates, icons, components', () => {
    it('renders a registered partial, else the fallback', () => {
      const { ui, client } = setup(
        {},
        { templates: { badge: (ctx, el) => el('b', null, ctx.text) } }
      );
      const warn = vi.spyOn(client.logger, 'warn');
      const fallback = vi.fn((ctx, el) => el('span', null, ctx.text));
      const container = box();
      render(container, ui.template('badge', { text: 'New' }, fallback));
      expect(container.innerHTML).toBe('<b>New</b>');
      render(container, ui.template('priceTag', { text: '42' }, fallback));
      expect(container.innerHTML).toBe('<span>42</span>');
      expect(fallback).toHaveBeenCalledWith({ text: '42' }, h, ui);
      expect(ui.template('nothing', {})).toBeNull();

      ui.registerTemplate('priceTag', (ctx, el, u) =>
        el('em', { class: u.cls('price') }, ctx.text)
      );
      render(container, ui.template('priceTag', { text: '42' }, fallback));
      expect(container.innerHTML).toBe('<em class="wf-price">42</em>');
      ui.registerTemplate('priceTag', () => {
        throw new TypeError('host bug');
      });
      render(container, ui.template('priceTag', { text: '42' }, fallback));
      expect(container.innerHTML).toBe('<span>42</span>');
      expect(warn).toHaveBeenCalled();
      ui.registerTemplate('priceTag', () => undefined);
      expect(ui.template('priceTag', { text: 'x' }, () => 'default')).toBe('default');
      ui.registerTemplate('priceTag', null);
      expect(ui.template('priceTag', { text: 'x' })).toBeNull();
      expect(() => ui.registerTemplate('', () => null)).toThrow(ConfigError);
      expect(() => ui.registerTemplate('x', /** @type {any} */ ('no'))).toThrow(ConfigError);
    });

    it('registers components that receive the ui first', () => {
      const badge = vi.fn((ui, text, variant) =>
        h('span', { class: ui.cls('badge', [variant]) }, text)
      );
      const { ui } = setup({}, { components: { badge, buildCounter } });
      expect(ui.hasComponent('badge')).toBe(true);
      expect(ui.badge('Cheapest', 'success').props.class).toBe('wf-badge wf-badge--success');
      expect(badge).toHaveBeenCalledWith(ui, 'Cheapest', 'success');
      const handle = ui.buildCounter(null, { value: 2 });
      expect(handle.getValue()).toBe(2);

      ui.registerComponent('badge', (u, text) => `v2:${text}`);
      expect(ui.badge('x')).toBe('v2:x');
      for (const name of ['destroy', 't', 'cls', 'client', 'fmt', 'mount']) {
        expect(() => ui.registerComponent(name, () => null)).toThrow(ConfigError);
      }
      expect(() => ui.registerComponent('a-b', () => null)).toThrow(ConfigError);
      expect(() => ui.registerComponent('__proto__', () => null)).toThrow(ConfigError);
      expect(() => ui.registerComponent('ok', /** @type {any} */ (null))).toThrow(ConfigError);
      expect(ui.hasComponent('nope')).toBe(false);
    });

    it('renders accessible inline svg icons that can be replaced', () => {
      const { ui } = setup({}, { icons: { brand: 'M1 1h2' } });
      const container = box();
      render(container, [
        ui.icon('close'),
        ui.icon('arrow-right', { label: 'Next', size: 16, class: 'x' }),
      ]);
      const [close, arrow] = Array.from(container.querySelectorAll('svg'));
      expect(close.namespaceURI).toBe(SVG_NS);
      expect(close.getAttribute('class')).toBe('wf-icon wf-icon--close');
      expect(close.getAttribute('aria-hidden')).toBe('true');
      expect(close.getAttribute('focusable')).toBe('false');
      expect(close.querySelector('path')?.getAttribute('d')).toBe('M6 6l12 12M18 6L6 18');
      expect(arrow.getAttribute('role')).toBe('img');
      expect(arrow.getAttribute('aria-label')).toBe('Next');
      expect(arrow.hasAttribute('aria-hidden')).toBe(false);
      expect(arrow.getAttribute('class')).toBe(
        'wf-icon wf-icon--arrow-right wf-icon--directional x'
      );
      expect(arrow.getAttribute('width')).toBe('16');

      ui.setIcons({
        close: ['M0 0h1', 'M2 2h1'],
        logo: (props, el) => el('img', { alt: props.label || '', src: '/logo.svg' }),
        ready: h('i', { class: 'ready' }),
        broken: () => {
          throw new TypeError('x');
        },
      });
      render(container, [
        ui.icon('close'),
        ui.icon('logo', { label: 'Acme' }),
        ui.icon('ready'),
        ui.icon('brand'),
        ui.icon('broken'),
        ui.icon('nope" onload="x'),
      ]);
      expect(container.querySelectorAll('svg')[0].querySelectorAll('path')).toHaveLength(2);
      expect(container.querySelector('img')?.getAttribute('alt')).toBe('Acme');
      expect(container.querySelector('i.ready')).not.toBeNull();
      expect(container.querySelectorAll('svg')[1].querySelector('path')?.getAttribute('d')).toBe(
        'M1 1h2'
      );
      const unknown = container.querySelectorAll('svg')[3];
      expect(unknown.getAttribute('class')).toBe('wf-icon wf-icon--custom');
      expect(unknown.childNodes).toHaveLength(0);
      expect(() => ui.setIcons(/** @type {any} */ (null))).toThrow(ConfigError);
    });

    it('reports what the client offers and renders the unavailable notice', () => {
      const { ui } = setup({
        modules: { search: { create: vi.fn(), history: { list: vi.fn() } } },
      });
      expect(ui.available('search')).toBe(true);
      expect(ui.available('search.create')).toBe(true);
      expect(ui.available('search.history.list')).toBe(true);
      expect(ui.available('search.calendar')).toBe(false);
      expect(ui.available('wallet')).toBe(false);
      expect(ui.available('wallet.loyalty.earnPreview')).toBe(false);
      expect(ui.available('payments')).toBe(false);
      expect(ui.available('payments.methods')).toBe(false);
      expect(ui.available('constructor')).toBe(false);
      expect(ui.available('')).toBe(false);
      // what every object inherits is not something the client offers
      expect(ui.available('toString')).toBe(false);
      expect(ui.available('search.hasOwnProperty')).toBe(false);
      expect(ui.available(/** @type {any} */ (null))).toBe(false);
      const container = box();
      render(container, ui.unavailable('wallet'));
      expect(container.innerHTML).toBe(
        '<div class="wf-unavailable" role="note">This feature is not available right now.</div>'
      );
      ui.registerTemplate('unavailable', (ctx, el) => el('p', null, `No ${ctx.feature}`));
      render(container, ui.unavailable('wallet'));
      expect(container.innerHTML).toBe('<p>No wallet</p>');

      const paying = setup({ payments: true });
      expect(paying.ui.available('payments')).toBe(true);
      expect(paying.ui.available('payments.methods')).toBe(true);
    });
  });

  describe('mount, portal, teardown', () => {
    it('mounts into a container, re-renders and unmounts', () => {
      const { ui, container } = setup();
      container.id = 'slot';
      const unmount = ui.mount('#slot', h('p', null, 'one'));
      expect(container.innerHTML).toBe('<p>one</p>');
      expect(container.classList.contains('wf-root')).toBe(true);
      ui.mount(container, h('p', null, 'two'));
      expect(container.innerHTML).toBe('<p>two</p>');
      unmount();
      unmount();
      expect(container.innerHTML).toBe('');
      expect(container.classList.contains('wf-root')).toBe(false);
      expect(() => ui.mount('#nope', 'x')).toThrow(ValidationError);
      expect(() => ui.mount(/** @type {any} */ (null), 'x')).toThrow(ValidationError);

      const handle = buildCounter(ui, null);
      expect(() => ui.mount(container, handle)).not.toThrow();
      const real = buildCounter(ui, box());
      ui.mount(container, real);
      expect(container.firstElementChild).toBe(real.el);
    });

    it('unmountAll destroys live handles and mounted content but keeps the ui usable', () => {
      const { ui, container } = setup();
      const other = box();
      const a = buildCounter(ui, container);
      const b = buildCounter(ui, null);
      ui.mount(other, h('p', null, 'x'));
      const disposer = vi.fn();
      const release = ui.adopt(disposer);
      const released = vi.fn();
      ui.adopt({ destroy: released })();
      ui.unmountAll();
      expect(a.destroyed).toBe(true);
      expect(b.destroyed).toBe(true);
      expect(disposer).toHaveBeenCalledTimes(1);
      expect(released).not.toHaveBeenCalled();
      expect(container.innerHTML).toBe('');
      expect(other.innerHTML).toBe('');
      expect(ui.destroyed).toBe(false);
      release();
      const again = buildCounter(ui, container);
      expect(again.el?.isConnected).toBe(true);
      expect(() => ui.adopt(/** @type {any} */ (5))).toThrow(ConfigError);
    });

    it('portals nodes into its own themed container and removes it on destroy', () => {
      const { ui } = setup({}, { theme: 'dark' });
      const node = document.createElement('div');
      const host = ui.portal(node);
      expect(host.parentNode).toBe(document.body);
      expect(host.className).toBe('wf-portal wf-root');
      expect(host.getAttribute('data-wf-theme')).toBe('dark');
      expect(ui.portal(document.createElement('p'))).toBe(host);
      expect(ui.portal()).toBe(host);
      expect(host.children).toHaveLength(2);
      const overlay = buildCounter(ui, ui.portal());
      expect(overlay.el?.parentNode).toBe(host);
      expect(() => ui.portal(/** @type {any} */ ('x'))).toThrow(ValidationError);
      ui.destroy();
      expect(host.isConnected).toBe(false);
      expect(() => ui.portal(node)).toThrow(ConfigError);
    });

    it('uses a host portal element without ever removing it', () => {
      const layer = box();
      layer.appendChild(document.createElement('nav'));
      const { ui } = setup({}, { portal: layer });
      const node = document.createElement('dialog');
      expect(ui.portal(node)).toBe(layer);
      expect(layer.classList.contains('wf-root')).toBe(true);
      ui.destroy();
      expect(layer.isConnected).toBe(true);
      expect(layer.innerHTML).toBe('<nav></nav>');
      expect(layer.classList.contains('wf-root')).toBe(false);
    });

    it('destroy is idempotent, releases every subscription and follows the client', async () => {
      const client = createUiTestClient({ state: { demo: { n: 0 } } });
      const baseline = client.events.listenerCount();
      const onChange = vi.spyOn(client.i18n, 'onChange');
      const ui = createUI(client, { injectStyles: false });
      const offI18n = vi.fn(onChange.mock.results[0].value);
      expect(client.events.listenerCount()).toBe(baseline + 1);
      const handle = buildCounter(ui, box());
      const refreshed = vi.fn();
      ui.onRefresh(refreshed);
      announce('hello');
      expect(document.querySelectorAll('[data-wf-live]')).toHaveLength(1);

      ui.destroy();
      ui.destroy();
      expect(ui.destroyed).toBe(true);
      expect(handle.destroyed).toBe(true);
      expect(client.events.listenerCount()).toBe(baseline);
      expect(document.querySelectorAll('[data-wf-live]')).toHaveLength(0);
      client.setLocale('fr');
      client.setCurrency('EUR');
      await flush();
      expect(refreshed).not.toHaveBeenCalled();
      expect(offI18n).not.toHaveBeenCalled();
      expect(() => buildCounter(ui, null)).toThrow(ConfigError);
      expect(() => ui.mount(box(), 'x')).toThrow(ConfigError);
      expect(ui.onRefresh(() => {})).toBeTypeOf('function');
      ui.setTheme('dark');
      ui.setDensity('compact');
      ui.addMessages({ a: 'b' });
      expect(ui.messages()).toEqual({});

      const second = createUI(client, { injectStyles: false });
      const live = buildCounter(second, box());
      client.destroy();
      expect(second.destroyed).toBe(true);
      expect(live.destroyed).toBe(true);
    });

    it('survives a handle that destroys the ui from its own teardown', () => {
      const { ui, client, container } = setup({}, { injectStyles: true, cssText: '.wf-root{}' });
      const handle = buildCounter(ui, container);
      const onDestroy = vi.fn(() => ui.destroy());
      handle.on('destroy', onDestroy);
      const again = vi.fn(() => ui.destroy());
      ui.adopt(again);
      expect(() => ui.destroy()).not.toThrow();
      expect(onDestroy).toHaveBeenCalledTimes(1);
      expect(again).toHaveBeenCalledTimes(1);
      expect(ui.destroyed).toBe(true);
      expect(document.querySelectorAll('[data-wf-styles]')).toHaveLength(0);
      expect(client.events.listenerCount('client:destroyed')).toBe(0);
      // the slot of the destroyed ui is free again: ids start over
      expect(setup().ui.id()).toBe('wf-1');
    });

    it('routes rendering through a custom renderer', () => {
      const calls = [];
      const renderer = {
        render(container, vnode) {
          calls.push(vnode === null ? 'clear' : 'draw');
          render(container, vnode);
        },
      };
      const { ui, container } = setup({}, { renderer });
      const handle = buildCounter(ui, container);
      expect(calls).toEqual(['draw']);
      handle.destroy();
      expect(calls).toEqual(['draw', 'clear']);
      const fn = vi.fn();
      const viaFn = setup({}, { renderer: fn });
      viaFn.ui.mount(box(), 'x');
      expect(fn).toHaveBeenCalledTimes(1);
    });
  });
});

// ── createBuilder ───────────────────────────────────────────────────────────────────────────────

describe('createBuilder', () => {
  it('validates its arguments and cleans up when setup throws', () => {
    const { ui, client, container } = setup();
    const view = () => null;
    expect(() => createBuilder(/** @type {any} */ ({}), 'x', null, {}, () => ({ view }))).toThrow(
      ConfigError
    );
    expect(() => createBuilder(ui, 'Bad Name', null, {}, () => ({ view }))).toThrow(ConfigError);
    expect(() => createBuilder(ui, 'x', null, {}, /** @type {any} */ (null))).toThrow(ConfigError);
    expect(() =>
      createBuilder(ui, 'x', null, /** @type {any} */ ('opts'), () => ({ view }))
    ).toThrow(ConfigError);
    expect(() => createBuilder(ui, 'x', '#missing', {}, () => ({ view }))).toThrow(ValidationError);
    expect(() => createBuilder(ui, 'x', /** @type {any} */ (42), {}, () => ({ view }))).toThrow(
      ValidationError
    );
    expect(() => createBuilder(ui, 'x', container, {}, () => /** @type {any} */ ({}))).toThrow(
      ConfigError
    );

    vi.useFakeTimers();
    const before = client.events.listenerCount();
    const onDestroy = vi.fn();
    expect(() =>
      createBuilder(ui, 'x', container, {}, (ctx) => {
        ctx.timers.setInterval(() => {}, 1000);
        ctx.listen('search:start', () => {});
        ctx.onDestroy(onDestroy);
        throw new ValidationError('offerId is required', { issues: [] });
      })
    ).toThrow('offerId is required');
    expect(onDestroy).toHaveBeenCalledTimes(1);
    expect(container.childNodes).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(client.events.listenerCount()).toBe(before);
  });

  it('implements the documented handle contract', async () => {
    const { ui, container } = setup();
    const handle = buildCounter(ui, container, { value: 3, className: 'mine' });
    const el = /** @type {HTMLElement} */ (handle.el);

    // el
    expect(el.parentNode).toBe(container);
    expect(el.className).toBe('wf-root wf-counter mine');
    expect(el.getAttribute('data-wf-builder')).toBe('counter');
    expect(el.getAttribute('aria-busy')).toBe('false');
    expect(handle.name).toBe('counter');
    const input = /** @type {HTMLInputElement} */ (within(el).getByLabelText('Count'));
    expect(input.value).toBe('3');
    expectNoA11yBasics(el);

    // getValue / setValue / validate
    expect(handle.getValue()).toBe(3);
    handle.setValue(-2);
    expect(handle.getValue()).toBe(-2);
    expect(input.value).toBe('3');
    handle.flush();
    expect(input.value).toBe('-2');
    expect(handle.validate()).toEqual({
      valid: false,
      issues: [{ path: 'count', code: 'min', message: 'negative' }],
    });

    // update
    handle.update({ value: 10, step: 5, className: 'yours' });
    expect(handle.getOptions()).toEqual({ value: 10, step: 5, className: 'yours' });
    expect(Object.isFrozen(handle.getOptions())).toBe(true);
    await flush();
    expect(input.value).toBe('10');
    expect(el.className).toBe('wf-root wf-counter yours');
    expect(within(el).getByRole('button', { name: 'Add 5' })).toBeTruthy();

    // on / off, actions as methods, methods
    const onChange = vi.fn();
    const off = handle.on('change', onChange);
    click(within(el).getByRole('button', { name: 'Add 5' }));
    handle.add();
    handle.actions.add();
    expect(onChange.mock.calls).toEqual([[{ value: 15 }], [{ value: 20 }], [{ value: 25 }]]);
    off();
    handle.on('change', onChange);
    handle.off('change', onChange);
    handle.on('change', onChange);
    handle.off('change');
    handle.add();
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(handle.double()).toBe(60);
    expect(handle.destroy).toBeTypeOf('function');
    expect(Object.isFrozen(handle.actions)).toBe(true);

    // setBusy
    handle.setBusy(true);
    expect(el.getAttribute('aria-busy')).toBe('true');
    expect(handle.getState().busy).toBe(true);
    await flush();
    expect(el.querySelector('.wf-counter__row--busy')).not.toBeNull();
    handle.setBusy(false);
    expect(el.getAttribute('aria-busy')).toBe('false');

    // setError: live region, user-safe copy
    const region = /** @type {HTMLElement} */ (el.querySelector('.wf-counter__error'));
    expect(region.getAttribute('role')).toBe('alert');
    expect(region.getAttribute('aria-live')).toBe('assertive');
    expect(region.className).toBe('wf-builder-error wf-counter__error');
    expect(region.textContent).toBe('');
    expect(el.firstElementChild).toBe(region);
    handle.setError(new NetworkError('ECONNRESET 10.0.0.7 internal-host'));
    await flush();
    expect(el.querySelector('.wf-counter__error')).toBe(region);
    expect(region.textContent).toContain('Connection problem');
    expect(region.textContent).not.toContain('ECONNRESET');
    expect(handle.getState().error).toMatchObject({
      title: 'Connection problem',
      code: 'NETWORK_ERROR',
      retryable: true,
      source: null,
    });
    handle.setError('Pick a date first');
    await flush();
    expect(region.textContent).toBe('Pick a date first');
    expect(handle.getState().error).toMatchObject({
      title: '',
      message: 'Pick a date first',
      error: null,
    });
    handle.setError(null);
    await flush();
    expect(region.textContent).toBe('');
    expect(handle.getState().error).toBeNull();

    // focus
    handle.focus();
    expect(document.activeElement).toBe(input);

    // destroy
    const onDestroy = vi.fn();
    handle.on('destroy', onDestroy);
    handle.destroy();
    handle.destroy();
    expect(onDestroy).toHaveBeenCalledTimes(1);
    expect(el.isConnected).toBe(false);
    expect(el.childNodes).toHaveLength(0);
    expect(container.childNodes).toHaveLength(0);
    expect(handle.destroyed).toBe(true);
    expect(handle.getValue()).toBe(30);
    handle.setValue(1);
    handle.setBusy(true);
    handle.setError('late');
    handle.update({ value: 99 });
    handle.add();
    handle.focus();
    expect(handle.getState()).toMatchObject({ count: 30, busy: false, error: null });
    expect(handle.validate()).toEqual({ valid: true, issues: [] });
    expect(handle.on('change', onChange)()).toBeUndefined();
  });

  it('gives sensible defaults to a builder that only has a view', () => {
    const { ui, container } = setup();
    const handle = createBuilder(ui, 'plain', container, null, () => ({
      view: () => h('p', null, 'Nothing to focus'),
    }));
    expect(handle.getValue()).toBeUndefined();
    expect(handle.validate()).toEqual({ valid: true, issues: [] });
    expect(handle.actions).toEqual({});
    handle.setValue('x');
    handle.focus();
    expect(document.activeElement).toBe(handle.el);
    expect(handle.el?.getAttribute('tabindex')).toBe('-1');
    const custom = vi.fn();
    const other = createBuilder(ui, 'plain', container, {}, () => ({
      view: () => null,
      focus: custom,
    }));
    other.focus();
    expect(custom).toHaveBeenCalledTimes(1);
    // … and without a DOM there is nothing to focus: the hook is not asked to find an element
    const headless = createBuilder(ui, 'plain', null, {}, () => ({ focus: custom }));
    headless.focus();
    expect(custom).toHaveBeenCalledTimes(1);
  });

  it('works headless: no DOM, same state, actions and events', async () => {
    const { ui, client } = setup({ state: { demo: { n: 1 } } });
    const created = vi.spyOn(document, 'createElement');
    const view = vi.fn(() => h('p'));
    const seen = [];
    const handle = createBuilder(ui, 'headless', null, { step: 2 }, (ctx) => {
      expect(ctx.headless).toBe(true);
      expect(ctx.el).toBeNull();
      expect(ctx.childContainer()).toBeNull();
      ctx.set({ n: 0 });
      ctx.watch(
        (s) => s.demo.n,
        (n) => ctx.set({ n })
      );
      return {
        view,
        actions: {
          bump: () => client.store.set('demo', (s) => ({ n: s.n + ctx.options.step })),
          async fail() {
            throw new NetworkError('down');
          },
        },
        getValue: () => ctx.get().n,
      };
    });
    expect(handle.el).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(handle.getState()).toEqual({ busy: false, error: null, n: 1 });

    const unsubscribe = handle.subscribe((state, prev) => seen.push([state.n, prev.n, state.busy]));
    handle.on('error', (payload) => seen.push(payload.source));
    handle.bump();
    await flush();
    expect(handle.getValue()).toBe(3);
    await handle.actions.fail();
    handle.setBusy(true);
    handle.focus();
    handle.flush();
    expect(seen).toEqual([[3, 1, false], [3, 3, false], 'fail', [3, 3, true]]);
    expect(handle.getState().error?.code).toBe('NETWORK_ERROR');
    unsubscribe();
    handle.setBusy(false);
    expect(seen).toHaveLength(4);
    expect(view).not.toHaveBeenCalled();
    expect(created).not.toHaveBeenCalled();
    expect(document.querySelector('[data-wf-builder]')).toBeNull();
    handle.destroy();
    client.store.set('demo', { n: 50 });
    await flush();
    expect(handle.getState().n).toBe(3);
  });

  it('exposes a useSyncExternalStore-compatible snapshot and subscription', async () => {
    const { ui } = setup();
    const handle = buildCounter(ui, null, { value: 1 });
    const { subscribe, getState } = handle;
    const first = getState();
    expect(getState()).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    const onStoreChange = vi.fn();
    const unsubscribe = subscribe(onStoreChange);
    handle.setValue(1);
    expect(getState()).toBe(first);
    expect(onStoreChange).not.toHaveBeenCalled();
    handle.setValue(2);
    expect(onStoreChange).toHaveBeenCalledTimes(1);
    expect(onStoreChange).toHaveBeenCalledWith(getState(), first);
    expect(getState()).not.toBe(first);
    expect(first.count).toBe(1);
    const throwing = subscribe(() => {
      throw new TypeError('wrapper bug');
    });
    handle.setValue(3);
    expect(onStoreChange).toHaveBeenCalledTimes(2);
    throwing();
    unsubscribe();
    unsubscribe();
    handle.setValue(4);
    expect(onStoreChange).toHaveBeenCalledTimes(2);
    handle.destroy();
    expect(subscribe(onStoreChange)()).toBeUndefined();
  });

  it('batches renders, renders nothing after destroy and keeps ids stable', async () => {
    const { ui, container } = setup();
    const view = vi.fn((state, actions, { id, cls }) =>
      h(
        'div',
        { class: cls() },
        h('label', { for: id('n') }, 'N'),
        h('input', { id: id('n'), value: state.n })
      )
    );
    /** @type {any} */
    let context;
    const handle = createBuilder(ui, 'batch', container, {}, (ctx) => {
      context = ctx;
      ctx.set({ n: 0 });
      return { view };
    });
    expect(view).toHaveBeenCalledTimes(1);
    const id = /** @type {HTMLInputElement} */ (container.querySelector('input')).id;
    expect(id).toMatch(/^wf-batch-\d+-n$/);
    expect(context.id('n')).toBe(id);
    expect(context.cls('x', ['on'])).toBe('wf-batch__x wf-batch__x--on');
    for (let i = 1; i <= 10; i++) context.set({ n: i });
    context.set({ n: 10 });
    context.set(() => null);
    context.set({ busy: true, error: 'x' });
    expect(handle.getState()).toMatchObject({ n: 10, busy: false, error: null });
    expect(view).toHaveBeenCalledTimes(1);
    await flush();
    expect(view).toHaveBeenCalledTimes(2);
    expect(/** @type {HTMLInputElement} */ (container.querySelector('input')).id).toBe(id);
    expect(/** @type {HTMLInputElement} */ (container.querySelector('input')).value).toBe('10');
    context.render();
    handle.flush();
    handle.flush();
    expect(view).toHaveBeenCalledTimes(3);
    await flush();
    expect(view).toHaveBeenCalledTimes(3);

    context.set({ n: 11 });
    handle.destroy();
    context.set({ n: 12 });
    context.render();
    context.flush();
    await flush();
    expect(view).toHaveBeenCalledTimes(3);
    expect(context.destroyed).toBe(true);
    expect(context.signal.aborted).toBe(true);
  });

  describe('errors', () => {
    it('captures a rejected async action as state and event, never as a rejection', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      cleanups.push(() => process.off('unhandledRejection', unhandled));
      const { ui, container } = setup();
      const save = vi.fn().mockRejectedValueOnce(new NetworkError('socket hang up'));
      const handle = buildCounter(ui, container, { save, value: 4 });
      const onError = vi.fn();
      const onSubmit = vi.fn();
      handle.on('error', onError);
      handle.on('submit', onSubmit);

      const pending = handle.save();
      expect(handle.getState().busy).toBe(true);
      expect(handle.el?.getAttribute('aria-busy')).toBe('true');
      await expect(pending).resolves.toBeUndefined();
      expect(handle.getState().busy).toBe(false);
      expect(handle.getState().error).toMatchObject({
        title: 'Connection problem',
        code: 'NETWORK_ERROR',
        source: 'save',
      });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][0]).toMatchObject({
        source: 'save',
        title: 'Connection problem',
      });
      expect(onError.mock.calls[0][0].error).toBeInstanceOf(NetworkError);
      expect(onSubmit).not.toHaveBeenCalled();
      await flush();
      expect(within(container).getByRole('alert').textContent).toContain(
        "We couldn't reach the server"
      );
      expect(container.textContent).not.toContain('socket hang up');

      // running the same action again clears its error and succeeds
      save.mockResolvedValueOnce('ok');
      const retry = handle.save();
      expect(handle.getState().error).toBeNull();
      await expect(retry).resolves.toBe('ok');
      expect(onSubmit).toHaveBeenCalledWith({ saved: 'ok' });
      await flush(2);
      expect(within(container).getByRole('alert').textContent).toBe('');
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('captures synchronous throws, keeps field issues and ignores aborts', async () => {
      const { ui, container } = setup();
      const handle = buildCounter(ui, container, {
        save: () => Promise.reject(new AbortError('cancelled')),
      });
      const onError = vi.fn();
      handle.on('error', onError);
      expect(() => click(within(container).getByRole('button', { name: 'Break' }))).not.toThrow();
      expect(handle.getState().error).toMatchObject({
        code: 'VALIDATION_FAILED',
        source: 'boom',
        issues: [{ path: 'count', code: 'x' }],
      });
      expect(handle.getState().error?.message).not.toContain('internal detail');
      handle.add();
      expect(handle.getState().error?.source).toBe('boom');
      handle.setError(null);
      await expect(handle.save()).resolves.toBeUndefined();
      expect(handle.getState().error).toBeNull();
      expect(handle.getState().busy).toBe(false);
      expect(onError).toHaveBeenCalledTimes(1);

      const listenerBug = vi.fn(() => {
        throw new TypeError('host listener bug');
      });
      handle.on('change', listenerBug);
      expect(() => handle.add()).not.toThrow();
      expect(listenerBug).toHaveBeenCalledTimes(1);
      expect(handle.getState().error).toBeNull();
    });

    it('guards actions wherever the builder refers to them, and async callbacks too', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      cleanups.push(() => process.off('unhandledRejection', unhandled));
      vi.useFakeTimers();
      const { ui, client, container } = setup({ state: { demo: { n: 0 } } });
      const warn = vi.spyOn(client.logger, 'warn');
      const sources = [];
      const handle = createBuilder(ui, 'raw', container, {}, (ctx) => {
        const actions = {
          async load() {
            throw new NetworkError('offline');
          },
          viaThis() {
            return this.load();
          },
        };
        ctx.watch(
          (s) => s.demo.n,
          async (n) => {
            if (n === 1) throw new TypeError('async watch');
          }
        );
        ctx.listen('search:start', () => Promise.reject(new TypeError('async listen')));
        ctx.timers.setTimeout(() => actions.load(), 5);
        ctx.timers.setTimeout(async () => {
          throw new TypeError('async timer');
        }, 6);
        return {
          actions,
          // the closure object, not the second argument: still the guarded function
          view: () => h('button', { type: 'button', onClick: () => actions.load() }, 'Load'),
        };
      });
      handle.on('error', (e) => sources.push(e.source));
      handle.on('error', () => Promise.reject(new TypeError('async host listener')));
      click(within(container).getByRole('button', { name: 'Load' }));
      await handle.viaThis();
      client.store.set('demo', { n: 1 });
      await Promise.resolve();
      client.events.emit('search:start', {});
      vi.advanceTimersByTime(10);
      await flush();
      expect(sources.sort()).toEqual(['listen', 'load', 'load', 'load', 'timer', 'watch']);
      expect(warn).toHaveBeenCalled();
      vi.useRealTimers();
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('falls back to the default view when options.render throws and survives a bad tree', async () => {
      const { ui, client, container } = setup();
      vi.spyOn(client.logger, 'error');
      const handle = createBuilder(
        ui,
        'robust',
        container,
        {
          render: () => {
            throw new TypeError('host render bug');
          },
        },
        (ctx) => {
          ctx.set({ bad: false });
          return {
            view: (state) =>
              state.bad ? h('div', null, h('script', null, 'x')) : h('p', null, 'default'),
          };
        }
      );
      expect(container.querySelector('p')?.textContent).toBe('default');
      expect(handle.getState().error).toBeNull();

      // a tree the renderer refuses becomes the error state instead of an exception
      createBuilder(ui, 'robust', container, {}, () => ({
        view: () => h('div', null, h('script', null, 'x')),
      }));
      const second = /** @type {HTMLElement} */ (container.lastElementChild);
      expect(second.querySelector('script')).toBeNull();
      expect(second.textContent).toContain('Check your details');
      expect(second.children).toHaveLength(1);
      expect(client.logger.error).toHaveBeenCalled();
      await flush(2);
      expect(second.querySelector('[role=alert]')).not.toBeNull();
    });

    it('shows a failing view as an error without looping and recovers', async () => {
      const { ui, client, container } = setup();
      const error = vi.spyOn(client.logger, 'error');
      const view = vi.fn((state) => {
        if (state.broken) throw new TypeError('cannot read x of undefined');
        return h('p', null, 'fine');
      });
      /** @type {any} */
      let context;
      const handle = createBuilder(ui, 'fragile', container, {}, (ctx) => {
        context = ctx;
        ctx.set({ broken: true });
        return { view };
      });
      const onError = vi.fn();
      handle.on('error', onError);
      expect(handle.getState().error).toMatchObject({ source: 'view', code: 'UNKNOWN_ERROR' });
      expect(within(container).getByRole('alert').textContent).toContain('Something went wrong');
      expect(container.textContent).not.toContain('cannot read');
      await flush(3);
      expect(view).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);

      // once the view renders again its error is over, without anybody clearing it
      const snapshots = vi.fn();
      handle.subscribe(snapshots);
      context.set({ broken: false });
      await flush();
      expect(container.querySelector('p')?.textContent).toBe('fine');
      expect(handle.getState().error).toBeNull();
      expect(within(container).getByRole('alert').textContent).toBe('');
      expect(snapshots).toHaveBeenCalledTimes(2);
      await flush(3);
      const calls = view.mock.calls.length;
      context.set({ broken: true });
      await flush(3);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(view).toHaveBeenCalledTimes(calls + 1);
      expect(handle.getState().error?.source).toBe('view');

      // an error somebody else reported is not the view's to clear
      context.set({ broken: false });
      handle.setError('Pick a date first');
      await flush(2);
      expect(within(container).getByRole('alert').textContent).toBe('Pick a date first');
    });

    it('never renders in a loop when afterRender keeps failing, and recovers when it works', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      cleanups.push(() => process.off('unhandledRejection', unhandled));
      const { ui, client, container } = setup();
      vi.spyOn(client.logger, 'error');
      /** @type {'throw'|'reject'|'ok'} */
      let mode = 'throw';
      const afterRender = vi.fn(() => {
        if (mode === 'throw') throw new TypeError('cannot measure');
        if (mode === 'reject') return Promise.reject(new TypeError('cannot measure later'));
        return undefined;
      });
      const view = vi.fn((state) => h('p', null, `n=${state.n}`));
      /** @type {any} */
      let context;
      const handle = createBuilder(ui, 'measured', container, {}, (ctx) => {
        context = ctx;
        ctx.set({ n: 0 });
        return { view, afterRender };
      });
      const onError = vi.fn();
      handle.on('error', onError);
      // the first render already failed its hook: shown once, and nothing keeps spinning
      await flush(5);
      expect(afterRender).toHaveBeenCalledTimes(1);
      expect(view).toHaveBeenCalledTimes(2);
      expect(handle.getState().error).toMatchObject({
        source: 'afterRender',
        code: 'UNKNOWN_ERROR',
      });
      expect(within(container).getByRole('alert').textContent).toContain('Something went wrong');
      expect(container.querySelector('p')?.textContent).toBe('n=0');
      expect(container.textContent).not.toContain('cannot measure');

      // every later render tries the hook once more, never more than once
      context.set({ n: 1 });
      await flush(5);
      expect(afterRender).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(container.querySelector('p')?.textContent).toBe('n=1');

      mode = 'reject';
      context.set({ n: 2 });
      await flush(5);
      expect(afterRender).toHaveBeenCalledTimes(3);
      expect(handle.getState().error?.source).toBe('afterRender');

      mode = 'ok';
      context.set({ n: 3 });
      await flush(5);
      expect(afterRender).toHaveBeenCalledTimes(4);
      expect(handle.getState().error).toBeNull();
      expect(within(container).getByRole('alert').textContent).toBe('');
      expect(container.querySelector('p')?.textContent).toBe('n=3');
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('stops the code after an await when the builder is destroyed meanwhile', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      cleanups.push(() => process.off('unhandledRejection', unhandled));
      const { ui } = setup();
      /** @type {(value: string) => void} */
      let resolve = () => {};
      const onDone = vi.fn();
      const onChange = vi.fn();
      const handle = createBuilder(ui, 'late', null, { onDone }, (ctx) => ({
        view: () => null,
        actions: {
          // a module that ignores the abort signal (a stub in a test, a slow gateway script)
          async go() {
            const value = await ctx.busy(new Promise((r) => (resolve = r)));
            ctx.emit('change', { value });
            ctx.options.onDone(value);
            return value;
          },
        },
      }));
      handle.on('change', onChange);
      const first = handle.go();
      resolve('ok');
      await expect(first).resolves.toBe('ok');
      expect(onDone).toHaveBeenCalledTimes(1);

      const second = handle.go();
      handle.destroy();
      resolve('too late');
      await expect(second).resolves.toBeUndefined();
      await flush();
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(handle.getState().error).toBeNull();
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('never shows what was thrown as it is, whatever was thrown', async () => {
      const { ui, container } = setup();
      const thrown = [
        'ECONNRESET 10.0.0.7 internal-host',
        undefined,
        null,
        0,
        { message: 'SELECT * FROM fares', code: 'E_SQL' },
      ];
      const handle = createBuilder(ui, 'leaky', container, {}, () => ({
        view: () => h('p', null, 'x'),
        actions: {
          fail(/** @type {number} */ i) {
            throw thrown[i];
          },
          reject: (/** @type {number} */ i) => Promise.reject(thrown[i]),
        },
      }));
      const onError = vi.fn();
      handle.on('error', onError);
      for (let i = 0; i < thrown.length; i++) {
        handle.fail(i);
        await handle.reject(i);
        await flush();
        const error = handle.getState().error;
        expect(error?.error).not.toBeNull();
        expect(error?.title).toBe('Something went wrong');
        const shown = within(container).getByRole('alert').textContent;
        expect(shown).toContain('Something went wrong');
        expect(shown).not.toMatch(/ECONNRESET|SELECT|Unknown error/);
      }
      expect(onError).toHaveBeenCalledTimes(thrown.length * 2);
    });

    it('guards what setup itself starts through ctx.action (the first load)', async () => {
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      cleanups.push(() => process.off('unhandledRejection', unhandled));
      const list = vi
        .fn()
        .mockRejectedValueOnce(new NetworkError('offline'))
        .mockResolvedValue(['DEL', 'BOM']);
      const { ui, container } = setup({ modules: { places: { popular: list } } });
      const handle = createBuilder(ui, 'popular', container, {}, (ctx) => {
        ctx.set({ items: [] });
        // inside setup the functions of `actions` are not guarded yet: this one is, on the spot
        const load = ctx.action(async () => {
          ctx.set({ items: await ctx.busy(ui.client.places.popular({ signal: ctx.signal })) });
        }, 'load');
        load();
        return {
          actions: { load },
          view: (state) =>
            h(
              'ul',
              { 'aria-label': 'Popular' },
              state.items.map((code) => h('li', { key: code }, code))
            ),
        };
      });
      // the first paint already shows the builder as busy
      expect(handle.el?.getAttribute('aria-busy')).toBe('true');
      await flush();
      expect(handle.getState()).toMatchObject({ busy: false, items: [] });
      expect(handle.getState().error).toMatchObject({ source: 'load', code: 'NETWORK_ERROR' });
      expect(within(container).getByRole('alert').textContent).toContain('Connection problem');
      // retried through the handle, the same action clears its error and fills the list
      await handle.load();
      await flush();
      expect(handle.getState().error).toBeNull();
      expect(
        within(container)
          .getAllByRole('listitem')
          .map((li) => li.textContent)
      ).toEqual(['DEL', 'BOM']);
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('tears two builders that destroy each other down exactly once', () => {
      const { ui, client, container } = setup();
      const warn = vi.spyOn(client.logger, 'warn');
      const a = buildCounter(ui, container);
      const b = buildCounter(ui, container);
      const onA = vi.fn(() => b.destroy());
      const onB = vi.fn(() => a.destroy());
      a.on('destroy', onA);
      b.on('destroy', onB);
      a.destroy();
      expect(onA).toHaveBeenCalledTimes(1);
      expect(onB).toHaveBeenCalledTimes(1);
      expect(a.destroyed && b.destroyed).toBe(true);
      expect(container.childNodes).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
    });

    it('turns failures of watchers, listeners and timers into the error state', async () => {
      vi.useFakeTimers();
      const { ui, client } = setup({ state: { demo: { n: 0 } } });
      const sources = [];
      const handle = createBuilder(ui, 'guarded', null, {}, (ctx) => {
        ctx.watch(
          (s) => s.demo.n,
          (n) => {
            if (n === 1) throw new TypeError('watch');
          }
        );
        ctx.listen('search:start', () => {
          throw new TypeError('listen');
        });
        ctx.timers.setTimeout(() => {
          throw new TypeError('timer');
        }, 10);
        return {
          view: () => null,
          onUpdate: () => {
            throw new TypeError('update');
          },
        };
      });
      handle.on('error', (e) => sources.push(e.source));
      client.store.set('demo', { n: 1 });
      await Promise.resolve();
      client.events.emit('search:start', {});
      vi.advanceTimersByTime(10);
      handle.update({ a: 1 });
      expect(sources).toEqual(['watch', 'listen', 'timer', 'update']);
      handle.destroy();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('subscriptions, timers, children', () => {
    it('watches the store, listens to client events and re-renders', async () => {
      const { ui, client, container } = setup({
        state: { search: { status: 'pending', visibleIds: ['a'] } },
      });
      const onStatus = vi.fn();
      const onEvent = vi.fn();
      const view = vi.fn((state) => h('p', null, `${state.status}:${state.ids.join(',')}`));
      /** @type {any} */
      let stops;
      const handle = createBuilder(ui, 'results', container, {}, (ctx) => {
        ctx.set({ status: '', ids: [] });
        stops = [
          ctx.watch(
            (s) => s.search.status,
            (status, prev) => {
              onStatus(status, prev);
              ctx.set({ status });
            }
          ),
          ctx.watch(
            (s) => s.search.visibleIds.slice(),
            (ids) => ctx.set({ ids })
          ),
          ctx.watch(
            (s) => s.missing.slice.deep,
            (v) => ctx.set({ missing: v })
          ),
          ctx.watch((s) => s.search.status, onStatus, { immediate: false }),
          ctx.listen(['offer:priceChanged', 'search:*'], onEvent),
        ];
        expect(() => ctx.watch(/** @type {any} */ (null))).toThrow(ConfigError);
        return { view };
      });
      expect(onStatus.mock.calls).toEqual([['pending', undefined]]);
      expect(container.querySelector('p')?.textContent).toBe('pending:a');
      expect(handle.getState().missing).toBeUndefined();

      client.store.set('search', { status: 'complete', visibleIds: ['a', 'b'] });
      client.events.emit('search:complete', { sessionId: 's1' });
      await flush();
      expect(onStatus.mock.calls.slice(1)).toEqual([
        ['complete', 'pending'],
        ['complete', 'pending'],
      ]);
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onEvent.mock.calls[0][0]).toMatchObject({ type: 'search:complete', sessionId: 's1' });
      expect(container.querySelector('p')?.textContent).toBe('complete:a,b');
      const renders = view.mock.calls.length;
      client.store.set('search', { visibleIds: ['a', 'b'] });
      await flush();
      expect(view).toHaveBeenCalledTimes(renders);

      stops[0]();
      stops[0]();
      stops[4]();
      client.store.set('search', { status: 'expired' });
      client.events.emit('search:expired', {});
      await flush();
      expect(onStatus).toHaveBeenCalledTimes(4);
      expect(onEvent).toHaveBeenCalledTimes(1);

      const before = client.events.listenerCount();
      handle.destroy();
      expect(client.events.listenerCount()).toBe(before);
      client.store.set('search', { status: 'error', visibleIds: [] });
      await flush();
      expect(onStatus).toHaveBeenCalledTimes(4);
      expect(view).toHaveBeenCalledTimes(renders + 1);
    });

    it('re-renders when locale, messages or prefs change', async () => {
      const { ui, client, container } = setup({ prefs: { locale: 'en-US', currency: 'USD' } });
      ui.addMessages({ 'components.fare.total': 'Total' });
      const onRefresh = vi.fn();
      const handle = createBuilder(ui, 'fare', container, {}, () => ({
        onRefresh,
        view: () =>
          h(
            'p',
            null,
            `${ui.t('components.fare.total')} ${ui.fmt.money({ amount: '1234.5', currency: 'EUR' })}`
          ),
      }));
      const text = () => plain(/** @type {string} */ (container.querySelector('p')?.textContent));
      const snapshots = vi.fn();
      handle.subscribe(snapshots);
      expect(text()).toBe('Total €1,234.50');
      client.i18n.addMessages('de', { 'components.fare.total': 'Gesamt' });
      await flush();
      expect(onRefresh).toHaveBeenLastCalledWith('messages');
      client.setLocale('de-DE');
      await flush();
      expect(text()).toBe('Gesamt 1.234,50 €');
      expect(onRefresh.mock.calls.map((c) => c[0])).toEqual(['messages', 'locale', 'prefs']);
      expect(snapshots).toHaveBeenCalledTimes(3);
      ui.registerTemplate('x', () => null);
      ui.setIcons({});
      expect(onRefresh.mock.calls.map((c) => c[0]).slice(3)).toEqual(['templates', 'icons']);
      handle.destroy();
      client.setLocale('en-US');
      await flush();
      expect(onRefresh).toHaveBeenCalledTimes(5);
    });

    it('clears every timer and listener on destroy', async () => {
      vi.useFakeTimers();
      const { ui, client, container } = setup({ state: { demo: { n: 0 } } });
      const baseTimers = vi.getTimerCount();
      const baseEvents = client.events.listenerCount();
      const tracker = trackListeners();
      const ticks = { timeout: 0, interval: 0, frame: 0, cancelled: 0, dom: 0 };
      /** @type {any} */
      let context;
      const handle = createBuilder(ui, 'timed', container, {}, (ctx) => {
        context = ctx;
        ctx.set({ n: 0 });
        ctx.timers.setTimeout((by) => (ticks.timeout += by), 50, 2);
        ctx.timers.setTimeout(() => (ticks.timeout += 100), 5000);
        ctx.timers.setInterval(() => (ticks.interval += 1), 20);
        ctx.timers.requestAnimationFrame(() => (ticks.frame += 1));
        ctx.timers.requestAnimationFrame(() => (ticks.frame += 100));
        const dead = [
          ctx.timers.setTimeout(() => (ticks.cancelled += 1), 10),
          ctx.timers.setInterval(() => (ticks.cancelled += 1), 10),
          ctx.timers.requestAnimationFrame(() => (ticks.cancelled += 1)),
        ];
        ctx.timers.clearTimeout(dead[0]);
        ctx.timers.clearInterval(dead[1]);
        ctx.timers.cancelAnimationFrame(dead[2]);
        ctx.timers.clearTimeout('unknown');
        ctx.watch(
          (s) => s.demo.n,
          (n) => ctx.set({ n })
        );
        ctx.listen('search:start', () => {});
        const offDom = ctx.onDom(document, 'keydown', () => (ticks.dom += 1));
        ctx.onDom(window, 'resize', () => (ticks.dom += 1), { passive: true });
        ctx.onDom(null, 'click', () => {});
        offDom();
        return {
          view: (state) =>
            h('button', { type: 'button', onClick: () => {}, onKeyDown: () => {} }, state.n),
        };
      });
      expect(vi.getTimerCount()).toBe(baseTimers + 5);
      vi.advanceTimersByTime(60);
      expect(ticks).toMatchObject({ timeout: 2, interval: 3, cancelled: 0 });
      expect(ticks.frame).toBe(101);
      window.dispatchEvent(new Event('resize'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
      expect(ticks.dom).toBe(1);
      context.timers.requestAnimationFrame(() => (ticks.frame += 1000));
      expect(vi.getTimerCount()).toBe(baseTimers + 3);
      expect(tracker.live().sort()).toEqual(['click', 'keydown', 'resize']);

      handle.destroy();
      expect(vi.getTimerCount()).toBe(baseTimers);
      expect(client.events.listenerCount()).toBe(baseEvents);
      expect(tracker.live()).toEqual([]);
      vi.advanceTimersByTime(10000);
      window.dispatchEvent(new Event('resize'));
      expect(ticks).toEqual({ timeout: 2, interval: 3, frame: 101, cancelled: 0, dom: 1 });
      expect(context.timers.setTimeout(() => {}, 1)).toBeUndefined();
      expect(context.timers.setInterval(() => {}, 1)).toBeUndefined();
      expect(context.timers.requestAnimationFrame(() => {})).toBeUndefined();
      expect(
        context.watch(
          () => 1,
          () => {}
        )()
      ).toBeUndefined();
      expect(context.listen('x:y', () => {})()).toBeUndefined();
      expect(vi.getTimerCount()).toBe(baseTimers);

      ui.destroy();
      client.destroy();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('debounces through its own timers', async () => {
      vi.useFakeTimers();
      const { ui } = setup();
      const base = vi.getTimerCount();
      const fn = vi.fn();
      /** @type {any} */
      let context;
      const handle = createBuilder(ui, 'typing', null, {}, (ctx) => {
        context = ctx;
        return { view: () => null };
      });
      const search = context.debounce(fn, 200);
      search('d');
      search('de');
      vi.advanceTimersByTime(199);
      search('del');
      expect(search.pending()).toBe(true);
      expect(vi.getTimerCount()).toBe(base + 1);
      vi.advanceTimersByTime(200);
      expect(fn.mock.calls).toEqual([['del']]);
      expect(search.pending()).toBe(false);
      search('x');
      search.cancel();
      vi.advanceTimersByTime(500);
      search.flush();
      expect(fn).toHaveBeenCalledTimes(1);
      search('now');
      search.flush();
      expect(fn.mock.calls[1]).toEqual(['now']);
      expect(vi.getTimerCount()).toBe(base);
      const failing = context.debounce(() => {
        throw new NetworkError('x');
      }, 10);
      failing();
      vi.advanceTimersByTime(10);
      expect(handle.getState().error?.source).toBe('timer');
      // the usual debounced function is async (an autocomplete lookup): its rejection is caught too
      handle.setError(null);
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      cleanups.push(() => process.off('unhandledRejection', unhandled));
      const lookup = context.debounce(async (/** @type {string} */ q) => {
        throw new NetworkError(`no route for ${q}`);
      }, 10);
      lookup('del');
      vi.advanceTimersByTime(10);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(handle.getState().error).toMatchObject({ source: 'timer', code: 'NETWORK_ERROR' });
      lookup('bom');
      lookup.flush();
      for (let i = 0; i < 5; i++) await Promise.resolve();
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 0));
      vi.useFakeTimers();
      expect(unhandled).not.toHaveBeenCalled();
      search('late');
      handle.destroy();
      search('after');
      vi.advanceTimersByTime(1000);
      expect(fn).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(base);
    });

    it('nests builders through childContainer and destroys them with the parent', async () => {
      const { ui, container } = setup();
      /** @type {any} */
      let child;
      const disposed = vi.fn();
      const parent = createBuilder(ui, 'parent', container, {}, (ctx) => {
        ctx.set({ show: true, n: 0 });
        child = ctx.track(buildCounter(ui, ctx.childContainer(), { value: 7 }));
        ctx.track(disposed);
        const loose = ctx.track(buildCounter(ui, null));
        ctx.untrack(loose);
        ctx.onDestroy(() => loose.destroy());
        return {
          view: (state, actions, { cls }) =>
            h(
              'section',
              { class: cls('body') },
              h('h2', null, state.n),
              state.show ? child.el : null
            ),
        };
      });
      const section = /** @type {Element} */ (container.querySelector('section'));
      expect(child.el.parentNode).toBe(section);
      expect(child.el.className).toBe('wf-root wf-counter');
      const input = /** @type {HTMLInputElement} */ (within(section).getByLabelText('Count'));
      type(input, '12');
      await flush();
      expect(child.getValue()).toBe(12);
      const ctxOf = /** @type {any} */ (parent);
      expect(ctxOf.el.querySelectorAll('[data-wf-builder]')).toHaveLength(1);

      // the parent re-renders around the child without touching it
      parent.update({});
      await flush();
      expect(within(section).getByLabelText('Count')).toBe(input);
      expect(document.activeElement).toBe(input);

      parent.destroy();
      expect(child.destroyed).toBe(true);
      expect(disposed).toHaveBeenCalledTimes(1);
      expect(container.childNodes).toHaveLength(0);
    });

    it('forgets a tracked child that was destroyed on its own', () => {
      const { ui, container } = setup();
      /** @type {any} */
      let context;
      const parent = createBuilder(ui, 'list', container, {}, (ctx) => {
        context = ctx;
        return { view: () => null };
      });
      // rows come and go for as long as the list lives
      const rows = [0, 1, 2].map(() => context.track(buildCounter(ui, context.childContainer())));
      rows[0].destroy();
      rows[1].destroy();
      const again = rows.map((row) => vi.spyOn(row, 'destroy'));
      parent.destroy();
      expect(again.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 1]);
      expect(rows[2].destroyed).toBe(true);
      // after its own destroy the parent disposes of what it is handed at once
      const late = buildCounter(ui, null);
      context.track(late);
      expect(late.destroyed).toBe(true);
    });

    it('releases a focus trap taken through the context when the builder goes', () => {
      const { ui } = setup();
      const opener = box().appendChild(document.createElement('button'));
      opener.textContent = 'Open';
      const outside = box().appendChild(document.createElement('button'));
      outside.textContent = 'Elsewhere';
      opener.focus();
      const tracker = trackListeners();
      const onEscape = vi.fn();
      /** @type {any} */
      let context;
      const overlay = createBuilder(ui, 'sheet', ui.portal(), {}, (ctx) => {
        context = ctx;
        return {
          view: () =>
            h(
              'div',
              { role: 'dialog', 'aria-label': 'Fare rules' },
              h('button', { type: 'button' }, 'Close')
            ),
        };
      });
      const release = context.focusTrap(overlay.el, { onEscape });
      const close = within(overlay.el).getByRole('button', { name: 'Close' });
      expect(document.activeElement).toBe(close);
      outside.focus();
      expect(document.activeElement).toBe(close);
      press(close, 'Escape');
      expect(onEscape).toHaveBeenCalledTimes(1);
      expect(tracker.live().sort()).toEqual(['focusin', 'keydown']);

      // destroyed while open: the trap is gone, the focus is back where it was
      overlay.destroy();
      expect(tracker.live()).toEqual([]);
      expect(document.activeElement).toBe(opener);
      outside.focus();
      expect(document.activeElement).toBe(outside);
      expect(() => release()).not.toThrow();
      expect(context.focusTrap(outside)()).toBeUndefined();
      expect(tracker.live()).toEqual([]);

      // released by hand, it is not released a second time by destroy
      const second = createBuilder(ui, 'sheet', ui.portal(), {}, (ctx) => {
        context = ctx;
        return { view: () => h('button', { type: 'button' }, 'Close') };
      });
      opener.focus();
      const early = context.focusTrap(second.el);
      early();
      expect(document.activeElement).toBe(opener);
      outside.focus();
      second.destroy();
      expect(document.activeElement).toBe(outside);
    });

    it('lets the view place the error region and a host replace the view and partials', async () => {
      const { ui, container } = setup();
      ui.registerTemplate('row', (ctx, el) => el('li', { class: 'ui-wide' }, ctx.label));
      const build = (/** @type {any} */ options) =>
        createBuilder(ui, 'custom', container, options, (ctx) => {
          ctx.set({ items: ['a', 'b'] });
          return {
            actions: { clear: () => ctx.set({ items: [] }) },
            view: (state, actions, { h: el, template, error, cls }) =>
              el(
                'div',
                { class: cls('wrap') },
                el(
                  'ul',
                  null,
                  state.items.map((label) =>
                    template('row', { label }, (c) => el('li', null, c.label))
                  )
                ),
                error()
              ),
          };
        });

      // a partial is looked up among the host's own templates only, never on Object.prototype
      const inherited = createBuilder(ui, 'custom', container, { templates: {} }, () => ({
        view: (state, actions, { template }) =>
          template('toString', { label: 'x' }, (c) => h('p', null, `default ${c.label}`)),
      }));
      expect(inherited.el?.textContent).toBe('default x');
      inherited.destroy();

      const plainHandle = build({});
      const el = /** @type {HTMLElement} */ (plainHandle.el);
      expect(el.children).toHaveLength(1);
      expect(el.querySelector('.wf-custom__wrap > .wf-custom__error')).not.toBeNull();
      expect(el.querySelectorAll('li.ui-wide')).toHaveLength(2);
      plainHandle.destroy();

      const local = build({
        templates: { row: (ctx, el2) => el2('li', { class: 'local' }, ctx.label.toUpperCase()) },
      });
      expect(
        Array.from(container.querySelectorAll('li.local')).map((li) => li.textContent)
      ).toEqual(['A', 'B']);
      local.update({
        templates: {
          row: () => {
            throw new TypeError('x');
          },
        },
      });
      await flush();
      expect(container.querySelectorAll('li.ui-wide')).toHaveLength(2);
      local.destroy();

      const renderFn = vi.fn((state, actions, { h: el3, defaultView, options }) =>
        el3(
          'article',
          { class: 'host' },
          el3('h3', null, `${options.title}: ${state.items.length}`),
          el3('button', { type: 'button', onClick: actions.clear }, 'Clear'),
          options.keepDefault ? defaultView() : null
        )
      );
      const hosted = build({ render: renderFn, title: 'Mine', keepDefault: true });
      expect(container.querySelector('article.host h3')?.textContent).toBe('Mine: 2');
      expect(container.querySelector('article.host .wf-custom__wrap')).not.toBeNull();
      expect(container.querySelectorAll('[role=alert]')).toHaveLength(1);
      click(within(container).getByRole('button', { name: 'Clear' }));
      await flush();
      expect(container.querySelector('h3')?.textContent).toBe('Mine: 0');
      hosted.update({ keepDefault: false });
      await flush();
      expect(container.querySelector('.wf-custom__wrap')).toBeNull();
      expect(hosted.el?.firstElementChild?.getAttribute('role')).toBe('alert');
      hosted.update({ render: undefined });
      await flush();
      expect(container.querySelector('article')).toBeNull();
      expect(container.querySelector('.wf-custom__wrap')).not.toBeNull();
    });

    it('counts overlapping busy work, wraps ad-hoc actions and runs afterRender', async () => {
      const { ui, container } = setup();
      const afterRender = vi.fn();
      /** @type {any} */
      let context;
      const handle = createBuilder(ui, 'busy', container, {}, (ctx) => {
        context = ctx;
        return { view: () => h('p', null, 'x'), afterRender };
      });
      expect(afterRender).toHaveBeenCalledWith(handle.el, handle.getState());
      /** @type {Array<(v?: any) => void>} */
      const resolvers = [];
      const waits = [0, 1].map(() =>
        context.busy(new Promise((resolve) => resolvers.push(resolve)))
      );
      expect(handle.getState().busy).toBe(true);
      resolvers[0]('a');
      await expect(waits[0]).resolves.toBe('a');
      expect(handle.getState().busy).toBe(true);
      resolvers[1]('b');
      await waits[1];
      expect(handle.getState().busy).toBe(false);
      await expect(context.busy(() => Promise.reject(new TypeError('kept')))).rejects.toThrow(
        'kept'
      );
      await expect(
        context.busy(() => {
          throw new TypeError('sync');
        })
      ).rejects.toThrow('sync');
      expect(handle.getState().busy).toBe(false);
      handle.setBusy(true);
      await context.busy(Promise.resolve());
      expect(handle.getState().busy).toBe(true);

      const guarded = context.action(() => {
        throw new NetworkError('x');
      }, 'adhoc');
      expect(guarded()).toBeUndefined();
      expect(handle.getState().error?.source).toBe('adhoc');
      expect(
        context.action((/** @type {number} */ a, /** @type {number} */ b) => a + b)(2, 3)
      ).toBe(5);

      const politely = vi.spyOn(ui, 'announce');
      context.announce('3 results', 'polite');
      expect(politely).toHaveBeenCalledWith('3 results', 'polite');
      expect(document.querySelector('[data-wf-live="polite"]')?.textContent).toBe('3 results');
      handle.destroy();
      await expect(context.busy(Promise.resolve('late'))).rejects.toBeInstanceOf(AbortError);
      const never = vi.fn();
      await expect(context.busy(never)).rejects.toMatchObject({ reason: 'destroyed' });
      expect(never).not.toHaveBeenCalled();
      await expect(
        context.busy(Promise.reject(new TypeError('unobserved')))
      ).rejects.toBeInstanceOf(AbortError);
      context.announce('after', 'polite');
      expect(politely).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the example builder of docs/CONTRIBUTING.md §5', () => {
  /**
   * The first js block of section 5, run as printed: only its `import` line (the test hands
   * `createBuilder` in) and its `export` keywords are dropped.
   */
  function loadExample() {
    const doc = readFileSync(join(ROOT, 'docs/CONTRIBUTING.md'), 'utf8');
    const section = doc.slice(doc.indexOf('## 5. UI'), doc.indexOf('## 6. '));
    const block = /```js\n([\s\S]*?)```/.exec(section);
    const printed = /** @type {RegExpExecArray} */ (block)[1];
    expect(printed).toMatch(/^import \{ createBuilder \} from '\.\/core\.js';$/m);
    const source = printed.replace(/^import .*$/gm, '').replace(/^export /gm, '');
    // test-only: the documentation snippet is evaluated to prove that it works as printed
    const factory = new Function(
      'createBuilder',
      `${source}\nreturn { buildPromoInput, messages, components };`
    );
    return factory(createBuilder);
  }

  it('follows the conventions the section states', () => {
    const { buildPromoInput, components, messages } = loadExample();
    expect(components).toEqual({ buildPromoInput });
    // i18n keys: components.<script>.<key>, the script being itinerary-summary.js
    expect(Object.keys(messages).length).toBeGreaterThan(0);
    expect(
      Object.keys(messages).every((key) => /^components\.itinerarySummary\.\w+$/.test(key))
    ).toBe(true);
    // builder name: <X> of build<X> in kebab-case, which is the BEM block of every class
    const { ui, container } = setup({ modules: { itinerary: { applyPromo: vi.fn() } } });
    const handle = buildPromoInput(ui, container);
    expect(handle.name).toBe('promo-input');
    const el = /** @type {HTMLElement} */ (handle.el);
    for (const node of Array.from(el.querySelectorAll('[class]'))) {
      for (const name of Array.from(node.classList)) {
        expect(name).toMatch(/^wf-(promo-input(__[\w-]+)?(--[\w-]+)?|builder-error)$/);
      }
    }
    expect(el.querySelector('[style], [onclick]')).toBeNull();
    expect(ui.t('components.itinerarySummary.promoApply')).toBe('Apply');
  });

  it('builds, applies a promo through the public client API and reports the result', async () => {
    const { components } = loadExample();
    const itinerary = {
      applyPromo: vi.fn().mockResolvedValue({ id: 'it1', promo: { code: 'SAVE10' } }),
    };
    const { ui, client, container } = setup(
      { modules: { itinerary }, state: { itinerary: { promo: null } } },
      { components }
    );
    const tracker = trackListeners();
    const onApplied = vi.fn();
    const handle = ui.buildPromoInput(container, { onApplied });
    const onChange = vi.fn();
    handle.on('change', onChange);
    expectNoA11yBasics(handle.el);

    type(within(container).getByLabelText('Promo code'), 'SAVE10');
    expect(handle.getValue()).toBe('SAVE10');
    click(within(container).getByRole('button', { name: 'Apply' }));
    expect(handle.getState().busy).toBe(true);
    expect(handle.el.getAttribute('aria-busy')).toBe('true');
    await flush();
    expect(itinerary.applyPromo).toHaveBeenCalledWith('SAVE10', {
      signal: expect.any(AbortSignal),
    });
    expect(onApplied).toHaveBeenCalledWith({ id: 'it1', promo: { code: 'SAVE10' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(handle.getState().busy).toBe(false);
    expect(/** @type {HTMLButtonElement} */ (within(container).getByRole('button')).disabled).toBe(
      false
    );
    // the field kept what was typed, and the focus is on the button that was pressed
    expect(
      /** @type {HTMLInputElement} */ (within(container).getByLabelText('Promo code')).value
    ).toBe('SAVE10');
    expect(document.activeElement).toBe(within(container).getByRole('button', { name: 'Apply' }));

    client.store.set('itinerary', { promo: { code: 'SAVE10' } });
    await flush();
    expect(handle.getState().applied).toEqual({ code: 'SAVE10' });

    itinerary.applyPromo.mockRejectedValueOnce(new NetworkError('down'));
    await handle.apply();
    await flush();
    expect(within(container).getByRole('alert').textContent).toContain('Connection problem');
    expect(container.textContent).not.toContain('down');
    expectNoA11yBasics(handle.el);

    // destroyed while a request is in flight: aborted, and the host hears nothing more
    /** @type {(value: unknown) => void} */
    let finish = () => {};
    itinerary.applyPromo.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const pending = handle.apply();
    handle.destroy();
    finish({ id: 'late' });
    await expect(pending).resolves.toBeUndefined();
    expect(itinerary.applyPromo.mock.calls[0][1].signal.aborted).toBe(true);
    expect(onApplied).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(tracker.live()).toEqual([]);
    expect(container.childNodes).toHaveLength(0);
  });

  it('runs headless and shows the unavailable state without the module', async () => {
    const { buildPromoInput } = loadExample();
    const without = setup();
    const missing = buildPromoInput(without.ui, without.container);
    expect(without.container.textContent).toBe('This feature is not available right now.');
    expect(missing.getState().applied).toBeNull();
    // the action itself fails softly as well: an error state, never an exception
    await expect(missing.apply()).resolves.toBeUndefined();
    expect(missing.getState().error?.source).toBe('apply');

    const applyPromo = vi.fn().mockResolvedValue({ id: 'it2' });
    const headless = setup({ modules: { itinerary: { applyPromo } } });
    const created = vi.spyOn(document, 'createElement');
    const handle = buildPromoInput(headless.ui, null);
    const snapshots = [];
    handle.subscribe((state) => snapshots.push([state.code, state.busy]));
    handle.setValue('FLY5');
    await expect(handle.actions.apply()).resolves.toBeUndefined();
    expect(applyPromo).toHaveBeenCalledWith('FLY5', expect.anything());
    expect(snapshots).toEqual([
      ['FLY5', false],
      ['FLY5', true],
      ['FLY5', false],
    ]);
    expect(handle.el).toBeNull();
    expect(created).not.toHaveBeenCalled();
  });
});

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

describe('resolveContainer', () => {
  it('resolves elements, selectors and null', () => {
    const el = box();
    el.id = 'here';
    const fragment = document.createDocumentFragment();
    expect(resolveContainer(el)).toBe(el);
    expect(resolveContainer('#here')).toBe(el);
    expect(resolveContainer(fragment)).toBe(fragment);
    expect(resolveContainer(null)).toBeNull();
    expect(resolveContainer(undefined)).toBeNull();
    expect(() => resolveContainer('#nope')).toThrow(ValidationError);
    expect(() => resolveContainer('!!bad selector')).toThrow(ValidationError);
    expect(() => resolveContainer(/** @type {any} */ (7))).toThrow(ValidationError);
    expect(() => resolveContainer(/** @type {any} */ (document.createTextNode('x')))).toThrow(
      ValidationError
    );
  });
});

describe('delegate', () => {
  it('calls the handler for matching descendants only and stops after off()', () => {
    const root = box();
    render(
      root,
      html`<ul>
        <li data-id="a">
          <button type="button"><span>Pick A</span></button>
        </li>
        <li data-id="b">
          <button type="button" class="skip">Pick B</button><input aria-label="x" />
        </li>
      </ul>`
    );
    const handler = vi.fn();
    const off = delegate(root, 'click', 'li[data-id]', handler);
    click(root.querySelector('span'));
    expect(handler).toHaveBeenCalledTimes(1);
    const [event, match] = handler.mock.calls[0];
    expect(event.type).toBe('click');
    expect(match).toBe(root.querySelector('[data-id=a]'));
    expect(handler.mock.contexts[0]).toBe(match);
    click(root);
    click(root.querySelector('ul'));
    expect(handler).toHaveBeenCalledTimes(1);

    const focused = vi.fn();
    const offFocus = delegate(root, 'focus', 'input', focused);
    /** @type {HTMLElement} */ (root.querySelector('input')).focus();
    expect(focused).toHaveBeenCalledTimes(1);

    off();
    off();
    offFocus();
    click(root.querySelector('span'));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(() => delegate(/** @type {any} */ (null), 'click', 'a', handler)).toThrow(
      ValidationError
    );
    expect(() => delegate(root, 'click', 'a', /** @type {any} */ (null))).toThrow(ValidationError);
  });
});

describe('tabbable and focusTrap', () => {
  function dialog() {
    const outside = box();
    render(
      outside,
      html`<button type="button" id="opener">Open</button><a href="#x" id="after">After</a>`
    );
    const el = box();
    render(
      el,
      html`<div role="dialog" aria-label="Demo">
        <button type="button" id="first">First</button>
        <button type="button" disabled>Disabled</button>
        <input type="hidden" value="x" />
        <input id="hidden-attr" aria-label="h" hidden />
        <div hidden><button type="button">In hidden</button></div>
        <div style=${{ display: 'none' }}><a href="#y">Not displayed</a></div>
        <fieldset disabled><input aria-label="In disabled fieldset" /></fieldset>
        <span tabindex="-1" id="programmatic">Programmatic</span>
        <span tabindex="0" id="custom">Custom</span>
        <a>No href</a>
        <select id="last" aria-label="Last">
          <option>1</option>
        </select>
      </div>`
    );
    return { el, opener: /** @type {HTMLElement} */ (outside.querySelector('#opener')) };
  }

  it('lists what Tab can reach', () => {
    const { el } = dialog();
    expect(tabbable(el).map((n) => n.id)).toEqual(['first', 'custom', 'last']);
    expect(tabbable(/** @type {any} */ (null))).toEqual([]);

    // what a closed <details> folds away cannot be reached, its summary can
    const fold = box();
    render(
      fold,
      html`<details>
        <summary id="toggle">Fare rules</summary>
        <a href="#r" id="rules">Read</a>
        <details open>
          <summary id="inner">More</summary>
          <button id="deep">x</button>
        </details>
      </details>`
    );
    const details = /** @type {HTMLDetailsElement} */ (fold.firstElementChild);
    expect(tabbable(fold).map((n) => n.id)).toEqual(['toggle']);
    expect(tabbable(details).map((n) => n.id)).toEqual(['toggle']);
    details.setAttribute('open', '');
    expect(tabbable(fold).map((n) => n.id)).toEqual(['toggle', 'rules', 'inner', 'deep']);
  });

  it('cycles Tab inside the trap, pulls focus back and restores it on release', () => {
    const { el, opener } = dialog();
    opener.focus();
    const onEscape = vi.fn();
    const tracker = trackListeners();
    const release = focusTrap(el, { onEscape });
    const ids = () => /** @type {HTMLElement} */ (document.activeElement).id;
    expect(ids()).toBe('first');
    expect(tab()).toBe(el.querySelector('#custom'));
    tab();
    expect(ids()).toBe('last');
    tab();
    expect(ids()).toBe('first');
    tab({ shift: true });
    expect(ids()).toBe('last');
    tab({ shift: true });
    expect(ids()).toBe('custom');

    opener.focus();
    expect(ids()).toBe('first');
    press(document.activeElement, 'Escape');
    expect(onEscape).toHaveBeenCalledTimes(1);

    release();
    release();
    expect(document.activeElement).toBe(opener);
    expect(tracker.live()).toEqual([]);
    expect(el.hasAttribute('tabindex')).toBe(false);
    tab();
    expect(ids()).toBe('after');
    expect(() => focusTrap(/** @type {any} */ (null))).toThrow(ValidationError);
  });

  it('honours initialFocus and returnFocus, and holds focus on an empty trap', () => {
    const { el, opener } = dialog();
    const other = /** @type {HTMLElement} */ (document.querySelector('#after'));
    opener.focus();
    const release = focusTrap(el, { initialFocus: '#last', returnFocus: other });
    expect(document.activeElement).toBe(el.querySelector('#last'));
    release();
    expect(document.activeElement).toBe(other);

    const stay = focusTrap(el, { initialFocus: false, returnFocus: false });
    expect(document.activeElement).toBe(other);
    stay();
    expect(document.activeElement).toBe(other);

    const empty = box();
    empty.textContent = 'No controls';
    const hold = focusTrap(empty);
    expect(document.activeElement).toBe(empty);
    expect(empty.getAttribute('tabindex')).toBe('-1');
    expect(tab()).toBe(empty);
    hold();
    expect(empty.hasAttribute('tabindex')).toBe(false);
  });

  it('stacks: only the innermost trap is active', () => {
    const { el, opener } = dialog();
    const inner = box();
    render(
      inner,
      html`<button type="button" id="yes">Yes</button><button type="button" id="no">No</button>`
    );
    opener.focus();
    const releaseOuter = focusTrap(el);
    const releaseInner = focusTrap(inner);
    const id = () => /** @type {HTMLElement} */ (document.activeElement).id;
    expect(id()).toBe('yes');
    tab();
    tab();
    expect(id()).toBe('yes');
    /** @type {HTMLElement} */ (el.querySelector('#custom')).focus();
    expect(id()).toBe('yes');
    releaseInner();
    expect(id()).toBe('first');
    tab({ shift: true });
    expect(id()).toBe('last');
    releaseOuter();
    expect(document.activeElement).toBe(opener);
  });
});

describe('announce and portal', () => {
  it('keeps one polite and one assertive live region per document', () => {
    announce('3 flights found');
    announce('3 flights found');
    announce('Payment failed', 'assertive');
    const regions = Array.from(document.querySelectorAll('[data-wf-live]'));
    expect(regions).toHaveLength(2);
    const [polite, assertive] = /** @type {HTMLElement[]} */ (regions);
    expect(polite.parentNode).toBe(document.body);
    expect(polite.getAttribute('aria-live')).toBe('polite');
    expect(polite.getAttribute('role')).toBe('status');
    expect(polite.getAttribute('aria-atomic')).toBe('true');
    expect(polite.className).toBe('wf-visually-hidden');
    expect(polite.style.position).toBe('absolute');
    expect(polite.children).toHaveLength(1);
    expect(polite.textContent).toBe('3 flights found');
    expect(assertive.getAttribute('role')).toBe('alert');
    expect(assertive.textContent).toBe('Payment failed');

    const previous = polite.firstChild;
    announce('3 flights found');
    expect(polite.firstChild).not.toBe(previous);
    announce('<b>bold</b>');
    expect(polite.querySelector('b')).toBeNull();
    expect(polite.textContent).toBe('<b>bold</b>');
    announce('');
    expect(polite.childNodes).toHaveLength(0);
    announce(/** @type {any} */ (null), /** @type {any} */ ('loud'));
    expect(document.querySelectorAll('[data-wf-live]')).toHaveLength(2);
  });

  it('appends to the shared portal container or a given target', () => {
    const a = document.createElement('div');
    const host = portal(a);
    expect(host.parentNode).toBe(document.body);
    expect(host.className).toBe('wf-root wf-portal');
    expect(portal(document.createElement('p'))).toBe(host);
    expect(document.querySelectorAll('[data-wf-portal]')).toHaveLength(1);
    const target = box();
    expect(portal(a, target)).toBe(target);
    expect(a.parentNode).toBe(target);
    expect(() => portal(/** @type {any} */ ({}))).toThrow(ValidationError);
  });
});

describe('formatters', () => {
  it('formats money for the locale and the configured currency display', () => {
    const india = setup({ prefs: { locale: 'en-IN', currency: 'INR' } });
    expect(india.ui.fmt.money({ amount: '123456.5', currency: 'INR' })).toBe('₹1,23,456.50');
    expect(
      plain(india.ui.fmt.money({ amount: '1234.5', currency: 'USD' }, { display: 'code' }))
    ).toBe('USD 1,234.50');
    const us = setup({ prefs: { locale: 'en-US' } }, { currencyDisplay: 'code' });
    expect(plain(us.ui.fmt.money({ amount: '123456.5', currency: 'INR' }))).toBe('INR 123,456.50');
    expect(us.ui.fmt.money({ amount: '1234', currency: 'JPY' }, { display: 'symbol' })).toBe(
      '¥1,234'
    );
    const germany = setup({ prefs: { locale: 'de-DE' } });
    expect(plain(germany.ui.fmt.money({ amount: '1234.5', currency: 'EUR' }))).toBe('1.234,50 €');
    expect(germany.ui.fmt.number(1234567.891)).toBe('1.234.567,891');
    expect(formatters(germany.ui).duration(155)).toBe(germany.ui.fmt.duration(155));
    expect(() => formatters(/** @type {any} */ ({}))).toThrow(ConfigError);
  });

  it('never throws inside a view: empty for missing or malformed values', () => {
    const { ui, client } = setup();
    const warn = vi.spyOn(client.logger, 'warn');
    expect(ui.fmt.money(null)).toBe('');
    expect(ui.fmt.time(undefined)).toBe('');
    expect(ui.fmt.date('')).toBe('');
    expect(ui.fmt.duration(null)).toBe('');
    expect(warn).not.toHaveBeenCalled();
    expect(ui.fmt.money(/** @type {any} */ ({ amount: 'abc', currency: 'INR' }))).toBe('');
    expect(ui.fmt.time('not a date')).toBe('');
    expect(ui.fmt.date('2026-13-45')).toBe('');
    expect(ui.fmt.dateTime('nope')).toBe('');
    expect(ui.fmt.dateRange('nope', 'nope')).toBe('');
    expect(ui.fmt.duration(/** @type {any} */ ('long'))).toBe('');
    expect(ui.fmt.number('abc')).toBe('');
    expect(warn).toHaveBeenCalledTimes(7);
  });

  it('shows airport-local times whatever the viewer time zone is', () => {
    const original = process.env.TZ;
    cleanups.push(() => {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    });
    const { ui } = setup({ prefs: { locale: 'en-GB' } });
    const departure = '2026-11-02T23:30:00+05:30';
    const arrival = '2026-11-03T00:40:00+04:00';
    for (const zone of ['Pacific/Kiritimati', 'America/Los_Angeles', 'Asia/Kolkata', 'UTC']) {
      process.env.TZ = zone;
      expect(new Date(2026, 0, 1).getTimezoneOffset()).toBe(
        { 'Pacific/Kiritimati': -840, 'America/Los_Angeles': 480, 'Asia/Kolkata': -330, UTC: 0 }[
          zone
        ]
      );
      expect(ui.fmt.time(departure)).toBe('23:30');
      expect(ui.fmt.time(arrival)).toBe('00:40');
      expect(ui.fmt.date(departure)).toBe('2 Nov 2026');
      expect(ui.fmt.date(arrival, { style: 'weekday' })).toBe('Tue 3 Nov');
      expect(ui.fmt.dateTime(departure)).toBe('2 Nov 2026, 23:30');
      expect(ui.fmt.date('2026-11-02')).toBe('2 Nov 2026');
      expect(ui.fmt.time('2026-11-02T06:45:00')).toBe('06:45');
      expect(ui.fmt.dateRange('2026-11-02', '2026-11-09')).toMatch(/^2\s?[–-]\s?9 Nov 2026$/);
      // the extremes of the offset range, a UTC time and a wall clock that does not exist in the
      // viewer's own zone (the hour skipped when Los Angeles moves its clocks forward)
      expect(ui.fmt.dateTime('2026-01-01T00:15:00+14:00')).toBe('1 Jan 2026, 00:15');
      expect(ui.fmt.dateTime('2025-12-31T23:45:00-12:00')).toBe('31 Dec 2025, 23:45');
      expect(ui.fmt.dateTime('2026-11-02T23:59:00Z')).toBe('2 Nov 2026, 23:59');
      expect(ui.fmt.dateTime('2026-03-08T02:30:00+05:30')).toBe('8 Mar 2026, 02:30');
      expect(ui.fmt.time('2026-03-08T02:30:00')).toBe('02:30');
      expect(ui.fmt.date('2026-03-08T02:30:00', { style: 'weekday' })).toBe('Sun 8 Mar');
      // overnight: the arrival is the next calendar day at the arrival airport, not the viewer's
      expect(ui.fmt.dateRange(departure, arrival)).toMatch(/^2\s?[–-]\s?3 Nov 2026$/);
    }
    process.env.TZ = 'UTC';
    expect(ui.fmt.time(departure, { tz: 'Asia/Tokyo' })).toBe('03:00');
    // only an instant (an expiry, a Date) is ever shown in the viewer's zone, and only on request
    process.env.TZ = 'Asia/Kolkata';
    expect(ui.fmt.time('2026-11-02T18:00:00Z')).toBe('18:00');
    expect(ui.fmt.time('2026-11-02T18:00:00Z', { tz: 'local' })).toBe('23:30');
    expect(ui.fmt.time(new Date('2026-11-02T18:00:00Z'))).toBe('23:30');
    expect(ui.fmt.dateTime(Date.UTC(2026, 10, 2, 19, 0))).toBe('3 Nov 2026, 00:30');
  });

  it('honours hour12 from prefs and the ui option, and the date format option', () => {
    const us = setup({ prefs: { locale: 'en-US' } });
    const at = '2026-11-02T18:05:00+05:30';
    expect(plain(us.ui.fmt.time(at))).toBe('6:05 PM');
    expect(us.ui.fmt.date(at)).toBe('Nov 2, 2026');
    us.client.store.set('prefs', { hour12: false });
    expect(us.ui.fmt.time(at)).toBe('18:05');
    expect(plain(us.ui.fmt.time(at, { hour12: true }))).toBe('6:05 PM');
    us.client.setLocale('de-DE');
    expect(us.ui.fmt.date(at)).toBe('2. Nov. 2026');
    expect(us.ui.fmt.time(at)).toBe('18:05');
    expect(us.ui.fmt.duration(155)).toBe(us.client.utils.formatDuration(155, { locale: 'de-DE' }));
    expect(us.ui.fmt.duration(155, { style: 'long' })).not.toBe('2 hr 35 min');

    const forced = setup(
      { prefs: { locale: 'en-GB', hour12: false } },
      { hour12: true, dateFormat: 'long' }
    );
    expect(plain(forced.ui.fmt.time(at)).toLowerCase()).toBe('6:05 pm');
    expect(forced.ui.fmt.date(at)).toMatch(/^Monday,? 2 November 2026$/);
    expect(forced.ui.fmt.date(at, { style: 'short' })).toBe('2 Nov');
    expect(forced.ui.fmt.duration(1505)).toBe('1d 1h 5m');
    expect(forced.ui.fmt.duration(155, { style: 'long' })).toMatch(/^2 hrs? 35 mins?$/);
    expect(forced.ui.fmt.duration(155, { style: 'compact' })).toBe('2:35');
  });
});

// ── styles/core.css ─────────────────────────────────────────────────────────────────────────────

describe('styles/core.css', () => {
  const css = readFileSync(join(ROOT, 'src/ui/styles/core.css'), 'utf8');
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const token = (/** @type {Element} */ el, /** @type {string} */ name) =>
    getComputedStyle(el).getPropertyValue(name).trim();
  /** Every `selector { body }` of the sheet, the at-rule wrappers taken away. */
  const rules = Array.from(
    code.replace(/@[^{};]+\{/g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g),
    (m) => ({ selector: m[1].replace(/\s+/g, ' ').trim(), body: m[2] })
  );

  it('declares the documented tokens on the two scopes only', () => {
    const light = /** @type {RegExpExecArray} */ (
      /:where\(\.wf-root, \.wf-scope\)\s*\{([^}]*)\}/.exec(code)
    )[1];
    for (const name of [
      '--wf-color-primary',
      '--wf-color-surface',
      '--wf-color-text',
      '--wf-color-muted',
      '--wf-color-success',
      '--wf-color-warning',
      '--wf-color-danger',
      '--wf-radius',
      '--wf-space-1',
      '--wf-space-4',
      '--wf-font',
      '--wf-font-size-sm',
      '--wf-font-size-md',
      '--wf-shadow',
      '--wf-z-modal',
      '--wf-breakpoint-sm',
      '--wf-breakpoint-lg',
    ]) {
      expect(light).toContain(`${name}:`);
    }
    expect(code).not.toMatch(/(^|[\s,{}])(:root|html|body)\b/);
    // every custom property is namespaced
    for (const match of code.matchAll(/(--[\w-]+)\s*:/g)) expect(match[1]).toMatch(/^--wf-/);
    // the dark theme redefines every colour and shadow the light one has, in both of its forms
    const colours = Array.from(light.matchAll(/(--wf-(?:color|shadow)[\w-]*)\s*:/g), (m) => m[1]);
    const dark = rules.filter(
      (r) => /data-wf-theme='(dark|auto)'/.test(r.selector) && /--wf-/.test(r.body)
    );
    expect(colours.length).toBeGreaterThan(20);
    expect(dark).toHaveLength(2);
    for (const rule of dark) {
      for (const name of colours) expect(rule.body).toContain(`${name}:`);
    }
    expect(dark[0].body).toBe(dark[1].body.replace(/\n {2}/g, '\n'));
  });

  it('follows the rules every stylesheet partial follows', () => {
    expect(cssIssues(css, { tokens: true })).toEqual([]);
    expectScopedCss(css, { tokens: true });
    // as the partial of the tokens and the base rules it may write colours out (in the token
    // definitions only) and use !important (for [hidden], reduced motion and the hidden text)
    const asPartial = cssIssues(css);
    expect(asPartial.length).toBeGreaterThan(20);
    expect(
      asPartial.every((issue) =>
        /^--wf-(color|shadow)[\w-]*: .* writes a colour out|is !important/.test(issue)
      )
    ).toBe(true);
  });

  it('never selects outside a wf class and keeps element rules inside a root', () => {
    expect(rules.length).toBeGreaterThan(30);
    for (const { selector, body } of rules) {
      if (selector === 'to' || selector === 'from') continue; // keyframe steps
      // one class (a component), or a :where() list that starts at the root or the scope
      expect(selector).toMatch(/^(\.wf-[\w-]+(:empty)?$|:where\( ?\.wf-)/);
      // the host's wrapper (.wf-scope) only ever receives custom properties
      if (selector.includes('.wf-scope')) {
        for (const declaration of body
          .split(';')
          .map((d) => d.trim())
          .filter(Boolean)) {
          expect(declaration).toMatch(/^--wf-/);
        }
      }
      // an element selector is always inside :where(.wf-root) …
      if (/:where\((\*|h1|p|ul|button|a|img|code|time|fieldset|\[hidden\]|:focus)/.test(selector)) {
        expect(selector).toMatch(/^(:where\(\.wf-root\), )?:where\(\.wf-root\) :where\(/);
      }
    }
    expect(code).not.toMatch(/@import|url\(|@font-face/);
    expect(code).not.toMatch(
      /\b(margin|padding|border|inset)-(left|right)\b|[\s;{](left|right)\s*:/
    );
    expect(code).not.toMatch(/text-align:\s*(left|right)/);
    expect(code).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(code).toMatch(/:focus-visible/);
    expect(code).toMatch(/\[dir='rtl'\]/);
    expect(code).toMatch(/@keyframes wf-/);
  });

  it('themes roots through the cascade and leaves the host page alone', () => {
    const outside = box();
    outside.appendChild(document.createElement('button')).textContent = 'host';
    const wrapper = box();
    wrapper.setAttribute('data-wf-theme', 'dark');
    const { ui, container } = setup({}, { injectStyles: true, cssText: css });
    const light = /** @type {HTMLElement} */ (buildCounter(ui, container).el);
    const nested = /** @type {HTMLElement} */ (buildCounter(ui, wrapper).el);
    expect(token(light, '--wf-color-primary')).toBe('#0b57d0');
    expect(token(light, '--wf-space-4')).toBe('16px');
    expect(token(nested, '--wf-color-primary')).toBe('#8ab4f8');
    expect(getComputedStyle(light).boxSizing).toBe('border-box');
    expect(getComputedStyle(/** @type {Element} */ (light.querySelector('button'))).cursor).toBe(
      'pointer'
    );

    ui.setTheme('dark');
    ui.setDensity('compact');
    expect(token(light, '--wf-color-primary')).toBe('#8ab4f8');
    expect(token(light, '--wf-space-4')).toBe('12px');
    ui.setTheme({ scheme: 'light', colorPrimary: 'rebeccapurple' });
    expect(token(light, '--wf-color-primary')).toBe('rebeccapurple');
    expect(token(nested, '--wf-color-primary')).toBe('rebeccapurple');
    ui.setTheme({ colorPrimary: null });
    expect(token(nested, '--wf-color-primary')).toBe('#0b57d0');

    announce('hidden from view');
    const region = /** @type {HTMLElement} */ (document.querySelector('[data-wf-live]'));
    region.removeAttribute('style');
    expect(getComputedStyle(region).position).toBe('absolute');
    const hiddenChild = light.appendChild(document.createElement('p'));
    hiddenChild.hidden = true;
    expect(getComputedStyle(hiddenChild).display).toBe('none');

    const host = /** @type {Element} */ (outside.querySelector('button'));
    expect(token(outside, '--wf-color-primary')).toBe('');
    expect(getComputedStyle(host).cursor).not.toBe('pointer');
    expect(getComputedStyle(outside).boxSizing).not.toBe('border-box');
    expect(getComputedStyle(outside).fontFamily).not.toContain('system-ui');
  });

  it("gives the host's wrapper the tokens but none of the element rules", () => {
    const wrapper = box();
    wrapper.innerHTML = '';
    const heading = wrapper.appendChild(document.createElement('h2'));
    const hostButton = wrapper.appendChild(document.createElement('button'));
    const hostHidden = wrapper.appendChild(document.createElement('p'));
    hostHidden.setAttribute('hidden', '');
    hostHidden.setAttribute('style', 'display: block');
    const slot = wrapper.appendChild(document.createElement('div'));
    const { ui } = setup({}, { injectStyles: true, cssText: css, root: wrapper, theme: 'dark' });
    const built = /** @type {HTMLElement} */ (buildCounter(ui, slot).el);

    // tokens reach the host's own markup, in the theme the ui set
    expect(wrapper.className).toBe('wf-scope');
    expect(token(wrapper, '--wf-color-primary')).toBe('#8ab4f8');
    expect(token(heading, '--wf-color-primary')).toBe('#8ab4f8');
    // … but nothing else of the stylesheet does
    for (const el of [wrapper, heading, hostButton]) {
      const style = getComputedStyle(el);
      // (a button is border-box by the browser's own stylesheet)
      if (el !== hostButton) expect(style.boxSizing).not.toBe('border-box');
      expect(style.fontFamily).not.toContain('system-ui');
      expect(style.colorScheme || '').not.toBe('dark');
    }
    expect(getComputedStyle(hostButton).cursor).not.toBe('pointer');
    expect(getComputedStyle(heading).fontWeight).not.toBe('var(--wf-font-weight-bold)');
    expect(getComputedStyle(hostHidden).display).toBe('block');
    // what the SDK rendered inside the wrapper is styled as everywhere else
    expect(getComputedStyle(built).boxSizing).toBe('border-box');
    expect(getComputedStyle(/** @type {Element} */ (built.querySelector('button'))).cursor).toBe(
      'pointer'
    );
  });

  it('lets a host element rule or one host class restyle it, and sizes icons by attribute', () => {
    const { ui, container } = setup({}, { injectStyles: true, cssText: css });
    // the host's sheet follows the SDK's in the document (jsdom orders sheets by the time they
    // were inserted, so the test inserts it second; the injection test covers the other case)
    const hostCss = document.head.appendChild(document.createElement('style'));
    hostCss.textContent =
      'svg { display: block } .brand-error { font-size: 11px } button { cursor: crosshair }';
    expect(document.head.firstElementChild?.hasAttribute('data-wf-styles')).toBe(true);
    const handle = createBuilder(ui, 'look', container, { className: 'mine' }, () => ({
      view: () => [ui.icon('search', { size: 32 }), h('button', { type: 'button' }, 'Go')],
    }));
    const el = /** @type {HTMLElement} */ (handle.el);
    const icon = /** @type {Element} */ (el.querySelector('svg'));
    // a component rule is one class: it holds against the host's reset of the element
    expect(getComputedStyle(icon).display).toBe('inline-block');
    // an element default has no specificity: the host's own rule for the element stands
    expect(getComputedStyle(/** @type {Element} */ (el.querySelector('button'))).cursor).toBe(
      'crosshair'
    );
    // the stylesheet never overrides the size ui.icon() was asked for
    expect(icon.getAttribute('width')).toBe('32');
    expect(code).not.toMatch(/\.wf-icon[^{]*\{[^}]*(inline-size|block-size|width|height)/);
    // one host class is enough to change a component
    const region = /** @type {HTMLElement} */ (el.querySelector('[role=alert]'));
    expect(getComputedStyle(region).fontSize).not.toBe('11px');
    region.classList.add('brand-error');
    expect(getComputedStyle(region).fontSize).toBe('11px');
  });
});

// ── no DOM ──────────────────────────────────────────────────────────────────────────────────────

describe('without a DOM', () => {
  it('imports and runs headless in plain Node', () => {
    const script = `
      import { createUI, createBuilder, bind, h, html, announce, safeUrl } from './src/ui/core.js';
      import { createClient } from './src/core/client.js';
      if (typeof document !== 'undefined' || typeof window !== 'undefined') throw new Error('a DOM exists');
      const client = createClient({ baseUrl: 'https://api.ota.com', autoBootstrap: false, storage: 'memory', modules: {} });
      const ui = createUI(client, { cssText: '.wf-root{}', theme: { scheme: 'dark', colorPrimary: 'red' }, direction: 'rtl' });
      ui.addMessages({ 'ui.demo.hi': 'Hi {name}' });
      announce('nothing to announce into');
      let ctxRef;
      const handle = createBuilder(ui, 'node', null, {}, (ctx) => {
        ctxRef = ctx;
        ctx.set({ n: 1 });
        ctx.timers.requestAnimationFrame(() => ctx.set({ n: 3 }));
        return { view: () => h('p'), actions: {
          inc: () => ctx.set((s) => ({ n: s.n + 1 })),
          wait: () => ctx.busy(Promise.resolve('done')),
        } };
      });
      handle.inc();
      const vnode = html\`<a href=\${'javascript:x'}>\${ui.t('ui.demo.hi', { name: 'Node' })}</a>\`;
      let mountError = '';
      try { ui.mount('#app', vnode); } catch (e) { mountError = e.name; }
      let bindError = '';
      try { bind((s) => s.prefs, () => {}); } catch (e) { bindError = e.name; }
      let bound = 0;
      const off = bind(ui, (s) => s.prefs.locale, () => { bound += 1; });
      off();
      const busy = await handle.actions.wait();
      const out = { n: handle.getState().n, el: handle.el, text: vnode.children[0], url: safeUrl('javascript:x'),
        mountError, bindError, bound, busy, time: ui.fmt.time('2026-11-02T06:45:00+05:30', { hour12: false }),
        dir: ui.direction(), trap: typeof ctxRef.focusTrap };
      handle.destroy(); ui.destroy(); client.destroy();
      process.stdout.write(JSON.stringify(out));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(JSON.parse(stdout)).toEqual({
      n: 2,
      el: null,
      text: 'Hi Node',
      url: null,
      mountError: 'ValidationError',
      bindError: 'ConfigError',
      bound: 1,
      busy: 'done',
      time: '06:45',
      dir: 'rtl',
      trap: 'function',
    });
  });

  it('touches no global at import time', async () => {
    vi.resetModules();
    const names = ['document', 'window', 'navigator', 'localStorage', 'requestAnimationFrame'];
    for (const name of names) vi.stubGlobal(name, undefined);
    try {
      const fresh = await import('../../src/ui/core.js');
      expect(fresh.h('p', null, 'x').tag).toBe('p');
      expect(() => fresh.announce('x')).not.toThrow();
      expect(() => fresh.resolveContainer('#x')).toThrow(/no element matches/);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
