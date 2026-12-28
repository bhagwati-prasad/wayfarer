// @vitest-environment jsdom
// Tests for src/ui/primitives.js (docs/api/10-ui.md §2, docs/CONTRIBUTING.md §5): every primitive
// of the table through the ui it is registered on (`ui.modal(…)`), its behaviour, keyboard path and
// ARIA state, timers on the fake clock, focus restore, state `ui.toasts` / `ui.dialogs`, the same
// flows headless, and `destroy()` leaving no timer, listener, portal node or scroll lock behind.
// Every ui and client is destroyed after each test.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as primitives from '../../src/ui/primitives.js';
import { components, messages } from '../../src/ui/primitives.js';
import { createBuilder, h } from '../../src/ui/core.js';
import { ApiError, ConfigError, NetworkError, ValidationError } from '../../src/errors/index.js';
import {
  change,
  click,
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

/** Vitest runs from the repository root. */
const ROOT = process.cwd();

/** The 28 names of the table in docs/api/10-ui.md §2, in its order. */
const DOCUMENTED = [
  'modal',
  'sheet',
  'confirm',
  'toast',
  'countdown',
  'tabs',
  'stepper',
  'accordion',
  'rangeSlider',
  'pagination',
  'infiniteScroll',
  'skeleton',
  'loadingOverlay',
  'emptyState',
  'errorState',
  'badge',
  'airlineLogo',
  'priceText',
  'durationText',
  'tooltip',
  'popover',
  'formField',
  'select',
  'checkbox',
  'radioGroup',
  'phoneInput',
  'otpInput',
  'dateInput',
];

/** @type {Array<() => void>} */
const cleanups = [];
afterEach(() => {
  while (cleanups.length) /** @type {() => void} */ (cleanups.pop())();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.head.replaceChildren();
  document.documentElement.removeAttribute('dir');
  document.documentElement.removeAttribute('style');
});

/** A ui with every primitive registered, on a stub client, and a container in the document. */
function setup(clientOptions = {}, uiOptions = {}) {
  const mounted = mountUI(clientOptions, { components, ...uiOptions });
  cleanups.push(mounted.cleanup);
  return mounted;
}

/** A focusable button of the host page (an "opener"). */
function hostButton(label = 'Open') {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  document.body.appendChild(button);
  return button;
}

/** The portal of the ui, when it exists. */
const portalOf = () => /** @type {HTMLElement} */ (document.querySelector('[data-wf-portal]'));

/** Render an atom (a virtual node) into a fresh container and return that container. */
function mountAtom(ui, vnode) {
  const box = document.createElement('div');
  document.body.appendChild(box);
  ui.mount(box, vnode);
  return box;
}

/**
 * A controlled atom with the state a host would keep: `make(value, set)` returns the atom for the
 * current value, `set` stores a new one and renders again.
 */
function controlled(ui, initial, make) {
  const box = document.createElement('div');
  document.body.appendChild(box);
  const state = { value: initial };
  const draw = () => ui.mount(box, make(state.value, set));
  function set(value) {
    state.value = value;
    draw();
  }
  draw();
  return { box, state, set };
}

/** A DOMRect-like object. */
const rect = (left, top, width, height) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
  x: left,
  y: top,
  toJSON() {},
});

/**
 * Pending fake timers that are ours: jsdom queues a zero-delay `selectionchange` timer whenever the
 * focus moves, which is let through first.
 */
function pendingTimers() {
  vi.advanceTimersByTime(0);
  return vi.getTimerCount();
}

/** Settle microtasks and batched renders without moving the fake clock (`flush` moves it a frame). */
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Whitespace of every kind (Intl uses no-break and narrow spaces) as a plain space. */
const plain = (/** @type {string} */ s) => s.replace(/\s+/g, ' ').trim();

// ── the documented surface ──────────────────────────────────────────────────────────────────────

