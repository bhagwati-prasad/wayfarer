/**
 * `offers` module of the Wayfarer SDK (docs/api/05-search.md §3, docs/BACKEND-MAPPING.md §2.3, C‑3 /
 * C‑20 / C‑21): everything that happens to one offer between the result list and the cart. Lookup by
 * id (`get`: store first — the offers this module priced, upsold, combined or fetched, then the search
 * results — else `GET /v1/flights/offers/{id}`), the details panel assembled from the offer itself
 * (`details`: amenities per segment, fare‑rule summary, derived warnings), fare rules (`fareRules`:
 * the summary an offer carries, else a pricing call, with `include=detailed-fare-rules` for the full
 * texts), branded fares (`brandedFares` / `selectFareFamily`), split‑mode combination (`combine`),
 * fare re‑validation (`reprice`, the SDK computes `changed` / `from` / `to`), live availability, the
 * user's pick (`select` / `deselect` / `selection` / `selected`), the pre‑cart previews served by
 * OTA‑defined routes (seat maps, bag prices, emissions, price‑lock options; where the backend has
 * no such route the bags come from a pricing call with `include=bags` and the emissions from the
 * offer itself) and deep links. Amadeus‑shaped requests and responses go through
 * `src/adapters/amadeus/*` only (the whole raw `FlightOffer` travels in pricing / upsell bodies,
 * never an id); every call is `ctx.http` + `ctx.endpoints`; state lives in the `offers` slice (and
 * the priced offers are mirrored into `search.offers.byId` when the search module registered its
 * slice). The slice is read defensively: the search module writes
 * `offers.selection` to it and payments restores it from storage after a redirect, so a table may be
 * missing and the selection may change without this module being called (a store subscription
 * follows it). Of two pricing calls for one offer the answer of the later call is the one stored,
 * and a pick that was overtaken by another rejects with `AbortError{reason:'superseded'}`. It must
 * not import a sibling module (only the pure helpers of `filters.js`), keep module‑level mutable
 * state, touch `window` / `location` at import time, log through `console`, inspect raw HTTP bodies,
 * mutate an offer it was given, read an offset‑less timestamp in the zone of the host, or throw
 * anything but the classes of `src/errors/index.js`; the one timer it arms (expiry of the selected
 * offers) and its store subscription are released by `destroy()`, after which no answer is applied
 * and nothing is emitted.
 */

import {
  AbortError,
  ApiError,
  AuthError,
  NotFoundError,
  OfferExpiredError,
  OfferUnavailableError,
  PriceChangedError,
  RateLimitError,
  SearchExpiredError,
  UnsupportedError,
  ValidationError,
} from '../errors/index.js';
import { unscopeId } from '../adapters/amadeus/common.js';
import { fromFareRules, fromFlightOffer } from '../adapters/amadeus/search.js';
import {
  combineOffers,
  fromPricingResponse,
  toPricingRequest,
} from '../adapters/amadeus/pricing.js';
import { fromUpsell, isNoUpsell, toUpsellRequest } from '../adapters/amadeus/upsell.js';
import { fromAvailability, toAvailabilityRequest } from '../adapters/amadeus/availability.js';
import { formatDate, parseLocal } from '../utils/datetime.js';
import { formatRoute } from '../utils/format.js';
import { formatMoney } from '../utils/money.js';
import { isPlainObject } from '../utils/object.js';
import { parseQuery, withParams } from '../utils/url.js';
import { combinable } from './filters.js';

/** @typedef {import('../core/context.js').ModuleContext} ModuleContext */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').Issue} Issue */
/** @typedef {import('../types.js').Offer} Offer */
/** @typedef {import('../types.js').OfferDetails} OfferDetails */
/** @typedef {import('../types.js').FareRules} FareRules */
/** @typedef {import('../types.js').FareFamily} FareFamily */
/** @typedef {import('../types.js').Amenity} Amenity */
/** @typedef {import('../types.js').SeatMap} SeatMap */
/** @typedef {import('../types.js').Service} Service */
/** @typedef {import('../types.js').PriceLockOption} PriceLockOption */
/** @typedef {import('../adapters/amadeus/pricing.js').PricingResult} PricingResult */
/** @typedef {import('../adapters/amadeus/pricing.js').PricingChange} PricingChange */
/** @typedef {import('../adapters/amadeus/availability.js').SegmentAvailability} SegmentAvailability */
/** @typedef {import('../errors/index.js').OfferUnavailableReason} OfferUnavailableReason */

/**
 * The user's pick: `offerId` is the whole‑trip offer (combined mode, or the priced combination of the
 * slice picks), `bySlice` the per‑slice picks of split mode (slice index → slice offer id).
 * @typedef {{ offerId?: string, bySlice: Record<number, string> }} OfferSelection
 */

/**
 * Outcome of `offers.reprice` (C‑21). `from` / `to` are the grand totals before and after (left out
 * when a side cannot be totalled); `changeReasons` names what moved (`grandTotal`, `currency`,
 * `travelerTotal`, `class`, `brandedFare`, `warning`) and `changes` lists each difference.
 * @typedef {Object} RepriceResult
 * @property {Offer} offer  The priced offer (its `raw` is the priced `FlightOffer`)
 * @property {boolean} changed
 * @property {Money} [from]
 * @property {Money} [to]
 * @property {string[]} changeReasons
 * @property {PricingChange[]} changes
 * @property {Issue[]} warnings  Provider warnings of the pricing answer, verbatim
 */

/**
 * Outcome of `offers.availability`. `seatsLeft` is only reported below 9 (9 means "9 or more", C‑9;
 * the raw count is `bookableSeats`); `available: false` comes with `reason` `'waitlist'` or
 * `'on_request'` (harder closures reject with `OfferUnavailableError`); `static: true` marks a verdict
 * taken from the offer's own seat count because no live answer was available.
 * @typedef {Object} OfferAvailability
 * @property {boolean} available
 * @property {number} [seatsLeft]
 * @property {number} [bookableSeats]
 * @property {OfferUnavailableReason} [reason]
 * @property {true} [static]
 * @property {SegmentAvailability[]} classes
 */

/**
 * The `offers` slice (docs/README.md §5) — memory only. `byId` holds the offers this module produced
 * or fetched (priced, upsold, combined, looked up by id), so they resolve even when the search
 * results were replaced; `repriceById` the last `RepriceResult` per offer (plus `at`, epoch ms).
 * @typedef {Object} OffersState
 * @property {{ offerId: string|null, bySlice: Readonly<Record<number, string>> }} selection
 * @property {Readonly<Record<string, OfferDetails>>} detailsById
 * @property {Readonly<Record<string, FareFamily[]>>} fareFamiliesById
 * @property {Readonly<Record<string, RepriceResult & { at: number }>>} repriceById
 * @property {Readonly<Record<string, Offer>>} byId
 */

/**
 * Public API of the module (`client.offers`). Beyond the errors of docs/api/05-search.md §3: every
 * function that takes an offer id throws / rejects with `ValidationError` for a missing id or a dot
 * segment before any request; `selectFareFamily` rejects with `AbortError{reason:'superseded'}` when
 * another pick was made while it loaded the families; after `destroy()` the network functions,
 * `select` and `deselect` reject / throw `AbortError{reason:'destroyed'}` while the reads
 * (`selection`, `selected`, `toUrl`, `fromUrl`, `share`, cached `details` / `brandedFares`) go on.
 * @typedef {Object} OffersApi
 * @property {(offerId: string, options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<Offer>} get
 * @property {(offerId: string, opts?: RequestOpts) => Promise<OfferDetails>} details
 * @property {(offerId: string, options?: { full?: boolean }, opts?: RequestOpts) => Promise<FareRules>} fareRules
 * @property {(offerId: string, opts?: RequestOpts) => Promise<FareFamily[]>} brandedFares
 * @property {(offerId: string, familyCode: string, opts?: RequestOpts) => Promise<Offer>} selectFareFamily
 * @property {(sliceOfferIds: string[], opts?: RequestOpts) => Promise<Offer>} combine
 * @property {(offerId: string, opts?: RequestOpts) => Promise<RepriceResult>} reprice
 * @property {(offerId: string, opts?: RequestOpts) => Promise<OfferAvailability>} availability
 * @property {(offerId: string, options?: { sliceIndex?: number }) => void} select
 * @property {(options?: { sliceIndex?: number }) => void} deselect
 * @property {() => OfferSelection} selection
 * @property {() => Offer|null} selected
 * @property {(offerId: string, opts?: RequestOpts) => Promise<SeatMap[]>} seatMapPreview
 * @property {(offerId: string, opts?: RequestOpts) => Promise<Service[]>} baggageOptions
 * @property {(offerId: string, opts?: RequestOpts) => Promise<{ kg: number, vsTypicalPct?: number }>} emissions
 * @property {(offerId: string, opts?: RequestOpts) => Promise<PriceLockOption[]>} priceLockOptions
 * @property {(offerId: string, options?: { base?: string }) => { url: string, text: string }} share
 * @property {(offerId: string, options?: { base?: string }) => string} toUrl
 * @property {(url?: string|{ href: string }) => { sessionId: string|undefined, offerId: string }|null} fromUrl
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'offers';
/** Tag of every request of this module (`http.abort('offers')`). */
const TAG = 'offers';
/**
 * Entries kept in each table of the slice (`byId`, `detailsById`, `fareFamiliesById`,
 * `repriceById`) before the oldest ones that belong to no selected offer are dropped.
 */
const MAX_CACHED_OFFERS = 200;
/**
 * How long after its wall‑clock reading a timestamp without a UTC offset has passed in every zone
 * (UTC−12 is the last one): such a value pins down no instant, so it only counts as over then.
 */
