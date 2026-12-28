// Tests for src/payments/index.js (docs/api/07-booking.md §2): the isolated payments port driven
// against the in-memory backend of src/mock/handlers/payments.js through the MSW server of
// test/setup.js, with a fake GatewayAdapter and a real test context (test/helpers/ctx.js). Ports
// and contexts are destroyed after every test so no timer, listener or request leaks.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { http as msw, HttpResponse, getResponse } from 'msw';
import { JSDOM } from 'jsdom';
import { server } from '../setup.js';
import { createPayments } from '../../src/payments/index.js';
import { createHandlers } from '../../src/mock/handlers/payments.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { createTestContext, createTestClient, TEST_GUEST } from '../helpers/ctx.js';
import {
  AbortError,
  ApiError,
  AuthError,
  BookingError,
  ConfigError,
  ConflictError,
  PaymentError,
  StorageError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
} from '../../src/errors/index.js';

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

const BASE = 'https://api.ota.com';
const BOOKING = 'bkg_1001';
const RETURN_URL = 'https://www.ota.com/checkout/return';
const FAKE_TIMERS = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'];
const realSetTimeout = globalThis.setTimeout;

/** @type {Array<{ destroy: () => void }>} */
const cleanup = [];

afterEach(() => {
  while (cleanup.length) {
    const c = cleanup.pop();
    try {
      c.destroy();
    } catch {
      // already destroyed
    }
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * `fetch` that resolves a request against the handlers registered on the MSW server, in process.
 * MSW 3 intercepts at the socket level, so under fake timers Node's HTTP client would park its own
 * (connect, keep-alive) timers in the fake clock; without a socket the fake clock only ever holds
 * SDK timers, which makes `vi.getTimerCount()` exact. Same handlers, same precedence, same
 * "unhandled request is an error" rule as the server.
 */
async function localFetch(input, init) {
  const request = new Request(input, init);
  const response = await getResponse(server.listHandlers(), request);
  if (!response)
    throw new TypeError(`fetch failed: no handler for ${request.method} ${request.url}`);
  return response;
}

/** Fake the clock (timers + Date) at a whole second, so second-precision timestamps line up. */
function fakeClock() {
  vi.useFakeTimers({ toFake: FAKE_TIMERS });
  vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
}

/** Real-time pause (fake timers never touch it). */
const pause = (ms = 1) => new Promise((r) => realSetTimeout(r, ms));

/** Wait, in real time, until the context has no request in flight. */
async function idle(t) {
  for (let i = 0; i < 2000; i += 1) {
    await pause(1);
    if (t.http.inflight() !== 0) continue;
    await pause(1);
    if (t.http.inflight() === 0) return;
  }
  throw new Error('idle: the network did not settle');
}

/**
 * Under fake timers: advance the clock step by step — letting the (real) network settle in
 * between — until `promise` settles. Resolves `{ value | error, elapsed }` (fake ms advanced).
 */
async function drive(t, promise, { stepMs = 1000, maxMs = 900000 } = {}) {
  let outcome = null;
  promise.then(
    (value) => {
      outcome = { value };
    },
    (error) => {
      outcome = { error };
    }
  );
  let elapsed = 0;
  await idle(t);
  while (!outcome && elapsed < maxMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
    elapsed += stepMs;
    await idle(t);
  }
  if (!outcome) throw new Error(`drive: the promise did not settle within ${maxMs} fake ms`);
  return { ...outcome, elapsed };
}

/** Rejection of a promise (fails when it resolves). */
async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected the promise to reject');
}

/** A fake gateway adapter; every member is a spy. */
function fakeGateway(overrides = {}) {
  return {
    name: 'fake',
    load: vi.fn(async () => {}),
    mount: vi.fn(async (container) => ({
      el: container,
      isComplete: () => true,
      on: () => () => {},
    })),
    tokenize: vi.fn(async () => ({ token: 'tok_ok', brand: 'visa', last4: '4242' })),
    handleAction: vi.fn(async () => ({ status: 'succeeded', payload: { cres: 'Y' } })),
    unmount: vi.fn(),
    ...overrides,
  };
}

/** A logger that records every entry. */
function capture() {
  const entries = [];
  const logger = Object.fromEntries(
    ['debug', 'info', 'warn', 'error'].map((level) => [
      level,
      (message, data) => entries.push({ level, message, data }),
    ])
  );
  return { entries, logger };
}

/** What `createClient` hands to `port.attach` (plus the injectable clock and timers). */
function depsOf(t, extra = {}) {
  return {
    http: t.http,
    store: t.store,
    events: t.events,
    config: t.config,
    endpoints: t.endpoints,
    auth: t.auth,
    access: t.access,
    storage: t.storage,
    logger: t.ctx.logger,
    timers: t.ctx.timers,
    now: t.ctx.now,
    ...extra,
  };
}

/**
 * A test context destroyed after the test. Requests are resolved in process (see `localFetch`)
 * unless `socket: true` sends them through the socket interception of the MSW server.
 */
function makeContext({ socket = false, ...options } = {}) {
  const t = createTestContext(socket ? options : { fetch: localFetch, ...options });
  cleanup.push(t);
  return t;
}

/**
 * A mock backend, a test context (guest session by default) and an attached port.
 * `gateway: null` registers no adapter; `deps` overrides what the port is attached with.
 */
function setup({ port: portOptions = {}, context = {}, backend = {}, gateway, deps = {} } = {}) {
  server.use(...createHandlers(backend));
  const navigate = vi.fn();
  const adapter = gateway === undefined ? fakeGateway() : gateway;
  const port = createPayments({
    gateways: adapter ? [adapter] : [],
    returnUrl: RETURN_URL,
    navigate,
    pollIntervalMs: 1000,
    ...portOptions,
  });
  const t = makeContext({ guest: true, payments: port, ...context });
  port.attach(depsOf(t, deps));
  cleanup.push(port);
  return { t, port, navigate, adapter };
}

/** Record the requests of one route and let the mock backend answer them. */
function spy(method, path) {
  const calls = [];
  server.use(
    msw[method](`${BASE}${path}`, async ({ request }) => {
      let body = null;
      if (request.method === 'POST') {
        try {
          body = await request.clone().json();
        } catch {
          body = null;
        }
      }
      calls.push({
        url: request.url,
        headers: Object.fromEntries(request.headers.entries()),
        body,
      });
    })
  );
  return calls;
}

/**
 * Hold the requests of one route until `open()` is called (the mock backend then answers them), so
 * a test can act while a request is in flight without racing a timer.
 */
function gate(method, path) {
  let open = () => {};
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  let held = 0;
  server.use(
    msw[method](`${BASE}${path}`, async () => {
      held += 1;
      await opened;
    })
  );
  return {
    open,
    /** Resolves once a request is being held. */
    async reached() {
      for (let i = 0; i < 2000 && held === 0; i += 1) await pause(1);
      if (held === 0) throw new Error(`gate: no ${method} ${path} request arrived`);
    },
  };
}

/** RFC 9457 problem response. */
function problem(status, code, extra = {}) {
  return HttpResponse.json(
    {
      type: `${BASE}/problems/${code.toLowerCase().replace(/_/g, '-')}`,
      title: code,
      status,
      detail: `${code} happened`,
      code,
      requestId: 'req_test',
      ...extra,
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } }
  );
}

const types = (t, pattern = 'payment:*') => t.emitted(pattern).map((e) => e.type);

/** A DOM host element that needs no global document. */
function domHost() {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>');
  return dom.window.document.getElementById('host');
}

const INITIAL = {
  methods: null,
  quote: null,
  intent: null,
  credits: [],
  action: null,
  status: null,
  savedMethods: null,
  error: null,
};

// ── creation and attachment ──────────────────────────────────────────────────────────────────────

describe('createPayments — options and the detached port', () => {
  it('validates its options and the gateway adapters', () => {
    for (const bad of [
      'stripe',
      [],
      { gateways: 'fake' },
      { gateways: [{ name: 'x' }] },
      { gateways: [{ load: () => {} }] },
      { gateways: [null] },
      { returnUrl: '' },
      { returnUrl: 42 },
      { navigate: 'go' },
      { onPaid: {} },
      { storageKey: ' ' },
      { pollIntervalMs: 0 },
      { pollIntervalMs: '1000' },
      { actionHtmlMode: 'iframe' },
      { actionHtmlMode: null },
    ]) {
      expect(() => createPayments(bad), JSON.stringify(bad)).toThrow(ConfigError);
    }
    expect(() => createPayments()).not.toThrow();
    expect(() => createPayments(null)).not.toThrow();
    for (const actionHtmlMode of ['data', 'sandbox', 'srcdoc']) {
      expect(() => createPayments({ actionHtmlMode })).not.toThrow();
    }
  });

  it('rejects every network function with ConfigError until it is attached', async () => {
    const p = createPayments({ gateways: [fakeGateway()] });
    expect(p.isAttached()).toBe(false);
    for (const call of [
      () => p.methods(BOOKING),
      () => p.quote(BOOKING, { method: 'card' }),
      () => p.credits.apply(BOOKING, { wallet: 'max' }),
      () => p.credits.remove(BOOKING, 'ota_wallet'),
      () => p.emiPlans(BOOKING),
      () => p.createIntent(BOOKING, { method: 'card' }),
      () => p.confirm('pi_1'),
      () => p.handleAction({ id: 'pi_1', status: 'requires_action' }),
      () => p.waitForResult('pi_1'),
      () => p.pay(BOOKING, { method: 'card' }),
      () => p.resumeAfterRedirect(),
      () => p.cancel('pi_1'),
      () => p.retry(BOOKING, { method: 'card' }),
      () => p.savedMethods.list(),
      () => p.savedMethods.remove('sm_1'),
      () => p.savedMethods.setDefault('sm_1'),
      () => p.receipt(BOOKING),
      () => p.refunds(BOOKING),
    ]) {
      const pending = call();
      expect(pending).toBeInstanceOf(Promise);
      const err = await rejection(pending);
      expect(err).toBeInstanceOf(ConfigError);
      expect(err.message).toMatch(/createClient\(\{ payments \}\)/);
    }
  });

  it('reads an empty state, keeps the registry and the card helpers working while detached', () => {
    const adapter = fakeGateway();
    const p = createPayments({ gateways: [adapter] });
    expect(p.intent()).toBeNull();
    expect(p.status()).toBeNull();
    expect(p.quoteState()).toBeNull();
    expect(p.credits.applied()).toEqual([]);
    expect(p.gateways.list()).toEqual(['fake']);
    expect(p.gateways.get('fake')).toBe(adapter);
    expect(() => p.gateways.get('stripe')).toThrow(ConfigError);
    const other = { name: 'other', load: async () => {} };
    p.gateways.register(other);
    expect(p.gateways.list()).toEqual(['fake', 'other']);
    expect(() => p.gateways.register({ name: 'bad' })).toThrow(ConfigError);
    expect(p.cardBrand('4242 4242')).toBe('visa');
    expect(p.clear()).toBeUndefined();
    expect(p.destroy()).toBeUndefined();
  });
});

describe('attach', () => {
  it('requires http, store and events', () => {
    const t = makeContext();
    const p = createPayments();
    for (const bad of [
      undefined,
      null,
      {},
      { http: t.http, store: t.store },
      { http: t.http, events: t.events },
      { store: t.store, events: t.events },
      { http: {}, store: t.store, events: t.events },
      { http: t.http, store: { get() {} }, events: t.events },
      { http: t.http, store: t.store, events: {} },
    ]) {
      expect(() => p.attach(bad)).toThrow(ConfigError);
    }
    expect(p.isAttached()).toBe(false);
  });

  it('registers the payment slice, returns the port and is idempotent', () => {
    const { t, port } = setup();
    expect(port.isAttached()).toBe(true);
    expect(t.ctx.payments).toBe(port);
    expect(t.store.hasSlice('payment')).toBe(true);
    expect(t.store.get('payment')).toEqual(INITIAL);
    const listeners = t.events.listenerCount();
    const set = vi.spyOn(t.endpoints, 'set');
    expect(port.attach(depsOf(t))).toBe(port);
    expect(port.attach(depsOf(t))).toBe(port);
    expect(t.events.listenerCount()).toBe(listeners);
    // Every payments.* key already exists in core/endpoints.js: nothing is registered.
    expect(set).not.toHaveBeenCalled();
  });

  it('registers a missing endpoint key with the default of core/endpoints.js', () => {
    const t = makeContext({ guest: true });
    const seeded = {};
    const endpoints = {
      has: () => false,
      get: () => '/v1/nowhere',
      set: (key, template) => {
        seeded[key] = template;
      },
    };
    const p = createPayments();
    cleanup.push(p);
    p.attach(depsOf(t, { endpoints }));
    const defaults = Object.entries(createEndpoints().all()).filter(([key]) =>
      key.startsWith('payments.')
    );
    expect(Object.keys(seeded).sort()).toEqual(defaults.map(([key]) => key).sort());
    for (const [key, entry] of defaults) {
      expect(seeded[key]).toEqual({ method: entry.method, path: entry.path });
    }
  });

  it('attaches itself when created with http, store and events (default paths, memory storage)', async () => {
    server.use(...createHandlers());
    const t = makeContext({ guest: true });
    const p = createPayments({ http: t.http, store: t.store, events: t.events });
    cleanup.push(p);
    expect(p.isAttached()).toBe(true);
    const methods = await p.methods(BOOKING);
    expect(methods.map((m) => m.type)).toContain('card');
    const intent = await p.createIntent(BOOKING, { method: 'ota_wallet' });
    expect((await p.confirm(intent.id)).status).toBe('succeeded');
    expect(() => createPayments({ http: t.http })).toThrow(ConfigError);
  });

  it('is wired by createClient, which the port follows into destroy()', async () => {
    server.use(
      ...createHandlers(),
      msw.post(`${BASE}/v1/sessions/guest`, () => HttpResponse.json(TEST_GUEST))
    );
    const port = createPayments({ gateways: [fakeGateway()], returnUrl: RETURN_URL });
    const client = createTestClient({
      config: { payments: port, fetch: localFetch },
      isolate: true,
    });
    cleanup.push(client);
    expect(client.payments).toBe(port);
    expect(port.isAttached()).toBe(true);
    expect(client.store.get('payment')).toEqual(INITIAL);
    // payments.* is 'guest' by default: the first call silently opens a guest session.
    const result = await client.payments.pay(BOOKING, { method: 'ota_wallet' });
    expect(result.intent.status).toBe('succeeded');
    expect(client.auth.isGuest()).toBe(true);
    expect(client.store.get('payment.status')).toBe('succeeded');
    client.destroy();
    expect(port.isAttached()).toBe(false);
    expect(await rejection(port.methods(BOOKING))).toBeInstanceOf(ConfigError);
  });

  it('re-binds to other parts, tearing the previous attachment down first', async () => {
    const { t, port } = setup();
    const t2 = makeContext({ guest: true });
    const listeners = t.events.listenerCount();
    port.attach(depsOf(t2));
    // client:destroyed, auth:login and auth:logout of the previous attachment are gone.
    expect(t.events.listenerCount()).toBe(listeners - 3);
    await port.methods(BOOKING);
    expect(t2.store.get('payment.methods')).toHaveLength(7);
    expect(t.store.get('payment.methods')).toBeNull();
    // The old client going away must not destroy the port now bound elsewhere.
    t.events.emit('client:destroyed', {});
    expect(port.isAttached()).toBe(true);
    t2.events.emit('client:destroyed', {});
    expect(port.isAttached()).toBe(false);
  });
});

// ── access gating ────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  it("ensures a guest session before a 'guest' call and rejects 'auth' calls while anonymous", async () => {
    const guest = spy('post', '/v1/sessions/guest');
    server.use(msw.post(`${BASE}/v1/sessions/guest`, () => HttpResponse.json(TEST_GUEST)));
    const { t, port } = setup({ context: { guest: false } });
    const list = spy('get', '/v1/me/payment-methods');
    expect(t.auth.isGuest()).toBe(false);
    await port.methods(BOOKING);
    expect(t.auth.isGuest()).toBe(true);
    expect(guest.length + t.emitted('auth:guest').length).toBeGreaterThan(0);

    const err = await rejection(port.savedMethods.list());
    expect(err).toBeInstanceOf(AuthError);
    expect(err.reason).toBe('unauthenticated');
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual([
      'payments.savedMethods.list',
    ]);
    expect(list).toHaveLength(0);
  });

  it('never opens a guest session for a page that has nothing to resume', async () => {
    const { t, port } = setup({ context: { guest: false } });
    expect(await port.resumeAfterRedirect()).toBeNull();
    expect(await port.resumeAfterRedirect({ url: `${RETURN_URL}?status=ok` })).toBeNull();
    expect(t.auth.isGuest()).toBe(false);
    expect(t.emitted('http:*')).toEqual([]);
  });

  it('works without an access guard (a bare attachment)', async () => {
    server.use(...createHandlers({ requireAuth: false }));
    const t = makeContext();
    const p = createPayments();
    cleanup.push(p);
    p.attach({ http: t.http, store: t.store, events: t.events, endpoints: t.endpoints });
    expect(await p.savedMethods.list()).toHaveLength(3);
  });
});

// ── methods, quote, credits, EMI ─────────────────────────────────────────────────────────────────

describe('methods', () => {
  it('loads the methods of a booking, caches them per booking and re-fetches on fresh', async () => {
    const { t, port } = setup();
    const calls = spy('get', '/v1/bookings/:id/payment-methods');
    const methods = await port.methods(BOOKING);
    expect(methods.map((m) => m.type)).toEqual([
      'card',
      'upi',
      'netbanking',
      'wallet',
      'emi',
      'ota_wallet',
      'paypal',
    ]);
    expect(t.store.get('payment.methods')).toBe(methods);
    expect(await port.methods(BOOKING)).toBe(methods);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers['x-guest-token']).toBe(TEST_GUEST.guestToken);
    await port.methods(BOOKING, { fresh: true });
    expect(calls).toHaveLength(2);
    await port.methods('bkg_other');
    expect(calls).toHaveLength(3);
    expect(calls[2].url).toBe(`${BASE}/v1/bookings/bkg_other/payment-methods`);
  });

  it('defaults bookingId to the current booking and validates it', async () => {
    const { t, port } = setup();
    const err = await rejection(port.methods());
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.issues[0]).toMatchObject({ path: 'bookingId', code: 'required' });
    expect(await rejection(port.methods(42))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.methods(' '))).toBeInstanceOf(ValidationError);

    t.store.registerSlice('booking', { initial: { current: null } });
    t.store.set('booking', { current: { id: 'bkg_current' } });
    const calls = spy('get', '/v1/bookings/:id/payment-methods');
    await port.methods();
    expect(calls[0].url).toBe(`${BASE}/v1/bookings/bkg_current/payment-methods`);
  });

  it('maps backend problems to SdkError subclasses and forwards opts to http', async () => {
    const { port } = setup();
    const missing = await rejection(port.methods('bkg_missing'));
    expect(missing.name).toBe('NotFoundError');
    expect(missing.problem.code).toBe('NOT_FOUND');
    const paid = await rejection(port.methods('bkg_paid'));
    expect(paid).toBeInstanceOf(BookingError);
    expect(paid.stage).toBe('confirm');

    const calls = spy('get', '/v1/bookings/:id/payment-methods');
    await port.methods('bkg_x', {}, { headers: { 'X-Trace': 'abc' }, query: { market: 'IN' } });
    expect(calls[0].headers['x-trace']).toBe('abc');
    expect(calls[0].url).toBe(`${BASE}/v1/bookings/bkg_x/payment-methods?market=IN`);
    const controller = new AbortController();
    controller.abort();
    expect(
      await rejection(port.methods('bkg_y', {}, { signal: controller.signal }))
    ).toBeInstanceOf(AbortError);
  });
});

describe('quote, credits and EMI plans', () => {
  it('quotes the payable for a method and keeps it in the slice', async () => {
    const { t, port } = setup();
    const calls = spy('post', '/v1/bookings/:id/payment-quote');
    expect(port.quoteState()).toBeNull();
    const quote = await port.quote(BOOKING, { method: 'card', emiPlanId: undefined });
    expect(quote).toMatchObject({
      payable: { amount: '12750.00', currency: 'INR' },
      fees: { amount: '250.00', currency: 'INR' },
      credits: [],
    });
    expect(port.quoteState()).toBe(quote);
    expect(t.store.get('payment.quote')).toBe(quote);
    expect(calls[0].body).toEqual({ method: 'card' });
    const usd = await port.quote(BOOKING, { method: 'upi', currency: 'USD' });
    expect(usd.fx.rate).toBe(0.012);
    expect(calls[1].body).toEqual({ method: 'upi', currency: 'USD' });
  });

  it('validates the method before any network call', async () => {
    const { port } = setup();
    const calls = spy('post', '/v1/bookings/:id/payment-quote');
    for (const bad of [undefined, null, 'card', {}, { method: '' }, { method: 'bitcoin' }]) {
      const err = await rejection(port.quote(BOOKING, bad));
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.issues).toHaveLength(1);
    }
    expect(calls).toHaveLength(0);
    const err = await rejection(port.quote(BOOKING, { method: 'paypal' }));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('method_unavailable');
    expect(err.status).toBe(422);
  });

  it('does the credits math: apply, applied(), remove, wallet:updated', async () => {
    const { t, port } = setup();
    const posts = spy('post', '/v1/bookings/:id/credits');
    const deletes = spy('delete', '/v1/bookings/:id/credits');
    await port.quote(BOOKING, { method: 'card' });
    expect(port.credits.applied()).toEqual([]);

    const wallet = await port.credits.apply(BOOKING, { wallet: 'max' });
    // 12500 - 1500 wallet = 11000; + 2 % card surcharge = 11220
    expect(wallet.payable).toEqual({ amount: '11220.00', currency: 'INR' });
    expect(wallet.fees).toEqual({ amount: '220.00', currency: 'INR' });
    expect(port.credits.applied()).toEqual([
      { type: 'ota_wallet', amount: { amount: '1500.00', currency: 'INR' } },
    ]);
    expect(port.quoteState()).toBe(wallet);
    // The quote context (card) travels with the request, so the surcharge stays right.
    expect(posts[0].body).toEqual({ wallet: 'max', method: 'card' });

    const more = await port.credits.apply(BOOKING, {
      points: 400,
      giftCardCode: ' GIFT500 ',
      voucherId: 'vch_100',
    });
    // 12500 - (1500 + 100 + 500 + 100) = 10300; + 2 % = 10506
    expect(more.payable.amount).toBe('10506.00');
    expect(port.credits.applied().map((c) => c.type)).toEqual([
      'ota_wallet',
      'voucher',
      'gift_card',
      'loyalty_points',
    ]);
    expect(posts[1].body).toEqual({
      points: 400,
      giftCardCode: 'GIFT500',
      voucherId: 'vch_100',
      method: 'card',
    });

    const less = await port.credits.remove(BOOKING, 'ota_wallet');
    // 12500 - 700 = 11800; + 2 % = 12036
    expect(less.payable.amount).toBe('12036.00');
    expect(deletes[0].url).toBe(`${BASE}/v1/bookings/${BOOKING}/credits?type=ota_wallet`);
    expect(t.store.get('payment.credits')).toBe(less.credits);

    const updates = t.emitted('wallet:updated').map((e) => e.payload);
    expect(updates).toHaveLength(3);
    expect(updates[0]).toMatchObject({
      bookingId: BOOKING,
      reserved: wallet.credits,
      quote: wallet,
    });
    expect(updates[2].reserved.map((c) => c.type)).toEqual([
      'voucher',
      'gift_card',
      'loyalty_points',
    ]);
  });

  it('validates credits locally and maps the documented backend errors', async () => {
    const { t, port } = setup();
    const posts = spy('post', '/v1/bookings/:id/credits');
    for (const bad of [
      undefined,
      {},
      { wallet: 'all' },
      { wallet: { amount: '10.00' } },
      { points: 0 },
      { points: 1.5 },
      { points: '400' },
      { giftCardCode: '' },
      { voucherId: 7 },
    ]) {
      expect(await rejection(port.credits.apply(BOOKING, bad))).toBeInstanceOf(ValidationError);
    }
    expect(await rejection(port.credits.remove(BOOKING))).toBeInstanceOf(ValidationError);
    expect(posts).toHaveLength(0);

    const gift = await rejection(port.credits.apply(BOOKING, { giftCardCode: 'NOPE' }));
    expect(gift).toBeInstanceOf(ApiError);
    expect(gift.code).toBe('GIFT_CARD_INVALID');
    const balance = await rejection(
      port.credits.apply(BOOKING, { wallet: { amount: '99999.00', currency: 'INR' } })
    );
    expect(balance).toBeInstanceOf(ApiError);
    expect(balance.code).toBe('INSUFFICIENT_BALANCE');
    expect(balance).toBeInstanceOf(PaymentError);
    expect(balance.reason).toBe('insufficient_funds');
    const voucher = await rejection(port.credits.apply(BOOKING, { voucherId: 'vch_other' }));
    expect(voucher.code).toBe('VOUCHER_NOT_APPLICABLE');
    expect(port.credits.applied()).toEqual([]);
    expect(t.emitted('wallet:updated')).toEqual([]);
  });

  it('lists EMI plans and never sends more than a BIN', async () => {
    const { port } = setup();
    const calls = spy('get', '/v1/bookings/:id/emi-plans');
    const plans = await port.emiPlans(BOOKING);
    expect(plans.map((p) => p.id)).toEqual(['emi_hdfc_3', 'emi_hdfc_6', 'emi_icic_6']);
    expect(calls[0].url).toBe(`${BASE}/v1/bookings/${BOOKING}/emi-plans`);
    const hdfc = await port.emiPlans(BOOKING, { bin: '4111 1111 1111 1111', bank: 'HDFC' });
    expect(hdfc.map((p) => p.bank)).toEqual(['HDFC', 'HDFC']);
    expect(calls[1].url).toBe(`${BASE}/v1/bookings/${BOOKING}/emi-plans?bin=41111111&bank=HDFC`);
    // The caller's own query parameters are kept next to the SDK's.
    await port.emiPlans(BOOKING, { bank: 'ICIC' }, { query: { market: 'IN' } });
    const query = new URL(calls[2].url).searchParams;
    expect([query.get('market'), query.get('bank')]).toEqual(['IN', 'ICIC']);
  });
});

