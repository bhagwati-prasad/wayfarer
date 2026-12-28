/**
 * Amadeus Flight Offers Price ↔ SDK conversions (docs/BACKEND-MAPPING.md §6 `pricing.js`, §2.3
 * `offers.reprice` / `offers.combine` / `offers.baggageOptions`, §2.4 `itinerary.create` / `reprice` /
 * `requirements` / `setTravelers`, §3.5–3.7, §3.10, §3.11, §4 C‑3 / C‑21 … C‑26): the pricing request
 * (`toPricingRequest`, renumbering offer and segment ids for multi‑offer bodies), traveler capture on the
 * wire (`toTravelers`, `toAssociatedAdultIds`, `toContact`, `toIdentityDocument` /
 * `fromIdentityDocument` — shared with orders), the priced response (`fromPricingResponse`: offers via
 * `search.js#fromFlightOffer`, the `{ changed, from, to }` diff the SDK has to compute itself because
 * Amadeus only returns the new price, booking requirements, the ancillary catalogue seeded from
 * `included.bags` / `included['other-services']`, card fees, detailed fare rules, 3DS),
 * `fromBookingRequirements` (per‑`travelerId` flags OR‑ed per `PaxType` and kept per traveler),
 * `toAdditionalServices` (folds selected seats / bags / services into
 * `fareDetailsBySegment[].additionalServices` so the next pricing includes them) and `combineOffers`
 * (the synthesised combined `Offer` of split mode: Amadeus prices several one‑way offers side by side and
 * never merges them). Pure functions only: no I/O, no state, no timers, no DOM, no logging; inputs are
 * never mutated; every converted object keeps the untouched wire payload on `raw`; ids are scoped with
 * `common.scopeId`; places come from the optional `places` lookup or partial `Place`s built from
 * `dictionaries.locations` (C‑19). A multi‑offer request renumbers offer and segment ids; handing its
 * `map` back to `fromPricingResponse` restores the ids the offers had before, so priced offers keep the
 * SDK ids of the offers they replace (C‑3). The only errors constructed are `ValidationError`s for a
 * request that cannot be built (no offer, more than six, an `Offer` without its raw `FlightOffer`) and
 * for offers that cannot be combined (mixed currencies).
 */

import { ValidationError } from '../../errors/index.js';
import { add as addMoney, compare as compareMoney } from '../../utils/money.js';
import { clone } from '../../utils/object.js';
import {
  DOCUMENT_TYPE,
  GENDER,
  PAX_TYPE,
  SERVICE_NAME,
  fromWire,
  normalizeDate,
  readEither,
  renumberOffers,
  scopeId,
  toMoney,
  toWire,
  unscopeId,
} from './common.js';
import { fromFlightOffer } from './search.js';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').Offer} Offer */
/** @typedef {import('../../types.js').PaxType} PaxType */
/** @typedef {import('../../types.js').PaxPrice} PaxPrice */
/** @typedef {import('../../types.js').PriceBreakdown} PriceBreakdown */
/** @typedef {import('../../types.js').Conditions} Conditions */
/** @typedef {import('../../types.js').TicketGroup} TicketGroup */
/** @typedef {import('../../types.js').Traveler} Traveler */
/** @typedef {import('../../types.js').TravelDocument} TravelDocument */
/** @typedef {import('../../types.js').Contact} Contact */
/** @typedef {import('../../types.js').Phone} Phone */
/** @typedef {import('../../types.js').Address} Address */
/** @typedef {import('../../types.js').PassengerSlot} PassengerSlot */
/** @typedef {import('../../types.js').TravelerRequirements} TravelerRequirements */
/** @typedef {import('../../types.js').FieldRule} FieldRule */
/** @typedef {import('../../types.js').DocumentRule} DocumentRule */
/** @typedef {import('../../types.js').AgeRules} AgeRules */
/** @typedef {import('../../types.js').Service} Service */
/** @typedef {import('../../types.js').SelectedAncillary} SelectedAncillary */
/** @typedef {import('../../types.js').AncillaryCatalog} AncillaryCatalog */
/** @typedef {import('../../types.js').Issue} Issue */
/** @typedef {import('./common.js').Dictionaries} Dictionaries */
/** @typedef {import('./common.js').PlacesLookup} PlacesLookup */
/** @typedef {import('./common.js').RenumberResult} RenumberResult */

/**
 * Conversion context handed to every `from*` function here and through to `fromFlightOffer`: the search
 * session the ids are scoped under, the response `dictionaries`, the optional `Place` hydration source
 * and, for the catalogue builders, the raw offers / traveler pricings the services refer to.
 * `ids` lets `combineOffers` name the combined offer after the original slice offer ids; `map` (the
 * renumbering map `toPricingRequest` returned) makes the catalogue builders report offer and segment
 * ids as they were before the request renumbered them.
 * @typedef {Object} ConversionContext
 * @property {string} [sessionId]
 * @property {string[]} [sessionIds]  Session id per offer, in the order of the response — fan‑out mode,
 *   where every slice was searched under its own session (C‑8); `sessionId` covers the gaps
 * @property {Dictionaries} [dictionaries]
 * @property {PlacesLookup} [places]
 * @property {Record<string, unknown>[]} [rawOffers]  Raw `FlightOffer`s the services / ids belong to
 *   (as the response carries them)
 * @property {Record<string, unknown>[]} [travelerPricings]  `travelerPricings[]` across those offers
 * @property {(string|number)[]} [ids]  Wire ids (or SDK ids of this session) to join with `'+'` for a
 *   combined offer
 * @property {RenumberResult['map']} [map]  Renumbering map of the request the response answers
 */

/**
 * A `Payment` entry of the pricing body in SDK terms: `brand` in SDK (`'visa'`, `'amex'`) or wire
 * spelling, the first six digits as `bin` / `binNumber`, and the offers it pays (defaults to all).
 * @typedef {{ brand?: string, bin?: string|number, binNumber?: string|number, flightOfferIds?: (string|number)[] }} PaymentInput
 */

/**
 * Options of `toPricingRequest`.
 * @typedef {Object} PricingRequestOptions
 * @property {Traveler[]|Record<string, unknown>[]} [travelers]  SDK `Traveler`s (converted with
 *   `toTravelers`) or Amadeus `Traveler`s (sent as given)
 * @property {Contact} [contact]  Booking contact folded into the lead traveler (SDK travelers only)
 * @property {PassengerSlot[]} [slots]  Slots used to assign wire ids (SDK travelers only)
 * @property {PaymentInput[]} [payments]  Card brands / BINs for `include=credit-card-fees`
 * @property {boolean} [fareRules=true]  `additionalInformation.fareRules`
 * @property {(string)[]|string} [include]  Sub‑resources: `bags`, `other-services`,
 *   `detailed-fare-rules`, `credit-card-fees` (SDK aliases accepted; csv string accepted)
 * @property {boolean} [forceClass=true]  Price the booking classes as given (C‑21)
 * @property {(dialCode: string) => string|undefined} [countryFor]  Dial code → ISO alpha‑2, for the
 *   emergency contact of SDK travelers (see `toTravelers`)
 */

/**
 * Result of `toPricingRequest`: the body (`Get_Price_Query`), the query parameters and the renumbering
 * map (`map.offers[newId]` → input position and wire id; identity for a single offer).
 * @typedef {{
 *   body: { data: Record<string, unknown> },
 *   query: { forceClass: boolean, include?: string[] },
 *   map: RenumberResult['map'],
 * }} PricingRequest
 */

/**
 * Card fee of `included['credit-card-fees']`. `offerId` is the SDK id of the offer the fee applies to
 * (scoped under the context's `sessionId`; the wire `flightOfferId` without one).
 * @typedef {{ id: string, brand: string, amount: Money, offerId?: string, raw: Record<string, unknown> }} CardFee
 */

/**
 * One detailed fare rule text (`FareRules.raw[]` entry plus its locators). `segmentId` is the wire
 * segment id (restored through the renumbering map when the context has one); `offerId` the SDK id of
 * the offer that segment belongs to, when the context knows the offers.
 * @typedef {{ title: string, text: string, fareBasis?: string, segmentId?: string, offerId?: string, category?: string }} FareRuleText
 */

/**
 * One difference `fromPricingResponse` found between a previous offer and its priced version (C‑21):
 * `reason` as in `changeReasons`, the SDK id and position of the priced offer, the traveler (wire
 * `travelerId` = slot id) and SDK segment id when the difference is that specific, and both values —
 * `Money` for totals, the booking class / brand code for fares; a side that does not exist is left out.
 * @typedef {Object} PricingChange
 * @property {'grandTotal'|'currency'|'travelerTotal'|'class'|'brandedFare'} reason
 * @property {number} offerIndex
 * @property {string} [offerId]
 * @property {string} [travelerId]
 * @property {string} [segmentId]
 * @property {Money|string} [from]
 * @property {Money|string} [to]
 */

/**
 * Result of `fromPricingResponse`.
 * @typedef {Object} PricingResult
 * @property {Offer[]} offers  One `Offer` per `data.flightOffers[]` (raw replaced by the priced object)
 * @property {Offer} [combined]  The synthesised combined offer when more than one offer was priced
 * @property {boolean} changed  The price or the fare moved against `previous` (or Amadeus warned 37200)
 * @property {Money} [from]  Previous grand total (sum over offers), when `previous` was given
 * @property {Money} [to]  New grand total (sum over offers)
 * @property {string[]} changeReasons  What moved: `grandTotal`, `currency`, `travelerTotal`, `class`, `brandedFare`, `warning`
 * @property {PricingChange[]} changes  Every single difference behind `changeReasons` (empty without `previous`)
 * @property {TravelerRequirements} requirements
 * @property {AncillaryCatalog} catalog  Services seeded from `included.bags` / `included['other-services']`
 * @property {CardFee[]} cardFees
 * @property {FareRuleText[]} detailedFareRules
 * @property {boolean} threeDsRequired
 * @property {Issue[]} warnings  `warnings[]` of the envelope, verbatim
 * @property {Record<string, unknown>} raw  The untouched envelope
 */

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

const MAX_OFFERS = 6;
const MAX_PAYMENTS = 6;
const WIRE_TYPE = 'flight-offers-pricing';

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/** @param {unknown} v @returns {number|undefined} */
function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Own‑property read that never hits the prototype. */
function own(table, key) {
  return isObject(table) && Object.prototype.hasOwnProperty.call(table, key)
    ? table[key]
    : undefined;
}

/** Assign `value` under `key` only when it is defined (keeps wire bodies free of `undefined`). */
function put(target, key, value) {
  if (value !== undefined && value !== null && key !== '__proto__') target[key] = value;
  return target;
}

/** Array of plain objects out of anything (`undefined` / scalars give `[]`). */
function objects(list) {
  return Array.isArray(list) ? list.filter(isObject) : [];
}

/** Entries of a wire map (`included.bags`), tolerating an array or a single object (C‑35). */
function mapEntries(map) {
  if (Array.isArray(map))
    return map.map((v, i) => [String(i + 1), v]).filter(([, v]) => isObject(v));
  if (!isObject(map)) return [];
  // One entry given bare: nothing but scalars, or the members of an entry itself (a `price`, an
  // `amount`, a `name`) where a map would have ids for keys.
  const bare =
    (Object.keys(map).length > 0 && !Object.values(map).some(isObject)) ||
    (isObject(map.price) && map.price.amount !== undefined) ||
    (map.amount !== undefined && !isObject(map.amount)) ||
    (map.name !== undefined && !isObject(map.name));
  if (bare) return [['1', map]];
  return Object.entries(map).filter(([, v]) => isObject(v));
}

/** Unique strings, first occurrence wins. */
function uniq(list) {
  return [...new Set(list)];
}

/** Part of an SDK id after the last `':'` (`'sess:1:2'` → `'2'`), the whole string without one. */
function tail(id) {
  if (id === null || id === undefined) return undefined;
  const text = String(id);
  const at = text.lastIndexOf(':');
  return at < 0 ? text : text.slice(at + 1);
}

/** `PRIORITY_BOARDING` → `Priority boarding`. */
function titleize(code) {
  const text = String(code).replace(/[_-]+/g, ' ').trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Latin letters that NFKD does not decompose → their customary ASCII spelling. */
const LATIN_SPELLINGS = Object.freeze({
  ß: 'ss',
  æ: 'ae',
  Æ: 'AE',
  ø: 'o',
  Ø: 'O',
  œ: 'oe',
  Œ: 'OE',
  đ: 'd',
  Đ: 'D',
  ð: 'd',
  Ð: 'D',
  þ: 'th',
  Þ: 'Th',
  ł: 'l',
  Ł: 'L',
  ı: 'i',
});

/**
 * Latin‑only text for GDS name / city fields (`[a-zA-Z -]`): diacritics stripped (`é` → `e`), the
 * letters without a decomposition spelt out (`ß` → `ss`, `ø` → `o`), anything else spaced.
 */
function latin(text, max) {
  const value = str(text);
  if (!value) return undefined;
  const ascii = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^ -~]/g, (ch) => own(LATIN_SPELLINGS, ch) ?? ' ')
    .replace(/[^a-zA-Z -]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (ascii === '') return undefined;
  return max ? ascii.slice(0, max).trim() : ascii;
}

/** ISO‑3166 alpha‑2 upper‑cased, else `undefined`. */
function country(v) {
  const code = str(v);
  return code && /^[A-Za-z]{2}$/.test(code) ? code.toUpperCase() : undefined;
}

/** Digits only (`'+91 98765-43210'` → `'919876543210'`); `undefined` when nothing is left. */
function digits(v) {
  const text = str(v)?.replace(/\D+/g, '');
  return text ? text : undefined;
}

/**
 * Amadeus `countryCallingCode` (`[0-9+]{2,5}`): digits only, a one‑digit code keeps its `'+'` so it
 * reaches the two‑character minimum (C‑25).
 */
function callingCode(v) {
  // Leading zeros are an international access prefix (`0091`), never part of a calling code.
  const d = digits(v)?.replace(/^0+/, '');
  if (!d) return undefined;
  return d.length === 1 ? `+${d}` : d.slice(0, 5);
}

/**
 * Digits of a phone number for Amadeus `Phone.number` (`[0-9]{1,15}`, C‑25). A number written in
 * international form (`+91 98765 43210`, `0091…`) that repeats the calling code given next to it loses
 * that prefix, so the code is not sent twice; anything else is the digits as written.
 */
