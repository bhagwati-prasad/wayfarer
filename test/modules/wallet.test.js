// Tests for src/modules/wallet.js: every documented function of `client.wallet` against the MSW
// handlers of src/mock/handlers/wallet.js — happy paths, local validation, problem documents mapped
// to SdkError subclasses, the wallet:updated event, slice transitions, the freshness of the cached
// reads on the injected clock, the order in which answers reach the store, what a request may never
// share with another user (HTTP cache, in-flight dedupe, idempotency keys), access gating (auth by
// default, the guest-ok lookups), session changes and destroy().
import { describe, it, expect, afterEach, vi } from 'vitest';
import { http, HttpResponse, delay, getResponse } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_USER } from '../helpers/ctx.js';
import { createWalletModule } from '../../src/modules/wallet.js';
import { createHandlers } from '../../src/mock/handlers/wallet.js';
import { createMockDb } from '../../src/mock/db.js';
import balanceFixture from '../../src/mock/fixtures/wallet/balance.json';
import loyaltyFixture from '../../src/mock/fixtures/wallet/loyalty.json';
import vouchersFixture from '../../src/mock/fixtures/wallet/vouchers.json';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  NetworkError,
  NotFoundError,
  RateLimitError,
  UnprocessableError,
  ValidationError,
} from '../../src/errors/index.js';
import { idempotencyKey } from '../../src/utils/id.js';
import { hash } from '../../src/utils/object.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const MINUTE_MS = 60 * 1000;
const INITIAL = { balance: null, loyalty: null, vouchers: null, coupons: null };
const INR = (amount) => ({ amount, currency: 'INR' });

/** Contexts built by a test, destroyed afterwards. */
const open = [];

afterEach(() => {
  while (open.length) open.pop().destroy();
  vi.useRealTimers();
});

/**
 * A `fetch` that hands each request straight to `handlers`, without the socket layer under the
 * MSW server: Node's HTTP client keeps timers of its own there, which fake timers would count. The
 * test that asserts `vi.getTimerCount()` uses it, so that only the SDK's own timers are counted.
 * @param {import('msw').HttpHandler[]} handlers
 * @returns {typeof fetch}
 */
function inProcessFetch(handlers) {
  return async (input, init) => {
    const request = new Request(input, init);
    const response = await getResponse(handlers, request);
    if (!response) throw new TypeError(`No mock handler for ${request.method} ${request.url}`);
    return response;
  };
}

/**
 * A module on a fresh context, talking to a fresh mock backend (with the cart coupons route the
 * itinerary handlers own, so `coupons.eligible` is answered from the same fixtures) through the
 * MSW server, or in process with `inProcess: true`.
 * @param {{ backend?: object, authenticated?: boolean, guest?: boolean, config?: object, modules?: object, now?: number|(() => number), inProcess?: boolean }} [options]
 */
function setup(options = {}) {
  const { backend, inProcess = false, ...rest } = options;
  const db = createMockDb({ now: () => NOW });
  const handlers = createHandlers({ db, now: () => NOW, sharedRoutes: true, ...(backend || {}) });
  if (inProcess) rest.fetch = inProcessFetch(handlers);
  else server.use(...handlers);
  const t = createTestContext({ now: NOW, authenticated: true, ...rest });
  open.push(t);
  const wallet = createWalletModule(t.ctx);
  return { ...t, wallet, db, state: () => t.store.get('wallet') };
}

/** `METHOD path?query` of every request that reached the network (cache hits left out). */
function calls(t) {
  return t
    .emitted('http:request')
    .filter((e) => !e.payload.fromCache)
    .map((e) => `${e.payload.method} ${String(e.payload.url).replace(BASE, '')}`);
}

/** Run `fn`, returning what it rejects with (fails when it resolves). */
async function rejection(fn) {
  let rejected = false;
  let error;
  try {
    await fn();
  } catch (e) {
    rejected = true;
    error = e;
  }
  expect(rejected, 'expected a rejection').toBe(true);
  return error;
}

/** Wait (a few milliseconds at most) until `condition()` holds. */
async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await delay(2);
  expect(condition()).toBe(true);
}

/** A handler that holds `GET path` until `release()` is called, then answers `{ data }`. */
function gated(path, data) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  server.use(
    http.get(`${BASE}${path}`, async () => {
      await gate;
      return HttpResponse.json({ data });
    })
  );
  return release;
}

/**
 * A handler that answers the n-th `GET path` with `answers[n]` (the last one from then on), each
 * held until its `release[n]()` is called; `count()` tells how many requests arrived.
 */
function staged(path, answers) {
  const gates = answers.map(() => {
    let open;
    const waiting = new Promise((resolve) => {
      open = resolve;
    });
    return { waiting, open };
  });
  let arrived = 0;
  server.use(
    http.get(`${BASE}${path}`, async () => {
      const n = Math.min(arrived, answers.length - 1);
      arrived += 1;
      await gates[n].waiting;
      return HttpResponse.json({ data: answers[n] });
    })
  );
  return { release: gates.map((g) => g.open), count: () => arrived };
}

/** A handler that holds `POST path` until `release()` is called, then answers `{ data }`. */
function gatedPost(path, data) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  server.use(
    http.post(`${BASE}${path}`, async () => {
      await gate;
      return HttpResponse.json({ data });
    })
  );
  return release;
}

/**
 * Record what the backend receives on `method path` and let the real handler answer (an MSW
 * resolver that returns nothing passes the request on).
 */
function spy(method, path) {
  const seen = [];
  server.use(
    http[method](`${BASE}${path}`, async ({ request }) => {
      const text = await request.clone().text();
      seen.push({
        headers: Object.fromEntries(request.headers.entries()),
        body: text ? JSON.parse(text) : undefined,
        url: request.url.replace(BASE, ''),
      });
    })
  );
  return seen;
}

const paths = (error) => error.issues.map((i) => `${i.path}:${i.code}`);

// ── shape ────────────────────────────────────────────────────────────────────────────────────────

describe('createWalletModule', () => {
  it('registers the slice and exposes every documented function', () => {
    const { wallet, state, store } = setup();
    expect(state()).toEqual(INITIAL);
    for (const name of ['balance', 'transactions', 'destroy']) {
      expect(typeof wallet[name], name).toBe('function');
    }
    const groups = {
      loyalty: ['earnPreview', 'history', 'redeemOptions', 'status'],
      coupons: ['eligible', 'mine', 'validate'],
      giftCards: ['check', 'mine', 'redeemToWallet'],
      vouchers: ['applicable', 'list'],
      referrals: ['apply', 'code', 'stats'],
    };
    for (const [group, names] of Object.entries(groups)) {
      expect(Object.keys(wallet[group]).sort(), group).toEqual(names);
      for (const name of names) expect(typeof wallet[group][name], name).toBe('function');
    }
    expect(Object.keys(wallet).sort()).toEqual(
      ['balance', 'destroy', 'transactions', ...Object.keys(groups)].sort()
    );
    // balances and voucher codes never reach a store snapshot
    expect(store.snapshot().slices).not.toHaveProperty('wallet');
  });
});

