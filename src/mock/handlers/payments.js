/**
 * MSW handlers for the OTA payments backend (docs/api/07-booking.md §2, docs/BACKEND-MAPPING.md §2.8;
 * every route is backend‑defined, none is Amadeus‑shaped). `createHandlers(options)` returns the
 * handlers of one independent, in‑memory backend: payment methods of a booking, quotes with
 * surcharges / credits / FX, stored‑value credits, EMI plans, payment intents whose `confirm` drives
 * the status by method (card / EMI → one `iframe` action, then `succeeded` on the next poll; UPI →
 * `processing`, then `succeeded` after two polls; net‑banking → one `redirect` action, then
 * `succeeded`; wallet → `processing`, then `succeeded`; token `tok_declined` → `402` declined; a
 * `gatewayPayload` settles whatever action is pending), cancel while not terminal, saved
 * instruments, receipt and refunds. An intent on a gateway whose checkout opens on an order the
 * backend created (`paypal`, `razorpay`) carries that order as `gatewayOrderId`; the built‑in
 * PayPal method is available for a booking charged in a currency PayPal takes (not in INR, the
 * default). Amounts are computed exactly, in minor units (percentage surcharges and EMI instalments
 * rounded half up). What a booking owes is read from `db.collection('bookings')` when the booking
 * handlers keep the booking there (read only; one that owes nothing there is paid: `409`), else it
 * is `options.amount`.
 * Stored value — the wallet balance, loyalty points, gift cards and vouchers — lives in the
 * `wallet.balance`, `wallet.loyalty`, `wallet.giftCards` and `wallet.vouchers` collections of the
 * mock db (`options.db`, else a private one), in the shapes of the wallet handlers that own them:
 * a credit applied to a booking reserves nothing, and a payment that succeeds spends it there
 * (promotional credit before cash; a movement is added to `wallet.transactions` /
 * `wallet.loyaltyHistory`), so `GET /v1/me/wallet` shows it. Records already in the db are never
 * replaced. A record that is missing is seeded from this file's options when they name it. Without
 * such an option a private db gets this file's defaults, while a shared db is left to the wallet
 * handlers: they seed it — from their own options — when they are first asked, and until then
 * this file reads the fixtures they seed by default without writing them (only a payment that has
 * to spend stored value nobody seeded yet writes those fixtures), so both files find one state
 * whichever is asked first. URLs are `baseUrl` + the path of `createEndpoints().get(key)`; successes answer
 * `{ data }` envelopes, failures RFC 9457 `application/problem+json` documents `{ type, title,
 * status, detail, code, requestId }`. Dev / test only: it never talks to a real gateway, keeps no
 * module‑level mutable state (bookings, intents and saved instruments live in the closure of one
 * `createHandlers()` call, stored value in the db) and must never be imported by `src/index.js`.
 * It must not write a collection of another handlers file other than the stored value named above.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import {
  add,
  compare,
  isZero,
  money,
  multiply,
  subtract,
  toMinor,
  fromMinor,
} from '../../utils/money.js';
import { createMockDb, isMockDb } from '../db.js';
import methodsFixture from '../fixtures/payments/methods.json';
import emiPlansFixture from '../fixtures/payments/emi-plans.json';
import savedMethodsFixture from '../fixtures/payments/saved-methods.json';
import actionsFixture from '../fixtures/payments/actions.json';
import receiptFixture from '../fixtures/payments/receipt.json';
import refundsFixture from '../fixtures/payments/refunds.json';
import walletBalanceFixture from '../fixtures/wallet/balance.json';
import walletTransactionsFixture from '../fixtures/wallet/transactions.json';
import walletLoyaltyFixture from '../fixtures/wallet/loyalty.json';
import walletLoyaltyHistoryFixture from '../fixtures/wallet/loyalty-history.json';
import walletGiftCardsFixture from '../fixtures/wallet/gift-cards.json';
import walletVouchersFixture from '../fixtures/wallet/vouchers.json';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').PaymentMethod} PaymentMethod */
/** @typedef {import('../../types.js').PaymentMethodType} PaymentMethodType */
/** @typedef {import('../../types.js').PaymentQuote} PaymentQuote */
/** @typedef {import('../../types.js').PaymentIntent} PaymentIntent */
/** @typedef {import('../../types.js').PaymentAction} PaymentAction */
/** @typedef {import('../../types.js').SavedMethod} SavedMethod */
/** @typedef {import('../../types.js').EmiPlan} EmiPlan */
/** @typedef {import('../../types.js').Refund} Refund */

