// Tests for src/mock/handlers/payments.js: every route of the in-memory payments backend answers
// with the shapes of src/types.js ({ data } envelopes on success, RFC 9457 problem documents on
// failure), the fixtures match those shapes, and the intent state machine behaves as documented.
// Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in between).
import { describe, it, expect, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/payments.js';
import { createHandlers as createWalletHandlers } from '../../src/mock/handlers/wallet.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';

const BASE = 'https://api.ota.com';
const FIXTURES = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../src/mock/fixtures/payments'
);
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const METHOD_TYPES = [
  'card',
  'upi',
  'netbanking',
  'wallet',
  'apple_pay',
  'google_pay',
  'paypal',
  'bnpl',
  'emi',
  'bank_transfer',
  'pay_later',
  'loyalty_points',
  'gift_card',
  'ota_wallet',
  'voucher',
];
const INTENT_STATUSES = [
  'requires_method',
  'requires_confirmation',
  'requires_action',
  'processing',
  'succeeded',
  'failed',
  'cancelled',
];
const ACTION_TYPES = [
  'redirect',
  'iframe',
  'upi_collect',
  'upi_intent',
  'otp',
  'poll',
  'native_sdk',
];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// ── shape checks (src/types.js) ──────────────────────────────────────────────────────────────────

function expectMoney(m) {
  expect(m).toEqual({
    amount: expect.stringMatching(/^-?\d+(\.\d+)?$/),
    currency: expect.stringMatching(/^[A-Z]{3}$/),
  });
}

function expectOnlyKeys(value, keys) {
  expect(Object.keys(value).filter((k) => !keys.includes(k))).toEqual([]);
}

function expectEmiPlan(p) {
  expectOnlyKeys(p, ['id', 'bank', 'months', 'interestPct', 'monthly', 'total']);
  expect(typeof p.id).toBe('string');
  expect(typeof p.bank).toBe('string');
  expect(Number.isInteger(p.months)).toBe(true);
  expect(typeof p.interestPct).toBe('number');
  expectMoney(p.monthly);
  expectMoney(p.total);
}

function expectSavedMethod(m) {
  expectOnlyKeys(m, [
    'id',
    'type',
    'brand',
    'last4',
    'expiry',
    'label',
    'isDefault',
    'gatewayToken',
  ]);
  expect(typeof m.id).toBe('string');
  expect(METHOD_TYPES).toContain(m.type);
  expect(typeof m.label).toBe('string');
  expect(typeof m.isDefault).toBe('boolean');
  if (m.last4 !== undefined) expect(m.last4).toMatch(/^\d{4}$/);
  if (m.expiry !== undefined) expect(m.expiry).toMatch(/^\d{2}\/\d{2}$/);
}

function expectMethod(m) {
  expectOnlyKeys(m, [
    'id',
    'type',
    'label',
    'gateway',
    'fee',
    'feePct',
    'supportsSave',
    'currency',
    'options',
    'saved',
    'available',
    'unavailableReason',
  ]);
  expect(typeof m.id).toBe('string');
  expect(METHOD_TYPES).toContain(m.type);
  expect(typeof m.label).toBe('string');
  expect(typeof m.gateway).toBe('string');
  expect(typeof m.supportsSave).toBe('boolean');
  expect(typeof m.available).toBe('boolean');
  if (m.fee !== undefined) expectMoney(m.fee);
  if (m.feePct !== undefined) expect(typeof m.feePct).toBe('number');
  if (!m.available) expect(typeof m.unavailableReason).toBe('string');
  if (m.options) {
    expectOnlyKeys(m.options, ['banks', 'wallets', 'emiPlans', 'minAmount', 'maxAmount']);
    for (const b of m.options.banks || []) {
      expect(b).toEqual({ code: expect.any(String), name: expect.any(String) });
    }
    for (const w of m.options.wallets || []) expect(typeof w).toBe('string');
    for (const p of m.options.emiPlans || []) expectEmiPlan(p);
    if (m.options.minAmount) expectMoney(m.options.minAmount);
    if (m.options.maxAmount) expectMoney(m.options.maxAmount);
  }
  for (const s of m.saved || []) expectSavedMethod(s);
}

function expectQuote(q) {
  expectOnlyKeys(q, ['payable', 'fees', 'credits', 'fx', 'expiresAt']);
  expectMoney(q.payable);
  expectMoney(q.fees);
  expect(Array.isArray(q.credits)).toBe(true);
  for (const c of q.credits) {
    expectOnlyKeys(c, ['type', 'amount', 'ref']);
    expect(METHOD_TYPES).toContain(c.type);
    expectMoney(c.amount);
  }
  if (q.fx) {
    expectMoney(q.fx.from);
    expect(typeof q.fx.rate).toBe('number');
  }
  expect(q.expiresAt).toMatch(ISO);
}

function expectAction(a) {
  expectOnlyKeys(a, ['type', 'url', 'html', 'qr', 'deepLink', 'expiresAt', 'params']);
  expect(ACTION_TYPES).toContain(a.type);
  for (const key of ['url', 'html', 'qr', 'deepLink']) {
    if (a[key] !== undefined) expect(typeof a[key]).toBe('string');
  }
  if (a.expiresAt !== undefined) expect(a.expiresAt).toMatch(ISO);
  if (a.params !== undefined) expect(typeof a.params).toBe('object');
}

function expectIntent(i) {
  expectOnlyKeys(i, [
    'id',
    'bookingId',
    'status',
    'amount',
    'method',
    'clientSecret',
    'gatewayOrderId',
    'action',
    'failure',
    'splits',
    'returnUrl',
    'createdAt',
    'expiresAt',
  ]);
  if (i.gatewayOrderId !== undefined) expect(i.gatewayOrderId).toMatch(/\S/);
  expect(typeof i.id).toBe('string');
  expect(typeof i.bookingId).toBe('string');
  expect(INTENT_STATUSES).toContain(i.status);
  expectMoney(i.amount);
  if (i.method) {
    expectOnlyKeys(i.method, ['type', 'gateway', 'savedMethodId']);
    expect(METHOD_TYPES).toContain(i.method.type);
    expect(typeof i.method.gateway).toBe('string');
  }
  if (i.action) expectAction(i.action);
  if (i.failure) {
    expect(i.failure).toEqual({
      code: expect.any(String),
      message: expect.any(String),
      retryable: expect.any(Boolean),
    });
  }
  for (const s of i.splits || []) {
    expect(METHOD_TYPES).toContain(s.type);
    expectMoney(s.amount);
    expect(typeof s.status).toBe('string');
  }
  expect(i.createdAt).toMatch(ISO);
  if (i.expiresAt !== undefined) expect(i.expiresAt).toMatch(ISO);
  // A requires_action intent always says what to do; other states never carry a stale action.
  expect(i.action !== undefined).toBe(i.status === 'requires_action');
}

function expectDocument(d) {
  expectOnlyKeys(d, ['type', 'label', 'url', 'available']);
  expect(typeof d.type).toBe('string');
  expect(typeof d.label).toBe('string');
  expect(typeof d.available).toBe('boolean');
  if (d.url !== undefined) expect(d.url).toMatch(/^https:\/\//);
}

function expectRefund(r) {
  expectOnlyKeys(r, ['id', 'bookingId', 'amount', 'method', 'status', 'eta', 'updatedAt']);
  expect(typeof r.id).toBe('string');
  expect(typeof r.bookingId).toBe('string');
  expectMoney(r.amount);
  expect(typeof r.method).toBe('string');
  expect(['requested', 'processing', 'completed', 'failed']).toContain(r.status);
  if (r.eta !== undefined) expect(r.eta).toMatch(ISO);
  expect(r.updatedAt).toMatch(ISO);
}

async function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  const body = await res.json();
  expect(body).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    title: expect.any(String),
    status,
    detail: expect.any(String),
    code,
    requestId: expect.any(String),
  });
  return body;
}