describe('docs/api/10-ui.md §2', () => {
  it('exports every primitive of the table, listed in components under its documented name', () => {
    const doc = readFileSync(join(ROOT, 'docs/api/10-ui.md'), 'utf8');
    const section = doc.slice(doc.indexOf('## 2. `ui/primitives.js`'), doc.indexOf('## 3. '));
    const names = Array.from(section.matchAll(/`ui\.([A-Za-z]+)/g), (m) => m[1]);
    expect(names).toEqual(DOCUMENTED);
    expect(Object.keys(components)).toEqual(DOCUMENTED);
    for (const name of DOCUMENTED) {
      expect(primitives[name], name).toBeTypeOf('function');
      expect(components[name]).toBe(primitives[name]);
    }
    // nothing else is exported but the two maps
    expect(Object.keys(primitives).sort()).toEqual(
      [...DOCUMENTED, 'components', 'messages'].sort()
    );
    expect(Object.isFrozen(components)).toBe(true);
  });

  it('becomes ui.<name> on a ui created with the map, and takes the ui first', () => {
    const { ui, container } = setup();
    for (const name of DOCUMENTED) {
      expect(ui.hasComponent(name), name).toBe(true);
      expect(ui[name], name).toBeTypeOf('function');
    }
    // called directly, the ui is the first argument
    const direct = primitives.pagination(ui, container, { page: 2, pageCount: 3 });
    expect(direct.getValue()).toBe(2);
    expect(ui.badge('New', 'success')).toEqual(primitives.badge(ui, 'New', 'success'));
  });

  it('keeps its strings in messages under components.primitives.<key>', () => {
    const keys = Object.keys(messages);
    expect(keys.length).toBeGreaterThan(20);
    expect(keys.every((key) => /^components\.primitives\.[A-Za-z]+$/.test(key))).toBe(true);
    const { ui, client } = setup();
    // registered with the first call of any primitive, and a host bundle wins
    ui.badge('x');
    expect(ui.t('components.primitives.paginationPage', { page: 3 })).toBe('Page 3');
    expect(ui.messages()).toMatchObject(messages);
    client.i18n.addMessages('en', {
      components: { primitives: { paginationPage: 'Seite {page}' } },
    });
    expect(ui.t('components.primitives.paginationPage', { page: 3 })).toBe('Seite 3');
    // no literal user-facing string of this script is missing from the map
    const source = readFileSync(join(ROOT, 'src/ui/primitives.js'), 'utf8');
    const used = new Set(
      Array.from(source.matchAll(/'(components\.primitives\.[A-Za-z]+)'/g), (m) => m[1])
    );
    expect(Array.from(used).sort()).toEqual(keys.slice().sort());
  });

  it('refuses anything that is not a ui with a ConfigError (confirm resolves false)', async () => {
    for (const name of DOCUMENTED.filter((n) => n !== 'confirm')) {
      expect(() => primitives[name](null), name).toThrow(ConfigError);
      expect(() => primitives[name]({}), name).toThrow(ConfigError);
    }
    await expect(primitives.confirm(null, { title: 'Sure?' })).resolves.toBe(false);
    const { ui, cleanup } = setup();
    cleanup();
    expect(() => ui.modal({ title: 'Late' })).toThrow(ConfigError);
    await expect(ui.confirm({ title: 'Late' })).resolves.toBe(false);
  });

  it('writes only prefixed BEM classes, no inline handler and no style but computed geometry', async () => {
    const { ui, container } = setup({}, { classPrefix: 'acme' });
    const opener = hostButton('Info');
    ui.modal({ title: 'Fare rules', content: 'Text', actions: [{ label: 'OK' }] }).open();
    ui.toast('Saved', { type: 'success' });
    ui.tabs(container, { items: [{ id: 'a', label: 'A', content: 'x' }] });
    ui.rangeSlider(container, { min: 0, max: 10, value: [2, 8], label: 'Stops' });
    ui.pagination(container, { page: 1, pageCount: 9 });
    ui.accordion(container, { items: [{ id: 'a', title: 'A', content: 'x', open: true }] });
    ui.stepper(container, { steps: ['a', 'b'], current: 'b' });
    ui.countdown(container, { until: Date.now() + 60000 });
    ui.popover(opener, 'More').show();
    mountAtom(ui, [
      ui.skeleton('row', 2),
      ui.emptyState({ icon: 'search', title: 'Nothing', action: { label: 'Reset' } }),
      ui.errorState(new NetworkError('down'), { retry: () => {} }),
      ui.badge('Cheapest', 'success'),
      ui.airlineLogo('AI'),
      ui.priceText({ amount: '10', currency: 'EUR' }, { perPax: true }),
      ui.durationText(95),
      ui.formField({ id: 'f', label: 'Code', input: ui.otpInput({ length: 4 }), error: 'Wrong' }),
      ui.select({ label: 'Cabin', options: ['economy'] }),
      ui.checkbox({ label: 'Agree' }),
      ui.radioGroup({ legend: 'Title', options: ['Mr'] }),
      ui.phoneInput({ countries: [{ code: 'IN', dialCode: '+91' }] }),
      ui.dateInput({ label: 'Date' }),
    ]);
    await flush();
    const classes = new Set();
    for (const node of Array.from(document.body.querySelectorAll('[class]'))) {
      for (const name of Array.from(node.classList)) classes.add(name);
    }
    expect(classes.size).toBeGreaterThan(60);
    for (const name of classes) {
      expect(name).toMatch(
        /^acme-[a-z][a-z0-9]*(-[a-z0-9]+)*(__[a-z][a-z0-9-]*)?(--[a-z0-9][a-z0-9-]*)?$/
      );
    }
    // inline styles: the fill of the slider and the place of the popover, nothing else
    const styled = Array.from(document.body.querySelectorAll('[style]'));
    expect(styled.map((node) => node.className.split(' ')[0]).sort()).toEqual([
      'acme-popover__bubble',
      'acme-range-slider__fill',
    ]);
    expect(document.documentElement.style.overflow).toBe('hidden'); // the open modal's scroll lock
    expectNoA11yBasics(document.body);
  });
});

// ── the common contract ─────────────────────────────────────────────────────────────────────────

describe('common contract', () => {
  it('gives every builder the documented handle, with and without a container', () => {
    const { ui, container } = setup();
    const anchor = hostButton('Anchor');
    const make = (target) => [
      ui.modal({ title: 'M', container: target === null ? null : undefined }),
      ui.sheet({ title: 'S', container: target === null ? null : undefined }),
      ui.countdown(target, { until: Date.now() + 1000 }),
      ui.tabs(target, { items: [{ id: 'a', label: 'A' }] }),
      ui.stepper(target, { steps: ['a'] }),
      ui.accordion(target, { items: [{ id: 'a', title: 'A' }] }),
      ui.rangeSlider(target, {}),
      ui.pagination(target, { page: 1, pageCount: 2 }),
      ui.infiniteScroll(target, {}),
      ui.loadingOverlay(target),
      ui.tooltip(target === null ? null : anchor, 'Tip'),
      ui.popover(target === null ? null : anchor, 'Pop'),
    ];
    const names = [
      'modal',
      'sheet',
      'countdown',
      'tabs',
      'stepper',
      'accordion',
      'range-slider',
      'pagination',
      'infinite-scroll',
      'loading-overlay',
      'tooltip',
      'popover',
    ];
    for (const target of [container, null]) {
      const handles = make(target);
      expect(handles.map((handle) => handle.name)).toEqual(names);
      for (const handle of handles) {
        for (const member of [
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
          'getState',
          'subscribe',
        ]) {
          expect(handle[member], `${handle.name}.${member}`).toBeTypeOf('function');
        }
        expect(handle.validate()).toEqual({ valid: true, issues: [] });
        if (target === null) {
          expect(handle.el, handle.name).toBeNull();
        } else {
          // the builder name is the BEM block of its root
          expect(handle.el.className).toBe(`wf-root wf-${handle.name}`);
          expect(handle.el.getAttribute('data-wf-builder')).toBe(handle.name);
        }
        handle.destroy();
        expect(handle.destroyed).toBe(true);
      }
    }
  });

  it('destroys every builder without a trace: no node, listener, timer, attribute or state', () => {
    vi.useFakeTimers();
    const { ui, client, container } = setup();
    const anchor = hostButton('Anchor');
    const before = { anchor: anchor.outerHTML, container: container.outerHTML };
    const tracker = trackListeners();
    const modal = ui.modal({ title: 'M', content: 'c', actions: [{ label: 'OK' }] });
    const sheet = ui.sheet({ title: 'S', content: 'c' });
    const tip = ui.tooltip(anchor, 'Tip');
    const pop = ui.popover(anchor, h('button', { type: 'button' }, 'In'), { trigger: 'manual' });
    const handles = [
      modal,
      sheet,
      tip,
      pop,
      ui.countdown(container, { until: Date.now() + 60000, warnAtMs: 1000 }),
      ui.tabs(container, { items: [{ id: 'a', label: 'A', content: 'x' }] }),
      ui.stepper(container, { steps: ['a', 'b'], current: 'b', onNavigate: () => {} }),
      ui.accordion(container, { items: [{ id: 'a', title: 'A', content: 'x', open: true }] }),
      ui.rangeSlider(container, { value: [10, 20] }),
      ui.pagination(container, { page: 2, pageCount: 5 }),
      ui.infiniteScroll(container, { onMore: () => new Promise(() => {}) }),
      /** @type {any} */ (ui.loadingOverlay(container)),
    ];
    ui.toast('One');
    ui.toast('Two', { type: 'error', durationMs: 0 });
    modal.open();
    sheet.open();
    pop.show();
    tip.show(500);
    handles[10].load();
    expect(tracker.live().length).toBeGreaterThan(10);
    expect(pendingTimers()).toBeGreaterThan(2);
    expect(client.store.getState().ui.dialogs).toHaveLength(2);

    for (const handle of handles) handle.destroy();
    ui.unmountAll(); // the toast stack has no handle of its own to destroy
    expect(tracker.live()).toEqual([]);
    expect(pendingTimers()).toBe(0);
    expect(portalOf().childNodes).toHaveLength(0);
    expect(container.outerHTML).toBe(before.container);
    expect(anchor.outerHTML).toBe(before.anchor);
    expect(client.store.getState().ui.dialogs).toEqual([]);
    expect(client.store.getState().ui.toasts).toEqual([]);
    expect(document.documentElement.hasAttribute('style')).toBe(false);
    expect(document.documentElement.hasAttribute('data-wf-scroll-lock')).toBe(false);
    // and nothing happens afterwards
    vi.advanceTimersByTime(120000);
    window.dispatchEvent(new Event('scroll'));
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    expect(pendingTimers()).toBe(0);
    expect(portalOf().childNodes).toHaveLength(0);
  });

  it('lets a host replace the view of a builder and keep its behaviour', async () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    // the controller (state, actions) is the builder; the markup is the host's own
    const pages = ui.pagination(container, {
      page: 1,
      pageCount: 3,
      onChange,
      render: (state, actions, { h: el }) =>
        el(
          'button',
          { type: 'button', class: 'host-next', onClick: actions.next },
          `Page ${state.page}`
        ),
    });
    const button = /** @type {HTMLElement} */ (container.querySelector('.host-next'));
    expect(button.textContent).toBe('Page 1');
    click(button);
    await flush();
    expect(button.textContent).toBe('Page 2');
    expect(onChange).toHaveBeenCalledWith(2);
    expect(container.querySelector('nav')).toBeNull();
    pages.destroy();

    // a dialog drawn by the host is still trapped, locked and closed with Escape
    const opener = hostButton();
    opener.focus();
    const modal = ui.modal({
      title: 'Host dialog',
      render: (state, actions, { h: el }) =>
        state.open
          ? el(
              'section',
              { role: 'dialog', 'aria-label': 'Host dialog', class: 'host-dialog' },
              el('button', { type: 'button', onClick: () => actions.close('host') }, 'Done')
            )
          : null,
    });
    modal.open();
    const done = within(modal.el).getByRole('button', { name: 'Done' });
    expect(document.activeElement).toBe(done);
    expect(tab()).toBe(done);
    expect(document.documentElement.style.overflow).toBe('hidden');
    press(done, 'Escape');
    expect(modal.getState().open).toBe(false);
    expect(document.activeElement).toBe(opener);
    // wrapping the default markup instead of replacing it
    const tabs = ui.tabs(container, {
      items: [{ id: 'a', label: 'A' }],
      label: 'Wrapped',
      render: (state, actions, { h: el, defaultView }) =>
        el('div', { class: 'host-frame' }, defaultView()),
    });
    expect(tabs.el.querySelector('.host-frame > .wf-tabs__wrap [role="tab"]')).not.toBeNull();
  });
});

// ── modal ───────────────────────────────────────────────────────────────────────────────────────

describe('modal', () => {
  it('opens an accessible dialog in the portal and undoes everything on close', () => {
    const { ui, client } = setup();
    const opener = hostButton();
    opener.focus();
    const onClose = vi.fn();
    const onOpen = vi.fn();
    const events = [];
    const modal = ui.modal({
      title: 'Fare rules',
      content: h('p', null, 'Changes are free.'),
      actions: [{ label: 'Got it', variant: 'primary' }],
      onClose,
      onOpen,
    });
    modal.on('open', () => events.push('open'));
    modal.on('close', (e) => events.push(`close:${e.reason}`));

    // created closed: its root sits in the portal, empty of any dialog
    expect(modal.name).toBe('modal');
    expect(modal.el.parentNode).toBe(portalOf());
    expect(modal.getState().open).toBe(false);
    expect(within(document.body).queryByRole('dialog')).toBeNull();
    expect(client.store.getState().ui.dialogs).toEqual([]);
    expect(document.documentElement.hasAttribute('data-wf-scroll-lock')).toBe(false);

    modal.open();
    const dialog = within(portalOf()).getByRole('dialog', { name: 'Fare rules' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const title = within(dialog).getByRole('heading', { name: 'Fare rules', level: 2 });
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    expect(dialog.textContent).toContain('Changes are free.');
    expect(modal.getState().open).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // registered in state ui.dialogs
    expect(client.store.getState().ui.dialogs).toEqual([
      { id: expect.any(String), kind: 'modal', title: 'Fare rules', size: 'md' },
    ]);
    // the page behind does not scroll
    expect(document.documentElement.style.overflow).toBe('hidden');
    expect(document.documentElement.getAttribute('data-wf-scroll-lock')).toBe('1');
    // the focus is inside (the first control of the content or footer) and trapped
    const gotIt = within(dialog).getByRole('button', { name: 'Got it' });
    const close = within(dialog).getByRole('button', { name: 'Close dialog' });
    expect(document.activeElement).toBe(gotIt);
    expect(tab()).toBe(close);
    expect(tab()).toBe(gotIt);
    expect(tab({ shift: true })).toBe(close);
    opener.focus();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expectNoA11yBasics(document.body);

    // Escape closes and gives the focus back to the opener
    press(document.activeElement, 'Escape');
    expect(modal.getState().open).toBe(false);
    expect(within(document.body).queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    expect(document.documentElement.style.overflow).toBe('');
    expect(document.documentElement.hasAttribute('data-wf-scroll-lock')).toBe(false);
    expect(document.documentElement.hasAttribute('style')).toBe(false);
    expect(client.store.getState().ui.dialogs).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('escape');
    expect(events).toEqual(['open', 'close:escape']);

    // open / close are idempotent, toggle flips
    modal.close();
    expect(onClose).toHaveBeenCalledTimes(1);
    modal.toggle();
    modal.open();
    expect(onOpen).toHaveBeenCalledTimes(2);
    modal.toggle();
    expect(onClose).toHaveBeenLastCalledWith('api');
  });

  it('closes on a backdrop click unless told not to, never on a click inside', () => {
    const { ui } = setup();
    const onClose = vi.fn();
    const modal = ui.modal({ title: 'Baggage', content: 'One bag', onClose });
    modal.open();
    const backdrop = /** @type {HTMLElement} */ (modal.el.querySelector('.wf-modal__backdrop'));
    const dialog = within(modal.el).getByRole('dialog');
    click(dialog);
    click(/** @type {HTMLElement} */ (dialog.querySelector('.wf-modal__body')));
    expect(modal.getState().open).toBe(true);
    // a press that started inside the dialog and ended on the backdrop is not a backdrop click
    dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(modal.getState().open).toBe(true);
    click(backdrop);
    expect(modal.getState().open).toBe(false);
    expect(onClose).toHaveBeenCalledWith('backdrop');

    modal.update({ closeOnBackdrop: false, closeOnEscape: false });
    modal.open();
    click(/** @type {HTMLElement} */ (modal.el.querySelector('.wf-modal__backdrop')));
    press(document.activeElement, 'Escape');
    expect(modal.getState().open).toBe(true);
    click(within(modal.el).getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenLastCalledWith('close');
    expect(modal.getState().open).toBe(false);
  });

  it('runs footer actions: sync, async (busy), staying open on false', async () => {
    const { ui } = setup();
    const save = vi.fn();
    /** @type {(value: unknown) => void} */
    let finish = () => {};
    const slow = vi.fn(() => new Promise((resolve) => (finish = resolve)));
    const onClose = vi.fn();
    const modal = ui.modal({
      title: 'Seat',
      content: 'Pick one',
      size: 'lg',
      actions: [
        { label: 'Check', onClick: () => false },
        { label: 'Apply', onClick: save, close: false },
        { label: 'Save', variant: 'primary', onClick: slow },
        { label: 'Delete', variant: 'danger', disabled: true },
      ],
      onClose,
    });
    modal.open();
    const dialog = within(modal.el).getByRole('dialog');
    expect(dialog.className).toContain('wf-modal__dialog--size-lg');
    const button = (name) => within(dialog).getByRole('button', { name });
    expect(button('Save').className).toContain('wf-modal__action--primary');
    expect(button('Delete').className).toContain('wf-modal__action--danger');
    expect(/** @type {HTMLButtonElement} */ (button('Delete')).disabled).toBe(true);

    click(button('Check'));
    click(button('Apply'));
    expect(save).toHaveBeenCalledTimes(1);
    expect(modal.getState().open).toBe(true);

    click(button('Save'));
    expect(modal.getState().busy).toBe(true);
    await flush();
    expect(/** @type {HTMLButtonElement} */ (button('Apply')).disabled).toBe(true);
    click(button('Save'));
    expect(slow).toHaveBeenCalledTimes(1);
    finish(undefined);
    await flush();
    expect(modal.getState().open).toBe(false);
    expect(onClose).toHaveBeenCalledWith('action');

    // a failing action is shown through the user-safe copy, and the dialog stays
    modal.update({
      actions: [{ label: 'Pay', onClick: () => Promise.reject(new NetworkError('ECONNRESET')) }],
    });
    modal.open();
    click(within(modal.el).getByRole('button', { name: 'Pay' }));
    await flush();
    expect(modal.getState().open).toBe(true);
    expect(modal.getState().error?.source).toBe('run');
    // reported inside the dialog (not behind its backdrop), never with the raw text
    const failed = within(within(modal.el).getByRole('dialog')).getByRole('alert');
    expect(failed.textContent).toContain('Connection problem');
    expect(modal.el.textContent).not.toContain('ECONNRESET');
    expectNoA11yBasics(document.body);
  });

  it('stacks: the dialog opened last is on top and is the one Escape closes', () => {
    const { ui, client } = setup();
    const opener = hostButton();
    opener.focus();
    const first = ui.modal({ title: 'Trip', content: h('button', { type: 'button' }, 'Change') });
    const second = ui.modal({ title: 'Change flight', content: 'Pick a date' });
    // opened in the other order than created: the open order decides
    second.open();
    first.open();
    expect(portalOf().lastElementChild).toBe(first.el);
    expect(client.store.getState().ui.dialogs.map((d) => d.title)).toEqual([
      'Change flight',
      'Trip',
    ]);
    expect(document.documentElement.getAttribute('data-wf-scroll-lock')).toBe('2');
    const change = within(first.el).getByRole('button', { name: 'Change' });
    expect(document.activeElement).toBe(change);

    press(change, 'Escape');
    expect(first.getState().open).toBe(false);
    expect(second.getState().open).toBe(true);
    expect(document.documentElement.getAttribute('data-wf-scroll-lock')).toBe('1');
    expect(document.documentElement.style.overflow).toBe('hidden');
    // the focus went back into the dialog below, and its trap holds again
    expect(second.el.contains(document.activeElement)).toBe(true);
    opener.focus();
    expect(second.el.contains(document.activeElement)).toBe(true);

    press(document.activeElement, 'Escape');
    expect(second.getState().open).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(document.documentElement.style.overflow).toBe('');
    expect(client.store.getState().ui.dialogs).toEqual([]);
  });

  it('keeps the focus sensible when stacked dialogs close in the other order', () => {
    const { ui } = setup();
    const opener = hostButton();
    opener.focus();
    const first = ui.modal({ title: 'Trip', content: h('button', { type: 'button' }, 'Change') });
    first.open();
    const second = ui.modal({
      title: 'Change flight',
      content: [
        h('button', { type: 'button' }, 'Earlier'),
        h('button', { type: 'button' }, 'Later'),
      ],
    });
    second.open();
    const later = within(second.el).getByRole('button', { name: 'Later' });
    later.focus();
    // the dialog underneath goes first: the user stays where they are, in the one on top
    first.close();
    expect(document.activeElement).toBe(later);
    expect(document.documentElement.getAttribute('data-wf-scroll-lock')).toBe('1');
    expect(tab()).toBe(within(second.el).getByRole('button', { name: 'Close dialog' }));
    // what opened the second one went away with the first: the focus goes to who opened that
    second.close();
    expect(document.activeElement).toBe(opener);
    expect(document.documentElement.hasAttribute('data-wf-scroll-lock')).toBe(false);
    expect(document.documentElement.hasAttribute('style')).toBe(false);

    // the same when they are destroyed rather than closed, three deep
    const a = ui.modal({ title: 'A', content: h('button', { type: 'button' }, 'To B') });
    a.open();
    const b = ui.sheet({ title: 'B', content: h('button', { type: 'button' }, 'To C') });
    b.open();
    const c = ui.modal({
      title: 'C',
      content: [h('button', { type: 'button' }, 'One'), h('button', { type: 'button' }, 'Two')],
    });
    c.open();
    const two = within(c.el).getByRole('button', { name: 'Two' });
    two.focus();
    b.destroy();
    expect(document.activeElement).toBe(two);
    a.destroy();
    expect(document.activeElement).toBe(two);
    expect(document.documentElement.getAttribute('data-wf-scroll-lock')).toBe('1');
    c.destroy();
    expect(document.activeElement).toBe(opener);
    expect(document.documentElement.hasAttribute('data-wf-scroll-lock')).toBe(false);
  });

  it('labels itself without a title, focuses what it is told to and updates in place', async () => {
    const { ui } = setup();
    const plainModal = ui.modal({ content: 'Just text', showClose: false, open: true });
    // open at creation; no title: a default name, the dialog itself takes the focus
    const dialog = within(plainModal.el).getByRole('dialog', { name: 'Dialog' });
    expect(document.activeElement).toBe(dialog);
    expect(within(dialog).queryByRole('button')).toBeNull();
    plainModal.update({ label: 'Passenger details' });
    await flush();
    expect(within(plainModal.el).getByRole('dialog', { name: 'Passenger details' })).toBe(dialog);
    plainModal.destroy();

    const form = ui.modal({
      title: 'Contact',
      content: ({ close }) => [
        h('label', { for: 'contact-email' }, 'Email'),
        h('input', { id: 'contact-email', type: 'email' }),
        h('button', { type: 'button', onClick: () => close('done') }, 'Skip'),
      ],
      actions: [{ label: 'Later' }, { label: 'Save', autofocus: true }],
    });
    form.open();
    // an action marked autofocus wins over the first field
    expect(document.activeElement).toBe(within(form.el).getByRole('button', { name: 'Save' }));
    form.close();
    form.update({ actions: [{ label: 'Save' }] });
    form.open();
    expect(document.activeElement).toBe(within(form.el).getByLabelText('Email'));
    form.close();
    form.update({ initialFocus: 'button[aria-label="Close dialog"]' });
    form.open();
    expect(document.activeElement).toBe(
      within(form.el).getByRole('button', { name: 'Close dialog' })
    );
    // the title changes while open, the same dialog element is kept
    const before = within(form.el).getByRole('dialog');
    form.update({ title: 'Contact details' });
    await flush();
    expect(within(form.el).getByRole('dialog', { name: 'Contact details' })).toBe(before);
    // content can close the dialog with its own reason
    const closed = vi.fn();
    form.on('close', closed);
    click(within(form.el).getByRole('button', { name: 'Skip' }));
    expect(closed).toHaveBeenCalledWith({ reason: 'done' });
  });

  it('works headless: state and actions without a DOM', () => {
    const { ui, client } = setup();
    const created = vi.spyOn(document, 'createElement');
    const onClose = vi.fn();
    const modal = ui.modal({ container: null, title: 'Headless', onClose });
    expect(modal.el).toBeNull();
    const seen = [];
    modal.subscribe((state) => seen.push(state.open));
    modal.actions.open();
    expect(client.store.getState().ui.dialogs).toEqual([
      { id: expect.any(String), kind: 'modal', title: 'Headless', size: 'md' },
    ]);
    modal.actions.close('escape');
    expect(seen).toEqual([true, false]);
    expect(onClose).toHaveBeenCalledWith('escape');
    expect(client.store.getState().ui.dialogs).toEqual([]);
    expect(created).not.toHaveBeenCalled();
    expect(document.documentElement.style.overflow).toBe('');
    expect(document.querySelector('[data-wf-portal]')).toBeNull();
  });

  it('renders in a container of the host when given one', () => {
    const { ui, container } = setup();
    const modal = ui.modal({ container, title: 'Inline', content: 'x', lockScroll: false });
    modal.open();
    expect(within(container).getByRole('dialog', { name: 'Inline' })).toBeTruthy();
    expect(document.documentElement.style.overflow).toBe('');
    expect(document.querySelector('[data-wf-portal]')).toBeNull();
  });

  it('destroyed while open leaves no node, listener, lock or state behind', () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const opener = hostButton();
    opener.focus();
    const tracker = trackListeners();
    const onClose = vi.fn();
    const modal = ui.modal({ title: 'Gone', content: 'x', actions: [{ label: 'OK' }], onClose });
    modal.open();
    expect(tracker.live().length).toBeGreaterThan(0);
    modal.destroy();
    expect(tracker.live()).toEqual([]);
    expect(portalOf().childNodes).toHaveLength(0);
    expect(document.documentElement.style.overflow).toBe('');
    expect(document.documentElement.hasAttribute('data-wf-scroll-lock')).toBe(false);
    expect(client.store.getState().ui.dialogs).toEqual([]);
    expect(document.activeElement).toBe(opener);
    expect(onClose).not.toHaveBeenCalled();
    expect(pendingTimers()).toBe(0);
    // the ui going away does the same for whatever is open
    const other = ui.modal({ title: 'Other', content: 'y' });
    other.open();
    ui.unmountAll();
    expect(other.destroyed).toBe(true);
    expect(document.documentElement.style.overflow).toBe('');
    expect(client.store.getState().ui.dialogs).toEqual([]);
  });

  it('keeps an overflow the host had set on the root element', () => {
    const { ui } = setup();
    document.documentElement.style.setProperty('overflow', 'scroll');
    const modal = ui.modal({ title: 'Lock', content: 'x' });
    modal.open();
    expect(document.documentElement.style.overflow).toBe('hidden');
    modal.close();
    expect(document.documentElement.style.overflow).toBe('scroll');
  });
});

// ── sheet ───────────────────────────────────────────────────────────────────────────────────────

describe('sheet', () => {
  it('is the same accessible dialog as a bottom sheet', () => {
    const { ui, client } = setup();
    const opener = hostButton('Filters');
    opener.focus();
    const sheet = ui.sheet({
      title: 'Filters',
      size: 'half',
      content: h('button', { type: 'button' }, 'Non-stop only'),
    });
    expect(sheet.name).toBe('sheet');
    sheet.open();
    const dialog = within(portalOf()).getByRole('dialog', { name: 'Filters' });
    expect(dialog.className).toBe('wf-sheet__dialog wf-sheet__dialog--size-half');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.querySelector('.wf-sheet__handle')?.getAttribute('aria-hidden')).toBe('true');
    expect(client.store.getState().ui.dialogs).toEqual([
      { id: expect.any(String), kind: 'sheet', title: 'Filters', size: 'half' },
    ]);
    expect(document.documentElement.style.overflow).toBe('hidden');
    expect(document.activeElement).toBe(
      within(dialog).getByRole('button', { name: 'Non-stop only' })
    );
    expectNoA11yBasics(document.body);
    click(/** @type {HTMLElement} */ (sheet.el.querySelector('.wf-sheet__backdrop')));
    expect(sheet.getState().open).toBe(false);
    expect(document.activeElement).toBe(opener);
    sheet.open();
    press(document.activeElement, 'Escape');
    expect(sheet.getState().open).toBe(false);
    expect(document.documentElement.style.overflow).toBe('');
  });
});

// ── confirm ─────────────────────────────────────────────────────────────────────────────────────

describe('confirm', () => {
  it('resolves true for the confirm button and removes itself', async () => {
    const { ui, client } = setup();
    const opener = hostButton('Cancel trip');
    opener.focus();
    const answer = ui.confirm({ title: 'Cancel this trip?', message: 'You will be refunded.' });
    const dialog = within(portalOf()).getByRole('alertdialog', { name: 'Cancel this trip?' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    // described by the message
    const described = document.getElementById(String(dialog.getAttribute('aria-describedby')));
    expect(described?.textContent).toBe('You will be refunded.');
    expect(dialog.className).toContain('wf-modal__dialog--confirm');
    expect(client.store.getState().ui.dialogs).toEqual([
      { id: expect.any(String), kind: 'confirm', title: 'Cancel this trip?', size: 'sm' },
    ]);
    // no close button; the confirm button has the focus
    expect(within(dialog).queryByRole('button', { name: 'Close dialog' })).toBeNull();
    const yes = within(dialog).getByRole('button', { name: 'Confirm' });
    expect(document.activeElement).toBe(yes);
    expectNoA11yBasics(document.body);
    click(yes);
    await expect(answer).resolves.toBe(true);
    expect(portalOf().childNodes).toHaveLength(0);
    expect(document.documentElement.style.overflow).toBe('');
    expect(client.store.getState().ui.dialogs).toEqual([]);
    expect(document.activeElement).toBe(opener);
  });

  it('resolves false for cancel, Escape and a ui that goes away; a backdrop click only when allowed', async () => {
    const { ui } = setup();
    const first = ui.confirm({
      title: 'Remove traveller?',
      confirmLabel: 'Remove',
      cancelLabel: 'Keep',
      danger: true,
    });
    const dialog = within(portalOf()).getByRole('alertdialog');
    // destructive: Cancel has the focus and the confirm button says so in its style
    const keep = within(dialog).getByRole('button', { name: 'Keep' });
    expect(document.activeElement).toBe(keep);
    expect(within(dialog).getByRole('button', { name: 'Remove' }).className).toContain(
      'wf-modal__action--danger'
    );
    click(keep);
    await expect(first).resolves.toBe(false);

    const second = ui.confirm({ title: 'Sure?' });
    click(/** @type {HTMLElement} */ (portalOf().querySelector('.wf-modal__backdrop')));
    expect(within(portalOf()).getByRole('alertdialog')).toBeTruthy();
    press(document.activeElement, 'Escape');
    await expect(second).resolves.toBe(false);

    const third = ui.confirm({ title: 'Sure?', closeOnBackdrop: true });
    click(/** @type {HTMLElement} */ (portalOf().querySelector('.wf-modal__backdrop')));
    await expect(third).resolves.toBe(false);

    const fourth = ui.confirm({ title: 'Still there?' });
    ui.unmountAll();
    await expect(fourth).resolves.toBe(false);
    expect(document.documentElement.style.overflow).toBe('');
  });
});

// ── toast ───────────────────────────────────────────────────────────────────────────────────────

describe('toast', () => {
  it('stacks in state ui.toasts and renders polite and assertive live regions by type', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const dismissInfo = ui.toast('Fare saved');
    ui.toast('Booking confirmed', { type: 'success' });
    ui.toast('Price went up', { type: 'warning' });
    ui.toast('Payment failed', { type: 'error' });
    expect(dismissInfo).toBeTypeOf('function');
    const toasts = () => client.store.getState().ui.toasts;
    expect(toasts()).toEqual([
      {
        id: expect.any(String),
        message: 'Fare saved',
        type: 'info',
        durationMs: 5000,
        action: null,
      },
      {
        id: expect.any(String),
        message: 'Booking confirmed',
        type: 'success',
        durationMs: 5000,
        action: null,
      },
      {
        id: expect.any(String),
        message: 'Price went up',
        type: 'warning',
        durationMs: 8000,
        action: null,
      },
      {
        id: expect.any(String),
        message: 'Payment failed',
        type: 'error',
        durationMs: 10000,
        action: null,
      },
    ]);
    expect(dismissInfo.id).toBe(toasts()[0].id);
    expect(new Set(toasts().map((t) => t.id)).size).toBe(4);
    await flush();

    const root = /** @type {HTMLElement} */ (portalOf().querySelector('[data-wf-builder="toast"]'));
    const polite = /** @type {HTMLElement} */ (root.querySelector('.wf-toast__stack--polite'));
    const assertive = /** @type {HTMLElement} */ (
      root.querySelector('.wf-toast__stack--assertive')
    );
    expect([polite.getAttribute('role'), polite.getAttribute('aria-live')]).toEqual([
      'status',
      'polite',
    ]);
    expect([assertive.getAttribute('role'), assertive.getAttribute('aria-live')]).toEqual([
      'alert',
      'assertive',
    ]);
    expect(
      Array.from(polite.children, (el) => el.querySelector('.wf-toast__message')?.textContent)
    ).toEqual(['Fare saved', 'Booking confirmed', 'Price went up']);
    expect(assertive.children).toHaveLength(1);
    expect(assertive.textContent).toContain('Payment failed');
    // the type is said in words, not by colour alone
    expect(assertive.textContent).toContain('Error:');
    expect(polite.children[1].className).toBe('wf-toast__item wf-toast__item--success');
    expectNoA11yBasics(document.body);

    // the returned function dismisses its toast, once
    dismissInfo();
    dismissInfo();
    expect(toasts().map((t) => t.message)).toEqual([
      'Booking confirmed',
      'Price went up',
      'Payment failed',
    ]);
    await flush();
    expect(polite.children).toHaveLength(2);
  });

  it('dismisses by itself after its duration, each type in its own time', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const messagesLeft = () => client.store.getState().ui.toasts.map((t) => t.message);
    const dismissed = vi.fn();
    ui.toast('Quick', { durationMs: 1000 });
    ui.toast('Default');
    ui.toast('Sticky', { durationMs: 0 });
    ui.toast('Broken', { type: 'error' });
    const root = /** @type {any} */ (portalOf().querySelector('[data-wf-builder="toast"]'));
    expect(vi.getTimerCount()).toBe(3);
    vi.advanceTimersByTime(999);
    expect(messagesLeft()).toEqual(['Quick', 'Default', 'Sticky', 'Broken']);
    vi.advanceTimersByTime(1);
    expect(messagesLeft()).toEqual(['Default', 'Sticky', 'Broken']);
    vi.advanceTimersByTime(4000);
    expect(messagesLeft()).toEqual(['Sticky', 'Broken']);
    vi.advanceTimersByTime(5000);
    expect(messagesLeft()).toEqual(['Sticky']);
    // a sticky toast has no timer at all
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(root.textContent).toContain('Sticky');
    expect(root.textContent).not.toContain('Broken');
    expect(dismissed).not.toHaveBeenCalled();
  });

  it('pauses its timers while the pointer or the focus is on the stack', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const count = () => client.store.getState().ui.toasts.length;
    ui.toast('Seat held', { durationMs: 5000, action: { label: 'Undo', onClick: () => false } });
    await settle();
    const region = /** @type {HTMLElement} */ (portalOf().querySelector('.wf-toast__region'));

    vi.advanceTimersByTime(3000);
    region.dispatchEvent(new MouseEvent('mouseenter'));
    expect(pendingTimers()).toBe(0);
    vi.advanceTimersByTime(60000);
    expect(count()).toBe(1);
    region.dispatchEvent(new MouseEvent('mouseleave'));
    // what was left of its time goes on
    vi.advanceTimersByTime(1999);
    expect(count()).toBe(1);

    // keyboard focus pauses as well; moving inside the stack keeps it paused
    const undo = within(region).getByRole('button', { name: 'Undo' });
    const dismiss = within(region).getByRole('button', { name: 'Dismiss' });
    undo.focus();
    vi.advanceTimersByTime(60000);
    expect(count()).toBe(1);
    dismiss.focus();
    vi.advanceTimersByTime(60000);
    expect(count()).toBe(1);
    // hovering and focused: leaving with the pointer alone does not resume
    region.dispatchEvent(new MouseEvent('mouseenter'));
    region.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(60000);
    expect(count()).toBe(1);
    dismiss.blur();
    vi.advanceTimersByTime(0);
    expect(count()).toBe(1);
    vi.advanceTimersByTime(5000);
    expect(count()).toBe(0);
    expect(pendingTimers()).toBe(0);
  });

  it('does not stay paused when the toast under the pointer or the focus goes away', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const count = () => client.store.getState().ui.toasts.length;
    ui.toast('Seat held', { durationMs: 0 });
    await settle();
    const region = /** @type {HTMLElement} */ (portalOf().querySelector('.wf-toast__region'));
    // the pointer is on the toast when its button removes it: no mouseleave ever follows
    region.dispatchEvent(new MouseEvent('mouseenter'));
    const dismiss = within(region).getByRole('button', { name: 'Dismiss' });
    dismiss.focus();
    click(dismiss);
    await settle();
    expect(count()).toBe(0);
    ui.toast('Saved', { durationMs: 1000 });
    await settle();
    expect(pendingTimers()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(count()).toBe(0);
  });

  it('waits while the page is hidden, and takes a duration no timer could', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const count = () => client.store.getState().ui.toasts.length;
    let visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(
      () => /** @type {any} */ (visibility)
    );
    const show = (state) => {
      visibility = state;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    ui.toast('Booked', { durationMs: 2000 });
    vi.advanceTimersByTime(1500);
    // a background tab: nobody reads it there, so its time stands still
    show('hidden');
    expect(pendingTimers()).toBe(0);
    vi.advanceTimersByTime(60000);
    expect(count()).toBe(1);
    // one shown meanwhile waits as well
    ui.toast('Ticketed', { durationMs: 1000 });
    expect(pendingTimers()).toBe(0);
    show('visible');
    vi.advanceTimersByTime(499);
    expect(count()).toBe(2);
    vi.advanceTimersByTime(1);
    expect(count()).toBe(1);
    vi.advanceTimersByTime(500);
    expect(count()).toBe(0);

    // longer than a timer can wait (it would fire at once): it stays
    ui.toast('Kept', { durationMs: 1e12 });
    vi.advanceTimersByTime(60000);
    expect(count()).toBe(1);
    expect(pendingTimers()).toBe(1);
  });

  it('offers an action, a dismiss button and Escape', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const undo = vi.fn();
    const keep = vi.fn(() => false);
    ui.toast('Traveller removed', { action: { label: 'Undo', onClick: undo } });
    ui.toast('Draft kept', { action: { label: 'Keep', onClick: keep } });
    ui.toast('Third');
    await flush();
    const root = /** @type {HTMLElement} */ (portalOf().querySelector('[data-wf-builder="toast"]'));
    // the callback lives in the stack, the state stays serialisable
    expect(client.store.getState().ui.toasts[0].action).toEqual({ label: 'Undo' });
    expect(JSON.parse(JSON.stringify(client.store.getState().ui.toasts))).toEqual(
      client.store.getState().ui.toasts
    );
    const left = () => client.store.getState().ui.toasts.map((t) => t.message);

    click(within(root).getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledTimes(1);
    expect(left()).toEqual(['Draft kept', 'Third']);
    await flush();
    // an action that returns false keeps its toast
    click(within(root).getByRole('button', { name: 'Keep' }));
    expect(keep).toHaveBeenCalledTimes(1);
    expect(left()).toEqual(['Draft kept', 'Third']);

    const buttons = within(root).getAllByRole('button', { name: 'Dismiss' });
    expect(buttons).toHaveLength(2);
    buttons[1].focus();
    press(buttons[1], 'Escape');
    expect(left()).toEqual(['Draft kept']);
    await flush();
    click(within(root).getByRole('button', { name: 'Dismiss' }));
    expect(left()).toEqual([]);
    await flush();
    expect(root.querySelectorAll('.wf-toast__item')).toHaveLength(0);
    // the dismissed toast took the focus with it: the stack is not left paused
    ui.toast('Next', { durationMs: 1000 });
    vi.advanceTimersByTime(1000);
    expect(left()).toEqual([]);
  });

  it('hands out the stack for hosts that draw or steer the toasts themselves', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const left = () => client.store.getState().ui.toasts.map((t) => t.message);
    const undo = vi.fn();
    const first = ui.toast('One', { durationMs: 1000, action: { label: 'Undo', onClick: undo } });
    const second = ui.toast('Two', { durationMs: 1000 });
    const { stack } = first;
    expect(second.stack).toBe(stack);
    expect(stack.name).toBe('toast');
    expect(stack.getState().toasts).toBe(client.store.getState().ui.toasts);
    // paused by the host: nothing times out until it resumes
    stack.actions.pause();
    expect(stack.getState().paused).toBe(true);
    vi.advanceTimersByTime(60000);
    expect(left()).toEqual(['One', 'Two']);
    stack.actions.resume();
    vi.advanceTimersByTime(999);
    expect(left()).toEqual(['One', 'Two']);
    stack.actions.activate(first.id);
    expect(undo).toHaveBeenCalledTimes(1);
    expect(left()).toEqual(['Two']);
    const seen = vi.fn();
    stack.on('dismiss', seen);
    stack.actions.dismiss(second.id, 'host');
    expect(seen).toHaveBeenCalledWith({ id: second.id, reason: 'host' });
    ui.toast('Three');
    ui.toast('Four');
    stack.actions.clear();
    expect(left()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);

    // the look of a toast is a partial
    ui.registerTemplate('toast', (data, el) =>
      el(
        'button',
        { type: 'button', class: 'host-toast', onClick: data.dismiss },
        `${data.type}: ${data.message}`
      )
    );
    ui.toast('Custom', { type: 'warning' });
    await settle();
    const custom = /** @type {HTMLElement} */ (portalOf().querySelector('.host-toast'));
    expect(custom.textContent).toBe('warning: Custom');
    expect(custom.parentElement?.className).toBe('wf-toast__item wf-toast__item--warning');
    click(custom);
    expect(left()).toEqual([]);
  });

  it('keeps at most five and follows what the store holds', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    for (let i = 1; i <= 7; i++) ui.toast(`Toast ${i}`);
    expect(client.store.getState().ui.toasts.map((t) => t.message)).toEqual([
      'Toast 3',
      'Toast 4',
      'Toast 5',
      'Toast 6',
      'Toast 7',
    ]);
    expect(vi.getTimerCount()).toBe(5);
    // a host (or a restored snapshot) writing the slice itself: shown and timed like any other
    client.store.set('ui', (s) => ({
      ...s,
      toasts: [
        { id: 'host-1', message: 'From the host', type: 'warning', durationMs: 2000, action: null },
      ],
    }));
    await flush();
    const root = /** @type {HTMLElement} */ (portalOf().querySelector('[data-wf-builder="toast"]'));
    expect(root.querySelectorAll('.wf-toast__item')).toHaveLength(1);
    expect(root.textContent).toContain('From the host');
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(client.store.getState().ui.toasts).toEqual([]);
  });

  it('leaves no timer, listener, node or state behind when the ui lets go', async () => {
    vi.useFakeTimers();
    const { ui, client } = setup();
    const tracker = trackListeners();
    const dismiss = ui.toast('One');
    ui.toast('Two', { type: 'error' });
    await flush();
    expect(vi.getTimerCount()).toBe(2);
    ui.unmountAll();
    expect(vi.getTimerCount()).toBe(0);
    expect(tracker.live()).toEqual([]);
    expect(portalOf().childNodes).toHaveLength(0);
    expect(client.store.getState().ui.toasts).toEqual([]);
    expect(() => dismiss()).not.toThrow();
    // the next toast starts a fresh stack
    ui.toast('Three');
    expect(client.store.getState().ui.toasts.map((t) => t.message)).toEqual(['Three']);
    expect(portalOf().querySelectorAll('[data-wf-builder="toast"]')).toHaveLength(1);
  });
});

// ── countdown ───────────────────────────────────────────────────────────────────────────────────

describe('countdown', () => {
  it('ticks once a second, warns once at warnAtMs and expires exactly once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-02T10:00:00Z'));
    const { ui, container } = setup();
    const onExpire = vi.fn();
    const onWarn = vi.fn();
    const ticks = [];
    const handle = ui.countdown(container, {
      until: '2026-11-02T10:01:05Z',
      warnAtMs: 60000,
      onExpire,
      onWarn,
    });
    handle.on('tick', (e) => ticks.push(e.remainingMs));
    const timer = within(container).getByRole('timer', { name: 'Time remaining' });
    expect(timer.textContent).toBe('01:05');
    expect(timer.querySelector('time')?.getAttribute('datetime')).toBe('PT0H1M5S');
    expect(handle.getState()).toMatchObject({ remainingMs: 65000, expired: false, warning: false });
    expect(handle.getValue()).toBe(65000);
    expect(vi.getTimerCount()).toBe(1);
    expectNoA11yBasics(container);

    vi.advanceTimersByTime(4000);
    await flush();
    expect(timer.textContent).toBe('01:01');
    expect(timer.className).toBe('wf-countdown__clock');
    expect(onWarn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    await flush();
    expect(handle.getState().warning).toBe(true);
    expect(timer.className).toBe('wf-countdown__clock wf-countdown__clock--warning');
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(onWarn).toHaveBeenCalledWith(60000);
    expect(document.querySelector('[data-wf-live="polite"]')?.textContent).toBe('Only 01:00 left');

    vi.advanceTimersByTime(59000);
    await flush();
    expect(timer.textContent).toBe('00:01');
    expect(onWarn).toHaveBeenCalledTimes(1);
    expect(onExpire).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    await flush();
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(handle.getState()).toMatchObject({ remainingMs: 0, expired: true, warning: false });
    expect(timer.textContent).toBe('Time is up');
    expect(timer.className).toBe('wf-countdown__clock wf-countdown__clock--expired');
    expect(document.querySelector('[data-wf-live="assertive"]')?.textContent).toBe('Time is up');
    // the interval stopped by itself; nothing fires again
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60000);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(ticks.slice(0, 3)).toEqual([64000, 63000, 62000]);
    expect(ticks[ticks.length - 1]).toBe(0);
    expectNoA11yBasics(container);
  });

  it('runs on the injectable clock and stops its timer on destroy', () => {
    vi.useFakeTimers();
    const { ui, container } = setup();
    let now = 1000;
    const onExpire = vi.fn();
    const handle = ui.countdown(container, {
      until: 11000,
      now: () => now,
      onExpire,
      format: (ms, parts) => `${parts.seconds}s (${ms})`,
    });
    expect(container.textContent).toBe('10s (10000)');
    now = 8500;
    vi.advanceTimersByTime(1000);
    handle.flush();
    // 2.5 s left on that clock: rounded up to the second for display
    expect(handle.getState().remainingMs).toBe(2500);
    expect(container.textContent).toBe('3s (2500)');
    const tracker = trackListeners();
    handle.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(tracker.live()).toEqual([]);
    expect(container.childNodes).toHaveLength(0);
    now = 20000;
    vi.advanceTimersByTime(5000);
    expect(onExpire).not.toHaveBeenCalled();
  });

  it('expires a deadline already passed in the next microtask, and starts over on update', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    const { ui, container } = setup();
    const onExpire = vi.fn();
    const handle = ui.countdown(container, { until: 5000, onExpire, expiredText: 'Offer expired' });
    // the caller holds the handle before onExpire runs
    expect(onExpire).not.toHaveBeenCalled();
    expect(handle.getState().expired).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await flush();
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('Offer expired');

    handle.update({ until: new Date(10000 + 3723000), format: 'clock' });
    await flush();
    expect(handle.getState()).toMatchObject({ remainingMs: 3723000, expired: false });
    expect(within(container).getByRole('timer').textContent).toBe('1:02:03');
    handle.update({ format: 'long' });
    await flush();
    expect(container.textContent).toBe('1 h 2 min 3 s');
    expect(vi.getTimerCount()).toBe(1);
    handle.restart(10000 + 2000);
    handle.update({ label: 'Hold expires in' });
    await flush();
    expect(within(container).getByRole('timer', { name: 'Hold expires in' }).textContent).toBe(
      '0 min 2 s'
    );
    vi.advanceTimersByTime(2000);
    await flush();
    expect(onExpire).toHaveBeenCalledTimes(2);
    handle.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drops an expiry that was due for a deadline it no longer counts to', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-20T10:00:00Z'));
    const { ui, container } = setup();
    const onExpire = vi.fn();
    const onWarn = vi.fn();
    const events = [];
    // created with a deadline that has passed, and given the real one in the same turn
    const handle = ui.countdown(container, {
      until: Date.now() - 1000,
      onExpire,
      onWarn,
      warnAtMs: 60000,
    });
    handle.on('expire', () => events.push('expire'));
    handle.update({ until: Date.now() + 5000, warnAtMs: 0 });
    await settle();
    expect(onExpire).not.toHaveBeenCalled();
    expect(onWarn).not.toHaveBeenCalled();
    expect(handle.getState()).toMatchObject({ expired: false, remainingMs: 5000 });
    vi.advanceTimersByTime(5000);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['expire']);

    // stopped before the microtask of a passed deadline: nothing is reported either
    const stopped = ui.countdown(null, { until: Date.now() - 1, onExpire });
    stopped.stop();
    await settle();
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('calls nothing after destroy, not even an expiry that was already due', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    const { ui, container } = setup();
    const onExpire = vi.fn();
    const onWarn = vi.fn();
    const late = ui.countdown(container, { until: 5000, onExpire });
    late.destroy();
    const soon = ui.countdown(container, { until: 10500, warnAtMs: 60000, onExpire, onWarn });
    soon.destroy();
    await flush(3);
    vi.advanceTimersByTime(5000);
    expect(onExpire).not.toHaveBeenCalled();
    expect(onWarn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(container.childNodes).toHaveLength(0);
    expect(document.querySelector('[data-wf-live] *')).toBeNull();
  });

  it('shows nothing without a deadline, an error state for a bad one, and works headless', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { ui, container } = setup();
    const idle = ui.countdown(container, {});
    expect(idle.el.textContent).toBe('');
    expect(vi.getTimerCount()).toBe(0);
    idle.destroy();

    const bad = ui.countdown(container, { until: 'not a date' });
    expect(bad.getState().error).not.toBeNull();
    expect(within(container).getByRole('alert').textContent).not.toContain('not a date');
    expect(vi.getTimerCount()).toBe(0);
    bad.update({ until: 3000 });
    await flush();
    expect(bad.getState().error).toBeNull();
    expect(within(container).getByRole('timer').textContent).toBe('00:03');
    bad.destroy();

    vi.setSystemTime(0);
    const created = vi.spyOn(document, 'createElement');
    const onExpire = vi.fn();
    const headless = ui.countdown(null, { until: 2000, warnAtMs: 1000, onExpire });
    const seen = [];
    headless.subscribe((state) => seen.push([state.remainingMs, state.warning, state.expired]));
    vi.advanceTimersByTime(2000);
    expect(seen).toEqual([
      [1000, true, false],
      [0, false, true],
    ]);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(headless.el).toBeNull();
    expect(created).not.toHaveBeenCalled();
    // a failing callback becomes the error state, once
    const failing = ui.countdown(null, {
      until: Date.now() + 3000,
      onExpire: () => {
        throw new ValidationError('boom', { issues: [] });
      },
    });
    const errors = vi.fn();
    failing.on('error', errors);
    vi.advanceTimersByTime(5000);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(failing.getState().error?.source).toBe('timer');
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ── tabs ────────────────────────────────────────────────────────────────────────────────────────

describe('tabs', () => {
  const ITEMS = [
    { id: 'itinerary', label: 'Itinerary', content: 'Flights' },
    { id: 'baggage', label: 'Baggage', content: () => h('p', null, 'One cabin bag'), badge: 2 },
    { id: 'rules', label: 'Fare rules', content: 'Non-refundable', disabled: true },
    { id: 'price', label: 'Price', content: 'Total' },
  ];

  it('follows the ARIA tabs pattern', () => {
    const { ui, container } = setup();
    const handle = ui.tabs(container, { items: ITEMS, active: 'baggage', label: 'Offer details' });
    const list = within(container).getByRole('tablist', { name: 'Offer details' });
    expect(list.getAttribute('aria-orientation')).toBe('horizontal');
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual([
      'Itinerary',
      'Baggage 2',
      'Fare rules',
      'Price',
    ]);
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false',
      'false',
    ]);
    // one tab stop: the selected tab
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['-1', '0', '-1', '-1']);
    expect(/** @type {HTMLButtonElement} */ (tabs[2]).disabled).toBe(true);
    // every tab controls a panel that is labelled by it; only the active one is shown and filled
    const panels = Array.from(container.querySelectorAll('[role="tabpanel"]'));
    expect(panels).toHaveLength(4);
    tabs.forEach((t, i) => {
      expect(t.getAttribute('aria-controls')).toBe(panels[i].id);
      expect(panels[i].getAttribute('aria-labelledby')).toBe(t.id);
    });
    expect(panels.map((p) => p.hasAttribute('hidden'))).toEqual([true, false, true, true]);
    expect(panels.map((p) => p.textContent)).toEqual(['', 'One cabin bag', '', '']);
    expect(within(container).getByRole('tabpanel', { name: 'Baggage 2' })).toBe(panels[1]);
    expect(handle.getValue()).toBe('baggage');
    expectNoA11yBasics(container);
  });

  it('moves with the arrow keys, Home and End, skipping disabled tabs', async () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    const changes = [];
    const handle = ui.tabs(container, { items: ITEMS, onChange, label: 'Offer details' });
    handle.on('change', (e) => changes.push(e.value));
    const tabs = within(container).getAllByRole('tab');
    expect(handle.getValue()).toBe('itinerary');
    tabs[0].focus();

    expect(press(tabs[0], 'ArrowRight').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(tabs[1]);
    expect(handle.getValue()).toBe('baggage');
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[1].getAttribute('tabindex')).toBe('0');
    expect(tabs[0].getAttribute('tabindex')).toBe('-1');
    // the disabled tab is skipped
    press(tabs[1], 'ArrowRight');
    expect(document.activeElement).toBe(tabs[3]);
    // and the ends wrap around
    press(tabs[3], 'ArrowRight');
    expect(document.activeElement).toBe(tabs[0]);
    press(tabs[0], 'ArrowLeft');
    expect(document.activeElement).toBe(tabs[3]);
    press(tabs[3], 'Home');
    expect(document.activeElement).toBe(tabs[0]);
    press(tabs[0], 'End');
    expect(document.activeElement).toBe(tabs[3]);
    expect(handle.getValue()).toBe('price');
    // other keys are left alone, and so is an arrow with a modifier (Alt + Left is "back")
    expect(press(tabs[3], 'ArrowDown').defaultPrevented).toBe(false);
    expect(press(tabs[3], 'a').defaultPrevented).toBe(false);
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey']) {
      expect(press(tabs[3], 'ArrowLeft', { [modifier]: true }).defaultPrevented).toBe(false);
    }
    expect(document.activeElement).toBe(tabs[3]);
    expect(handle.getValue()).toBe('price');
    expect(changes).toEqual(['baggage', 'price', 'itinerary', 'price', 'itinerary', 'price']);
    expect(onChange).toHaveBeenLastCalledWith('price', ITEMS[3]);
    expect(container.querySelectorAll('[role="tabpanel"]')[3].textContent).toBe('Total');

    // a click selects; the same tab again is not a change
    click(tabs[1]);
    click(tabs[1]);
    expect(onChange).toHaveBeenCalledTimes(7);
    click(tabs[2]);
    expect(handle.getValue()).toBe('baggage');
    await flush();
    expect(container.querySelectorAll('[role="tabpanel"]')[1].hasAttribute('hidden')).toBe(false);
  });

  it('swaps the arrows in right-to-left and uses Up / Down when vertical', () => {
    const { ui, container } = setup();
    ui.setDirection('rtl');
    const handle = ui.tabs(container, { items: ITEMS, label: 'Details' });
    const tabs = within(container).getAllByRole('tab');
    tabs[0].focus();
    press(tabs[0], 'ArrowLeft');
    expect(document.activeElement).toBe(tabs[1]);
    press(tabs[1], 'ArrowRight');
    expect(document.activeElement).toBe(tabs[0]);
    handle.destroy();

    const vertical = ui.tabs(container, {
      items: ITEMS,
      orientation: 'vertical',
      label: 'Details',
    });
    const list = within(container).getByRole('tablist');
    expect(list.getAttribute('aria-orientation')).toBe('vertical');
    const vtabs = within(container).getAllByRole('tab');
    vtabs[0].focus();
    expect(press(vtabs[0], 'ArrowRight').defaultPrevented).toBe(false);
    press(vtabs[0], 'ArrowDown');
    expect(document.activeElement).toBe(vtabs[1]);
    press(vtabs[1], 'ArrowUp');
    expect(document.activeElement).toBe(vtabs[0]);
    expect(vertical.getValue()).toBe('itinerary');
  });

  it('with manual activation the arrows only move the focus', () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    const handle = ui.tabs(container, { items: ITEMS, activation: 'manual', onChange, label: 'D' });
    const tabs = within(container).getAllByRole('tab');
    tabs[0].focus();
    press(tabs[0], 'ArrowRight');
    expect(document.activeElement).toBe(tabs[1]);
    expect(handle.getValue()).toBe('itinerary');
    expect(onChange).not.toHaveBeenCalled();
    press(tabs[1], 'Enter');
    expect(handle.getValue()).toBe('baggage');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('is a switcher without content, takes values and options, and works headless', async () => {
    const { ui, container } = setup();
    // nothing to switch between: nothing rendered
    const none = ui.tabs(container, { items: null });
    expect(none.el.querySelector('[role="tablist"]')).toBeNull();
    expect(none.getValue()).toBeNull();
    none.destroy();
    const handle = ui.tabs(container, {
      items: [
        { id: 'upcoming', label: 'Upcoming', controls: 'trips-panel' },
        { id: 'past', label: 'Past', controls: 'trips-panel' },
      ],
      active: 'nope',
      labelledBy: 'trips-title',
    });
    expect(container.querySelector('[role="tabpanel"]')).toBeNull();
    const tabs = within(container).getAllByRole('tab');
    expect(tabs[0].getAttribute('aria-controls')).toBe('trips-panel');
    // an unknown id falls back to the first tab
    expect(handle.getValue()).toBe('upcoming');
    const onChange = vi.fn();
    handle.on('change', onChange);
    handle.setValue('past');
    expect(handle.getValue()).toBe('past');
    expect(onChange).not.toHaveBeenCalled();
    handle.update({ active: 'upcoming' });
    expect(handle.getValue()).toBe('upcoming');
    // the active tab goes away with new items: the first one takes over
    handle.update({ items: [{ id: 'cancelled', label: 'Cancelled' }] });
    await flush();
    expect(handle.getValue()).toBe('cancelled');
    expect(within(container).getAllByRole('tab')).toHaveLength(1);
    const tracker = trackListeners();
    handle.destroy();
    expect(tracker.live()).toEqual([]);
    expect(container.childNodes).toHaveLength(0);

    const created = vi.spyOn(document, 'createElement');
    const headless = ui.tabs(null, { items: ITEMS, keepMounted: true });
    headless.actions.move('next');
    expect(headless.getState().active).toBe('baggage');
    headless.actions.move('next');
    expect(headless.getState().active).toBe('price');
    headless.actions.move('first');
    headless.select('rules');
    expect(headless.getValue()).toBe('itinerary');
    expect(created).not.toHaveBeenCalled();
  });
});

// ── stepper ─────────────────────────────────────────────────────────────────────────────────────

describe('stepper', () => {
  const STEPS = [
    { id: 'review', label: 'Review' },
    { id: 'travelers', label: 'Travellers', description: '2 adults' },
    { id: 'extras', label: 'Extras' },
    { id: 'payment', label: 'Payment' },
  ];

  it('marks the current step and tells completed and upcoming steps apart in text', () => {
    const { ui, container } = setup();
    const handle = ui.stepper(container, { steps: STEPS, current: 'extras' });
    const nav = within(container).getByRole('navigation', { name: 'Progress' });
    expect(nav.textContent).toContain('Step 3 of 4');
    const items = within(nav).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('aria-current'))).toEqual([null, null, 'step', null]);
    expect(items.map((li) => plain(li.textContent || ''))).toEqual([
      'Review (Completed)',
      'Travellers (Completed)2 adults',
      '3Extras',
      '4Payment (Not started)',
    ]);
    expect(items.map((li) => li.className)).toEqual([
      'wf-stepper__step wf-stepper__step--complete',
      'wf-stepper__step wf-stepper__step--complete',
      'wf-stepper__step wf-stepper__step--current',
      'wf-stepper__step wf-stepper__step--upcoming',
    ]);
    // not navigable without onNavigate: no buttons at all
    expect(within(nav).queryAllByRole('button')).toHaveLength(0);
    expect(handle.getValue()).toBe('extras');
    expect(handle.getState().current).toBe(2);
    expectNoA11yBasics(container);
  });

  it('lets the user go back to completed steps through onNavigate', async () => {
    const { ui, container } = setup();
    const onNavigate = vi.fn();
    const onChange = vi.fn();
    const handle = ui.stepper(container, {
      steps: STEPS,
      current: 2,
      onNavigate,
      label: 'Checkout',
    });
    handle.on('change', onChange);
    const nav = within(container).getByRole('navigation', { name: 'Checkout' });
    const buttons = within(nav).getAllByRole('button');
    expect(buttons.map((b) => plain(b.textContent || ''))).toEqual([
      'Review (Completed)',
      'Travellers (Completed)',
    ]);
    buttons[1].focus();
    press(buttons[1], 'Enter');
    expect(onNavigate).toHaveBeenCalledWith('travelers', 1);
    expect(onChange).toHaveBeenCalledWith({ value: 'travelers', index: 1 });
    expect(handle.getValue()).toBe('travelers');
    await flush();
    expect(within(nav).getAllByRole('listitem')[1].getAttribute('aria-current')).toBe('step');
    // a later step cannot be reached while the stepper is linear
    handle.go('payment');
    expect(handle.getValue()).toBe('travelers');

    // the host decides: false keeps the stepper where it is
    onNavigate.mockReturnValueOnce(false);
    handle.go('review');
    expect(onNavigate).toHaveBeenLastCalledWith('review', 0);
    expect(handle.getValue()).toBe('travelers');

    handle.update({ linear: false });
    await flush();
    expect(within(nav).getAllByRole('button')).toHaveLength(3);
    handle.go('payment');
    expect(handle.getValue()).toBe('payment');
    handle.update({ current: 'review' });
    expect(handle.getState().current).toBe(0);
    handle.setValue(3);
    expect(handle.getValue()).toBe('payment');
  });

  it('marks a vertical stepper on the list that lays the steps out', () => {
    const { ui, container } = setup();
    const handle = ui.stepper(container, { steps: STEPS, current: 1, orientation: 'vertical' });
    expect(within(container).getByRole('navigation').className).toBe(
      'wf-stepper__nav wf-stepper__nav--vertical'
    );
    expect(within(container).getByRole('list').className).toBe(
      'wf-stepper__list wf-stepper__list--vertical'
    );
    handle.update({ orientation: 'horizontal' });
    handle.flush();
    expect(within(container).getByRole('list').className).toBe('wf-stepper__list');
  });

  it('takes steps as plain strings and works headless', () => {
    const { ui, container } = setup();
    const empty = ui.stepper(container, { steps: [] });
    expect(empty.el.querySelector('nav')).toBeNull();
    const onNavigate = vi.fn();
    const headless = ui.stepper(null, { steps: ['review', 'pay'], current: 'pay', onNavigate });
    expect(headless.el).toBeNull();
    expect(headless.getValue()).toBe('pay');
    headless.actions.go('review');
    expect(onNavigate).toHaveBeenCalledWith('review', 0);
    expect(headless.getState().current).toBe(0);
  });
});

// ── accordion ───────────────────────────────────────────────────────────────────────────────────

describe('accordion', () => {
  const ITEMS = [
    { id: 'bags', title: 'Baggage', content: 'One cabin bag', open: true },
    { id: 'changes', title: 'Changes', content: () => h('p', null, 'From €50') },
    { id: 'refund', title: 'Refunds', content: 'Not refundable', disabled: true },
    { id: 'seats', title: 'Seats', content: 'From €9' },
  ];

  it('follows the ARIA accordion pattern', () => {
    const { ui, container } = setup();
    const handle = ui.accordion(container, { items: ITEMS, headingLevel: 4 });
    const headings = within(container).getAllByRole('heading', { level: 4 });
    expect(headings.map((el) => el.textContent)).toEqual([
      'Baggage',
      'Changes',
      'Refunds',
      'Seats',
    ]);
    const triggers = within(container).getAllByRole('button');
    expect(triggers.map((b) => b.getAttribute('aria-expanded'))).toEqual([
      'true',
      'false',
      'false',
      'false',
    ]);
    triggers.forEach((button) => {
      const panel = /** @type {HTMLElement} */ (
        document.getElementById(String(button.getAttribute('aria-controls')))
      );
      expect(panel.getAttribute('aria-labelledby')).toBe(button.id);
      expect(panel.getAttribute('role')).toBe('region');
      expect(panel.hasAttribute('hidden')).toBe(button.getAttribute('aria-expanded') !== 'true');
    });
    expect(within(container).getByRole('region', { name: 'Baggage' }).textContent).toBe(
      'One cabin bag'
    );
    expect(/** @type {HTMLButtonElement} */ (triggers[2]).disabled).toBe(true);
    expect(handle.getValue()).toEqual(['bags']);
    expectNoA11yBasics(container);
  });

  it('toggles with click, Enter and Space and moves between headers with the keyboard', async () => {
    const { ui, container } = setup();
    const onToggle = vi.fn();
    const onChange = vi.fn();
    const events = [];
    const handle = ui.accordion(container, { items: ITEMS, onToggle, onChange });
    handle.on('change', (e) => events.push(e));
    const triggers = within(container).getAllByRole('button');

    click(triggers[1]);
    expect(handle.getValue()).toEqual(['bags', 'changes']);
    expect(onToggle).toHaveBeenCalledWith('changes', true);
    expect(onChange).toHaveBeenCalledWith(['bags', 'changes']);
    expect(events).toEqual([{ value: ['bags', 'changes'], id: 'changes', expanded: true }]);
    await flush();
    expect(triggers[1].getAttribute('aria-expanded')).toBe('true');
    expect(within(container).getByRole('region', { name: 'Changes' }).textContent).toBe('From €50');

    press(triggers[0], 'Enter');
    expect(handle.getValue()).toEqual(['changes']);
    press(triggers[0], ' ');
    expect(handle.getValue()).toEqual(['changes', 'bags']);
    expect(onToggle).toHaveBeenLastCalledWith('bags', true);

    // Arrow Down / Up, Home and End move the focus (the disabled header is skipped, ends wrap)
    triggers[1].focus();
    expect(press(triggers[1], 'ArrowDown').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(triggers[3]);
    press(triggers[3], 'ArrowDown');
    expect(document.activeElement).toBe(triggers[0]);
    press(triggers[0], 'ArrowUp');
    expect(document.activeElement).toBe(triggers[3]);
    press(triggers[3], 'Home');
    expect(document.activeElement).toBe(triggers[0]);
    press(triggers[0], 'End');
    expect(document.activeElement).toBe(triggers[3]);
    expect(press(triggers[3], 'ArrowRight').defaultPrevented).toBe(false);
    expect(press(triggers[3], 'ArrowUp', { altKey: true }).defaultPrevented).toBe(false);
    expect(press(triggers[3], 'Home', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(triggers[3]);
    // moving the focus toggles nothing
    expect(handle.getValue()).toEqual(['changes', 'bags']);
  });

  it('opens one at a time with multiple: false, takes values and works headless', async () => {
    const { ui, container } = setup();
    const none = ui.accordion(container, {});
    expect(none.el.querySelector('.wf-accordion__list')).toBeNull();
    expect(none.getValue()).toEqual([]);
    none.destroy();
    const many = Array.from({ length: 7 }, (_, i) => ({
      id: `q${i}`,
      title: `Q${i}`,
      content: `A${i}`,
    }));
    const handle = ui.accordion(container, { items: many, multiple: false, keepMounted: true });
    // more than six panels: no region landmarks
    expect(container.querySelector('[role="region"]')).toBeNull();
    // keepMounted renders the content of closed panels (hidden)
    expect(container.querySelectorAll('.wf-accordion__panel')[3].textContent).toBe('A3');
    handle.toggle('q1');
    handle.toggle('q2');
    expect(handle.getValue()).toEqual(['q2']);
    handle.toggle('q2', true);
    expect(handle.getValue()).toEqual(['q2']);
    handle.toggle('q2', false);
    expect(handle.getValue()).toEqual([]);
    const onChange = vi.fn();
    handle.on('change', onChange);
    handle.setValue(['q3', 'q4', 'nope']);
    expect(handle.getValue()).toEqual(['q3']);
    expect(onChange).not.toHaveBeenCalled();
    handle.update({ items: many.slice(0, 2) });
    expect(handle.getValue()).toEqual([]);
    await flush();
    expect(within(container).getAllByRole('button')).toHaveLength(2);
    const tracker = trackListeners();
    handle.destroy();
    expect(tracker.live()).toEqual([]);

    const headless = ui.accordion(null, { items: ITEMS });
    headless.actions.toggle('refund');
    headless.actions.toggle('seats');
    expect(headless.getState().open).toEqual(['bags', 'seats']);
    expect(headless.el).toBeNull();
  });
});

// ── rangeSlider ─────────────────────────────────────────────────────────────────────────────────

describe('rangeSlider', () => {
  /** The two thumbs of a slider. */
  const thumbs = (container) =>
    /** @type {HTMLInputElement[]} */ (within(container).getAllByRole('slider'));

  it('renders two named sliders on one track with the fill between them', () => {
    const { ui, container } = setup();
    const handle = ui.rangeSlider(container, {
      min: 0,
      max: 1000,
      value: [200, 800],
      step: 50,
      label: 'Price',
      format: (v) => `€${v}`,
    });
    const group = within(container).getByRole('group', { name: 'Price' });
    const [low, high] = thumbs(group);
    expect(low.type).toBe('range');
    expect([low.min, low.max, low.step, low.value]).toEqual(['0', '1000', '50', '200']);
    expect([high.min, high.max, high.step, high.value]).toEqual(['0', '1000', '50', '800']);
    expect(low.getAttribute('aria-label')).toBe('Price, minimum');
    expect(high.getAttribute('aria-label')).toBe('Price, maximum');
    expect(low.getAttribute('aria-valuetext')).toBe('€200');
    expect(high.getAttribute('aria-valuetext')).toBe('€800');
    // the fill is computed geometry, in logical properties (it mirrors by itself in right-to-left)
    const fill = /** @type {HTMLElement} */ (container.querySelector('.wf-range-slider__fill'));
    expect(fill.style.getPropertyValue('inset-inline-start')).toBe('20%');
    expect(fill.style.getPropertyValue('inline-size')).toBe('60%');
    expect(container.querySelector('.wf-range-slider__values')?.textContent).toBe('€200\u2013€800');
    expect(handle.getValue()).toEqual([200, 800]);
    expect(handle.getState()).toMatchObject({ low: 200, high: 800 });
    expectNoA11yBasics(container);
  });

  it('is operable with the keyboard: arrows, PageUp / PageDown, Home / End', async () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    const handle = ui.rangeSlider(container, {
      min: 0,
      max: 100,
      value: [20, 60],
      step: 5,
      onChange,
    });
    const [low, high] = thumbs(container);
    expect(low.getAttribute('aria-label')).toBe('Minimum');
    expect(high.getAttribute('aria-label')).toBe('Maximum');
    low.focus();
    expect(press(low, 'ArrowRight').defaultPrevented).toBe(true);
    expect(handle.getValue()).toEqual([25, 60]);
    press(low, 'ArrowUp');
    expect(handle.getValue()).toEqual([30, 60]);
    press(low, 'ArrowLeft');
    press(low, 'ArrowDown');
    expect(handle.getValue()).toEqual([20, 60]);
    // a tenth of the range
    press(low, 'PageUp');
    expect(handle.getValue()).toEqual([30, 60]);
    press(low, 'PageDown');
    press(low, 'PageDown');
    expect(handle.getValue()).toEqual([10, 60]);
    press(low, 'Home');
    expect(handle.getValue()).toEqual([0, 60]);
    // End takes the low thumb as far as it may go: up to the high thumb
    press(low, 'End');
    expect(handle.getValue()).toEqual([60, 60]);
    press(high, 'End');
    expect(handle.getValue()).toEqual([60, 100]);
    press(high, 'Home');
    expect(handle.getValue()).toEqual([60, 60]);
    press(high, 'ArrowRight');
    expect(handle.getValue()).toEqual([60, 65]);
    await flush();
    expect(low.value).toBe('60');
    expect(high.value).toBe('65');
    expect(high.getAttribute('aria-valuetext')).toBe('65');
    expect(onChange).toHaveBeenLastCalledWith([60, 65]);
    // keys the slider does not handle are left to the browser, and so are modified ones
    expect(press(low, 'Tab').defaultPrevented).toBe(false);
    expect(press(low, 'ArrowRight', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(handle.getValue()).toEqual([60, 65]);
  });

  it('never lets the thumbs cross and reports only real changes', async () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    const changes = [];
    const handle = ui.rangeSlider(container, { min: 0, max: 10, value: [4, 5], onChange });
    handle.on('change', (e) => changes.push([e.thumb, e.value]));
    const [low, high] = thumbs(container);

    press(low, 'ArrowRight');
    expect(handle.getValue()).toEqual([5, 5]);
    expect(onChange).toHaveBeenCalledTimes(1);
    // at the other thumb: no move, no event
    press(low, 'ArrowRight');
    press(low, 'PageUp');
    press(low, 'End');
    press(high, 'ArrowLeft');
    press(high, 'Home');
    expect(handle.getValue()).toEqual([5, 5]);
    expect(onChange).toHaveBeenCalledTimes(1);
    // at the ends of the scale: the same
    press(high, 'End');
    press(high, 'ArrowRight');
    press(high, 'PageUp');
    expect(handle.getValue()).toEqual([5, 10]);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(changes).toEqual([
      ['low', [5, 5]],
      ['high', [5, 10]],
    ]);

    // dragging a thumb past the other one: it stops there, and the control shows it
    change(low, 9);
    expect(handle.getValue()).toEqual([9, 10]);
    change(low, 10);
    change(high, 2);
    expect(handle.getValue()).toEqual([10, 10]);
    expect(high.value).toBe('10');
    expect(onChange).toHaveBeenCalledTimes(4);
    await flush();
    // both at the far end: the low thumb is on top so it can be dragged back
    expect(low.className).toContain('wf-range-slider__input--top');

    // minGap keeps them apart
    handle.update({ minGap: 3, value: [2, 6] });
    expect(handle.getValue()).toEqual([2, 6]);
    press(low, 'End');
    expect(handle.getValue()).toEqual([3, 6]);
    press(high, 'Home');
    expect(handle.getValue()).toEqual([3, 6]);
  });

  it('swaps Left / Right in right-to-left; Up / Down keep their meaning', () => {
    const { ui, container } = setup();
    ui.setDirection('rtl');
    const handle = ui.rangeSlider(container, { min: 0, max: 10, value: [2, 8] });
    const [low] = thumbs(container);
    press(low, 'ArrowLeft');
    expect(handle.getValue()).toEqual([3, 8]);
    press(low, 'ArrowRight');
    press(low, 'ArrowRight');
    expect(handle.getValue()).toEqual([1, 8]);
    press(low, 'ArrowUp');
    expect(handle.getValue()).toEqual([2, 8]);
    press(low, 'ArrowDown');
    expect(handle.getValue()).toEqual([1, 8]);

    // a click on the track is measured from the right edge
    const track = /** @type {HTMLElement} */ (container.querySelector('.wf-range-slider__track'));
    track.getBoundingClientRect = () => /** @type {any} */ (rect(100, 0, 200, 20));
    track.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 260, button: 0 }));
    expect(handle.getValue()).toEqual([2, 8]);
  });

  it('moves the nearer thumb to a click on the track', () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    const handle = ui.rangeSlider(container, {
      min: 0,
      max: 100,
      value: [20, 80],
      step: 10,
      onChange,
    });
    const [low, high] = thumbs(container);
    const track = /** @type {HTMLElement} */ (container.querySelector('.wf-range-slider__track'));
    track.getBoundingClientRect = () => /** @type {any} */ (rect(100, 0, 200, 20));
    const down = (clientX, init = {}) =>
      track.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX, button: 0, ...init })
      );
    down(160); // 30 % of the track: nearer to the low thumb
    expect(handle.getValue()).toEqual([30, 80]);
    expect(document.activeElement).toBe(low);
    down(246); // 73 %: snapped to the step, nearer to the high thumb
    expect(handle.getValue()).toEqual([30, 70]);
    expect(document.activeElement).toBe(high);
    down(1000); // beyond the end: clamped
    expect(handle.getValue()).toEqual([30, 100]);
    // not the main button, or a press on a thumb itself: nothing
    down(110, { button: 2 });
    low.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 290, button: 0 }));
    expect(handle.getValue()).toEqual([30, 100]);
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it('normalises values and options, moves silently through setValue and works headless', async () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    const handle = ui.rangeSlider(container, {
      min: 0,
      max: 1,
      step: 0.1,
      value: [0.72, 0.18],
      onChange,
    });
    // swapped and off the grid: ordered and snapped, without floating-point dust
    expect(handle.getValue()).toEqual([0.2, 0.7]);
    press(thumbs(container)[0], 'ArrowRight');
    expect(handle.getValue()).toEqual([0.3, 0.7]);
    handle.setValue([0.5, 5]);
    expect(handle.getValue()).toEqual([0.5, 1]);
    expect(onChange).toHaveBeenCalledTimes(1);
    // new bounds: what is selected is fitted to them
    handle.update({ min: 0, max: 10, step: 1 });
    expect(handle.getValue()).toEqual([1, 1]);
    // taking the value away selects the whole range
    handle.update({ value: undefined });
    expect(handle.getValue()).toEqual([0, 10]);
    handle.update({ value: [3, 7], disabled: true });
    await flush();
    const [low, high] = thumbs(container);
    expect(low.disabled && high.disabled).toBe(true);
    press(low, 'ArrowRight');
    handle.move('high', 9);
    expect(handle.getValue()).toEqual([3, 7]);
    const tracker = trackListeners();
    handle.destroy();
    expect(tracker.live()).toEqual([]);
    expect(container.childNodes).toHaveLength(0);

    const created = vi.spyOn(document, 'createElement');
    const headless = ui.rangeSlider(null, {
      min: 0,
      max: 24,
      value: [6, 18],
      pageStep: 6,
      onChange,
    });
    expect(headless.actions.nudge('low', 'PageUp')).toBe(true);
    expect(headless.actions.nudge('high', 'PageDown')).toBe(true);
    expect(headless.actions.nudge('high', 'Enter')).toBe(false);
    expect(headless.getState()).toMatchObject({ low: 12, high: 12 });
    expect(headless.actions.move('low', 20)).toBe(12);
    expect(onChange).toHaveBeenLastCalledWith([12, 12]);
    expect(created).not.toHaveBeenCalled();
    // no values given: the whole range; a degenerate range still works
    expect(ui.rangeSlider(null, { min: 5, max: 5 }).getValue()).toEqual([5, 6]);
    expect(ui.rangeSlider(null, {}).getValue()).toEqual([0, 100]);
  });
});

// ── pagination ──────────────────────────────────────────────────────────────────────────────────

describe('pagination', () => {
  /** What the list shows, e.g. `1 … 4 [5] 6 … 20`. */
  const shown = (container) =>
    Array.from(container.querySelectorAll('.wf-pagination__list > li'))
      .slice(1, -1)
      .map((li) => {
        const button = li.querySelector('button');
        if (!button) return li.textContent;
        return button.getAttribute('aria-current') === 'page'
          ? `[${button.textContent}]`
          : button.textContent;
      })
      .join(' ');

  it('renders a nav with the pages around the current one', async () => {
    const { ui, container } = setup();
    const handle = ui.pagination(container, { page: 5, pageCount: 20 });
    const nav = within(container).getByRole('navigation', { name: 'Pagination' });
    expect(shown(container)).toBe('1 \u2026 4 [5] 6 \u2026 20');
    const current = within(nav).getByRole('button', { name: 'Page 5' });
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(within(nav).getByRole('button', { name: 'Previous page' })).toBeTruthy();
    expect(within(nav).getByRole('button', { name: 'Next page' })).toBeTruthy();
    // the ellipsis is not read out
    expect(container.querySelector('.wf-pagination__gap')?.getAttribute('aria-hidden')).toBe(
      'true'
    );
    expectNoA11yBasics(container);

    handle.setValue(1);
    await flush();
    expect(shown(container)).toBe('[1] 2 \u2026 20');
    handle.setValue(3);
    await flush();
    // a gap of a single page shows the page
    expect(shown(container)).toBe('1 2 [3] 4 \u2026 20');
    handle.setValue(20);
    await flush();
    expect(shown(container)).toBe('1 \u2026 19 [20]');
    handle.update({ siblings: 2, boundaries: 2, page: 10 });
    await flush();
    expect(shown(container)).toBe('1 2 \u2026 8 9 [10] 11 12 \u2026 19 20');
    handle.update({ pageCount: 3 });
    await flush();
    expect(handle.getValue()).toBe(3);
    expect(shown(container)).toBe('1 2 [3]');
    // nothing to page through: nothing rendered
    handle.update({ pageCount: 1 });
    await flush();
    expect(container.querySelector('nav')).toBeNull();
    expect(handle.getValue()).toBe(1);
  });

  it('moves with its buttons, announces the page and stops at the ends', async () => {
    const { ui, container } = setup();
    const onChange = vi.fn();
    const changes = [];
    const handle = ui.pagination(container, { page: 1, pageCount: 3, onChange });
    handle.on('change', (e) => changes.push(e.value));
    const button = (name) => within(container).getByRole('button', { name });
    // at the first page "previous" is disabled for assistive technology but keeps the focus
    expect(button('Previous page').getAttribute('aria-disabled')).toBe('true');
    expect(button('Next page').hasAttribute('aria-disabled')).toBe(false);
    click(button('Previous page'));
    expect(onChange).not.toHaveBeenCalled();

    button('Next page').focus();
    press(button('Next page'), 'Enter');
    expect(handle.getValue()).toBe(2);
    expect(onChange).toHaveBeenCalledWith(2);
    expect(document.querySelector('[data-wf-live="polite"]')?.textContent).toBe('Page 2 of 3');
    await flush();
    expect(button('Page 2').getAttribute('aria-current')).toBe('page');
    click(button('Next page'));
    await flush();
    expect(handle.getValue()).toBe(3);
    expect(button('Next page').getAttribute('aria-disabled')).toBe('true');
    // the button that was used still has the focus at the last page
    expect(document.activeElement).toBe(button('Next page'));
    click(button('Next page'));
    click(button('Page 3'));
    expect(onChange).toHaveBeenCalledTimes(2);
    click(button('Page 1'));
    expect(changes).toEqual([2, 3, 1]);

    handle.update({ disabled: true });
    await flush();
    click(button('Page 2'));
    expect(handle.getValue()).toBe(1);
    const tracker = trackListeners();
    handle.destroy();
    expect(tracker.live()).toEqual([]);
    expect(container.childNodes).toHaveLength(0);
  });

  it('works headless and keeps the page inside the range', () => {
    const { ui } = setup();
    const onChange = vi.fn();
    const handle = ui.pagination(null, { page: 99, pageCount: 4, onChange });
    expect(handle.el).toBeNull();
    expect(handle.getValue()).toBe(4);
    handle.actions.next();
    handle.actions.prev();
    handle.actions.go(-3);
    handle.go(2.7);
    expect(handle.getState().page).toBe(2);
    expect(onChange.mock.calls).toEqual([[3], [1], [2]]);
  });
});

// ── infiniteScroll ──────────────────────────────────────────────────────────────────────────────

describe('pagination limits', () => {
  it('never renders a button per page of a huge result, whatever the options ask for', () => {
    const { ui, container } = setup();
    const handle = ui.pagination(container, {
      page: 500000,
      pageCount: 1e9,
      siblings: 1e9,
      boundaries: Infinity,
    });
    expect(handle.getState().error).toBeNull();
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBeGreaterThan(100);
    expect(buttons.length).toBeLessThan(250);
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe(
      ui.fmt.number(500000)
    );
    expect(container.querySelectorAll('.wf-pagination__gap')).toHaveLength(2);
  });
});

describe('infiniteScroll', () => {
  /** Lay the sentinels out at `top` (jsdom has no layout). */
  function layout(top) {
    const state = { top };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      return /** @type {any} */ (
        this.getAttribute('data-wf-builder') === 'infinite-scroll'
          ? rect(0, state.top, 300, 40)
          : rect(0, 0, 0, 0)
      );
    });
    return state;
  }

  it('falls back to scroll events when there is no IntersectionObserver', async () => {
    vi.useFakeTimers();
    expect(/** @type {any} */ (window).IntersectionObserver).toBeUndefined();
    const { ui, container } = setup();
    const page = layout(5000);
    /** @type {Array<(value: unknown) => void>} */
    const pending = [];
    const onMore = vi.fn(() => new Promise((resolve) => pending.push(resolve)));
    const tracker = trackListeners();
    const handle = ui.infiniteScroll(container, { onMore, threshold: 300 });
    expect(handle.el.parentNode).toBe(container);
    expect(tracker.live().sort()).toEqual(['click', 'resize', 'scroll']);
    // far below the viewport (768 px high): nothing yet
    expect(onMore).not.toHaveBeenCalled();
    expect(within(container).getByRole('button', { name: 'Load more' })).toBeTruthy();
    expectNoA11yBasics(container);

    // scrolled to within the threshold: checked once per frame, however many events
    page.top = 768 + 300;
    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(new Event('scroll'));
    expect(onMore).not.toHaveBeenCalled();
    vi.advanceTimersToNextFrame();
    expect(onMore).toHaveBeenCalledTimes(1);
    expect(handle.getState()).toMatchObject({ loading: true, busy: true, done: false });
    await settle();
    expect(within(container).getByRole('status').textContent).toContain('Loading');
    expect(handle.el.getAttribute('aria-busy')).toBe('true');
    expect(
      /** @type {HTMLButtonElement} */ (
        within(container).getByRole('button', { name: 'Load more' })
      ).disabled
    ).toBe(true);
    // nothing else is asked for while a load is pending
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
    handle.load();
    expect(onMore).toHaveBeenCalledTimes(1);

    // loaded, and the sentinel is still near: asked again a frame later, not in the same turn
    pending[0](undefined);
    await settle();
    expect(handle.getState().loading).toBe(false);
    expect(onMore).toHaveBeenCalledTimes(1);
    vi.advanceTimersToNextFrame();
    expect(onMore).toHaveBeenCalledTimes(2);
    // the new content pushed the sentinel away: no further load
    page.top = 9000;
    pending[1](undefined);
    await settle();
    vi.advanceTimersToNextFrame();
    expect(onMore).toHaveBeenCalledTimes(2);

    // a resize counts too; resolving false ends the list
    page.top = 100;
    window.dispatchEvent(new Event('resize'));
    vi.advanceTimersToNextFrame();
    expect(onMore).toHaveBeenCalledTimes(3);
    pending[2](false);
    await settle();
    expect(handle.getState().done).toBe(true);
    expect(within(container).queryByRole('button')).toBeNull();
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
    expect(onMore).toHaveBeenCalledTimes(3);

    handle.destroy();
    expect(tracker.live()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(container.childNodes).toHaveLength(0);
  });

  it('loads at once when the sentinel starts near, and never while it is not laid out', async () => {
    vi.useFakeTimers();
    const { ui, container } = setup();
    const hiddenMore = vi.fn();
    // jsdom lays nothing out: an all-zero box is "hidden", not "at the top of the page"
    const hidden = ui.infiniteScroll(container, { onMore: hiddenMore });
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
    expect(hiddenMore).not.toHaveBeenCalled();
    hidden.destroy();

    layout(200);
    const onMore = vi.fn().mockResolvedValue(false);
    const handle = ui.infiniteScroll(container, { onMore, endText: 'That is all' });
    expect(onMore).toHaveBeenCalledTimes(1);
    await settle();
    expect(handle.getState().done).toBe(true);
    expect(container.textContent).toBe('That is all');
    // more arrived (a new search): the host says so
    onMore.mockResolvedValue(undefined);
    handle.update({ hasMore: true });
    expect(handle.getState().done).toBe(false);
    vi.advanceTimersToNextFrame();
    expect(onMore).toHaveBeenCalledTimes(2);
    handle.update({ hasMore: false });
    await settle();
    expect(handle.getState().done).toBe(true);
    handle.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows a failure, stops loading by itself and tries again from the button', async () => {
    vi.useFakeTimers();
    const { ui, container } = setup();
    layout(100);
    const onMore = vi.fn().mockRejectedValue(new NetworkError('ETIMEDOUT'));
    const errors = vi.fn();
    const handle = ui.infiniteScroll(container, { onMore });
    handle.on('error', errors);
    await settle();
    expect(onMore).toHaveBeenCalledTimes(1);
    expect(handle.getState()).toMatchObject({ loading: false, failed: true, busy: false });
    expect(errors).toHaveBeenCalledTimes(1);
    const alert = within(container).getByRole('alert');
    expect(alert.textContent).toContain('Connection problem');
    expect(container.textContent).not.toContain('ETIMEDOUT');
    expectNoA11yBasics(container);
    // no automatic retry, however near the sentinel is
    window.dispatchEvent(new Event('scroll'));
    vi.advanceTimersToNextFrame();
    vi.advanceTimersByTime(5000);
    expect(onMore).toHaveBeenCalledTimes(1);

    onMore.mockResolvedValue(false);
    const retry = within(container).getByRole('button', { name: 'Try again' });
    retry.focus();
    press(retry, 'Enter');
    expect(onMore).toHaveBeenCalledTimes(2);
    expect(handle.getState().error).toBeNull();
    await settle();
    expect(handle.getState()).toMatchObject({ failed: false, done: true });
  });

  it('watches the sentinel with an IntersectionObserver where there is one', async () => {
    vi.useFakeTimers();
    /** @type {any[]} */
    const observers = [];
    class FakeObserver {
      constructor(callback, options) {
        this.callback = callback;
        this.options = options;
        this.observed = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(el) {
        this.observed.push(el);
      }
      unobserve(el) {
        this.observed = this.observed.filter((entry) => entry !== el);
      }
      disconnect() {
        this.disconnected = true;
        this.observed = [];
      }
    }
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const { ui, container } = setup();
    const scroller = document.createElement('div');
    container.appendChild(scroller);
    const onMore = vi.fn().mockResolvedValue(undefined);
    const tracker = trackListeners();
    const handle = ui.infiniteScroll(scroller, { onMore, threshold: 120, root: scroller });
    expect(observers).toHaveLength(1);
    const observer = observers[0];
    expect(observer.options).toEqual({ root: scroller, rootMargin: '0px 0px 120px 0px' });
    expect(observer.observed).toEqual([handle.el]);
    // no scroll listeners in this mode
    expect(tracker.live()).toEqual(['click']);
    expect(onMore).not.toHaveBeenCalled();

    observer.callback([{ isIntersecting: false, target: handle.el }]);
    expect(onMore).not.toHaveBeenCalled();
    observer.callback([{ isIntersecting: true, target: handle.el }]);
    observer.callback([{ isIntersecting: true, target: handle.el }]);
    expect(onMore).toHaveBeenCalledTimes(1);
    const watch = vi.spyOn(observer, 'observe');
    await settle();
    // observed afresh after a load, so a sentinel that is still in view reports again
    expect(watch).toHaveBeenCalledWith(handle.el);
    expect(observer.observed).toEqual([handle.el]);

    handle.update({ disabled: true });
    observer.callback([{ isIntersecting: true, target: handle.el }]);
    expect(onMore).toHaveBeenCalledTimes(1);
    handle.destroy();
    expect(observer.disconnected).toBe(true);
    expect(tracker.live()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('watches with a new observer when the root or the threshold changes', async () => {
    /** @type {any[]} */
    const observers = [];
    class FakeObserver {
      constructor(callback, options) {
        this.callback = callback;
        this.options = options;
        this.observed = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(el) {
        this.observed.push(el);
      }
      unobserve() {}
      disconnect() {
        this.disconnected = true;
        this.observed = [];
      }
    }
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    const { ui, container } = setup();
    const scroller = document.createElement('div');
    container.appendChild(scroller);
    const onMore = vi.fn().mockResolvedValue(undefined);
    const handle = ui.infiniteScroll(container, { onMore, threshold: 100 });
    expect(observers).toHaveLength(1);
    expect(observers[0].options).toEqual({ root: null, rootMargin: '0px 0px 100px 0px' });

    handle.update({ threshold: 400 });
    expect(observers).toHaveLength(2);
    expect(observers[0].disconnected).toBe(true);
    expect(observers[1].options).toEqual({ root: null, rootMargin: '0px 0px 400px 0px' });
    expect(observers[1].observed).toEqual([handle.el]);
    handle.update({ root: scroller });
    expect(observers).toHaveLength(3);
    expect(observers[1].disconnected).toBe(true);
    expect(observers[2].options).toEqual({ root: scroller, rootMargin: '0px 0px 400px 0px' });
    // an option that is not the observer's makes no new one
    handle.update({ endText: 'That is all' });
    handle.update({ threshold: 400 });
    expect(observers).toHaveLength(3);
    // the one that is left is the one that loads
    observers[0].callback([{ isIntersecting: true }]);
    observers[2].callback([{ isIntersecting: true }]);
    expect(onMore).toHaveBeenCalledTimes(1);
    await settle();

    handle.destroy();
    expect(observers.map((o) => o.disconnected)).toEqual([true, true, true]);
  });

  it('works headless: load, reset and the state', async () => {
    const { ui } = setup();
    const onMore = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(false);
    const handle = ui.infiniteScroll(null, { onMore, showButton: false });
    expect(handle.el).toBeNull();
    const seen = [];
    handle.subscribe((state) => seen.push(state.loading));
    await handle.actions.load();
    await handle.actions.load();
    expect(handle.getState()).toMatchObject({ loading: false, done: true });
    await handle.actions.load();
    expect(onMore).toHaveBeenCalledTimes(2);
    handle.actions.reset();
    expect(handle.getState().done).toBe(false);
    expect(seen.filter(Boolean).length).toBeGreaterThan(0);
  });
});

// ── skeleton, loadingOverlay ────────────────────────────────────────────────────────────────────

describe('skeleton', () => {
  it('renders n placeholders of a kind behind one loading status', () => {
    const { ui } = setup();
    const box = mountAtom(ui, ui.skeleton('row', 3));
    const status = within(box).getByRole('status');
    expect(status.className).toBe('wf-skeleton wf-skeleton--row');
    expect(status.getAttribute('aria-busy')).toBe('true');
    expect(status.textContent).toBe('Loading, please wait');
    const items = Array.from(status.querySelectorAll('.wf-skeleton__item'));
    expect(items).toHaveLength(3);
    expect(items.every((item) => item.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(items[0].className).toBe('wf-skeleton__item wf-skeleton__item--row');
    expect(Array.from(items[0].children, (bone) => bone.className.split('--')[1])).toEqual([
      'avatar',
      'line',
      'line',
    ]);
    expectNoA11yBasics(box);

    const count = (kind, n) => {
      const el = mountAtom(ui, ui.skeleton(kind, n));
      return [
        el.querySelectorAll('.wf-skeleton__item').length,
        el.querySelectorAll('.wf-skeleton__bone').length,
      ];
    };
    expect(count('card')).toEqual([1, 5]);
    expect(count('form', 2)).toEqual([2, 4]);
    expect(count('seatmap', 1)).toEqual([1, 24]);
    // an unknown kind is a card; the count is kept sane
    expect(mountAtom(ui, ui.skeleton('nope', -5)).firstElementChild?.className).toBe(
      'wf-skeleton wf-skeleton--card'
    );
    expect(count('row', 1000)[0]).toBe(50);
  });
});

describe('loadingOverlay', () => {
  it('covers a container and takes the cover away again', async () => {
    const { ui, container } = setup();
    container.className = 'results';
    const handle = ui.loadingOverlay(container, true);
    expect(handle?.el?.parentNode).toBe(container);
    expect(container.getAttribute('aria-busy')).toBe('true');
    expect(container.className).toBe('results wf-loading-overlay-host');
    const status = within(container).getByRole('status');
    expect(status.textContent).toBe('Loading\u2026');
    expectNoA11yBasics(container);
    // one overlay per container: on twice is the same handle, with a new text when given
    expect(ui.loadingOverlay(container, { label: 'Searching flights' })).toBe(handle);
    await flush();
    expect(within(container).getByRole('status').textContent).toBe('Searching flights');
    expect(container.querySelectorAll('[data-wf-builder="loading-overlay"]')).toHaveLength(1);

    expect(ui.loadingOverlay(container, false)).toBeNull();
    expect(handle?.destroyed).toBe(true);
    expect(container.hasAttribute('aria-busy')).toBe(false);
    expect(container.className).toBe('results');
    expect(container.childNodes).toHaveLength(0);
    // off when nothing is on is fine; on again makes a new one
    expect(ui.loadingOverlay(container, false)).toBeNull();
    const again = ui.loadingOverlay(container);
    expect(again).not.toBe(handle);
    // a container that was busy before stays busy afterwards
    again?.destroy();
    container.setAttribute('aria-busy', 'true');
    ui.loadingOverlay(container, { on: true });
    ui.loadingOverlay(container, { on: false });
    expect(container.getAttribute('aria-busy')).toBe('true');
    // the ui going away uncovers everything
    container.removeAttribute('aria-busy');
    container.removeAttribute('class');
    ui.loadingOverlay(container);
    ui.unmountAll();
    expect(container.hasAttribute('aria-busy')).toBe(false);
    expect(container.hasAttribute('class')).toBe(false);
  });

  it('takes a selector and works headless', () => {
    const { ui, container } = setup();
    container.id = 'results';
    const handle = ui.loadingOverlay('#results');
    expect(handle?.el?.parentNode).toBe(container);
    expect(() => ui.loadingOverlay('#nope')).toThrow(ValidationError);
    const headless = ui.loadingOverlay(null);
    expect(headless?.el).toBeNull();
    expect(headless?.getState().on).toBe(true);
    expect(ui.loadingOverlay(null, false)).toBeNull();
  });
});

// ── emptyState, errorState ──────────────────────────────────────────────────────────────────────

describe('emptyState', () => {
  it('renders icon, title, text and one action', () => {
    const { ui } = setup();
    const onClick = vi.fn();
    const box = mountAtom(
      ui,
      ui.emptyState({
        icon: 'search',
        title: 'No flights found',
        text: 'Try other dates.',
        action: { label: 'Change dates', onClick },
      })
    );
    const root = /** @type {HTMLElement} */ (box.querySelector('.wf-empty-state'));
    expect(within(root).getByRole('heading', { name: 'No flights found', level: 3 })).toBeTruthy();
    expect(root.querySelector('p')?.textContent).toBe('Try other dates.');
    // the icon is decoration
    expect(root.querySelector('.wf-empty-state__icon')?.getAttribute('aria-hidden')).toBe('true');
    expect(root.querySelector('svg')?.getAttribute('class')).toContain('wf-icon--search');
    const button = within(root).getByRole('button', { name: 'Change dates' });
    expect(button.className).toBe('wf-empty-state__action wf-empty-state__action--primary');
    click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expectNoA11yBasics(box);
  });

  it('takes a link, its own nodes and a host partial', () => {
    const { ui } = setup();
    const box = mountAtom(
      ui,
      ui.emptyState({
        icon: h('img', { src: 'https://cdn.example/plane.png', alt: '' }),
        title: 'No trips yet',
        headingLevel: 2,
        action: { label: 'Search flights', href: '/flights', variant: 'secondary' },
      })
    );
    expect(within(box).getByRole('heading', { level: 2 }).textContent).toBe('No trips yet');
    const link = within(box).getByRole('link', { name: 'Search flights' });
    expect(link.getAttribute('href')).toBe('/flights');
    expect(link.className).toContain('wf-empty-state__action--secondary');
    expect(box.querySelector('img')?.getAttribute('src')).toBe('https://cdn.example/plane.png');
    // a javascript: URL never reaches the DOM
    const unsafe = mountAtom(
      ui,
      ui.emptyState({ action: { label: 'Go', href: 'javascript:alert(1)' } })
    );
    expect(unsafe.querySelector('a')).toBeNull();
    expect(within(unsafe).getByRole('button', { name: 'Go' }).hasAttribute('href')).toBe(false);
    // not even the virtual node carries it (a host may render that itself)
    for (const href of ['javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,x']) {
      const vnode = /** @type {any} */ (ui.emptyState({ action: { label: 'Go', href } }));
      expect(JSON.stringify(vnode)).not.toContain('script:');
      expect(JSON.stringify(vnode)).not.toContain('data:');
    }
    expect(
      mountAtom(ui, ui.emptyState({ action: { label: 'Mail', href: 'mailto:help@ota.com' } }))
        .querySelector('a')
        ?.getAttribute('href')
    ).toBe('mailto:help@ota.com');
    // only what is given is rendered
    expect(
      mountAtom(ui, ui.emptyState({ title: 'Just this' })).querySelector('.wf-empty-state')
        ?.children
    ).toHaveLength(1);

    ui.registerTemplate('emptyState', (o, el) =>
      el('p', { class: 'host-empty' }, `Host: ${o.title}`)
    );
    expect(mountAtom(ui, ui.emptyState({ title: 'Nothing' })).textContent).toBe('Host: Nothing');
  });
});

describe('errorState', () => {
  it('shows the user-safe copy of the error, never its own text', () => {
    const { ui } = setup();
    const retry = vi.fn();
    const box = mountAtom(
      ui,
      ui.errorState(new NetworkError('getaddrinfo ENOTFOUND api.ota.com'), { retry })
    );
    const alert = within(box).getByRole('alert');
    expect(alert.className).toBe('wf-error-state');
    expect(within(alert).getByRole('heading', { level: 3 }).textContent).toBe('Connection problem');
    expect(alert.textContent).not.toContain('ENOTFOUND');
    expect(alert.querySelector('p')?.textContent?.length).toBeGreaterThan(10);
    // retryable and a retry was given: the button is there
    const button = within(alert).getByRole('button', { name: 'Retry' });
    click(button);
    expect(retry).toHaveBeenCalledTimes(1);
    expectNoA11yBasics(box);
  });

  it('offers retry only for retryable errors', () => {
    const { ui } = setup();
    const retry = vi.fn();
    const buttons = (err, options) =>
      within(mountAtom(ui, ui.errorState(err, options))).queryAllByRole('button').length;
    expect(buttons(new NetworkError('down'), { retry })).toBe(1);
    expect(buttons(new ApiError('boom', { status: 503 }), { retry })).toBe(1);
    // retryable, but nothing to retry with
    expect(buttons(new NetworkError('down'), {})).toBe(0);
    // not retryable: validation, a 404, an unknown value, plain text
    expect(buttons(new ValidationError('bad', { issues: [] }), { retry })).toBe(0);
    expect(buttons(new ApiError('nope', { status: 404 }), { retry })).toBe(0);
    expect(buttons(new Error('secret detail'), { retry })).toBe(0);
    expect(buttons(null, { retry })).toBe(0);
    expect(buttons('The fare is no longer available.', { retry })).toBe(0);
    const text = mountAtom(ui, ui.errorState('The fare is no longer available.'));
    expect(within(text).getByRole('alert').textContent).toBe('The fare is no longer available.');
    expect(mountAtom(ui, ui.errorState(new Error('secret detail'))).textContent).not.toContain(
      'secret'
    );
  });

  it('trusts only a real builder error state to carry user-safe text', () => {
    const { ui } = setup();
    // a server payload that happens to have a message and a source is not one
    const payload = { message: 'duplicate key value violates "pnr_idx"', source: 'postgres' };
    const box = mountAtom(ui, ui.errorState(payload, { retry: () => {} }));
    expect(box.textContent).not.toContain('pnr_idx');
    expect(box.textContent).toContain('Something went wrong');
    const thrown = Object.assign(new Error('raw: stack at db.js:7'), {
      source: 'load',
      error: null,
      issues: [],
      retryable: true,
    });
    expect(mountAtom(ui, ui.errorState(thrown)).textContent).not.toContain('db.js');
  });

  it('takes a builder error state, a translate function, a label and a host partial', async () => {
    const { ui, container } = setup();
    // state.error of a builder is user-safe already and says whether it is retryable
    const failing = createBuilder(ui, 'probe', container, {}, () => ({
      actions: {
        load: () => Promise.reject(new NetworkError('ECONNRESET')),
      },
      view: () => null,
    }));
    await failing.actions.load();
    const uiError = failing.getState().error;
    const retry = vi.fn();
    const box = mountAtom(ui, ui.errorState(uiError, { retry, retryLabel: 'Reload' }));
    expect(within(box).getByRole('heading').textContent).toBe(uiError?.title);
    expect(box.querySelector('p')?.textContent).toBe(uiError?.message);
    expect(within(box).getByRole('button', { name: 'Reload' })).toBeTruthy();

    const t = vi.fn((key, vars, opts) => (key === 'ui.retry' ? 'Nochmal' : `[${opts?.default}]`));
    const translated = mountAtom(
      ui,
      ui.errorState(new NetworkError('x'), { retry, t, headingLevel: 2 })
    );
    expect(within(translated).getByRole('heading', { level: 2 }).textContent).toBe(
      '[Connection problem]'
    );
    expect(within(translated).getByRole('button', { name: 'Nochmal' })).toBeTruthy();
    expect(t).toHaveBeenCalledWith('errors.network.title', expect.anything(), expect.anything());

    ui.registerTemplate('errorState', (data, el) =>
      el('p', { class: 'host-error' }, `${data.title}|${data.retryable}|${typeof data.retry}`)
    );
    expect(mountAtom(ui, ui.errorState(new NetworkError('x'), { retry })).textContent).toBe(
      'Connection problem|true|function'
    );
    expect(mountAtom(ui, ui.errorState(new NetworkError('x'))).textContent).toBe(
      'Connection problem|true|object'
    );
  });
});

// ── badge, airlineLogo, priceText, durationText ─────────────────────────────────────────────────

describe('badge', () => {
  it('renders a variant, falls back to neutral and goes through the badge partial', () => {
    const { ui } = setup();
    const box = mountAtom(ui, [
      ui.badge('Cheapest', 'success'),
      ui.badge('3 left', 'warning'),
      ui.badge('Info'),
      ui.badge(h('strong', null, 'New'), 'made-up'),
    ]);
    expect(Array.from(box.children, (el) => el.className)).toEqual([
      'wf-badge wf-badge--success',
      'wf-badge wf-badge--warning',
      'wf-badge wf-badge--neutral',
      'wf-badge wf-badge--neutral',
    ]);
    expect(box.children[3].innerHTML).toBe('<strong>New</strong>');
    // text is text: markup in data is not parsed
    const hostile = mountAtom(ui, ui.badge('<img src=x onerror=alert(1)>', 'danger'));
    expect(hostile.querySelector('img')).toBeNull();
    expect(hostile.textContent).toBe('<img src=x onerror=alert(1)>');

    ui.registerTemplate('badge', (data, el) =>
      el('em', { 'data-variant': data.variant }, data.text)
    );
    const custom = mountAtom(ui, ui.badge('Refundable', 'info'));
    expect(custom.innerHTML).toBe('<em data-variant="info">Refundable</em>');
  });
});

describe('airlineLogo', () => {
  it('shows the logo and falls back to the code when it fails to load', () => {
    const { ui } = setup();
    const box = mountAtom(
      ui,
      ui.airlineLogo('ai', { src: 'https://cdn.example/logos/AI.png', size: 32, name: 'Air India' })
    );
    const root = /** @type {HTMLElement} */ (box.firstElementChild);
    expect(root.className).toBe('wf-airline-logo');
    expect(root.getAttribute('data-code')).toBe('AI');
    const img = /** @type {HTMLImageElement} */ (
      within(box).getByRole('img', { name: 'Air India logo' })
    );
    expect(img.getAttribute('src')).toBe('https://cdn.example/logos/AI.png');
    expect([img.getAttribute('width'), img.getAttribute('height')]).toEqual(['32', '32']);
    expect(img.getAttribute('loading')).toBe('lazy');
    const text = /** @type {HTMLElement} */ (root.querySelector('.wf-airline-logo__fallback'));
    expect(text.hidden).toBe(true);
    expect(text.textContent).toBe('AI');
    expectNoA11yBasics(box);

    img.dispatchEvent(new Event('error'));
    expect(img.hidden).toBe(true);
    expect(text.hidden).toBe(false);
    expect(within(box).queryByRole('img')).toBeNull();
    // the fallback survives a re-render of the same logo, and a new logo starts afresh
    ui.mount(
      box,
      ui.airlineLogo('AI', { src: 'https://cdn.example/logos/AI.png', size: 32, name: 'Air India' })
    );
    expect(box.querySelector('img')).toBe(img);
    expect(text.hidden).toBe(false);
    ui.mount(box, ui.airlineLogo('BA', { src: 'https://cdn.example/logos/BA.png' }));
    expect(within(box).getByRole('img', { name: 'BA logo' })).not.toBe(img);
    expect(
      /** @type {HTMLElement} */ (box.querySelector('.wf-airline-logo__fallback')).hidden
    ).toBe(true);
  });

  it('takes the URL from the ui, a host partial or the client, and never an unsafe one', () => {
    const logoUrl = vi.fn(
      (code, { size }) => `https://api.ota.com/airlines/${code}/logo?size=${size}`
    );
    const { ui } = setup({ modules: { places: { airlines: { logoUrl } } } });
    const src = (vnode) => mountAtom(ui, vnode).querySelector('img')?.getAttribute('src') ?? null;
    // the client's pure places.airlines.logoUrl
    expect(src(ui.airlineLogo('6E'))).toBe('https://api.ota.com/airlines/6E/logo?size=24');
    expect(logoUrl).toHaveBeenCalledWith('6E', { size: 24 });
    // a host partial that returns the URL wins over the client
    ui.registerTemplate(
      'airlineLogoUrl',
      ({ code, size }) => `https://cdn.example/${code}@${size}.svg`
    );
    expect(src(ui.airlineLogo('6E', { size: 48 }))).toBe('https://cdn.example/6E@48.svg');
    // the logo URL template of the ui options wins over both, and a per-call src over everything
    const themed = Object.create(ui, {
      options: {
        value: { ...ui.options, airlineLogoUrl: 'https://img.example/{code}/{size}.png' },
      },
    });
    expect(src(primitives.airlineLogo(themed, 'ek', { size: 64 }))).toBe(
      'https://img.example/EK/64.png'
    );
    const viaFn = Object.create(ui, {
      options: { value: { ...ui.options, airlineLogoUrl: (code) => `/logos/${code}.png` } },
    });
    expect(src(primitives.airlineLogo(viaFn, 'QR'))).toBe('/logos/QR.png');
    expect(src(ui.airlineLogo('QR', { src: 'data:image/png;base64,AAAA' }))).toBe(
      'data:image/png;base64,AAAA'
    );
    // an unsafe URL is no URL: the code is shown
    for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x']) {
      const box = mountAtom(ui, ui.airlineLogo('LH', { src: bad }));
      expect(box.querySelector('img')).toBeNull();
      expect(box.textContent).toBe('LH');
    }
    // a template that throws is no template
    ui.registerTemplate('airlineLogoUrl', null);
    logoUrl.mockImplementation(() => {
      throw new ValidationError('bad code', { issues: [] });
    });
    expect(mountAtom(ui, ui.airlineLogo('??')).textContent).toBe('??');
  });

  it('takes its logo URL template from the options of the ui', () => {
    const { ui } = setup(
      {},
      {
        templates: {
          airlineLogoUrl: ({ code, size }) => `https://logos.example/${size}/${code}.png`,
        },
      }
    );
    const box = mountAtom(ui, [ui.airlineLogo('ai'), ui.airlineLogo('BA', { size: 40 })]);
    expect(Array.from(box.querySelectorAll('img'), (img) => img.getAttribute('src'))).toEqual([
      'https://logos.example/24/AI.png',
      'https://logos.example/40/BA.png',
    ]);
  });

  it('shows the code when there is no logo at all, and can be decoration', () => {
    const { ui } = setup();
    const box = mountAtom(ui, ui.airlineLogo('SQ', { name: 'Singapore Airlines' }));
    const root = /** @type {HTMLElement} */ (box.firstElementChild);
    expect(root.className).toBe('wf-airline-logo wf-airline-logo--text');
    expect(box.querySelector('img')).toBeNull();
    const text = /** @type {HTMLElement} */ (root.querySelector('.wf-airline-logo__fallback'));
    expect(text.hidden).toBe(false);
    expect(text.textContent).toBe('SQ');
    expect(text.getAttribute('title')).toBe('Singapore Airlines');

    const decorative = mountAtom(
      ui,
      ui.airlineLogo('SQ', { src: '/sq.png', name: 'Singapore Airlines', decorative: true })
    );
    expect(decorative.querySelector('img')?.getAttribute('alt')).toBe('');
    expect(
      decorative.querySelector('.wf-airline-logo__fallback')?.getAttribute('aria-hidden')
    ).toBe('true');
    expect(within(decorative).queryByRole('img')).toBeNull();
    expect(mountAtom(ui, ui.airlineLogo(undefined)).textContent).toBe('');
  });
});

