/**
 * Amadeus Branded Fares Upsell ↔ SDK conversions (docs/BACKEND-MAPPING.md §6 `upsell.js`, §2.3
 * `offers.brandedFares`, §3.9, §4 C‑3 / C‑5 / C‑20): the upsell request (`toUpsellRequest`: the whole raw
 * `FlightOffer`s travel in the body, never an id), the response converter (`fromUpsell`: one `FareFamily`
 * and one full `Offer` per upsold `FlightOffer`, with the tier, the price delta against the base offer —
 * Amadeus only returns absolute prices —, the feature list, `isCurrent`, and the families tied back to
 * their slice offer through `meta.oneWayUpselledCombinations`), `fromAmenityFeatures` (branded‑fare
 * amenities → `FareFamily.features`) and `isNoUpsell` (code 39397 = "no families", an empty result and
 * not a failure). Pure functions only: no I/O, no state, no timers, no DOM, no logging; inputs are never
 * mutated; every converted `Offer` keeps its untouched `FlightOffer` on `raw` (the envelope stays on the
 * result's `raw`); ids are scoped with `common.scopeId`; places come from the optional `places` lookup
 * or partial `Place`s built from `dictionaries.locations` (C‑19, through `search.js#fromFlightOffer`).
 * It must not re‑implement the `FlightOffer` → `Offer` mapping (that is `search.js`) nor decide what an
 * empty upsell means for the UI (the module hides the step). The only error constructed is a
 * `ValidationError` for a request that cannot be built (no offer, more than six).
 */

import { ValidationError } from '../../errors/index.js';
import { compare as compareMoney, subtract as subtractMoney } from '../../utils/money.js';
import { clone } from '../../utils/object.js';
import {
  AMENITY_TYPE,
  fromWire,
  readEither,
  renumberOffers,
  scopeId,
  toMoney,
  unscopeId,
} from './common.js';
import { fromFlightOffer } from './search.js';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').Offer} Offer */
/** @typedef {import('../../types.js').SliceOffer} SliceOffer */
/** @typedef {import('../../types.js').FareFamily} FareFamily */
/** @typedef {import('../../types.js').Issue} Issue */
/** @typedef {import('../../types.js').Problem} Problem */
/** @typedef {import('./search.js').ConvertContext} ConvertContext */

/**
 * A `Payment` entry of the upsell body in SDK terms (form‑of‑payment fees): `brand` in SDK (`'visa'`,
 * `'amex'`) or wire spelling, the first six card digits as `bin` / `binNumber`, and the offers it pays
 * (SDK or wire ids; defaults to every offer of the request).
 * @typedef {{ brand?: string, bin?: string|number, binNumber?: string|number, flightOfferIds?: (string|number)[] }} UpsellPaymentInput
 */

/**
 * Body of `POST /v1/shopping/flight-offers/upselling` (`{ data: FlightOfferUpsellIn }`).
 * @typedef {{ data: { type: 'flight-offers-upselling', flightOffers: Record<string, any>[], payments?: Record<string, any>[] } }} UpsellRequest
 */

/**
 * The upsell response envelope (`{ data: FlightOffer[], meta: Collection_Meta_Upsell, dictionaries,
 * warnings }`), the unwrapped `HttpResponse` of it (`raw` holds the envelope) or the bare `data` array.
 * @typedef {{ data?: Record<string, any>[], meta?: Record<string, any>, dictionaries?: import('./common.js').Dictionaries, warnings?: Issue[], raw?: Record<string, any> }|Record<string, any>[]} UpsellEnvelope
 */

/**
 * Options of `fromUpsell`.
 * @typedef {Object} UpsellOptions
 * @property {(Offer|SliceOffer|Record<string, any>)[]|Offer|Record<string, any>} [baseOffers]  The
 *   offers that were sent, in request order: `Offer`s (their `raw`, `id` and `sliceIndex` are used), a
 *   combined split‑mode `Offer` (`raw` = one `FlightOffer` per slice) or raw `FlightOffer`s
 * @property {ConvertContext} [ctx]  Session id, `dictionaries`, `places` / `tz`, `expiresAt`, `params`
 *   handed to `fromFlightOffer`
 * @property {string} [scope]  Id scope of the upsold offers; defaults to
 *   `scopeId(ctx.sessionId, 'u' + <base wire ids joined by '+'>)` (see `fromUpsell`)
 */