// ── request helpers ──────────────────────────────────────────────────────────────────────────────

async function call(method, path, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  return fetch(`${BASE}${path}`, init);
}

/** Successful call: asserts the status and returns the unwrapped `{ data }` envelope. */
async function data(method, path, body, { status = 200, headers } = {}) {
  const res = await call(method, path, body, headers);
  expect(res.status, `${method} ${path}`).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/json');
  const json = await res.json();
  expect(Object.keys(json)).toEqual(['data']);
  return json.data;
}

const AUTH = { authorization: 'Bearer acc_test' };
const BOOKING = 'bkg_1001';

async function createIntent(method, extra = {}, key = `key_${method}`) {
  return data(
    'POST',
    `/v1/bookings/${BOOKING}/payments`,
    { method, ...extra },
    { status: 201, headers: { 'idempotency-key': key } }
  );
}

beforeEach(() => {
  server.use(...createHandlers({ now: () => Date.parse('2026-03-01T10:00:00Z') }));
});

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

describe('payments fixtures', () => {
  it('ships exactly the documented files', () => {
    expect(readdirSync(FIXTURES).sort()).toEqual([
      'actions.json',
      'emi-plans.json',
      'intent.json',
      'methods.json',
      'quote.json',
      'receipt.json',
      'refunds.json',
      'saved-methods.json',
    ]);
  });

  it('match the src/types.js shapes', () => {
    const methods = fixture('methods.json');
    methods.forEach(expectMethod);
    expect(methods.map((m) => m.type)).toEqual([
      'card',
      'upi',
      'netbanking',
      'wallet',
      'emi',
      'ota_wallet',
      'paypal',
    ]);
    expect(methods.find((m) => m.type === 'card').gateway).toBe('fake');
    expect(methods.find((m) => m.type === 'netbanking').options.banks.length).toBeGreaterThan(0);
    expect(methods.find((m) => m.type === 'emi').options.emiPlans).toEqual(
      fixture('emi-plans.json')
    );
    fixture('emi-plans.json').forEach(expectEmiPlan);
    fixture('saved-methods.json').forEach(expectSavedMethod);
    expectQuote(fixture('quote.json'));
    expectIntent(fixture('intent.json'));
    const actions = fixture('actions.json');
    for (const [type, action] of Object.entries(actions)) {
      expectAction(action);
      expect(action.type).toBe(type);
    }
    expectDocument(fixture('receipt.json'));
    fixture('refunds.json').forEach(expectRefund);
  });

  it('never contain a card number, CVC or other secret', () => {
    for (const file of readdirSync(FIXTURES)) {
      const text = readFileSync(resolve(FIXTURES, file), 'utf8');
      expect(text, file).not.toMatch(/\b\d{12,19}\b/);
      expect(text, file).not.toMatch(/"(cvc|cvv|number|pan|securityCode)"/i);
    }
  });
});

// ── module surface ───────────────────────────────────────────────────────────────────────────────

describe('createHandlers', () => {
  it('exports a default handler set and builds one handler per route', () => {
    const list = createHandlers();
    expect(Array.isArray(handlers)).toBe(true);
    expect(handlers).toHaveLength(list.length);
    // 15 endpoint keys; the two GET /v1/payments/{id} keys share one handler.
    expect(list).toHaveLength(14);
    for (const h of list) expect(typeof h.info.header).toBe('string');
  });

  it('listens on baseUrl + the path of createEndpoints().get(key)', () => {
    const endpoints = createEndpoints();
    const headers = createHandlers().map((h) => h.info.header);
    const expected = Object.entries(endpoints.all())
      .filter(([key]) => key.startsWith('payments.'))
      .map(([key, entry]) => `${entry.method} ${BASE}${endpoints.get(key, { id: 'X' })}`);
    expect(expected).toHaveLength(15);
    for (const line of expected) {
      expect(headers, line).toContain(line.replace('/X', '/:id'));
    }
  });

  it('honours endpoint overrides and a custom base URL', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://pay.example.test/',
        endpoints: { 'payments.methods': '/api/b/{id}/pm' },
      })
    );
    const res = await fetch('https://pay.example.test/api/b/bkg_9/pm');
    expect(res.status).toBe(200);
    (await res.json()).data.forEach(expectMethod);
  });

  it('keeps the state of two backends apart', async () => {
    const intent = await createIntent('upi');
    expect(intent.id).toBe('pi_0001');
    server.use(...createHandlers());
    const res = await call('GET', `/v1/payments/${intent.id}`);
    await expectProblem(res, 404, 'NOT_FOUND');
  });
});

// ── methods, quote, credits, EMI ─────────────────────────────────────────────────────────────────

