/**
 * MSW handlers for the OTA itinerary (cart) backend (docs/api/06-itinerary.md §1,
 * docs/BACKEND-MAPPING.md §2.4, C‑22 / C‑23; every route is backend‑defined, none is
 * Amadeus‑shaped — the pricing route the module calls first belongs to the offers handlers).
 * `createHandlers(options)` returns the handlers of one stateful, in‑memory backend that owns
 * everything under `/v1/itineraries` except the ancillaries sub‑paths, plus `/v1/price-locks`:
 *
 * - **create** (`POST /v1/itineraries`) keeps the priced offers the client sends (`offers`, SDK
 *   `Offer`s carrying their raw `FlightOffer`; without them the cart holds the offer of
 *   `pricing.json` under the first of `offerIds`) and answers `201` with the cart: id from
 *   `db.nextId('itn')`, `expiresAt` 20 minutes ahead, the price of the offers, one slot per
 *   provider traveler, the requirements fixture (documents become mandatory for an international
 *   trip) and the `bookingRequirements` the client handed over, kept verbatim.
 * - **get / delete / patch** read the cart, abandon it (`204`, status `abandoned`), or change the
 *   passenger mix (new slots, travelers that still fit are kept, the fare is re‑computed from the
 *   per‑type unit prices) and the host metadata.
 * - **offers** (`PATCH …/offers`) takes the new priced set (`offers`) or removes one by id.
 * - **promo**: `SAVE10` takes 10 % off the flights, `FLAT500` a flat 500; `EXPIRED` answers `422
 *   PROMO_EXPIRED`, `MEMBERS15` `422 PROMO_NOT_ELIGIBLE`, anything else (`BAD`) `422 PROMO_INVALID`
 *   (`options.promos` replaces the table). `GET …/promos` lists the coupons of the fixture.
 * - **requirements**, **travelers** (`PUT` echoes them with ids and fills the slots), **contact**,
 *   **price/accept** (consent record; takes the newly priced offers), **extend** (10 more minutes,
 *   at most `maxExtensions` times).
 * - **price lock**: options, `POST …/price-lock` creates a `Booking{type:'price_lock'}` owing the
 *   fee, `POST /v1/price-locks/{id}/itinerary` turns the lock into a fresh cart at the locked price.
 *
 * State: carts live in `db.collection('itineraries')` as plain `Itinerary` records (flights total,
 * promo applied) — the booking and ancillaries handlers of a shared db read them there; the answer
 * adds the selections of `db.collection('selections')` (read only; those of segments the cart no
 * longer has are left out) and their total. Private bookkeeping sits in `itinerary.carts`, the
 * locks in `itinerary.locks`.
 *
 * Error scenarios (RFC 9457 `application/problem+json`): an unknown id or `itn_missing` answers
 * `404 NOT_FOUND`; a cart past its deadline, the id `itn_expired`, or any cart when
 * `options.expired` is `true` / lists its id answers `410 ITINERARY_EXPIRED` (the option that
 * serves an expired cart); a booked or abandoned cart refuses changes with `409 CONFLICT`; a fourth
 * extension `409 EXTEND_NOT_ALLOWED`; travelers named `MISMATCH` `422 NAME_MISMATCH`, a document
 * numbered `INVALID` `422 DOCUMENT_INVALID`, the same person twice `422 DUPLICATE_TRAVELER`; a
 * malformed body (an offer without a usable price or slices included) `422 VALIDATION_FAILED` with
 * `errors[]`, and a route that fails on its own `500 INTERNAL_ERROR` — a problem document either
 * way, never a raw exception; lock `lock_missing` `404`, `lock_expired` (or a lock past its window)
 * `410 PRICE_LOCK_EXPIRED`; an offer id ending `-expired` / `-soldout` at create `410
 * OFFER_EXPIRED` / `410 OFFER_UNAVAILABLE`. `options.scenarios.<route>` or the
 * request header `X-Mock-Scenario` selects `error` (500) on any route, `expired` on any cart route
 * and, at create, `offer_expired` · `offer_unavailable` · `price_changed` (409 with `from` / `to`).
 * Without `Authorization` / `X-Guest-Token` every route answers `401 UNAUTHENTICATED`
 * (`options.requireAuth`). Dev / test only: it prices nothing for real, keeps no module‑level
 * mutable state and must never be imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { ValidationError } from '../../errors/index.js';
import { fromPricingResponse } from '../../adapters/amadeus/pricing.js';
import { add, compare, money, multiply, subtract } from '../../utils/money.js';
import { createMockDb, isMockDb } from '../db.js';
import pricingFixture from '../fixtures/amadeus/pricing.json';
import requirementsFixture from '../fixtures/itinerary/requirements.json';
import promosFixture from '../fixtures/itinerary/promos.json';
import lockOptionsFixture from '../fixtures/itinerary/price-lock-options.json';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').Offer} Offer */
/** @typedef {import('../../types.js').Itinerary} Itinerary */
/** @typedef {import('../../types.js').PassengerSlot} PassengerSlot */
/** @typedef {import('../../types.js').PaxCounts} PaxCounts */
/** @typedef {import('../../types.js').PriceBreakdown} PriceBreakdown */
/** @typedef {import('../../types.js').Promo} Promo */
/** @typedef {import('../../types.js').Coupon} Coupon */
/** @typedef {import('../../types.js').TravelerRequirements} TravelerRequirements */
/** @typedef {import('../../types.js').PriceLockOption} PriceLockOption */
/** @typedef {import('../../types.js').SelectedAncillary} SelectedAncillary */

/**
 * One promo code of the mock: a percentage of the flights or a flat amount (in the currency of the
 * cart), or a code that is refused (`expired`, `notEligible`).
 * @typedef {Object} MockPromo
 * @property {string} [label]
 * @property {number} [percent]
 * @property {string} [amount]  flat discount, a plain decimal
 * @property {boolean} [expired]  answers `422 PROMO_EXPIRED`
 * @property {boolean} [notEligible]  answers `422 PROMO_NOT_ELIGIBLE`
 * @property {string} [conditions]
 */