// ── access ───────────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  it('rejects every customer function for an anonymous caller before any request', async () => {
    const t = setup({ authenticated: false });
    const { wallet } = t;
    const attempts = {
      'wallet.balance': () => wallet.balance(),
      'wallet.transactions': () => wallet.transactions(),
      'wallet.loyalty.status': () => wallet.loyalty.status(),
      'wallet.loyalty.history': () => wallet.loyalty.history(),
      'wallet.loyalty.earnPreview': () => wallet.loyalty.earnPreview('itn_1'),
      'wallet.loyalty.redeemOptions': () => wallet.loyalty.redeemOptions('bkg_1'),
      'wallet.coupons.mine': () => wallet.coupons.mine(),
      'wallet.giftCards.mine': () => wallet.giftCards.mine(),
      'wallet.giftCards.redeemToWallet': () => wallet.giftCards.redeemToWallet('GC-100'),
      'wallet.vouchers.list': () => wallet.vouchers.list(),
      'wallet.vouchers.applicable': () => wallet.vouchers.applicable('itn_1'),
      'wallet.referrals.code': () => wallet.referrals.code(),
      'wallet.referrals.stats': () => wallet.referrals.stats(),
      'wallet.referrals.apply': () => wallet.referrals.apply('FRIEND50'),
    };
    for (const [key, attempt] of Object.entries(attempts)) {
      const error = await rejection(attempt);
      expect(error, key).toBeInstanceOf(AuthError);
      expect(error.reason).toBe('unauthenticated');
      expect(error.key).toBe(key);
    }
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(Object.keys(attempts));
    expect(calls(t)).toEqual([]);
    expect(t.state()).toEqual(INITIAL);
  });

  it('rejects them for a guest session too', async () => {
    const t = setup({ authenticated: false, guest: true });
    expect(t.auth.isGuest()).toBe(true);
    expect(await rejection(() => t.wallet.balance())).toBeInstanceOf(AuthError);
    expect(await rejection(() => t.wallet.vouchers.list())).toBeInstanceOf(AuthError);
    expect(calls(t)).toEqual([]);
  });

  it('keeps the guest-ok lookups open: cart coupons, code validation, gift card check', async () => {
    const t = setup({ authenticated: false });
    const { wallet } = t;
    // an anonymous caller is offered the public coupons only
    expect((await wallet.coupons.eligible('itn_1')).map((c) => c.code)).toEqual([
      'WELCOME250',
      'BIGTRIP2000',
    ]);
    expect((await wallet.coupons.validate('SAVE10')).code).toBe('SAVE10');
    expect((await wallet.giftCards.check('GC-100')).balance).toEqual(INR('100.00'));
    expect(t.emitted('auth:required')).toEqual([]);
    expect(t.emitted('auth:guest')).toEqual([]);
    expect(calls(t)).toEqual([
      'GET /v1/itineraries/itn_1/promos',
      'POST /v1/promos/validate',
      'POST /v1/gift-cards/check',
    ]);
    expect(t.emitted('http:request').every((e) => e.payload.tag === 'wallet.lookup')).toBe(true);
    expect(t.state()).toEqual(INITIAL);
  });

  it('sends the guest token of a guest checkout with the cart coupons', async () => {
    const t = setup({ authenticated: false, guest: true });
    const seen = spy('get', '/v1/itineraries/:id/promos');
    await t.wallet.coupons.eligible('itn_1');
    expect(seen[0].headers['x-guest-token']).toBe('gt_test');
    expect(seen[0].headers.authorization).toBeUndefined();
  });

  it('honours an explicit rule: guest creates a guest session first, auth rejects', async () => {
    let guestSessions = 0;
    server.use(
      http.post(`${BASE}/v1/sessions/guest`, () => {
        guestSessions += 1;
        return HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' });
      })
    );
    const t = setup({
      authenticated: false,
      config: {
        access: {
          rules: { 'wallet.coupons.validate': 'guest', 'wallet.giftCards.check': 'auth' },
        },
      },
    });
    expect((await t.wallet.coupons.validate('SAVE10')).code).toBe('SAVE10');
    expect(guestSessions).toBe(1);
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    expect(calls(t)).toEqual(['POST /v1/sessions/guest', 'POST /v1/promos/validate']);

    const gatedCheck = await rejection(() => t.wallet.giftCards.check('GC-100'));
    expect(gatedCheck).toBeInstanceOf(AuthError);
    expect(gatedCheck.key).toBe('wallet.giftCards.check');
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual([
      'wallet.giftCards.check',
    ]);
    // the rule of one function does not gate its neighbour
    expect((await t.wallet.coupons.eligible('itn_1')).length).toBeGreaterThan(0);
    expect(guestSessions).toBe(1);
  });

  it('gates a whole group through its wildcard and opens a customer function on request', async () => {
    const t = setup({
      authenticated: false,
      backend: { requireAuth: false },
      config: {
        access: { rules: { 'wallet.coupons.*': 'auth', 'wallet.referrals.code': 'open' } },
      },
    });
    for (const attempt of [
      () => t.wallet.coupons.eligible('itn_1'),
      () => t.wallet.coupons.validate('SAVE10'),
      () => t.wallet.coupons.mine(),
    ]) {
      expect(await rejection(attempt)).toBeInstanceOf(AuthError);
    }
    expect((await t.wallet.giftCards.check('GC-100')).balance).toEqual(INR('100.00'));
    expect((await t.wallet.referrals.code()).code).toBe('TESTFLY25');
  });
});

// ── balance ──────────────────────────────────────────────────────────────────────────────────────

describe('wallet.balance', () => {
  it('loads the balance once, stores it, emits wallet:updated, then answers from the store', async () => {
    const t = setup();
    const first = await t.wallet.balance();
    expect(first).toEqual(balanceFixture);
    expect(t.state()).toEqual({ ...INITIAL, balance: balanceFixture });
    expect(Object.isFrozen(t.state().balance)).toBe(true);
    expect(t.emitted('state:change').some((e) => e.payload.action === 'wallet/balance')).toBe(true);
    const updates = t.emitted('wallet:updated');
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toMatchObject({
      type: 'wallet:updated',
      reason: 'balance',
      balance: balanceFixture,
      previous: null,
    });

    const second = await t.wallet.balance();
    expect(second).toEqual(first);
    expect(calls(t)).toEqual(['GET /v1/me/wallet']);
    expect(t.emitted('wallet:updated')).toHaveLength(1);
    expect(t.emitted('http:request').every((e) => e.payload.tag === 'wallet')).toBe(true);

    // results are copies: changing one never changes the store
    second.cash.amount = '0.00';
    second.expiring.pop();
    expect(t.state().balance).toEqual(balanceFixture);
  });

  it('refetches with fresh, forwards RequestOpts and announces a balance only when it changed', async () => {
    const t = setup();
    await t.wallet.balance();
    t.db.collection('wallet.balance').get('me').cash = INR('99.00');
    const seen = spy('get', '/v1/me/wallet');
    const fresh = await t.wallet.balance({ fresh: true }, { headers: { 'X-Trace': 'abc' } });
    expect(fresh.cash).toEqual(INR('99.00'));
    expect(t.state().balance.cash).toEqual(INR('99.00'));
    expect(seen.map((r) => r.headers['x-trace'])).toEqual(['abc']);
    expect(t.emitted('wallet:updated')[1].payload).toMatchObject({
      reason: 'balance',
      balance: { cash: INR('99.00') },
      previous: balanceFixture,
    });

    // the same balance again: nothing to announce, the stored object stays the same
    const stored = t.state().balance;
    await t.wallet.balance({ fresh: true });
    expect(t.state().balance).toBe(stored);
    expect(t.emitted('wallet:updated')).toHaveLength(2);
    expect(calls(t)).toHaveLength(3);
  });

  it('lets a listener answer wallet:updated with a fresh read without looping', async () => {
    const t = setup();
    const reads = [];
    t.events.on('wallet:updated', () => {
      reads.push(t.wallet.balance({ fresh: true }));
    });
    await t.wallet.balance();
    await Promise.all(reads);
    await Promise.all(reads);
    // the first load is announced, the read it triggers finds the same balance and ends the round
    expect(reads).toHaveLength(1);
    expect(calls(t)).toHaveLength(2);
  });

  it('trusts the store for five minutes on the injected clock', async () => {
    let clock = NOW;
    const t = setup({ now: () => clock });
    await t.wallet.balance();
    clock = NOW + 5 * MINUTE_MS - 1;
    await t.wallet.balance();
    expect(calls(t)).toHaveLength(1);
    clock = NOW + 5 * MINUTE_MS;
    await t.wallet.balance();
    expect(calls(t)).toHaveLength(2);
    // a clock that went backwards is no reason to trust the store
    clock = NOW - MINUTE_MS;
    await t.wallet.balance();
    expect(calls(t)).toHaveLength(3);
  });

  it('normalises the answer: promo defaults to zero, malformed expiring rows are dropped', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/me/wallet`, () =>
        HttpResponse.json({
          data: {
            cash: { amount: '10', currency: 'inr' },
            expiring: [
              { amount: INR('5'), at: '2027-01-01T00:00:00Z' },
              { amount: 'five', at: '2027-01-01T00:00:00Z' },
              { amount: INR('5') },
              null,
            ],
            updatedAt: '2026-12-14T09:00:00Z',
          },
        })
      )
    );
    expect(await t.wallet.balance()).toEqual({
      cash: INR('10.00'),
      promo: INR('0.00'),
      expiring: [{ amount: INR('5.00'), at: '2027-01-01T00:00:00Z' }],
      updatedAt: '2026-12-14T09:00:00Z',
    });
  });

  it('validates its options before any request', async () => {
    const t = setup();
    const notObject = await rejection(() => t.wallet.balance('fresh'));
    expect(notObject).toBeInstanceOf(ValidationError);
    expect(paths(notObject)).toEqual(['options:type']);
    expect(paths(await rejection(() => t.wallet.balance({ fresh: 'yes' })))).toEqual([
      'fresh:type',
    ]);
    expect(calls(t)).toEqual([]);
  });

  it('maps problem documents and malformed answers to SdkErrors, leaving the state alone', async () => {
    const t = setup({
      backend: { scenarios: { 'wallet.balance': 'rate-limited' }, retryAfterSec: 0 },
    });
    const limited = await rejection(() => t.wallet.balance());
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryAfterMs).toBe(0);
    expect(limited.problem).toMatchObject({ status: 429, code: 'RATE_LIMITED' });

    const failed = await rejection(() =>
      t.wallet.balance({}, { headers: { 'X-Mock-Scenario': 'server-error' } })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed.status).toBe(500);
    expect(failed.retryable).toBe(true);
    expect(failed.requestId).toBeTruthy();

    server.use(http.get(`${BASE}/v1/me/wallet`, () => HttpResponse.json({ data: { cash: 5 } })));
    const malformed = await rejection(() => t.wallet.balance());
    expect(malformed).toBeInstanceOf(ApiError);
    expect(malformed.code).toBe('INVALID_RESPONSE');
    expect(t.state()).toEqual(INITIAL);
    expect(t.emitted('wallet:updated')).toEqual([]);
  });
});

// ── transactions ─────────────────────────────────────────────────────────────────────────────────

describe('wallet.transactions', () => {
  it('pages through the movements by cursor, without touching the state', async () => {
    const t = setup();
    const first = await t.wallet.transactions({ limit: 3 });
    expect(first.items.map((x) => x.id)).toEqual(['wtx_0008', 'wtx_0007', 'wtx_0006']);
    expect(first).toMatchObject({ hasMore: true, cursor: 'wtx_0006', total: 8 });
    expect(first.items[1]).toEqual({
      id: 'wtx_0007',
      type: 'debit',
      bucket: 'cash',
      amount: INR('2000.00'),
      description: 'Paid for booking WF7K2P',
      source: 'booking',
      bookingId: 'bkg_1001',
      balanceAfter: INR('1500.00'),
      createdAt: '2026-11-28T18:42:10+05:30',
    });
    const second = await t.wallet.transactions({ limit: 3, cursor: first.cursor });
    const third = await t.wallet.transactions({ limit: 3, cursor: second.cursor });
    expect(third.items.map((x) => x.id)).toEqual(['wtx_0002', 'wtx_0001']);
    expect(third).toMatchObject({ hasMore: false, total: 8 });
    expect(third).not.toHaveProperty('cursor');
    expect(calls(t)).toEqual([
      'GET /v1/me/wallet/transactions?limit=3',
      'GET /v1/me/wallet/transactions?cursor=wtx_0006&limit=3',
      'GET /v1/me/wallet/transactions?cursor=wtx_0003&limit=3',
    ]);
    expect(t.state()).toEqual(INITIAL);
  });

  it('filters by type and keeps the query of the caller', async () => {
    const t = setup();
    const debits = await t.wallet.transactions({ type: 'debit' }, { query: { limit: 2, x: '1' } });
    expect(debits.items.map((x) => x.id)).toEqual(['wtx_0007', 'wtx_0004']);
    expect(debits).toMatchObject({ hasMore: true, total: 3 });
    const all = await t.wallet.transactions();
    expect(all.items).toHaveLength(8);
    expect(all.hasMore).toBe(false);
  });

  it('reads a page from the payload or the envelope meta, skipping broken rows', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/me/wallet/transactions`, () =>
        HttpResponse.json({
          data: {
            items: [
              { id: 't1', amount: INR('5'), type: 'credit' },
              { id: 't1', amount: INR('6') },
              { id: 't2', amount: 'nope' },
              { amount: INR('7') },
              { id: 7, amount: INR('8'), balanceAfter: 'x' },
            ],
            nextCursor: 'c2',
            total: 12.7,
          },
        })
      )
    );
    expect(await t.wallet.transactions()).toEqual({
      items: [
        { id: 't1', amount: INR('5.00'), type: 'credit' },
        // the direction of a movement is never guessed
        { id: '7', amount: INR('8.00') },
      ],
      hasMore: true,
      cursor: 'c2',
      total: 12,
    });
    server.use(
      http.get(`${BASE}/v1/me/wallet/transactions`, () => HttpResponse.json({ data: 'oops' }))
    );
    const error = await rejection(() => t.wallet.transactions());
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
  });

  it('validates the paging options before any request', async () => {
    const t = setup();
    const cases = [
      [{ limit: 0 }, ['limit:range']],
      [{ limit: 101 }, ['limit:range']],
      [{ limit: 2.5 }, ['limit:range']],
      [{ cursor: '  ' }, ['cursor:type']],
      [{ cursor: {} }, ['cursor:type']],
      [{ type: 'two words' }, ['type:format']],
      [{ type: 5 }, ['type:type']],
      [{ limit: '3', cursor: [], type: '' }, ['cursor:type', 'limit:range', 'type:format']],
      ['newest', ['options:type']],
    ];
    for (const [options, expected] of cases) {
      const error = await rejection(() => t.wallet.transactions(options));
      expect(error, JSON.stringify(options)).toBeInstanceOf(ValidationError);
      expect(paths(error), JSON.stringify(options)).toEqual(expected);
    }
    expect(calls(t)).toEqual([]);
  });

  it('maps a backend 422 to UnprocessableError', async () => {
    const t = setup();
    const error = await rejection(() => t.wallet.transactions({ cursor: 'nope' }));
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.issues[0].source.parameter).toBe('cursor');
  });
});