describe('priceText', () => {
  it('formats money through ui.fmt with a per-passenger label', () => {
    const { ui } = setup({ prefs: { locale: 'en-IN' } });
    const money = { amount: '12499.5', currency: 'INR' };
    const box = mountAtom(ui, ui.priceText(money, { perPax: true }));
    const root = /** @type {HTMLElement} */ (box.firstElementChild);
    expect(root.className).toBe('wf-price-text');
    const data = /** @type {HTMLElement} */ (root.querySelector('data'));
    expect(data.textContent).toBe(ui.fmt.money(money));
    expect(plain(data.textContent || '')).toBe('₹12,499.50');
    expect(data.getAttribute('value')).toBe('12499.5');
    expect(root.querySelector('.wf-price-text__per')?.textContent).toBe('per passenger');
    expect(root.querySelector('del')).toBeNull();

    const bare = mountAtom(ui, ui.priceText(money));
    expect(bare.textContent).toBe(ui.fmt.money(money));
    const labelled = mountAtom(ui, ui.priceText(money, { label: 'total', display: 'code' }));
    expect(plain(labelled.textContent || '')).toBe('INR 12,499.50 total');
    // nothing to show is shown as nothing, never as a broken amount
    expect(mountAtom(ui, ui.priceText(null)).textContent).toBe('');
  });

  it('strikes through the earlier price with an accessible "was" text', () => {
    const { ui, client } = setup();
    const box = mountAtom(
      ui,
      ui.priceText(
        { amount: '99', currency: 'EUR' },
        { strike: { amount: '120', currency: 'EUR' } }
      )
    );
    const root = /** @type {HTMLElement} */ (box.firstElementChild);
    expect(root.className).toBe('wf-price-text wf-price-text--sale');
    const del = /** @type {HTMLElement} */ (root.querySelector('del'));
    expect(plain(del.textContent || '')).toBe('Was €120.00');
    // the words are for screen readers only; the amount is what is seen
    expect(del.querySelector('.wf-visually-hidden')?.textContent).toBe('Was ');
    expect(plain(root.querySelector('.wf-price-text__now')?.textContent || '')).toBe('Now €99.00');
    expect(plain(root.textContent || '')).toBe('Was €120.00 Now €99.00');

    // translators decide where the amount stands
    client.i18n.addMessages('en', {
      components: { primitives: { priceWas: '{price} before', priceNow: 'only {price} today' } },
    });
    const moved = mountAtom(
      ui,
      ui.priceText(
        { amount: '99', currency: 'EUR' },
        { strike: { amount: '120', currency: 'EUR' } }
      )
    );
    expect(plain(moved.textContent || '')).toBe('€120.00 before only €99.00 today');
    expect(
      Array.from(moved.querySelectorAll('.wf-visually-hidden'), (el) => el.textContent)
    ).toEqual([' before', 'only ', ' today']);
  });

  it('strikes through the price itself with strike: true, and labels a total', () => {
    const { ui } = setup();
    const box = mountAtom(ui, ui.priceText({ amount: '120', currency: 'EUR' }, { strike: true }));
    const root = /** @type {HTMLElement} */ (box.firstElementChild);
    expect(root.className).toBe('wf-price-text wf-price-text--struck');
    expect(plain(root.textContent || '')).toBe('Was €120.00');
    expect(root.querySelector('del > data')?.getAttribute('value')).toBe('120');
    expect(root.querySelector('.wf-price-text__now')).toBeNull();
    // nothing to strike through
    expect(mountAtom(ui, ui.priceText(null, { strike: true })).querySelector('del')).toBeNull();
    const total = mountAtom(
      ui,
      ui.priceText({ amount: '240', currency: 'EUR' }, { perPax: 'total' })
    );
    expect(plain(total.textContent || '')).toBe('€240.00 total');
    const pax = mountAtom(ui, ui.priceText({ amount: '120', currency: 'EUR' }, { perPax: 'pax' }));
    expect(plain(pax.textContent || '')).toBe('€120.00 per passenger');
    expect(
      mountAtom(ui, ui.priceText({ amount: '1', currency: 'EUR' }, { perPax: false })).textContent
    ).toBe('€1.00');
  });

  it('goes through the priceTag partial', () => {
    const { ui } = setup();
    ui.registerTemplate('priceTag', (data, el) =>
      el('b', null, `${data.amount}|${data.was}|${data.perPax}|${data.label}`)
    );
    const box = mountAtom(
      ui,
      ui.priceText(
        { amount: '5', currency: 'USD' },
        { perPax: true, strike: { amount: '7', currency: 'USD' } }
      )
    );
    expect(box.innerHTML).toBe('<b>$5.00|$7.00|true|per passenger</b>');
  });
});

