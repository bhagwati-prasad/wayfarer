# Contributing / internal conventions

These rules let many scripts be written independently and still compose. They are binding for every file under `src/`.

## 1. Language, style, dependencies

- ESM only (`"type": "module"`), plain JavaScript with **JSDoc types** on every export (`@param`, `@returns`, `@typedef`); `.d.ts` is generated from JSDoc by `npm run types`. Shared typedefs live in `src/types.js` (mirrors `docs/api/00-types.md`) and are referenced as `import('../types.js').Offer`.
- Named exports only; no default exports. One responsibility per script, named as in `docs/README.md §3`.
- **Zero runtime dependencies** in `src/` (gateway adapters load their vendor script at runtime via `<script>`; nothing else).
- Core (`core`, `http`, `auth`, `state`, `events`, `errors`, `storage`, `utils`, `modules`, `adapters`, `payments`) must be **SSR‑safe**: never touch `window`, `document`, `localStorage`, `navigator` at import time; feature‑detect at call time. `ui/*` may assume a DOM.
- Prettier defaults with `singleQuote: true`, `printWidth: 100`; ESLint recommended. No `console.*` in `src/` (use `ctx.logger`; the one exception is the documented `consoleAdapter` in `utils/telemetry.js`, which resolves `globalThis.console` at call time). No `TODO`/`FIXME` left behind.
- Never throw a plain `Error`: use the classes in `src/errors/index.js`.
- Every file starts with a one‑paragraph header comment: what it does, what it must not do.

## 2. Module factory contract (`src/modules/*.js`, `src/payments/index.js`)

Each domain script exports exactly one factory and nothing else public:

