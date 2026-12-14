// @vitest-environment jsdom
// Tests for test/helpers/ui.js: the stub-module test client, mountUI, the user-like events, flush,
// the role / name queries and the accessibility floor that every UI test file builds on. They use
// the real src/ui/core.js and never the network.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  a11yIssues,
  accessibleName,
  change,
  click,
  createUiTestClient,
  expectNoA11yBasics,
  flush,
  isInaccessible,
  mountUI,
  press,
  roleOf,
  stubPaymentsPort,
  tab,
  type,
  within,
} from './ui.js';
import { TEST_USER } from './ctx.js';
import { createBuilder, h, html, render } from '../../src/ui/core.js';
import { ConfigError, UnsupportedError, ValidationError } from '../../src/errors/index.js';

/** @type {Array<() => void>} */
const cleanups = [];
afterEach(() => {
  while (cleanups.length) /** @type {() => void} */ (cleanups.pop())();
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** @param {import('../../src/ui/core.js').VChild} vnode */
function show(vnode) {
  const el = document.body.appendChild(document.createElement('div'));
  render(el, vnode);
  return el;
}

describe('createUiTestClient', () => {
  it('builds a real client around stub modules', async () => {
    const search = { create: vi.fn().mockResolvedValue({ id: 's1' }), history: { list: vi.fn() } };
    const destroyTrips = vi.fn();
    const client = createUiTestClient({
      modules: {
        search,
        trips: { list: vi.fn(), destroy: destroyTrips },
        offers: (ctx) => {
          ctx.store.registerSlice('offers', { initial: { selection: null } });
          return { select: (id) => ctx.store.set('offers', { selection: id }), destroy() {} };
        },
        skipped: null,
      },
    });
    expect(client.search.create).toBe(search.create);
    expect(client.search.history.list).toBe(search.history.list);
    expect(client.search.destroy).toBeTypeOf('function');
    expect(search.destroy).toBeUndefined();
    await expect(client.search.create({ a: 1 })).resolves.toEqual({ id: 's1' });
    client.offers.select('o1');
    expect(client.store.get('offers.selection')).toBe('o1');
    expect(client.wallet).toBeUndefined();
    expect(client.skipped).toBeUndefined();
    expect(client.payments.isNull).toBe(true);
    await expect(client.payments.methods()).rejects.toBeInstanceOf(UnsupportedError);
    expect(client.auth.isAuthenticated()).toBe(false);
    expect(client.getConfig().baseUrl).toBe('https://api.ota.com');
    client.destroy();
    expect(destroyTrips).toHaveBeenCalledTimes(1);
    expect(client.isDestroyed()).toBe(true);
  });

  it('seeds state, prefs, the session and a payments port', () => {
    const client = createUiTestClient({
      modules: { search: () => ({ destroy() {} }) },
      state: {
        search: { status: 'complete', visibleIds: ['a'] },
        prefs: {
          locale: 'en-GB',
          currency: 'GBP',
          market: null,
          homeAirport: 'LHR',
          pricePer: 'pax',
          hour12: null,
        },
      },
      prefs: { locale: 'en-in', currency: 'inr', market: 'IN', hour12: true, pricePer: 'total' },
      authenticated: true,
      payments: {
        methods: vi.fn().mockResolvedValue([{ type: 'card' }]),
        credits: { applied: () => ['w'] },
      },
      config: { features: { newCheckout: true } },
    });
    cleanups.push(() => client.destroy());
    expect(client.store.get('search')).toEqual({ status: 'complete', visibleIds: ['a'] });
    expect(client.getPrefs()).toMatchObject({
      locale: 'en-IN',
      currency: 'INR',
      market: 'IN',
      homeAirport: 'LHR',
      hour12: true,
      pricePer: 'total',
    });
    expect(client.i18n.getLocale()).toBe('en-IN');
    expect(client.auth.isAuthenticated()).toBe(true);
    expect(client.auth.getUser()).toEqual(TEST_USER);
    expect(client.payments.isNull).toBeUndefined();
    expect(client.payments.credits.applied()).toEqual(['w']);
    expect(client.payments.savedMethods.list).toBeTypeOf('function');
    expect(client.features.isEnabled('newCheckout')).toBe(true);

    const other = createUiTestClient({ authenticated: { id: 'u9', email: 'x@example.com' } });
    cleanups.push(() => other.destroy());
    expect(other.auth.getUser()).toMatchObject({ id: 'u9' });
  });

  it('rejects malformed options', () => {
    expect(() => createUiTestClient(/** @type {any} */ ('x'))).toThrow(ConfigError);
    expect(() => createUiTestClient({ modules: /** @type {any} */ ([]) })).toThrow(ConfigError);
    expect(() => createUiTestClient({ state: /** @type {any} */ (5) })).toThrow(ConfigError);
    expect(() => createUiTestClient({ modules: { search: /** @type {any} */ (5) } })).toThrow(
      ConfigError
    );
  });

  it('gives a complete stub payments port', async () => {
    const pay = vi.fn().mockResolvedValue({ status: 'succeeded' });
    const port = stubPaymentsPort({ pay, gateways: { list: () => ['stripe'] } });
    await expect(port.methods()).resolves.toEqual([]);
    await expect(port.createIntent()).resolves.toBeUndefined();
    await expect(port.pay()).resolves.toEqual({ status: 'succeeded' });
    expect(port.intent()).toBeNull();
    expect(port.credits.applied()).toEqual([]);
    expect(port.gateways.list()).toEqual(['stripe']);
    expect(port.gateways.register).toBeTypeOf('function');
    expect(vi.isMockFunction(stubPaymentsPort().confirm)).toBe(true);
  });
});

describe('mountUI', () => {
  it('creates a ui, a container and a cleanup', () => {
    const { ui, client, container, cleanup } = mountUI({
      modules: { search: { create: vi.fn() } },
    });
    expect(container.parentNode).toBe(document.body);
    expect(ui.client).toBe(client);
    expect(ui.options.injectStyles).toBe(false);
    expect(ui.available('search.create')).toBe(true);
    const handle = createBuilder(ui, 'demo', container, {}, () => ({
      view: () => h('p', null, 'hi'),
    }));
    expect(container.textContent).toBe('hi');
    cleanup();
    cleanup();
    expect(handle.destroyed).toBe(true);
    expect(ui.destroyed).toBe(true);
    expect(client.isDestroyed()).toBe(true);
    expect(container.isConnected).toBe(false);
  });

  it('accepts an existing client and ui options', () => {
    const client = createUiTestClient({ prefs: { locale: 'ar' } });
    const badge = (ui, text) => h('span', { class: ui.cls('badge') }, text);
    const mounted = mountUI(client, {
      classPrefix: 'x',
      components: { badge },
      injectStyles: true,
      cssText: 'a{}',
    });
    cleanups.push(mounted.cleanup);
    expect(mounted.client).toBe(client);
    expect(mounted.ui.badge('New').props.class).toBe('x-badge');
    expect(mounted.ui.direction()).toBe('rtl');
    expect(document.querySelectorAll('style[data-wf-styles]')).toHaveLength(1);
    mounted.cleanup();
    expect(document.querySelectorAll('style[data-wf-styles]')).toHaveLength(0);
  });
});

describe('events', () => {
  it('click focuses, fires the mouse sequence and skips disabled controls', () => {
    const log = [];
    const on = (/** @type {Event} */ e) => log.push(e.type);
    const el = show(
      html`<div>
        <button type="button" id="a" onMouseDown=${on} onMouseUp=${on} onClick=${on} onFocus=${on}>
          A
        </button>
        <button type="button" id="b" disabled onClick=${on}>B</button>
        <span id="c" onMouseDown=${(e) => e.preventDefault()} onClick=${on}>C</span>
      </div>`
    );
    const a = el.querySelector('#a');
    expect(click(a)).toBe(a);
    expect(log).toEqual(['mousedown', 'focus', 'mouseup', 'click']);
    expect(document.activeElement).toBe(a);
    click(el.querySelector('#b'));
    click(el.querySelector('#c'), { ctrlKey: true });
    expect(log).toEqual(['mousedown', 'focus', 'mouseup', 'click', 'click']);
    expect(document.activeElement).toBe(a);
    expect(() => click(null)).toThrow(ValidationError);
    expect(() => click(el.querySelector('#nope'))).toThrow(/an element is required/);
  });

  it('type fires per-character key and input events, change sets a value in one step', () => {
    const inputs = [];
    const keys = [];
    const changes = vi.fn();
    const el = show(
      html`<form>
        <input
          aria-label="City"
          value="old"
          onInput=${(e) => inputs.push([e.target.value, e.data ?? null])}
          onKeyDown=${(e) => {
            keys.push(e.key);
            if (e.key === 'x') e.preventDefault();
          }}
          onChange=${changes}
        />
        <input aria-label="Locked" readonly value="keep" />
        <select aria-label="Cabin" onChange=${changes}>
          <option value="economy">Economy</option>
          <option value="business">Business</option>
        </select>
        <input type="checkbox" aria-label="Direct" onChange=${changes} />
      </form>`
    );
    const city = /** @type {HTMLInputElement} */ (within(el).getByLabelText('City'));
    type(city, 'Dxl');
    expect(city.value).toBe('Dl');
    expect(document.activeElement).toBe(city);
    expect(keys).toEqual(['D', 'x', 'l']);
    expect(inputs).toEqual([
      ['', null],
      ['D', 'D'],
      ['Dl', 'l'],
    ]);
    type(city, 'hi', { replace: false });
    expect(city.value).toBe('Dlhi');
    expect(changes).not.toHaveBeenCalled();
    expect(
      type(/** @type {HTMLInputElement} */ (within(el).getByLabelText('Locked')), 'x').value
    ).toBe('keep');

    const cabin = /** @type {HTMLSelectElement} */ (
      within(el).getByRole('combobox', { name: 'Cabin' })
    );
    change(cabin, 'business');
    expect(cabin.value).toBe('business');
    const direct = /** @type {HTMLInputElement} */ (within(el).getByRole('checkbox'));
    change(direct, true);
    expect(direct.checked).toBe(true);
    change(city, 42);
    expect(city.value).toBe('42');
    expect(changes).toHaveBeenCalledTimes(3);
  });

  it('press fires keydown and keyup and applies the default action of Enter and Space', () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn((e) => e.preventDefault());
    const onKeyUp = vi.fn();
    const el = show(
      html`<form onSubmit=${onSubmit}>
        <input aria-label="Query" onKeyUp=${onKeyUp} />
        <button type="button" onClick=${onClick}>Go</button>
        <div role="button" tabindex="0" onClick=${onClick}>Custom</div>
        <a href="#x" onClick=${onClick}>Link</a>
        <button type="button" onClick=${onClick} onKeyDown=${(e) => e.preventDefault()}>
          Blocked
        </button>
        <input type="checkbox" aria-label="Opt" />
      </form>`
    );
    const q = within(el);
    const down = press(q.getByLabelText('Query'), 'Enter', { shiftKey: true });
    expect(down.type).toBe('keydown');
    expect(down.shiftKey).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onKeyUp).toHaveBeenCalledTimes(1);
    press(q.getByLabelText('Query'), 'a');
    expect(onSubmit).toHaveBeenCalledTimes(1);

    press(q.getByRole('button', { name: 'Go' }), 'Enter');
    press(q.getByRole('button', { name: 'Go' }), ' ');
    press(q.getByRole('button', { name: 'Custom' }), 'Enter');
    press(q.getByRole('link'), 'Enter');
    press(q.getByRole('link'), ' ');
    expect(onClick).toHaveBeenCalledTimes(4);
    expect(press(q.getByRole('button', { name: 'Blocked' }), 'Enter').defaultPrevented).toBe(true);
    expect(onClick).toHaveBeenCalledTimes(4);
    const opt = /** @type {HTMLInputElement} */ (q.getByRole('checkbox'));
    press(opt, 'Enter');
    expect(opt.checked).toBe(false);
    press(opt, ' ');
    expect(opt.checked).toBe(true);
  });

  it('tab walks the tabbable elements and respects preventDefault', () => {
    const el = show(
      html`<div>
        <button type="button" id="one">1</button>
        <button type="button" disabled>skip</button>
        <a href="#x" id="two">2</a>
        <input id="three" aria-label="3" />
      </div>`
    );
    const id = () => /** @type {HTMLElement} */ (document.activeElement).id;
    expect(/** @type {HTMLElement} */ (tab()).id).toBe('one');
    tab();
    tab();
    expect(id()).toBe('three');
    tab();
    expect(id()).toBe('one');
    tab({ shift: true });
    expect(id()).toBe('three');
    el.addEventListener('keydown', (e) => e.preventDefault());
    tab({ shift: true });
    expect(id()).toBe('three');
  });

  it('flush settles microtasks, batched renders and animation frames', async () => {
    const { ui, container, cleanup } = mountUI();
    cleanups.push(cleanup);
    /** @type {any} */
    let context;
    createBuilder(ui, 'async', container, {}, (ctx) => {
      context = ctx;
      ctx.set({ n: 0 });
      return { view: (state) => h('output', null, state.n) };
    });
    const text = () => container.querySelector('output')?.textContent;
    Promise.resolve()
      .then(() => null)
      .then(() => context.set({ n: 1 }));
    expect(text()).toBe('0');
    await flush();
    expect(text()).toBe('1');
    setTimeout(() => context.set({ n: 2 }), 0);
    await flush();
    expect(text()).toBe('2');

    vi.useFakeTimers();
    context.timers.requestAnimationFrame(() => context.set({ n: 3 }));
    context.timers.setTimeout(() => context.set({ n: 99 }), 5000);
    await flush();
    expect(text()).toBe('3');
    expect(vi.getTimerCount()).toBe(1);
    context.timers.requestAnimationFrame(() =>
      context.timers.requestAnimationFrame(() => context.set({ n: 4 }))
    );
    await flush(2);
    expect(text()).toBe('4');
  });
});