/**
 * Options of `createHandlers`.
 * @typedef {Object} PaymentsMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default: the clock of `db`, which is
 *   `Date.now` for a private one).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db): the
 *   stored value is kept in its `wallet.*` collections and what a booking owes is read from its
 *   `bookings` collection (see the file header).
 * @property {Money} [amount]  Amount owed by a booking that is neither seeded nor in the `bookings`
 *   collection of the db (default `12500.00 INR`).
 * @property {Record<string, { amount?: Money, status?: 'pending_payment'|'on_hold'|'paid'|'cancelled' }>} [bookings]
 *   Seeded bookings by id (an `amount` given here wins over the db). Unknown ids are created on
 *   first use as `pending_payment`; the built‑in `bkg_missing` answers `404` and `bkg_paid` is
 *   already paid (`409` on payment routes).
 * @property {{ balance?: Money, points?: number, pointValue?: string }} [wallet]  Stored value
 *   seeded while the db holds none: the cash balance and the points (default without a shared db:
 *   `1500.00 INR` and `4000` points; with one: whatever the wallet handlers seed — their fixtures
 *   until they were asked). `pointValue` is what one point pays (default `0.25`; keep it in step
 *   with the wallet handlers' `pointValue`).
 * @property {Record<string, Money>} [giftCards]  Gift card code → value, seeded while the db holds
 *   no gift card (default without a shared db: `GIFT500`; with one: the wallet handlers' cards).
 * @property {Record<string, Money>} [vouchers]  Voucher id → value, seeded while the db holds no
 *   voucher (default without a shared db: `vch_100`; with one: the wallet handlers' vouchers).
 * @property {PaymentMethod[]} [methods]  Payment methods of the market (default: the fixture), so
 *   another catalogue (gateways, surcharges, availability) can be mocked; it is served as given
 *   (the currency rule of the built‑in PayPal method does not apply to it).
 * @property {SavedMethod[]} [savedMethods]  Saved instruments (default: the fixture).
 * @property {Record<string, Refund[]>} [refunds]  Refunds by booking id (default: the fixture under
 *   `bkg_refunded`).
 * @property {boolean} [requireAuth]  Answer `401` on `/v1/me/*` without an `Authorization` header
 *   (default `true`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const DEFAULT_AMOUNT = Object.freeze({ amount: '12500.00', currency: 'INR' });
const DEFAULT_WALLET = Object.freeze({
  balance: Object.freeze({ amount: '1500.00', currency: 'INR' }),
  points: 4000,
  pointValue: '0.25',
});
const DEFAULT_GIFT_CARDS = Object.freeze({
  GIFT500: Object.freeze({ amount: '500.00', currency: 'INR' }),
});
const DEFAULT_VOUCHERS = Object.freeze({
  vch_100: Object.freeze({ amount: '100.00', currency: 'INR' }),
});
/** Key of the one customer in the `wallet.*` collections (as the wallet handlers key them). */
const ME = 'me';
const VOUCHER_TTL_MS = 365 * 24 * 60 * 60 * 1000;
/** Currencies the built‑in PayPal method charges in (the default market, INR, is not one). */
const PAYPAL_CURRENCIES = Object.freeze(['AUD', 'CAD', 'CHF', 'EUR', 'GBP', 'JPY', 'SGD', 'USD']);
/** Conversion rates the quote applies when another charging currency is requested. */
const FX_RATES = Object.freeze({ USD: '0.012', EUR: '0.011', AED: '0.044' });
const QUOTE_TTL_MS = 15 * 60 * 1000;
const INTENT_TTL_MS = 30 * 60 * 1000;
const ACTION_TTL_MS = 5 * 60 * 1000;
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
/** Accepted spellings of a credit `type` (`credits.remove`) → `PaymentMethodType`. */
const CREDIT_TYPES = Object.freeze({
  wallet: 'ota_wallet',
  ota_wallet: 'ota_wallet',
  points: 'loyalty_points',
  loyalty_points: 'loyalty_points',
  giftCard: 'gift_card',
  gift_card: 'gift_card',
  voucher: 'voucher',
});
/** Order in which several credits of one request are applied (each capped by what is left). */
const CREDIT_ORDER = Object.freeze(['voucher', 'gift_card', 'loyalty_points', 'ota_wallet']);

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  BOOKING_FAILED: 'Booking is not payable',
  PAYMENT_DECLINED: 'Payment declined',
  PAYMENT_INSUFFICIENT_FUNDS: 'Insufficient funds',
  PAYMENT_METHOD_UNAVAILABLE: 'Payment method unavailable',
  INSUFFICIENT_BALANCE: 'Insufficient balance',
  GIFT_CARD_INVALID: 'Gift card invalid',
  VOUCHER_NOT_APPLICABLE: 'Voucher not applicable',
});

/** Deep copy of JSON data (fixtures are shared module values and must never be mutated). */
function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {unknown} v @returns {Money|undefined} a normalised `Money`, `undefined` when `v` is none */
function toMoney(v) {
  if (!isObject(v) || typeof v.currency !== 'string') return undefined;
  if (typeof v.amount !== 'string' && typeof v.amount !== 'number') return undefined;
  try {
    return money(v.amount, v.currency);
  } catch {
    return undefined;
  }
}

/** @param {unknown} v @returns {string} a code as the wallet handlers key it: no whitespace, upper case */
function codeKey(v) {
  return String(v).replace(/\s+/g, '').toUpperCase();
}

/**
 * The order a gateway's checkout opens on, for the gateways that need one (PayPal Buttons answer
 * `createOrder` with it, Razorpay Checkout takes it as `order_id`).
 * @param {string} gateway
 * @param {string} intentId
 * @returns {string|undefined}
 */
function gatewayOrderIdOf(gateway, intentId) {
  if (gateway === 'razorpay') return `order_${intentId}`;
  if (gateway === 'paypal') return `ORDER-${intentId.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}`;
  return undefined;
}

/**
 * The grand total of an Amadeus order, as the booking handlers store it (`record.order`): the sum
 * over its flight offers, when they are all priced in one currency.
 * @param {unknown} order
 * @returns {Money|undefined}
 */
function orderTotal(order) {
  const offers = isObject(order) && Array.isArray(order.flightOffers) ? order.flightOffers : [];
  /** @type {Money|undefined} */
  let total;
  for (const offer of offers) {
    const price = isObject(offer) && isObject(offer.price) ? offer.price : {};
    const one = toMoney({ amount: price.grandTotal ?? price.total, currency: price.currency });
    if (!one || (total && total.currency !== one.currency)) return undefined;
    total = total ? add(total, one) : one;
  }
  return total;
}

/** @param {Money} m @returns {Money} zero in the currency of `m` */
function zero(m) {
  return money('0', m.currency);
}

/** @param {Money} a @param {Money} b @returns {Money} the smaller of the two */
function least(a, b) {
  return compare(a, b) <= 0 ? a : b;
}

/**
 * `pct` % of `m`, exact: the percentage is shifted two decimal places as text instead of being
 * divided as a float (`0.35 / 100` is `0.0034999…`, which would round a half‑unit tie down), then
 * the product is rounded half away from zero to the currency's minor unit.
 * @param {Money} m
 * @param {number} pct  a plain non‑negative decimal (`2`, `1.75`)
 * @returns {Money}
 */
function percentOf(m, pct) {
  const text = String(pct);
  if (!/^\d+(\.\d+)?$/.test(text)) return multiply(m, pct / 100);
  const [int, frac = ''] = text.split('.');
  const digits = int.padStart(3, '0');
  return multiply(m, `${digits.slice(0, -2)}.${digits.slice(-2)}${frac}`);
}

