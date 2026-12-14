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
    ]) {
      expect(() => createPayments(bad), JSON.stringify(bad)).toThrow(ConfigError);
    }
    expect(() => createPayments()).not.toThrow();
    expect(() => createPayments(null)).not.toThrow();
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
    expect(t.events.listenerCount()).toBe(listeners - 1);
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
    expect(confirms[0].headers['idempotency-key']).toMatch(/^payment-confirm-/);
    expect(confirms[1].headers['idempotency-key']).not.toBe(confirms[0].headers['idempotency-key']);
    expect(polls).toHaveLength(0);

    expect(adapter.load).toHaveBeenCalledTimes(1);
    expect(adapter.handleAction).toHaveBeenCalledTimes(1);
    const [action, host] = adapter.handleAction.mock.calls[0];
    expect(action).toMatchObject({ type: 'iframe', url: `${BASE}/mock/3ds/pi_0001` });
    expect(host).toBeNull();

    expect(types(t)).toEqual([
      'payment:intentCreated',
      'payment:actionRequired',
      'payment:succeeded',
    ]);
    const required = t.emitted('payment:actionRequired')[0].payload;
    expect(required.action.type).toBe('iframe');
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
    const onRedirect = vi.fn(() => false);
    const { value } = await drive(
      t,
      port.pay(BOOKING, { method: 'upi', upiFlow: 'intent' }, { onRedirect })
    );
    expect(value.intent.status).toBe('succeeded');
    expect(onRedirect).toHaveBeenCalledWith(expect.stringMatching(/^upi:\/\/pay\?/));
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
        documents: [{ type: 'eticket', label: 'E-ticket', available: false }],
        // Things that are not plain data never reach storage.
        loadedAt: new Date(0),
        index: new Map([['a', 1]]),
        onChange: () => {},
        score: Number.NaN,
        tags: ['direct', undefined, () => {}],
        travelers: [
          {
            firstName: 'Asha',
            lastName: 'Rao',
            knownTravelerNumber: 'KTN998877',
            documents: [{ type: 'passport', number: 'P1234567' }],
          },
        ],
      },
      status: 'pending_payment',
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
    expect(t.emitted('payment:redirecting')[0].payload).toMatchObject({
      url,
      intent: result.intent,
    });

    expect(t.storage.get('payment.intent.id')).toBe('pi_0001');
    const saved = t.storage.get('payment.returnState');
    expect(saved).toMatchObject({
      intentId: 'pi_0001',
      bookingId: BOOKING,
      slices: {
        payment: { status: 'requires_action', action: { type: 'redirect' } },
        booking: { current: { id: BOOKING, reference: 'WF7Q2K' }, status: 'pending_payment' },
      },
    });
    // No travel document, no gateway secret; booking documents (e-tickets) are kept.
    const text = JSON.stringify(saved);
    expect(text).not.toContain('P1234567');
    expect(text).not.toContain('KTN998877');
    expect(text).not.toContain('cs_pi_0001');
    expect(saved.slices.booking.current.documents).toHaveLength(1);
    expect(saved.slices.booking.current).not.toHaveProperty('loadedAt');
    expect(saved.slices.booking.current).not.toHaveProperty('index');
    expect(saved.slices.booking.current).not.toHaveProperty('onChange');
    expect(saved.slices.booking.current.score).toBeNull();
    expect(saved.slices.booking.current.tags).toEqual(['direct', null, null]);
    expect(saved.slices.booking.current.travelers[0]).toEqual({
      firstName: 'Asha',
      lastName: 'Rao',
    });

    // ── the customer comes back: a new page, a new store, a new port, the same storage ──
    port.destroy();
    const t2 = makeContext({ guest: true });
    t2.store.registerSlice('booking', { initial: { current: null, status: null } });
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
    // The snapshot was restored into the new store, then the fresh intent took over.
    expect(t2.store.get('booking.current.reference')).toBe('WF7Q2K');
    expect(t2.store.get('booking.status')).toBe('pending_payment');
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
    const b = port.waitForResult(intent.id, { timeoutMs: 10 });
    const [first, second] = await Promise.all([drive(t, a), b.then((value) => ({ value }))]);
    expect(first.value.status).toBe('succeeded');
    expect(second.value).toBe(first.value);
    // 503, processing, succeeded.
    expect(polls).toHaveLength(3);
    expect(first.elapsed).toBe(2000);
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
    expect(t.events.listenerCount()).toBe(listeners - 1);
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

  it('renders an HTML challenge with srcdoc and a QR image, and skips an unsafe deep link', async () => {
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
    const html = '<form id="acs" method="post"></form>';
    const paid = await port.handleAction(
      { ...challenged, action: { type: 'iframe', html } },
      { container: host }
    );
    expect(paid.status).toBe('succeeded');
    const frame = new JSDOM(seen[0]).window.document.querySelector('iframe');
    expect(frame.getAttribute('srcdoc')).toBe(html);
    expect(frame.hasAttribute('src')).toBe(false);
    expect(host.innerHTML).toBe('');

    const upi = await port.createIntent('bkg_2002', { method: 'upi' });
    const pending = await port.confirm(upi.id, { upiFlow: 'intent' });
    seen.length = 0;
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
    expect(crashing.handleAction).toHaveBeenCalledWith(native.action, null);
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