// ── createIntent ─────────────────────────────────────────────────────────────────────────────────

describe('createIntent', () => {
  it('creates the intent, tracks it, persists the round-trip state and emits payment:intentCreated', async () => {
    const { t, port } = setup();
    const calls = spy('post', '/v1/bookings/:id/payments');
    const intent = await port.createIntent(BOOKING, {
      method: 'card',
      saveMethod: true,
      metadata: { cartId: 'c_1' },
    });
    expect(intent).toMatchObject({
      id: 'pi_0001',
      bookingId: BOOKING,
      status: 'requires_confirmation',
      amount: { amount: '12750.00', currency: 'INR' },
      method: { type: 'card', gateway: 'fake' },
      returnUrl: RETURN_URL,
    });
    expect(port.intent()).toBe(intent);
    expect(port.status()).toBe('requires_confirmation');
    expect(t.store.get('payment')).toMatchObject({ intent, action: null, error: null });
    expect(calls[0].body).toEqual({
      method: 'card',
      saveMethod: true,
      metadata: { cartId: 'c_1' },
      returnUrl: RETURN_URL,
    });
    expect(calls[0].headers['idempotency-key']).toMatch(/^payment-intent-/);
    expect(types(t)).toEqual(['payment:intentCreated']);
    expect(t.emitted('payment:intentCreated')[0].payload.intent).toBe(intent);
    // The round-trip state was saved, and the event says so.
    expect(t.emitted('payment:intentCreated')[0].payload.persisted).toBe(true);
    expect(t.emitted('payment:intentCreated')[0].payload).not.toHaveProperty('error');

    expect(t.storage.get('payment.intent.id')).toBe('pi_0001');
    const saved = t.storage.get('payment.returnState');
    expect(saved).toMatchObject({
      v: 1,
      intentId: 'pi_0001',
      bookingId: BOOKING,
      slices: { payment: { status: 'requires_confirmation', intent: { id: 'pi_0001' } } },
    });
    // The gateway client secret never reaches storage.
    expect(intent.clientSecret).toBe('cs_pi_0001');
    expect(JSON.stringify(saved)).not.toContain('cs_pi_0001');
  });

  it('is idempotent per booking + method: same key, same intent, one request while in flight', async () => {
    const { port } = setup();
    const calls = spy('post', '/v1/bookings/:id/payments');
    const [a, b] = await Promise.all([
      port.createIntent(BOOKING, { method: 'card' }),
      port.createIntent(BOOKING, { method: 'card' }),
    ]);
    expect(a).toBe(b);
    expect(calls).toHaveLength(1);
    const again = await port.createIntent(BOOKING, { method: 'card' });
    expect(again.id).toBe(a.id);
    expect(calls).toHaveLength(2);
    expect(calls[1].headers['idempotency-key']).toBe(calls[0].headers['idempotency-key']);

    const upi = await port.createIntent(BOOKING, { method: 'upi' });
    expect(upi.id).not.toBe(a.id);
    expect(calls[2].headers['idempotency-key']).not.toBe(calls[0].headers['idempotency-key']);
    const other = await port.createIntent('bkg_2002', { method: 'card' });
    expect(other.id).not.toBe(a.id);
    expect(calls[3].headers['idempotency-key']).not.toBe(calls[0].headers['idempotency-key']);

    // A changed amount (credits applied after the quote) is a different payment.
    await port.quote(BOOKING, { method: 'card' });
    const quoted = await port.createIntent(BOOKING, { method: 'card' });
    await port.credits.apply(BOOKING, { wallet: 'max' });
    const cheaper = await port.createIntent(BOOKING, { method: 'card' });
    expect(cheaper.id).not.toBe(quoted.id);
    expect(cheaper.amount.amount).toBe('11220.00');
    // The caller's own key wins.
    await port.createIntent(BOOKING, { method: 'card' }, { idempotencyKey: 'host-key-1' });
    expect(calls[calls.length - 1].headers['idempotency-key']).toBe('host-key-1');
  });

  it('rejects an unavailable method before the network when the methods are known', async () => {
    const { t, port } = setup();
    await port.methods(BOOKING);
    const calls = spy('post', '/v1/bookings/:id/payments');
    const paypal = await rejection(port.createIntent(BOOKING, { method: 'paypal' }));
    expect(paypal).toBeInstanceOf(PaymentError);
    expect(paypal.reason).toBe('method_unavailable');
    expect(paypal.message).toMatch(/PayPal is not available/);
    const unlisted = await rejection(port.createIntent(BOOKING, { method: 'apple_pay' }));
    expect(unlisted.reason).toBe('method_unavailable');
    expect(calls).toHaveLength(0);
    expect(t.store.get('payment.error')).toBe(unlisted);
    expect(types(t)).toEqual([]);
    // Unknown booking methods: the backend decides.
    const remote = await rejection(port.createIntent('bkg_3003', { method: 'paypal' }));
    expect(remote).toBeInstanceOf(PaymentError);
    expect(remote.reason).toBe('method_unavailable');
    expect(calls).toHaveLength(1);
  });

  it('rejects with BookingError when the booking is no longer payable, ValidationError on bad params', async () => {
    const { t, port } = setup();
    const err = await rejection(port.createIntent('bkg_paid', { method: 'card' }));
    expect(err).toBeInstanceOf(BookingError);
    expect(t.store.get('payment.error')).toBe(err);
    expect(port.intent()).toBeNull();
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(await rejection(port.createIntent(BOOKING, {}))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.createIntent(BOOKING, { method: 'cash' }))).toBeInstanceOf(
      ValidationError
    );
  });

  it('uses the page URL as returnUrl when none is configured', async () => {
    vi.stubGlobal('window', {
      location: { href: 'https://www.ota.com/checkout?step=pay', search: '?step=pay', hash: '' },
    });
    const { port } = setup({ port: { returnUrl: undefined } });
    const calls = spy('post', '/v1/bookings/:id/payments');
    await port.createIntent(BOOKING, { method: 'upi' });
    await port.createIntent(BOOKING, { method: 'card', returnUrl: 'https://www.ota.com/done' });
    expect(calls[0].body.returnUrl).toBe('https://www.ota.com/checkout?step=pay');
    expect(calls[1].body.returnUrl).toBe('https://www.ota.com/done');
  });
});

// ── gateway elements ─────────────────────────────────────────────────────────────────────────────

describe('mount and tokenize', () => {
  it('loads the adapter once, mounts into the container and tokenizes the element', async () => {
    const { port, adapter } = setup();
    const host = domHost();
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const element = await port.mount(intent, host, { style: { base: {} }, fields: { cvc: true } });
    const second = await port.mount(undefined, host);
    expect(adapter.load).toHaveBeenCalledTimes(1);
    expect(adapter.mount).toHaveBeenCalledTimes(2);
    const [container, options] = adapter.mount.mock.calls[0];
    expect(container).toBe(host);
    expect(options).toMatchObject({
      style: { base: {} },
      fields: { cvc: true },
      intent,
      clientSecret: 'cs_pi_0001',
      returnUrl: RETURN_URL,
      payments: port,
    });
    expect(adapter.mount.mock.calls[1][1].intent).toBe(intent);
    expect(element.el).toBe(host);

    const billing = {
      line1: '1 MG Road',
      city: 'Bengaluru',
      postalCode: '560001',
      countryCode: 'IN',
    };
    expect(await port.tokenize(element, billing)).toEqual({
      token: 'tok_ok',
      brand: 'visa',
      last4: '4242',
    });
    expect(adapter.tokenize).toHaveBeenCalledWith(element, billing);

    port.destroy();
    expect(adapter.unmount.mock.calls.map((c) => c[0])).toEqual([element, second]);
  });

  it('rejects unknown gateways, missing containers and adapters without the capability', async () => {
    const bare = { name: 'bare', load: vi.fn(async () => {}) };
    const { port } = setup({ gateway: bare });
    const host = domHost();
    const intent = {
      id: 'pi_x',
      status: 'requires_confirmation',
      method: { type: 'card', gateway: 'bare' },
    };
    expect(await rejection(port.mount(intent, host))).toBeInstanceOf(UnsupportedError);
    expect(
      await rejection(port.mount({ ...intent, method: { type: 'card', gateway: 'stripe' } }, host))
    ).toBeInstanceOf(ConfigError);
    expect(await rejection(port.mount(undefined, host))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.mount({ id: 'pi_y', status: 'x' }, host))).toBeInstanceOf(
      ValidationError
    );
    expect(await rejection(port.tokenize(undefined))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.tokenize({}))).toBeInstanceOf(ValidationError);

    const mounting = fakeGateway({ name: 'mounting', tokenize: undefined });
    port.gateways.register(mounting);
    const mine = { ...intent, method: { type: 'card', gateway: 'mounting' } };
    expect(await rejection(port.mount(mine, null))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.mount(mine, '#host'))).toBeInstanceOf(ValidationError);
    const element = await port.mount(mine, host);
    expect(await rejection(port.tokenize(element))).toBeInstanceOf(UnsupportedError);
  });

  it('turns gateway failures into PaymentError{reason:"gateway"} and retries a failed load', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('script blocked'))
      .mockResolvedValue(undefined);
    const adapter = fakeGateway({
      load,
      tokenize: vi
        .fn()
        .mockRejectedValueOnce(new Error('tokenization failed'))
        .mockRejectedValueOnce({
          type: 'card_error',
          decline_code: 'insufficient_funds',
          message: 'no',
        })
        .mockResolvedValueOnce({ brand: 'visa' }),
    });
    const { port } = setup({ gateway: adapter });
    const host = domHost();
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const blocked = await rejection(port.mount(intent, host));
    expect(blocked).toBeInstanceOf(PaymentError);
    expect(blocked.reason).toBe('gateway');
    expect(blocked.message).toBe('script blocked');
    const element = await port.mount(intent, host);
    expect(load).toHaveBeenCalledTimes(2);

    const generic = await rejection(port.tokenize(element));
    expect(generic).toBeInstanceOf(PaymentError);
    expect(generic.reason).toBe('gateway');
    const declined = await rejection(port.tokenize(element));
    expect(declined.reason).toBe('insufficient_funds');
    const empty = await rejection(port.tokenize(element));
    expect(empty).toBeInstanceOf(PaymentError);
    expect(empty.message).toMatch(/no token/);
  });
});

// ── the pay pipeline ─────────────────────────────────────────────────────────────────────────────

describe('pay — card with a 3-DS step', () => {
  it('runs quote → createIntent → confirm → handleAction (gateway adapter) → onPaid', async () => {
    const onPaid = vi.fn(async (intent) => ({ id: intent.bookingId, status: 'ticketed' }));
    const { t, port, adapter } = setup();
    const quotes = spy('post', '/v1/bookings/:id/payment-quote');
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const polls = spy('get', '/v1/payments/:id');

    const result = await port.pay(BOOKING, { method: 'card', token: 'tok_ok' }, { onPaid });

    expect(result.intent).toMatchObject({ id: 'pi_0001', status: 'succeeded', bookingId: BOOKING });
    expect(result.booking).toEqual({ id: BOOKING, status: 'ticketed' });
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid).toHaveBeenCalledWith(result.intent);
    expect(quotes).toHaveLength(1);
    expect(quotes[0].body).toEqual({ method: 'card' });
    // First confirm submits the token, the second one the proof of the challenge.
    expect(confirms.map((c) => c.body)).toEqual([
      { token: 'tok_ok' },
      { gatewayPayload: { cres: 'Y' } },
    ]);
    // A confirm is not idempotent: it never carries a key that would let http retry it.
    expect(confirms.map((c) => c.headers['idempotency-key'])).toEqual([undefined, undefined]);
    expect(polls).toHaveLength(0);

    expect(adapter.load).toHaveBeenCalledTimes(1);
    expect(adapter.handleAction).toHaveBeenCalledTimes(1);
    const [action, host] = adapter.handleAction.mock.calls[0];
    expect(action).toMatchObject({ type: 'iframe', url: `${BASE}/mock/3ds/pi_0001` });
    // The gateway gets the client secret of the intent with the action; the slice and the event
    // keep the action as the backend sent it.
    expect(action.params).toEqual({
      gateway: 'fake',
      challenge: '3ds2',
      clientSecret: 'cs_pi_0001',
    });
    expect(host).toBeNull();

    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:succeeded',
    ]);
    const required = t.emitted('payment:actionRequired')[0].payload;
    expect(required.action.type).toBe('iframe');
    expect(required.action.params).toEqual({ gateway: 'fake', challenge: '3ds2' });
    expect(required.intent.status).toBe('requires_action');
    expect(t.emitted('payment:succeeded')[0].payload.intent).toBe(result.intent);

    expect(port.intent()).toBe(result.intent);
    expect(port.status()).toBe('succeeded');
    expect(t.store.get('payment')).toMatchObject({
      action: null,
      error: null,
      status: 'succeeded',
    });
    // Nothing left to resume.
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(t.storage.get('payment.returnState')).toBeUndefined();
  });

  it('renders the challenge iframe into the container when the adapter has no handleAction', async () => {
    const { t, port } = setup({ gateway: fakeGateway({ handleAction: undefined }) });
    const host = domHost();
    const seen = [];
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => {
        const frame = host.querySelector('iframe');
        seen.push(
          frame && {
            src: frame.getAttribute('src'),
            title: frame.getAttribute('title'),
            className: frame.className,
            action: t.store.get('payment.action.type'),
          }
        );
      })
    );
    const result = await port.pay(
      BOOKING,
      { method: 'card', token: 'tok_ok' },
      { container: host }
    );
    expect(result.intent.status).toBe('succeeded');
    // Without an onPaid callback and without a current booking there is no booking to report.
    expect(result.booking).toBeNull();
    expect(seen).toEqual([
      {
        src: `${BASE}/mock/3ds/pi_0001`,
        title: 'Payment authentication',
        className: 'wf-payment-action__frame',
        action: 'iframe',
      },
    ]);
    expect(host.querySelector('iframe')).toBeNull();
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:succeeded',
    ]);
  });

  it('rejects with PaymentError{reason:"requires_action"} when the step cannot be shown', async () => {
    const { t, port } = setup({ gateway: null });
    const err = await rejection(port.pay(BOOKING, { method: 'card', token: 'tok_ok' }));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('requires_action');
    expect(port.status()).toBe('requires_action');
    expect(t.store.get('payment.error')).toBe(err);
    // The intent is still open: the UI can show the challenge and call handleAction again.
    const intent = await port.handleAction(undefined, { container: domHost() });
    expect(intent.status).toBe('succeeded');
    expect(t.store.get('payment.error')).toBeNull();
  });

  it('tokenizes a mounted element, or lets the gateway confirm it', async () => {
    const tokenizing = setup({
      gateway: fakeGateway({
        tokenize: vi.fn(async () => ({ token: 'tok_frictionless', brand: 'visa', last4: '4242' })),
      }),
    });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const host = domHost();
    const element = { el: host, isComplete: () => true, on: () => () => {} };
    const billingAddress = {
      line1: '1 MG Road',
      city: 'Bengaluru',
      postalCode: '560001',
      countryCode: 'IN',
    };
    const paid = await tokenizing.port.pay(BOOKING, { method: 'card', element, billingAddress });
    expect(paid.intent.status).toBe('succeeded');
    expect(tokenizing.adapter.tokenize).toHaveBeenCalledWith(element, billingAddress);
    expect(confirms.map((c) => c.body)).toEqual([{ token: 'tok_frictionless' }]);

    const confirming = setup({
      gateway: fakeGateway({
        tokenize: undefined,
        confirm: vi.fn(async () => ({ status: 'succeeded', payload: { paymentIntent: 'gw_1' } })),
      }),
    });
    const more = spy('post', '/v1/payments/:id/confirm');
    const again = await confirming.port.pay(BOOKING, { method: 'card', element });
    expect(again.intent.status).toBe('succeeded');
    const [intent, el] = confirming.adapter.confirm.mock.calls[0];
    expect(intent).toMatchObject({ status: 'requires_confirmation', method: { gateway: 'fake' } });
    expect(el).toBe(element);
    expect(more.map((c) => c.body)).toEqual([{ gatewayPayload: { paymentIntent: 'gw_1' } }]);
  });

  it('maps a gateway that declines or is dismissed during confirm', async () => {
    const element = { el: null, isComplete: () => true, on: () => () => {} };
    const declining = setup({
      gateway: fakeGateway({
        tokenize: undefined,
        confirm: vi.fn(async () => ({
          status: 'failed',
          payload: { code: 'insufficient_funds', message: 'Not enough money' },
        })),
      }),
    });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const failed = await rejection(declining.port.pay(BOOKING, { method: 'card', element }));
    expect(failed).toBeInstanceOf(PaymentError);
    expect(failed.reason).toBe('insufficient_funds');
    expect(failed.message).toBe('Not enough money');
    expect(declining.port.status()).toBe('failed');
    expect(types(declining.t)).toEqual(['payment:intentCreated', 'payment:failed']);
    expect(confirms).toHaveLength(0);

    const dismissed = setup({
      gateway: fakeGateway({
        tokenize: undefined,
        confirm: vi.fn(async () => ({ status: 'cancelled' })),
      }),
    });
    const cancelled = await rejection(dismissed.port.pay(BOOKING, { method: 'card', element }));
    expect(cancelled.reason).toBe('cancelled');
    expect(dismissed.port.status()).toBe('cancelled');
    expect(types(dismissed.t)).toEqual(['payment:intentCreated', 'payment:cancelled']);

    const throwing = setup({
      gateway: fakeGateway({
        tokenize: undefined,
        confirm: vi.fn(async () => {
          throw new Error('popup blocked');
        }),
      }),
    });
    const crashed = await rejection(throwing.port.pay(BOOKING, { method: 'card', element }));
    expect(crashed).toBeInstanceOf(PaymentError);
    expect(crashed.reason).toBe('gateway');
    expect(throwing.t.store.get('payment.error')).toBe(crashed);
  });

  it('fails the action when the gateway cannot authenticate the customer', async () => {
    const { t, port } = setup({
      gateway: fakeGateway({ handleAction: vi.fn(async () => ({ status: 'failed' })) }),
    });
    const err = await rejection(port.pay(BOOKING, { method: 'card', token: 'tok_ok' }));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('authentication_failed');
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:actionRequired', 'payment:failed']);
    expect(t.emitted('payment:failed')[0].payload.error).toBe(err);
    expect(t.store.get('payment.error')).toBe(err);
  });

  it('settles at once when credits cover the whole booking', async () => {
    const { t, port } = setup({
      backend: {
        amount: { amount: '900.00', currency: 'INR' },
        wallet: { balance: { amount: '2000.00', currency: 'INR' } },
      },
    });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    await port.credits.apply(BOOKING, { wallet: 'max' });
    const result = await port.pay(BOOKING, { method: 'ota_wallet' });
    expect(result.intent).toMatchObject({
      status: 'succeeded',
      amount: { amount: '0.00', currency: 'INR' },
      splits: [{ type: 'ota_wallet', status: 'captured' }],
    });
    expect(confirms).toHaveLength(0);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:succeeded']);
  });

  it('reports the current booking of the store when there is no onPaid, and prefers ui.onPaid', async () => {
    const portPaid = vi.fn(async () => ({ id: BOOKING, from: 'port' }));
    const { t, port } = setup({ port: { onPaid: portPaid } });
    const first = await port.pay(BOOKING, { method: 'ota_wallet' });
    expect(first.booking).toEqual({ id: BOOKING, from: 'port' });

    const other = setup();
    other.t.store.registerSlice('booking', { initial: { current: null } });
    other.t.store.set('booking', { current: { id: BOOKING, reference: 'WF7Q2K' } });
    const second = await other.port.pay(undefined, { method: 'ota_wallet' });
    expect(second.booking).toEqual({ id: BOOKING, reference: 'WF7Q2K' });

    const third = setup({ port: { onPaid: portPaid } });
    const uiPaid = vi.fn(() => undefined);
    const result = await third.port.pay(BOOKING, { method: 'ota_wallet' }, { onPaid: uiPaid });
    expect(uiPaid).toHaveBeenCalledTimes(1);
    expect(portPaid).toHaveBeenCalledTimes(1);
    expect(result.booking).toBeNull();

    // A failing booking step rejects pay, but the payment itself stays succeeded.
    const failing = setup();
    const boom = new BookingError('Ticketing failed', { stage: 'ticketing' });
    const err = await rejection(
      failing.port.pay(BOOKING, { method: 'ota_wallet' }, { onPaid: () => Promise.reject(boom) })
    );
    expect(err).toBe(boom);
    expect(failing.port.status()).toBe('succeeded');
    expect(t.store.get('payment.status')).toBe('succeeded');
  });
});

