/**
 * Itinerary module (docs/api/06-itinerary.md §1, docs/BACKEND-MAPPING.md §2.4, C‑22 / C‑23): the
 * server‑side cart of one client — the chosen offer(s), the passenger slots, travelers and contact,
 * a promo, the selected ancillaries and an expiry — kept under `/v1/itineraries`. `create` prices the
 * chosen offers itself through `adapters/amadeus/pricing.js` (endpoint key `itinerary.price`), so
 * the cart always carries the priced raw `FlightOffer`s the order needs, then posts the cart; the id
 * is remembered in storage (`itinerary.id`) for `resume`; two timers announce `itinerary:expiring`
 * (120 s before the deadline) and `itinerary:expired`. `reprice` re‑validates the fare with the
 * selected ancillaries folded in and reports the cart total before and after; `requirements` merges
 * the backend rules with the `bookingRequirements` of the pricing answer (C‑23); `setTravelers`
 * validates locally (through `ctx.modules.travelers.validateAll` when that module is there, else
 * with the `utils/validation` schemas) before it persists. The `itinerary` slice mirrors the cart
 * (`current`) into the fields the UI watches; it is flagged `secret` (the cart carries traveler
 * documents and contact details, so it stays out of `store.snapshot()` and of devtools payloads),
 * and a sign‑out — or the arrival of another account — drops the cart from this client. Calls may
 * overlap: the latest `create` / `fromLock` / `clear` wins (an older one, and a `get` / `resume`
 * asked before it, is dropped when it answers), the answer of a change is stored — and its event
 * emitted — only while the cart it was made for is still the current one, and a fare change the
 * user has not accepted stays pending whatever the backend answers in between. It must not import
 * a sibling module (siblings are reached through `ctx.modules` at call time), keep module‑level
 * mutable state, touch the DOM, log through `console`, inspect raw status codes, mutate or keep a
 * reference to what it is given, persist traveler data, send the caller's idempotency key with any
 * request but the one that was asked for, or throw anything but the classes of
 * `src/errors/index.js`; every timer it arms and the one listener it holds are released by
 * `destroy()`.
 */

import {
  AbortError,
  ApiError,
  AuthError,
  ItineraryExpiredError,
  NotFoundError,
  OfferExpiredError,
  OfferUnavailableError,
  PriceChangedError,
  RateLimitError,
  ValidationError,
  isSdkError,
} from '../errors/index.js';
import { unscopeId } from '../adapters/amadeus/common.js';
import { fromFlightOffer } from '../adapters/amadeus/search.js';
import {
  fromBookingRequirements,
  fromPricingResponse,
  toAdditionalServices,
  toPricingRequest,
} from '../adapters/amadeus/pricing.js';
import { formatPaxSummary, formatRoute } from '../utils/format.js';
import { add, compare, isZero, money, negate, pricePerPax, subtract } from '../utils/money.js';
import { clone, isPlainObject } from '../utils/object.js';
import { paxCountsValid, schemas, validate as runSchema } from '../utils/validation.js';

/** @typedef {import('../core/context.js').ModuleContext} ModuleContext */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').DateTime} DateTime */
/** @typedef {import('../types.js').DateStr} DateStr */
/** @typedef {import('../types.js').PaxType} PaxType */
/** @typedef {import('../types.js').PaxCounts} PaxCounts */
/** @typedef {import('../types.js').Offer} Offer */
/** @typedef {import('../types.js').Itinerary} Itinerary */
/** @typedef {import('../types.js').PassengerSlot} PassengerSlot */
/** @typedef {import('../types.js').PriceBreakdown} PriceBreakdown */
/** @typedef {import('../types.js').Promo} Promo */
/** @typedef {import('../types.js').Coupon} Coupon */
/** @typedef {import('../types.js').Traveler} Traveler */
/** @typedef {import('../types.js').Contact} Contact */
/** @typedef {import('../types.js').TravelerRequirements} TravelerRequirements */
/** @typedef {import('../types.js').FieldRule} FieldRule */
/** @typedef {import('../types.js').DocumentRule} DocumentRule */
/** @typedef {import('../types.js').SelectedAncillary} SelectedAncillary */
/** @typedef {import('../types.js').Service} Service */
/** @typedef {import('../types.js').HoldPolicy} HoldPolicy */
/** @typedef {import('../types.js').HoldOption} HoldOption */
/** @typedef {import('../types.js').PriceLockOption} PriceLockOption */
/** @typedef {import('../types.js').Booking} Booking */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').ValidationResult} ValidationResult */
/** @typedef {import('../adapters/amadeus/pricing.js').PricingResult} PricingResult */
/** @typedef {import('../adapters/amadeus/pricing.js').PaymentInput} PaymentInput */
/** @typedef {import('../adapters/amadeus/pricing.js').CardFee} CardFee */
/** @typedef {import('../errors/index.js').SdkError} SdkError */

/**
 * A price change waiting for (or carrying) the user's consent.
 * @typedef {{ from: Money, to: Money, acceptedAt?: DateTime }} PriceChange
 */

/**
 * The `itinerary` store slice (docs/README.md §5, plus `lockId`). `current` is the cart; the other
 * fields mirror it so that UI code can watch one value (`s.itinerary.promo`). `status` is `'idle'`
 * while there is no cart and `'loading'` while the first one is being created.
 * @typedef {Object} ItineraryState
 * @property {Itinerary|null} current
 * @property {'idle'|'loading'|Itinerary['status']} status
 * @property {PriceChange|null} priceChange
 * @property {TravelerRequirements|null} requirements
 * @property {Traveler[]} travelers
 * @property {Contact|null} contact
 * @property {Promo|null} promo
 * @property {DateTime|null} expiresAt
 * @property {string|null} lockId
 * @property {SdkError|null} error
 */

/**
 * Parameters of `itinerary.create`.
 * @typedef {Object} ItineraryCreateParams
 * @property {string[]} offerIds  One offer (combined mode) or one per slice (split mode), at most six.
 * @property {PaxCounts} [passengers]  Must describe the party the offers were priced for.
 * @property {string} [searchSessionId]  Defaults to the current search session.
 * @property {string} [promoCode]
 * @property {Record<string, unknown>} [metadata]  Host data carried to the booking.
 */

/**
 * Outcome of `itinerary.reprice`: the cart, whether the fare moved and the cart total before /
 * after. `cardFees` is only present when `payments` were given.
 * @typedef {Object} ItineraryRepriceResult
 * @property {Itinerary} itinerary
 * @property {boolean} changed
 * @property {Money} [from]
 * @property {Money} [to]
 * @property {CardFee[]} [cardFees]
 */

/**
 * One leg of `ItinerarySummary.slices`.
 * @typedef {Object} ItinerarySummarySlice
 * @property {string} id
 * @property {string} origin  IATA code.
 * @property {string} destination  IATA code.
 * @property {DateTime} departureAt
 * @property {DateTime} arrivalAt
 * @property {number} stops
 * @property {number} durationMinutes
 * @property {string} [carrier]  Marketing carrier code of the first flight.
 */

/**
 * Compact view model of the cart for a summary panel (`itinerary.summary()`). Without a cart every
 * field is empty (`id: null`, `route: ''`, zero amounts, no items).
 * @typedef {Object} ItinerarySummary
 * @property {string|null} id
 * @property {ItineraryState['status']} status
 * @property {string} route  `DEL → BOM → DEL`.
 * @property {ItinerarySummarySlice[]} slices
 * @property {{ out: DateStr, back?: DateStr }|null} dates  Departure date of the first and last leg.
 * @property {{ counts: PaxCounts, total: number, text: string }} pax
 * @property {Money} perPax
 * @property {Money} total
 * @property {{ expiresAt: DateTime, remainingMs: number, expiring: boolean, expired: boolean }|null} countdown
 * @property {{ code: string, label: string, amount: Money }[]} items  The lines of `priceBreakdown()`.
 * @property {Promo|null} promo
 */

/**
 * Public API of the module (`client.itinerary`). Network functions take a trailing
 * `opts?: RequestOpts`; the getters are synchronous reads of the store.
 * @typedef {Object} ItineraryApi
 * @property {(params: ItineraryCreateParams, opts?: RequestOpts) => Promise<Itinerary>} create
 * @property {(id?: string, options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<Itinerary>} get
 * @property {() => Itinerary|null} current
 * @property {(opts?: RequestOpts) => Promise<Itinerary|null>} resume
 * @property {(offerId: string, options?: { sliceIndex?: number }, opts?: RequestOpts) => Promise<Itinerary>} replaceOffer
 * @property {(offerId: string, opts?: RequestOpts) => Promise<Itinerary>} addOffer
 * @property {(offerId: string, opts?: RequestOpts) => Promise<Itinerary>} removeOffer
 * @property {(passengers: PaxCounts, opts?: RequestOpts) => Promise<Itinerary>} setPassengers
 * @property {(options?: { force?: boolean, payments?: PaymentInput[] }, opts?: RequestOpts) => Promise<ItineraryRepriceResult>} reprice
 * @property {(opts?: RequestOpts) => Promise<Itinerary>} acceptPriceChange
 * @property {(code: string, opts?: RequestOpts) => Promise<Itinerary>} applyPromo
 * @property {(opts?: RequestOpts) => Promise<Itinerary>} removePromo
 * @property {(opts?: RequestOpts) => Promise<Coupon[]>} eligiblePromos
 * @property {(options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<TravelerRequirements>} requirements
 * @property {(travelers: Traveler[], contact: Contact, options?: { validateOnly?: boolean }, opts?: RequestOpts) => Promise<ValidationResult>} setTravelers
 * @property {(contact: Contact, opts?: RequestOpts) => Promise<Itinerary>} setContact
 * @property {() => Traveler[]} travelers
 * @property {() => Contact|null} contact
 * @property {() => PassengerSlot[]} slots
 * @property {(meta: Record<string, unknown>, opts?: RequestOpts) => Promise<Itinerary>} setMetadata
 * @property {(options?: { perPax?: boolean }) => PriceBreakdown} priceBreakdown
 * @property {(options?: { consents?: { terms?: string, fareRules?: boolean } }) => ValidationResult} validate
 * @property {() => { expiresAt: DateTime, remainingMs: number }|null} expiry
 * @property {(opts?: RequestOpts) => Promise<Itinerary>} extend
 * @property {(opts?: RequestOpts) => Promise<PriceLockOption[]>} lockOptions
 * @property {(optionId: string, opts?: RequestOpts) => Promise<Booking>} lock
 * @property {(lockId: string, opts?: RequestOpts) => Promise<Itinerary>} fromLock
 * @property {() => ItinerarySummary} summary
 * @property {() => HoldPolicy|null} holdPolicy
 * @property {(options?: { abandon?: boolean }, opts?: RequestOpts) => void} clear
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'itinerary';
/** Tag of every request of this module (`http.abort('itinerary')`). */
const TAG = 'itinerary';
/** Storage key of the cart id (`resume`). */
const STORAGE_KEY = 'itinerary.id';
/** `itinerary:expiring` fires this long before the deadline. */
const EXPIRING_LEAD_MS = 120000;
/** Longest delay a timer can hold (2^31 − 1 ms); longer waits are re‑armed. */
const MAX_TIMER_MS = 2147483647;
/** Amadeus prices (and the cart holds) at most six flight offers (BACKEND-MAPPING §2.4). */
const MAX_OFFERS = 6;
/** A pricing younger than this is reused by `reprice()` unless `force` is set. */
const REPRICE_FRESH_MS = 30000;
/** Sub‑resources asked of the pricing that builds the cart (BACKEND-MAPPING §2.4). */
const CART_INCLUDE = Object.freeze(['bags', 'other-services', 'detailed-fare-rules']);
/** Amadeus code for offers that cannot be priced together (C‑8). */
const NOT_COMBINABLE_CODE = 2668;
/** Amadeus sell failures → `OfferUnavailableError.reason` (C‑5). */
const UNAVAILABLE_REASONS = Object.freeze({ 34651: 'sold_out', 34107: 'withdrawn' });
/** What a pricing diff reports besides amounts: these always count as a change of the fare. */
const STRUCTURAL_REASONS = Object.freeze(['class', 'brandedFare', 'currency']);
const STATUSES = Object.freeze(['active', 'expired', 'booked', 'abandoned']);
/** Endpoint key of each change to the offers of the cart (one `PATCH` route). */
const OFFER_KEYS = Object.freeze({
  replace: 'itinerary.replaceOffer',
  add: 'itinerary.addOffer',
  remove: 'itinerary.removeOffer',
});
/** `PaxType` → the `PaxCounts` field it is counted under. */
const COUNT_FIELD = Object.freeze({
  ADT: 'adults',
  STU: 'adults',
  CHD: 'children',
  INF: 'infants',
  INS: 'infantsSeated',
  YTH: 'youth',
  SRC: 'seniors',
});
/** Currency of a zero amount while nothing says which one applies. */
const NO_CURRENCY = 'XXX';
const UNSAFE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

/**
 * Read‑only helpers. The default policy gates `itinerary.*` at `'guest'`, which would turn a
 * synchronous getter into a promise (and a guest login) for an anonymous caller, so these stay
 * `'open'` (docs/api/01-core.md §1.1) and go through the guard only when the policy has a rule of
 * their own. `clear` is among them: it answers `void` at once and its `DELETE` is best effort.
 */
const UNGUARDED = Object.freeze([
  'current',
  'travelers',
  'contact',
  'slots',
  'priceBreakdown',
  'validate',
  'expiry',
  'summary',
  'holdPolicy',
  'clear',
]);

/** @type {Readonly<ItineraryState>} */
const INITIAL = Object.freeze({
  current: null,
  status: 'idle',
  priceChange: null,
  requirements: null,
  travelers: Object.freeze([]),
  contact: null,
  promo: null,
  expiresAt: null,
  lockId: null,
  error: null,
});

// ── small helpers (pure) ─────────────────────────────────────────────────────────────────────────

function noop() {}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} a non‑blank string */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** @param {unknown} v @returns {number|undefined} */
function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** @param {unknown} v @returns {any[]} `v` when it is an array, else `[]` */
function list(v) {
  return Array.isArray(v) ? v : [];
}

/** Own‑property read (ids and types are backend‑issued: never hit the prototype). */
function own(table, key) {
  return isObject(table) && Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : undefined;
}

