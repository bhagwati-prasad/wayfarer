# Contributing / internal conventions

These rules let many scripts be written independently and still compose. They are binding for every file under `src/`.

## 1. Language, style, dependencies

- ESM only (`"type": "module"`), plain JavaScript with **JSDoc types** on every export (`@param`, `@returns`, `@typedef`); `.d.ts` is generated from JSDoc by `npm run types`. Shared typedefs live in `src/types.js` (mirrors `docs/api/00-types.md`) and are referenced as `import('../types.js').Offer`.
- Named exports only; no default exports. One responsibility per script, named as in `docs/README.md §3`.
- **Zero runtime dependencies** in `src/` (gateway adapters load their vendor script at runtime via `<script>`; nothing else).
- Core (`core`, `http`, `auth`, `state`, `events`, `errors`, `storage`, `utils`, `modules`, `adapters`, `payments`) must be **SSR‑safe**: never touch `window`, `document`, `localStorage`, `navigator` at import time; feature‑detect at call time. `ui/*` may use the DOM, but only inside functions: importing a UI script in Node must not throw, and a builder created without a container touches no DOM at all (§5).
- Prettier defaults with `singleQuote: true`, `printWidth: 100`; ESLint recommended. No `console.*` in `src/` (use `ctx.logger`; the one exception is the documented `consoleAdapter` in `utils/telemetry.js`, which resolves `globalThis.console` at call time). No `TODO`/`FIXME` left behind.
- Never throw a plain `Error`: use the classes in `src/errors/index.js`.
- Every file starts with a one‑paragraph header comment: what it does, what it must not do.

## 2. Module factory contract (`src/modules/*.js`, `src/payments/index.js`)

Each domain script exports exactly one factory and nothing else public:

```js
/** @param {import('../core/context.js').ModuleContext} ctx */
export function createSearchModule(ctx) {
  ctx.store.registerSlice('search', { initial: INITIAL, persist: { pick: ['history'] } });
  async function create(params, options = {}, opts = {}) {
    /* … */
  }
  // …
  return ctx.access.wrap('search', {
    create,
    get,
    poll,
    stop,
    cancel,
    /* … */ history: { list, remove, clear },
  });
}
```

- No module‑level mutable state. State lives in the store slice; timers/pollers are tracked in a local `Set` and cleared by the module's `destroy()` (every module exposes `destroy()`, called by `client.destroy()`).
- `ctx.access.wrap(moduleName, api)` returns the same shape with every function guarded under key `moduleName.fnName` (nested objects become `moduleName.group.fnName`). Pure helpers are `'open'` by default policy, so wrapping is harmless.
- Cross‑module calls go through `ctx.modules.<name>` **lazily at call time**, never inside the factory body (modules are created in dependency‑free order).
- Network: `ctx.http.<method>(ctx.endpoints.get('search.create', params), body, { tag: 'search', ...opts })`. Endpoint keys are `module.function` and are listed in `src/core/endpoints.js`.
- Amadeus‑shaped endpoints: build requests / parse responses only through `src/adapters/amadeus/*.js` (pure functions). Keep the untouched payload on `raw`.
- Events: `ctx.events.emit('search:start', payload)` — names from `docs/README.md §6`; the emitter adds `type` and `at`.
- Every network function accepts a trailing `opts` (`RequestOpts`) and forwards it to `http`.
- Validation happens before any network call and throws `ValidationError` with `issues[]`.

### `ModuleContext` (built by `src/core/client.js`, typedef in `src/core/context.js`)

```
config      frozen ClientConfig            endpoints   createEndpoints()
http        createHttp()                   store       createStore()
events      createEmitter()                storage     createStorage()
auth        createAuth()                   access      createAccess()
i18n        createI18n()                   telemetry   createTelemetry()
logger      createLogger().child(name)     features    createFeatures()
payments    PaymentsPort | nullPaymentsPort
modules     lazy accessor to sibling module APIs (getter per module name)
now()       injectable clock (ms)          timers      { setTimeout, clearTimeout, setInterval, clearInterval } (injectable)
```

## 3. State

- One slice per module, registered in the factory with `initial` and optional `persist: { storage: 'local'|'session'|'memory', ttlMs, pick: string[] }`.
- Updates only via `ctx.store.set('search', (s) => ({ ...s, status: 'loading' }), { action: 'search/create' })`. Never mutate.
- Derived data (visible offers, facets) is computed in the module and stored, or exposed through selectors in the same file; UI never recomputes domain logic.
- PII (traveler documents, card data) is never persisted client‑side. Drafts persist only when `config.persist.drafts` is on and never include documents.

## 4. HTTP