// ── loyalty ──────────────────────────────────────────────────────────────────────────────────────

describe('wallet.loyalty.status / history', () => {
  it('loads the status once into wallet.loyalty, without a wallet:updated event', async () => {
    const t = setup();
    const status = await t.wallet.loyalty.status();
    expect(status).toEqual(loyaltyFixture);
    expect(t.state()).toEqual({ ...INITIAL, loyalty: loyaltyFixture });
    expect(Object.isFrozen(t.state().loyalty.nextTier)).toBe(true);
    expect(await t.wallet.loyalty.status()).toEqual(status);
    expect(calls(t)).toEqual(['GET /v1/me/loyalty']);
    expect(t.emitted('wallet:updated')).toEqual([]);

    t.db.collection('wallet.loyalty').get('me').points = 4540;
    expect((await t.wallet.loyalty.status({ fresh: true })).points).toBe(4540);
    expect(t.state().loyalty.points).toBe(4540);
    expect(paths(await rejection(() => t.wallet.loyalty.status({ fresh: 1 })))).toEqual([
      'fresh:type',
    ]);
  });

  it('normalises the status and rejects one without tier, points or value', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/me/loyalty`, () =>
        HttpResponse.json({
          data: {
            tier: ' Gold ',
            points: 120.9,
            pointsValue: INR('30'),
            nextTier: { name: 'Platinum' },
            benefits: ['Lounge', 7, ''],
          },
        })
      )
    );
    expect(await t.wallet.loyalty.status()).toEqual({
      tier: 'Gold',
      points: 120,
      pointsValue: INR('30.00'),
      benefits: ['Lounge'],
    });
    server.use(
      http.get(`${BASE}/v1/me/loyalty`, () =>
        HttpResponse.json({ data: { tier: 'Gold', points: 10 } })
      )
    );
    const error = await rejection(() => t.wallet.loyalty.status({ fresh: true }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
    expect(t.state().loyalty.tier).toBe('Gold');
  });

  it('pages through the points history', async () => {
    const t = setup();
    const first = await t.wallet.loyalty.history({ limit: 4 });
    expect(first.items.map((x) => x.id)).toEqual(['lty_0006', 'lty_0005', 'lty_0004', 'lty_0003']);
    expect(first).toMatchObject({ hasMore: true, cursor: 'lty_0003', total: 6 });
    expect(first.items[0]).toMatchObject({ type: 'earn', points: 540, balanceAfter: 4000 });
    const rest = await t.wallet.loyalty.history({ cursor: first.cursor });
    expect(rest.items.map((x) => x.id)).toEqual(['lty_0002', 'lty_0001']);
    expect(rest.hasMore).toBe(false);
    expect(t.state()).toEqual(INITIAL);

    expect(paths(await rejection(() => t.wallet.loyalty.history({ limit: -1 })))).toEqual([
      'limit:range',
    ]);
    // absent options are no options
    expect((await t.wallet.loyalty.history(null, null)).items).toHaveLength(6);
  });
});

describe('wallet.loyalty.earnPreview', () => {
  it('previews the points of a cart', async () => {
    const t = setup();
    expect(await t.wallet.loyalty.earnPreview('itn_1')).toEqual({
      points: 500,
      tierProgress: {
        tier: 'Silver',
        nextTier: 'Gold',
        pointsToNextTier: 500,
        progressPct: 90,
        upgrades: false,
      },
    });
    expect(calls(t)).toEqual(['GET /v1/itineraries/itn_1/loyalty-preview']);
    expect(t.state()).toEqual(INITIAL);
  });

  it('defaults to the current itinerary of the sibling module, else of the store', async () => {
    const t = setup({ modules: { itinerary: { current: () => ({ id: 'itn_sibling' }) } } });
    await t.wallet.loyalty.earnPreview();
    // RequestOpts alone are accepted in place of the id
    const seen = spy('get', '/v1/itineraries/:id/loyalty-preview');
    await t.wallet.loyalty.earnPreview({ headers: { 'X-Trace': 'abc' } });
    expect(seen[0].headers['x-trace']).toBe('abc');
    await t.wallet.loyalty.earnPreview(undefined, { headers: { 'X-Trace': 'def' } });
    expect(seen[1].headers['x-trace']).toBe('def');

    const s = setup();
    s.store.registerSlice('itinerary', { initial: { current: { id: 'itn_store' } } });
    await s.wallet.loyalty.earnPreview();
    expect([...calls(t), ...calls(s)]).toEqual([
      'GET /v1/itineraries/itn_sibling/loyalty-preview',
      'GET /v1/itineraries/itn_sibling/loyalty-preview',
      'GET /v1/itineraries/itn_sibling/loyalty-preview',
      'GET /v1/itineraries/itn_store/loyalty-preview',
    ]);
  });

  it('needs an itinerary: a ValidationError before any request', async () => {
    const t = setup({ modules: { itinerary: { current: () => null } } });
    const none = await rejection(() => t.wallet.loyalty.earnPreview());
    expect(none).toBeInstanceOf(ValidationError);
    expect(paths(none)).toEqual(['itineraryId:required']);
    expect(paths(await rejection(() => t.wallet.loyalty.earnPreview('  ')))).toEqual([
      'itineraryId:type',
    ]);
    expect(paths(await rejection(() => t.wallet.loyalty.earnPreview(true)))).toEqual([
      'itineraryId:type',
    ]);
    expect(calls(t)).toEqual([]);
  });

  it('takes an object with an id for a bad id, not for RequestOpts on the current cart', async () => {
    const t = setup({ modules: { itinerary: { current: () => ({ id: 'itn_cur' }) } } });
    t.store.registerSlice('booking', { initial: { current: { id: 'bkg_cur' } } });
    const cart = { id: 'itn_other', status: 'active' };
    for (const [attempt, expected] of [
      [() => t.wallet.loyalty.earnPreview(cart), 'itineraryId:type'],
      [() => t.wallet.coupons.eligible(cart), 'itineraryId:type'],
      [() => t.wallet.coupons.validate('SAVE10', cart), 'itineraryId:type'],
      [() => t.wallet.vouchers.applicable(cart), 'itineraryId:type'],
      [() => t.wallet.loyalty.redeemOptions({ id: 'bkg_other' }), 'bookingId:type'],
    ]) {
      const error = await rejection(attempt);
      expect(error).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual([expected]);
    }
    expect(calls(t)).toEqual([]);
    expect(cart).toEqual({ id: 'itn_other', status: 'active' });
  });

  it('maps an unknown itinerary to NotFoundError and rejects a malformed answer', async () => {
    const t = setup();
    const missing = await rejection(() => t.wallet.loyalty.earnPreview('itn_missing'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.problem.code).toBe('NOT_FOUND');
    server.use(
      http.get(`${BASE}/v1/itineraries/:id/loyalty-preview`, () =>
        HttpResponse.json({ data: { points: 12 } })
      )
    );
    expect(await t.wallet.loyalty.earnPreview('itn_1')).toEqual({ points: 12, tierProgress: null });
    server.use(
      http.get(`${BASE}/v1/itineraries/:id/loyalty-preview`, () =>
        HttpResponse.json({ data: { points: 'many' } })
      )
    );
    expect((await rejection(() => t.wallet.loyalty.earnPreview('itn_1'))).code).toBe(
      'INVALID_RESPONSE'
    );
  });
});

describe('wallet.loyalty.redeemOptions', () => {
  it('answers how many points can pay for a booking', async () => {
    const t = setup();
    expect(await t.wallet.loyalty.redeemOptions('bkg_1')).toEqual({
      maxPoints: 4000,
      value: INR('1000.00'),
      step: 100,
    });
    expect(calls(t)).toEqual(['GET /v1/bookings/bkg_1/loyalty-redeem-options']);
  });

  it('defaults to the current booking and needs one', async () => {
    const t = setup();
    const none = await rejection(() => t.wallet.loyalty.redeemOptions());
    expect(none).toBeInstanceOf(ValidationError);
    expect(paths(none)).toEqual(['bookingId:required']);
    expect(calls(t)).toEqual([]);

    t.store.registerSlice('booking', { initial: { current: { id: 'bkg_store' } } });
    await t.wallet.loyalty.redeemOptions();
    await t.wallet.loyalty.redeemOptions({ timeoutMs: 5000 });
    expect(calls(t)).toEqual([
      'GET /v1/bookings/bkg_store/loyalty-redeem-options',
      'GET /v1/bookings/bkg_store/loyalty-redeem-options',
    ]);
  });

  it('maps an unknown booking to NotFoundError and defaults a missing step to 1', async () => {
    const t = setup();
    expect(await rejection(() => t.wallet.loyalty.redeemOptions('bkg_missing'))).toBeInstanceOf(
      NotFoundError
    );
    server.use(
      http.get(`${BASE}/v1/bookings/:id/loyalty-redeem-options`, () =>
        HttpResponse.json({ data: { maxPoints: 40, value: INR('10') } })
      )
    );
    expect(await t.wallet.loyalty.redeemOptions('bkg_1')).toEqual({
      maxPoints: 40,
      value: INR('10.00'),
      step: 1,
    });
    server.use(
      http.get(`${BASE}/v1/bookings/:id/loyalty-redeem-options`, () =>
        HttpResponse.json({ data: { maxPoints: 40 } })
      )
    );
    expect((await rejection(() => t.wallet.loyalty.redeemOptions('bkg_1'))).code).toBe(
      'INVALID_RESPONSE'
    );
  });
});

// ── coupons ──────────────────────────────────────────────────────────────────────────────────────

describe('wallet.coupons', () => {
  it('eligible lists the coupons of a cart with their verdict', async () => {
    const t = setup();
    const coupons = await t.wallet.coupons.eligible('itn_1');
    expect(coupons.map((c) => [c.code, c.applicable])).toEqual([
      ['SAVE10', true],
      ['FLY500', true],
      ['WELCOME250', true],
      ['BIGTRIP2000', false],
    ]);
    expect(coupons[3]).toEqual({
      code: 'BIGTRIP2000',
      label: 'INR 2,000 off long trips',
      discount: 'INR 2,000 off',
      validUntil: '2027-12-31T23:59:59+05:30',
      conditions: 'On bookings of INR 50,000 or more',
      applicable: false,
      reason: 'The booking total is below INR 50000.00',
    });
    // a cart lookup is not the customer's coupon list
    expect(t.state()).toEqual(INITIAL);
  });

  it('eligible defaults to the current itinerary and needs one', async () => {
    const t = setup({ modules: { itinerary: { current: () => ({ id: 'itn_cur' }) } } });
    await t.wallet.coupons.eligible();
    await t.wallet.coupons.eligible({ headers: { 'X-Trace': 'abc' } });
    expect(calls(t)).toEqual([
      'GET /v1/itineraries/itn_cur/promos',
      'GET /v1/itineraries/itn_cur/promos',
    ]);
    const s = setup();
    expect(paths(await rejection(() => s.wallet.coupons.eligible()))).toEqual([
      'itineraryId:required',
    ]);
    expect(await rejection(() => s.wallet.coupons.eligible('itn_missing'))).toBeInstanceOf(
      NotFoundError
    );
  });

  it('does not start a guest login to find the current itinerary of an anonymous caller', async () => {
    let asked = 0;
    const t = setup({
      authenticated: false,
      modules: {
        itinerary: {
          current: () => {
            asked += 1;
            return { id: 'itn_cur' };
          },
        },
      },
    });
    // `itinerary.current` is a guest-level getter: calling it would need a session
    expect(paths(await rejection(() => t.wallet.coupons.eligible()))).toEqual([
      'itineraryId:required',
    ]);
    expect(asked).toBe(0);
    expect(t.emitted('auth:guest')).toEqual([]);
  });

  it('validate accepts SAVE10, alone or against a cart', async () => {
    const t = setup();
    const seen = spy('post', '/v1/promos/validate');
    expect(await t.wallet.coupons.validate(' SAVE10 ')).toEqual({
      code: 'SAVE10',
      label: '10% off flights',
      discount: '10% off, up to INR 1,500',
      validUntil: '2027-12-31T23:59:59+05:30',
      conditions: 'On bookings of INR 5,000 or more',
    });
    expect((await t.wallet.coupons.validate('SAVE10', 'itn_1')).applicable).toBe(true);
    const big = await t.wallet.coupons.validate('BIGTRIP2000', 'itn_1', {
      headers: { 'X-Trace': 'abc' },
    });
    expect(big).toMatchObject({ applicable: false, reason: expect.any(String) });
    expect(seen.map((r) => r.body)).toEqual([
      { code: 'SAVE10' },
      { code: 'SAVE10', itineraryId: 'itn_1' },
      { code: 'BIGTRIP2000', itineraryId: 'itn_1' },
    ]);
    expect(seen[2].headers['x-trace']).toBe('abc');
    expect(t.state()).toEqual(INITIAL);
  });

  it('validate uses the current itinerary when there is one', async () => {
    const t = setup({ modules: { itinerary: { current: () => ({ id: 'itn_cur' }) } } });
    const seen = spy('post', '/v1/promos/validate');
    expect((await t.wallet.coupons.validate('SAVE10')).applicable).toBe(true);
    await t.wallet.coupons.validate('SAVE10', { headers: { 'X-Trace': 'abc' } });
    await t.wallet.coupons.validate('SAVE10', 'itn_other');
    expect(seen.map((r) => r.body.itineraryId)).toEqual(['itn_cur', 'itn_cur', 'itn_other']);
    expect(seen[1].headers['x-trace']).toBe('abc');
  });

  it('validate maps BAD and an ended code to UnprocessableError', async () => {
    const t = setup();
    const bad = await rejection(() => t.wallet.coupons.validate('BAD'));
    expect(bad).toBeInstanceOf(UnprocessableError);
    expect(bad.code).toBe('PROMO_INVALID');
    expect(bad.status).toBe(422);
    expect(bad.problem).toMatchObject({
      type: 'https://api.ota.com/problems/promo-invalid',
      promoCode: 'BAD',
    });
    const ended = await rejection(() => t.wallet.coupons.validate('EXPIRED5'));
    expect(ended).toBeInstanceOf(UnprocessableError);
    expect(ended.code).toBe('PROMO_EXPIRED');
    expect(
      await rejection(() => t.wallet.coupons.validate('SAVE10', 'itn_missing'))
    ).toBeInstanceOf(NotFoundError);
  });

  it('validate checks the code and the itinerary id before any request', async () => {
    const t = setup();
    for (const code of [undefined, '', '   ', 5, 'A', 'has space', 'x'.repeat(33), 'né']) {
      const error = await rejection(() => t.wallet.coupons.validate(code));
      expect(error, String(code)).toBeInstanceOf(ValidationError);
      expect(error.issues.every((i) => i.path === 'code')).toBe(true);
    }
    expect(paths(await rejection(() => t.wallet.coupons.validate('SAVE10', 7n)))).toEqual([
      'itineraryId:type',
    ]);
    expect(calls(t)).toEqual([]);
  });

  it('mine loads the coupons of the account into wallet.coupons, every time', async () => {
    const t = setup();
    const mine = await t.wallet.coupons.mine();
    expect(mine.map((c) => c.code)).toEqual(['SAVE10', 'FLY500']);
    expect(mine[0]).not.toHaveProperty('applicable');
    expect(t.state()).toEqual({ ...INITIAL, coupons: mine });
    expect(Object.isFrozen(t.state().coupons)).toBe(true);
    expect(Object.isFrozen(t.state().coupons[0])).toBe(true);
    const stored = t.state().coupons;
    await t.wallet.coupons.mine({ headers: { 'X-Trace': 'abc' } });
    // nothing changed on the backend: the stored list is kept as it is
    expect(t.state().coupons).toBe(stored);
    t.db.collection('wallet.coupons').get('FLY500').mine = false;
    expect((await t.wallet.coupons.mine()).map((c) => c.code)).toEqual(['SAVE10']);
    expect(t.state().coupons.map((c) => c.code)).toEqual(['SAVE10']);
    expect(calls(t)).toEqual(['GET /v1/me/coupons', 'GET /v1/me/coupons', 'GET /v1/me/coupons']);
  });

  it('normalises coupons and skips rows without a code', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/me/coupons`, () =>
        HttpResponse.json({
          data: [
            { code: ' X1 ', validUntil: 5, applicable: 'yes', reason: 7 },
            { label: 'no code' },
            { code: 'X1', label: 'duplicate' },
            'X2',
          ],
        })
      ),
      http.post(`${BASE}/v1/promos/validate`, () =>
        HttpResponse.json({ data: { valid: true, coupon: { code: 'X9', discount: '9%' } } })
      )
    );
    expect(await t.wallet.coupons.mine()).toEqual([{ code: 'X1', label: 'X1', discount: '' }]);
    expect(await t.wallet.coupons.validate('X9')).toEqual({
      code: 'X9',
      label: 'X9',
      discount: '9%',
    });
    server.use(http.post(`${BASE}/v1/promos/validate`, () => HttpResponse.json({ data: {} })));
    expect((await rejection(() => t.wallet.coupons.validate('X9'))).code).toBe('INVALID_RESPONSE');
  });
});