describe('durationText', () => {
  it('renders minutes as a machine-readable time with a spoken long form', () => {
    const { ui } = setup();
    const box = mountAtom(ui, [ui.durationText(155), ui.durationText(45, { style: 'long' })]);
    const [short, long] = Array.from(box.querySelectorAll('time'));
    expect(short.className).toBe('wf-duration-text');
    expect(short.textContent).toBe('2h 35m');
    expect(short.getAttribute('datetime')).toBe('PT2H35M');
    expect(short.getAttribute('aria-label')).toBe('2 hr 35 min');
    expect(long.textContent).toBe('45 min');
    expect(long.getAttribute('datetime')).toBe('PT0H45M');
    expect(long.hasAttribute('aria-label')).toBe(false);
    // nothing to show
    const empty = mountAtom(ui, [
      ui.durationText(null),
      ui.durationText(undefined),
      ui.durationText('x'),
    ]);
    expect(empty.textContent).toBe('');
    expect(empty.querySelector('time')?.hasAttribute('datetime')).toBe(false);
    expect(mountAtom(ui, ui.durationText(1505)).textContent).toBe('1d 1h 5m');
  });
});

// ── tooltip ─────────────────────────────────────────────────────────────────────────────────────

describe('tooltip', () => {
  /** Give the anchor and the bubbles a layout (jsdom has none). */
  function layout(anchor, anchorRect, bubbleSize = { width: 100, height: 30 }) {
    anchor.getBoundingClientRect = () => /** @type {any} */ (anchorRect);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      const bubble = /\b(tooltip|popover)__bubble\b/.test(this.className);
      return /** @type {any} */ (
        bubble ? rect(0, 0, bubbleSize.width, bubbleSize.height) : rect(0, 0, 0, 0)
      );
    });
  }
  const place = (bubble) => [
    bubble.style.left,
    bubble.style.top,
    bubble.getAttribute('data-placement'),
  ];

  it('describes its element and shows on hover (after a delay) and on focus (at once)', async () => {
    vi.useFakeTimers();
    const { ui } = setup();
    const anchor = hostButton('Fare type');
    anchor.setAttribute('aria-describedby', 'other-help');
    const help = document.body.appendChild(document.createElement('p'));
    help.id = 'other-help';
    const handle = ui.tooltip(anchor, 'Changes are free up to 24 h before departure.');
    const bubble = within(portalOf()).getByRole('tooltip', { hidden: true });
    expect(handle.el.parentNode).toBe(portalOf());
    // the description is there from the start (hidden), next to whatever described it before
    expect(anchor.getAttribute('aria-describedby')).toBe(`other-help ${bubble.id}`);
    expect(bubble.hidden).toBe(true);
    expect(bubble.textContent).toBe('Changes are free up to 24 h before departure.');
    expect(handle.getState().open).toBe(false);
    expectNoA11yBasics(document.body);

    // hover: after the delay
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    expect(handle.getState().open).toBe(false);
    vi.advanceTimersByTime(299);
    expect(handle.getState().open).toBe(false);
    vi.advanceTimersByTime(1);
    expect(handle.getState().open).toBe(true);
    expect(bubble.hidden).toBe(false);
    expect(bubble.className).toBe('wf-tooltip__bubble wf-tooltip__bubble--open');
    // leaving: after a short delay, unless the pointer moves onto the bubble itself
    anchor.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(99);
    expect(handle.getState().open).toBe(true);
    bubble.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(1000);
    expect(handle.getState().open).toBe(true);
    bubble.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(100);
    expect(handle.getState().open).toBe(false);
    await settle();
    expect(bubble.hidden).toBe(true);
    // a pointer that leaves before the delay never opens it
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(200);
    anchor.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(1000);
    expect(handle.getState().open).toBe(false);

    // keyboard focus: at once; blur hides at once
    anchor.focus();
    expect(handle.getState().open).toBe(true);
    expect(bubble.hidden).toBe(false);
    anchor.blur();
    expect(handle.getState().open).toBe(false);
    expect(pendingTimers()).toBe(0);
  });

  it('is dismissed with Escape and listens to the document only while open', async () => {
    vi.useFakeTimers();
    const { ui } = setup();
    const anchor = hostButton('Info');
    const tracker = trackListeners();
    const closes = [];
    const handle = ui.tooltip(anchor, 'Refundable fare', { delayMs: 0 });
    handle.on('close', (e) => closes.push(e.reason));
    const idle = tracker.live().length;
    anchor.focus();
    expect(handle.getState().open).toBe(true);
    expect(tracker.live().length).toBeGreaterThan(idle);
    expect(tracker.live()).toContain('keydown');
    press(anchor, 'Escape');
    expect(handle.getState().open).toBe(false);
    expect(document.activeElement).toBe(anchor);
    expect(tracker.live()).toHaveLength(idle);
    // other keys leave it alone; with delayMs 0 hover shows at once
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    expect(handle.getState().open).toBe(true);
    press(anchor, 'a');
    expect(handle.getState().open).toBe(true);
    handle.hide();
    expect(closes).toEqual(['escape', 'api']);

    // disabled or empty: nothing shows
    handle.update({ disabled: true });
    handle.show();
    expect(handle.getState().open).toBe(false);
    handle.update({ disabled: false, text: '' });
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    expect(handle.getState().open).toBe(false);
    handle.update({ text: 'Non-refundable' });
    handle.show();
    await settle();
    expect(within(portalOf()).getByRole('tooltip').textContent).toBe('Non-refundable');
    // emptied while open: it goes
    handle.update({ text: '' });
    expect(handle.getState().open).toBe(false);
  });

  it('takes Escape for itself: the dialog it is shown in stays open', () => {
    const { ui } = setup();
    const modal = ui.modal({ title: 'Fare', content: h('button', { type: 'button' }, 'Rules') });
    modal.open();
    const rules = within(modal.el).getByRole('button', { name: 'Rules' });
    const outside = vi.fn();
    document.addEventListener('keydown', outside);
    cleanups.push(() => document.removeEventListener('keydown', outside));
    const tip = ui.tooltip(rules, 'Changes are free');
    tip.show();
    expect(tip.getState().open).toBe(true);
    // the first Escape dismisses the tooltip only, and the focus does not move
    press(rules, 'Escape');
    expect(tip.getState().open).toBe(false);
    expect(modal.getState().open).toBe(true);
    expect(document.activeElement).toBe(rules);
    expect(outside).not.toHaveBeenCalled();
    // the next one is the dialog's
    press(rules, 'Escape');
    expect(modal.getState().open).toBe(false);
    expect(outside).toHaveBeenCalledTimes(1);

    // a popover that does not trap the focus dismisses the same way
    const anchor = hostButton('More');
    const sheet = ui.sheet({ title: 'Seats', content: 'Pick one' });
    sheet.open();
    const pop = ui.popover(anchor, 'Legend', { trigger: 'manual', trapFocus: false });
    pop.show();
    press(document.activeElement, 'Escape');
    expect(pop.getState().open).toBe(false);
    expect(sheet.getState().open).toBe(true);
  });

  it('is placed above its element and flips when it does not fit', async () => {
    const { ui } = setup();
    const anchor = hostButton('Seat');
    layout(anchor, rect(400, 300, 80, 20));
    const handle = ui.tooltip(anchor, 'Extra legroom');
    const bubble = /** @type {HTMLElement} */ (
      within(portalOf()).getByRole('tooltip', { hidden: true })
    );
    handle.show();
    // above, centred: x = 400 + (80 - 100) / 2, y = 300 - 8 - 30
    expect(bubble.style.position).toBe('fixed');
    expect(place(bubble)).toEqual(['390px', '262px', 'top']);

    // no room above: below instead
    layout(anchor, rect(400, 10, 80, 20));
    window.dispatchEvent(new Event('scroll'));
    expect(place(bubble)).toEqual(['390px', '38px', 'bottom']);
    // kept inside the viewport (1024 wide in jsdom)
    layout(anchor, rect(1000, 300, 20, 20));
    window.dispatchEvent(new Event('resize'));
    expect(place(bubble)).toEqual(['920px', '262px', 'top']);
    layout(anchor, rect(0, 300, 20, 20));
    window.dispatchEvent(new Event('resize'));
    expect(place(bubble)).toEqual(['4px', '262px', 'top']);
    handle.hide();

    // logical sides: "end" is to the right in left-to-right …
    layout(anchor, rect(400, 300, 80, 20));
    handle.update({ placement: 'end' });
    handle.show();
    expect(place(bubble)).toEqual(['488px', '295px', 'end']);
    handle.hide();
    handle.update({ placement: 'start' });
    handle.show();
    expect(place(bubble)).toEqual(['292px', '295px', 'start']);
    handle.hide();
    // … and to the left in right-to-left
    ui.setDirection('rtl');
    handle.update({ placement: 'end' });
    handle.show();
    expect(place(bubble)).toEqual(['292px', '295px', 'end']);
    handle.hide();
    // no room on the start side (the right, here): flipped to the end side
    layout(anchor, rect(940, 300, 80, 20));
    handle.update({ placement: 'start' });
    handle.show();
    expect(place(bubble)).toEqual(['832px', '295px', 'end']);
    handle.hide();
    // along the edge, "start" follows the direction too
    layout(anchor, rect(400, 300, 200, 20));
    handle.update({ placement: 'bottom', align: 'start', gap: 0 });
    handle.show();
    expect(place(bubble)).toEqual(['500px', '320px', 'bottom']);
    ui.setDirection('ltr');
    handle.hide();
    handle.update({ align: 'end' });
    handle.show();
    expect(place(bubble)).toEqual(['500px', '320px', 'bottom']);
    handle.hide();
    handle.update({ align: 'start' });
    handle.show();
    expect(place(bubble)).toEqual(['400px', '320px', 'bottom']);
  });

  it('takes its listeners, timers and description away on destroy', () => {
    vi.useFakeTimers();
    const { ui } = setup();
    const anchor = hostButton('Info');
    anchor.setAttribute('aria-describedby', 'mine');
    const tracker = trackListeners();
    const handle = ui.tooltip(anchor, 'Tip');
    expect(tracker.live().sort()).toEqual([
      'focusin',
      'focusout',
      'mouseenter',
      'mouseenter',
      'mouseleave',
      'mouseleave',
    ]);
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    expect(vi.getTimerCount()).toBe(1);
    handle.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(tracker.live()).toEqual([]);
    expect(anchor.getAttribute('aria-describedby')).toBe('mine');
    expect(portalOf().childNodes).toHaveLength(0);
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    anchor.focus();
    expect(handle.getState().open).toBe(false);

    // destroyed while open: the document listeners go as well
    const open = ui.tooltip(anchor, 'Tip', { trigger: 'manual' });
    open.show();
    expect(tracker.live().length).toBeGreaterThan(0);
    open.destroy();
    expect(tracker.live()).toEqual([]);
    expect(anchor.getAttribute('aria-describedby')).toBe('mine');
  });

  it('takes a selector, refuses what is not an element and works headless', () => {
    vi.useFakeTimers();
    const { ui, container } = setup();
    const anchor = container.appendChild(document.createElement('button'));
    anchor.id = 'fare-info';
    anchor.textContent = 'Fare';
    const bySelector = ui.tooltip('#fare-info', 'Tip');
    expect(anchor.hasAttribute('aria-describedby')).toBe(true);
    bySelector.destroy();
    expect(anchor.hasAttribute('aria-describedby')).toBe(false);
    expect(() => ui.tooltip('#nope', 'Tip')).toThrow(ValidationError);
    expect(() => ui.tooltip(document.createDocumentFragment(), 'Tip')).toThrow(ConfigError);

    const created = vi.spyOn(document, 'createElement');
    const headless = ui.tooltip(null, 'Tip');
    expect(headless.el).toBeNull();
    headless.actions.show(200);
    expect(headless.getState().open).toBe(false);
    vi.advanceTimersByTime(200);
    expect(headless.getState().open).toBe(true);
    headless.actions.hide();
    expect(headless.getState().open).toBe(false);
    expect(created).not.toHaveBeenCalled();
  });
});