- `http` is the only place `fetch` is called. Interceptors mutate; hooks observe.
- Retry policy: network errors, 408, 425, 429, 5xx — only for idempotent requests (GET/HEAD/OPTIONS or an `Idempotency-Key` present). Honour `Retry-After`.
- Problem documents (RFC 9457) are parsed by `problemInterceptor` into `SdkError` subclasses; modules never inspect raw status codes.

## 5. UI (`src/ui/*.js`)

The UI layer is optional and rebuildable by the host: it calls **only the public client API** (`client.<module>.<fn>`, `client.store`, `client.events`, `client.i18n`, `client.auth`, `client.payments`) plus `src/utils` and `src/errors`, never `src/modules/*` internals. `src/ui/core.js` is its foundation and the JSDoc there (`UI`, `BuilderContext`, `BuilderDefinition`, `ViewHelpers`, `Handle`, `Props`) is the contract; where this section and that JSDoc disagree, the JSDoc (and `test/ui/core.test.js`) wins and this section gets fixed. A UI script imports `./core.js` and nothing else from `src/ui` (other scripts are reached through `ui.<name>`), and touches the DOM only inside functions.

- **Files.** `src/ui/<script>.js` exports every builder as a named function `build<X>(ui, container, options) → Handle`, every pure renderer or atom as a named function `(ui, data, options) → VNode` (so a view can nest it and it is diffed, never rebuilt), a `components` map `{ documentedName: fn }` and a `messages` map of its default English strings. The keys of `components` are the names of `docs/api/10-ui.md`; whoever creates the ui hands the map in (`createUI(client, { components })`: the `@wayfarer/sdk/ui` entry does it for every script, `mountUI(…, { components })` for a test) and `createUI` exposes each entry as `ui.<name>(...args)` = `fn(ui, ...args)`. Only an entry documented as `→ HTMLElement`, i.e. `render<X>`, is wrapped: `(ui, ...args) => toElement(render<X>(ui, ...args))`; hosts mount any other vnode with `ui.mount`. Styles go in `src/ui/styles/<script>.css`; tests in `test/ui/<script>.test.js`, first line `// @vitest-environment jsdom`, built on `test/helpers/ui.js` (see **Tests** below).
- **Builder = headless controller + replaceable view.** Every builder goes through `createBuilder(ui, name, container, options, setup)`; `name` is `<X>` of `build<X>` in kebab-case (`buildPromoInput` → `'promo-input'`; for a component documented without that prefix, its documented name: `ui.rangeSlider` → `'range-slider'`), which makes it unique and is the BEM block. State, actions, events, subscriptions and timers live in `setup(ctx)` and must work with `container == null` (no DOM: what a React / Vue / Angular wrapper drives through `handle.getState()`, `handle.subscribe()` and `handle.actions`; `view` is then never called). `view(state, actions, helpers)` is a pure function of the state: whatever it shows is in state (`ctx.watch` copies store data in), its event handlers are the `actions` it receives, and nothing reads the DOM to learn state or calls `ctx.set` while rendering.

```js
// src/ui/itinerary-summary.js
import { createBuilder } from './core.js';

export const messages = {
  'components.itinerarySummary.promoLabel': 'Promo code',
  'components.itinerarySummary.promoApply': 'Apply',
};
export function buildPromoInput(ui, container, options = {}) {
  ui.addMessages(messages); // no-op after the first call
  return createBuilder(ui, 'promo-input', container, options, (ctx) => {
    ctx.set({ code: '', applied: null });
    ctx.watch(
      (s) => s.itinerary.promo,
      (promo) => ctx.set({ applied: promo ?? null })
    );
    const actions = {
      input: (e) => ctx.set({ code: e.target.value }),
      async apply() {
        const itinerary = await ctx.busy(() =>
          ui.client.itinerary.applyPromo(ctx.get().code, { signal: ctx.signal })
        );
        ctx.emit('change', { itinerary });
        ctx.options.onApplied?.(itinerary);
      },
    };
    const view = (state, act, { h, t, cls, id }) =>
      !ui.available('itinerary.applyPromo')
        ? ui.unavailable('itinerary.applyPromo')
        : h(
            'div',
            { class: cls('row') },
            h('label', { for: id('code') }, t('components.itinerarySummary.promoLabel')),
            h('input', { id: id('code'), value: state.code, onInput: act.input }),
            h(
              'button',
              { type: 'button', disabled: state.busy, onClick: act.apply },
              t('components.itinerarySummary.promoApply')
            )
          );
    return { view, actions, getValue: () => ctx.get().code, setValue: (code) => ctx.set({ code }) };
  });
}
export const components = { buildPromoInput };
```