// ── gift cards ───────────────────────────────────────────────────────────────────────────────────

describe('wallet.giftCards', () => {
  it('check values GC-100 at 100.00 INR and sends code and PIN without storing them', async () => {
    const t = setup();
    const seen = spy('post', '/v1/gift-cards/check');
    expect(await t.wallet.giftCards.check('GC-100')).toEqual({
      balance: INR('100.00'),
      expiresAt: '2027-12-31T23:59:59+05:30',
    });
    // codes are often typed in groups; a card without an expiry answers null
    expect(await t.wallet.giftCards.check(' gc-usd -50 ')).toEqual({
      balance: { amount: '50.00', currency: 'USD' },
      expiresAt: null,
    });
    expect((await t.wallet.giftCards.check('GC-PIN-250', { pin: ' 4321 ' })).balance).toEqual(
      INR('250.00')
    );
    expect(seen.map((r) => r.body)).toEqual([
      { code: 'GC-100' },
      { code: 'gc-usd-50' },
      { code: 'GC-PIN-250', pin: '4321' },
    ]);
    expect(t.state()).toEqual(INITIAL);
    expect(JSON.stringify(t.store.get('wallet'))).not.toContain('4321');
  });

  it('check maps a refused card to UnprocessableError', async () => {
    const t = setup();
    for (const [args, reason] of [
      [['GC-NOPE'], 'unknown'],
      [['GC-EXPIRED'], 'expired'],
      [['GC-PIN-250'], 'pin_required'],
      [['GC-PIN-250', { pin: '0000' }], 'pin_mismatch'],
    ]) {
      const error = await rejection(() => t.wallet.giftCards.check(...args));
      expect(error, reason).toBeInstanceOf(UnprocessableError);
      expect(error.code).toBe('GIFT_CARD_INVALID');
      expect(error.problem.reason).toBe(reason);
    }
  });

  it('check validates the code and the PIN before any request', async () => {
    const t = setup();
    const cases = [
      [[undefined], ['code:required']],
      [[''], ['code:required']],
      [['   '], ['code:required']],
      [[100], ['code:type']],
      [['GC'], ['code:format']],
      [['GC_100!'], ['code:format']],
      [['GC-100', { pin: 4321 }], ['pin:type']],
      [['GC-100', { pin: '12' }], ['pin:format']],
      [['GC-100', { pin: '12 34' }], ['pin:format']],
      [['GC-100', 'pin'], ['options:type']],
    ];
    for (const [args, expected] of cases) {
      const error = await rejection(() => t.wallet.giftCards.check(...args));
      expect(error, JSON.stringify(args)).toBeInstanceOf(ValidationError);
      expect(paths(error), JSON.stringify(args)).toEqual(expected);
    }
    expect(calls(t)).toEqual([]);
  });

  it('mine lists the linked cards', async () => {
    const t = setup();
    const cards = await t.wallet.giftCards.mine();
    expect(cards.map((c) => [c.code, c.status])).toEqual([
      ['GC-MINE-500', 'active'],
      ['GC-SPENT', 'redeemed'],
    ]);
    expect(cards[0].balance).toEqual(INR('500.00'));
    expect(t.state()).toEqual(INITIAL);
    server.use(http.get(`${BASE}/v1/me/gift-cards`, () => HttpResponse.json({ data: null })));
    expect((await rejection(() => t.wallet.giftCards.mine())).code).toBe('INVALID_RESPONSE');
  });

  it('redeemToWallet moves the card into the wallet, stores the balance and emits wallet:updated', async () => {
    const t = setup();
    await t.wallet.balance();
    const seen = spy('post', '/v1/me/gift-cards/redeem');
    const balance = await t.wallet.giftCards.redeemToWallet('GC-100');
    expect(balance.cash).toEqual(INR('1600.00'));
    expect(balance.promo).toEqual(INR('250.00'));
    expect(t.state().balance).toEqual(balance);
    expect(t.emitted('state:change').some((e) => e.payload.action === 'wallet/gift_card')).toBe(
      true
    );
    expect(t.emitted('wallet:updated')[1].payload).toMatchObject({
      reason: 'gift_card',
      balance: { cash: INR('1600.00') },
      previous: { cash: INR('1500.00') },
      credited: INR('100.00'),
    });
    expect(seen[0].body).toEqual({ code: 'GC-100' });
    expect(seen[0].headers['idempotency-key']).toBeTruthy();
    // the balance came with the answer: no read-back, and the store is fresh
    await t.wallet.balance();
    expect(calls(t)).toEqual(['GET /v1/me/wallet', 'POST /v1/me/gift-cards/redeem']);
    expect(JSON.stringify(t.state())).not.toContain('GC-100');
  });

  it('redeemToWallet is sent once per card: a repeat is recognised by its idempotency key', async () => {
    const t = setup();
    const seen = spy('post', '/v1/me/gift-cards/redeem');
    await t.wallet.giftCards.redeemToWallet('GC-100');
    await t.wallet.giftCards.redeemToWallet('GIFT500');
    // the same card again: the backend answers what it did, with the balance of today
    const again = await t.wallet.giftCards.redeemToWallet(' GC-100 ');
    expect(again.cash).toEqual(INR('2100.00'));
    expect(t.db.collection('wallet.transactions').size).toBe(10);
    const keys = seen.map((r) => r.headers['idempotency-key']);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe(keys[0]);
    expect(seen.map((r) => r.body.code)).toEqual(['GC-100', 'GIFT500', 'GC-100']);
    // a key of the caller wins
    await t.wallet.giftCards.redeemToWallet('GC-MINE-500', { idempotencyKey: 'my-key' });
    expect(seen[3].headers['idempotency-key']).toBe('my-key');
  });

  it('redeemToWallet keys its request without exposing the code, per client and per user', async () => {
    const t = setup();
    const other = setup();
    const seen = spy('post', '/v1/me/gift-cards/redeem');
    await t.wallet.giftCards.redeemToWallet('GC-100');
    const key = seen[0].headers['idempotency-key'];
    expect(key).toMatch(/^wallet-redeem-[a-z0-9]+$/);
    // a header is logged by proxies and servers: nobody can test candidate codes against this one
    expect(key).not.toBe(idempotencyKey('/v1/me/gift-cards/redeem', { code: 'GC-100' }));
    expect(key).not.toContain(hash({ code: 'GC-100' }));
    expect(key).not.toContain(hash('GC-100'));
    expect(key.toUpperCase()).not.toContain('GC-100');

    // another client, or another user of this one, never repeats the key of somebody else
    await Promise.allSettled([other.wallet.giftCards.redeemToWallet('GC-100')]);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    await Promise.allSettled([t.wallet.giftCards.redeemToWallet('GC-100')]);
    const keys = seen.map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);

    // an absent key of the caller does not switch the protection off
    await Promise.allSettled([
      t.wallet.giftCards.redeemToWallet('GIFT500', { idempotencyKey: undefined }),
    ]);
    expect(seen[3].headers['idempotency-key']).toMatch(/^wallet-redeem-/);
  });

  it('redeemToWallet does not read a balance back for a customer who is gone', async () => {
    for (const [leave, reason] of [
      [(t) => t.authenticateAs({ ...TEST_USER, id: 'u_other' }), 'session_changed'],
      [(t) => t.wallet.destroy(), 'destroyed'],
    ]) {
      const t = setup();
      const release = gatedPost('/v1/me/gift-cards/redeem', { credited: INR('100') });
      // the caller's own tag: neither the session change nor destroy() can abort the request
      const settled = rejection(() => t.wallet.giftCards.redeemToWallet('GC-100', { tag: 'mine' }));
      await until(() => t.http.inflight('mine') === 1);
      leave(t);
      release();
      const error = await settled;
      expect(error, reason).toBeInstanceOf(AbortError);
      expect(error.reason).toBe(reason);
      expect(calls(t), reason).toEqual(['POST /v1/me/gift-cards/redeem']);
      expect(t.state()).toEqual(INITIAL);
      expect(t.emitted('wallet:updated')).toEqual([]);
    }
  });

  it('redeemToWallet stops trusting the cached balance when its outcome is unknown', async () => {
    const t = setup();
    await t.wallet.balance();
    server.use(http.post(`${BASE}/v1/me/gift-cards/redeem`, () => HttpResponse.error()));
    const lost = await rejection(() => t.wallet.giftCards.redeemToWallet('GC-100', { retries: 0 }));
    expect(lost).toBeInstanceOf(NetworkError);
    // the card may have landed: the next read asks the backend
    await t.wallet.balance();
    expect(calls(t).filter((c) => c === 'GET /v1/me/wallet')).toHaveLength(2);

    // a refusal moved nothing: the store is still trusted
    server.resetHandlers();
    server.use(...createHandlers({ db: t.db, now: () => NOW }));
    expect(await rejection(() => t.wallet.giftCards.redeemToWallet('GC-NOPE'))).toBeInstanceOf(
      UnprocessableError
    );
    await t.wallet.balance();
    expect(calls(t).filter((c) => c === 'GET /v1/me/wallet')).toHaveLength(2);
    // "already redeemed" may be the echo of an attempt whose answer was lost
    expect(await rejection(() => t.wallet.giftCards.redeemToWallet('GC-SPENT'))).toBeInstanceOf(
      ConflictError
    );
    await t.wallet.balance();
    expect(calls(t).filter((c) => c === 'GET /v1/me/wallet')).toHaveLength(3);
  });

  it('redeemToWallet reads the balance back when the backend does not send it', async () => {
    const t = setup();
    server.use(
      http.post(`${BASE}/v1/me/gift-cards/redeem`, () =>
        HttpResponse.json({ data: { credited: INR('100') } })
      )
    );
    const balance = await t.wallet.giftCards.redeemToWallet('GC-100');
    expect(balance).toEqual(balanceFixture);
    expect(calls(t)).toEqual(['POST /v1/me/gift-cards/redeem', 'GET /v1/me/wallet']);
    expect(t.emitted('wallet:updated')[0].payload).toMatchObject({
      reason: 'gift_card',
      previous: null,
      credited: INR('100.00'),
    });
    server.use(
      http.post(`${BASE}/v1/me/gift-cards/redeem`, () => new HttpResponse(null, { status: 204 }))
    );
    expect(await t.wallet.giftCards.redeemToWallet('GC-100')).toEqual(balanceFixture);
    // the balance itself is an answer too
    server.use(
      http.post(`${BASE}/v1/me/gift-cards/redeem`, () =>
        HttpResponse.json({ data: { cash: INR('7'), promo: INR('1'), expiring: [] } })
      )
    );
    expect(await t.wallet.giftCards.redeemToWallet('GC-100')).toEqual({
      cash: INR('7.00'),
      promo: INR('1.00'),
      expiring: [],
    });
  });

  it('redeemToWallet validates the code and maps the refusals of the backend', async () => {
    const t = setup();
    expect(paths(await rejection(() => t.wallet.giftCards.redeemToWallet()))).toEqual([
      'code:required',
    ]);
    expect(paths(await rejection(() => t.wallet.giftCards.redeemToWallet('!')))).toEqual([
      'code:format',
    ]);
    expect(calls(t)).toEqual([]);

    const spent = await rejection(() => t.wallet.giftCards.redeemToWallet('GC-SPENT'));
    expect(spent).toBeInstanceOf(ConflictError);
    expect(spent.problem.reason).toBe('redeemed');
    const foreign = await rejection(() => t.wallet.giftCards.redeemToWallet('GC-USD-50'));
    expect(foreign).toBeInstanceOf(UnprocessableError);
    expect(foreign.code).toBe('GIFT_CARD_INVALID');
    expect(t.state()).toEqual(INITIAL);
    expect(t.emitted('wallet:updated')).toEqual([]);
  });
});