// ── popover ─────────────────────────────────────────────────────────────────────────────────────

describe('popover', () => {
  it('toggles on click as a dialog that takes the focus and gives it back', async () => {
    const { ui } = setup();
    const anchor = hostButton('2 travellers');
    const elsewhere = hostButton('Elsewhere');
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const handle = ui.popover(
      anchor,
      ({ close }) => [
        h('button', { type: 'button' }, 'Add adult'),
        h('button', { type: 'button', onClick: close }, 'Done'),
      ],
      { label: 'Travellers', onOpen, onClose }
    );
    const bubble = /** @type {HTMLElement} */ (portalOf().querySelector('.wf-popover__bubble'));
    expect(anchor.getAttribute('aria-haspopup')).toBe('dialog');
    expect(anchor.getAttribute('aria-expanded')).toBe('false');
    expect(anchor.getAttribute('aria-controls')).toBe(bubble.id);
    expect(anchor.hasAttribute('aria-describedby')).toBe(false);
    expect(bubble.hidden).toBe(true);
    // the content is rendered when it opens
    expect(bubble.querySelector('button')).toBeNull();
    expectNoA11yBasics(document.body);

    click(anchor);
    expect(handle.getState().open).toBe(true);
    expect(anchor.getAttribute('aria-expanded')).toBe('true');
    const dialog = within(portalOf()).getByRole('dialog', { name: 'Travellers' });
    expect(dialog).toBe(bubble);
    expect(dialog.hasAttribute('aria-modal')).toBe(false);
    const add = within(dialog).getByRole('button', { name: 'Add adult' });
    expect(document.activeElement).toBe(add);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // the focus stays inside while it is open
    expect(tab()).toBe(within(dialog).getByRole('button', { name: 'Done' }));
    expect(tab()).toBe(add);
    // no scroll lock: it is not modal
    expect(document.documentElement.style.overflow).toBe('');
    expectNoA11yBasics(document.body);

    // Escape closes and gives the focus back to the element it belongs to
    press(add, 'Escape');
    expect(handle.getState().open).toBe(false);
    expect(anchor.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(anchor);
    expect(onClose).toHaveBeenLastCalledWith('escape');
    await flush();
    expect(bubble.hidden).toBe(true);

    // a click outside closes it; a click on the element itself toggles
    click(anchor);
    click(elsewhere);
    expect(handle.getState().open).toBe(false);
    expect(onClose).toHaveBeenLastCalledWith('outside');
    click(anchor);
    expect(handle.getState().open).toBe(true);
    click(within(bubble).getByRole('button', { name: 'Add adult' }));
    expect(handle.getState().open).toBe(true);
    click(anchor);
    expect(handle.getState().open).toBe(false);
    expect(onClose).toHaveBeenLastCalledWith('toggle');
    // the content can close it
    handle.show();
    click(within(bubble).getByRole('button', { name: 'Done' }));
    expect(handle.getState().open).toBe(false);
    expect(document.activeElement).toBe(anchor);
  });

  it('is placed below its element, aligned to the start edge, and flips above', () => {
    const { ui } = setup();
    const anchor = hostButton('Filters');
    anchor.getBoundingClientRect = () => /** @type {any} */ (rect(300, 100, 120, 40));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      return /** @type {any} */ (
        /popover__bubble/.test(this.className) ? rect(0, 0, 200, 150) : rect(0, 0, 0, 0)
      );
    });
    const handle = ui.popover(anchor, 'Stops, airlines, times', { showClose: true });
    const bubble = /** @type {HTMLElement} */ (portalOf().querySelector('.wf-popover__bubble'));
    handle.show();
    expect([bubble.style.position, bubble.style.left, bubble.style.top]).toEqual([
      'fixed',
      '300px',
      '148px',
    ]);
    expect(bubble.getAttribute('data-placement')).toBe('bottom');
    // a default name, and a close button when asked for
    expect(within(portalOf()).getByRole('dialog', { name: 'More information' })).toBe(bubble);
    click(within(bubble).getByRole('button', { name: 'Close' }));
    expect(handle.getState().open).toBe(false);
    // near the bottom of the viewport (768 high): above
    anchor.getBoundingClientRect = () => /** @type {any} */ (rect(300, 700, 120, 40));
    handle.toggle();
    expect([bubble.style.left, bubble.style.top, bubble.getAttribute('data-placement')]).toEqual([
      '300px',
      '542px',
      'top',
    ]);
  });

  it('behaves like a rich tooltip with trigger "hover"', () => {
    vi.useFakeTimers();
    const { ui } = setup();
    const anchor = hostButton('Baggage');
    const handle = ui.popover(anchor, h('ul', null, h('li', null, '1 cabin bag')), {
      trigger: 'hover',
    });
    const bubble = within(portalOf()).getByRole('tooltip', { hidden: true });
    expect(anchor.getAttribute('aria-describedby')).toBe(bubble.id);
    expect(anchor.hasAttribute('aria-haspopup')).toBe(false);
    // its content is the description, so it is there even while hidden
    expect(bubble.textContent).toBe('1 cabin bag');
    anchor.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(150);
    expect(handle.getState().open).toBe(true);
    anchor.dispatchEvent(new MouseEvent('mouseleave'));
    vi.advanceTimersByTime(100);
    expect(handle.getState().open).toBe(false);
    anchor.focus();
    expect(handle.getState().open).toBe(true);
    // the focus stays on the element; Escape dismisses
    expect(document.activeElement).toBe(anchor);
    press(anchor, 'Escape');
    expect(handle.getState().open).toBe(false);
    // a click does not toggle in this mode
    click(anchor);
    vi.advanceTimersByTime(1000);
    expect(handle.getState().open).toBe(false);
  });

  it('restores the element on destroy and works by hand or headless', () => {
    vi.useFakeTimers();
    const { ui } = setup();
    const anchor = hostButton('More');
    anchor.setAttribute('aria-expanded', 'mixed');
    const tracker = trackListeners();
    const handle = ui.popover(anchor, 'Content');
    expect(tracker.live()).toEqual(['click', 'mouseenter', 'mouseleave']);
    click(anchor);
    expect(document.activeElement).toBe(portalOf().querySelector('.wf-popover__bubble'));
    handle.destroy();
    expect(tracker.live()).toEqual([]);
    expect(anchor.getAttribute('aria-expanded')).toBe('mixed');
    expect(anchor.hasAttribute('aria-haspopup')).toBe(false);
    expect(anchor.hasAttribute('aria-controls')).toBe(false);
    expect(document.activeElement).toBe(anchor);
    expect(portalOf().childNodes).toHaveLength(0);
    expect(pendingTimers()).toBe(0);

    // trigger "manual": the host decides when; trapFocus false leaves the focus alone
    const manual = ui.popover(anchor, 'Content', { trigger: 'manual', trapFocus: false });
    click(anchor);
    expect(manual.getState().open).toBe(false);
    manual.show();
    expect(manual.getState().open).toBe(true);
    expect(document.activeElement).toBe(anchor);
    press(anchor, 'Escape');
    expect(manual.getState().open).toBe(false);
    manual.destroy();

    const headless = ui.popover(null, 'Content');
    expect(headless.el).toBeNull();
    headless.actions.toggle();
    expect(headless.getState().open).toBe(true);
    headless.actions.toggle();
    expect(headless.getState().open).toBe(false);
  });
});