/** A copy of `o` without its `undefined` members. */
function defined(o) {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/**
 * @param {string} path @param {string} code @param {string} message
 * @param {Record<string, unknown>} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, message, params) {
  return params ? { path, code, message, params } : { path, code, message };
}

/**
 * @param {string} message
 * @param {ValidationIssue[]} issues
 * @param {Record<string, unknown>} [extra]
 * @returns {ValidationError}
 */
function invalid(message, issues, extra = {}) {
  return new ValidationError(message, { ...extra, issues });
}

/** Epoch ms of an ISO timestamp, `undefined` when it is absent or unreadable. */
function instantOf(value) {
  const text = str(value);
  if (text === undefined) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

/** @param {number} ms @returns {DateTime} ISO‑8601 with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** `YYYY-MM-DD` of a timestamp as written (airport‑local, never converted). */
function dateOf(value) {
  const text = str(value);
  return text && /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : undefined;
}

/** @param {unknown} v @returns {v is Money} */
function isMoney(v) {
  return (
    isObject(v) &&
    typeof v.currency === 'string' &&
    /^[A-Za-z]{3}$/.test(v.currency) &&
    num(v.amount) !== undefined
  );
}

/** `a + b`, `undefined` when either is missing or the currencies differ. */
function plus(a, b) {
  if (!isMoney(a) || !isMoney(b)) return undefined;
  try {
    return add(a, b);
  } catch {
    return undefined;
  }
}

/** `a − b`, `undefined` when either is missing or the currencies differ. */
function minus(a, b) {
  if (!isMoney(a) || !isMoney(b)) return undefined;
  try {
    return subtract(a, b);
  } catch {
    return undefined;
  }
}

/** Whether two amounts are the same value in the same currency. */
function sameMoney(a, b) {
  if (!isMoney(a) || !isMoney(b)) return false;
  try {
    return compare(a, b) === 0;
  } catch {
    return false;
  }
}

/** Sum of a list of amounts; `undefined` for an empty list, a gap or mixed currencies. */
function total(amounts) {
  if (amounts.length === 0) return undefined;
  /** @type {Money|undefined} */
  let acc;
  for (const amount of amounts) {
    acc = acc === undefined ? (isMoney(amount) ? amount : undefined) : plus(acc, amount);
    if (acc === undefined) return undefined;
  }
  return acc;
}

/** @param {unknown} v @returns {boolean} whether `v` is a non‑zero amount */
function nonZero(v) {
  if (!isMoney(v)) return false;
  try {
    return !isZero(v);
  } catch {
    return false;
  }
}

/** @param {string} currency @returns {Money} zero, in `XXX` when the code is unusable */
function zeroIn(currency) {
  try {
    return money('0', currency);
  } catch {
    return money('0', NO_CURRENCY);
  }
}

/** @param {unknown} v @returns {boolean} a wire `FlightOffer` */
function isWireOffer(v) {
  return isObject(v) && (Array.isArray(v.itineraries) || Array.isArray(v.travelerPricings));
}

/** @param {unknown} v @returns {v is Offer} a domain `Offer` */
function isSdkOffer(v) {
  return isObject(v) && str(v.id) !== undefined && Array.isArray(v.slices) && isObject(v.price);
}

/** Raw `FlightOffer`s an offer was built from: one, several (a combined offer) or none. */
function rawParts(offer) {
  if (Array.isArray(offer.raw)) return offer.raw.filter(isWireOffer);
  return isWireOffer(offer.raw) ? [offer.raw] : [];
}

/**
 * Ids of the offers behind an offer, read from its slice ids (`<offerId>:<sliceIndex>`): the offer
 * itself for a plain one, the per‑slice offers for a combined one; `[]` when the ids say nothing.
 * @param {Offer} offer
 * @returns {string[]}
 */
function partIdsOf(offer) {
  /** @type {string[]} */
  const ids = [];
  for (const slice of list(offer.slices)) {
    const id = isObject(slice) ? str(slice.id) : undefined;
    const at = id === undefined ? -1 : id.lastIndexOf(':');
    if (id === undefined || at <= 0) return [];
    const part = id.slice(0, at);
    if (!ids.includes(part)) ids.push(part);
  }
  return ids;
}

/** Scope an SDK id was built under, given the wire id it ends with (`s1:u2:3` / `3` → `s1:u2`). */
function scopeFor(sdkId, wireId) {
  const suffix = wireId === undefined || wireId === null ? '' : `:${wireId}`;
  return suffix !== '' && sdkId.endsWith(suffix) && sdkId.length > suffix.length
    ? sdkId.slice(0, -suffix.length)
    : undefined;
}

/**
 * One raw `FlightOffer` behind an `Offer` of the cart: the wire object, the `Offer` it belongs to,
 * the id scope it lives under and its own SDK id (`undefined` when the ids of a combined offer do
 * not tell).
 * @typedef {{ raw: Record<string, any>, offer: Offer, scope: string|undefined, id: string|undefined }} OfferPart
 */

/**
 * The flight offers behind a list of `Offer`s, one entry per raw `FlightOffer`, with the id scope
 * each one lives under (a combined offer contributes its per‑slice offers, C‑8).
 * @param {Offer[]} offers
 * @returns {OfferPart[]}
 */
function partsOf(offers) {
  /** @type {OfferPart[]} */
  const parts = [];
  for (const offer of offers) {
    const raws = rawParts(offer);
    const ids = raws.length > 1 ? partIdsOf(offer) : [offer.id];
    const fallback = unscopeId(offer.id).sessionId;
    raws.forEach((raw, i) => {
      const sdkId = ids.length === raws.length ? ids[i] : undefined;
      const scope = sdkId === undefined ? undefined : scopeFor(sdkId, raw.id);
      parts.push({ raw, offer, scope: scope ?? fallback, id: sdkId });
    });
  }
  return parts;
}

/**
 * The selections that concern one flight offer of a pricing: those whose segment / slice id is
 * scoped under its SDK id, and those scoped under no offer of the request (they apply to all).
 * A seat on the outbound offer is thereby never folded into the inbound one, whose wire segment
 * ids may well be the same (C‑3).
 * @param {OfferPart} part
 * @param {OfferPart[]} parts  every offer of the request
 * @param {Record<string, any>[]} selections
 * @returns {Record<string, any>[]}
 */
function selectionsFor(part, parts, selections) {
  const scopes = parts.map((p) => p.id).filter((id) => id !== undefined);
  return selections.filter((selection) => {
    const ref = str(selection.segmentId) ?? str(selection.sliceId);
    if (ref === undefined) return true;
    const under = (id) => ref.startsWith(`${id}:`);
    return (part.id !== undefined && under(part.id)) || !scopes.some(under);
  });
}

/** @param {Offer[]} a @param {Offer[]} b @returns {boolean} the same offers, in the same order */
function sameOfferIds(a, b) {
  return a.length === b.length && a.every((offer, i) => isObject(b[i]) && offer.id === b[i].id);
}

/** @param {unknown} cart @returns {PriceChange|undefined} a fare change still waiting for consent */
function pendingOf(cart) {
  const change = isObject(cart) ? cart.priceChange : undefined;
  return isObject(change) && !change.acceptedAt ? /** @type {PriceChange} */ (change) : undefined;
}

/**
 * What a priced offer keeps from the offer it replaces: result tags, its place in a split search,
 * the expiry when pricing stated none and the hold policy — none of which a pricing answer tells.
 * @param {Offer|undefined} previous
 * @param {Offer} next
 * @param {boolean} [whole]  `previous` is the very offer (not the combined offer it was part of)
 * @returns {Offer}
 */
function carryOver(previous, next, whole = true) {
  if (!isObject(previous)) return next;
  /** @type {Record<string, any>} */
  const out = { ...next };
  if (str(out.expiresAt) === undefined && str(previous.expiresAt) !== undefined) {
    out.expiresAt = previous.expiresAt;
  }
  if (out.hold === undefined && previous.hold !== undefined) out.hold = previous.hold;
  if (!whole) return /** @type {Offer} */ (out);
  if (list(previous.tags).length > 0 && list(next.tags).length === 0) {
    out.tags = [...previous.tags];
  }
  for (const key of ['sliceIndex', 'combinableWith']) {
    if (out[key] === undefined && previous[key] !== undefined) out[key] = previous[key];
  }
  const before = previous.fareFamily;
  if (isObject(before) && isObject(out.fareFamily) && before.code === out.fareFamily.code) {
    out.fareFamily = { ...before, ...out.fareFamily, tier: before.tier };
    if (before.priceDelta !== undefined) out.fareFamily.priceDelta = before.priceDelta;
  }
  return /** @type {Offer} */ (out);
}

/** Numeric Amadeus codes an `ApiError` carries (`issues`, or the problem's `errors` extension). */
function issueCodes(error) {
  /** @type {number[]} */
  const out = [];
  for (const source of [error.issues, isObject(error.problem) ? error.problem.errors : undefined]) {
    for (const entry of list(source)) {
      const code = isObject(entry) ? num(entry.code) : undefined;
      if (code !== undefined && !out.includes(code)) out.push(code);
    }
  }
  return out;
}

/** What an offer costs without the ancillaries folded into its last pricing (§3.5). */
function flightOnly(offer) {
  const price = isObject(offer) && isObject(offer.price) ? offer.price : {};
  if (!isMoney(price.total)) return undefined;
  return isMoney(price.ancillaries) ? minus(price.total, price.ancillaries) : price.total;
}

/**
 * The passenger slots a list of offers was priced for: one per provider traveler id (which is the
 * slot id, C‑23), in the order of the first offer.
 * @param {Offer[]} offers
 * @returns {PassengerSlot[]}
 */
function slotsOf(offers) {
  /** @type {PassengerSlot[]} */
  const slots = [];
  const first = offers.find((offer) => list(offer.passengers).length > 0);
  for (const group of list(first && first.passengers)) {
    if (!isObject(group) || !str(group.type)) continue;
    const ids = list(group.travelerIds).map((id) => String(id));
    const count = ids.length > 0 ? ids.length : (num(group.count) ?? 0);
    for (let i = 0; i < count; i++) {
      slots.push({ id: ids[i] ?? String(slots.length + 1), type: group.type, index: slots.length });
    }
  }
  return slots
    .sort((a, b) => Number(a.id) - Number(b.id) || a.index - b.index)
    .map((slot, i) => {
      return { ...slot, index: i };
    });
}

/** `PaxCounts` of a list of passenger types. @param {string[]} types @returns {PaxCounts} */
function countsOf(types) {
  /** @type {Record<string, number>} */
  const counts = { adults: 0, children: 0, infants: 0 };
  for (const type of types) {
    const field = own(COUNT_FIELD, type) ?? 'adults';
    counts[field] = (counts[field] ?? 0) + 1;
  }
  return /** @type {PaxCounts} */ (/** @type {unknown} */ (counts));
}

/** The four figures passenger mixes are compared by. @param {Record<string, any>} counts */
function mixOf(counts) {
  const n = (key) => num(counts[key]) ?? 0;
  return {
    adults: n('adults') + n('youth') + n('seniors'),
    children: n('children'),
    infants: n('infants'),
    infantsSeated: n('infantsSeated'),
  };
}

/**
 * Sum of the offers' prices as one breakdown; `undefined` when a price is missing or the offers
 * are priced in different currencies.
 * @param {Offer[]} offers
 * @returns {PriceBreakdown|undefined}
 */
function priceOf(offers) {
  const sumOf = (key) =>
    total(offers.map((offer) => (isObject(offer.price) ? offer.price[key] : 0)));
  const sum = sumOf('total');
  if (!sum) return undefined;
  const zero = zeroIn(sum.currency);
  /** @type {PriceBreakdown} */
  const price = {
    total: sum,
    base: sumOf('base') ?? sum,
    taxes: sumOf('taxes') ?? zero,
    fees: sumOf('fees') ?? zero,
    perPax: sumOf('perPax') ?? sum,
  };
  const extras = total(offers.map((o) => o.price.ancillaries).filter(isMoney));
  if (extras) price.ancillaries = extras;
  return price;
}

/** @param {unknown} a @param {unknown} b @returns {FieldRule[]} rules merged by path; `a` wins */
function mergeFieldRules(a, b) {
  /** @type {Map<string, FieldRule>} */
  const out = new Map();
  for (const rule of [...list(a), ...list(b)]) {
    if (!isObject(rule) || !str(rule.path)) continue;
    const known = out.get(rule.path);
    if (!known) {
      out.set(rule.path, { ...rule, required: rule.required === true });
      continue;
    }
    const next = { ...known, required: known.required || rule.required === true };
    if (next.pattern === undefined && rule.pattern !== undefined) next.pattern = rule.pattern;
    if (next.options === undefined && rule.options !== undefined) next.options = rule.options;
    out.set(rule.path, next);
  }
  return [...out.values()];
}

/**
 * Document rules of the backend (`a`) and of the pricing answer (`b`): the backend decides which
 * documents are accepted, so its rules stand and a document the provider asks for makes the first
 * of them mandatory; without backend rules those of the pricing apply.
 * @param {unknown} a @param {unknown} b
 * @returns {DocumentRule[]}
 */
function mergeDocumentRules(a, b) {
  const usable = (v) => list(v).filter((rule) => isObject(rule) && Array.isArray(rule.types));
  const mine = usable(a).map((rule) => ({ ...rule, required: rule.required === true }));
  const theirs = usable(b).map((rule) => ({ ...rule, required: rule.required === true }));
  if (mine.length === 0) return theirs;
  const asked = theirs.some((rule) => rule.required);
  if (!asked || mine.some((rule) => rule.required)) return mine;
  return mine.map((rule, i) => (i === 0 ? { ...rule, required: true } : rule));
}

/** Rule sets (`perType` / `perTraveler`) merged key by key. */
function mergeRuleSets(a, b) {
  /** @type {Record<string, { fields: FieldRule[], documents: DocumentRule[] }>} */
  const out = {};
  const keys = new Set([
    ...Object.keys(isObject(a) ? a : {}),
    ...Object.keys(isObject(b) ? b : {}),
  ]);
  for (const key of keys) {
    if (UNSAFE_KEYS.includes(key)) continue;
    const mine = own(a, key);
    const theirs = own(b, key);
    out[key] = {
      fields: mergeFieldRules(mine && mine.fields, theirs && theirs.fields),
      documents: mergeDocumentRules(mine && mine.documents, theirs && theirs.documents),
    };
  }
  return out;
}

/**
 * Backend requirements merged with those of the pricing answer (C‑23): a field or document is
 * required when either side says so, patterns / options / age and name rules / GST come from the
 * backend (OTA configuration) and fall back to the pricing ones, `apis` and `threeDsRequired` are
 * OR‑ed, per‑traveler rules are kept.
 * @param {unknown} server  `GET /itineraries/{id}/requirements` (or the cart's `requirements`)
 * @param {unknown} pricing  `fromBookingRequirements(...)`
 * @returns {TravelerRequirements|undefined}
 */
function mergeRequirements(server, pricing) {
  if (!isObject(server)) return isObject(pricing) ? /** @type {any} */ (pricing) : undefined;
  if (!isObject(pricing)) return /** @type {any} */ (server);
  /** @type {Record<string, any>} */
  const out = {
    ...pricing,
    ...server,
    perType: mergeRuleSets(server.perType, pricing.perType),
    contact: mergeFieldRules(server.contact, pricing.contact),
    apis: server.apis === true || pricing.apis === true,
    gstAvailable:
      typeof server.gstAvailable === 'boolean'
        ? server.gstAvailable
        : pricing.gstAvailable === true,
    ageRules: { ...pricing.ageRules, ...server.ageRules },
    nameRules: { ...pricing.nameRules, ...server.nameRules },
  };
  if (server.threeDsRequired === true || pricing.threeDsRequired === true) {
    out.threeDsRequired = true;
  }
  const perTraveler = mergeRuleSets(server.perTraveler, pricing.perTraveler);
  if (Object.keys(perTraveler).length > 0) out.perTraveler = perTraveler;
  return /** @type {TravelerRequirements} */ (/** @type {unknown} */ (out));
}

/**
 * The slot of each traveler: by `slotId`, else the first free slot of the traveler's type, else the
 * first free slot. A traveler naming an unknown or already taken slot stays unassigned.
 * @param {unknown[]} travelers
 * @param {PassengerSlot[]} slots
 * @returns {(PassengerSlot|undefined)[]}
 */
function assignSlots(travelers, slots) {
  /** @type {Map<string, PassengerSlot>} */
  const free = new Map(slots.map((slot) => [slot.id, slot]));
  /** @type {(PassengerSlot|undefined)[]} */
  const out = travelers.map(() => undefined);
  const take = (i, slot) => {
    out[i] = slot;
    free.delete(slot.id);
  };
  travelers.forEach((t, i) => {
    const id = isObject(t) ? str(t.slotId) : undefined;
    if (id !== undefined && free.has(id)) take(i, free.get(id));
  });
  for (const byType of [true, false]) {
    travelers.forEach((t, i) => {
      if (out[i] || !isObject(t) || str(t.slotId) !== undefined) return;
      const slot = [...free.values()].find((s) => !byType || s.type === t.type);
      if (slot) take(i, slot);
    });
  }
  return out;
}

/** Departure dates and reach of a cart, for the traveler rules. @param {Itinerary|null} cart */
function tripOf(cart) {
  const slices = list(cart && cart.offers).flatMap((offer) => list(offer && offer.slices));
  const segments = slices.flatMap((slice) => list(slice && slice.segments));
  const departures = (segments.length > 0 ? segments : slices)
    .map((leg) => dateOf(isObject(leg) ? leg.departureAt : undefined))
    .filter((d) => d !== undefined)
    .sort();
  const country = (place) => (isObject(place) ? str(place.countryCode) : undefined);
  const international = segments.some((segment) => {
    const from = country(segment && segment.origin);
    const to = country(segment && segment.destination);
    return from !== undefined && to !== undefined && from !== to;
  });
  return {
    slices: slices.filter(isObject),
    travelDate: departures[0],
    lastTravelDate: departures[departures.length - 1],
    international,
  };
}

/**
 * Hold policy of one offer: the one the backend decided, else derived from the offer itself
 * (BACKEND-MAPPING §3.13: `allowed = !instantTicketingRequired && source === 'GDS'`).
 * @param {Offer} offer
 * @returns {HoldPolicy & { cardRequired?: boolean, lastTicketingDate?: string }}
 */
function holdOf(offer) {
  const raws = rawParts(offer);
  const lastTicketingDate =
    str(offer.lastTicketingDate) ??
    raws
      .map((raw) => dateOf(raw.lastTicketingDate))
      .filter((d) => d !== undefined)
      .sort()[0];
  const cardRequired =
    offer.paymentCardRequired === true || raws.some((raw) => raw.paymentCardRequired === true);
  /** @type {HoldPolicy & { cardRequired?: boolean, lastTicketingDate?: string }} */
  let policy;
  if (isObject(offer.hold) && typeof offer.hold.allowed === 'boolean') {
    policy = { ...offer.hold, options: list(offer.hold.options).filter(isObject) };
  } else {
    const instant =
      offer.instantTicketingRequired === true ||
      raws.some((raw) => raw.instantTicketingRequired === true);
    const sources = [str(offer.source), ...raws.map((raw) => str(raw.source))].filter(Boolean);
    policy = {
      allowed: !instant && sources.length > 0 && sources.every((source) => source === 'GDS'),
      options: [],
    };
  }
  if (cardRequired) policy.cardRequired = true;
  if (lastTicketingDate) policy.lastTicketingDate = lastTicketingDate;
  return policy;
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the `itinerary` module (`client.itinerary`). Registers the `itinerary` slice (memory only;
 * the cart id alone is kept in storage under `itinerary.id`; flagged `secret`, because the cart
 * carries the travelers, their documents and the contact: it stays out of `store.snapshot()` — so
 * out of anything a snapshot is written to — and of devtools payloads) and returns the API behind
 * the access guard (`itinerary.*` is `'guest'` by default; the synchronous getters and `clear` stay
 * open unless the policy names them). Effects: state `itinerary` (initial) · one listener on
 * `auth:login|logout|expired` that drops the cart of a customer who signed out or was replaced by
 * another account (removed by `destroy()`).
 * @param {ModuleContext} ctx
 * @returns {ItineraryApi}
 */
export function createItineraryModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL, secret: true });

  /** Timers armed by this module (expiry warning and deadline), cleared by `destroy()`. */
  const timers = new Set();
  /** @type {unknown} */
  let expiringTimer = null;
  /** @type {unknown} */
  let expiryTimer = null;
  /** `<id>|<expiresAt>` of the deadline `itinerary:expiring` was last announced for. */
  let announced = '';
  /**
   * Rules known per cart id: `server` (the cart's own `requirements`, or `GET
   * /itineraries/{id}/requirements`) and `pricing` (the `bookingRequirements` of its pricing answer,
   * C‑23). Keyed by id so the late answer of a cart that was replaced never lands on its successor;
   * pruned to the current cart on every commit.
   * @type {Map<string, { server?: TravelerRequirements, pricing?: TravelerRequirements }>}
   */
  const rulesById = new Map();
  /** Last pricing of the cart: when, and what was selected when it was asked for. */
  let priced = /** @type {{ id: string, at: number, selection: string }|null} */ (null);
  /**
   * The offers of the latest `reprice` while its fare change waits for consent: what
   * `acceptPriceChange` hands to the backend, whatever a cart answer made of `current.offers` since.
   */
  let repriced = /** @type {{ id: string, offers: Offer[] }|null} */ (null);
  /**
   * Bumped by every `create` / `fromLock` / `clear`: an older one that answers later is dropped,
   * and so is the answer of a `get` / `resume` that was asked before.
   */
  let generation = 0;
  /** The latest `get` / `resume`: an earlier load of another cart that answers later is dropped. */
  let lastLoad = /** @type {{ id: string, generation: number }|null} */ (null);
  /**
   * Requests that must not double when a control is activated twice (`lock` creates a booking that
   * owes a fee, `extend` uses up one of the few extensions), by key.
   * @type {Map<string, Promise<any>>}
   */
  const underWay = new Map();
  let destroyed = false;

  // ── state access ──

  /** @returns {ItineraryState} */
  function slice() {
    const s = ctx.store.get(SLICE);
    return isObject(s) ? /** @type {ItineraryState} */ (s) : INITIAL;
  }

  /** @returns {Itinerary|null} */
  function cartNow() {
    const cart = slice().current;
    return isObject(cart) && str(cart.id) !== undefined ? cart : null;
  }

  /** @param {string} path @returns {unknown} a value of another slice, `undefined` when absent */
  function peek(path) {
    if (!ctx.store.hasSlice(path.split('.')[0])) return undefined;
    try {
      return ctx.store.get(path);
    } catch {
      return undefined;
    }
  }

  /** @param {string} name @returns {Record<string, any>|undefined} a sibling module, when there */
  function sibling(name) {
    try {
      const api = ctx.modules[name];
      return isObject(api) ? api : undefined;
    } catch {
      return undefined;
    }
  }

  /** Emit an event unless the module was destroyed. */
  function emit(event, payload) {
    if (!destroyed) ctx.events.emit(event, payload);
  }

  /** Reset the slice of another module, when it registered one. */
  function resetSlice(name) {
    if (!ctx.store.hasSlice(name)) return;
    try {
      ctx.store.reset(name);
    } catch (e) {
      ctx.logger.warn(`itinerary: could not reset the ${name} slice`, { error: e });
    }
  }

  /** `Place`s the places module indexed so far (hydrates the partial places of Amadeus answers). */
  function placesLookup() {
    const byCode = peek('places.byCode');
    return isObject(byCode) ? byCode : undefined;
  }

  /** Translate with an English fallback (labels of the breakdown). */
  function say(key, fallback) {
    try {
      const text = ctx.i18n.t(key, {}, { default: fallback });
      return typeof text === 'string' && text !== '' && text !== key ? text : fallback;
    } catch {
      return fallback;
    }
  }

  // ── storage ──

  /** @param {string} id */
  function remember(id) {
    try {
      if (ctx.storage.get(STORAGE_KEY) !== id) ctx.storage.set(STORAGE_KEY, id);
    } catch (e) {
      ctx.logger.warn('itinerary: could not persist the itinerary id', { error: e });
    }
  }

  /** @returns {string|undefined} the cart id kept in storage */
  function storedId() {
    try {
      return str(ctx.storage.get(STORAGE_KEY));
    } catch {
      return undefined;
    }
  }

  /** Forget the stored id (only when it is `id`, if one is given). @param {string} [id] */
  function forget(id) {
    try {
      const stored = ctx.storage.get(STORAGE_KEY);
      if (stored !== undefined && (id === undefined || stored === id)) {
        ctx.storage.remove(STORAGE_KEY);
      }
    } catch (e) {
      ctx.logger.warn('itinerary: could not clear the itinerary id', { error: e });
    }
  }

  // ── expiry timers ──

  /** @param {() => void} fn @param {number} ms @returns {unknown} a tracked timer */
  function later(fn, ms) {
    const handle = ctx.timers.setTimeout(
      () => {
        timers.delete(handle);
        fn();
      },
      Math.max(0, Math.min(ms, MAX_TIMER_MS))
    );
    timers.add(handle);
    return handle;
  }

  /** @param {unknown} handle */
  function cancel(handle) {
    if (handle === null || handle === undefined) return;
    ctx.timers.clearTimeout(handle);
    timers.delete(handle);
  }

  function disarm() {
    cancel(expiringTimer);
    cancel(expiryTimer);
    expiringTimer = null;
    expiryTimer = null;
  }

  /**
   * Mark the cart expired: status, error, storage, `itinerary:expired`. No‑op for another cart or
   * one that is expired already. Effects: state `itinerary` · storage remove · timer clear · emit.
   * @param {string} id
   * @param {unknown} [cause]  the `ItineraryExpiredError` the backend answered with
   */
  function expire(id, cause) {
    const cart = cartNow();
    if (destroyed || !cart || cart.id !== id || slice().status === 'expired') return;
    disarm();
    const error =
      cause instanceof ItineraryExpiredError
        ? cause
        : new ItineraryExpiredError('The itinerary has expired', { itineraryId: id });
    /** @type {Itinerary} */
    const next = { ...cart, status: 'expired' };
    ctx.store.set(SLICE, (s) => ({ ...s, current: next, status: 'expired', error }), {
      action: 'itinerary/expired',
    });
    forget(id);
    emit('itinerary:expired', { itineraryId: id, itinerary: next, error });
  }

  /**
   * (Re‑)arm the timers of the current cart: `itinerary:expiring` 120 s before the deadline (at once
   * when less is left) and the expiry itself. A wait beyond the timer range is re‑armed.
   * Effects: timers · emit `itinerary:expiring` · `expire()` when the deadline has passed.
   */
  function arm() {
    disarm();
    const cart = cartNow();
    if (destroyed || !cart || cart.status !== 'active') return;
    const at = instantOf(cart.expiresAt);
    if (at === undefined) return;
    const id = cart.id;
    const remaining = at - ctx.now();
    if (remaining <= 0) {
      expire(id);
      return;
    }
    const mine = () => {
      const now = cartNow();
      return now !== null && now.id === id && now.status === 'active';
    };
    const lead = remaining - EXPIRING_LEAD_MS;
    const key = `${id}|${cart.expiresAt}`;
    if (lead > 0) {
      expiringTimer = later(() => {
        expiringTimer = null;
        if (mine()) arm();
      }, lead);
    } else if (announced !== key) {
      announced = key;
      emit('itinerary:expiring', {
        itineraryId: id,
        expiresAt: cart.expiresAt,
        remainingMs: remaining,
      });
    }
    expiryTimer = later(() => {
      expiryTimer = null;
      if (!mine()) return;
      if (at - ctx.now() > 0) arm();
      else expire(id);
    }, remaining);
  }

  // ── cart ↔ state ──

  /** @param {Itinerary} cart @returns {ItineraryState} the slice a cart projects to */
  function project(cart) {
    return {
      current: cart,
      status: cart.status,
      priceChange: isObject(cart.priceChange) ? cart.priceChange : null,
      requirements: isObject(cart.requirements) ? cart.requirements : null,
      travelers: Array.isArray(cart.travelers) ? cart.travelers : INITIAL.travelers,
      contact: isObject(cart.contact) ? cart.contact : null,
      promo: isObject(cart.promo) ? cart.promo : null,
      expiresAt: str(cart.expiresAt) ?? null,
      lockId: str(cart.lockId) ?? null,
      error: null,
    };
  }

  /**
   * Make `cart` the state: the slice, the stored id and the timers; the ancillaries of another cart
   * are dropped. Effects: state `itinerary`, `ancillaries` (reset for a new cart) · storage · timers.
   * @param {Itinerary} cart
   * @param {string} action
   * @returns {Itinerary} the cart as stored
   */
  function commit(cart, action) {
    const before = slice();
    const known = before.current;
    const sameCart = isObject(known) && known.id === cart.id;
    ctx.store.batch(() => {
      if (!sameCart) resetSlice('ancillaries');
      ctx.store.set(SLICE, () => project(cart), { action: `itinerary/${action}` });
    });
    if (cart.status === 'active') remember(cart.id);
    else forget(cart.id);
    for (const id of [...rulesById.keys()]) if (id !== cart.id) rulesById.delete(id);
    if (!sameCart) {
      announced = '';
      if (repriced && repriced.id !== cart.id) repriced = null;
    }
    if (!sameCart || before.expiresAt !== cart.expiresAt || before.status !== cart.status) arm();
    return /** @type {Itinerary} */ (cartNow());
  }

  /**
   * Whether `cart` is the very cart of the state: the outcome of a change was stored, so its events
   * and side effects apply. `false` for an answer that came back after the cart was replaced,
   * cleared or the module destroyed.
   * @param {unknown} cart
   * @returns {boolean}
   */
  function isCurrent(cart) {
    return !destroyed && cart !== null && cartNow() === cart;
  }

  /** @returns {ApiError} a backend answer that is not an itinerary */
  function malformed(what, requestId) {
    return new ApiError(`The backend answered ${what} the SDK cannot read`, {
      code: 'MALFORMED_RESPONSE',
      status: 502,
      requestId,
    });
  }

  /**
   * The requirements of a cart: the backend rules merged with those of its pricing (C‑23);
   * `undefined` while neither is known.
   * @param {string} id
   * @returns {TravelerRequirements|undefined}
   */
  function rulesOf(id) {
    const known = rulesById.get(id);
    return mergeRequirements(known?.server, known?.pricing);
  }

  /** @param {string} id @returns {boolean} whether the backend rules of this cart are known */
  function hasServerRules(id) {
    return rulesById.get(id)?.server !== undefined;
  }

  /**
   * Record one side of the rules of a cart (`undefined` drops it).
   * @param {string} id
   * @param {'server'|'pricing'} side
   * @param {TravelerRequirements} [requirements]
   */
  function noteRules(id, side, requirements) {
    const next = { ...rulesById.get(id) };
    if (requirements === undefined) delete next[side];
    else next[side] = requirements;
    rulesById.set(id, next);
  }

  /**
   * Traveler requirements out of a backend answer: the SDK shape as it is, the provider's
   * `bookingRequirements` (per‑traveler flags) through the pricing adapter.
   * @param {unknown} data
   * @param {Offer[]} offers  the offers the flags refer to (traveler id → passenger type)
   * @returns {TravelerRequirements|undefined}
   */
  function asRequirements(data, offers) {
    if (!isObject(data)) return undefined;
    if (isObject(data.perType)) return /** @type {TravelerRequirements} */ (data);
    const wire =
      Array.isArray(data.travelerRequirements) ||
      Object.keys(data).some((key) => /Required$/.test(key));
    if (!wire) return undefined;
    const travelerPricings = offers.flatMap((offer) =>
      rawParts(offer).flatMap((raw) => list(raw.travelerPricings).filter(isObject))
    );
    return fromBookingRequirements(data, travelerPricings);
  }

  /**
   * An `Itinerary` out of a backend cart. Offers given as raw `FlightOffer`s go through the search
   * adapter; an offer that came back without its raw payload gets the one of `known`; passengers,
   * slots and price fall back to what the offers say. The cart's `requirements` are the backend
   * rules merged with those of the pricing (`extra.requirements`, else the `bookingRequirements`
   * the backend kept with the cart). What only this module knows about the same cart (`prev`) is
   * kept when the backend does not state it: a price change, the lock id. A fare change the user
   * has not accepted yet also outlives the consent record of an earlier one the backend still
   * carries — only the answer to `acceptPriceChange` (`extra.consent`) settles it.
   * @param {unknown} data
   * @param {unknown} meta  envelope meta (`sessionId`, `expiresAt`, `dictionaries`)
   * @param {{ known?: Offer[], prev?: Itinerary|null, requirements?: TravelerRequirements, consent?: boolean }} [extra]
   * @returns {Itinerary}
   */
  function toItinerary(data, meta, extra = {}) {
    if (!isObject(data) || str(data.id) === undefined) throw malformed('an itinerary');
    const m = isObject(meta) ? meta : {};
    const prev = extra.prev && extra.prev.id === data.id ? extra.prev : null;
    const known = list(extra.known).filter(isSdkOffer);
    let offers = list(data.offers)
      .map((entry) => {
        if (isSdkOffer(entry)) {
          const mine = known.find((offer) => offer.id === entry.id);
          return rawParts(entry).length > 0 || !mine ? entry : { ...entry, raw: mine.raw };
        }
        if (!isWireOffer(entry)) return undefined;
        return fromFlightOffer(
          entry,
          defined({
            sessionId: str(m.sessionId),
            dictionaries: isObject(m.dictionaries) ? m.dictionaries : undefined,
            places: placesLookup(),
            expiresAt: str(m.expiresAt),
          })
        );
      })
      .filter(isSdkOffer);
    if (offers.length === 0) offers = known;
    const price = isObject(data.price) && isMoney(data.price.total) ? data.price : priceOf(offers);
    if (!price) throw malformed('an itinerary without a price');
    const slots = list(data.slots).filter((s) => isObject(s) && str(s.id) && str(s.type));
    /** @type {Record<string, any>} */
    const cart = {
      ...data,
      status: STATUSES.includes(data.status) ? data.status : 'active',
      offers,
      price,
      slots: slots.length > 0 ? slots : slotsOf(offers),
      ancillaries: list(data.ancillaries).filter(isObject),
      createdAt: str(data.createdAt) ?? (prev ? prev.createdAt : iso(ctx.now())),
    };
    cart.passengers = isObject(data.passengers)
      ? data.passengers
      : countsOf(cart.slots.map((slot) => slot.type));
    const expiresAt =
      str(data.expiresAt) ??
      str(m.expiresAt) ??
      (prev ? str(prev.expiresAt) : undefined) ??
      offers
        .map((offer) => ({ value: offer.expiresAt, at: instantOf(offer.expiresAt) }))
        .filter((e) => e.at !== undefined)
        .sort((a, b) => a.at - b.at)[0]?.value;
    if (expiresAt !== undefined) cart.expiresAt = expiresAt;

    const stated = asRequirements(data.requirements, offers);
    if (stated) noteRules(cart.id, 'server', stated);
    const fromPricing = extra.requirements ?? asRequirements(data.bookingRequirements, offers);
    if (fromPricing) noteRules(cart.id, 'pricing', fromPricing);
    delete cart.bookingRequirements;
    cart.requirements = rulesOf(cart.id) ?? (prev ? prev.requirements : undefined);
    const told = isObject(data.priceChange) ? data.priceChange : undefined;
    const mine = prev && isObject(prev.priceChange) ? prev.priceChange : undefined;
    const earlier = told !== undefined && Boolean(told.acceptedAt) && extra.consent !== true;
    if (mine && (!told || (!mine.acceptedAt && earlier))) cart.priceChange = mine;
    if (str(data.lockId) === undefined && prev && str(prev.lockId) !== undefined) {
      cart.lockId = prev.lockId;
    }
    for (const key of ['promo', 'contact', 'priceChange', 'requirements']) {
      if (!isObject(cart[key])) delete cart[key];
    }
    if (!Array.isArray(cart.travelers)) delete cart.travelers;
    return /** @type {Itinerary} */ (/** @type {unknown} */ (cart));
  }

  /** @param {unknown} data @returns {boolean} whether a backend answer is a whole cart */
  function isCart(data) {
    return isObject(data) && str(data.id) !== undefined && Array.isArray(data.offers);
  }

  /**
   * The cart after a change: the backend's answer when it is a whole cart, else the cart as it
   * stands with `patch(data)` on top (a member patched to `undefined` is left alone, `null`
   * removes it).
   * @param {Itinerary} cart  the cart the request was made for
   * @param {{ data?: unknown, meta?: unknown }} res
   * @param {(data: Record<string, any>, base: Itinerary) => Record<string, any>} [patch]
   * @param {{ known?: Offer[], requirements?: TravelerRequirements, consent?: boolean }} [extra]
   *   the offers and the pricing rules the change was made with; `consent`: the answer records the
   *   user's consent to the pending price change
   * @returns {Itinerary}
   */
  function answerOf(cart, res, patch, extra = {}) {
    const latest = cartNow();
    const base = latest && latest.id === cart.id ? latest : cart;
    const data = res ? res.data : undefined;
    if (isCart(data)) {
      return toItinerary(data, res.meta, {
        known: extra.known ?? base.offers,
        prev: base,
        requirements: extra.requirements,
        consent: extra.consent,
      });
    }
    const changes = patch ? patch(isObject(data) ? data : {}, base) : {};
    /** @type {Record<string, any>} */
    const next = { ...base };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete next[key];
      else if (value !== undefined) next[key] = value;
    }
    return /** @type {Itinerary} */ (/** @type {unknown} */ (next));
  }

  /**
   * Store the outcome of a change unless the cart was replaced or cleared meanwhile, or its
   * deadline passed while the answer was on its way (an expired cart is not revived by an answer
   * that still calls it active under the same deadline). Callers tell the two apart with
   * `isCurrent(result)`.
   * @param {Itinerary} cart  the cart the request was made for
   * @param {Itinerary} next
   * @param {string} action
   * @returns {Itinerary} the cart as stored, else `next` as it is
   */
  function apply(cart, next, action) {
    const latest = cartNow();
    if (destroyed || !latest || latest.id !== cart.id || next.id !== cart.id) return next;
    if (revives(latest, next)) return next;
    return commit(next, action);
  }

  /**
   * Whether storing `next` would revive a cart this client saw expire: the answer still calls it
   * active, under a deadline that has passed (it would only expire — and be announced — again).
   * @param {Itinerary} latest  the cart of the state
   * @param {Itinerary} next
   * @returns {boolean}
   */
  function revives(latest, next) {
    const at = instantOf(next.expiresAt);
    const late = next.status === 'active' && at !== undefined && at <= ctx.now();
    return late && latest.status === 'expired';
  }

  // ── guards and request plumbing ──

  function assertAlive() {
    if (destroyed) {
      throw new AbortError('The itinerary module was destroyed', { reason: 'destroyed' });
    }
  }

  /**
   * Await a request of the module. An answer that arrives after `destroy()` is not applied: the
   * call rejects with `AbortError{reason:'destroyed'}` instead.
   * @template T
   * @param {Promise<T>} request
   * @returns {Promise<T>}
   */
  async function settled(request) {
    const res = await request;
    assertAlive();
    return res;
  }

  /**
   * `RequestOpts` for one call: tagged, the caller's options on top, `query` merged.
   * @param {RequestOpts|undefined} opts
   * @param {Record<string, unknown>} [query]
   * @returns {RequestOpts}
   */
  function req(opts, query) {
    const given = isPlainObject(opts) ? opts : {};
    /** @type {RequestOpts} */
    const out = { tag: TAG, ...given };
    if (query && Object.keys(query).length > 0) {
      out.query = { ...query, ...(isPlainObject(given.query) ? given.query : {}) };
    }
    return out;
  }

  /**
   * The caller's options for a request that only accompanies the one that was asked for (the
   * pricing before a cart request, an offer lookup, the rules before the travelers): everything but
   * the idempotency key, which names the cart request alone (a backend that replays an answer per
   * key would otherwise answer the cart request with the pricing).
   * @param {RequestOpts|undefined} opts
   * @returns {RequestOpts|undefined}
   */
  function aside(opts) {
    if (!isPlainObject(opts) || opts.idempotencyKey === undefined) return opts;
    const { idempotencyKey: _key, ...rest } = opts;
    return rest;
  }

  /**
   * The caller's options for a best‑effort request that outlives the call (abandoning the cart a
   * `create` replaced): neither its idempotency key nor its abort signal, so that aborting the
   * finished call does not leave the old cart behind.
   * @param {RequestOpts|undefined} opts
   * @returns {RequestOpts|undefined}
   */
  function detached(opts) {
    if (!isPlainObject(opts)) return undefined;
    const { idempotencyKey: _key, signal: _signal, ...rest } = opts;
    return rest;
  }

  /** @returns {AbortError} the rejection of a call a newer one has overtaken */
  function overtaken() {
    return new AbortError('The itinerary was replaced by a newer one', { reason: 'superseded' });
  }

  /**
   * Run `run` unless the very same thing is already under way: a second call for `key` shares the
   * request and the outcome of the first instead of sending another one.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  function shared(key, run) {
    const known = underWay.get(key);
    if (known) return known;
    const promise = run().finally(() => {
      if (underWay.get(key) === promise) underWay.delete(key);
    });
    underWay.set(key, promise);
    return promise;
  }

  /**
   * Register a `get` / `resume` that loads cart `id`.
   * @param {string} id
   * @returns {{ id: string, generation: number }} what `superseded` judges the answer by
   */
  function loading(id) {
    lastLoad = { id, generation };
    return lastLoad;
  }

  /**
   * Whether the answer of a load no longer applies: a `create`, `fromLock` or `clear` has started
   * since, or a later load asked for another cart (two loads of the same cart both stand).
   * @param {{ id: string, generation: number }} token
   * @returns {boolean}
   */
  function superseded(token) {
    if (token.generation !== generation) return true;
    return lastLoad !== null && lastLoad !== token && lastLoad.id !== token.id;
  }

  /** @param {string} key @param {string} id @returns {string} path of a cart route */
  function pathOf(key, id) {
    return ctx.endpoints.get(key, { id });
  }

  /** An options bag: a plain object, or nothing. */
  function bag(value, name) {
    if (value === undefined || value === null) return {};
    if (!isPlainObject(value)) {
      throw invalid(`${name} must be an object`, [issue(name, 'type', 'expected an object')]);
    }
    return value;
  }

  /** @returns {Itinerary} the cart, whatever its status @throws {ValidationError} without one */
  function requireCart() {
    const cart = cartNow();
    if (!cart) {
      throw invalid('There is no itinerary', [
        issue('itinerary', 'required', 'Create an itinerary first'),
      ]);
    }
    return cart;
  }

  /**
   * The cart, provided it can still be changed.
   * @returns {Itinerary}
   * @throws {ValidationError} without a cart, or for a booked / abandoned one
   * @throws {ItineraryExpiredError} when it expired
   */
  function activeCart() {
    const cart = requireCart();
    const at = instantOf(cart.expiresAt);
    const late = cart.status === 'active' && at !== undefined && at <= ctx.now();
    if (cart.status === 'expired' || late) {
      expire(cart.id);
      throw new ItineraryExpiredError('The itinerary has expired', { itineraryId: cart.id });
    }
    if (cart.status !== 'active') {
      throw invalid(`The itinerary is ${cart.status}`, [
        issue('itinerary', 'not_active', `The itinerary is ${cart.status}`, {
          status: cart.status,
        }),
      ]);
    }
    return cart;
  }

  /**
   * Record what a failed request says about the cart: an expired cart is marked so, any other SDK
   * error lands in `itinerary.error`. Returns the error for rethrowing.
   * @param {unknown} error
   * @param {string} [id]  the cart the request was made for
   * @returns {unknown}
   */
  function failed(error, id) {
    if (destroyed || id === undefined) return error;
    if (error instanceof ItineraryExpiredError) {
      if (error.itineraryId === undefined) error.itineraryId = id;
      expire(id, error);
      return error;
    }
    const cart = cartNow();
    if (isSdkError(error) && !(error instanceof AbortError) && cart && cart.id === id) {
      ctx.store.set(SLICE, (s) => ({ ...s, error }), { action: 'itinerary/error' });
    }
    return error;
  }

  /**
   * Run a request for the cart and convert its failure with `failed`.
   * @template T
   * @param {Itinerary} cart
   * @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  async function forCart(cart, run) {
    try {
      return await settled(run());
    } catch (e) {
      throw failed(e, cart.id);
    }
  }

  // ── offers and pricing ──

  /**
   * An offer from the store: the cart, the offers module's copies (always the latest priced
   * version), then the search results.
   * @param {string} offerId
   * @returns {Offer|undefined}
   */
  function findOffer(offerId) {
    const mine = list(cartNow()?.offers).find((offer) => isSdkOffer(offer) && offer.id === offerId);
    if (mine) return mine;
    for (const path of ['offers.byId', 'search.offers.byId']) {
      const found = own(peek(path), offerId);
      if (isSdkOffer(found)) return found;
    }
    for (const offers of list(peek('search.sliceOffers'))) {
      const found = list(offers).find((offer) => isSdkOffer(offer) && offer.id === offerId);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * The offers with these ids: from the store, else through the offers module's lookup.
   * @param {string[]} offerIds
   * @param {string} path  argument the ids came in (for issues)
   * @param {RequestOpts} [opts]
   * @returns {Promise<Offer[]>}
   * @throws {ValidationError} for an offer that is known nowhere
   * @throws {OfferExpiredError} for an offer whose validity ran out
   */
  async function resolveOffers(offerIds, path, opts) {
    /** @type {Offer[]} */
    const offers = [];
    for (let i = 0; i < offerIds.length; i++) {
      const id = offerIds[i];
      let offer = findOffer(id);
      const lookup = offer ? undefined : sibling('offers');
      if (!offer && lookup && typeof lookup.get === 'function') {
        const found = await settled(Promise.resolve(lookup.get(id, {}, opts)));
        if (isSdkOffer(found)) offer = found;
      }
      if (!offer) {
        const at = path === 'offerIds' ? `offerIds[${i}]` : path;
        throw invalid(`Offer ${id} is not known`, [
          issue(at, 'not_found', 'Unknown offer id', { offerId: id }),
        ]);
      }
      const deadline = instantOf(offer.expiresAt);
      if (deadline !== undefined && deadline <= ctx.now()) {
        throw new OfferExpiredError(`Offer ${id} has expired`, {
          offerId: id,
          details: { expiresAt: offer.expiresAt },
        });
      }
      offers.push(offer);
    }
    return offers;
  }

  /**
   * What a failed pricing call means for the offer(s) (BACKEND-MAPPING §2.3, C‑5): Amadeus 2668 →
   * `ValidationError` (not combinable), sell failures and any other rejected request →
   * `OfferUnavailableError`; aborts, auth, rate limits, price changes and server faults pass.
   * @param {unknown} error
   * @param {string[]} offerIds
   * @returns {unknown}
   */
  function pricingFailure(error, offerIds) {
    if (!(error instanceof ApiError)) return error;
    const codes = issueCodes(error);
    if (codes.includes(NOT_COMBINABLE_CODE)) {
      return invalid(
        'These flights cannot be combined into one itinerary',
        [
          issue('offerIds', 'not_combinable', error.message, {
            offerIds,
            providerCode: NOT_COMBINABLE_CODE,
          }),
        ],
        { cause: error, requestId: error.requestId, details: { problem: error.problem } }
      );
    }
    if (error instanceof OfferUnavailableError || error instanceof OfferExpiredError) {
      if (error.offerId === undefined) error.offerId = offerIds[0];
      return error;
    }
    if (
      error instanceof AuthError ||
      error instanceof RateLimitError ||
      error instanceof PriceChangedError ||
      error instanceof NotFoundError ||
      error instanceof ItineraryExpiredError
    ) {
      return error;
    }
    const known = codes.find((code) => own(UNAVAILABLE_REASONS, String(code)) !== undefined);
    if (known === undefined && error.status !== 400) return error;
    return new OfferUnavailableError(error.message, {
      offerId: offerIds[0],
      reason: known === undefined ? 'withdrawn' : UNAVAILABLE_REASONS[known],
      status: error.status || undefined,
      problem: error.problem,
      issues: error.issues,
      requestId: error.requestId,
      cause: error,
    });
  }

  /**
   * One pricing round trip through the adapter: the flight offers behind `offers` (ancillaries
   * folded in by `fold`, when given: it gets one offer part and all of them, and answers the wire
   * object to price), priced together. A single offer whose id the backend did not echo is still
   * read under the id that was sent (C‑3). Each priced offer keeps what only the offer it replaces
   * knew (`carryOver`).
   * @param {string} key  endpoint key (`itinerary.price` / `itinerary.reprice`)
   * @param {Offer[]} offers
   * @param {RequestOpts} [opts]
   * @param {{ include?: readonly string[], payments?: PaymentInput[], fold?: (part: OfferPart, parts: OfferPart[]) => Record<string, any> }} [how]
   * @returns {Promise<{ result: PricingResult, offers: Offer[] }>}
   */
  async function price(key, offers, opts, how = {}) {
    const parts = partsOf(offers);
    const body = parts.length === offers.length && !how.fold ? offers : parts.map((p) => p.raw);
    const request = toPricingRequest(
      how.fold ? parts.map((p) => /** @type {any} */ (how.fold)(p, parts)) : body,
      defined({
        forceClass: true,
        fareRules: true,
        include: how.include ? [...how.include] : undefined,
        payments: how.payments,
      })
    );
    /** @type {Record<string, unknown>} */
    const query = { forceClass: request.query.forceClass };
    // `include` is a csv parameter (C‑34).
    if (request.query.include?.length) query.include = request.query.include.join(',');
    let res;
    try {
      res = await settled(ctx.http.post(ctx.endpoints.get(key), request.body, req(opts, query)));
    } catch (e) {
      throw pricingFailure(
        e,
        offers.map((offer) => offer.id)
      );
    }
    const sent = list(request.body.data.flightOffers);
    const got = isObject(res.data) ? list(res.data.flightOffers) : [];
    let map = request.map;
    const sentId = sent.length === 1 ? String(sent[0].id) : undefined;
    const gotId = got.length === 1 && isObject(got[0]) ? str(String(got[0].id ?? '')) : undefined;
    if (sentId !== undefined && gotId !== undefined && gotId !== sentId) {
      const original = own(map.offers, sentId);
      map = {
        offers: Object.fromEntries([[gotId, { index: 0, id: original?.id ?? sentId }]]),
        segments: Object.fromEntries(
          Object.entries(map.segments).map(([id, entry]) => [id, { ...entry, offerId: gotId }])
        ),
        byIndex: map.byIndex,
      };
    }
    const meta = isObject(res.meta) ? res.meta : {};
    const result = fromPricingResponse(res, {
      map,
      previous: offers,
      ctx: defined({
        sessionId: parts[0]?.scope,
        sessionIds: parts.map((p) => p.scope),
        places: placesLookup(),
        expiresAt: str(meta.expiresAt),
      }),
    });
    if (result.offers.length === 0 || result.offers.length !== parts.length) {
      throw new OfferUnavailableError('The offer could not be priced', {
        offerId: offers[0]?.id,
        reason: 'withdrawn',
        requestId: res.requestId,
      });
    }
    const pricedOffers = result.offers.map((offer, i) =>
      carryOver(parts[i].offer, offer, parts[i].offer.id === offer.id)
    );
    return { result, offers: pricedOffers };
  }

  /** Signature of the selection a pricing was made with. @param {Itinerary} cart */
  function selectionKey(cart) {
    return list(cart.ancillaries)
      .map((s) => [s.id, s.serviceId, s.passengerId, s.segmentId, s.sliceId, s.quantity].join('~'))
      .sort()
      .join('|');
  }

  /**
   * Remember that the cart has just been priced with `selection` (default: what it holds now).
   * @param {Itinerary} cart
   * @param {string} [selection]  `selectionKey` of the cart when the pricing was asked for
   */
  function markPriced(cart, selection = selectionKey(cart)) {
    priced = { id: cart.id, at: ctx.now(), selection };
  }

  /** Catalogue the selections were made from (the ancillaries module keeps it), when loaded. */
  function catalogueServices() {
    const services = peek('ancillaries.catalog.services');
    return list(services).filter(isObject);
  }

  /**
   * Whether a pricing found another fare than the offers it replaces carried: the booking class,
   * the brand or the currency moved, or the flights cost something else. Selected ancillaries the
   * provider priced along are left out of the comparison, and a provider warning alone — the amounts
   * being the same — is no change. Totals that cannot be compared leave the adapter's verdict.
   * @param {PricingResult} result
   * @param {Offer[]} previous
   * @param {Offer[]} pricedOffers
   * @returns {boolean}
   */
  function fareMoved(result, previous, pricedOffers) {
    if (result.changeReasons.some((reason) => STRUCTURAL_REASONS.includes(reason))) return true;
    const from = total(previous.map(flightOnly));
    const to = total(pricedOffers.map(flightOnly));
    return from && to ? !sameMoney(from, to) : result.changed;
  }

  /**
   * Tell that the pricing made while building a cart found another fare: `offer:priceChanged` per
   * moved offer and — with `opts.meta.throwOnPriceChange` — a `PriceChangedError`.
   * @param {PricingResult} result
   * @param {Offer[]} pricedOffers
   * @param {RequestOpts} [opts]
   */
  function announcePricing(result, pricedOffers, opts) {
    const moved = new Set(result.changes.map((change) => change.offerId).filter(Boolean));
    const targets = pricedOffers.filter((offer) => moved.size === 0 || moved.has(offer.id));
    for (const offer of targets) {
      emit('offer:priceChanged', {
        offerId: offer.id,
        offer,
        from: result.from,
        to: result.to,
        changeReasons: result.changeReasons,
      });
    }
    const meta = isPlainObject(opts) && isPlainObject(opts.meta) ? opts.meta : {};
    if (meta.throwOnPriceChange === true) {
      throw new PriceChangedError('The price of the selected flights has changed', {
        from: result.from,
        to: result.to,
        newOfferId: pricedOffers[0]?.id,
        details: { changeReasons: result.changeReasons, changes: result.changes },
      });
    }
  }

  /** @param {PricingResult} result @returns {PriceChange|undefined} the totals of a moved fare */
  function changeOf(result) {
    return isMoney(result.from) && isMoney(result.to)
      ? { from: result.from, to: result.to }
      : undefined;
  }

  /**
   * The provider's `bookingRequirements` of a pricing answer, as received: the backend keeps them
   * with the cart so that a later session can rebuild the rules (C‑23).
   * @param {PricingResult} result
   * @returns {Record<string, unknown>|undefined}
   */
  function wireRequirements(result) {
    const data = isObject(result.raw) ? result.raw.data : undefined;
    return isObject(data) && isObject(data.bookingRequirements)
      ? data.bookingRequirements
      : undefined;
  }

  // ── create / get / resume ──

  /**
   * Issues of a passenger mix, at `passengers.*`: its shape and the adult / infant rules through
   * `paxCountsValid`, and — when `capped` — the size of the party as the provider counts it (C‑6):
   * the seats are capped (`ageRules.maxPax`, else `bootstrap.limits.maxSeated`, else 9), a lap
   * infant takes none of them, and everyone together stays within `bootstrap.limits.maxTotal`
   * when the backend states one. (`paxCountsValid` alone counts lap infants against the seats.)
   * @param {unknown} passengers
   * @param {unknown} ageRules  the rules of the current cart, when known
   * @param {boolean} capped  `false` when offers priced for the party decide its size (`create`)
   * @returns {ValidationIssue[]}
   */
  function partyIssues(passengers, ageRules, capped) {
    const issues = paxCountsValid(
      /** @type {PaxCounts} */ (passengers),
      /** @type {any} */ (ageRules)
    ).filter((found) => found.code !== 'maxPassengers');
    if (capped && isObject(passengers) && issues.length === 0) {
      const limits = peek('bootstrap.limits');
      const cap = (...candidates) => candidates.find((v) => Number.isInteger(v) && v > 0);
      const maxSeated = cap(own(ageRules, 'maxPax'), own(limits, 'maxSeated'), 9);
      const maxTotal = cap(own(limits, 'maxTotal'));
      const mix = mixOf(passengers);
      const seated = mix.adults + mix.children + mix.infantsSeated;
      const everyone = seated + mix.infants;
      if (seated > maxSeated) {
        issues.push(
          issue('', 'maxPassengers', 'validation.maxPassengers', { max: maxSeated, total: seated })
        );
      } else if (maxTotal !== undefined && everyone > maxTotal) {
        issues.push(
          issue('', 'maxPassengers', 'validation.maxPassengers', { max: maxTotal, total: everyone })
        );
      }
    }
    return issues.map((found) => ({
      ...found,
      path: found.path ? `passengers.${found.path}` : 'passengers',
    }));
  }

  /**
   * Validate the parameters of `create`.
   * @param {unknown} params
   * @returns {ItineraryCreateParams}
   * @throws {ValidationError}
   */
  function createParams(params) {
    if (!isPlainObject(params)) {
      throw invalid('create() expects { offerIds, passengers?, … }', [
        issue('params', 'type', 'expected an object'),
      ]);
    }
    /** @type {ValidationIssue[]} */
    const issues = [];
    const ids = params.offerIds;
    if (!Array.isArray(ids) || ids.length === 0) {
      issues.push(issue('offerIds', 'required', 'At least one offer id is required'));
    } else {
      if (ids.length > MAX_OFFERS) {
        issues.push(
          issue('offerIds', 'too_many', `At most ${MAX_OFFERS} offers fit in an itinerary`, {
            max: MAX_OFFERS,
            actual: ids.length,
          })
        );
      }
      ids.forEach((id, i) => {
        if (str(id) === undefined) {
          issues.push(issue(`offerIds[${i}]`, 'required', 'expected a non-empty offer id'));
        } else if (ids.indexOf(id) !== i) {
          issues.push(issue(`offerIds[${i}]`, 'duplicate', 'The offer is listed twice'));
        }
      });
    }
    if (params.passengers !== undefined && params.passengers !== null) {
      // how large the party may be is for the offers to say: they were priced for it (C‑22)
      issues.push(...partyIssues(params.passengers, cartNow()?.requirements?.ageRules, false));
    }
    if (params.promoCode !== undefined && params.promoCode !== null) {
      issues.push(...runSchema(schemas.promo(), params.promoCode, { path: 'promoCode' }).issues);
    }
    for (const key of ['searchSessionId']) {
      if (params[key] !== undefined && params[key] !== null && str(params[key]) === undefined) {
        issues.push(issue(key, 'type', 'expected a non-empty string'));
      }
    }
    if (params.metadata !== undefined && params.metadata !== null) {
      if (!isPlainObject(params.metadata)) {
        issues.push(issue('metadata', 'type', 'expected an object'));
      }
    }
    if (issues.length > 0) throw invalid('The itinerary cannot be created', issues);
    return /** @type {ItineraryCreateParams} */ (params);
  }

  /** Reject a passenger mix the offers were not priced for (C‑22: it takes a new search). */
  function assertSameParty(passengers, offers) {
    if (!isObject(passengers)) return;
    const slots = slotsOf(offers);
    if (slots.length === 0) return;
    const asked = mixOf(passengers);
    const have = mixOf(countsOf(slots.map((slot) => slot.type)));
    if (Object.keys(asked).some((key) => asked[key] !== have[key])) {
      throw invalid('The offers were priced for other passengers: search again', [
        issue('passengers', 'passengers_mismatch', 'The offers are priced for another party', {
          expected: have,
          actual: asked,
        }),
      ]);
    }
  }

  /** Best‑effort `DELETE` of a cart that is being replaced or cleared. */
  function abandon(id, opts) {
    try {
      Promise.resolve(ctx.http.delete(pathOf('itinerary.clear', id), req(opts))).catch(noop);
    } catch (e) {
      ctx.logger.debug('itinerary: could not abandon the previous itinerary', { error: e });
    }
  }

  /**
   * Refuse the cart a `create` / `fromLock` got back when a newer call (or `clear`) has started
   * meanwhile: that cart is abandoned and the call rejects with `AbortError{reason:'superseded'}`.
   * @param {number} mine  generation of the call
   * @param {unknown} data  the backend's answer
   * @param {RequestOpts} [opts]
   */
  function assertCurrent(mine, data, opts) {
    if (mine === generation) return;
    const id = isObject(data) ? str(data.id) : undefined;
    if (id !== undefined) abandon(id, detached(opts));
    throw overtaken();
  }

  /**
   * Install a cart the backend has just created (`create`, `fromLock`): state, storage, timers,
   * the previous active cart abandoned, `itinerary:created`.
   * @param {Itinerary} cart
   * @param {RequestOpts} [opts]
   * @param {PriceChange} [change]
   * @returns {Itinerary}
   */
  function install(cart, opts, change) {
    const previous = cartNow();
    const stored = commit(cart, 'create');
    if (previous && previous.id !== stored.id && previous.status === 'active') {
      abandon(previous.id, detached(opts));
    }
    markPriced(stored);
    emit('itinerary:created', defined({ itinerary: stored, priceChange: change }));
    return stored;
  }

  /**
   * Run the making of a cart that replaces the current one (`create`, `fromLock`) under a new
   * generation, so that an older one still under way is dropped when it answers. `begin()` shows
   * `'loading'` while there is no cart. When the newest such call fails and there is still no
   * cart, the slice is idle again — with the error once the call had begun, and also when it
   * overtook an older call that had left `'loading'` behind — so the status never sticks.
   * @template T
   * @param {(mine: number, begin: () => void) => Promise<T>} run
   * @returns {Promise<T>}
   */
  async function replacing(run) {
    const mine = ++generation;
    let began = false;
    const begin = () => {
      began = true;
      if (cartNow() !== null) return;
      ctx.store.set(SLICE, { status: 'loading', error: null }, { action: 'itinerary/creating' });
    };
    try {
      return await run(mine, begin);
    } catch (e) {
      const stuck = slice().status === 'loading';
      if (!destroyed && mine === generation && cartNow() === null && (began || stuck)) {
        const error = began && isSdkError(e) && !(e instanceof AbortError) ? e : null;
        ctx.store.set(SLICE, { status: 'idle', error }, { action: 'itinerary/createFailed' });
      }
      throw e;
    }
  }

  /**
   * Re‑price the offer(s), create the cart, compute the traveler requirements and arm the expiry
   * timers. Replaces any active itinerary (the previous one is abandoned).
   * Effects: net `POST /v1/shopping/flight-offers/pricing`, `POST /v1/itineraries` (and a best‑effort
   * `DELETE` of the previous cart) · state `itinerary`, `ancillaries` (reset) · storage `itinerary.id`
   * · timer expiry · emit `itinerary:created`, `offer:priceChanged` (if the price moved).
   * @param {ItineraryCreateParams} params
   * @param {RequestOpts} [opts]  `meta.throwOnPriceChange` rejects instead of creating the cart
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError|OfferExpiredError|OfferUnavailableError|PriceChangedError}
   */
  async function create(params, opts) {
    assertAlive();
    const p = createParams(params);
    return replacing(async (mine, begin) => {
      const chosen = await resolveOffers(p.offerIds, 'offerIds', aside(opts));
      assertSameParty(p.passengers, chosen);
      assertCurrent(mine, undefined, opts);
      begin();
      const { result, offers } = await price('itinerary.price', chosen, aside(opts), {
        include: CART_INCLUDE,
      });
      assertCurrent(mine, undefined, opts);
      const moved = fareMoved(result, chosen, offers);
      if (moved) announcePricing(result, offers, opts);
      const body = defined({
        offerIds: offers.map((offer) => offer.id),
        offers,
        passengers: p.passengers ?? undefined,
        searchSessionId: str(p.searchSessionId) ?? str(peek('search.sessionId')),
        promoCode: str(p.promoCode)?.trim(),
        metadata: p.metadata ?? undefined,
        bookingRequirements: wireRequirements(result),
      });
      const res = await settled(
        ctx.http.post(ctx.endpoints.get('itinerary.create'), body, req(opts))
      );
      assertCurrent(mine, res.data, opts);
      const change = moved ? changeOf(result) : undefined;
      const answered = toItinerary(res.data, res.meta, {
        known: offers,
        requirements: result.requirements,
      });
      const cart =
        change && !isObject(answered.priceChange) ? { ...answered, priceChange: change } : answered;
      return install(cart, opts, change);
    });
  }

  /**
   * Load a cart by id and make it the state — unless a `create`, `fromLock` or `clear` has started
   * meanwhile, or a later load asked for another cart: the answer is then dropped.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {AbortError} `reason: 'superseded'` for an answer that was overtaken
   */
  async function load(id, opts) {
    const token = loading(id);
    let res;
    try {
      res = await settled(ctx.http.get(pathOf('itinerary.get', id), req(opts)));
    } catch (e) {
      throw failed(e, cartNow()?.id === id ? id : undefined);
    }
    if (superseded(token)) throw overtaken();
    const prev = cartNow();
    const cart = toItinerary(res.data, res.meta, {
      known: prev?.id === id ? prev.offers : [],
      prev,
    });
    if (prev && prev.id === cart.id && revives(prev, cart)) return prev;
    return commit(cart, 'get');
  }

  /**
   * The itinerary with this id (default: the current one). The current cart is answered from state
   * unless `fresh` is set (`get({ fresh: true })` reloads it); another id is loaded and becomes the
   * current cart.
   * Effects: net `GET /v1/itineraries/{id}` (fresh or miss) · state `itinerary` · storage · timer.
   * @param {string} [id]
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} without an id and without a current itinerary
   * @throws {AbortError} `reason: 'superseded'` when the cart was replaced or cleared meanwhile
   */
  async function get(id, options, opts) {
    assertAlive();
    const shorthand = isPlainObject(id) && options === undefined;
    const o = bag(shorthand ? id : options, 'options');
    const cart = cartNow();
    const wanted = shorthand || id === undefined || id === null ? cart?.id : id;
    if (str(wanted) === undefined) {
      throw invalid('An itinerary id is required', [
        issue('id', 'required', 'expected an itinerary id, or a current itinerary'),
      ]);
    }
    if (cart && cart.id === wanted && o.fresh !== true) return cart;
    return load(/** @type {string} */ (wanted), opts);
  }

  /** @returns {Itinerary|null} the current itinerary. Effects: none. */
  function current() {
    return cartNow();
  }

  /**
   * Reload the itinerary whose id is kept in storage (page reload, redirect return). Resolves
   * `null` when there is none, or when it is gone, expired, booked or abandoned (the stored id is
   * then removed). An answer that was overtaken by a `create`, `fromLock` or `clear` is dropped:
   * the call then resolves the cart that is current by then (`null` unless it is active).
   * Effects: net `GET /v1/itineraries/{id}` · state `itinerary`, `ancillaries` · timer expiry ·
   * storage remove on miss.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary|null>}
   */
  async function resume(opts) {
    assertAlive();
    const id = storedId();
    if (id === undefined) return null;
    /** Drop the stored id and the state of that cart. */
    const drop = () => {
      forget(id);
      rulesById.delete(id);
      const cart = cartNow();
      if (cart && cart.id === id) {
        disarm();
        ctx.store.batch(() => {
          resetSlice('ancillaries');
          ctx.store.reset(SLICE);
        });
      }
    };
    /** What an overtaken resume resolves: the cart that took over, when it is active. */
    const taken = () => {
      const cart = cartNow();
      return cart && cart.status === 'active' ? cart : null;
    };
    const token = loading(id);
    let res;
    try {
      res = await settled(ctx.http.get(pathOf('itinerary.resume', id), req(opts)));
    } catch (e) {
      if (e instanceof NotFoundError || e instanceof ItineraryExpiredError) {
        if (!destroyed) drop();
        return superseded(token) ? taken() : null;
      }
      throw e;
    }
    if (superseded(token)) return taken();
    const prev = cartNow();
    const cart = toItinerary(res.data, res.meta, {
      known: prev?.id === id ? prev.offers : [],
      prev,
    });
    const at = instantOf(cart.expiresAt);
    if (cart.status !== 'active' || (at !== undefined && at <= ctx.now())) {
      drop();
      return null;
    }
    return commit(cart, 'resume');
  }

  // ── offers of the cart ──

  /**
   * Price a new set of offers for the cart and send it (`PATCH /itineraries/{id}/offers`).
   * @param {Itinerary} cart
   * @param {Offer[]} next  the offers the cart should hold
   * @param {Record<string, unknown>} change  `{ op, offerId, … }` for the backend
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {AbortError} `reason: 'superseded'` when the cart was replaced while the set was priced
   */
  async function changeOffers(cart, next, change, opts) {
    const { result, offers } = await price('itinerary.price', next, aside(opts), {
      include: CART_INCLUDE,
    });
    // the cart was replaced or cleared while the new set was priced: nothing is sent for it
    if (cartNow()?.id !== cart.id) throw overtaken();
    const body = defined({
      ...change,
      offerIds: offers.map((offer) => offer.id),
      offers,
      bookingRequirements: wireRequirements(result),
    });
    const res = await forCart(cart, () =>
      ctx.http.patch(pathOf(OFFER_KEYS[change.op], cart.id), body, req(opts))
    );
    // The backend rules were made for the previous flights: they are read again on demand unless
    // the answer states them.
    noteRules(cart.id, 'server', undefined);
    noteRules(cart.id, 'pricing', result.requirements);
    const answered = answerOf(
      cart,
      res,
      (data) => ({
        offers,
        price: isObject(data.price) && isMoney(data.price.total) ? data.price : priceOf(offers),
        requirements: rulesOf(cart.id),
      }),
      { known: offers, requirements: result.requirements }
    );
    const found = fareMoved(result, next, offers) ? changeOf(result) : undefined;
    const updated = found ? { ...answered, priceChange: found } : answered;
    const stored = apply(cart, updated, 'offers');
    if (!isCurrent(stored)) return stored;
    markPriced(stored);
    // the backend holds the offers that were just priced: nothing is left for a later consent
    repriced = null;
    emit(
      'itinerary:updated',
      defined({ itinerary: stored, reason: 'offers', change: defined(change), priceChange: found })
    );
    return stored;
  }

  /** @param {unknown} offerId @returns {string} @throws {ValidationError} */
  function offerIdOf(offerId) {
    const id = str(offerId);
    if (id === undefined) {
      throw invalid('An offer id is required', [
        issue('offerId', 'required', 'expected a non-empty offer id'),
      ]);
    }
    return id;
  }

  /** @param {unknown} sliceIndex @throws {ValidationError} unless absent or a slice position */
  function assertSliceIndex(sliceIndex) {
    if (sliceIndex === undefined || sliceIndex === null) return;
    if (!Number.isInteger(sliceIndex) || /** @type {number} */ (sliceIndex) < 0) {
      throw invalid('sliceIndex must be a non-negative integer', [
        issue('sliceIndex', 'type', 'expected a non-negative integer'),
      ]);
    }
  }

  /**
   * The cart a change was started for, read again after a lookup that took a round trip.
   * @param {Itinerary} cart
   * @returns {Itinerary} the cart as it stands now
   * @throws {AbortError} `reason: 'superseded'` when it was replaced or cleared meanwhile
   * @throws {ItineraryExpiredError|ValidationError} when it can no longer be changed
   */
  function still(cart) {
    if (cartNow()?.id !== cart.id) throw overtaken();
    return activeCart();
  }

  /**
   * Position in `cart.offers` of the offer a replacement goes to: the offer of that slice (its own
   * `sliceIndex`, else the offer holding that slice of the trip), the only offer of the cart, or
   * the slice the new offer itself names.
   * @param {Itinerary} cart @param {Offer} offer @param {unknown} sliceIndex
   * @returns {number}
   * @throws {ValidationError}
   */
  function targetOf(cart, offer, sliceIndex) {
    const wanted = /** @type {number|undefined} */ (sliceIndex ?? offer.sliceIndex ?? undefined);
    if (wanted === undefined) {
      if (cart.offers.length === 1) return 0;
      throw invalid('sliceIndex is required to replace one of several offers', [
        issue('sliceIndex', 'required', 'The itinerary holds several offers'),
      ]);
    }
    const tagged = cart.offers.findIndex((o) => o.sliceIndex === wanted);
    if (tagged >= 0) return tagged;
    let seen = 0;
    for (let i = 0; i < cart.offers.length; i++) {
      seen += list(cart.offers[i].slices).length;
      if (wanted < seen) return i;
    }
    throw invalid('The itinerary has no such slice', [
      issue('sliceIndex', 'out_of_range', 'No offer of the itinerary covers this slice', {
        sliceIndex: wanted,
      }),
    ]);
  }

  /**
   * Swap one offer of the cart for another (fare family swap, another flight for a leg). The new set
   * is re‑priced (a fare that moved is recorded as `priceChange`); ancillaries of removed segments
   * are dropped by the backend.
   * Effects: net `POST /v1/shopping/flight-offers/pricing`, `PATCH /v1/itineraries/{id}/offers` ·
   * state `itinerary`, `ancillaries` · emit `itinerary:updated`.
   * @param {string} offerId
   * @param {{ sliceIndex?: number }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError|ItineraryExpiredError|OfferExpiredError|OfferUnavailableError}
   */
  async function replaceOffer(offerId, options, opts) {
    assertAlive();
    const id = offerIdOf(offerId);
    const o = bag(options, 'options');
    assertSliceIndex(o.sliceIndex);
    const known = activeCart();
    if (known.offers.some((offer) => offer.id === id)) return known;
    const [offer] = await resolveOffers([id], 'offerId', aside(opts));
    const cart = still(known);
    const at = targetOf(cart, offer, o.sliceIndex);
    const next = cart.offers.map((existing, i) => (i === at ? offer : existing));
    return changeOffers(
      cart,
      next,
      { op: 'replace', offerId: id, replaces: cart.offers[at].id, sliceIndex: o.sliceIndex },
      opts
    );
  }

  /**
   * Add an offer to the cart (a further leg on its own ticket).
   * Effects: as `replaceOffer`.
   * @param {string} offerId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} for a seventh offer or one that is in the cart already
   */
  async function addOffer(offerId, opts) {
    assertAlive();
    const id = offerIdOf(offerId);
    const cart = activeCart();
    if (cart.offers.some((offer) => offer.id === id)) {
      throw invalid('The offer is in the itinerary already', [
        issue('offerId', 'duplicate', 'The offer is in the itinerary already'),
      ]);
    }
    if (cart.offers.length >= MAX_OFFERS) {
      throw invalid(`An itinerary holds at most ${MAX_OFFERS} offers`, [
        issue('offerId', 'too_many', 'The itinerary is full', { max: MAX_OFFERS }),
      ]);
    }
    const [offer] = await resolveOffers([id], 'offerId', aside(opts));
    const now = still(cart);
    return changeOffers(now, [...now.offers, offer], { op: 'add', offerId: id }, opts);
  }

  /**
   * Remove an offer from the cart; the remaining ones are re‑priced.
   * Effects: as `replaceOffer`.
   * @param {string} offerId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} for an offer that is not in the cart, or the only one
   */
  async function removeOffer(offerId, opts) {
    assertAlive();
    const id = offerIdOf(offerId);
    const cart = activeCart();
    if (!cart.offers.some((offer) => offer.id === id)) {
      throw invalid('The offer is not in the itinerary', [
        issue('offerId', 'not_found', 'The offer is not in the itinerary'),
      ]);
    }
    if (cart.offers.length === 1) {
      throw invalid('An itinerary needs at least one offer', [
        issue('offerId', 'last_offer', 'Clear the itinerary instead of removing its only offer'),
      ]);
    }
    const next = cart.offers.filter((offer) => offer.id !== id);
    return changeOffers(cart, next, { op: 'remove', offerId: id }, opts);
  }

  /**
   * Re‑price the cart for another passenger mix. The backend runs a new search and pricing (C‑22),
   * creates the slots and keeps the travelers that still fit.
   * Effects: net `PATCH /v1/itineraries/{id}` · state `itinerary` · emit `itinerary:priceChanged`
   * when the total moved, else `itinerary:updated`.
   * @param {PaxCounts} passengers
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError|ItineraryExpiredError}
   */
  async function setPassengers(passengers, opts) {
    assertAlive();
    const cart = activeCart();
    const issues = partyIssues(passengers, cart.requirements?.ageRules, true);
    if (issues.length > 0) throw invalid('The passenger counts are not valid', issues);
    const res = await forCart(cart, () =>
      ctx.http.patch(pathOf('itinerary.setPassengers', cart.id), { passengers }, req(opts))
    );
    const before = cart.price.total;
    const stored = apply(
      cart,
      answerOf(cart, res, () => ({ passengers: clone(passengers) })),
      'setPassengers'
    );
    if (!isCurrent(stored)) return stored;
    // the backend priced the cart for the new party: an earlier pricing of this client is moot
    repriced = null;
    if (isMoney(before) && isMoney(stored.price.total) && !sameMoney(before, stored.price.total)) {
      emit('itinerary:priceChanged', {
        itinerary: stored,
        from: before,
        to: stored.price.total,
        reason: 'passengers',
      });
    } else {
      emit('itinerary:updated', { itinerary: stored, reason: 'passengers' });
    }
    return stored;
  }

  // ── price ──

  /**
   * Re‑validate the fare of the cart (booking does it before `create` / `hold`). The selected
   * ancillaries are folded into the offers (`toAdditionalServices`, each selection into the offer
   * its segment / slice belongs to) so the provider prices them too; the flights alone decide
   * whether the fare moved, and `from` / `to` are the cart totals. `changed` also stays `true`
   * while an earlier change still waits for `acceptPriceChange`. A pricing younger than 30 s made
   * with the same selection is reused unless `force` is set. `payments` (card brand / BIN) adds the
   * card fees of the provider to the answer. An answer about offers the cart no longer holds (they
   * were replaced while it was on its way) is not stored.
   * Effects: net `POST /v1/shopping/flight-offers/pricing` · state `itinerary.current.price`,
   * `itinerary.priceChange` · emit `itinerary:priceChanged` (when the fare moved).
   * @param {{ force?: boolean, payments?: PaymentInput[] }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<ItineraryRepriceResult>}
   * @throws {ItineraryExpiredError|OfferUnavailableError|ValidationError}
   */
  async function reprice(options, opts) {
    assertAlive();
    const o = bag(options, 'options');
    if (o.payments !== undefined && !Array.isArray(o.payments)) {
      throw invalid('payments must be a list', [issue('payments', 'type', 'expected an array')]);
    }
    const cart = activeCart();
    // what is priced now: a selection made while the answer is on its way is not covered by it
    const selection = selectionKey(cart);
    const fresh =
      priced !== null &&
      priced.id === cart.id &&
      ctx.now() - priced.at < REPRICE_FRESH_MS &&
      priced.selection === selection;
    if (fresh && o.force !== true && !o.payments) {
      const open = pendingOf(cart);
      return defined({ itinerary: cart, changed: Boolean(open), from: open?.from, to: open?.to });
    }
    // a selection that names a traveler is priced for the slot (the provider's traveler id, C‑23)
    const slots = slotsOfCart(cart);
    const slotOf = (passengerId) =>
      slots.some((slot) => slot.id === passengerId)
        ? undefined
        : slots.find(
            (slot) => str(slot.travelerId) !== undefined && slot.travelerId === passengerId
          );
    const selections = list(cart.ancillaries)
      .filter(isObject)
      .map((entry) => {
        const slot = str(entry.passengerId) === undefined ? undefined : slotOf(entry.passengerId);
        return slot ? { ...entry, passengerId: slot.id } : entry;
      });
    const services = catalogueServices();
    /** @type {(part: OfferPart, parts: OfferPart[]) => Record<string, any>} */
    const fold = (part, parts) => {
      // the catalogue's own offer ids only count when they are the ids of these offers
      const scoped =
        part.id !== undefined &&
        services.some(
          (service) =>
            isObject(service.meta) &&
            str(service.meta.sdkOfferId) !== undefined &&
            parts.some((p) => p.id === service.meta.sdkOfferId)
        );
      try {
        return toAdditionalServices(
          /** @type {any} */ (selectionsFor(part, parts, selections)),
          scoped ? /** @type {any} */ ({ id: part.id, raw: part.raw }) : part.raw,
          services.length > 0 ? { services } : {}
        );
      } catch (e) {
        ctx.logger.warn('itinerary: ancillaries could not be folded into the pricing', {
          error: e,
        });
        return part.raw;
      }
    };
    let outcome;
    try {
      outcome = await price('itinerary.reprice', cart.offers, opts, {
        fold,
        payments: o.payments,
      });
    } catch (e) {
      throw failed(e, cart.id);
    }
    const { result, offers } = outcome;
    const cardFees = o.payments ? result.cardFees : undefined;

    const latest = cartNow();
    const base = latest && latest.id === cart.id ? latest : cart;
    if (!sameOfferIds(list(base.offers), cart.offers)) {
      // other flights were put in the cart meanwhile: this pricing says nothing about them
      const open = pendingOf(base);
      return defined({
        itinerary: base,
        changed: Boolean(open),
        from: open?.from,
        to: open?.to,
        cardFees,
      });
    }
    const fromFlights = total(cart.offers.map(flightOnly));
    const toFlights = total(offers.map(flightOnly));
    const moved = fareMoved(result, cart.offers, offers);
    const before = base.price.total;
    /** @type {Record<string, any>} */
    const next = { ...base, offers };
    /** @type {PriceChange|undefined} */
    let change;
    if (moved) {
      const delta = minus(toFlights, fromFlights);
      const shifted = (amount, key) => {
        const diff = minus(
          total(offers.map((x) => x.price[key])),
          total(cart.offers.map((x) => x.price[key]))
        );
        return (diff && plus(amount, diff)) ?? amount;
      };
      const after = (delta && plus(before, delta)) ?? priceOf(offers)?.total ?? before;
      next.price = {
        ...base.price,
        total: after,
        base: shifted(base.price.base, 'base'),
        taxes: shifted(base.price.taxes, 'taxes'),
        perPax: shifted(base.price.perPax, 'perPax'),
      };
      // a change the user has not accepted yet keeps the price they last agreed to
      const open = pendingOf(base);
      change = { from: open ? open.from : before, to: after };
      next.priceChange = change;
    }
    const stored = apply(cart, /** @type {Itinerary} */ (/** @type {unknown} */ (next)), 'reprice');
    const waiting = pendingOf(stored);
    if (isCurrent(stored)) {
      markPriced(stored, selection);
      repriced = waiting ? { id: stored.id, offers } : null;
      if (change) {
        emit('itinerary:priceChanged', {
          itinerary: stored,
          from: change.from,
          to: change.to,
          changeReasons: result.changeReasons,
        });
      }
    }
    return defined({
      itinerary: stored,
      changed: moved || Boolean(waiting),
      from: (change ?? waiting)?.from,
      to: (change ?? waiting)?.to,
      cardFees,
    });
  }

  /**
   * Record the user's consent to the new price (booking requires it while a change is pending).
   * The backend gets the offers the change was found with (the latest pricing), so its cart is in
   * step afterwards. Nothing is sent when no change is pending or it was accepted already.
   * Effects: net `POST /v1/itineraries/{id}/price/accept` · state `itinerary.priceChange.acceptedAt`
   * · telemetry `price_change_accepted`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError|ItineraryExpiredError}
   */
  async function acceptPriceChange(opts) {
    assertAlive();
    const cart = activeCart();
    const pending = pendingOf(cart);
    if (!pending) return cart;
    const offers = repriced && repriced.id === cart.id ? repriced.offers : cart.offers;
    const body = { from: pending.from, to: pending.to, offers };
    const res = await forCart(cart, () =>
      ctx.http.post(pathOf('itinerary.acceptPriceChange', cart.id), body, req(opts))
    );
    const stamp = (data) =>
      str(isObject(data.priceChange) ? data.priceChange.acceptedAt : data.acceptedAt) ??
      iso(ctx.now());
    let next = answerOf(
      cart,
      res,
      (data) => ({
        priceChange: { from: pending.from, to: pending.to, acceptedAt: stamp(data) },
      }),
      { known: offers, consent: true }
    );
    if (!next.priceChange || !next.priceChange.acceptedAt) {
      next = {
        ...next,
        priceChange: { from: pending.from, to: pending.to, acceptedAt: iso(ctx.now()) },
      };
    }
    const stored = apply(cart, next, 'acceptPriceChange');
    if (isCurrent(stored)) repriced = null;
    try {
      ctx.telemetry.track('price_change_accepted', {
        itineraryId: cart.id,
        from: pending.from,
        to: pending.to,
      });
    } catch (e) {
      ctx.logger.debug('itinerary: telemetry failed', { error: e });
    }
    return stored;
  }

  // ── promo ──

  /**
   * The price of a cart once its promo is replaced by `promo` (none: removed), for a backend that
   * answers a promo change without the new price: the previous discount goes back on the total,
   * the new one comes off.
   * @param {Itinerary} base
   * @param {Promo} [promo]
   * @returns {PriceBreakdown}
   */
  function discounted(base, promo) {
    const { discounts: _previous, ...price } = base.price;
    const before = isObject(base.promo) ? base.promo.discount : undefined;
    const gross = plus(price.total, before) ?? price.total;
    const net = promo ? minus(gross, promo.discount) : gross;
    if (!net) return base.price;
    return promo ? { ...price, total: net, discounts: promo.discount } : { ...price, total: net };
  }

  /**
   * Apply a promo code to the cart.
   * Effects: net `POST /v1/itineraries/{id}/promo` · state `itinerary.promo`,
   * `itinerary.current.price` · emit `itinerary:promoApplied`.
   * @param {string} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} for a malformed code
   * @throws {ApiError} `PROMO_INVALID` | `PROMO_NOT_ELIGIBLE` | `PROMO_EXPIRED`
   */
  async function applyPromo(code, opts) {
    assertAlive();
    const check = runSchema(schemas.promo(), code, { path: 'code' });
    if (!check.valid) throw invalid('The promo code is not valid', check.issues);
    const cart = activeCart();
    const promoCode = String(code).trim();
    const res = await forCart(cart, () =>
      ctx.http.post(pathOf('itinerary.applyPromo', cart.id), { code: promoCode }, req(opts))
    );
    const stored = apply(
      cart,
      answerOf(cart, res, (data, base) => {
        const promo = isObject(data.promo) ? data.promo : str(data.code) ? data : undefined;
        const stated = isObject(data.price) && isMoney(data.price.total) ? data.price : undefined;
        return { promo, price: stated ?? (promo ? discounted(base, promo) : undefined) };
      }),
      'applyPromo'
    );
    if (isCurrent(stored)) {
      emit('itinerary:promoApplied', { itinerary: stored, promo: stored.promo ?? null });
    }
    return stored;
  }

  /**
   * Remove the promo of the cart. Nothing is sent when there is none.
   * Effects: net `DELETE /v1/itineraries/{id}/promo` · state `itinerary.promo`,
   * `itinerary.current.price` · emit `itinerary:promoRemoved`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   */
  async function removePromo(opts) {
    assertAlive();
    const cart = activeCart();
    const previous = slice().promo;
    if (!previous) return cart;
    const res = await forCart(cart, () =>
      ctx.http.delete(pathOf('itinerary.removePromo', cart.id), req(opts))
    );
    const next = answerOf(cart, res, (data, base) => ({
      promo: null,
      price: isObject(data.price) && isMoney(data.price.total) ? data.price : discounted(base),
    }));
    const stored = apply(cart, next, 'removePromo');
    if (isCurrent(stored)) emit('itinerary:promoRemoved', { itinerary: stored, promo: previous });
    return stored;
  }

  /**
   * Promo codes the cart is eligible for.
   * Effects: net `GET /v1/itineraries/{id}/promos`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Coupon[]>}
   */
  async function eligiblePromos(opts) {
    assertAlive();
    const cart = activeCart();
    const res = await forCart(cart, () =>
      ctx.http.get(pathOf('itinerary.eligiblePromos', cart.id), req(opts))
    );
    const data = isObject(res.data) ? res.data.items : res.data;
    return list(data).filter((coupon) => isObject(coupon) && str(coupon.code) !== undefined);
  }

  // ── travelers ──

  /**
   * Which traveler / contact fields and documents this itinerary needs: the backend rules (domestic
   * vs international, APIS, GST, age rules, name charset) merged with the booking requirements of
   * the pricing answer (C‑23). Answered from state once the backend rules were loaded.
   * Effects: net `GET /v1/itineraries/{id}/requirements` (miss or `fresh`) · state
   * `itinerary.requirements`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerRequirements>}
   */
  async function requirements(options, opts) {
    assertAlive();
    const o = bag(options, 'options');
    const cart = requireCart();
    const known = slice().requirements;
    if (known && hasServerRules(cart.id) && o.fresh !== true) return known;
    const res = await forCart(cart, () =>
      ctx.http.get(pathOf('itinerary.requirements', cart.id), req(opts))
    );
    const stated = asRequirements(res.data, cart.offers);
    if (!stated) throw malformed('traveler requirements', res.requestId);
    noteRules(cart.id, 'server', stated);
    const merged = /** @type {TravelerRequirements} */ (rulesOf(cart.id));
    const stored = apply(
      cart,
      answerOf(cart, {}, () => ({ requirements: merged })),
      'requirements'
    );
    return stored.requirements ?? merged;
  }

  /** @param {Itinerary} cart @returns {PassengerSlot[]} */
  function slotsOfCart(cart) {
    return list(cart.slots).filter((slot) => isObject(slot) && str(slot.id) !== undefined);
  }

  /**
   * Travelers with their slot filled in (`slotId`, and `type` when missing), plus every issue of
   * the list and the contact: `travelers.validateAll` when the travelers module is there, else the
   * `utils/validation` schemas with the count and slot checks.
   * @param {unknown[]} travelers
   * @param {unknown} contact
   * @param {Itinerary} cart
   * @param {TravelerRequirements|null} rules
   * @returns {{ travelers: any[], issues: ValidationIssue[] }}
   */
  function checkTravelers(travelers, contact, cart, rules) {
    const slots = slotsOfCart(cart);
    const trip = tripOf(cart);
    const assigned = assignSlots(travelers, slots);
    const prepared = travelers.map((t, i) => {
      const slot = assigned[i];
      return isObject(t) && slot ? { ...t, slotId: slot.id, type: str(t.type) ?? slot.type } : t;
    });
    const mod = sibling('travelers');
    if (mod && typeof mod.validateAll === 'function') {
      const result = mod.validateAll(
        prepared,
        contact,
        defined({
          requirements: rules ?? undefined,
          slots,
          travelDate: trip.travelDate,
          lastTravelDate: trip.lastTravelDate,
          international: trip.international,
        })
      );
      if (isObject(result) && typeof result.then === 'function') result.then(noop, noop);
      else if (isObject(result) && Array.isArray(result.issues)) {
        return { travelers: prepared, issues: result.issues };
      }
    }
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (prepared.length === 0) {
      issues.push(issue('travelers', 'required', 'validation.required'));
    } else if (slots.length > 0 && prepared.length !== slots.length) {
      issues.push(
        issue('travelers', 'travelerCount', 'validation.travelerCount', {
          expected: slots.length,
          actual: prepared.length,
        })
      );
    }
    const refDate = rules?.ageRules?.refDate === 'return' ? trip.lastTravelDate : trip.travelDate;
    prepared.forEach((t, i) => {
      const slot = assigned[i];
      if (!slot && slots.length > 0 && isObject(t)) {
        const known = slots.some((s) => s.id === t.slotId);
        issues.push(
          issue(
            `travelers[${i}].slotId`,
            known ? 'duplicate' : 'unknownSlot',
            known ? 'validation.duplicate' : 'validation.unknownSlot',
            { slotId: t.slotId }
          )
        );
      }
      // the rules of the passenger type already hold what any traveler of that type is asked for
      const type = slot?.type ?? (isObject(t) ? t.type : undefined);
      const found = runSchema(
        schemas.traveler(rules ?? undefined, type),
        t,
        defined({ path: `travelers[${i}]`, travelDate: refDate, now: ctx.now() })
      );
      issues.push(...found.issues);
    });
    issues.push(
      ...runSchema(schemas.contact(rules ?? undefined), contact, { path: 'contact' }).issues
    );
    return { travelers: prepared, issues };
  }

  /**
   * Validate the travelers and the contact against the requirements (locally), then persist them
   * to the cart. Slots are matched by `slotId`, else by order and type. With `validateOnly` the
   * outcome is resolved (`{ valid, issues }`) and nothing is persisted; otherwise travelers that do
   * not pass are rejected with a `ValidationError` carrying the same issues, before any request.
   * Effects: net `GET /v1/itineraries/{id}/requirements` (when not loaded yet), `PUT
   * /v1/itineraries/{id}/travelers` (when valid and not `validateOnly`) · state
   * `itinerary.travelers`, `itinerary.contact` · storage `travelers.drafts` (through the travelers
   * module, only if `config.persist.drafts`) · emit `itinerary:travelersSet`.
   * @param {Traveler[]} travelers
   * @param {Contact} contact
   * @param {{ validateOnly?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<ValidationResult>}
   * @throws {ValidationError} for travelers / a contact that break the requirements
   * @throws {ApiError} `NAME_MISMATCH` | `DOCUMENT_INVALID` | `DUPLICATE_TRAVELER`
   */
  async function setTravelers(travelers, contact, options, opts) {
    assertAlive();
    const o = bag(options, 'options');
    if (!Array.isArray(travelers)) {
      throw invalid('travelers must be a list', [issue('travelers', 'type', 'expected an array')]);
    }
    const known = activeCart();
    const loaded = slice().requirements && hasServerRules(known.id);
    const rules = loaded ? slice().requirements : await requirements({}, aside(opts));
    // the rules took a round trip: the cart may have been replaced or have expired meanwhile
    const cart = loaded ? known : still(known);
    const checked = checkTravelers(travelers, contact, cart, rules);
    if (o.validateOnly === true) {
      return { valid: checked.issues.length === 0, issues: checked.issues };
    }
    if (checked.issues.length > 0) {
      throw invalid('The traveler details are not valid', checked.issues);
    }
    const body = { travelers: checked.travelers, contact };
    const res = await forCart(cart, () =>
      ctx.http.put(pathOf('itinerary.setTravelers', cart.id), body, req(opts))
    );
    const stored = apply(
      cart,
      answerOf(cart, res, (data, base) => {
        // what the caller handed in is copied: the state never shares objects with a form model
        const saved = Array.isArray(data.travelers) ? data.travelers : clone(checked.travelers);
        return {
          travelers: saved,
          contact: isObject(data.contact) ? data.contact : clone(contact),
          slots: Array.isArray(data.slots)
            ? data.slots
            : list(base.slots).map((slot) => {
                const owner = saved.find((t) => isObject(t) && t.slotId === slot.id);
                return owner && str(owner.id) ? { ...slot, travelerId: owner.id } : slot;
              }),
        };
      }),
      'setTravelers'
    );
    if (isCurrent(stored)) {
      saveDrafts(checked.travelers);
      emit('itinerary:travelersSet', {
        itinerary: stored,
        travelerCount: list(stored.travelers).length,
      });
    }
    return { valid: true, issues: [] };
  }

  /** Hand the travelers to the drafts of the travelers module (it never persists documents). */
  function saveDrafts(travelers) {
    if (!isObject(ctx.config.persist) || ctx.config.persist.drafts !== true) return;
    const mod = sibling('travelers');
    const drafts = mod && isObject(mod.drafts) ? mod.drafts : undefined;
    if (!drafts || typeof drafts.save !== 'function') return;
    for (const traveler of travelers) {
      if (!isObject(traveler) || str(traveler.slotId) === undefined) continue;
      try {
        drafts.save(traveler.slotId, traveler);
      } catch (e) {
        ctx.logger.warn('itinerary: a traveler draft could not be saved', { error: e });
      }
    }
  }

  /**
   * Change the contact (e‑mail, phone, GST, emergency contact) alone.
   * Effects: net `PATCH /v1/itineraries/{id}/contact` · state `itinerary.contact`.
   * @param {Contact} contact
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} for a contact that breaks the requirements
   */
  async function setContact(contact, opts) {
    assertAlive();
    const cart = activeCart();
    const check = runSchema(schemas.contact(slice().requirements ?? undefined), contact, {
      path: 'contact',
    });
    if (!check.valid) throw invalid('The contact details are not valid', check.issues);
    const res = await forCart(cart, () =>
      ctx.http.patch(pathOf('itinerary.setContact', cart.id), { contact }, req(opts))
    );
    return apply(
      cart,
      answerOf(cart, res, (data) => ({
        contact: isObject(data.contact) ? data.contact : clone(contact),
      })),
      'setContact'
    );
  }

  /** @returns {Traveler[]} the travelers set on the cart. Effects: none. */
  function travelers() {
    return list(slice().travelers).slice();
  }

  /** @returns {Contact|null} the contact set on the cart. Effects: none. */
  function contact() {
    return slice().contact ?? null;
  }

  /** @returns {PassengerSlot[]} the passenger slots of the cart. Effects: none. */
  function slots() {
    const cart = cartNow();
    return cart ? slotsOfCart(cart).slice() : [];
  }

  /**
   * Attach host data (campaign, affiliate id, remarks) that is carried to the booking.
   * Effects: net `PATCH /v1/itineraries/{id}` · state `itinerary.current`.
   * @param {Record<string, unknown>} meta
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} when `meta` is not a plain object
   */
  async function setMetadata(meta, opts) {
    assertAlive();
    if (!isPlainObject(meta)) {
      throw invalid('metadata must be an object', [issue('meta', 'type', 'expected an object')]);
    }
    const cart = activeCart();
    const res = await forCart(cart, () =>
      ctx.http.patch(pathOf('itinerary.setMetadata', cart.id), { metadata: meta }, req(opts))
    );
    return apply(
      cart,
      answerOf(cart, res, (data, base) => ({
        metadata: isObject(data.metadata) ? data.metadata : { ...base.metadata, ...clone(meta) },
      })),
      'setMetadata'
    );
  }

  // ── read side ──

  /** The selections of the cart, falling back to the ancillaries slice while they are not on it. */
  function selectionsOf(cart) {
    const mine = list(cart.ancillaries).filter(isObject);
    if (mine.length > 0) return mine;
    const context = peek('ancillaries.context');
    if (isObject(context) && context.id !== cart.id) return [];
    return list(peek('ancillaries.selected')).filter(isObject);
  }

  /** Currency of an empty breakdown. */
  function fallbackCurrency() {
    return str(peek('prefs.currency')) ?? str(ctx.config.currency) ?? NO_CURRENCY;
  }

  /**
   * What the cart costs, line by line: flights + ancillaries + insurance + protections − promo +
   * fees, from state. The total is the one the backend last stated (it re‑prices the cart on every
   * change); selections it does not include yet are added. `perPax: true` divides every amount by
   * the number of paying passengers. Without a cart every amount is zero. Effects: none.
   * @param {{ perPax?: boolean }} [options]
   * @returns {PriceBreakdown}
   */
  function priceBreakdown(options) {
    const o = isPlainObject(options) ? options : {};
    const cart = cartNow();
    if (!cart || !isObject(cart.price) || !isMoney(cart.price.total)) {
      const zero = zeroIn(fallbackCurrency());
      return { total: zero, base: zero, taxes: zero, fees: zero, perPax: zero, items: [] };
    }
    const price = cart.price;
    const zero = zeroIn(price.total.currency);
    const selections = selectionsOf(cart);
    const sumOf = (pick) =>
      selections.filter(pick).reduce((acc, s) => plus(acc, s.price) ?? acc, zero);
    const insurance = sumOf((s) => s.type === 'insurance');
    const protections = sumOf((s) => s.type === 'protection');
    const extras = sumOf((s) => s.type !== 'insurance' && s.type !== 'protection');
    const selected = plus(plus(extras, insurance), protections) ?? zero;
    const included = isMoney(price.ancillaries) || !nonZero(selected);
    const sum = included ? price.total : (plus(price.total, selected) ?? price.total);
    const discount = [cart.promo?.discount, price.discounts].find(nonZero) ?? zero;
    const fees = isMoney(price.fees) ? price.fees : zero;
    const flights =
      minus(plus(minus(sum, selected), discount), fees.currency === zero.currency ? fees : zero) ??
      sum;
    let paying = 1;
    if (o.perPax === true) {
      const counts = mixOf(isObject(cart.passengers) ? cart.passengers : {});
      paying = Math.max(1, counts.adults + counts.children + counts.infantsSeated);
    }
    const share = (amount) => {
      if (paying === 1 || !isMoney(amount)) return amount;
      try {
        return pricePerPax(amount, { adults: paying, children: 0, infants: 0 });
      } catch {
        return amount;
      }
    };
    /** @type {{ code: string, label: string, amount: Money }[]} */
    const items = [
      {
        code: 'flights',
        label: say('itinerary.breakdown.flights', 'Flights'),
        amount: share(flights),
      },
    ];
    const line = (code, fallback, amount, negative = false) => {
      if (!nonZero(amount)) return;
      const shared = share(amount);
      items.push({
        code,
        label: say(`itinerary.breakdown.${code}`, fallback),
        amount: negative ? negate(shared) : shared,
      });
    };
    line('ancillaries', 'Extras', extras);
    line('insurance', 'Insurance', insurance);
    line('protections', 'Protections', protections);
    line('fees', 'Fees', fees);
    line('promo', 'Promo discount', discount, true);
    /** @type {PriceBreakdown} */
    const out = {
      total: share(sum),
      base: share(isMoney(price.base) ? price.base : flights),
      taxes: share(isMoney(price.taxes) ? price.taxes : zero),
      fees: share(fees),
      perPax: o.perPax === true ? share(sum) : isMoney(price.perPax) ? price.perPax : share(sum),
      items,
    };
    if (nonZero(discount)) out.discounts = share(discount);
    const ancillaries = nonZero(selected) ? selected : price.ancillaries;
    if (nonZero(ancillaries)) out.ancillaries = share(ancillaries);
    return out;
  }

  /** Seat conflicts of a selection (used when the ancillaries module is not there). */
  function seatIssues(cart) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const seats = selectionsOf(cart).filter((s) => s.type === 'seat');
    const taken = new Map();
    const seated = new Map();
    const lapInfants = new Set(
      slotsOfCart(cart)
        .filter((slot) => slot.type === 'INF')
        .flatMap((slot) => [slot.id, slot.travelerId].filter(Boolean))
    );
    seats.forEach((seat, i) => {
      const path = `ancillaries[${i}]`;
      const place = `${seat.segmentId}|${String(seat.detail ?? seat.serviceId).toUpperCase()}`;
      const who = `${seat.segmentId}|${seat.passengerId}`;
      if (taken.has(place) && taken.get(place) !== seat.passengerId) {
        issues.push(issue(path, 'seat_conflict', 'Two travelers hold the same seat'));
      } else taken.set(place, seat.passengerId);
      if (seated.has(who)) {
        issues.push(issue(path, 'seat_duplicate', 'A traveler holds two seats on one flight'));
      } else seated.set(who, i);
      if (lapInfants.has(seat.passengerId)) {
        issues.push(issue(path, 'seat_lap_infant', 'A lap infant cannot hold a seat'));
      }
    });
    return issues;
  }

  /**
   * Pre‑booking gate: an active, unexpired cart; every slot filled by a valid traveler and a valid
   * contact; an insurance decision where one is required and no conflicting selection (the
   * ancillaries module's own `validate()` when it is there); no price change waiting for consent;
   * and — when `consents` are handed in — the terms and fare rules accepted. Effects: none.
   * @param {{ consents?: { terms?: string, fareRules?: boolean } }} [options]
   * @returns {ValidationResult}
   */
  function validate(options) {
    const o = isPlainObject(options) ? options : {};
    /** @type {ValidationIssue[]} */
    const issues = [];
    const done = () => ({ valid: issues.length === 0, issues });
    const cart = cartNow();
    if (!cart) {
      issues.push(issue('itinerary', 'required', 'There is no itinerary'));
      return done();
    }
    const at = instantOf(cart.expiresAt);
    if (cart.status === 'expired' || (at !== undefined && at <= ctx.now())) {
      issues.push(issue('itinerary', 'expired', 'The itinerary has expired'));
    } else if (cart.status !== 'active') {
      issues.push(
        issue('itinerary', 'not_active', `The itinerary is ${cart.status}`, { status: cart.status })
      );
    }
    const state = slice();
    if (list(state.travelers).length === 0) {
      issues.push(issue('travelers', 'required', 'The travelers are missing'));
      if (!state.contact) issues.push(issue('contact', 'required', 'The contact is missing'));
    } else {
      try {
        issues.push(
          ...checkTravelers(list(state.travelers), state.contact, cart, state.requirements).issues
        );
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        issues.push(
          ...(e.issues.length > 0 ? e.issues : [issue('travelers', 'invalid', e.message)])
        );
      }
    }
    const ancillaries = sibling('ancillaries');
    let delegated = false;
    if (ancillaries && typeof ancillaries.validate === 'function') {
      try {
        const result = ancillaries.validate();
        if (isObject(result) && Array.isArray(result.issues)) {
          delegated = true;
          issues.push(...result.issues);
        } else if (isObject(result) && typeof result.then === 'function') result.then(noop, noop);
      } catch (e) {
        ctx.logger.warn('itinerary: ancillaries.validate() failed', { error: e });
      }
    }
    if (!delegated) {
      const insurance = peek('ancillaries.insurance');
      if (isObject(insurance) && insurance.required === true && insurance.decision === 'pending') {
        issues.push(
          issue('ancillaries.insurance', 'decision_required', 'Accept or decline the insurance')
        );
      }
      issues.push(...seatIssues(cart));
    }
    if (state.priceChange && !state.priceChange.acceptedAt) {
      issues.push(
        issue('priceChange', 'price_change_pending', 'The new price has not been accepted', {
          from: state.priceChange.from,
          to: state.priceChange.to,
        })
      );
    }
    if (isPlainObject(o.consents)) {
      if (str(o.consents.terms) === undefined) {
        issues.push(issue('consents.terms', 'required', 'The terms have not been accepted'));
      }
      if (o.consents.fareRules !== true) {
        issues.push(issue('consents.fareRules', 'required', 'The fare rules were not accepted'));
      }
    }
    return done();
  }

  /**
   * When the cart expires and how long is left (never negative); `null` without a cart or a
   * deadline. Effects: none.
   * @returns {{ expiresAt: DateTime, remainingMs: number }|null}
   */
  function expiry() {
    const cart = cartNow();
    const at = cart ? instantOf(cart.expiresAt) : undefined;
    if (!cart || at === undefined) return null;
    return { expiresAt: cart.expiresAt, remainingMs: Math.max(0, at - ctx.now()) };
  }

  /**
   * Ask the backend for a fresh hold on the cart, when it allows one. A second call while one is
   * under way shares its request (an extension is not used up twice by a double click).
   * Effects: net `POST /v1/itineraries/{id}/extend` · state `itinerary.expiresAt` · timer re‑arm.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} without a cart, or for a booked / abandoned one (before any request)
   * @throws {ItineraryExpiredError} when it can no longer be extended
   */
  async function extend(opts) {
    assertAlive();
    const cart = requireCart();
    if (cart.status !== 'active' && cart.status !== 'expired') {
      throw invalid(`The itinerary is ${cart.status}`, [
        issue('itinerary', 'not_active', `The itinerary is ${cart.status}`, {
          status: cart.status,
        }),
      ]);
    }
    return shared(`extend|${cart.id}`, async () => {
      const res = await forCart(cart, () =>
        ctx.http.post(pathOf('itinerary.extend', cart.id), undefined, req(opts))
      );
      const next = answerOf(cart, res, (data, base) => {
        const expiresAt =
          str(data.expiresAt) ?? str(isObject(res.meta) ? res.meta.expiresAt : undefined);
        const alive =
          expiresAt !== undefined && /** @type {number} */ (instantOf(expiresAt)) > ctx.now();
        return { expiresAt: expiresAt ?? base.expiresAt, status: alive ? 'active' : base.status };
      });
      return apply(cart, next, 'extend');
    });
  }

  // ── price lock ──

  /**
   * Fare‑freeze products of the cart.
   * Effects: net `GET /v1/itineraries/{id}/price-lock`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<PriceLockOption[]>}
   */
  async function lockOptions(opts) {
    assertAlive();
    const cart = activeCart();
    const res = await forCart(cart, () =>
      ctx.http.get(pathOf('itinerary.lockOptions', cart.id), req(opts))
    );
    const data = isObject(res.data) ? res.data.items : res.data;
    return list(data).filter((option) => isObject(option) && str(option.id) !== undefined);
  }

  /**
   * Lock the price of the cart: the backend creates a `Booking{type:'price_lock'}` whose fee is
   * paid through the normal payments flow. The request is not idempotent and is never retried
   * (pass `opts.idempotencyKey` to make it so); a second call for the same option while one is
   * under way shares its request, so a double click does not buy two locks.
   * Effects: net `POST /v1/itineraries/{id}/price-lock` · state `itinerary.lockId`,
   * `booking.current` (when the booking module registered its slice) · emit `itinerary:locked`,
   * `booking:created`.
   * @param {string} optionId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Booking>}
   * @throws {ValidationError|ItineraryExpiredError}
   */
  async function lock(optionId, opts) {
    assertAlive();
    const id = str(optionId);
    if (id === undefined) {
      throw invalid('A price-lock option id is required', [
        issue('optionId', 'required', 'expected a non-empty option id'),
      ]);
    }
    const cart = activeCart();
    return shared(`lock|${cart.id}|${id}`, async () => {
      const res = await forCart(cart, () =>
        ctx.http.post(pathOf('itinerary.lock', cart.id), { optionId: id }, req(opts))
      );
      const booking = /** @type {Booking & Record<string, any>} */ (res.data);
      if (!isObject(booking) || str(booking.id) === undefined) {
        throw malformed('a price-lock booking', res.requestId);
      }
      const lockId =
        str(booking.lockId) ??
        str(isObject(booking.metadata) ? booking.metadata.lockId : undefined) ??
        booking.id;
      const stored = apply(
        cart,
        answerOf(cart, {}, () => ({ lockId })),
        'lock'
      );
      // the cart was replaced or cleared meanwhile: the booking is answered, the checkout state of
      // the cart that took over is left alone
      if (!isCurrent(stored)) return booking;
      if (ctx.store.hasSlice('booking')) {
        ctx.store.set(
          'booking',
          (s) => ({
            ...(isObject(s) ? s : {}),
            current: booking,
            status: booking.status,
            error: null,
          }),
          { action: 'itinerary/lock' }
        );
      }
      emit('itinerary:locked', { itinerary: stored, lockId, booking });
      emit('booking:created', { booking });
      return booking;
    });
  }

  /**
   * Resume a locked fare into a fresh itinerary (the price is capped per the lock terms). It
   * replaces the current cart.
   * Effects: net `POST /v1/price-locks/{id}/itinerary` · state `itinerary`, `ancillaries` (reset) ·
   * storage `itinerary.id` · timer expiry · emit `itinerary:created`.
   * @param {string} lockId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Itinerary>}
   * @throws {ValidationError} without a lock id
   */
  async function fromLock(lockId, opts) {
    assertAlive();
    const id = str(lockId);
    if (id === undefined) {
      throw invalid('A price-lock id is required', [
        issue('lockId', 'required', 'expected a non-empty lock id'),
      ]);
    }
    return replacing(async (mine) => {
      const res = await settled(
        ctx.http.post(pathOf('itinerary.fromLock', id), undefined, req(opts))
      );
      assertCurrent(mine, res.data, opts);
      const answered = toItinerary(res.data, res.meta, {});
      const cart = str(answered.lockId) ? answered : { ...answered, lockId: id };
      return install(cart, opts);
    });
  }

  // ── summary / hold policy ──

  /** @param {Record<string, any>[]} slices @returns {string} `DEL → BOM → DEL` (`''` without legs) */
  function routeOf(slices) {
    if (slices.length === 0) return '';
    try {
      return formatRoute({ slices });
    } catch {
      const code = (place) => (isObject(place) ? (str(place.code) ?? '') : '');
      return slices.map((s) => `${code(s.origin)} → ${code(s.destination)}`).join(', ');
    }
  }

  /** @param {PaxCounts} counts @returns {string} `2 adults, 1 child` in the client's language */
  function paxTextOf(counts) {
    try {
      return formatPaxSummary(counts, ctx.i18n.t);
    } catch {
      return '';
    }
  }

  /**
   * Compact view model of the cart for a summary panel: route, dates, passengers, the price per
   * passenger and in total, the countdown and the lines of `priceBreakdown()`. Effects: none.
   * @returns {ItinerarySummary}
   */
  function summary() {
    const cart = cartNow();
    const breakdown = priceBreakdown();
    if (!cart) {
      return {
        id: null,
        status: slice().status,
        route: '',
        slices: [],
        dates: null,
        pax: { counts: { adults: 0, children: 0, infants: 0 }, total: 0, text: '' },
        perPax: breakdown.perPax,
        total: breakdown.total,
        countdown: null,
        items: [],
        promo: null,
      };
    }
    const trip = tripOf(cart);
    const code = (place) => (isObject(place) ? (str(place.code) ?? '') : '');
    const counts = isObject(cart.passengers) ? cart.passengers : countsOf([]);
    const first = dateOf(trip.slices[0]?.departureAt);
    const last = dateOf(trip.slices[trip.slices.length - 1]?.departureAt);
    const deadline = expiry();
    return {
      id: cart.id,
      status: slice().status,
      route: routeOf(trip.slices),
      slices: trip.slices.map(
        (s) =>
          /** @type {ItinerarySummarySlice} */ (
            defined({
              id: s.id,
              origin: code(s.origin),
              destination: code(s.destination),
              departureAt: s.departureAt,
              arrivalAt: s.arrivalAt,
              stops: num(s.stops) ?? Math.max(0, list(s.segments).length - 1),
              durationMinutes: num(s.durationMinutes) ?? 0,
              carrier: str(list(s.segments)[0]?.marketingCarrier?.code),
            })
          )
      ),
      dates: first
        ? defined({ out: first, back: trip.slices.length > 1 ? last : undefined })
        : null,
      pax: {
        counts,
        total: slotsOfCart(cart).length || Object.values(mixOf(counts)).reduce((a, b) => a + b, 0),
        text: paxTextOf(counts),
      },
      perPax: breakdown.perPax,
      total: breakdown.total,
      countdown: deadline
        ? {
            ...deadline,
            expiring: deadline.remainingMs <= EXPIRING_LEAD_MS,
            expired: deadline.remainingMs <= 0 || cart.status === 'expired',
          }
        : null,
      items: breakdown.items ?? [],
      promo: slice().promo,
    };
  }

  /**
   * Hold policy of the cart: the policies of its offers merged, the most restrictive winning — a
   * hold is allowed when every offer allows one, the free window ends with the earliest one (and
   * never after the last ticketing date), only the paid options every offer has are kept (with the
   * highest fee and the earliest deadline). `null` without a cart. Effects: none.
   * @returns {HoldPolicy|null}
   */
  function holdPolicy() {
    const cart = cartNow();
    if (!cart || cart.offers.length === 0) return null;
    const policies = cart.offers.map(holdOf);
    const allowed = policies.every((policy) => policy.allowed === true);
    /** @type {HoldPolicy & { cardRequired?: boolean }} */
    const merged = { allowed, options: [] };
    const notes = [...new Set(policies.map((policy) => str(policy.note)).filter(Boolean))];
    if (policies.some((policy) => policy.cardRequired)) {
      merged.cardRequired = true;
      if (notes.length === 0) notes.push('payment_card_required');
    }
    if (notes.length > 0) merged.note = notes.join(' · ');
    if (!allowed) return merged;
    const windows = policies.map((policy) => ({
      value: policy.freeUntil,
      at: instantOf(policy.freeUntil),
    }));
    if (windows.every((w) => w.at !== undefined)) {
      let freeUntil = windows.sort((a, b) => a.at - b.at)[0].value;
      const limit = policies
        .map((policy) => policy.lastTicketingDate)
        .filter(Boolean)
        .sort()[0];
      if (limit && String(freeUntil).slice(0, 10) > limit) {
        // the end of the last ticketing day on the clock `freeUntil` is written in: its offset is
        // kept, and a time without one (office time, zone unknown) is not turned into UTC
        const offset = /(Z|[+-]\d{2}:?\d{2})$/.exec(String(freeUntil));
        freeUntil = `${limit}T23:59:59${offset ? offset[1] : ''}`;
      }
      merged.freeUntil = freeUntil;
    }
    const [head, ...rest] = policies;
    merged.options = head.options
      .filter((option) => rest.every((p) => p.options.some((other) => other.id === option.id)))
      .map((option) => {
        /** @type {HoldOption} */
        let out = option;
        for (const policy of rest) {
          const other = policy.options.find((candidate) => candidate.id === option.id);
          if (!other) continue;
          const dearer = isMoney(other.fee) && isMoney(out.fee) && !sameMoney(other.fee, out.fee);
          if (dearer && compareSafe(other.fee, out.fee) > 0) out = { ...out, fee: other.fee };
          const mine = instantOf(out.holdUntil);
          const theirs = instantOf(other.holdUntil);
          if (theirs !== undefined && (mine === undefined || theirs < mine)) {
            out = { ...out, holdUntil: other.holdUntil };
          }
        }
        return out;
      });
    return merged;
  }

  /** `compare` that reads mixed currencies as equal. */
  function compareSafe(a, b) {
    try {
      return compare(a, b);
    } catch {
      return 0;
    }
  }

  // ── clear / destroy ──

  /**
   * Drop the cart: the slices of the checkout are reset, the stored id and the timers go, and —
   * with `abandon` (the default) — an active cart is deleted on the backend, best effort.
   * Effects: net `DELETE /v1/itineraries/{id}` (best effort) · state `itinerary`, `ancillaries`,
   * `booking` reset · storage remove · timer clear · emit `itinerary:cleared`.
   * @param {{ abandon?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {void}
   */
  function clear(options, opts) {
    if (destroyed) return;
    const o = isPlainObject(options) ? options : {};
    const cart = cartNow();
    const abandoned = Boolean(cart) && o.abandon !== false && cart.status === 'active';
    generation += 1;
    disarm();
    announced = '';
    rulesById.clear();
    priced = null;
    repriced = null;
    lastLoad = null;
    if (cart && abandoned) abandon(cart.id, opts);
    ctx.store.batch(() => {
      ctx.store.reset(SLICE);
      resetSlice('ancillaries');
      resetSlice('booking');
    });
    forget();
    emit('itinerary:cleared', defined({ itineraryId: cart ? cart.id : undefined, abandoned }));
  }

  /** @returns {string|null} the signed‑in user's id (`''` when unknown), `null` for a guest or nobody */
  function sessionKey() {
    try {
      const auth = ctx.auth;
      if (!auth || typeof auth.isAuthenticated !== 'function' || !auth.isAuthenticated()) {
        return null;
      }
      const user = typeof auth.getUser === 'function' ? auth.getUser() : null;
      return (isObject(user) && str(user.id)) || '';
    } catch {
      return null;
    }
  }

  /** The account the cart was last seen with (`null`: a guest or nobody). */
  let owner = sessionKey();

  /**
   * The session changed. A sign‑out, or the arrival of another known account than the one the cart
   * was made under, ends the cart on this client: it carries the previous customer's travelers and
   * contact and must not stay on screen, in memory or resumable from storage for whoever comes
   * next (the backend cart is left to its owner and its deadline: nothing is deleted with someone
   * else's session). A guest who signs in keeps the cart, and so does a session that merely
   * expired. Effects: as `clear({ abandon: false })`, when there is anything to drop.
   * @param {{ type?: string }} [event]
   */
  function onSessionChange(event) {
    if (destroyed) return;
    const type = isObject(event) ? event.type : undefined;
    const next = sessionKey();
    const signedOut = type === 'auth:logout';
    const stranger = Boolean(owner) && Boolean(next) && next !== owner;
    if (signedOut) owner = null;
    else if (next) owner = next;
    if (!signedOut && !stranger) return;
    const idle = cartNow() === null && slice().status !== 'loading' && storedId() === undefined;
    if (!idle) clear({ abandon: false });
  }

  /**
   * Stop the module: clear its timers, drop its session listener, abort its in‑flight requests and
   * refuse further changes (network functions then reject with `AbortError{reason:'destroyed'}`).
   * The slice and the stored id are left alone, so a later client can `resume()`.
   * Effects: timer clear · listener removed · net abort.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    disarm();
    for (const handle of [...timers]) cancel(handle);
    underWay.clear();
    try {
      offSession();
    } catch (e) {
      ctx.logger.debug('itinerary: unsubscribe failed', { error: e });
    }
    try {
      // a cart that was being made will never arrive: the slice does not keep saying it loads
      if (slice().status === 'loading') {
        ctx.store.set(SLICE, { status: 'idle' }, { action: 'itinerary/destroyed' });
      }
      ctx.http.abort(TAG, 'destroyed');
    } catch {
      // the client may already be torn down
    }
  }

  const offSession = ctx.events.on(['auth:login', 'auth:logout', 'auth:expired'], onSessionChange);

  /** @type {Record<string, any>} */
  const api = {
    create,
    get,
    current,
    resume,
    replaceOffer,
    addOffer,
    removeOffer,
    setPassengers,
    reprice,
    acceptPriceChange,
    applyPromo,
    removePromo,
    eligiblePromos,
    requirements,
    setTravelers,
    setContact,
    travelers,
    contact,
    slots,
    setMetadata,
    priceBreakdown,
    validate,
    expiry,
    extend,
    lockOptions,
    lock,
    fromLock,
    summary,
    holdPolicy,
    clear,
    destroy,
  };
  /** @param {string} key @returns {boolean} whether the access policy names this very function */
  function hasOwnRule(key) {
    try {
      const policy = ctx.access.policy();
      return isObject(policy) && own(policy.rules, key) !== undefined;
    } catch {
      return false;
    }
  }

  const guarded = ctx.access.wrap(SLICE, api);
  for (const name of UNGUARDED) {
    const gated = guarded[name];
    const direct = api[name];
    /** @this {unknown} @param {...any} args */
    guarded[name] = function opened(...args) {
      return hasOwnRule(`${SLICE}.${name}`) ? gated.apply(this, args) : direct.apply(this, args);
    };
  }
  return /** @type {ItineraryApi} */ (guarded);
}