// ── UPI: polling under fake timers ───────────────────────────────────────────────────────────────

describe('pay — UPI with polling (fake timers)', () => {
  it('goes to processing and polls GET /payments/{id} until it succeeds', async () => {
    fakeClock();
    const { t, port } = setup();
    const polls = spy('get', '/v1/payments/:id');
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const paying = port.pay(BOOKING, { method: 'upi', vpa: 'asha@okbank', upiFlow: 'collect' });
    await idle(t);
    // The first poll is immediate; the backend still says processing.
    expect(port.status()).toBe('processing');
    expect(polls).toHaveLength(1);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:processing']);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(999);
    await idle(t);
    expect(polls).toHaveLength(1);
    const { value, elapsed } = await drive(t, paying, { stepMs: 1 });
    expect(elapsed).toBe(1);
    expect(polls).toHaveLength(2);
    expect(value.intent.status).toBe('succeeded');
    expect(confirms[0].body).toEqual({ vpa: 'asha@okbank', upiFlow: 'collect' });
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:processing', 'payment:succeeded']);
    expect(port.status()).toBe('succeeded');
    port.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects with PaymentError{reason:"declined"} when the poll reports a failure', async () => {
    fakeClock();
    const { t, port } = setup();
    const { error, elapsed } = await drive(
      t,
      port.pay(BOOKING, { method: 'upi', vpa: 'declined@upi' })
    );
    expect(elapsed).toBe(1000);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('declined');
    expect(error.message).toBe('The UPI request was declined');
    expect(error.details).toMatchObject({ intentId: 'pi_0001', failureCode: 'PAYMENT_DECLINED' });
    expect(port.status()).toBe('failed');
    expect(port.intent().failure.code).toBe('PAYMENT_DECLINED');
    expect(t.store.get('payment.error')).toBe(error);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:processing', 'payment:failed']);
    expect(t.emitted('payment:failed')[0].payload.error).toBe(error);
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
  });

  it('UPI intent: opens the deep link, counts down from action.expiresAt and expires', async () => {
    fakeClock();
    const { t, port, navigate } = setup({ gateway: fakeGateway({ handleAction: undefined }) });
    const paying = port.pay(BOOKING, { method: 'upi', upiFlow: 'intent', vpa: 'timeout@upi' });
    await idle(t);
    expect(port.status()).toBe('requires_action');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate.mock.calls[0][0]).toMatch(/^upi:\/\/pay\?/);
    expect(t.emitted('payment:redirecting')).toEqual([]);
    expect(t.store.get('payment.action')).toMatchObject({
      type: 'upi_intent',
      remainingMs: 300000,
    });

    await vi.advanceTimersByTimeAsync(3000);
    await idle(t);
    expect(t.store.get('payment.action.remainingMs')).toBe(297000);
    expect(port.status()).toBe('requires_action');

    const { error, elapsed } = await drive(t, paying, { stepMs: 9000 });
    expect(elapsed).toBe(297000);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('expired');
    expect(error.cause).toBeInstanceOf(TimeoutError);
    expect(t.store.get('payment.action.remainingMs')).toBe(0);
    expect(t.store.get('payment.error')).toBe(error);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:actionRequired', 'payment:failed']);
    // Every poller and countdown is gone.
    port.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('UPI intent: renders QR payload, deep link and countdown into the container', async () => {
    fakeClock();
    const { t, port, navigate } = setup({ gateway: null });
    const host = domHost();
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    const pending = await port.confirm(intent.id, { upiFlow: 'intent', vpa: 'timeout@upi' });
    expect(pending.action.type).toBe('upi_intent');
    const handling = port.handleAction(pending, { container: host });
    await idle(t);
    const box = host.querySelector('.wf-payment-action--upi');
    expect(box.getAttribute('data-qr')).toMatch(/^upi:\/\/pay\?/);
    expect(box.querySelector('a').getAttribute('href')).toMatch(/^upi:\/\/pay\?/);
    const timer = box.querySelector('[role="timer"]');
    expect(timer.textContent).toBe('5:00');
    await vi.advanceTimersByTimeAsync(61000);
    await idle(t);
    expect(timer.textContent).toBe('3:59');
    expect(navigate).not.toHaveBeenCalled();

    const cancelled = await port.cancel();
    expect(cancelled.status).toBe('cancelled');
    const err = await rejection(handling);
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('cancelled');
    expect(host.querySelector('.wf-payment-action--upi')).toBeNull();
    port.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('UPI intent: onRedirect returning false keeps the SDK from opening the app', async () => {
    fakeClock();
    const { t, port, navigate } = setup({ gateway: null });
    const saved = [];
    const onRedirect = vi.fn(() => {
      saved.push(t.storage.get('payment.returnState'));
      return false;
    });
    const { value } = await drive(
      t,
      port.pay(BOOKING, { method: 'upi', upiFlow: 'intent' }, { onRedirect })
    );
    expect(value.intent.status).toBe('succeeded');
    // The same callback as for a redirect: the URL, and whether the checkout was saved first (the
    // app switch may cost a mobile browser the page).
    expect(onRedirect).toHaveBeenCalledWith(expect.stringMatching(/^upi:\/\/pay\?/), {
      persisted: true,
    });
    expect(saved[0]).toMatchObject({
      intentId: 'pi_0001',
      slices: { payment: { status: 'requires_action', action: { type: 'upi_intent' } } },
    });
    expect(navigate).not.toHaveBeenCalled();
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:processing',
      'payment:succeeded',
    ]);
  });
});

// ── redirect and resume ──────────────────────────────────────────────────────────────────────────

describe('redirect round trip', () => {
  it('persists the state, navigates, and a fresh port on the same storage resumes the payment', async () => {
    const { t, port, navigate } = setup();
    t.store.registerSlice('booking', { initial: { current: null, status: null } });
    t.store.set('booking', {
      current: {
        id: BOOKING,
        reference: 'WF7Q2K',
        travelers: [{ firstName: 'Asha', lastName: 'Rao', dateOfBirth: '1990-04-12' }],
        contact: { email: 'asha.rao@example.com', phone: '+919800000001' },
      },
      status: 'pending_payment',
    });
    t.store.registerSlice('offers', {
      initial: { selection: { offerId: null, bySlice: {} }, byId: {} },
    });
    t.store.set('offers', {
      selection: { offerId: 'off_1', bySlice: {} },
      byId: {
        off_1: {
          id: 'off_1',
          price: { total: { amount: '12500.00', currency: 'INR' } },
          // Things that are not plain data never reach storage.
          loadedAt: new Date(0),
          index: new Map([['a', 1]]),
          onChange: () => {},
          score: Number.NaN,
          tags: ['direct', undefined, () => {}],
          // A traveler record loses its documents wherever it sits.
          passengers: [
            {
              firstName: 'Asha',
              lastName: 'Rao',
              knownTravelerNumber: 'KTN998877',
              documents: [{ type: 'passport', number: 'P1234567' }],
            },
          ],
        },
      },
    });
    const order = [];
    t.events.on('payment:redirecting', () => {
      order.push(['event', Boolean(t.storage.get('payment.returnState'))]);
    });
    navigate.mockImplementation(() => order.push(['navigate']));

    const result = await port.pay(undefined, { method: 'netbanking', bankCode: 'HDFC' });

    expect(result.intent).toMatchObject({ id: 'pi_0001', status: 'requires_action' });
    expect(result.booking).toBeNull();
    const url = result.intent.action.url;
    expect(url).toMatch(/^https:\/\/bank\.example\/netbanking\/authorize\?intent=pi_0001/);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(url);
    // The state is in storage before the event fires, and the event before the navigation.
    expect(order).toEqual([['event', true], ['navigate']]);
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:redirecting',
    ]);
    const redirecting = t.emitted('payment:redirecting')[0].payload;
    expect(redirecting).toMatchObject({ url, intent: result.intent, persisted: true });
    expect(redirecting).not.toHaveProperty('error');

    expect(t.storage.get('payment.intent.id')).toBe('pi_0001');
    const saved = t.storage.get('payment.returnState');
    expect(saved).toMatchObject({
      intentId: 'pi_0001',
      bookingId: BOOKING,
      slices: {
        payment: { status: 'requires_action', action: { type: 'redirect' } },
        offers: { selection: { offerId: 'off_1', bySlice: {} } },
      },
    });
    // The booking itself carries traveler data: its id travels, the record is fetched again.
    expect(Object.keys(saved.slices).sort()).toEqual(['offers', 'payment']);
    const text = JSON.stringify(saved);
    for (const personal of ['WF7Q2K', '1990-04-12', 'asha.rao@example.com', '+919800000001']) {
      expect(text).not.toContain(personal);
    }
    // No travel document, no gateway secret.
    expect(text).not.toContain('P1234567');
    expect(text).not.toContain('KTN998877');
    expect(text).not.toContain('cs_pi_0001');
    const kept = saved.slices.offers.byId.off_1;
    expect(kept).not.toHaveProperty('loadedAt');
    expect(kept).not.toHaveProperty('index');
    expect(kept).not.toHaveProperty('onChange');
    expect(kept.score).toBeNull();
    expect(kept.tags).toEqual(['direct', null, null]);
    expect(kept.passengers[0]).toEqual({ firstName: 'Asha', lastName: 'Rao' });

    // ── the customer comes back: a new page, a new store, a new port, the same storage ──
    port.destroy();
    const t2 = makeContext({ guest: true });
    t2.store.registerSlice('booking', { initial: { current: null, status: null } });
    t2.store.registerSlice('offers', {
      initial: { selection: { offerId: null, bySlice: {} }, byId: {}, detailsById: {} },
    });
    const onPaid = vi.fn(async (intent) => ({ id: intent.bookingId, status: 'ticketed' }));
    const port2 = createPayments({ gateways: [fakeGateway()], onPaid });
    cleanup.push(port2);
    port2.attach(depsOf(t2, { storage: t.storage }));
    const polls = spy('get', '/v1/payments/:id');

    const resumed = await port2.resumeAfterRedirect({ url: `${RETURN_URL}?status=success&txn=T1` });

    expect(resumed.intent).toMatchObject({ id: 'pi_0001', status: 'succeeded' });
    expect(resumed.booking).toEqual({ id: BOOKING, status: 'ticketed' });
    expect(onPaid).toHaveBeenCalledWith(resumed.intent);
    expect(resumed.state).toEqual(saved.slices);
    expect(polls).toHaveLength(1);
    // The snapshot was restored into the new store (tables it does not carry keep their initial
    // value), then the fresh intent took over. The booking comes from `onPaid`, not from storage.
    expect(t2.store.get('offers.selection')).toEqual({ offerId: 'off_1', bySlice: {} });
    expect(t2.store.get('offers.byId.off_1.price.total.amount')).toBe('12500.00');
    expect(t2.store.get('offers.detailsById')).toEqual({});
    expect(t2.store.get('booking.current')).toBeNull();
    expect(port2.intent()).toBe(resumed.intent);
    expect(port2.status()).toBe('succeeded');
    expect(t2.store.get('payment.action')).toBeNull();
    expect(types(t2)).toEqual(['payment:succeeded']);
    // Consumed: a second page load has nothing to resume.
    expect(t.storage.get('payment.returnState')).toBeUndefined();
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(await port2.resumeAfterRedirect()).toBeNull();
    expect(polls).toHaveLength(1);
  });

  it('saves the minimum: ids, the pick and the offers of the cart, never a catalogue', async () => {
    const { t, port } = setup({ context: { authenticated: true } });
    const offer = (id) => ({
      id,
      price: { total: { amount: '12500.00', currency: 'INR' } },
      raw: { id, type: 'flight-offer', blob: 'x'.repeat(4000) },
    });
    const many = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`off_${i}`, offer(`off_${i}`)])
    );
    const empty = { selection: { offerId: null, bySlice: {} }, byId: {} };
    t.store.registerSlice('offers', {
      initial: { ...empty, detailsById: {}, fareFamiliesById: {}, repriceById: {} },
    });
    t.store.set('offers', {
      selection: { offerId: 'off_7', bySlice: { 0: 'off_3', 1: 'off_4' } },
      byId: many,
      detailsById: Object.fromEntries(Object.keys(many).map((id) => [id, { offer: many[id] }])),
      fareFamiliesById: { off_7: [{ id: 'ff_1', offer: many.off_7 }] },
      repriceById: { off_7: { offer: many.off_7, changed: false, at: 1 } },
    });
    t.store.registerSlice('search', { initial: { offers: { byId: {}, allIds: [] } } });
    t.store.set('search', { offers: { byId: many, allIds: Object.keys(many) } });
    // As the itinerary and booking modules register theirs: never part of a store snapshot.
    t.store.registerSlice('itinerary', {
      initial: { current: null, travelers: [], contact: null },
      secret: true,
    });
    t.store.set('itinerary', {
      // The cart was priced into an offer of its own.
      current: { id: 'itn_1', offers: [{ id: 'off_9' }, { id: 'off_gone' }] },
      travelers: [{ firstName: 'Asha', lastName: 'Rao', dateOfBirth: '1990-04-12' }],
      contact: { email: 'asha.rao@example.com' },
    });
    t.store.registerSlice('booking', { initial: { current: null }, secret: true });
    t.store.set('booking', { current: { id: BOOKING, reference: 'WF7Q2K' } });
    t.store.registerSlice('ancillaries', {
      initial: { context: null, catalog: null, seatMapsBySegment: {}, selected: [], total: null },
    });
    t.store.set('ancillaries', {
      context: { type: 'itinerary', id: 'itn_1' },
      catalog: { services: Array.from({ length: 50 }, (_, i) => ({ id: `svc_${i}` })) },
      seatMapsBySegment: { seg_1: { rows: Array.from({ length: 40 }, (_, i) => ({ row: i })) } },
      selected: [{ id: 'sel_1', type: 'seat', seat: '12A', segmentId: 'seg_1' }],
      total: { amount: '450.00', currency: 'INR' },
    });
    await port.methods(BOOKING);
    await port.savedMethods.list();
    expect(t.store.get('payment.savedMethods').length).toBeGreaterThan(0);
    await port.credits.apply(BOOKING, { giftCardCode: 'GIFT500' });

    await port.pay(BOOKING, { method: 'netbanking', bankCode: 'HDFC' });

    const saved = t.storage.get('payment.returnState');
    expect(saved).toMatchObject({ intentId: 'pi_0001', bookingId: BOOKING });
    expect(Object.keys(saved.slices).sort()).toEqual(['ancillaries', 'offers', 'payment']);
    // payment: the intent; the quote, the credits (they name the gift card), the methods and the
    // saved instruments are fetched again.
    expect(Object.keys(saved.slices.payment).sort()).toEqual(['action', 'intent', 'status']);
    expect(t.store.get('payment.credits')).toEqual([
      { type: 'gift_card', amount: { amount: '500.00', currency: 'INR' }, ref: 'GIFT500' },
    ]);
    // offers: the pick, and the offers of the pick and of the cart — not the other 196.
    expect(saved.slices.offers).toEqual({
      selection: { offerId: 'off_7', bySlice: { 0: 'off_3', 1: 'off_4' } },
      byId: { off_3: many.off_3, off_4: many.off_4, off_7: many.off_7, off_9: many.off_9 },
    });
    // ancillaries: what was chosen, not the catalogue or the seat maps.
    expect(saved.slices.ancillaries).toEqual({
      context: { type: 'itinerary', id: 'itn_1' },
      selected: [{ id: 'sel_1', type: 'seat', seat: '12A', segmentId: 'seg_1' }],
      total: { amount: '450.00', currency: 'INR' },
    });
    const text = JSON.stringify(saved);
    // Four offers of ~4 kB each, where the whole slice is past 1.5 MB.
    expect(text.length).toBeLessThan(25000);
    expect(JSON.stringify(t.store.get('offers')).length).toBeGreaterThan(1500000);
    for (const absent of ['Asha', 'asha.rao@example.com', 'WF7Q2K', 'svc_1', 'sm_', 'GIFT500']) {
      expect(text).not.toContain(absent);
    }
  });

  it('tells the caller before it navigates when the state could not be saved', async () => {
    const { createStorage } = await import('../../src/storage/adapters.js');
    const quota = () => {
      const data = new Map();
      return {
        name: 'tiny',
        getItem: (key) => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => {
          // Room for the intent id, not for the snapshot.
          if (String(value).length > 120) {
            throw Object.assign(new Error('The quota has been exceeded'), {
              name: 'QuotaExceededError',
            });
          }
          data.set(key, String(value));
        },
        removeItem: (key) => data.delete(key),
        keys: () => [...data.keys()],
      };
    };
    const cases = {
      // A plain storage that throws when it is full.
      throwing: () => {
        const kept = new Map();
        return {
          get: (key) => kept.get(key),
          set: (key, value) => {
            if (key.endsWith('returnState')) throw new Error('QuotaExceededError');
            kept.set(key, value);
          },
          remove: (key) => kept.delete(key),
        };
      },
      // The SDK facade never throws: it falls back to memory, which the navigation wipes.
      degraded: () => createStorage({ driver: quota(), namespace: 'wf' }),
      // A storage that drops the write without a word.
      silent: () => ({ get: () => undefined, set: () => {}, remove: () => {} }),
    };
    for (const [name, make] of Object.entries(cases)) {
      const log = capture();
      const storage = make();
      const { t, port, navigate } = setup({ deps: { storage, logger: log.logger } });
      const seen = [];
      const onRedirect = vi.fn((_url, info) => {
        seen.push(info);
        // The host warns the customer and keeps the page instead of leaving without a way back.
        return info.persisted;
      });
      const pending = port.pay(BOOKING, { method: 'netbanking', bankCode: 'HDFC' }, { onRedirect });
      for (let i = 0; i < 2000 && seen.length === 0; i += 1) await pause(1);
      expect(seen, name).toEqual([{ persisted: false }]);
      expect(navigate, name).not.toHaveBeenCalled();
      const event = t.emitted('payment:redirecting')[0].payload;
      expect(event.persisted, name).toBe(false);
      expect(event.error, name).toBeInstanceOf(StorageError);
      expect(event.error.message, name).toMatch(/could not be saved/);
      expect(event.error.details, name).toMatchObject({ intentId: 'pi_0001' });
      // A gateway that redirects by itself gives no second chance: the creation event says it too.
      const created = t.emitted('payment:intentCreated')[0].payload;
      expect(created.persisted, name).toBe(false);
      expect(created.error, name).toBeInstanceOf(StorageError);
      expect(
        log.entries.filter((e) => e.level === 'warn').map((e) => e.message),
        name
      ).toContainEqual(expect.stringMatching(/could not persist/));
      // The page stayed, so the port watched the payment to its end.
      expect((await pending).intent.status, name).toBe('succeeded');
    }

    // Left alone, the port still navigates: a payment is not refused because storage is full.
    const { t, port, navigate } = setup({ deps: { storage: cases.throwing() } });
    const result = await port.pay(BOOKING, { method: 'netbanking', bankCode: 'HDFC' });
    expect(result.intent.status).toBe('requires_action');
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(t.emitted('payment:redirecting')[0].payload.persisted).toBe(false);
    // The intent id is small enough to have made it: the payment can still be resumed.
    expect(await port.resumeAfterRedirect()).not.toBeNull();
  });

  it('onRedirect returning false suppresses the navigation and keeps polling', async () => {
    const { t, port, navigate } = setup({ port: { pollIntervalMs: 5 } });
    const onRedirect = vi.fn(() => false);
    const result = await port.pay(
      BOOKING,
      { method: 'netbanking', bankCode: 'ICIC' },
      { onRedirect }
    );
    expect(onRedirect).toHaveBeenCalledTimes(1);
    expect(onRedirect.mock.calls[0][0]).toMatch(/bank=ICIC/);
    expect(onRedirect.mock.calls[0][1]).toEqual({ persisted: true });
    expect(navigate).not.toHaveBeenCalled();
    expect(result.intent.status).toBe('succeeded');
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:redirecting',
      'payment:succeeded',
    ]);
  });

  it('navigates through window.location.assign, looked up at call time', async () => {
    const { t, port } = setup({ port: { navigate: undefined } });
    const intent = await port.createIntent(BOOKING, { method: 'netbanking' });
    const pending = await port.confirm(intent.id, { bankCode: 'SBIN' });
    // No browser: the redirect cannot happen.
    const err = await rejection(port.handleAction(pending));
    expect(err).toBeInstanceOf(UnsupportedError);
    expect(err.feature).toBe('payments.navigate');
    const assign = vi.fn();
    vi.stubGlobal('window', {
      location: { assign, href: 'https://www.ota.com/pay', search: '', hash: '' },
    });
    expect(await port.handleAction(pending)).toBe(pending);
    expect(assign).toHaveBeenCalledWith(pending.action.url);
    expect(types(t, 'payment:redirecting')).toHaveLength(2);
  });

  it('refuses a redirect to anything but an http(s) URL', async () => {
    const { t, port, navigate } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'netbanking' });
    const err = await rejection(
      port.handleAction({
        ...intent,
        status: 'requires_action',
        action: { type: 'redirect', url: 'javascript:alert(1)' },
      })
    );
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('gateway');
    expect(navigate).not.toHaveBeenCalled();
    expect(t.emitted('payment:redirecting')).toEqual([]);
  });

  it('resumes from the intent id of the return URL when storage is empty, and waits for the result', async () => {
    const { port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { upiFlow: 'intent' });
    port.destroy();

    const t2 = makeContext({ guest: true });
    const port2 = createPayments({ pollIntervalMs: 5 });
    cleanup.push(port2);
    port2.attach(depsOf(t2));
    const polls = spy('get', '/v1/payments/:id');
    const resumed = await port2.resumeAfterRedirect({
      url: `${RETURN_URL}#/done?intentId=${intent.id}`,
    });
    expect(resumed.intent).toMatchObject({ id: intent.id, status: 'succeeded' });
    expect(resumed.booking).toBeNull();
    expect(resumed.state).toBeUndefined();
    // First fetch: processing; the poller then sees it succeed.
    expect(polls).toHaveLength(2);
    expect(types(t2)).toEqual(['payment:processing', 'payment:succeeded']);
  });

  it('reads the return parameters of the current page and lets the gateway adapter process them', async () => {
    const pending = {
      id: 'pi_9',
      bookingId: BOOKING,
      status: 'requires_action',
      amount: { amount: '100.00', currency: 'INR' },
      method: { type: 'card', gateway: 'fake' },
      action: { type: 'redirect', url: 'https://gw.example/3ds', params: { session: 's1' } },
      createdAt: '2026-03-01T10:00:00Z',
    };
    vi.stubGlobal('window', {
      location: {
        href: `${RETURN_URL}?payment_intent=gw_77&redirect_status=succeeded&wf_intent=pi_9`,
        search: '?payment_intent=gw_77&redirect_status=succeeded&wf_intent=pi_9',
        hash: '',
      },
    });
    const adapter = fakeGateway({
      handleAction: vi.fn(async () => ({
        status: 'succeeded',
        payload: { gatewayIntent: 'gw_77' },
      })),
    });
    const { port } = setup({ gateway: adapter });
    const confirms = [];
    server.use(
      msw.get(`${BASE}/v1/payments/pi_9`, () => HttpResponse.json({ data: pending })),
      msw.post(`${BASE}/v1/payments/pi_9/confirm`, async ({ request }) => {
        confirms.push(await request.json());
        const done = { ...pending, status: 'succeeded' };
        delete done.action;
        return HttpResponse.json({ data: done });
      })
    );
    const resumed = await port.resumeAfterRedirect();
    expect(resumed.intent.status).toBe('succeeded');
    const [action, host] = adapter.handleAction.mock.calls[0];
    expect(action).toMatchObject({
      type: 'redirect',
      params: {
        session: 's1',
        returnParams: { payment_intent: 'gw_77', redirect_status: 'succeeded' },
      },
    });
    expect(host).toBeNull();
    expect(confirms).toEqual([{ gatewayPayload: { gatewayIntent: 'gw_77' } }]);
  });

  it('resolves null and forgets a persisted intent the backend no longer knows', async () => {
    const { t, port } = setup();
    t.storage.set('payment.intent.id', 'pi_gone');
    t.storage.set('payment.returnState', {
      v: 1,
      intentId: 'pi_other',
      slices: { payment: { status: 'x' } },
    });
    expect(await port.resumeAfterRedirect()).toBeNull();
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(t.storage.get('payment.returnState')).toBeUndefined();
    // A snapshot that belongs to another intent is never restored.
    expect(t.store.get('payment.status')).toBeNull();
  });

  it('rejects with the PaymentError of an intent that failed while the customer was away', async () => {
    const { t, port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'declined@upi' });
    await localFetch(`${BASE}/v1/payments/${intent.id}`); // the backend moves on: next poll fails
    const err = await rejection(port.resumeAfterRedirect());
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('declined');
    expect(port.status()).toBe('failed');
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(await port.resumeAfterRedirect()).toBeNull();
  });

  it('honours the storageKey prefix', async () => {
    const { t, port } = setup({ port: { storageKey: 'checkout.pay' } });
    await port.createIntent(BOOKING, { method: 'card' });
    expect(t.storage.get('checkout.pay.intent.id')).toBe('pi_0001');
    expect(t.storage.get('checkout.pay.returnState')).toMatchObject({ intentId: 'pi_0001' });
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    port.clear();
    expect(t.storage.get('checkout.pay.intent.id')).toBeUndefined();
    expect(t.storage.get('checkout.pay.returnState')).toBeUndefined();
  });
});