/**
 * Create the MSW handlers of one stateful, in‑memory payments backend. Effects: none until a
 * request is handled; then in‑memory state of this call and the `wallet.*` stored‑value collections
 * of the db (and a timer when `delayMs` is set).
 * @param {PaymentsMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  /** With a db of its own the backend seeds its own stored value; a shared one is the wallet handlers'. */
  const shared = isMockDb(o.db);
  const db = isMockDb(o.db)
    ? o.db
    : createMockDb(typeof o.now === 'function' ? { now: o.now } : undefined);
  const now = typeof o.now === 'function' ? o.now : () => db.now();
  const defaultAmount = isObject(o.amount)
    ? money(o.amount.amount, o.amount.currency)
    : money(DEFAULT_AMOUNT.amount, DEFAULT_AMOUNT.currency);
  const requireAuth = o.requireAuth !== false;

  // ── state of this backend ──
  /**
   * `amount` is what the booking owes (`fixed`: seeded through the options, never re‑read from the db).
   * @type {Map<string, { id: string, amount: Money, fixed: boolean, status: string, credits: { type: PaymentMethodType, amount: Money, ref?: string }[], method: PaymentMethodType|null }>}
   */
  const bookings = new Map();
  /**
   * `credits`: the stored value the intent was created with (spent when it succeeds).
   * @type {Map<string, { intent: PaymentIntent, script: string[], saveMethod: boolean, credits: { type: PaymentMethodType, amount: Money, ref?: string }[], failure?: { code: string, message: string } }>}
   */
  const intents = new Map();
  /** @type {Map<string, string>} Idempotency-Key → intent id */
  const intentByKey = new Map();
  const walletSeed = isObject(o.wallet) ? o.wallet : {};
  /** What one loyalty point pays, as a plain decimal. */
  const pointValue = str(walletSeed.pointValue) || DEFAULT_WALLET.pointValue;
  /** The built‑in catalogue: its PayPal method follows the currency of the booking. */
  const builtInMethods = !Array.isArray(o.methods);
  /** @type {PaymentMethod[]} */
  const catalogue = copy(builtInMethods ? methodsFixture : o.methods);
  /** @type {SavedMethod[]} */
  let saved = copy(Array.isArray(o.savedMethods) ? o.savedMethods : savedMethodsFixture);
  /** @type {Record<string, Refund[]>} */
  const refunds = copy(isObject(o.refunds) ? o.refunds : { bkg_refunded: refundsFixture });
  let intentSeq = 0;
  let requestSeq = 0;

  bookings.set('bkg_paid', {
    id: 'bkg_paid',
    amount: defaultAmount,
    fixed: false,
    status: 'paid',
    credits: [],
    method: null,
  });
  for (const [id, seed] of Object.entries(isObject(o.bookings) ? o.bookings : {})) {
    const s = isObject(seed) ? seed : {};
    bookings.set(id, {
      id,
      amount: isObject(s.amount) ? money(s.amount.amount, s.amount.currency) : defaultAmount,
      fixed: isObject(s.amount),
      status: str(s.status) || 'pending_payment',
      credits: [],
      method: null,
    });
  }

  // ── stored value: the `wallet.*` collections of the db (owned by the wallet handlers) ──

  /** @param {string} name @returns {Map<string, any>} the `wallet.<name>` collection */
  function bag(name) {
    return db.collection(`wallet.${name}`);
  }

  /** @param {unknown} at @returns {boolean} whether the timestamp `at` has passed */
  function isPast(at) {
    const ms = typeof at === 'string' ? Date.parse(at) : NaN;
    return Number.isFinite(ms) && ms <= now();
  }

  /**
   * Whether the options of this file name the seed of a kind of stored value. Such a seed is
   * written into a shared db too; without one, the records of a shared db are the wallet
   * handlers' to seed.
   */
  const ownSeed = Object.freeze({
    balance: Boolean(toMoney(walletSeed.balance)),
    loyalty: typeof walletSeed.points === 'number',
    giftCards: isObject(o.giftCards),
    vouchers: isObject(o.vouchers),
  });

  /**
   * Whether the wallet handlers have seeded the shared db (the flag they keep in `wallet.meta`):
   * a collection that is empty after that is empty on purpose, and stays so.
   * @returns {boolean}
   */
  function walletSeeded() {
    return shared && db.has('wallet.meta') && bag('meta').get('seeded') === true;
  }

  /** @returns {Record<string, any>} the wallet a db without one starts with (`WalletBalance`) */
  function balanceSeed() {
    if (shared && !ownSeed.balance) return copy(walletBalanceFixture);
    const cash =
      toMoney(walletSeed.balance) ||
      money(DEFAULT_WALLET.balance.amount, DEFAULT_WALLET.balance.currency);
    return { cash, promo: zero(cash), expiring: [] };
  }

  /** @returns {Record<string, any>} the loyalty status a db without one starts with (`LoyaltyStatus`) */
  function loyaltySeed() {
    if (shared && !ownSeed.loyalty) return copy(walletLoyaltyFixture);
    const points = ownSeed.loyalty ? walletSeed.points : DEFAULT_WALLET.points;
    const wallet = bag('balance').get(ME) || balanceSeed();
    const { currency } = toMoney(wallet.cash) || DEFAULT_WALLET.balance;
    return {
      tier: 'Member',
      points,
      pointsValue: multiply(money(pointValue, currency), points),
      benefits: [],
    };
  }

  /** @returns {Record<string, any>[]} the gift cards a db without any starts with */
  function giftCardSeed() {
    if (shared && !ownSeed.giftCards) return walletSeeded() ? [] : copy(walletGiftCardsFixture);
    return Object.entries(ownSeed.giftCards ? o.giftCards : DEFAULT_GIFT_CARDS)
      .map(([code, balance]) => ({ code, balance: toMoney(balance) }))
      .filter((row) => row.balance);
  }

  /** @returns {Record<string, any>[]} the vouchers a db without any starts with */
  function voucherSeed() {
    if (shared && !ownSeed.vouchers) return walletSeeded() ? [] : copy(walletVouchersFixture);
    return Object.entries(ownSeed.vouchers ? o.vouchers : DEFAULT_VOUCHERS)
      .map(([id, value]) => ({
        id,
        code: id.toUpperCase(),
        amount: toMoney(value),
        remaining: toMoney(value),
        expiresAt: iso(now() + VOUCHER_TTL_MS),
        source: 'goodwill',
      }))
      .filter((row) => row.remaining);
  }

  /**
   * Write the stored value the db does not hold yet (records already there are never replaced).
   * A db of this backend's own is filled at once, and so is a shared one for the kinds this
   * file's options seed. The other records of a shared db are left for the wallet handlers, which
   * seed them — from their own options — when they are first asked: until then they are read from
   * the fixtures those handlers seed by default (`balanceOf`, …), and written only when a payment
   * has to spend them (`all`).
   * @param {boolean} [all]  write every missing kind, whoever would seed it
   */
  function seedStoredValue(all = false) {
    const mine = (/** @type {keyof typeof ownSeed} */ kind) => all || !shared || ownSeed[kind];
    if (!bag('balance').has(ME) && mine('balance')) bag('balance').set(ME, balanceSeed());
    if (!bag('loyalty').has(ME) && mine('loyalty')) bag('loyalty').set(ME, loyaltySeed());
    if (bag('giftCards').size === 0 && mine('giftCards')) {
      for (const row of giftCardSeed()) bag('giftCards').set(codeKey(row.code), row);
    }
    if (bag('vouchers').size === 0 && mine('vouchers')) {
      for (const row of voucherSeed()) bag('vouchers').set(String(row.id), row);
    }
  }

  /** @returns {Record<string, any>} the wallet of the customer, as it is now (read only) */
  function balanceOf() {
    seedStoredValue();
    return bag('balance').get(ME) || balanceSeed();
  }

  /** @returns {Record<string, any>} the loyalty status of the customer, as it is now (read only) */
  function loyaltyOf() {
    seedStoredValue();
    return bag('loyalty').get(ME) || loyaltySeed();
  }

  /** @param {unknown} code @returns {Record<string, any>|undefined} a gift card (read only) */
  function giftCardOf(code) {
    seedStoredValue();
    const cards = bag('giftCards');
    return cards.size > 0
      ? cards.get(codeKey(code))
      : giftCardSeed().find((row) => codeKey(row.code) === codeKey(code));
  }

  /** @param {unknown} id @returns {Record<string, any>|undefined} a voucher (read only) */
  function voucherOf(id) {
    seedStoredValue();
    const vouchers = bag('vouchers');
    return vouchers.size > 0
      ? vouchers.get(String(id))
      : voucherSeed().find((row) => String(row.id) === String(id));
  }

  /**
   * What the wallet can pay towards an amount in `currency`: promotional credit and cash (nothing
   * of a wallet kept in another currency).
   * @param {string} currency
   * @returns {{ promo: Money, cash: Money, total: Money }}
   */
  function walletFunds(currency) {
    const record = balanceOf();
    const part = (/** @type {string} */ bucket) => {
      const held = toMoney(record[bucket]);
      return held && held.currency === currency ? held : money('0', currency);
    };
    const promo = part('promo');
    const cash = part('cash');
    return { promo, cash, total: add(promo, cash) };
  }

  /** @returns {number} the loyalty points of the customer */
  function pointsHeld() {
    const points = Number(loyaltyOf().points);
    return Number.isFinite(points) && points > 0 ? Math.floor(points) : 0;
  }

  /**
   * Add a movement to a history of the wallet handlers (newest last, as they store it). A shared
   * history they have not seeded yet is seeded from their fixture first, as they would have.
   * @param {'transactions'|'loyaltyHistory'} name
   * @param {string} prefix  id prefix (`wtx`, `lty`)
   * @param {Record<string, any>[]} seedRows  the fixture, newest first
   * @param {Record<string, unknown>} movement
   */
  function addMovement(name, prefix, seedRows, movement) {
    const history = bag(name);
    if (shared && history.size === 0 && !walletSeeded()) {
      for (const row of copy(seedRows).reverse()) {
        row.id = str(row.id) || db.nextId(prefix);
        history.set(row.id, row);
      }
    }
    let id = db.nextId(prefix);
    while (history.has(id)) id = db.nextId(prefix);
    history.set(id, { id, ...movement, createdAt: iso(now()) });
  }

  /**
   * Take promotional credit from the amounts that expire first.
   * @param {unknown} expiring  `WalletBalance.expiring`
   * @param {Money} spent
   * @returns {{ amount: Money, at: string }[]}
   */
  function withoutExpiring(expiring, spent) {
    const rows = (Array.isArray(expiring) ? expiring : [])
      .filter((row) => isObject(row) && toMoney(row.amount))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    let left = spent;
    /** @type {{ amount: Money, at: string }[]} */
    const kept = [];
    for (const row of rows) {
      const amount = /** @type {Money} */ (toMoney(row.amount));
      if (amount.currency !== left.currency) {
        kept.push(row);
        continue;
      }
      const taken = least(amount, left);
      left = subtract(left, taken);
      if (compare(amount, taken) > 0) kept.push({ ...row, amount: subtract(amount, taken) });
    }
    return kept;
  }

  /**
   * A payment succeeded: spend the stored value it was split to, in the collections of the wallet
   * handlers (never more than is there).
   * @param {{ type: PaymentMethodType, amount: Money, ref?: string }[]} credits
   * @param {string} bookingId
   */
  function spend(credits, bookingId) {
    if (credits.length === 0) return;
    // What is spent must be in the db: the records become real now, whoever would seed them.
    seedStoredValue(true);
    for (const credit of credits) {
      const amount = money(credit.amount.amount, credit.amount.currency);
      if (credit.type === 'ota_wallet') {
        const balance = bag('balance').get(ME);
        let left = amount;
        // Promotional credit expires, so it goes first.
        for (const bucket of ['promo', 'cash']) {
          const held = toMoney(balance[bucket]);
          if (!held || held.currency !== left.currency) continue;
          const taken = least(held, left);
          if (isZero(taken)) continue;
          balance[bucket] = subtract(held, taken);
          left = subtract(left, taken);
          if (bucket === 'promo') balance.expiring = withoutExpiring(balance.expiring, taken);
          addMovement('transactions', 'wtx', walletTransactionsFixture, {
            type: 'debit',
            bucket,
            amount: taken,
            description: `Paid for booking ${bookingId}`,
            source: 'booking',
            bookingId,
            balanceAfter: balance[bucket],
          });
        }
      } else if (credit.type === 'loyalty_points') {
        const loyalty = bag('loyalty').get(ME);
        const perPoint = toMinor(money(pointValue, amount.currency));
        // Whole points: what covers the amount, rounded up.
        const needed = perPoint > 0n ? Number((toMinor(amount) + perPoint - 1n) / perPoint) : 0;
        const points = Math.min(needed, pointsHeld());
        if (points <= 0) continue;
        loyalty.points = pointsHeld() - points;
        const value = toMoney(loyalty.pointsValue) || amount;
        loyalty.pointsValue = multiply(money(pointValue, value.currency), loyalty.points);
        addMovement('loyaltyHistory', 'lty', walletLoyaltyHistoryFixture, {
          type: 'redeem',
          points,
          description: `Redeemed on booking ${bookingId}`,
          bookingId,
          balanceAfter: loyalty.points,
        });
      } else if (credit.type === 'gift_card') {
        const card = bag('giftCards').get(codeKey(credit.ref));
        const held = card ? toMoney(card.balance) : undefined;
        if (held && held.currency === amount.currency) {
          card.balance = subtract(held, least(held, amount));
        }
      } else if (credit.type === 'voucher') {
        const voucher = bag('vouchers').get(String(credit.ref));
        const held = voucher ? toMoney(voucher.remaining) : undefined;
        if (held && held.currency === amount.currency) {
          voucher.remaining = subtract(held, least(held, amount));
        }
      }
    }
  }

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`PAYMENT_DECLINED`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   */
  function problem(request, status, code, detail, extensions = {}) {
    requestSeq += 1;
    const requestId = request.headers.get('x-request-id') || `req_mock_${requestSeq}`;
    return HttpResponse.json(
      {
        type: `${DEFAULT_BASE_URL}/problems/${code.toLowerCase().replace(/_/g, '-')}`,
        title: TITLES[code] || code,
        status,
        detail,
        code,
        requestId,
        ...extensions,
      },
      {
        status,
        headers: { 'Content-Type': 'application/problem+json', 'X-Request-Id': requestId },
      }
    );
  }

  /** @param {unknown} data @param {number} [status] */
  function ok(data, status = 200) {
    return HttpResponse.json({ data }, { status });
  }

  /** Marker thrown by the helpers below to answer with a problem document. */
  class Reply {
    /** @param {number} status @param {string} code @param {string} detail @param {Record<string, unknown>} [extensions] */
    constructor(status, code, detail, extensions) {
      this.status = status;
      this.code = code;
      this.detail = detail;
      this.extensions = extensions;
    }
  }

  /**
   * Wrap a resolver: optional latency, `Reply` → problem document.
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   */
  function handle(resolver) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      try {
        return await resolver(info);
      } catch (e) {
        if (e instanceof Reply) {
          return problem(info.request, e.status, e.code, e.detail, e.extensions);
        }
        throw e;
      }
    };
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints.get(key, { id: '__id__' }).replace('__id__', ':id');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /** @param {Request} request @returns {Promise<Record<string, any>>} JSON body, `{}` when absent */
  async function bodyOf(request) {
    try {
      const body = await request.json();
      return isObject(body) ? body : {};
    } catch {
      return {};
    }
  }

  // ── bookings ──

  /**
   * What is still to pay on a booking the booking handlers keep in `db.collection('bookings')`
   * (read only; the collection is never created here): the payment summary or the cart of a
   * `Booking` record, the Amadeus order kept for it, or the cart it was made from.
   * @param {string} id
   * @returns {Money|undefined} `undefined` when the db holds no such booking, or no amount for it
   */
  function dueOf(id) {
    if (!db.has('bookings')) return undefined;
    const kept = db.collection('bookings').get(id);
    if (!isObject(kept)) return undefined;
    const payment = isObject(kept.payment) ? kept.payment : {};
    const cart = isObject(kept.itinerary) ? kept.itinerary : {};
    const made = str(kept.itineraryId) && db.has('itineraries') ? kept.itineraryId : undefined;
    const stored = made ? db.collection('itineraries').get(made) : undefined;
    const source = isObject(stored) && isObject(stored.itinerary) ? stored.itinerary : stored;
    return (
      toMoney(payment.due) ||
      toMoney(payment.total) ||
      toMoney(isObject(cart.price) ? cart.price.total : undefined) ||
      orderTotal(kept.order) ||
      toMoney(isObject(source) && isObject(source.price) ? source.price.total : undefined)
    );
  }

  /**
   * @param {string} id
   * @param {{ payable?: boolean }} [rule]  `payable: true` rejects a booking that owes nothing.
   */
  function bookingOf(id, rule = {}) {
    if (id === 'bkg_missing') throw new Reply(404, 'NOT_FOUND', `Booking ${id} was not found`);
    let booking = bookings.get(id);
    if (!booking) {
      booking = {
        id,
        amount: defaultAmount,
        fixed: false,
        status: 'pending_payment',
        credits: [],
        method: null,
      };
      bookings.set(id, booking);
    }
    let open = booking.status === 'pending_payment' || booking.status === 'on_hold';
    // What the booking handlers know of it comes first (a booking that is still to pay may change).
    if (open && !booking.fixed) {
      const due = dueOf(id);
      // A booking the db holds as fully paid owes nothing: it is not payable (no free intent).
      if (due && isZero(due)) {
        booking.status = 'paid';
        open = false;
      } else if (due) booking.amount = due;
    }
    if (rule.payable && !open) {
      throw new Reply(409, 'BOOKING_FAILED', `Booking ${id} is no longer payable`, {
        stage: 'confirm',
        recoverable: false,
        suggestedAction: 'contact_support',
        bookingStatus: booking.status,
      });
    }
    return booking;
  }

  /** @param {unknown} type @returns {PaymentMethod|undefined} */
  function methodOf(type) {
    return catalogue.find((m) => m.type === type);
  }

  /**
   * A catalogue entry as it applies to a booking: the built‑in PayPal method is available when the
   * booking is charged in a currency PayPal takes, and says so when it is not.
   * @param {PaymentMethod} entry
   * @param {{ amount: Money }} booking
   * @returns {PaymentMethod} a copy
   */
  function methodFor(entry, booking) {
    /** @type {PaymentMethod} */
    const method = copy(entry);
    if (!builtInMethods || method.type !== 'paypal') return method;
    const { currency } = booking.amount;
    method.available = PAYPAL_CURRENCIES.includes(currency);
    if (method.available) {
      method.currency = currency;
      delete method.unavailableReason;
    } else {
      method.unavailableReason = `PayPal is not available for bookings charged in ${currency}`;
    }
    return method;
  }

  /**
   * @param {{ amount: Money }} booking
   * @param {unknown} type
   * @returns {PaymentMethod} an available method of the booking, or a `Reply`
   */
  function availableMethod(booking, type) {
    if (!str(type)) {
      throw new Reply(422, 'VALIDATION_FAILED', 'method is required', {
        errors: [
          { code: 'required', detail: 'method is required', source: { pointer: '/method' } },
        ],
      });
    }
    const entry = methodOf(type);
    const method = entry ? methodFor(entry, booking) : undefined;
    if (!method || !method.available) {
      throw new Reply(
        422,
        'PAYMENT_METHOD_UNAVAILABLE',
        (method && method.unavailableReason) || `Payment method ${String(type)} is not available`,
        { reason: 'method_unavailable', method: type }
      );
    }
    return method;
  }

  /** @param {{ amount: Money, credits: { amount: Money }[] }} booking @returns {Money} */
  function creditTotal(booking) {
    return booking.credits.reduce((total, c) => add(total, c.amount), zero(booking.amount));
  }

  /**
   * Payable for `type` after credits and surcharges (fees apply to what the method charges).
   * @param {ReturnType<typeof bookingOf>} booking
   * @param {PaymentMethodType|null} type
   * @param {string} [currency]  charging currency (FX when it differs from the booking's)
   * @returns {PaymentQuote}
   */
  function quoteOf(booking, type, currency) {
    const net = subtract(booking.amount, creditTotal(booking));
    const method = type ? methodOf(type) : undefined;
    let fees = zero(booking.amount);
    if (method && !isZero(net)) {
      if (method.fee) fees = add(fees, money(method.fee.amount, method.fee.currency));
      if (typeof method.feePct === 'number') fees = add(fees, percentOf(net, method.feePct));
    }
    let payable = add(net, fees);
    /** @type {PaymentQuote} */
    const quote = {
      payable,
      fees,
      credits: copy(booking.credits),
      expiresAt: iso(now() + QUOTE_TTL_MS),
    };
    const target = str(currency) ? /** @type {string} */ (str(currency)).toUpperCase() : undefined;
    if (target && target !== booking.amount.currency) {
      const rate = FX_RATES[target];
      if (!rate) {
        throw new Reply(422, 'VALIDATION_FAILED', `Currency ${target} is not supported`, {
          errors: [
            {
              code: 'unsupported',
              detail: 'unsupported currency',
              source: { pointer: '/currency' },
            },
          ],
        });
      }
      const from = payable;
      payable = money(multiply(payable, rate).amount, target);
      fees = money(multiply(fees, rate).amount, target);
      quote.payable = payable;
      quote.fees = fees;
      quote.fx = { from, rate: Number(rate) };
    }
    return quote;
  }

  // ── credits ──

  /**
   * Apply the credits of one request to a booking (one credit per type; a new one replaces it).
   * @param {ReturnType<typeof bookingOf>} booking
   * @param {Record<string, any>} input  `{ wallet?, points?, giftCardCode?, voucherId? }`
   */
  function applyCredits(booking, input) {
    const currency = booking.amount.currency;
    /** @type {Record<string, () => { amount: Money, ref?: string }>} */
    const makers = {};
    if (input.voucherId !== undefined && input.voucherId !== null) {
      makers.voucher = () => {
        const voucher = voucherOf(input.voucherId);
        const value = voucher ? toMoney(voucher.remaining) : undefined;
        if (!value || value.currency !== currency || isZero(value) || isPast(voucher.expiresAt)) {
          throw new Reply(
            422,
            'VOUCHER_NOT_APPLICABLE',
            `Voucher ${String(input.voucherId)} cannot be used on this booking`
          );
        }
        return { amount: value, ref: String(input.voucherId) };
      };
    }
    if (input.giftCardCode !== undefined && input.giftCardCode !== null) {
      makers.gift_card = () => {
        const card = giftCardOf(input.giftCardCode);
        const value = card ? toMoney(card.balance) : undefined;
        // A card protected by a PIN is redeemed into the wallet first (this route takes no PIN).
        if (
          !value ||
          value.currency !== currency ||
          isZero(value) ||
          isPast(card.expiresAt) ||
          str(card.pin)
        ) {
          throw new Reply(422, 'GIFT_CARD_INVALID', 'This gift card code is not valid');
        }
        return { amount: value, ref: String(card.code) };
      };
    }
    if (input.points !== undefined && input.points !== null) {
      makers.loyalty_points = () => {
        const held = pointsHeld();
        const points = input.points === 'max' ? held : Number(input.points);
        if (!Number.isInteger(points) || points <= 0) {
          throw new Reply(422, 'VALIDATION_FAILED', 'points must be a positive integer or "max"', {
            errors: [{ code: 'invalid', detail: 'invalid points', source: { pointer: '/points' } }],
          });
        }
        if (points > held) {
          throw new Reply(422, 'INSUFFICIENT_BALANCE', 'Not enough loyalty points', {
            reason: 'insufficient_funds',
            available: held,
          });
        }
        return {
          amount: multiply(money(pointValue, currency), points),
          ref: `${points} pts`,
        };
      };
    }
    if (input.wallet !== undefined && input.wallet !== null) {
      makers.ota_wallet = () => {
        const funds = walletFunds(currency).total;
        if (input.wallet === 'max') return { amount: funds };
        // A positive plain decimal only: a negative "credit" would raise the payable.
        if (
          !isObject(input.wallet) ||
          input.wallet.currency !== currency ||
          typeof input.wallet.amount !== 'string' ||
          !/^\d+(\.\d+)?$/.test(input.wallet.amount) ||
          !/[1-9]/.test(input.wallet.amount)
        ) {
          throw new Reply(422, 'VALIDATION_FAILED', 'wallet must be a Money above zero or "max"', {
            errors: [{ code: 'invalid', detail: 'invalid wallet', source: { pointer: '/wallet' } }],
          });
        }
        const wanted = money(input.wallet.amount, input.wallet.currency);
        if (compare(wanted, funds) > 0) {
          throw new Reply(422, 'INSUFFICIENT_BALANCE', 'Wallet balance is too low', {
            reason: 'insufficient_funds',
            available: funds,
          });
        }
        return { amount: wanted };
      };
    }
    const types = CREDIT_ORDER.filter((type) => makers[type]);
    if (types.length === 0) {
      throw new Reply(422, 'VALIDATION_FAILED', 'No credit to apply', {
        errors: [{ code: 'required', detail: 'wallet, points, giftCardCode or voucherId' }],
      });
    }
    // Build the next list first, so a rejected credit leaves the booking untouched.
    let next = booking.credits.filter((c) => !types.includes(c.type));
    for (const type of types) {
      const made = makers[type]();
      const left = subtract(
        booking.amount,
        next.reduce((total, c) => add(total, c.amount), zero(booking.amount))
      );
      const amount = least(made.amount, left);
      if (isZero(amount)) continue;
      /** @type {{ type: PaymentMethodType, amount: Money, ref?: string }} */
      const credit = { type: /** @type {PaymentMethodType} */ (type), amount };
      if (made.ref) credit.ref = made.ref;
      next = [...next, credit];
    }
    booking.credits = next;
  }

  // ── intents ──

  /** @param {string} id */
  function intentOf(id) {
    const record = intents.get(id);
    if (!record) throw new Reply(404, 'NOT_FOUND', `Payment ${id} was not found`);
    return record;
  }

  /** @param {keyof typeof actionsFixture} type @param {Record<string, unknown>} [extra] @returns {PaymentAction} */
  function actionOf(type, extra = {}) {
    return /** @type {PaymentAction} */ ({
      ...copy(actionsFixture[type]),
      expiresAt: iso(now() + ACTION_TTL_MS),
      ...extra,
    });
  }

  /** @param {ReturnType<typeof intentOf>} record */
  function succeed(record) {
    const { intent } = record;
    intent.status = 'succeeded';
    delete intent.action;
    delete intent.failure;
    intent.splits = (intent.splits || []).map((s) => ({ ...s, status: 'captured' }));
    record.script = [];
    const booking = bookings.get(intent.bookingId);
    if (booking) booking.status = 'paid';
    spend(record.credits, intent.bookingId);
    record.credits = [];
    if (record.saveMethod && intent.method && intent.method.type === 'card') {
      saved = [
        ...saved,
        {
          id: `sm_new_${intent.id}`,
          type: 'card',
          brand: 'visa',
          last4: '1111',
          expiry: '01/30',
          label: 'Visa ending 1111',
          isDefault: saved.length === 0,
        },
      ];
    }
  }

  /** @param {ReturnType<typeof intentOf>} record @param {string} code @param {string} message */
  function fail(record, code, message) {
    const { intent } = record;
    intent.status = 'failed';
    delete intent.action;
    intent.failure = { code, message, retryable: true };
    intent.splits = (intent.splits || []).map((s) => ({ ...s, status: 'released' }));
    record.script = [];
  }

  /** Advance a pending intent by one step of its script (one step per poll). */
  function advance(record) {
    if (TERMINAL.has(record.intent.status) || record.script.length === 0) return;
    const step = record.script.shift();
    if (step === 'succeeded') succeed(record);
    else if (step === 'failed') {
      const f = record.failure || { code: 'PAYMENT_DECLINED', message: 'The payment was declined' };
      fail(record, f.code, f.message);
    } else {
      record.intent.status = 'processing';
      delete record.intent.action;
    }
  }

  /**
   * Drive `confirm` by method (see the header). Returns nothing; throws a `Reply` on a decline.
   * @param {ReturnType<typeof intentOf>} record
   * @param {Record<string, any>} body
   */
  function confirm(record, body) {
    const { intent } = record;
    const type = intent.method ? intent.method.type : 'card';
    const token = str(body.token);
    if (token === 'tok_declined') {
      fail(record, 'PAYMENT_DECLINED', 'Your card was declined');
      throw new Reply(402, 'PAYMENT_DECLINED', 'Your card was declined', {
        reason: 'declined',
        retryable: true,
        intentId: intent.id,
      });
    }
    if (token === 'tok_insufficient_funds') {
      fail(record, 'PAYMENT_INSUFFICIENT_FUNDS', 'Your card has insufficient funds');
      throw new Reply(402, 'PAYMENT_INSUFFICIENT_FUNDS', 'Your card has insufficient funds', {
        reason: 'insufficient_funds',
        retryable: true,
        intentId: intent.id,
      });
    }
    // The proof of a customer step the gateway handed back settles the pending action, whatever
    // the method (a 3‑DS result, the return of a bank redirect, an approved UPI request).
    if (intent.status === 'requires_action' && isObject(body.gatewayPayload)) {
      succeed(record);
      return;
    }
    if (type === 'card' || type === 'emi') {
      const challenged = intent.status === 'requires_action';
      if (token === 'tok_frictionless' || challenged || isObject(body.gatewayPayload)) {
        succeed(record);
        return;
      }
      intent.status = 'requires_action';
      intent.action = actionOf('iframe', {
        url: `${baseUrl}/mock/3ds/${encodeURIComponent(intent.id)}`,
      });
      record.script = ['succeeded'];
      return;
    }
    if (type === 'upi') {
      const flow = body.upiFlow === 'intent' ? 'intent' : 'collect';
      const vpa = str(body.vpa);
      if (flow === 'collect' && !vpa) {
        throw new Reply(422, 'VALIDATION_FAILED', 'A UPI address is required', {
          errors: [{ code: 'required', detail: 'vpa is required', source: { pointer: '/vpa' } }],
        });
      }
      if (vpa === 'declined@upi') {
        record.failure = { code: 'PAYMENT_DECLINED', message: 'The UPI request was declined' };
        record.script = ['processing', 'failed'];
      } else if (vpa === 'timeout@upi') {
        record.script = [];
      } else {
        record.script = ['processing', 'succeeded'];
      }
      if (flow === 'intent') {
        intent.status = 'requires_action';
        intent.action = actionOf('upi_intent');
      } else {
        intent.status = 'processing';
        delete intent.action;
      }
      return;
    }
    if (type === 'netbanking') {
      if (!str(body.bankCode)) {
        throw new Reply(422, 'VALIDATION_FAILED', 'A bank is required', {
          errors: [
            { code: 'required', detail: 'bankCode is required', source: { pointer: '/bankCode' } },
          ],
        });
      }
      const back = intent.returnUrl ? `&return=${encodeURIComponent(intent.returnUrl)}` : '';
      intent.status = 'requires_action';
      intent.action = actionOf('redirect', {
        url: `https://bank.example/netbanking/authorize?intent=${encodeURIComponent(intent.id)}&bank=${encodeURIComponent(String(body.bankCode))}${back}`,
      });
      record.script = ['succeeded'];
      return;
    }
    if (type === 'wallet') {
      intent.status = 'processing';
      delete intent.action;
      record.script = ['succeeded'];
      return;
    }
    succeed(record);
  }

  // ── saved instruments ──

  /** @param {Request} request */
  function requireUser(request) {
    if (requireAuth && !request.headers.get('authorization')) {
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in to manage saved payment methods', {
        reason: 'unauthenticated',
      });
    }
  }

  /** @param {string} id @returns {SavedMethod} */
  function savedOf(id) {
    const hit = saved.find((m) => m.id === id);
    if (!hit) throw new Reply(404, 'NOT_FOUND', `Saved payment method ${id} was not found`);
    return hit;
  }

  // ── routes ──

  return [
    http.get(
      url('payments.methods'),
      handle(({ params }) => {
        const booking = bookingOf(String(params.id), { payable: true });
        const list = catalogue.map((entry) => methodFor(entry, booking));
        for (const method of list) {
          const mine = saved.filter((s) => s.type === method.type);
          if (method.supportsSave && mine.length > 0) method.saved = copy(mine);
          if (method.type === 'ota_wallet') {
            const funds = walletFunds(booking.amount.currency).total;
            method.options = { maxAmount: least(funds, booking.amount) };
            if (isZero(funds)) {
              method.available = false;
              method.unavailableReason = 'Your wallet is empty';
            }
          }
        }
        return ok(list);
      })
    ),

    http.post(
      url('payments.quote'),
      handle(async ({ request, params }) => {
        const booking = bookingOf(String(params.id), { payable: true });
        const body = await bodyOf(request);
        const method = availableMethod(booking, body.method);
        if (isObject(body.credits)) applyCredits(booking, body.credits);
        booking.method = method.type;
        return ok(quoteOf(booking, method.type, body.currency));
      })
    ),

    http.post(
      url('payments.credits.apply'),
      handle(async ({ request, params }) => {
        const booking = bookingOf(String(params.id), { payable: true });
        const body = await bodyOf(request);
        applyCredits(booking, body);
        if (str(body.method) && methodOf(body.method)) booking.method = body.method;
        return ok(quoteOf(booking, booking.method));
      })
    ),

    http.delete(
      url('payments.credits.remove'),
      handle(({ request, params }) => {
        const booking = bookingOf(String(params.id), { payable: true });
        const wanted = new URL(request.url).searchParams.get('type');
        if (wanted) {
          const type = CREDIT_TYPES[wanted];
          if (!type) {
            throw new Reply(422, 'VALIDATION_FAILED', `Unknown credit type ${wanted}`, {
              errors: [
                { code: 'enum', detail: 'unknown credit type', source: { parameter: 'type' } },
              ],
            });
          }
          booking.credits = booking.credits.filter((c) => c.type !== type);
        } else {
          booking.credits = [];
        }
        return ok(quoteOf(booking, booking.method));
      })
    ),

    http.get(
      url('payments.emiPlans'),
      handle(({ request, params }) => {
        const booking = bookingOf(String(params.id), { payable: true });
        const query = new URL(request.url).searchParams;
        const bank = str(query.get('bank'));
        const net = subtract(booking.amount, creditTotal(booking));
        /** @type {EmiPlan[]} */
        const plans = copy(emiPlansFixture)
          .filter((p) => !bank || p.bank.toUpperCase() === bank.toUpperCase())
          .map((p) => {
            // Simple interest pro rata, in exact minor units (rounded half up at each step).
            const months = BigInt(p.months);
            const factor = BigInt(Math.round(120000 + p.interestPct * 100 * p.months));
            const totalMinor = (toMinor(net) * factor * 2n + 120000n) / 240000n;
            const monthlyMinor = (totalMinor * 2n + months) / (months * 2n);
            return {
              ...p,
              monthly: fromMinor(monthlyMinor, net.currency),
              total: fromMinor(totalMinor, net.currency),
            };
          });
        return ok(plans);
      })
    ),

    http.post(
      url('payments.createIntent'),
      handle(async ({ request, params }) => {
        const booking = bookingOf(String(params.id), { payable: true });
        const body = await bodyOf(request);
        const key = request.headers.get('idempotency-key');
        const replayed = key ? intentByKey.get(`${booking.id}|${key}`) : undefined;
        if (replayed && intents.has(replayed)) return ok(copy(intentOf(replayed).intent), 200);
        const method = availableMethod(booking, body.method);
        booking.method = method.type;
        const quote = quoteOf(booking, method.type, body.currency);
        intentSeq += 1;
        const id = `pi_${String(intentSeq).padStart(4, '0')}`;
        const gateway = str(body.gateway) || method.gateway;
        const gatewayOrderId = gatewayOrderIdOf(gateway, id);
        /** @type {PaymentIntent} */
        const intent = {
          id,
          bookingId: booking.id,
          status: 'requires_confirmation',
          amount: quote.payable,
          method: { type: method.type, gateway },
          clientSecret: `cs_${id}`,
          ...(gatewayOrderId ? { gatewayOrderId } : {}),
          splits: booking.credits.map((c) => ({
            type: c.type,
            amount: c.amount,
            status: 'reserved',
          })),
          createdAt: iso(now()),
          expiresAt: iso(now() + INTENT_TTL_MS),
        };
        if (str(body.savedMethodId)) {
          savedOf(String(body.savedMethodId));
          /** @type {NonNullable<PaymentIntent['method']>} */ (intent.method).savedMethodId =
            String(body.savedMethodId);
        }
        if (str(body.returnUrl)) intent.returnUrl = String(body.returnUrl);
        const record = {
          intent,
          script: [],
          saveMethod: body.saveMethod === true,
          credits: copy(booking.credits),
        };
        intents.set(id, record);
        if (key) intentByKey.set(`${booking.id}|${key}`, id);
        // Nothing left to charge (credits cover the booking): settled at once.
        if (isZero(quote.payable)) succeed(record);
        return ok(copy(intent), 201);
      })
    ),

    http.post(
      url('payments.confirm'),
      handle(async ({ request, params }) => {
        const record = intentOf(String(params.id));
        if (TERMINAL.has(record.intent.status)) {
          throw new Reply(409, 'CONFLICT', `Payment ${record.intent.id} is already final`, {
            intentStatus: record.intent.status,
          });
        }
        confirm(record, await bodyOf(request));
        return ok(copy(record.intent));
      })
    ),

    // `payments.waitForResult` and `payments.resumeAfterRedirect` share one path by default; a host
    // that overrides either gets both served.
    ...[...new Set([url('payments.waitForResult'), url('payments.resumeAfterRedirect')])].map(
      (pattern) =>
        http.get(
          pattern,
          handle(({ params }) => {
            const record = intentOf(String(params.id));
            advance(record);
            return ok(copy(record.intent));
          })
        )
    ),

    http.post(
      url('payments.cancel'),
      handle(({ params }) => {
        const record = intentOf(String(params.id));
        const { intent } = record;
        if (TERMINAL.has(intent.status)) {
          throw new Reply(409, 'CONFLICT', `Payment ${intent.id} is already final`, {
            intentStatus: intent.status,
          });
        }
        intent.status = 'cancelled';
        delete intent.action;
        intent.splits = (intent.splits || []).map((s) => ({ ...s, status: 'released' }));
        record.script = [];
        return ok(copy(intent));
      })
    ),

    http.get(
      url('payments.savedMethods.list'),
      handle(({ request }) => {
        requireUser(request);
        return ok(copy(saved));
      })
    ),

    http.delete(
      url('payments.savedMethods.remove'),
      handle(({ request, params }) => {
        requireUser(request);
        const gone = savedOf(String(params.id));
        saved = saved.filter((m) => m.id !== gone.id);
        if (gone.isDefault && saved.length > 0)
          saved = [{ ...saved[0], isDefault: true }, ...saved.slice(1)];
        return new HttpResponse(null, { status: 204 });
      })
    ),

    http.post(
      url('payments.savedMethods.setDefault'),
      handle(({ request, params }) => {
        requireUser(request);
        const chosen = savedOf(String(params.id));
        saved = saved.map((m) => ({ ...m, isDefault: m.id === chosen.id }));
        return ok(copy(saved));
      })
    ),

    http.get(
      url('payments.receipt'),
      handle(({ params }) => {
        const booking = bookingOf(String(params.id));
        const paid = booking.status === 'paid';
        /** @type {import('../../types.js').Document} */
        const receipt = { type: receiptFixture.type, label: receiptFixture.label, available: paid };
        if (paid) {
          receipt.url = `${baseUrl}/v1/bookings/${encodeURIComponent(booking.id)}/documents/receipt`;
        }
        return ok(receipt);
      })
    ),

    http.get(
      url('payments.refunds'),
      handle(({ params }) => {
        const booking = bookingOf(String(params.id));
        const list = Array.isArray(refunds[booking.id]) ? refunds[booking.id] : [];
        return ok(copy(list).map((r) => ({ ...r, bookingId: booking.id })));
      })
    ),
  ];
}

/** Handlers of one default payments backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