function nationalNumber(v, code) {
  const text = str(v);
  const all = digits(text);
  if (!all) return undefined;
  const cc = digits(code);
  const international = /^\s*\(?\s*(\+|00)/.exec(text ?? '');
  if (cc && international) {
    const rest = international[1] === '+' ? all : all.slice(2);
    if (rest.length > cc.length && rest.startsWith(cc)) return rest.slice(cc.length);
  }
  return all;
}

/** True for something shaped like a wire `FlightOffer` (as opposed to an SDK `Offer`). */
function isWireOffer(v) {
  return isObject(v) && (Array.isArray(v.itineraries) || Array.isArray(v.travelerPricings));
}

/** Raw `FlightOffer` out of an `Offer` (`.raw`) or a wire object. */
function rawOf(offer) {
  if (!isObject(offer)) return undefined;
  if (isObject(offer.raw) && (offer.raw.itineraries || offer.raw.travelerPricings))
    return offer.raw;
  return offer;
}

/**
 * Raw `FlightOffer[]` out of an array (or one) of raw offers / `Offer`s. A combined `Offer`
 * (`combineOffers`: its `raw` is the array of the offers it was made of) expands to all of them.
 */
function rawOffersOf(input) {
  const list = Array.isArray(input) ? input : input ? [input] : [];
  return list
    .flatMap((entry) =>
      isObject(entry) && Array.isArray(entry.raw) ? entry.raw.map(rawOf) : [rawOf(entry)]
    )
    .filter(isObject);
}

/** Segments of a raw offer in itinerary order, each with its itinerary index. */
function rawSegments(offer) {
  /** @type {{ itinerary: number, segment: Record<string, unknown> }[]} */
  const out = [];
  objects(offer?.itineraries).forEach((it, itinerary) => {
    for (const segment of objects(it.segments)) out.push({ itinerary, segment });
  });
  return out;
}

/** `fareDetailsBySegment` tolerant of the example spelling (C‑35). */
function fareDetails(tp) {
  return objects(readEither(tp, 'fareDetailsBySegment', 'fareDetailBySegment'));
}

/** Grand total of a raw offer as `Money` (`grandTotal`, else `total`). */
function grandTotalOf(raw) {
  const price = isObject(raw?.price) ? raw.price : {};
  return toMoney(price.grandTotal ?? price.total, price);
}

/** Currency a raw offer is priced in (`price.currency`, upper‑cased), else `undefined`. */
function offerCurrency(raw) {
  const price = isObject(raw?.price) ? raw.price : {};
  const code = str(price.currency);
  return code && /^[A-Za-z]{3}$/.test(code) ? code.toUpperCase() : undefined;
}

// ── renumbering map (C‑3) ───────────────────────────────────────────────────────────────────────

/**
 * The renumbering map out of what a caller hands over: the `map` itself (`{ offers, segments,
 * byIndex }`) or the object that carries it (a `PricingRequest`, a `RenumberResult`).
 * @param {unknown} v
 * @returns {RenumberResult['map']|undefined}
 */
function mapOf(v) {
  if (!isObject(v)) return undefined;
  if (isObject(v.map) && isObject(v.map.offers)) return v.map;
  return isObject(v.offers) && isObject(v.segments) ? /** @type {any} */ (v) : undefined;
}

/** Id an offer of the response carried before the request renumbered it (its own without a map). */
function originalOfferId(id, map) {
  const text = str(id);
  if (text === undefined || !map) return text;
  const entry = own(map.offers, text);
  return (isObject(entry) ? str(entry.id) : undefined) ?? text;
}

/**
 * Id a segment of the response carried before the request renumbered it. `offerId` (the id the owning
 * offer has in the response) guards against an entry that belongs to another offer.
 */
function originalSegmentId(segmentId, offerId, map) {
  const text = str(segmentId);
  if (text === undefined || !map) return text;
  const entry = own(map.segments, text);
  if (!isObject(entry)) return text;
  if (offerId !== undefined && str(entry.offerId) !== str(offerId)) return text;
  return str(entry.id) ?? text;
}

/**
 * A priced `FlightOffer` with the ids of the request input restored through the renumbering map
 * (C‑3): the offer id, the segment ids and every reference to them (`fareDetailsBySegment[].segmentId`,
 * `fareRules.rules[].applicability.segmentIds`). The very same object when nothing changes, a deep
 * copy otherwise — the wire payload is never mutated.
 */
function restoreOffer(fo, map) {
  if (!map) return fo;
  const responseId = str(fo.id);
  const offerId = originalOfferId(responseId, map);
  /** @type {Map<string, string>} */
  const renamed = new Map();
  for (const { segment } of rawSegments(fo)) {
    const id = str(segment.id);
    if (id === undefined || renamed.has(id)) continue;
    const original = originalSegmentId(id, responseId, map);
    if (original !== undefined && original !== id) renamed.set(id, original);
  }
  if (offerId === responseId && renamed.size === 0) return fo;
  const offer = /** @type {Record<string, any>} */ (clone(fo));
  if (offerId !== undefined) offer.id = offerId;
  const rename = (v) => renamed.get(String(v)) ?? v;
  for (const { segment } of rawSegments(offer)) {
    if (segment.id !== undefined && segment.id !== null) segment.id = rename(segment.id);
  }
  for (const tp of objects(offer.travelerPricings)) {
    for (const detail of fareDetails(tp)) {
      if (detail.segmentId !== undefined && detail.segmentId !== null) {
        detail.segmentId = rename(detail.segmentId);
      }
    }
  }
  for (const rule of objects(isObject(offer.fareRules) ? offer.fareRules.rules : undefined)) {
    const applicability = rule.applicability;
    if (isObject(applicability) && Array.isArray(applicability.segmentIds)) {
      applicability.segmentIds = applicability.segmentIds.map(rename);
    }
  }
  return offer;
}

/** `Money` equality by value and currency (`'1.0'` equals `'1.00'`); `undefined`s compare by presence. */
function sameMoney(a, b) {
  if (!a || !b) return !a && !b;
  if (a.currency !== b.currency) return false;
  try {
    return compareMoney(a, b) === 0;
  } catch {
    return a.amount === b.amount;
  }
}

/** Sum of `Money`s (`undefined` entries skipped); `undefined` for nothing to sum; throws on mismatch. */
function sumMoney(list) {
  let total;
  for (const m of list) {
    if (!m) continue;
    total = total ? addMoney(total, m) : { amount: m.amount, currency: m.currency };
  }
  return total;
}

/**
 * Session the offer at `index` is scoped under: its own (`ctx.sessionIds`, fan‑out mode), else
 * `ctx.sessionId`.
 */
function sessionOf(ctx, index) {
  const mine = Array.isArray(ctx.sessionIds) ? str(ctx.sessionIds[index]) : undefined;
  return mine ?? ctx.sessionId;
}

/** `PaxType` of a raw `travelerPricings[]` entry. */
function paxTypeOf(tp) {
  return /** @type {PaxType|undefined} */ (fromWire(PAX_TYPE, str(tp?.travelerType)));
}

/** `travelerId → PaxType` out of `travelerPricings[]`. */
function travelerTypes(travelerPricings) {
  /** @type {Map<string, PaxType>} */
  const out = new Map();
  for (const tp of objects(travelerPricings)) {
    const id = str(tp.travelerId);
    const type = paxTypeOf(tp);
    if (id && type && !out.has(id)) out.set(id, type);
  }
  return out;
}

// ── request: toPricingRequest ───────────────────────────────────────────────────────────────────

/** Spec order of the `include` query values. */
const INCLUDE_VALUES = ['credit-card-fees', 'bags', 'other-services', 'detailed-fare-rules'];

/** SDK spellings → `include` values. */
const INCLUDE_ALIASES = Object.freeze({
  bags: 'bags',
  bag: 'bags',
  baggage: 'bags',
  'other-services': 'other-services',
  otherservices: 'other-services',
  services: 'other-services',
  'detailed-fare-rules': 'detailed-fare-rules',
  detailedfarerules: 'detailed-fare-rules',
  'fare-rules': 'detailed-fare-rules',
  farerules: 'detailed-fare-rules',
  'credit-card-fees': 'credit-card-fees',
  creditcardfees: 'credit-card-fees',
  'card-fees': 'credit-card-fees',
  cardfees: 'credit-card-fees',
});

/** SDK card brand spellings → `PaymentBrand`. */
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

/** Normalise an `include` list (array or csv string, SDK aliases) into spec values in spec order. */
function normaliseInclude(include, withCardFees) {
  const raw = Array.isArray(include)
    ? include
    : typeof include === 'string'
      ? include.split(',')
      : [];
  const wanted = new Set();
  for (const entry of raw) {
    const key = str(entry)
      ?.toLowerCase()
      .replace(/[_\s]+/g, '-');
    if (!key) continue;
    wanted.add(own(INCLUDE_ALIASES, key) ?? own(INCLUDE_ALIASES, key.replace(/-/g, '')) ?? key);
  }
  if (withCardFees) wanted.add('credit-card-fees');
  return [
    ...INCLUDE_VALUES.filter((v) => wanted.has(v)),
    ...[...wanted].filter((v) => !INCLUDE_VALUES.includes(v)),
  ];
}

/** `PaymentBrand` of the pricing spec: the only card brands Amadeus quotes a fee for (§2.8). */
const PAYMENT_BRANDS = new Set([
  'VISA',
  'AMERICAN_EXPRESS',
  'MASTERCARD',
  'VISA_ELECTRON',
  'VISA_DEBIT',
  'MASTERCARD_DEBIT',
  'MAESTRO',
  'DINERS',
  'MASTERCARD_IXARIS',
  'VISA_IXARIS',
  'MASTERCARD_AIRPLUS',
  'UATP_AIRPLUS',
  'PYTON',
]);

/**
 * SDK or wire card brand → `PaymentBrand`. A brand outside the enum (RuPay, a wallet, …) has no
 * Amadeus‑side fee and would fail the whole pricing request on its schema: it gives `undefined`.
 */
function toBrand(v) {
  const text = str(v);
  if (!text) return undefined;
  const key = text.toLowerCase().replace(/[\s_]+/g, '-');
  const brand = own(CARD_BRANDS, key) ?? text.toUpperCase().replace(/[\s-]+/g, '_');
  return PAYMENT_BRANDS.has(brand) ? brand : undefined;
}

/**
 * `payments[]` of the body (at most six): brand mapped, `binNumber` as the integer the schema declares
 * (first six digits), `flightOfferIds` translated through the renumbering map (defaults to every offer).
 */
function toPayments(payments, map, offerIds) {
  /** @type {Record<string, unknown>[]} */
  const out = [];
  for (const p of objects(payments)) {
    const entry = {};
    put(entry, 'brand', toBrand(p.brand));
    const bin = digits(p.binNumber ?? p.bin);
    if (bin && bin.length >= 6) entry.binNumber = Number(bin.slice(0, 6));
    // A bare id is a list of one (the spec's own example writes `flightOfferIds: "1"`, C‑35).
    const named =
      p.flightOfferIds === undefined || p.flightOfferIds === null ? undefined : p.flightOfferIds;
    const ids =
      named === undefined
        ? offerIds
        : uniq((Array.isArray(named) ? named : [named]).flatMap((id) => translateOfferId(id, map)));
    // Without a brand or a BIN there is no card to quote a fee for.
    if (entry.brand === undefined && entry.binNumber === undefined) continue;
    if (ids.length) entry.flightOfferIds = ids;
    out.push(entry);
  }
  return out.slice(0, MAX_PAYMENTS);
}

/**
 * An offer id as the caller knows it — the wire id of an input offer, its SDK id (`"<session>:<id>"`)
 * or the id of a combined offer (`"<session>:<a>+<b>"`) — → the id(s) those offers carry in the request
 * body. The ids of the input win over the renumbered ones: after renumbering `'2'` names the offer that
 * was `'2'` when it came in, not the one that happens to be second in the body. An id nothing matches
 * passes through for the backend to judge.
 */
function translateOfferId(id, map) {
  const wire = tail(id);
  if (wire === undefined || wire === '') return [];
  const renumbered = Object.entries(map.offers)
    .filter(([, entry]) => isObject(entry) && str(entry.id) === wire)
    .map(([newId]) => newId);
  if (renumbered.length) return renumbered;
  if (wire.includes('+')) {
    return wire.split('+').flatMap((part) => translateOfferId(part, map));
  }
  return [wire];
}

/** True when offer ids and segment ids are already unique across the offers (no renumbering needed). */
function idsUnique(offers) {
  const offerIds = new Set();
  const segmentIds = new Set();
  for (const offer of offers) {
    const id = str(offer.id);
    if (!id || offerIds.has(id)) return false;
    offerIds.add(id);
    for (const { segment } of rawSegments(offer)) {
      const sid = str(segment.id);
      if (!sid || segmentIds.has(sid)) return false;
      segmentIds.add(sid);
    }
  }
  return true;
}

/** Identity `RenumberResult` for offers sent with their own ids (deep copies, untouched ids). */
function keepIds(offers) {
  /** @type {RenumberResult} */
  const result = { offers: [], map: { offers: {}, segments: {}, byIndex: [] } };
  offers.forEach((source, index) => {
    const offer = clone(source);
    const id = String(offer.id);
    /** @type {Record<string, string>} */
    const segments = {};
    // `put` keeps a hostile wire id (`__proto__`) from re‑pointing the tables' prototype.
    for (const { segment } of rawSegments(offer)) {
      const sid = String(segment.id);
      put(segments, sid, sid);
      put(result.map.segments, sid, { index, offerId: id, id: sid });
    }
    put(result.map.offers, id, { index, id });
    result.map.byIndex.push({ id, segments });
    result.offers.push(offer);
  });
  return result;
}

/** True when the list looks like SDK `Traveler`s rather than Amadeus ones. */
function isSdkTravelers(list) {
  return list.some(
    (t) => t.firstName !== undefined || t.lastName !== undefined || t.dob !== undefined
  );
}

/**
 * Position of the first entry that is an SDK `Offer` whose raw `FlightOffer` is missing or unusable
 * (pricing needs the whole wire object, C‑3), else `-1`. Bare wire‑like objects are not judged here.
 */
function rawlessIndex(input) {
  const list = Array.isArray(input) ? input : input ? [input] : [];
  return list.findIndex((entry) => {
    if (!isObject(entry)) return false;
    if (Array.isArray(entry.raw)) return entry.raw.length === 0 || !entry.raw.every(isWireOffer);
    if (isWireOffer(rawOf(entry))) return false;
    return Array.isArray(entry.slices) || entry.raw !== undefined;
  });
}

/**
 * Build the `POST /v1/shopping/flight-offers/pricing` request (§2.3 `offers.reprice` / `offers.combine`,
 * §2.4): `{ body: { data: { type: 'flight-offers-pricing', flightOffers, travelers?, payments?,
 * additionalInformation: { fareRules } } }, query: { forceClass, include? }, map }`. `rawOffers` are raw
 * `FlightOffer`s or `Offer`s (their `raw` is used; a combined `Offer` expands to the offers it was made
 * of), one or up to six. Several offers — or offers whose ids collide — are renumbered with
 * `renumberOffers` (offers `'1'..'n'`, segments unique across the body,
 * `fareDetailsBySegment[].segmentId` remapped, C‑3 / C‑8) and `map` says how — hand it to
 * `fromPricingResponse` to get the priced offers back under the ids they had; a single offer with unique
 * ids is sent as it is (deep copy, identity `map`) so its SDK ids survive the round trip. Ancillaries
 * are folded in beforehand with `toAdditionalServices` (while the offers still carry their own ids).
 * `travelers` may be SDK `Traveler`s (converted through `toTravelers` with `contact` / `slots`, limited
 * to the pricing gender enum MALE | FEMALE, C‑24) or Amadeus ones (sent as given). `payments` (at most
 * six; `flightOfferIds` name input offers by wire or SDK id and default to all) add
 * `include=credit-card-fees` automatically. The request `type` is `'flight-offers-pricing'` (C‑21).
 * `forceClass` defaults to `true` (a fare has been chosen); `fareRules` to `true`.
 * @param {Record<string, unknown>[]|Record<string, unknown>|Offer[]|Offer} rawOffers
 * @param {PricingRequestOptions} [options]
 * @returns {PricingRequest}
 * @throws {ValidationError} when no offer is given, more than six, or an `Offer` has no raw `FlightOffer`
 */
export function toPricingRequest(rawOffers, options = {}) {
  const o = isObject(options) ? options : {};
  const rawless = rawlessIndex(rawOffers);
  if (rawless >= 0) {
    throw new ValidationError('An offer can only be priced from its raw flight offer', {
      issues: [
        {
          path: `offers[${rawless}].raw`,
          code: 'raw_missing',
          message: 'the offer does not carry the provider flight offer it was built from',
        },
      ],
    });
  }
  const offers = rawOffersOf(rawOffers);
  if (offers.length === 0) {
    throw new ValidationError('At least one flight offer is required to price', {
      issues: [{ path: 'offers', code: 'empty', message: 'no flight offer to price' }],
    });
  }
  if (offers.length > MAX_OFFERS) {
    throw new ValidationError(`At most ${MAX_OFFERS} flight offers can be priced together`, {
      issues: [
        {
          path: 'offers',
          code: 'too_many',
          message: `Amadeus prices at most ${MAX_OFFERS} offers per request`,
          params: { max: MAX_OFFERS, actual: offers.length },
        },
      ],
    });
  }
  const renumbered =
    offers.length > 1 || !idsUnique(offers) ? renumberOffers(offers) : keepIds(offers);
  const offerIds = renumbered.offers.map((offer) => String(offer.id));

  /** @type {Record<string, unknown>} */
  const data = { type: WIRE_TYPE, flightOffers: renumbered.offers };

  const travelerInput = objects(o.travelers);
  const travelers = isSdkTravelers(travelerInput)
    ? toTravelers(/** @type {Traveler[]} */ (travelerInput), o.contact, o.slots, {
        target: 'pricing',
        countryFor: typeof o.countryFor === 'function' ? o.countryFor : undefined,
      })
    : travelerInput.map((t) => clone(t));
  if (travelers.length) data.travelers = travelers;

  const payments = toPayments(o.payments, renumbered.map, offerIds);
  if (payments.length) data.payments = payments;

  data.additionalInformation = { fareRules: o.fareRules !== false };

  /** @type {PricingRequest['query']} */
  const query = { forceClass: o.forceClass !== false };
  const include = normaliseInclude(o.include, payments.length > 0);
  if (include.length) query.include = include;

  return { body: { data }, query, map: renumbered.map };
}

// ── travelers and contacts (§3.10, C‑24 … C‑26) ─────────────────────────────────────────────────

/** `Phone.type` → `PhoneDeviceType`. */
const PHONE_TYPES = Object.freeze({ mobile: 'MOBILE', landline: 'LANDLINE', fax: 'FAX' });

/** Wire document types `toIdentityDocument` can produce. */
const WIRE_DOCUMENT_TYPES = new Set([
  'VISA',
  'PASSPORT',
  'IDENTITY_CARD',
  'KNOWN_TRAVELER',
  'REDRESS',
]);

/** Passenger types that may act as the lead traveler (carry the booking contact). */
const LEAD_TYPES = new Set(['ADT', 'SRC', 'YTH', 'STU']);

/**
 * SDK `TravelDocument` → Amadeus `IdentityDocument` (§3.10, C‑24): `passport` ↔ `PASSPORT`, `national_id`
 * ↔ `IDENTITY_CARD`, `visa` ↔ `VISA` (wire spellings pass through); `issueDate` → `issuanceDate`, `expiry`
 * → `expiryDate`, `issuingCountry` → `issuanceCountry` (alpha‑2 upper‑cased), `nationality` (else
 * `defaults.nationality`, the traveler's), `issuanceLocation`, `birthPlace`, `birthCountry`,
 * `validityCountry`, `holder` (defaults to `true`). `driving_licence` / `other` have no Amadeus
 * counterpart and give `undefined` (the modules reject them before any request).
 * @param {TravelDocument|Record<string, unknown>|null|undefined} doc
 * @param {{ nationality?: string }} [defaults]
 * @returns {Record<string, unknown>|undefined}
 */
export function toIdentityDocument(doc, defaults = {}) {
  if (!isObject(doc)) return undefined;
  const documentType = toWire(DOCUMENT_TYPE, str(doc.type ?? doc.documentType));
  if (!documentType || !WIRE_DOCUMENT_TYPES.has(documentType)) return undefined;
  const d = isObject(defaults) ? defaults : {};
  /** @type {Record<string, unknown>} */
  const out = { documentType };
  put(out, 'number', str(doc.number));
  put(out, 'issuanceDate', normalizeDate(doc.issueDate ?? doc.issuanceDate));
  put(out, 'expiryDate', normalizeDate(doc.expiry ?? doc.expiryDate));
  put(out, 'issuanceCountry', country(doc.issuingCountry ?? doc.issuanceCountry));
  put(out, 'issuanceLocation', str(doc.issuanceLocation));
  put(out, 'nationality', country(doc.nationality ?? d.nationality));
  put(out, 'birthPlace', str(doc.birthPlace));
  put(out, 'birthCountry', country(doc.birthCountry));
  put(out, 'validityCountry', country(doc.validityCountry));
  out.holder = typeof doc.holder === 'boolean' ? doc.holder : true;
  return out;
}

/**
 * Amadeus `IdentityDocument` → SDK `TravelDocument` (§3.10): the reverse field mapping, `type` through
 * `DOCUMENT_TYPE` (`KNOWN_TRAVELER` / `REDRESS` read as `known_traveler` / `redress` so `orders.js` can
 * move them to `knownTravelerNumber` / `redressNumber`; unknown wire types read as `other`), the wire
 * object on `raw`. Non‑object input gives `undefined`.
 * @param {Record<string, unknown>|null|undefined} doc
 * @returns {(TravelDocument & { raw: Record<string, unknown> })|undefined}
 */
export function fromIdentityDocument(doc) {
  if (!isObject(doc)) return undefined;
  const wireType = str(doc.documentType);
  const mapped = wireType ? fromWire(DOCUMENT_TYPE, wireType) : undefined;
  const type =
    mapped !== undefined && own(DOCUMENT_TYPE.toWire, mapped) !== undefined ? mapped : 'other';
  /** @type {TravelDocument & { raw: Record<string, unknown> }} */
  const out = {
    type: /** @type {TravelDocument['type']} */ (type),
    number: str(doc.number) ?? '',
    issuingCountry: country(doc.issuanceCountry) ?? '',
    expiry: normalizeDate(doc.expiryDate) ?? '',
    raw: doc,
  };
  put(out, 'nationality', country(doc.nationality));
  put(out, 'issueDate', normalizeDate(doc.issuanceDate));
  put(out, 'issuanceLocation', str(doc.issuanceLocation));
  put(out, 'birthPlace', str(doc.birthPlace));
  put(out, 'birthCountry', country(doc.birthCountry));
  put(out, 'validityCountry', country(doc.validityCountry));
  if (typeof doc.holder === 'boolean') out.holder = doc.holder;
  return out;
}

/** SDK `Phone` → Amadeus `Phone` (digits only, C‑25); `undefined` without a number. */
function toPhone(phone) {
  if (!isObject(phone)) return undefined;
  const code = callingCode(phone.countryCode);
  const number = nationalNumber(phone.number, code)?.slice(0, 15);
  if (!number) return undefined;
  /** @type {Record<string, unknown>} */
  const out = { deviceType: own(PHONE_TYPES, str(phone.type)?.toLowerCase()) ?? 'MOBILE' };
  put(out, 'countryCallingCode', code);
  out.number = number;
  return out;
}

/** SDK `Address` → Amadeus `Address` (`cityName` Latin, ≤35); `undefined` when nothing maps. */
function toAddress(address) {
  if (!isObject(address)) return undefined;
  /** @type {Record<string, unknown>} */
  const out = {};
  const lines = [str(address.line1), str(address.line2)].filter((l) => l !== undefined);
  if (lines.length) out.lines = lines;
  put(out, 'postalCode', str(address.postalCode));
  put(out, 'cityName', latin(address.city, 35));
  put(out, 'stateName', str(address.state));
  put(out, 'countryCode', country(address.countryCode));
  put(out, 'postalBox', str(address.postalBox));
  return Object.keys(out).length ? out : undefined;
}

/** Amadeus `Name` out of an SDK traveler; `undefined` without first and last name. */
function toName(t) {
  /** @type {Record<string, unknown>} */
  const out = {};
  put(out, 'firstName', str(t.firstName));
  put(out, 'lastName', str(t.lastName));
  put(out, 'middleName', str(t.middleName));
  put(out, 'secondLastName', str(t.secondLastName));
  return Object.keys(out).length ? out : undefined;
}

/** `StakeholderGender` of Create Orders / order management, and the narrower pricing enum (C‑24). */
const ORDER_GENDERS = new Set(['MALE', 'FEMALE', 'UNSPECIFIED', 'UNDISCLOSED']);
const PRICING_GENDERS = new Set(['MALE', 'FEMALE']);

/**
 * `Traveler.gender` (+ `genderDetail`) → `StakeholderGender` (C‑24). Only values of the target enum are
 * produced: the pricing `Traveler` knows MALE | FEMALE, so `X` is left out of a pricing body (the gender
 * is then simply not transmitted) while orders get UNSPECIFIED / UNDISCLOSED; anything else is dropped.
 */
function toGender(t, pricing) {
  const gender = str(t.gender);
  const detail = str(t.genderDetail)?.toLowerCase();
  const wire =
    gender?.toUpperCase() === 'X' && detail === 'undisclosed'
      ? 'UNDISCLOSED'
      : toWire(GENDER, gender);
  return wire !== undefined && (pricing ? PRICING_GENDERS : ORDER_GENDERS).has(wire)
    ? wire
    : undefined;
}

/** Documents of an SDK traveler, KTN / redress included (C‑24). */
function toDocuments(t) {
  const out = objects(t.documents)
    .map((doc) => toIdentityDocument(doc, { nationality: str(t.nationality) }))
    .filter((doc) => doc !== undefined);
  // A number already listed among the documents is not sent twice.
  const add = (documentType, number) => {
    if (!number || out.some((doc) => doc.documentType === documentType && doc.number === number))
      return;
    out.push({ documentType, number, holder: true });
  };
  add('KNOWN_TRAVELER', str(t.knownTravelerNumber));
  add('REDRESS', str(t.redressNumber));
  return out;
}

/** `travelers[].contact` out of the traveler's own email / phone, else the booking contact (lead). */
function toTravelerContact(t, bookingContact) {
  const bc = isObject(bookingContact) ? bookingContact : undefined;
  const email = str(t.email) ?? str(bc?.email);
  const phone = toPhone(t.phone) ?? toPhone(bc?.phone);
  const address = bc ? toAddress(bc.address) : undefined;
  if (!email && !phone && !address) return undefined;
  /** @type {Record<string, unknown>} */
  const out = {};
  put(out, 'emailAddress', email);
  if (phone) out.phones = [phone];
  put(out, 'address', address);
  return out;
}

/**
 * `Contact.emergency` → Amadeus `EmergencyContact`: `countryCode` is ISO alpha‑2, not a dial code
 * (C‑25): an alpha‑2 `Phone.countryCode` is taken as is, a dial code goes through `countryFor`, else the
 * contact address country is assumed.
 */
function toEmergencyContact(emergency, contact, options) {
  if (!isObject(emergency)) return undefined;
  const phone = isObject(emergency.phone) ? emergency.phone : {};
  /** @type {Record<string, unknown>} */
  const out = {};
  put(out, 'addresseeName', latin(emergency.name));
  const dial = str(phone.countryCode);
  let iso = country(dial);
  if (!iso && dial && typeof options?.countryFor === 'function') {
    try {
      iso = country(options.countryFor(dial));
    } catch {
      iso = undefined;
    }
  }
  if (!iso && isObject(contact?.address)) iso = country(contact.address.countryCode);
  put(out, 'countryCode', iso);
  put(out, 'number', digits(phone.number)?.slice(0, 15));
  return out.number || out.addresseeName ? out : undefined;
}

/** `Traveler.discountEligibility[]` → Amadeus `Discount[]`. */
function toDiscounts(list) {
  return objects(list)
    .map((d) => {
      /** @type {Record<string, unknown>} */
      const out = {};
      put(out, 'subType', str(d.subType)?.toUpperCase());
      put(out, 'travelerType', str(d.travelerType)?.toUpperCase());
      put(out, 'cityName', latin(d.cityName, 35)?.toUpperCase());
      put(out, 'cardNumber', str(d.cardNumber)?.toUpperCase());
      put(out, 'certificateNumber', str(d.certificateNumber)?.toUpperCase());
      return out;
    })
    .filter((d) => Object.keys(d).length > 0);
}

/** Index of the lead traveler: the first adult‑like one, else the first. */
function leadIndex(travelers) {
  const at = travelers.findIndex((t) => LEAD_TYPES.has(str(t.type) ?? 'ADT'));
  return at < 0 ? 0 : at;
}

/**
 * Wire ids of the travelers, by decreasing strength of the claim so that an explicit assignment is
 * never taken by a traveler listed earlier: declared `slotId`s first, then the slots that name a
 * traveler (`slot.travelerId === traveler.id`), then — in list order — the first free slot of the
 * traveler's type, the first free slot, and finally the position (`'1'..`, skipping ids in use).
 * @param {Record<string, any>[]} travelers
 * @param {Record<string, any>[]} slots
 * @returns {string[]}
 */
function assignWireIds(travelers, slots) {
  const used = new Set();
  /** @type {(string|undefined)[]} */
  const ids = travelers.map(() => undefined);
  const claim = (id) => {
    if (id === undefined || used.has(id)) return undefined;
    used.add(id);
    return id;
  };
  const free = (slot) => str(slot.id) !== undefined && !used.has(str(slot.id));
  travelers.forEach((t, i) => {
    ids[i] = claim(str(t.slotId));
  });
  travelers.forEach((t, i) => {
    const sdkId = str(t.id);
    if (ids[i] !== undefined || sdkId === undefined) return;
    ids[i] = claim(str(slots.find((s) => free(s) && str(s.travelerId) === sdkId)?.id));
  });
  travelers.forEach((t, i) => {
    if (ids[i] !== undefined) return;
    const type = str(t.type);
    ids[i] =
      claim(str(slots.find((s) => free(s) && (!type || s.type === type))?.id)) ??
      claim(str(slots.find(free)?.id));
    if (ids[i] !== undefined) return;
    let candidate = i + 1;
    while (used.has(String(candidate))) candidate++;
    ids[i] = claim(String(candidate));
  });
  return /** @type {string[]} */ (ids);
}

/**
 * Wire id of the adult traveler `index` is held by (§3.10): only a lap infant (`INF`) shares an adult's
 * seat, so other passenger types never have one. The SDK value may name the adult by its `Traveler.id`,
 * its `slotId` or its wire id; it is rewritten to the wire id that adult received here. A reference to
 * the infant itself, or to a child / infant, is dropped; one that names nobody in the list passes
 * through (the adult may be outside a partial list).
 */
function associatedAdultId(travelers, ids, index) {
  const t = travelers[index];
  const ref = str(t.associatedAdultId);
  const type = str(t.type);
  if (ref === undefined || (type !== undefined && type !== 'INF')) return undefined;
  const others = travelers.map((_, i) => i).filter((i) => i !== index);
  const at =
    others.find((i) => str(travelers[i].id) === ref) ??
    others.find((i) => str(travelers[i].slotId) === ref) ??
    others.find((i) => ids[i] === ref);
  if (at === undefined) return ref === ids[index] ? undefined : ref;
  const adultType = str(travelers[at].type);
  return adultType === undefined || LEAD_TYPES.has(adultType) ? ids[at] : undefined;
}

/**
 * SDK `Traveler[]` + booking `Contact` → Amadeus `Traveler[]` (`data.travelers` of pricing, `travelers`
 * of Create Orders; §3.10, C‑24 … C‑26). Ids are the `slotId`s (else matched to `slots` by `travelerId`,
 * order + type, or the position; a declared `slotId` always wins over a traveler listed earlier);
 * `gender` M/F/X → MALE/FEMALE/UNSPECIFIED (`genderDetail: 'undisclosed'` → UNDISCLOSED) — with
 * `options.target: 'pricing'` only MALE / FEMALE, the pricing enum, are sent; values outside the enum
 * are never sent; `dob` → `dateOfBirth`; `name` from first / middle / last / second last;
 * `documents[]` through `toIdentityDocument` (traveler `nationality` filled in) plus `knownTravelerNumber`
 * / `redressNumber` as KNOWN_TRAVELER / REDRESS documents; `loyalty[]` → `loyaltyPrograms[] {
 * programOwner, id }`; `discountEligibility[]`; `contact` from the traveler's own email / phone, the lead
 * traveler (first adult) also carrying the booking contact's email, phone, address and `emergencyContact`
 * (`countryCode` ISO alpha‑2: alpha‑2 input kept, a dial code resolved with `options.countryFor`, else
 * the address country). Phones are digits only: a one‑digit calling code keeps its `'+'`, leading zeros
 * of a calling code are dropped, and a number written with the international prefix of that same code
 * (`+91 98765 43210`) is sent without it. `associatedAdultId` is never sent: the `Traveler` definition
 * of Flight Offers Price, Flight Create Orders and Flight Order Management has no such property — the
 * lap infant's adult is the one `travelerPricings[].associatedAdultId` of the priced offer names (the
 * SDK pairing in wire ids, to compare with it, comes from `toAssociatedAdultIds`).
 * `title`, `mealPref`, `seatPref`, `assistance` have no Amadeus field and are dropped.
 * @param {Traveler[]|null|undefined} travelers
 * @param {Contact} [contact]
 * @param {PassengerSlot[]} [slots]
 * @param {{ countryFor?: (dialCode: string) => string|undefined, target?: 'orders'|'pricing' }} [options]
 * @returns {Record<string, unknown>[]}
 */
export function toTravelers(travelers, contact, slots, options = {}) {
  const o = isObject(options) ? options : {};
  const list = objects(travelers);
  const lead = leadIndex(list);
  const ids = assignWireIds(list, objects(slots));
  const pricing = str(o.target)?.toLowerCase() === 'pricing';
  return list.map((t, index) => {
    /** @type {Record<string, unknown>} */
    const out = { id: ids[index] };
    put(out, 'dateOfBirth', normalizeDate(t.dob));
    put(out, 'gender', toGender(t, pricing));
    put(out, 'name', toName(t));
    const documents = toDocuments(t);
    if (documents.length) out.documents = documents;
    put(out, 'contact', toTravelerContact(t, index === lead ? contact : undefined));
    if (index === lead && isObject(contact)) {
      put(out, 'emergencyContact', toEmergencyContact(contact.emergency, contact, o));
    }
    const loyalty = objects(t.loyalty)
      .map((l) => put(put({}, 'programOwner', str(l.airline)?.toUpperCase()), 'id', str(l.number)))
      .filter((l) => l.id !== undefined);
    if (loyalty.length) out.loyaltyPrograms = loyalty.slice(0, 10);
    const discounts = toDiscounts(t.discountEligibility);
    if (discounts.length) out.discountEligibility = discounts.slice(0, 10);
    return out;
  });
}

/**
 * Lap‑infant → adult pairing of SDK travelers, in the wire ids `toTravelers` gives the same list
 * (§3.10, C‑6): `{ [infant wire id]: adult wire id }`. Only a lap infant (`INF`) is held by an adult;
 * `Traveler.associatedAdultId` may name that adult by its `Traveler.id`, its `slotId` or its wire id and
 * is rewritten to the wire id the adult receives. A reference to the infant itself, or to a child /
 * infant, gives no entry; one that names nobody in the list passes through as given (the adult may be
 * outside a partial list). Amadeus keeps this link on `travelerPricings[].associatedAdultId` of the
 * priced offer — never on `travelers[]`, which is why `toTravelers` does not send it — so this is what a
 * caller compares against the priced offer before booking. Infants that name no adult are left out.
 * The ids are the ones `toTravelers` hands out for the same `slots`: `orders.js#toFlightOrderRequest`
 * first re‑keys an itinerary's slots onto the traveler pricing ids, so for an order either pass slots
 * that carry those wire ids or translate through the body it returns (`data.travelers[i].id` is the
 * wire id of the i‑th traveler given).
 * @param {Traveler[]|null|undefined} travelers
 * @param {PassengerSlot[]} [slots]  The slots `toTravelers` is given, so both agree on the wire ids
 * @returns {Record<string, string>}
 */
export function toAssociatedAdultIds(travelers, slots) {
  const list = objects(travelers);
  const ids = assignWireIds(list, objects(slots));
  /** @type {Record<string, string>} */
  const pairs = {};
  list.forEach((t, index) => put(pairs, ids[index], associatedAdultId(list, ids, index)));
  return pairs;
}

/** `ContactPurpose` of the order specs. */
const CONTACT_PURPOSES = new Set(['STANDARD', 'INVOICE', 'STANDARD_WITHOUT_TRANSMISSION']);

/**
 * SDK / wire purpose → `ContactPurpose` (any letter case, spaces or hyphens for underscores); a purpose
 * the enum does not know is sent as a `STANDARD` contact rather than as an invalid value.
 */
function toPurpose(purpose) {
  const text = str(purpose)
    ?.toUpperCase()
    .replace(/[\s-]+/g, '_');
  return text !== undefined && CONTACT_PURPOSES.has(text) ? text : 'STANDARD';
}

/**
 * SDK `Contact` → Amadeus `Contact` for `contacts[]` (§3.10, C‑26). `purpose` is one of the
 * `ContactPurpose` values in any spelling (anything else counts as `'standard'`). `'standard'`
 * (default) maps email, phone (digits only), postal `address` (Latin `cityName`), `company` →
 * `companyName` and `language`; `'invoice'` serialises the GST block: `gst.company` → `companyName`, `gst.email` (else the
 * contact email) → `emailAddress`, `gst.address` (free text) → `address.lines[0]` with the contact's
 * country when known (the GST number itself travels as an INVOICE remark, built by `orders.js`).
 * `options.addressee` (a traveler) fills `addresseeName`. Non‑object input gives `undefined`.
 * @param {Contact|null|undefined} contact
 * @param {'standard'|'invoice'|string} [purpose='standard']
 * @param {{ addressee?: Traveler }} [options]
 * @returns {Record<string, unknown>|undefined}
 */
export function toContact(contact, purpose = 'standard', options = {}) {
  if (!isObject(contact)) return undefined;
  const wirePurpose = toPurpose(purpose);
  /** @type {Record<string, unknown>} */
  const out = {};
  const addressee = isObject(options?.addressee) ? toName(options.addressee) : undefined;
  put(out, 'addresseeName', addressee);
  out.purpose = wirePurpose;
  if (wirePurpose === 'INVOICE') {
    const gst = isObject(contact.gst) ? contact.gst : {};
    put(out, 'companyName', str(gst.company) ?? str(contact.company));
    put(out, 'emailAddress', str(gst.email) ?? str(contact.email));
    const gstAddress = str(gst.address);
    if (gstAddress) {
      const address = { lines: [gstAddress] };
      put(address, 'countryCode', country(contact.address?.countryCode));
      out.address = address;
    } else {
      put(out, 'address', toAddress(contact.address));
    }
    const phone = toPhone(contact.phone);
    if (phone) out.phones = [phone];
    return out;
  }
  put(out, 'emailAddress', str(contact.email));
  const phone = toPhone(contact.phone);
  if (phone) out.phones = [phone];
  put(out, 'address', toAddress(contact.address));
  put(out, 'companyName', str(contact.company));
  put(out, 'language', str(contact.language));
  return out;
}

// ── response: requirements (§2.4, §3.11, C‑23) ──────────────────────────────────────────────────

/** Age bands from the spec prose (C‑6, C‑23). @type {Readonly<AgeRules>} */
const DEFAULT_AGE_RULES = Object.freeze({
  infantMax: 2,
  childMax: 12,
  refDate: 'departure',
  infantPerAdult: 1,
  maxPax: 9,
});

/** Name constraints: OTA config in production; GDS Latin charset and the 59‑character PNR line. */
const DEFAULT_NAME_RULES = Object.freeze({
  maxLength: 35,
  charset: 'latin',
  maxCombinedLength: 59,
});

/** Document types a `documentRequired` flag accepts (C‑24). */
const DOCUMENT_TYPES = Object.freeze(['passport', 'national_id', 'visa']);

const PHONE_NUMBER_PATTERN = '^[0-9]{1,15}$';
const PHONE_COUNTRY_PATTERN = '^[0-9+]{2,5}$';

/** Discount sub‑types behind the two discount flags. */
const DISCOUNT_SUBTYPES = Object.freeze({
  spanishResidentDiscountRequired: ['SPANISH_RESIDENT'],
  airFranceDiscountRequired: [
    'AIR_FRANCE_DOMESTIC',
    'AIR_FRANCE_COMBINED',
    'AIR_FRANCE_METROPOLITAN',
  ],
});

/** Merge a `FieldRule` into a path‑keyed table: `required` OR‑ed, `options` united, first `pattern` kept. */
function mergeField(table, rule) {
  const existing = table.get(rule.path);
  if (!existing) {
    table.set(rule.path, { ...rule, options: rule.options ? [...rule.options] : undefined });
    return;
  }
  existing.required = existing.required || rule.required;
  if (rule.options) existing.options = uniq([...(existing.options ?? []), ...rule.options]);
  if (!existing.pattern && rule.pattern) existing.pattern = rule.pattern;
}

/** Merge a `DocumentRule` into a one‑slot table (types united, `required` OR‑ed). */
function mergeDocument(table, rule) {
  const existing = table.get('document');
  if (!existing) {
    table.set('document', { ...rule, types: [...rule.types] });
    return;
  }
  existing.required = existing.required || rule.required;
  existing.types = uniq([...existing.types, ...rule.types]);
}

/** Field rules without their `undefined` members, in insertion order. */
function rulesOf(table) {
  return [...table.values()].map((rule) => {
    /** @type {FieldRule} */
    const out = { path: rule.path, required: rule.required };
    if (rule.pattern) out.pattern = rule.pattern;
    if (rule.options && rule.options.length) out.options = rule.options;
    return out;
  });
}

/** `PassengerConditions` → the `FieldRule`s / `DocumentRule`s it implies (§2.4 table). */
function travelerRules(pc) {
  /** @type {Map<string, FieldRule & { options?: string[] }>} */
  const fields = new Map();
  /** @type {Map<string, DocumentRule>} */
  const documents = new Map();
  const flag = (key) => (typeof pc[key] === 'boolean' ? pc[key] : undefined);
  const gender = flag('genderRequired');
  if (gender !== undefined)
    mergeField(fields, { path: 'gender', required: gender, options: ['M', 'F'] });
  const dob = flag('dateOfBirthRequired');
  if (dob !== undefined) mergeField(fields, { path: 'dob', required: dob });
  const documentRequired = flag('documentRequired');
  if (documentRequired !== undefined) {
    mergeDocument(documents, { types: [...DOCUMENT_TYPES], required: documentRequired });
  }
  const issuanceCity = flag('documentIssuanceCityRequired');
  if (issuanceCity !== undefined) {
    mergeField(fields, { path: 'documents[].issuanceLocation', required: issuanceCity });
  }
  if (flag('redressRequiredIfAny') === true) {
    mergeField(fields, { path: 'redressNumber', required: false });
  }
  const residence = flag('residenceRequired');
  if (residence !== undefined) mergeField(fields, { path: 'contact.address', required: residence });
  for (const [key, subTypes] of Object.entries(DISCOUNT_SUBTYPES)) {
    const value = flag(key);
    if (value === undefined) continue;
    mergeField(fields, {
      path: 'discountEligibility',
      required: value,
      options: value ? subTypes : undefined,
    });
  }
  return { fields, documents };
}

/**
 * `FlightOfferPricingOut.bookingRequirements` → `TravelerRequirements` (§2.4 `itinerary.requirements`,
 * §3.11, C‑23). Per‑traveler flags become `FieldRule`s / `DocumentRule`s: `genderRequired` → `gender`
 * (options `['M','F']`, the pricing gender enum), `dateOfBirthRequired` → `dob`, `documentRequired` →
 * `DocumentRule{ types: ['passport','national_id','visa'] }`, `documentIssuanceCityRequired` →
 * `documents[].issuanceLocation`, `redressRequiredIfAny` → `redressNumber` (optional), `residenceRequired`
 * → `contact.address`, `airFranceDiscountRequired` / `spanishResidentDiscountRequired` →
 * `discountEligibility` (options = the discount sub‑types). Flags are per `travelerId`: they are OR‑ed per
 * `PaxType` (`perType`, the type read from the matching `travelerPricings[]` entry, `ADT` when unknown;
 * every type present gets an entry) and kept per traveler (`perTraveler`, keyed by `travelerId` =
 * slot id). Booking‑level flags → `contact` rules: `emailAddressRequired` → `email`,
 * `phoneNumberRequired` / `mobilePhoneNumberRequired` → `phone.number` (`^[0-9]{1,15}$`; mobile also
 * `phone.type` ∈ `['mobile']`), `phoneCountryCodeRequired` → `phone.countryCode` (`^[0-9+]{2,5}$`),
 * `postalCodeRequired` → `address.postalCode`, `mailingAddressRequired` (or any `residenceRequired`) →
 * `address`, `invoiceAddressRequired` → `gst.address`. `apis` = any `documentRequired`; `threeDsRequired`
 * = any `threeDomainSecureRequirements[].is3dsAuthenticationRequired`; `gstAvailable` defaults to
 * `invoiceAddressRequired`; `ageRules` from the spec prose (`{ infantMax: 2, childMax: 12, refDate:
 * 'departure', infantPerAdult: 1, maxPax: 9 }`) and `nameRules` (`{ maxLength: 35, charset: 'latin',
 * maxCombinedLength: 59 }`) are OTA‑configurable through `options`. The wire object stays on `raw`.
 * @param {Record<string, unknown>|null|undefined} br
 * @param {Record<string, unknown>[]} [travelerPricings]
 * @param {{ ageRules?: Partial<AgeRules>, nameRules?: Partial<TravelerRequirements['nameRules']>, gstAvailable?: boolean }} [options]
 * @returns {TravelerRequirements & { raw: Record<string, unknown>|undefined }}
 */
export function fromBookingRequirements(br, travelerPricings, options = {}) {
  const b = isObject(br) ? br : {};
  const o = isObject(options) ? options : {};
  const types = travelerTypes(travelerPricings);
  const conditions = objects(b.travelerRequirements);

  /** @type {Map<PaxType, { fields: Map<string, FieldRule>, documents: Map<string, DocumentRule> }>} */
  const perTypeTables = new Map();
  for (const type of uniq([...types.values()])) {
    perTypeTables.set(type, { fields: new Map(), documents: new Map() });
  }
  /** One table per traveler: an id listed twice (several offers) is OR‑ed, not overwritten. */
  /** @type {Map<string, { fields: Map<string, FieldRule>, documents: Map<string, DocumentRule> }>} */
  const perTravelerTables = new Map();
  let apis = false;
  let residence = false;

  for (const pc of conditions) {
    const travelerId = str(pc.travelerId);
    const type = (travelerId && types.get(travelerId)) || 'ADT';
    if (!perTypeTables.has(type))
      perTypeTables.set(type, { fields: new Map(), documents: new Map() });
    const typed = /** @type {NonNullable<ReturnType<typeof perTypeTables.get>>} */ (
      perTypeTables.get(type)
    );
    const rules = travelerRules(pc);
    for (const rule of rules.fields.values()) mergeField(typed.fields, rule);
    for (const rule of rules.documents.values()) mergeDocument(typed.documents, rule);
    if (pc.documentRequired === true) apis = true;
    if (pc.residenceRequired === true) residence = true;
    if (travelerId) {
      if (!perTravelerTables.has(travelerId)) {
        perTravelerTables.set(travelerId, { fields: new Map(), documents: new Map() });
      }
      const mine = /** @type {NonNullable<ReturnType<typeof perTravelerTables.get>>} */ (
        perTravelerTables.get(travelerId)
      );
      for (const rule of rules.fields.values()) mergeField(mine.fields, rule);
      for (const rule of rules.documents.values()) mergeDocument(mine.documents, rule);
    }
  }

  /** @type {Record<string, { fields: FieldRule[], documents: DocumentRule[] }>} */
  const perTraveler = {};
  for (const [travelerId, tables] of perTravelerTables) {
    put(perTraveler, travelerId, {
      fields: rulesOf(tables.fields),
      documents: [...tables.documents.values()],
    });
  }

  /** @type {Record<string, { fields: FieldRule[], documents: DocumentRule[] }>} */
  const perType = {};
  for (const [type, tables] of perTypeTables) {
    perType[type] = { fields: rulesOf(tables.fields), documents: [...tables.documents.values()] };
  }

  /** @type {Map<string, FieldRule>} */
  const contact = new Map();
  const flag = (key) => (typeof b[key] === 'boolean' ? b[key] : undefined);
  const email = flag('emailAddressRequired');
  if (email !== undefined) mergeField(contact, { path: 'email', required: email });
  const phone = flag('phoneNumberRequired');
  const mobile = flag('mobilePhoneNumberRequired');
  if (phone !== undefined || mobile !== undefined) {
    mergeField(contact, {
      path: 'phone.number',
      required: phone === true || mobile === true,
      pattern: PHONE_NUMBER_PATTERN,
    });
  }
  const phoneCountry = flag('phoneCountryCodeRequired');
  if (phoneCountry !== undefined) {
    mergeField(contact, {
      path: 'phone.countryCode',
      required: phoneCountry,
      pattern: PHONE_COUNTRY_PATTERN,
    });
  }
  if (mobile !== undefined) {
    mergeField(contact, { path: 'phone.type', required: mobile, options: ['mobile'] });
  }
  const postalCode = flag('postalCodeRequired');
  if (postalCode !== undefined) {
    mergeField(contact, { path: 'address.postalCode', required: postalCode });
  }
  const mailing = flag('mailingAddressRequired');
  if (mailing !== undefined || residence) {
    mergeField(contact, { path: 'address', required: mailing === true || residence });
  }
  const invoice = flag('invoiceAddressRequired');
  if (invoice !== undefined) mergeField(contact, { path: 'gst.address', required: invoice });

  const threeDs = objects(b.threeDomainSecureRequirements);

  /** @type {TravelerRequirements & { raw: Record<string, unknown>|undefined }} */
  const out = {
    perType: /** @type {TravelerRequirements['perType']} */ (perType),
    contact: rulesOf(contact),
    apis,
    gstAvailable: typeof o.gstAvailable === 'boolean' ? o.gstAvailable : invoice === true,
    ageRules: { ...DEFAULT_AGE_RULES, ...(isObject(o.ageRules) ? o.ageRules : {}) },
    nameRules: { ...DEFAULT_NAME_RULES, ...(isObject(o.nameRules) ? o.nameRules : {}) },
    raw: isObject(br) ? br : undefined,
  };
  if (threeDs.length) {
    out.threeDsRequired = threeDs.some((r) => r.is3dsAuthenticationRequired === true);
  }
  if (Object.keys(perTraveler).length) out.perTraveler = perTraveler;
  return out;
}

// ── response: ancillary catalogue (§2.3 `offers.baggageOptions`, §3.7) ───────────────────────────

/** Ids out of a wire id list; a bare scalar (the spec's own examples, C‑35) counts as a list of one. */
function idList(list) {
  const values = Array.isArray(list) ? list : list === undefined || list === null ? [] : [list];
  return uniq(values.map((id) => str(id)).filter((id) => id !== undefined));
}

/**
 * Locate wire segment ids (as the response carries them) in the raw offers of `ctx`: the owning offer
 * (wire id and SDK id), the SDK ids of the itinerary when all ids sit in one and of the segment when
 * there is just one, and the currency that offer is priced in. With `ctx.map` every id is reported as
 * it was before the request renumbered it, so it matches the offers `fromPricingResponse` hands back.
 */
function locateSegments(segmentIds, ctx) {
  const map = mapOf(ctx.map);
  const ids = idList(segmentIds);
  /** @type {{ segmentIds: string[], offerId?: string, sdkOfferId?: string, segmentId?: string, sliceId?: string, currency?: string }} */
  const out = { segmentIds: ids.map((id) => originalSegmentId(id, undefined, map) ?? id) };
  if (ids.length === 0) return out;
  const offers = objects(ctx.rawOffers);
  for (let index = 0; index < offers.length; index++) {
    const raw = offers[index];
    const found = rawSegments(raw).filter(({ segment }) => ids.includes(String(segment.id)));
    if (found.length !== ids.length) continue;
    const responseId = str(raw.id);
    const wireOfferId = originalOfferId(responseId, map);
    const offerId = scopeId(sessionOf(ctx, index), wireOfferId ?? '');
    if (wireOfferId !== undefined) out.sdkOfferId = offerId;
    out.segmentIds = ids.map((id) => originalSegmentId(id, responseId, map) ?? id);
    put(out, 'offerId', wireOfferId);
    put(out, 'currency', offerCurrency(raw));
    const itineraries = uniq(found.map((f) => f.itinerary));
    if (itineraries.length === 1) out.sliceId = scopeId(offerId, itineraries[0]);
    if (ids.length === 1) out.segmentId = scopeId(offerId, out.segmentIds[0]);
    return out;
  }
  if (ids.length === 1) out.segmentId = out.segmentIds[0];
  return out;
}

/**
 * `Money` of a wire figure whose currency sits on `holder` (`currency` / `currencyCode`); a figure that
 * names no currency takes `fallback` (the currency of the offer it belongs to) rather than none.
 */
function priceOf(amount, holder, fallback) {
  const money = toMoney(amount, holder);
  if (money && money.currency === '' && fallback) return toMoney(amount, fallback) ?? money;
  return money;
}

/** Currency of the first offer of `ctx` that names one. */
function contextCurrency(ctx) {
  return objects(ctx.rawOffers)
    .map(offerCurrency)
    .find((code) => code !== undefined);
}

/** `PaxType[]` eligible for a service, from its `travelerIds` through the traveler pricings of `ctx`. */
function eligibleTypes(travelerIds, ctx) {
  const types = travelerTypes(ctx.travelerPricings);
  const out = [];
  for (const id of Array.isArray(travelerIds) ? travelerIds : []) {
    const type = types.get(String(id));
    if (type && !out.includes(type)) out.push(type);
  }
  return out;
}

/** Human label of a baggage allowance: `"1 × 10 KG"`, `"15 KG"`, `"2 bags"`. */
function allowanceLabel(bag) {
  const quantity = num(bag.quantity);
  const weight = num(bag.weight);
  const unit = str(bag.weightUnit)?.toUpperCase();
  const weightText = weight !== undefined ? `${weight} ${unit ?? 'KG'}` : undefined;
  if (quantity !== undefined && quantity > 0 && weightText) return `${quantity} × ${weightText}`;
  if (weightText) return weightText;
  if (quantity !== undefined && quantity > 0)
    return `${quantity} ${quantity === 1 ? 'bag' : 'bags'}`;
  return undefined;
}

/** Shared `Service` skeleton of bags and other services (`id` as the caller wants it published). */
function serviceBase(id, entry, ctx) {
  const price = isObject(entry.price) ? entry.price : {};
  const travelerIds = idList(entry.travelerIds);
  const location = locateSegments(entry.segmentIds, ctx);
  const money = priceOf(price.amount, price, location.currency ?? contextCurrency(ctx));
  if (!money) return undefined;
  const descriptions = Array.isArray(entry.descriptions)
    ? entry.descriptions.map((d) => str(d)).filter((d) => d !== undefined)
    : [];
  const { additionalCollection, ...amount } = money;
  /** @type {Record<string, unknown>} */
  const meta = { segmentIds: location.segmentIds, travelerIds };
  put(meta, 'offerId', location.offerId);
  put(meta, 'sdkOfferId', location.sdkOfferId);
  if (typeof entry.bookableByItinerary === 'boolean')
    meta.bookableByItinerary = entry.bookableByItinerary;
  if (typeof entry.bookableByTraveler === 'boolean')
    meta.bookableByTraveler = entry.bookableByTraveler;
  if (additionalCollection) meta.additionalCollection = true;
  if (descriptions.length) meta.descriptions = descriptions;
  return {
    id,
    price: amount,
    descriptions,
    location,
    eligible: eligibleTypes(travelerIds, ctx),
    meta,
  };
}

/** Assemble the `Service` out of a `serviceBase` and the type‑specific fields. */
function finishService(base, fields, raw) {
  /** @type {Service & { raw: Record<string, unknown> }} */
  const service = {
    id: base.id,
    type: fields.type,
    label: fields.label,
    price: base.price,
    scope: fields.scope,
    raw,
  };
  put(service, 'code', fields.code);
  if (base.descriptions.length > 1) service.description = base.descriptions.slice(1).join('. ');
  if (base.eligible.length) service.eligiblePassengerTypes = base.eligible;
  put(service, 'segmentId', base.location.segmentId);
  put(service, 'sliceId', base.location.sliceId);
  service.meta = { ...base.meta, ...fields.meta };
  return service;
}

/**
 * `included.bags` (map `id → Bags`) → `Service[]` (§2.3 `offers.baggageOptions`, §3.7): `id` = map key,
 * `type` `'baggage'` (`'cabin_baggage'` when the name says CABIN), `code` = `name` (`CHECKED_BAG`),
 * `label` = `descriptions[0]` else quantity × weight + unit, `price` = `{ amount, currencyCode }` with
 * a trailing `'A'` stripped (additional collection, flagged in `meta`) — a price that names no currency
 * takes the one of the offer it belongs to — `scope` = `bookableByItinerary` ? `'per_passenger_slice'` :
 * `'per_passenger'`, `eligiblePassengerTypes` ← `travelerIds` resolved through `ctx.travelerPricings`,
 * `segmentId` / `sliceId` ← `segmentIds` located in `ctx.rawOffers` (SDK‑scoped under `ctx.sessionId`; a
 * single wire id passes through unscoped when no offer is known), `meta` = `{ quantity, weight,
 * weightUnit, weightKg, segmentIds, travelerIds, offerId, sdkOfferId, bookableByItinerary }` — `offerId`
 * / `sdkOfferId` are the wire and SDK ids of the offer that owns every listed segment (absent for a
 * service spanning several offers), and with `ctx.map` all of these ids are the ones the offers had
 * before the request renumbered them — the wire entry on `raw`. `toAdditionalServices` reads `meta`
 * back when it is handed the catalogue. Entries without a price are skipped; a non‑map input gives `[]`.
 * @param {Record<string, Record<string, unknown>>|null|undefined} includedBags
 * @param {ConversionContext} [ctx]
 * @returns {(Service & { raw: Record<string, unknown> })[]}
 */
export function fromBags(includedBags, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  /** @type {(Service & { raw: Record<string, unknown> })[]} */
  const out = [];
  for (const [key, bag] of mapEntries(includedBags)) {
    const base = serviceBase(String(key), bag, c);
    if (!base) continue;
    const name = str(bag.name);
    const cabin = /CABIN/i.test(name ?? '');
    /** @type {Record<string, unknown>} */
    const meta = {};
    const quantity = num(bag.quantity);
    const weight = num(bag.weight);
    const unit = str(bag.weightUnit)?.toUpperCase();
    if (quantity !== undefined) meta.quantity = quantity;
    if (weight !== undefined) {
      meta.weight = weight;
      meta.weightUnit = unit ?? 'KG';
      meta.weightKg = unit === 'LB' ? Math.round(weight * 0.4536 * 10) / 10 : weight;
    }
    out.push(
      finishService(
        base,
        {
          type: cabin ? 'cabin_baggage' : 'baggage',
          code: name,
          label: base.descriptions[0] ?? allowanceLabel(bag) ?? titleize(name ?? 'CHECKED_BAG'),
          scope: bag.bookableByItinerary === true ? 'per_passenger_slice' : 'per_passenger',
          meta,
        },
        bag
      )
    );
  }
  return out;
}

/** Namespace of the ids `fromOtherServices` publishes. */
const OTHER_SERVICE_PREFIX = 'other-services';

/**
 * `included['other-services']` (map `id → OtherServices`) → `Service[]` (§3.7): `id` =
 * `"other-services:<map key>"` — bags and other services are numbered independently on the wire
 * (`'1'`, `'2'`, … in both maps), so the bare key would collide with a bag in the same catalogue —
 * `type` ← `SERVICE_NAME` (`PRIORITY_BOARDING` → `priority_boarding`, `AIRPORT_CHECKIN` →
 * `airport_checkin`, `FAST_TRACK` → `fast_track`, others lower‑cased), `code` = `name`, `label` =
 * `descriptions[0]` else the titleised name, `price` as for bags, `scope` from `bookableByTraveler` ×
 * `bookableByItinerary` (`per_passenger_slice` / `per_passenger` / `per_booking`),
 * `eligiblePassengerTypes`, `segmentId` / `sliceId` and `meta` as for bags, the wire entry on `raw`.
 * @param {Record<string, Record<string, unknown>>|null|undefined} map
 * @param {ConversionContext} [ctx]
 * @returns {(Service & { raw: Record<string, unknown> })[]}
 */
export function fromOtherServices(map, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  /** @type {(Service & { raw: Record<string, unknown> })[]} */
  const out = [];
  for (const [key, entry] of mapEntries(map)) {
    const base = serviceBase(`${OTHER_SERVICE_PREFIX}:${key}`, entry, c);
    if (!base) continue;
    const name = str(entry.name);
    const perTraveler = entry.bookableByTraveler === true;
    const perItinerary = entry.bookableByItinerary === true;
    out.push(
      finishService(
        base,
        {
          type: fromWire(SERVICE_NAME, name) ?? 'other',
          code: name,
          label: base.descriptions[0] ?? titleize(name ?? 'service'),
          scope: perTraveler
            ? perItinerary
              ? 'per_passenger_slice'
              : 'per_passenger'
            : 'per_booking',
          meta: {},
        },
        entry
      )
    );
  }
  return out;
}

/**
 * `included['credit-card-fees']` (map `id → CreditCardFee`) → `CardFee[]` (§2.4 `itinerary.reprice`,
 * §3.5 items): `{ id: key, brand (wire `PaymentBrand`), amount: { amount, currency }, offerId, raw }`.
 * `offerId` ← `flightOfferId`, SDK‑scoped under `ctx.sessionId` (the wire id without a context) and,
 * with `ctx.map`, the id the offer had before the request renumbered it. A fee that names no currency
 * takes the one of its offer (`ctx.rawOffers`). Entries without an amount are skipped; a non‑map input
 * gives `[]`.
 * @param {Record<string, Record<string, unknown>>|null|undefined} map
 * @param {ConversionContext} [ctx]
 * @returns {CardFee[]}
 */
export function fromCreditCardFees(map, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  const renumbering = mapOf(c.map);
  /** @type {CardFee[]} */
  const out = [];
  for (const [key, fee] of mapEntries(map)) {
    const flightOfferId = str(fee.flightOfferId);
    const at = objects(c.rawOffers).findIndex((raw) => str(raw.id) === flightOfferId);
    const offer = at < 0 ? undefined : objects(c.rawOffers)[at];
    const amount = priceOf(fee.amount, fee, offerCurrency(offer) ?? contextCurrency(c));
    if (!amount) continue;
    const { additionalCollection: _ignored, ...money } = amount;
    /** @type {CardFee} */
    const entry = { id: String(key), brand: str(fee.brand) ?? 'UNKNOWN', amount: money, raw: fee };
    if (flightOfferId !== undefined) {
      entry.offerId = scopeId(sessionOf(c, at), originalOfferId(flightOfferId, renumbering));
    }
    out.push(entry);
  }
  return out;
}

/**
 * `included['detailed-fare-rules']` → `FareRules.raw[]` texts (§2.3 `offers.fareRules`, §3.8). The spec
 * declares one `DetailedFareRules` object but describes a map keyed by fare basis: both are parsed (an
 * array too). Every `fareNotes.descriptions[]` entry becomes `{ title: "<name ?? fareBasis> — <Type>",
 * text, fareBasis, segmentId, offerId, category: descriptionType }`; exact duplicates across segments
 * are dropped. `segmentId` is the wire segment id (with `ctx.map`, the id it had before the request
 * renumbered it) and `offerId` the SDK id of the offer that segment belongs to when `ctx.rawOffers`
 * tells. Non‑object input gives `[]`.
 * @param {Record<string, unknown>|Record<string, unknown>[]|null|undefined} included
 * @param {ConversionContext} [ctx]
 * @returns {FareRuleText[]}
 */
export function fromDetailedFareRules(included, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  /** @type {FareRuleText[]} */
  const out = [];
  const seen = new Set();
  const entries =
    isObject(included) && (included.fareNotes || included.fareBasis)
      ? [['1', included]]
      : mapEntries(included);
  for (const [, rule] of entries) {
    const fareBasis = str(rule.fareBasis);
    const name = str(rule.name) ?? fareBasis ?? 'Fare rules';
    const location = locateSegments(rule.segmentId, c);
    const notes = isObject(rule.fareNotes) ? rule.fareNotes : {};
    const descriptions = objects(notes.descriptions);
    for (const description of descriptions) {
      const text = str(description.text);
      if (!text) continue;
      const category = str(description.descriptionType);
      const key = `${fareBasis ?? ''}|${category ?? ''}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      /** @type {FareRuleText} */
      const entry = { title: category ? `${name} — ${titleize(category)}` : name, text };
      put(entry, 'fareBasis', fareBasis);
      put(entry, 'segmentId', location.segmentIds[0]);
      put(entry, 'offerId', location.sdkOfferId);
      put(entry, 'category', category);
      out.push(entry);
    }
  }
  return out;
}

// ── response: fromPricingResponse (§2.3 `offers.reprice`, C‑21) ──────────────────────────────────

/** The pricing envelope out of a plain envelope, an unwrapped `HttpResponse` or a bare `data`. */
function unwrapEnvelope(envelope) {
  if (!isObject(envelope)) return {};
  const raw = envelope.raw;
  if (isObject(raw) && isObject(raw.data) && Array.isArray(raw.data.flightOffers)) return raw;
  if (isObject(envelope.data) && Array.isArray(envelope.data.flightOffers)) return envelope;
  if (Array.isArray(envelope.flightOffers)) return { data: envelope };
  return envelope;
}

/** Per‑traveler totals keyed by `travelerId` (position as fallback key). */
function travelerTotals(raw) {
  /** @type {Map<string, Money|undefined>} */
  const out = new Map();
  objects(raw.travelerPricings).forEach((tp, i) => {
    const price = isObject(tp.price) ? tp.price : {};
    out.set(str(tp.travelerId) ?? `#${i}`, toMoney(price.total, price));
  });
  return out;
}

/** `class` / `brandedFare` (and the segment they are for) per traveler and segment position. */
function fareSignature(raw) {
  /** @type {Map<string, { cls: string|undefined, brand: string|undefined, segmentId: string|undefined }[]>} */
  const out = new Map();
  objects(raw.travelerPricings).forEach((tp, i) => {
    out.set(
      str(tp.travelerId) ?? `#${i}`,
      fareDetails(tp).map((f) => ({
        cls: str(f.class),
        brand: str(f.brandedFare),
        segmentId: str(f.segmentId),
      }))
    );
  });
  return out;
}

/**
 * The C‑21 diff between previous and priced raw offers, offer by offer in request order: the reasons
 * (in order of first appearance), every single difference, and the summed grand totals (`undefined`
 * when a side is empty, mixes currencies or holds an unpriced offer). Travelers are matched by
 * `travelerId`, fares by position (segment ids differ once a request was renumbered); a traveler
 * present on one side only counts as a `travelerTotal` difference.
 */
function diffOffers(previous, current, warnings) {
  const reasons = new Set();
  /** @type {Record<string, unknown>[]} */
  const changes = [];
  const note = (reason, offerIndex, details) => {
    reasons.add(reason);
    const change = { reason, offerIndex };
    for (const [key, value] of Object.entries(details)) put(change, key, value);
    changes.push(change);
  };
  /** A positional key (`#0`) stands in for a traveler without an id: not something to report. */
  const travelerOf = (key) => (key.startsWith('#') ? undefined : key);
  const count = Math.min(previous.length, current.length);
  if (previous.length && previous.length !== current.length) reasons.add('grandTotal');
  for (let i = 0; i < count; i++) {
    const before = previous[i];
    const after = current[i];
    const totalBefore = grandTotalOf(before);
    const totalAfter = grandTotalOf(after);
    // An offer that came in without a price (an availability result) has nothing to move from.
    if (totalBefore) {
      if (totalBefore.currency !== totalAfter?.currency) {
        note('currency', i, { from: totalBefore.currency, to: totalAfter?.currency });
      }
      if (!sameMoney(totalBefore, totalAfter)) {
        note('grandTotal', i, { from: totalBefore, to: totalAfter });
      }
    }
    const travelersBefore = travelerTotals(before);
    const travelersAfter = travelerTotals(after);
    // Likewise per traveler: a side without any traveler pricing cannot be compared.
    const comparable = travelersBefore.size > 0 && travelersAfter.size > 0;
    for (const id of comparable
      ? uniq([...travelersBefore.keys(), ...travelersAfter.keys()])
      : []) {
      const from = travelersBefore.get(id);
      const to = travelersAfter.get(id);
      if (travelersBefore.has(id) !== travelersAfter.has(id) || !sameMoney(from, to)) {
        note('travelerTotal', i, { travelerId: travelerOf(id), from, to });
      }
    }
    const faresBefore = fareSignature(before);
    for (const [id, fares] of fareSignature(after)) {
      const other = faresBefore.get(id) ?? [];
      fares.forEach((fare, j) => {
        const prior = other[j];
        if (!prior) return;
        const where = { travelerId: travelerOf(id), segmentId: fare.segmentId };
        if (prior.cls !== fare.cls) note('class', i, { ...where, from: prior.cls, to: fare.cls });
        if (prior.brand !== fare.brand) {
          note('brandedFare', i, { ...where, from: prior.brand, to: fare.brand });
        }
      });
    }
  }
  if (warnings.some((w) => num(w.code) === 37200)) reasons.add('warning');
  // A sum over some of the offers only, or across currencies, would not be the price of anything.
  const sumOf = (list) => {
    const totals = list.map(grandTotalOf);
    if (totals.some((total) => !total)) return undefined;
    try {
      return sumMoney(totals);
    } catch {
      return undefined;
    }
  };
  return {
    changed: reasons.size > 0,
    from: previous.length ? sumOf(previous) : undefined,
    to: current.length ? sumOf(current) : undefined,
    reasons: [...reasons],
    changes,
  };
}

/** Index of the offer a warning points at (`/data/flightOffers/<i>/…`), else `undefined`. */
function warningOfferIndex(warning) {
  const pointer = str(warning.source?.pointer);
  const m = pointer ? /^\/data\/flightOffers\/(\d+)(?:\/|$)/.exec(pointer) : null;
  return m ? Number(m[1]) : undefined;
}

/**
 * SDK ids of the segments a seat was requested on (`additionalServices.chargeableSeat`, or the
 * deprecated `chargeableSeatNumber`) — the only seat signal a priced offer carries (§2.6
 * `seatMapsAvailable`, an indicator: no seat‑map API backs it).
 */
function seatSegments(rawOffers, ctx) {
  /** @type {string[]} */
  const out = [];
  for (let index = 0; index < rawOffers.length; index++) {
    const raw = rawOffers[index];
    const offerId = scopeId(sessionOf(ctx, index), str(raw.id) ?? '');
    for (const tp of objects(raw.travelerPricings)) {
      for (const detail of fareDetails(tp)) {
        const services = isObject(detail.additionalServices) ? detail.additionalServices : {};
        const segmentId = str(detail.segmentId);
        if (segmentId === undefined) continue;
        if (
          !isObject(services.chargeableSeat) &&
          str(services.chargeableSeatNumber) === undefined
        ) {
          continue;
        }
        const id = scopeId(offerId, segmentId);
        if (!out.includes(id)) out.push(id);
      }
    }
  }
  return out;
}

/**
 * Price the chargeable `BagRule`s of a priced offer from the catalogue (§3.7 `checked[] { included:
 * false, price }` ← `included.bags[id].price`): the bag a traveler pricing carries on a segment
 * (`additionalServices.chargeableCheckedBags` / `chargeableCabinBags`) names its bag option by id, and
 * that option's unit price is what the rule costs — more telling than the offer‑level aggregate
 * `price.additionalServices[]`, the only figure `fromFlightOffer` has. `offer` is the freshly converted
 * `Offer` (its `baggage` is completed in place), `raw` the `FlightOffer` it was built from.
 */
function priceChargeableBags(offer, raw, services) {
  const bags = services.filter((s) => s.type === 'baggage' || s.type === 'cabin_baggage');
  if (bags.length === 0 || !isObject(offer.baggage)) return;
  // `fromBaggage` describes each passenger type by its first traveler pricing.
  /** @type {Map<string, Record<string, unknown>>} */
  const firstOfType = new Map();
  for (const tp of objects(raw.travelerPricings)) {
    const type = paxTypeOf(tp) ?? 'ADT';
    if (!firstOfType.has(type)) firstOfType.set(type, tp);
  }
  for (const item of objects(offer.baggage.items)) {
    const tp = firstOfType.get(item.paxType);
    const segmentId = tail(item.segmentId);
    const detail = tp ? fareDetails(tp).find((f) => str(f.segmentId) === segmentId) : undefined;
    const carried = isObject(detail?.additionalServices) ? detail.additionalServices : {};
    for (const [rules, key, type] of [
      [item.checked, 'chargeableCheckedBags', 'baggage'],
      [item.cabin, 'chargeableCabinBags', 'cabin_baggage'],
    ]) {
      const id = str(isObject(carried[key]) ? carried[key].id : undefined);
      const option =
        id === undefined ? undefined : bags.find((s) => s.id === id && s.type === type);
      const rule = objects(rules).find((r) => r.included === false);
      if (option && rule) rule.price = { ...option.price };
    }
  }
}

/**
 * `Success_Pricing` envelope (`{ warnings, data: { flightOffers, bookingRequirements }, included,
 * dictionaries }` — also accepted: the unwrapped `HttpResponse` whose `raw` is the envelope, or a bare
 * `FlightOfferPricingOut`) → `PricingResult` (§2.3 `offers.reprice` / `offers.combine`, §2.4
 * `itinerary.create` / `reprice`, C‑21). `offers` come from `fromFlightOffer(fo, { ...ctx, dictionaries })`,
 * so the priced `FlightOffer` replaces `raw` (Create Orders needs it); warnings pointing at
 * `/data/flightOffers/<i>` are attached to that offer's `warnings`, and a chargeable bag an offer already
 * carries is priced from `included.bags` (`baggage.items[].checked[] { included: false, price }`, §3.7).
 *
 * `options.map` is the renumbering map `toPricingRequest` returned (C‑3): a multi‑offer request
 * renumbers offers `'1'..'n'` and their segments, and the response echoes those ids — which belong to
 * other offers of the search session. With the map every priced offer gets the ids it had before (offer
 * id, segment ids and the references to them, on a copy of the wire object — the same object when the
 * map changes nothing), so `offers[i].id` is the SDK id of the offer that was sent, and the catalogue,
 * card fees and fare rule locators follow. Without it the ids are taken as the response carries them.
 *
 * `changed` / `from` / `to` are the SDK's own diff against `previous` (the raw offers that were sent,
 * or `Offer`s — a combined `Offer` counts for the offers it was made of), offer by offer in request
 * order: `grandTotal` (value or currency), every per‑traveler `price.total` (matched by `travelerId`; a
 * traveler on one side only counts), every `fareDetailsBySegment[].class` and `brandedFare` by position;
 * a 37200 warning also counts. A previous offer without a price (an availability result) or without
 * traveler pricings has nothing to be compared with and is no change. `changeReasons` names what moved,
 * `changes` lists each difference with its offer, traveler, segment and both values. `from` / `to` sum
 * the grand totals (left out when a side mixes currencies or holds an offer without a price).
 * `requirements` ← `fromBookingRequirements`, `catalog` ← `fromBags` +
 * `fromOtherServices` (+ `seatMapsAvailable` ← segments carrying a `chargeableSeat`), `cardFees`,
 * `detailedFareRules`, `threeDsRequired`, the verbatim `warnings`, and `combined` (`combineOffers`, named
 * after the offers that were sent) when several offers were priced. The envelope stays on `raw`.
 * @param {Record<string, unknown>|null|undefined} envelope
 * @param {{ ctx?: ConversionContext, previous?: (Record<string, unknown>|Offer)[]|Record<string, unknown>|Offer, map?: RenumberResult['map']|PricingRequest, requirements?: { ageRules?: Partial<AgeRules>, nameRules?: Partial<TravelerRequirements['nameRules']>, gstAvailable?: boolean } }} [options]
 * @returns {PricingResult}
 * @throws {ValidationError} when several offers come back priced in different currencies (`combineOffers`)
 */
export function fromPricingResponse(envelope, options = {}) {
  const o = isObject(options) ? options : {};
  const ctx = isObject(o.ctx) ? o.ctx : {};
  const env = unwrapEnvelope(envelope);
  const data = isObject(env.data) ? env.data : {};
  const meta = isObject(env.meta) ? env.meta : {};
  const map = mapOf(o.map) ?? mapOf(ctx.map);
  /** The offers as the response carries them, and with the ids of the request input restored. */
  const pricedOffers = objects(data.flightOffers);
  const rawOffers = pricedOffers.map((fo) => restoreOffer(fo, map));
  const dictionaries = isObject(env.dictionaries)
    ? env.dictionaries
    : isObject(meta.dictionaries)
      ? meta.dictionaries
      : ctx.dictionaries;
  const offerCtx = { ...ctx, dictionaries };
  const warnings = /** @type {Issue[]} */ (
    objects(Array.isArray(env.warnings) ? env.warnings : meta.warnings)
  );

  const offers = rawOffers.map((fo, index) => {
    const offer = /** @type {Offer} */ (
      fromFlightOffer(fo, { ...offerCtx, sessionId: sessionOf(ctx, index) })
    );
    const mine = warnings.filter((w) => warningOfferIndex(w) === index);
    if (mine.length)
      offer.warnings = [...(Array.isArray(offer.warnings) ? offer.warnings : []), ...mine];
    return offer;
  });

  const previous = rawOffersOf(o.previous);
  const diff = diffOffers(previous, rawOffers, warnings);
  const changes = /** @type {PricingChange[]} */ (
    diff.changes.map((change) => {
      const offerId = str(offers[/** @type {number} */ (change.offerIndex)]?.id);
      const located = { ...change };
      put(located, 'offerId', offerId);
      if (change.segmentId !== undefined) located.segmentId = scopeId(offerId, change.segmentId);
      return located;
    })
  );
  const travelerPricings = rawOffers.flatMap((fo) => objects(fo.travelerPricings));
  const requirements = fromBookingRequirements(
    data.bookingRequirements,
    travelerPricings,
    o.requirements
  );
  const included = isObject(env.included) ? env.included : {};
  // The `included` maps speak the ids of the response: they are located in the offers as returned and
  // reported through the map.
  const serviceCtx = { ...offerCtx, rawOffers: pricedOffers, travelerPricings, map };
  const services = [
    ...fromBags(included.bags, serviceCtx),
    ...fromOtherServices(included['other-services'], serviceCtx),
  ];
  offers.forEach((offer, index) => priceChargeableBags(offer, rawOffers[index], services));

  /** @type {PricingResult} */
  const result = {
    offers,
    changed: diff.changed,
    changeReasons: diff.reasons,
    changes,
    requirements,
    catalog: {
      services,
      seatMapsAvailable: seatSegments(rawOffers, ctx),
      protections: [],
    },
    cardFees: fromCreditCardFees(included['credit-card-fees'], serviceCtx),
    detailedFareRules: fromDetailedFareRules(included['detailed-fare-rules'], serviceCtx),
    threeDsRequired: requirements.threeDsRequired === true,
    warnings,
    raw: env,
  };
  put(result, 'from', diff.from);
  put(result, 'to', diff.to);
  if (offers.length > 1) {
    // With the map the offers carry the ids that were sent; without it the previous offers name them.
    const ids =
      !map && previous.length === offers.length ? previous.map((p) => str(p.id) ?? '') : undefined;
    result.combined = combineOffers(offers, ids ? { ...offerCtx, ids } : offerCtx);
  }
  return result;
}

// ── request: toAdditionalServices (§2.4 `itinerary.reprice`) ─────────────────────────────────────

/** `ChargeableSeat.number` as the schema spells it. */
const SEAT_NUMBER_RE = /^[1-9][0-9]{0,2}[A-Z]?$/;

/**
 * Seat number in wire spelling (`[1-9][0-9]{0,2}[A-Z]?`) out of a selection detail: `'12a'` → `'12A'`,
 * `'012A'` → `'12A'`, `'Seat 12 A'` / `'Seat 12A (window)'` → `'12A'`; `undefined` when there is none.
 */
function seatNumber(v) {
  const text = str(v)?.toUpperCase();
  if (!text) return undefined;
  const compact = text.replace(/\s+/g, '').replace(/^0+(?=[1-9])/, '');
  if (SEAT_NUMBER_RE.test(compact)) return compact;
  const m = /(?:^|[^0-9A-Z])0*([1-9][0-9]{0,2})\s?([A-Z])(?![0-9A-Z])/.exec(text);
  return m ? `${m[1]}${m[2]}` : undefined;
}

/**
 * Catalogue entry a selection refers to: the service with its id and kind, else — for ids that only
 * differ by a namespace — the one of that kind whose id ends alike.
 */
function catalogueService(selection, services) {
  const id = str(selection.serviceId);
  if (id === undefined) return undefined;
  const type = str(selection.type);
  const sameKind = (s) => type === undefined || str(s.type) === undefined || s.type === type;
  return (
    services.find((s) => str(s.id) === id && sameKind(s)) ??
    services.find((s) => str(s.id) !== undefined && tail(s.id) === tail(id) && s.type === type)
  );
}

/**
 * Fold the selected ancillaries into a copy of `rawOffer` (§2.4 `itinerary.reprice`, §3.7): every
 * `travelerPricings[].fareDetailsBySegment[].additionalServices` is rebuilt from scratch so the next
 * pricing / order carries exactly the selection — `baggage` → `chargeableCheckedBags { id, quantity }`,
 * `cabin_baggage` → `chargeableCabinBags { id, quantity }`, `seat` → `chargeableSeat { id, number }`
 * (`number` read from `detail` in the schema's spelling; a detail that holds no seat number is not
 * sent, and neither is an empty `serviceId` or one that is no string or finite number: a seat
 * selection with neither emits nothing at all),
 * `priority_boarding` / `airport_checkin` / `fast_track` (or any `SERVICE_NAME`) →
 * `otherServices[]`; kinds without an Amadeus field (meals, insurance, protections) are ignored. A
 * selection applies to the traveler named by `passengerId` (slot / traveler id, SDK‑scoped or not) or
 * to all, and to the segment of `segmentId`, the segments of the slice `sliceId` (`…:<itinerary index>`)
 * or all segments. The wire has one bag entry per traveler and segment: selections of the same bag add
 * up, a different bag replaces the earlier one. A seat is never given to a lap infant, and one that
 * names no passenger is only folded in when a single seated traveler can take it.
 *
 * `options.services` (or `options.catalog`) is the catalogue the selections were made from
 * (`fromBags` / `fromOtherServices`). With it a selection is confined to what its service allows — the
 * offer (`meta.offerId`; for an `Offer` also `meta.sdkOfferId`, which tells apart offers of different
 * searches that share a wire id), the segments (`meta.segmentIds`) and the travelers
 * (`meta.travelerIds`) it is sold for — and a bag is sent as Amadeus prices it: `quantity` = selected
 * units × the pieces of the bag option, plus its `weight` / `weightUnit`.
 *
 * `rawOffer` may be an `Offer` (its `raw` is used) — one flight offer: a combined `Offer` is folded
 * offer by offer (`combined.raw`). Fold before `toPricingRequest` renumbers the ids. Returns the new
 * wire object; the input is never mutated.
 * @param {SelectedAncillary[]|null|undefined} selectedAncillaries
 * @param {Record<string, unknown>|Offer} rawOffer
 * @param {{ services?: Service[], catalog?: AncillaryCatalog }} [options]
 * @returns {Record<string, unknown>}
 * @throws {ValidationError} when `rawOffer` is a combined `Offer` (several flight offers)
 */
export function toAdditionalServices(selectedAncillaries, rawOffer, options = {}) {
  const o = isObject(options) ? options : {};
  const catalogue = objects(
    Array.isArray(o.services) ? o.services : isObject(o.catalog) ? o.catalog.services : undefined
  );
  if (isObject(rawOffer) && Array.isArray(rawOffer.raw)) {
    throw new ValidationError('Ancillaries are folded into one flight offer at a time', {
      issues: [
        {
          path: 'offer.raw',
          code: 'combined_offer',
          message: 'a combined offer holds several flight offers: fold each of them separately',
          params: { offers: rawOffer.raw.length },
        },
      ],
    });
  }
  const source = rawOf(rawOffer);
  const offer = /** @type {Record<string, any>} */ (isObject(source) ? clone(source) : {});
  const offerId = str(offer.id);
  // Only an `Offer` knows its SDK id (the wire object is what it wraps).
  const sdkOfferId = isObject(rawOffer) && source !== rawOffer ? str(rawOffer.id) : undefined;
  const segments = rawSegments(offer);
  const allSegmentIds = segments.map(({ segment }) => String(segment.id));
  const pricings = objects(offer.travelerPricings);
  for (const tp of pricings) {
    for (const detail of fareDetails(tp)) delete detail.additionalServices;
  }
  for (const selection of objects(selectedAncillaries)) {
    const type = str(selection.type);
    if (!type) continue;
    const service = catalogueService(selection, catalogue);
    const meta = isObject(service?.meta) ? service.meta : {};
    const owner = str(meta.offerId);
    if (owner !== undefined && offerId !== undefined && owner !== offerId) continue;
    const sdkOwner = str(meta.sdkOfferId);
    if (sdkOwner !== undefined && sdkOfferId !== undefined && sdkOwner !== sdkOfferId) continue;

    const travelerId = tail(selection.passengerId);
    let targets = travelerId
      ? pricings.filter((tp) => String(tp.travelerId) === travelerId)
      : pricings;
    const soldTo = idList(meta.travelerIds);
    if (soldTo.length) targets = targets.filter((tp) => soldTo.includes(String(tp.travelerId)));
    if (type === 'seat') {
      targets = targets.filter((tp) => str(tp.travelerType)?.toUpperCase() !== 'HELD_INFANT');
      if (travelerId === undefined && targets.length > 1) continue;
    }

    let segmentIds = allSegmentIds;
    const segmentId = tail(selection.segmentId);
    const sliceIndex = num(tail(selection.sliceId));
    if (segmentId !== undefined) segmentIds = [segmentId];
    else if (sliceIndex !== undefined) {
      segmentIds = segments
        .filter((s) => s.itinerary === sliceIndex)
        .map((s) => String(s.segment.id));
    }
    const soldOn = idList(meta.segmentIds);
    if (soldOn.length) segmentIds = segmentIds.filter((id) => soldOn.includes(id));

    const units = Math.max(1, Math.trunc(num(selection.quantity) ?? 1));
    // An empty id is no id, and neither is a value that is not an id at all (an object, a boolean,
    // `NaN`): it is never sent as `id: ''` or `id: '[object Object]'`.
    const serviceId = str(tail(str(selection.serviceId)));
    for (const tp of targets) {
      for (const detail of fareDetails(tp)) {
        if (!segmentIds.includes(String(detail.segmentId))) continue;
        const services = isObject(detail.additionalServices) ? detail.additionalServices : {};
        detail.additionalServices = services;
        if (type === 'baggage' || type === 'cabin_baggage') {
          const key = type === 'baggage' ? 'chargeableCheckedBags' : 'chargeableCabinBags';
          const pieces = num(meta.quantity);
          const quantity = units * (pieces !== undefined && pieces >= 1 ? Math.trunc(pieces) : 1);
          const existing = isObject(services[key]) ? services[key] : undefined;
          if (existing && str(existing.id) === serviceId) {
            existing.quantity = (num(existing.quantity) ?? 0) + quantity;
          } else {
            /** @type {Record<string, unknown>} */
            const bag = {};
            put(bag, 'id', serviceId);
            bag.quantity = quantity;
            const weight = num(meta.weight);
            if (weight !== undefined) {
              bag.weight = weight;
              bag.weightUnit = str(meta.weightUnit)?.toUpperCase() ?? 'KG';
            }
            services[key] = bag;
          }
        } else if (type === 'seat') {
          const seat = {};
          put(seat, 'id', serviceId);
          put(seat, 'number', seatNumber(selection.detail));
          if (Object.keys(seat).length) services.chargeableSeat = seat;
        } else {
          const wire = toWire(SERVICE_NAME, type);
          if (wire && own(SERVICE_NAME.fromWire, wire) !== undefined) {
            const list = Array.isArray(services.otherServices) ? services.otherServices : [];
            if (!list.includes(wire)) list.push(wire);
            services.otherServices = list;
          }
        }
        if (Object.keys(services).length === 0) delete detail.additionalServices;
      }
    }
  }
  return offer;
}

// ── combineOffers (§2.3 `offers.combine`, C‑8) ──────────────────────────────────────────────────

/** Sum of a `PriceBreakdown` member across offers (`undefined` when no offer has it). */
function sumPart(offers, pick) {
  return sumMoney(offers.map((offer) => pick(offer)).filter((m) => isObject(m)));
}

/** Combined `PriceBreakdown` (one currency, checked by the caller). */
function combinePrice(offers) {
  const prices = offers.map((o) => (isObject(o.price) ? o.price : {}));
  const zero = (currency) => ({ amount: '0', currency });
  const currency = prices.find((p) => p.total)?.total.currency ?? '';
  /** @type {PriceBreakdown} */
  const out = {
    total: sumPart(prices, (p) => p.total) ?? zero(currency),
    base: sumPart(prices, (p) => p.base) ?? zero(currency),
    taxes: sumPart(prices, (p) => p.taxes) ?? zero(currency),
    fees: sumPart(prices, (p) => p.fees) ?? zero(currency),
    perPax: sumPart(prices, (p) => p.perPax) ?? zero(currency),
  };
  put(
    out,
    'discounts',
    sumPart(prices, (p) => p.discounts)
  );
  put(
    out,
    'ancillaries',
    sumPart(prices, (p) => p.ancillaries)
  );
  put(
    out,
    'refundableTaxes',
    sumPart(prices, (p) => p.refundableTaxes)
  );
  const items = prices.flatMap((p) => (Array.isArray(p.items) ? p.items : []));
  if (items.length) out.items = items;
  const margins = prices.flatMap((p) => (Array.isArray(p.margins) ? p.margins : []));
  if (margins.length) out.margins = margins;
  const billing = prices.map((p) => p.billing).filter(isObject);
  if (billing.length === prices.length) {
    try {
      put(out, 'billing', sumMoney(billing));
    } catch {
      /* mixed billing currencies: no combined billing figure */
    }
  }
  return out;
}

/** Passenger groups merged by type: counts kept, unit prices summed, traveler ids united. */
function combinePassengers(offers) {
  /** @type {Map<PaxType, PaxPrice>} */
  const groups = new Map();
  for (const offer of offers) {
    for (const pax of objects(offer.passengers)) {
      const type = /** @type {PaxType} */ (pax.type);
      const existing = groups.get(type);
      if (!existing) {
        groups.set(type, {
          ...pax,
          unit: combinePrice([{ price: pax.unit }]),
          travelerIds: Array.isArray(pax.travelerIds) ? [...pax.travelerIds] : undefined,
        });
        continue;
      }
      existing.count = Math.max(num(existing.count) ?? 0, num(pax.count) ?? 0);
      existing.unit = combinePrice([{ price: existing.unit }, { price: pax.unit }]);
      if (Array.isArray(pax.travelerIds)) {
        existing.travelerIds = uniq([...(existing.travelerIds ?? []), ...pax.travelerIds]);
      }
    }
  }
  return [...groups.values()].map((pax) => {
    if (pax.travelerIds === undefined) delete pax.travelerIds;
    return pax;
  });
}

/** The larger of two penalties in one currency (first one otherwise). */
function maxPenalty(a, b) {
  if (!a) return b;
  if (!b) return a;
  try {
    return compareMoney(a, b) >= 0 ? a : b;
  } catch {
    return a;
  }
}

/**
 * Most restrictive `Conditions` across offers: an offer whose conditions are unknown counts as neither
 * refundable nor changeable, so it can only tighten the result.
 */
function combineConditions(offers) {
  /** @type {Conditions[]} */
  const all = offers.map((o) =>
    isObject(o.conditions) ? o.conditions : { refundable: false, changeable: false }
  );
  /** @type {Conditions} */
  const out = {
    refundable: all.some((c) => c.refundable === false)
      ? false
      : all.some((c) => c.refundable === 'partial')
        ? 'partial'
        : all.every((c) => c.refundable === true),
    changeable: all.every((c) => c.changeable === true),
  };
  let change;
  let cancel;
  for (const c of all) {
    change = maxPenalty(change, c.changePenalty);
    cancel = maxPenalty(cancel, c.cancelPenalty);
  }
  put(out, 'changePenalty', change);
  put(out, 'cancelPenalty', cancel);
  const holds = all.map((c) => c.holdAllowed).filter((h) => typeof h === 'boolean');
  if (holds.length) out.holdAllowed = holds.every(Boolean);
  put(out, 'voidUntil', earliest(all.map((c) => c.voidUntil)));
  const notes = uniq(all.flatMap((c) => (Array.isArray(c.notes) ? c.notes : [])));
  if (notes.length) out.notes = notes;
  return out;
}

/** Segment ids of an `Offer` in slice order. */
function offerSegmentIds(offer) {
  return objects(offer.slices).flatMap((slice) =>
    objects(slice.segments)
      .map((seg) => str(seg.id))
      .filter((id) => id !== undefined)
  );
}

/**
 * Instant (epoch ms) of a date‑time that states its UTC offset, else `NaN`: local wall‑clock strings
 * and bare dates are never read as instants (C‑1).
 */
function instantOf(text) {
  return /T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) ? Date.parse(text) : NaN;
}