// ── failures ─────────────────────────────────────────────────────────────────────────────────────

describe('declines', () => {
  it('maps a declined card to PaymentError{reason:"declined"} and marks the intent failed', async () => {
    const { t, port } = setup();
    const err = await rejection(port.pay(BOOKING, { method: 'card', token: 'tok_declined' }));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.reason).toBe('declined');
    expect(err.code).toBe('PAYMENT_DECLINED');
    expect(err.status).toBe(402);
    expect(err.retryable).toBe(true);
    expect(err.message).toBe('Your card was declined');
    expect(err.problem).toMatchObject({
      type: 'https://api.ota.com/problems/payment-declined',
      code: 'PAYMENT_DECLINED',
      status: 402,
    });
    expect(typeof err.requestId).toBe('string');

    expect(port.status()).toBe('failed');
    expect(port.intent()).toMatchObject({
      id: 'pi_0001',
      status: 'failed',
      failure: { code: 'PAYMENT_DECLINED', message: 'Your card was declined', retryable: true },
    });
    expect(t.store.get('payment.error')).toBe(err);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:failed']);
    expect(t.emitted('payment:failed')[0].payload).toMatchObject({
      error: err,
      intent: { id: 'pi_0001', status: 'failed' },
    });
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(t.storage.get('payment.returnState')).toBeUndefined();
  });

  it('maps the other documented reasons from problem documents and failure codes', async () => {
    const { port } = setup();
    const funds = await rejection(
      port.pay(BOOKING, { method: 'card', token: 'tok_insufficient_funds' })
    );
    expect(funds.reason).toBe('insufficient_funds');
    expect(funds.code).toBe('PAYMENT_INSUFFICIENT_FUNDS');

    const cases = [
      ['PAYMENT_AUTHENTICATION_FAILED', 'authentication_failed'],
      ['PAYMENT_EXPIRED', 'expired'],
      ['PAYMENT_FRAUD', 'fraud'],
      ['PAYMENT_GATEWAY_ERROR', 'gateway'],
      ['PAYMENT_CANCELLED', 'cancelled'],
      ['card_declined', 'declined'],
      ['3ds-failed', 'gateway'],
      ['insufficient_funds', 'insufficient_funds'],
      [undefined, 'gateway'],
    ];
    for (const [code, reason] of cases) {
      server.use(
        msw.get(`${BASE}/v1/payments/pi_f`, () =>
          HttpResponse.json({
            data: {
              id: 'pi_f',
              bookingId: BOOKING,
              status: 'failed',
              amount: { amount: '1.00', currency: 'INR' },
              failure: { code, message: `failed with ${code}`, retryable: reason !== 'fraud' },
              createdAt: '2026-03-01T10:00:00Z',
            },
          })
        )
      );
      const err = await rejection(port.waitForResult('pi_f'));
      expect(err, String(code)).toBeInstanceOf(PaymentError);
      expect(err.reason, String(code)).toBe(reason);
      expect(err.retryable).toBe(reason !== 'fraud');
      expect(err.message).toBe(`failed with ${code}`);
    }
  });

  it('maps a 402 problem on confirm of another reason and a backend validation error', async () => {
    const { t, port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    const invalid = await rejection(port.confirm(intent.id, { upiFlow: 'collect' }));
    expect(invalid.name).toBe('UnprocessableError');
    expect(invalid.fieldErrors).toEqual({ vpa: ['vpa is required'] });
    // Not a payment failure: the intent stays open, the error is readable.
    expect(port.status()).toBe('requires_confirmation');
    expect(t.store.get('payment.error')).toBe(invalid);
    expect(types(t)).toEqual(['payment:intentCreated']);

    server.use(
      msw.post(`${BASE}/v1/payments/:id/confirm`, () =>
        problem(402, 'PAYMENT_FRAUD', { reason: 'fraud' })
      )
    );
    const fraud = await rejection(port.confirm(intent.id, { vpa: 'asha@okbank' }));
    expect(fraud).toBeInstanceOf(PaymentError);
    expect(fraud.reason).toBe('fraud');
    expect(fraud.retryable).toBe(false);
    expect(port.status()).toBe('failed');
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:failed']);
  });

  it('validates confirm arguments before the network', async () => {
    const { port } = setup();
    const confirms = spy('post', '/v1/payments/:id/confirm');
    expect(await rejection(port.confirm())).toBeInstanceOf(ValidationError);
    expect(await rejection(port.confirm(7))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.confirm('pi_1', 'tok'))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.confirm('pi_1', { upiFlow: 'push' }))).toBeInstanceOf(
      ValidationError
    );
    expect(await rejection(port.handleAction())).toBeInstanceOf(ValidationError);
    expect(await rejection(port.cancel())).toBeInstanceOf(ValidationError);
    expect(await rejection(port.waitForResult())).toBeInstanceOf(ValidationError);
    expect(confirms).toHaveLength(0);
  });
});

// ── cancel ───────────────────────────────────────────────────────────────────────────────────────

describe('cancel', () => {
  it('cancels the current intent, emits payment:cancelled and clears the persisted state', async () => {
    const { t, port } = setup();
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    await port.confirm(intent.id, { token: 'tok_ok' });
    expect(port.status()).toBe('requires_action');
    expect(t.store.get('payment.action.type')).toBe('iframe');

    const cancelled = await port.cancel();
    expect(cancelled).toMatchObject({ id: intent.id, status: 'cancelled' });
    expect(cancels).toHaveLength(1);
    expect(cancels[0].url).toBe(`${BASE}/v1/payments/${intent.id}/cancel`);
    expect(cancels[0].headers['idempotency-key']).toMatch(/^payment-cancel-/);
    expect(port.intent()).toBe(cancelled);
    expect(port.status()).toBe('cancelled');
    expect(t.store.get('payment.action')).toBeNull();
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:cancelled',
    ]);
    expect(t.storage.get('payment.intent.id')).toBeUndefined();

    const again = await rejection(port.cancel(intent.id));
    expect(again).toBeInstanceOf(ConflictError);
    expect(types(t, 'payment:cancelled')).toHaveLength(1);
  });

  it('rejects a pending waitForResult with PaymentError{reason:"cancelled"}', async () => {
    fakeClock();
    const { t, port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'timeout@upi' });
    const waiting = port.waitForResult(intent.id);
    const settled = rejection(waiting);
    await idle(t);
    await port.cancel(intent.id);
    const err = await settled;
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('cancelled');
    port.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('synthesises the cancelled intent when the backend answers 204', async () => {
    const { port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    server.use(
      msw.post(`${BASE}/v1/payments/:id/cancel`, () => new HttpResponse(null, { status: 204 }))
    );
    const cancelled = await port.cancel();
    expect(cancelled).toEqual({ ...intent, status: 'cancelled' });
    expect(port.status()).toBe('cancelled');
  });
});

// ── retry ────────────────────────────────────────────────────────────────────────────────────────

describe('retry', () => {
  it('creates a new intent after a failure and reuses the credits already applied', async () => {
    const { t, port } = setup();
    const creates = spy('post', '/v1/bookings/:id/payments');
    const lists = spy('get', '/v1/bookings/:id/payment-methods');
    const credits = spy('post', '/v1/bookings/:id/credits');
    await port.quote(BOOKING, { method: 'card' });
    await port.credits.apply(BOOKING, { wallet: 'max' });
    const declined = await rejection(port.pay(BOOKING, { method: 'card', token: 'tok_declined' }));
    expect(declined.reason).toBe('declined');
    expect(port.intent().id).toBe('pi_0001');

    const result = await port.retry(BOOKING, { method: 'card', token: 'tok_frictionless' });

    expect(result.intent).toMatchObject({
      id: 'pi_0002',
      status: 'succeeded',
      amount: { amount: '11220.00', currency: 'INR' },
      splits: [
        { type: 'ota_wallet', amount: { amount: '1500.00', currency: 'INR' }, status: 'captured' },
      ],
    });
    // Booking still payable: checked with a fresh method list; credits were not applied again.
    expect(lists).toHaveLength(1);
    expect(credits).toHaveLength(1);
    expect(port.credits.applied()).toHaveLength(1);
    expect(creates).toHaveLength(2);
    expect(creates[1].headers['idempotency-key']).not.toBe(creates[0].headers['idempotency-key']);
    expect(port.status()).toBe('succeeded');
    expect(t.store.get('payment.error')).toBeNull();
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:failed',
      'payment:intentCreated',
      'payment:succeeded',
    ]);
  });

  it('rejects with BookingError when the booking is no longer payable', async () => {
    const { port } = setup();
    await port.pay(BOOKING, { method: 'ota_wallet' });
    const creates = spy('post', '/v1/bookings/:id/payments');
    const err = await rejection(port.retry(BOOKING, { method: 'card', token: 'tok_ok' }));
    expect(err).toBeInstanceOf(BookingError);
    expect(creates).toHaveLength(0);
    expect(port.status()).toBe('succeeded');
  });

  it('cancels a previous intent that is still open, and refuses while one is processing', async () => {
    const { t, port } = setup();
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const first = await port.createIntent(BOOKING, { method: 'card' });
    await port.confirm(first.id, { token: 'tok_ok' });
    expect(port.status()).toBe('requires_action');
    const result = await port.retry(BOOKING, { method: 'ota_wallet' });
    expect(cancels.map((c) => c.url)).toEqual([`${BASE}/v1/payments/${first.id}/cancel`]);
    expect(result.intent.id).not.toBe(first.id);
    expect(result.intent.status).toBe('succeeded');
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:cancelled',
      'payment:intentCreated',
      'payment:succeeded',
    ]);

    const busy = setup();
    const upi = await busy.port.createIntent(BOOKING, { method: 'upi' });
    await busy.port.confirm(upi.id, { vpa: 'timeout@upi' });
    const err = await rejection(busy.port.retry(BOOKING, { method: 'card', token: 'tok_ok' }));
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.code).toBe('PAYMENT_IN_PROGRESS');
    expect(err.details).toMatchObject({ intentId: upi.id });
    expect(await rejection(busy.port.retry(BOOKING, {}))).toBeInstanceOf(ValidationError);
  });
});

// ── waitForResult ────────────────────────────────────────────────────────────────────────────────

describe('waitForResult', () => {
  it('rejects with TimeoutError after timeoutMs and leaves the status as it was', async () => {
    fakeClock();
    const { t, port } = setup();
    const polls = spy('get', '/v1/payments/:id');
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'timeout@upi' });
    const { error, elapsed } = await drive(t, port.waitForResult(intent.id, { timeoutMs: 5000 }));
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(5000);
    expect(error.details).toEqual({ intentId: intent.id });
    expect(elapsed).toBe(5000);
    // Polls at 0, 1, 2, 3 and 4 s; the deadline wins at 5 s.
    expect(polls).toHaveLength(5);
    expect(port.status()).toBe('processing');
    expect(t.store.get('payment.error')).toBe(error);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:processing']);
    // Still resumable.
    expect(t.storage.get('payment.intent.id')).toBe(intent.id);
    port.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the given interval, defaults to 180 s and validates its options', async () => {
    fakeClock();
    const { t, port } = setup();
    const polls = spy('get', '/v1/payments/:id');
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'timeout@upi' });
    for (const bad of [
      { timeoutMs: 0 },
      { timeoutMs: -1 },
      { timeoutMs: '5' },
      { intervalMs: 0 },
    ]) {
      expect(await rejection(port.waitForResult(intent.id, bad))).toBeInstanceOf(ValidationError);
    }
    expect(polls).toHaveLength(0);
    const { error, elapsed } = await drive(
      t,
      port.waitForResult(undefined, { intervalMs: 60000 }),
      {
        stepMs: 30000,
      }
    );
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(180000);
    expect(elapsed).toBe(180000);
    // 0, 60 and 120 s.
    expect(polls).toHaveLength(3);
  });

  it('shares one poller between concurrent waits and survives a transient poll failure', async () => {
    fakeClock();
    const { t, port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'asha@okbank' });
    let failures = 1;
    const polls = [];
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => {
        polls.push(failures);
        if (failures > 0) {
          failures -= 1;
          return problem(503, 'SERVICE_UNAVAILABLE');
        }
        return undefined;
      })
    );
    const a = port.waitForResult(intent.id);
    const b = port.waitForResult(intent.id);
    const [first, second] = await Promise.all([drive(t, a), b.then((value) => ({ value }))]);
    expect(first.value.status).toBe('succeeded');
    expect(second.value).toBe(first.value);
    // 503, processing, succeeded: one request stream for both waiters.
    expect(polls).toHaveLength(3);
    expect(first.elapsed).toBe(2000);
  });

  it('gives every waiter of a shared poller its own deadline', async () => {
    fakeClock();
    const { t, port } = setup();
    const polls = spy('get', '/v1/payments/:id');
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'timeout@upi' });
    const patient = rejection(port.waitForResult(intent.id, { timeoutMs: 4500 }));
    const hasty = port.waitForResult(intent.id, { timeoutMs: 1500 });
    const { error, elapsed } = await drive(t, hasty, { stepMs: 500 });
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(1500);
    expect(elapsed).toBe(1500);
    // The other waiter is still being served by the same poller (polls at 0 and 1 s so far).
    expect(polls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(3000);
    await idle(t);
    const late = await patient;
    expect(late).toBeInstanceOf(TimeoutError);
    expect(late.timeoutMs).toBe(4500);
    // 0, 1, 2, 3 and 4 s; the poller left with its last waiter.
    expect(polls).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    await idle(t);
    expect(polls).toHaveLength(5);
  });

  it('aborts one waiter through its own signal without touching the others', async () => {
    fakeClock();
    const { t, port } = setup();
    const polls = spy('get', '/v1/payments/:id');
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'asha@okbank' });
    const controller = new AbortController();
    const mine = rejection(port.waitForResult(intent.id, {}, { signal: controller.signal }));
    const theirs = port.waitForResult(intent.id);
    await idle(t);
    controller.abort();
    const err = await mine;
    expect(err).toBeInstanceOf(AbortError);
    expect(t.store.get('payment.error')).toBeNull();
    const { value } = await drive(t, theirs);
    expect(value.status).toBe('succeeded');
    expect(polls).toHaveLength(2);

    // A signal that is already aborted never starts a poller of its own.
    const again = await port.createIntent('bkg_2002', { method: 'upi' });
    await port.confirm(again.id, { vpa: 'timeout@upi' });
    const before = polls.length;
    expect(
      await rejection(port.waitForResult(again.id, {}, { signal: controller.signal }))
    ).toBeInstanceOf(AbortError);
    await idle(t);
    expect(vi.getTimerCount()).toBe(0);
    expect(polls.length - before).toBeLessThanOrEqual(1);
  });

  it('rejects on a non-retryable poll error and resolves at once for a settled intent', async () => {
    const { t, port } = setup();
    const missing = await rejection(port.waitForResult('pi_nope'));
    expect(missing.name).toBe('NotFoundError');
    expect(t.store.get('payment.error')).toBe(missing);
    const result = await port.pay(BOOKING, { method: 'ota_wallet' });
    expect(await port.waitForResult()).toEqual(result.intent);
    expect(await port.handleAction()).toEqual(result.intent);
    expect(types(t, 'payment:succeeded')).toHaveLength(1);
  });
});

// ── clear and destroy ────────────────────────────────────────────────────────────────────────────

describe('clear and destroy', () => {
  it('clear() resets the slice, removes the persisted keys and stops the timers', async () => {
    fakeClock();
    const { t, port } = setup({ gateway: null });
    await port.methods(BOOKING);
    await port.quote(BOOKING, { method: 'upi' });
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { upiFlow: 'intent', vpa: 'timeout@upi' });
    expect(t.storage.get('payment.intent.id')).toBe(intent.id);
    expect(t.storage.get('payment.returnState')).toBeTruthy();
    const handling = port.handleAction(undefined, { onRedirect: () => false });
    const settled = rejection(handling);
    await idle(t);
    // The poll timer, its deadline and the countdown.
    expect(vi.getTimerCount()).toBe(3);

    port.clear();
    expect(vi.getTimerCount()).toBe(0);

    const err = await settled;
    expect(err).toBeInstanceOf(AbortError);
    expect(err.reason).toBe('cleared');
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(t.storage.get('payment.returnState')).toBeUndefined();
    expect(t.store.get('payment')).toEqual(INITIAL);
    expect(port.intent()).toBeNull();
    expect(port.status()).toBeNull();
    expect(port.quoteState()).toBeNull();
    expect(port.credits.applied()).toEqual([]);
    await idle(t);
    await vi.advanceTimersByTimeAsync(600000);
    await idle(t);
    // Nothing kept polling or counting down, and nothing wrote into the slice afterwards.
    expect(t.store.get('payment')).toEqual(INITIAL);
    expect(port.isAttached()).toBe(true);
    // The methods cache went with the state.
    const lists = spy('get', '/v1/bookings/:id/payment-methods');
    await port.methods(BOOKING);
    expect(lists).toHaveLength(1);
    port.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroy() leaves no timers, rejects pending waits and detaches the port', async () => {
    fakeClock();
    const { t, port, adapter } = setup({ gateway: fakeGateway({ handleAction: undefined }) });
    const host = domHost();
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    const element = await port.mount(intent, host);
    await port.confirm(intent.id, { upiFlow: 'intent', vpa: 'timeout@upi' });
    const handling = port.handleAction(undefined, { container: host });
    const settled = rejection(handling);
    const other = await port.createIntent('bkg_2002', { method: 'upi' });
    await port.confirm(other.id, { vpa: 'timeout@upi' });
    const waiting = rejection(port.waitForResult(other.id));
    await idle(t);
    await vi.advanceTimersByTimeAsync(2500);
    await idle(t);
    expect(host.querySelector('.wf-payment-action--upi')).not.toBeNull();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const listeners = t.events.listenerCount();

    port.destroy();

    for (const pending of [settled, waiting]) {
      const err = await pending;
      expect(err).toBeInstanceOf(AbortError);
      expect(err.reason).toBe('destroyed');
    }
    expect(host.querySelector('.wf-payment-action--upi')).toBeNull();
    expect(adapter.unmount).toHaveBeenCalledWith(element);
    expect(t.events.listenerCount()).toBe(listeners - 3);
    expect(port.isAttached()).toBe(false);
    expect(await rejection(port.methods(BOOKING))).toBeInstanceOf(ConfigError);
    expect(port.intent()).toBeNull();
    // The redirect state survives the page: only clear() or a final status removes it.
    expect(t.storage.get('payment.intent.id')).toBe(other.id);
    await idle(t);
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(t.http.inflight()).toBe(0);
    port.destroy(); // idempotent

    // The port can be attached again.
    const t2 = makeContext({ guest: true });
    port.attach(depsOf(t2));
    expect(port.isAttached()).toBe(true);
    expect(port.gateways.list()).toEqual(['fake']);
  });
});

// ── saved instruments, receipt, refunds ──────────────────────────────────────────────────────────

