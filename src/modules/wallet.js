/**
 * Wallet module of the Wayfarer SDK (docs/api/09-account.md §2, docs/BACKEND-MAPPING.md §2.10; every
 * route is backend‑defined, none is Amadeus‑shaped): the stored value of the signed‑in customer —
 * the OTA wallet (`balance`, `transactions`), the loyalty programme (`loyalty.status`, `.history`,
 * the earn preview of a cart and the redeem options of a booking), coupons (`coupons.mine`, and the
 * guest‑ok `coupons.eligible` / `coupons.validate` of a cart), gift cards (the guest‑ok
 * `giftCards.check`, `.mine`, `.redeemToWallet`), vouchers issued on cancellations (`vouchers.list`,
 * `.applicable`) and referrals (`referrals.code`, `.stats`, `.apply`). It owns the `wallet` slice
 * `{ balance, loyalty, vouchers, coupons }` — never persisted, flagged `secret`, each member `null`
 * until it was fetched — answers `balance` / `loyalty.status` / `vouchers.list` from it for a few
 * minutes (`fresh` refetches) and drops it, aborting what is in flight, when the signed‑in user
 * changes. Answers reach the store in the order their requests were started (an older read never
 * replaces a newer one, nor what a redeemed gift card answered), and every request goes out with
 * `cache: false` and `dedupe: false`: the HTTP cache is backed by storage and, like the in‑flight
 * dedupe, keyed without the user. It must not: reach the network other than through `ctx.http` and
 * the `wallet.*` endpoint keys, import another domain module (the current itinerary / booking are
 * read lazily through `ctx.modules` or the store), do money arithmetic outside `utils/money.js`,
 * keep gift card codes, PINs or referral codes in the store, send a code (or a plain hash of one)
 * anywhere but in the request body, keep module‑level mutable state, start timers, log through
 * `console`, or throw anything but the classes of `errors/index.js`.
 */

import {
  AbortError,
  ApiError,
  AuthError,
  NotFoundError,
  RateLimitError,
  UnprocessableError,
  ValidationError,
} from '../errors/index.js';
import { uuid } from '../utils/id.js';
import { money } from '../utils/money.js';
import { clone, deepEqual, deepFreeze, hash, isPlainObject } from '../utils/object.js';
import { schemas, validate as runSchema } from '../utils/validation.js';

/** @typedef {import('../types.js').Coupon} Coupon */
/** @typedef {import('../types.js').DateTime} DateTime */
/** @typedef {import('../types.js').LoyaltyStatus} LoyaltyStatus */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').Voucher} Voucher */
/** @typedef {import('../types.js').WalletBalance} WalletBalance */

/**
 * One movement of the OTA wallet (`wallet.transactions`).
 * @typedef {Object} WalletTxn
 * @property {string} id             transaction id
 * @property {'credit'|'debit'|string} type  direction of the movement (open set)
 * @property {Money} amount          amount moved (never negative; `type` carries the direction)
 * @property {'cash'|'promo'|string} [bucket]  part of the balance it moved
 * @property {string} [description]  display text
 * @property {string} [source]       origin, e.g. `refund`, `gift_card`, `referral`, `booking`
 * @property {string} [bookingId]    booking the movement belongs to
 * @property {Money} [balanceAfter]  balance of the bucket after the movement
 * @property {DateTime} [createdAt]  when it happened
 * @property {DateTime} [expiresAt]  when a promotional credit lapses
 */

/**
 * One movement of loyalty points (`wallet.loyalty.history`).
 * @typedef {Object} LoyaltyTxn
 * @property {string} id             transaction id
 * @property {'earn'|'redeem'|'expire'|'adjust'|string} type  kind of movement (open set)
 * @property {number} points         points moved (never negative; `type` carries the direction)
 * @property {string} [description]  display text
 * @property {string} [bookingId]    booking the movement belongs to
 * @property {number} [balanceAfter] points balance after the movement
 * @property {DateTime} [createdAt]  when it happened
 * @property {DateTime} [expiresAt]  when earned points lapse
 */

/**
 * Where the customer stands in the tier ladder once the points of a cart are earned.
 * @typedef {Object} TierProgress
 * @property {string} [tier]              current tier
 * @property {string} [nextTier]          tier above it
 * @property {number} [pointsToNextTier]  points still missing after this booking
 * @property {number} [progressPct]       progress towards the next tier, 0‑100
 * @property {boolean} [upgrades]         this booking reaches the next tier
 */

/**
 * Answer of `wallet.loyalty.earnPreview`.
 * @typedef {Object} EarnPreview
 * @property {number} points                  points this booking earns
 * @property {TierProgress|null} tierProgress tier progress, `null` when the backend sends none
 */

/**
 * Answer of `wallet.loyalty.redeemOptions`.
 * @typedef {Object} RedeemOptions
 * @property {number} maxPoints  most points that can be redeemed on the booking
 * @property {Money} value       cash value of `maxPoints`
 * @property {number} step       points can be redeemed in multiples of this
 */

/**
 * Answer of `wallet.giftCards.check`.
 * @typedef {Object} GiftCardCheck
 * @property {Money} balance              value left on the card
 * @property {DateTime|null} expiresAt    expiry, `null` when the card has none
 */

/**
 * A gift card linked to the account (`wallet.giftCards.mine`).
 * @typedef {Object} GiftCard
 * @property {string} [id]            gift card id
 * @property {string} code            card code (possibly masked by the backend)
 * @property {Money} balance          value left on the card
 * @property {DateTime} [expiresAt]   expiry
 * @property {'active'|'redeemed'|'expired'|string} [status]  state of the card
 */

/**
 * Answer of `wallet.referrals.code`.
 * @typedef {Object} ReferralCode
 * @property {string} code     the customer's referral code
 * @property {string} [url]    share link
 * @property {Money|string|Record<string, unknown>} [reward]  what a successful referral earns
 */

/**
 * Answer of `wallet.referrals.stats`.
 * @typedef {Object} ReferralStats
 * @property {number} invited  people invited
 * @property {number} joined   invitations that became accounts
 * @property {Money} earned    total earned through referrals
 */

/**
 * Payload of `wallet:updated` as this module emits it, whenever a fetched balance differs from the
 * stored one (the payments package emits the same event with `{ bookingId, reserved, quote }` when
 * credits are reserved on a booking).
 * @typedef {Object} WalletUpdate
 * @property {'balance'|'gift_card'} reason  what fetched the balance
 * @property {WalletBalance} balance         the balance now
 * @property {WalletBalance|null} previous   the balance the store held before (`null`: none yet)
 * @property {Money} [credited]              amount a gift card added (`reason: 'gift_card'`)
 */

/**
 * State of the `wallet` slice (docs/README.md §5). Every member is `null` until it was fetched.
 * @typedef {Object} WalletState
 * @property {Readonly<WalletBalance>|null} balance          `wallet.balance` / `giftCards.redeemToWallet`
 * @property {Readonly<LoyaltyStatus>|null} loyalty          `wallet.loyalty.status`
 * @property {ReadonlyArray<Readonly<Voucher>>|null} vouchers `wallet.vouchers.list`
 * @property {ReadonlyArray<Readonly<Coupon>>|null} coupons   `wallet.coupons.mine`
 */