/**
 * Earliest of the given date / date‑time strings: by instant when every one of them states its offset
 * (so `…T23:00:00-05:00` is later than `…T23:30:00+05:30`), by text otherwise (bare dates, or local
 * times that share a notation).
 */
function earliest(values) {
  const list = values.map((v) => str(v)).filter((v) => v !== undefined);
  if (list.length === 0) return undefined;
  const instants = list.map(instantOf);
  if (instants.every((ms) => Number.isFinite(ms))) {
    return list[instants.indexOf(Math.min(...instants))];
  }
  return [...list].sort()[0];
}

/**
 * Wire id an `Offer` stands for when naming a combined offer: the id of its raw `FlightOffer` (the ids
 * of all of them, joined, for an offer that is itself combined), else its SDK id without the session.
 */
function wireIdOf(offer, unscoped) {
  if (Array.isArray(offer.raw)) {
    const parts = offer.raw.map((raw) => str(isObject(raw) ? raw.id : undefined));
    if (parts.length && parts.every((part) => part !== undefined)) return parts.join('+');
  }
  return str(isObject(offer.raw) ? offer.raw.id : undefined) ?? unscoped(offer.id ?? '');
}

/** Smallest defined number. */
function smallest(values) {
  const list = values.map((v) => num(v)).filter((v) => v !== undefined);
  return list.length ? Math.min(...list) : undefined;
}