/**
 * Options of `createHandlers`.
 * @typedef {Object} ItineraryMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`).
 * @property {boolean} [requireAuth]  Answer `401` without an `Authorization` or `X-Guest-Token`
 *   header (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private one).
 * @property {number} [ttlMs]  Lifetime of a new cart (default 20 minutes).
 * @property {number} [extendMs]  What one extension adds (default 10 minutes).
 * @property {number} [maxExtensions]  Extensions a cart may get (default 3).
 * @property {boolean|string[]} [expired]  Answer `410 ITINERARY_EXPIRED` for every cart (`true`) or
 *   for the listed ids, whatever their deadline.
 * @property {Record<string, MockPromo>} [promos]  Promo table by upper‑case code (default: `SAVE10`,
 *   `FLAT500`, `EXPIRED`, `MEMBERS15`); an unknown code is `PROMO_INVALID`.
 * @property {Coupon[]} [coupons]  What `GET …/promos` lists (default: the fixture).
 * @property {TravelerRequirements} [requirements]  Requirements template (default: the fixture).
 * @property {PriceLockOption[]} [lockOptions]  Price‑lock products (default: the fixture).
 * @property {Record<string, string>} [scenarios]  Scenario per route: `create`, `get`, `clear`,
 *   `update`, `offers`, `promo`, `requirements`, `travelers`, `contact`, `price`, `extend`
 *   (also `denied`), `lock`.
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const CARTS = 'itineraries';
const SELECTIONS = 'selections';
const PRIVATE = 'itinerary.carts';
const LOCKS = 'itinerary.locks';
const DEFAULT_TTL_MS = 20 * 60 * 1000;
const DEFAULT_EXTEND_MS = 10 * 60 * 1000;
const DEFAULT_MAX_EXTENSIONS = 3;
const LOCK_PAYMENT_WINDOW_MS = 30 * 60 * 1000;
const MAX_OFFERS = 6;
const MAX_PASSENGERS = 9;
const MISSING_CART = 'itn_missing';
const EXPIRED_CART = 'itn_expired';
const MISSING_LOCK = 'lock_missing';
const EXPIRED_LOCK = 'lock_expired';
/** Share of the adult fare a passenger type pays when the offers do not price it. */
const FARE_SHARE = Object.freeze({
  ADT: '1',
  YTH: '1',
  SRC: '1',
  STU: '1',
  CHD: '0.75',
  INS: '0.75',
  INF: '0.1',
});
/** `PaxCounts` field → passenger type, in slot order. */
const COUNT_TYPES = Object.freeze([
  ['adults', 'ADT'],
  ['youth', 'YTH'],
  ['seniors', 'SRC'],
  ['children', 'CHD'],
  ['infantsSeated', 'INS'],
  ['infants', 'INF'],
]);
const ADULT_TYPES = Object.freeze(['ADT', 'YTH', 'SRC', 'STU']);

/** @type {Readonly<Record<string, MockPromo>>} */
const DEFAULT_PROMOS = Object.freeze({
  SAVE10: Object.freeze({
    label: '10% off your flights',
    percent: 10,
    conditions: 'Applies to the flight fare, once per booking.',
  }),
  FLAT500: Object.freeze({
    label: '500 off your booking',
    amount: '500',
    conditions: 'Flat discount in the currency of the booking.',
  }),
  EXPIRED: Object.freeze({ label: 'Summer sale', percent: 12, expired: true }),
  MEMBERS15: Object.freeze({ label: '15% off for members', percent: 15, notEligible: true }),
});

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  INTERNAL_ERROR: 'Internal error',
  ITINERARY_EXPIRED: 'Itinerary expired',
  OFFER_EXPIRED: 'Offer expired',
  OFFER_UNAVAILABLE: 'Offer unavailable',
  PRICE_CHANGED: 'Price changed',
  PROMO_INVALID: 'Promo code invalid',
  PROMO_EXPIRED: 'Promo code expired',
  PROMO_NOT_ELIGIBLE: 'Promo code not eligible',
  NAME_MISMATCH: 'Traveler name mismatch',
  DOCUMENT_INVALID: 'Travel document invalid',
  DUPLICATE_TRAVELER: 'Duplicate traveler',
  EXTEND_NOT_ALLOWED: 'Extension not allowed',
  PRICE_LOCK_EXPIRED: 'Price lock expired',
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