/**
 * Public API of the module (`client.wallet`).
 * @typedef {Object} WalletApi
 * @property {(options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<WalletBalance>} balance
 * @property {(options?: { cursor?: string, limit?: number, type?: string }, opts?: RequestOpts) => Promise<import('../types.js').Page<WalletTxn>>} transactions
 * @property {{
 *   status: (options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<LoyaltyStatus>,
 *   history: (options?: { cursor?: string, limit?: number }, opts?: RequestOpts) => Promise<import('../types.js').Page<LoyaltyTxn>>,
 *   earnPreview: (itineraryId?: string|RequestOpts, opts?: RequestOpts) => Promise<EarnPreview>,
 *   redeemOptions: (bookingId?: string|RequestOpts, opts?: RequestOpts) => Promise<RedeemOptions>,
 * }} loyalty
 * @property {{
 *   eligible: (itineraryId?: string|RequestOpts, opts?: RequestOpts) => Promise<Coupon[]>,
 *   validate: (code: string, itineraryId?: string|RequestOpts, opts?: RequestOpts) => Promise<Coupon>,
 *   mine: (opts?: RequestOpts) => Promise<Coupon[]>,
 * }} coupons
 * @property {{
 *   check: (code: string, options?: { pin?: string }, opts?: RequestOpts) => Promise<GiftCardCheck>,
 *   mine: (opts?: RequestOpts) => Promise<GiftCard[]>,
 *   redeemToWallet: (code: string, opts?: RequestOpts) => Promise<WalletBalance>,
 * }} giftCards
 * @property {{
 *   list: (options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<Voucher[]>,
 *   applicable: (itineraryId?: string|RequestOpts, opts?: RequestOpts) => Promise<Voucher[]>,
 * }} vouchers
 * @property {{
 *   code: (opts?: RequestOpts) => Promise<ReferralCode>,
 *   stats: (opts?: RequestOpts) => Promise<ReferralStats>,
 *   apply: (code: string, opts?: RequestOpts) => Promise<void>,
 * }} referrals
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'wallet';
/** Tag of the requests bound to the signed‑in customer: aborted when that customer changes. */
const TAG = 'wallet';
/** Tag of the guest‑ok lookups (cart coupons, gift card check): only `destroy()` aborts them. */
const LOOKUP_TAG = 'wallet.lookup';
/** How long `balance` / `loyalty.status` / `vouchers.list` are answered from the store. */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** The members of the slice that are answered from the store while fresh. */
const CACHED = Object.freeze(/** @type {const} */ (['balance', 'loyalty', 'vouchers']));
const MAX_PAGE_SIZE = 100;

/** A transaction type filter: a short lower‑case word (`credit`, `debit`, `refund`, …). */
const TXN_TYPE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
/** A gift card code once its whitespace is removed: letters, digits, `_` and `-`. */
const GIFT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;
const GIFT_PIN_RE = /^[A-Za-z0-9]{3,16}$/;
const REFERRAL_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/;

/**
 * Events after which the stored value may have moved on the backend (credits spent on a payment,
 * a refund to the wallet, a voucher issued on a cancellation): the cached answers go stale.
 */
const STALE_EVENTS = Object.freeze(['payment:succeeded', 'trip:cancelled', 'trip:refundUpdated']);

/** @type {Readonly<WalletState>} */
const INITIAL = Object.freeze({ balance: null, loyalty: null, vouchers: null, coupons: null });

// ── small helpers (pure) ─────────────────────────────────────────────────────────────────────────

/** @param {object} o @param {string} key @returns {boolean} */
function hasOwn(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {unknown} v @returns {string|undefined} the trimmed string, `undefined` when blank */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {string|undefined} an id: a non‑blank string or a finite number */
function idOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return str(v);
}

/** @param {unknown} v @returns {number|undefined} a whole number of zero or more */
function count(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

/** Swallows the outcome of a promise nobody waits for. */
function noop() {}

/**
 * One issue; like `utils/validation.js`, the message is the i18n key `validation.<code>`.
 * @param {string} path @param {string} code @param {object} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, params) {
  /** @type {ValidationIssue} */
  const out = { path, code, message: `validation.${code}` };
  if (params !== undefined) out.params = params;
  return out;
}

/** @param {string} message @param {ValidationIssue[]} issues @returns {ValidationError} */
function invalid(message, issues) {
  return new ValidationError(message, { issues });
}

/** The backend answered `2xx` with something that is not the documented shape. @param {string} what */
function malformed(what) {
  return new ApiError(`The wallet backend returned a malformed ${what}`, {
    code: 'INVALID_RESPONSE',
    status: 502,
    retryable: false,
  });
}

/**
 * An optional options object (`undefined` / `null` → `{}`).
 * @param {unknown} value @param {string} name
 * @returns {Record<string, any>}
 * @throws {ValidationError}
 */
function optionalObject(value, name) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw invalid(`${name} must be an object`, [issue(name, 'type', { expected: 'object' })]);
  }
  return value;
}

/**
 * The `{ fresh? }` options of the cached reads.
 * @param {unknown} options
 * @returns {boolean} whether a refetch was asked for
 * @throws {ValidationError}
 */
function wantsFresh(options) {
  const o = optionalObject(options, 'options');
  if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
    throw invalid('fresh must be a boolean', [issue('fresh', 'type', { expected: 'boolean' })]);
  }
  return o.fresh === true;
}

/**
 * The paging options of `transactions` / `loyalty.history` as query parameters.
 * @param {unknown} options
 * @param {boolean} withType  whether a `type` filter is accepted
 * @returns {Record<string, unknown>}
 * @throws {ValidationError} for an option of the wrong kind
 */
function pageQuery(options, withType) {
  const o = optionalObject(options, 'options');
  /** @type {ValidationIssue[]} */
  const issues = [];
  /** @type {Record<string, unknown>} */
  const query = {};
  if (o.cursor !== undefined && o.cursor !== null) {
    const cursor = idOf(o.cursor);
    if (cursor) query.cursor = cursor;
    else issues.push(issue('cursor', 'type', { expected: 'string' }));
  }
  if (o.limit !== undefined && o.limit !== null) {
    if (Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= MAX_PAGE_SIZE) {
      query.limit = o.limit;
    } else {
      issues.push(issue('limit', 'range', { min: 1, max: MAX_PAGE_SIZE }));
    }
  }
  if (withType && o.type !== undefined && o.type !== null) {
    const type = str(o.type);
    if (type && TXN_TYPE_RE.test(type)) query.type = type;
    else issues.push(issue('type', typeof o.type === 'string' ? 'format' : 'type'));
  }
  if (issues.length > 0) throw invalid('The paging options are invalid', issues);
  return query;
}

/**
 * `fn(id?, opts?)` also accepts `fn(opts)`: an id is a string, `RequestOpts` an object. An object
 * that carries an `id` is no `RequestOpts` (somebody passed the cart or the booking itself): it
 * stays the first argument, where it is refused as an id, instead of silently standing for "the
 * current one".
 * @param {unknown} first @param {unknown} second
 * @returns {[unknown, RequestOpts|undefined]}
 */
function idArgs(first, second) {
  if (second === undefined && isPlainObject(first) && !hasOwn(first, 'id')) {
    return [undefined, /** @type {RequestOpts} */ (first)];
  }
  return [first, /** @type {RequestOpts|undefined} */ (second)];
}

/**
 * Whether a request that moves value was turned down before it could move any: refused for its
 * content, its target or its caller, or not let in at all. Anything else (a conflict, a server
 * failure, a lost connection, an abort) may be the echo of a request that did go through.
 * @param {unknown} e
 * @returns {boolean}
 */
function movedNothing(e) {
  return (
    e instanceof ValidationError ||
    e instanceof UnprocessableError ||
    e instanceof NotFoundError ||
    e instanceof AuthError ||
    e instanceof RateLimitError
  );
}

/**
 * An id given by the caller (`undefined` when none was given).
 * @param {unknown} value @param {string} name
 * @returns {string|undefined}
 * @throws {ValidationError} when something that is not an id was given
 */