/**
 * Synthesise the combined `Offer` of split mode out of the per‑slice offers Amadeus priced side by side
 * (§2.3 `offers.combine`, §3.2 tickets, C‑8): `id` = `scopeId(ctx.sessionId, ids.join('+'))` with `ids`
 * = `ctx.ids` (wire ids, or SDK ids of `ctx.sessionId` — the session prefix is not repeated) or each
 * offer's wire id; `slices` concatenated in order; `price` = the sums of every `PriceBreakdown` member
 * (one currency); `passengers` merged by type (unit prices summed, traveler ids united); `conditions`
 * the most restrictive (refundable false < partial < true, changeable only when every offer is, the
 * larger penalty of each kind — each offer is its own ticket, so cancelling or changing all of them
 * costs up to the sum — `holdAllowed` only when all allow it, `voidUntil` the earliest, notes united; an
 * offer without conditions counts as not refundable and not changeable); `tickets` one `TicketGroup`
 * per offer (`{ id: offer id, segmentIds, carrier: owner }`, an offer's own groups kept when it has
 * them); `lastTicketingDate` / `ticketingDeadline` / `expiresAt` the earliest; `seatsLeft` /
 * `bookableSeats` the smallest; `emissionsKg` summed when every offer states it; `validatingAirlines`
 * united; `owner` / `source` from the first offer; `oneWayCombinable: false`; `baggage.items`
 * concatenated with `bySegment: true`; `warnings` concatenated; `raw` = the array of raw `FlightOffer`s
 * (`toPricingRequest` and `fromPricingResponse` take such an offer for the offers it was made of). A
 * single offer is returned as it is; an empty list gives `undefined`.
 * @param {Offer[]} pricedOffers
 * @param {ConversionContext} [ctx]
 * @returns {Offer|undefined}
 * @throws {ValidationError} when the offers are priced in different currencies (not combinable)
 */