describe('savedMethods, receipt and refunds', () => {
  it('lists, sets the default and removes saved instruments for a signed-in customer', async () => {
    const { t, port } = setup({ context: { guest: false, authenticated: true } });
    const lists = spy('get', '/v1/me/payment-methods');
    const list = await port.savedMethods.list();
    expect(list.map((m) => m.id)).toEqual(['sm_visa_4242', 'sm_mc_4444', 'sm_upi_asha']);
    expect(lists[0].headers.authorization).toBe('Bearer acc_test');
    expect(t.store.get('payment.savedMethods')).toBe(list);
    expect(await port.savedMethods.list()).toBe(list);
    expect(lists).toHaveLength(1);

    expect(await port.savedMethods.setDefault('sm_mc_4444')).toBeUndefined();
    expect(
      t.store
        .get('payment.savedMethods')
        .filter((m) => m.isDefault)
        .map((m) => m.id)
    ).toEqual(['sm_mc_4444']);

    expect(await port.savedMethods.remove('sm_upi_asha')).toBeUndefined();
    expect(t.store.get('payment.savedMethods').map((m) => m.id)).toEqual([
      'sm_visa_4242',
      'sm_mc_4444',
    ]);
    const fresh = await port.savedMethods.list({ fresh: true });
    expect(fresh).toEqual(t.store.get('payment.savedMethods'));
    expect(lists).toHaveLength(2);

    expect((await rejection(port.savedMethods.remove('sm_nope'))).name).toBe('NotFoundError');
    expect(await rejection(port.savedMethods.remove(''))).toBeInstanceOf(ValidationError);
    expect(await rejection(port.savedMethods.setDefault())).toBeInstanceOf(ValidationError);
  });

  it('never serves the saved instruments of one identity to the next', async () => {
    const { t, port } = setup({ context: { guest: false, authenticated: true } });
    const lists = spy('get', '/v1/me/payment-methods');
    const mine = await port.savedMethods.list();
    const methods = await port.methods(BOOKING);
    expect(mine).toHaveLength(3);
    expect(methods.find((m) => m.type === 'card').saved.map((s) => s.id)).toEqual([
      'sm_visa_4242',
      'sm_mc_4444',
    ]);
    const fetched = spy('get', '/v1/bookings/:id/payment-methods');

    t.events.emit('auth:logout', { reason: 'logout' });
    expect(t.store.get('payment.savedMethods')).toBeNull();
    // The method list stays on screen, without anybody's instruments.
    expect(t.store.get('payment.methods').map((m) => m.type)).toEqual(methods.map((m) => m.type));
    expect(JSON.stringify(t.store.get('payment.methods'))).not.toContain('sm_visa_4242');
    expect(JSON.stringify(t.store.snapshot())).not.toContain('tok_saved_visa');

    // Whoever signs in next gets a list of their own from the backend, never the cached one.
    server.use(
      msw.get(`${BASE}/v1/me/payment-methods`, () =>
        HttpResponse.json({
          data: [{ id: 'sm_other', type: 'upi', label: 'ravi@okbank', isDefault: true }],
        })
      )
    );
    t.events.emit('auth:login', { user: { id: 'u_other' }, method: 'password' });
    expect((await port.savedMethods.list()).map((m) => m.id)).toEqual(['sm_other']);
    expect(lists).toHaveLength(1);
    await port.methods(BOOKING);
    expect(fetched).toHaveLength(1);
    // An identity change with nothing cached writes nothing.
    port.clear();
    const untouched = t.store.get('payment');
    t.events.emit('auth:login', { user: { id: 'u_third' } });
    expect(t.store.get('payment')).toBe(untouched);
  });

  it('refetches the saved instruments after a payment that saved one', async () => {
    const { t, port } = setup({ context: { guest: false, authenticated: true } });
    const lists = spy('get', '/v1/me/payment-methods');
    expect(await port.savedMethods.list()).toHaveLength(3);
    const result = await port.pay(BOOKING, {
      method: 'card',
      token: 'tok_frictionless',
      saveMethod: true,
    });
    expect(result.intent.status).toBe('succeeded');
    expect(t.store.get('payment.savedMethods')).toBeNull();
    const after = await port.savedMethods.list();
    expect(after.map((m) => m.id)).toEqual([
      'sm_visa_4242',
      'sm_mc_4444',
      'sm_upi_asha',
      'sm_new_pi_0001',
    ]);
    expect(lists).toHaveLength(2);
    // A payment that saved nothing leaves the cache alone.
    await port.pay('bkg_2002', { method: 'card', token: 'tok_frictionless' });
    expect(t.store.get('payment.savedMethods')).toBe(after);
  });

  it('flips the default locally when the backend answers without a list', async () => {
    const { t, port } = setup({ context: { guest: false, authenticated: true } });
    await port.savedMethods.list();
    server.use(
      msw.post(`${BASE}/v1/me/payment-methods/:id/default`, () =>
        HttpResponse.json({ data: { ok: true } })
      )
    );
    await port.savedMethods.setDefault('sm_upi_asha');
    expect(t.store.get('payment.savedMethods').map((m) => [m.id, m.isDefault])).toEqual([
      ['sm_visa_4242', false],
      ['sm_mc_4444', false],
      ['sm_upi_asha', true],
    ]);
  });

  it('fetches the receipt and the refunds of a booking', async () => {
    const { t, port } = setup();
    expect(await port.receipt(BOOKING)).toEqual({
      type: 'receipt',
      label: 'Payment receipt',
      available: false,
    });
    await port.pay(BOOKING, { method: 'ota_wallet' });
    expect(await port.receipt()).toEqual({
      type: 'receipt',
      label: 'Payment receipt',
      url: `${BASE}/v1/bookings/${BOOKING}/documents/receipt`,
      available: true,
    });
    expect(await port.refunds(BOOKING)).toEqual([]);
    const refunds = await port.refunds('bkg_refunded');
    expect(refunds.map((r) => r.id)).toEqual(['rf_0001', 'rf_0002']);
    // No trips slice: nothing is written anywhere else.
    expect(t.store.hasSlice('trips')).toBe(false);
    expect((await rejection(port.refunds('bkg_missing'))).name).toBe('NotFoundError');
  });

  it('mirrors refunds into trips.refunds when the trips slice exists', async () => {
    const asMap = setup();
    asMap.t.store.registerSlice('trips', { initial: { byId: {}, refunds: { bkg_old: [] } } });
    const refunds = await asMap.port.refunds('bkg_refunded');
    expect(asMap.t.store.get('trips.refunds')).toEqual({ bkg_old: [], bkg_refunded: refunds });

    const asList = setup();
    asList.t.store.registerSlice('trips', {
      initial: {
        refunds: [
          { id: 'rf_x', bookingId: 'bkg_else' },
          { id: 'rf_stale', bookingId: 'bkg_refunded' },
        ],
      },
    });
    await asList.port.refunds('bkg_refunded');
    expect(asList.t.store.get('trips.refunds').map((r) => r.id)).toEqual([
      'rf_x',
      'rf_0001',
      'rf_0002',
    ]);

    const untouched = setup();
    untouched.t.store.registerSlice('trips', { initial: { refunds: null } });
    await untouched.port.refunds('bkg_refunded');
    expect(untouched.t.store.get('trips.refunds')).toBeNull();
  });

  it('rejects a malformed backend answer instead of storing it', async () => {
    const { t, port } = setup();
    server.use(
      msw.get(`${BASE}/v1/bookings/:id/payment-methods`, () => HttpResponse.json({ data: 'nope' })),
      msw.post(`${BASE}/v1/bookings/:id/payments`, () => HttpResponse.json({ data: { ok: true } })),
      msw.post(`${BASE}/v1/bookings/:id/payment-quote`, () => HttpResponse.json({ data: [] }))
    );
    server.use(msw.get(`${BASE}/v1/bookings/:id/receipt`, () => HttpResponse.json({ data: [] })));
    for (const call of [
      () => port.methods(BOOKING),
      () => port.createIntent(BOOKING, { method: 'card' }),
      () => port.quote(BOOKING, { method: 'card' }),
      () => port.receipt(BOOKING),
    ]) {
      const err = await rejection(call());
      expect(err).toBeInstanceOf(ApiError);
      expect(err.code).toBe('INVALID_RESPONSE');
    }
    expect(t.store.get('payment')).toMatchObject({ methods: null, intent: null, quote: null });
  });

  it('accepts bare (un-enveloped) bodies and item lists', async () => {
    const { port } = setup();
    server.use(
      msw.get(`${BASE}/v1/bookings/:id/payment-methods`, () =>
        HttpResponse.json({ items: [{ id: 'pm_1', type: 'card', available: true }] })
      ),
      msw.post(`${BASE}/v1/bookings/:id/payment-quote`, () =>
        HttpResponse.json({
          payable: { amount: '1.00', currency: 'INR' },
          fees: { amount: '0.00', currency: 'INR' },
          credits: [],
          expiresAt: '2026-03-01T10:15:00Z',
        })
      )
    );
    expect(await port.methods(BOOKING)).toEqual([{ id: 'pm_1', type: 'card', available: true }]);
    expect((await port.quote(BOOKING, { method: 'card' })).payable.amount).toBe('1.00');
  });
});

// ── card helpers and secrets ─────────────────────────────────────────────────────────────────────

describe('validateCard, cardBrand and secrets', () => {
  it('validates a card for non-hosted entry without keeping it', () => {
    const { t, port } = setup({ context: { now: Date.parse('2026-03-01T10:00:00Z') } });
    const good = port.validateCard({
      number: '4242 4242 4242 4242',
      expMonth: '12',
      expYear: '2029',
      cvc: '123',
      name: 'Asha Rao',
    });
    expect(good).toEqual({ valid: true, issues: [] });
    const bad = port.validateCard({
      number: '4242 4242 4242 4241',
      expMonth: '01',
      expYear: '2026',
      cvc: '12',
    });
    expect(bad.valid).toBe(false);
    expect(bad.issues.map((i) => [i.path, i.code])).toEqual([
      ['number', 'card'],
      ['expMonth', 'cardExpiry'],
      ['cvc', 'cvv'],
    ]);
    expect(port.cardBrand('5555 5555 5555 4444')).toBe('mastercard');
    expect(port.cardBrand('3782')).toBe('amex');
    expect(port.cardBrand('')).toBe('unknown');
    expect(JSON.stringify(t.store.snapshot())).not.toContain('4242');
    expect(t.storage.keys().filter((k) => k.startsWith('payment'))).toEqual([]);
  });

  it('never stores, persists or logs tokens, client secrets, device data or UPI addresses', async () => {
    const { entries: logged, logger } = capture();
    const kept = new Map();
    const storage = {
      get: (key) => kept.get(key),
      remove: (key) => kept.delete(key),
      set: (key, value) => {
        if (key === 'payment.returnState') throw new Error('QuotaExceededError');
        kept.set(key, value);
      },
    };
    const { t, port } = setup({
      gateway: fakeGateway({ handleAction: undefined }),
      deps: { logger, storage },
    });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    // A storage failure is logged (with the key, not the data) and never breaks the payment.
    expect(logged.map((e) => [e.level, e.message])).toEqual([
      ['warn', "payments: could not persist 'payment.returnState'"],
    ]);
    const element = await port.mount(intent, domHost());
    const { token } = await port.tokenize(element);
    await port.confirm(intent.id, { token: 'tok_secret_123', deviceData: { fp: 'fp_secret_9' } });
    const upi = await port.createIntent('bkg_2002', { method: 'upi' });
    await port.confirm(upi.id, { vpa: 'private.person@okbank' });
    await rejection(port.retry('bkg_2002', { method: 'upi', vpa: 'private.person@okbank' }));

    const state = JSON.stringify(t.store.snapshot());
    const stored = JSON.stringify([...kept]);
    const logs = JSON.stringify(logged);
    for (const secret of ['tok_secret_123', token, 'fp_secret_9', 'private.person@okbank']) {
      expect(state).not.toContain(secret);
      expect(stored).not.toContain(secret);
      expect(logs).not.toContain(secret);
    }
    // The client secret lives in memory only (the gateway element needs it): never stored or logged.
    expect(state).toContain('cs_pi_0002');
    expect(stored).not.toContain('cs_pi_');
    expect(logs).not.toContain('cs_pi_');
    expect(kept.get('payment.intent.id')).toBe('pi_0002');
  });
});

// ── gateway elements in the flows ─────────────────────────────────────────────────────────────────

describe('gateway elements in confirm', () => {
  it('confirms an element with the adapter that mounted it and tells the backend the outcome', async () => {
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(async () => ({ status: 'succeeded' })),
    });
    const { port } = setup({
      gateway: adapter,
      context: { config: { locale: 'en-IN', currency: 'INR' } },
    });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const element = await port.mount(intent, domHost());
    // Adapters get the customer's locale and currency along with the intent.
    expect(adapter.mount.mock.calls[0][1]).toMatchObject({ locale: 'en-IN', currency: 'INR' });
    expect(adapter.load.mock.calls[0][0]).toMatchObject({ intent, payments: port });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const done = await port.confirm(intent.id, { element });
    expect(done.status).toBe('succeeded');
    expect(adapter.confirm).toHaveBeenCalledWith(intent, element);
    // No proof from the gateway: the backend is told the gateway's status.
    expect(confirms.map((c) => c.body)).toEqual([{ gatewayPayload: { status: 'succeeded' } }]);
  });

  it('fetches an intent that is not the current one before handing it to the gateway', async () => {
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(async () => ({ status: 'succeeded', payload: { ok: 1 } })),
    });
    const { port } = setup({ gateway: adapter });
    const first = await port.createIntent(BOOKING, { method: 'card' });
    await port.createIntent('bkg_2002', { method: 'upi' });
    const polls = spy('get', '/v1/payments/:id');
    const element = { el: null, isComplete: () => true, on: () => () => {} };
    const done = await port.confirm(first.id, { element });
    expect(polls).toHaveLength(1);
    expect(adapter.confirm.mock.calls[0][0]).toMatchObject({
      id: first.id,
      clientSecret: 'cs_pi_0001',
    });
    expect(done).toMatchObject({ id: first.id, status: 'succeeded' });
    expect(port.intent()).toBe(done);
  });

  it('rejects a gateway that can neither confirm nor tokenize, and passes SDK errors through', async () => {
    const { port } = setup({ gateway: { name: 'fake', load: vi.fn(async () => {}) } });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const element = { el: null };
    const err = await rejection(port.confirm(intent.id, { element }));
    expect(err).toBeInstanceOf(UnsupportedError);
    expect(err.feature).toBe('payments.gateway.fake.confirm');

    const incomplete = new ValidationError('The card number is incomplete', {
      issues: [{ path: 'number', code: 'card', message: 'incomplete' }],
    });
    port.gateways.register(
      fakeGateway({
        tokenize: vi.fn(async () => {
          throw incomplete;
        }),
      })
    );
    expect(await rejection(port.tokenize(element))).toBe(incomplete);
    expect(await rejection(port.confirm(intent.id, { element }))).toBe(incomplete);
  });

  it('wraps a failing mount, rejects a gateway that returns no element and survives a failing unmount', async () => {
    const adapter = fakeGateway({
      mount: vi
        .fn()
        .mockRejectedValueOnce(new Error('container is detached'))
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ el: null, isComplete: () => false, on: () => () => {} }),
      unmount: vi.fn(() => {
        throw new Error('already gone');
      }),
    });
    const { port } = setup({ gateway: adapter });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const failed = await rejection(port.mount(intent, domHost()));
    expect(failed).toBeInstanceOf(PaymentError);
    expect(failed.reason).toBe('gateway');
    expect(failed.message).toBe('container is detached');
    const empty = await rejection(port.mount(intent, domHost()));
    expect(empty).toBeInstanceOf(PaymentError);
    expect(empty.message).toMatch(/did not return a payment element/);
    await port.mount(intent, domHost());
    expect(() => port.destroy()).not.toThrow();
    expect(adapter.unmount).toHaveBeenCalledTimes(1);
  });

  it('lets the gateway collect the instrument when pay only gets a container', async () => {
    const proof = { razorpay_payment_id: 'pay_1', razorpay_signature: 'sig_1' };
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(async () => ({ status: 'succeeded', payload: proof })),
    });
    const { port } = setup({ gateway: adapter });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const host = domHost();
    const result = await port.pay(BOOKING, { method: 'card' }, { container: host });
    expect(result.intent.status).toBe('succeeded');
    expect(adapter.load).toHaveBeenCalledTimes(1);
    expect(adapter.mount).toHaveBeenCalledTimes(1);
    expect(adapter.mount.mock.calls[0][0]).toBe(host);
    const element = await adapter.mount.mock.results[0].value;
    expect(adapter.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pi_0001', status: 'requires_confirmation' }),
      element
    );
    expect(confirms.map((c) => c.body)).toEqual([{ gatewayPayload: proof }]);
    // The checkout the pipeline opened is closed again, also when the gateway fails.
    expect(adapter.unmount.mock.calls).toEqual([[element]]);
    adapter.confirm.mockRejectedValueOnce(new Error('checkout dismissed'));
    const err = await rejection(port.pay('bkg_2002', { method: 'card' }, { container: host }));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('gateway');
    expect(adapter.mount).toHaveBeenCalledTimes(2);
    expect(adapter.unmount).toHaveBeenCalledTimes(2);
    port.destroy();
    expect(adapter.unmount).toHaveBeenCalledTimes(2);
  });

  it('mounts nothing when an instrument is given, or no gateway could collect one', async () => {
    const { port, adapter } = setup({ port: { pollIntervalMs: 5 } });
    const container = domHost();
    await port.pay(BOOKING, { method: 'upi', vpa: 'asha@okbank' }, { container });
    await port.pay('bkg_2002', { method: 'card', token: 'tok_frictionless' }, { container });
    await port.pay(
      'bkg_3003',
      { method: 'card', savedMethodId: 'sm_visa_4242', gatewayPayload: { cvcToken: 'x' } },
      { container }
    );
    await port.pay('bkg_4004', { method: 'ota_wallet' }, { container });
    expect(adapter.mount).not.toHaveBeenCalled();
    expect(adapter.unmount).not.toHaveBeenCalled();

    const bare = setup({ gateway: fakeGateway({ mount: undefined, handleAction: undefined }) });
    const paid = await bare.port.pay(BOOKING, { method: 'card' }, { container });
    expect(paid.intent.status).toBe('succeeded');
    expect(bare.adapter.tokenize).not.toHaveBeenCalled();
  });

  it('resolves a selector against the page document', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="pay"></div></body></html>');
    vi.stubGlobal('document', dom.window.document);
    const { port, adapter } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    await port.mount(intent, '#pay');
    expect(adapter.mount.mock.calls[0][0]).toBe(dom.window.document.getElementById('pay'));
    expect(await rejection(port.mount(intent, '#nope'))).toBeInstanceOf(ValidationError);
  });
});

// ── more customer actions ────────────────────────────────────────────────────────────────────────

