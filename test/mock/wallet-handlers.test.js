// Tests for src/mock/handlers/wallet.js: every route of the in-memory wallet backend answers with
// the shapes of src/types.js ({ data, meta? } envelopes or 204 on success, RFC 9457 problem
// documents on failure), the wallet is stateful and shared through options.db (records, replays,
// request ids and the clock), the fixtures add up and the documented error scenarios can be
// selected. Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in
// between).
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/wallet.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { add, money, subtract } from '../../src/utils/money.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures/wallet');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const INR = (amount) => ({ amount, currency: 'INR' });

/**
 * One request against the mock backend.
 * @param {string} method @param {string} path
 * @param {{ body?: unknown, headers?: Record<string, string>, auth?: boolean, base?: string }} [options]
 */
async function call(method, path, options = {}) {
  const { body, headers = {}, auth = true, base = BASE } = options;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(auth ? { Authorization: 'Bearer acc_test' } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

// ── shape checks ─────────────────────────────────────────────────────────────────────────────────

function expectMoney(m) {
  expect(Object.keys(m).sort()).toEqual(['amount', 'currency']);
  expect(m.amount).toMatch(/^\d+\.\d{2}$/);
  expect(m.currency).toMatch(/^[A-Z]{3}$/);
}

function expectBalance(balance) {
  expectMoney(balance.cash);
  expectMoney(balance.promo);
  expect(Array.isArray(balance.expiring)).toBe(true);
  for (const row of balance.expiring) {
    expectMoney(row.amount);
    expect(row.at).toMatch(ISO);
  }
}

function expectWalletTxn(txn) {
  expect(typeof txn.id).toBe('string');
  expect(['credit', 'debit']).toContain(txn.type);
  expect(['cash', 'promo']).toContain(txn.bucket);
  expectMoney(txn.amount);
  expectMoney(txn.balanceAfter);
  expect(typeof txn.description).toBe('string');
  expect(typeof txn.source).toBe('string');
  expect(txn.createdAt).toMatch(ISO);
  if (txn.expiresAt !== undefined) expect(txn.expiresAt).toMatch(ISO);
}

function expectLoyaltyStatus(status) {
  expect(typeof status.tier).toBe('string');
  expect(Number.isInteger(status.points)).toBe(true);
  expectMoney(status.pointsValue);
  expect(typeof status.nextTier.name).toBe('string');
  expect(Number.isInteger(status.nextTier.pointsNeeded)).toBe(true);
  expect(status.benefits.length).toBeGreaterThan(0);
  for (const benefit of status.benefits) expect(typeof benefit).toBe('string');
}

function expectLoyaltyTxn(txn) {
  expect(typeof txn.id).toBe('string');
  expect(['earn', 'redeem', 'expire', 'adjust']).toContain(txn.type);
  expect(Number.isInteger(txn.points) && txn.points >= 0).toBe(true);
  expect(typeof txn.description).toBe('string');
  expect(txn.createdAt).toMatch(ISO);
}

const COUPON_KEYS = [
  'applicable',
  'code',
  'conditions',
  'discount',
  'label',
  'reason',
  'validUntil',
];

function expectCoupon(coupon) {
  // nothing of the catalogue's bookkeeping (`rule`, `mine`) leaks into a Coupon
  for (const key of Object.keys(coupon)) expect(COUPON_KEYS).toContain(key);
  expect(typeof coupon.code).toBe('string');
  expect(typeof coupon.label).toBe('string');
  expect(typeof coupon.discount).toBe('string');
  if (coupon.validUntil !== undefined) expect(coupon.validUntil).toMatch(ISO);
  if (coupon.applicable !== undefined) expect(typeof coupon.applicable).toBe('boolean');
  if (coupon.applicable === false) expect(typeof coupon.reason).toBe('string');
}

function expectVoucher(voucher) {
  expect(typeof voucher.id).toBe('string');
  expect(typeof voucher.code).toBe('string');
  expectMoney(voucher.amount);
  expectMoney(voucher.remaining);
  expect(voucher.expiresAt).toMatch(ISO);
  expect(typeof voucher.source).toBe('string');
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  expect(res.json).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    status,
    code,
  });
  expect(typeof res.json.title).toBe('string');
  expect(typeof res.json.detail).toBe('string');
  expect(typeof res.json.requestId).toBe('string');
  expect(res.headers.get('x-request-id')).toBe(res.json.requestId);
}

