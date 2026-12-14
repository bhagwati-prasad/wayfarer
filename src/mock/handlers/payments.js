/**
 * MSW handlers for the OTA payments backend (docs/api/07-booking.md §2, docs/BACKEND-MAPPING.md §2.8;
 * every route is backend‑defined, none is Amadeus‑shaped). `createHandlers(options)` returns the
 * handlers of one independent, in‑memory backend: payment methods of a booking, quotes with
 * surcharges / credits / FX, stored‑value credits, EMI plans, payment intents whose `confirm` drives
 * the status by method (card / EMI → one `iframe` action, then `succeeded` on the next poll; UPI →
 * `processing`, then `succeeded` after two polls; net‑banking → one `redirect` action, then
 * `succeeded`; wallet → `processing`, then `succeeded`; token `tok_declined` → `402` declined; a
 * `gatewayPayload` settles whatever action is pending), cancel while not terminal, saved
 * instruments, receipt and refunds. Amounts are computed exactly, in minor units (percentage
 * surcharges and EMI instalments rounded half up). URLs are `baseUrl` + the path
 * of `createEndpoints().get(key)`; successes answer `{ data }` envelopes, failures RFC 9457
 * `application/problem+json` documents `{ type, title, status, detail, code, requestId }`. Dev / test
 * only: it never talks to a real gateway, keeps no module‑level mutable state (the state lives in
 * the closure of one `createHandlers()` call) and must never be imported by `src/index.js`.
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
import methodsFixture from '../fixtures/payments/methods.json';
import emiPlansFixture from '../fixtures/payments/emi-plans.json';
import savedMethodsFixture from '../fixtures/payments/saved-methods.json';
import actionsFixture from '../fixtures/payments/actions.json';
import receiptFixture from '../fixtures/payments/receipt.json';
import refundsFixture from '../fixtures/payments/refunds.json';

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
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`).
 * @property {Money} [amount]  Amount owed by a booking that is not seeded (default `12500.00 INR`).
 * @property {Record<string, { amount?: Money, status?: 'pending_payment'|'on_hold'|'paid'|'cancelled' }>} [bookings]
 *   Seeded bookings by id. Unknown ids are created on first use as `pending_payment`; the built‑in
 *   `bkg_missing` answers `404` and `bkg_paid` is already paid (`409` on payment routes).
 * @property {{ balance?: Money, points?: number, pointValue?: string }} [wallet]  Stored value of
 *   the customer (default `1500.00 INR`, `4000` points worth `0.25` each).
 * @property {Record<string, Money>} [giftCards]  Gift card code → value (default `GIFT500`).
 * @property {Record<string, Money>} [vouchers]  Voucher id → value (default `vch_100`).
 * @property {PaymentMethod[]} [methods]  Payment methods of the market (default: the fixture), so
 *   another catalogue (gateways, surcharges, availability) can be mocked.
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
 * request is handled; then in‑memory state of this call only (and a timer when `delayMs` is set).
 * @param {PaymentsMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const defaultAmount = isObject(o.amount)
    ? money(o.amount.amount, o.amount.currency)
    : money(DEFAULT_AMOUNT.amount, DEFAULT_AMOUNT.currency);
  const requireAuth = o.requireAuth !== false;

  // ── state of this backend ──
  /** @type {Map<string, { id: string, amount: Money, status: string, credits: { type: PaymentMethodType, amount: Money, ref?: string }[], method: PaymentMethodType|null }>} */
  const bookings = new Map();
  /** @type {Map<string, { intent: PaymentIntent, script: string[], saveMethod: boolean, failure?: { code: string, message: string } }>} */
  const intents = new Map();
  /** @type {Map<string, string>} Idempotency-Key → intent id */
  const intentByKey = new Map();
  const walletSeed = isObject(o.wallet) ? o.wallet : {};
  const wallet = {
    balance: isObject(walletSeed.balance)
      ? money(walletSeed.balance.amount, walletSeed.balance.currency)
      : money(DEFAULT_WALLET.balance.amount, DEFAULT_WALLET.balance.currency),
    points: typeof walletSeed.points === 'number' ? walletSeed.points : DEFAULT_WALLET.points,
    pointValue: str(walletSeed.pointValue) || DEFAULT_WALLET.pointValue,
  };
  /** @type {Record<string, Money>} */
  const giftCards = copy(isObject(o.giftCards) ? o.giftCards : DEFAULT_GIFT_CARDS);
  /** @type {Record<string, Money>} */
  const vouchers = copy(isObject(o.vouchers) ? o.vouchers : DEFAULT_VOUCHERS);
  /** @type {PaymentMethod[]} */
  const catalogue = copy(Array.isArray(o.methods) ? o.methods : methodsFixture);
  /** @type {SavedMethod[]} */
  let saved = copy(Array.isArray(o.savedMethods) ? o.savedMethods : savedMethodsFixture);
  /** @type {Record<string, Refund[]>} */
  const refunds = copy(isObject(o.refunds) ? o.refunds : { bkg_refunded: refundsFixture });
  let intentSeq = 0;
  let requestSeq = 0;

  bookings.set('bkg_paid', {
    id: 'bkg_paid',
    amount: defaultAmount,
    status: 'paid',
    credits: [],
    method: null,
  });
  for (const [id, seed] of Object.entries(isObject(o.bookings) ? o.bookings : {})) {
    const s = isObject(seed) ? seed : {};
    bookings.set(id, {
      id,
      amount: isObject(s.amount) ? money(s.amount.amount, s.amount.currency) : defaultAmount,
      status: str(s.status) || 'pending_payment',
      credits: [],
      method: null,
    });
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
   * @param {string} id
   * @param {{ payable?: boolean }} [rule]  `payable: true` rejects a booking that owes nothing.
   */
  function bookingOf(id, rule = {}) {
    if (id === 'bkg_missing') throw new Reply(404, 'NOT_FOUND', `Booking ${id} was not found`);
    let booking = bookings.get(id);
    if (!booking) {
      booking = { id, amount: defaultAmount, status: 'pending_payment', credits: [], method: null };
      bookings.set(id, booking);
    }
    if (rule.payable && booking.status !== 'pending_payment' && booking.status !== 'on_hold') {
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

  /** @param {unknown} type @returns {PaymentMethod} an available method, or a `Reply` */
  function availableMethod(type) {
    if (!str(type)) {
      throw new Reply(422, 'VALIDATION_FAILED', 'method is required', {
        errors: [
          { code: 'required', detail: 'method is required', source: { pointer: '/method' } },
        ],
      });
    }
    const method = methodOf(type);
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
        const value = vouchers[String(input.voucherId)];
        if (!value || value.currency !== currency) {
          throw new Reply(
            422,
            'VOUCHER_NOT_APPLICABLE',
            `Voucher ${String(input.voucherId)} cannot be used on this booking`
          );
        }
        return { amount: money(value.amount, value.currency), ref: String(input.voucherId) };
      };
    }
    if (input.giftCardCode !== undefined && input.giftCardCode !== null) {
      makers.gift_card = () => {
        const code = String(input.giftCardCode).trim().toUpperCase();
        const value = giftCards[code];
        if (!value || value.currency !== currency) {
          throw new Reply(422, 'GIFT_CARD_INVALID', 'This gift card code is not valid');
        }
        return { amount: money(value.amount, value.currency), ref: code };
      };
    }
    if (input.points !== undefined && input.points !== null) {
      makers.loyalty_points = () => {
        const max = input.points === 'max';
        const points = max ? wallet.points : Number(input.points);
        if (!Number.isInteger(points) || points <= 0) {
          throw new Reply(422, 'VALIDATION_FAILED', 'points must be a positive integer or "max"', {
            errors: [{ code: 'invalid', detail: 'invalid points', source: { pointer: '/points' } }],
          });
        }
        if (points > wallet.points) {
          throw new Reply(422, 'INSUFFICIENT_BALANCE', 'Not enough loyalty points', {
            reason: 'insufficient_funds',
            available: wallet.points,
          });
        }
        return {
          amount: multiply(money(wallet.pointValue, currency), points),
          ref: `${points} pts`,
        };
      };
    }
    if (input.wallet !== undefined && input.wallet !== null) {
      makers.ota_wallet = () => {
        if (input.wallet === 'max') return { amount: wallet.balance };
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
        if (compare(wanted, wallet.balance) > 0) {
          throw new Reply(422, 'INSUFFICIENT_BALANCE', 'Wallet balance is too low', {
            reason: 'insufficient_funds',
            available: wallet.balance,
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
        /** @type {PaymentMethod[]} */
        const list = copy(catalogue);
        for (const method of list) {
          const mine = saved.filter((s) => s.type === method.type);
          if (method.supportsSave && mine.length > 0) method.saved = copy(mine);
          if (method.type === 'ota_wallet') {
            method.options = { maxAmount: least(wallet.balance, booking.amount) };
            if (isZero(wallet.balance)) {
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
        const method = availableMethod(body.method);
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
        const method = availableMethod(body.method);
        booking.method = method.type;
        const quote = quoteOf(booking, method.type, body.currency);
        intentSeq += 1;
        const id = `pi_${String(intentSeq).padStart(4, '0')}`;
        /** @type {PaymentIntent} */
        const intent = {
          id,
          bookingId: booking.id,
          status: 'requires_confirmation',
          amount: quote.payable,
          method: { type: method.type, gateway: str(body.gateway) || method.gateway },
          clientSecret: `cs_${id}`,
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
        const record = { intent, script: [], saveMethod: body.saveMethod === true };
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