describe('handleAction — other actions', () => {
  it('just waits for an intent that needs no action', async () => {
    const { port } = setup({ port: { pollIntervalMs: 5 } });
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    const processing = await port.confirm(intent.id, { vpa: 'asha@okbank' });
    expect(processing.status).toBe('processing');
    expect((await port.handleAction(processing)).status).toBe('succeeded');
  });

  it('never hands a UPI step to the gateway adapter: the SDK watches it', async () => {
    const { t, port, adapter, navigate } = setup({ port: { pollIntervalMs: 5 } });
    const result = await port.pay(BOOKING, { method: 'upi', upiFlow: 'intent' });
    expect(result.intent.status).toBe('succeeded');
    expect(adapter.handleAction).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith(expect.stringMatching(/^upi:\/\/pay\?/));
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:processing',
      'payment:succeeded',
    ]);
  });

  it('polls an action that has no expiry, without a countdown', async () => {
    const { t, port } = setup({ port: { pollIntervalMs: 5 }, gateway: null });
    const intent = await port.createIntent(BOOKING, { method: 'wallet' });
    await port.confirm(intent.id, { walletProvider: 'paytm' });
    const done = await port.handleAction({
      ...intent,
      status: 'requires_action',
      action: { type: 'poll' },
    });
    expect(done.status).toBe('succeeded');
    expect(t.emitted('payment:actionRequired')[0].payload.action).toEqual({ type: 'poll' });
  });

  it('isolates an HTML challenge in a data: frame by default: opaque origin, no srcdoc', async () => {
    const { port } = setup({ port: { pollIntervalMs: 5 }, gateway: null });
    const host = domHost();
    const seen = [];
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => {
        seen.push(host.innerHTML);
      })
    );
    const card = await port.createIntent(BOOKING, { method: 'card' });
    const challenged = await port.confirm(card.id, { token: 'tok_ok' });
    // Markup that would script the host page if it ran in a frame of the page's origin.
    const html =
      '<form id="acs" method="post" action="https://acs.example/creq"><input name="creq" value="é ✓ 100%"></form>' +
      '<script>parent.document.title = "pwned"; document.forms.acs.submit()</script>';
    const paid = await port.handleAction(
      { ...challenged, action: { type: 'iframe', html } },
      { container: host }
    );
    expect(paid.status).toBe('succeeded');
    const frame = new JSDOM(seen[0]).window.document.querySelector('iframe');
    // A data: document has an opaque origin: it cannot reach the page that embeds it.
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.hasAttribute('sandbox')).toBe(false);
    const src = frame.getAttribute('src');
    expect(src.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(src.slice('data:text/html;charset=utf-8,'.length))).toBe(html);
    expect(src).not.toMatch(/[<>"\s]/);
    expect(frame.getAttribute('title')).toBe('Payment authentication');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('allow')).toBe('payment *; publickey-credentials-get *');
    expect(frame.className).toBe('wf-payment-action__frame');
    expect(host.innerHTML).toBe('');

    // Markup no URL can carry as it is (a lone surrogate) is still shown, as a parser reads it.
    const again = await port.createIntent('bkg_2002', { method: 'card' });
    const broken = await port.confirm(again.id, { token: 'tok_ok' });
    seen.length = 0;
    await port.handleAction(
      { ...broken, action: { type: 'iframe', html: '<p>a\uD83Db\uDE00c \uD83D\uDE00</p>' } },
      { container: host }
    );
    const odd = new JSDOM(seen[0]).window.document.querySelector('iframe').getAttribute('src');
    // A whole pair (an emoji) is kept.
    expect(decodeURIComponent(odd.slice(odd.indexOf(',') + 1))).toBe(
      '<p>a\uFFFDb\uFFFDc \uD83D\uDE00</p>'
    );
  });

  it('actionHtmlMode: sandbox keeps srcdoc without allow-same-origin, srcdoc is the explicit opt-in', async () => {
    const html = '<form id="acs" method="post"></form>';
    const render = async (mode) => {
      const { port } = setup({
        port: { pollIntervalMs: 5, ...(mode ? { actionHtmlMode: mode } : {}) },
        gateway: null,
      });
      const host = domHost();
      const seen = [];
      server.use(
        msw.get(`${BASE}/v1/payments/:id`, () => {
          seen.push(host.innerHTML);
        })
      );
      const card = await port.createIntent(BOOKING, { method: 'card' });
      const challenged = await port.confirm(card.id, { token: 'tok_ok' });
      await port.handleAction(
        { ...challenged, action: { type: 'iframe', html } },
        { container: host }
      );
      expect(host.innerHTML).toBe('');
      return new JSDOM(seen[0]).window.document.querySelector('iframe');
    };

    const sandboxed = await render('sandbox');
    expect(sandboxed.getAttribute('srcdoc')).toBe(html);
    expect(sandboxed.hasAttribute('src')).toBe(false);
    const tokens = sandboxed.getAttribute('sandbox').split(' ');
    expect(tokens).toEqual(['allow-forms', 'allow-scripts', 'allow-popups']);
    expect(tokens).not.toContain('allow-same-origin');
    expect(tokens).not.toContain('allow-top-navigation');

    const trusted = await render('srcdoc');
    expect(trusted.getAttribute('srcdoc')).toBe(html);
    expect(trusted.hasAttribute('src')).toBe(false);
    expect(trusted.hasAttribute('sandbox')).toBe(false);

    for (const frame of [sandboxed, trusted]) {
      expect(frame.getAttribute('title')).toBe('Payment authentication');
      expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
      expect(frame.getAttribute('allow')).toBe('payment *; publickey-credentials-get *');
    }

    for (const bad of ['blob', 'SRCDOC', '', 1, true]) {
      expect(() => createPayments({ actionHtmlMode: bad }), String(bad)).toThrow(ConfigError);
    }
  });

  it('falls back to a sandboxed frame when the CSP of the page blocks data: frames', async () => {
    const html = '<form id="acs" method="post" action="https://acs.example/creq"></form>';
    /** What a browser reports when a policy stops a frame (or anything else) from loading. */
    const violation = (doc, detail) => {
      const event = new doc.defaultView.Event('securitypolicyviolation', { bubbles: true });
      doc.dispatchEvent(Object.assign(event, { disposition: 'enforce', ...detail }));
    };
    const render = async (portOptions, detail, extra = {}) => {
      const log = capture();
      const { port } = setup({
        port: { pollIntervalMs: 5, ...portOptions },
        gateway: null,
        deps: { logger: log.logger },
      });
      const host = domHost();
      const doc = host.ownerDocument;
      const seen = [];
      server.use(
        msw.get(`${BASE}/v1/payments/:id`, () => {
          // The frame is on the page: the browser reports what its policy made of it.
          if (seen.length === 0) violation(doc, detail);
          seen.push(host.innerHTML);
        })
      );
      const card = await port.createIntent(BOOKING, { method: 'card' });
      const challenged = await port.confirm(card.id, { token: 'tok_ok' });
      const paid = await port.handleAction(
        { ...challenged, action: { type: 'iframe', html, ...extra } },
        { container: host }
      );
      expect(paid.status).toBe('succeeded');
      expect(host.innerHTML).toBe('');
      // Nothing listens once the challenge is over: a later violation of the page changes nothing.
      violation(doc, detail);
      expect(host.innerHTML).toBe('');
      const frames = new JSDOM(seen[0]).window.document.querySelectorAll('iframe');
      expect(frames).toHaveLength(1);
      return { frame: frames[0], warnings: log.entries.filter((e) => e.level === 'warn') };
    };
    const blocked = { blockedURI: 'data', effectiveDirective: 'frame-src' };

    // `frame-src https:` (or a `default-src` without `data:`): the customer would face an empty
    // frame until the challenge expires. The markup is shown sandboxed instead, never same-origin.
    for (const detail of [
      blocked,
      { blockedURI: 'data', violatedDirective: 'default-src' },
      { blockedURI: 'data:text/html', effectiveDirective: 'child-src' },
    ]) {
      const { frame, warnings } = await render({}, detail);
      expect(frame.hasAttribute('src')).toBe(false);
      expect(frame.getAttribute('srcdoc')).toBe(html);
      expect(frame.getAttribute('sandbox')).toBe('allow-forms allow-scripts allow-popups');
      expect(frame.getAttribute('title')).toBe('Payment authentication');
      expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
      expect(frame.getAttribute('allow')).toBe('payment *; publickey-credentials-get *');
      expect(warnings.map((e) => e.message)).toEqual([
        'payments: the Content-Security-Policy of the page blocks data: frames',
      ]);
    }

    // Not this frame's business: a report-only policy, another directive, another resource.
    for (const detail of [
      { ...blocked, disposition: 'report' },
      { blockedURI: 'data', effectiveDirective: 'img-src' },
      { blockedURI: 'https://ads.example', effectiveDirective: 'frame-src' },
      {},
    ]) {
      const { frame, warnings } = await render({}, detail);
      expect(frame.getAttribute('src')).toMatch(/^data:text\/html;charset=utf-8,/);
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      expect(warnings).toEqual([]);
    }

    // A frame that is not a data: frame is never swapped: the issuer's URL, the explicit modes.
    const url = 'https://acs.example/challenge?id=1';
    expect((await render({}, blocked, { url })).frame.getAttribute('src')).toBe(url);
    const trusted = (await render({ actionHtmlMode: 'srcdoc' }, blocked)).frame;
    expect(trusted.getAttribute('srcdoc')).toBe(html);
    expect(trusted.hasAttribute('sandbox')).toBe(false);
  });

  it('prefers the URL of a challenge over its markup and never sandboxes the issuer page', async () => {
    const { port } = setup({ port: { pollIntervalMs: 5 }, gateway: null });
    const host = domHost();
    const seen = [];
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => {
        seen.push(host.innerHTML);
      })
    );
    const card = await port.createIntent(BOOKING, { method: 'card' });
    const challenged = await port.confirm(card.id, { token: 'tok_ok' });
    await port.handleAction(
      {
        ...challenged,
        action: { type: 'iframe', url: 'https://acs.example/challenge?id=1', html: '<p>x</p>' },
      },
      { container: host }
    );
    const frame = new JSDOM(seen[0]).window.document.querySelector('iframe');
    expect(frame.getAttribute('src')).toBe('https://acs.example/challenge?id=1');
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.hasAttribute('sandbox')).toBe(false);
    expect(frame.getAttribute('title')).toBe('Payment authentication');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('allow')).toBe('payment *; publickey-credentials-get *');
  });

  it('renders a QR image for a UPI intent and skips an unsafe deep link', async () => {
    const { port } = setup({ port: { pollIntervalMs: 5 }, gateway: null });
    const host = domHost();
    const seen = [];
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => {
        seen.push(host.innerHTML);
      })
    );
    const upi = await port.createIntent('bkg_2002', { method: 'upi' });
    const pending = await port.confirm(upi.id, { upiFlow: 'intent' });
    const qr = 'data:image/png;base64,iVBORw0KGgo=';
    const done = await port.handleAction(
      { ...pending, action: { ...pending.action, qr, deepLink: 'javascript:alert(1)' } },
      { container: host }
    );
    expect(done.status).toBe('succeeded');
    const box = new JSDOM(seen[0]).window.document.querySelector('.wf-payment-action--upi');
    expect(box.querySelector('img.wf-payment-action__qr').getAttribute('src')).toBe(qr);
    expect(box.hasAttribute('data-qr')).toBe(false);
    expect(box.querySelector('a')).toBeNull();
    expect(host.innerHTML).toBe('');
  });

  it('cannot display a challenge without a usable URL or markup, or without a document', async () => {
    const { t, port, navigate } = setup({ port: { pollIntervalMs: 5 }, gateway: null });
    const card = await port.createIntent(BOOKING, { method: 'card' });
    const challenged = await port.confirm(card.id, { token: 'tok_ok' });
    for (const action of [{ type: 'iframe' }, { type: 'iframe', url: 'javascript:alert(1)' }]) {
      const err = await rejection(
        port.handleAction({ ...challenged, action }, { container: domHost() })
      );
      expect(err).toBeInstanceOf(PaymentError);
      expect(err.reason).toBe('requires_action');
      expect(err.message).toMatch(/cannot be displayed/);
    }
    // A host that is not attached to any document: nothing is rendered, the SDK still watches.
    const upi = await port.createIntent('bkg_2002', { method: 'upi' });
    const pending = await port.confirm(upi.id, { upiFlow: 'intent' });
    const container = { appendChild: vi.fn() };
    expect((await port.handleAction(pending, { container })).status).toBe('succeeded');
    expect(container.appendChild).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(t.store.get('payment.status')).toBe('succeeded');
  });

  it('rejects a native SDK step no adapter provides, and surfaces a crashing adapter', async () => {
    const { t, port } = setup({ gateway: null });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const native = {
      ...intent,
      status: 'requires_action',
      action: { type: 'native_sdk', params: { wallet: 'gpay' } },
    };
    const err = await rejection(port.handleAction(native));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('requires_action');
    expect(t.store.get('payment.error')).toBe(err);

    const crashing = fakeGateway({
      handleAction: vi.fn(async () => {
        throw new Error('wallet SDK crashed');
      }),
    });
    port.gateways.register(crashing);
    const crashed = await rejection(port.handleAction(native));
    expect(crashed).toBeInstanceOf(PaymentError);
    expect(crashed.reason).toBe('gateway');
    expect(crashed.message).toBe('wallet SDK crashed');
    expect(crashing.handleAction).toHaveBeenCalledWith(
      { ...native.action, params: { wallet: 'gpay', clientSecret: 'cs_pi_0001' } },
      null
    );
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:actionRequired', 'payment:failed']);
  });

  it('keeps polling when the gateway returns no proof, and follows a second action after one', async () => {
    const quiet = setup({
      gateway: fakeGateway({ handleAction: vi.fn(async () => ({ status: 'processing' })) }),
      port: { pollIntervalMs: 5 },
    });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const paid = await quiet.port.pay(BOOKING, { method: 'card', token: 'tok_ok' });
    expect(paid.intent.status).toBe('succeeded');
    expect(confirms).toHaveLength(1);

    const twice = setup({ port: { pollIntervalMs: 5 } });
    let proofs = 0;
    server.use(
      msw.post(`${BASE}/v1/payments/:id/confirm`, async ({ request, params }) => {
        const body = await request.clone().json();
        if (!body.gatewayPayload) return undefined;
        proofs += 1;
        if (proofs > 1) return undefined;
        return HttpResponse.json({
          data: {
            id: params.id,
            bookingId: BOOKING,
            status: 'requires_action',
            amount: { amount: '12750.00', currency: 'INR' },
            method: { type: 'card', gateway: 'fake' },
            action: { type: 'iframe', url: 'https://acs.example/step-2' },
            createdAt: '2026-03-01T10:00:00Z',
          },
        });
      })
    );
    const result = await twice.port.pay(BOOKING, { method: 'card', token: 'tok_ok' });
    expect(result.intent.status).toBe('succeeded');
    expect(twice.adapter.handleAction).toHaveBeenCalledTimes(2);
    expect(twice.adapter.handleAction.mock.calls[1][0].url).toBe('https://acs.example/step-2');
    expect(types(twice.t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:actionRequired',
      'payment:succeeded',
    ]);
  });
});

// ── more failure paths ───────────────────────────────────────────────────────────────────────────

describe('failure bookkeeping', () => {
  it('records nothing for an aborted request and reports a decline of a non-current intent', async () => {
    const { t, port } = setup();
    const first = await port.createIntent(BOOKING, { method: 'card' });
    const second = await port.createIntent('bkg_2002', { method: 'upi' });
    const controller = new AbortController();
    controller.abort();
    const aborted = await rejection(
      port.confirm(second.id, { vpa: 'asha@okbank' }, { signal: controller.signal })
    );
    expect(aborted).toBeInstanceOf(AbortError);
    expect(t.store.get('payment.error')).toBeNull();

    const declined = await rejection(port.confirm(first.id, { token: 'tok_declined' }));
    expect(declined.reason).toBe('declined');
    // The current intent (the UPI one) is untouched; the failure is still recorded and announced.
    expect(port.intent()).toBe(second);
    expect(port.status()).toBe('requires_confirmation');
    expect(t.store.get('payment.error')).toBe(declined);
    expect(t.emitted('payment:failed').map((e) => e.payload)).toMatchObject([
      { intent: { id: first.id }, error: declined },
    ]);
  });

  it('replays the failed intent when pay is called again: retry is the way to a new one', async () => {
    const { t, port } = setup();
    await rejection(port.pay(BOOKING, { method: 'card', token: 'tok_declined' }));
    const creates = spy('post', '/v1/bookings/:id/payments');
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const again = await rejection(port.pay(BOOKING, { method: 'card', token: 'tok_ok' }));
    expect(again).toBeInstanceOf(PaymentError);
    expect(again.reason).toBe('declined');
    expect(creates).toHaveLength(1);
    expect(confirms).toHaveLength(0);
    expect(port.intent().id).toBe('pi_0001');
    expect(t.store.get('payment.error')).toBe(again);
  });

  it('leaves the error of any failed pipeline step in the slice', async () => {
    const { t, port } = setup();
    const err = await rejection(port.pay('bkg_3003', { method: 'paypal' }));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('method_unavailable');
    expect(t.store.get('payment.error')).toBe(err);
    expect(port.intent()).toBeNull();
    expect(types(t)).toEqual([]);
    expect(await rejection(port.pay(BOOKING, { method: 'cheque' }))).toBeInstanceOf(
      ValidationError
    );
  });

  it('retries even when the open intent cannot be cancelled', async () => {
    const { entries, logger } = capture();
    const { port } = setup({ deps: { logger } });
    const first = await port.createIntent(BOOKING, { method: 'card' });
    server.use(
      msw.post(`${BASE}/v1/payments/:id/cancel`, () => problem(503, 'SERVICE_UNAVAILABLE'))
    );
    const result = await port.retry(BOOKING, { method: 'ota_wallet' });
    expect(result.intent.status).toBe('succeeded');
    expect(result.intent.id).not.toBe(first.id);
    expect(entries).toEqual([
      {
        level: 'debug',
        message: 'payments.retry: the previous intent could not be cancelled',
        data: { intentId: first.id, error: expect.any(ApiError) },
      },
    ]);
  });

  it('uses the booking step of the attachment when neither ui nor options give one', async () => {
    const onPaid = vi.fn(async (intent) => ({ id: intent.bookingId, status: 'confirmed' }));
    const { port } = setup({ deps: { onPaid } });
    const result = await port.pay(BOOKING, { method: 'ota_wallet' });
    expect(result.booking).toEqual({ id: BOOKING, status: 'confirmed' });
    expect(onPaid).toHaveBeenCalledWith(result.intent);
  });
});

describe('resumeAfterRedirect — failures', () => {
  const stuck = {
    id: 'pi_5',
    bookingId: BOOKING,
    status: 'processing',
    amount: { amount: '100.00', currency: 'INR' },
    createdAt: '2026-03-01T10:00:00Z',
  };

  it('rejects when the intent cannot be fetched, and stays resumable', async () => {
    const { t, port } = setup();
    t.storage.set('payment.intent.id', 'pi_5');
    server.use(msw.get(`${BASE}/v1/payments/pi_5`, () => problem(500, 'INTERNAL_ERROR')));
    const err = await rejection(port.resumeAfterRedirect());
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(500);
    expect(t.store.get('payment.error')).toBe(err);
    expect(t.storage.get('payment.intent.id')).toBe('pi_5');
  });

  it('honours timeoutMs while the intent is still pending', async () => {
    const { t, port } = setup();
    t.storage.set('payment.intent.id', 'pi_5');
    server.use(msw.get(`${BASE}/v1/payments/pi_5`, () => HttpResponse.json({ data: stuck })));
    const err = await rejection(port.resumeAfterRedirect({ timeoutMs: 30 }));
    expect(err).toBeInstanceOf(TimeoutError);
    expect(err.timeoutMs).toBe(30);
    expect(port.status()).toBe('processing');
    expect(types(t)).toEqual(['payment:processing']);
  });

  it('falls back to polling when the adapter cannot process the return URL', async () => {
    const { entries, logger } = capture();
    const adapter = fakeGateway({
      handleAction: vi.fn(async () => {
        throw new Error('no such session');
      }),
    });
    const { port } = setup({ gateway: adapter, port: { pollIntervalMs: 5 }, deps: { logger } });
    const intent = await port.createIntent(BOOKING, { method: 'netbanking' });
    const pending = await port.confirm(intent.id, { bankCode: 'HDFC' });
    let first = true;
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => {
        if (!first) return undefined;
        first = false;
        return HttpResponse.json({ data: pending });
      })
    );
    const resumed = await port.resumeAfterRedirect({ url: `${RETURN_URL}?txn=T9` });
    expect(resumed.intent.status).toBe('succeeded');
    expect(adapter.handleAction).toHaveBeenCalledTimes(1);
    expect(adapter.handleAction.mock.calls[0][0].params.returnParams).toEqual({ txn: 'T9' });
    expect(entries.map((e) => [e.level, e.message])).toEqual([
      ['warn', 'payments: the gateway adapter could not process the return URL'],
    ]);
  });
});

// ── stand-alone attachments ──────────────────────────────────────────────────────────────────────

describe('stand-alone and bare attachments', () => {
  it('polls with the global timers and resumes from its in-memory storage', async () => {
    server.use(...createHandlers());
    const t = makeContext({ guest: true });
    const p = createPayments({
      http: t.http,
      store: t.store,
      events: t.events,
      pollIntervalMs: 5,
      navigate: vi.fn(),
    });
    cleanup.push(p);
    const paid = await p.pay(
      BOOKING,
      { method: 'upi', upiFlow: 'intent' },
      { onRedirect: () => false }
    );
    expect(paid.intent.status).toBe('succeeded');
    const intent = await p.createIntent('bkg_2002', { method: 'netbanking' });
    await p.confirm(intent.id, { bankCode: 'HDFC' });
    const resumed = await p.resumeAfterRedirect({ url: '' });
    expect(resumed.intent).toMatchObject({ id: intent.id, status: 'succeeded' });
    expect(resumed.state.payment.intent.id).toBe(intent.id);
    expect(await p.resumeAfterRedirect({ url: '' })).toBeNull();
    // Its own storage is memory, which no navigation survives: the port says so before it leaves.
    const created = t.emitted('payment:intentCreated').map((e) => e.payload);
    expect(created.map((c) => c.persisted)).toEqual([false, false]);
    expect(created[1].error).toBeInstanceOf(StorageError);
    const leaving = [];
    const away = await p.createIntent('bkg_3003', { method: 'netbanking' });
    const redirect = await p.confirm(away.id, { bankCode: 'HDFC' });
    await p.handleAction(redirect, { onRedirect: (_url, info) => leaving.push(info) && true });
    expect(leaving).toEqual([{ persisted: false }]);
    expect(t.emitted('payment:redirecting')[0].payload.persisted).toBe(false);
  });

  it('accepts a bare http client (envelopes intact) and ignores answers that arrive after destroy', async () => {
    const t = makeContext();
    const pending = [];
    const http = {
      get: vi.fn(async () => ({
        data: { data: [{ id: 'pm_1', type: 'card', available: true }], meta: { total: 1 } },
      })),
      post: vi.fn(() => new Promise((resolve) => pending.push(resolve))),
      delete: vi.fn(async () => ({ data: null })),
    };
    const p = createPayments();
    cleanup.push(p);
    p.attach({ http, store: t.store, events: t.events });
    expect(await p.methods(BOOKING)).toEqual([{ id: 'pm_1', type: 'card', available: true }]);
    expect(http.get).toHaveBeenCalledWith(
      `/v1/bookings/${BOOKING}/payment-methods`,
      expect.objectContaining({ tag: 'payments' })
    );
    const creating = p.createIntent(BOOKING, { method: 'card' });
    await pause(2);
    expect(http.post.mock.calls[0][0]).toBe(`/v1/bookings/${BOOKING}/payments`);
    expect(http.post.mock.calls[0][2].idempotencyKey).toMatch(/^payment-intent-/);
    // The client has no abort(): destroy() still completes.
    expect(() => p.destroy()).not.toThrow();
    pending[0]({
      data: { data: { id: 'pi_late', bookingId: BOOKING, status: 'requires_confirmation' } },
    });
    expect((await creating).id).toBe('pi_late');
    // Nothing was written or announced once the port was gone.
    expect(t.store.get('payment.intent')).toBeNull();
    expect(t.emitted('payment:*')).toEqual([]);
  });

  it('lets a poll in flight finish before timing out, and aborts one on destroy', async () => {
    const { port } = setup({ backend: { delayMs: 60 }, port: { pollIntervalMs: 5 } });
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(intent.id, { vpa: 'timeout@upi' });
    const started = Date.now();
    const err = await rejection(port.waitForResult(intent.id, { timeoutMs: 20 }));
    expect(err).toBeInstanceOf(TimeoutError);
    // The deadline (20 ms) passed while the first poll (60 ms) was in flight: its answer was awaited.
    expect(Date.now() - started).toBeGreaterThanOrEqual(55);
    expect(port.status()).toBe('processing');

    const waiting = rejection(port.waitForResult(intent.id));
    await pause(10);
    port.destroy();
    const aborted = await waiting;
    expect(aborted).toBeInstanceOf(AbortError);
    expect(aborted.reason).toBe('destroyed');
  });
});

// ── money safety ─────────────────────────────────────────────────────────────────────────────────

