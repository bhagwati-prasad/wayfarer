/**
 * MSW handlers for the stored‑value backend behind `wallet` (docs/api/09-account.md §2,
 * docs/BACKEND-MAPPING.md §2.10; every route is backend‑defined, none is Amadeus‑shaped).
 * `createHandlers(options)` returns the handlers of one stateful, in‑memory backend for ONE signed‑in
 * customer: the wallet balance and its movements (cursor pages, `type` filter), the loyalty status,
 * points history, the earn preview of a cart and the redeem options of a booking, the customer's
 * coupons and the validation of a code (`SAVE10` is valid, `BAD` is unknown, `EXPIRED5` has ended,
 * `BIGTRIP2000` needs a bigger cart), gift cards (`GC-100` is worth `100.00 INR`; checking, the
 * linked cards, redeeming one into the wallet — which moves the balance and adds a movement),
 * vouchers (all of them, and those a cart can use) and referrals (code, statistics, applying a
 * friend's code once — which credits the welcome amount). Everything lives in collections of the
 * mock db prefixed `wallet.` (`options.db`, else a private one: `wallet.balance`,
 * `wallet.transactions`, `wallet.loyalty`, `wallet.loyaltyHistory`, `wallet.coupons`,
 * `wallet.giftCards`, `wallet.vouchers`, `wallet.referrals`, `wallet.idempotency`, `wallet.meta`),
 * seeded once per db from `fixtures/wallet/*.json` unless records are there already. The total of a
 * cart or booking is read from the `itineraries` / `bookings` collections the itinerary and booking
 * files own (never written here: the `price.total` of a cart, the payment summary of a booking or
 * the grand total of the Amadeus order kept for it); while those hold nothing, every id is worth
 * `options.amount`.
 * URLs are `baseUrl` + the path of `createEndpoints().get(key)`; successes answer `{ data, meta? }`
 * envelopes (or `204`), failures RFC 9457 `application/problem+json` documents
 * `{ type, title, status, detail, code, requestId }`.
 * Route ownership: `GET /v1/itineraries/{id}/promos` (`wallet.coupons.eligible`) is the route of
 * `itinerary.eligiblePromos` too and belongs to the itinerary handlers, so it is registered here
 * only with `sharedRoutes: true` (a backend mocked without that file) or when an endpoint override
 * gives it a path of its own.
 * Error scenarios: a customer route without an `Authorization` header (unless `requireAuth: false`)
 * answers `401 UNAUTHENTICATED` — the coupon validation, the cart coupons and the gift card check
 * need none; the ids `itn_missing` / `bkg_missing`, and any id the shared `itineraries` /
 * `bookings` collection does not hold once it holds others, answer `404 NOT_FOUND`; an invalid
 * body or parameter answers `422 VALIDATION_FAILED` with `errors[]` (`source.pointer` /
 * `source.parameter` names the field); an unknown coupon answers `422 PROMO_INVALID` and an ended
 * one `422 PROMO_EXPIRED` (a known coupon that does not fit the cart is a `200` with
 * `applicable: false` and a `reason`); an unknown, expired or wrongly PIN‑ed gift card, or one in
 * another currency than the wallet, answers `422 GIFT_CARD_INVALID` and a spent one `409 CONFLICT`
 * on redeem; an unknown or own referral code answers `422 REFERRAL_INVALID` and a second one
 * `409 CONFLICT`; `options.scenarios` (endpoint key or `'*'` → scenario) or the request header
 * `X-Mock-Scenario` select `server-error` (500), `unavailable` (503 + `Retry-After`),
 * `rate-limited` (429 + `Retry-After`) or `empty` (an empty list; ignored by routes that answer one
 * record). A request repeated with the same `Idempotency-Key` (redeem, referral) is answered again
 * without being applied twice, with the header `Idempotent-Replayed: true`. The clock is
 * `options.now`, else the clock of the db (one backend, one clock). Dev / test only: no
 * module‑level mutable state and no state in the closure of `createHandlers()` either (records,
 * replays and the request id sequence all live in the db, so handlers created twice over one db
 * are one backend), never imported by `src/index.js`. It must not write a collection another
 * handlers file owns, nor register a route another file owns unless asked to.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { add, compare, isZero, money, multiply, toMinor } from '../../utils/money.js';
import { createMockDb, isMockDb } from '../db.js';
import balanceFixture from '../fixtures/wallet/balance.json';
import transactionsFixture from '../fixtures/wallet/transactions.json';
import loyaltyFixture from '../fixtures/wallet/loyalty.json';
import loyaltyHistoryFixture from '../fixtures/wallet/loyalty-history.json';
import couponsFixture from '../fixtures/wallet/coupons.json';
import giftCardsFixture from '../fixtures/wallet/gift-cards.json';
import vouchersFixture from '../fixtures/wallet/vouchers.json';
import referralsFixture from '../fixtures/wallet/referrals.json';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').Coupon} Coupon */
/** @typedef {import('../../types.js').Issue} Issue */
/** @typedef {import('../../types.js').LoyaltyStatus} LoyaltyStatus */
/** @typedef {import('../../types.js').Voucher} Voucher */
/** @typedef {import('../../types.js').WalletBalance} WalletBalance */