function givenId(value, name) {
  if (value === undefined || value === null) return undefined;
  const id = idOf(value);
  if (!id) {
    throw invalid(`${name} must be a non-empty string`, [
      issue(name, 'type', { expected: 'string' }),
    ]);
  }
  return id;
}

/**
 * A coupon code, checked with the promo schema of `utils/validation.js` (2‑32 letters, digits,
 * `_`, `-`) and trimmed.
 * @param {unknown} code
 * @returns {string}
 * @throws {ValidationError}
 */
function couponCode(code) {
  const check = runSchema(schemas.promo(), code, { path: 'code' });
  if (!check.valid) throw invalid('The coupon code is not valid', check.issues);
  return String(code).trim();
}

/**
 * A code of the given format, without whitespace (codes are often printed in groups).
 * @param {unknown} code @param {RegExp} format @param {string} what
 * @returns {string}
 * @throws {ValidationError}
 */
function plainCode(code, format, what) {
  if (code === undefined || code === null || code === '') {
    throw invalid(`The ${what} code is required`, [issue('code', 'required')]);
  }
  if (typeof code !== 'string') {
    throw invalid(`The ${what} code must be a string`, [
      issue('code', 'type', { expected: 'string' }),
    ]);
  }
  const compact = code.replace(/\s+/g, '');
  if (compact === '') throw invalid(`The ${what} code is required`, [issue('code', 'required')]);
  if (!format.test(compact)) {
    throw invalid(`The ${what} code is not valid`, [issue('code', 'format')]);
  }
  return compact;
}

// ── response shaping (pure) ──────────────────────────────────────────────────────────────────────

/**
 * A `Money` out of a payload value, normalised by `utils/money.js` (`"100"` → `"100.00"`);
 * `undefined` when it is none.
 * @param {unknown} v
 * @returns {Money|undefined}
 */
function toMoney(v) {
  if (!isPlainObject(v) || typeof v.currency !== 'string') return undefined;
  if (typeof v.amount !== 'string' && typeof v.amount !== 'number') return undefined;
  try {
    return money(v.amount, v.currency);
  } catch {
    return undefined;
  }
}

/** @param {unknown} data @returns {unknown[]|null} the rows of a list payload (`data` or `data.items`) */
function rowsOf(data) {
  if (Array.isArray(data)) return data;
  return isPlainObject(data) && Array.isArray(data.items) ? data.items : null;
}

/**
 * Frozen records out of a list payload: rows `shape` refuses are skipped, a row whose key was seen
 * already is dropped.
 * @template T
 * @param {unknown} data @param {string} what
 * @param {(row: unknown) => T|null} shape
 * @param {(record: T) => string} keyOf
 * @returns {Readonly<T>[]}
 * @throws {ApiError} when `data` is no list
 */
function asList(data, what, shape, keyOf) {
  const rows = rowsOf(data);
  if (!rows) throw malformed(`${what} list`);
  /** @type {Readonly<T>[]} */
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const record = shape(row);
    if (!record) continue;
    const key = keyOf(record);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(/** @type {Readonly<T>} */ (deepFreeze(record)));
  }
  return out;
}

/**
 * One page out of a response: the rows are `data` (an array) or `data.items`; `cursor`, `hasMore`
 * and `total` come from the payload, else from the envelope `meta`.
 * @template T
 * @param {{ data?: unknown, meta?: unknown }} res @param {string} what
 * @param {(row: unknown) => T|null} shape
 * @param {(record: T) => string} keyOf
 * @returns {import('../types.js').Page<T>}
 * @throws {ApiError}
 */
function asPage(res, what, shape, keyOf) {
  const data = res.data;
  const items = asList(data, what, shape, keyOf);
  const meta = isPlainObject(res.meta) ? res.meta : {};
  const own = isPlainObject(data) ? data : {};
  const pick = (/** @type {string} */ key) => (own[key] !== undefined ? own[key] : meta[key]);
  const cursor = idOf(pick('cursor')) || idOf(pick('nextCursor'));
  const more = pick('hasMore');
  const total = count(pick('total'));
  /** @type {import('../types.js').Page<T>} */
  const page = {
    items: items.map((item) => /** @type {T} */ (clone(item))),
    hasMore: typeof more === 'boolean' ? more : cursor !== undefined,
  };
  if (cursor !== undefined) page.cursor = cursor;
  if (total !== undefined) page.total = total;
  return page;
}

/**
 * A `WalletBalance`: `cash` is required, `promo` defaults to zero in the same currency and
 * malformed `expiring` rows are dropped. Other members the backend sends are kept.
 * @param {unknown} data
 * @returns {Readonly<WalletBalance>|null}
 */
function toBalance(data) {
  if (!isPlainObject(data)) return null;
  const cash = toMoney(data.cash);
  if (!cash) return null;
  /** @type {WalletBalance['expiring']} */
  const expiring = [];
  for (const row of Array.isArray(data.expiring) ? data.expiring : []) {
    if (!isPlainObject(row)) continue;
    const amount = toMoney(row.amount);
    const at = str(row.at);
    if (amount && at) expiring.push({ amount, at });
  }
  /** @type {Record<string, any>} */
  const out = clone(data);
  out.cash = cash;
  out.promo = toMoney(data.promo) || money('0', cash.currency);
  out.expiring = expiring;
  return /** @type {Readonly<WalletBalance>} */ (deepFreeze(out));
}

/** @param {unknown} data @returns {Readonly<WalletBalance>} @throws {ApiError} */
function asBalance(data) {
  const balance = toBalance(data);
  if (!balance) throw malformed('wallet balance');
  return balance;
}

/**
 * A `LoyaltyStatus`: `tier`, `points` and `pointsValue` are required, `benefits` defaults to none
 * and a malformed `nextTier` is left out.
 * @param {unknown} data
 * @returns {Readonly<LoyaltyStatus>}
 * @throws {ApiError}
 */
function asLoyalty(data) {
  const src = isPlainObject(data) ? data : {};
  const tier = str(src.tier);
  const points = count(src.points);
  const pointsValue = toMoney(src.pointsValue);
  if (!tier || points === undefined || !pointsValue) throw malformed('loyalty status');
  /** @type {Record<string, any>} */
  const out = clone(src);
  out.tier = tier;
  out.points = points;
  out.pointsValue = pointsValue;
  out.benefits = (Array.isArray(src.benefits) ? src.benefits : [])
    .map((b) => str(b))
    .filter((b) => b !== undefined);
  delete out.nextTier;
  if (isPlainObject(src.nextTier)) {
    const name = str(src.nextTier.name);
    const pointsNeeded = count(src.nextTier.pointsNeeded);
    if (name && pointsNeeded !== undefined) out.nextTier = { name, pointsNeeded };
  }
  return /** @type {Readonly<LoyaltyStatus>} */ (deepFreeze(out));
}

/** @param {unknown} row @returns {Coupon|null} a coupon with a code (`label` defaults to it) */
function toCoupon(row) {
  if (!isPlainObject(row)) return null;
  const code = str(row.code);
  if (!code) return null;
  /** @type {Record<string, any>} */
  const out = clone(row);
  out.code = code;
  out.label = str(row.label) || code;
  out.discount = typeof row.discount === 'string' ? row.discount : '';
  for (const key of ['validUntil', 'conditions', 'reason']) {
    if (hasOwn(out, key) && typeof out[key] !== 'string') delete out[key];
  }
  if (hasOwn(out, 'applicable') && typeof out.applicable !== 'boolean') delete out.applicable;
  return /** @type {Coupon} */ (out);
}