describe('money safety — idempotent creation, a single confirm', () => {
  it('keys a new intent to the amount after credits, also when no quote was made', async () => {
    const { port } = setup();
    const calls = spy('post', '/v1/bookings/:id/payments');
    const full = await port.createIntent(BOOKING, { method: 'upi' });
    expect(full.amount.amount).toBe('12500.00');
    await port.credits.apply(BOOKING, { wallet: 'max' });
    const reduced = await port.createIntent(BOOKING, { method: 'upi' });
    // A replay of the first key would charge the full amount on top of the wallet credit.
    expect(calls[1].headers['idempotency-key']).not.toBe(calls[0].headers['idempotency-key']);
    expect(reduced.id).not.toBe(full.id);
    expect(reduced.amount.amount).toBe('11000.00');
    expect(reduced.splits).toEqual([
      { type: 'ota_wallet', amount: { amount: '1500.00', currency: 'INR' }, status: 'reserved' },
    ]);
    // Unchanged credits: the same key, the same intent.
    const same = await port.createIntent(BOOKING, { method: 'upi' });
    expect(calls[2].headers['idempotency-key']).toBe(calls[1].headers['idempotency-key']);
    expect(same.id).toBe(reduced.id);
    await port.credits.remove(BOOKING, 'ota_wallet');
    await port.createIntent(BOOKING, { method: 'upi' });
    expect(calls[3].headers['idempotency-key']).not.toBe(calls[1].headers['idempotency-key']);
  });

  it('sends a confirm once: no Idempotency-Key and no automatic retry, whatever the client retries', async () => {
    const { t, port } = setup({ context: { config: { retries: 2 } } });
    const intent = await port.createIntent(BOOKING, { method: 'upi' });
    const attempts = [];
    server.use(
      msw.post(`${BASE}/v1/payments/:id/confirm`, ({ request }) => {
        attempts.push(request.headers.get('idempotency-key'));
        return problem(503, 'SERVICE_UNAVAILABLE');
      })
    );
    const err = await rejection(port.confirm(intent.id, { vpa: 'asha@okbank' }));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(503);
    expect(attempts).toEqual([null]);
    // The intent is still open and resumable: a lost confirm is read back, never sent again.
    expect(port.status()).toBe('requires_confirmation');
    expect(t.store.get('payment.error')).toBe(err);
    expect(t.storage.get('payment.intent.id')).toBe(intent.id);
  });

  it('lets only the caller opt a confirm into retries (own idempotency key or retries)', async () => {
    const t = makeContext();
    const http = {
      get: vi.fn(),
      delete: vi.fn(),
      post: vi.fn(async () => ({
        data: { id: 'pi_1', bookingId: BOOKING, status: 'processing' },
      })),
    };
    const p = createPayments();
    cleanup.push(p);
    p.attach({ http, store: t.store, events: t.events });
    await p.confirm('pi_1', { token: 'tok_ok' });
    expect(http.post.mock.calls[0]).toEqual([
      '/v1/payments/pi_1/confirm',
      { token: 'tok_ok' },
      { tag: 'payments', retries: 0 },
    ]);
    await p.confirm('pi_1', { token: 'tok_ok' }, { idempotencyKey: 'host-attempt-1' });
    expect(http.post.mock.calls[1][2]).toEqual({
      tag: 'payments',
      idempotencyKey: 'host-attempt-1',
    });
    await p.confirm('pi_1', { token: 'tok_ok' }, { retries: 1 });
    expect(http.post.mock.calls[2][2]).toEqual({ tag: 'payments', retries: 1 });
    // The cancel request, by contrast, is idempotent by nature and says so.
    await p.cancel('pi_1');
    expect(http.post.mock.calls[3][2].idempotencyKey).toMatch(/^payment-cancel-/);
  });

  it('shares the confirm in flight on a double submit, and resolves a paid intent as it is', async () => {
    const { t, port } = setup({ backend: { delayMs: 15 } });
    const intent = await port.createIntent(BOOKING, { method: 'ota_wallet' });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const [first, second] = await Promise.all([port.confirm(intent.id), port.confirm(intent.id)]);
    expect(confirms).toHaveLength(1);
    expect(first.status).toBe('succeeded');
    expect(second).toBe(first);
    // Paid: a later confirm has nothing to submit, and nothing fails.
    expect(await port.confirm(intent.id, { token: 'tok_ok' })).toBe(first);
    expect(confirms).toHaveLength(1);
    expect(t.store.get('payment.error')).toBeNull();
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:succeeded']);
  });

  it('pays once when the whole pipeline is submitted twice', async () => {
    const { t, port } = setup({ backend: { delayMs: 5 } });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const params = { method: 'card', token: 'tok_frictionless' };
    const [a, b] = await Promise.all([port.pay(BOOKING, params), port.pay(BOOKING, params)]);
    expect(a.intent.id).toBe(b.intent.id);
    expect(a.intent.status).toBe('succeeded');
    expect(confirms).toHaveLength(1);
    expect(types(t, 'payment:succeeded')).toHaveLength(1);
  });

  it('prices a booking in the order asked, so the quote an intent is keyed to is never an older one', async () => {
    const { port } = setup();
    const order = [];
    server.use(
      msw.post(`${BASE}/v1/bookings/:id/payment-quote`, () => {
        order.push('quote');
      }),
      msw.post(`${BASE}/v1/bookings/:id/credits`, () => {
        order.push('credits');
      })
    );
    const slow = gate('post', '/v1/bookings/:id/payment-quote');
    const quoting = port.quote(BOOKING, { method: 'card' });
    await slow.reached();
    // Asked while the quote is still on its way: it waits its turn instead of racing it.
    const applying = port.credits.apply(BOOKING, { wallet: 'max' });
    const removing = port.credits.remove(BOOKING, 'ota_wallet');
    const again = port.credits.apply(BOOKING, { voucherId: 'vch_100' });
    await pause(10);
    expect(order).toEqual([]);
    slow.open();
    const [first, second, third, last] = await Promise.all([quoting, applying, removing, again]);
    expect(order).toEqual(['quote', 'credits', 'credits']);
    expect(first.payable.amount).toBe('12750.00');
    expect(second.payable.amount).toBe('11220.00');
    expect(third.payable.amount).toBe('12750.00');
    // 12500 - 100 voucher = 12400; + 2 % card surcharge = 12648
    expect(last.payable.amount).toBe('12648.00');
    expect(port.quoteState()).toBe(last);
    expect(port.credits.applied().map((c) => c.type)).toEqual(['voucher']);
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    expect(intent.amount.amount).toBe('12648.00');
    // A request that fails does not hold up the ones behind it.
    const failing = rejection(port.credits.apply(BOOKING, { giftCardCode: 'NOPE' }));
    const after = port.quote(BOOKING, { method: 'upi' });
    expect((await failing).code).toBe('GIFT_CARD_INVALID');
    expect((await after).payable.amount).toBe('12400.00');
  });

  it('validates a wallet credit before the network: a Money above zero, or max', async () => {
    const { port } = setup();
    const posts = spy('post', '/v1/bookings/:id/credits');
    for (const amount of ['-500.00', '0.00', '0', 'abc', '1e3', '', 250]) {
      const err = await rejection(
        port.credits.apply(BOOKING, { wallet: { amount, currency: 'INR' } })
      );
      expect(err, String(amount)).toBeInstanceOf(ValidationError);
      expect(err.issues[0]).toMatchObject({ path: 'wallet', code: 'type' });
    }
    expect(posts).toHaveLength(0);
    const quote = await port.credits.apply(BOOKING, {
      wallet: { amount: '250.00', currency: 'INR' },
    });
    expect(quote.payable.amount).toBe('12250.00');
  });
});

// ── what gateways report ─────────────────────────────────────────────────────────────────────────