/** @param {unknown} v @returns {any[]} */
function list(v) {
  return Array.isArray(v) ? v : [];
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {unknown} v @returns {v is Money} an amount `utils/money` can compute with */
function isMoney(v) {
  if (!isObject(v) || typeof v.currency !== 'string') return false;
  if (typeof v.amount !== 'string' && typeof v.amount !== 'number') return false;
  try {
    money(v.amount, v.currency);
    return true;
  } catch {
    return false;
  }
}

/** Members of a `PriceBreakdown` the fare is computed from (all but `total` optional). */
const PRICE_PARTS = Object.freeze(['base', 'taxes', 'fees', 'perPax', 'ancillaries']);

/**
 * What keeps a body entry from being a priced SDK `Offer` the cart can compute with: the JSON
 * pointer (below the offer) and the reason, or `undefined` for an offer that is fine. Checked up
 * front so that a malformed offer is answered `422`, never with a crash of the route.
 * @param {unknown} v
 * @returns {{ at: string, detail: string }|undefined}
 */
function offerFault(v) {
  if (!isObject(v) || str(v.id) === undefined) return { at: 'id', detail: 'an offer needs an id' };
  if (!isObject(v.price) || !isMoney(v.price.total)) {
    return { at: 'price/total', detail: 'price.total must be { amount, currency }' };
  }
  for (const key of PRICE_PARTS) {
    if (v.price[key] !== undefined && v.price[key] !== null && !isMoney(v.price[key])) {
      return { at: `price/${key}`, detail: `price.${key} must be { amount, currency }` };
    }
  }
  const sliced =
    Array.isArray(v.slices) &&
    v.slices.every(
      (slice) =>
        isObject(slice) &&
        (slice.segments === undefined ||
          (Array.isArray(slice.segments) && slice.segments.every(isObject)))
    );
  if (!sliced) return { at: 'slices', detail: 'slices must be slices with their segments' };
  if (v.passengers !== undefined && !Array.isArray(v.passengers)) {
    return { at: 'passengers', detail: 'passengers must be a list of passenger prices' };
  }
  for (const [i, group] of list(v.passengers).entries()) {
    const unit = isObject(group) ? group.unit : undefined;
    if (!isObject(group) || (unit !== undefined && !isObject(unit))) {
      return { at: `passengers/${i}`, detail: 'a passenger price must be { type, count, unit }' };
    }
    for (const key of ['total', 'base', 'taxes']) {
      const amount = isObject(unit) ? unit[key] : undefined;
      const missing = amount === undefined || amount === null;
      // a unit price needs its total; base and taxes may be left out
      if (isObject(unit) && (missing ? key === 'total' : !isMoney(amount))) {
        return {
          at: `passengers/${i}/unit/${key}`,
          detail: `unit.${key} must be { amount, currency }`,
        };
      }
    }
  }
  return undefined;
}

/** `amount` in `currency`, normalised. @param {Money} m @returns {Money} */
function norm(m) {
  return money(m.amount, m.currency);
}

/** What an offer costs without the ancillaries folded into its last pricing. */
function flightTotal(offer) {
  const total = norm(offer.price.total);
  return isMoney(offer.price.ancillaries) ? subtract(total, norm(offer.price.ancillaries)) : total;
}

/** `pct` % of `m`, rounded half away from zero to the currency's minor unit. */
function percentOf(m, pct) {
  return multiply(m, (pct / 100).toFixed(6));
}

/** One slot per provider traveler of the offers (the traveler id is the slot id, C‑23). */
function slotsOf(offers) {
  /** @type {PassengerSlot[]} */
  const slots = [];
  const first = offers.find((offer) => list(offer.passengers).length > 0);
  for (const group of list(first && first.passengers)) {
    if (!isObject(group) || !str(group.type)) continue;
    const ids = list(group.travelerIds).map(String);
    const count = ids.length > 0 ? ids.length : Number(group.count) || 0;
    for (let i = 0; i < count; i++) {
      slots.push({ id: ids[i] ?? String(slots.length + 1), type: group.type, index: slots.length });
    }
  }
  slots.sort((a, b) => Number(a.id) - Number(b.id) || a.index - b.index);
  return slots.map((slot, index) => ({ ...slot, index }));
}

/** @param {PassengerSlot[]} slots @returns {PaxCounts} */
function countsOf(slots) {
  /** @type {Record<string, number>} */
  const counts = { adults: 0, children: 0, infants: 0 };
  for (const slot of slots) {
    const field = (COUNT_TYPES.find(([, type]) => type === slot.type) || ['adults'])[0];
    counts[field] = (counts[field] || 0) + 1;
  }
  return /** @type {PaxCounts} */ (/** @type {unknown} */ (counts));
}

/** Whether a flight of the offers crosses a border. */
function isInternational(offers) {
  for (const offer of offers) {
    for (const slice of list(offer.slices)) {
      for (const segment of list(slice && slice.segments)) {
        const from = isObject(segment.origin) ? str(segment.origin.countryCode) : undefined;
        const to = isObject(segment.destination) ? str(segment.destination.countryCode) : undefined;
        if (from && to && from !== to) return true;
      }
    }
  }
  return false;
}

/**
 * Create the MSW handlers of one stateful, in‑memory itinerary backend. Effects: none until a
 * request is handled; then the state of `options.db` (or of a private db) and a timer when
 * `delayMs` is set.
 * @param {ItineraryMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const requireAuth = o.requireAuth !== false;
  const db = isMockDb(o.db) ? o.db : createMockDb({ now });
  const positive = (v, fallback) => (typeof v === 'number' && v > 0 ? v : fallback);
  const ttlMs = positive(o.ttlMs, DEFAULT_TTL_MS);
  const extendMs = positive(o.extendMs, DEFAULT_EXTEND_MS);
  const maxExtensions =
    typeof o.maxExtensions === 'number' && o.maxExtensions >= 0
      ? o.maxExtensions
      : DEFAULT_MAX_EXTENSIONS;
  const allExpired = o.expired === true;
  const expiredIds = new Set(list(o.expired).map(String));
  /** @type {Record<string, MockPromo>} */
  const promos = copy(isObject(o.promos) ? o.promos : DEFAULT_PROMOS);
  /** @type {Coupon[]} */
  const coupons = copy(Array.isArray(o.coupons) ? o.coupons : promosFixture);
  /** @type {TravelerRequirements} */
  const requirementsTemplate = copy(
    isObject(o.requirements) ? o.requirements : requirementsFixture
  );
  /** Price‑lock products that can be sold: an id, a duration and a fee. @type {PriceLockOption[]} */
  const lockOptionsTemplate = copy(
    Array.isArray(o.lockOptions) ? o.lockOptions : lockOptionsFixture
  ).filter(
    (option) =>
      isObject(option) &&
      str(option.id) !== undefined &&
      typeof option.durationHours === 'number' &&
      option.durationHours > 0 &&
      isMoney(option.fee) &&
      (option.capAmount === undefined || isMoney(option.capAmount))
  );
  const scenarios = isObject(o.scenarios) ? o.scenarios : {};

  // ── responses ──

  /** @param {Request} request @returns {string} */
  function requestIdOf(request) {
    return request.headers.get('x-request-id') || db.nextId('req_mock');
  }

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`ITINERARY_EXPIRED`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   */
  function problem(request, status, code, detail, extensions = {}) {
    const requestId = requestIdOf(request);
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

  /** @param {unknown} data @param {number} [status] @param {Record<string, unknown>} [meta] */
  function ok(data, status = 200, meta) {
    return HttpResponse.json(meta ? { data, meta } : { data }, { status });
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
   * A `422 VALIDATION_FAILED` reply naming one body field.
   * @param {string} field @param {string} code @param {string} detail
   * @returns {Reply}
   */
  function invalid(field, code, detail) {
    return new Reply(422, 'VALIDATION_FAILED', detail, {
      errors: [{ code, detail, source: { pointer: `/${field}` } }],
    });
  }

  /** Scenario of a request: the `X-Mock-Scenario` header, else the option of the route. */
  function scenarioOf(request, name) {
    return str(request.headers.get('x-mock-scenario')) ?? str(scenarios[name]);
  }

  /**
   * Wrap a resolver: optional latency, credentials, the `error` scenario, `Reply` → problem.
   * @param {string} name  route name (`options.scenarios` key)
   * @param {(info: { request: Request, params: Record<string, any>, scenario: string|undefined }) => unknown} resolver
   */
  function handle(name, resolver) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      try {
        const { headers } = info.request;
        if (requireAuth && !headers.get('authorization') && !headers.get('x-guest-token')) {
          throw new Reply(401, 'UNAUTHENTICATED', 'A guest or user session is required', {
            reason: 'unauthenticated',
          });
        }
        const scenario = scenarioOf(info.request, name);
        if (scenario === 'error') {
          throw new Reply(500, 'INTERNAL_ERROR', 'The itinerary service failed');
        }
        return await resolver({ ...info, scenario });
      } catch (e) {
        if (e instanceof Reply) {
          return problem(info.request, e.status, e.code, e.detail, e.extensions);
        }
        // amounts that do not add up (offers and unit prices in different currencies) are the
        // request's fault; whatever else goes wrong is this backend's — both answer a problem
        // document, never a raw exception
        const detail = e instanceof Error && e.message ? e.message : 'The itinerary service failed';
        if (e instanceof ValidationError) {
          return problem(info.request, 422, 'VALIDATION_FAILED', detail, {
            errors: [{ code: 'invalid', detail }],
          });
        }
        return problem(info.request, 500, 'INTERNAL_ERROR', detail);
      }
    };
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints.get(key, { id: '__id__' }).replace('__id__', ':id');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /**
   * One handler per distinct method + URL among `keys` (several keys share a route).
   * @param {string} name  route name (`options.scenarios` key)
   * @param {string[]} keys
   * @param {(info: { request: Request, params: Record<string, any>, scenario: string|undefined }) => unknown} resolver
   * @returns {import('msw').HttpHandler[]}
   */
  function route(name, keys, resolver) {
    const table = endpoints.all();
    const seen = new Set();
    /** @type {import('msw').HttpHandler[]} */
    const out = [];
    for (const key of keys) {
      const method = String(table[key]?.method ?? 'GET').toLowerCase();
      const target = url(key);
      if (seen.has(`${method} ${target}`) || typeof http[method] !== 'function') continue;
      seen.add(`${method} ${target}`);
      out.push(http[method](target, handle(name, resolver)));
    }
    return out;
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

  // ── carts ──

  /** Private bookkeeping of a cart. @param {string} id */
  function privateOf(id) {
    const table = db.collection(PRIVATE);
    let state = table.get(id);
    if (!isObject(state)) {
      state = { extensions: 0, promoCode: null };
      table.set(id, state);
    }
    return state;
  }

  /**
   * The cart of a request.
   * @param {string} id
   * @param {{ scenario?: string, change?: boolean, expiredOk?: boolean }} [rule]  `change`: the
   *   request alters the cart (a booked / abandoned one refuses); `expiredOk`: skip the deadline.
   * @returns {Record<string, any>} the stored record (mutated in place by the routes)
   */
  function cartOf(id, rule = {}) {
    const expired = () =>
      new Reply(410, 'ITINERARY_EXPIRED', `Itinerary ${id} has expired`, { itineraryId: id });
    if (id === MISSING_CART) throw new Reply(404, 'NOT_FOUND', `Itinerary ${id} was not found`);
    if (id === EXPIRED_CART || rule.scenario === 'expired') throw expired();
    const record = db.collection(CARTS).get(id);
    if (!isObject(record)) throw new Reply(404, 'NOT_FOUND', `Itinerary ${id} was not found`);
    const deadline = Date.parse(record.expiresAt);
    const late = record.status === 'active' && Number.isFinite(deadline) && deadline <= now();
    if (record.status === 'active' && (late || allExpired || expiredIds.has(id))) {
      record.status = 'expired';
    }
    if (record.status === 'expired' && !rule.expiredOk) throw expired();
    if (rule.change && record.status !== 'active' && record.status !== 'expired') {
      throw new Reply(409, 'CONFLICT', `Itinerary ${id} is ${record.status}`, {
        itineraryId: id,
        itineraryStatus: record.status,
      });
    }
    return record;
  }

  /** @param {Offer[]} offers @returns {string} the one currency of the offers */
  function currencyOf(offers) {
    const currencies = [...new Set(offers.map((offer) => norm(offer.price.total).currency))];
    if (currencies.length !== 1) {
      throw invalid('offers', 'currency_mismatch', 'The offers are priced in several currencies');
    }
    return currencies[0];
  }

  /**
   * The fare of a set of offers for the party of `slots` (flights only).
   * @param {Offer[]} offers
   * @param {PassengerSlot[]} [slots]  another party than the one the offers were priced for
   * @returns {PriceBreakdown}
   */
  function fareOf(offers, slots) {
    const currency = currencyOf(offers);
    const zero = money('0', currency);
    const sum = (pick) =>
      offers.reduce((acc, offer) => {
        const value = pick(offer);
        return isMoney(value) ? add(acc, norm(value)) : acc;
      }, zero);
    if (!slots) {
      const total = offers.reduce((acc, offer) => add(acc, flightTotal(offer)), zero);
      const base = sum((offer) => offer.price.base);
      const fees = sum((offer) => offer.price.fees);
      return {
        total,
        base: compare(base, zero) === 0 ? total : base,
        taxes: sum((offer) => offer.price.taxes),
        fees,
        perPax: sum((offer) => offer.price.perPax ?? offer.price.total),
      };
    }
    let total = zero;
    let base = zero;
    let taxes = zero;
    let perPax = zero;
    for (const offer of offers) {
      const groups = list(offer.passengers).filter((g) => isObject(g) && isObject(g.unit));
      const adult = groups.find((g) => ADULT_TYPES.includes(g.type)) || groups[0];
      const adultUnit = adult
        ? adult.unit
        : { total: flightTotal(offer), base: flightTotal(offer), taxes: zero };
      const unitOf = (type) => {
        const own = groups.find((g) => g.type === type);
        if (own) return own.unit;
        const share = FARE_SHARE[type] || '1';
        const part = (m) => (isMoney(m) ? multiply(norm(m), share) : zero);
        return {
          total: part(adultUnit.total),
          base: part(adultUnit.base),
          taxes: part(adultUnit.taxes),
        };
      };
      perPax = add(perPax, norm(adultUnit.total));
      for (const slot of slots) {
        const unit = unitOf(slot.type);
        total = add(total, norm(unit.total));
        base = add(base, isMoney(unit.base) ? norm(unit.base) : norm(unit.total));
        if (isMoney(unit.taxes)) taxes = add(taxes, norm(unit.taxes));
      }
    }
    return { total, base, taxes, fees: zero, perPax };
  }

  /**
   * The promo a code stands for, priced against a fare.
   * @param {unknown} code
   * @param {PriceBreakdown} fare
   * @returns {Promo}
   */
  function promoFor(code, fare) {
    const key = (str(code) || '').toUpperCase();
    const entry = Object.prototype.hasOwnProperty.call(promos, key) ? promos[key] : undefined;
    if (!key || !isObject(entry)) {
      throw new Reply(422, 'PROMO_INVALID', `Promo code ${key || '(empty)'} is not valid`, {
        promoCode: key,
      });
    }
    if (entry.expired) {
      throw new Reply(422, 'PROMO_EXPIRED', `Promo code ${key} has expired`, { promoCode: key });
    }
    if (entry.notEligible) {
      throw new Reply(422, 'PROMO_NOT_ELIGIBLE', `Promo code ${key} does not apply to this trip`, {
        promoCode: key,
      });
    }
    const zero = money('0', fare.total.currency);
    let discount =
      typeof entry.percent === 'number'
        ? percentOf(fare.total, entry.percent)
        : money(entry.amount ?? '0', fare.total.currency);
    if (compare(discount, fare.total) > 0) discount = fare.total;
    if (compare(discount, zero) < 0) discount = zero;
    /** @type {Promo} */
    const promo = { code: key, label: str(entry.label) || key, discount };
    if (str(entry.conditions)) promo.conditions = entry.conditions;
    return promo;
  }

  /**
   * Re‑compute what a cart costs from its offers: the fare (for another party when `slots` is
   * given) and the promo on top. The record keeps the flights total; selections are added on read.
   * @param {Record<string, any>} record
   * @param {{ slots?: PassengerSlot[] }} [how]
   */
  function reprice(record, how = {}) {
    const fare = fareOf(record.offers, how.slots);
    const state = privateOf(record.id);
    /** @type {PriceBreakdown} */
    let price = fare;
    delete record.promo;
    if (state.promoCode) {
      const promo = promoFor(state.promoCode, fare);
      record.promo = promo;
      price = { ...fare, total: subtract(fare.total, promo.discount), discounts: promo.discount };
    }
    record.price = price;
  }

  /** The requirements of a cart: the template, with documents made mandatory across a border. */
  function requirementsFor(record) {
    /** @type {Record<string, any>} */
    const rules = copy(requirementsTemplate);
    if (!isInternational(record.offers)) return rules;
    rules.apis = true;
    for (const type of Object.keys(isObject(rules.perType) ? rules.perType : {})) {
      const entry = rules.perType[type];
      entry.fields = list(entry.fields).map((field) =>
        field.path === 'nationality' ? { ...field, required: true } : field
      );
      entry.documents = [{ types: ['passport'], required: true, minValidityMonths: 6 }];
    }
    return rules;
  }

  /** Selections the ancillaries routes keep for a cart, limited to what the cart still flies. */
  function selectionsOf(record) {
    if (!db.has(SELECTIONS)) return [];
    const stored = db.collection(SELECTIONS).get(record.id);
    const segments = new Set();
    const slices = new Set();
    for (const offer of list(record.offers)) {
      for (const slice of list(offer && offer.slices)) {
        if (!isObject(slice)) continue;
        if (str(slice.id)) slices.add(slice.id);
        for (const segment of list(slice.segments)) {
          if (isObject(segment) && str(segment.id)) segments.add(segment.id);
        }
      }
    }
    return list(stored).filter(
      (s) =>
        isObject(s) &&
        (!str(s.segmentId) || segments.has(s.segmentId)) &&
        (!str(s.sliceId) || slices.has(s.sliceId))
    );
  }

  /**
   * The cart as the API answers it: the record with its selections and their total on top.
   * @param {Record<string, any>} record
   * @returns {Itinerary}
   */
  function viewOf(record) {
    /** @type {Record<string, any>} */
    const cart = copy(record);
    /** @type {SelectedAncillary[]} */
    const selections = copy(selectionsOf(record));
    cart.ancillaries = selections;
    const currency = cart.price.total.currency;
    const priced = selections.filter(
      (s) => isMoney(s.price) && norm(s.price).currency === currency
    );
    if (priced.length > 0) {
      const extras = priced.reduce((acc, s) => add(acc, norm(s.price)), money('0', currency));
      cart.price = {
        ...cart.price,
        total: add(norm(cart.price.total), extras),
        ancillaries: extras,
      };
    }
    return /** @type {Itinerary} */ (/** @type {unknown} */ (cart));
  }

  /**
   * The offers a create / offers request carries, or — without any — the offer of `pricing.json`
   * under the first id asked for.
   * @param {Record<string, any>} body
   * @returns {{ offers: Offer[], bookingRequirements: unknown }}
   */
  function offersOf(body) {
    const sent = list(body.offers);
    sent.forEach((offer, i) => {
      const fault = offerFault(offer);
      if (fault) {
        throw invalid(
          `offers/${i}/${fault.at}`,
          'type',
          `offers must be priced offers ({ id, slices, price, raw }): ${fault.detail}`
        );
      }
    });
    if (sent.length > MAX_OFFERS) {
      throw invalid('offers', 'too_many', `An itinerary holds at most ${MAX_OFFERS} offers`);
    }
    if (sent.length > 0) {
      return { offers: copy(sent), bookingRequirements: copy(body.bookingRequirements) };
    }
    const ids = list(body.offerIds).map(str).filter(Boolean);
    if (ids.length === 0) {
      throw invalid('offerIds', 'required', 'offerIds or offers are required');
    }
    const wireId = String(pricingFixture.data.flightOffers[0].id);
    const first = /** @type {string} */ (ids[0]);
    const sessionId = first.endsWith(`:${wireId}`)
      ? first.slice(0, -(wireId.length + 1))
      : str(body.searchSessionId) || 'mock';
    const priced = fromPricingResponse(copy(pricingFixture), { ctx: { sessionId } });
    const offer = /** @type {Offer} */ (copy(priced.offers[0]));
    offer.id = first;
    return {
      offers: [offer],
      bookingRequirements:
        copy(body.bookingRequirements) ?? copy(pricingFixture.data.bookingRequirements),
    };
  }

  // ── routes: create / read / delete ──

  const create = route('create', ['itinerary.create'], async ({ request, scenario }) => {
    const body = await bodyOf(request);
    const { offers, bookingRequirements } = offersOf(body);
    const marked = (suffix) => offers.find((offer) => String(offer.id).endsWith(suffix));
    const gone = scenario === 'offer_expired' ? offers[0] : marked('-expired');
    if (gone) {
      throw new Reply(410, 'OFFER_EXPIRED', `Offer ${gone.id} is no longer valid: search again`, {
        offerId: gone.id,
      });
    }
    const sold = scenario === 'offer_unavailable' ? offers[0] : marked('-soldout');
    if (sold) {
      throw new Reply(410, 'OFFER_UNAVAILABLE', `Offer ${sold.id} is sold out`, {
        offerId: sold.id,
        reason: 'sold_out',
      });
    }
    const fare = fareOf(offers);
    if (scenario === 'price_changed') {
      throw new Reply(409, 'PRICE_CHANGED', 'The fare changed while the itinerary was created', {
        from: fare.total,
        to: add(fare.total, percentOf(fare.total, 5)),
        newOfferId: offers[0].id,
      });
    }
    const slots = slotsOf(offers);
    const counts = countsOf(slots);
    if (isObject(body.passengers)) {
      const asked = COUNT_TYPES.map(([field]) => Number(body.passengers[field]) || 0).join();
      const have = COUNT_TYPES.map(([field]) => Number(counts[field]) || 0).join();
      if (slots.length > 0 && asked !== have) {
        throw invalid(
          'passengers',
          'passengers_mismatch',
          'The offers are priced for another party'
        );
      }
    }
    const id = db.nextId('itn');
    const at = now();
    /** @type {Record<string, any>} */
    const record = {
      id,
      status: 'active',
      offers,
      passengers: isObject(body.passengers) ? copy(body.passengers) : counts,
      slots,
      price: fare,
      ancillaries: [],
      expiresAt: iso(at + ttlMs),
      createdAt: iso(at),
    };
    if (str(body.searchSessionId)) record.searchSessionId = str(body.searchSessionId);
    if (isObject(body.metadata)) record.metadata = copy(body.metadata);
    if (isObject(bookingRequirements)) record.bookingRequirements = bookingRequirements;
    record.requirements = requirementsFor(record);
    if (body.promoCode !== undefined && body.promoCode !== null) {
      const promo = promoFor(body.promoCode, fare);
      privateOf(id).promoCode = promo.code;
    }
    reprice(record);
    db.collection(CARTS).set(id, record);
    return ok(viewOf(record), 201, { expiresAt: record.expiresAt, ttlMs });
  });

  const read = route('get', ['itinerary.get', 'itinerary.resume'], ({ params, scenario }) =>
    ok(viewOf(cartOf(String(params.id), { scenario })))
  );

  const remove = route('clear', ['itinerary.clear'], ({ params }) => {
    const record = cartOf(String(params.id), { expiredOk: true });
    if (record.status === 'active' || record.status === 'expired') record.status = 'abandoned';
    return new HttpResponse(null, { status: 204 });
  });

  // ── routes: passengers / metadata ──

  /** New slots for a passenger mix. @param {Record<string, any>} passengers @returns {PassengerSlot[]} */
  function slotsFor(passengers) {
    /** @type {PassengerSlot[]} */
    const slots = [];
    for (const [field, type] of COUNT_TYPES) {
      const count = passengers[field] === undefined ? 0 : passengers[field];
      if (!Number.isInteger(count) || count < 0) {
        throw invalid(`passengers/${field}`, 'type', `${field} must be a non-negative integer`);
      }
      for (let i = 0; i < count; i++) {
        slots.push({ id: String(slots.length + 1), type, index: slots.length });
      }
    }
    const adults = slots.filter((slot) => ADULT_TYPES.includes(slot.type)).length;
    const infants = slots.filter((slot) => slot.type === 'INF').length;
    if (adults < 1) throw invalid('passengers/adults', 'min', 'At least one adult is required');
    if (infants > adults) {
      throw invalid('passengers/infants', 'infantsPerAdult', 'One lap infant per adult');
    }
    if (slots.length - infants > MAX_PASSENGERS) {
      throw invalid('passengers', 'maxPassengers', `At most ${MAX_PASSENGERS} seated passengers`);
    }
    return slots;
  }

  const update = route(
    'update',
    ['itinerary.setPassengers', 'itinerary.setMetadata'],
    async ({ request, params, scenario }) => {
      const record = cartOf(String(params.id), { scenario, change: true });
      const body = await bodyOf(request);
      if (body.metadata !== undefined) {
        if (!isObject(body.metadata))
          throw invalid('metadata', 'type', 'metadata must be an object');
        record.metadata = {
          ...(isObject(record.metadata) ? record.metadata : {}),
          ...copy(body.metadata),
        };
      }
      if (body.passengers !== undefined) {
        if (!isObject(body.passengers)) {
          throw invalid('passengers', 'type', 'passengers must be an object');
        }
        const slots = slotsFor(body.passengers);
        // a traveler keeps their slot when it still exists for their passenger type
        const kept = list(record.travelers).filter((traveler) =>
          slots.some((slot) => slot.id === traveler.slotId && slot.type === traveler.type)
        );
        record.slots = slots.map((slot) => {
          const owner = kept.find((traveler) => traveler.slotId === slot.id);
          return owner && str(owner.id) ? { ...slot, travelerId: owner.id } : slot;
        });
        if (Array.isArray(record.travelers)) record.travelers = kept;
        record.passengers = copy(body.passengers);
        reprice(record, { slots });
      }
      return ok(viewOf(record));
    }
  );

  // ── routes: offers ──

  const offersRoute = route(
    'offers',
    ['itinerary.replaceOffer', 'itinerary.addOffer', 'itinerary.removeOffer'],
    async ({ request, params, scenario }) => {
      const record = cartOf(String(params.id), { scenario, change: true });
      const body = await bodyOf(request);
      const op = str(body.op);
      if (!['replace', 'add', 'remove'].includes(String(op))) {
        throw invalid('op', 'enum', 'op must be replace, add or remove');
      }
      /** @type {Offer[]} */
      let next;
      if (list(body.offers).length > 0) {
        next = offersOf(body).offers;
      } else if (op === 'remove') {
        next = record.offers.filter((offer) => offer.id !== body.offerId);
        if (next.length === record.offers.length) {
          throw new Reply(404, 'NOT_FOUND', `Offer ${body.offerId} is not in the itinerary`);
        }
        if (next.length === 0) {
          throw invalid('offerId', 'last_offer', 'An itinerary needs at least one offer');
        }
      } else {
        throw invalid('offers', 'required', 'The priced offers of the new set are required');
      }
      record.offers = next;
      if (isObject(body.bookingRequirements)) {
        record.bookingRequirements = copy(body.bookingRequirements);
      }
      record.requirements = requirementsFor(record);
      reprice(record);
      return ok(viewOf(record));
    }
  );

  // ── routes: price change consent ──

  const accept = route(
    'price',
    ['itinerary.acceptPriceChange'],
    async ({ request, params, scenario }) => {
      const record = cartOf(String(params.id), { scenario, change: true });
      const body = await bodyOf(request);
      const pending = isObject(record.priceChange) ? record.priceChange : {};
      const from = isMoney(body.from) ? norm(body.from) : pending.from;
      let to = isMoney(body.to) ? norm(body.to) : pending.to;
      if (!isMoney(from) || !isMoney(to)) {
        throw invalid('from', 'required', 'There is no price change to accept');
      }
      if (list(body.offers).length > 0) {
        record.offers = offersOf(body).offers;
        reprice(record);
        to = viewOf(record).price.total;
      }
      record.priceChange = { from, to, acceptedAt: iso(now()) };
      return ok(viewOf(record));
    }
  );

  // ── routes: promo ──

  const applyPromo = route(
    'promo',
    ['itinerary.applyPromo'],
    async ({ request, params, scenario }) => {
      const record = cartOf(String(params.id), { scenario, change: true });
      const body = await bodyOf(request);
      const promo = promoFor(body.code ?? body.promoCode, fareOf(record.offers));
      privateOf(record.id).promoCode = promo.code;
      reprice(record);
      return ok(viewOf(record));
    }
  );

  const removePromo = route('promo', ['itinerary.removePromo'], ({ params, scenario }) => {
    const record = cartOf(String(params.id), { scenario, change: true });
    privateOf(record.id).promoCode = null;
    reprice(record);
    return ok(viewOf(record));
  });

  const eligiblePromos = route('promo', ['itinerary.eligiblePromos'], ({ params, scenario }) => {
    cartOf(String(params.id), { scenario });
    return ok(copy(coupons));
  });

  // ── routes: requirements / travelers / contact ──

  const requirements = route('requirements', ['itinerary.requirements'], ({ params, scenario }) =>
    ok(requirementsFor(cartOf(String(params.id), { scenario })))
  );

  /** The slot of each traveler: by `slotId`, else the first free slot of their type. */
  function assign(travelers, slots) {
    const free = new Map(slots.map((slot) => [slot.id, slot]));
    const out = travelers.map(() => undefined);
    travelers.forEach((traveler, i) => {
      const slot = str(traveler.slotId) ? free.get(traveler.slotId) : undefined;
      if (slot) {
        out[i] = slot;
        free.delete(slot.id);
      }
    });
    travelers.forEach((traveler, i) => {
      if (out[i] || str(traveler.slotId)) return;
      const slot = [...free.values()].find((candidate) => candidate.type === traveler.type);
      if (slot) {
        out[i] = slot;
        free.delete(slot.id);
      }
    });
    return out;
  }

  const travelers = route(
    'travelers',
    ['itinerary.setTravelers'],
    async ({ request, params, scenario }) => {
      const record = cartOf(String(params.id), { scenario, change: true });
      const body = await bodyOf(request);
      const sent = list(body.travelers);
      if (sent.length === 0 || !sent.every(isObject)) {
        throw invalid('travelers', 'required', 'travelers must be a non-empty list of travelers');
      }
      if (sent.length !== record.slots.length) {
        throw invalid(
          'travelers',
          'travelerCount',
          `The itinerary has ${record.slots.length} passengers, ${sent.length} travelers were sent`
        );
      }
      if (!isObject(body.contact) || !str(body.contact.email)) {
        throw invalid('contact/email', 'required', 'A contact e-mail is required');
      }
      const slots = assign(sent, record.slots);
      const seen = new Set();
      sent.forEach((traveler, i) => {
        const pointer = `/travelers/${i}`;
        const reply = (code, detail, field) =>
          new Reply(422, code, detail, {
            errors: [{ code, detail, source: { pointer: `${pointer}/${field}` } }],
          });
        if (!slots[i]) throw invalid(`travelers/${i}/slotId`, 'unknownSlot', 'No such free slot');
        if (!str(traveler.firstName) || !str(traveler.lastName)) {
          throw invalid(`travelers/${i}/lastName`, 'required', 'First and last name are required');
        }
        if (String(traveler.lastName).toUpperCase() === 'MISMATCH') {
          throw reply('NAME_MISMATCH', 'The name does not match the travel document', 'lastName');
        }
        const bad = list(traveler.documents).findIndex(
          (doc) => isObject(doc) && String(doc.number).toUpperCase() === 'INVALID'
        );
        if (bad >= 0) {
          throw reply(
            'DOCUMENT_INVALID',
            'The travel document was rejected',
            `documents/${bad}/number`
          );
        }
        const person = `${traveler.firstName}|${traveler.lastName}|${traveler.dob}`.toUpperCase();
        if (seen.has(person)) {
          throw reply('DUPLICATE_TRAVELER', 'The same traveler is listed twice', 'lastName');
        }
        seen.add(person);
      });
      const previous = list(record.travelers);
      record.travelers = sent.map((traveler, i) => {
        const slot = /** @type {PassengerSlot} */ (slots[i]);
        const before = previous.find((p) => p.slotId === slot.id);
        return {
          ...copy(traveler),
          id: str(traveler.id) || (before && before.id) || db.nextId('trv'),
          slotId: slot.id,
          type: str(traveler.type) || slot.type,
        };
      });
      record.slots = record.slots.map((slot) => {
        const owner = record.travelers.find((traveler) => traveler.slotId === slot.id);
        return { id: slot.id, type: slot.type, index: slot.index, travelerId: owner.id };
      });
      record.contact = copy(body.contact);
      return ok(viewOf(record));
    }
  );

  const contact = route(
    'contact',
    ['itinerary.setContact'],
    async ({ request, params, scenario }) => {
      const record = cartOf(String(params.id), { scenario, change: true });
      const body = await bodyOf(request);
      const sent = isObject(body.contact) ? body.contact : body;
      if (!str(sent.email))
        throw invalid('contact/email', 'required', 'A contact e-mail is required');
      record.contact = copy(sent);
      return ok(viewOf(record));
    }
  );

  // ── routes: extend ──

  const extend = route('extend', ['itinerary.extend'], ({ params, scenario }) => {
    const record = cartOf(String(params.id), { scenario, change: true });
    const state = privateOf(record.id);
    if (scenario === 'denied' || state.extensions >= maxExtensions) {
      throw new Reply(409, 'EXTEND_NOT_ALLOWED', 'This itinerary cannot be extended any further', {
        itineraryId: record.id,
        extensions: state.extensions,
        maxExtensions,
      });
    }
    state.extensions += 1;
    record.expiresAt = iso(Date.parse(record.expiresAt) + extendMs);
    return ok(viewOf(record), 200, {
      expiresAt: record.expiresAt,
      extensionsLeft: maxExtensions - state.extensions,
    });
  });

  // ── routes: price lock ──

  /** The price‑lock products, priced in the currency of the cart. */
  function lockOptionsFor(record) {
    const currency = record.price.total.currency;
    const inCart = (m) => (isMoney(m) ? money(m.amount, currency) : undefined);
    return copy(lockOptionsTemplate).map((option) => {
      const out = { ...option, fee: inCart(option.fee) };
      if (option.capAmount !== undefined) out.capAmount = inCart(option.capAmount);
      return out;
    });
  }

  const lockOptions = route('lock', ['itinerary.lockOptions'], ({ params, scenario }) =>
    ok(lockOptionsFor(cartOf(String(params.id), { scenario })))
  );

  const lock = route('lock', ['itinerary.lock'], async ({ request, params, scenario }) => {
    const record = cartOf(String(params.id), { scenario, change: true });
    const body = await bodyOf(request);
    const optionId = str(body.optionId);
    if (!optionId) throw invalid('optionId', 'required', 'optionId is required');
    const option = lockOptionsFor(record).find((candidate) => candidate.id === optionId);
    if (!option) {
      throw new Reply(404, 'NOT_FOUND', `Price-lock option ${optionId} was not found`);
    }
    const at = now();
    const lockId = db.nextId('lock');
    const bookingId = db.nextId('bkg');
    const lockedUntil = iso(at + option.durationHours * 60 * 60 * 1000);
    record.lockId = lockId;
    const cart = viewOf(record);
    const zero = money('0', option.fee.currency);
    /** @type {Record<string, any>} */
    const booking = {
      id: bookingId,
      reference: `PL${String(bookingId.split('_').pop()).padStart(4, '0')}`,
      type: 'price_lock',
      status: 'pending_payment',
      airlineLocators: [],
      tickets: [],
      itinerary: cart,
      travelers: list(cart.travelers),
      payment: {
        total: option.fee,
        paid: zero,
        due: option.fee,
        dueBy: iso(at + LOCK_PAYMENT_WINDOW_MS),
        methods: [],
      },
      holdExpiresAt: lockedUntil,
      createdAt: iso(at),
      documents: [],
      availableActions: ['pay_now', 'support'],
      protections: [],
      metadata: { lockId, optionId, itineraryId: record.id },
    };
    if (isObject(cart.contact)) booking.contact = cart.contact;
    db.collection(LOCKS).set(lockId, {
      id: lockId,
      itineraryId: record.id,
      optionId,
      bookingId,
      option,
      lockedUntil,
      cart: copy(record),
    });
    return ok(booking, 201);
  });

  const fromLock = route('lock', ['itinerary.fromLock'], ({ params }) => {
    const lockId = String(params.id);
    const gone = () =>
      new Reply(410, 'PRICE_LOCK_EXPIRED', `Price lock ${lockId} has expired`, { lockId });
    if (lockId === MISSING_LOCK) {
      throw new Reply(404, 'NOT_FOUND', `Price lock ${lockId} was not found`);
    }
    if (lockId === EXPIRED_LOCK) throw gone();
    const held = db.collection(LOCKS).get(lockId);
    if (!isObject(held)) throw new Reply(404, 'NOT_FOUND', `Price lock ${lockId} was not found`);
    if (Date.parse(held.lockedUntil) <= now()) throw gone();
    const id = db.nextId('itn');
    const at = now();
    /** @type {Record<string, any>} */
    const record = {
      ...copy(held.cart),
      id,
      status: 'active',
      lockId,
      ancillaries: [],
      expiresAt: iso(at + ttlMs),
      createdAt: iso(at),
    };
    delete record.priceChange;
    // the promo of the locked cart stays part of the locked price
    const source = db.collection(PRIVATE).get(held.itineraryId);
    privateOf(id).promoCode = isObject(source) ? source.promoCode : null;
    db.collection(CARTS).set(id, record);
    return ok(viewOf(record), 201, { expiresAt: record.expiresAt, lockedUntil: held.lockedUntil });
  });

  return [
    ...create,
    ...read,
    ...remove,
    ...update,
    ...offersRoute,
    ...accept,
    ...applyPromo,
    ...removePromo,
    ...eligiblePromos,
    ...requirements,
    ...travelers,
    ...contact,
    ...extend,
    ...lockOptions,
    ...lock,
    ...fromLock,
  ];
}

/** Handlers of a default backend (`createHandlers()`), for `src/mock/handlers/index.js`. */
export const handlers = createHandlers();