describe('queries', () => {
  const page = () =>
    show(
      html`<main>
        <h1>Flights</h1>
        <h2 id="t">Results <span aria-hidden="true">(decorative)</span></h2>
        <nav aria-label="Steps"><a href="/review">Review</a><a>Not a link</a></nav>
        <form aria-labelledby="t">
          <label for="from">From</label><input id="from" />
          <label>To <input type="search" /></label>
          <input type="email" aria-label="Email address" />
          <input type="password" id="pw" /><label for="pw">Password</label>
          <input type="number" title="Adults" />
          <input type="range" aria-labelledby="lo hi" /><span id="lo">Price</span
          ><span id="hi">range</span>
          <input list="cities" placeholder="City" />
          <textarea aria-label="Notes"></textarea>
          <select aria-label="Cabin">
            <option>Economy</option>
            <option selected>Business</option>
          </select>
          <select multiple aria-label="Airlines">
            <option>AI</option>
          </select>
          <fieldset>
            <legend>Trip type</legend>
            <label><input type="radio" name="t" checked /> One way</label>
            <label><input type="radio" name="t" /> Round trip</label>
          </fieldset>
          <input type="submit" value="Search" />
          <button type="button" aria-pressed="true"><img alt="Swap" src="/s.png" /></button>
          <button type="button" aria-expanded="false" disabled>More options</button>
          <div role="switch" tabindex="0" aria-checked="true" aria-label="Direct only"></div>
          <div hidden><button type="button">Hidden</button></div>
          <div aria-hidden="true"><button type="button" tabindex="-1">Ignored</button></div>
        </form>
        <ul>
          <li>One</li>
          <li>Two</li>
        </ul>
        <table>
          <caption>
            Fares
          </caption>
          <tr>
            <th>Fare</th>
            <td>Flex</td>
          </tr>
        </table>
        <img alt="" src="/d.png" /><img alt="Airline logo" src="/l.png" />
        <section aria-label="Summary">
          <p>Total <strong>42</strong></p>
        </section>
        <section><p>Unnamed</p></section>
        <div role="alert">Sold out</div>
        <progress aria-label="Loading" value="1" max="3"></progress>
        <dialog open aria-label="Confirm"><output>Done</output></dialog>
      </main>`
    );

  it('computes roles and accessible names', () => {
    const el = page();
    const role = (/** @type {string} */ sel) =>
      roleOf(/** @type {Element} */ (el.querySelector(sel)));
    const name = (/** @type {string} */ sel) =>
      accessibleName(/** @type {Element} */ (el.querySelector(sel)));
    expect(role('h2')).toBe('heading');
    expect(name('h2')).toBe('Results');
    expect(role('nav a[href]')).toBe('link');
    expect(role('nav a:not([href])')).toBeNull();
    expect(name('nav')).toBe('Steps');
    expect(role('form')).toBe('form');
    expect(name('form')).toBe('Results');
    expect(name('#from')).toBe('From');
    expect(role('[type=search]')).toBe('searchbox');
    expect(name('[type=search]')).toBe('To');
    expect(role('#pw')).toBeNull();
    expect(name('#pw')).toBe('Password');
    expect(role('[type=number]')).toBe('spinbutton');
    expect(name('[type=number]')).toBe('Adults');
    expect(role('[type=range]')).toBe('slider');
    expect(name('[type=range]')).toBe('Price range');
    expect(role('[list]')).toBe('combobox');
    expect(name('[list]')).toBe('City');
    expect(role('select')).toBe('combobox');
    expect(role('select[multiple]')).toBe('listbox');
    expect(role('fieldset')).toBe('group');
    expect(name('fieldset')).toBe('Trip type');
    expect(name('[type=radio]')).toBe('One way');
    expect(role('[type=submit]')).toBe('button');
    expect(name('[type=submit]')).toBe('Search');
    expect(name('button[aria-pressed]')).toBe('Swap');
    expect(name('button[disabled]')).toBe('More options');
    expect(role('img[alt=""]')).toBe('presentation');
    expect(role('section[aria-label]')).toBe('region');
    expect(role('section:not([aria-label])')).toBeNull();
    expect(name('table')).toBe('Fares');
    expect(role('th')).toBe('columnheader');
    const scoped = document.createElement('th');
    scoped.setAttribute('scope', 'row');
    expect(roleOf(scoped)).toBe('rowheader');
    const described = el.appendChild(document.createElement('button'));
    described.setAttribute('aria-labelledby', 'offscreen');
    const offscreen = el.appendChild(document.createElement('span'));
    offscreen.id = 'offscreen';
    offscreen.hidden = true;
    offscreen.textContent = 'Close dialog';
    expect(accessibleName(described)).toBe('Close dialog');
    expect(role('output')).toBe('status');
    expect(role('[role=switch]')).toBe('switch');
    expect(role('p')).toBeNull();
    expect(isInaccessible(/** @type {Element} */ (el.querySelector('[hidden] button')))).toBe(true);
    expect(isInaccessible(/** @type {Element} */ (el.querySelector('[aria-hidden] button')))).toBe(
      true
    );
    expect(isInaccessible(/** @type {Element} */ (el.querySelector('h1')))).toBe(false);
  });

  it('finds elements by role, name and state', () => {
    const el = page();
    const q = within(el);
    expect(q.getByRole('heading', { level: 1 }).textContent).toBe('Flights');
    expect(q.getByRole('heading', { name: 'Results' }).localName).toBe('h2');
    expect(q.getAllByRole('heading')).toHaveLength(2);
    expect(q.getByRole('link', { name: 'Review' }).getAttribute('href')).toBe('/review');
    expect(q.getByRole('textbox', { name: 'From' }).id).toBe('from');
    expect(q.getByRole('textbox', { name: /^email/i })).toBeTruthy();
    expect(q.getByRole('textbox', { name: (n) => n.startsWith('Not') })).toBeTruthy();
    expect(q.getByRole('searchbox', { name: 'to', exact: false })).toBeTruthy();
    expect(q.getByRole('radio', { checked: true })).toBe(q.getByRole('radio', { name: 'One way' }));
    expect(q.getByRole('radio', { checked: false })).toBe(q.getByLabelText('Round trip'));
    expect(q.getByRole('option', { selected: true }).textContent).toBe('Business');
    expect(q.getByRole('button', { pressed: true })).toBe(q.getByRole('button', { name: 'Swap' }));
    expect(q.getByRole('button', { expanded: false, disabled: true }).textContent).toBe(
      'More options'
    );
    expect(q.getAllByRole('button', { disabled: false })).toHaveLength(2);
    expect(q.getByRole('switch', { checked: true, name: 'Direct only' })).toBeTruthy();
    expect(q.getAllByRole('button')).toHaveLength(3);
    expect(q.getAllByRole('button', { hidden: true })).toHaveLength(5);
    expect(q.queryByRole('button', { name: 'Hidden' })).toBeNull();
    expect(q.queryAllByRole('listitem').map((li) => li.textContent)).toEqual(['One', 'Two']);
    expect(q.getByRole('img', { name: 'Airline logo' }).getAttribute('src')).toBe('/l.png');
    expect(q.getAllByRole('img')).toHaveLength(2);
    expect(q.getByRole('alert').textContent).toBe('Sold out');
    expect(q.getByRole('dialog', { name: 'Confirm' })).toBeTruthy();
    expect(q.getByRole('progressbar', { name: 'Loading' })).toBeTruthy();
    expect(within(q.getByRole('region', { name: 'Summary' })).getByText('42').localName).toBe(
      'strong'
    );
    expect(within(q.getByRole('main') ?? el).queryByRole('navigation')).not.toBeNull();

    expect(() => q.getByRole('button')).toThrow(/found 3 elements/);
    expect(() => q.queryByRole('heading')).toThrow(ValidationError);
    expect(() => q.getByRole('tab')).toThrow(
      /found no element[\s\S]*Accessible elements:[\s\S]*heading "Flights"/
    );
    expect(() => q.getAllByRole('tab')).toThrow(ValidationError);
    expect(() => within(document.createElement('div')).getByRole('button')).toThrow(
      /No accessible elements/
    );
  });

  it('finds elements by text and by label', () => {
    const el = page();
    const q = within(el);
    expect(q.getByText('Flights').localName).toBe('h1');
    expect(q.getByText('Total').localName).toBe('p');
    expect(q.getByText(/^sold/i).getAttribute('role')).toBe('alert');
    expect(q.getByText('more options', { exact: false }).localName).toBe('button');
    expect(q.getByText('One', { selector: 'li' }).localName).toBe('li');
    expect(q.getAllByText(/o/)).not.toHaveLength(0);
    expect(q.queryByText('Nope')).toBeNull();
    expect(q.queryAllByText('Nope')).toEqual([]);
    expect(() => q.getByText('Nope')).toThrow(ValidationError);
    expect(() => q.getAllByText('Nope')).toThrow(ValidationError);
    expect(q.getByLabelText('Password').id).toBe('pw');
    expect(q.getByLabelText('Price range').getAttribute('type')).toBe('range');
    expect(q.getByLabelText(/^cabin$/i).localName).toBe('select');
    expect(q.queryByLabelText('Nope')).toBeNull();
    expect(() => q.getByLabelText('Nope')).toThrow(/control labelled Nope/);
    document.body.appendChild(document.createElement('button')).textContent = 'Outside';
    expect(within().getByRole('button', { name: 'Outside' })).toBeTruthy();
    expect(() => within(/** @type {any} */ ({}))).toThrow(ValidationError);
  });
});