describe('methods, quote, credits and EMI plans', () => {
  it('GET /bookings/{id}/payment-methods lists the methods with saved instruments', async () => {
    const methods = await data('GET', `/v1/bookings/${BOOKING}/payment-methods`);
    methods.forEach(expectMethod);
    const byType = Object.fromEntries(methods.map((m) => [m.type, m]));
    expect(byType.card).toMatchObject({ gateway: 'fake', feePct: 2, available: true });
    expect(byType.card.saved.map((s) => s.id)).toEqual(['sm_visa_4242', 'sm_mc_4444']);
    expect(byType.upi.saved.map((s) => s.id)).toEqual(['sm_upi_asha']);
    expect(byType.netbanking.options.banks).toContainEqual({ code: 'HDFC', name: 'HDFC Bank' });
    expect(byType.wallet.options.wallets).toContain('paytm');
    expect(byType.emi.options.emiPlans).toHaveLength(3);
    expect(byType.ota_wallet.options.maxAmount).toEqual({ amount: '1500.00', currency: 'INR' });
    expect(byType.paypal).toMatchObject({ available: false });
  });

  it('POST /bookings/{id}/payment-quote adds the surcharge of the method', async () => {
    const card = await data('POST', `/v1/bookings/${BOOKING}/payment-quote`, { method: 'card' });
    expectQuote(card);
    expect(card).toMatchObject({
      payable: { amount: '12750.00', currency: 'INR' },
      fees: { amount: '250.00', currency: 'INR' },
      credits: [],
      expiresAt: '2026-03-01T10:15:00Z',
    });
    const upi = await data('POST', `/v1/bookings/${BOOKING}/payment-quote`, { method: 'upi' });
    expect(upi.payable.amount).toBe('12500.00');
    expect(upi.fees.amount).toBe('0.00');
    const bank = await data('POST', `/v1/bookings/${BOOKING}/payment-quote`, {
      method: 'netbanking',
    });
    expect(bank.payable.amount).toBe('12515.00');
  });

  it('computes a percentage surcharge exactly, rounding half a minor unit up', async () => {
    server.use(
      ...createHandlers({
        methods: [
          {
            id: 'pm_card',
            type: 'card',
            label: 'Cards',
            gateway: 'acme',
            feePct: 0.35,
            supportsSave: false,
            available: true,
          },
        ],
        bookings: {
          bkg_tie: { amount: { amount: '10.00', currency: 'INR' } },
          bkg_odd: { amount: { amount: '1234.56', currency: 'INR' } },
        },
      })
    );
    // 0.35 % of 10.00 is 0.035, half a paisa: 0.04 (the float 0.35 / 100 is 0.00349999…, i.e. 0.03).
    const tie = await data('POST', '/v1/bookings/bkg_tie/payment-quote', { method: 'card' });
    expectQuote(tie);
    expect(tie.fees).toEqual({ amount: '0.04', currency: 'INR' });
    expect(tie.payable).toEqual({ amount: '10.04', currency: 'INR' });
    // 0.35 % of 1234.56 = 4.32096 → 4.32
    const odd = await data('POST', '/v1/bookings/bkg_odd/payment-quote', { method: 'card' });
    expect(odd.fees.amount).toBe('4.32');
    expect(odd.payable.amount).toBe('1238.88');
    // The seeded catalogue is the one every route knows.
    const methods = await data('GET', '/v1/bookings/bkg_tie/payment-methods');
    methods.forEach(expectMethod);
    expect(methods.map((m) => [m.id, m.gateway])).toEqual([['pm_card', 'acme']]);
    await expectProblem(
      await call('POST', '/v1/bookings/bkg_tie/payments', { method: 'upi' }),
      422,
      'PAYMENT_METHOD_UNAVAILABLE'
    );
  });

  it('quotes in another charging currency with fx', async () => {
    const quote = await data('POST', `/v1/bookings/${BOOKING}/payment-quote`, {
      method: 'upi',
      currency: 'USD',
    });
    expectQuote(quote);
    expect(quote.payable).toEqual({ amount: '150.00', currency: 'USD' });
    expect(quote.fx).toEqual({ from: { amount: '12500.00', currency: 'INR' }, rate: 0.012 });
    const res = await call('POST', `/v1/bookings/${BOOKING}/payment-quote`, {
      method: 'upi',
      currency: 'XTS',
    });
    await expectProblem(res, 422, 'VALIDATION_FAILED');
  });

  it('rejects a missing or unavailable method', async () => {
    const missing = await call('POST', `/v1/bookings/${BOOKING}/payment-quote`, {});
    const body = await expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(body.errors[0].source.pointer).toBe('/method');
    const paypal = await call('POST', `/v1/bookings/${BOOKING}/payment-quote`, {
      method: 'paypal',
    });
    expect(await expectProblem(paypal, 422, 'PAYMENT_METHOD_UNAVAILABLE')).toMatchObject({
      reason: 'method_unavailable',
    });
  });

  it('POST / DELETE /bookings/{id}/credits split the amount to stored value', async () => {
    await data('POST', `/v1/bookings/${BOOKING}/payment-quote`, { method: 'card' });
    const wallet = await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max' });
    expectQuote(wallet);
    expect(wallet.credits).toEqual([
      { type: 'ota_wallet', amount: { amount: '1500.00', currency: 'INR' } },
    ]);
    // (12500 - 1500) + 2 % = 11220
    expect(wallet.fees.amount).toBe('220.00');
    expect(wallet.payable.amount).toBe('11220.00');

    const more = await data('POST', `/v1/bookings/${BOOKING}/credits`, {
      points: 400,
      giftCardCode: 'gift500',
      voucherId: 'vch_100',
    });
    expect(more.credits).toEqual([
      { type: 'ota_wallet', amount: { amount: '1500.00', currency: 'INR' } },
      { type: 'voucher', amount: { amount: '100.00', currency: 'INR' }, ref: 'vch_100' },
      { type: 'gift_card', amount: { amount: '500.00', currency: 'INR' }, ref: 'GIFT500' },
      { type: 'loyalty_points', amount: { amount: '100.00', currency: 'INR' }, ref: '400 pts' },
    ]);
    // (12500 - 2200) + 2 % = 10506
    expect(more.payable.amount).toBe('10506.00');

    const partial = await data('POST', `/v1/bookings/${BOOKING}/credits`, {
      wallet: { amount: '250.00', currency: 'INR' },
    });
    expect(partial.credits.find((c) => c.type === 'ota_wallet').amount.amount).toBe('250.00');

    const removed = await data('DELETE', `/v1/bookings/${BOOKING}/credits?type=loyalty_points`);
    expectQuote(removed);
    expect(removed.credits.map((c) => c.type).sort()).toEqual([
      'gift_card',
      'ota_wallet',
      'voucher',
    ]);
    const alias = await data('DELETE', `/v1/bookings/${BOOKING}/credits?type=wallet`);
    expect(alias.credits.map((c) => c.type).sort()).toEqual(['gift_card', 'voucher']);
    const all = await data('DELETE', `/v1/bookings/${BOOKING}/credits`);
    expect(all.credits).toEqual([]);
    expect(all.payable.amount).toBe('12750.00');
  });

  it('answers the documented credit errors and leaves the booking untouched', async () => {
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/credits`, { giftCardCode: 'NOPE' }),
      422,
      'GIFT_CARD_INVALID'
    );
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/credits`, {
        wallet: { amount: '9999.00', currency: 'INR' },
      }),
      422,
      'INSUFFICIENT_BALANCE'
    );
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/credits`, { points: 999999 }),
      422,
      'INSUFFICIENT_BALANCE'
    );
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/credits`, { voucherId: 'vch_other' }),
      422,
      'VOUCHER_NOT_APPLICABLE'
    );
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/credits`, {}),
      422,
      'VALIDATION_FAILED'
    );
    // A wallet credit is a Money above zero: a negative one would raise the payable.
    for (const amount of ['-500.00', '0.00', 'abc', 250]) {
      const body = await expectProblem(
        await call('POST', `/v1/bookings/${BOOKING}/credits`, {
          wallet: { amount, currency: 'INR' },
        }),
        422,
        'VALIDATION_FAILED'
      );
      expect(body.errors[0].source.pointer).toBe('/wallet');
    }
    await expectProblem(
      await call('DELETE', `/v1/bookings/${BOOKING}/credits?type=bitcoin`),
      422,
      'VALIDATION_FAILED'
    );
    const quote = await data('POST', `/v1/bookings/${BOOKING}/payment-quote`, { method: 'upi' });
    expect(quote.credits).toEqual([]);
  });

  it('GET /bookings/{id}/emi-plans prices the plans for the booking, filtered by bank', async () => {
    const plans = await data('GET', `/v1/bookings/${BOOKING}/emi-plans`);
    plans.forEach(expectEmiPlan);
    expect(plans).toEqual(fixture('emi-plans.json'));
    const hdfc = await data('GET', `/v1/bookings/${BOOKING}/emi-plans?bank=hdfc&bin=411111`);
    expect(hdfc.map((p) => p.id)).toEqual(['emi_hdfc_3', 'emi_hdfc_6']);
    // After a 1500 wallet credit the instalments shrink with the amount: 11000 × 1.03 / 3.
    await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max' });
    const [three] = await data('GET', `/v1/bookings/${BOOKING}/emi-plans?bank=HDFC`);
    expect(three.total.amount).toBe('11330.00');
    expect(three.monthly.amount).toBe('3776.67');
  });

  it('answers 404 for an unknown booking and 409 for one that is no longer payable', async () => {
    for (const [method, path, body] of [
      ['GET', '/payment-methods'],
      ['POST', '/payment-quote', { method: 'card' }],
      ['POST', '/credits', { wallet: 'max' }],
      ['DELETE', '/credits'],
      ['GET', '/emi-plans'],
      ['POST', '/payments', { method: 'card' }],
      ['GET', '/receipt'],
      ['GET', '/refunds'],
    ]) {
      const res = await call(method, `/v1/bookings/bkg_missing${path}`, body);
      await expectProblem(res, 404, 'NOT_FOUND');
    }
    for (const [method, path, body] of [
      ['GET', '/payment-methods'],
      ['POST', '/payment-quote', { method: 'card' }],
      ['POST', '/credits', { wallet: 'max' }],
      ['GET', '/emi-plans'],
      ['POST', '/payments', { method: 'card' }],
    ]) {
      const res = await call(method, `/v1/bookings/bkg_paid${path}`, body);
      expect(await expectProblem(res, 409, 'BOOKING_FAILED')).toMatchObject({
        stage: 'confirm',
        recoverable: false,
      });
    }
  });

  it('echoes X-Request-Id on problems', async () => {
    const res = await call('GET', '/v1/bookings/bkg_missing/receipt', undefined, {
      'x-request-id': 'req_abc',
    });
    const body = await expectProblem(res, 404, 'NOT_FOUND');
    expect(body.requestId).toBe('req_abc');
    expect(res.headers.get('x-request-id')).toBe('req_abc');
  });
});

// ── intents ──────────────────────────────────────────────────────────────────────────────────────

describe('payment intents', () => {
  it('POST /bookings/{id}/payments creates an intent for the quoted amount, idempotently', async () => {
    await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max' });
    const intent = await createIntent('card', { returnUrl: 'https://www.ota.com/return' }, 'k1');
    expectIntent(intent);
    expect(intent).toMatchObject({
      id: 'pi_0001',
      bookingId: BOOKING,
      status: 'requires_confirmation',
      amount: { amount: '11220.00', currency: 'INR' },
      method: { type: 'card', gateway: 'fake' },
      clientSecret: 'cs_pi_0001',
      returnUrl: 'https://www.ota.com/return',
      splits: [
        { type: 'ota_wallet', amount: { amount: '1500.00', currency: 'INR' }, status: 'reserved' },
      ],
      createdAt: '2026-03-01T10:00:00Z',
      expiresAt: '2026-03-01T10:30:00Z',
    });
    const replay = await data(
      'POST',
      `/v1/bookings/${BOOKING}/payments`,
      { method: 'card' },
      { status: 200, headers: { 'idempotency-key': 'k1' } }
    );
    expect(replay).toEqual(intent);
    const other = await createIntent('card', {}, 'k2');
    expect(other.id).toBe('pi_0002');
    const saved = await createIntent('card', { savedMethodId: 'sm_visa_4242' }, 'k3');
    expect(saved.method).toEqual({ type: 'card', gateway: 'fake', savedMethodId: 'sm_visa_4242' });
  });

  it('rejects an unavailable method and an unknown saved instrument', async () => {
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/payments`, { method: 'paypal' }),
      422,
      'PAYMENT_METHOD_UNAVAILABLE'
    );
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/payments`, {
        method: 'card',
        savedMethodId: 'sm_nope',
      }),
      404,
      'NOT_FOUND'
    );
  });

  it('card: confirm asks for one iframe action, then the next poll succeeds', async () => {
    const intent = await createIntent('card');
    const confirmed = await data('POST', `/v1/payments/${intent.id}/confirm`, { token: 'tok_ok' });
    expectIntent(confirmed);
    expect(confirmed.status).toBe('requires_action');
    expect(confirmed.action).toMatchObject({
      type: 'iframe',
      url: `${BASE}/mock/3ds/${intent.id}`,
      expiresAt: '2026-03-01T10:05:00Z',
    });
    const polled = await data('GET', `/v1/payments/${intent.id}`);
    expectIntent(polled);
    expect(polled.status).toBe('succeeded');
    expect((await data('GET', `/v1/payments/${intent.id}`)).status).toBe('succeeded');
    await expectProblem(
      await call('POST', `/v1/payments/${intent.id}/confirm`, { token: 'tok_ok' }),
      409,
      'CONFLICT'
    );
    // The booking is paid: no second payment, and the receipt is available.
    await expectProblem(
      await call('POST', `/v1/bookings/${BOOKING}/payments`, { method: 'card' }),
      409,
      'BOOKING_FAILED'
    );
  });

  it('card: a gateway proof or a frictionless token settles without a challenge', async () => {
    const a = await createIntent('card', {}, 'a');
    await data('POST', `/v1/payments/${a.id}/confirm`, { token: 'tok_ok' });
    const proven = await data('POST', `/v1/payments/${a.id}/confirm`, {
      gatewayPayload: { cres: 'ok' },
    });
    expect(proven.status).toBe('succeeded');
    server.use(...createHandlers());
    const b = await createIntent('emi', { emiPlanId: 'emi_hdfc_3' }, 'b');
    const direct = await data('POST', `/v1/payments/${b.id}/confirm`, {
      token: 'tok_frictionless',
    });
    expect(direct.status).toBe('succeeded');
  });

  it('upi: confirm goes to processing and succeeds after two polls', async () => {
    const intent = await createIntent('upi');
    const confirmed = await data('POST', `/v1/payments/${intent.id}/confirm`, {
      vpa: 'asha@okbank',
      upiFlow: 'collect',
    });
    expectIntent(confirmed);
    expect(confirmed.status).toBe('processing');
    const first = await data('GET', `/v1/payments/${intent.id}`);
    expectIntent(first);
    expect(first.status).toBe('processing');
    const second = await data('GET', `/v1/payments/${intent.id}`);
    expectIntent(second);
    expect(second.status).toBe('succeeded');
  });

  it('upi: the intent flow hands out a deep link and a QR payload first', async () => {
    const intent = await createIntent('upi');
    const confirmed = await data('POST', `/v1/payments/${intent.id}/confirm`, {
      upiFlow: 'intent',
    });
    expectIntent(confirmed);
    expect(confirmed.action).toMatchObject({
      type: 'upi_intent',
      deepLink: expect.stringMatching(/^upi:\/\/pay\?/),
      qr: expect.stringMatching(/^upi:\/\/pay\?/),
    });
    expect((await data('GET', `/v1/payments/${intent.id}`)).status).toBe('processing');
    expect((await data('GET', `/v1/payments/${intent.id}`)).status).toBe('succeeded');
  });

  it('upi: validates the address, declines declined@upi and never settles timeout@upi', async () => {
    const intent = await createIntent('upi', {}, 'u1');
    const res = await call('POST', `/v1/payments/${intent.id}/confirm`, { upiFlow: 'collect' });
    const body = await expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(body.errors[0].source.pointer).toBe('/vpa');

    await data('POST', `/v1/payments/${intent.id}/confirm`, { vpa: 'declined@upi' });
    expect((await data('GET', `/v1/payments/${intent.id}`)).status).toBe('processing');
    const failed = await data('GET', `/v1/payments/${intent.id}`);
    expectIntent(failed);
    expect(failed).toMatchObject({
      status: 'failed',
      failure: { code: 'PAYMENT_DECLINED', retryable: true },
    });

    const slow = await createIntent('upi', {}, 'u2');
    await data('POST', `/v1/payments/${slow.id}/confirm`, { vpa: 'timeout@upi' });
    for (let i = 0; i < 4; i += 1) {
      expect((await data('GET', `/v1/payments/${slow.id}`)).status).toBe('processing');
    }
  });

  it('netbanking: confirm asks for a redirect, then the next poll succeeds', async () => {
    const intent = await createIntent('netbanking', { returnUrl: 'https://www.ota.com/return' });
    await expectProblem(
      await call('POST', `/v1/payments/${intent.id}/confirm`, {}),
      422,
      'VALIDATION_FAILED'
    );
    const confirmed = await data('POST', `/v1/payments/${intent.id}/confirm`, {
      bankCode: 'HDFC',
    });
    expectIntent(confirmed);
    expect(confirmed.status).toBe('requires_action');
    expect(confirmed.action.type).toBe('redirect');
    const url = new URL(confirmed.action.url);
    expect(url.origin).toBe('https://bank.example');
    expect(url.searchParams.get('intent')).toBe(intent.id);
    expect(url.searchParams.get('bank')).toBe('HDFC');
    expect(url.searchParams.get('return')).toBe('https://www.ota.com/return');
    expect((await data('GET', `/v1/payments/${intent.id}`)).status).toBe('succeeded');
  });

  it('a gateway proof settles the pending action of any method', async () => {
    const bank = await createIntent('netbanking', {}, 'g1');
    const redirected = await data('POST', `/v1/payments/${bank.id}/confirm`, { bankCode: 'HDFC' });
    expect(redirected.status).toBe('requires_action');
    const settled = await data('POST', `/v1/payments/${bank.id}/confirm`, {
      gatewayPayload: { txn: 'T1' },
    });
    expectIntent(settled);
    expect(settled.status).toBe('succeeded');
    server.use(...createHandlers());
    const upi = await createIntent('upi', {}, 'g2');
    await data('POST', `/v1/payments/${upi.id}/confirm`, { upiFlow: 'intent' });
    const approved = await data('POST', `/v1/payments/${upi.id}/confirm`, {
      gatewayPayload: { approved: true },
    });
    expectIntent(approved);
    expect(approved.status).toBe('succeeded');
    // Without a pending action a proof alone is not an instrument: the method's own rules apply.
    server.use(...createHandlers());
    const fresh = await createIntent('netbanking', {}, 'g3');
    await expectProblem(
      await call('POST', `/v1/payments/${fresh.id}/confirm`, { gatewayPayload: { txn: 'T2' } }),
      422,
      'VALIDATION_FAILED'
    );
  });

  it('wallet: processing, then succeeded; ota_wallet settles at once', async () => {
    const intent = await createIntent('wallet', {}, 'w1');
    const confirmed = await data('POST', `/v1/payments/${intent.id}/confirm`, {
      walletProvider: 'paytm',
    });
    expect(confirmed.status).toBe('processing');
    expect((await data('GET', `/v1/payments/${intent.id}`)).status).toBe('succeeded');
    server.use(...createHandlers());
    const own = await createIntent('ota_wallet', {}, 'w2');
    const settled = await data('POST', `/v1/payments/${own.id}/confirm`, {});
    expectIntent(settled);
    expect(settled.status).toBe('succeeded');
  });

  it('an intent fully covered by credits is settled at creation', async () => {
    server.use(
      ...createHandlers({
        amount: { amount: '1200.00', currency: 'INR' },
        wallet: { balance: { amount: '5000.00', currency: 'INR' } },
      })
    );
    const quote = await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max' });
    expect(quote.payable.amount).toBe('0.00');
    expect(quote.credits[0].amount.amount).toBe('1200.00');
    const intent = await createIntent('ota_wallet');
    expectIntent(intent);
    expect(intent.status).toBe('succeeded');
    expect(intent.splits).toEqual([
      { type: 'ota_wallet', amount: { amount: '1200.00', currency: 'INR' }, status: 'captured' },
    ]);
  });

  it('tok_declined fails the intent with a 402 problem (reason declined)', async () => {
    const intent = await createIntent('card', {}, 'd1');
    const res = await call('POST', `/v1/payments/${intent.id}/confirm`, { token: 'tok_declined' });
    expect(await expectProblem(res, 402, 'PAYMENT_DECLINED')).toMatchObject({
      reason: 'declined',
      retryable: true,
      intentId: intent.id,
    });
    const failed = await data('GET', `/v1/payments/${intent.id}`);
    expectIntent(failed);
    expect(failed).toMatchObject({
      status: 'failed',
      failure: { code: 'PAYMENT_DECLINED', message: 'Your card was declined', retryable: true },
    });
    // The booking stays payable: a new intent can be created.
    const again = await createIntent('card', {}, 'd2');
    expect(again.status).toBe('requires_confirmation');
    const funds = await call('POST', `/v1/payments/${again.id}/confirm`, {
      token: 'tok_insufficient_funds',
    });
    expect(await expectProblem(funds, 402, 'PAYMENT_INSUFFICIENT_FUNDS')).toMatchObject({
      reason: 'insufficient_funds',
    });
  });

  it('POST /payments/{id}/cancel works while the intent is not terminal', async () => {
    const intent = await createIntent('upi', {}, 'c1');
    await data('POST', `/v1/payments/${intent.id}/confirm`, { upiFlow: 'intent' });
    const cancelled = await data('POST', `/v1/payments/${intent.id}/cancel`);
    expectIntent(cancelled);
    expect(cancelled.status).toBe('cancelled');
    expect((await data('GET', `/v1/payments/${intent.id}`)).status).toBe('cancelled');
    await expectProblem(await call('POST', `/v1/payments/${intent.id}/cancel`), 409, 'CONFLICT');
    await expectProblem(await call('POST', '/v1/payments/pi_nope/cancel'), 404, 'NOT_FOUND');
    await expectProblem(await call('POST', '/v1/payments/pi_nope/confirm', {}), 404, 'NOT_FOUND');
    await expectProblem(await call('GET', '/v1/payments/pi_nope'), 404, 'NOT_FOUND');
  });
});

// ── saved instruments, receipt, refunds ──────────────────────────────────────────────────────────

describe('saved methods, receipt and refunds', () => {
  it('GET / DELETE / POST default on /me/payment-methods', async () => {
    const list = await data('GET', '/v1/me/payment-methods', undefined, { headers: AUTH });
    list.forEach(expectSavedMethod);
    expect(list).toEqual(fixture('saved-methods.json'));

    const updated = await data('POST', '/v1/me/payment-methods/sm_mc_4444/default', undefined, {
      headers: AUTH,
    });
    updated.forEach(expectSavedMethod);
    expect(updated.filter((m) => m.isDefault).map((m) => m.id)).toEqual(['sm_mc_4444']);

    const gone = await call('DELETE', '/v1/me/payment-methods/sm_mc_4444', undefined, AUTH);
    expect(gone.status).toBe(204);
    expect(await gone.text()).toBe('');
    const after = await data('GET', '/v1/me/payment-methods', undefined, { headers: AUTH });
    expect(after.map((m) => m.id)).toEqual(['sm_visa_4242', 'sm_upi_asha']);
    // Removing the default promotes another instrument.
    expect(after.filter((m) => m.isDefault).map((m) => m.id)).toEqual(['sm_visa_4242']);

    await expectProblem(
      await call('DELETE', '/v1/me/payment-methods/sm_nope', undefined, AUTH),
      404,
      'NOT_FOUND'
    );
    await expectProblem(
      await call('POST', '/v1/me/payment-methods/sm_nope/default', undefined, AUTH),
      404,
      'NOT_FOUND'
    );
  });

  it('requires a signed-in user on /me routes (unless requireAuth is off)', async () => {
    for (const [method, path] of [
      ['GET', '/v1/me/payment-methods'],
      ['DELETE', '/v1/me/payment-methods/sm_visa_4242'],
      ['POST', '/v1/me/payment-methods/sm_visa_4242/default'],
    ]) {
      await expectProblem(await call(method, path), 401, 'UNAUTHENTICATED');
    }
    server.use(...createHandlers({ requireAuth: false, savedMethods: [] }));
    expect(await data('GET', '/v1/me/payment-methods')).toEqual([]);
  });

  it('a paid card with saveMethod is added to the saved instruments', async () => {
    const intent = await createIntent('card', { saveMethod: true });
    await data('POST', `/v1/payments/${intent.id}/confirm`, { token: 'tok_frictionless' });
    const list = await data('GET', '/v1/me/payment-methods', undefined, { headers: AUTH });
    list.forEach(expectSavedMethod);
    expect(list).toHaveLength(4);
    expect(list[3]).toMatchObject({ type: 'card', last4: '1111', isDefault: false });
  });

  it('GET /bookings/{id}/receipt is available once the booking is paid', async () => {
    const before = await data('GET', `/v1/bookings/${BOOKING}/receipt`);
    expectDocument(before);
    expect(before).toEqual({ type: 'receipt', label: 'Payment receipt', available: false });
    const intent = await createIntent('ota_wallet');
    await data('POST', `/v1/payments/${intent.id}/confirm`, {});
    const after = await data('GET', `/v1/bookings/${BOOKING}/receipt`);
    expectDocument(after);
    expect(after).toEqual({
      type: 'receipt',
      label: 'Payment receipt',
      url: `${BASE}/v1/bookings/${BOOKING}/documents/receipt`,
      available: true,
    });
    expectDocument(await data('GET', '/v1/bookings/bkg_paid/receipt'));
  });

  it('GET /bookings/{id}/refunds lists the refunds of the booking', async () => {
    expect(await data('GET', `/v1/bookings/${BOOKING}/refunds`)).toEqual([]);
    const refunds = await data('GET', '/v1/bookings/bkg_refunded/refunds');
    refunds.forEach(expectRefund);
    expect(refunds).toEqual(fixture('refunds.json'));
    server.use(
      ...createHandlers({
        refunds: { bkg_7: [{ ...fixture('refunds.json')[0], id: 'rf_7', bookingId: 'x' }] },
      })
    );
    const seeded = await data('GET', '/v1/bookings/bkg_7/refunds');
    seeded.forEach(expectRefund);
    expect(seeded[0]).toMatchObject({ id: 'rf_7', bookingId: 'bkg_7' });
  });

  it('seeds bookings, wallet and latency through the options', async () => {
    server.use(
      ...createHandlers({
        delayMs: 5,
        bookings: {
          bkg_small: { amount: { amount: '999.50', currency: 'INR' } },
          bkg_done: { status: 'cancelled' },
        },
        wallet: { balance: { amount: '0.00', currency: 'INR' }, points: 10, pointValue: '1.00' },
        giftCards: { XMAS: { amount: '50.00', currency: 'INR' } },
        vouchers: {},
      })
    );
    const started = Date.now();
    const quote = await data('POST', '/v1/bookings/bkg_small/payment-quote', { method: 'card' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(4);
    expect(quote.payable.amount).toBe('1019.49');
    const methods = await data('GET', '/v1/bookings/bkg_small/payment-methods');
    expect(methods.find((m) => m.type === 'ota_wallet')).toMatchObject({
      available: false,
      unavailableReason: 'Your wallet is empty',
    });
    const credits = await data('POST', '/v1/bookings/bkg_small/credits', {
      points: 'max',
      giftCardCode: 'XMAS',
    });
    expect(credits.credits).toEqual([
      { type: 'gift_card', amount: { amount: '50.00', currency: 'INR' }, ref: 'XMAS' },
      { type: 'loyalty_points', amount: { amount: '10.00', currency: 'INR' }, ref: '10 pts' },
    ]);
    await expectProblem(
      await call('GET', '/v1/bookings/bkg_done/payment-methods'),
      409,
      'BOOKING_FAILED'
    );
  });
});

// ── gateway orders and PayPal ────────────────────────────────────────────────────────────────────

describe('gateway order ids and the PayPal method', () => {
  it('sets gatewayOrderId on intents of the gateways that open on an order, and only on those', async () => {
    const razorpay = await createIntent('card', { gateway: 'razorpay' }, 'key_rzp');
    expectIntent(razorpay);
    expect(razorpay.method).toEqual({ type: 'card', gateway: 'razorpay' });
    expect(razorpay.gatewayOrderId).toBe(`order_${razorpay.id}`);
    const paypal = await createIntent('card', { gateway: 'paypal' }, 'key_pp');
    expect(paypal.gatewayOrderId).toMatch(/^ORDER-[A-Z0-9]+$/);
    expect(paypal.gatewayOrderId).not.toBe(razorpay.gatewayOrderId);
    for (const gateway of [undefined, 'stripe']) {
      const other = await createIntent('card', gateway ? { gateway } : {}, `key_${gateway}`);
      expect(other).not.toHaveProperty('gatewayOrderId');
    }
    // The order id is part of the intent for as long as it lives.
    const polled = await data('GET', `/v1/payments/${razorpay.id}`);
    expect(polled.gatewayOrderId).toBe(razorpay.gatewayOrderId);
  });

  it('offers PayPal for a booking charged in a currency PayPal takes', async () => {
    server.use(...createHandlers({ amount: { amount: '150.00', currency: 'USD' } }));
    const methods = await data('GET', '/v1/bookings/bkg_usd/payment-methods');
    methods.forEach(expectMethod);
    const paypal = methods.find((m) => m.type === 'paypal');
    expect(paypal).toMatchObject({ gateway: 'paypal', available: true, currency: 'USD' });
    expect(paypal).not.toHaveProperty('unavailableReason');
    const quote = await data('POST', '/v1/bookings/bkg_usd/payment-quote', { method: 'paypal' });
    expect(quote.payable).toEqual({ amount: '150.00', currency: 'USD' });
    const intent = await data(
      'POST',
      '/v1/bookings/bkg_usd/payments',
      { method: 'paypal' },
      { status: 201 }
    );
    expectIntent(intent);
    expect(intent.method).toEqual({ type: 'paypal', gateway: 'paypal' });
    expect(intent.gatewayOrderId).toMatch(/^ORDER-/);
    // The approval the PayPal adapter hands over settles it.
    const paid = await data('POST', `/v1/payments/${intent.id}/confirm`, {
      gatewayPayload: { orderID: intent.gatewayOrderId, payerID: 'PAYER-1' },
    });
    expect(paid.status).toBe('succeeded');

    // Elsewhere it stays unavailable, and says for which currency.
    server.use(...createHandlers({ amount: { amount: '500.00', currency: 'AED' } }));
    const local = await data('GET', '/v1/bookings/bkg_aed/payment-methods');
    expect(local.find((m) => m.type === 'paypal')).toMatchObject({
      available: false,
      unavailableReason: 'PayPal is not available for bookings charged in AED',
    });
    // A catalogue of the host's own is taken as it is.
    server.use(
      ...createHandlers({
        amount: { amount: '150.00', currency: 'USD' },
        methods: fixture('methods.json'),
      })
    );
    const own = await data('GET', '/v1/bookings/bkg_usd/payment-methods');
    expect(own.find((m) => m.type === 'paypal').available).toBe(false);
  });
});

// ── shared backend state ─────────────────────────────────────────────────────────────────────────

describe('shared mock db (options.db)', () => {
  const NOW = Date.parse('2026-12-14T10:00:00Z');
  const INR = (amount) => ({ amount, currency: 'INR' });
  /** A route of the wallet handlers, signed in (its histories answer `{ data, meta }` pages). */
  const me = async (path) => {
    const res = await call('GET', path, undefined, AUTH);
    expect(res.status, path).toBe(200);
    return (await res.json()).data;
  };
  /** The four kinds of stored value, applied to the default booking and paid by card. */
  async function payWithCredits() {
    const quote = await data('POST', `/v1/bookings/${BOOKING}/credits`, {
      wallet: INR('600.00'),
      points: 400,
      giftCardCode: 'gc-100',
      voucherId: 'vch_refund_1',
    });
    expect(quote.credits).toEqual([
      { type: 'voucher', amount: INR('1200.00'), ref: 'vch_refund_1' },
      { type: 'gift_card', amount: INR('100.00'), ref: 'GC-100' },
      { type: 'loyalty_points', amount: INR('100.00'), ref: '400 pts' },
      { type: 'ota_wallet', amount: INR('600.00') },
    ]);
    const intent = await createIntent('card', {}, 'key_shared');
    return data('POST', `/v1/payments/${intent.id}/confirm`, { token: 'tok_frictionless' });
  }

  it('spends the stored value the wallet routes show, and they show what was spent', async () => {
    const db = createMockDb({ now: () => NOW });
    server.use(...createWalletHandlers({ db }), ...createHandlers({ db }));
    // The wallet of the wallet handlers: 1500.00 cash + 250.00 promo, 4000 points.
    expect(await me('/v1/me/wallet')).toMatchObject({ cash: INR('1500.00'), promo: INR('250.00') });
    const methods = await data('GET', `/v1/bookings/${BOOKING}/payment-methods`);
    expect(methods.find((m) => m.type === 'ota_wallet').options).toEqual({
      maxAmount: INR('1750.00'),
    });
    const max = await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max' });
    expect(max.credits).toEqual([{ type: 'ota_wallet', amount: INR('1750.00') }]);
    // Applying a credit reserves nothing in the wallet: only a payment that succeeds spends it.
    expect(await me('/v1/me/wallet')).toMatchObject({ cash: INR('1500.00'), promo: INR('250.00') });

    const paid = await payWithCredits();
    expect(paid.status).toBe('succeeded');
    expect(paid.splits.map((s) => s.status)).toEqual([
      'captured',
      'captured',
      'captured',
      'captured',
    ]);

    // Promotional credit goes first, the rest comes out of the cash balance.
    expect(await me('/v1/me/wallet')).toEqual({
      cash: INR('1150.00'),
      promo: INR('0.00'),
      expiring: [],
    });
    const movements = await me('/v1/me/wallet/transactions?limit=3');
    expect(
      movements.map((m) => [m.type, m.bucket, m.amount.amount, m.balanceAfter.amount])
    ).toEqual([
      ['debit', 'cash', '350.00', '1150.00'],
      ['debit', 'promo', '250.00', '0.00'],
      ['credit', 'promo', '150.00', '250.00'],
    ]);
    expect(movements[0]).toMatchObject({ source: 'booking', bookingId: BOOKING });
    expect(await me('/v1/me/loyalty')).toMatchObject({
      points: 3600,
      pointsValue: INR('900.00'),
    });
    expect((await me('/v1/me/loyalty/history?limit=1'))[0]).toMatchObject({
      type: 'redeem',
      points: 400,
      bookingId: BOOKING,
      balanceAfter: 3600,
    });
    const vouchers = await me('/v1/me/vouchers');
    expect(vouchers.find((v) => v.id === 'vch_refund_1').remaining).toEqual(INR('0.00'));
    expect(vouchers.find((v) => v.id === 'vch_100').remaining).toEqual(INR('100.00'));
    const card = await data('POST', '/v1/gift-cards/check', { code: 'GC-100' });
    expect(card.balance).toEqual(INR('0.00'));
    // What is spent cannot be applied again.
    await expectProblem(
      await call('POST', '/v1/bookings/bkg_next/credits', { voucherId: 'vch_refund_1' }),
      422,
      'VOUCHER_NOT_APPLICABLE'
    );
    await expectProblem(
      await call('POST', '/v1/bookings/bkg_next/credits', { giftCardCode: 'GC-100' }),
      422,
      'GIFT_CARD_INVALID'
    );
    await expectProblem(
      await call('POST', '/v1/bookings/bkg_next/credits', { wallet: INR('1150.01') }),
      422,
      'INSUFFICIENT_BALANCE'
    );
  });

  it('ends in the same state whichever handlers are asked first', async () => {
    const db = createMockDb({ now: () => NOW });
    server.use(...createWalletHandlers({ db }), ...createHandlers({ db }));
    // No wallet route was called before the payment.
    expect((await payWithCredits()).status).toBe('succeeded');
    expect(await me('/v1/me/wallet')).toEqual({
      cash: INR('1150.00'),
      promo: INR('0.00'),
      expiring: [],
    });
    const movements = await me('/v1/me/wallet/transactions');
    expect(movements.slice(0, 2).map((m) => m.type)).toEqual(['debit', 'debit']);
    // The history the wallet handlers seed is still there, under the two new movements.
    expect(movements.length).toBeGreaterThan(2);
    expect(movements.slice(2).map((m) => m.id)).toContain('wtx_0008');
    expect((await me('/v1/me/loyalty/history')).length).toBeGreaterThan(1);
    // The other collections of the wallet handlers were left to them.
    expect((await me('/v1/me/coupons')).length).toBeGreaterThan(0);
    expect((await me('/v1/me/gift-cards')).map((c) => c.code)).toContain('GC-MINE-500');
  });

  it("leaves the wallet handlers' own seed to them: reading stored value writes nothing they would seed", async () => {
    const db = createMockDb({ now: () => NOW });
    server.use(
      ...createWalletHandlers({
        db,
        balance: { cash: INR('40.00'), promo: INR('0.00'), expiring: [] },
        loyalty: { tier: 'Gold', points: 80, pointsValue: INR('20.00'), benefits: [] },
        giftCards: [{ id: 'gc_own', code: 'OWN-25', balance: INR('25.00') }],
        vouchers: [
          { id: 'vch_own', code: 'VCH-OWN', amount: INR('15.00'), remaining: INR('15.00') },
        ],
      }),
      ...createHandlers({ db })
    );
    // The payment routes are asked first. Until the wallet handlers were asked they answer from
    // the fixtures those handlers seed by default …
    const methods = await data('GET', `/v1/bookings/${BOOKING}/payment-methods`);
    expect(methods.find((m) => m.type === 'ota_wallet').options).toEqual({
      maxAmount: INR('1750.00'),
    });
    const early = await data('POST', `/v1/bookings/${BOOKING}/credits`, {
      points: 'max',
      giftCardCode: 'GC-100',
      voucherId: 'vch_100',
    });
    expect(early.credits.map((c) => c.type)).toEqual(['voucher', 'gift_card', 'loyalty_points']);
    await data('DELETE', `/v1/bookings/${BOOKING}/credits`);
    // … and wrote none of it: the db holds no record the wallet handlers would then skip.
    for (const name of ['balance', 'loyalty', 'giftCards', 'vouchers', 'transactions']) {
      expect(db.collection(`wallet.${name}`).size, name).toBe(0);
    }
    // The wallet handlers seed what they were given, and the payment routes follow.
    expect(await me('/v1/me/wallet')).toEqual({
      cash: INR('40.00'),
      promo: INR('0.00'),
      expiring: [],
    });
    const quote = await data('POST', `/v1/bookings/${BOOKING}/credits`, {
      wallet: 'max',
      points: 'max',
      giftCardCode: 'own-25',
      voucherId: 'vch_own',
    });
    expect(quote.credits).toEqual([
      { type: 'voucher', amount: INR('15.00'), ref: 'vch_own' },
      { type: 'gift_card', amount: INR('25.00'), ref: 'OWN-25' },
      { type: 'loyalty_points', amount: INR('20.00'), ref: '80 pts' },
      { type: 'ota_wallet', amount: INR('40.00') },
    ]);
    await expectProblem(
      await call('POST', '/v1/bookings/bkg_next/credits', { giftCardCode: 'GC-100' }),
      422,
      'GIFT_CARD_INVALID'
    );
    const intent = await createIntent('card', {}, 'key_own_seed');
    const paid = await data('POST', `/v1/payments/${intent.id}/confirm`, {
      token: 'tok_frictionless',
    });
    expect(paid.status).toBe('succeeded');
    expect(await me('/v1/me/wallet')).toMatchObject({ cash: INR('0.00') });
    expect((await me('/v1/me/loyalty')).points).toBe(0);

    // What the wallet handlers seeded as empty stays empty: no fixture is poured into it.
    const bare = createMockDb({ now: () => NOW });
    server.use(
      ...createWalletHandlers({ db: bare, giftCards: [], vouchers: [], transactions: [] }),
      ...createHandlers({ db: bare })
    );
    expect(await me('/v1/me/gift-cards')).toEqual([]);
    await expectProblem(
      await call('POST', '/v1/bookings/bkg_bare/credits', { giftCardCode: 'GC-100' }),
      422,
      'GIFT_CARD_INVALID'
    );
    await expectProblem(
      await call('POST', '/v1/bookings/bkg_bare/credits', { voucherId: 'vch_100' }),
      422,
      'VOUCHER_NOT_APPLICABLE'
    );
    await data('POST', '/v1/bookings/bkg_bare/credits', { wallet: INR('100.00') });
    const spent = await data(
      'POST',
      '/v1/bookings/bkg_bare/payments',
      { method: 'card' },
      { status: 201 }
    );
    await data('POST', `/v1/payments/${spent.id}/confirm`, { token: 'tok_frictionless' });
    expect(await me('/v1/me/gift-cards')).toEqual([]);
    expect(await me('/v1/me/vouchers')).toEqual([]);
    // The one movement of the payment (promotional credit first), not the fixture's history.
    const history = await me('/v1/me/wallet/transactions');
    expect(history.map((m) => [m.type, m.bucket, m.amount.amount])).toEqual([
      ['debit', 'promo', '100.00'],
    ]);
  });

  it('spends nothing for a payment that fails or is cancelled, and rejects expired or foreign value', async () => {
    const db = createMockDb({ now: () => NOW });
    server.use(...createWalletHandlers({ db }), ...createHandlers({ db }));
    await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max', points: 'max' });
    const declined = await createIntent('card', {}, 'key_declined');
    await expectProblem(
      await call('POST', `/v1/payments/${declined.id}/confirm`, { token: 'tok_declined' }),
      402,
      'PAYMENT_DECLINED'
    );
    const cancelled = await createIntent('upi', {}, 'key_cancelled');
    expect((await data('POST', `/v1/payments/${cancelled.id}/cancel`)).status).toBe('cancelled');
    expect(await me('/v1/me/wallet')).toMatchObject({ cash: INR('1500.00'), promo: INR('250.00') });
    expect((await me('/v1/me/loyalty')).points).toBe(4000);

    // GC-EXPIRED ended in June, GC-USD-50 is in another currency, GC-PIN-250 needs its PIN (which
    // the credits route does not take), vch_expired and vch_spent have nothing to give.
    for (const giftCardCode of ['GC-EXPIRED', 'GC-USD-50', 'GC-PIN-250', 'GC-SPENT']) {
      await expectProblem(
        await call('POST', `/v1/bookings/${BOOKING}/credits`, { giftCardCode }),
        422,
        'GIFT_CARD_INVALID'
      );
    }
    for (const voucherId of ['vch_expired', 'vch_spent', 'vch_nope']) {
      await expectProblem(
        await call('POST', `/v1/bookings/${BOOKING}/credits`, { voucherId }),
        422,
        'VOUCHER_NOT_APPLICABLE'
      );
    }
  });

  it('seeds its own options into an empty db, in the shapes of the wallet handlers', async () => {
    const db = createMockDb({ now: () => NOW });
    server.use(
      ...createWalletHandlers({ db }),
      ...createHandlers({
        db,
        wallet: { balance: INR('80.00'), points: 20, pointValue: '0.50' },
        giftCards: { XMAS: INR('50.00') },
        vouchers: { vch_x: INR('30.00') },
      })
    );
    const quote = await data('POST', `/v1/bookings/${BOOKING}/credits`, {
      wallet: 'max',
      points: 'max',
      giftCardCode: 'xmas',
      voucherId: 'vch_x',
    });
    expect(quote.credits).toEqual([
      { type: 'voucher', amount: INR('30.00'), ref: 'vch_x' },
      { type: 'gift_card', amount: INR('50.00'), ref: 'XMAS' },
      { type: 'loyalty_points', amount: INR('10.00'), ref: '20 pts' },
      { type: 'ota_wallet', amount: INR('80.00') },
    ]);
    expect(await me('/v1/me/wallet')).toEqual({
      cash: INR('80.00'),
      promo: INR('0.00'),
      expiring: [],
    });
    expect(await me('/v1/me/loyalty')).toMatchObject({ points: 20, pointsValue: INR('10.00') });
    expect((await me('/v1/me/vouchers')).map((v) => v.id)).toEqual(['vch_x']);
    // Records that are in the db already win over the options.
    const seeded = createMockDb({ now: () => NOW });
    seeded.collection('wallet.balance').set('me', {
      cash: INR('10.00'),
      promo: INR('5.00'),
      expiring: [],
    });
    server.use(...createHandlers({ db: seeded, wallet: { balance: INR('80.00') } }));
    const mine = await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max' });
    expect(mine.credits).toEqual([{ type: 'ota_wallet', amount: INR('15.00') }]);
  });

  it('keeps the stored value of a backend without a db to itself', async () => {
    server.use(...createHandlers({ now: () => NOW }));
    const quote = await data('POST', `/v1/bookings/${BOOKING}/credits`, { wallet: 'max' });
    expect(quote.credits).toEqual([{ type: 'ota_wallet', amount: INR('1500.00') }]);
    const intent = await createIntent('card', {}, 'key_private');
    await data('POST', `/v1/payments/${intent.id}/confirm`, { token: 'tok_frictionless' });
    // Spent: the next booking finds the wallet empty.
    const methods = await data('GET', '/v1/bookings/bkg_next/payment-methods');
    expect(methods.find((m) => m.type === 'ota_wallet')).toMatchObject({
      available: false,
      unavailableReason: 'Your wallet is empty',
    });
  });

  it('reads what a booking owes from the bookings collection, else the default amount', async () => {
    const db = createMockDb({ now: () => NOW });
    const EUR = (amount) => ({ amount, currency: 'EUR' });
    // As the booking handlers keep an order: the Amadeus order, priced per flight offer.
    db.collection('bookings').set('ord_1', {
      id: 'ord_1',
      status: 'created',
      order: {
        flightOffers: [
          { price: { currency: 'EUR', total: '300.00', grandTotal: '300.50' } },
          { price: { currency: 'EUR', total: '100.00' } },
        ],
      },
    });
    // A `Booking` record states what is due.
    db.collection('bookings').set('bkg_due', {
      id: 'bkg_due',
      payment: { total: EUR('900.00'), paid: EUR('400.00'), due: EUR('500.00') },
    });
    db.collection('bookings').set('bkg_cart', { id: 'bkg_cart', itineraryId: 'itn_9' });
    db.collection('itineraries').set('itn_9', { id: 'itn_9', price: { total: EUR('75.25') } });
    server.use(...createHandlers({ db, amount: EUR('42.00') }));
    const payable = async (id) =>
      (await data('POST', `/v1/bookings/${id}/payment-quote`, { method: 'upi' })).payable;
    expect(await payable('ord_1')).toEqual(EUR('400.50'));
    expect(await payable('bkg_due')).toEqual(EUR('500.00'));
    expect(await payable('bkg_cart')).toEqual(EUR('75.25'));
    // Not in the collection: the default amount.
    expect(await payable('bkg_unknown')).toEqual(EUR('42.00'));
    // The intent is for what the booking owes; the card surcharge is 2 %.
    const intent = await data(
      'POST',
      '/v1/bookings/ord_1/payments',
      { method: 'card' },
      { status: 201 }
    );
    expect(intent.amount).toEqual(EUR('408.51'));
    // An explicit seed of this file still wins.
    server.use(...createHandlers({ db, bookings: { ord_1: { amount: EUR('10.00') } } }));
    expect(await payable('ord_1')).toEqual(EUR('10.00'));
    // A booking the db holds as fully paid is not payable: no intent that succeeds for nothing.
    db.collection('bookings').set('bkg_settled', {
      id: 'bkg_settled',
      payment: { total: EUR('900.00'), paid: EUR('900.00'), due: EUR('0.00') },
    });
    server.use(...createHandlers({ db }));
    for (const [method, path] of [
      ['GET', '/v1/bookings/bkg_settled/payment-methods'],
      ['POST', '/v1/bookings/bkg_settled/payment-quote'],
      ['POST', '/v1/bookings/bkg_settled/payments'],
    ]) {
      const problem = await expectProblem(
        await call(method, path, method === 'POST' ? { method: 'upi' } : undefined),
        409,
        'BOOKING_FAILED'
      );
      expect(problem.bookingStatus, path).toBe('paid');
    }
    const receipt = await data('GET', '/v1/bookings/bkg_settled/receipt');
    expect(receipt.available).toBe(true);
  });
});