/** @typedef {'server-error'|'unavailable'|'rate-limited'|'empty'} WalletMockScenario */

/**
 * Options of `createHandlers`.
 * @typedef {Object} WalletMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default: the clock of `db`, which is
 *   `Date.now` for a private one); stamps movements and expires coupons, gift cards and vouchers.
 * @property {boolean} [requireAuth]  Answer `401` on the customer routes without an
 *   `Authorization` header (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db).
 * @property {boolean} [sharedRoutes]  Also register `GET /v1/itineraries/{id}/promos`, the route
 *   the itinerary handlers own (default `false`; see the file header).
 * @property {Money} [amount]  Total of a cart / booking the shared db does not hold (default
 *   `12500.00 INR`).
 * @property {WalletBalance} [balance]  Balance seeded instead of the fixture.
 * @property {Record<string, any>[]} [transactions]  Wallet movements seeded, newest first.
 * @property {LoyaltyStatus} [loyalty]  Loyalty status seeded instead of the fixture.
 * @property {Record<string, any>[]} [loyaltyHistory]  Points movements seeded, newest first.
 * @property {Record<string, any>[]} [coupons]  Coupon catalogue seeded: `Coupon` rows plus `mine`
 *   (in the customer's account) and `rule` (`{ type: 'percent'|'flat', value, max?, minAmount? }`).
 * @property {Record<string, any>[]} [giftCards]  Gift cards seeded: `{ id?, code, balance,
 *   expiresAt?, pin?, mine? }`.
 * @property {Voucher[]} [vouchers]  Vouchers seeded instead of the fixture (`[]`: none).
 * @property {Record<string, any>} [referrals]  Referral programme seeded: `{ code, url, reward,
 *   refereeReward, invited, joined, earned, acceptedCodes }`.
 * @property {string} [pointValue]  Cash value of one loyalty point (default `0.25`).
 * @property {string} [earnRate]  Points earned per currency unit spent (default `0.04`).
 * @property {number} [redeemStep]  Points are redeemed in multiples of this (default `100`).
 * @property {number} [pageSize]  Default page size of the two histories (default `20`).
 * @property {Record<string, WalletMockScenario>} [scenarios]  Endpoint key (`'wallet.balance'`)
 *   or `'*'` → scenario forced on that route.
 * @property {number} [retryAfterSec]  `Retry-After` of the `unavailable` / `rate-limited`
 *   scenarios (default `1`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const DEFAULT_AMOUNT = Object.freeze({ amount: '12500.00', currency: 'INR' });
const DEFAULT_POINT_VALUE = '0.25';
const DEFAULT_EARN_RATE = '0.04';
const DEFAULT_REDEEM_STEP = 100;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const REFERRAL_CREDIT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ME = 'me';
const SCENARIOS = Object.freeze(['server-error', 'unavailable', 'rate-limited', 'empty']);
/** Endpoint keys of the routes that need no login (documented guest‑ok). */
const PUBLIC_KEYS = Object.freeze([
  'wallet.coupons.eligible',
  'wallet.coupons.validate',
  'wallet.giftCards.check',
]);
/** Endpoint keys of the routes that answer a page (`meta` carries the paging). */
const PAGED_KEYS = Object.freeze(['wallet.transactions', 'wallet.loyalty.history']);
/** Ids that never exist, whatever the shared db holds. */
const MISSING_IDS = Object.freeze(['itn_missing', 'bkg_missing']);
const DECIMAL_RE = /^\d+(\.\d+)?$/;
const TYPE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** Headers of an answer that repeats what an earlier request with the same key did. */
const REPLAYED = Object.freeze({ 'Idempotent-Replayed': 'true' });

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  PROMO_INVALID: 'Promo code invalid',
  PROMO_EXPIRED: 'Promo code expired',
  GIFT_CARD_INVALID: 'Gift card invalid',
  REFERRAL_INVALID: 'Referral code invalid',
  INTERNAL_ERROR: 'Internal error',
  SERVER_UNAVAILABLE: 'Service unavailable',
  RATE_LIMITED: 'Too many requests',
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