// ── form atoms ──────────────────────────────────────────────────────────────────────────────────

describe('formField', () => {
  it('wires label, hint and error to a plain control', () => {
    const { ui } = setup();
    const box = mountAtom(
      ui,
      ui.formField({
        id: 'first-name',
        label: 'First name',
        input: h('input', { type: 'text', name: 'firstName', 'aria-label': 'ignored' }),
        hint: 'As on the passport',
        error: 'Enter the first name',
        required: true,
      })
    );
    const field = /** @type {HTMLElement} */ (box.firstElementChild);
    expect(field.className).toBe('wf-form-field wf-form-field--invalid wf-form-field--required');
    const input = /** @type {HTMLInputElement} */ (within(box).getByLabelText('First name'));
    expect(input.id).toBe('first-name');
    expect(input.name).toBe('firstName');
    expect(input.required).toBe(true);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    // the visible label is the name: an aria-label on the control would hide it
    expect(input.hasAttribute('aria-label')).toBe(false);
    expect(box.querySelector('label')?.getAttribute('for')).toBe('first-name');
    // the asterisk is decoration: "required" is on the control
    expect(box.querySelector('.wf-form-field__required')?.getAttribute('aria-hidden')).toBe('true');
    const [hintId, errorId] = String(input.getAttribute('aria-describedby')).split(' ');
    expect(document.getElementById(hintId)?.textContent).toBe('As on the passport');
    const error = /** @type {HTMLElement} */ (document.getElementById(errorId));
    expect(error.getAttribute('role')).toBe('alert');
    expect(plain(error.textContent || '')).toBe('Enter the first name');
    expectNoA11yBasics(box);

    // without hint and error nothing dangles
    ui.mount(
      box,
      ui.formField({
        id: 'first-name',
        label: 'First name',
        input: h('input', { type: 'text' }),
        optional: true,
      })
    );
    const again = /** @type {HTMLInputElement} */ (box.querySelector('input'));
    expect(again).toBe(input); // the same element: typed text and focus survive
    expect(again.hasAttribute('aria-describedby')).toBe(false);
    expect(again.hasAttribute('aria-invalid')).toBe(false);
    expect(again.required).toBe(false);
    expect(box.querySelector('label')?.textContent).toBe('First name (Optional)');
    expect(box.querySelector('[role="alert"]')).toBeNull();
    // a validation issue is shown by its message
    ui.mount(
      box,
      ui.formField({
        id: 'first-name',
        label: 'First name',
        input: h('input', { type: 'text' }),
        error: { path: 'firstName', code: 'required', message: 'This field is required' },
      })
    );
    expect(plain(within(box).getByRole('alert').textContent || '')).toBe('This field is required');
    expect(input.getAttribute('aria-describedby')).toBe('first-name-error');
    // error: true marks the field without a message
    ui.mount(
      box,
      ui.formField({
        id: 'first-name',
        label: 'First name',
        input: h('input', { type: 'text' }),
        error: true,
      })
    );
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.hasAttribute('aria-describedby')).toBe(false);
    expectNoA11yBasics(box);
  });

  it('shows an error object by its user-safe copy, never by its own text', () => {
    const { ui } = setup();
    const row = (error) =>
      mountAtom(
        ui,
        ui.formField({ id: 'card', label: 'Card', input: h('input', { type: 'text' }), error })
      );
    const server = row(new ApiError('ORA-00942: table BOOKINGS does not exist', { status: 500 }));
    const alert = within(server).getByRole('alert');
    expect(alert.textContent).not.toContain('ORA-00942');
    expect(plain(alert.textContent || '').length).toBeGreaterThan(10);
    expect(server.querySelector('input')?.getAttribute('aria-invalid')).toBe('true');
    expect(server.querySelector('input')?.getAttribute('aria-describedby')).toBe('card-error');
    const plainError = row(new Error('ECONNRESET 10.0.0.7:5432'));
    expect(within(plainError).getByRole('alert').textContent).not.toContain('10.0.0.7');
    const validation = row(
      new ValidationError('internal: schema v7 mismatch', {
        issues: [{ path: 'card', code: 'luhn', message: 'x' }],
      })
    );
    expect(within(validation).getByRole('alert').textContent).not.toContain('schema v7');
  });

  it('keeps the id and the descriptions a control already has, and finds it inside wrappers', () => {
    const { ui } = setup();
    const box = mountAtom(ui, [
      h('p', { id: 'legal' }, 'We never share it.'),
      ui.formField({
        label: 'Email',
        hint: 'For the e-ticket',
        input: h(
          'div',
          { class: 'host-wrap' },
          h('span', null, '@'),
          h('input', { id: 'email', type: 'email', 'aria-describedby': 'legal', key: 'email' })
        ),
      }),
    ]);
    const input = within(box).getByLabelText('Email');
    expect(input.id).toBe('email');
    expect(input.getAttribute('aria-describedby')).toBe('legal email-hint');
    expect(input.parentElement?.className).toBe('host-wrap');
    expectNoA11yBasics(box);
    // no id anywhere: one is made up, and label and control still meet
    const anonymous = mountAtom(
      ui,
      ui.formField({ label: 'Promo code', input: h('input', { type: 'text' }) })
    );
    const made = within(anonymous).getByLabelText('Promo code');
    expect(made.id).toMatch(/^wf-field-\d+$/);
    expectNoA11yBasics(anonymous);
  });

  it('labels a group (an atom of several controls, or a DOM node) with aria-labelledby', () => {
    const { ui, container } = setup();
    const box = mountAtom(
      ui,
      ui.formField({
        id: 'otp',
        label: 'Code from the SMS',
        hint: 'Six digits',
        error: 'Wrong code',
        required: true,
        input: ui.otpInput({ length: 6 }),
      })
    );
    const group = within(box).getByRole('group', { name: 'Code from the SMS' });
    expect(group.getAttribute('aria-labelledby')).toBe('otp-label');
    expect(group.getAttribute('aria-describedby')).toBe('otp-hint otp-error');
    expect(group.getAttribute('aria-required')).toBe('true');
    expect(group.getAttribute('aria-invalid')).toBe('true');
    // the label is not a <label for> here: a group has no single control to point at
    expect(box.querySelector('label')).toBeNull();
    expect(document.getElementById('otp-label')?.textContent).toBe('Code from the SMS *');
    expectNoA11yBasics(box);

    // a nested builder's element is embedded as it is, inside a labelled group
    const child = ui.rangeSlider(null, {});
    expect(child.el).toBeNull();
    const slider = ui.rangeSlider(container, { min: 0, max: 24, value: [6, 18] });
    const row = mountAtom(
      ui,
      ui.formField({ id: 'dep', label: 'Departure time', hint: 'Local time', input: slider.el })
    );
    const wrapper = within(row).getByRole('group', { name: 'Departure time' });
    expect(wrapper.className).toBe('wf-form-field__group');
    expect(wrapper.contains(slider.el)).toBe(true);
    expect(wrapper.getAttribute('aria-describedby')).toBe('dep-hint');
    expectNoA11yBasics(row);
  });
});