// ── vouchers ─────────────────────────────────────────────────────────────────────────────────────

describe('wallet.vouchers', () => {
  it('list loads the vouchers once into wallet.vouchers, fresh refetches', async () => {
    const t = setup();
    const list = await t.wallet.vouchers.list();
    expect(list).toEqual(vouchersFixture);
    expect(t.state()).toEqual({ ...INITIAL, vouchers: vouchersFixture });
    expect(Object.isFrozen(t.state().vouchers)).toBe(true);
    list[0].remaining.amount = '0.00';
    expect(await t.wallet.vouchers.list()).toEqual(vouchersFixture);
    expect(calls(t)).toEqual(['GET /v1/me/vouchers']);

    t.db.collection('wallet.vouchers').delete('vch_expired');
    expect(await t.wallet.vouchers.list({ fresh: true })).toHaveLength(3);
    expect(t.state().vouchers).toHaveLength(3);
    expect(paths(await rejection(() => t.wallet.vouchers.list([])))).toEqual(['options:type']);
  });

  it('list normalises vouchers and skips rows without an id or a value', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/me/vouchers`, () =>
        HttpResponse.json({
          data: {
            items: [
              { id: 'v1', amount: INR('50'), expiresAt: '2027-01-01T00:00:00Z', source: 'refund' },
              { id: 'v2' },
              { code: 'NOID', amount: INR('5') },
            ],
          },
        })
      )
    );
    expect(await t.wallet.vouchers.list()).toEqual([
      {
        id: 'v1',
        code: 'v1',
        amount: INR('50.00'),
        remaining: INR('50.00'),
        expiresAt: '2027-01-01T00:00:00Z',
        source: 'refund',
      },
    ]);
    server.use(http.get(`${BASE}/v1/me/vouchers`, () => HttpResponse.json({ data: {} })));
    expect((await rejection(() => t.wallet.vouchers.list({ fresh: true }))).code).toBe(
      'INVALID_RESPONSE'
    );
  });

  it('applicable lists the vouchers a cart can use and refreshes the ones the store holds', async () => {
    const t = setup({ modules: { itinerary: { current: () => ({ id: 'itn_cur' }) } } });
    // nothing loaded yet: a partial list never passes for the whole one
    expect((await t.wallet.vouchers.applicable('itn_1')).map((v) => v.id)).toEqual([
      'vch_100',
      'vch_refund_1',
    ]);
    expect(t.state().vouchers).toBeNull();

    await t.wallet.vouchers.list();
    const before = t.state().vouchers;
    await t.wallet.vouchers.applicable();
    expect(t.state().vouchers).toBe(before);

    t.db.collection('wallet.vouchers').get('vch_100').remaining = INR('40.00');
    const usable = await t.wallet.vouchers.applicable({ headers: { 'X-Trace': 'abc' } });
    expect(usable[0].remaining).toEqual(INR('40.00'));
    const after = t.state().vouchers;
    expect(after.map((v) => v.id)).toEqual(before.map((v) => v.id));
    expect(after[0].remaining).toEqual(INR('40.00'));
    expect(after[1]).toBe(before[1]);
    expect(after[3]).toBe(before[3]);
    expect(calls(t)).toEqual([
      'GET /v1/itineraries/itn_1/vouchers',
      'GET /v1/me/vouchers',
      'GET /v1/itineraries/itn_cur/vouchers',
      'GET /v1/itineraries/itn_cur/vouchers',
    ]);
  });

  it('applicable needs an itinerary and maps an unknown one', async () => {
    const t = setup();
    expect(paths(await rejection(() => t.wallet.vouchers.applicable()))).toEqual([
      'itineraryId:required',
    ]);
    expect(calls(t)).toEqual([]);
    expect(await rejection(() => t.wallet.vouchers.applicable('itn_missing'))).toBeInstanceOf(
      NotFoundError
    );
  });
});

// ── referrals ────────────────────────────────────────────────────────────────────────────────────

describe('wallet.referrals', () => {
  it('code and stats answer the programme of the customer', async () => {
    const t = setup();
    expect(await t.wallet.referrals.code()).toEqual({
      code: 'TESTFLY25',
      url: 'https://www.ota.com/invite/TESTFLY25',
      reward: INR('500.00'),
    });
    expect(await t.wallet.referrals.stats({ headers: { 'X-Trace': 'abc' } })).toEqual({
      invited: 5,
      joined: 2,
      earned: INR('1000.00'),
    });
    expect(calls(t)).toEqual(['GET /v1/me/referrals', 'GET /v1/me/referrals/stats']);
    expect(t.state()).toEqual(INITIAL);
  });

  it('normalises the answers and rejects malformed ones', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/me/referrals`, () =>
        HttpResponse.json({ data: { code: ' ABC ', url: 7, reward: 'A free lounge visit' } })
      ),
      http.get(`${BASE}/v1/me/referrals/stats`, () =>
        HttpResponse.json({ data: { joined: 1.9, earned: INR('5') } })
      )
    );
    expect(await t.wallet.referrals.code()).toEqual({ code: 'ABC', reward: 'A free lounge visit' });
    expect(await t.wallet.referrals.stats()).toEqual({
      invited: 0,
      joined: 1,
      earned: INR('5.00'),
    });
    server.use(
      http.get(`${BASE}/v1/me/referrals`, () => HttpResponse.json({ data: {} })),
      http.get(`${BASE}/v1/me/referrals/stats`, () => HttpResponse.json({ data: { invited: 1 } }))
    );
    expect((await rejection(() => t.wallet.referrals.code())).code).toBe('INVALID_RESPONSE');
    expect((await rejection(() => t.wallet.referrals.stats())).code).toBe('INVALID_RESPONSE');
  });

  it('apply enters a friend’s code once; the cached balance is read again afterwards', async () => {
    const t = setup();
    await t.wallet.balance();
    const seen = spy('post', '/v1/me/referrals/apply');
    await expect(t.wallet.referrals.apply(' friend50 ')).resolves.toBeUndefined();
    expect(seen[0].body).toEqual({ code: 'friend50' });
    expect(seen[0].headers['idempotency-key']).toBeTruthy();
    // the welcome credit landed on the backend: the next read does not trust the store
    expect((await t.wallet.balance()).promo).toEqual(INR('500.00'));
    expect(calls(t)).toEqual([
      'GET /v1/me/wallet',
      'POST /v1/me/referrals/apply',
      'GET /v1/me/wallet',
    ]);

    const second = await rejection(() => t.wallet.referrals.apply('ROHAN2026'));
    expect(second).toBeInstanceOf(ConflictError);
    expect(second.problem.reason).toBe('already_applied');
    // a conflict may be the echo of an earlier attempt: the balance is read again
    await t.wallet.balance();
    expect(calls(t).filter((c) => c === 'GET /v1/me/wallet')).toHaveLength(3);
  });

  it('apply keys its request per client and per user, not by the code alone', async () => {
    const t = setup();
    const seen = spy('post', '/v1/me/referrals/apply');
    await Promise.allSettled([t.wallet.referrals.apply('FRIEND50')]);
    await Promise.allSettled([t.wallet.referrals.apply('friend50')]);
    await Promise.allSettled([t.wallet.referrals.apply('FRIEND50')]);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    // a code is shared by design: the same one entered by another customer is another request
    await Promise.allSettled([t.wallet.referrals.apply('FRIEND50')]);
    await Promise.allSettled([t.wallet.referrals.apply('FRIEND50', { idempotencyKey: 'mine' })]);
    const keys = seen.map((r) => r.headers['idempotency-key']);
    expect(keys[0]).toMatch(/^wallet-referral-[a-z0-9]+$/);
    expect(keys[0]).not.toBe(idempotencyKey('/v1/me/referrals/apply', { code: 'FRIEND50' }));
    expect(keys[2]).toBe(keys[0]);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[3]).not.toBe(keys[0]);
    expect(keys[4]).toBe('mine');
  });

  it('apply validates the code and maps the refusals of the backend', async () => {
    const t = setup();
    const cases = [
      [undefined, ['code:required']],
      ['', ['code:required']],
      [42, ['code:type']],
      ['ab', ['code:format']],
      ['not/a/code', ['code:format']],
    ];
    for (const [code, expected] of cases) {
      const error = await rejection(() => t.wallet.referrals.apply(code));
      expect(error, String(code)).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual(expected);
    }
    expect(calls(t)).toEqual([]);

    const own = await rejection(() => t.wallet.referrals.apply('TESTFLY25'));
    expect(own).toBeInstanceOf(UnprocessableError);
    expect(own.code).toBe('REFERRAL_INVALID');
    expect(own.problem.reason).toBe('own_code');
    const unknown = await rejection(() => t.wallet.referrals.apply('NOBODY'));
    expect(unknown).toBeInstanceOf(UnprocessableError);
    expect(unknown.problem.reason).toBe('unknown');
  });
});