/**
 * Result of `fromUpsell`: `families[i]` describes `offers[i]`; `bySliceOffer[baseOfferId]` lists the
 * families of one base (slice) offer in tier order (an empty array when it has none).
 * @typedef {Object} UpsellResult
 * @property {FareFamily[]} families
 * @property {(Offer|SliceOffer)[]} offers
 * @property {Record<string, FareFamily[]>} bySliceOffer
 * @property {Issue[]} warnings  `warnings[]` of the envelope, verbatim
 * @property {Record<string, any>} raw  The untouched envelope
 */

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

const MAX_OFFERS = 6;
const MAX_PAYMENTS = 6;
const WIRE_TYPE = 'flight-offers-upselling';
/** "NO UPSELL OFFERS FOUND" / "UNABLE TO RETRIEVE UPSELL OFFER" (C‑5, C‑20). */
const NO_UPSELL_CODE = 39397;
/** Feature code of the allowance read from `includedCheckedBags` (§3.9). */
const CHECKED_BAGS_CODE = 'CHECKED_BAGS';

/** SDK card brand spellings → `PaymentBrand`; other values are upper‑cased (C‑35). */
const CARD_BRANDS = Object.freeze({
  visa: 'VISA',
  amex: 'AMERICAN_EXPRESS',
  'american-express': 'AMERICAN_EXPRESS',
  mastercard: 'MASTERCARD',
  'master-card': 'MASTERCARD',
  mc: 'MASTERCARD',
  maestro: 'MAESTRO',
  diners: 'DINERS',
  'diners-club': 'DINERS',
  'visa-electron': 'VISA_ELECTRON',
  'visa-debit': 'VISA_DEBIT',
  'mastercard-debit': 'MASTERCARD_DEBIT',
  uatp: 'UATP_AIRPLUS',
  airplus: 'UATP_AIRPLUS',
});

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** @param {unknown} v @returns {number|undefined} */
function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Array of objects out of anything. @returns {Record<string, any>[]} */
function objects(v) {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

/** Distinct values, first occurrence wins. @template T @param {T[]} list @returns {T[]} */
function uniq(list) {
  return [...new Set(list)];
}

/** Wire id as a string (`flightOfferIds` arrive as integers in some examples, C‑35). */
function wireId(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return str(v);
}

/** Part of an SDK id after the last `':'` (`'sess:1'` → `'1'`), the whole string without one. */
function tail(id) {
  const text = String(id);
  const at = text.lastIndexOf(':');
  return at < 0 ? text : text.slice(at + 1);
}

/** True when the object looks like an Amadeus `FlightOffer`. */
function isWireOffer(v) {
  return isObject(v) && (Array.isArray(v.itineraries) || Array.isArray(v.travelerPricings));
}

/**
 * Raw `FlightOffer`s behind one input entry: an `Offer` (`raw`), a combined split‑mode `Offer`
 * (`raw` = one `FlightOffer` per slice) or a wire offer given as it is.
 * @returns {Record<string, any>[]}
 */
function rawsOf(entry) {
  if (!isObject(entry)) return [];
  if (Array.isArray(entry.raw)) return entry.raw.filter(isWireOffer);
  if (isWireOffer(entry.raw)) return [entry.raw];
  return isWireOffer(entry) ? [entry] : [];
}

/** Segments of a raw offer in itinerary order. @returns {Record<string, any>[]} */
function rawSegments(raw) {
  return objects(raw?.itineraries).flatMap((it) => objects(it.segments));
}

/** First ADULT `travelerPricings[]` entry, else the first one (`tp0` in the mapping). */
function firstAdult(raw) {
  const list = objects(raw?.travelerPricings);
  return list.find((tp) => str(tp.travelerType)?.toUpperCase() === 'ADULT') ?? list[0];
}

/** `fareDetailsBySegment` tolerant of the example spelling (C‑35). */
function fareDetails(tp) {
  return objects(readEither(tp, 'fareDetailsBySegment', 'fareDetailBySegment'));
}

/** Grand total of a raw offer as `Money` (`grandTotal`, else `total`). @returns {Money|undefined} */
function totalOf(raw) {
  const price = isObject(raw?.price) ? raw.price : {};
  const money = toMoney(price.grandTotal ?? price.total, price);
  return money ? { amount: money.amount, currency: money.currency } : undefined;
}

/** Three‑way `Money` comparison; numeric fallback when `utils/money` rejects the operands. */
function compareTotals(a, b) {
  try {
    return compareMoney(a, b);
  } catch {
    const diff = Number(a.amount) - Number(b.amount);
    return diff < 0 ? -1 : diff > 0 ? 1 : 0;
  }
}

/** `a − b`, `undefined` when the figures do not compute (different currencies, verbatim amounts). */
function difference(a, b) {
  if (!a || !b) return undefined;
  try {
    return subtractMoney(a, b);
  } catch {
    return undefined;
  }
}

/**
 * True when the offers cannot share one request body as they are (C‑3): an offer or a segment has no
 * id, or an offer id / segment id repeats across the body.
 * @param {Record<string, any>[]} raws
 */
function needsRenumbering(raws) {
  const offerIds = new Set();
  const segmentIds = new Set();
  for (const raw of raws) {
    const id = wireId(raw.id);
    if (id === undefined || offerIds.has(id)) return true;
    offerIds.add(id);
    for (const segment of rawSegments(raw)) {
      const segmentId = wireId(segment.id);
      if (segmentId === undefined || segmentIds.has(segmentId)) return true;
      segmentIds.add(segmentId);
    }
  }
  return false;
}

/** `AI865@DEL@2026-11-20T07:00` of one wire segment (flight number without leading zeros). */
function segmentKey(segment) {
  const departure = isObject(segment.departure) ? segment.departure : {};
  const number = String(segment.number ?? '').replace(/^0+(?=.)/, '');
  const at = String(departure.at ?? '').slice(0, 16);
  return `${String(segment.carrierCode ?? '').toUpperCase()}${number}@${String(departure.iataCode ?? '').toUpperCase()}@${at}`;
}

/** Flight signature of a raw offer: an upsold offer flies exactly the segments of its base. */
function signatureOf(raw) {
  return rawSegments(raw).map(segmentKey).join('>');
}

// ── request: toUpsellRequest (§2.3 `offers.brandedFares`, C‑20) ─────────────────────────────────

/** SDK or wire card brand → `PaymentBrand` (unknown values upper‑cased, C‑35). */
function toBrand(v) {
  const text = str(v)?.trim();
  if (!text) return undefined;
  const key = text.toLowerCase().replace(/[\s_]+/g, '-');
  return Object.prototype.hasOwnProperty.call(CARD_BRANDS, key)
    ? CARD_BRANDS[key]
    : text.toUpperCase().replace(/[\s-]+/g, '_');
}

/**
 * `payments[]` of the body: brand mapped, `binNumber` as the integer the schema declares (first six
 * digits), `flightOfferIds` translated to the ids the offers carry in the body (defaults to all).
 * @param {unknown} payments
 * @param {Map<string, string>} aliases  SDK / wire offer id → id in the request body
 * @param {string[]} requestIds
 * @returns {Record<string, any>[]}
 */
function toPayments(payments, aliases, requestIds) {
  /** @type {Record<string, any>[]} */
  const out = [];
  for (const p of objects(payments)) {
    /** @type {Record<string, any>} */
    const entry = {};
    const brand = toBrand(p.brand);
    if (brand) entry.brand = brand;
    const bin = String(p.binNumber ?? p.bin ?? '').replace(/\D+/g, '');
    if (bin.length >= 6) entry.binNumber = Number(bin.slice(0, 6));
    if (Object.keys(entry).length === 0) continue;
    const ids = Array.isArray(p.flightOfferIds)
      ? uniq(
          p.flightOfferIds
            .filter((id) => id !== null && id !== undefined && id !== '')
            .map((id) => aliases.get(String(id)) ?? aliases.get(tail(id)) ?? tail(id))
        )
      : requestIds;
    entry.flightOfferIds = ids.length ? ids : requestIds;
    out.push(entry);
    if (out.length === MAX_PAYMENTS) break;
  }
  return out;
}

/**
 * Build the `POST /v1/shopping/flight-offers/upselling` body (§2.3 `offers.brandedFares`, C‑20):
 * `{ data: { type: 'flight-offers-upselling', flightOffers, payments? } }`. Amadeus takes the whole
 * `FlightOffer`, not an id: `rawOffers` are raw `FlightOffer`s or `Offer`s (their `raw` is used; a
 * combined split‑mode `Offer` contributes one `FlightOffer` per slice), one or up to six. The offers are
 * deep‑copied and sent with their own ids, so `meta.oneWayUpselledCombinations[].flightOfferId` of the
 * response names them directly; only when offer or segment ids are missing or collide across the body
 * (per‑slice offers of fan‑out searches, C‑3) are they renumbered with `common.renumberOffers` (offers
 * `'1'..'n'` in input order — `fromUpsell` resolves those by position). `payments` (card brand / BIN /
 * offers, at most six) ask for form‑of‑payment fees; their `flightOfferIds` accept SDK or wire ids and
 * default to every offer.
 * @param {Record<string, any>[]|Record<string, any>|Offer[]|Offer} rawOffers
 * @param {{ payments?: UpsellPaymentInput[] }} [options]
 * @returns {UpsellRequest}
 * @throws {ValidationError} when no offer is given or more than six
 */
export function toUpsellRequest(rawOffers, options = {}) {
  const o = isObject(options) ? options : {};
  const inputs = Array.isArray(rawOffers) ? rawOffers : rawOffers ? [rawOffers] : [];
  /** @type {Record<string, any>[]} */
  const sources = [];
  /** SDK ids of the inputs, by position in `sources`. @type {(string|undefined)[]} */
  const sdkIds = [];
  for (const input of inputs) {
    const raws = rawsOf(input);
    for (const raw of raws) {
      sources.push(raw);
      sdkIds.push(raws.length === 1 && raw !== input ? str(input.id) : undefined);
    }
  }
  if (sources.length === 0) {
    throw new ValidationError('At least one flight offer is required for an upsell', {
      issues: [{ path: 'offers', code: 'empty', message: 'no flight offer to upsell' }],
    });
  }
  if (sources.length > MAX_OFFERS) {
    throw new ValidationError(`At most ${MAX_OFFERS} flight offers can be upsold together`, {
      issues: [
        {
          path: 'offers',
          code: 'too_many',
          message: `Amadeus upsells at most ${MAX_OFFERS} offers per request`,
          params: { max: MAX_OFFERS, actual: sources.length },
        },
      ],
    });
  }
  const flightOffers = needsRenumbering(sources)
    ? renumberOffers(sources).offers
    : sources.map((raw) => clone(raw));
  const requestIds = flightOffers.map((offer) => String(offer.id));

  /** @type {UpsellRequest['data']} */
  const data = { type: WIRE_TYPE, flightOffers };
  /** @type {Map<string, string>} */
  const aliases = new Map();
  sources.forEach((raw, index) => {
    const sdkId = sdkIds[index];
    if (sdkId && !aliases.has(sdkId)) aliases.set(sdkId, requestIds[index]);
  });
  sources.forEach((raw, index) => {
    const id = wireId(raw.id);
    if (id !== undefined && !aliases.has(id)) aliases.set(id, requestIds[index]);
  });
  const payments = toPayments(o.payments, aliases, requestIds);
  if (payments.length) data.payments = payments;
  return { data };
}

// ── response: features (§3.9) ───────────────────────────────────────────────────────────────────

/**
 * Branded‑fare `amenities[]` (one segment's list, or several segments' lists concatenated) →
 * `FareFamily.features` (§2.3, §3.9): `{ code, label: description, included: isChargeable ? 'fee' :
 * true, detail: amenityType, type }` — `detail` keeps the wire `amenityType` verbatim (`BRANDED_FARES`,
 * `PRE_RESERVED_SEAT`), `type` is the SDK amenity kind through `AMENITY_TYPE` (`fare_feature`,
 * `baggage`, `miles`, others lower‑cased). The union is by `code` (else `amenityType:description`): the
 * first description wins and a feature that is chargeable on any segment is `'fee'`. Entries with
 * neither a code, a type nor a description are skipped; non‑array input gives `[]`.
 * @param {Record<string, any>[]|null|undefined} amenities
 * @returns {FareFamily['features']}
 */
export function fromAmenityFeatures(amenities) {
  /** @type {Map<string, FareFamily['features'][number]>} */
  const features = new Map();
  for (const amenity of objects(amenities)) {
    const wireType = str(amenity.amenityType);
    const description = str(amenity.description);
    const code = str(amenity.code) ?? [wireType, description].filter(Boolean).join(':');
    if (!code) continue;
    const included = amenity.isChargeable === true ? 'fee' : true;
    const known = features.get(code);
    if (known) {
      if (included === 'fee') known.included = 'fee';
      continue;
    }
    /** @type {FareFamily['features'][number]} */
    const feature = { code, label: description ?? code, included };
    if (wireType) {
      feature.detail = wireType;
      feature.type = fromWire(AMENITY_TYPE, wireType);
    }
    features.set(code, feature);
  }
  return [...features.values()];
}

/** Human label of one `includedCheckedBags` allowance: `"1 × 23 KG"`, `"15 KG"`, `"2 bags"`. */
function allowanceLabel(bags) {
  const quantity = num(bags.quantity);
  const weight = num(bags.weight);
  const unit = str(bags.weightUnit)?.toUpperCase() ?? 'KG';
  const weightText = weight !== undefined && weight > 0 ? `${weight} ${unit}` : undefined;
  if (quantity !== undefined && quantity > 0 && weightText) return `${quantity} × ${weightText}`;
  if (weightText) return weightText;
  if (quantity !== undefined && quantity > 0)
    return `${quantity} ${quantity === 1 ? 'bag' : 'bags'}`;
  return undefined;
}

/**
 * The checked‑baggage feature out of `fareDetailsBySegment[].includedCheckedBags` (§3.9): the distinct
 * allowances over the segments (`"Checked baggage: 15 KG"`), `included: false` when the fare carries an
 * explicit empty allowance. `undefined` when no segment states an allowance.
 * @returns {FareFamily['features'][number]|undefined}
 */
function baggageFeature(details) {
  const allowances = details.map((d) => d.includedCheckedBags).filter(isObject);
  if (allowances.length === 0) return undefined;
  const labels = uniq(allowances.map(allowanceLabel).filter((label) => label !== undefined));
  return {
    code: CHECKED_BAGS_CODE,
    label: labels.length ? `Checked baggage: ${labels.join(' / ')}` : 'Checked baggage',
    included: labels.length > 0,
    detail: 'INCLUDED_CHECKED_BAGS',
    type: 'baggage',
  };
}

// ── response: fromUpsell (§2.3, §3.9, C‑20) ─────────────────────────────────────────────────────

/** The upsell envelope out of a plain envelope, an unwrapped `HttpResponse` or a bare `data` array. */
function unwrapEnvelope(envelope) {
  if (Array.isArray(envelope)) return { data: envelope };
  if (!isObject(envelope)) return {};
  if (isObject(envelope.raw) && Array.isArray(envelope.raw.data)) return envelope.raw;
  return envelope;
}

/**
 * Brand identity of a raw offer from the first ADULT's fare details (§3.9): the distinct `brandedFare`
 * codes joined by `'+'` and their `brandedFareLabel`s (else the code) joined by `' + '`. Content
 * without brands (NDC / LTC / EAC / PYTON) falls back to the distinct fare basis codes so the fares
 * stay distinguishable.
 * @returns {{ code: string, name: string }}
 */
function brandOf(raw) {
  const details = fareDetails(firstAdult(raw));
  const codes = uniq(details.map((d) => str(d.brandedFare)).filter((c) => c !== undefined));
  if (codes.length) {
    /** @type {Map<string, string>} */
    const labels = new Map();
    for (const d of details) {
      const code = str(d.brandedFare);
      const label = str(d.brandedFareLabel);
      if (code && label && !labels.has(code)) labels.set(code, label);
    }
    return { code: codes.join('+'), name: codes.map((c) => labels.get(c) ?? c).join(' + ') };
  }
  const fallback = uniq(details.map((d) => str(d.fareBasis)).filter((c) => c !== undefined)).join(
    '+'
  );
  return { code: fallback, name: fallback };
}

/**
 * @typedef {Object} BaseEntry
 * @property {Record<string, any>} raw  The raw `FlightOffer` that was sent
 * @property {string} id  SDK id of the base (slice) offer
 * @property {number|undefined} sliceIndex
 */

/**
 * The base offers as sent, one entry per raw `FlightOffer`: an `Offer` keeps its SDK `id` and
 * `sliceIndex`; a combined split‑mode `Offer` (`raw[]`) yields one entry per slice; a raw offer gets
 * `scopeId(sessionId, id)`. A one‑way raw offer without a slice index takes its position.
 * @returns {BaseEntry[]}
 */
function baseEntries(baseOffers, sessionId) {
  const inputs = Array.isArray(baseOffers) ? baseOffers : baseOffers ? [baseOffers] : [];
  /** @type {BaseEntry[]} */
  const out = [];
  for (const input of inputs) {
    if (!isObject(input)) continue;
    if (Array.isArray(input.raw)) {
      const scope = unscopeId(str(input.id)).sessionId ?? sessionId;
      input.raw.filter(isWireOffer).forEach((raw, index) => {
        out.push({ raw, id: scopeId(scope, wireId(raw.id) ?? ''), sliceIndex: index });
      });
      continue;
    }
    // An `Offer` without a usable `raw` keeps its place (positions matter) with nothing to compare.
    const raw = isWireOffer(input.raw) ? input.raw : isWireOffer(input) ? input : {};
    const isSdk = raw !== input;
    out.push({
      raw,
      id: (isSdk ? str(input.id) : undefined) ?? scopeId(sessionId, wireId(raw.id) ?? ''),
      sliceIndex: isSdk ? num(input.sliceIndex) : undefined,
    });
  }
  out.forEach((base, index) => {
    if (base.sliceIndex === undefined && base.raw.oneWay === true) base.sliceIndex = index;
  });
  return out;
}

/**
 * Base offer (index into `bases`, `-1` when unknown) of every upsold offer (C‑20): first through
 * `meta.oneWayUpselledCombinations[] { flightOfferId, upselledFlightOfferIds[] }` — `flightOfferId` is
 * read as a wire id when the bases were sent with their own ids and every entry names one of them, else
 * as the 1‑based position of a renumbered request —, then by flight signature (an upsell flies the very
 * segments of its base), then the single base when there is only one.
 * @param {Record<string, any>[]} data
 * @param {unknown} combinations
 * @param {BaseEntry[]} bases
 * @returns {number[]}
 */
function assignBases(data, combinations, bases) {
  /** @type {number[]} */
  const result = data.map(() => -1);
  if (bases.length === 0) return result;
  const combos = objects(combinations)
    .map((c) => ({
      id: wireId(c.flightOfferId),
      upsold: (Array.isArray(c.upselledFlightOfferIds) ? c.upselledFlightOfferIds : []).map(String),
    }))
    .filter((c) => c.id !== undefined);
  const wireIds = bases.map((base) => wireId(base.raw.id));
  const byWireId =
    !needsRenumbering(bases.map((base) => base.raw)) && combos.every((c) => wireIds.includes(c.id));
  /** @type {Map<string, number>} */
  const listed = new Map();
  for (const combo of combos) {
    const position = Number(combo.id);
    const index = byWireId
      ? wireIds.indexOf(combo.id)
      : Number.isInteger(position) && position >= 1 && position <= bases.length
        ? position - 1
        : -1;
    if (index < 0) continue;
    for (const upsoldId of combo.upsold) if (!listed.has(upsoldId)) listed.set(upsoldId, index);
  }
  const signatures = bases.map((base) => signatureOf(base.raw));
  data.forEach((fo, i) => {
    const id = wireId(fo.id);
    if (id !== undefined && listed.has(id)) {
      result[i] = /** @type {number} */ (listed.get(id));
      return;
    }
    const signature = signatureOf(fo);
    const bySignature = signature === '' ? -1 : signatures.indexOf(signature);
    result[i] = bySignature >= 0 ? bySignature : bases.length === 1 ? 0 : -1;
  });
  return result;
}

/**
 * Amadeus upsell response → `{ families, offers, bySliceOffer }` (§2.3 `offers.brandedFares`, §3.9,
 * C‑3, C‑20). Every `data[i]` is a complete, priceable `FlightOffer` with a **new** id and an absolute
 * price; each becomes
 *
 * - a full `Offer` through `search.js#fromFlightOffer(fo, { ...ctx, dictionaries, sessionId: scope })`
 *   (untouched `FlightOffer` on `raw`, `isUpsell` ← `isUpsellOffer`, `sliceIndex` copied from a
 *   per‑slice base). Upsell ids restart at `'1'` and would collide with the search offers of the same
 *   session, so they are scoped one level deeper: `scope` = `options.scope`, else
 *   `scopeId(ctx.sessionId, 'u' + <base wire ids joined by '+'>)` (base `s1:2` ⇒ `s1:u2:1`, `s1:u2:2`…);
 * - a `FareFamily`: `code` ← the distinct `fareDetailsBySegment[].brandedFare` of the first ADULT joined
 *   by `'+'` (fare basis, then the wire id, when the content has no brands), `name` ←
 *   `brandedFareLabel` else the code, `tier` ← 1‑based dense rank of `price.grandTotal` among the
 *   families of the same base (1 = cheapest), `offerId` ← the upsold `Offer.id`, `priceDelta` ←
 *   `grandTotal − base grandTotal` (against the cheapest sibling when the base is unknown or priced in
 *   another currency; zero when the figures do not compute), `features` ← `fromAmenityFeatures` over the segments' `amenities[]` plus the
 *   `includedCheckedBags` allowance, `isCurrent` ← same brand code as the base offer, `sliceIndex` ←
 *   the base's slice (per‑slice upsells only) and `brandedFareBySegment` (scoped segment id → brand).
 *
 * The base of an upsold offer comes from `meta.oneWayUpselledCombinations[]`, else from its flights
 * (see `toUpsellRequest` for how `flightOfferId` relates to `baseOffers`, which must be the offers that
 * were sent, in the same order). `families` are ordered by base, then tier; `offers[i]` is the offer of
 * `families[i]`; `bySliceOffer` maps every base offer id (the `Offer.id` given, else
 * `scopeId(ctx.sessionId, wire id)`) to its families. `dictionaries` come from the envelope, else from
 * `ctx`. An empty `data` gives empty lists (the 39397 "no upsell" answer is an error body: see
 * `isNoUpsell`).
 * @param {UpsellEnvelope|null|undefined} envelope
 * @param {UpsellOptions} [options]
 * @returns {UpsellResult}
 */
export function fromUpsell(envelope, options = {}) {
  const o = isObject(options) ? options : {};
  const ctx = isObject(o.ctx) ? o.ctx : {};
  const env = unwrapEnvelope(envelope);
  const data = objects(env.data);
  const meta = isObject(env.meta) ? env.meta : {};
  const dictionaries = isObject(env.dictionaries)
    ? env.dictionaries
    : isObject(meta.dictionaries)
      ? meta.dictionaries
      : ctx.dictionaries;
  const sessionId = str(ctx.sessionId);
  const bases = baseEntries(o.baseOffers, sessionId);
  const scope =
    str(o.scope) ?? scopeId(sessionId, `u${bases.map((b) => wireId(b.raw.id) ?? '').join('+')}`);
  const offerCtx = { ...ctx, dictionaries, sessionId: scope };
  const baseOf = assignBases(data, meta.oneWayUpselledCombinations, bases);

  /** Upsold offers grouped by base index (`-1` = unknown base), in `data` order. */
  /** @type {Map<number, { fo: Record<string, any>, index: number, total: Money|undefined }[]>} */
  const groups = new Map();
  data.forEach((fo, index) => {
    const baseIndex = baseOf[index];
    if (!groups.has(baseIndex)) groups.set(baseIndex, []);
    groups.get(baseIndex).push({ fo, index, total: totalOf(fo) });
  });
  const order = [...groups.keys()].sort((a, b) => (a < 0 ? Infinity : a) - (b < 0 ? Infinity : b));

  /** @type {FareFamily[]} */
  const families = [];
  /** @type {(Offer|SliceOffer)[]} */
  const offers = [];
  /** @type {Map<string, FareFamily[]>} */
  const byBase = new Map(bases.map((base) => [base.id, []]));

  for (const baseIndex of order) {
    const base = baseIndex >= 0 ? bases[baseIndex] : undefined;
    const baseBrand = base ? brandOf(base.raw) : undefined;
    const ranked = groups
      .get(baseIndex)
      .slice()
      .sort((a, b) => {
        if (!a.total || !b.total) return a.total ? -1 : b.total ? 1 : a.index - b.index;
        return compareTotals(a.total, b.total) || a.index - b.index;
      });
    const cheapest = ranked[0]?.total;
    const baseTotal = base ? totalOf(base.raw) : undefined;
    const reference =
      baseTotal && cheapest && baseTotal.currency === cheapest.currency ? baseTotal : cheapest;
    let tier = 0;
    /** @type {Money|undefined} */
    let previous;
    for (const entry of ranked) {
      if (tier === 0 || !entry.total || !previous || compareTotals(entry.total, previous) !== 0) {
        tier += 1;
      }
      previous = entry.total;
      const { fo } = entry;
      const offer = /** @type {Offer|SliceOffer} */ (fromFlightOffer(fo, offerCtx));
      if (base?.sliceIndex !== undefined) {
        /** @type {SliceOffer} */ (offer).sliceIndex = base.sliceIndex;
      }
      const details = fareDetails(firstAdult(fo));
      const brand = brandOf(fo);
      const code = brand.code || wireId(fo.id) || String(entry.index + 1);
      const features = fromAmenityFeatures(details.flatMap((d) => objects(d.amenities)));
      const bags = baggageFeature(details);
      if (bags && !features.some((f) => f.code === bags.code)) features.push(bags);
      /** @type {Record<string, string>} */
      const brandedFareBySegment = {};
      for (const d of details) {
        const segmentBrand = str(d.brandedFare);
        const segmentId = wireId(d.segmentId);
        if (segmentBrand && segmentId !== undefined) {
          brandedFareBySegment[scopeId(offer.id, segmentId)] = segmentBrand;
        }
      }
      /** @type {FareFamily} */
      const family = {
        code,
        name: brand.name || code,
        tier,
        offerId: offer.id,
        priceDelta: difference(entry.total, reference) ??
          toMoney('0', entry.total?.currency) ?? { amount: '0', currency: '' },
        features,
        isCurrent:
          baseBrand !== undefined && baseBrand.code !== '' && baseBrand.code === brand.code,
        brandedFareBySegment,
      };
      if (base?.sliceIndex !== undefined) family.sliceIndex = base.sliceIndex;
      families.push(family);
      offers.push(offer);
      if (base) byBase.get(base.id)?.push(family);
    }
  }

  return {
    families,
    offers,
    bySliceOffer: Object.fromEntries(byBase),
    warnings: /** @type {Issue[]} */ (objects(env.warnings)),
    raw: env,
  };
}

// ── errors: isNoUpsell (C‑5, C‑20) ──────────────────────────────────────────────────────────────

/** `39397` as a number or a numeric string. */
function isNoUpsellCode(v) {
  if (typeof v === 'number') return v === NO_UPSELL_CODE;
  return typeof v === 'string' && /^\s*0*39397\s*$/.test(v);
}

/** One level of `isNoUpsell`: the object's own `code`, its `errors[]` / `issues[]`. */
function carriesNoUpsell(v) {
  if (Array.isArray(v)) return v.some((issue) => isObject(issue) && isNoUpsellCode(issue.code));
  if (!isObject(v)) return false;
  return (
    isNoUpsellCode(v.code) ||
    (Array.isArray(v.errors) && carriesNoUpsell(v.errors)) ||
    (Array.isArray(v.issues) && carriesNoUpsell(v.issues))
  );
}

/**
 * True when a failed upsell means "this offer has no branded fares" rather than an error (C‑5, C‑20):
 * Amadeus answers 400 with code **39397** and the module resolves `[]` (the fare‑family step is
 * hidden). The code is looked for — as a number or a numeric string — in an Amadeus `Issue[]`, an
 * `{ errors: Issue[] }` body (`Error_400`), a single `Issue`, an RFC 9457 `Problem` (its `code` or its
 * `errors` extension), an `ApiError` (`issues`, `problem`, `details.problem`) or the mapping returned by
 * `common.fromIssueArray`. Anything else gives `false`.
 * @param {Problem|Issue[]|{ errors?: Issue[] }|Issue|Error|null|undefined} problem
 * @returns {boolean}
 */
export function isNoUpsell(problem) {
  if (carriesNoUpsell(problem)) return true;
  if (!isObject(problem)) return false;
  const details = /** @type {Record<string, any>} */ (problem).details;
  return (
    carriesNoUpsell(/** @type {Record<string, any>} */ (problem).problem) ||
    (isObject(details) && carriesNoUpsell(details.problem))
  );
}