- **Handle.** `createBuilder` returns the documented contract (`el`, `update`, `getValue`, `setValue`, `validate`, `setBusy`, `setError`, `on`, `off`, `focus`, `destroy`) plus `name`, `getOptions`, `getState`, `subscribe`, `actions`, `flush` and `destroyed`; each action is also a handle method (`handle.apply()`) unless a member of the contract has that name, and `methods` adds extras as they are. Emit `change` / `submit` with `ctx.emit` and call the documented `options.on…` callbacks yourself.
- **Errors and async work.** Anything that can fail or wait is an action, a `ctx.watch` / `ctx.listen` / `ctx.timers` / `ctx.debounce` callback, or wrapped with `ctx.action(fn, name)`: a throw or a rejection there becomes `state.error` (shown in the builder's `role="alert"` region through `toUserMessage`, never the raw message) and an `'error'` event, and nothing rejects unhandled. The functions of `actions` are guarded once `setup` has returned, not inside it: what `setup` itself starts (the first load) is guarded on the spot, `const load = ctx.action(async () => { … }, 'load'); load();`, and can still be returned as `actions.load`. An action's error clears when the action runs again; a failing `view` or `afterRender` is shown the same way, never loops, and clears when it works again. Wrap waits in `ctx.busy(promise | () => promise)` (`state.busy`, `aria-busy`) and pass `ctx.signal` to client calls: once the builder is destroyed `ctx.busy` rejects with an `AbortError`, so the code after `await ctx.busy(…)` (your `options.on…` callbacks) does not run for a dead builder; an abort is never an error.
- **Lifetime.** Subscriptions, listeners, timers, focus traps and children only through `ctx.watch` / `ctx.listen` / `ctx.onDom` / `ctx.timers` / `ctx.debounce` / `ctx.focusTrap` / `ctx.track` / `ctx.onDestroy` (nested builder: `ctx.track(buildY(ui, ctx.childContainer(), opts))`, then place `child.el` in the view), so `destroy()` leaves no listener and no timer (`vi.getTimerCount() === 0`) and nothing renders or emits after it.
- **Rendering.** `h` / `html` build virtual nodes and the renderer patches the DOM, so focus, caret, typed text and scroll survive a re-render — if elements keep their identity: give every item of a list, and siblings that come and go, a `key`; build a new props object per render (never mutate the last one). `value` / `checked` / `selected` are controlled (the state wins on every render, so keep it in step in `onInput` / `onChange`); `defaultValue` / `defaultChecked` / `defaultSelected` only set the start. Embed foreign or nested DOM (a child builder's `el`, a gateway's element) as a node child, never by writing into a rendered element.
- **Replaceable markup.** Hosts replace a view with `options.render(state, actions, helpers)` and partials with `options.templates` / `ui.registerTemplate`: render the documented partials (`offerCard`, `segmentRow`, `priceTag`, `badge`, …) through `helpers.template(name, data, fallback)`.
- **Classes and styles.** Markup carries only `ui.cls(block, element?, modifiers?)` / `helpers.cls(element?, modifiers?)` classes, i.e. `wf-<block>__<element>--<modifier>` with the builder name as block. In `styles/<script>.css` every selector starts with such a class and is ideally just that class (`.wf-promo-input__row`, a state as `.wf-promo-input__row--busy` or a pseudo-class on it: specificity 0,1,0 holds against a host's element rules while one host class or a token still changes it), never a bare element, an id, a nested rule or `!important`; every colour, space, radius, font and shadow comes from the `--wf-*` tokens of `styles/core.css` (a partial defines no colour and no token of its own outside `--wf-<block>-*`), properties are logical (`margin-inline-start`, `inset-inline-end`, `text-align: start`; never left / right) and motion is optional (`core.css` switches it off under `prefers-reduced-motion`). JS sets no inline style except computed geometry (`style: { insetInlineStart: x }`); everything must work unstyled (`injectStyles: false`).
- **i18n.** No literal user-facing string: `ui.t('components.<script>.<key>', vars)`, `<script>` being the camelCased file name and `<key>` unique within the file (`components.searchForm.submit`, `components.itinerarySummary.promoApply`), with the English default in `messages`. The namespace is `components`, not `ui`: the built-in vocabulary has plain strings at `ui.filters`, `ui.results`, `ui.confirmation`, and a nested translation bundle cannot hold a string and a group under one key (`ui.addMessages` throws on such a clash). Strings already in `utils/messages/en.js` (`ui.close`, `ui.retry`, `common.*`) are reused, not redefined. Money, dates, times and durations go through `ui.fmt` (airport-local times are never converted to the viewer's zone; `tz: 'local'` is for instants such as an expiry).
- **Accessibility (required, not optional).** Native elements first (`button`, `a[href]`, `input` with `label for`); every control has an accessible name; a custom widget follows the ARIA pattern of its role (with the state it exists for: `aria-checked`, `aria-expanded`, `aria-selected`, `aria-valuenow`) with full keyboard support (arrow keys honour `ui.direction(el)`), roving `tabindex` and a visible focus; overlays use `ctx.focusTrap`, close on Escape and give the focus back; async outcomes are announced (`aria-busy`, `ctx.announce`, `role="status"` / `alert`); state is never conveyed by colour alone; scripted motion checks `ui.reducedMotion()`; ids come from `helpers.id(name)`; `expectNoA11yBasics(handle.el)` passes in every state.
- **Safety.** Never `innerHTML` / `insertAdjacentHTML` / `document.write`, never `eval` / `new Function`, no inline handler attributes, no `<script>`. Data reaches the DOM as text nodes and attribute values through `h` / `html` (which also refuse `script` / `style` / `link` / `base` / `meta` / `object` / `embed` elements); URLs for `href` / `src` pass `safeUrl` (http, https, mailto, tel and relative; `data:image/*` for images only); everything runs under a CSP without `unsafe-inline` (injected styles carry the `nonce`).
- **A missing piece is a state, not an exception.** When an optional module or function is absent (`ui.available('alerts')`, `ui.available('search.calendar')`) or payments is the null port (`ui.available('payments')` is `false`), render `ui.unavailable(feature)` and never throw; an `UnsupportedError` from a call is shown like any other error. Components of other scripts (`ui.modal`, `ui.formField`, …) are collaborators that may not be registered: check `ui.hasComponent(name)` and fall back to plain markup; tests stub them through `mountUI(…, { components })`.
- **Tests.** `test/helpers/ui.js` gives `mountUI(clientOptions, uiOptions) → { ui, client, container, cleanup }` (a real client around the stub modules of `createUiTestClient({ modules, state, prefs, payments, authenticated })`; cleaned up by itself when the test ends), the user (`click` / `type` / `change` / `press` / `tab`), `flush()` (microtasks and batched renders; with `vi.useFakeTimers()` also animation frames), queries (`within(el).getByRole(role, { name })`, `getByLabelText`, `getByText`) and the floors `expectNoA11yBasics(el)`, `trackListeners().live()` and `expectScopedCss(css)`. Every builder test covers: the default render and each state worth a look (loading, empty, error, unavailable) with `expectNoA11yBasics`; the keyboard path; the documented options, callbacks and events; the same flow headless (`container` `null`, through `handle.actions` and `handle.getState()`); a failing client call shown as the error state; `destroy()` leaving no DOM, no listener (`trackListeners`), no timer and no later callback; and `expectScopedCss` on the script's stylesheet.

## 6. Tests and mocks

- Vitest. Tests mirror source paths: `src/modules/search.js` → `test/modules/search.test.js`. UI tests use `// @vitest-environment jsdom` at the top of the file.
- Network is mocked with MSW. Handlers live in `src/mock/handlers/<module>.js` and are aggregated by `src/mock/handlers/index.js`; `src/mock/server.js` exports `createMockServer()` for apps and `test/setup.js` starts it for tests with `onUnhandledRequest: 'error'`.
- Fixtures are JSON in `src/mock/fixtures/`. For Amadeus‑backed endpoints the fixture **must** validate against the matching definition in `amadeus/*.json` (helper: `test/helpers/swagger.js` → `validateAgainst(specFile, definitionName, payload)`).
- Each module test covers: happy path, validation error, backend problem+json mapped to the right `SdkError`, emitted events, state transitions, timers/pollers via fake timers, `destroy()` leaving no listeners or timers.
- `npm test`, `npm run lint`, `npm run types` must pass before a change is considered done.
- Module tests build their context with `test/helpers/ctx.js`: `createTestContext({ config?, modules?, fetch?, now?, timers?, authenticated?, guest?, payments? })` returns a real, network‑free `ModuleContext` (memory‑driven storage, `https://api.ota.com`, the default interceptors, `ctx.modules` resolving the given stubs / lazy factories) plus `http`, `store`, `events`, `storage`, `auth`, `access`, `endpoints`, `emitted()`, `authenticateAs(user, tokens)` (via `auth.setTokens`), `asGuest()` / `guest: true` (the guest identity seeded the way `createAuth` restores it) and `destroy()`; `createTestClient({ modules, config, isolate? })` builds a full client through `createClient` with those factories merged over `MODULE_FACTORIES`.
- Point MSW at it with `server.use(...)` from `test/setup.js`; `fetch` / `now` / `timers` are injectable (`vi.useFakeTimers()` flows through `ctx.timers`), and `destroy()` must leave `vi.getTimerCount()` at 0.

## 7. Docs are the spec

`docs/api/*.md` is normative. If implementation needs to deviate, change the doc in the same commit. `npm run docs:check` fails when a documented function has no export, or an export has no doc entry.