// ── freshness ────────────────────────────────────────────────────────────────────────────────────

describe('cached reads', () => {
  it('stop trusting the store after a payment, a cancellation or a refund update', async () => {
    const t = setup();
    const readAll = async () => {
      await t.wallet.balance();
      await t.wallet.loyalty.status();
      await t.wallet.vouchers.list();
    };
    await readAll();
    await readAll();
    expect(calls(t)).toHaveLength(3);
    for (const [n, event] of [
      'payment:succeeded',
      'trip:cancelled',
      'trip:refundUpdated',
    ].entries()) {
      t.events.emit(event, {});
      // the state is kept until the fresh answer arrives
      expect(t.state().balance).toEqual(balanceFixture);
      await readAll();
      expect(calls(t), event).toHaveLength(3 * (n + 2));
    }
    // other events leave the cache alone
    t.events.emit('booking:created', {});
    await readAll();
    expect(calls(t)).toHaveLength(12);
  });

  it('stop trusting the store when the payments package reserves credits on a booking', async () => {
    const t = setup();
    await t.wallet.balance();
    await t.wallet.loyalty.status();
    // what payments.credits.apply emits: the same event name, another payload
    t.events.emit('wallet:updated', { bookingId: 'bkg_1', reserved: [], quote: null });
    t.db.collection('wallet.balance').get('me').cash = INR('500.00');
    expect((await t.wallet.balance()).cash).toEqual(INR('500.00'));
    await t.wallet.loyalty.status();
    expect(calls(t)).toHaveLength(4);
    // the announcement of the new balance is this module's own: the store is trusted again
    expect(t.emitted('wallet:updated')).toHaveLength(3);
    await t.wallet.balance();
    await t.wallet.loyalty.status();
    expect(calls(t)).toHaveLength(4);
  });
});