/** @param {unknown} data @returns {Coupon} the coupon of a validation answer @throws {ApiError} */
function asCoupon(data) {
  const nested = isPlainObject(data) && !str(data.code) && isPlainObject(data.coupon);
  const coupon = toCoupon(nested ? /** @type {any} */ (data).coupon : data);
  if (!coupon) throw malformed('coupon');
  return coupon;
}

/** @param {unknown} row @returns {Voucher|null} a voucher with an id and a face value */
function toVoucher(row) {
  if (!isPlainObject(row)) return null;
  const id = idOf(row.id);
  const amount = toMoney(row.amount);
  if (!id || !amount) return null;
  /** @type {Record<string, any>} */
  const out = clone(row);
  out.id = id;
  out.code = str(row.code) || id;
  out.amount = amount;
  out.remaining = toMoney(row.remaining) || amount;
  return /** @type {Voucher} */ (out);
}

/** @param {unknown} row @returns {WalletTxn|null} a wallet movement with an id and an amount */
function toWalletTxn(row) {
  if (!isPlainObject(row)) return null;
  const id = idOf(row.id);
  const amount = toMoney(row.amount);
  if (!id || !amount) return null;
  /** @type {Record<string, any>} */
  const out = clone(row);
  out.id = id;
  out.amount = amount;
  // the direction of a movement is never guessed: a row without a type keeps none
  const type = str(row.type);
  if (type) out.type = type;
  else delete out.type;
  const after = toMoney(row.balanceAfter);
  if (after) out.balanceAfter = after;
  else delete out.balanceAfter;
  return /** @type {WalletTxn} */ (out);
}

/** @param {unknown} row @returns {LoyaltyTxn|null} a points movement with an id and a count */
function toLoyaltyTxn(row) {
  if (!isPlainObject(row)) return null;
  const id = idOf(row.id);
  if (!id || typeof row.points !== 'number' || !Number.isFinite(row.points)) return null;
  /** @type {Record<string, any>} */
  const out = clone(row);
  out.id = id;
  const type = str(row.type);
  if (type) out.type = type;
  else delete out.type;
  return /** @type {LoyaltyTxn} */ (out);
}

/** @param {unknown} row @returns {GiftCard|null} a gift card with a code and a balance */
function toGiftCard(row) {
  if (!isPlainObject(row)) return null;
  const code = str(row.code) || idOf(row.id);
  const balance = toMoney(row.balance);
  if (!code || !balance) return null;
  /** @type {Record<string, any>} */
  const out = clone(row);
  out.code = code;
  out.balance = balance;
  return /** @type {GiftCard} */ (out);
}

/** @param {unknown} data @returns {EarnPreview} @throws {ApiError} */
function asEarnPreview(data) {
  const points = isPlainObject(data) ? count(data.points) : undefined;
  if (points === undefined) throw malformed('loyalty earn preview');
  const src = /** @type {Record<string, any>} */ (data);
  /** @type {Record<string, any>} */
  const out = clone(src);
  out.points = points;
  out.tierProgress = isPlainObject(src.tierProgress) ? clone(src.tierProgress) : null;
  return /** @type {EarnPreview} */ (out);
}

/** @param {unknown} data @returns {RedeemOptions} @throws {ApiError} */
function asRedeemOptions(data) {
  const src = isPlainObject(data) ? data : {};
  const maxPoints = count(src.maxPoints);
  const value = toMoney(src.value);
  if (maxPoints === undefined || !value) throw malformed('loyalty redeem options');
  const step = count(src.step);
  /** @type {Record<string, any>} */
  const out = clone(src);
  out.maxPoints = maxPoints;
  out.value = value;
  out.step = step !== undefined && step >= 1 ? step : 1;
  return /** @type {RedeemOptions} */ (out);
}

/** @param {unknown} data @returns {GiftCardCheck} @throws {ApiError} */
function asGiftCardCheck(data) {
  const balance = isPlainObject(data) ? toMoney(data.balance) : undefined;
  if (!balance) throw malformed('gift card');
  const src = /** @type {Record<string, any>} */ (data);
  /** @type {Record<string, any>} */
  const out = clone(src);
  out.balance = balance;
  out.expiresAt = str(src.expiresAt) || null;
  return /** @type {GiftCardCheck} */ (out);
}

/** @param {unknown} data @returns {ReferralCode} @throws {ApiError} */
function asReferralCode(data) {
  const code = isPlainObject(data) ? str(data.code) : undefined;
  if (!code) throw malformed('referral code');
  const src = /** @type {Record<string, any>} */ (data);
  /** @type {Record<string, any>} */
  const out = clone(src);
  out.code = code;
  // a share link is a string or it is nothing a UI could link to
  if (hasOwn(out, 'url') && !str(out.url)) delete out.url;
  const reward = toMoney(src.reward);
  if (reward) out.reward = reward;
  return /** @type {ReferralCode} */ (out);
}

/** @param {unknown} data @returns {ReferralStats} @throws {ApiError} */
function asReferralStats(data) {
  const earned = isPlainObject(data) ? toMoney(data.earned) : undefined;
  if (!earned) throw malformed('referral statistics');
  const src = /** @type {Record<string, any>} */ (data);
  /** @type {Record<string, any>} */
  const out = clone(src);
  out.invited = count(src.invited) || 0;
  out.joined = count(src.joined) || 0;
  out.earned = earned;
  return /** @type {ReferralStats} */ (out);
}

// ── module factory ───────────────────────────────────────────────────────────────────────────────

/**
 * Create the `wallet` module (`client.wallet`). Registers the `wallet` slice (memory only, flagged
 * `secret` so balances and voucher codes stay out of `store.snapshot()` and devtools payloads),
 * empties it when an earlier module left something there (nothing says whose it was), and
 * listens to `auth:login|logout|expired` to drop the data of a previous user, and to
 * `payment:succeeded` / `trip:cancelled` / `trip:refundUpdated` and the `wallet:updated` of the
 * payments package (credits reserved on a booking) to stop trusting what it cached.
 * Every function is guarded under `wallet.<fn>` (`'auth'` by default) except `coupons.eligible`,
 * `coupons.validate` and `giftCards.check`, which are documented guest‑ok: they pass the guard
 * only when the access policy names them (or their group) explicitly.
 * Every request is sent with `cache: false` and `dedupe: false`, whatever the caller's
 * `RequestOpts` say; `opts.tag` replaces the module's tag, so a request tagged by the caller is
 * not aborted by a session change or `destroy()` — its answer is kept out of the store all the
 * same.
 * Effects: state `wallet` (initial) · listeners on `ctx.events` until `destroy()`.
 * @param {import('../core/context.js').ModuleContext} ctx
 * @returns {WalletApi}
 */