```js
/** @param {import('../core/context.js').ModuleContext} ctx */
export function createSearchModule(ctx) {
  ctx.store.registerSlice('search', { initial: INITIAL, persist: { pick: ['history'] } });
  async function create(params, options = {}, opts = {}) { /* … */ }
  // …
  return ctx.access.wrap('search', { create, get, poll, stop, cancel, /* … */ history: { list, remove, clear } });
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

The UI layer is optional and rebuildable by the host: it calls **only the public client API** (`client.<module>.<fn>`, `client.store`, `client.events`, `client.i18n`, `client.auth`, `client.payments`) plus `src/utils` and `src/errors`, never `src/modules/*` internals. `src/ui/core.js` is its foundation and the JSDoc there (`UI`, `BuilderContext`, `BuilderDefinition`, `ViewHelpers`, `Handle`, `Props`) is the contract. A UI script imports `./core.js` and nothing else from `src/ui` (other scripts are reached through `ui.<name>`), and touches the DOM only inside functions.

- **Files.** `src/ui/<script>.js` exports every builder as a named function `build<X>(ui, container, options) → Handle`, every pure renderer or atom as a named function `(ui, data, options) → VNode` (so a view can nest it and it is diffed, never rebuilt), a `components` map `{ documentedName: fn }` (the names of `docs/api/10-ui.md`; `createUI` exposes each as `ui.<name>(...args)` = `fn(ui, ...args)`; only an entry documented as `→ HTMLElement`, i.e. `render<X>`, is wrapped: `(ui, ...args) => toElement(render<X>(ui, ...args))`; hosts mount any other vnode with `ui.mount`) and a `messages` map of its default English strings. Styles go in `src/ui/styles/<script>.css`; tests in `test/ui/<script>.test.js`, first line `// @vitest-environment jsdom`, built on `test/helpers/ui.js` (`mountUI`, `createUiTestClient`, `click` / `type` / `change` / `press` / `tab`, `flush`, `within(el).getByRole(role, { name })`, `expectNoA11yBasics`).
- **Builder = headless controller + replaceable view.** Every builder goes through `createBuilder(ui, name, container, options, setup)`. State, actions, events, subscriptions and timers live in `setup(ctx)` and must work with `container == null` (no DOM: what a React / Vue / Angular wrapper drives through `handle.getState()`, `handle.subscribe()` and `handle.actions`). `view(state, actions, helpers)` is a pure function of the state: whatever it shows is in state (`ctx.watch` copies store data in), its event handlers are the `actions` it receives, and nothing reads the DOM to learn state.

```js
export const messages = { 'ui.promo.label': 'Promo code', 'ui.promo.apply': 'Apply' };
export function buildPromoInput(ui, container, options = {}) {
  ui.addMessages(messages); // no-op after the first call
  return createBuilder(ui, 'promo', container, options, (ctx) => {
    ctx.set({ code: '', applied: null });
    ctx.watch((s) => s.itinerary.promo, (promo) => ctx.set({ applied: promo ?? null }));
    const actions = {
      input: (e) => ctx.set({ code: e.target.value }),
      async apply() {
        const itinerary = await ctx.busy(ui.client.itinerary.applyPromo(ctx.get().code, { signal: ctx.signal }));
        ctx.emit('change', { itinerary });
        ctx.options.onApplied?.(itinerary);
      },
    };
    const view = (state, act, { h, t, cls, id }) =>
      !ui.available('itinerary.applyPromo') ? ui.unavailable('promo') : h('div', { class: cls('row') },
        h('label', { for: id('code') }, t('ui.promo.label')),
        h('input', { id: id('code'), value: state.code, onInput: act.input }),
        h('button', { type: 'button', disabled: state.busy, onClick: act.apply }, t('ui.promo.apply')));
    return { view, actions, getValue: () => ctx.get().code, setValue: (code) => ctx.set({ code }) };
  });
}
export const components = { buildPromoInput };
```

- **Handle.** `createBuilder` returns the documented contract (`el`, `update`, `getValue`, `setValue`, `validate`, `setBusy`, `setError`, `on`, `off`, `focus`, `destroy`) plus `getState`, `subscribe`, `actions`, `flush`; each action is also a handle method (`handle.apply()`), `methods` adds unwrapped extras. A thrown or rejected action becomes `state.error` (shown in the builder's `role="alert"` region through `toUserMessage`) and an `'error'` event; nothing rejects unhandled. Emit `change` / `submit` with `ctx.emit` and call the documented `options.on…` callbacks yourself.
- **Lifetime.** Subscriptions, listeners, timers and children only through `ctx.watch` / `ctx.listen` / `ctx.onDom` / `ctx.timers` / `ctx.debounce` / `ctx.track` (nested builder: `ctx.track(buildY(ui, ctx.childContainer(), opts))`, then place `child.el` in the view; pass `ctx.signal` to client calls), so `destroy()` leaves no listener and no timer (`vi.getTimerCount() === 0`) and nothing renders or emits after it.
- **Replaceable markup.** Hosts replace a view with `options.render(state, actions, helpers)` and partials with `options.templates` / `ui.registerTemplate`: render the documented partials (`offerCard`, `segmentRow`, `priceTag`, `badge`, …) through `helpers.template(name, data, fallback)`. Embed foreign or nested DOM as a node child, never by writing into a rendered element.
- **Classes and styles.** Markup carries only `ui.cls(block, element?, modifiers?)` / `helpers.cls(element?, modifiers?)` classes, i.e. `wf-<block>__<element>--<modifier>` with the builder name as block. CSS takes every colour, space, radius, font and shadow from the `--wf-*` tokens of `styles/core.css`, uses logical properties (`margin-inline-start`, never left / right), starts every selector with a `.wf-` class (no bare element selectors) and keeps motion optional. JS sets no inline style except computed geometry (`style: { insetInlineStart: x }`); everything must work unstyled (`injectStyles: false`).
- **i18n.** No literal user-facing string: `ui.t('ui.<script>.<key>', vars)`, `<script>` being the camelCased file name (`ui.searchForm.submit`), with the English default in `messages`; strings already in `utils/messages/en.js` (`ui.close`, `ui.retry`, `common.*`) are reused, not redefined. Money, dates, times and durations go through `ui.fmt` (airport-local times are never converted to the viewer's zone).
- **Accessibility (required, not optional).** Native elements first (`button`, `a[href]`, `input` with `label for`); every control has an accessible name; a custom widget follows the ARIA pattern of its role with full keyboard support (arrow keys honour `ui.direction()`), roving `tabindex` and a visible focus; overlays use `focusTrap`, close on Escape and give the focus back; async outcomes are announced (`aria-busy`, `ctx.announce`, `role="status"` / `alert`); state is never conveyed by colour alone; scripted motion checks `ui.reducedMotion()`; ids come from `helpers.id(name)`; `expectNoA11yBasics(handle.el)` passes in every state.
- **Safety.** Never `innerHTML` / `insertAdjacentHTML` / `document.write`, never `eval` / `new Function`, no inline handler attributes, no `<script>`. Data reaches the DOM as text nodes and attribute values through `h` / `html`; URLs for `href` / `src` pass `safeUrl` (http, https, mailto, tel and relative; `data:image/*` for images only); everything runs under a CSP without `unsafe-inline` (injected styles carry the `nonce`).
- **A missing piece is a state, not an exception.** When an optional module or function is absent (`ui.available('alerts')`, `ui.available('search.calendar')`) or payments is the null port (`ui.available('payments')` is `false`), render `ui.unavailable(feature)` and never throw; an `UnsupportedError` from a call is shown like any other error. Components of other scripts (`ui.modal`, `ui.formField`, …) are collaborators that may not be registered: check `ui.hasComponent(name)` and fall back to plain markup; tests stub them through `mountUI(…, { components })`.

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