const LAST_ZONE_MS = 12 * 60 * 60 * 1000;
/** Amadeus prices at most six offers per request (one per slice). */
const MAX_COMBINED = 6;
/** Longest delay a timer takes without overflowing (2^31 − 1 ms). */
const MAX_TIMER_MS = 2147483647;
/** Layover thresholds of the derived warnings, in minutes (`bootstrap.limits` may override them). */
const LONG_LAYOVER_MINUTES = 360;
const SHORT_CONNECTION_MINUTES = 60;
/** Amadeus "PARAMETER COMBINATION INVALID/RESTRICTED": the offers cannot be priced together. */
const NOT_COMBINABLE_CODE = 2668;
/** Amadeus pricing codes that say why an offer is gone (C‑5). */
const UNAVAILABLE_REASONS = Object.freeze({ 34651: 'sold_out', 34107: 'withdrawn' });
/** Verdict reasons that leave the offer in place (a class on waitlist / request is not a closure). */
const SOFT_REASONS = new Set(['waitlist', 'on_request']);
/** Query parameters of an offer deep link. */
const URL_OFFER_PARAM = 'offer';
const URL_SESSION_PARAM = 'session';

/** @type {Readonly<OffersState['selection']>} */
const NO_SELECTION = Object.freeze({ offerId: null, bySlice: Object.freeze({}) });

/** @type {Readonly<OffersState>} */
const INITIAL = Object.freeze({
  selection: NO_SELECTION,
  detailsById: Object.freeze({}),
  fareFamiliesById: Object.freeze({}),
  repriceById: Object.freeze({}),
  byId: Object.freeze({}),
});

// ── small helpers (pure) ─────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** @param {unknown} v @returns {number|undefined} */
function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Own‑property read (ids are backend‑issued: `constructor` must not hit the prototype). */
function own(table, key) {
  return isObject(table) && Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : undefined;
}

/**
 * A copy of `table` with `entries` set, newest last (`__proto__` stays an ordinary key). Beyond
 * `MAX_CACHED_OFFERS` the oldest entries go, never one of `entries` nor a key listed in `keep`.
 * @template T
 * @param {Readonly<Record<string, T>>} table
 * @param {[string, T][]} entries
 * @param {Iterable<string>} [keep]
 * @returns {Record<string, T>}
 */
function withEntries(table, entries, keep = []) {
  const added = new Set(entries.map(([key]) => key));
  let all = [...Object.entries(table).filter(([key]) => !added.has(key)), ...entries];
  let excess = all.length - MAX_CACHED_OFFERS;
  if (excess > 0) {
    const kept = new Set(keep);
    all = all.filter(([key]) => {
      if (excess <= 0 || added.has(key) || kept.has(key)) return true;
      excess -= 1;
      return false;
    });
  }
  return Object.fromEntries(all);
}

/** A copy of `table` without `keys`; the same object when none of them is present. */
function withoutEntries(table, keys) {
  if (!keys.some((key) => own(table, key) !== undefined)) return table;
  return Object.fromEntries(Object.entries(table).filter(([k]) => !keys.includes(k)));
}

/**
 * `offers.selection` in its documented shape, whatever is in the store: the search module merges
 * patches into it and a snapshot restored from storage is not trusted. A well‑formed value is
 * returned as it is.
 * @param {unknown} value
 * @returns {OffersState['selection']}
 */
function selectionOf(value) {
  if (!isObject(value)) return NO_SELECTION;
  const offerId = str(value.offerId) ?? null;
  const picks = Object.entries(isObject(value.bySlice) ? value.bySlice : {});
  const valid = picks.filter(([index, id]) => /^\d+$/.test(index) && str(id) !== undefined);
  const sound =
    isObject(value.bySlice) && valid.length === picks.length && value.offerId === offerId;
  return sound
    ? /** @type {OffersState['selection']} */ (value)
    : { offerId, bySlice: Object.fromEntries(valid) };
}

/**
 * The slice with every table this module reads in place. A slice that has them all is returned as
 * it is; one registered by another script, or restored from a snapshot, is completed.
 * @param {unknown} slice
 * @returns {OffersState}
 */
function normalise(slice) {
  if (!isObject(slice)) return INITIAL;
  const selection = selectionOf(slice.selection);
  const tables = ['detailsById', 'fareFamiliesById', 'repriceById', 'byId'];
  if (selection === slice.selection && tables.every((key) => isObject(slice[key]))) {
    return /** @type {OffersState} */ (slice);
  }
  /** @type {Record<string, any>} */
  const out = { ...slice, selection };
  for (const key of tables) if (!isObject(out[key])) out[key] = {};
  return /** @type {OffersState} */ (out);
}