export function createWalletModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL, secret: true });

  let destroyed = false;
  /** Bumped when the signed‑in user changes: an answer of an older generation never reaches the store. */
  let generation = 0;
  /**
   * When each cached member was fetched (`ctx.now()`), `null` when it must be fetched again.
   * @type {{ balance: number|null, loyalty: number|null, vouchers: number|null }}
   */
  const loadedAt = { balance: null, loyalty: null, vouchers: null };
  /**
   * The order of the requests that write one member of the slice. `issued` is the ticket of the
   * request started last, `applied` the ticket up to which answers are settled (stored, or
   * overtaken by a request that moved value): an answer whose ticket is not above it is older than
   * what the store holds. Answers up to `stale` were asked for before the member went stale: they
   * are stored, not trusted as fresh.
   * @type {Record<'balance'|'loyalty'|'vouchers'|'coupons', { issued: number, applied: number, stale: number }>}
   */
  const order = {
    balance: { issued: 0, applied: 0, stale: 0 },
    loyalty: { issued: 0, applied: 0, stale: 0 },
    vouchers: { issued: 0, applied: 0, stale: 0 },
    coupons: { issued: 0, applied: 0, stale: 0 },
  };
  /**
   * Secret of this module instance the idempotency keys of the value‑moving requests are derived
   * with (set on first use, never sent, never stored).
   */
  let keySalt = '';

  // ── session ──

  /** @returns {boolean} */
  function isAuthenticated() {
    return Boolean(
      ctx.auth && typeof ctx.auth.isAuthenticated === 'function' && ctx.auth.isAuthenticated()
    );
  }

  /** The signed‑in user's id (`''` when unknown), `null` when nobody is signed in. */
  function sessionKey() {
    if (!isAuthenticated()) return null;
    const user = typeof ctx.auth.getUser === 'function' ? ctx.auth.getUser() : null;
    return (isPlainObject(user) && idOf(user.id)) || '';
  }

  // ── state ──

  /** @returns {WalletState} the slice, with every member of the expected kind */
  function slice() {
    const s = /** @type {any} */ (ctx.store.get(SLICE));
    if (!isPlainObject(s)) return INITIAL;
    return {
      balance: isPlainObject(s.balance) ? s.balance : null,
      loyalty: isPlainObject(s.loyalty) ? s.loyalty : null,
      vouchers: Array.isArray(s.vouchers) ? s.vouchers : null,
      coupons: Array.isArray(s.coupons) ? s.coupons : null,
    };
  }

  /**
   * @param {(s: WalletState) => WalletState} updater
   * @param {string} action
   */
  function commit(updater, action) {
    if (destroyed) return;
    ctx.store.set(
      SLICE,
      (prev) => {
        const s = slice();
        const next = updater(s);
        // An updater that changes nothing hands back what it got: keep the stored object as it is.
        return next === s ? prev : next;
      },
      { action }
    );
  }

  /**
   * Take the next ticket of a member for a request that starts now.
   * @param {keyof typeof order} key
   * @returns {{ gen: number, ticket: number }}
   */
  function begin(key) {
    order[key].issued += 1;
    return { gen: generation, ticket: order[key].issued };
  }

  /**
   * Whether the answer of a request may still be stored: the module lives, the same user is signed
   * in and nothing newer settled the member meanwhile.
   * @param {keyof typeof order} key @param {{ gen: number, ticket: number }} token
   * @returns {boolean}
   */
  function isCurrent(key, token) {
    return !destroyed && token.gen === generation && token.ticket > order[key].applied;
  }

  /**
   * Claim the member for the answer of a request: `true` when it is to be stored now. A cached
   * member is trusted from then on, unless it went stale after the request had started.
   * @param {keyof typeof order} key @param {{ gen: number, ticket: number }} token
   * @returns {boolean}
   */
  function settle(key, token) {
    if (!isCurrent(key, token)) return false;
    order[key].applied = token.ticket;
    if (key !== 'coupons') loadedAt[key] = token.ticket > order[key].stale ? ctx.now() : null;
    return true;
  }

  /** @param {'balance'|'loyalty'|'vouchers'} key @returns {boolean} whether the cached member can be served */
  function isFresh(key) {
    const at = loadedAt[key];
    if (at === null) return false;
    const age = ctx.now() - at;
    return age >= 0 && age < CACHE_TTL_MS;
  }

  /**
   * The stored value may have moved on the backend: the next cached read fetches again, and an
   * answer still in flight (asked for before this moment) is not trusted as fresh either.
   * @param {ReadonlyArray<'balance'|'loyalty'|'vouchers'>} [keys]
   */
  function markStale(keys = CACHED) {
    for (const key of keys) {
      loadedAt[key] = null;
      order[key].stale = order[key].issued;
    }
  }

  /**
   * A request of this module moved value: whatever read of the member is in flight was asked
   * before that and may predate it, so its answer is not stored any more.
   * @param {'balance'|'loyalty'|'vouchers'} key
   */
  function overtake(key) {
    order[key].applied = order[key].issued;
    markStale([key]);
  }

  /** Another user (or nobody) is signed in now: forget what belonged to the previous one. */
  function onSessionChange() {
    const next = sessionKey();
    if (next === owner) return;
    owner = next;
    generation += 1;
    markStale();
    try {
      ctx.http.abort(TAG, 'session_changed');
    } catch {
      // nothing in flight to abort
    }
    commit((s) => (deepEqual(s, INITIAL) ? s : INITIAL), 'wallet/session');
  }

  let owner = sessionKey();
  // The store may outlive a module, and nothing says whose data an earlier one left in the slice.
  commit((s) => (deepEqual(s, INITIAL) ? s : INITIAL), 'wallet/init');
  const offSession = ctx.events.on(['auth:login', 'auth:logout', 'auth:expired'], onSessionChange);
  const offStale = ctx.events.on([...STALE_EVENTS], () => markStale());
  // The payments package announces credits reserved on a booking under the event name this module
  // uses for a new balance; only its payload carries `reserved`.
  const offReserved = ctx.events.on('wallet:updated', (payload) => {
    if (isPlainObject(payload) && hasOwn(payload, 'reserved')) markStale();
  });

  // ── plumbing ──

  /** @returns {AbortError} what a call is rejected with once the module is destroyed */
  function destroyedError() {
    return new AbortError('The wallet module was destroyed', { reason: 'destroyed' });
  }

  /** @throws {AbortError} once the module is destroyed */
  function alive() {
    if (destroyed) throw destroyedError();
  }

  /**
   * Options of one request: the module tag, then the caller's `RequestOpts`, then what the call
   * fixes. Never cached and never answered by an identical request in flight, whatever the caller
   * asks: the HTTP cache is backed by storage and, like the in‑flight dedupe, keyed without the
   * user — the stored value of one customer must neither be persisted nor be answered to the next
   * one, and a `fresh` read must not be handed the answer of an older request.
   * @param {RequestOpts|undefined} opts @param {Record<string, unknown>} [extra]
   * @returns {Record<string, unknown>}
   */
  function requestOpts(opts, extra) {
    const given = isPlainObject(opts) ? opts : {};
    return { tag: TAG, ...given, ...(extra || {}), cache: false, dedupe: false };
  }

  /**
   * Options of a guest‑ok lookup: its own tag, so a change of user does not abort it. Credentials
   * are attached when there are some (a cart belongs to the guest or user session). Like every
   * request of the module it is neither cached (the gift card check carries a code and a PIN, the
   * cart coupons of a signed‑in customer include their own) nor deduped.
   * @param {RequestOpts|undefined} opts
   * @returns {Record<string, unknown>}
   */
  function lookupOpts(opts) {
    const given = isPlainObject(opts) ? opts : {};
    return { tag: LOOKUP_TAG, ...given, cache: false, dedupe: false };
  }

  /**
   * The idempotency key of a request that moves value for the code `value`: the same for the same
   * code entered again by the same customer on this client (a repeat after a lost answer is
   * recognised by the backend instead of being applied twice), different for another customer
   * or another client. It is derived with a secret of this module instance — `idempotencyKey:
   * true` would send a plain hash of the body in a header, which proxies and servers log and
   * against which candidate gift card codes could be tested, and would give every customer who
   * enters the same referral code the same key.
   * @param {string} scope @param {string} value
   * @returns {string}
   */
  function sealedKey(scope, value) {
    if (!keySalt) keySalt = uuid();
    const who = owner || `#${generation}`;
    return `${scope}-${hash(`${keySalt}|${who}|${value}`)}`;
  }

  /**
   * Options of a request that moves value: sent with an idempotency key (the caller's when it
   * brings one, else `key`), so the retry policy of `http` may repeat it after a network failure
   * and a repeat after a lost answer cannot credit twice.
   * @param {RequestOpts|undefined} opts @param {string} key
   * @returns {Record<string, unknown>}
   */
  function mutationOpts(opts, key) {
    const given = isPlainObject(opts) ? opts : {};
    const own = str(given.idempotencyKey);
    return requestOpts(given, { idempotencyKey: own || key });
  }

  /**
   * The caller's query parameters with the ones of the call on top.
   * @param {RequestOpts|undefined} opts @param {Record<string, unknown>} query
   * @returns {Record<string, unknown>}
   */
  function mergedQuery(opts, query) {
    const given = isPlainObject(opts) && isPlainObject(opts.query) ? opts.query : {};
    return { ...given, ...query };
  }

  /** @param {string} path @returns {unknown} a value of another slice, `undefined` when absent */
  function peek(path) {
    try {
      const name = path.split('.')[0];
      if (typeof ctx.store.hasSlice === 'function' && !ctx.store.hasSlice(name)) return undefined;
      return ctx.store.get(path);
    } catch {
      return undefined;
    }
  }

  /**
   * Whether calling a sibling's getter is free of side effects right now: a getter the access
   * policy gates would start a guest login (`'guest'`) or reject and emit `auth:required`
   * (`'auth'`) for a caller without the session it asks for.
   * @param {string} key
   * @returns {boolean}
   */
  function callsThrough(key) {
    try {
      const level = ctx.access.levelOf(key);
      if (level === 'open' || isAuthenticated()) return true;
      return level === 'guest' && ctx.auth.isGuest() === true;
    } catch {
      return false;
    }
  }

  /**
   * The id of the current itinerary / booking, read synchronously: the sibling's `current()` when
   * calling it has no side effect and it answers at once, else `<name>.current` of the store —
   * which is what that getter reads.
   * @param {'itinerary'|'booking'} name
   * @returns {string|undefined}
   */
  function currentId(name) {
    try {
      const sibling = ctx.modules[name];
      if (sibling && typeof sibling.current === 'function' && callsThrough(`${name}.current`)) {
        const value = sibling.current();
        if (isPlainObject(value)) {
          const id = idOf(value.id);
          if (id) return id;
        } else if (value && typeof value.then === 'function') {
          // a promise is not an answer; make sure it never becomes an unhandled rejection
          value.then(noop, noop);
        }
      }
    } catch {
      // fall through to the store
    }
    const stored = peek(`${name}.current`);
    return isPlainObject(stored) ? idOf(stored.id) : undefined;
  }

  /**
   * The id a call works on: the given one, else the current itinerary / booking.
   * @param {unknown} given @param {'itinerary'|'booking'} name
   * @returns {string}
   * @throws {ValidationError} for something that is no id, or when there is no current one
   */
  function targetId(given, name) {
    const param = `${name}Id`;
    const id = givenId(given, param) || currentId(name);
    if (!id) {
      throw invalid(`${param} is required (there is no current ${name})`, [
        issue(param, 'required'),
      ]);
    }
    return id;
  }

  /**
   * Keep a balance that came from the network: stored and announced when it differs from the one
   * the store holds (so a listener that answers `wallet:updated` with a fresh read settles after
   * one round). A late answer — for a previous user, or older than what the store holds — is
   * neither stored nor announced.
   * @param {Readonly<WalletBalance>} next @param {{ gen: number, ticket: number }} token
   * @param {WalletUpdate['reason']} reason @param {Money} [credited]
   */
  function storeBalance(next, token, reason, credited) {
    if (!settle('balance', token)) return;
    const previous = slice().balance;
    if (deepEqual(previous, next)) return;
    commit((s) => ({ ...s, balance: next }), `wallet/${reason}`);
    /** @type {WalletUpdate} */
    const payload = { reason, balance: clone(next), previous: previous ? clone(previous) : null };
    if (credited) payload.credited = credited;
    ctx.events.emit('wallet:updated', payload);
  }

  // ── wallet ──

  /**
   * The wallet balance of the signed‑in customer, from the store while it is fresh (`fresh`
   * refetches). Effects: net `GET /v1/me/wallet` (first call, stale or `fresh`) · state
   * `wallet.balance` · emit `wallet:updated` (when the balance differs from the stored one).
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<WalletBalance>}
   * @throws {ValidationError} for options of the wrong kind
   */
  async function balance(options = {}, opts = {}) {
    alive();
    const fresh = wantsFresh(options);
    const known = slice().balance;
    if (known && !fresh && isFresh('balance')) return clone(known);
    const token = begin('balance');
    const res = await ctx.http.get(ctx.endpoints.get('wallet.balance'), requestOpts(opts));
    const next = asBalance(res.data);
    storeBalance(next, token, 'balance');
    return clone(next);
  }

  /**
   * One page of wallet movements, newest first. Effects: net `GET /v1/me/wallet/transactions`.
   * @param {{ cursor?: string, limit?: number, type?: string }} [options]  `type` filters by
   *   movement type (`credit`, `debit`, …)
   * @param {RequestOpts} [opts]
   * @returns {Promise<import('../types.js').Page<WalletTxn>>}
   * @throws {ValidationError} for an option of the wrong kind
   */
  async function transactions(options = {}, opts = {}) {
    alive();
    const query = mergedQuery(opts, pageQuery(options, true));
    const res = await ctx.http.get(
      ctx.endpoints.get('wallet.transactions'),
      requestOpts(opts, { query })
    );
    return asPage(res, 'wallet transaction', toWalletTxn, (t) => t.id);
  }

  // ── loyalty ──

  /**
   * Tier, points and their cash value, from the store while fresh (`fresh` refetches).
   * Effects: net `GET /v1/me/loyalty` (first call, stale or `fresh`) · state `wallet.loyalty`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<LoyaltyStatus>}
   * @throws {ValidationError} for options of the wrong kind
   */
  async function loyaltyStatus(options = {}, opts = {}) {
    alive();
    const fresh = wantsFresh(options);
    const known = slice().loyalty;
    if (known && !fresh && isFresh('loyalty')) return clone(known);
    const token = begin('loyalty');
    const res = await ctx.http.get(ctx.endpoints.get('wallet.loyalty.status'), requestOpts(opts));
    const status = asLoyalty(res.data);
    if (settle('loyalty', token)) {
      commit(
        (s) => (deepEqual(s.loyalty, status) ? s : { ...s, loyalty: status }),
        'wallet/loyalty'
      );
    }
    return clone(status);
  }

  /**
   * One page of points movements, newest first. Effects: net `GET /v1/me/loyalty/history`.
   * @param {{ cursor?: string, limit?: number }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<import('../types.js').Page<LoyaltyTxn>>}
   * @throws {ValidationError} for an option of the wrong kind
   */
  async function loyaltyHistory(options = {}, opts = {}) {
    alive();
    const query = mergedQuery(opts, pageQuery(options, false));
    const res = await ctx.http.get(
      ctx.endpoints.get('wallet.loyalty.history'),
      requestOpts(opts, { query })
    );
    return asPage(res, 'loyalty transaction', toLoyaltyTxn, (t) => t.id);
  }

  /**
   * Points a cart earns once booked ("Earn 540 points on this booking"); the current itinerary
   * when no id is given. Effects: net `GET /v1/itineraries/{id}/loyalty-preview`.
   * @param {string|RequestOpts} [itineraryId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<EarnPreview>}
   * @throws {ValidationError} when there is no itinerary to preview
   */
  async function earnPreview(itineraryId, opts) {
    alive();
    const [given, o] = idArgs(itineraryId, opts);
    const id = targetId(given, 'itinerary');
    const res = await ctx.http.get(
      ctx.endpoints.get('wallet.loyalty.earnPreview', { id }),
      requestOpts(o)
    );
    return asEarnPreview(res.data);
  }

  /**
   * How many points can pay for a booking, what they are worth and in which steps; the current
   * booking when no id is given. Effects: net `GET /v1/bookings/{id}/loyalty-redeem-options`.
   * @param {string|RequestOpts} [bookingId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<RedeemOptions>}
   * @throws {ValidationError} when there is no booking to ask for
   */
  async function redeemOptions(bookingId, opts) {
    alive();
    const [given, o] = idArgs(bookingId, opts);
    const id = targetId(given, 'booking');
    const res = await ctx.http.get(
      ctx.endpoints.get('wallet.loyalty.redeemOptions', { id }),
      requestOpts(o)
    );
    return asRedeemOptions(res.data);
  }

  // ── coupons ──

  /**
   * Coupons offered for a cart, each flagged `applicable` (with a `reason` when it is not); the
   * current itinerary when no id is given. Guest‑ok. Effects: net `GET /v1/itineraries/{id}/promos`.
   * @param {string|RequestOpts} [itineraryId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Coupon[]>}
   * @throws {ValidationError} when there is no itinerary to ask for
   */
  async function eligibleCoupons(itineraryId, opts) {
    alive();
    const [given, o] = idArgs(itineraryId, opts);
    const id = targetId(given, 'itinerary');
    const res = await ctx.http.get(
      ctx.endpoints.get('wallet.coupons.eligible', { id }),
      lookupOpts(o)
    );
    return asList(res.data, 'coupon', toCoupon, (c) => c.code).map((c) => clone(c));
  }

  /**
   * Check a coupon code, against a cart when there is one (the given itinerary, else the current
   * one). Nothing is applied: that is `itinerary.applyPromo`. Guest‑ok.
   * Effects: net `POST /v1/promos/validate`.
   * @param {string} code
   * @param {string|RequestOpts} [itineraryId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Coupon>}
   * @throws {ValidationError} for a malformed code
   * @throws {ApiError} `PROMO_INVALID` | `PROMO_EXPIRED` | `PROMO_NOT_ELIGIBLE` (`UnprocessableError`)
   */
  async function validateCoupon(code, itineraryId, opts) {
    alive();
    const [given, o] = idArgs(itineraryId, opts);
    const value = couponCode(code);
    const id = givenId(given, 'itineraryId') || currentId('itinerary');
    const res = await ctx.http.post(
      ctx.endpoints.get('wallet.coupons.validate'),
      id ? { code: value, itineraryId: id } : { code: value },
      lookupOpts(o)
    );
    return asCoupon(res.data);
  }

  /**
   * Coupons in the account of the signed‑in customer.
   * Effects: net `GET /v1/me/coupons` · state `wallet.coupons`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Coupon[]>}
   */
  async function myCoupons(opts = {}) {
    alive();
    const token = begin('coupons');
    const res = await ctx.http.get(ctx.endpoints.get('wallet.coupons.mine'), requestOpts(opts));
    const list = asList(res.data, 'coupon', toCoupon, (c) => c.code);
    if (settle('coupons', token)) {
      commit(
        (s) => (deepEqual(s.coupons, list) ? s : { ...s, coupons: Object.freeze(list.slice()) }),
        'wallet/coupons'
      );
    }
    return list.map((c) => clone(c));
  }

  // ── gift cards ──

  /**
   * Value left on a gift card. Guest‑ok. The code and PIN are sent, never stored.
   * Effects: net `POST /v1/gift-cards/check`.
   * @param {string} code
   * @param {{ pin?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<GiftCardCheck>}
   * @throws {ValidationError} for a malformed code or PIN
   * @throws {ApiError} `GIFT_CARD_INVALID` (`UnprocessableError`)
   */
  async function checkGiftCard(code, options = {}, opts = {}) {
    alive();
    const value = plainCode(code, GIFT_CODE_RE, 'gift card');
    const o = optionalObject(options, 'options');
    /** @type {{ code: string, pin?: string }} */
    const body = { code: value };
    if (o.pin !== undefined && o.pin !== null) {
      if (typeof o.pin !== 'string') {
        throw invalid('The PIN must be a string', [issue('pin', 'type', { expected: 'string' })]);
      }
      const pin = o.pin.trim();
      if (!GIFT_PIN_RE.test(pin)) throw invalid('The PIN is not valid', [issue('pin', 'format')]);
      body.pin = pin;
    }
    const res = await ctx.http.post(
      ctx.endpoints.get('wallet.giftCards.check'),
      body,
      lookupOpts(opts)
    );
    return asGiftCardCheck(res.data);
  }

  /**
   * Gift cards linked to the account. Effects: net `GET /v1/me/gift-cards`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<GiftCard[]>}
   */
  async function myGiftCards(opts = {}) {
    alive();
    const res = await ctx.http.get(ctx.endpoints.get('wallet.giftCards.mine'), requestOpts(opts));
    return asList(res.data, 'gift card', toGiftCard, (g) => g.code).map((g) => clone(g));
  }

  /**
   * Send a request that moves value into the wallet and keep the cached balance honest about it:
   * once it went through, a balance read still in flight is not stored any more (it may predate
   * the credit); when it failed in a way that may hide a success (a conflict, a server failure, a
   * lost connection, an abort), the stored balance is no longer trusted.
   * @param {string} key  endpoint key
   * @param {{ code: string }} body
   * @param {Record<string, unknown>} options  request options, with the idempotency key
   * @returns {Promise<{ data?: unknown }>}
   */
  async function moveValue(key, body, options) {
    const gen = generation;
    let res;
    try {
      res = await ctx.http.post(ctx.endpoints.get(key), body, options);
    } catch (e) {
      if (gen === generation && !movedNothing(e)) markStale(['balance']);
      throw e;
    }
    if (gen === generation) overtake('balance');
    return res;
  }

  /**
   * Move the value of a gift card into the wallet and resolve with the new balance (read back
   * when the backend does not send it — unless the module was destroyed or the signed‑in user
   * changed meanwhile: there is no balance to read for a customer who is gone). Sent with an
   * idempotency key that is the same when the same customer enters the same code again on this
   * client and says nothing about the code (`opts.idempotencyKey` replaces it).
   * Effects: net `POST /v1/me/gift-cards/redeem` (+ `GET /v1/me/wallet` when needed) · state
   * `wallet.balance` · emit `wallet:updated` (`reason: 'gift_card'`, with the amount `credited`).
   * @param {string} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<WalletBalance>}
   * @throws {ValidationError} for a malformed code
   * @throws {ApiError} `GIFT_CARD_INVALID` (`UnprocessableError`), `ConflictError` when already redeemed
   * @throws {AbortError} `destroyed` | `session_changed` when the balance could not be read back
   */
  async function redeemToWallet(code, opts = {}) {
    alive();
    const value = plainCode(code, GIFT_CODE_RE, 'gift card');
    const gen = generation;
    const res = await moveValue(
      'wallet.giftCards.redeemToWallet',
      { code: value },
      mutationOpts(opts, sealedKey('wallet-redeem', value))
    );
    const data = isPlainObject(res.data) ? res.data : {};
    const credited = toMoney(data.credited);
    // `{ balance: WalletBalance, credited }`, or the balance itself
    const sent = toBalance(isPlainObject(data.balance) ? data.balance : data);
    if (sent) {
      // the answer of a request that was started before the user changed is never stored
      storeBalance(sent, { ...begin('balance'), gen }, 'gift_card', credited);
      return clone(sent);
    }
    alive();
    if (gen !== generation) {
      throw new AbortError('The signed-in user changed before the balance was read back', {
        reason: 'session_changed',
      });
    }
    const token = begin('balance');
    const again = await ctx.http.get(
      ctx.endpoints.get('wallet.balance'),
      requestOpts(opts, { idempotencyKey: undefined })
    );
    const next = asBalance(again.data);
    storeBalance(next, token, 'gift_card', credited);
    return clone(next);
  }

  // ── vouchers ──

  /**
   * Airline / OTA credits of the signed‑in customer, from the store while fresh (`fresh`
   * refetches). Effects: net `GET /v1/me/vouchers` (first call, stale or `fresh`) · state
   * `wallet.vouchers`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Voucher[]>}
   * @throws {ValidationError} for options of the wrong kind
   */
  async function listVouchers(options = {}, opts = {}) {
    alive();
    const fresh = wantsFresh(options);
    const known = slice().vouchers;
    if (known && !fresh && isFresh('vouchers')) return known.map((v) => clone(v));
    const token = begin('vouchers');
    const res = await ctx.http.get(ctx.endpoints.get('wallet.vouchers.list'), requestOpts(opts));
    const list = asList(res.data, 'voucher', toVoucher, (v) => v.id);
    if (settle('vouchers', token)) {
      commit(
        (s) => (deepEqual(s.vouchers, list) ? s : { ...s, vouchers: Object.freeze(list.slice()) }),
        'wallet/vouchers'
      );
    }
    return list.map((v) => clone(v));
  }

  /**
   * Vouchers that can pay for a cart; the current itinerary when no id is given. Vouchers the
   * store already holds are refreshed with what comes back (their remaining value may have moved),
   * unless the stored list was fetched by a request started after this one.
   * Effects: net `GET /v1/itineraries/{id}/vouchers` · state `wallet.vouchers` (known ones only).
   * @param {string|RequestOpts} [itineraryId]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Voucher[]>}
   * @throws {ValidationError} when there is no itinerary to ask for
   */
  async function applicableVouchers(itineraryId, opts) {
    alive();
    const [given, o] = idArgs(itineraryId, opts);
    const id = targetId(given, 'itinerary');
    const token = begin('vouchers');
    const res = await ctx.http.get(
      ctx.endpoints.get('wallet.vouchers.applicable', { id }),
      requestOpts(o)
    );
    const list = asList(res.data, 'voucher', toVoucher, (v) => v.id);
    // a partial answer settles nothing: it only refreshes a list that is not newer than itself
    if (isCurrent('vouchers', token) && list.length > 0) {
      const byId = new Map(list.map((v) => [v.id, v]));
      commit((s) => {
        if (!s.vouchers) return s;
        let changed = false;
        const next = s.vouchers.map((v) => {
          const newer = byId.get(v.id);
          if (!newer || deepEqual(newer, v)) return v;
          changed = true;
          return newer;
        });
        return changed ? { ...s, vouchers: Object.freeze(next) } : s;
      }, 'wallet/vouchers/applicable');
    }
    return list.map((v) => clone(v));
  }

  // ── referrals ──

  /**
   * The customer's referral code, share link and reward. Effects: net `GET /v1/me/referrals`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<ReferralCode>}
   */
  async function referralCode(opts = {}) {
    alive();
    const res = await ctx.http.get(ctx.endpoints.get('wallet.referrals.code'), requestOpts(opts));
    return asReferralCode(res.data);
  }

  /**
   * Invitations sent, accounts they became and what they earned.
   * Effects: net `GET /v1/me/referrals/stats`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<ReferralStats>}
   */
  async function referralStats(opts = {}) {
    alive();
    const res = await ctx.http.get(ctx.endpoints.get('wallet.referrals.stats'), requestOpts(opts));
    return asReferralStats(res.data);
  }

  /**
   * Enter the referral code of the person who invited this customer. Sent with an idempotency key
   * of this customer on this client (never the bare hash of a code many customers enter;
   * `opts.idempotencyKey` replaces it); the cached balance is no longer trusted afterwards (a
   * welcome credit may have landed), nor is a balance read that was in flight meanwhile stored.
   * Effects: net `POST /v1/me/referrals/apply`.
   * @param {string} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} for a malformed code
   * @throws {ApiError} `UnprocessableError` for an unknown or own code, `ConflictError` when one was applied already
   */
  async function applyReferral(code, opts = {}) {
    alive();
    const value = plainCode(code, REFERRAL_CODE_RE, 'referral');
    await moveValue(
      'wallet.referrals.apply',
      { code: value },
      mutationOpts(opts, sealedKey('wallet-referral', value))
    );
  }

  // ── lifecycle ──

  /**
   * Stop the module: unsubscribe from the session, payment and trip events and abort its requests.
   * Later calls reject with `AbortError`; nothing is written any more.
   * Effects: http abort tags `wallet`, `wallet.lookup` · listeners removed.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const off of [offSession, offStale, offReserved]) {
      if (typeof off === 'function') off();
    }
    for (const tag of [TAG, LOOKUP_TAG]) {
      try {
        ctx.http.abort(tag, 'destroyed');
      } catch {
        // the client may be gone already
      }
    }
  }

  // ── access ──

  /**
   * Whether the access policy names `key` itself or its group (`wallet.coupons.*`); the module
   * wildcard `wallet.*` does not count.
   * @param {string} key
   * @returns {boolean}
   */
  function hasExplicitRule(key) {
    const policy = typeof ctx.access.policy === 'function' ? ctx.access.policy() : null;
    const rules = policy && isPlainObject(policy.rules) ? policy.rules : {};
    if (hasOwn(rules, key)) return true;
    const parts = key.split('.');
    for (let i = parts.length - 1; i >= 2; i--) {
      if (hasOwn(rules, `${parts.slice(0, i).join('.')}.*`)) return true;
    }
    return false;
  }

  /**
   * The cart coupons and the gift card check are documented guest‑ok (docs/api/09-account.md §2)
   * although the default policy gates `wallet.*` at `'auth'`: a guest checkout needs them. They go
   * through the guard only when the policy has a rule of their own.
   * @template {(...args: any[]) => any} F
   * @param {string} key
   * @param {F} fn
   * @returns {F}
   */
  function open(key, fn) {
    const guarded = ctx.access.guard(key, fn);
    /** @this {unknown} @param {...any} args */
    function opened(...args) {
      return hasExplicitRule(key) ? guarded.apply(this, args) : fn.apply(this, args);
    }
    return /** @type {F} */ (/** @type {unknown} */ (opened));
  }

  const gated = ctx.access.wrap(SLICE, {
    balance,
    transactions,
    loyalty: {
      status: loyaltyStatus,
      history: loyaltyHistory,
      earnPreview,
      redeemOptions,
    },
    coupons: { mine: myCoupons },
    giftCards: { mine: myGiftCards, redeemToWallet },
    vouchers: { list: listVouchers, applicable: applicableVouchers },
    referrals: { code: referralCode, stats: referralStats, apply: applyReferral },
    destroy,
  });

  return {
    ...gated,
    coupons: {
      eligible: open('wallet.coupons.eligible', eligibleCoupons),
      validate: open('wallet.coupons.validate', validateCoupon),
      mine: gated.coupons.mine,
    },
    giftCards: {
      check: open('wallet.giftCards.check', checkGiftCard),
      mine: gated.giftCards.mine,
      redeemToWallet: gated.giftCards.redeemToWallet,
    },
  };
}