export function combineOffers(pricedOffers, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  const offers = objects(pricedOffers);
  if (offers.length === 0) return undefined;
  if (offers.length === 1) return /** @type {Offer} */ (offers[0]);

  const currencies = offers.map((o) => str(o.price?.total?.currency)?.toUpperCase() ?? '');
  const expected = currencies[0];
  const mismatch = currencies.findIndex((cur) => cur !== expected);
  if (mismatch >= 0) {
    throw new ValidationError(
      'Offers cannot be combined: they are priced in different currencies',
      {
        issues: [
          {
            path: `offers[${mismatch}].price.total.currency`,
            code: 'currency_mismatch',
            message: `expected ${expected || 'one currency'}, got ${currencies[mismatch] || 'none'}`,
            params: { expected, actual: currencies[mismatch] },
          },
        ],
      }
    );
  }

  const session = str(c.sessionId);
  /** An SDK id of this session without its prefix; any other id as it is. */
  const unscoped = (id) => {
    const text = String(id);
    if (session !== undefined) {
      return text.startsWith(`${session}:`) ? text.slice(session.length + 1) : text;
    }
    return text;
  };
  const ids =
    Array.isArray(c.ids) && c.ids.length === offers.length ? c.ids.map(unscoped) : undefined;
  const wireIds =
    ids ??
    offers.map((o) => wireIdOf(o, session !== undefined ? unscoped : (id) => unscopeId(id).id));
  const first = offers[0];

  /** @type {TicketGroup[]} */
  const tickets = offers.flatMap((offer) =>
    Array.isArray(offer.tickets) && offer.tickets.length
      ? offer.tickets
      : [{ id: String(offer.id), segmentIds: offerSegmentIds(offer), carrier: offer.owner }]
  );

  /** @type {Offer} */
  const combined = {
    id: scopeId(c.sessionId, wireIds.join('+')),
    owner: first.owner,
    slices: offers.flatMap((o) => objects(o.slices)),
    price: combinePrice(offers),
    passengers: combinePassengers(offers),
    baggage: {
      bySegment: true,
      items: offers.flatMap((o) => (isObject(o.baggage) ? objects(o.baggage.items) : [])),
    },
    conditions: combineConditions(offers),
    tags: [],
    expiresAt: earliest(offers.map((o) => o.expiresAt)) ?? first.expiresAt,
    tickets,
    selfTransfer: false,
    oneWayCombinable: false,
    raw: offers.flatMap((o) => (Array.isArray(o.raw) ? o.raw : [rawOf(o)])),
  };
  const validating = uniq(
    offers.flatMap((o) => (Array.isArray(o.validatingAirlines) ? o.validatingAirlines : []))
  );
  if (validating.length) combined.validatingAirlines = validating;
  const fareFamilies = offers.map((o) => o.fareFamily).filter(isObject);
  if (
    fareFamilies.length === offers.length &&
    fareFamilies.every((f) => f.code === fareFamilies[0].code)
  ) {
    combined.fareFamily = fareFamilies[0];
  }
  put(combined, 'seatsLeft', smallest(offers.map((o) => o.seatsLeft)));
  put(combined, 'bookableSeats', smallest(offers.map((o) => o.bookableSeats)));
  // A partial sum would understate the trip: only a total every offer contributes to is reported.
  const emissions = offers.map((o) => num(o.emissionsKg));
  if (emissions.every((v) => v !== undefined)) {
    combined.emissionsKg = Math.round(emissions.reduce((a, b) => a + b, 0) * 10) / 10;
  }
  put(combined, 'source', str(first.source));
  put(combined, 'lastTicketingDate', earliest(offers.map((o) => o.lastTicketingDate)));
  const deadlines = offers.map((o) => o.ticketingDeadline).filter(isObject);
  if (deadlines.length) {
    const date = earliest(deadlines.map((d) => d.date));
    const deadline = deadlines.find((d) => d.date === date) ?? deadlines[0];
    combined.ticketingDeadline = { ...deadline };
  }
  const anyTrue = (key) => (offers.some((o) => o[key] === true) ? true : undefined);
  put(combined, 'instantTicketingRequired', anyTrue('instantTicketingRequired'));
  put(combined, 'paymentCardRequired', anyTrue('paymentCardRequired'));
  put(combined, 'multiplePnrs', anyTrue('multiplePnrs'));
  const warnings = offers.flatMap((o) => (Array.isArray(o.warnings) ? o.warnings : []));
  if (warnings.length) combined.warnings = warnings;
  return combined;
}