// ── order of answers ─────────────────────────────────────────────────────────────────────────────

describe('order of answers', () => {
  const OTHER = { ...TEST_USER, id: 'u_other' };

  it('a read that started before a gift card landed never puts the old balance back', async () => {
    const t = setup();
    const release = gated('/v1/me/wallet', balanceFixture);
    const early = t.wallet.balance();
    await until(() => t.http.inflight('wallet') === 1);
    const redeemed = await t.wallet.giftCards.redeemToWallet('GC-100');
    expect(redeemed.cash).toEqual(INR('1600.00'));
    release();
    // the caller gets the answer of its own request; the store keeps the newer balance
    expect((await early).cash).toEqual(INR('1500.00'));
    expect(t.state().balance.cash).toEqual(INR('1600.00'));
    expect(t.emitted('wallet:updated').map((e) => e.payload.reason)).toEqual(['gift_card']);
    // … which is still trusted
    expect((await t.wallet.balance()).cash).toEqual(INR('1600.00'));
    expect(calls(t).sort()).toEqual(['GET /v1/me/wallet', 'POST /v1/me/gift-cards/redeem']);
  });

  it('the newest balance read wins, whatever the order of arrival', async () => {
    const t = setup();
    const older = { ...balanceFixture, cash: INR('1.00') };
    const newer = { ...balanceFixture, cash: INR('2.00') };
    const stage = staged('/v1/me/wallet', [older, newer]);
    const first = t.wallet.balance({ fresh: true });
    await until(() => stage.count() === 1);
    // a fresh read is a request of its own, never the answer of one already in flight
    const second = t.wallet.balance({ fresh: true });
    await until(() => stage.count() === 2);
    stage.release[1]();
    expect((await second).cash).toEqual(INR('2.00'));
    expect(t.state().balance.cash).toEqual(INR('2.00'));
    stage.release[0]();
    expect((await first).cash).toEqual(INR('1.00'));
    expect(t.state().balance.cash).toEqual(INR('2.00'));
    expect(t.emitted('wallet:updated')).toHaveLength(1);
    // the store holds the answer of the newest request and trusts it
    await t.wallet.balance();
    expect(stage.count()).toBe(2);
  });

  it('holds for the loyalty status, the vouchers and the coupons too', async () => {
    const cases = [
      [
        '/v1/me/loyalty',
        (t, options) => t.wallet.loyalty.status(options),
        { ...loyaltyFixture, points: 1 },
        { ...loyaltyFixture, points: 2 },
        (t) => t.state().loyalty.points,
      ],
      [
        '/v1/me/vouchers',
        (t, options) => t.wallet.vouchers.list(options),
        [{ ...vouchersFixture[0], remaining: INR('1.00') }],
        [{ ...vouchersFixture[0], remaining: INR('2.00') }],
        (t) => Number(t.state().vouchers[0].remaining.amount),
      ],
      [
        '/v1/me/coupons',
        (t) => t.wallet.coupons.mine(),
        [{ code: 'OLD1', label: 'old', discount: '1%' }],
        [{ code: 'NEW2', label: 'new', discount: '2%' }],
        (t) => (t.state().coupons[0].code === 'NEW2' ? 2 : 1),
      ],
    ];
    for (const [path, read, older, newer, stored] of cases) {
      const t = setup();
      const stage = staged(path, [older, newer]);
      const first = read(t, { fresh: true });
      await until(() => stage.count() === 1);
      const second = read(t, { fresh: true });
      await until(() => stage.count() === 2);
      stage.release[1]();
      await second;
      expect(stored(t), path).toBe(2);
      stage.release[0]();
      await first;
      expect(stored(t), path).toBe(2);
    }
  });

  it('an answer that was in flight when a payment succeeded is stored but not trusted', async () => {
    const t = setup();
    const release = gated('/v1/me/wallet', balanceFixture);
    const pending = t.wallet.balance();
    await until(() => t.http.inflight('wallet') === 1);
    t.events.emit('payment:succeeded', {});
    release();
    await pending;
    // it is the best the store knows, but it may predate the payment
    expect(t.state().balance).toEqual(balanceFixture);
    await t.wallet.balance();
    expect(calls(t)).toEqual(['GET /v1/me/wallet', 'GET /v1/me/wallet']);
    // the read that started after the payment is trusted
    await t.wallet.balance();
    expect(calls(t)).toHaveLength(2);
  });

  it('a balance read that started before a referral was applied is not stored', async () => {
    const t = setup();
    const release = gated('/v1/me/wallet', balanceFixture);
    const pending = t.wallet.balance();
    await until(() => t.http.inflight('wallet') === 1);
    await t.wallet.referrals.apply('FRIEND50');
    release();
    expect((await pending).promo).toEqual(INR('250.00'));
    // it may predate the welcome credit
    expect(t.state().balance).toBeNull();
    expect(t.emitted('wallet:updated')).toEqual([]);
    await t.wallet.balance();
    expect(calls(t).filter((c) => c === 'GET /v1/me/wallet')).toHaveLength(2);
  });

  it('an applicable answer older than the stored voucher list does not patch it', async () => {
    const t = setup();
    await t.wallet.vouchers.list();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    server.use(
      http.get(`${BASE}/v1/itineraries/:id/vouchers`, async () => {
        await gate;
        return HttpResponse.json({ data: [{ ...vouchersFixture[0], remaining: INR('40.00') }] });
      })
    );
    const pending = t.wallet.vouchers.applicable('itn_1');
    await until(() => t.http.inflight('wallet') === 1);
    await t.wallet.vouchers.list({ fresh: true });
    const stored = t.state().vouchers;
    release();
    expect((await pending)[0].remaining).toEqual(INR('40.00'));
    expect(t.state().vouchers).toBe(stored);
    expect(stored[0].remaining).toEqual(INR('100.00'));
  });

  it('never answers one user from the HTTP cache or from the request of another', async () => {
    const t = setup();
    // a caller cannot opt a balance into the storage-backed HTTP cache
    const cached = { cache: { ttlMs: 60 * MINUTE_MS } };
    await t.wallet.balance({}, cached);
    await t.wallet.loyalty.status({}, cached);
    await t.wallet.giftCards.check('GC-100', {}, cached);
    t.db.collection('wallet.balance').get('me').cash = INR('99.00');
    t.authenticateAs(OTHER);
    expect((await t.wallet.balance({}, cached)).cash).toEqual(INR('99.00'));
    expect((await t.wallet.giftCards.check('GC-100', {}, cached)).balance).toEqual(INR('100.00'));
    expect(t.emitted('http:request').some((e) => e.payload.fromCache)).toBe(false);
    expect(calls(t)).toHaveLength(5);
    expect(t.storage.keys().filter((key) => key.includes('cache'))).toEqual([]);

    // a request the session change could not abort (the caller's own tag) is not joined either
    const s = setup();
    const theirs = { ...balanceFixture, cash: INR('1.00') };
    const mine = { ...balanceFixture, cash: INR('2.00') };
    const stage = staged('/v1/me/wallet', [theirs, mine]);
    const first = s.wallet.balance({}, { tag: 'mine', dedupe: true });
    await until(() => stage.count() === 1);
    s.authenticateAs(OTHER);
    const second = s.wallet.balance({}, { dedupe: true });
    await until(() => stage.count() === 2);
    stage.release[1]();
    expect((await second).cash).toEqual(INR('2.00'));
    stage.release[0]();
    expect((await first).cash).toEqual(INR('1.00'));
    expect(s.state().balance.cash).toEqual(INR('2.00'));
    expect(s.emitted('wallet:updated')).toHaveLength(1);
  });
});