/** One comparable value for a selection (what is picked, slice by slice). */
function selectionKey(selection) {
  const picks = Object.entries(selection.bySlice).sort(([a], [b]) => Number(a) - Number(b));
  return JSON.stringify([selection.offerId, picks]);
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

/**
 * A usable offer id, or a `ValidationError`.
 * @param {unknown} offerId
 * @param {string} [path]
 * @returns {string}
 */
function assertOfferId(offerId, path = 'offerId') {
  const issue = offerIdIssue(offerId, path);
  if (issue) {
    throw invalid(
      issue.code === 'required' ? 'An offer id is required' : 'This is not an offer id',
      [issue]
    );
  }
  return /** @type {string} */ (offerId);
}

/**
 * What is wrong with an offer id, if anything: it is missing, or it is a dot segment — the id
 * travels as a path segment (`/v1/flights/offers/{id}`), where `.` / `..` would address another
 * route however they are encoded.
 * @param {unknown} offerId
 * @param {string} path
 * @returns {ValidationIssue|undefined}
 */
function offerIdIssue(offerId, path) {
  const id = str(offerId);
  if (id === undefined) return { path, code: 'required', message: 'expected a non-empty offer id' };
  if (id === '.' || id === '..') {
    return { path, code: 'invalid', message: 'a dot segment is not an offer id' };
  }
  return undefined;
}

/**
 * A slice index option: `undefined` when absent, a non‑negative integer otherwise.
 * @param {unknown} value
 * @returns {number|undefined}
 */
function sliceIndexOf(value) {
  if (value === undefined || value === null) return undefined;
  if (!Number.isInteger(value) || /** @type {number} */ (value) < 0) {
    throw invalid('sliceIndex must be a non-negative integer', [
      { path: 'sliceIndex', code: 'type', message: 'expected a non-negative integer' },
    ]);
  }
  return /** @type {number} */ (value);
}

/**
 * Epoch ms of an ISO timestamp, `undefined` when it is absent or unreadable. A value without a UTC
 * offset is never read in the zone of the host (C‑1): it stands for the moment that wall clock has
 * passed in every zone, so an expiry given that way is enforced late rather than at a time that
 * depends on where the browser is.
 * @param {unknown} value
 * @returns {number|undefined}
 */
function instantOf(value) {
  const text = str(value);
  if (text === undefined) return undefined;
  try {
    const parsed = parseLocal(text);
    const wall = parsed.wall.getTime();
    return parsed.offsetMinutes === null
      ? wall + LAST_ZONE_MS
      : wall - parsed.offsetMinutes * 60000;
  } catch {
    return undefined;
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

/** True for the synthesised offer of split mode (`raw` = one `FlightOffer` per slice). */
function isCombined(offer) {
  return Array.isArray(offer.raw) && offer.raw.length > 1;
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
  for (const slice of Array.isArray(offer.slices) ? offer.slices : []) {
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

/** Numeric Amadeus codes an `ApiError` carries (`issues`, or the problem's `errors` extension). */
function issueCodes(error) {
  /** @type {number[]} */
  const out = [];
  const lists = [error.issues, isObject(error.problem) ? error.problem.errors : undefined];
  for (const list of lists) {
    for (const issue of Array.isArray(list) ? list : []) {
      const code = isObject(issue) ? num(issue.code) : undefined;
      if (code !== undefined && !out.includes(code)) out.push(code);
    }
  }
  return out;
}

/** `FareRules.penalties` a `Conditions` summary implies when the offer carries no rule list. */
function penaltiesOf(conditions) {
  /** @type {FareRules['penalties']} */
  const out = [];
  if (!isObject(conditions)) return out;
  if (isObject(conditions.changePenalty)) {
    out.push({ type: 'change', when: 'before_departure', amount: conditions.changePenalty });
  }
  if (isObject(conditions.cancelPenalty)) {
    out.push({ type: 'cancel', when: 'before_departure', amount: conditions.cancelPenalty });
  }
  return out;
}

/** `FareRules` of one raw `FlightOffer` that carries `fareRules`, else `undefined`. */
function rulesOfRaw(raw, currency) {
  if (!isObject(raw) || !isObject(raw.fareRules)) return undefined;
  return fromFareRules(raw.fareRules, raw.pricingOptions, {
    instantTicketingRequired:
      typeof raw.instantTicketingRequired === 'boolean' ? raw.instantTicketingRequired : undefined,
    currency,
  }).fareRules;
}

/**
 * One `FareRules` for an offer out of the rules of its parts: a single part as it is, several parts
 * under the offer's own (most restrictive) summary with their penalties and texts concatenated.
 * @param {Offer} offer
 * @param {FareRules[]} parts
 * @returns {FareRules}
 */
function mergeRules(offer, parts) {
  if (parts.length === 1) return parts[0];
  const summary = isObject(offer.conditions)
    ? offer.conditions
    : { refundable: false, changeable: false };
  if (parts.length === 0) return { summary, penalties: penaltiesOf(summary), raw: [] };
  return {
    summary,
    penalties: parts.flatMap((p) => (Array.isArray(p.penalties) ? p.penalties : [])),
    raw: parts.flatMap((p) => (Array.isArray(p.raw) ? p.raw : [])),
  };
}

/** Fare rules an offer can state on its own: every part carries a rule list, else `undefined`. */
function localRules(offer) {
  const parts = rawParts(offer);
  const currency = str(offer.price?.total?.currency);
  const rules = parts.map((raw) => rulesOfRaw(raw, currency));
  if (parts.length === 0 || rules.some((r) => r === undefined)) return undefined;
  return mergeRules(offer, /** @type {FareRules[]} */ (rules));
}

/**
 * Warning codes derived from an offer (BACKEND-MAPPING §2.3 `offers.details`), in a stable order.
 * @param {Offer} offer
 * @param {{ longLayover: number, shortConnection: number }} thresholds  minutes
 * @returns {string[]}
 */
function deriveWarnings(offer, thresholds) {
  const found = new Set();
  if (offer.selfTransfer === true) found.add('self_transfer');
  for (const slice of Array.isArray(offer.slices) ? offer.slices : []) {
    if (!isObject(slice)) continue;
    for (const layover of Array.isArray(slice.layovers) ? slice.layovers : []) {
      if (!isObject(layover)) continue;
      if (layover.overnight === true) found.add('overnight_layover');
      if (layover.airportChange === true) found.add('airport_change');
      if (layover.selfTransfer === true) found.add('self_transfer');
      const minutes = num(layover.durationMinutes);
      if (minutes !== undefined && minutes >= thresholds.longLayover) found.add('long_layover');
      if (minutes !== undefined && minutes > 0 && minutes < thresholds.shortConnection) {
        found.add('short_connection');
      }
    }
    for (const segment of Array.isArray(slice.segments) ? slice.segments : []) {
      if (!isObject(segment)) continue;
      if (segment.blacklistedInEU === true) found.add('blacklisted_in_eu');
      if (Array.isArray(segment.technicalStops) && segment.technicalStops.length > 0) {
        found.add('technical_stop');
      }
    }
  }
  if (offer.multiplePnrs === true) found.add('multiple_pnrs');
  if (offer.instantTicketingRequired === true) found.add('instant_ticketing_required');
  if (offer.paymentCardRequired === true) found.add('payment_card_required');
  const order = [
    'self_transfer',
    'airport_change',
    'overnight_layover',
    'long_layover',
    'short_connection',
    'technical_stop',
    'blacklisted_in_eu',
    'multiple_pnrs',
    'instant_ticketing_required',
    'payment_card_required',
  ];
  return order.filter((code) => found.has(code));
}

/** Amenities of every segment of an offer, keyed by segment id (`[]` for a segment without any). */
function amenitiesBySegment(offer) {
  /** @type {[string, Amenity[]][]} */
  const entries = [];
  for (const slice of Array.isArray(offer.slices) ? offer.slices : []) {
    for (const segment of isObject(slice) && Array.isArray(slice.segments) ? slice.segments : []) {
      const id = isObject(segment) ? str(segment.id) : undefined;
      if (id === undefined) continue;
      entries.push([id, Array.isArray(segment.amenities) ? segment.amenities : []]);
    }
  }
  return Object.fromEntries(entries);
}

/**
 * What a priced offer keeps from the offer it replaces: its id (the store is keyed by it, and an
 * id the backend issued need not end with the wire id the adapters scope by), result tags, its
 * place in a split search (`sliceIndex`, `combinableWith`), the session expiry when pricing stated
 * none, the hold policy and the rank / delta of its fare family — none of which a pricing answer
 * can tell.
 * @param {Offer|undefined} previous
 * @param {Offer} next
 * @returns {Offer}
 */
function carryOver(previous, next) {
  if (!isObject(previous)) return next;
  /** @type {Record<string, any>} */
  const out = { ...next };
  if (str(previous.id) !== undefined) out.id = previous.id;
  if (Array.isArray(previous.tags) && previous.tags.length && !(next.tags || []).length) {
    out.tags = [...previous.tags];
  }
  if (str(out.expiresAt) === undefined && str(previous.expiresAt) !== undefined) {
    out.expiresAt = previous.expiresAt;
  }
  for (const key of ['sliceIndex', 'combinableWith', 'hold']) {
    if (out[key] === undefined && previous[key] !== undefined) out[key] = previous[key];
  }
  const before = previous.fareFamily;
  if (isObject(before) && isObject(out.fareFamily) && before.code === out.fareFamily.code) {
    out.fareFamily = { ...out.fareFamily, tier: before.tier, priceDelta: before.priceDelta };
    if (before.isCurrent !== undefined) out.fareFamily.isCurrent = before.isCurrent;
    if (before.sliceIndex !== undefined) out.fareFamily.sliceIndex = before.sliceIndex;
  }
  return /** @type {Offer} */ (out);
}

/** First value of a parsed query parameter. */
function firstValue(v) {
  return str(Array.isArray(v) ? v[0] : v);
}

/** The entries of a csv query value (`'bags, other-services'`, or an array of such). */
function csv(v) {
  if (Array.isArray(v)) return v.flatMap(csv);
  return String(v ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the `offers` module (`client.offers`). Registers the `offers` slice (memory only; left as
 * it is when another script registered it first), subscribes to its selection and returns the API
 * behind the access guard (`offers.*` is `'open'` by default). Effects: state `offers` (initial) ·
 * store subscription · timer (only when the slice already holds a selection that will expire);
 * both are released by `destroy()`.
 * @param {ModuleContext} ctx
 * @returns {OffersApi}
 */
export function createOffersModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL });

  /** Timers armed by this module (the selection expiry), cleared by `destroy()`. */
  const timers = new Set();
  /** @type {unknown} */
  let expiryTimer = null;
  let destroyed = false;
  /** Picks whose expiry was already announced (reset when the selection changes). */
  const notified = new Set();
  /** Bumped by every pick: a pick still waiting for its fare families under an older value lost. */
  let picks = 0;
  /**
   * Pricing calls in flight per offer id: how many started, the latest one whose answer was stored
   * and how many are still out (the entry goes with the last of them).
   * @type {Map<string, { started: number, stored: number, pending: number }>}
   */
  const pricing = new Map();

  // ── state access ──

  /** @returns {OffersState} the slice, completed when another script registered or restored it */
  function state() {
    return normalise(ctx.store.get(SLICE));
  }

  /**
   * Write the slice: `change` receives the completed slice and returns the keys to replace.
   * @param {(s: OffersState) => Partial<OffersState>} change
   * @param {string} action
   */
  function update(change, action) {
    ctx.store.set(
      SLICE,
      (/** @type {unknown} */ s) => {
        const base = normalise(s);
        return { ...base, ...change(base) };
      },
      { action }
    );
  }

  /** The `search` slice when the search module registered one. */
  function searchState() {
    const s = ctx.store.get('search');
    return isObject(s) ? s : undefined;
  }

  /** Id of the current search session, when there is one. */
  function searchSessionId() {
    return str(searchState()?.sessionId);
  }

  /**
   * Session ids the offers of the current search are scoped under: the session itself and, after a
   * fan‑out, the session of each slice (`search.meta.sessionIds`, C‑8).
   * @returns {string[]}
   */
  function searchScopes() {
    const search = searchState();
    const meta = isObject(search?.meta) ? search.meta : {};
    const scopes = [search?.sessionId, ...(Array.isArray(meta.sessionIds) ? meta.sessionIds : [])];
    return /** @type {string[]} */ (scopes.map(str).filter((scope) => scope !== undefined));
  }

  /** True when `offerId` is scoped under the current search session (or one of its slice sessions). */
  function inCurrentSearch(offerId) {
    return searchScopes().some((scope) => offerId.startsWith(`${scope}:`));
  }

  /** Search session an offer id belongs to: the current one when it scopes the id, else its prefix. */
  function sessionOf(offerId) {
    return inCurrentSearch(offerId) ? searchSessionId() : unscopeId(offerId).sessionId;
  }

  /**
   * An offer of the search results: `search.offers.byId` (where the search module keeps every offer
   * of the session), then per‑slice lists that hold the offers themselves.
   * @param {string} offerId
   * @returns {Offer|undefined}
   */
  function findInSearch(offerId) {
    const search = searchState();
    const listed = own(isObject(search?.offers) ? search.offers.byId : undefined, offerId);
    if (isSdkOffer(listed)) return listed;
    for (const list of Array.isArray(search?.sliceOffers) ? search.sliceOffers : []) {
      for (const offer of Array.isArray(list) ? list : []) {
        if (isSdkOffer(offer) && offer.id === offerId) return offer;
      }
    }
    return undefined;
  }

  /**
   * An offer from the store: this module's own copies first (always the latest priced version), then
   * the search results.
   * @param {string} offerId
   * @returns {Offer|undefined}
   */
  function findOffer(offerId) {
    const mine = own(state().byId, offerId);
    return isSdkOffer(mine) ? mine : findInSearch(offerId);
  }

  /**
   * True when `offerId` is one of the results of the current search (the offers this module mirrors
   * into `search.offers.byId` are not: they are not listed in `allIds`). The per‑slice lists hold
   * offer ids, as the search module keeps them, or the offers themselves.
   * @param {string} offerId
   * @returns {boolean}
   */
  function listedInSearch(offerId) {
    const search = searchState();
    const allIds = isObject(search?.offers) ? search.offers.allIds : undefined;
    if (Array.isArray(allIds) && allIds.includes(offerId)) return true;
    return (Array.isArray(search?.sliceOffers) ? search.sliceOffers : []).some(
      (list) =>
        Array.isArray(list) &&
        list.some((entry) => (isObject(entry) ? entry.id : entry) === offerId)
    );
  }

  /**
   * True when an offer stems from the current search: its id is scoped under the session, it is one
   * of the results, or — a combined offer — its per‑slice offers are (fan‑out scopes differ, C‑8).
   * @param {Offer} offer
   * @returns {boolean}
   */
  function partOfSearch(offer) {
    if (inCurrentSearch(offer.id) || listedInSearch(offer.id)) return true;
    return partIdsOf(offer).some((id) => id !== offer.id && listedInSearch(id));
  }

  /** Ids currently picked (the whole‑trip offer and the slice picks). */
  function selectedIds() {
    const { offerId, bySlice } = state().selection;
    return [offerId, ...Object.values(bySlice)].filter((id) => typeof id === 'string');
  }

  /**
   * Keep `offers` in `offers.byId` (newest last, capped, never dropping a selected offer) and mirror
   * them into `search.offers.byId` when that slice exists.
   * @param {Offer[]} offers
   * @param {string} action
   */
  function remember(offers, action) {
    const list = offers.filter(isSdkOffer);
    if (list.length === 0 || destroyed) return;
    const entries = list.map((offer) => /** @type {[string, Offer]} */ ([offer.id, offer]));
    const ids = list.map((offer) => offer.id);
    const picked = selectedIds();
    update((s) => ({ byId: withEntries(s.byId, entries, picked) }), action);
    const search = searchState();
    if (ctx.store.hasSlice('search') && isObject(search?.offers) && isObject(search.offers.byId)) {
      ctx.store.set(
        'search',
        (/** @type {Record<string, any>} */ s) => ({
          ...s,
          offers: {
            ...s.offers,
            byId: Object.fromEntries([
              ...Object.entries(s.offers.byId).filter(([id]) => !ids.includes(id)),
              ...entries,
            ]),
          },
        }),
        { action }
      );
    }
    // A selected offer may have come back with another expiry.
    if (ids.some((id) => picked.includes(id))) armExpiry();
  }

  /** Emit an event unless the module was destroyed. */
  function emit(event, payload) {
    if (!destroyed) ctx.events.emit(event, payload);
  }

  // ── request plumbing ──

  /** Refuse to work for a destroyed module (`AbortError{reason:'destroyed'}`). */
  function assertAlive() {
    if (destroyed) {
      throw new AbortError('The offers module was destroyed', { reason: 'destroyed' });
    }
  }

  /**
   * Await a request of the module. An answer that arrives after `destroy()` is not applied: the
   * call rejects with `AbortError{reason:'destroyed'}` instead (a request sent under the caller's
   * own `tag` is not aborted with the module's).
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
   * `RequestOpts` for one call of this module: tagged, the caller's options on top, `query` merged
   * (the caller's values win, except `include`, a list its entries are added to).
   * @param {RequestOpts|undefined} opts
   * @param {Record<string, unknown>} [query]
   * @returns {RequestOpts}
   */
  function requestOpts(opts, query) {
    const given = isPlainObject(opts) ? opts : {};
    /** @type {RequestOpts} */
    const out = { ...given, tag: str(given.tag) ?? TAG };
    if (query && Object.keys(query).length > 0) {
      const extra = isPlainObject(given.query) ? given.query : {};
      out.query = { ...query, ...extra };
      if (query.include !== undefined && extra.include !== undefined) {
        out.query.include = [...new Set([query.include, extra.include].flatMap(csv))].join(',');
      }
    }
    return out;
  }

  /** `Place`s the places module indexed so far (hydrates the partial places of Amadeus answers). */
  function placesLookup() {
    const places = ctx.store.get('places');
    return isObject(places) && isObject(places.byCode) ? places.byCode : undefined;
  }

  /**
   * Conversion context for the adapters: id scope(s), places, the search params when the offer is
   * part of the current search, the expiry to stamp on the converted offers.
   * @param {string} offerId
   * @param {Record<string, unknown>} fields
   */
  function conversionContext(offerId, fields) {
    /** @type {Record<string, unknown>} */
    const out = { ...fields };
    const places = placesLookup();
    if (places) out.places = places;
    const search = searchState();
    if (inCurrentSearch(offerId) && isObject(search?.params)) out.params = search.params;
    for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
    return out;
  }

  /** Publish what a failure says about the offer (`offer:unavailable` / `offer:expired`). */
  function announce(error, offerId) {
    if (error instanceof OfferUnavailableError) {
      emit('offer:unavailable', {
        offerId: error.offerId ?? offerId,
        reason: error.reason,
        error,
      });
    } else if (error instanceof OfferExpiredError) {
      emit('offer:expired', { offerId: error.offerId ?? offerId, error });
    }
    return error;
  }

  /**
   * What a failed pricing call means for the offer(s) (BACKEND-MAPPING §2.3, C‑5): Amadeus 2668 →
   * `ValidationError` (not combinable), sell failures and any other rejected request →
   * `OfferUnavailableError`; aborts, auth, rate limits, price changes and server faults pass through.
   * @param {unknown} error
   * @param {string} offerId
   * @param {string[]} offerIds
   * @returns {unknown}
   */
  function pricingFailure(error, offerId, offerIds) {
    if (!(error instanceof ApiError)) return error;
    const codes = issueCodes(error);
    if (codes.includes(NOT_COMBINABLE_CODE)) {
      return invalid(
        'These flights cannot be combined into one itinerary',
        [
          {
            path: 'sliceOfferIds',
            code: 'not_combinable',
            message: error.message,
            params: { offerIds, providerCode: NOT_COMBINABLE_CODE },
          },
        ],
        { cause: error, requestId: error.requestId, details: { problem: error.problem } }
      );
    }
    if (error instanceof OfferUnavailableError || error instanceof OfferExpiredError) {
      // The backend can only name the wire id it was sent; callers know the offer by its SDK id.
      error.offerId = offerId;
      return announce(error, offerId);
    }
    if (
      error instanceof AuthError ||
      error instanceof RateLimitError ||
      error instanceof PriceChangedError ||
      error instanceof NotFoundError ||
      error instanceof SearchExpiredError
    ) {
      return error;
    }
    const known = codes.find((code) => own(UNAVAILABLE_REASONS, String(code)) !== undefined);
    if (known === undefined && error.status !== 400) return error;
    return announce(
      new OfferUnavailableError(error.message, {
        offerId,
        reason: known === undefined ? 'withdrawn' : UNAVAILABLE_REASONS[known],
        status: error.status || undefined,
        problem: error.problem,
        issues: error.issues,
        requestId: error.requestId,
        cause: error,
      }),
      offerId
    );
  }

  /** Reject an offer whose validity has run out (`OfferExpiredError`, inferred locally). */
  function assertNotExpired(offer) {
    const at = instantOf(offer.expiresAt);
    if (at !== undefined && at <= ctx.now()) {
      throw announce(
        new OfferExpiredError(`Offer ${offer.id} has expired`, {
          offerId: offer.id,
          details: { expiresAt: offer.expiresAt },
        }),
        offer.id
      );
    }
  }

  /** Reject a pick made after the search session (or the offer itself) expired. */
  function assertSelectable(offer) {
    const search = searchState();
    const now = ctx.now();
    const past = (value) => {
      const at = instantOf(value);
      return at !== undefined && at <= now;
    };
    const mine = partOfSearch(offer);
    const sessionGone = mine && (search?.status === 'expired' || past(search?.expiresAt));
    if (sessionGone || past(offer.expiresAt)) {
      throw new SearchExpiredError('The search has expired: search again to select this offer', {
        sessionId: mine ? searchSessionId() : sessionOf(offer.id),
        details: { offerId: offer.id },
      });
    }
  }

  // ── lookup ──

  /**
   * Convert the answer of `GET /v1/flights/offers/{id}`: an `Offer` as it is, a raw `FlightOffer`
   * (or several, for a combined id) through the adapters, scoped so that the id asked for comes
   * back — the store is keyed by it, whatever id the answer carries.
   * @param {Record<string, any>} res
   * @param {string} offerId
   * @returns {Offer|undefined}
   */
  function offerFromLookup(res, offerId) {
    const data = res.data;
    if (isSdkOffer(data)) return data.id === offerId ? data : { ...data, id: offerId };
    const candidates = Array.isArray(data)
      ? data
      : isObject(data) && Array.isArray(data.flightOffers)
        ? data.flightOffers
        : [data];
    const wires = candidates.filter(isWireOffer);
    if (wires.length === 0) return undefined;
    const meta = isObject(res.meta) ? res.meta : {};
    const session = str(meta.sessionId) ?? sessionOf(offerId);
    const context = (scope) =>
      conversionContext(offerId, {
        sessionId: scope,
        dictionaries: isObject(meta.dictionaries) ? meta.dictionaries : undefined,
        expiresAt: str(meta.expiresAt),
      });
    if (wires.length === 1) {
      return fromFlightOffer(wires[0], context(scopeFor(offerId, wires[0].id) ?? session));
    }
    // A combined id names its parts relative to the session; a part of a fan‑out search carries
    // the session of its own slice (`s1:s1-0:2+s1-1:2`, C‑8).
    const parts = (unscopeId(offerId, session).id ?? offerId).split('+');
    const scopes = wires.map(
      (wire, i) =>
        (parts.length === wires.length ? scopeFor(parts[i], wire.id) : undefined) ?? session
    );
    const combined = combineOffers(
      wires.map((wire, i) => fromFlightOffer(wire, context(scopes[i]))),
      { sessionId: session }
    );
    return combined ? { ...combined, id: offerId } : undefined;
  }

  /**
   * The offer with this id: from the store, else from the backend's offer cache.
   * @param {string} offerId
   * @param {RequestOpts} [opts]
   * @returns {Promise<Offer>}
   */
  async function resolve(offerId, opts) {
    assertAlive();
    const known = findOffer(offerId);
    if (known) return known;
    const res = await settled(
      ctx.http.get(ctx.endpoints.get('offers.get', { id: offerId }), requestOpts(opts))
    );
    const offer = offerFromLookup(res, offerId);
    if (!offer) {
      throw new NotFoundError(`Offer ${offerId} was not found`, { requestId: res.requestId });
    }
    remember([offer], 'offers/get');
    return offer;
  }

  /** @type {OffersApi['get']} */
  async function get(offerId, options = {}, opts) {
    const id = assertOfferId(offerId);
    // A fresh offer is a reprice: it answers to the access key of `offers.reprice` as well.
    if (isPlainObject(options) && options.fresh === true) {
      return (await guarded.reprice(id, opts)).offer;
    }
    return resolve(id, opts);
  }

  // ── pricing (reprice / combine / fare rules) ──

  /**
   * Id scopes of an offer for the pricing adapter: the scope of a plain offer, or — for a combined
   * one — the scope of each per‑slice offer (they may come from different fan‑out sessions, C‑8).
   * @param {Offer} offer
   * @returns {{ sessionId: string|undefined, sessionIds?: (string|undefined)[] }}
   */
  function scopesOf(offer) {
    const raws = rawParts(offer);
    if (!isCombined(offer)) {
      return { sessionId: scopeFor(offer.id, raws[0]?.id) ?? unscopeId(offer.id).sessionId };
    }
    const parts = partIdsOf(offer);
    const sessionId = sessionOf(offer.id);
    if (parts.length !== raws.length) return { sessionId };
    return { sessionId, sessionIds: parts.map((id, i) => scopeFor(id, raws[i].id) ?? sessionId) };
  }

  /**
   * One pricing round trip through the adapter. A single offer whose id the backend did not echo is
   * still read under the id that was sent (C‑3), so a priced offer never changes identity.
   * @param {string} key  endpoint key (`offers.reprice` / `offers.combine`)
   * @param {Offer[]} offers  what to price, in request order
   * @param {Record<string, unknown>} context  conversion context (scopes, ids, expiry)
   * @param {RequestOpts} [opts]
   * @param {{ include?: string[] }} [pricing]
   * @returns {Promise<PricingResult>}
   */
  async function price(key, offers, context, opts, pricing = {}) {
    const request = toPricingRequest(offers, { forceClass: true, fareRules: true, ...pricing });
    /** @type {Record<string, unknown>} */
    const query = { forceClass: request.query.forceClass };
    // `include` is a csv parameter (C‑34).
    if (request.query.include?.length) query.include = request.query.include.join(',');
    assertAlive();
    const res = await settled(
      ctx.http.post(ctx.endpoints.get(key), request.body, requestOpts(opts, query))
    );
    const sent = request.body.data.flightOffers;
    const got =
      isObject(res.data) && Array.isArray(res.data.flightOffers) ? res.data.flightOffers : [];
    let map = request.map;
    const sentId = Array.isArray(sent) && sent.length === 1 ? String(sent[0].id) : undefined;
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
    return fromPricingResponse(res, {
      map,
      previous: offers,
      ctx: { ...context, expiresAt: str(meta.expiresAt) ?? context.expiresAt },
    });
  }

  /** Earliest of the offers' expiries, as given (`undefined` when none states one). */
  function earliestExpiry(offers) {
    let best;
    for (const offer of offers) {
      const at = instantOf(offer.expiresAt);
      if (at !== undefined && (best === undefined || at < best.at)) {
        best = { at, value: offer.expiresAt };
      }
    }
    return best?.value;
  }

  /**
   * Open a pricing turn for `id`. The function returned closes it: called with `true` once the
   * answer is in, it tells whether that answer may be stored — it may unless a call that started
   * later has stored its own already (answers can come back in any order, the latest call wins).
   * @param {string} id
   * @returns {(answered: boolean) => boolean}
   */
  function pricingTurn(id) {
    const entry = pricing.get(id) ?? { started: 0, stored: 0, pending: 0 };
    pricing.set(id, entry);
    entry.started += 1;
    entry.pending += 1;
    const mine = entry.started;
    let open = true;
    return (answered) => {
      if (!open) return false;
      open = false;
      entry.pending -= 1;
      if (entry.pending === 0 && pricing.get(id) === entry) pricing.delete(id);
      if (!answered || destroyed || mine < entry.stored) return false;
      entry.stored = mine;
      return true;
    };
  }

  /**
   * Price one stored offer again and store the outcome (unless a later call for the same offer
   * stored its own meanwhile: the outcome is then only returned).
   * @param {string} key
   * @param {Offer} offer
   * @param {RequestOpts} [opts]
   * @returns {Promise<RepriceResult>}
   */
  async function repriceOffer(key, offer, opts) {
    assertNotExpired(offer);
    const parts = isCombined(offer) ? partIdsOf(offer) : [];
    const close = pricingTurn(offer.id);
    /** @type {PricingResult} */
    let result;
    try {
      result = await price(
        key,
        [offer],
        conversionContext(offer.id, { ...scopesOf(offer), expiresAt: str(offer.expiresAt) }),
        opts
      );
    } catch (e) {
      close(false);
      throw pricingFailure(e, offer.id, parts.length ? parts : [offer.id]);
    }
    const fresh = isCombined(offer)
      ? result.combined && { ...result.combined, id: offer.id }
      : result.offers[0];
    if (!isSdkOffer(fresh)) {
      close(false);
      throw announce(
        new OfferUnavailableError(`Offer ${offer.id} could not be priced`, {
          offerId: offer.id,
          reason: 'withdrawn',
        }),
        offer.id
      );
    }
    const priced = carryOver(offer, fresh);
    /** @type {RepriceResult} */
    const outcome = {
      offer: priced,
      changed: result.changed,
      changeReasons: result.changeReasons,
      changes: result.changes,
      warnings: result.warnings,
    };
    if (result.from) outcome.from = result.from;
    if (result.to) outcome.to = result.to;
    if (!close(true)) return outcome;

    ctx.store.batch(() => {
      const pricedParts = isCombined(offer)
        ? result.offers.map((part) => carryOver(findOffer(part.id), part))
        : [];
      remember([...pricedParts, priced], 'offers/reprice');
      update(
        (s) => ({
          repriceById: withEntries(
            s.repriceById,
            [[priced.id, { ...outcome, at: ctx.now() }]],
            selectedIds()
          ),
          // The details were assembled from the payload that has just been replaced.
          detailsById: withoutEntries(s.detailsById, [priced.id]),
        }),
        'offers/reprice'
      );
    });
    if (outcome.changed) {
      emit('offer:priceChanged', {
        offerId: priced.id,
        offer: priced,
        from: outcome.from,
        to: outcome.to,
        changeReasons: outcome.changeReasons,
      });
    }
    return outcome;
  }

  /** @type {OffersApi['reprice']} */
  async function reprice(offerId, opts) {
    const id = assertOfferId(offerId);
    return repriceOffer('offers.reprice', await resolve(id, opts), opts);
  }

  /** @type {OffersApi['combine']} */
  async function combine(sliceOfferIds, opts) {
    if (!Array.isArray(sliceOfferIds) || sliceOfferIds.length === 0) {
      throw invalid('At least one slice offer is required', [
        { path: 'sliceOfferIds', code: 'required', message: 'expected an array of offer ids' },
      ]);
    }
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (sliceOfferIds.length > MAX_COMBINED) {
      issues.push({
        path: 'sliceOfferIds',
        code: 'too_many',
        message: `at most ${MAX_COMBINED} slice offers can be combined`,
        params: { max: MAX_COMBINED, actual: sliceOfferIds.length },
      });
    }
    sliceOfferIds.forEach((id, i) => {
      const issue = offerIdIssue(id, `sliceOfferIds[${i}]`);
      if (issue) {
        issues.push(issue);
      } else if (sliceOfferIds.indexOf(id) !== i) {
        issues.push({
          path: `sliceOfferIds[${i}]`,
          code: 'duplicate',
          message: 'the same offer is listed twice',
        });
      }
    });
    if (issues.length) throw invalid('These offers cannot be combined', issues);

    /** @type {Offer[]} */
    let offers = [];
    for (const id of sliceOfferIds) offers.push(await resolve(id, opts));
    // Slice offers are priced in trip order, whatever order they were picked in.
    const sliceOf = (offer) => /** @type {Record<string, any>} */ (offer).sliceIndex;
    if (offers.every((offer) => Number.isInteger(sliceOf(offer)))) {
      offers = [...offers].sort((a, b) => sliceOf(a) - sliceOf(b));
    }
    const ids = offers.map((offer) => offer.id);
    offers.forEach((offer, i) => {
      const path = `sliceOfferIds[${sliceOfferIds.indexOf(offer.id)}]`;
      if (isCombined(offer)) {
        issues.push({
          path,
          code: 'already_combined',
          message: 'a combined offer cannot be combined again',
        });
      }
      for (let k = 0; k < i; k++) {
        if (!combinable(offers[k], offer)) {
          issues.push({
            path,
            code: 'not_combinable',
            message: `cannot be combined with ${ids[k]}`,
            params: { with: ids[k] },
          });
        }
      }
    });
    if (issues.length) {
      throw invalid('These flights cannot be combined into one itinerary', issues);
    }
    if (offers.length === 1) return (await repriceOffer('offers.combine', offers[0], opts)).offer;

    offers.forEach(assertNotExpired);
    const sessionId =
      (offers.some(partOfSearch) ? searchSessionId() : undefined) ?? unscopeId(ids[0]).sessionId;
    const name = ids.join('+');
    const close = pricingTurn(name);
    /** @type {PricingResult} */
    let result;
    try {
      result = await price(
        'offers.combine',
        offers,
        conversionContext(ids[0], {
          sessionId,
          sessionIds: offers.map((o) => scopeFor(o.id, rawParts(o)[0]?.id) ?? sessionId),
          ids,
          expiresAt: earliestExpiry(offers),
        }),
        opts
      );
    } catch (e) {
      close(false);
      throw pricingFailure(e, name, ids);
    }
    if (!isSdkOffer(result.combined) || result.offers.length !== offers.length) {
      close(false);
      throw announce(
        new OfferUnavailableError('The selected flights could not be priced together', {
          offerId: name,
          reason: 'withdrawn',
        }),
        name
      );
    }
    const combined = result.combined;
    // A later call for the same flights stored its answer already: this one is only returned.
    if (!close(true)) return combined;

    ctx.store.batch(() => {
      const parts = result.offers.map((part, i) => carryOver(offers[i], part));
      remember([...parts, combined], 'offers/combine');
      /** @type {RepriceResult & { at: number }} */
      const record = {
        offer: combined,
        changed: result.changed,
        changeReasons: result.changeReasons,
        changes: result.changes,
        warnings: result.warnings,
        at: ctx.now(),
      };
      if (result.from) record.from = result.from;
      if (result.to) record.to = result.to;
      update(
        (s) => ({
          repriceById: withEntries(s.repriceById, [[combined.id, record]], selectedIds()),
          detailsById: withoutEntries(s.detailsById, [combined.id, ...ids]),
        }),
        'offers/combine'
      );
    });
    if (result.changed) {
      emit('offer:priceChanged', {
        offerId: combined.id,
        offer: combined,
        from: result.from,
        to: result.to,
        changeReasons: result.changeReasons,
      });
    }
    return combined;
  }

  /** @type {OffersApi['fareRules']} */
  async function fareRules(offerId, options = {}, opts) {
    const id = assertOfferId(offerId);
    const full = isPlainObject(options) && options.full === true;
    const offer = await resolve(id, opts);
    if (rawParts(offer).length === 0) {
      // No provider payload to price from: the backend‑defined route answers `FareRules` directly.
      const res = await settled(
        ctx.http.get(
          ctx.endpoints.get('offers.fareRules', { id }),
          requestOpts(opts, full ? { full: true } : undefined)
        )
      );
      const data = isObject(res.data) ? res.data : {};
      const summary = isObject(data.summary) ? data.summary : offer.conditions;
      return {
        summary,
        penalties: Array.isArray(data.penalties) ? data.penalties : penaltiesOf(summary),
        raw: Array.isArray(data.raw) ? data.raw : [],
      };
    }
    if (!full) {
      const local = localRules(offer);
      if (local) return local;
    }
    /** @type {PricingResult} */
    let result;
    try {
      result = await price(
        'offers.reprice',
        [offer],
        conversionContext(id, { ...scopesOf(offer), expiresAt: str(offer.expiresAt) }),
        opts,
        full ? { include: ['detailed-fare-rules'] } : {}
      );
    } catch (e) {
      throw pricingFailure(e, id, [id]);
    }
    const priced = result.combined ?? result.offers[0] ?? offer;
    const currency = str(priced.price?.total?.currency);
    const rules = mergeRules(
      priced,
      result.offers
        .flatMap((o) => rawParts(o).map((raw) => rulesOfRaw(raw, currency)))
        .filter((r) => r !== undefined)
    );
    return result.detailedFareRules.length
      ? { ...rules, raw: result.detailedFareRules.map((text) => ({ ...text })) }
      : rules;
  }

  // ── details ──

  /** Layover thresholds: the constants, unless `bootstrap.limits` states its own. */
  function thresholds() {
    const bootstrap = ctx.store.get('bootstrap');
    const limits = isObject(bootstrap) && isObject(bootstrap.limits) ? bootstrap.limits : {};
    const positive = (v, fallback) => {
      const n = num(v);
      return n !== undefined && n > 0 ? n : fallback;
    };
    return {
      longLayover: positive(limits.longLayoverMinutes, LONG_LAYOVER_MINUTES),
      shortConnection: positive(limits.shortConnectionMinutes, SHORT_CONNECTION_MINUTES),
    };
  }

  /** Report a details view to telemetry (`view_item`); telemetry never breaks the call. */
  function trackView(offer) {
    if (destroyed) return;
    try {
      const total = isObject(offer.price) ? offer.price.total : undefined;
      const unit = (isObject(offer.price) ? offer.price.perPax : undefined) ?? total;
      /** @type {Record<string, unknown>} */
      const item = { item_id: offer.id };
      if (str(offer.owner?.code)) item.item_brand = offer.owner.code;
      try {
        item.item_name = formatRoute(offer.slices);
      } catch {
        // an offer without readable places is still an item
      }
      if (isObject(unit) && num(unit.amount) !== undefined) item.price = num(unit.amount);
      /** @type {Record<string, unknown>} */
      const props = { items: [item] };
      if (isObject(total) && num(total.amount) !== undefined) {
        props.value = num(total.amount);
        props.currency = total.currency;
      }
      const sessionId = sessionOf(offer.id);
      if (sessionId) props.item_list_id = sessionId;
      ctx.telemetry.track('view_item', props);
    } catch (e) {
      ctx.logger.debug('offers: view_item was not tracked', { error: e });
    }
  }

  /** @type {OffersApi['details']} */
  async function details(offerId, opts) {
    const id = assertOfferId(offerId);
    const cached = own(state().detailsById, id);
    if (isObject(cached)) {
      trackView(cached);
      return /** @type {OfferDetails} */ (cached);
    }
    const offer = await resolve(id, opts);
    /** @type {OfferDetails} */
    let assembled;
    if (rawParts(offer).length === 0) {
      // Nothing to assemble from: the backend‑defined route describes the offer.
      const res = await settled(
        ctx.http.get(ctx.endpoints.get('offers.details', { id }), requestOpts(opts))
      );
      const data = isObject(res.data) ? res.data : {};
      const summary = isObject(offer.conditions) ? offer.conditions : undefined;
      assembled = /** @type {OfferDetails} */ ({
        ...offer,
        ...data,
        id: offer.id,
        fareRules: isObject(data.fareRules)
          ? data.fareRules
          : { summary, penalties: penaltiesOf(summary), raw: [] },
        amenitiesBySegment: isObject(data.amenitiesBySegment)
          ? data.amenitiesBySegment
          : amenitiesBySegment(offer),
        warnings: Array.isArray(data.warnings)
          ? data.warnings.filter((w) => typeof w === 'string')
          : deriveWarnings(offer, thresholds()),
      });
    } else {
      assembled = /** @type {OfferDetails} */ ({
        ...offer,
        fareRules: localRules(offer) ?? mergeRules(offer, []),
        amenitiesBySegment: amenitiesBySegment(offer),
        warnings: deriveWarnings(offer, thresholds()),
      });
      // `OfferDetails.warnings` are codes; what the provider attached to the offer stays readable.
      if (Array.isArray(offer.warnings) && offer.warnings.length) {
        /** @type {Record<string, any>} */ (assembled).providerWarnings = offer.warnings;
      }
    }
    // Kept only while they describe the offer in the store: one that was priced again (or dropped)
    // while the description was on its way is described anew on the next call.
    if (findOffer(id) === offer) {
      update(
        (s) => ({ detailsById: withEntries(s.detailsById, [[id, assembled]], selectedIds()) }),
        'offers/details'
      );
    }
    trackView(assembled);
    return assembled;
  }

  // ── branded fares ──

  /** @type {OffersApi['brandedFares']} */
  async function brandedFares(offerId, opts) {
    const id = assertOfferId(offerId);
    const cached = own(state().fareFamiliesById, id);
    if (Array.isArray(cached) && !(isPlainObject(opts) && opts.cache === false)) return cached;
    const offer = await resolve(id, opts);

    /** @type {FareFamily[]} */
    let families = [];
    /** @type {Offer[]} */
    let upsold = [];
    /** @type {Record<string, FareFamily[]>} */
    let byBase = {};
    // An offer without its provider payload cannot be upsold: it has no families.
    if (rawParts(offer).length > 0) {
      const base = [offer];
      try {
        const res = await settled(
          ctx.http.post(
            ctx.endpoints.get('offers.brandedFares'),
            toUpsellRequest(base),
            requestOpts(opts)
          )
        );
        const meta = isObject(res.meta) ? res.meta : {};
        const result = fromUpsell(res, {
          baseOffers: base,
          ctx: conversionContext(id, {
            sessionId: isCombined(offer) ? sessionOf(id) : scopesOf(offer).sessionId,
            expiresAt: str(meta.expiresAt) ?? str(offer.expiresAt),
          }),
        });
        families = result.families;
        upsold = /** @type {Offer[]} */ (result.offers);
        byBase = result.bySliceOffer;
      } catch (e) {
        // 39397: this offer has no branded fares — an empty list, not a failure (C‑20).
        if (!isNoUpsell(e)) throw e;
      }
    }
    assertAlive();
    // The families of each base offer (the slices of a combined one), then of the offer asked for.
    const lists = /** @type {[string, FareFamily[]][]} */ ([
      ...Object.entries(byBase).filter(([key]) => key !== id),
      [id, families],
    ]);
    ctx.store.batch(() => {
      remember(upsold, 'offers/brandedFares');
      update(
        (s) => ({ fareFamiliesById: withEntries(s.fareFamiliesById, lists, selectedIds()) }),
        'offers/brandedFares'
      );
    });
    return families;
  }

  // ── selection ──

  /** Emit `offer:expired` for the picks whose validity ran out, then wait for the next one. */
  function onExpiryTimer() {
    timers.delete(expiryTimer);
    expiryTimer = null;
    if (destroyed) return;
    const now = ctx.now();
    for (const id of selectedIds()) {
      if (notified.has(id)) continue;
      const offer = findOffer(id);
      const at = offer ? instantOf(offer.expiresAt) : undefined;
      if (at === undefined || at > now) continue;
      notified.add(id);
      emit('offer:expired', { offerId: id, sessionId: sessionOf(id), expiresAt: offer.expiresAt });
    }
    armExpiry();
  }

  /** (Re)arm the timer for the next selected offer to expire; no timer when none will. */
  function armExpiry() {
    if (expiryTimer !== null) {
      ctx.timers.clearTimeout(expiryTimer);
      timers.delete(expiryTimer);
      expiryTimer = null;
    }
    if (destroyed) return;
    const now = ctx.now();
    let next;
    for (const id of selectedIds()) {
      if (notified.has(id)) continue;
      const offer = findOffer(id);
      const at = offer ? instantOf(offer.expiresAt) : undefined;
      if (at !== undefined && (next === undefined || at < next)) next = at;
    }
    if (next === undefined) return;
    expiryTimer = ctx.timers.setTimeout(
      onExpiryTimer,
      Math.min(Math.max(next - now, 0), MAX_TIMER_MS)
    );
    timers.add(expiryTimer);
  }

  /** Selection the expiry timer was last armed for. */
  let watched = selectionKey(state().selection);

  /** Follow the selection in the store: a new one starts its expiry watch over. */
  function followSelection() {
    const key = selectionKey(state().selection);
    if (key !== watched) {
      watched = key;
      notified.clear();
    }
    armExpiry();
  }

  /**
   * Write the selection and re‑arm the expiry timer.
   * @param {OffersState['selection']} selection
   * @param {string} action
   */
  function setSelection(selection, action) {
    picks += 1;
    update(() => ({ selection }), action);
    followSelection();
  }

  /**
   * The selection once `offer` is picked: as the whole trip, or as the offer of one slice.
   * @param {Offer} offer
   * @param {number|undefined} sliceIndex
   * @returns {OffersState['selection']}
   */
  function selectionWith(offer, sliceIndex) {
    const previous = state().selection;
    if (sliceIndex !== undefined) {
      return { offerId: null, bySlice: { ...previous.bySlice, [sliceIndex]: offer.id } };
    }
    // The slice picks stay only while this offer is their combination.
    const parts = isCombined(offer) ? partIdsOf(offer) : [];
    const picked = Object.values(previous.bySlice);
    const keep =
      parts.length > 0 &&
      picked.length === parts.length &&
      picked.every((id) => parts.includes(id));
    return { offerId: offer.id, bySlice: keep ? previous.bySlice : {} };
  }

  /** Announce a pick (`offer:selected`; telemetry replays it as `select_item`). */
  function announceSelected(offer, sliceIndex) {
    /** @type {Record<string, unknown>} */
    const payload = { offerId: offer.id, offer };
    if (sliceIndex !== undefined) payload.sliceIndex = sliceIndex;
    const sessionId = sessionOf(offer.id);
    if (sessionId) payload.sessionId = sessionId;
    emit('offer:selected', payload);
  }

  /** @type {OffersApi['select']} */
  function select(offerId, options = {}) {
    assertAlive();
    const id = assertOfferId(offerId);
    const sliceIndex = sliceIndexOf(isPlainObject(options) ? options.sliceIndex : undefined);
    const offer = findOffer(id);
    if (!offer) {
      throw invalid(`Offer ${id} is not known: load it with offers.get() first`, [
        { path: 'offerId', code: 'unknown_offer', message: 'no such offer in the store' },
      ]);
    }
    const served = /** @type {Record<string, any>} */ (offer).sliceIndex;
    if (sliceIndex !== undefined && Number.isInteger(served) && served !== sliceIndex) {
      throw invalid(`Offer ${id} serves slice ${served}, not slice ${sliceIndex}`, [
        {
          path: 'sliceIndex',
          code: 'slice_mismatch',
          message: `the offer belongs to slice ${served}`,
          params: { expected: served, actual: sliceIndex },
        },
      ]);
    }
    assertSelectable(offer);
    setSelection(selectionWith(offer, sliceIndex), 'offers/select');
    announceSelected(offer, sliceIndex);
  }

  /** @type {OffersApi['deselect']} */
  function deselect(options = {}) {
    assertAlive();
    const sliceIndex = sliceIndexOf(isPlainObject(options) ? options.sliceIndex : undefined);
    const previous = state().selection;
    if (sliceIndex === undefined) {
      if (previous.offerId === null && Object.keys(previous.bySlice).length === 0) return;
      setSelection(NO_SELECTION, 'offers/deselect');
      /** @type {Record<string, unknown>} */
      const payload = { bySlice: { ...previous.bySlice } };
      if (previous.offerId !== null) payload.offerId = previous.offerId;
      emit('offer:deselected', payload);
      return;
    }
    // Clearing a slice also clears the later ones, and the combination they made.
    const kept = Object.entries(previous.bySlice).filter(([index]) => Number(index) < sliceIndex);
    const dropped = Object.entries(previous.bySlice).filter(
      ([index]) => Number(index) >= sliceIndex
    );
    if (dropped.length === 0 && previous.offerId === null) return;
    setSelection({ offerId: null, bySlice: Object.fromEntries(kept) }, 'offers/deselect');
    /** @type {Record<string, unknown>} */
    const payload = { sliceIndex, offerIds: dropped.map(([, id]) => id) };
    const cleared = own(previous.bySlice, String(sliceIndex)) ?? previous.offerId;
    if (cleared) payload.offerId = cleared;
    emit('offer:deselected', payload);
  }

  /** @type {OffersApi['selection']} */
  function selection() {
    const { offerId, bySlice } = state().selection;
    /** @type {OfferSelection} */
    const out = { bySlice: { ...bySlice } };
    if (offerId !== null) out.offerId = offerId;
    return out;
  }

  /** @type {OffersApi['selected']} */
  function selected() {
    const { offerId } = state().selection;
    return offerId === null ? null : (findOffer(offerId) ?? null);
  }

  /** @type {OffersApi['selectFareFamily']} */
  async function selectFareFamily(offerId, familyCode, opts) {
    assertAlive();
    const id = assertOfferId(offerId);
    const code = str(familyCode);
    if (code === undefined) {
      throw invalid('A fare family code is required', [
        { path: 'familyCode', code: 'required', message: 'expected a fare family code' },
      ]);
    }
    // The families may have to be loaded first. Whatever is picked meanwhile — through this
    // module or by a write to the slice — is the newer choice, and this pick gives way to it.
    picks += 1;
    const mine = picks;
    const before = selectionKey(state().selection);
    /** @type {(list: unknown) => FareFamily[]} what a list holds of families (a restored one may not) */
    const usable = (list) => (Array.isArray(list) ? list.filter(isObject) : []);
    const find = (list) => list.find((f) => f.code === code);
    // Loading the families answers to the access key of `offers.brandedFares` as well.
    const known = own(state().fareFamiliesById, id);
    let families = usable(Array.isArray(known) ? known : await guarded.brandedFares(id, opts));
    let family = find(families);
    if (family && str(family.offerId) && !findOffer(family.offerId)) {
      // The family is known but its offer was dropped from the cache: ask for the families again.
      const again = { ...(isPlainObject(opts) ? opts : {}), cache: false };
      families = usable(await guarded.brandedFares(id, again));
      family = find(families);
    }
    assertAlive();
    if (mine !== picks || selectionKey(state().selection) !== before) {
      throw new AbortError('Another pick was made while the fare families were loading', {
        reason: 'superseded',
      });
    }
    const offer = family && str(family.offerId) ? findOffer(family.offerId) : undefined;
    if (!family || !offer) {
      throw invalid(`Offer ${id} has no fare family ${code}`, [
        {
          path: 'familyCode',
          code: 'unknown_family',
          message: 'no such fare family for this offer',
          params: { available: families.map((f) => f.code) },
        },
      ]);
    }
    // The family replaces the base offer — or a sibling family picked earlier — wherever it stands:
    // as the whole-trip pick, or as the pick of its slice. A family of one slice of a combined offer
    // replaces that slice only (the combination has to be priced again).
    const related = new Set([id, ...families.map((f) => f.offerId)]);
    const current = state().selection;
    const base = findOffer(id);
    const slot = Object.entries(current.bySlice).find(([, picked]) => related.has(picked));
    /** @type {number|undefined} */
    let sliceIndex;
    if (base && isCombined(base) && Number.isInteger(family.sliceIndex)) {
      sliceIndex = family.sliceIndex;
    } else if (slot && !(current.offerId !== null && related.has(current.offerId))) {
      sliceIndex = Number(slot[0]);
    }
    const previousOfferId =
      sliceIndex === undefined
        ? (current.offerId ?? id)
        : (own(current.bySlice, String(sliceIndex)) ?? id);
    assertSelectable(offer);
    // State first: a listener of either event reads the selection it is told about.
    setSelection(selectionWith(offer, sliceIndex), 'offers/selectFareFamily');
    emit('offer:fareFamilyChanged', {
      offerId: offer.id,
      previousOfferId,
      baseOfferId: id,
      family,
      offer,
    });
    announceSelected(offer, sliceIndex);
    return offer;
  }

  // ── availability ──

  /** @type {OffersApi['availability']} */
  async function availability(offerId, opts) {
    const id = assertOfferId(offerId);
    const offer = await resolve(id, opts);
    const body = toAvailabilityRequest(offer);
    let verdict;
    if (body.meta?.uncoveredSource !== undefined) {
      // Content this API does not serve (NDC): the adapter answers from the offer's own seat count.
      verdict = fromAvailability(undefined, { offer });
    } else {
      try {
        const res = await settled(
          ctx.http.post(ctx.endpoints.get('offers.availability'), body, requestOpts(opts))
        );
        verdict = fromAvailability(res, { offer });
      } catch (e) {
        if (
          e instanceof AbortError ||
          e instanceof AuthError ||
          e instanceof RateLimitError ||
          e instanceof ValidationError
        ) {
          throw e;
        }
        assertAlive();
        ctx.logger.warn('offers: live availability failed, using the static seat count', {
          offerId: id,
          error: e,
        });
        verdict = fromAvailability(undefined, { offer, static: true });
      }
    }
    const result = /** @type {import('../adapters/amadeus/availability.js').AvailabilityResult} */ (
      verdict
    );
    if (!result.available && !SOFT_REASONS.has(String(result.reason))) {
      throw announce(
        new OfferUnavailableError(`Offer ${id} is no longer available`, {
          offerId: id,
          reason: result.reason ?? 'sold_out',
          details: { classes: result.classes, static: result.static === true },
        }),
        id
      );
    }
    /** @type {OfferAvailability} */
    const out = { available: result.available, classes: result.classes };
    if (result.seatsLeft !== undefined) out.seatsLeft = result.seatsLeft;
    if (result.bookableSeats !== undefined) out.bookableSeats = result.bookableSeats;
    if (result.reason !== undefined) out.reason = result.reason;
    if (result.static === true) out.static = true;
    return out;
  }

  // ── pre‑cart previews (OTA‑defined routes) ──

  /**
   * `GET` one of the per‑offer routes and return its `data`.
   * @param {string} key
   * @param {unknown} offerId
   * @param {RequestOpts} [opts]
   */
  async function fetchForOffer(key, offerId, opts) {
    const id = assertOfferId(offerId);
    assertAlive();
    const res = await settled(ctx.http.get(ctx.endpoints.get(key, { id }), requestOpts(opts)));
    return res.data;
  }

  /** @type {OffersApi['seatMapPreview']} */
  async function seatMapPreview(offerId, opts) {
    const data = await fetchForOffer('offers.seatMapPreview', offerId, opts);
    return Array.isArray(data) ? data : [];
  }

  /** @type {OffersApi['baggageOptions']} */
  async function baggageOptions(offerId, opts) {
    const id = assertOfferId(offerId);
    try {
      const data = await fetchForOffer('offers.baggageOptions', id, opts);
      return Array.isArray(data) ? data : [];
    } catch (e) {
      // The backend has no bag route (or does not know this offer): an offer that carries its
      // provider payload is priced with `include=bags`, which lists the bags (BACKEND-MAPPING §2.3).
      const offer = findOffer(id);
      const absent = e instanceof NotFoundError || e instanceof UnsupportedError;
      if (!absent || !offer || rawParts(offer).length === 0) throw e;
      /** @type {PricingResult} */
      let result;
      try {
        result = await price(
          'offers.reprice',
          [offer],
          conversionContext(id, { ...scopesOf(offer), expiresAt: str(offer.expiresAt) }),
          opts,
          { include: ['bags'] }
        );
      } catch (failure) {
        throw pricingFailure(failure, id, [id]);
      }
      return result.catalog.services.filter(
        (service) => service.type === 'baggage' || service.type === 'cabin_baggage'
      );
    }
  }

  /** @type {OffersApi['priceLockOptions']} */
  async function priceLockOptions(offerId, opts) {
    const data = await fetchForOffer('offers.priceLockOptions', offerId, opts);
    return Array.isArray(data) ? data : [];
  }

  /** @type {OffersApi['emissions']} */
  async function emissions(offerId, opts) {
    const id = assertOfferId(offerId);
    /** @type {unknown} */
    let failure;
    try {
      const data = await fetchForOffer('offers.emissions', id, opts);
      const kg = isObject(data) ? num(data.kg) : undefined;
      if (kg !== undefined) {
        const vsTypicalPct = num(data.vsTypicalPct);
        return vsTypicalPct === undefined ? { kg } : { kg, vsTypicalPct };
      }
    } catch (e) {
      if (!(e instanceof NotFoundError) && !(e instanceof UnsupportedError)) throw e;
      failure = e;
    }
    // The backend has no figure: the estimate summed from the offer's segments is the answer.
    const local = num(findOffer(id)?.emissionsKg);
    if (local !== undefined) return { kg: local };
    throw (
      failure ??
      new NotFoundError(`No emissions estimate for offer ${id}`, { details: { offerId: id } })
    );
  }

  // ── deep links ──

  /** Current page URL without query and fragment (`''` outside a browser). */
  function currentPage() {
    const location = /** @type {any} */ (globalThis).location;
    if (!isObject(location) || typeof location.href !== 'string') return '';
    return location.href.split('#')[0].split('?')[0];
  }

  /** The search deep link, when the search module can build one for the session of this offer. */
  function searchUrl(offerId, base) {
    if (!inCurrentSearch(offerId)) return undefined;
    try {
      const search = ctx.modules.search;
      if (!search || typeof search.toUrl !== 'function') return undefined;
      const url = search.toUrl(undefined, base === undefined ? {} : { base });
      return str(url);
    } catch {
      // The offer link works without the search part.
      return undefined;
    }
  }

  /** @type {OffersApi['toUrl']} */
  function toUrl(offerId, options = {}) {
    const id = assertOfferId(offerId);
    const base = isPlainObject(options) ? str(options.base) : undefined;
    /** @type {Record<string, string>} */
    const params = { [URL_OFFER_PARAM]: id };
    const sessionId = sessionOf(id);
    if (sessionId) params[URL_SESSION_PARAM] = sessionId;
    return withParams(searchUrl(id, base) ?? base ?? currentPage(), params);
  }

  /** @type {OffersApi['fromUrl']} */
  function fromUrl(url) {
    // A string, a `URL` / `Location` (anything with an `href`), else the current page.
    const location = isObject(url) ? url : /** @type {any} */ (globalThis).location;
    const source =
      typeof url === 'string'
        ? url
        : isObject(location) && typeof location.href === 'string'
          ? location.href
          : '';
    if (source.trim() === '') return null;
    const at = source.indexOf('#');
    // Hash routers carry the query inside the fragment (`#/results?offer=…`).
    const sources = at < 0 ? [source] : [source.slice(0, at), source.slice(at + 1)];
    for (const part of sources) {
      const query = parseQuery(part);
      const offerId = firstValue(query[URL_OFFER_PARAM]);
      if (offerId === undefined) continue;
      const sessionId = firstValue(query[URL_SESSION_PARAM]) ?? unscopeId(offerId).sessionId;
      return { sessionId, offerId };
    }
    return null;
  }

  /** One line describing an offer: route, dates, airline, price. */
  function describe(offer) {
    /** @type {string[]} */
    const parts = [];
    let locale;
    try {
      locale = ctx.i18n.getLocale();
    } catch {
      locale = undefined;
    }
    const attempt = (fn) => {
      try {
        const text = fn();
        if (str(text)) parts.push(text);
      } catch {
        // a part that cannot be rendered is left out
      }
    };
    const slices = Array.isArray(offer.slices) ? offer.slices : [];
    attempt(() => formatRoute(slices));
    attempt(() =>
      [...new Set(slices.map((s) => formatDate(s.departureAt, { style: 'medium', locale })))].join(
        ' – '
      )
    );
    attempt(() => str(offer.owner?.name) ?? str(offer.owner?.code));
    attempt(() => formatMoney(offer.price.total, { locale }));
    return parts.join(' · ');
  }

  /** @type {OffersApi['share']} */
  function share(offerId, options = {}) {
    const id = assertOfferId(offerId);
    const offer = findOffer(id);
    return { url: toUrl(id, options), text: offer ? describe(offer) : '' };
  }

  // ── lifecycle ──

  // A selection written to the slice by another script — the search module while slices are being
  // picked, a snapshot restored after a payment redirect — is watched for its expiry like one made
  // here (store notifications are batched per microtask; `destroy()` unsubscribes).
  const unwatch = ctx.store.subscribe(
    (root) => (isObject(root) && isObject(root[SLICE]) ? root[SLICE].selection : undefined),
    () => {
      if (!destroyed && selectionKey(state().selection) !== watched) followSelection();
    }
  );
  // The slice may have come with a selection already (hydrated before this module was created).
  armExpiry();

  /**
   * Clear the expiry timer and the store subscription and abort the requests in flight under the
   * module's tag (their callers reject with `AbortError{reason:'destroyed'}`). An answer that still
   * arrives — a request sent under a caller's own `tag` — is not applied either, new calls are
   * refused the same way, and nothing is emitted any more; reads keep working. Effects: net abort ·
   * timer clear.
   * @type {OffersApi['destroy']}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const timer of timers) ctx.timers.clearTimeout(timer);
    timers.clear();
    expiryTimer = null;
    notified.clear();
    pricing.clear();
    if (typeof unwatch === 'function') unwatch();
    ctx.http.abort(TAG, new AbortError('The offers module was destroyed', { reason: 'destroyed' }));
  }

  /** @type {OffersApi} */
  const api = {
    get,
    details,
    fareRules,
    brandedFares,
    selectFareFamily,
    combine,
    reprice,
    availability,
    select,
    deselect,
    selection,
    selected,
    seatMapPreview,
    baggageOptions,
    emissions,
    priceLockOptions,
    share,
    toUrl,
    fromUrl,
    destroy,
  };
  // Calls one function delegates to another go through the guard too, so each access key holds.
  const guarded = /** @type {OffersApi} */ (ctx.access.wrap('offers', api));
  return guarded;
}