describe('a11y floor', () => {
  it('accepts well-formed markup', () => {
    const el = show(
      html`<form aria-label="Search flights">
        <label for="q">Where to?</label>
        <input id="q" aria-describedby="hint" />
        <p id="hint">City or airport</p>
        <button type="submit">Search</button>
        <button type="button" aria-label="Swap"><svg aria-hidden="true"></svg></button>
        <a href="/help">Help</a>
        <img alt="" src="/d.png" />
        <div role="tablist" aria-label="Sort">
          <button type="button" role="tab" aria-selected="true">Best</button>
          <button type="button" role="tab" aria-selected="false" tabindex="-1">Cheapest</button>
        </div>
        <div hidden><input /></div>
      </form>`
    );
    expect(a11yIssues(el)).toEqual([]);
    expect(() => expectNoA11yBasics(el)).not.toThrow();
  });

  it('reports the basics a builder must not get wrong', () => {
    const el = show(
      html`<div id="dup">
        <input class="bare field" />
        <input type="password" />
        <select></select>
        <button type="button"><svg aria-hidden="true"></svg></button>
        <a href="/x"></a>
        <img src="/x.png" />
        <div role="dialog"></div>
        <span id="dup">twice</span>
        <input aria-labelledby="ghost" aria-describedby="hint ghost2" /><i id="hint">h</i>
        <label for="nowhere">Orphan</label>
        <div role="button">Not focusable</div>
        <div role="button" aria-disabled="true">Disabled is fine</div>
        <span tabindex="3">Jump</span>
        <div aria-hidden="true"><a href="/y">Trap</a></div>
        <button type="button">Outer <a href="/z">inner</a></button>
        <section aria-label="ok">
          <div role="checkbox" aria-checked="false" aria-label="x"></div>
        </section>
      </div>`
    );
    // attributes a renderer bug could let through (never produced by core.js itself)
    el.querySelector('span[tabindex]')?.setAttribute('onclick', 'alert(1)');
    el.querySelector('a[href="/z"]')?.setAttribute('href', 'javascript:alert(1)');
    const issues = a11yIssues(el.firstElementChild);
    const has = (/** @type {RegExp} */ re) => issues.some((issue) => re.test(issue));
    expect(has(/<input\.bare\.field> \(role textbox\) has no accessible name/)).toBe(true);
    expect(has(/password field\) has no label/)).toBe(true);
    expect(has(/<select> \(role combobox\) has no accessible name/)).toBe(true);
    expect(has(/<button> \(role button\) has no accessible name/)).toBe(true);
    expect(has(/<a> \(role link\) has no accessible name/)).toBe(true);
    expect(has(/<img> \(role img\) has no accessible name/)).toBe(true);
    expect(has(/role dialog\) has no accessible name/)).toBe(true);
    expect(has(/id "dup" is used 2 times/)).toBe(true);
    expect(has(/aria-labelledby points at missing #ghost$/)).toBe(true);
    expect(has(/aria-describedby points at missing #ghost2/)).toBe(true);
    expect(has(/for points at missing #nowhere/)).toBe(true);
    expect(has(/\(role button\) cannot be reached by keyboard/)).toBe(true);
    expect(has(/\(role checkbox\) cannot be reached by keyboard/)).toBe(true);
    expect(issues.filter((issue) => /cannot be reached by keyboard/.test(issue))).toHaveLength(2);
    expect(has(/positive tabindex \(3\)/)).toBe(true);
    expect(has(/aria-hidden but contains focusable/)).toBe(true);
    expect(has(/\(role button\) contains interactive <a>/)).toBe(true);
    expect(has(/inline handler onclick/)).toBe(true);
    expect(has(/javascript: URL in href/)).toBe(true);
    expect(() => expectNoA11yBasics(el)).toThrow();

    document.body.appendChild(document.createElement('p')).id = 'hint';
    expect(
      a11yIssues(el).some((issue) => /id "hint" is used more than once in the document/.test(issue))
    ).toBe(true);
    expect(() => a11yIssues(/** @type {any} */ (7))).toThrow(ValidationError);
  });
});