describe('select', () => {
  it('renders a native select with options, groups and a placeholder', () => {
    const { ui } = setup();
    const onChange = vi.fn();
    const options = [
      { value: 1, label: 'Economy', group: 'Standard' },
      { value: 2, label: 'Premium economy', group: 'Standard' },
      { value: 3, label: 'Business', group: 'Premium' },
      { value: 4, label: 'First', group: 'Premium', disabled: true },
      'Any',
    ];
    const { box, state } = controlled(ui, 2, (value, set) =>
      ui.select({
        id: 'cabin',
        name: 'cabin',
        label: 'Cabin',
        options,
        value,
        placeholder: 'Choose a cabin',
        onChange: (v, event, option) => {
          onChange(v, option);
          set(v);
        },
      })
    );
    const select = /** @type {HTMLSelectElement} */ (
      within(box).getByRole('combobox', { name: 'Cabin' })
    );
    expect(select.id).toBe('cabin');
    expect(select.name).toBe('cabin');
    expect(select.value).toBe('2');
    expect(
      Array.from(
        select.children,
        (el) => `${el.localName}:${el.getAttribute('label') || el.textContent}`
      )
    ).toEqual(['option:Choose a cabin', 'optgroup:Standard', 'optgroup:Premium', 'option:Any']);
    expect(Array.from(select.options, (o) => o.textContent)).toEqual([
      'Choose a cabin',
      'Economy',
      'Premium economy',
      'Business',
      'First',
      'Any',
    ]);
    expect(select.options[4].disabled).toBe(true);
    expect(box.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expectNoA11yBasics(box);

    // the option's own value comes back, not its string form
    change(select, '3');
    expect(onChange).toHaveBeenLastCalledWith(3, options[2]);
    expect(state.value).toBe(3);
    expect(select.value).toBe('3');
    change(select, 'Any');
    expect(onChange).toHaveBeenLastCalledWith('Any', { value: 'Any', label: 'Any' });
    // controlled: without a new value from the host the selection goes back
    const fixed = mountAtom(ui, ui.select({ label: 'Class', options: ['a', 'b'], value: 'a' }));
    const frozen = /** @type {HTMLSelectElement} */ (fixed.querySelector('select'));
    change(frozen, 'b');
    ui.mount(fixed, ui.select({ label: 'Class', options: ['a', 'b'], value: 'a' }));
    expect(frozen.value).toBe('a');
  });

  it('carries its states and is named by a form field', () => {
    const { ui } = setup();
    // holes in the option list are left out
    const sparse = mountAtom(ui, ui.select({ label: 'Stops', options: [null, 0, undefined, 1] }));
    expect(Array.from(sparse.querySelectorAll('option'), (o) => o.value)).toEqual(['0', '1']);
    const box = mountAtom(
      ui,
      ui.formField({
        id: 'country',
        label: 'Country',
        error: 'Choose a country',
        input: ui.select({
          options: ['IN', 'US'],
          disabled: true,
          required: true,
          invalid: true,
          autocomplete: 'country',
        }),
      })
    );
    const select = /** @type {HTMLSelectElement} */ (within(box).getByLabelText('Country'));
    expect(select.id).toBe('country');
    expect([select.disabled, select.required]).toEqual([true, true]);
    expect(select.getAttribute('autocomplete')).toBe('country');
    expect(select.getAttribute('aria-invalid')).toBe('true');
    expect(select.getAttribute('aria-describedby')).toBe('country-error');
    expect(select.parentElement?.className).toBe(
      'wf-select wf-select--invalid wf-select--disabled'
    );
    expectNoA11yBasics(box);
  });
});

describe('checkbox', () => {
  it('is a native, controlled checkbox with its label', () => {
    const { ui } = setup();
    const onChange = vi.fn();
    const { box, state } = controlled(ui, false, (checked, set) =>
      ui.checkbox({
        id: 'terms',
        name: 'terms',
        value: 'yes',
        label: ['I accept the ', h('a', { href: '/terms' }, 'terms')],
        hint: 'Required to book',
        checked,
        required: true,
        onChange: (value) => {
          onChange(value);
          set(value);
        },
      })
    );
    const input = /** @type {HTMLInputElement} */ (
      within(box).getByRole('checkbox', { name: 'I accept the terms Required to book' })
    );
    expect([input.id, input.name, input.value, input.required]).toEqual([
      'terms',
      'terms',
      'yes',
      true,
    ]);
    expect(input.checked).toBe(false);
    expect(input.closest('label')?.className).toBe('wf-checkbox');
    click(input);
    expect(onChange).toHaveBeenCalledWith(true);
    expect(state.value).toBe(true);
    expect(input.checked).toBe(true);
    expect(input.closest('label')?.className).toBe('wf-checkbox wf-checkbox--checked');
    press(input, ' ');
    expect(state.value).toBe(false);
    expectNoA11yBasics(box);

    // controlled: a click the host does not take is undone by the next render
    const fixed = mountAtom(ui, ui.checkbox({ label: 'Insurance', checked: false }));
    const frozen = /** @type {HTMLInputElement} */ (fixed.querySelector('input'));
    click(frozen);
    expect(frozen.checked).toBe(true);
    ui.mount(fixed, ui.checkbox({ label: 'Insurance', checked: false }));
    expect(frozen.checked).toBe(false);
    expect(frozen.value).toBe('on');
  });

  it('can be a switch, indeterminate, invalid or disabled', () => {
    const { ui } = setup();
    const box = mountAtom(ui, [
      ui.checkbox({ label: 'Price alerts', variant: 'switch', checked: true }),
      ui.checkbox({ label: 'All travellers', indeterminate: true }),
      ui.checkbox({ label: 'Consent', invalid: true, disabled: true, describedBy: 'consent-help' }),
      h('p', { id: 'consent-help' }, 'Needed for the visa check'),
    ]);
    const toggle = /** @type {HTMLInputElement} */ (
      within(box).getByRole('switch', { name: 'Price alerts' })
    );
    expect(toggle.checked).toBe(true);
    expect(toggle.closest('label')?.className).toContain('wf-checkbox--switch');
    const partial = /** @type {HTMLInputElement} */ (
      within(box).getByRole('checkbox', { name: 'All travellers' })
    );
    expect(partial.indeterminate).toBe(true);
    const consent = /** @type {HTMLInputElement} */ (
      within(box).getByRole('checkbox', { name: 'Consent' })
    );
    expect(consent.disabled).toBe(true);
    expect(consent.getAttribute('aria-invalid')).toBe('true');
    expect(consent.getAttribute('aria-describedby')).toBe('consent-help');
    expectNoA11yBasics(box);
  });
});

describe('radioGroup', () => {
  const OPTIONS = [
    { value: 'mr', label: 'Mr' },
    { value: 'ms', label: 'Ms', hint: 'or Mrs' },
    { value: 'mx', label: 'Mx', disabled: true },
    { value: 'dr', label: 'Dr' },
  ];
  const build = (ui, initial = 'ms', extra = {}) => {
    const onChange = vi.fn();
    const harness = controlled(ui, initial, (value, set) =>
      ui.radioGroup({
        id: 'title',
        legend: 'Title',
        options: OPTIONS,
        value,
        ...extra,
        onChange: (v) => {
          onChange(v);
          set(v);
        },
      })
    );
    const radios = () =>
      /** @type {HTMLInputElement[]} */ (within(harness.box).getAllByRole('radio'));
    return { ...harness, onChange, radios };
  };

  it('follows the ARIA radio group pattern on native radios', () => {
    const { ui } = setup();
    const { box, radios } = build(ui);
    const group = within(box).getByRole('radiogroup', { name: 'Title' });
    expect(group.localName).toBe('fieldset');
    expect(group.id).toBe('title');
    expect(radios().map((r) => r.checked)).toEqual([false, true, false, false]);
    expect(new Set(radios().map((r) => r.name))).toEqual(new Set(['title-radio']));
    expect(radios().map((r) => r.value)).toEqual(['mr', 'ms', 'mx', 'dr']);
    expect(radios()[2].disabled).toBe(true);
    // one tab stop: the checked radio
    expect(radios().map((r) => r.getAttribute('tabindex'))).toEqual(['-1', '0', '-1', '-1']);
    expect(within(box).getByRole('radio', { name: 'Ms or Mrs' })).toBe(radios()[1]);
    expectNoA11yBasics(box);
  });

  it('moves the selection with the arrow keys and with a click', () => {
    const { ui } = setup();
    const { state, onChange, radios } = build(ui);
    radios()[1].focus();
    // Down / Right: the next one, the disabled option skipped
    expect(press(radios()[1], 'ArrowDown').defaultPrevented).toBe(true);
    expect(state.value).toBe('dr');
    expect(document.activeElement).toBe(radios()[3]);
    expect(radios()[3].checked).toBe(true);
    expect(radios()[3].getAttribute('tabindex')).toBe('0');
    // the ends wrap around
    press(radios()[3], 'ArrowRight');
    expect(state.value).toBe('mr');
    expect(document.activeElement).toBe(radios()[0]);
    press(radios()[0], 'ArrowUp');
    expect(state.value).toBe('dr');
    press(radios()[3], 'ArrowLeft');
    expect(state.value).toBe('ms');
    expect(onChange.mock.calls.map((c) => c[0])).toEqual(['dr', 'mr', 'dr', 'ms']);
    // other keys are not taken, nor an arrow with a modifier
    expect(press(radios()[1], 'Home').defaultPrevented).toBe(false);
    expect(press(radios()[1], 'a').defaultPrevented).toBe(false);
    expect(press(radios()[1], 'ArrowLeft', { altKey: true }).defaultPrevented).toBe(false);
    expect(press(radios()[1], 'ArrowDown', { metaKey: true }).defaultPrevented).toBe(false);
    expect(state.value).toBe('ms');
    expect(onChange).toHaveBeenCalledTimes(4);

    click(radios()[0]);
    expect(state.value).toBe('mr');
    expect(radios().map((r) => r.checked)).toEqual([true, false, false, false]);
    // the checked one again is no change
    click(radios()[0]);
    expect(onChange).toHaveBeenCalledTimes(5);
  });

  it('swaps Left / Right in right-to-left', () => {
    const { ui } = setup();
    ui.setDirection('rtl');
    const { state, radios } = build(ui, 'mr');
    radios()[0].focus();
    press(radios()[0], 'ArrowLeft');
    expect(state.value).toBe('ms');
    press(radios()[1], 'ArrowRight');
    expect(state.value).toBe('mr');
    press(radios()[0], 'ArrowDown');
    expect(state.value).toBe('ms');
  });

  it('takes plain strings, an invisible label, states, and the first radio as tab stop', () => {
    const { ui } = setup();
    const box = mountAtom(
      ui,
      ui.radioGroup({
        label: 'Trip type',
        name: 'trip',
        options: ['One way', 'Round trip'],
        orientation: 'horizontal',
        required: true,
        invalid: true,
      })
    );
    const group = within(box).getByRole('radiogroup', { name: 'Trip type' });
    expect(group.className).toBe(
      'wf-radio-group wf-radio-group--horizontal wf-radio-group--invalid'
    );
    expect(group.getAttribute('aria-required')).toBe('true');
    expect(group.getAttribute('aria-invalid')).toBe('true');
    expect(group.getAttribute('aria-orientation')).toBe('horizontal');
    const radios = /** @type {HTMLInputElement[]} */ (within(group).getAllByRole('radio'));
    expect(radios.map((r) => [r.name, r.value, r.checked])).toEqual([
      ['trip', 'One way', false],
      ['trip', 'Round trip', false],
    ]);
    // nothing chosen yet: the first one is the tab stop
    expect(radios.map((r) => r.getAttribute('tabindex'))).toEqual(['0', '-1']);
    expectNoA11yBasics(box);
    // values that are not strings: matched the way the DOM holds them, reported as they are
    const onChange = vi.fn();
    const numbers = mountAtom(
      ui,
      ui.radioGroup({
        legend: 'Bags',
        options: [
          { value: 0, label: 'None' },
          { value: 1, label: 'One' },
        ],
        value: '1',
        onChange,
      })
    );
    const [none, one] = /** @type {HTMLInputElement[]} */ (within(numbers).getAllByRole('radio'));
    expect(one.checked).toBe(true);
    click(none);
    expect(onChange).toHaveBeenCalledWith(0, expect.anything());

    const off = mountAtom(
      ui,
      ui.radioGroup({ legend: 'Meal', options: ['Veg', 'Non-veg'], value: 'Veg', disabled: true })
    );
    expect(/** @type {HTMLFieldSetElement} */ (off.querySelector('fieldset')).disabled).toBe(true);
    // inside a form field the field's label names the group
    const row = mountAtom(
      ui,
      ui.formField({
        id: 'meal',
        label: 'Meal preference',
        input: ui.radioGroup({ options: ['Veg'] }),
      })
    );
    expect(within(row).getByRole('radiogroup', { name: 'Meal preference' })).toBeTruthy();
    expectNoA11yBasics(row);
  });
});

describe('phoneInput', () => {
  const COUNTRIES = [
    { code: 'IN', dialCode: '+91', name: 'India' },
    { code: 'US', dialCode: '+1', name: 'United States' },
    { code: 'CA', dialCode: '1', name: 'Canada' },
    { code: 'GB', dialCode: '+44', name: 'United Kingdom' },
    { code: 'IT', dialCode: '+39', name: 'Italy', trunkPrefix: '' },
    { code: 'BS', dialCode: '+1242', name: 'Bahamas' },
  ];
  /** A phone input whose host keeps what was typed (the national number and the country). */
  const build = (ui, initial = {}, extra = {}) => {
    const onChange = vi.fn();
    const harness = controlled(ui, { value: '', country: undefined, ...initial }, (state, set) =>
      ui.phoneInput({
        countries: COUNTRIES,
        value: state.value,
        country: state.country,
        ...extra,
        onChange: (e164, detail) => {
          onChange(e164, detail);
          set({ value: detail.national, country: detail.country });
        },
      })
    );
    const number = () =>
      /** @type {HTMLInputElement} */ (harness.box.querySelector('input[type="tel"]'));
    const country = () => /** @type {HTMLSelectElement} */ (harness.box.querySelector('select'));
    return { ...harness, onChange, number, country };
  };

  it('renders a calling-code select and a tel field', () => {
    const { ui } = setup();
    const { box, number, country } = build(
      ui,
      {},
      { id: 'phone', name: 'phone', required: true, placeholder: '98765 43210' }
    );
    const group = within(box).getByRole('group');
    expect(group.className).toBe('wf-phone-input');
    expect(within(box).getByRole('combobox', { name: 'Country calling code' })).toBe(country());
    expect(Array.from(country().options, (o) => [o.value, o.textContent])).toEqual([
      ['IN', 'India (+91)'],
      ['US', 'United States (+1)'],
      ['CA', 'Canada (+1)'],
      ['GB', 'United Kingdom (+44)'],
      ['IT', 'Italy (+39)'],
      ['BS', 'Bahamas (+1242)'],
    ]);
    expect(country().value).toBe('IN');
    expect(country().getAttribute('autocomplete')).toBe('tel-country-code');
    expect([number().id, number().name, number().type, number().required]).toEqual([
      'phone',
      'phone',
      'tel',
      true,
    ]);
    expect(number().getAttribute('inputmode')).toBe('tel');
    expect(number().getAttribute('autocomplete')).toBe('tel-national');
    expect(number().getAttribute('placeholder')).toBe('98765 43210');
    // named by its form field (it has an id); on its own it names itself
    const alone = mountAtom(ui, ui.phoneInput({ countries: COUNTRIES }));
    expect(within(alone).getByRole('textbox', { name: 'Phone number' })).toBeTruthy();
    expectNoA11yBasics(alone);
    const row = mountAtom(
      ui,
      ui.formField({ label: 'Mobile', input: ui.phoneInput({ countries: COUNTRIES }) })
    );
    expect(within(row).getByLabelText('Mobile').getAttribute('type')).toBe('tel');
    expectNoA11yBasics(row);
  });

  it('reports E.164 as the user types, keeping what was typed', () => {
    const { ui } = setup();
    const { onChange, number, country } = build(ui);
    type(number(), '098765 43210');
    // the text stays as typed; the output is +, calling code, digits without the trunk zero
    expect(number().value).toBe('098765 43210');
    expect(onChange).toHaveBeenLastCalledWith('+919876543210', {
      country: 'IN',
      dialCode: '+91',
      national: '098765 43210',
      e164: '+919876543210',
      phone: { countryCode: '+91', number: '9876543210' },
      valid: true,
      issues: [],
    });
    // on the way there it was not a possible number yet
    const early = onChange.mock.calls[3];
    expect(early[0]).toBe('+91987');
    expect(early[1]).toMatchObject({ valid: false, issues: [{ path: 'phone', code: 'phone' }] });
    expect(early[1].issues[0].message).toBe('Please enter a valid phone number');

    // another country: the same national number under its calling code
    change(country(), 'GB');
    expect(onChange).toHaveBeenLastCalledWith(
      '+449876543210',
      expect.objectContaining({ country: 'GB', dialCode: '+44' })
    );
    expect(country().value).toBe('GB');
    // a country that keeps its leading zero says so in the list
    change(country(), 'IT');
    type(number(), '06 1234 5678');
    expect(onChange.mock.calls.at(-1)?.[0]).toBe('+390612345678');
    // emptied: no number, and an issue only when it is required
    type(number(), '');
    expect(onChange.mock.calls.at(-1)).toEqual([
      '',
      expect.objectContaining({ e164: '', valid: true, issues: [] }),
    ]);
  });

  it('takes an E.164 value apart by the longest calling code, the country deciding ties', () => {
    const { ui } = setup();
    const view = (options) => {
      const box = mountAtom(ui, ui.phoneInput({ countries: COUNTRIES, ...options }));
      return [
        /** @type {HTMLSelectElement} */ (box.querySelector('select')).value,
        /** @type {HTMLInputElement} */ (box.querySelector('input')).value,
      ];
    };
    expect(view({ value: '+919876543210' })).toEqual(['IN', '9876543210']);
    expect(view({ value: '+44 20 7946 0958' })).toEqual(['GB', '2079460958']);
    // +1 is shared: the first of the list, unless the host says which
    expect(view({ value: '+14155550123' })).toEqual(['US', '4155550123']);
    expect(view({ value: '+14165550123', country: 'ca' })).toEqual(['CA', '4165550123']);
    // the longest match wins over a shorter one
    expect(view({ value: '+12423221234' })).toEqual(['BS', '3221234']);
    // a national number is shown as it is, under the given (or first) country
    expect(view({ value: '98765 43210', country: 'IN' })).toEqual(['IN', '98765 43210']);
    expect(view({ value: '020 7946 0958', country: 'GB' })).toEqual(['GB', '020 7946 0958']);
    expect(view({})).toEqual(['IN', '']);
    // a calling code the list does not have: the number as it is, never under another code
    expect(view({ value: '+8613800138000' })).toEqual(['IN', '+8613800138000']);
    expect(view({ value: '0086 138 0013 8000', country: 'GB' })).toEqual([
      'GB',
      '0086 138 0013 8000',
    ]);
    // the international call prefix 00 is a plus
    expect(view({ value: '0044 20 7946 0958' })).toEqual(['GB', '2079460958']);
    // the domain's Phone ({ countryCode, number }) is a value too
    expect(view({ value: { countryCode: '+44', number: '20 7946 0958' } })).toEqual([
      'GB',
      '20 7946 0958',
    ]);
    expect(view({ value: { countryCode: '1', number: 4165550123 }, country: 'CA' })).toEqual([
      'CA',
      '4165550123',
    ]);
    expect(view({ value: { countryCode: '+999', number: '123' }, country: 'US' })).toEqual([
      'US',
      '+999123',
    ]);
    expect(view({ value: { countryCode: '', number: '+8801712345678' } })).toEqual([
      'IN',
      '+8801712345678',
    ]);
    expect(view({ value: { countryCode: '+91' } })).toEqual(['IN', '']);
    // a broken list entry is left out
    const box = mountAtom(
      ui,
      ui.phoneInput({
        countries: [
          { code: 'IN' },
          null,
          { code: 'FR', dialCode: '+33' },
          { code: 'FR', dialCode: '+33' },
        ],
      })
    );
    expect(
      Array.from(
        /** @type {HTMLSelectElement} */ (box.querySelector('select')).options,
        (o) => o.textContent
      )
    ).toEqual(['FR (+33)']);
  });

  it('never puts a number under a calling code it was not given with', () => {
    const { ui } = setup();
    const { onChange, number, country, state } = build(ui);
    const last = () => /** @type {any[]} */ (onChange.mock.calls.at(-1));
    // a calling code the list does not have: kept as typed, reported whole, and not valid
    change(number(), '+880 1712 345678');
    expect(onChange).toHaveBeenLastCalledWith('+8801712345678', {
      country: 'IN',
      dialCode: '+91',
      national: '+880 1712 345678',
      e164: '+8801712345678',
      phone: { countryCode: '', number: '+8801712345678' },
      valid: false,
      issues: [{ path: 'phone', code: 'phone', message: 'Please enter a valid phone number' }],
    });
    expect(number().value).toBe('+880 1712 345678');
    expect(country().value).toBe('IN');
    // picking a country does not make it a number of that country
    change(country(), 'GB');
    expect(last()[0]).toBe('+8801712345678');
    expect(last()[1]).toMatchObject({ country: 'GB', valid: false });
    expect(country().value).toBe('GB');
    expect(number().value).toBe('+880 1712 345678');
    // the same with the international call prefix, and edited further
    change(number(), '00880 1712 34567');
    expect(last()[0]).toBe('+880171234567');
    expect(last()[1].valid).toBe(false);

    // typed stroke by stroke: the plus stays, and the calling code selects its country once it
    // is complete
    change(country(), 'IN');
    type(number(), '+44 20 7946 0958');
    const typed = onChange.mock.calls.slice(-16).map((call) => [call[0], call[1].country]);
    expect(typed.slice(0, 4)).toEqual([
      ['+', 'IN'],
      ['+4', 'IN'],
      ['', 'GB'],
      ['', 'GB'],
    ]);
    expect(last()[0]).toBe('+442079460958');
    expect(last()[1]).toMatchObject({ country: 'GB', valid: true, issues: [] });
    expect(state.value.country).toBe('GB');
    // 00 for the plus, and the (0) some write after the calling code
    change(number(), '0091 98765 43210');
    expect(last()[0]).toBe('+919876543210');
    expect(country().value).toBe('IN');
    change(number(), '+44 (0)20 7946 0958');
    expect(last()[0]).toBe('+442079460958');
    expect(last()[1].phone).toEqual({ countryCode: '+44', number: '2079460958' });
    // a lone plus is not a number, required or not
    change(number(), '+');
    expect(last()).toEqual(['+', expect.objectContaining({ valid: false })]);
  });

  it('knows where a leading zero or another trunk prefix belongs to the number', () => {
    const { ui } = setup();
    const onChange = vi.fn();
    const field = (country) =>
      /** @type {HTMLInputElement} */ (
        mountAtom(
          ui,
          ui.phoneInput({
            countries: [
              { code: 'IT', dialCode: '+39' },
              { code: 'CI', dialCode: '+225' },
              { code: 'FR', dialCode: '+33' },
              { code: 'RU', dialCode: '+7', trunkPrefix: '8' },
              { code: 'SM', dialCode: '+378', trunkPrefix: '0' },
            ],
            country,
            onChange,
          })
        ).querySelector('input[type="tel"]')
      );
    const e164 = (country, text) => {
      change(field(country), text);
      return onChange.mock.calls.at(-1)?.[0];
    };
    // Italy and Côte d'Ivoire dial the zero from abroad too: it stays without the list saying so
    expect(e164('IT', '06 6982 1234')).toBe('+390669821234');
    expect(e164('FR', '+39 06 6982 1234')).toBe('+390669821234');
    expect(e164('CI', '07 08 09 10 11')).toBe('+2250708091011');
    // everywhere else it is the trunk prefix and goes
    expect(e164('FR', '01 23 45 67 89')).toBe('+33123456789');
    expect(e164('IT', '+33 (0)1 23 45 67 89')).toBe('+33123456789');
    // what the list says wins over what is known
    expect(e164('SM', '0549 123456')).toBe('+378549123456');
    // a trunk prefix that is not a zero is taken off a national number only
    expect(e164('RU', '8 912 345-67-89')).toBe('+79123456789');
    expect(e164('FR', '+7 800 555 35 35')).toBe('+78005553535');
  });

  it('selects the country of a pasted international number and validates what it gets', () => {
    const { ui } = setup();
    const { onChange, number, country, state } = build(
      ui,
      {},
      { required: true, name: 'contact.phone' }
    );
    change(number(), '+44 20 7946 0958');
    expect(onChange).toHaveBeenLastCalledWith('+442079460958', {
      country: 'GB',
      dialCode: '+44',
      national: '2079460958',
      e164: '+442079460958',
      phone: { countryCode: '+44', number: '2079460958' },
      valid: true,
      issues: [],
    });
    expect(country().value).toBe('GB');
    expect(number().value).toBe('2079460958');
    expect(state.value).toEqual({ value: '2079460958', country: 'GB' });
    // too long to be a phone number
    change(number(), '1234567890123456');
    expect(onChange.mock.calls.at(-1)?.[1]).toMatchObject({
      valid: false,
      issues: [{ path: 'contact.phone', code: 'phone' }],
    });
    change(number(), '');
    expect(onChange.mock.calls.at(-1)?.[1].issues).toEqual([
      { path: 'contact.phone', code: 'required', message: 'This field is required' },
    ]);
    // other scripts' digits are digits
    change(number(), '٩٨٧٦٥٤٣٢١٠');
    expect(onChange.mock.calls.at(-1)?.[0]).toBe('+449876543210');
    // the host's own check is asked about a possible number only
    const validate = vi.fn((e164) =>
      e164.startsWith('+4470') ? 'Personal numbers cannot be used' : ''
    );
    const hooked = build(ui, { country: 'GB' }, { validate });
    change(hooked.number(), '12');
    expect(validate).not.toHaveBeenCalled();
    change(hooked.number(), '070 1234 5678');
    expect(validate).toHaveBeenCalledWith('+447012345678');
    expect(hooked.onChange.mock.calls.at(-1)?.[1]).toMatchObject({
      valid: false,
      issues: [{ path: 'phone', code: 'custom', message: 'Personal numbers cannot be used' }],
    });
    change(hooked.number(), '020 7946 0958');
    expect(hooked.onChange.mock.calls.at(-1)?.[1]).toMatchObject({ valid: true, issues: [] });

    const off = mountAtom(
      ui,
      ui.phoneInput({
        countries: COUNTRIES,
        disabled: true,
        invalid: true,
        label: 'Emergency contact',
      })
    );
    expect(/** @type {HTMLSelectElement} */ (off.querySelector('select')).disabled).toBe(true);
    const field = /** @type {HTMLInputElement} */ (
      within(off).getByRole('textbox', { name: 'Emergency contact' })
    );
    expect(field.disabled).toBe(true);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(off.firstElementChild?.className).toBe(
      'wf-phone-input wf-phone-input--invalid wf-phone-input--disabled'
    );
  });
});

describe('otpInput', () => {
  const build = (ui, initial = '', extra = {}) => {
    const onChange = vi.fn();
    const onComplete = vi.fn();
    const harness = controlled(ui, initial, (value, set) =>
      ui.otpInput({
        length: 6,
        value,
        ...extra,
        onChange: (v, detail) => {
          onChange(v, detail);
          set(v);
        },
        onComplete,
      })
    );
    const cells = () =>
      /** @type {HTMLInputElement[]} */ (Array.from(harness.box.querySelectorAll('input')));
    return { ...harness, onChange, onComplete, cells };
  };
  /** A paste event carrying `text` (jsdom has no ClipboardEvent constructor with data). */
  const paste = (el, text) => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
    el.dispatchEvent(event);
    return event;
  };

  it('renders one numeric field per digit, the first one for one-time-code autofill', () => {
    const { ui } = setup();
    const { box, cells } = build(ui, '12', { name: 'otp', id: 'otp' });
    const group = within(box).getByRole('group', { name: 'Verification code' });
    expect(group.id).toBe('otp');
    // digits always run left to right
    expect(group.getAttribute('dir')).toBe('ltr');
    expect(cells()).toHaveLength(6);
    expect(cells().map((c) => c.value)).toEqual(['1', '2', '', '', '', '']);
    expect(cells().map((c) => c.getAttribute('inputmode'))).toEqual(Array(6).fill('numeric'));
    expect(cells().map((c) => c.getAttribute('pattern'))).toEqual(Array(6).fill('[0-9]*'));
    expect(cells().map((c) => c.getAttribute('autocomplete'))).toEqual([
      'one-time-code',
      'off',
      'off',
      'off',
      'off',
      'off',
    ]);
    expect(cells().map((c) => c.getAttribute('aria-label'))).toEqual([
      'Digit 1 of 6',
      'Digit 2 of 6',
      'Digit 3 of 6',
      'Digit 4 of 6',
      'Digit 5 of 6',
      'Digit 6 of 6',
    ]);
    expect(cells()[0].name).toBe('otp');
    expect(cells()[1].hasAttribute('name')).toBe(false);
    expect(cells()[0].className).toBe('wf-otp-input__cell wf-otp-input__cell--filled');
    expectNoA11yBasics(box);

    const short = mountAtom(
      ui,
      ui.otpInput({ length: 4, label: 'PIN', mask: true, invalid: true, disabled: true })
    );
    const masked = /** @type {HTMLInputElement[]} */ (Array.from(short.querySelectorAll('input')));
    expect(masked).toHaveLength(4);
    expect(masked.every((c) => c.type === 'password' && c.disabled)).toBe(true);
    expect(masked[0].getAttribute('aria-invalid')).toBe('true');
    expect(within(short).getByRole('group', { name: 'PIN' }).className).toBe(
      'wf-otp-input wf-otp-input--invalid'
    );
    expectNoA11yBasics(short);
    // the length is kept sane, and a value longer than it is cut
    expect(
      mountAtom(ui, ui.otpInput({ length: 99, value: '1234567890123456' })).querySelectorAll(
        'input'
      )
    ).toHaveLength(12);
    expect(mountAtom(ui, ui.otpInput({})).querySelectorAll('input')).toHaveLength(6);
  });

  it('advances as digits are typed and reports the complete code once', () => {
    const { ui } = setup();
    const { state, onChange, onComplete, cells } = build(ui);
    cells()[0].focus();
    for (const digit of '48213') {
      type(/** @type {HTMLInputElement} */ (document.activeElement), digit, { replace: false });
    }
    expect(state.value).toBe('48213');
    expect(cells().map((c) => c.value)).toEqual(['4', '8', '2', '1', '3', '']);
    expect(document.activeElement).toBe(cells()[5]);
    expect(onChange).toHaveBeenLastCalledWith('48213', {
      complete: false,
      valid: false,
      issues: [],
    });
    expect(onComplete).not.toHaveBeenCalled();
    type(cells()[5], '7', { replace: false });
    expect(state.value).toBe('482137');
    expect(onChange).toHaveBeenLastCalledWith('482137', {
      complete: true,
      valid: true,
      issues: [],
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith('482137');
    // the focus stays on the last field
    expect(document.activeElement).toBe(cells()[5]);

    // typing over a filled field replaces its digit, whichever side the new one lands on
    cells()[2].value = '29';
    cells()[2].dispatchEvent(new Event('input', { bubbles: true }));
    expect(state.value).toBe('489137');
    cells()[2].value = '59';
    cells()[2].dispatchEvent(new Event('input', { bubbles: true }));
    expect(state.value).toBe('485137');
    expect(cells()[2].value).toBe('5');
    // the same digit again is no change, and leaves one digit in the field
    cells()[2].value = '55';
    cells()[2].dispatchEvent(new Event('input', { bubbles: true }));
    expect(cells()[2].value).toBe('5');
    expect(onChange).toHaveBeenCalledTimes(8);
    // what is not a digit does not get in
    type(cells()[0], 'x', { replace: false });
    expect(cells()[0].value).toBe('4');
    expect(state.value).toBe('485137');
    expect(onChange).toHaveBeenCalledTimes(8);
  });

  it('goes back with Backspace and moves with the arrow keys, Home and End', () => {
    const { ui } = setup();
    const { state, cells } = build(ui, '123');
    cells()[3].focus();
    // Backspace in an empty field: the digit before goes, and the focus with it
    expect(press(cells()[3], 'Backspace').defaultPrevented).toBe(true);
    expect(state.value).toBe('12');
    expect(document.activeElement).toBe(cells()[2]);
    // deleting the content of a filled field (the browser empties it, then "input")
    cells()[1].focus();
    cells()[1].value = '';
    cells()[1].dispatchEvent(new Event('input', { bubbles: true }));
    expect(state.value).toBe('1');
    expect(document.activeElement).toBe(cells()[1]);
    // Backspace in a filled field is left to the browser
    expect(press(cells()[0], 'Backspace').defaultPrevented).toBe(false);
    // typing into a later field never leaves a gap
    type(cells()[4], '9', { replace: false });
    expect(state.value).toBe('19');
    expect(cells().map((c) => c.value)).toEqual(['1', '9', '', '', '', '']);
    expect(document.activeElement).toBe(cells()[2]);

    expect(press(cells()[2], 'ArrowLeft').defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cells()[1]);
    press(cells()[1], 'ArrowRight');
    press(cells()[2], 'ArrowRight');
    expect(document.activeElement).toBe(cells()[3]);
    press(cells()[3], 'Home');
    expect(document.activeElement).toBe(cells()[0]);
    press(cells()[0], 'ArrowLeft');
    expect(document.activeElement).toBe(cells()[0]);
    // End: the first empty field
    press(cells()[0], 'End');
    expect(document.activeElement).toBe(cells()[2]);
    expect(press(cells()[2], 'ArrowLeft', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press(cells()[2], 'Tab').defaultPrevented).toBe(false);
  });

  it('spreads a pasted or autofilled code over the fields', () => {
    const { ui } = setup();
    const { state, onComplete, cells } = build(ui);
    // pasted with noise around it, into any field
    const event = paste(cells()[3], 'Your code is 739 204.');
    expect(event.defaultPrevented).toBe(true);
    expect(state.value).toBe('739204');
    expect(cells().map((c) => c.value)).toEqual(['7', '3', '9', '2', '0', '4']);
    expect(document.activeElement).toBe(cells()[5]);
    expect(onComplete).toHaveBeenCalledWith('739204');
    // a paste with nothing usable is left to the browser
    expect(paste(cells()[0], 'no digits').defaultPrevented).toBe(false);
    expect(state.value).toBe('739204');

    // part of a code goes in where it was pasted
    const partial = build(ui, '12');
    paste(partial.cells()[1], '99');
    expect(partial.state.value).toBe('199');
    expect(document.activeElement).toBe(partial.cells()[3]);

    // autofill (autocomplete="one-time-code") puts the whole code into the first field
    const auto = build(ui);
    auto.cells()[0].value = '551842';
    auto.cells()[0].dispatchEvent(new Event('input', { bubbles: true }));
    expect(auto.state.value).toBe('551842');
    expect(auto.cells().map((c) => c.value)).toEqual(['5', '5', '1', '8', '4', '2']);
    expect(auto.onComplete).toHaveBeenCalledWith('551842');
  });

  it('takes letters as well when asked to', () => {
    const { ui } = setup();
    const { state, cells } = build(ui, '', { type: 'alphanumeric', length: 4 });
    expect(cells()).toHaveLength(4);
    expect(cells()[0].getAttribute('inputmode')).toBe('text');
    expect(cells()[0].getAttribute('autocapitalize')).toBe('characters');
    type(cells()[0], 'A', { replace: false });
    type(cells()[1], '7', { replace: false });
    type(cells()[2], '-', { replace: false });
    expect(state.value).toBe('A7');
  });

  it('takes Backspace from a touch keyboard and runs the validate hook on a complete code', () => {
    const { ui } = setup();
    const validate = vi.fn((code) => (code === '0000' ? 'This code has expired' : null));
    const { state, onChange, onComplete, cells } = build(ui, '12', {
      length: 4,
      validate,
      name: 'otp',
    });
    // no usable keydown on touch keyboards: "beforeinput" says what is about to happen
    const before = (el, inputType) => {
      const event = new Event('beforeinput', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'inputType', { value: inputType });
      el.dispatchEvent(event);
      return event;
    };
    cells()[2].focus();
    expect(before(cells()[2], 'insertText').defaultPrevented).toBe(false);
    expect(before(cells()[2], 'deleteContentBackward').defaultPrevented).toBe(true);
    expect(state.value).toBe('1');
    expect(document.activeElement).toBe(cells()[1]);
    // in a filled field, and in the first one, the browser does the deleting
    expect(before(cells()[0], 'deleteContentBackward').defaultPrevented).toBe(false);
    expect(validate).not.toHaveBeenCalled();

    cells()[0].value = '0000';
    cells()[0].dispatchEvent(new Event('input', { bubbles: true }));
    expect(validate).toHaveBeenCalledWith('0000');
    expect(onChange).toHaveBeenLastCalledWith('0000', {
      complete: true,
      valid: false,
      issues: [{ path: 'otp', code: 'custom', message: 'This code has expired' }],
    });
    expect(onComplete).toHaveBeenCalledWith('0000');
  });
});

describe('dateInput', () => {
  const build = (ui, initial = '', extra = {}) => {
    const onChange = vi.fn();
    const harness = controlled(ui, initial, (value, set) =>
      ui.dateInput({
        id: 'dob',
        name: 'dob',
        value,
        ...extra,
        onChange: (v, detail) => {
          onChange(v, detail);
          set(v);
        },
      })
    );
    const input = () => /** @type {HTMLInputElement} */ (harness.box.querySelector('input'));
    return { ...harness, onChange, input };
  };

  it('is a text field with a numeric keypad that says its format, no native date picker', () => {
    const { ui } = setup({ prefs: { locale: 'en-GB' } });
    const { box, input } = build(ui, '2026-11-22', { autocomplete: 'bday', required: true });
    expect(input().type).toBe('text');
    expect(input().getAttribute('inputmode')).toBe('numeric');
    expect(input().getAttribute('autocomplete')).toBe('bday');
    expect(input().getAttribute('placeholder')).toBe('DD/MM/YYYY');
    expect([input().id, input().name, input().required]).toEqual(['dob', 'dob', true]);
    // an ISO value is shown the way it is typed
    expect(input().value).toBe('22/11/2026');
    const hint = /** @type {HTMLElement} */ (
      document.getElementById(String(input().getAttribute('aria-describedby')))
    );
    expect(hint.textContent).toBe('Format: DD/MM/YYYY');
    expect(input().hasAttribute('aria-invalid')).toBe(false);
    // named by a form field, or by its own label
    const row = mountAtom(
      ui,
      ui.formField({ id: 'dep', label: 'Departure', hint: 'Local date', input: ui.dateInput({}) })
    );
    const field = within(row).getByLabelText('Departure');
    expect(field.id).toBe('dep');
    expect(String(field.getAttribute('aria-describedby')).split(' ')).toHaveLength(2);
    expectNoA11yBasics(row);
    const alone = mountAtom(
      ui,
      ui.dateInput({ label: 'Return date', placeholder: 'e.g. 22/11/2026', disabled: true })
    );
    const named = /** @type {HTMLInputElement} */ (
      within(alone).getByRole('textbox', { name: 'Return date' })
    );
    expect(named.getAttribute('placeholder')).toBe('e.g. 22/11/2026');
    expect(named.disabled).toBe(true);
    expect(named.getAttribute('autocomplete')).toBe('off');
    expectNoA11yBasics(alone);
    expectNoA11yBasics(box);
  });

  it('reads what is typed: with separators, without, or as an ISO date', () => {
    const { ui } = setup({ prefs: { locale: 'en-GB' } });
    const { state, onChange, input } = build(ui);
    type(input(), '5/3/2027');
    expect(state.value).toBe('2027-03-05');
    // once it is a date it is shown in full
    expect(input().value).toBe('05/03/2027');
    expect(onChange).toHaveBeenLastCalledWith('2027-03-05', {
      iso: '2027-03-05',
      text: '5/3/2027',
      valid: true,
      issues: [],
    });
    // on the way there the text is kept as typed and reported as not a date yet
    expect(onChange.mock.calls[2]).toEqual([
      '5/3',
      {
        iso: null,
        text: '5/3',
        valid: false,
        issues: [{ path: 'dob', code: 'date', message: 'Please enter a valid date' }],
      },
    ]);
    // eight digits from a keypad without a slash
    type(input(), '22112026');
    expect(state.value).toBe('2026-11-22');
    expect(input().value).toBe('22/11/2026');
    // other separators, and an ISO date whatever the locale's order
    change(input(), '1.2.2026');
    expect(state.value).toBe('2026-02-01');
    change(input(), '2026-12-31');
    expect(state.value).toBe('2026-12-31');
    expect(input().value).toBe('31/12/2026');
    // four digits in front are the year, whatever separates them
    change(input(), '2027/1/9');
    expect(state.value).toBe('2027-01-09');
    change(input(), '2027.10.31');
    expect(state.value).toBe('2027-10-31');
    change(input(), ' 07 - 08 - 2026 ');
    expect(state.value).toBe('2026-08-07');
    // emptied
    change(input(), '');
    expect(onChange).toHaveBeenLastCalledWith('', { iso: null, text: '', valid: true, issues: [] });
  });

  it('accepts only real calendar dates', () => {
    const { ui } = setup({ prefs: { locale: 'en-GB' } });
    const { onChange, input } = build(ui);
    const verdict = (text) => {
      change(input(), text);
      const [value, detail] = /** @type {any[]} */ (onChange.mock.calls.at(-1));
      return detail.valid ? value : detail.issues[0].code;
    };
    expect(verdict('29/02/2028')).toBe('2028-02-29'); // a leap year
    expect(verdict('29/02/2027')).toBe('date');
    expect(verdict('29/02/2100')).toBe('date'); // not a leap year
    expect(verdict('29/02/2000')).toBe('2000-02-29');
    expect(verdict('31/04/2026')).toBe('date');
    expect(verdict('00/01/2026')).toBe('date');
    expect(verdict('01/13/2026')).toBe('date');
    expect(verdict('1/1/26')).toBe('date'); // the year in full
    expect(verdict('tomorrow')).toBe('date');
    expect(verdict('1/2/3/4')).toBe('date');
    expect(verdict('2026/02/30')).toBe('date');
    // digits around other text are not a date
    expect(verdict('22/11/2026x')).toBe('date');
    expect(verdict('22nd 11 2026')).toBe('date');
    expect(verdict('2026-11-22T10:00')).toBe('date');
    expect(verdict('2026\u5e7411\u670822\u65e5')).toBe('2026-11-22'); // year, month, day signs
    expect(verdict('2026-13-01')).toBe('date');
    // the text that is not a date stays in the field for the user to fix
    expect(input().value).toBe('2026-13-01');
  });

  it('validates against min and max and marks a date outside them', () => {
    const { ui } = setup({ prefs: { locale: 'en-GB' } });
    const { onChange, input } = build(ui, '', {
      min: '2026-11-01',
      max: new Date(2026, 10, 30),
      required: true,
    });
    change(input(), '31/10/2026');
    expect(onChange).toHaveBeenLastCalledWith('2026-10-31', {
      iso: '2026-10-31',
      text: '31/10/2026',
      valid: false,
      issues: [
        {
          path: 'dob',
          code: 'min',
          message: `Enter a date on or after ${ui.fmt.date('2026-11-01')}`,
        },
      ],
    });
    expect(onChange.mock.calls.at(-1)?.[1].issues[0].message).toContain('1 Nov 2026');
    // the complete date outside the range is marked at once
    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(input().parentElement?.className).toBe('wf-date-input wf-date-input--invalid');
    change(input(), '01/12/2026');
    expect(onChange.mock.calls.at(-1)?.[1].issues).toEqual([
      {
        path: 'dob',
        code: 'max',
        message: `Enter a date on or before ${ui.fmt.date('2026-11-30')}`,
      },
    ]);
    // the bounds themselves are fine
    change(input(), '01/11/2026');
    expect(onChange.mock.calls.at(-1)?.[1]).toMatchObject({ valid: true, issues: [] });
    expect(input().hasAttribute('aria-invalid')).toBe(false);
    change(input(), '30/11/2026');
    expect(onChange.mock.calls.at(-1)?.[1].valid).toBe(true);
    // required
    change(input(), '');
    expect(onChange.mock.calls.at(-1)?.[1].issues).toEqual([
      { path: 'dob', code: 'required', message: 'This field is required' },
    ]);
    // unfinished text is not marked while it is typed (the host decides when to show its issue)
    change(input(), '30/1');
    expect(input().hasAttribute('aria-invalid')).toBe(false);
    // … and may mark the field itself
    const marked = mountAtom(ui, ui.dateInput({ label: 'Date', value: '30/1', invalid: true }));
    expect(marked.querySelector('input')?.getAttribute('aria-invalid')).toBe('true');
  });

  it('reports the same when the field is left (onCommit)', () => {
    const { ui } = setup({ prefs: { locale: 'en-GB' } });
    const onCommit = vi.fn();
    const box = mountAtom(ui, ui.dateInput({ label: 'Date', min: '2026-01-01', onCommit }));
    const input = /** @type {HTMLInputElement} */ (box.querySelector('input'));
    input.value = '31/12/2025';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onCommit).toHaveBeenCalledWith(
      '2025-12-31',
      expect.objectContaining({ valid: false, issues: [expect.objectContaining({ code: 'min' })] }),
      expect.anything()
    );
  });

  it('asks the validate hook about a date that passed its own checks', () => {
    const { ui } = setup({ prefs: { locale: 'en-GB' } });
    const validate = vi.fn((iso) =>
      iso > '2008-11-22' ? { code: 'age', message: 'An adult must be 18 or older' } : undefined
    );
    const { onChange, input } = build(ui, '', { max: '2026-11-22', validate });
    change(input(), '01/01/2015');
    expect(validate).toHaveBeenCalledWith('2015-01-01');
    expect(onChange.mock.calls.at(-1)?.[1]).toMatchObject({
      iso: '2015-01-01',
      valid: false,
      issues: [{ path: 'dob', code: 'age', message: 'An adult must be 18 or older' }],
    });
    change(input(), '01/01/1990');
    expect(onChange.mock.calls.at(-1)?.[1]).toMatchObject({ valid: true, issues: [] });
    // not asked about what is no date, or outside the range
    validate.mockClear();
    change(input(), '01/01');
    change(input(), '01/01/2030');
    expect(validate).not.toHaveBeenCalled();
  });

  it('follows the order of the locale, or a format of the host', () => {
    const us = setup({ prefs: { locale: 'en-US' } });
    const american = build(us.ui, '2026-11-22');
    expect(american.input().getAttribute('placeholder')).toBe('MM/DD/YYYY');
    expect(american.input().value).toBe('11/22/2026');
    change(american.input(), '3/5/2027');
    expect(american.state.value).toBe('2027-03-05');
    change(american.input(), '03052027');
    expect(american.state.value).toBe('2027-03-05');

    const de = setup({ prefs: { locale: 'de-DE' } });
    const german = build(de.ui, '2026-11-22');
    expect(german.input().getAttribute('placeholder')).toBe('DD.MM.YYYY');
    expect(german.input().value).toBe('22.11.2026');

    const { ui } = setup();
    const iso = build(ui, '2026-11-22', { format: 'YYYY-MM-DD' });
    expect(iso.input().getAttribute('placeholder')).toBe('YYYY-MM-DD');
    expect(iso.input().value).toBe('2026-11-22');
    change(iso.input(), '20270305');
    expect(iso.state.value).toBe('2027-03-05');
    // a format that is none falls back to the locale's
    const odd = build(ui, '', { format: 'whenever' });
    expect(odd.input().getAttribute('placeholder')).toMatch(/^(DD|MM)\/(DD|MM)\/YYYY$/);
    // digits of other scripts are read as digits
    change(odd.input(), '٢٠٢٦-١١-٢٢'.replace(/-/g, '/'));
    expect(odd.state.value).toBe('2026-11-22');
    change(odd.input(), '٢٠٢٦/١٣/٢٢');
    expect(odd.onChange.mock.calls.at(-1)?.[1].valid).toBe(false);
    const arabic = build(ui, '', { format: 'DD/MM/YYYY' });
    change(arabic.input(), '٢٢/١١/٢٠٢٦');
    expect(arabic.state.value).toBe('2026-11-22');
  });
});

// ── the stylesheet ──────────────────────────────────────────────────────────────────────────────

describe('styles/primitives.css', () => {
  const css = readFileSync(join(ROOT, 'src/ui/styles/primitives.css'), 'utf8');
  const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

  it('follows the rules of a stylesheet partial', () => {
    expectScopedCss(css);
    expect(css.startsWith('/*')).toBe(true);
  });

  it('uses only tokens of core.css and its own block tokens', () => {
    const core = readFileSync(join(ROOT, 'src/ui/styles/core.css'), 'utf8');
    const defined = new Set(Array.from(core.matchAll(/(--wf-[\w-]+)\s*:/g), (m) => m[1]));
    const own = Array.from(code.matchAll(/(--wf-[\w-]+)\s*:/g), (m) => m[1]);
    // a token of its own belongs to one of its blocks and replaces none of the core
    for (const name of own) {
      expect(defined.has(name), name).toBe(false);
      expect(name).toMatch(
        /^--wf-(modal|sheet|toast|range-slider|empty-state|error-state|tooltip|popover|phone-input)-[a-z-]+$/
      );
    }
    for (const [, name] of code.matchAll(/var\((--wf-[\w-]+)/g)) {
      expect(defined.has(name) || own.includes(name), name).toBe(true);
    }
  });

  it('styles only classes the primitives render', async () => {
    const { ui, container } = setup();
    const anchor = hostButton('Anchor');
    const dialogs = [
      ui.modal({
        title: 'T',
        content: 'c',
        size: 'sm',
        actions: [
          { label: 'A', variant: 'primary' },
          { label: 'B', variant: 'danger' },
        ],
      }),
      ui.modal({ title: 'T', content: 'c', size: 'lg' }),
      ui.modal({ title: 'T', content: 'c', size: 'full' }),
      ui.sheet({
        title: 'S',
        content: 'c',
        size: 'half',
        actions: [
          { label: 'A', variant: 'primary' },
          { label: 'B', variant: 'danger' },
        ],
      }),
      ui.sheet({ title: 'S', content: 'c', size: 'full' }),
    ];
    dialogs.forEach((dialog) => dialog.open());
    for (const type of ['info', 'success', 'warning', 'error']) {
      ui.toast(type, { type, action: { label: 'Undo' } });
    }
    ui.countdown(container, { until: Date.now() + 5000, warnAtMs: 10000 });
    ui.countdown(container, { until: Date.now() - 1 });
    ui.tabs(container, {
      items: [{ id: 'a', label: 'A', content: 'x', badge: 1 }],
      orientation: 'vertical',
    });
    ui.stepper(container, {
      steps: [{ id: 'a', label: 'A', description: 'd' }, 'b', 'c'],
      current: 'b',
      orientation: 'vertical',
      onNavigate: () => {},
    });
    ui.accordion(container, { items: [{ id: 'a', title: 'A', content: 'x', open: true }] });
    ui.rangeSlider(container, { min: 0, max: 10, value: [10, 10], disabled: true });
    ui.pagination(container, { page: 5, pageCount: 20 });
    ui.infiniteScroll(container, { onMore: () => new Promise(() => {}) }).load();
    ui.infiniteScroll(container, { hasMore: false, endText: 'End' });
    ui.loadingOverlay(container, true);
    ui.tooltip(anchor, 'Tip').show();
    ui.popover(anchor, 'Pop', { showClose: true, trigger: 'manual' }).show();
    mountAtom(ui, [
      ...['card', 'row', 'form', 'seatmap'].map((kind) => ui.skeleton(kind)),
      ui.emptyState({ icon: 'search', title: 'T', text: 't', action: { label: 'A' } }),
      ui.errorState(new NetworkError('x'), { retry: () => {} }),
      ...['neutral', 'primary', 'info', 'success', 'warning', 'danger'].map((v) => ui.badge(v, v)),
      ui.airlineLogo('AI', { src: '/ai.png' }),
      ui.priceText(
        { amount: '1', currency: 'EUR' },
        { perPax: true, strike: { amount: '2', currency: 'EUR' } }
      ),
      ui.durationText(90),
      ui.formField({
        id: 'a',
        label: 'L',
        hint: 'h',
        error: 'e',
        required: true,
        input: ui.select({ options: ['x'] }),
      }),
      ui.formField({
        id: 'b',
        label: 'L',
        optional: true,
        input: ui.rangeSlider(null, {}).el || h('div'),
      }),
      ui.checkbox({ label: 'C', hint: 'h', invalid: true, disabled: true }),
      ui.radioGroup({
        legend: 'R',
        orientation: 'horizontal',
        options: [{ value: 'a', label: 'A', hint: 'h', disabled: true }],
      }),
      ui.phoneInput({ countries: [{ code: 'IN', dialCode: '91' }] }),
      ui.otpInput({ length: 2, value: '1' }),
      ui.dateInput({ label: 'D' }),
    ]);
    await flush();
    const rendered = new Set(['wf-loading-overlay-host']);
    for (const node of Array.from(document.body.querySelectorAll('[class]'))) {
      for (const name of Array.from(node.classList)) rendered.add(name);
    }
    const styled = new Set(Array.from(code.matchAll(/\.(wf-[a-z0-9_-]+)/g), (m) => m[1]));
    expect(styled.size).toBeGreaterThan(100);
    expect(Array.from(styled).filter((name) => !rendered.has(name))).toEqual([]);
    expectNoA11yBasics(document.body);
  });
});

// ── without a DOM ───────────────────────────────────────────────────────────────────────────────

describe('without a DOM', () => {
  it('imports in plain Node and runs every builder headless', () => {
    const script = `
      import { components, messages } from './src/ui/primitives.js';
      import { createUI } from './src/ui/core.js';
      import { createClient } from './src/core/client.js';
      if (typeof document !== 'undefined' || typeof window !== 'undefined') throw new Error('a DOM exists');
      const client = createClient({ baseUrl: 'https://api.ota.com', autoBootstrap: false, storage: 'memory', modules: {} });
      const ui = createUI(client, { components });
      const out = {};
      const modal = ui.modal({ title: 'Headless' });
      modal.open();
      out.dialogs = client.store.getState().ui.dialogs.map((d) => d.title);
      modal.close();
      out.confirm = await ui.confirm({ title: 'Sure?' });
      const dismiss = ui.toast('Saved', { durationMs: 0 });
      out.toasts = client.store.getState().ui.toasts.map((t) => t.message);
      dismiss();
      out.toastsAfter = client.store.getState().ui.toasts.length;
      const tabs = ui.tabs(null, { items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] });
      tabs.actions.move('next');
      out.tab = tabs.getValue();
      const slider = ui.rangeSlider(null, { min: 0, max: 10, value: [2, 8] });
      slider.actions.nudge('low', 'End');
      out.range = slider.getValue();
      const pages = ui.pagination(null, { page: 1, pageCount: 3 });
      pages.next();
      out.page = pages.getValue();
      const clock = ui.countdown(null, { until: Date.now() + 60000 });
      out.remaining = clock.getState().remainingMs > 0;
      out.tooltip = ui.tooltip(null, 'Tip').el;
      out.popover = ui.popover(null, 'Pop').getState().open;
      out.overlay = ui.loadingOverlay(null).getState().on;
      out.scroll = ui.infiniteScroll(null, {}).getState().done;
      out.accordion = ui.accordion(null, { items: [{ id: 'a', title: 'A', open: true }] }).getValue();
      out.stepper = ui.stepper(null, { steps: ['a', 'b'], current: 'b' }).getValue();
      // the atoms are plain data: virtual nodes, no document needed
      out.badge = ui.badge('New', 'success').props.class;
      out.price = ui.priceText({ amount: '5', currency: 'USD' }).children.length > 0;
      out.field = ui.formField({ id: 'x', label: 'L', input: ui.dateInput({}) }).tag;
      out.messages = Object.keys(messages).length > 0;
      ui.destroy(); client.destroy();
      process.stdout.write(JSON.stringify(out));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(JSON.parse(stdout)).toEqual({
      dialogs: ['Headless'],
      confirm: false,
      toasts: ['Saved'],
      toastsAfter: 0,
      tab: 'b',
      range: [8, 8],
      page: 2,
      remaining: true,
      tooltip: null,
      popover: false,
      overlay: true,
      scroll: false,
      accordion: ['a'],
      stepper: 'b',
      badge: 'wf-badge wf-badge--success',
      price: true,
      field: 'div',
      messages: true,
    });
  });

  it('touches no global at import time', async () => {
    vi.resetModules();
    const names = ['document', 'window', 'navigator', 'localStorage', 'requestAnimationFrame'];
    for (const name of names) vi.stubGlobal(name, undefined);
    try {
      const fresh = await import('../../src/ui/primitives.js');
      expect(Object.keys(fresh.components)).toEqual(DOCUMENTED);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