/** Every page of a cursor-paged route, as `{ pages, items }`. */
async function allPages(path, limit) {
  const pages = [];
  let cursor;
  for (let guard = 0; guard < 20; guard++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await call(
      'GET',
      `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    );
    expect(res.status).toBe(200);
    pages.push(res.json);
    if (!res.json.meta.hasMore) break;
    cursor = res.json.meta.cursor;
  }
  return { pages, items: pages.flatMap((p) => p.data) };
}

let db;

beforeEach(() => {
  db = createMockDb({ now: () => NOW });
  server.use(...createHandlers({ db, now: () => NOW, sharedRoutes: true }));
});

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

describe('fixtures', () => {
  it('add up: the movements explain the balance, the points history explains the status', () => {
    const balance = fixture('balance.json');
    expectBalance(balance);
    const totals = { cash: money('0', 'INR'), promo: money('0', 'INR') };
    // oldest first
    for (const txn of fixture('transactions.json').reverse()) {
      expectWalletTxn(txn);
      totals[txn.bucket] =
        txn.type === 'credit'
          ? add(totals[txn.bucket], txn.amount)
          : subtract(totals[txn.bucket], txn.amount);
      expect(txn.balanceAfter, txn.id).toEqual(totals[txn.bucket]);
    }
    expect(totals).toEqual({ cash: balance.cash, promo: balance.promo });
    expect(balance.expiring.reduce((sum, e) => add(sum, e.amount), money('0', 'INR'))).toEqual(
      balance.promo
    );

    const status = fixture('loyalty.json');
    expectLoyaltyStatus(status);
    let points = 0;
    for (const txn of fixture('loyalty-history.json').reverse()) {
      expectLoyaltyTxn(txn);
      points += txn.type === 'earn' ? txn.points : -txn.points;
      expect(txn.balanceAfter, txn.id).toBe(points);
    }
    expect(points).toBe(status.points);
    // 0.25 a point, the default of the handlers
    expect(status.pointsValue).toEqual(INR('1000.00'));
  });

  it('are listed newest first and carry the documented codes', () => {
    for (const name of ['transactions.json', 'loyalty-history.json']) {
      const times = fixture(name).map((row) => Date.parse(row.createdAt));
      expect(times, name).toEqual([...times].sort((a, b) => b - a));
    }
    const coupons = fixture('coupons.json');
    expect(coupons.map((c) => c.code)).toContain('SAVE10');
    expect(coupons.map((c) => c.code)).not.toContain('BAD');
    const gift = fixture('gift-cards.json').find((g) => g.code === 'GC-100');
    expect(gift.balance).toEqual(INR('100.00'));
    for (const voucher of fixture('vouchers.json')) expectVoucher(voucher);
    const referrals = fixture('referrals.json');
    expectMoney(referrals.reward);
    expectMoney(referrals.earned);
    expect(referrals.acceptedCodes).not.toContain(referrals.code);
  });
});

// ── module contract ──────────────────────────────────────────────────────────────────────────────

describe('createHandlers', () => {
  it('registers one handler per wallet route, without the route the itinerary file owns', () => {
    const table = createEndpoints().all();
    const keys = Object.keys(table).filter((k) => k.startsWith('wallet.'));
    expect(keys).toHaveLength(17);
    const expected = keys
      .filter((k) => k !== 'wallet.coupons.eligible')
      .map((k) => `${table[k].method} ${BASE}${table[k].path.replace('{id}', ':id')}`)
      .sort();
    const routesOf = (list) => list.map((h) => `${h.info.method} ${h.info.path}`).sort();

    expect(routesOf(handlers)).toEqual(expected);
    expect(routesOf(createHandlers())).toEqual(expected);
    expect(new Set(routesOf(handlers)).size).toBe(handlers.length);

    // the shared route is opt-in …
    const promos = `GET ${BASE}/v1/itineraries/:id/promos`;
    expect(expected).not.toContain(promos);
    const all = routesOf(createHandlers({ sharedRoutes: true }));
    expect(all).toEqual([...expected, promos].sort());
    // … or registered as soon as it has a path of its own
    const own = routesOf(
      createHandlers({ endpoints: { 'wallet.coupons.eligible': '/v1/carts/{id}/coupons' } })
    );
    expect(own).toContain(`GET ${BASE}/v1/carts/:id/coupons`);
    expect(own).not.toContain(promos);
  });

  it('honours baseUrl and endpoint overrides', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://mock.example/',
        endpoints: { 'wallet.balance': '/v9/wallet' },
        now: () => NOW,
      })
    );
    const res = await call('GET', '/v9/wallet', { base: 'https://mock.example' });
    expect(res.status).toBe(200);
    expectBalance(res.json.data);
  });

  it('answers after delayMs', async () => {
    server.use(...createHandlers({ delayMs: 30, now: () => NOW }));
    const started = Date.now();
    expect((await call('GET', '/v1/me/wallet')).status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  it('keeps separate backends apart and shares one through options.db', async () => {
    const redeem = () => call('POST', '/v1/me/gift-cards/redeem', { body: { code: 'GC-100' } });
    expect((await redeem()).status).toBe(200);
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('1600.00'));

    // a second set of handlers over the same db sees the redeemed card and the new balance
    server.resetHandlers();
    server.use(...createHandlers({ db, now: () => NOW }));
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('1600.00'));
    expectProblem(await redeem(), 409, 'CONFLICT');
    expect(db.collection('wallet.transactions').size).toBe(9);

    // a backend of its own starts from the fixtures again
    server.resetHandlers();
    server.use(...createHandlers({ now: () => NOW }));
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('1500.00'));
  });

  it('keeps its records in wallet.* collections, seeds once and again after a reset', async () => {
    await call('GET', '/v1/me/wallet');
    for (const name of [
      'balance',
      'transactions',
      'loyalty',
      'loyaltyHistory',
      'coupons',
      'giftCards',
      'vouchers',
      'referrals',
    ]) {
      expect(db.has(`wallet.${name}`), name).toBe(true);
      expect(db.collection(`wallet.${name}`).size, name).toBeGreaterThan(0);
    }
    // collections of other files are read, never created
    await call('GET', '/v1/itineraries/itn_1/loyalty-preview');
    await call('GET', '/v1/bookings/bkg_1/loyalty-redeem-options');
    expect(db.has('itineraries')).toBe(false);
    expect(db.has('bookings')).toBe(false);

    // records a test put there are kept
    db.collection('wallet.balance').get('me').cash = INR('10.00');
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('10.00'));
    db.reset();
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('1500.00'));
  });

  it('keeps nothing outside the db: request ids and replays survive a second set of handlers', async () => {
    const missing = () => call('GET', '/v1/itineraries/itn_missing/vouchers');
    expect((await missing()).json.requestId).toBe('req_mock_1');
    expect((await missing()).json.requestId).toBe('req_mock_2');
    const redeem = () =>
      call('POST', '/v1/me/gift-cards/redeem', {
        body: { code: 'GC-100' },
        headers: { 'Idempotency-Key': 'key-shared' },
      });
    expect((await redeem()).headers.get('idempotent-replayed')).toBeNull();

    // handlers created again over the same db are the same backend
    server.resetHandlers();
    server.use(...createHandlers({ db, now: () => NOW }));
    expect((await missing()).json.requestId).toBe('req_mock_3');
    const replayed = await redeem();
    expect(replayed.status).toBe(200);
    expect(replayed.headers.get('idempotent-replayed')).toBe('true');
    expect(replayed.json.data.balance.cash).toEqual(INR('1600.00'));
    expect(db.collection('wallet.transactions').size).toBe(9);

    // a reset starts the backend over, sequence included
    db.reset();
    expect((await missing()).json.requestId).toBe('req_mock_1');
    expect((await redeem()).headers.get('idempotent-replayed')).toBeNull();
  });

  it('runs on the clock of a shared db unless it is given one of its own', async () => {
    const later = createMockDb({ now: () => Date.parse('2027-07-01T00:00:00Z') });
    server.use(...createHandlers({ db: later }));
    // FLY500 ended on 2027-06-30
    expect((await call('GET', '/v1/me/coupons')).json.data.map((c) => c.code)).toEqual(['SAVE10']);
    const redeemed = await call('POST', '/v1/me/gift-cards/redeem', { body: { code: 'GC-100' } });
    expect(redeemed.json.data.transaction.createdAt).toBe('2027-07-01T00:00:00Z');

    server.use(...createHandlers({ db: later, now: () => NOW }));
    expect((await call('GET', '/v1/me/coupons')).json.data.map((c) => c.code)).toEqual([
      'SAVE10',
      'FLY500',
    ]);
  });

  it('seeds from options instead of the fixtures', async () => {
    server.use(
      ...createHandlers({
        now: () => NOW,
        balance: { cash: INR('42.00'), promo: INR('0.00'), expiring: [] },
        transactions: [],
        loyalty: { tier: 'Gold', points: 100, pointsValue: INR('25.00'), benefits: [] },
        vouchers: [],
        coupons: [{ code: 'ONLY1', label: 'Only one', discount: '1% off', mine: true }],
        giftCards: [{ code: 'CARD-1', balance: INR('5.00'), mine: true }],
        referrals: { code: 'ME1', url: 'https://x.example/ME1', reward: INR('1.00') },
      })
    );
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('42.00'));
    expect((await call('GET', '/v1/me/wallet/transactions')).json).toEqual({
      data: [],
      meta: { hasMore: false, total: 0 },
    });
    expect((await call('GET', '/v1/me/loyalty')).json.data.tier).toBe('Gold');
    expect((await call('GET', '/v1/me/vouchers')).json.data).toEqual([]);
    expect((await call('GET', '/v1/me/coupons')).json.data.map((c) => c.code)).toEqual(['ONLY1']);
    expect((await call('GET', '/v1/me/gift-cards')).json.data.map((c) => c.code)).toEqual([
      'CARD-1',
    ]);
    expect((await call('GET', '/v1/me/referrals')).json.data.code).toBe('ME1');
  });
});

// ── wallet ───────────────────────────────────────────────────────────────────────────────────────

describe('wallet routes', () => {
  it('GET /v1/me/wallet answers the balance', async () => {
    const res = await call('GET', '/v1/me/wallet');
    expect(res.status).toBe(200);
    expectBalance(res.json.data);
    expect(res.json.data).toEqual(fixture('balance.json'));
  });

  it('GET /v1/me/wallet/transactions pages by cursor, newest first', async () => {
    const first = await call('GET', '/v1/me/wallet/transactions');
    expect(first.status).toBe(200);
    expect(first.json.data).toEqual(fixture('transactions.json'));
    expect(first.json.meta).toEqual({ hasMore: false, total: 8 });
    for (const txn of first.json.data) expectWalletTxn(txn);

    const { pages, items } = await allPages('/v1/me/wallet/transactions', 3);
    expect(pages.map((p) => p.data.length)).toEqual([3, 3, 2]);
    expect(pages.map((p) => p.meta.hasMore)).toEqual([true, true, false]);
    expect(pages[0].meta).toEqual({ hasMore: true, total: 8, cursor: 'wtx_0006' });
    expect(pages[2].meta).toEqual({ hasMore: false, total: 8 });
    expect(items.map((t) => t.id)).toEqual(fixture('transactions.json').map((t) => t.id));
  });

  it('filters the movements by type, across pages', async () => {
    const credits = await allPages('/v1/me/wallet/transactions?type=credit', 2);
    expect(credits.items.map((t) => t.id)).toEqual([
      'wtx_0008',
      'wtx_0006',
      'wtx_0005',
      'wtx_0002',
      'wtx_0001',
    ]);
    expect(credits.pages[0].meta.total).toBe(5);
    const debits = await call('GET', '/v1/me/wallet/transactions?type=debit');
    expect(debits.json.data.every((t) => t.type === 'debit')).toBe(true);
    expect(debits.json.meta.total).toBe(3);
    expect((await call('GET', '/v1/me/wallet/transactions?type=refund')).json.data).toEqual([]);
  });

  it('rejects a bad limit, cursor or type with 422 and errors[]', async () => {
    for (const [query, parameter] of [
      ['limit=0', 'limit'],
      ['limit=101', 'limit'],
      ['limit=abc', 'limit'],
      ['cursor=nope', 'cursor'],
      ['type=%20%20', 'type'],
    ]) {
      const res = await call('GET', `/v1/me/wallet/transactions?${query}`);
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(res.json.errors[0].source.parameter, query).toBe(parameter);
    }
    const both = await call('GET', '/v1/me/wallet/transactions?limit=0&cursor=nope');
    expect(both.json.errors.map((e) => e.source.parameter)).toEqual(['limit', 'cursor']);
  });
});

// ── loyalty ──────────────────────────────────────────────────────────────────────────────────────

describe('loyalty routes', () => {
  it('GET /v1/me/loyalty answers the status', async () => {
    const res = await call('GET', '/v1/me/loyalty');
    expect(res.status).toBe(200);
    expectLoyaltyStatus(res.json.data);
    expect(res.json.data).toEqual(fixture('loyalty.json'));
  });

  it('GET /v1/me/loyalty/history pages by cursor', async () => {
    const { pages, items } = await allPages('/v1/me/loyalty/history', 4);
    expect(pages.map((p) => p.data.length)).toEqual([4, 2]);
    expect(pages[0].meta).toEqual({ hasMore: true, total: 6, cursor: 'lty_0003' });
    expect(items).toEqual(fixture('loyalty-history.json'));
    for (const txn of items) expectLoyaltyTxn(txn);
    expectProblem(
      await call('GET', '/v1/me/loyalty/history?cursor=wtx_0001'),
      422,
      'VALIDATION_FAILED'
    );
  });

  it('GET /v1/itineraries/{id}/loyalty-preview earns 4% of the cart in points', async () => {
    const res = await call('GET', '/v1/itineraries/itn_1/loyalty-preview');
    expect(res.status).toBe(200);
    expect(res.json.data).toEqual({
      points: 500,
      tierProgress: {
        tier: 'Silver',
        nextTier: 'Gold',
        pointsToNextTier: 500,
        progressPct: 90,
        upgrades: false,
      },
    });
  });

  it('reads the total of a cart the itinerary routes created in the shared db', async () => {
    db.collection('itineraries').set('itn_big', {
      id: 'itn_big',
      price: { total: INR('30010.99') },
    });
    const big = await call('GET', '/v1/itineraries/itn_big/loyalty-preview');
    // whole points only: 4% of 30010.99 is 1200.4396
    expect(big.json.data.points).toBe(1200);
    expect(big.json.data.tierProgress).toMatchObject({
      pointsToNextTier: 0,
      progressPct: 100,
      upgrades: true,
    });
    // once the collection holds carts, an unknown id is unknown
    expectProblem(await call('GET', '/v1/itineraries/itn_1/loyalty-preview'), 404, 'NOT_FOUND');
  });

  it('GET /v1/bookings/{id}/loyalty-redeem-options caps the points by balance, due amount and step', async () => {
    const res = await call('GET', '/v1/bookings/bkg_1/loyalty-redeem-options');
    expect(res.status).toBe(200);
    // 4000 points at 0.25 against 12500.00 due
    expect(res.json.data).toEqual({ maxPoints: 4000, value: INR('1000.00'), step: 100 });

    db.collection('bookings').set('bkg_small', {
      id: 'bkg_small',
      payment: { total: INR('900.00'), paid: INR('250.00'), due: INR('650.00') },
    });
    db.collection('bookings').set('bkg_total', {
      id: 'bkg_total',
      itinerary: { price: { total: INR('330.00') } },
    });
    // 650.00 absorbs 2600 points
    expect((await call('GET', '/v1/bookings/bkg_small/loyalty-redeem-options')).json.data).toEqual({
      maxPoints: 2600,
      value: INR('650.00'),
      step: 100,
    });
    // 330.00 absorbs 1320 points: 1300 in steps of 100
    expect((await call('GET', '/v1/bookings/bkg_total/loyalty-redeem-options')).json.data).toEqual({
      maxPoints: 1300,
      value: INR('325.00'),
      step: 100,
    });
    expectProblem(await call('GET', '/v1/bookings/bkg_1/loyalty-redeem-options'), 404, 'NOT_FOUND');
  });

  it('reads the total of a booking the booking routes created: its order, else its cart', async () => {
    // the booking handlers keep the Amadeus order: 2 x 180.25 absorb 1442 points
    db.collection('bookings').set('ord_1', {
      id: 'ord_1',
      status: 'created',
      order: {
        type: 'flight-order',
        flightOffers: [
          { price: { currency: 'INR', total: '180.25', grandTotal: '180.25' } },
          { price: { currency: 'INR', total: '180.25' } },
        ],
      },
    });
    expect((await call('GET', '/v1/bookings/ord_1/loyalty-redeem-options')).json.data).toEqual({
      maxPoints: 1400,
      value: INR('350.00'),
      step: 100,
    });
    // an order priced in several currencies has no total: the cart it was made from has one
    db.collection('itineraries').set('itn_made', {
      id: 'itn_made',
      price: { total: INR('200.00') },
    });
    db.collection('bookings').set('ord_2', {
      id: 'ord_2',
      itineraryId: 'itn_made',
      order: {
        flightOffers: [
          { price: { currency: 'INR', grandTotal: '100.00' } },
          { price: { currency: 'EUR', grandTotal: '100.00' } },
        ],
      },
    });
    expect(
      (await call('GET', '/v1/bookings/ord_2/loyalty-redeem-options')).json.data
    ).toMatchObject({ maxPoints: 800, value: INR('200.00') });
    // nothing to go by: the default amount
    db.collection('bookings').set('ord_3', { id: 'ord_3', order: {} });
    expect(
      (await call('GET', '/v1/bookings/ord_3/loyalty-redeem-options')).json.data.maxPoints
    ).toBe(4000);
  });

  it('takes the point value, earn rate and step from the options', async () => {
    server.use(
      ...createHandlers({
        now: () => NOW,
        amount: INR('1000.00'),
        pointValue: '0.5',
        earnRate: '0.1',
        redeemStep: 250,
      })
    );
    expect((await call('GET', '/v1/itineraries/itn_1/loyalty-preview')).json.data.points).toBe(100);
    expect((await call('GET', '/v1/bookings/bkg_1/loyalty-redeem-options')).json.data).toEqual({
      maxPoints: 2000,
      value: INR('1000.00'),
      step: 250,
    });
  });

  it('answers 404 for the ids that never exist', async () => {
    expectProblem(
      await call('GET', '/v1/itineraries/itn_missing/loyalty-preview'),
      404,
      'NOT_FOUND'
    );
    expectProblem(await call('GET', '/v1/itineraries/itn_missing/vouchers'), 404, 'NOT_FOUND');
    expectProblem(await call('GET', '/v1/itineraries/itn_missing/promos'), 404, 'NOT_FOUND');
    expectProblem(
      await call('GET', '/v1/bookings/bkg_missing/loyalty-redeem-options'),
      404,
      'NOT_FOUND'
    );
  });
});

// ── coupons ──────────────────────────────────────────────────────────────────────────────────────

describe('coupon routes', () => {
  it('GET /v1/me/coupons lists the coupons of the account that are still valid', async () => {
    const res = await call('GET', '/v1/me/coupons');
    expect(res.status).toBe(200);
    expect(res.json.data.map((c) => c.code)).toEqual(['SAVE10', 'FLY500']);
    for (const coupon of res.json.data) {
      expectCoupon(coupon);
      expect(coupon).not.toHaveProperty('applicable');
    }
  });

  it('POST /v1/promos/validate accepts SAVE10, with or without a cart', async () => {
    const bare = await call('POST', '/v1/promos/validate', { body: { code: 'SAVE10' } });
    expect(bare.status).toBe(200);
    expectCoupon(bare.json.data);
    expect(bare.json.data).toEqual({
      code: 'SAVE10',
      label: '10% off flights',
      discount: '10% off, up to INR 1,500',
      validUntil: '2027-12-31T23:59:59+05:30',
      conditions: 'On bookings of INR 5,000 or more',
    });
    const cart = await call('POST', '/v1/promos/validate', {
      body: { code: ' save10 ', itineraryId: 'itn_1' },
      auth: false,
    });
    expect(cart.status).toBe(200);
    expect(cart.json.data).toMatchObject({ code: 'SAVE10', applicable: true });
    expect(cart.json.data).not.toHaveProperty('reason');
  });

  it('judges a known coupon against the cart total', async () => {
    const big = await call('POST', '/v1/promos/validate', {
      body: { code: 'BIGTRIP2000', itineraryId: 'itn_1' },
    });
    expect(big.status).toBe(200);
    expectCoupon(big.json.data);
    expect(big.json.data).toMatchObject({
      applicable: false,
      reason: 'The booking total is below INR 50000.00',
    });
    db.collection('itineraries').set('itn_usd', {
      id: 'itn_usd',
      price: { total: { amount: '900.00', currency: 'USD' } },
    });
    db.collection('itineraries').set('itn_long', {
      id: 'itn_long',
      itinerary: { price: { total: INR('64000.00') } },
    });
    const usd = await call('POST', '/v1/promos/validate', {
      body: { code: 'SAVE10', itineraryId: 'itn_usd' },
    });
    expect(usd.json.data).toMatchObject({
      applicable: false,
      reason: 'Not valid for bookings in USD',
    });
    const long = await call('POST', '/v1/promos/validate', {
      body: { code: 'BIGTRIP2000', itineraryId: 'itn_long' },
    });
    expect(long.json.data.applicable).toBe(true);
  });

  it('refuses BAD, an ended code and a malformed request', async () => {
    const bad = await call('POST', '/v1/promos/validate', { body: { code: 'BAD' } });
    expectProblem(bad, 422, 'PROMO_INVALID');
    expect(bad.json.promoCode).toBe('BAD');
    const ended = await call('POST', '/v1/promos/validate', { body: { code: 'EXPIRED5' } });
    expectProblem(ended, 422, 'PROMO_EXPIRED');
    expect(ended.json.validUntil).toBe('2026-06-30T23:59:59+05:30');

    const missing = await call('POST', '/v1/promos/validate', { body: {} });
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(missing.json.errors).toEqual([
      { code: 'required', detail: 'code is required', source: { pointer: '/code' } },
    ]);
    expectProblem(
      await call('POST', '/v1/promos/validate', { body: 'not json' }),
      422,
      'VALIDATION_FAILED'
    );
    const badId = await call('POST', '/v1/promos/validate', {
      body: { code: 'SAVE10', itineraryId: 7 },
    });
    expect(badId.json.errors[0].source.pointer).toBe('/itineraryId');
    expectProblem(
      await call('POST', '/v1/promos/validate', {
        body: { code: 'SAVE10', itineraryId: 'itn_missing' },
      }),
      404,
      'NOT_FOUND'
    );
  });

  it('GET /v1/itineraries/{id}/promos flags every live coupon for the cart (opt-in route)', async () => {
    const res = await call('GET', '/v1/itineraries/itn_1/promos');
    expect(res.status).toBe(200);
    for (const coupon of res.json.data) expectCoupon(coupon);
    expect(res.json.data.map((c) => [c.code, c.applicable])).toEqual([
      ['SAVE10', true],
      ['FLY500', true],
      ['WELCOME250', true],
      ['BIGTRIP2000', false],
    ]);
    // a guest is offered the public coupons only
    const guest = await call('GET', '/v1/itineraries/itn_1/promos', { auth: false });
    expect(guest.status).toBe(200);
    expect(guest.json.data.map((c) => c.code)).toEqual(['WELCOME250', 'BIGTRIP2000']);
  });

  it('lets a coupon end with the clock', async () => {
    server.use(
      ...createHandlers({ now: () => Date.parse('2027-07-01T00:00:00Z'), sharedRoutes: true })
    );
    expect((await call('GET', '/v1/me/coupons')).json.data.map((c) => c.code)).toEqual(['SAVE10']);
    expectProblem(
      await call('POST', '/v1/promos/validate', { body: { code: 'FLY500' } }),
      422,
      'PROMO_EXPIRED'
    );
  });
});

// ── gift cards ───────────────────────────────────────────────────────────────────────────────────

describe('gift card routes', () => {
  it('POST /v1/gift-cards/check values GC-100 at 100.00 INR, without a login', async () => {
    const res = await call('POST', '/v1/gift-cards/check', {
      body: { code: 'GC-100' },
      auth: false,
    });
    expect(res.status).toBe(200);
    expect(res.json.data).toEqual({
      balance: INR('100.00'),
      expiresAt: '2027-12-31T23:59:59+05:30',
    });
    // codes are matched without case or spaces; a card without an expiry answers null
    expect(
      (await call('POST', '/v1/gift-cards/check', { body: { code: 'gc - 100' } })).json.data.balance
    ).toEqual(INR('100.00'));
    expect(
      (await call('POST', '/v1/gift-cards/check', { body: { code: 'GC-USD-50' } })).json.data
    ).toEqual({ balance: { amount: '50.00', currency: 'USD' }, expiresAt: null });
    expect(
      (await call('POST', '/v1/gift-cards/check', { body: { code: 'GC-SPENT' } })).json.data.balance
    ).toEqual(INR('0.00'));
  });

  it('asks for the PIN of a protected card', async () => {
    const none = await call('POST', '/v1/gift-cards/check', { body: { code: 'GC-PIN-250' } });
    expectProblem(none, 422, 'GIFT_CARD_INVALID');
    expect(none.json.reason).toBe('pin_required');
    const wrong = await call('POST', '/v1/gift-cards/check', {
      body: { code: 'GC-PIN-250', pin: '0000' },
    });
    expectProblem(wrong, 422, 'GIFT_CARD_INVALID');
    expect(wrong.json.reason).toBe('pin_mismatch');
    const right = await call('POST', '/v1/gift-cards/check', {
      body: { code: 'GC-PIN-250', pin: '4321' },
    });
    expect(right.json.data.balance).toEqual(INR('250.00'));
  });

  it('refuses an unknown or expired card and a request without a code', async () => {
    const unknown = await call('POST', '/v1/gift-cards/check', { body: { code: 'GC-NOPE' } });
    expectProblem(unknown, 422, 'GIFT_CARD_INVALID');
    expect(unknown.json.reason).toBe('unknown');
    const expired = await call('POST', '/v1/gift-cards/check', { body: { code: 'GC-EXPIRED' } });
    expectProblem(expired, 422, 'GIFT_CARD_INVALID');
    expect(expired.json.reason).toBe('expired');
    const missing = await call('POST', '/v1/gift-cards/check', { body: { pin: '1234' } });
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(missing.json.errors[0].source.pointer).toBe('/code');
  });

  it('GET /v1/me/gift-cards lists the linked cards without their PIN', async () => {
    const res = await call('GET', '/v1/me/gift-cards');
    expect(res.status).toBe(200);
    expect(res.json.data).toEqual([
      {
        id: 'gc_mine_500',
        code: 'GC-MINE-500',
        balance: INR('500.00'),
        expiresAt: '2027-09-30T23:59:59+05:30',
        status: 'active',
      },
      {
        id: 'gc_spent',
        code: 'GC-SPENT',
        balance: INR('0.00'),
        expiresAt: '2027-12-31T23:59:59+05:30',
        status: 'redeemed',
      },
    ]);
  });

  it('POST /v1/me/gift-cards/redeem moves the value into the wallet, once', async () => {
    const res = await call('POST', '/v1/me/gift-cards/redeem', { body: { code: 'GC-100' } });
    expect(res.status).toBe(200);
    expectBalance(res.json.data.balance);
    expect(res.json.data.balance.cash).toEqual(INR('1600.00'));
    expect(res.json.data.balance.promo).toEqual(INR('250.00'));
    expect(res.json.data.credited).toEqual(INR('100.00'));
    expectWalletTxn(res.json.data.transaction);
    expect(res.json.data.transaction).toMatchObject({
      type: 'credit',
      bucket: 'cash',
      amount: INR('100.00'),
      source: 'gift_card',
      balanceAfter: INR('1600.00'),
      createdAt: '2026-12-14T10:00:00Z',
    });

    // the wallet, its movements and the card all moved
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('1600.00'));
    const txns = await call('GET', '/v1/me/wallet/transactions?limit=2');
    expect(txns.json.data[0]).toEqual(res.json.data.transaction);
    expect(txns.json.meta.total).toBe(9);
    expect(
      (await call('POST', '/v1/gift-cards/check', { body: { code: 'GC-100' } })).json.data.balance
    ).toEqual(INR('0.00'));
    const linked = (await call('GET', '/v1/me/gift-cards')).json.data;
    expect(linked.find((c) => c.code === 'GC-100')).toMatchObject({ status: 'redeemed' });

    const again = await call('POST', '/v1/me/gift-cards/redeem', { body: { code: 'GC-100' } });
    expectProblem(again, 409, 'CONFLICT');
    expect(again.json.reason).toBe('redeemed');
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('1600.00'));
  });

  it('answers a repeated Idempotency-Key again without crediting twice', async () => {
    const redeem = () =>
      call('POST', '/v1/me/gift-cards/redeem', {
        body: { code: 'GIFT500' },
        headers: { 'Idempotency-Key': 'key-1' },
      });
    const first = await redeem();
    const second = await redeem();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.json).toEqual(first.json);
    expect((await call('GET', '/v1/me/wallet')).json.data.cash).toEqual(INR('2000.00'));
    expect(db.collection('wallet.transactions').size).toBe(9);

    // a later replay tells what the request did, with the balance as it is by then
    await call('POST', '/v1/me/gift-cards/redeem', { body: { code: 'GC-100' } });
    const third = await redeem();
    expect(third.json.data.credited).toEqual(INR('500.00'));
    expect(third.json.data.transaction).toEqual(first.json.data.transaction);
    expect(third.json.data.balance.cash).toEqual(INR('2100.00'));
    expect(db.collection('wallet.transactions').size).toBe(10);
  });

  it('refuses to redeem a card in another currency, with a wrong PIN, expired or unknown', async () => {
    const cases = [
      [{ code: 'GC-USD-50' }, 'currency'],
      [{ code: 'GC-PIN-250' }, 'pin_required'],
      [{ code: 'GC-EXPIRED' }, 'expired'],
      [{ code: 'GC-NOPE' }, 'unknown'],
    ];
    for (const [body, reason] of cases) {
      const res = await call('POST', '/v1/me/gift-cards/redeem', { body });
      expectProblem(res, 422, 'GIFT_CARD_INVALID');
      expect(res.json.reason, body.code).toBe(reason);
    }
    expect((await call('GET', '/v1/me/wallet')).json.data).toEqual(fixture('balance.json'));
    const pinned = await call('POST', '/v1/me/gift-cards/redeem', {
      body: { code: 'GC-PIN-250', pin: '4321' },
    });
    expect(pinned.json.data.balance.cash).toEqual(INR('1750.00'));
  });
});

// ── vouchers ─────────────────────────────────────────────────────────────────────────────────────

describe('voucher routes', () => {
  it('GET /v1/me/vouchers lists every voucher of the customer', async () => {
    const res = await call('GET', '/v1/me/vouchers');
    expect(res.status).toBe(200);
    expect(res.json.data).toEqual(fixture('vouchers.json'));
    for (const voucher of res.json.data) expectVoucher(voucher);
  });

  it('GET /v1/itineraries/{id}/vouchers keeps the ones a cart can use', async () => {
    const res = await call('GET', '/v1/itineraries/itn_1/vouchers');
    expect(res.status).toBe(200);
    // not the spent one, not the expired one
    expect(res.json.data.map((v) => v.id)).toEqual(['vch_100', 'vch_refund_1']);
    for (const voucher of res.json.data) expectVoucher(voucher);

    db.collection('itineraries').set('itn_usd', {
      id: 'itn_usd',
      price: { total: { amount: '900.00', currency: 'USD' } },
    });
    expect((await call('GET', '/v1/itineraries/itn_usd/vouchers')).json.data).toEqual([]);
  });

  it('lets a voucher expire with the clock', async () => {
    server.use(...createHandlers({ now: () => Date.parse('2027-07-01T00:00:00Z') }));
    expect(
      (await call('GET', '/v1/itineraries/itn_1/vouchers')).json.data.map((v) => v.id)
    ).toEqual(['vch_refund_1']);
  });
});

// ── referrals ────────────────────────────────────────────────────────────────────────────────────

describe('referral routes', () => {
  it('GET /v1/me/referrals and /stats answer the programme of the customer', async () => {
    const code = await call('GET', '/v1/me/referrals');
    expect(code.status).toBe(200);
    expect(code.json.data).toEqual({
      code: 'TESTFLY25',
      url: 'https://www.ota.com/invite/TESTFLY25',
      reward: INR('500.00'),
    });
    const stats = await call('GET', '/v1/me/referrals/stats');
    expect(stats.status).toBe(200);
    expect(stats.json.data).toEqual({ invited: 5, joined: 2, earned: INR('1000.00') });
  });

  it('POST /v1/me/referrals/apply takes a friend’s code once and credits the welcome amount', async () => {
    const res = await call('POST', '/v1/me/referrals/apply', { body: { code: 'friend50' } });
    expect(res.status).toBe(204);
    expect(res.json).toBeUndefined();

    const balance = (await call('GET', '/v1/me/wallet')).json.data;
    expectBalance(balance);
    expect(balance.cash).toEqual(INR('1500.00'));
    expect(balance.promo).toEqual(INR('500.00'));
    expect(balance.expiring[2]).toEqual({
      amount: INR('250.00'),
      at: new Date(NOW + 90 * DAY_MS).toISOString().replace('.000Z', 'Z'),
    });
    const newest = (await call('GET', '/v1/me/wallet/transactions?limit=1')).json.data[0];
    expectWalletTxn(newest);
    expect(newest).toMatchObject({
      type: 'credit',
      bucket: 'promo',
      amount: INR('250.00'),
      source: 'referral',
      balanceAfter: INR('500.00'),
    });

    const again = await call('POST', '/v1/me/referrals/apply', { body: { code: 'ROHAN2026' } });
    expectProblem(again, 409, 'CONFLICT');
    expect(again.json.reason).toBe('already_applied');
    expect((await call('GET', '/v1/me/wallet')).json.data.promo).toEqual(INR('500.00'));
  });

  it('refuses the customer’s own code, an unknown one and a request without one', async () => {
    const own = await call('POST', '/v1/me/referrals/apply', { body: { code: 'TESTFLY25' } });
    expectProblem(own, 422, 'REFERRAL_INVALID');
    expect(own.json.reason).toBe('own_code');
    expect(own.json.errors[0].source.pointer).toBe('/code');
    const unknown = await call('POST', '/v1/me/referrals/apply', { body: { code: 'NOBODY' } });
    expectProblem(unknown, 422, 'REFERRAL_INVALID');
    expect(unknown.json.reason).toBe('unknown');
    expectProblem(
      await call('POST', '/v1/me/referrals/apply', { body: {} }),
      422,
      'VALIDATION_FAILED'
    );
    // nothing was applied: a valid code still works
    expect(
      (await call('POST', '/v1/me/referrals/apply', { body: { code: 'ROHAN2026' } })).status
    ).toBe(204);
  });

  it('answers a repeated Idempotency-Key with 204 again', async () => {
    const apply = () =>
      call('POST', '/v1/me/referrals/apply', {
        body: { code: 'FRIEND50' },
        headers: { 'Idempotency-Key': 'ref-1' },
      });
    const first = await apply();
    const second = await apply();
    expect(first.status).toBe(204);
    expect(first.headers.get('idempotent-replayed')).toBeNull();
    expect(second.status).toBe(204);
    expect(second.headers.get('idempotent-replayed')).toBe('true');
    expect((await call('GET', '/v1/me/wallet')).json.data.promo).toEqual(INR('500.00'));
    expect(db.collection('wallet.transactions').size).toBe(9);
  });
});

// ── error scenarios ──────────────────────────────────────────────────────────────────────────────

describe('error scenarios', () => {
  const CUSTOMER_ROUTES = [
    ['GET', '/v1/me/wallet'],
    ['GET', '/v1/me/wallet/transactions'],
    ['GET', '/v1/me/loyalty'],
    ['GET', '/v1/me/loyalty/history'],
    ['GET', '/v1/itineraries/itn_1/loyalty-preview'],
    ['GET', '/v1/bookings/bkg_1/loyalty-redeem-options'],
    ['GET', '/v1/me/coupons'],
    ['GET', '/v1/me/gift-cards'],
    ['POST', '/v1/me/gift-cards/redeem', { code: 'GC-100' }],
    ['GET', '/v1/me/vouchers'],
    ['GET', '/v1/itineraries/itn_1/vouchers'],
    ['GET', '/v1/me/referrals'],
    ['GET', '/v1/me/referrals/stats'],
    ['POST', '/v1/me/referrals/apply', { code: 'FRIEND50' }],
  ];

  it('answers 401 on every customer route without credentials, and nothing changes', async () => {
    for (const [method, path, body] of CUSTOMER_ROUTES) {
      const res = await call(method, path, { body, auth: false });
      expectProblem(res, 401, 'UNAUTHENTICATED');
      expect(res.json.reason, path).toBe('unauthenticated');
    }
    expect((await call('GET', '/v1/me/wallet')).json.data).toEqual(fixture('balance.json'));
  });

  it('lets the guest-ok routes through without credentials', async () => {
    const guest = { auth: false };
    expect(
      (await call('POST', '/v1/promos/validate', { ...guest, body: { code: 'SAVE10' } })).status
    ).toBe(200);
    expect(
      (await call('POST', '/v1/gift-cards/check', { ...guest, body: { code: 'GC-100' } })).status
    ).toBe(200);
    expect((await call('GET', '/v1/itineraries/itn_1/promos', guest)).status).toBe(200);
  });

  it('skips the login check with requireAuth: false', async () => {
    server.use(...createHandlers({ now: () => NOW, requireAuth: false }));
    for (const [method, path, body] of CUSTOMER_ROUTES) {
      const res = await call(method, path, { body, auth: false });
      expect([200, 204], path).toContain(res.status);
    }
  });

  it('forces a scenario through the X-Mock-Scenario header', async () => {
    const failed = await call('GET', '/v1/me/wallet', {
      headers: { 'X-Mock-Scenario': 'server-error' },
    });
    expectProblem(failed, 500, 'INTERNAL_ERROR');
    const down = await call('POST', '/v1/promos/validate', {
      body: { code: 'SAVE10' },
      headers: { 'X-Mock-Scenario': 'unavailable' },
    });
    expectProblem(down, 503, 'SERVER_UNAVAILABLE');
    expect(down.headers.get('retry-after')).toBe('1');
    const limited = await call('POST', '/v1/gift-cards/check', {
      body: { code: 'GC-100' },
      headers: { 'X-Mock-Scenario': 'rate-limited' },
    });
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(limited.json.retryAfter).toBe(1);
    // an unknown scenario is ignored
    expect(
      (await call('GET', '/v1/me/wallet', { headers: { 'X-Mock-Scenario': 'nope' } })).status
    ).toBe(200);
  });

  it('forces a scenario per endpoint key or for every route through options.scenarios', async () => {
    server.use(
      ...createHandlers({
        now: () => NOW,
        retryAfterSec: 7,
        scenarios: { 'wallet.balance': 'rate-limited', 'wallet.loyalty.status': 'server-error' },
      })
    );
    const limited = await call('GET', '/v1/me/wallet');
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('7');
    expectProblem(await call('GET', '/v1/me/loyalty'), 500, 'INTERNAL_ERROR');
    expect((await call('GET', '/v1/me/vouchers')).status).toBe(200);

    server.use(...createHandlers({ now: () => NOW, scenarios: { '*': 'unavailable' } }));
    expectProblem(await call('GET', '/v1/me/vouchers'), 503, 'SERVER_UNAVAILABLE');
    expectProblem(await call('GET', '/v1/me/referrals'), 503, 'SERVER_UNAVAILABLE');
  });

  it('empties the lists with the empty scenario and leaves single records alone', async () => {
    const empty = { headers: { 'X-Mock-Scenario': 'empty' } };
    for (const path of ['/v1/me/wallet/transactions', '/v1/me/loyalty/history']) {
      expect((await call('GET', path, empty)).json, path).toEqual({
        data: [],
        meta: { hasMore: false, total: 0 },
      });
    }
    for (const path of [
      '/v1/me/coupons',
      '/v1/me/gift-cards',
      '/v1/me/vouchers',
      '/v1/itineraries/itn_1/vouchers',
      '/v1/itineraries/itn_1/promos',
    ]) {
      expect((await call('GET', path, empty)).json, path).toEqual({ data: [] });
    }
    expectBalance((await call('GET', '/v1/me/wallet', empty)).json.data);
    expectLoyaltyStatus((await call('GET', '/v1/me/loyalty', empty)).json.data);
    // the login check still comes first
    expectProblem(
      await call('GET', '/v1/me/vouchers', { ...empty, auth: false }),
      401,
      'UNAUTHENTICATED'
    );
  });

  it('echoes the X-Request-Id of the request in a problem document', async () => {
    const res = await call('GET', '/v1/itineraries/itn_missing/vouchers', {
      headers: { 'X-Request-Id': 'req_abc' },
    });
    expectProblem(res, 404, 'NOT_FOUND');
    expect(res.json.requestId).toBe('req_abc');
  });
});