/** @param {Money} a @param {Money} b @returns {Money} the smaller of the two */
function least(a, b) {
  return compare(a, b) <= 0 ? a : b;
}

/** @param {unknown} v @returns {string} a code as the backend keys it: no whitespace, upper case */
function codeKey(v) {
  return String(v).replace(/\s+/g, '').toUpperCase();
}

/**
 * One entry of `errors[]` about a body field.
 * @param {string} pointer JSON pointer (`/code`) @param {string} code @param {string} detail
 * @returns {Issue}
 */
function fieldError(pointer, code, detail) {
  return { code, detail, source: { pointer } };
}

/**
 * One entry of `errors[]` about a query parameter.
 * @param {string} parameter @param {string} code @param {string} detail
 * @returns {Issue}
 */
function paramError(parameter, code, detail) {
  return { code, detail, source: { parameter } };
}

/**
 * Create the MSW handlers of one stateful, in‑memory wallet backend. Effects: none until a request
 * is handled; then the `wallet.*` collections of the db (and a timer when `delayMs` is set).
 * @param {WalletMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const requireAuth = o.requireAuth !== false;
  const db = isMockDb(o.db)
    ? o.db
    : createMockDb(typeof o.now === 'function' ? { now: o.now } : undefined);
  const now = typeof o.now === 'function' ? o.now : () => db.now();
  const positive = (/** @type {unknown} */ v, /** @type {number} */ fallback) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  const decimal = (/** @type {unknown} */ v, /** @type {string} */ fallback) =>
    typeof v === 'string' && DECIMAL_RE.test(v) ? v : fallback;
  const defaultAmount = toMoney(o.amount) || money(DEFAULT_AMOUNT.amount, DEFAULT_AMOUNT.currency);
  const pointValue = decimal(o.pointValue, DEFAULT_POINT_VALUE);
  const earnRate = decimal(o.earnRate, DEFAULT_EARN_RATE);
  const redeemStep = Math.max(1, Math.floor(positive(o.redeemStep, DEFAULT_REDEEM_STEP)));
  const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, positive(o.pageSize, DEFAULT_PAGE_SIZE)));
  const retryAfterSec = positive(o.retryAfterSec, 1);
  const scenarios = isObject(o.scenarios) ? { ...o.scenarios } : {};

  // ── state: everything in `wallet.*` collections of the shared db ──

  /** @param {string} name @returns {Map<string, any>} the `wallet.<name>` collection */
  function bag(name) {
    return db.collection(`wallet.${name}`);
  }

  /**
   * Fill a history from seed rows given newest first: stored oldest first, so that a movement
   * added later is the newest of the collection.
   * @param {string} name @param {unknown} rows @param {string} prefix
   */
  function seedHistory(name, rows, prefix) {
    const collection = bag(name);
    if (collection.size > 0) return;
    const list = (Array.isArray(rows) ? rows : []).filter(isObject).map((row) => copy(row));
    for (const record of list.reverse()) {
      record.id = str(record.id) || db.nextId(prefix);
      collection.set(record.id, record);
    }
  }

  /**
   * Seed once per db (again after `db.reset()`), and each collection only while it is empty, so
   * records another file or a test put there are never replaced.
   */
  function seed() {
    const meta = bag('meta');
    if (meta.get('seeded')) return;
    meta.set('seeded', true);
    if (!bag('balance').has(ME)) {
      bag('balance').set(ME, copy(isObject(o.balance) ? o.balance : balanceFixture));
    }
    if (!bag('loyalty').has(ME)) {
      bag('loyalty').set(ME, copy(isObject(o.loyalty) ? o.loyalty : loyaltyFixture));
    }
    if (!bag('referrals').has(ME)) {
      bag('referrals').set(ME, {
        ...copy(isObject(o.referrals) ? o.referrals : referralsFixture),
        applied: null,
      });
    }
    seedHistory(
      'transactions',
      Array.isArray(o.transactions) ? o.transactions : transactionsFixture,
      'wtx'
    );
    seedHistory(
      'loyaltyHistory',
      Array.isArray(o.loyaltyHistory) ? o.loyaltyHistory : loyaltyHistoryFixture,
      'lty'
    );
    if (bag('coupons').size === 0) {
      for (const row of Array.isArray(o.coupons) ? o.coupons : couponsFixture) {
        if (isObject(row) && str(row.code)) bag('coupons').set(codeKey(row.code), copy(row));
      }
    }
    if (bag('giftCards').size === 0) {
      for (const row of Array.isArray(o.giftCards) ? o.giftCards : giftCardsFixture) {
        if (isObject(row) && str(row.code)) bag('giftCards').set(codeKey(row.code), copy(row));
      }
    }
    if (bag('vouchers').size === 0) {
      for (const row of Array.isArray(o.vouchers) ? o.vouchers : vouchersFixture) {
        if (!isObject(row)) continue;
        const record = copy(row);
        record.id = str(record.id) || db.nextId('vch');
        bag('vouchers').set(record.id, record);
      }
    }
  }

  /** @returns {WalletBalance} the wallet of the customer (the stored record) */
  function wallet() {
    seed();
    return bag('balance').get(ME);
  }

  /** @returns {LoyaltyStatus} the loyalty status of the customer (the stored record) */
  function loyalty() {
    seed();
    return bag('loyalty').get(ME);
  }

  /** @returns {Record<string, any>} the referral programme of the customer (the stored record) */
  function referrals() {
    seed();
    return bag('referrals').get(ME);
  }

  /** @param {string} name @returns {Record<string, any>[]} a seeded collection, newest record first */
  function newestFirst(name) {
    seed();
    return [...bag(name).values()].reverse();
  }

  /** @param {string} name @param {string} prefix @returns {string} an id the collection does not hold */
  function newId(name, prefix) {
    const collection = bag(name);
    let id = db.nextId(prefix);
    while (collection.has(id)) id = db.nextId(prefix);
    return id;
  }

  /** @param {unknown} at @returns {boolean} whether the timestamp `at` has passed */
  function isPast(at) {
    const ms = typeof at === 'string' ? Date.parse(at) : NaN;
    return Number.isFinite(ms) && ms <= now();
  }

  /**
   * Add money to one bucket of the wallet and record the movement.
   * @param {'cash'|'promo'} bucket @param {Money} amount
   * @param {{ description: string, source: string, expiresAt?: string }} info
   * @returns {Record<string, any>} the movement
   */
  function credit(bucket, amount, info) {
    const record = wallet();
    const before = toMoney(record[bucket]) || money('0', amount.currency);
    const after = add(before, amount);
    record[bucket] = after;
    if (info.expiresAt) {
      record.expiring = [
        ...(Array.isArray(record.expiring) ? record.expiring : []),
        { amount, at: info.expiresAt },
      ];
    }
    const txn = {
      id: newId('transactions', 'wtx'),
      type: 'credit',
      bucket,
      amount,
      description: info.description,
      source: info.source,
      balanceAfter: after,
      createdAt: iso(now()),
      ...(info.expiresAt ? { expiresAt: info.expiresAt } : {}),
    };
    bag('transactions').set(txn.id, txn);
    return txn;
  }

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`NOT_FOUND`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   * @param {Record<string, string>} [headers]
   */
  function problem(request, status, code, detail, extensions = {}, headers = {}) {
    const requestId = request.headers.get('x-request-id') || db.nextId('req_mock');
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
        headers: {
          'Content-Type': 'application/problem+json',
          'X-Request-Id': requestId,
          ...headers,
        },
      }
    );
  }

  /**
   * `{ data, meta? }` envelope.
   * @param {unknown} data @param {number} [status] @param {Record<string, unknown>} [meta]
   * @param {Record<string, string>} [headers]
   */
  function ok(data, status = 200, meta, headers) {
    return HttpResponse.json(meta ? { data, meta } : { data }, { status, headers });
  }

  /** `204 No Content`. @param {Record<string, string>} [headers] */
  function noContent(headers) {
    return new HttpResponse(null, { status: 204, headers });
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

  /** @param {Issue[]} errors @returns {Reply} a 422 listing every invalid field */
  function invalid(errors) {
    return new Reply(422, 'VALIDATION_FAILED', errors[0].detail || 'The request is invalid', {
      errors,
    });
  }

  /** @param {string} what @returns {Reply} */
  function notFound(what) {
    return new Reply(404, 'NOT_FOUND', `${what} was not found`);
  }

  /**
   * The scenario forced on a request: the `X-Mock-Scenario` header, else `options.scenarios[key]`
   * (any of the route's keys), else `options.scenarios['*']`.
   * @param {Request} request
   * @param {string[]} keys
   * @returns {WalletMockScenario|undefined}
   */
  function scenarioOf(request, keys) {
    const named = keys.map((k) => scenarios[k]).find((s) => s !== undefined);
    const wanted = str(request.headers.get('x-mock-scenario')) || named || scenarios['*'];
    return SCENARIOS.includes(wanted) ? /** @type {WalletMockScenario} */ (wanted) : undefined;
  }

  /** @param {Request} request @throws {Reply} 401 without credentials */
  function requireUser(request) {
    if (requireAuth && !request.headers.get('authorization')) {
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in to use your wallet', {
        reason: 'unauthenticated',
      });
    }
  }

  /**
   * Wrap a resolver: optional latency, forced scenario, login check, `Reply` → problem document.
   * @param {string[]} keys  endpoint keys of the route (several keys may share one method + path)
   * @param {(info: { request: Request, params: Record<string, any>, query: URLSearchParams }) => unknown} resolver
   * @param {boolean} list  the route answers a list (so the `empty` scenario applies)
   */
  function handle(keys, resolver, list) {
    const isPublic = keys.every((k) => PUBLIC_KEYS.includes(k));
    const isPaged = keys.some((k) => PAGED_KEYS.includes(k));
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const { request } = info;
      const retry = { 'Retry-After': String(retryAfterSec) };
      const scenario = scenarioOf(request, keys);
      if (scenario === 'server-error') {
        return problem(request, 500, 'INTERNAL_ERROR', 'The wallet service failed');
      }
      if (scenario === 'unavailable') {
        return problem(
          request,
          503,
          'SERVER_UNAVAILABLE',
          'The wallet service is down for maintenance',
          {},
          retry
        );
      }
      if (scenario === 'rate-limited') {
        return problem(
          request,
          429,
          'RATE_LIMITED',
          'Too many wallet requests',
          { retryAfter: retryAfterSec },
          retry
        );
      }
      try {
        if (!isPublic) requireUser(request);
        if (scenario === 'empty' && list) {
          return ok([], 200, isPaged ? { hasMore: false, total: 0 } : undefined);
        }
        return await resolver({
          request,
          params: info.params,
          query: new URL(request.url).searchParams,
        });
      } catch (e) {
        if (e instanceof Reply) return problem(request, e.status, e.code, e.detail, e.extensions);
        throw e;
      }
    };
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints.get(key, { id: '__id__' }).replace('__id__', ':id');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /** @param {Request} request @returns {Promise<Record<string, any>>} @throws {Reply} 422 when not a JSON object */
  async function objectBody(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      body = undefined;
    }
    if (!isObject(body)) {
      throw invalid([fieldError('', 'type', 'The request body must be a JSON object')]);
    }
    return body;
  }

  /**
   * One page of `rows`: `?limit` (1‑100, default `pageSize`) rows after the row whose id is
   * `?cursor`. `meta` carries `cursor` (the id of the last row, while there are more), `hasMore`
   * and `total`.
   * @param {Record<string, any>[]} rows @param {URLSearchParams} query
   */
  function page(rows, query) {
    /** @type {Issue[]} */
    const errors = [];
    let limit = pageSize;
    const rawLimit = query.get('limit');
    if (rawLimit !== null) {
      const n = Number(rawLimit);
      if (Number.isInteger(n) && n >= 1 && n <= MAX_PAGE_SIZE) limit = n;
      else errors.push(paramError('limit', 'range', `limit must be 1 to ${MAX_PAGE_SIZE}`));
    }
    let offset = 0;
    const rawCursor = query.get('cursor');
    if (rawCursor !== null) {
      const at = rows.findIndex((row) => row.id === rawCursor);
      if (at >= 0) offset = at + 1;
      else errors.push(paramError('cursor', 'invalid', 'cursor does not name a row of this list'));
    }
    if (errors.length > 0) throw invalid(errors);
    const items = rows.slice(offset, offset + limit);
    const hasMore = offset + items.length < rows.length;
    /** @type {Record<string, unknown>} */
    const meta = { hasMore, total: rows.length };
    if (hasMore) meta.cursor = items[items.length - 1].id;
    return ok(copy(items), 200, meta);
  }

  // ── carts and bookings of the other files ──

  /**
   * A record of a collection another handlers file owns (read only; the collection is never
   * created here). While that collection holds nothing, every id is taken to exist.
   * @param {'itineraries'|'bookings'} name @param {string} id @param {string} what
   * @returns {Record<string, any>|null} the record, `null` when the collection holds nothing
   * @throws {Reply} 404
   */
  function foreign(name, id, what) {
    if (MISSING_IDS.includes(id)) throw notFound(`${what} ${id}`);
    if (!db.has(name)) return null;
    const collection = db.collection(name);
    if (collection.size === 0) return null;
    const record = collection.get(id);
    if (!isObject(record)) throw notFound(`${what} ${id}`);
    return record;
  }

  /** @param {string} id @returns {Money} the total of a cart */
  function itineraryTotal(id) {
    const record = foreign('itineraries', id, 'Itinerary');
    if (!record) return defaultAmount;
    const cart = isObject(record.itinerary) ? record.itinerary : record;
    return toMoney(isObject(cart.price) ? cart.price.total : undefined) || defaultAmount;
  }

  /**
   * The grand total of an Amadeus order, as the booking handlers store it (`record.order`): the
   * sum over its flight offers, when they are all priced in one currency.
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

  /**
   * What is still to pay on a booking, else its total: the payment summary or cart of a `Booking`
   * record, the order the booking handlers keep, or the cart the booking was made from.
   * @param {string} id
   * @returns {Money}
   */
  function bookingDue(id) {
    const record = foreign('bookings', id, 'Booking');
    if (!record) return defaultAmount;
    const payment = isObject(record.payment) ? record.payment : {};
    const cart = isObject(record.itinerary) ? record.itinerary : {};
    const made = str(record.itineraryId) && db.has('itineraries') ? record.itineraryId : undefined;
    const source = made ? db.collection('itineraries').get(made) : undefined;
    return (
      toMoney(payment.due) ||
      toMoney(payment.total) ||
      toMoney(isObject(cart.price) ? cart.price.total : undefined) ||
      orderTotal(record.order) ||
      toMoney(isObject(source) && isObject(source.price) ? source.price.total : undefined) ||
      defaultAmount
    );
  }

  // ── coupons ──

  /**
   * A catalogue record as a `Coupon`, judged against the total of a cart when there is one.
   * @param {Record<string, any>} record @param {Money} [total]
   * @returns {Coupon}
   */
  function couponOf(record, total) {
    /** @type {Coupon} */
    const coupon = { code: record.code, label: record.label, discount: record.discount };
    if (str(record.validUntil)) coupon.validUntil = record.validUntil;
    if (str(record.conditions)) coupon.conditions = record.conditions;
    if (!total) return coupon;
    const rule = isObject(record.rule) ? record.rule : {};
    const min = toMoney(rule.minAmount);
    const flat = rule.type === 'flat' ? toMoney(rule.value) : undefined;
    if ((min && min.currency !== total.currency) || (flat && flat.currency !== total.currency)) {
      coupon.applicable = false;
      coupon.reason = `Not valid for bookings in ${total.currency}`;
    } else if (min && compare(total, min) < 0) {
      coupon.applicable = false;
      coupon.reason = `The booking total is below ${min.currency} ${min.amount}`;
    } else {
      coupon.applicable = true;
    }
    return coupon;
  }

  /** @returns {Record<string, any>[]} the catalogue records still valid today */
  function liveCoupons() {
    seed();
    return [...bag('coupons').values()].filter((c) => !isPast(c.validUntil));
  }

  // ── gift cards ──

  /**
   * The gift card of a request body, checked: known, PIN matching, not expired.
   * @param {Record<string, any>} body `{ code, pin? }`
   * @returns {Record<string, any>} the stored record
   * @throws {Reply} 422
   */
  function giftCardOf(body) {
    if (!str(body.code)) throw invalid([fieldError('/code', 'required', 'code is required')]);
    seed();
    const card = bag('giftCards').get(codeKey(body.code));
    if (!card) {
      throw new Reply(422, 'GIFT_CARD_INVALID', 'This gift card code is not valid', {
        reason: 'unknown',
      });
    }
    if (str(card.pin)) {
      const pin = body.pin === undefined || body.pin === null ? '' : String(body.pin).trim();
      if (pin !== card.pin) {
        throw new Reply(
          422,
          'GIFT_CARD_INVALID',
          pin === '' ? 'This gift card needs its PIN' : 'The PIN does not match this gift card',
          { reason: pin === '' ? 'pin_required' : 'pin_mismatch' }
        );
      }
    }
    if (isPast(card.expiresAt)) {
      throw new Reply(422, 'GIFT_CARD_INVALID', 'This gift card has expired', {
        reason: 'expired',
      });
    }
    return card;
  }

  /** @param {Record<string, any>} card @returns {Record<string, any>} a linked gift card as listed */
  function giftCardView(card) {
    const balance = toMoney(card.balance) || money('0', wallet().cash.currency);
    /** @type {Record<string, any>} */
    const view = { id: str(card.id) || card.code, code: card.code, balance };
    if (str(card.expiresAt)) view.expiresAt = card.expiresAt;
    view.status = isZero(balance) ? 'redeemed' : isPast(card.expiresAt) ? 'expired' : 'active';
    return view;
  }

  // ── routes ──

  /** @type {import('msw').HttpHandler[]} */
  const routes = [];
  /** Routes registered so far, as `method pattern`. */
  const registered = new Set();
  const table = endpoints.all();

  /**
   * Register the route of one or several endpoint keys once. Keys that resolve to the same method
   * + path share one handler, whose scenario lookup knows all of them.
   * @param {string|string[]} key
   * @param {Parameters<typeof handle>[1]} resolver
   * @param {boolean} [list]
   */
  function route(key, resolver, list = false) {
    /** @type {Map<string, { method: string, pattern: string, keys: string[] }>} */
    const groups = new Map();
    for (const k of Array.isArray(key) ? key : [key]) {
      const method = table[k].method.toLowerCase();
      const pattern = url(k);
      const id = `${method} ${pattern}`;
      if (registered.has(id)) continue;
      const group = groups.get(id) || { method, pattern, keys: [] };
      group.keys.push(k);
      groups.set(id, group);
    }
    for (const [id, group] of groups) {
      registered.add(id);
      routes.push(http[group.method](group.pattern, handle(group.keys, resolver, list)));
    }
  }

  /** @param {string} a @param {string} b @returns {boolean} whether two endpoint keys name one route */
  function sameRoute(a, b) {
    return Boolean(
      table[a] && table[b] && table[a].method === table[b].method && table[a].path === table[b].path
    );
  }

  // ── wallet ──

  route('wallet.balance', () => ok(copy(wallet())));

  route(
    'wallet.transactions',
    ({ query }) => {
      let rows = newestFirst('transactions');
      const type = query.get('type');
      if (type !== null) {
        if (!TYPE_RE.test(type)) {
          throw invalid([paramError('type', 'format', 'type must be a movement type')]);
        }
        rows = rows.filter((row) => row.type === type.toLowerCase());
      }
      return page(rows, query);
    },
    true
  );

  // ── loyalty ──

  route('wallet.loyalty.status', () => ok(copy(loyalty())));

  route('wallet.loyalty.history', ({ query }) => page(newestFirst('loyaltyHistory'), query), true);

  route('wallet.loyalty.earnPreview', ({ params }) => {
    const total = itineraryTotal(String(params.id));
    const status = loyalty();
    // whole points only: the cash value of the earn rate, cut to whole currency units
    const unit = toMinor(money('1', total.currency));
    const points = Number(toMinor(multiply(total, earnRate)) / unit);
    /** @type {Record<string, unknown>} */
    const tierProgress = { tier: status.tier };
    if (isObject(status.nextTier)) {
      const needed = Math.max(0, Number(status.nextTier.pointsNeeded) || 0);
      const span = status.points + needed;
      tierProgress.nextTier = status.nextTier.name;
      tierProgress.pointsToNextTier = Math.max(0, needed - points);
      tierProgress.progressPct =
        span > 0 ? Math.round((100 * (status.points + Math.min(points, needed))) / span) : 100;
      tierProgress.upgrades = points >= needed;
    }
    return ok({ points, tierProgress });
  });

  route('wallet.loyalty.redeemOptions', ({ params }) => {
    const due = bookingDue(String(params.id));
    const status = loyalty();
    const perPoint = money(pointValue, due.currency);
    // points the amount still to pay can absorb, capped by the balance, in whole steps
    const byDue = isZero(perPoint) ? status.points : Number(toMinor(due) / toMinor(perPoint));
    const most = Math.max(0, Math.min(status.points, byDue));
    const maxPoints = most - (most % redeemStep);
    return ok({
      maxPoints,
      value: least(multiply(perPoint, maxPoints), due),
      step: redeemStep,
    });
  });

  // ── coupons ──

  if (
    o.sharedRoutes === true ||
    !sameRoute('wallet.coupons.eligible', 'itinerary.eligiblePromos')
  ) {
    route(
      'wallet.coupons.eligible',
      ({ request, params }) => {
        const total = itineraryTotal(String(params.id));
        // the coupons of an account are offered to its owner only
        const signedIn = Boolean(request.headers.get('authorization'));
        return ok(
          liveCoupons()
            .filter((c) => c.mine !== true || signedIn)
            .map((c) => couponOf(c, total))
        );
      },
      true
    );
  }

  route('wallet.coupons.validate', async ({ request }) => {
    const body = await objectBody(request);
    if (!str(body.code)) throw invalid([fieldError('/code', 'required', 'code is required')]);
    if (body.itineraryId !== undefined && body.itineraryId !== null && !str(body.itineraryId)) {
      throw invalid([fieldError('/itineraryId', 'type', 'itineraryId must be a string')]);
    }
    seed();
    const record = bag('coupons').get(codeKey(body.code));
    if (!record) {
      throw new Reply(422, 'PROMO_INVALID', 'This promo code is not valid', {
        promoCode: codeKey(body.code),
      });
    }
    if (isPast(record.validUntil)) {
      throw new Reply(422, 'PROMO_EXPIRED', 'This promo code has expired', {
        promoCode: record.code,
        validUntil: record.validUntil,
      });
    }
    const total = str(body.itineraryId) ? itineraryTotal(String(body.itineraryId)) : undefined;
    return ok(couponOf(record, total));
  });

  route(
    'wallet.coupons.mine',
    () =>
      ok(
        liveCoupons()
          .filter((c) => c.mine === true)
          .map((c) => couponOf(c))
      ),
    true
  );

  // ── gift cards ──

  route('wallet.giftCards.check', async ({ request }) => {
    const card = giftCardOf(await objectBody(request));
    return ok({
      balance: toMoney(card.balance),
      expiresAt: str(card.expiresAt) || null,
    });
  });

  route(
    'wallet.giftCards.mine',
    () => {
      seed();
      return ok(
        [...bag('giftCards').values()].filter((card) => card.mine === true).map(giftCardView)
      );
    },
    true
  );

  route('wallet.giftCards.redeemToWallet', async ({ request }) => {
    const key = request.headers.get('idempotency-key');
    const replay = key ? bag('idempotency').get(`redeem|${key}`) : undefined;
    // the same request again: what it did, with the balance as it is now
    if (replay) return ok({ ...copy(replay), balance: copy(wallet()) }, 200, undefined, REPLAYED);
    const card = giftCardOf(await objectBody(request));
    const value = toMoney(card.balance);
    const cash = wallet().cash;
    if (!value || value.currency !== cash.currency) {
      throw new Reply(
        422,
        'GIFT_CARD_INVALID',
        `This gift card cannot be added to a ${cash.currency} wallet`,
        { reason: 'currency' }
      );
    }
    if (isZero(value)) {
      throw new Reply(409, 'CONFLICT', 'This gift card has no value left', {
        reason: 'redeemed',
      });
    }
    const transaction = credit('cash', value, {
      description: `Gift card ${card.code} added to wallet`,
      source: 'gift_card',
    });
    card.balance = money('0', value.currency);
    card.mine = true;
    const done = { credited: value, transaction: copy(transaction) };
    if (key) bag('idempotency').set(`redeem|${key}`, copy(done));
    return ok({ balance: copy(wallet()), ...done });
  });

  // ── vouchers ──

  route(
    'wallet.vouchers.list',
    () => {
      seed();
      return ok(copy([...bag('vouchers').values()]));
    },
    true
  );

  route(
    'wallet.vouchers.applicable',
    ({ params }) => {
      const total = itineraryTotal(String(params.id));
      seed();
      return ok(
        copy(
          [...bag('vouchers').values()].filter((v) => {
            const remaining = toMoney(v.remaining);
            return (
              remaining !== undefined &&
              remaining.currency === total.currency &&
              !isZero(remaining) &&
              !isPast(v.expiresAt)
            );
          })
        )
      );
    },
    true
  );

  // ── referrals ──

  route('wallet.referrals.code', () => {
    const programme = referrals();
    return ok({ code: programme.code, url: programme.url, reward: copy(programme.reward) });
  });

  route('wallet.referrals.stats', () => {
    const programme = referrals();
    return ok({
      invited: programme.invited,
      joined: programme.joined,
      earned: copy(programme.earned),
    });
  });

  route('wallet.referrals.apply', async ({ request }) => {
    const key = request.headers.get('idempotency-key');
    if (key && bag('idempotency').has(`referral|${key}`)) return noContent(REPLAYED);
    const body = await objectBody(request);
    if (!str(body.code)) throw invalid([fieldError('/code', 'required', 'code is required')]);
    const programme = referrals();
    const code = codeKey(body.code);
    if (programme.applied) {
      throw new Reply(409, 'CONFLICT', 'A referral code was already applied to this account', {
        reason: 'already_applied',
      });
    }
    if (code === codeKey(programme.code)) {
      throw new Reply(422, 'REFERRAL_INVALID', 'You cannot use your own referral code', {
        reason: 'own_code',
        errors: [fieldError('/code', 'own_code', 'You cannot use your own referral code')],
      });
    }
    const accepted = (Array.isArray(programme.acceptedCodes) ? programme.acceptedCodes : []).map(
      codeKey
    );
    if (!accepted.includes(code)) {
      throw new Reply(422, 'REFERRAL_INVALID', 'This referral code is not valid', {
        reason: 'unknown',
        errors: [fieldError('/code', 'unknown', 'This referral code is not valid')],
      });
    }
    programme.applied = code;
    const welcome = toMoney(programme.refereeReward);
    if (welcome && welcome.currency === wallet().cash.currency && !isZero(welcome)) {
      credit('promo', welcome, {
        description: 'Referral welcome credit',
        source: 'referral',
        expiresAt: iso(now() + REFERRAL_CREDIT_TTL_MS),
      });
    }
    if (key) bag('idempotency').set(`referral|${key}`, true);
    return noContent();
  });

  return routes;
}

/** Handlers of one default wallet backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