// ── session changes ──────────────────────────────────────────────────────────────────────────────

describe('session changes', () => {
  it('drops everything when another user signs in', async () => {
    const t = setup();
    await t.wallet.balance();
    await t.wallet.loyalty.status();
    await t.wallet.vouchers.list();
    await t.wallet.coupons.mine();
    // the same user again: nothing changes
    t.authenticateAs(TEST_USER);
    expect(t.state().balance).toEqual(balanceFixture);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(t.state()).toEqual(INITIAL);
    await t.wallet.balance();
    expect(calls(t).filter((c) => c === 'GET /v1/me/wallet')).toHaveLength(2);
  });

  it('starts from an empty slice: what an earlier module left there belongs to nobody known', async () => {
    const t = setup();
    await t.wallet.balance();
    await t.wallet.vouchers.list();
    t.wallet.destroy();
    // nobody listens any more: the data of the first user stays in the store
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(t.state().balance).toEqual(balanceFixture);
    const next = createWalletModule(t.ctx);
    try {
      expect(t.state()).toEqual(INITIAL);
      await next.balance();
      expect(t.emitted('wallet:updated').pop().payload.previous).toBeNull();
    } finally {
      next.destroy();
    }
  });

  it('drops everything when the session ends', async () => {
    const t = setup();
    await t.wallet.balance();
    t.auth.clearTokens();
    expect(t.state()).toEqual(INITIAL);
    expect(await rejection(() => t.wallet.balance())).toBeInstanceOf(AuthError);
  });

  it('aborts a request of the previous user and keeps its answer out of the store', async () => {
    const t = setup();
    const release = gated('/v1/me/wallet', balanceFixture);
    const pending = t.wallet.balance();
    const settled = rejection(() => pending);
    await until(() => t.http.inflight('wallet') === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    release();
    expect(await settled).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toEqual(INITIAL);
    expect(t.emitted('wallet:updated')).toEqual([]);
  });

  it('keeps a late answer out of the store even when the request could not be aborted', async () => {
    const t = setup();
    // the session changes in the very tick the requests are issued, before they are in flight
    const pending = [
      t.wallet.giftCards.redeemToWallet('GC-100'),
      t.wallet.coupons.mine(),
      t.wallet.loyalty.status(),
      t.wallet.vouchers.list(),
    ];
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    await Promise.allSettled(pending);
    expect(t.state()).toEqual(INITIAL);
    expect(t.emitted('wallet:updated')).toEqual([]);
  });

  it('does not abort a guest-ok lookup when the user changes', async () => {
    const t = setup();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`${BASE}/v1/gift-cards/check`, async () => {
        await gate;
        return HttpResponse.json({ data: { balance: INR('100.00'), expiresAt: null } });
      })
    );
    const pending = t.wallet.giftCards.check('GC-100');
    await until(() => t.http.inflight('wallet.lookup') === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    release();
    expect((await pending).balance).toEqual(INR('100.00'));
  });
});

// ── inside a client ──────────────────────────────────────────────────────────────────────────────

describe('inside a client', () => {
  it('is exposed as client.wallet, follows login / logout and is destroyed with the client', async () => {
    server.use(
      ...createHandlers({ now: () => NOW }),
      http.post(`${BASE}/v1/auth/logout`, () => new HttpResponse(null, { status: 204 }))
    );
    const client = createTestClient({ modules: { wallet: createWalletModule }, isolate: true });
    try {
      expect(await rejection(() => client.wallet.balance())).toBeInstanceOf(AuthError);
      expect((await client.wallet.giftCards.check('GC-100')).balance).toEqual(INR('100.00'));
      client.auth.setTokens({
        accessToken: 'acc_client',
        refreshToken: 'ref_client',
        user: TEST_USER,
      });
      expect((await client.wallet.balance()).cash).toEqual(INR('1500.00'));
      expect((await client.wallet.vouchers.list()).length).toBe(4);
      expect(client.store.get('wallet.balance.cash')).toEqual(INR('1500.00'));

      await client.auth.logout();
      expect(client.store.get('wallet')).toEqual(INITIAL);
      expect(await rejection(() => client.wallet.balance())).toBeInstanceOf(AuthError);
    } finally {
      client.destroy();
    }
    // the client destroyed the module: nothing works any more
    expect(await rejection(() => client.wallet.giftCards.check('GC-100'))).toBeInstanceOf(
      AbortError
    );
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('destroy', () => {
  it('removes its listeners, starts no timer and refuses further work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const t = setup({ inProcess: true });
    const events = [
      'auth:login',
      'auth:logout',
      'auth:expired',
      'payment:succeeded',
      'trip:cancelled',
      'trip:refundUpdated',
      'wallet:updated',
    ];
    const before = Object.fromEntries(events.map((e) => [e, t.events.listenerCount(e)]));
    for (const event of events) expect(before[event], event).toBeGreaterThan(0);

    await t.wallet.balance();
    await t.wallet.transactions({ limit: 2 });
    await t.wallet.loyalty.status();
    await t.wallet.giftCards.redeemToWallet('GC-100');
    // the module keeps no timer of its own between calls (no poller, no expiry watcher)
    expect(vi.getTimerCount()).toBe(0);

    t.wallet.destroy();
    t.wallet.destroy();
    for (const event of events)
      expect(t.events.listenerCount(event), event).toBe(before[event] - 1);
    const snapshot = t.state();
    for (const attempt of [
      () => t.wallet.balance({ fresh: true }),
      () => t.wallet.transactions(),
      () => t.wallet.loyalty.earnPreview('itn_1'),
      () => t.wallet.coupons.validate('SAVE10'),
      () => t.wallet.giftCards.check('GC-100'),
      () => t.wallet.giftCards.redeemToWallet('GIFT500'),
      () => t.wallet.vouchers.list(),
      () => t.wallet.referrals.apply('FRIEND50'),
    ]) {
      expect(await rejection(attempt)).toBeInstanceOf(AbortError);
    }
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    t.events.emit('payment:succeeded', {});
    expect(t.state()).toBe(snapshot);

    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a late answer out of the store when the request could not be aborted', async () => {
    const t = setup();
    const release = gated('/v1/me/wallet', balanceFixture);
    // the caller's own tag: destroy() does not know this request
    const pending = t.wallet.balance({}, { tag: 'mine' });
    await until(() => t.http.inflight('mine') === 1);
    t.wallet.destroy();
    release();
    await Promise.allSettled([pending]);
    expect(t.state()).toEqual(INITIAL);
    expect(t.emitted('wallet:updated')).toEqual([]);
    expect(t.emitted('state:change').filter((e) => e.payload.slice === 'wallet')).toHaveLength(1);
  });

  it('aborts what is in flight', async () => {
    const t = setup();
    const releaseBalance = gated('/v1/me/wallet', balanceFixture);
    const releasePromos = gated('/v1/itineraries/itn_1/promos', []);
    const balance = rejection(() => t.wallet.balance());
    const promos = rejection(() => t.wallet.coupons.eligible('itn_1'));
    await until(() => t.http.inflight('wallet') === 1 && t.http.inflight('wallet.lookup') === 1);
    t.wallet.destroy();
    releaseBalance();
    releasePromos();
    expect(await balance).toBeInstanceOf(AbortError);
    expect(await promos).toBeInstanceOf(AbortError);
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toEqual(INITIAL);
    expect(t.emitted('wallet:updated')).toEqual([]);
  });
});