describe('gateway outcomes', () => {
  const element = { el: null, isComplete: () => true, on: () => () => {} };

  it("rejects with the gateway's own PaymentError, announces every attempt and never sends the error object", async () => {
    const declined = new PaymentError('Your card has insufficient funds.', {
      reason: 'insufficient_funds',
      details: { gateway: 'fake', code: 'card_declined' },
    });
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(async () => ({
        status: 'failed',
        payload: { paymentIntentId: 'gw_1', error: declined },
      })),
    });
    const { t, port } = setup({ gateway: adapter });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const err = await rejection(port.confirm(intent.id, { element }));
    expect(err).toBe(declined);
    expect(port.status()).toBe('failed');
    expect(port.intent().failure).toEqual({
      code: 'PAYMENT_INSUFFICIENT_FUNDS',
      message: 'Your card has insufficient funds.',
      retryable: true,
    });
    expect(t.emitted('payment:failed')[0].payload.error).toBe(declined);
    expect(confirms).toHaveLength(0);
    expect(cancels).toHaveLength(0);

    // The customer corrects the card: the same intent is confirmed again and its outcome announced again.
    adapter.confirm.mockResolvedValueOnce({
      status: 'failed',
      payload: { code: 'card_declined', message: 'Declined again' },
    });
    const again = await rejection(port.confirm(intent.id, { element }));
    expect(again.reason).toBe('declined');
    expect(again.message).toBe('Declined again');
    expect(t.store.get('payment.error')).toBe(again);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:failed', 'payment:failed']);

    adapter.confirm.mockResolvedValueOnce({
      status: 'succeeded',
      payload: { paymentIntentId: 'gw_1', error: undefined },
    });
    const paid = await port.confirm(intent.id, { element });
    expect(paid.status).toBe('succeeded');
    expect(confirms.map((c) => c.body)).toEqual([{ gatewayPayload: { paymentIntentId: 'gw_1' } }]);
    expect(t.store.get('payment.error')).toBeNull();
  });

  it('maps every status a gateway may report', async () => {
    let next = { status: 'succeeded' };
    const adapter = fakeGateway({ tokenize: undefined, confirm: vi.fn(async () => next) });
    const { port } = setup({ gateway: adapter });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const cases = [
      // [what the adapter says, what the backend is told | the reason the caller gets]
      ['succeeded', { posted: 'succeeded' }],
      ['SUCCESS', { posted: 'succeeded' }],
      ['paid', { posted: 'succeeded' }],
      ['captured', { posted: 'succeeded' }],
      ['authorized', { posted: 'succeeded' }],
      ['completed', { posted: 'succeeded' }],
      ['processing', { posted: 'processing' }],
      ['pending', { posted: 'processing' }],
      ['approved', { posted: 'processing' }],
      ['requires_capture', { posted: 'processing' }],
      ['requires_action', { posted: 'requires_action' }],
      ['something-new', { posted: 'processing' }],
      [undefined, { posted: 'processing' }],
      ['failed', { reason: 'declined' }],
      ['error', { reason: 'declined' }],
      ['declined', { reason: 'declined' }],
      ['rejected', { reason: 'declined' }],
      ['requires_payment_method', { reason: 'declined' }],
      ['expired', { reason: 'expired' }],
      ['timeout', { reason: 'expired' }],
      ['cancelled', { reason: 'cancelled' }],
      ['canceled', { reason: 'cancelled' }],
      ['dismissed', { reason: 'cancelled' }],
      ['voided', { reason: 'cancelled' }],
    ];
    for (const [index, [status, expected]] of cases.entries()) {
      const intent = await port.createIntent(`bkg_status_${index}`, { method: 'card' });
      next = status === undefined ? {} : { status };
      const before = [confirms.length, cancels.length];
      const outcome = await port.confirm(intent.id, { element }).then(
        () => ({}),
        (error) => ({ error })
      );
      if (expected.posted) {
        expect(outcome.error, String(status)).toBeUndefined();
        expect(confirms.at(-1).body, String(status)).toEqual({
          gatewayPayload: { status: expected.posted },
        });
        expect(cancels.length, String(status)).toBe(before[1]);
      } else {
        expect(outcome.error, String(status)).toBeInstanceOf(PaymentError);
        expect(outcome.error.reason, String(status)).toBe(expected.reason);
        // Nothing that failed or was abandoned is ever reported to the backend as a confirm…
        expect(confirms.length, String(status)).toBe(before[0]);
        // …and only a customer who backed out cancels the intent there.
        expect(cancels.length - before[1], String(status)).toBe(
          expected.reason === 'cancelled' ? 1 : 0
        );
        expect(port.status(), String(status)).toBe(
          expected.reason === 'cancelled' ? 'cancelled' : 'failed'
        );
      }
    }
  });

  it('treats a gateway error that says cancelled as a dismissal: the intent is cancelled on the backend', async () => {
    const byPayer = new PaymentError('Payment was cancelled', { reason: 'cancelled' });
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(async () => ({
        status: 'failed',
        payload: { paymentIntentId: 'gw_2', error: byPayer },
      })),
    });
    const { t, port } = setup({ gateway: adapter });
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const confirms = spy('post', '/v1/payments/:id/confirm');
    await port.quote(BOOKING, { method: 'card' });
    await port.credits.apply(BOOKING, { wallet: 'max' });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const err = await rejection(port.confirm(intent.id, { element }));
    expect(err).toBe(byPayer);
    expect(cancels.map((c) => c.url)).toEqual([`${BASE}/v1/payments/${intent.id}/cancel`]);
    expect(confirms).toHaveLength(0);
    // The backend's answer is the state: nothing stays reserved for the abandoned attempt.
    expect(port.intent()).toMatchObject({
      id: intent.id,
      status: 'cancelled',
      splits: [{ type: 'ota_wallet', status: 'released' }],
    });
    expect(t.store.get('payment.error')).toBe(byPayer);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:cancelled']);
    expect(t.emitted('payment:cancelled')[0].payload).toMatchObject({
      error: byPayer,
      intent: { id: intent.id, status: 'cancelled' },
    });
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
  });

  it('closes a dismissed intent on this side when the backend cannot be told, and retry aborts it quietly', async () => {
    const { entries, logger } = capture();
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(async () => ({ status: 'cancelled' })),
    });
    const { t, port } = setup({ gateway: adapter, deps: { logger } });
    let down = true;
    server.use(
      msw.post(`${BASE}/v1/payments/:id/cancel`, () =>
        down ? problem(503, 'SERVICE_UNAVAILABLE') : undefined
      )
    );
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const err = await rejection(port.confirm(intent.id, { element }));
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('cancelled');
    expect(port.status()).toBe('cancelled');
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:cancelled']);
    expect(entries.map((e) => [e.level, e.message])).toEqual([
      ['debug', 'payments: the dismissed intent could not be cancelled'],
    ]);

    // The backend may still hold that intent open: retry aborts it before it creates the next one.
    down = false;
    const result = await port.retry(BOOKING, { method: 'ota_wallet' });
    expect(result.intent.status).toBe('succeeded');
    expect(cancels.map((c) => c.url)).toEqual([
      `${BASE}/v1/payments/${intent.id}/cancel`,
      `${BASE}/v1/payments/${intent.id}/cancel`,
    ]);
    const remote = await (await localFetch(`${BASE}/v1/payments/${intent.id}`)).json();
    expect(remote.data.status).toBe('cancelled');
    // Its cancellation was announced when it happened for the customer, not a second time.
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:cancelled',
      'payment:intentCreated',
      'payment:succeeded',
    ]);
  });

  it('does not mark a dismissed intent cancelled when the backend says it is already final', async () => {
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(async () => ({ status: 'cancelled' })),
    });
    const { t, port } = setup({ gateway: adapter });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    // Paid in another tab while this checkout was open.
    await localFetch(`${BASE}/v1/payments/${intent.id}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'tok_frictionless' }),
    });
    const err = await rejection(port.confirm(intent.id, { element }));
    expect(err.reason).toBe('cancelled');
    expect(port.status()).toBe('requires_confirmation');
    expect(t.store.get('payment.error')).toBe(err);
    expect(types(t)).toEqual(['payment:intentCreated']);
    // The next look at the backend tells the truth.
    expect((await port.waitForResult()).status).toBe('succeeded');
  });

  it('handleAction: a failed challenge rejects with the gateway error, a dismissed one cancels the intent', async () => {
    const authFailed = new PaymentError('3-D Secure authentication failed', {
      reason: 'authentication_failed',
    });
    const failing = setup({
      gateway: fakeGateway({
        handleAction: vi.fn(async () => ({
          status: 'failed',
          payload: { paymentIntentId: 'gw_3', error: authFailed },
        })),
      }),
    });
    const err = await rejection(failing.port.pay(BOOKING, { method: 'card', token: 'tok_ok' }));
    expect(err).toBe(authFailed);
    expect(failing.t.store.get('payment.error')).toBe(authFailed);
    expect(types(failing.t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:failed',
    ]);

    const dismissing = setup({
      gateway: fakeGateway({ handleAction: vi.fn(async () => ({ status: 'cancelled' })) }),
    });
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const gone = await rejection(dismissing.port.pay(BOOKING, { method: 'card', token: 'tok_ok' }));
    expect(gone).toBeInstanceOf(PaymentError);
    expect(gone.reason).toBe('cancelled');
    expect(cancels).toHaveLength(1);
    expect(dismissing.port.status()).toBe('cancelled');
    expect(dismissing.t.store.get('payment.error')).toBe(gone);
    expect(types(dismissing.t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:cancelled',
    ]);
  });

  it('stops applying the expiry of an action once its proof was accepted', async () => {
    fakeClock();
    const { t, port } = setup();
    const processing = (id) => ({
      id,
      bookingId: BOOKING,
      status: 'processing',
      amount: { amount: '12750.00', currency: 'INR' },
      method: { type: 'card', gateway: 'fake' },
      createdAt: '2026-03-01T10:00:00Z',
    });
    // The backend takes the proof of the challenge and then keeps processing.
    server.use(
      msw.post(`${BASE}/v1/payments/:id/confirm`, async ({ request, params }) => {
        const body = await request.clone().json();
        return body.gatewayPayload ? HttpResponse.json({ data: processing(params.id) }) : undefined;
      }),
      msw.get(`${BASE}/v1/payments/:id`, ({ params }) =>
        HttpResponse.json({ data: processing(params.id) })
      )
    );
    const { error, elapsed } = await drive(
      t,
      port.pay(BOOKING, { method: 'card', token: 'tok_ok' }),
      { stepMs: 5000 }
    );
    // Not "the payment request expired" at the challenge's 5 minutes: the plain wait, timing out
    // with the status untouched.
    expect(error).toBeInstanceOf(TimeoutError);
    expect(elapsed).toBe(180000);
    expect(port.status()).toBe('processing');
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:processing',
    ]);
    port.destroy();
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets explicit mount options win over the context and names the currency the intent is charged in', async () => {
    const { port, adapter } = setup({ context: { config: { locale: 'en-IN', currency: 'INR' } } });
    const intent = await port.createIntent(BOOKING, { method: 'upi', currency: 'USD' });
    expect(intent.amount).toEqual({ amount: '150.00', currency: 'USD' });
    await port.mount(intent, domHost(), {
      locale: 'fr',
      returnUrl: 'https://www.ota.com/back',
      intent: { id: 'pi_other' },
    });
    const options = adapter.mount.mock.calls[0][1];
    expect(options).toMatchObject({
      locale: 'fr',
      returnUrl: 'https://www.ota.com/back',
      currency: 'USD',
      clientSecret: intent.clientSecret,
    });
    expect(options.intent).toBe(intent);
    expect(options.payments).toBe(port);
    expect(adapter.load.mock.calls[0][0]).toMatchObject({ currency: 'USD', locale: 'en-IN' });
  });

  it('picks an available method of the kind, on the named gateway when it is listed', async () => {
    const { port } = setup();
    server.use(
      msw.get(`${BASE}/v1/bookings/:id/payment-methods`, () =>
        HttpResponse.json({
          data: [
            {
              id: 'pm_card_intl',
              type: 'card',
              label: 'International cards',
              gateway: 'stripe',
              supportsSave: true,
              available: false,
              unavailableReason: 'International cards are not accepted',
            },
            {
              id: 'pm_card_in',
              type: 'card',
              label: 'Indian cards',
              gateway: 'fake',
              supportsSave: true,
              available: true,
            },
          ],
        })
      )
    );
    await port.methods(BOOKING);
    const calls = spy('post', '/v1/bookings/:id/payments');
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    expect(calls[0].body.gateway).toBe('fake');
    expect(intent.method.gateway).toBe('fake');
    const named = await rejection(
      port.createIntent(BOOKING, { method: 'card', gateway: 'stripe' })
    );
    expect(named).toBeInstanceOf(PaymentError);
    expect(named.reason).toBe('method_unavailable');
    expect(named.message).toBe('International cards are not accepted');
    expect(calls).toHaveLength(1);
  });
});

// ── sessions: clear(), late answers, several payments ────────────────────────────────────────────

describe('sessions', () => {
  it('ignores the answer of a request made before clear()', async () => {
    const { t, port } = setup();
    const inFlight = gate('post', '/v1/bookings/:id/payments');
    const creating = port.createIntent(BOOKING, { method: 'upi' });
    await inFlight.reached();
    port.clear();
    inFlight.open();
    // The caller still gets its answer; the cleared checkout gets nothing back.
    expect((await creating).id).toBe('pi_0001');
    expect(port.intent()).toBeNull();
    expect(t.store.get('payment')).toEqual(INITIAL);
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(t.storage.get('payment.returnState')).toBeUndefined();
    expect(types(t)).toEqual([]);
    expect(await port.resumeAfterRedirect()).toBeNull();
  });

  it('stops a pay pipeline at its next step: nothing is created or confirmed for a cleared checkout', async () => {
    const { t, port } = setup();
    const creates = spy('post', '/v1/bookings/:id/payments');
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const quoting = gate('post', '/v1/bookings/:id/payment-quote');
    const paying = rejection(port.pay(BOOKING, { method: 'card', token: 'tok_frictionless' }));
    await quoting.reached();
    port.clear();
    quoting.open();
    const err = await paying;
    expect(err).toBeInstanceOf(AbortError);
    expect(err.reason).toBe('cleared');
    expect(creates).toHaveLength(0);
    expect(confirms).toHaveLength(0);
    expect(t.store.get('payment')).toEqual(INITIAL);
    // The port itself is fine: the next checkout pays.
    const result = await port.pay(BOOKING, { method: 'card', token: 'tok_frictionless' });
    expect(result.intent.status).toBe('succeeded');
  });

  it('still hands the proof of the gateway to the backend when the checkout was cleared meanwhile', async () => {
    let release = () => {};
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      ),
    });
    const { t, port } = setup({ gateway: adapter });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const element = { el: null, isComplete: () => true, on: () => () => {} };
    const paying = rejection(port.pay(BOOKING, { method: 'card', element }));
    while (adapter.confirm.mock.calls.length === 0) await pause(1);
    port.clear();
    // The customer finishes in the gateway's popup after the page moved on.
    release({ status: 'succeeded', payload: { razorpay_payment_id: 'pay_9' } });
    const err = await paying;
    expect(err).toBeInstanceOf(AbortError);
    expect(err.reason).toBe('cleared');
    expect(confirms.map((c) => c.body)).toEqual([
      { gatewayPayload: { razorpay_payment_id: 'pay_9' } },
    ]);
    expect(t.store.get('payment')).toEqual(INITIAL);
    // Only what happened before the clear was announced.
    expect(types(t)).toEqual(['payment:intentCreated']);
  });

  it('does not take the teardown of a gateway checkout for a dismissal: destroy() cancels nothing', async () => {
    let release = () => {};
    const adapter = fakeGateway({
      tokenize: undefined,
      confirm: vi.fn(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      ),
      // As the Razorpay and PayPal adapters do: closing the checkout resolves its confirm as cancelled.
      unmount: vi.fn(() => release({ status: 'cancelled' })),
    });
    const { t, port } = setup({ gateway: adapter });
    const cancels = spy('post', '/v1/payments/:id/cancel');
    const paying = rejection(port.pay(BOOKING, { method: 'card' }, { container: domHost() }));
    while (adapter.confirm.mock.calls.length === 0) await pause(1);
    port.destroy();
    const err = await paying;
    expect(err).toBeInstanceOf(AbortError);
    expect(err.reason).toBe('destroyed');
    expect(adapter.unmount).toHaveBeenCalledTimes(1);
    await idle(t);
    expect(cancels).toHaveLength(0);
    // The intent stays open and resumable for the page that comes next.
    expect(t.storage.get('payment.intent.id')).toBe('pi_0001');
    expect(types(t)).toEqual(['payment:intentCreated']);
  });

  it('keeps following its client into destroy after clear(), and takes an onPaid wired later', async () => {
    const { t, port } = setup();
    const listeners = t.events.listenerCount();
    const onPaid = vi.fn(async (intent) => ({ id: intent.bookingId, status: 'ticketed' }));
    // Same parts: nothing is re-bound, only the booking step is taken over.
    expect(port.attach(depsOf(t, { onPaid }))).toBe(port);
    expect(t.events.listenerCount()).toBe(listeners);
    const first = await port.pay(BOOKING, { method: 'ota_wallet' });
    expect(first.booking).toEqual({ id: BOOKING, status: 'ticketed' });
    port.clear();
    const second = await port.pay('bkg_2002', { method: 'ota_wallet' });
    expect(second.booking).toEqual({ id: 'bkg_2002', status: 'ticketed' });
    expect(onPaid).toHaveBeenCalledTimes(2);
    t.events.emit('client:destroyed', {});
    expect(port.isAttached()).toBe(false);
  });

  it('keeps two payments apart: one event per change each, the slice and the storage stay with the current one', async () => {
    const { t, port } = setup({ port: { pollIntervalMs: 5 } });
    const first = await port.createIntent(BOOKING, { method: 'upi' });
    await port.confirm(first.id, { vpa: 'timeout@upi' });
    const second = await port.createIntent('bkg_2002', { method: 'upi' });
    await port.confirm(second.id, { vpa: 'timeout@upi' });
    const during = new Set();
    const polled = new Set();
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, ({ params }) => {
        polled.add(params.id);
        during.add(t.store.get('payment.intent.id'));
      })
    );
    const [a, b] = await Promise.all([
      rejection(port.waitForResult(first.id, { timeoutMs: 60 })),
      rejection(port.waitForResult(second.id, { timeoutMs: 60 })),
    ]);
    expect(a).toBeInstanceOf(TimeoutError);
    expect(b).toBeInstanceOf(TimeoutError);
    expect([...polled].sort()).toEqual([first.id, second.id]);
    // The poll of the older payment never took the slice from the one that is under way…
    expect([...during]).toEqual([second.id]);
    // …and polling the two in turn announced nothing twice.
    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:processing',
      'payment:intentCreated',
      'payment:processing',
    ]);

    const cancelled = await port.cancel(first.id);
    expect(cancelled).toMatchObject({ id: first.id, status: 'cancelled' });
    expect(port.intent().id).toBe(second.id);
    expect(port.status()).toBe('processing');
    expect(t.emitted('payment:cancelled')[0].payload.intent.id).toBe(first.id);
    // The round trip that can still be resumed is the current payment's.
    expect(t.storage.get('payment.intent.id')).toBe(second.id);
  });

  it('retry stops watching the attempt it replaces, even when that one could not be cancelled', async () => {
    const { port } = setup({ port: { pollIntervalMs: 5 }, gateway: null });
    const first = await port.createIntent(BOOKING, { method: 'card' });
    const challenged = await port.confirm(first.id, { token: 'tok_ok' });
    const host = domHost();
    let polls = 0;
    server.use(
      msw.get(`${BASE}/v1/payments/${first.id}`, () => {
        polls += 1;
        return HttpResponse.json({ data: challenged });
      }),
      msw.post(`${BASE}/v1/payments/${first.id}/cancel`, () => problem(503, 'SERVICE_UNAVAILABLE'))
    );
    const watching = rejection(port.handleAction(challenged, { container: host }));
    expect(host.querySelector('iframe')).not.toBeNull();
    for (let i = 0; i < 2000 && polls === 0; i += 1) await pause(1);
    expect(polls).toBeGreaterThan(0);

    const result = await port.retry(BOOKING, { method: 'ota_wallet' });
    expect(result.intent.status).toBe('succeeded');
    const err = await watching;
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.reason).toBe('cancelled');
    expect(host.querySelector('iframe')).toBeNull();
    const seen = polls;
    await pause(30);
    expect(polls).toBe(seen);
    expect(port.intent().id).toBe(result.intent.id);
    expect(port.status()).toBe('succeeded');
  });

  it('never persists a secret, however its key is spelled', async () => {
    const { t, port } = setup();
    t.store.registerSlice('offers', {
      initial: { selection: { offerId: null, bySlice: {} }, byId: {} },
    });
    t.store.set('offers', {
      selection: { offerId: 'off_1', bySlice: {} },
      byId: {
        off_1: {
          id: 'off_1',
          gateway: {
            client_secret: 'cs_snake_1',
            'Access-Token': 'at_dash_2',
            sessionTokens: ['st_3'],
            apiSecret: 'sec_4',
            PASSWORD: 'pw_5',
            orderId: 'order_keep',
          },
          travelers: [
            {
              firstName: 'Asha',
              lastName: 'Rao',
              discountEligibility: [
                { subType: 'resident', certificateNumber: 'CERT-6', cardNumber: 'CARD-7' },
              ],
            },
          ],
        },
      },
    });
    await port.createIntent(BOOKING, { method: 'card' });
    const text = JSON.stringify(t.storage.get('payment.returnState'));
    for (const secret of [
      'cs_snake_1',
      'at_dash_2',
      'st_3',
      'sec_4',
      'pw_5',
      'CERT-6',
      'CARD-7',
      'cs_pi_0001',
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).toContain('order_keep');
    expect(text).toContain('Asha');
  });

  it('fails closed when the access guard cannot be built', async () => {
    server.use(...createHandlers());
    const t = makeContext({ guest: true });
    const calls = spy('get', '/v1/bookings/:id/payment-methods');
    const broken = createPayments();
    cleanup.push(broken);
    broken.attach({
      http: t.http,
      store: t.store,
      events: t.events,
      endpoints: t.endpoints,
      access: {
        guard: () => {
          throw new AuthError('The access policy is unavailable', { reason: 'forbidden' });
        },
      },
    });
    expect(await rejection(broken.methods(BOOKING))).toBeInstanceOf(AuthError);
    broken.destroy();
    const odd = createPayments();
    cleanup.push(odd);
    odd.attach({
      http: t.http,
      store: t.store,
      events: t.events,
      endpoints: t.endpoints,
      access: { guard: () => 'not a function' },
    });
    expect(await rejection(odd.methods(BOOKING))).toBeInstanceOf(ConfigError);
    expect(calls).toHaveLength(0);
  });
});

// ── resume: unconfirmed checkouts, double calls, what the gateway says on return ─────────────────

describe('resumeAfterRedirect — reloads and returns', () => {
  it('hands back an intent that was never confirmed at once, consuming the saved state once', async () => {
    const { t, port } = setup();
    const picked = {
      selection: { offerId: 'off_1', bySlice: {} },
      byId: { off_1: { id: 'off_1' } },
    };
    const unpicked = { selection: { offerId: null, bySlice: {} }, byId: {} };
    t.store.registerSlice('offers', { initial: unpicked });
    t.store.set('offers', picked);
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    port.destroy();

    // The page is reloaded before the customer paid.
    const t2 = makeContext({ guest: true });
    t2.store.registerSlice('offers', { initial: unpicked });
    const onPaid = vi.fn();
    const port2 = createPayments({ gateways: [fakeGateway()], onPaid, pollIntervalMs: 5 });
    cleanup.push(port2);
    port2.attach(depsOf(t2, { storage: t.storage }));
    const polls = spy('get', '/v1/payments/:id');
    const resumed = await port2.resumeAfterRedirect();
    expect(resumed.intent).toMatchObject({
      id: intent.id,
      status: 'requires_confirmation',
      clientSecret: 'cs_pi_0001',
    });
    expect(resumed.booking).toBeNull();
    expect(resumed.state.offers).toEqual(picked);
    expect(onPaid).not.toHaveBeenCalled();
    expect(port2.intent()).toBe(resumed.intent);
    expect(t2.store.get('offers')).toEqual(picked);
    expect(types(t2)).toEqual([]);
    // There is no result to wait for: one fetch, no poller.
    await pause(30);
    expect(polls).toHaveLength(1);
    // The snapshot was consumed; the intent id stays for a redirect return still to come.
    expect(t.storage.get('payment.returnState')).toBeUndefined();
    expect(t.storage.get('payment.intent.id')).toBe(intent.id);
    const again = await port2.resumeAfterRedirect();
    expect(again.intent.id).toBe(intent.id);
    expect(again.state).toBeUndefined();
    expect(polls).toHaveLength(2);
    // The checkout goes on from where it was, and a paid intent leaves nothing to resume.
    const paid = await port2.confirm(undefined, { token: 'tok_frictionless' });
    expect(paid.status).toBe('succeeded');
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
    expect(await port2.resumeAfterRedirect()).toBeNull();
  });

  it('restores only what it saves from storage, and never a snapshot past its age', async () => {
    const { t, port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'netbanking' });
    await port.confirm(intent.id, { bankCode: 'HDFC' });
    port.destroy();
    // Storage is not trusted: whatever else sits in the record stays there.
    const tampered = t.storage.get('payment.returnState');
    t.storage.set('payment.returnState', {
      ...tampered,
      slices: {
        payment: {
          ...tampered.slices.payment,
          methods: [{ id: 'pm_x', type: 'card', label: 'Free card', available: true }],
          savedMethods: [{ id: 'sm_x', type: 'card', last4: '0000' }],
          error: { message: 'planted' },
        },
        offers: {
          selection: { offerId: 'off_1', bySlice: {} },
          byId: { off_1: { id: 'off_1' } },
          detailsById: { off_1: { planted: true } },
        },
        booking: { current: { id: BOOKING, reference: 'WF7Q2K' } },
        itinerary: { current: { id: 'itn_x' } },
        prefs: { currency: 'XXX' },
        bootstrap: { flags: { freeFlights: true } },
      },
    });

    const t2 = makeContext({ guest: true, config: { currency: 'INR' } });
    t2.store.registerSlice('booking', { initial: { current: null } });
    t2.store.registerSlice('itinerary', { initial: { current: null } });
    t2.store.registerSlice('offers', {
      initial: { selection: { offerId: null, bySlice: {} }, byId: {}, detailsById: {} },
    });
    const port2 = createPayments({ pollIntervalMs: 5 });
    cleanup.push(port2);
    port2.attach(depsOf(t2, { storage: t.storage }));
    const resumed = await port2.resumeAfterRedirect();
    expect(resumed.intent.status).toBe('succeeded');
    expect(Object.keys(resumed.state).sort()).toEqual(['offers', 'payment']);
    expect(Object.keys(resumed.state.offers).sort()).toEqual(['byId', 'selection']);
    expect(resumed.state.payment).not.toHaveProperty('methods');
    expect(t2.store.get('offers.selection.offerId')).toBe('off_1');
    expect(t2.store.get('offers.detailsById')).toEqual({});
    expect(t2.store.get('payment.methods')).toBeNull();
    expect(t2.store.get('payment.savedMethods')).toBeNull();
    expect(t2.store.get('payment.error')).toBeNull();
    expect(t2.store.get('booking.current')).toBeNull();
    expect(t2.store.get('itinerary.current')).toBeNull();
    expect(t2.store.get('prefs.currency')).toBe('INR');
    expect(t2.store.get('bootstrap.flags')).not.toHaveProperty('freeFlights');

    // A storage that keeps things forever: a snapshot older than a day is dropped, not restored.
    const kept = new Map([
      ['payment.intent.id', 'pi_old'],
      [
        'payment.returnState',
        {
          v: 1,
          at: Date.now() - 25 * 60 * 60 * 1000,
          intentId: 'pi_old',
          slices: { offers: { selection: { offerId: 'off_old', bySlice: {} } } },
        },
      ],
    ]);
    const storage = {
      get: (key) => kept.get(key),
      set: (key, value) => kept.set(key, value),
      remove: (key) => kept.delete(key),
    };
    const t3 = makeContext({ guest: true });
    t3.store.registerSlice('offers', {
      initial: { selection: { offerId: null, bySlice: {} }, byId: {} },
    });
    const port3 = createPayments();
    cleanup.push(port3);
    port3.attach(depsOf(t3, { storage }));
    expect(await port3.resumeAfterRedirect()).toBeNull();
    expect(t3.store.get('offers.selection.offerId')).toBeNull();
    expect([...kept.keys()]).toEqual([]);
  });

  it('resumes once when two callers ask on the same page load', async () => {
    const { t, port } = setup();
    const intent = await port.createIntent(BOOKING, { method: 'netbanking' });
    await port.confirm(intent.id, { bankCode: 'HDFC' });
    port.destroy();

    const t2 = makeContext({ guest: true });
    const onPaid = vi.fn(async (paid) => ({ id: paid.bookingId, status: 'ticketed' }));
    const port2 = createPayments({ onPaid, pollIntervalMs: 5 });
    cleanup.push(port2);
    port2.attach(depsOf(t2, { storage: t.storage }));
    const polls = spy('get', '/v1/payments/:id');
    const first = port2.resumeAfterRedirect();
    const second = port2.resumeAfterRedirect();
    expect(second).toBe(first);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(a.intent).toMatchObject({ id: intent.id, status: 'succeeded' });
    expect(a.state.payment.intent.id).toBe(intent.id);
    expect(a.booking).toEqual({ id: BOOKING, status: 'ticketed' });
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(polls).toHaveLength(1);
    expect(types(t2)).toEqual(['payment:succeeded']);
    expect(await port2.resumeAfterRedirect()).toBeNull();
  });

  it("rejects with the gateway's error when the return says the customer did not complete the step", async () => {
    const declined = new PaymentError('The bank declined the payment', { reason: 'declined' });
    const adapter = fakeGateway({
      handleAction: vi.fn(async () => ({
        status: 'failed',
        payload: { paymentIntentId: 'gw_5', error: declined },
      })),
    });
    const { t, port } = setup({ gateway: adapter, port: { pollIntervalMs: 5 } });
    const intent = await port.createIntent(BOOKING, { method: 'netbanking' });
    const pending = await port.confirm(intent.id, { bankCode: 'HDFC' });
    const proofs = [];
    let polls = 0;
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => {
        polls += 1;
        return HttpResponse.json({ data: pending });
      }),
      msw.post(`${BASE}/v1/payments/:id/confirm`, async ({ request }) => {
        proofs.push(await request.json());
        return HttpResponse.json({ data: pending });
      })
    );
    const err = await rejection(
      port.resumeAfterRedirect({ url: `${RETURN_URL}?redirect_status=failed` })
    );
    expect(err).toBe(declined);
    // The backend heard of it: ids only, never the error object.
    expect(proofs).toEqual([{ gatewayPayload: { paymentIntentId: 'gw_5' } }]);
    expect(port.status()).toBe('failed');
    expect(t.emitted('payment:failed').map((e) => e.payload.error)).toEqual([declined]);
    // The adapter read the return parameters, with the client secret of the intent at hand.
    expect(adapter.handleAction.mock.calls[0][0].params).toMatchObject({
      returnParams: { redirect_status: 'failed' },
      clientSecret: 'cs_pi_0001',
    });
    // No result was waited for.
    expect(polls).toBe(1);
  });

  it('hands the return parameters to the gateway for an intent the backend never saw confirmed', async () => {
    // A gateway-driven redirect: the vendor script left the page before the port could post the
    // confirmation, so the backend intent is still `requires_confirmation` on return.
    const adapter = fakeGateway({
      handleAction: vi.fn(async () => ({
        status: 'succeeded',
        payload: { paymentIntentId: 'gw_9' },
      })),
    });
    const { t, port } = setup({ gateway: adapter });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    expect(intent.status).toBe('requires_confirmation');
    port.destroy();

    const t2 = makeContext({ guest: true });
    const onPaid = vi.fn(async (paid) => ({ id: paid.bookingId, status: 'ticketed' }));
    const port2 = createPayments({ gateways: [adapter], onPaid, pollIntervalMs: 5 });
    cleanup.push(port2);
    port2.attach(depsOf(t2, { storage: t.storage }));
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const polls = spy('get', '/v1/payments/:id');
    const resumed = await port2.resumeAfterRedirect({
      url: `${RETURN_URL}?payment_intent=gw_9&redirect_status=succeeded&wf_intent=${intent.id}`,
    });

    expect(resumed.intent).toMatchObject({ id: intent.id, status: 'succeeded' });
    expect(resumed.booking).toEqual({ id: BOOKING, status: 'ticketed' });
    expect(adapter.handleAction).toHaveBeenCalledTimes(1);
    // The return is handed over as the redirect it was, with the client secret of the intent.
    expect(adapter.handleAction).toHaveBeenCalledWith(
      {
        type: 'redirect',
        params: {
          returnParams: { payment_intent: 'gw_9', redirect_status: 'succeeded' },
          clientSecret: 'cs_pi_0001',
        },
      },
      null
    );
    // The proof is posted; the result does not depend on polling.
    expect(confirms.map((c) => c.body)).toEqual([{ gatewayPayload: { paymentIntentId: 'gw_9' } }]);
    expect(polls).toHaveLength(1);
    expect(types(t2)).toEqual(['payment:succeeded']);
    expect(t.storage.get('payment.intent.id')).toBeUndefined();
  });

  it('takes only a payment for a proof of an unconfirmed intent: a step the customer left open is none', async () => {
    // The customer came back from the bank page without completing it: the gateway still waits.
    const adapter = fakeGateway({
      handleAction: vi
        .fn()
        .mockResolvedValueOnce({ status: 'requires_action', payload: { paymentIntentId: 'gw_3' } })
        .mockResolvedValueOnce({ status: 'processing' })
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ status: 'processing', payload: { paymentIntentId: 'gw_3' } }),
    });
    const { t, port } = setup({ gateway: adapter, port: { pollIntervalMs: 5 } });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const back = `${RETURN_URL}?payment_intent=gw_3&redirect_status=pending`;
    // Neither an open step nor an answer that names no payment is posted (the mock backend, as
    // any backend that trusts a `gatewayPayload`, would take it for one) or waited for.
    for (let i = 0; i < 3; i += 1) {
      const open = await port.resumeAfterRedirect({ url: back });
      expect(open.intent).toMatchObject({ id: intent.id, status: 'requires_confirmation' });
      expect(open.booking).toBeNull();
    }
    expect(confirms).toEqual([]);
    expect(types(t)).toEqual(['payment:intentCreated']);
    // A payment the gateway is processing is one.
    const paid = await port.resumeAfterRedirect({ url: back });
    expect(paid.intent.status).toBe('succeeded');
    expect(confirms.map((c) => c.body)).toEqual([{ gatewayPayload: { paymentIntentId: 'gw_3' } }]);
  });

  it('never hands the checkout back as unpaid once the gateway proved the payment', async () => {
    const adapter = fakeGateway({
      handleAction: vi.fn(async () => ({
        status: 'succeeded',
        payload: { paymentIntentId: 'gw_7' },
      })),
    });
    const { t, port } = setup({ gateway: adapter, port: { pollIntervalMs: 5 } });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const back = `${RETURN_URL}?payment_intent=gw_7&redirect_status=succeeded`;

    // The backend cannot be told (its confirm route is down); the gateway's webhook reaches it.
    let polls = 0;
    server.use(
      msw.post(`${BASE}/v1/payments/:id/confirm`, () => problem(503, 'SERVICE_UNAVAILABLE')),
      msw.get(`${BASE}/v1/payments/:id`, () => {
        polls += 1;
        return HttpResponse.json({
          data: { ...intent, status: polls < 3 ? 'requires_confirmation' : 'succeeded' },
        });
      })
    );
    const resumed = await port.resumeAfterRedirect({ url: back });
    // Not `{ intent: requires_confirmation, booking: null }`, which would show the pay button again.
    expect(resumed.intent).toMatchObject({ id: intent.id, status: 'succeeded' });
    expect(polls).toBe(3);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:succeeded']);

    // The backend never hears of it: the wait ends in a TimeoutError, not in an open checkout.
    const again = await port.createIntent('bkg_2002', { method: 'card' });
    server.use(
      msw.get(`${BASE}/v1/payments/:id`, () => HttpResponse.json({ data: again })),
      msw.post(`${BASE}/v1/payments/:id/confirm`, () => HttpResponse.json({ data: again }))
    );
    const err = await rejection(port.resumeAfterRedirect({ url: back, timeoutMs: 30 }));
    expect(err).toBeInstanceOf(TimeoutError);
    expect(port.status()).toBe('requires_confirmation');
    // Still resumable: the next page load asks the gateway and the backend again.
    expect(t.storage.get('payment.intent.id')).toBe(again.id);

    // A gateway that says paid without a proof to post: nothing is posted, the backend is watched.
    adapter.handleAction.mockResolvedValueOnce({ status: 'succeeded' });
    const posted = [];
    polls = 0;
    server.use(
      msw.post(`${BASE}/v1/payments/:id/confirm`, async ({ request }) => {
        posted.push(await request.json());
        return HttpResponse.json({ data: again });
      }),
      msw.get(`${BASE}/v1/payments/:id`, () => {
        polls += 1;
        return HttpResponse.json({
          data: { ...again, status: polls < 2 ? 'requires_confirmation' : 'succeeded' },
        });
      })
    );
    expect((await port.resumeAfterRedirect({ url: back })).intent.status).toBe('succeeded');
    expect(posted).toEqual([]);
  });

  it('keeps an unconfirmed intent open when the gateway has no proof: a reload is not a failure', async () => {
    const unpaid = new PaymentError('Payment failed', { reason: 'declined' });
    const adapter = fakeGateway({
      handleAction: vi
        .fn()
        .mockResolvedValueOnce({
          status: 'failed',
          payload: { paymentIntentId: 'gw_1', error: unpaid },
        })
        .mockResolvedValueOnce({ status: 'cancelled' })
        .mockRejectedValueOnce(new Error('vendor script unavailable')),
    });
    const { t, port } = setup({ gateway: adapter });
    const intent = await port.createIntent(BOOKING, { method: 'card' });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const cancels = spy('post', '/v1/payments/:id/cancel');
    for (let i = 0; i < 3; i += 1) {
      // The page was reloaded with query parameters of its own: nothing happened at the gateway.
      const resumed = await port.resumeAfterRedirect({ url: `${RETURN_URL}?step=payment` });
      expect(resumed.intent).toMatchObject({ id: intent.id, status: 'requires_confirmation' });
      expect(resumed.booking).toBeNull();
    }
    expect(adapter.handleAction).toHaveBeenCalledTimes(3);
    expect(confirms).toEqual([]);
    expect(cancels).toEqual([]);
    expect(port.status()).toBe('requires_confirmation');
    expect(t.store.get('payment.error')).toBeNull();
    expect(types(t)).toEqual(['payment:intentCreated']);
    // Without return parameters the adapter is not asked at all.
    await port.resumeAfterRedirect({ url: RETURN_URL });
    expect(adapter.handleAction).toHaveBeenCalledTimes(3);
    // The checkout goes on with the same intent.
    expect((await port.confirm(intent.id, { token: 'tok_frictionless' })).status).toBe('succeeded');
  });
});

// ── the real interception path ───────────────────────────────────────────────────────────────────
// Last on purpose: these tests open sockets (global fetch → MSW server), whose housekeeping timers
// would otherwise leak into the fake clock of the tests above.

describe('through the MSW server (socket interception)', () => {
  it('pays with the global fetch, looked up per request', async () => {
    const { t, port } = setup({ context: { socket: true }, port: { pollIntervalMs: 5 } });
    const confirms = spy('post', '/v1/payments/:id/confirm');
    const result = await port.pay(BOOKING, { method: 'upi', vpa: 'asha@okbank' });
    expect(result.intent).toMatchObject({ id: 'pi_0001', status: 'succeeded' });
    expect(confirms[0].headers['x-guest-token']).toBe(TEST_GUEST.guestToken);
    expect(confirms[0].headers['content-type']).toMatch(/application\/json/);
    expect(types(t)).toEqual(['payment:intentCreated', 'payment:processing', 'payment:succeeded']);
    const declined = await rejection(
      port.retry('bkg_2002', { method: 'card', token: 'tok_declined' })
    );
    expect(declined).toBeInstanceOf(PaymentError);
    expect(declined.reason).toBe('declined');
    expect(declined.requestId).toMatch(/^req_/);
  });

  it('runs inside a real client: guest session, pay, destroy', async () => {
    server.use(
      ...createHandlers(),
      msw.post(`${BASE}/v1/sessions/guest`, () => HttpResponse.json(TEST_GUEST))
    );
    const port = createPayments({ gateways: [fakeGateway()], returnUrl: RETURN_URL });
    const client = createTestClient({ config: { payments: port }, isolate: true });
    cleanup.push(client);
    const result = await client.payments.pay(BOOKING, { method: 'card', token: 'tok_ok' });
    expect(result.intent.status).toBe('succeeded');
    expect(client.auth.isGuest()).toBe(true);
    client.destroy();
    expect(port.isAttached()).toBe(false);
  });

  it('aborts the requests of the port that are still in flight', async () => {
    const { t, port } = setup({ context: { socket: true }, backend: { delayMs: 500 } });
    const pending = rejection(port.methods(BOOKING));
    await pause(20);
    expect(t.http.inflight()).toBe(1);
    port.destroy();
    expect(await pending).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.store.get('payment.methods')).toBeNull();
  });
});
