/**
 * Amadeus Flight Create Orders / Flight Order Management / Flight Order Issue / Get Flight Order By
 * Record Locator ↔ SDK conversions (docs/BACKEND-MAPPING.md §6 `orders.js`, §2.7 `booking`, §2.9 `trips`,
 * §3.12 – §3.14, §4 C‑26 … C‑30, C‑32): the request builders (`toFlightOrderRequest` with the contact
 * fan‑out STANDARD + INVOICE + lead traveler and the GST number as an INVOICE remark, `toHoldAgreement`,
 * `toPatchRequest`, `toIssuanceRequest`) and the readers of a `FlightOrder` (`fromFlightOrder` → `Booking`,
 * shared by create 201, management GET, issuance 200 and by‑reference `data[]`; `deriveStatus`, because
 * Amadeus has no status field; `fromTickets`, `fromAssociatedRecords`, `fromFormOfPayments`,
 * `fromTicketingAgreement`, `fromTravelerRecord`, `fromContacts`, `fromRebookRules`, `fromRefundPreview`,
 * `selectOrderByReference`, `toTrip`, `fromRemarks`). Pure functions only: no I/O, no state, no clock
 * (`now` is always an argument), no timers, no DOM, no logging; inputs are never mutated; every
 * converted object keeps the wire object on `raw`; ids are scoped with `common.scopeId` under the order
 * id (traveler ids stay the wire ids, as everywhere else); places come from the optional `places` lookup
 * or partial `Place`s built from `dictionaries.locations` (C‑19). It must never let card data through
 * (C‑29): request builders refuse `creditCard` forms of payment and 3‑D Secure proofs,
 * `fromFormOfPayments` only exposes the method and the last four digits, and the order kept on
 * `Booking.raw` has card numbers masked and security codes and 3‑D Secure proofs removed when a backend
 * forgot to redact them. It must never compare or order wall‑clock times of different airports (C‑1)
 * nor add up money of different currencies (C‑2). The only errors constructed are `ValidationError`s:
 * for requests that cannot be built, and for refund previews whose figures are in several currencies.
 */

import { ValidationError } from '../../errors/index.js';
import { addDays } from '../../utils/datetime.js';
import {
  add as addMoney,
  compare as compareMoney,
  multiply as multiplyMoney,
  subtract as subtractMoney,
} from '../../utils/money.js';
import { clone, deepEqual } from '../../utils/object.js';
import {
  GENDER,
  PAX_TYPE,
  SERVICE_NAME,
  TRAVELER_FIELD_DOCUMENTS,
  fromWire,
  normalizeDate,
  readEither,
  renumberOffers,
  scopeId,
  toDateTime,
  toMoney,
  toWire,
} from './common.js';
import {
  combineOffers,
  fromIdentityDocument,
  toAdditionalServices,
  toContact,
  toIdentityDocument,
  toTravelers,
} from './pricing.js';
import { fromFlightOffer } from './search.js';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').DateTime} DateTime */
/** @typedef {import('../../types.js').Offer} Offer */
/** @typedef {import('../../types.js').Segment} Segment */
/** @typedef {import('../../types.js').PaxCounts} PaxCounts */
/** @typedef {import('../../types.js').PassengerSlot} PassengerSlot */
/** @typedef {import('../../types.js').Itinerary} Itinerary */
/** @typedef {import('../../types.js').SelectedAncillary} SelectedAncillary */
/** @typedef {import('../../types.js').Traveler} Traveler */
/** @typedef {import('../../types.js').TravelDocument} TravelDocument */
/** @typedef {import('../../types.js').Contact} Contact */
/** @typedef {import('../../types.js').Phone} Phone */
/** @typedef {import('../../types.js').Address} Address */
/** @typedef {import('../../types.js').Booking} Booking */
/** @typedef {import('../../types.js').BookingStatus} BookingStatus */
/** @typedef {import('../../types.js').PaymentSummary} PaymentSummary */
/** @typedef {import('../../types.js').HoldOption} HoldOption */
/** @typedef {import('../../types.js').Trip} Trip */
/** @typedef {import('../../types.js').FlightStatus} FlightStatus */
/** @typedef {import('../../types.js').ChangeOptions} ChangeOptions */
/** @typedef {import('../../types.js').CancelQuote} CancelQuote */
/** @typedef {import('../../types.js').ServiceRequest} ServiceRequest */
/** @typedef {import('../../types.js').Issue} Issue */
/** @typedef {import('./common.js').Dictionaries} Dictionaries */
/** @typedef {import('./common.js').PlacesLookup} PlacesLookup */
/** @typedef {import('./common.js').TzLookup} TzLookup */

/**
 * Clock value accepted wherever a function needs "now": epoch milliseconds, a `Date` or an ISO‑8601
 * string. The adapters never read the system clock themselves.
 * @typedef {number|Date|string} Clock
 */

/**
 * Conversion context of the order readers. `sessionId` overrides the id scope (default: the order id,
 * so offers of different bookings never collide in a store); `dictionaries` are used when the envelope
 * has none; `places` / `tz` hydrate places and attach airport offsets (C‑19, C‑1); `officeTz` is the IANA
 * zone (or an office id → zone lookup) of the booking office for `createdAt` / `holdExpiresAt`; `now`
 * lets `deriveStatus` detect an expired hold; `pending` chooses how an un‑ticketed `DELAY_TO_*` order
 * reads (`'on_hold'`, the default, or `'pending_payment'` for `booking.create`); `status` is the facade
 * override of the derived status (C‑28); `reference` selects the order of a by‑reference `data[]`;
 * `bookingReference` is the OTA reference when the facade did not put one on the order; `dialCodeFor`
 * turns the ISO country of an emergency contact into a dial code (C‑25).
 * @typedef {Object} OrderContext
 * @property {string} [sessionId]
 * @property {Dictionaries} [dictionaries]
 * @property {PlacesLookup} [places]
 * @property {TzLookup} [tz]
 * @property {TzLookup} [officeTz]
 * @property {Clock} [now]
 * @property {'on_hold'|'pending_payment'} [pending]
 * @property {BookingStatus} [status]
 * @property {string} [reference]
 * @property {string} [bookingReference]
 * @property {(isoCountry: string) => string|undefined} [dialCodeFor]
 */

/**
 * Options of `toFlightOrderRequest`.
 * @typedef {Object} FlightOrderOptions
 * @property {Traveler[]|Record<string, unknown>[]} [travelers]  SDK `Traveler`s (default: the
 *   itinerary's) or Amadeus `Traveler`s (sent as given)
 * @property {Contact} [contact]  Booking contact (default: the itinerary's)
 * @property {Record<string, unknown>} [metadata]  Host metadata, written as `META <KEY> <value>` remarks
 * @property {HoldOption|Record<string, unknown>} [ticketingAgreement]  A `HoldOption`, `{ option,
 *   delayDays }` or a wire `TicketingAgreement`; omitted ⇒ the facade policy applies
 * @property {(string|Record<string, unknown>)[]|string|Record<string, unknown>} [formOfPayments]
 *   `'cash'`‑style method names, `{ method }` or wire `FormOfPayment`s without card data
 * @property {unknown} [remarks]  Extra remarks: strings, `{ text, airlineCode?, subType?, travelerIds? }`
 *   entries or a wire `Remarks` object
 * @property {Clock} [now]  Reference time for a `HoldOption.holdUntil` → `delay` conversion
 * @property {(dialCode: string) => string|undefined} [countryFor]  Dial code → ISO country for the
 *   emergency contact (C‑25)
 * @property {import('../../types.js').Service[]} [services]  Catalogue the itinerary's ancillaries were
 *   selected from (`fromBags` / `fromOtherServices`); lets a bag keep the pieces and weight it was priced with
 * @property {import('../../types.js').AncillaryCatalog} [catalog]  The same, as a whole catalogue
 */

/**
 * What `toPatchRequest` can change on an order.
 * @typedef {Object} OrderChanges
 * @property {{ passengerId: string, documents: TravelDocument[] }|{ passengerId: string, documents: TravelDocument[] }[]} [documents]
 * @property {Partial<Contact>} [contact]
 * @property {Partial<SelectedAncillary>[]} [seats]  `{ passengerId, segmentId, detail: '12A', serviceId? }`
 * @property {Partial<SelectedAncillary>[]} [bags]  `{ passengerId, segmentId?, sliceId?, quantity, serviceId }`
 * @property {(Partial<SelectedAncillary>|string)[]} [otherServices]  `{ type: 'priority_boarding', passengerId, segmentId? }`
 * @property {unknown} [remarks]  As in `FlightOrderOptions.remarks`
 * @property {{ passengerId: string, fields?: Partial<Traveler> } & Partial<Traveler>} [name]
 */

/**
 * A converted `tickets[]` entry (`Booking.tickets[]` / `Booking.emds[]`).
 * @typedef {{ passengerId: string, number: string, segmentIds: string[], type: 'eticket'|'emd'|'mco'|'pticket'|string, status?: 'issued'|'refunded'|'void'|'original'|'exchanged'|string, raw: Record<string, unknown> }} TicketRecord
 */

/**
 * Result of `fromAssociatedRecords`.
 * @typedef {Object} RecordLocators
 * @property {string} [pnr]  The GDS record locator (else the first record's reference)
 * @property {{ airline: string, locator: string }[]} airlineLocators
 * @property {{ reference: string, system: string, offerId?: string, createdAt?: DateTime, raw: Record<string, unknown> }[]} records
 */

/**
 * Result of `fromTicketingAgreement`: when the hold lapses and what happens then, plus the agreement
 * itself in SDK spelling. `localTimeOnly` is set when the office zone is unknown (C‑1).
 * @typedef {Object} HoldTerms
 * @property {DateTime} [holdExpiresAt]
 * @property {'drop'|'queue'} [onExpiry]
 * @property {'confirm'|'delay_to_queue'|'delay_to_cancel'|string} [option]
 * @property {number} [delayDays]
 * @property {true} [localTimeOnly]
 */

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

const WIRE_TYPE = 'flight-order';
const MAX_OFFERS = 6;
const MAX_TRAVELERS = 18;
/** Longest remark text, and the most remarks of one kind (`Remarks.general` / `.airline` `maxItems`). */
const REMARK_MAX = 200;
const REMARKS_MAX = 200;
const DAY_MS = 86_400_000;
/** A wall‑clock time without offset is at most this much later as an instant (zone UTC−12). */
const ZONE_SLACK_MS = 12 * 3_600_000;
/** Keyword of the INVOICE remark that carries the GST number (C‑26). */
const GST_KEYWORD = 'GSTIN';
/** Keyword of the general remarks that carry host metadata. */
const META_KEYWORD = 'META';
const META_RE = /^META\s/i;

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/** Upper‑cased `str` (wire enum values). @param {unknown} v @returns {string|undefined} */
function code(v) {
  return str(v)?.toUpperCase();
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

/** Assign `value` under `key` only when it is defined (keeps bodies and results free of `undefined`). */
function put(target, key, value) {
  if (value !== undefined && value !== null && key !== '__proto__') target[key] = value;
  return target;
}

/** Array of plain objects out of anything (`undefined` / scalars give `[]`). */
function objects(list) {
  return Array.isArray(list) ? list.filter(isObject) : [];
}

/** A list out of a list or a single value (`undefined` / `null` give `[]`). */
function asList(value) {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

/** Unique values, first occurrence wins. */
function uniq(list) {
  return [...new Set(list)];
}

/** Part of an SDK id after the last `':'` (`'ord:1:2'` → `'2'`), the whole string without one. */
function tail(id) {
  const text = str(id);
  if (text === undefined) return undefined;
  const at = text.lastIndexOf(':');
  return at < 0 ? text : text.slice(at + 1);
}

/** Wire ids out of a list of SDK‑scoped or wire ids. */
function wireIds(list) {
  return uniq(
    asList(list)
      .map((id) => tail(id))
      .filter((id) => id !== undefined)
  );
}

/** ISO‑3166 alpha‑2 upper‑cased, else `undefined`. */
function country(v) {
  const text = str(v);
  return text && /^[A-Za-z]{2}$/.test(text) ? text.toUpperCase() : undefined;
}

/** A `ValidationError` with one issue. */
function invalid(message, path, issueCode, params) {
  /** @type {Record<string, unknown>} */
  const issue = { path, code: issueCode, message };
  if (params) issue.params = params;
  return new ValidationError(message, { issues: [issue] });
}

/** Raw `FlightOffer` out of an `Offer` (`.raw`) or a wire object. */
function rawOf(offer) {
  if (!isObject(offer)) return undefined;
  if (isObject(offer.raw) && (offer.raw.itineraries || offer.raw.travelerPricings))
    return offer.raw;
  return offer;
}

/** Segments of a raw offer in itinerary order, each with its itinerary index. */
function rawSegments(offer) {
  /** @type {{ itinerary: number, segment: Record<string, any> }[]} */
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

/** `ticketingAgreement` tolerant of the example spelling `ticketingAggreement` (C‑35). */
function agreementOf(order) {
  const agreement = readEither(order, 'ticketingAgreement', 'ticketingAggreement');
  return isObject(agreement) ? agreement : {};
}

/** Zero in `currency` (`'0.00'` for INR; a bare `'0'` when the currency is unknown). */
function zeroMoney(currency) {
  return /** @type {Money} */ (stripFlags(toMoney('0', currency ?? '')));
}

/** `Money` without the wire‑only `additionalCollection` flag. */
function stripFlags(money) {
  return money ? { amount: money.amount, currency: money.currency } : undefined;
}

/** Sum of `Money`s in the currency of the first one; figures in another currency are left out. */
function sumMoney(list) {
  /** @type {Money|undefined} */
  let total;
  for (const m of list) {
    if (!m) continue;
    if (!total) {
      total = { amount: m.amount, currency: m.currency };
      continue;
    }
    try {
      total = addMoney(total, m);
    } catch {
      /* another currency or an unparseable amount: not summable */
    }
  }
  return total;
}

// ── time (C‑1) ──────────────────────────────────────────────────────────────────────────────────

const STAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?)?\s?([Zz]|[+-]\d{2}(?::?\d{2})?)?$/;

/**
 * Instant of an ISO‑8601 timestamp: exact when it carries an offset, else the wall clock read as UTC
 * (`exact: false`, off by the unknown zone offset).
 * @param {unknown} value
 * @returns {{ ms: number, exact: boolean }|undefined}
 */
function instantOf(value) {
  if (typeof value !== 'string') return undefined;
  const m = STAMP_RE.exec(value.trim());
  if (!m) return undefined;
  const wall = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
    Number(m[6] ?? 0)
  );
  const zone = m[7];
  if (!zone) return { ms: wall, exact: false };
  const z = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone);
  if (!z) return { ms: wall, exact: true };
  const minutes = Number(z[2]) * 60 + Number(z[3] ?? 0);
  return { ms: wall - (z[1] === '-' ? -minutes : minutes) * 60_000, exact: true };
}

/** `Clock` → epoch milliseconds (`undefined` when absent or unreadable). @param {Clock|undefined} now */
function toMs(now) {
  if (typeof now === 'number') return Number.isFinite(now) ? now : undefined;
  if (now instanceof Date) return Number.isNaN(now.getTime()) ? undefined : now.getTime();
  return instantOf(now)?.ms;
}

/**
 * Whether `dateTime` certainly lies before `nowMs`: a timestamp without offset only counts once it has
 * passed in every time zone.
 */
function isBefore(dateTime, nowMs) {
  if (nowMs === undefined) return false;
  const at = instantOf(dateTime);
  if (!at) return false;
  return (at.exact ? at.ms : at.ms + ZONE_SLACK_MS) < nowMs;
}

/**
 * Office‑local stamp (`creationDate`, `ticketingAgreement.dateTime`) → `DateTime`: a bare date is local
 * midnight; the offset of `officeTz` (an IANA zone, or a lookup keyed by office id) is attached when
 * known, else the wall clock is kept and `localTimeOnly` is `true` (C‑1).
 * @param {unknown} local
 * @param {TzLookup} [officeTz]
 * @param {string} [officeId]
 * @returns {{ value: string, localTimeOnly: boolean }|undefined}
 */
function officeStamp(local, officeTz, officeId) {
  const text = str(local);
  if (!text) return undefined;
  const full = /^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00` : text;
  const stamp = toDateTime(full, officeId, officeTz);
  return stamp ? { value: stamp.value, localTimeOnly: stamp.localTimeOnly } : undefined;
}

/** `date` plus `days` calendar days at local midnight (`undefined` when the date is not a real one). */
function midnightAfter(date, days) {
  try {
    return `${addDays(date, days)}T00:00:00`;
  } catch {
    return undefined;
  }
}

/**
 * Whole days out of a delay: `'3D'` (the wire form), `'P3D'` (ISO‑8601), `'3'` or `3` → `3`; fractions
 * are cut off; anything else — negative values included — gives `undefined`.
 */
function parseDelayDays(delay) {
  if (typeof delay === 'number') {
    return Number.isFinite(delay) && delay >= 0 ? Math.trunc(delay) : undefined;
  }
  const m = /^P?(\d+)(?:[.,]\d+)?\s*D?$/i.exec(str(delay) ?? '');
  return m ? Number(m[1]) : undefined;
}

// ── forms of payment (C‑29) ─────────────────────────────────────────────────────────────────────

/** SDK spellings → `OtherPaymentMethod`. */
const OTHER_METHODS = Object.freeze({
  cash: 'CASH',
  account: 'ACCOUNT',
  check: 'CHECK',
  cheque: 'CHECK',
  nonrefundable: 'NONREFUNDABLE',
  non_refundable: 'NONREFUNDABLE',
  pyton: 'PYTON',
});

/** Members of a form of payment that carry card data the SDK never transmits (C‑29). */
const CARD_MEMBERS = Object.freeze([
  'creditCard',
  'number',
  'securityCode',
  'paymentOperationContext',
]);

/** Already masked card number (`XXXXXXXXXXXX1111`, `************1111`). */
function isMasked(number) {
  return /^[Xx*•#.\s-]*\d{0,4}$/.test(String(number));
}

/** `4111 1111 1111 1111` → `XXXXXXXXXXXX1111`; four characters or fewer are masked entirely. */
function maskCard(number) {
  const clean = String(number).replace(/\s+/g, '');
  const keep = clean.length > 4 ? clean.slice(-4) : '';
  return `${'X'.repeat(clean.length - keep.length)}${keep}`;
}

/** Last four digits of a (possibly masked) card number, `undefined` below four digits. */
function last4(number) {
  if (number === undefined || number === null) return undefined;
  const digits = String(number).replace(/\D+/g, '');
  return digits.length >= 4 ? digits.slice(-4) : undefined;
}

/**
 * A card object with its number masked and its security code and 3‑D Secure proof
 * (`paymentOperationContext`: CAVV, authentication value) removed — same reference if clean.
 */
function redactCard(card) {
  if (!isObject(card)) return card;
  const hasNumber = card.number !== undefined && card.number !== null && !isMasked(card.number);
  if (!hasNumber && card.securityCode === undefined && card.paymentOperationContext === undefined) {
    return card;
  }
  const { securityCode: _securityCode, paymentOperationContext: _proof, ...rest } = card;
  if (hasNumber) rest.number = maskCard(card.number);
  return rest;
}

/** A `FormOfPayment[]` with card data redacted (same reference when nothing had to change). */
function redactForms(list) {
  if (!Array.isArray(list)) return list;
  let changed = false;
  const out = list.map((fop) => {
    if (!isObject(fop)) return fop;
    let next = fop;
    const card = redactCard(fop.creditCard);
    if (card !== fop.creditCard) next = { ...next, creditCard: card };
    if (isObject(fop.b2bWallet)) {
      const details = redactCard(fop.b2bWallet.virtualCreditCardDetails);
      if (details !== fop.b2bWallet.virtualCreditCardDetails) {
        next = { ...next, b2bWallet: { ...fop.b2bWallet, virtualCreditCardDetails: details } };
      }
    }
    if (next !== fop) changed = true;
    return next;
  });
  return changed ? out : list;
}

/** A `FlightOffer` whose refund previews carry no card data (same reference when clean). */
function redactOffer(offer) {
  if (!isObject(offer) || !isObject(offer.fareRules) || !Array.isArray(offer.fareRules.rules)) {
    return offer;
  }
  let changed = false;
  const rules = offer.fareRules.rules.map((rule) => {
    const preview = isObject(rule) ? rule.refundingPreview : undefined;
    if (!isObject(preview)) return rule;
    const details = redactForms(preview.paymentDetails);
    if (details === preview.paymentDetails) return rule;
    changed = true;
    return { ...rule, refundingPreview: { ...preview, paymentDetails: details } };
  });
  return changed ? { ...offer, fareRules: { ...offer.fareRules, rules } } : offer;
}

/**
 * The order as it may be kept client‑side (C‑29): card numbers masked to the last four digits and
 * security codes removed in `formOfPayments[]` and in the refund previews. The input is never mutated;
 * an order without card data is returned as it is.
 */
function redactOrder(order) {
  let out = order;
  const forms = redactForms(order.formOfPayments);
  if (forms !== order.formOfPayments) out = { ...out, formOfPayments: forms };
  if (Array.isArray(order.flightOffers)) {
    let changed = false;
    const offers = order.flightOffers.map((offer) => {
      const next = redactOffer(offer);
      if (next !== offer) changed = true;
      return next;
    });
    if (changed) out = { ...out, flightOffers: offers };
  }
  return out;
}

/**
 * `redactOrder` for whatever the fare‑rule readers accept (a `FareRules` object, an offer, an order, an
 * envelope, a list of those): the same value when it holds no card data, else a copy without it.
 */
function redactAny(node) {
  if (Array.isArray(node)) {
    let changed = false;
    const out = node.map((entry) => {
      const next = redactAny(entry);
      if (next !== entry) changed = true;
      return next;
    });
    return changed ? out : node;
  }
  if (!isObject(node)) return node;
  if (Array.isArray(node.rules)) return redactOffer({ fareRules: node }).fareRules;
  let out = redactOffer(redactOrder(node));
  for (const key of ['data', 'raw']) {
    const inner = out[key];
    if (typeof inner !== 'object' || inner === null) continue;
    const next = redactAny(inner);
    if (next !== inner) out = { ...out, [key]: next };
  }
  return out;
}

/**
 * SDK / wire forms of payment → `FormOfPayment[]` for Create Orders and issuance (§2.7, C‑29): a method
 * name (`'cash'`, `'account'`, `'check'`, `'nonrefundable'`, `'pyton'`; unknown names upper‑cased for
 * the backend to judge), `{ method, flightOfferIds? }`, a wire `{ other: { method } }` or a `b2bWallet`
 * (read‑only members dropped). Card data never leaves the browser through the SDK: an entry carrying
 * `creditCard`, a card `number`, a `securityCode` or a 3‑D Secure proof (`paymentOperationContext`) is
 * refused. More than six entries (the schema maximum, one per flight offer) are refused too, rather
 * than recording only some of the payments.
 * @throws {ValidationError}
 */
function toFormOfPayments(input, path, translateOfferIds) {
  /** @type {Record<string, unknown>[]} */
  const out = [];
  asList(input).forEach((entry, index) => {
    const at = `${path}[${index}]`;
    if (typeof entry === 'string') {
      if (str(entry) !== undefined) out.push({ other: { method: toOtherMethod(entry) } });
      return;
    }
    if (!isObject(entry)) return;
    if (CARD_MEMBERS.some((key) => entry[key] !== undefined)) {
      throw invalid(
        'Card data must not be sent from the client: the payment gateway settles cards and the backend records the form of payment',
        `${at}.creditCard`,
        'card_not_allowed'
      );
    }
    const ids = (source) => {
      const list = translateOfferIds(source.flightOfferIds ?? source.offerIds);
      return list.length ? list.slice(0, MAX_OFFERS) : undefined;
    };
    /** @type {Record<string, unknown>} */
    const fop = {};
    if (isObject(entry.b2bWallet)) {
      const wallet = {};
      put(wallet, 'cardUsageName', str(entry.b2bWallet.cardUsageName));
      put(wallet, 'cardFriendlyName', str(entry.b2bWallet.cardFriendlyName));
      const reporting = objects(entry.b2bWallet.reportingData).map((d) => ({ ...d }));
      if (reporting.length) wallet.reportingData = reporting;
      put(wallet, 'flightOfferIds', ids(entry.b2bWallet));
      fop.b2bWallet = wallet;
    }
    const other = isObject(entry.other) ? entry.other : entry;
    const method = str(other.method) ?? (other === entry ? str(entry.type) : undefined);
    if (method) {
      fop.other = put({ method: toOtherMethod(method) }, 'flightOfferIds', ids(other));
    }
    if (Object.keys(fop).length) out.push(fop);
  });
  if (out.length > MAX_OFFERS) {
    throw invalid(
      `At most ${MAX_OFFERS} forms of payment can be recorded on one order`,
      path,
      'too_many',
      { max: MAX_OFFERS, actual: out.length }
    );
  }
  return out;
}

/** Method name → `OtherPaymentMethod` (unknown values upper‑cased, C‑35). */
function toOtherMethod(method) {
  const text = String(method).trim();
  return own(OTHER_METHODS, text.toLowerCase().replace(/[\s-]+/g, '_')) ?? text.toUpperCase();
}

/**
 * `formOfPayments[]` → `PaymentSummary.methods` (§3.12, C‑29), redacted by construction: `creditCard` →
 * `{ type: 'card', last4, brand }`, `b2bWallet` → `{ type: 'ota_wallet', last4? }`, `other.method` →
 * the lower‑cased method (`'cash'`, `'account'`, …). Card numbers, expiry dates, holders and security
 * codes are never copied and — unlike every other converter here — no `raw` is kept. Amadeus records no
 * amounts: `amount` is the sum of `options.offerTotals` for the entry's `flightOfferIds`, else
 * `options.total` when the order has a single method, else absent.
 * @param {Record<string, unknown>[]|null|undefined} fops
 * @param {{ total?: Money, offerTotals?: Record<string, Money> }} [options]
 * @returns {{ type: string, last4?: string, brand?: string, amount?: Money }[]}
 */
export function fromFormOfPayments(fops, options = {}) {
  const o = isObject(options) ? options : {};
  /** @type {{ type: string, last4?: string, brand?: string, offerIds?: string[] }[]} */
  const methods = [];
  for (const fop of objects(fops)) {
    if (isObject(fop.creditCard)) {
      const card = fop.creditCard;
      const method = { type: 'card' };
      put(method, 'last4', last4(card.number));
      put(method, 'brand', str(card.brand)?.toLowerCase());
      methods.push({ ...method, offerIds: wireIds(card.flightOfferIds) });
    }
    if (isObject(fop.b2bWallet)) {
      const details = fop.b2bWallet.virtualCreditCardDetails;
      const method = { type: 'ota_wallet' };
      put(method, 'last4', last4(isObject(details) ? details.number : undefined));
      methods.push({ ...method, offerIds: wireIds(fop.b2bWallet.flightOfferIds) });
    }
    if (isObject(fop.other)) {
      methods.push({
        type: str(fop.other.method)?.toLowerCase() ?? 'other',
        offerIds: wireIds(fop.other.flightOfferIds),
      });
    }
  }
  return methods.map(({ offerIds = [], ...method }) => {
    const parts = offerIds.map((id) => own(o.offerTotals, id));
    let amount;
    if (offerIds.length && parts.every(isObject)) amount = sumMoney(parts);
    else if (methods.length === 1 && isObject(o.total)) amount = { ...o.total };
    return put(method, 'amount', amount);
  });
}

// ── hold / ticketing agreement (§3.13, C‑27) ────────────────────────────────────────────────────

const AGREEMENT_OPTIONS = new Set(['CONFIRM', 'DELAY_TO_QUEUE', 'DELAY_TO_CANCEL']);

/** `HoldOption.onExpiry` → `TicketingAgreementOption`. */
const ON_EXPIRY_OPTION = Object.freeze({
  drop: 'DELAY_TO_CANCEL',
  charge: 'DELAY_TO_QUEUE',
  convert_to_paid: 'DELAY_TO_QUEUE',
  queue: 'DELAY_TO_QUEUE',
});

/** `TicketingAgreementOption` → `HoldOption.onExpiry`. */
const OPTION_ON_EXPIRY = Object.freeze({ DELAY_TO_CANCEL: 'drop', DELAY_TO_QUEUE: 'queue' });

/**
 * `HoldOption` → Amadeus `TicketingAgreement` (§2.7 `booking.hold`, §3.13, C‑27): `onExpiry` `'drop'` →
 * `DELAY_TO_CANCEL`; `'charge'` / `'convert_to_paid'` / `'queue'` → `DELAY_TO_QUEUE` (an agent queue;
 * the OTA actions it); an explicit `ticketingAgreement.option` wins (`'confirm'` → `CONFIRM`, no
 * delay). `delay` is whole days `'nD'`: `ticketingAgreement.delayDays`, else the days from `now` to
 * `holdUntil` rounded **down** (Amadeus acts at local 00:00, hours cannot be expressed) and never below
 * one; it is left out when neither is known so the facade policy applies. A wire agreement
 * (`{ option: 'DELAY_TO_QUEUE', delay: '2D' }`) passes through; read‑only members (`dateTime`,
 * `segmentIds`) are never sent. Non‑object input gives `undefined`.
 * @param {HoldOption|Record<string, unknown>|null|undefined} holdOption
 * @param {Clock} [now]
 * @returns {{ option: 'CONFIRM'|'DELAY_TO_QUEUE'|'DELAY_TO_CANCEL', delay?: string }|undefined}
 */
export function toHoldAgreement(holdOption, now) {
  if (!isObject(holdOption)) return undefined;
  const agreement = isObject(holdOption.ticketingAgreement) ? holdOption.ticketingAgreement : {};
  const explicit = code(agreement.option ?? holdOption.option)?.replace(/[\s-]+/g, '_');
  const option =
    explicit && AGREEMENT_OPTIONS.has(explicit)
      ? explicit
      : (own(ON_EXPIRY_OPTION, str(holdOption.onExpiry)?.toLowerCase()) ?? 'DELAY_TO_CANCEL');
  /** @type {{ option: any, delay?: string }} */
  const out = { option };
  if (option === 'CONFIRM') return out;
  let days =
    parseDelayDays(agreement.delayDays) ??
    parseDelayDays(agreement.delay) ??
    parseDelayDays(holdOption.delayDays) ??
    parseDelayDays(holdOption.delay);
  if (days === undefined) {
    const until = instantOf(holdOption.holdUntil);
    const from = toMs(now);
    if (until && from !== undefined) days = Math.floor((until.ms - from) / DAY_MS);
  }
  if (days !== undefined) out.delay = `${Math.max(1, days)}D`;
  return out;
}

/**
 * Amadeus `TicketingAgreement` → `{ holdExpiresAt, onExpiry }` (§3.12 `holdExpiresAt`, §3.13, C‑7,
 * C‑27). `onExpiry`: `DELAY_TO_CANCEL` → `'drop'`, `DELAY_TO_QUEUE` → `'queue'`; `CONFIRM` (or no option)
 * is not a hold and yields neither. `holdExpiresAt` ← the read‑only `dateTime` (schema `YYYY-MM-DD`,
 * example `…T10:15:00.000`): a bare date is local midnight in the booking office, where Amadeus acts;
 * the offset of `officeTz` is attached when known, else the wall clock is kept with `localTimeOnly:
 * true`. Without a `dateTime` it is derived as the creation date plus `delay` days at local 00:00 when
 * `options.createdAt` is given. `option` (lower‑cased) and `delayDays` are echoed.
 * @param {Record<string, unknown>|null|undefined} ta
 * @param {TzLookup} [officeTz]  IANA zone of the booking office (or a lookup keyed by `options.officeId`)
 * @param {{ createdAt?: string, officeId?: string }} [options]
 * @returns {HoldTerms}
 */
export function fromTicketingAgreement(ta, officeTz, options = {}) {
  const t = isObject(ta) ? ta : {};
  const o = isObject(options) ? options : {};
  const option = code(t.option);
  /** @type {HoldTerms} */
  const out = {};
  if (option) out.option = option.toLowerCase();
  const delayDays = parseDelayDays(t.delay);
  if (delayDays !== undefined) out.delayDays = delayDays;
  if (!option || option === 'CONFIRM') return out;
  put(out, 'onExpiry', own(OPTION_ON_EXPIRY, option));
  let local = str(t.dateTime);
  if (!local && delayDays !== undefined) {
    const created = normalizeDate(str(o.createdAt));
    if (created) local = midnightAfter(created, delayDays);
  }
  const stamp = officeStamp(local, officeTz, str(o.officeId));
  if (stamp) {
    out.holdExpiresAt = stamp.value;
    if (stamp.localTimeOnly) out.localTimeOnly = true;
  }
  return out;
}

/**
 * Hold terms of an order (§3.12 `holdExpiresAt`). The deadline is, in this order: the agreement's own
 * `dateTime`; the `dateTime` of the `automatedProcess[]` entry with code `DELAYED` (also the only source
 * for `CONFIRM` / no agreement); and only then a date worked out from the creation date and a `delay` —
 * the agreement's, else the process's. A stamp Amadeus states always wins over one that is derived.
 */
function holdTermsOf(order, officeTz) {
  const officeId = str(order.ownerOfficeId) ?? str(order.queuingOfficeId);
  const createdAt = objects(order.associatedRecords)
    .map((record) => str(readEither(record, 'creationDate', 'creationDateTime')))
    .find((stamp) => stamp !== undefined);
  const agreement = agreementOf(order);
  const stated = fromTicketingAgreement(agreement, officeTz, { officeId });
  if (stated.holdExpiresAt) return stated;
  const delayed = objects(order.automatedProcess).find((p) => code(p.code) === 'DELAYED');
  const withStamp = (local, office) => {
    const stamp = officeStamp(local, officeTz, office);
    if (!stamp) return undefined;
    /** @type {HoldTerms} */
    const out = { ...stated, holdExpiresAt: stamp.value };
    if (stamp.localTimeOnly) out.localTimeOnly = true;
    return out;
  };
  const processOffice = str(delayed?.officeId) ?? officeId;
  const fromProcess = delayed ? withStamp(str(delayed.dateTime), processOffice) : undefined;
  if (fromProcess) return fromProcess;
  const derived = fromTicketingAgreement(agreement, officeTz, { createdAt, officeId });
  if (derived.holdExpiresAt || !delayed) return derived;
  const days = parseDelayDays(delayed.delay);
  const created = normalizeDate(createdAt);
  if (days === undefined || !created) return derived;
  return withStamp(midnightAfter(created, days), processOffice) ?? derived;
}

// ── status (§3.12, C‑28, C‑30) ──────────────────────────────────────────────────────────────────

const BOOKING_STATUSES = new Set([
  'draft',
  'pending_payment',
  'on_hold',
  'processing',
  'confirmed',
  'ticketed',
  'partially_ticketed',
  'failed',
  'cancelled',
  'refunded',
  'expired',
]);

/** Booking states that mean nobody travels (and nothing is owed any more). */
const DEAD_STATUSES = new Set(['cancelled', 'refunded', 'expired', 'failed']);

/** Wire document types that are flight tickets (the others are ancillary documents). */
const FLIGHT_TICKET_TYPES = new Set(['ETICKET', 'PTICKET']);

/** Raw segments of every flight offer of an order. */
function orderSegments(order) {
  return objects(order.flightOffers).flatMap((fo) => rawSegments(fo).map((s) => s.segment));
}

/** Traveler ids of an order: `travelers[].id`, else the ids of the traveler pricings. */
function orderTravelerIds(order) {
  const ids = objects(order.travelers)
    .map((t) => str(t.id))
    .filter((id) => id !== undefined);
  if (ids.length) return uniq(ids);
  return uniq(
    objects(order.flightOffers)
      .flatMap((fo) => objects(fo.travelerPricings))
      .map((tp) => str(tp.travelerId))
      .filter((id) => id !== undefined)
  );
}

/**
 * How far the flight tickets of an order cover its travelers × segments: `tickets` counts the flight
 * tickets, `issued` the ISSUED ones (a ticket without status counts as issued), `full` tells that every
 * traveler holds an issued ticket for every live segment (cancelled and passive / ghost segments need
 * none), `statuses` are the document statuses.
 */
function ticketCoverage(order, segments) {
  const tickets = objects(order.tickets).filter((t) => {
    const type = code(t.documentType);
    return type === undefined || FLIGHT_TICKET_TYPES.has(type);
  });
  const statuses = tickets.map((t) => code(t.documentStatus) ?? 'ISSUED');
  const issued = tickets.filter((_, i) => statuses[i] === 'ISSUED');
  const live = segments
    .filter((s) => {
      const type = code(s.segmentType);
      return code(s.bookingStatus) !== 'CANCELLED' && (type === undefined || type === 'ACTIVE');
    })
    .map((s) => String(s.id));
  const travelerIds = orderTravelerIds(order);
  const covered = new Set();
  for (const ticket of issued) {
    const travelers = str(ticket.travelerId) !== undefined ? [str(ticket.travelerId)] : travelerIds;
    const segmentIds =
      Array.isArray(ticket.segmentIds) && ticket.segmentIds.length
        ? ticket.segmentIds.map(String)
        : live;
    for (const t of travelers) for (const s of segmentIds) covered.add(`${t}|${s}`);
  }
  const full =
    issued.length > 0 && travelerIds.every((t) => live.every((s) => covered.has(`${t}|${s}`)));
  return { tickets: tickets.length, issued: issued.length, full, statuses };
}

/**
 * Derive the `BookingStatus` Amadeus does not have (§3.12, C‑28, C‑30) from `tickets[]`, the segments'
 * `bookingStatus` and the `ticketingAgreement`, first match wins:
 *
 * 1. every segment `CANCELLED` → `'cancelled'` — or `'refunded'` when the order's tickets are all `VOID`
 *    / `REFUNDED` with at least one refund (the itinerary of a refunded ticket is cancelled as well);
 * 2. issued e‑tickets cover every traveler × live segment → `'ticketed'`; some issued → `'partially_ticketed'`;
 * 3. tickets exist but none is issued: all `VOID` → `'cancelled'`, all `VOID` / `REFUNDED` with at least
 *    one refund → `'refunded'` (documents replaced in an exchange, `EXCHANGED`, are not counted);
 * 4. any segment `DENIED` → `'failed'`; any `PENDING` / `WAITLISTED` → `'processing'`;
 * 5. `ticketingAgreement.option` `DELAY_TO_*` without tickets → `'expired'` when its deadline has
 *    certainly passed at `options.now` (in the office zone when `options.officeTz` is known, else in
 *    every zone), otherwise `'on_hold'` — or `'pending_payment'` when `options.pending` says the order
 *    came from `booking.create`, which Amadeus cannot tell from a hold;
 * 6. otherwise `'confirmed'`.
 *
 * The facade may override the result (see `fromFlightOrder`).
 * @param {Record<string, unknown>|null|undefined} order  A wire `FlightOrder`
 * @param {{ now?: Clock, officeTz?: TzLookup, pending?: 'on_hold'|'pending_payment' }} [options]
 * @returns {BookingStatus}
 */
export function deriveStatus(order, options = {}) {
  const o = isObject(order) ? order : {};
  const opts = isObject(options) ? options : {};
  const segments = orderSegments(o);
  const segmentStatuses = segments.map((s) => code(s.bookingStatus));
  const coverage = ticketCoverage(o, segments);
  // a document replaced in an exchange says nothing: the one that replaced it is listed as well
  const closing = coverage.statuses.filter((s) => s !== 'EXCHANGED');
  const settled = closing.length > 0 && closing.every((s) => s === 'VOID' || s === 'REFUNDED');
  const refunded = settled && closing.includes('REFUNDED');
  if (segments.length > 0 && segmentStatuses.every((s) => s === 'CANCELLED')) {
    return refunded ? 'refunded' : 'cancelled';
  }

  if (coverage.full) return 'ticketed';
  if (coverage.issued > 0) return 'partially_ticketed';
  if (settled) return refunded ? 'refunded' : 'cancelled';

  if (segmentStatuses.includes('DENIED')) return 'failed';
  if (segmentStatuses.some((s) => s === 'PENDING' || s === 'WAITLISTED')) return 'processing';

  if (code(agreementOf(o).option)?.startsWith('DELAY_')) {
    const deadline = holdTermsOf(o, opts.officeTz).holdExpiresAt;
    if (deadline && isBefore(deadline, toMs(opts.now))) return 'expired';
    return opts.pending === 'pending_payment' ? 'pending_payment' : 'on_hold';
  }
  return 'confirmed';
}

// ── tickets and records (§3.12) ─────────────────────────────────────────────────────────────────

/** `AirTravelDocument.documentType` → `Booking.tickets[].type`. */
const TICKET_TYPES = Object.freeze({
  ETICKET: 'eticket',
  PTICKET: 'pticket',
  EMD: 'emd',
  MCO: 'mco',
});

/**
 * `tickets[]` (`AirTravelDocument[]`) → `Booking.tickets[]` (§3.12): `{ passengerId ← travelerId, number
 * ← documentNumber, segmentIds, type (eticket | pticket | emd | mco), status (issued | refunded | void |
 * original | exchanged), raw }`. By default only flight tickets (`ETICKET`, `PTICKET`) are returned;
 * `options.types` selects other kinds (`['emd', 'mco']` for `Booking.emds`, `'all'` for everything; SDK
 * or wire spelling, any letter case).
 * `options.segmentIds` (wire id → SDK id, as a `Map` or record) scopes the segment ids like the booking's
 * segments; without it the wire ids pass through.
 * @param {Record<string, unknown>[]|null|undefined} tickets
 * @param {{ types?: string[]|'all', segmentIds?: Map<string, string>|Record<string, string> }} [options]
 * @returns {TicketRecord[]}
 */
export function fromTickets(tickets, options = {}) {
  const o = isObject(options) ? options : {};
  const wanted =
    o.types === 'all'
      ? undefined
      : new Set(
          (Array.isArray(o.types) ? o.types : ['eticket', 'pticket']).map((type) =>
            String(type).toLowerCase()
          )
        );
  const scoped = (id) => {
    const mapped = o.segmentIds instanceof Map ? o.segmentIds.get(id) : own(o.segmentIds, id);
    return typeof mapped === 'string' ? mapped : id;
  };
  /** @type {TicketRecord[]} */
  const out = [];
  for (const ticket of objects(tickets)) {
    const wireType = code(ticket.documentType);
    const type = wireType ? (own(TICKET_TYPES, wireType) ?? wireType.toLowerCase()) : 'eticket';
    if (wanted && !wanted.has(type)) continue;
    /** @type {TicketRecord} */
    const record = {
      passengerId: str(ticket.travelerId) ?? '',
      number: str(ticket.documentNumber) ?? '',
      segmentIds: asList(ticket.segmentIds).map((id) => scoped(String(id))),
      type,
      raw: ticket,
    };
    const status = str(ticket.documentStatus)?.toLowerCase();
    if (status) record.status = status;
    out.push(record);
  }
  return out;
}

/** Origin systems whose record locator is the PNR (§3.12). */
const GDS_SYSTEMS = new Set(['GDS', '1A']);

/** Airline behind a non‑GDS record: the origin system when it is a carrier of the offer, else its validating airline. */
function recordAirline(system, rawOffer) {
  const validating = asList(rawOffer?.validatingAirlineCodes)
    .map((v) => code(v))
    .filter(Boolean);
  const flown = rawSegments(rawOffer).flatMap(({ segment }) => [
    code(segment.carrierCode),
    code(isObject(segment.operating) ? segment.operating.carrierCode : undefined),
  ]);
  if (system && (validating.includes(system) || flown.includes(system))) return system;
  return validating[0] ?? (/^[A-Z0-9]{2}$/.test(system) ? system : '');
}

/**
 * `associatedRecords[]` → `{ pnr, airlineLocators, records }` (§3.12). `pnr` is the reference whose
 * `originSystemCode` is `GDS` / `1A` (else, for content without a GDS record, the first reference);
 * every other record is an airline locator `{ airline, locator }`, the airline being the origin system
 * when it is one of the offer's carriers and otherwise the validating airline of the offer named by
 * `flightOfferId`; `records[]` keeps every record `{ reference, system, offerId, createdAt, raw }` (split
 * bookings yield one per one‑way offer). `flightOffers` are the order's raw `FlightOffer`s or the
 * converted `Offer`s (then `offerId` is the SDK id); `creationDate` (also the example key
 * `creationDateTime`, C‑35) is office‑local and gets the offset of `options.officeTz` when known.
 * @param {Record<string, unknown>[]|null|undefined} records
 * @param {(Record<string, unknown>|Offer)[]} [flightOffers]
 * @param {{ officeTz?: TzLookup, officeId?: string }} [options]
 * @returns {RecordLocators}
 */
export function fromAssociatedRecords(records, flightOffers, options = {}) {
  const o = isObject(options) ? options : {};
  const offers = objects(flightOffers);
  /** @type {RecordLocators} */
  const out = { airlineLocators: [], records: [] };
  const seen = new Set();
  for (const record of objects(records)) {
    const reference = str(record.reference);
    if (!reference) continue;
    const system = code(record.originSystemCode) ?? '';
    const wireOfferId = str(record.flightOfferId);
    const offer =
      wireOfferId !== undefined
        ? offers.find((candidate) => str(rawOf(candidate)?.id) === wireOfferId)
        : offers.length === 1
          ? offers[0]
          : undefined;
    /** @type {RecordLocators['records'][number]} */
    const entry = { reference, system, raw: record };
    put(entry, 'offerId', offer && rawOf(offer) !== offer ? str(offer.id) : wireOfferId);
    const created = officeStamp(
      readEither(record, 'creationDate', 'creationDateTime'),
      o.officeTz,
      str(o.officeId)
    );
    put(entry, 'createdAt', created?.value);
    out.records.push(entry);
    if (GDS_SYSTEMS.has(system)) {
      if (out.pnr === undefined) out.pnr = reference;
      continue;
    }
    const airline = recordAirline(system, rawOf(offer));
    const key = `${airline}|${reference}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.airlineLocators.push({ airline, locator: reference });
    }
  }
  if (out.pnr === undefined && out.records.length) out.pnr = out.records[0].reference;
  return out;
}

/**
 * Pick the order a by‑reference lookup was after (§2.7 `booking.retrieve`, C‑32): the first entry of
 * `data[]` whose `associatedRecords[]` holds `reference` (case‑insensitive). The envelope `{ data: [] }`
 * and a single order are accepted too. Nothing matching — or an empty `data`, which is how Amadeus
 * answers an unknown locator — gives `undefined`, for the caller to raise `NotFoundError`.
 * @param {Record<string, unknown>[]|Record<string, unknown>|null|undefined} dataArray
 * @param {string} reference
 * @returns {Record<string, unknown>|undefined}
 */
export function selectOrderByReference(dataArray, reference) {
  const wanted = code(reference);
  if (!wanted) return undefined;
  const source =
    isObject(dataArray) && !Array.isArray(dataArray.associatedRecords) && 'data' in dataArray
      ? dataArray.data
      : dataArray;
  return objects(asList(source)).find((order) =>
    objects(order.associatedRecords).some((record) => code(record.reference) === wanted)
  );
}

// ── travelers and contacts (§3.10, C‑24 … C‑26) ─────────────────────────────────────────────────

/** `PhoneDeviceType` → `Phone.type`. */
const PHONE_TYPES = Object.freeze({ MOBILE: 'mobile', LANDLINE: 'landline', FAX: 'fax' });

/** Amadeus `Phone` → SDK `Phone`; `undefined` without a number. */
function fromPhone(phone) {
  if (!isObject(phone)) return undefined;
  const number = str(phone.number);
  if (!number) return undefined;
  /** @type {Phone} */
  const out = { countryCode: str(phone.countryCallingCode) ?? '', number };
  put(out, 'type', own(PHONE_TYPES, code(phone.deviceType)));
  return out;
}

/** Amadeus `Address` → SDK `Address`; `undefined` when empty. */
function fromAddress(address) {
  if (!isObject(address) || Object.keys(address).length === 0) return undefined;
  const lines = asList(address.lines)
    .map((l) => str(l))
    .filter((l) => l !== undefined);
  /** @type {Address} */
  const out = {
    line1: lines[0] ?? '',
    city: str(address.cityName) ?? '',
    postalCode: '',
    countryCode: '',
  };
  if (lines.length > 1) out.line2 = lines.slice(1).join(', ');
  put(out, 'state', str(address.stateName));
  out.postalCode = str(address.postalCode) ?? '';
  out.countryCode = country(address.countryCode) ?? '';
  put(out, 'postalBox', str(address.postalBox));
  return out;
}

/**
 * One order traveler → SDK `Traveler` (§3.10, C‑24): `id` / `slotId` ← `id` (the wire traveler id, =
 * `travelerPricings[].travelerId`), `type` ← the matching traveler pricing (`ADT` when unknown — the
 * type is not on the traveler), names, `gender` (MALE / FEMALE / UNSPECIFIED / UNDISCLOSED → M / F / X
 * with `genderDetail`), `dob`, `documents[]` through `fromIdentityDocument` with `KNOWN_TRAVELER` /
 * `REDRESS` moved to `knownTravelerNumber` / `redressNumber`, `nationality` ← the first document that
 * has one, `loyalty[]` ← `loyaltyPrograms[]`, `email` / `phone` ← `contact`, `associatedAdultId` ← the
 * traveler pricing, `discountEligibility[]`, the wire traveler on `raw`.
 * @param {Record<string, unknown>|null|undefined} traveler
 * @param {Record<string, unknown>[]} [travelerPricings]  `travelerPricings[]` of the order's offers
 * @returns {Traveler & { raw: Record<string, unknown> }}
 */
export function fromTravelerRecord(traveler, travelerPricings) {
  const t = isObject(traveler) ? traveler : {};
  const id = str(t.id);
  const pricing = objects(travelerPricings).find(
    (tp) => id !== undefined && str(tp.travelerId) === id
  );
  const name = isObject(t.name) ? t.name : {};
  /** @type {Record<string, any>} */
  const out = {};
  put(out, 'id', id);
  put(out, 'slotId', id);
  out.type = fromWire(PAX_TYPE, str(pricing?.travelerType)) ?? 'ADT';
  out.firstName = str(name.firstName) ?? '';
  put(out, 'middleName', str(name.middleName));
  out.lastName = str(name.lastName) ?? '';
  put(out, 'secondLastName', str(name.secondLastName));
  const wireGender = code(t.gender);
  const gender = fromWire(GENDER, wireGender);
  put(out, 'gender', gender);
  if (gender === 'X')
    out.genderDetail = wireGender === 'UNDISCLOSED' ? 'undisclosed' : 'unspecified';
  put(out, 'dob', normalizeDate(t.dateOfBirth));

  /** @type {TravelDocument[]} */
  const documents = [];
  for (const doc of objects(t.documents)) {
    const field = own(TRAVELER_FIELD_DOCUMENTS, code(doc.documentType));
    if (field) {
      if (out[field] === undefined) put(out, field, str(doc.number));
      continue;
    }
    const converted = fromIdentityDocument(doc);
    if (converted) documents.push(converted);
  }
  put(
    out,
    'nationality',
    objects(t.documents)
      .map((doc) => country(doc.nationality))
      .find((n) => n !== undefined)
  );
  if (documents.length) out.documents = documents;
  const loyalty = objects(t.loyaltyPrograms)
    .map((l) => put({ airline: str(l.programOwner) ?? '' }, 'number', str(l.id)))
    .filter((l) => l.number !== undefined);
  if (loyalty.length) out.loyalty = loyalty;
  if (isObject(t.contact)) {
    put(out, 'email', str(t.contact.emailAddress));
    put(out, 'phone', fromPhone(objects(t.contact.phones)[0]));
  }
  put(out, 'associatedAdultId', str(pricing?.associatedAdultId) ?? str(t.associatedAdultId));
  const discounts = objects(t.discountEligibility)
    .map((d) => {
      const entry = {};
      for (const key of [
        'subType',
        'travelerType',
        'cityName',
        'cardNumber',
        'certificateNumber',
      ]) {
        put(entry, key, str(d[key]));
      }
      return entry;
    })
    .filter((d) => d.subType !== undefined);
  if (discounts.length) out.discountEligibility = discounts;
  out.raw = traveler;
  return /** @type {Traveler & { raw: Record<string, unknown> }} */ (out);
}

/** `GSTIN 06AABCA1234F1Z5 ACME INFOTECH` → `{ number, company }`; `undefined` when no tax id is found. */
function parseGstRemark(text) {
  const value = str(text);
  if (!value) return undefined;
  const m = /(?:^|[^A-Za-z0-9])GST(?:IN)?[\s.:#/-]*([A-Za-z0-9]{5,20})(?:\s+(.*))?$/i.exec(value);
  if (!m || !/\d/.test(m[1])) return undefined;
  return { number: m[1].toUpperCase(), company: str(m[2]) };
}

/** Free‑text GST address out of the INVOICE contact address (the country, added on the way out, is left off). */
function gstAddressText(address) {
  if (!isObject(address)) return undefined;
  const parts = [
    ...asList(address.lines).map((l) => str(l)),
    str(address.cityName),
    str(address.stateName),
    str(address.postalCode),
  ].filter((p) => p !== undefined);
  return parts.length ? parts.join(', ') : undefined;
}

/**
 * `contacts[]` (+ `travelers[].contact`, + the INVOICE remark) → the one SDK `Contact` (§3.10, §3.12,
 * C‑26 fan‑in). `email`, `phone` and `address` come from the `STANDARD` contact, falling back to the
 * travelers' own contacts in order (the lead traveler first); `company` ← `companyName`, `language`,
 * `purpose` (lower‑cased); `emergency` ← the first traveler's `emergencyContact` (`name` ←
 * `addresseeName`, the phone `countryCode` being the ISO alpha‑2 country Amadeus stores unless
 * `options.dialCodeFor` converts it, C‑25). `gst` ← the `INVOICE` contact: `company` ← `companyName`,
 * `address` ← its address as one line and `email` ← its email — both only when they differ from the
 * standard contact, which is what `toContact` falls back to — and `number` ← the tax id of the
 * `INVOICE` general remark (`GSTIN <number> <company>`) when `remarks` is given. Missing email / phone
 * read as empty strings; the wire array stays on `raw`.
 * @param {Record<string, unknown>[]|null|undefined} contacts
 * @param {Record<string, unknown>[]|null|undefined} [travelers]  Wire travelers of the order
 * @param {Record<string, unknown>|null} [remarks]  Wire `Remarks` of the order (GST number)
 * @param {{ dialCodeFor?: (isoCountry: string) => string|undefined }} [options]
 * @returns {Contact & { raw: Record<string, unknown>[] }}
 */
export function fromContacts(contacts, travelers, remarks, options = {}) {
  const list = objects(contacts);
  const people = objects(travelers);
  const isInvoice = (c) => code(c.purpose) === 'INVOICE';
  const standard =
    list.find((c) => (code(c.purpose) ?? 'STANDARD').startsWith('STANDARD')) ??
    list.find((c) => !isInvoice(c));
  const invoice = list.find(isInvoice);
  const sources = [standard, ...people.map((t) => t.contact)].filter(isObject);
  const first = (read) => {
    for (const source of sources) {
      const value = read(source);
      if (value !== undefined) return value;
    }
    return undefined;
  };

  /** @type {Record<string, any>} */
  const contact = {
    email: first((s) => str(s.emailAddress)) ?? '',
    phone: first((s) => objects(s.phones).map(fromPhone).find(Boolean)) ?? {
      countryCode: '',
      number: '',
    },
  };

  const emergency = people.map((t) => t.emergencyContact).find(isObject);
  if (emergency && (str(emergency.addresseeName) || str(emergency.number))) {
    const iso = country(emergency.countryCode);
    let dial;
    if (iso && typeof options?.dialCodeFor === 'function') {
      try {
        dial = str(options.dialCodeFor(iso));
      } catch {
        dial = undefined;
      }
    }
    contact.emergency = {
      name: str(emergency.addresseeName) ?? '',
      phone: { countryCode: dial ?? iso ?? '', number: str(emergency.number) ?? '' },
    };
  }
  put(
    contact,
    'address',
    first((s) => fromAddress(s.address))
  );

  const remark = objects(isObject(remarks) ? remarks.general : undefined)
    .filter((r) => code(r.subType) === 'INVOICE')
    .map((r) => parseGstRemark(r.text))
    .find(Boolean);
  if (invoice || remark) {
    /** @type {NonNullable<Contact['gst']>} */
    const gst = {
      number: remark?.number ?? '',
      company: str(invoice?.companyName) ?? remark?.company ?? '',
    };
    if (invoice && !deepEqual(invoice.address, standard?.address)) {
      put(gst, 'address', gstAddressText(invoice.address));
    }
    const email = str(invoice?.emailAddress);
    if (email && email !== contact.email) gst.email = email;
    contact.gst = gst;
  }
  put(contact, 'language', str(standard?.language));
  put(contact, 'company', str(standard?.companyName));
  put(contact, 'purpose', str(standard?.purpose)?.toLowerCase());
  contact.raw = Array.isArray(contacts) ? contacts : [];
  return /** @type {Contact & { raw: Record<string, unknown>[] }} */ (contact);
}

// ── remarks (§2.9 `trips.requests.*`, C‑26) ─────────────────────────────────────────────────────

const AIRLINE_REMARK_TYPES = new Set([
  'OTHER_SERVICE_INFORMATION',
  'KEYWORD',
  'OTHER_SERVICE',
  'CLIENT_ID',
  'ADVANCED_TICKET_TIME_LIMIT',
]);

/** One line of remark text: whitespace collapsed, trimmed. */
function remarkText(v) {
  const text = str(v)?.replace(/\s+/g, ' ').trim();
  return text ? text : undefined;
}

/** `text` in pieces of at most `max` characters, cut at a space when there is one. */
function chunkText(text, max) {
  /** @type {string[]} */
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Append one SDK / wire remark entry to `target` (`general` / `airline`), long texts split (≤200). The
 * ids an entry names are the caller's: `ids.offers` / `ids.travelers` turn them into the wire ids of
 * the body being built (default: the part after the last `':'`).
 */
function addRemark(target, entry, kind, ids) {
  const e = typeof entry === 'string' ? { text: entry } : entry;
  if (!isObject(e)) return;
  const text = remarkText(e.text ?? e.note);
  if (!text) return;
  const subType = code(e.subType)?.replace(/[\s-]+/g, '_');
  const airlineCode = code(e.airlineCode ?? e.airline);
  const airline =
    kind === 'airline' ||
    (kind === undefined &&
      (airlineCode !== undefined || (subType !== undefined && AIRLINE_REMARK_TYPES.has(subType))));
  const travelerIds = (ids?.travelers ?? wireIds)(
    e.travelerIds ?? e.passengerIds ?? (e.passengerId !== undefined ? [e.passengerId] : undefined)
  );
  const flightOfferIds = (ids?.offers ?? wireIds)(e.flightOfferIds ?? e.offerIds).slice(
    0,
    MAX_OFFERS
  );
  const category = str(e.category)?.toUpperCase();
  for (const part of chunkText(text, REMARK_MAX)) {
    /** @type {Record<string, unknown>} */
    const remark = airline
      ? { subType: subType ?? 'OTHER_SERVICE_INFORMATION', airlineCode: airlineCode ?? 'YY' }
      : { subType: subType ?? 'GENERAL_MISCELLANEOUS' };
    if (airline) put(remark, 'keyword', str(e.keyword));
    else if (category !== undefined && /^[A-Z]$/.test(category)) remark.category = category;
    remark.text = part;
    if (travelerIds.length) remark.travelerIds = travelerIds;
    if (flightOfferIds.length) remark.flightOfferIds = flightOfferIds;
    target[airline ? 'airline' : 'general'].push(remark);
  }
}

/**
 * Remarks in any accepted shape — a string, `{ text, airlineCode?, subType?, travelerIds? }` entries, a
 * list of either, or a wire `Remarks { general, airline }` — appended to `target`; `ids` as for
 * `addRemark`.
 */
function collectRemarks(input, target, ids) {
  if (typeof input === 'string') addRemark(target, input, undefined, ids);
  else if (Array.isArray(input)) input.forEach((entry) => addRemark(target, entry, undefined, ids));
  else if (isObject(input)) {
    if (input.general === undefined && input.airline === undefined) {
      addRemark(target, input, undefined, ids);
    }
    for (const entry of asList(input.general)) addRemark(target, entry, 'general', ids);
    for (const entry of asList(input.airline)) addRemark(target, entry, 'airline', ids);
  }
  return target;
}

/** Wire `Remarks` out of the collected lists (`undefined` when both are empty). */
function finishRemarks(target) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (target.general.length) out.general = target.general.slice(0, REMARKS_MAX);
  if (target.airline.length) out.airline = target.airline.slice(0, REMARKS_MAX);
  return Object.keys(out).length ? out : undefined;
}

/** The INVOICE general remark that carries the GST number (`GSTIN <number> <COMPANY>`, C‑26). */
function gstRemark(gst, offerIds) {
  if (!isObject(gst)) return undefined;
  const number = str(gst.number)?.replace(/\s+/g, '').toUpperCase();
  if (!number) return undefined;
  const text = [GST_KEYWORD, number, remarkText(gst.company)?.toUpperCase()]
    .filter((part) => part !== undefined)
    .join(' ')
    .slice(0, REMARK_MAX);
  /** @type {Record<string, unknown>} */
  const remark = { subType: 'INVOICE', text };
  if (offerIds && offerIds.length) remark.flightOfferIds = offerIds.slice(0, MAX_OFFERS);
  return remark;
}

/** Host metadata as general remarks `META <KEY> <value>` (scalars and lists of scalars only). */
function metadataRemarks(metadata) {
  if (!isObject(metadata)) return [];
  /** @type {Record<string, unknown>[]} */
  const out = [];
  for (const [key, value] of Object.entries(metadata)) {
    const scalar = (v) => (typeof v === 'boolean' ? String(v) : str(v));
    const text = Array.isArray(value)
      ? value
          .map(scalar)
          .filter((v) => v !== undefined)
          .join(',')
      : scalar(value);
    const name = remarkText(key)?.toUpperCase();
    if (!name || !text) continue;
    out.push({
      subType: 'GENERAL_MISCELLANEOUS',
      text: `${META_KEYWORD} ${name} ${remarkText(text)}`.slice(0, REMARK_MAX),
    });
  }
  return out;
}

/** `GeneralRemarkType` / `AirlineRemarkType` → `ServiceRequest.type` (the others are not requests). */
const REMARK_REQUEST_TYPES = Object.freeze({
  GENERAL_MISCELLANEOUS: 'other',
  OTHER_SERVICE_INFORMATION: 'special_assistance',
  OTHER_SERVICE: 'special_assistance',
  KEYWORD: 'special_assistance',
});

/**
 * Read `remarks` back as `ServiceRequest[]` (§2.9 `trips.requests.list`, a partial read‑back: Amadeus
 * keeps free text only, no request ids, dates or status lifecycle). General `GENERAL_MISCELLANEOUS`
 * remarks read as `type: 'other'` (how `trips.requests.other` writes them), airline
 * `OTHER_SERVICE_INFORMATION` / `OTHER_SERVICE` / `KEYWORD` remarks as `'special_assistance'`; `INVOICE`
 * (the GST number, part of the contact), internal sub‑types (`CONFIDENTIAL`, `BACKOFFICE`,
 * `QUALITY_CONTROL`, …) and the `META …` remarks that carry host metadata are skipped. Each request gets
 * `id` = `<bookingId>:rm:<g|a><index>`, `status: 'submitted'`, `createdAt` ← `ctx.createdAt` (else `''`),
 * `note` ← the text, plus `passengerIds` (`travelerIds`), `airline` (`airlineCode`) and the remark on `raw`.
 * @param {Record<string, unknown>|null|undefined} remarks  Wire `Remarks { general, airline }`
 * @param {{ bookingId?: string, createdAt?: DateTime }} [ctx]
 * @returns {(ServiceRequest & { passengerIds?: string[], airline?: string, raw: Record<string, unknown> })[]}
 */
export function fromRemarks(remarks, ctx = {}) {
  const r = isObject(remarks) ? remarks : {};
  const c = isObject(ctx) ? ctx : {};
  const bookingId = str(c.bookingId) ?? '';
  /** @type {(ServiceRequest & { passengerIds?: string[], airline?: string, raw: Record<string, unknown> })[]} */
  const out = [];
  const read = (list, prefix) => {
    objects(list).forEach((remark, index) => {
      const type = own(REMARK_REQUEST_TYPES, code(remark.subType));
      const note = str(remark.text);
      if (!type || !note || META_RE.test(note)) return;
      /** @type {Record<string, any>} */
      const request = {
        id: scopeId(bookingId || undefined, `rm:${prefix}${index}`),
        bookingId,
        type,
        status: 'submitted',
        createdAt: str(c.createdAt) ?? '',
        note,
      };
      const passengerIds = asList(remark.travelerIds).map(String);
      if (passengerIds.length) request.passengerIds = passengerIds;
      put(request, 'airline', str(remark.airlineCode));
      request.raw = remark;
      out.push(/** @type {any} */ (request));
    });
  };
  read(r.general, 'g');
  read(r.airline, 'a');
  return out;
}

// ── request: toFlightOrderRequest (§2.7 `booking.create` / `booking.hold`) ──────────────────────

/** Passenger types that may act as the lead traveler. */
const LEAD_TYPES = new Set(['ADT', 'SRC', 'YTH', 'STU']);

/** True when the list looks like SDK `Traveler`s rather than Amadeus ones. */
function isSdkTravelers(list) {
  return list.some(
    (t) => t.firstName !== undefined || t.lastName !== undefined || t.dob !== undefined
  );
}

/** Kinds of selected ancillaries that live in `fareDetailsBySegment[].additionalServices`. */
function isFoldable(selection) {
  const type = str(selection.type);
  if (!type) return false;
  if (type === 'seat' || type === 'baggage' || type === 'cabin_baggage') return true;
  const wire = toWire(SERVICE_NAME, type);
  return wire !== undefined && own(SERVICE_NAME.fromWire, wire) !== undefined;
}

/**
 * The selections that concern one bookable offer: those whose segment / slice id is scoped under one of
 * its SDK ids (`scopes`), and those scoped under no offer of the request (`allScopes`).
 */
function selectionsFor(scopes, selections, allScopes) {
  return selections.filter((selection) => {
    const ref = str(selection.segmentId) ?? str(selection.sliceId);
    if (!ref) return true;
    const under = (id) => ref.startsWith(`${id}:`);
    return scopes.some(under) || !allScopes.some(under);
  });
}

/** Seat number a priced segment already carries (`chargeableSeat.number`, else `chargeableSeatNumber`). */
function seatNumberOf(services) {
  if (!isObject(services)) return undefined;
  const seat = isObject(services.chargeableSeat) ? services.chargeableSeat : {};
  return code(seat.number) ?? code(services.chargeableSeatNumber);
}

/** Whether the services a selection asks for (`wanted`) are already on the priced segment (`actual`). */
function servicesCovered(wanted, actual) {
  if (!isObject(wanted)) return true;
  const a = isObject(actual) ? actual : {};
  for (const key of ['chargeableCheckedBags', 'chargeableCabinBags']) {
    const bag = wanted[key];
    if (!isObject(bag)) continue;
    const priced = a[key];
    if (!isObject(priced)) return false;
    if (bag.id !== undefined && priced.id !== undefined && String(bag.id) !== String(priced.id)) {
      return false;
    }
    if (num(priced.quantity) !== undefined && num(priced.quantity) !== num(bag.quantity))
      return false;
  }
  if (isObject(wanted.chargeableSeat)) {
    const number = str(wanted.chargeableSeat.number);
    const priced = seatNumberOf(a);
    if (!isObject(a.chargeableSeat) && priced === undefined) return false;
    if (number && number !== priced) return false;
  }
  for (const name of asList(wanted.otherServices)) {
    if (!asList(a.otherServices).includes(name)) return false;
  }
  return true;
}

/**
 * The `FlightOffer` to book: the priced object verbatim (a deep copy) — unless the itinerary holds
 * selected seats / bags / services the priced object does not carry yet, in which case they are folded
 * in with `toAdditionalServices` (`catalogue`: the services the selections were made from, so a bag is
 * sent with the quantity and weight Amadeus priced it with; `sdkId`: the offer's SDK id, which tells
 * apart catalogue entries of offers that share a wire id).
 */
function offerToBook(raw, selections, catalogue, sdkId) {
  const foldable = selections.filter(isFoldable);
  if (!foldable.length) return clone(raw);
  const folded = toAdditionalServices(
    foldable,
    sdkId === undefined ? raw : { id: sdkId, raw },
    catalogue ? { services: catalogue } : {}
  );
  const pricedTps = objects(raw.travelerPricings);
  const reflected = objects(folded.travelerPricings).every((tp, i) => {
    const priced = fareDetails(pricedTps[i]);
    return fareDetails(tp).every((detail, j) =>
      servicesCovered(detail.additionalServices, priced[j]?.additionalServices)
    );
  });
  return reflected ? clone(raw) : folded;
}

/** An SDK id without its last `':'` part (`'s1:1:0'` → `'s1:1'`); `undefined` when it has none. */
function head(id) {
  const text = str(id);
  const at = text === undefined ? -1 : text.lastIndexOf(':');
  return at > 0 ? /** @type {string} */ (text).slice(0, at) : undefined;
}

/**
 * SDK ids of the one‑way offers a combined offer of split mode was made of, one per entry of its `raw`
 * array (`undefined` where unknown). `combineOffers` concatenates the parts' slices, whose ids are
 * `<part id>:<itinerary index>` (§3.3): the slices are walked in step with the itineraries of the raw
 * offers. Failing that, the combined id `<scope>:<a>+<b>` names the parts.
 */
function partIds(combined, raws) {
  const slices = objects(combined.slices);
  const counts = raws.map((raw) => objects(raw.itineraries).length);
  if (slices.length > 0 && slices.length === counts.reduce((a, b) => a + b, 0)) {
    let cursor = 0;
    return counts.map((count) => {
      const owners = uniq(slices.slice(cursor, cursor + count).map((slice) => head(slice.id)));
      cursor += count;
      return owners.length === 1 ? owners[0] : undefined;
    });
  }
  const id = str(combined.id) ?? '';
  const names = (tail(id) ?? '').split('+');
  const scope = head(id);
  return raws.map((_, i) =>
    names.length === raws.length && names[i] !== '' ? scopeId(scope, names[i]) : undefined
  );
}

/**
 * The offers of an itinerary as bookable inputs `{ raw, ids }`: `raw` is the priced `FlightOffer` (an
 * `Offer`'s `raw`, or a raw `FlightOffer` given directly), `ids` the SDK ids selections, remarks and
 * payments may name it by. A combined offer of split mode (`raw` = the array of priced one‑way offers)
 * is unfolded into its parts, since Amadeus books them side by side; each part keeps the SDK id it had
 * before it was combined. An `Offer` without its wire payload cannot be booked (C‑3: requests are
 * rebuilt from `raw`).
 * @returns {{ raw: Record<string, any>, ids: string[] }[]}
 * @throws {ValidationError}
 */
function bookableOffers(list) {
  /** @type {{ raw: Record<string, any>, ids: string[] }[]} */
  const out = [];
  objects(list).forEach((offer, index) => {
    if (Array.isArray(offer.raw)) {
      const raws = objects(offer.raw);
      const ids = partIds(offer, raws);
      raws.forEach((raw, i) => out.push({ raw, ids: ids[i] === undefined ? [] : [ids[i]] }));
      return;
    }
    const raw = rawOf(offer);
    if (Array.isArray(raw.slices) && !Array.isArray(raw.itineraries)) {
      throw invalid(
        'The offer carries no priced FlightOffer (raw) to book',
        `offers[${index}].raw`,
        'missing_raw'
      );
    }
    const id = raw === offer ? undefined : str(offer.id);
    out.push({ raw, ids: id === undefined ? [] : [id] });
  });
  return out;
}

/** True when offer ids and segment ids are unique across the offers. */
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

/** One slot per traveler of the offers' `travelerPricings` (`id` = `travelerId`). */
function pricingSlots(flightOffers) {
  /** @type {PassengerSlot[]} */
  const slots = [];
  const seen = new Set();
  for (const tp of flightOffers.flatMap((fo) => objects(fo.travelerPricings))) {
    const id = str(tp.travelerId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    slots.push({
      id,
      type: /** @type {any} */ (fromWire(PAX_TYPE, str(tp.travelerType)) ?? 'ADT'),
      index: slots.length,
    });
  }
  return slots;
}

/**
 * Slots whose ids are the wire traveler ids: the itinerary's own when they already are, else the
 * itinerary's slots re‑keyed onto the traveler pricings by type and order (`rename`: old id → wire id).
 */
function wireSlots(itinerarySlots, flightOffers) {
  const priced = pricingSlots(flightOffers);
  /** @type {Map<string, string>} */
  const rename = new Map();
  if (!priced.length) return { slots: itinerarySlots, rename, count: 0 };
  const known = new Set(priced.map((s) => s.id));
  if (!itinerarySlots.length) return { slots: priced, rename, count: priced.length };
  if (itinerarySlots.every((s) => known.has(str(s.id)))) {
    return { slots: itinerarySlots, rename, count: priced.length };
  }
  const free = [...priced];
  const slots = [];
  for (const slot of itinerarySlots) {
    if (!free.length) break;
    const at = Math.max(
      0,
      free.findIndex((p) => p.type === slot.type)
    );
    const [target] = free.splice(at, 1);
    if (str(slot.id) !== undefined) rename.set(/** @type {string} */ (str(slot.id)), target.id);
    slots.push({ ...slot, id: target.id });
  }
  return { slots: [...slots, ...free], rename, count: priced.length };
}

/**
 * Build the `POST /v1/booking/flight-orders` body (§2.7 `booking.create` / `booking.hold`, C‑26, C‑27,
 * C‑29): `{ data: { type: 'flight-order', flightOffers, travelers, contacts?, remarks?,
 * ticketingAgreement?, formOfPayments? } }`; the facade `meta` (itinerary id, consents, idempotency key)
 * is added by the module.
 *
 * - `flightOffers` ← `itinerary.offers[].raw`: the priced `FlightOffer`s verbatim (deep copies), one per
 *   slice in split mode (a combined offer is unfolded into the one‑way offers it was made of), at most
 *   six. Selected seats / bags / services of `itinerary.ancillaries` that a priced object does not carry
 *   yet are folded in with `toAdditionalServices` — each into the offer its segment / slice id is scoped
 *   under, for the traveler its `passengerId` names (a slot id, an SDK traveler id or a wire id), and with
 *   the catalogue of `options.services` / `options.catalog` when given, so a bag keeps the quantity and
 *   weight it was priced with. A seat, bag or service that lands on no passenger × segment of the offers
 *   (or names nothing bookable, like a seat without a seat number) is refused rather than left behind;
 *   kinds Amadeus has no field for (meals, insurance, protections) are the OTA's and are skipped. Offers
 *   whose ids collide are renumbered with `renumberOffers` (C‑3). An array of offers is accepted in
 *   place of an itinerary.
 * - `travelers` ← `toTravelers` over `options.travelers` (default `itinerary.travelers`), their ids
 *   being the `travelerPricings[].travelerId`s (slots with other ids are re‑keyed by type and order); the
 *   lead traveler carries the booking contact and the emergency contact. Amadeus‑shaped travelers are
 *   sent as given. An `associatedAdultId` that names an SDK traveler is translated to its wire id.
 * - `contacts` ← `toContact(contact, 'standard')` addressed to the lead traveler, plus
 *   `toContact(contact, 'invoice')` when `contact.gst` is set (C‑26).
 * - `remarks.general` ← `options.metadata` as `META <KEY> <value>` lines and the GST number as an
 *   `INVOICE` remark `GSTIN <number> <COMPANY>` (read back by `fromContacts`), plus `options.remarks`,
 *   whose offer and traveler ids are the caller's (SDK or wire) and are sent as the ids of this body.
 * - `ticketingAgreement` ← `toHoldAgreement(options.ticketingAgreement, options.now)` when given.
 * - `formOfPayments` ← method names / `{ method }` / wire entries without card data (at most six);
 *   omitted otherwise (OTA‑merchant model: the gateway charges, the facade issues).
 * @param {Itinerary|(Offer|Record<string, unknown>)[]} itinerary
 * @param {FlightOrderOptions} [options]
 * @returns {{ data: Record<string, unknown> }}
 * @throws {ValidationError} without an offer or a traveler, with more than six offers, eighteen
 *   travelers or six forms of payment, when the travelers do not match the priced passengers, when a
 *   selected seat / bag / service cannot be placed, or when card data is passed
 */
export function toFlightOrderRequest(itinerary, options = {}) {
  const o = isObject(options) ? options : {};
  const it = Array.isArray(itinerary)
    ? { offers: itinerary }
    : isObject(itinerary)
      ? itinerary
      : {};
  const inputs = bookableOffers(it.offers);
  if (inputs.length === 0) {
    throw invalid(
      'At least one priced flight offer is required to create an order',
      'offers',
      'empty'
    );
  }
  if (inputs.length > MAX_OFFERS) {
    throw invalid(
      `At most ${MAX_OFFERS} flight offers can be booked in one order`,
      'offers',
      'too_many',
      {
        max: MAX_OFFERS,
        actual: inputs.length,
      }
    );
  }

  // travelers: their wire ids are the traveler pricing ids, whatever the itinerary calls its slots
  const travelerInput = objects(o.travelers ?? it.travelers);
  const contact = isObject(o.contact) ? o.contact : isObject(it.contact) ? it.contact : undefined;
  if (travelerInput.length === 0) {
    throw invalid('At least one traveler is required to create an order', 'travelers', 'empty');
  }
  if (travelerInput.length > MAX_TRAVELERS) {
    throw invalid(`At most ${MAX_TRAVELERS} travelers fit in one order`, 'travelers', 'too_many', {
      max: MAX_TRAVELERS,
      actual: travelerInput.length,
    });
  }
  const { slots, rename, count } = wireSlots(
    objects(it.slots),
    inputs.map((input) => input.raw)
  );
  if (count > 0 && travelerInput.length !== count) {
    throw invalid(
      `The order needs one traveler per priced passenger (${count}), got ${travelerInput.length}`,
      'travelers',
      'count_mismatch',
      { expected: count, actual: travelerInput.length }
    );
  }
  const sdkTravelers = isSdkTravelers(travelerInput);
  let travelers;
  if (sdkTravelers) {
    const renamed = travelerInput.map((t) =>
      rename.has(str(t.slotId) ?? '') ? { ...t, slotId: rename.get(str(t.slotId)) } : t
    );
    travelers = toTravelers(/** @type {Traveler[]} */ (renamed), contact, slots, {
      countryFor: typeof o.countryFor === 'function' ? o.countryFor : undefined,
    });
    const wireIdsOut = new Set(travelers.map((t) => t.id));
    travelers.forEach((traveler) => {
      const adult = traveler.associatedAdultId;
      if (adult === undefined || wireIdsOut.has(adult)) return;
      const at = travelerInput.findIndex(
        (t) =>
          str(t.id) === adult ||
          str(t.slotId) === adult ||
          rename.get(str(t.slotId) ?? '') === adult
      );
      if (at >= 0) traveler.associatedAdultId = travelers[at].id;
      else delete traveler.associatedAdultId;
    });
  } else {
    travelers = travelerInput.map((t) => clone(t));
  }

  /** The caller's names for a traveler (SDK traveler id, slot id) → wire id. @type {Map<string, string>} */
  const travelerAliases = new Map();
  const wireTravelerIds = new Set();
  travelerInput.forEach((t, index) => {
    const wire = str(travelers[index].id);
    if (wire === undefined) return;
    wireTravelerIds.add(wire);
    for (const alias of [str(t.slotId), str(t.id)]) {
      if (alias !== undefined && !travelerAliases.has(alias)) travelerAliases.set(alias, wire);
    }
  });
  /** Wire id of the traveler a caller's id names: a re‑keyed slot id, a wire id, an SDK traveler id. */
  const translateTravelerId = (id) => {
    const keys = uniq([str(id), tail(id)].filter((key) => key !== undefined));
    return (
      keys.map((key) => rename.get(key)).find((wire) => wire !== undefined) ??
      keys.find((key) => wireTravelerIds.has(key)) ??
      keys.map((key) => travelerAliases.get(key)).find((wire) => wire !== undefined) ??
      tail(id)
    );
  };
  const translateTravelerIds = (list) =>
    uniq(
      asList(list)
        .map(translateTravelerId)
        .filter((id) => id !== undefined)
    );

  // flight offers: the priced objects, plus what the itinerary selected on top of them
  const catalogue = Array.isArray(o.services)
    ? o.services
    : isObject(o.catalog) && Array.isArray(o.catalog.services)
      ? o.catalog.services
      : undefined;
  const scopes = inputs.flatMap((input) => input.ids);
  // the catalogue's own offer ids only count when they are the ids of these offers
  const scoped = objects(catalogue).some(
    (service) => isObject(service.meta) && scopes.includes(str(service.meta.sdkOfferId) ?? '')
  );
  const sdkIdOf = (input) => (scoped ? input.ids[0] : undefined);
  /** @type {Record<string, any>[]} */
  const selections = [];
  asList(it.ancillaries).forEach((entry, index) => {
    if (!isObject(entry)) return;
    const passengerId = str(entry.passengerId);
    const wire = passengerId === undefined ? undefined : translateTravelerId(passengerId);
    const selection =
      wire === undefined || wire === passengerId ? entry : { ...entry, passengerId: wire };
    selections.push(selection);
    if (!isFoldable(selection)) return;
    // what the customer chose is booked or refused, never quietly left behind
    const placed = inputs.some((input) => {
      if (!selectionsFor(input.ids, [selection], scopes).length) return false;
      const sdkId = sdkIdOf(input);
      const target = sdkId === undefined ? input.raw : { id: sdkId, raw: input.raw };
      return addsServices([selection], target, catalogue ? { services: catalogue } : {});
    });
    if (!placed) {
      throw invalid(
        'The selected seat, bag or service matches no passenger and segment of the offers, or names nothing that can be booked',
        `ancillaries[${index}]`,
        'not_found'
      );
    }
  });
  let flightOffers = inputs.map((input) =>
    offerToBook(input.raw, selectionsFor(input.ids, selections, scopes), catalogue, sdkIdOf(input))
  );
  if (!idsUnique(flightOffers)) flightOffers = renumberOffers(flightOffers).offers;
  /** Input offer id (SDK and wire spelling) → id in the body. @type {Map<string, string>} */
  const offerIdMap = new Map();
  const remember = (from, to) => {
    if (from !== undefined && !offerIdMap.has(from)) offerIdMap.set(from, to);
  };
  // SDK ids are unambiguous and claim first; a wire id two offers share stays with the first of them
  flightOffers.forEach((offer, index) => {
    for (const alias of inputs[index].ids) remember(alias, String(offer.id));
  });
  flightOffers.forEach((offer, index) => remember(str(inputs[index].raw.id), String(offer.id)));
  flightOffers.forEach((offer) => remember(String(offer.id), String(offer.id)));
  const offerIds = flightOffers.map((offer) => String(offer.id));
  const translateOfferIds = (list) =>
    uniq(
      asList(list)
        .map((id) => offerIdMap.get(String(id)) ?? offerIdMap.get(tail(id) ?? '') ?? tail(id))
        .filter((id) => id !== undefined)
    );

  /** @type {Record<string, unknown>} */
  const data = { type: WIRE_TYPE, flightOffers, travelers };

  // remarks: metadata, GST number, caller's own (naming offers and travelers by the ids the caller holds)
  const remarks = { general: metadataRemarks(o.metadata), airline: [] };
  const invoiceRemark = gstRemark(contact?.gst, offerIds);
  if (invoiceRemark) remarks.general.push(invoiceRemark);
  collectRemarks(o.remarks, remarks, {
    offers: translateOfferIds,
    travelers: translateTravelerIds,
  });
  put(data, 'remarks', finishRemarks(remarks));

  // payment and ticketing
  const forms = toFormOfPayments(o.formOfPayments, 'formOfPayments', translateOfferIds);
  if (forms.length) data.formOfPayments = forms;
  put(data, 'ticketingAgreement', toHoldAgreement(o.ticketingAgreement, o.now));

  // contacts (C‑26 fan‑out: STANDARD + INVOICE; the lead traveler already carries the contact)
  if (contact) {
    /** @type {Record<string, unknown>[]} */
    const contacts = [];
    const lead = sdkTravelers
      ? (travelerInput.find((t) => LEAD_TYPES.has(str(t.type) ?? 'ADT')) ?? travelerInput[0])
      : undefined;
    const standard = toContact(contact, 'standard', lead ? { addressee: lead } : {});
    if (standard && Object.keys(standard).some((k) => k !== 'purpose' && k !== 'addresseeName')) {
      contacts.push(standard);
    }
    if (isObject(contact.gst) && (str(contact.gst.number) || str(contact.gst.company))) {
      const invoice = toContact(contact, 'invoice');
      if (invoice) contacts.push(invoice);
    }
    if (contacts.length) data.contacts = contacts;
  }
  return { data };
}

// ── request: toPatchRequest (§2.9 `trips.requests.*`, post‑booking seats / bags) ────────────────

/** The wire order behind a patch context: a `Booking` (its `raw`), an envelope or the order itself. */
function contextOrder(context) {
  if (!isObject(context)) return {};
  if (isObject(context.raw) && Array.isArray(context.raw.flightOffers)) return context.raw;
  if (isObject(context.data) && Array.isArray(context.data.flightOffers)) return context.data;
  if (Array.isArray(context.offers)) {
    return {
      flightOffers: objects(context.offers).map(rawOf),
      travelers: objects(context.travelers),
    };
  }
  return context;
}

/**
 * Patch entries of one list (`seats`, `bags`, `otherServices`) as `SelectedAncillary`‑like selections,
 * each with the path of the entry it came from (for error reports). A service may be named by a bare
 * string (`otherServices: ['priority_boarding']`).
 * @returns {{ selection: Record<string, unknown>, path: string }[]}
 */
function patchSelections(list, key) {
  /** @type {{ selection: Record<string, unknown>, path: string }[]} */
  const out = [];
  asList(list).forEach((item, index) => {
    const named = key === 'otherServices' && typeof item === 'string' ? str(item) : undefined;
    const entry = named === undefined ? item : { type: named };
    if (!isObject(entry)) return;
    let type = str(entry.type) ?? str(entry.name);
    if (key === 'seats') type = 'seat';
    else if (key === 'bags') type = type === 'cabin_baggage' ? type : 'baggage';
    /** @type {Record<string, unknown>} */
    const selection = {};
    put(selection, 'type', type);
    put(selection, 'passengerId', str(entry.passengerId ?? entry.travelerId));
    put(selection, 'segmentId', str(entry.segmentId));
    put(selection, 'sliceId', str(entry.sliceId));
    put(selection, 'offerId', str(entry.offerId));
    put(selection, 'quantity', num(entry.quantity));
    put(selection, 'detail', str(entry.detail ?? entry.seatNumber ?? entry.number ?? entry.seat));
    put(selection, 'serviceId', str(entry.serviceId));
    out.push({ selection, path: `${key}[${index}]` });
  });
  return out;
}

/** Wire id of the offer an SDK‑scoped segment / slice id sits under (`'ord:1:2'` → `'1'`). */
function offerHint(selection) {
  const explicit = tail(selection.offerId);
  if (explicit !== undefined) return explicit;
  const ref = str(selection.segmentId) ?? str(selection.sliceId);
  const parts = ref ? ref.split(':') : [];
  return parts.length >= 2 ? parts[parts.length - 2] : undefined;
}

/** Skeleton offers (ids only) for selections patched without the order at hand. */
function skeletonOffers(entries) {
  /** @type {Map<string, Map<string, Set<string>>>} */
  const byOffer = new Map();
  entries.forEach(({ selection, path }) => {
    const travelerId = tail(selection.passengerId);
    const segmentId = tail(selection.segmentId);
    if (travelerId === undefined || segmentId === undefined) {
      throw invalid(
        'A seat, bag or service can only be patched without the order when it names its passenger and segment',
        `${path}.${travelerId === undefined ? 'passengerId' : 'segmentId'}`,
        'required'
      );
    }
    const offerId = offerHint(selection) ?? '1';
    if (!byOffer.has(offerId)) byOffer.set(offerId, new Map());
    const travelers = /** @type {Map<string, Set<string>>} */ (byOffer.get(offerId));
    if (!travelers.has(travelerId)) travelers.set(travelerId, new Set());
    /** @type {Set<string>} */ (travelers.get(travelerId)).add(segmentId);
  });
  return [...byOffer].map(([id, travelers]) => ({
    type: 'flight-offer',
    id,
    itineraries: [
      {
        segments: uniq([...travelers.values()].flatMap((set) => [...set])).map((sid) => ({
          id: sid,
        })),
      },
    ],
    travelerPricings: [...travelers].map(([travelerId, segments]) => ({
      travelerId,
      fareDetailsBySegment: [...segments].map((segmentId) => ({ segmentId })),
    })),
  }));
}

/** Whether folding `selections` into `raw` (a raw offer or an `Offer`) puts any additional service on it. */
function addsServices(selections, raw, options = {}) {
  const folded = toAdditionalServices(/** @type {any} */ (selections), raw, options);
  return objects(folded.travelerPricings).some((tp) =>
    fareDetails(tp).some((detail) => isObject(detail.additionalServices))
  );
}

/**
 * Minimal `flightOffers[]` of a PATCH: per offer only the traveler pricings × segments that gain
 * `additionalServices` (as the documented "add seats" example, in schema spelling). Every entry has to
 * land somewhere: one that matches no passenger and segment of the order — or asks for nothing Amadeus
 * can book (a seat without a seat number, a kind without a wire field) — is refused, never dropped.
 * @throws {ValidationError}
 */
function patchOffers(entries, rawOffers) {
  const known = rawOffers.length > 0;
  const offers = known ? rawOffers : skeletonOffers(entries);
  const selections = entries.map((entry) => entry.selection);
  const placed = new Set();
  /** @type {Record<string, unknown>[]} */
  const out = [];
  for (const raw of offers) {
    const id = String(raw.id);
    const segmentIds = rawSegments(raw).map(({ segment }) => String(segment.id));
    const mine = selections.filter((selection) => {
      const hint = offerHint(selection);
      const hinted = hint !== undefined && offers.some((offer) => String(offer.id) === hint);
      if (hinted && hint !== id) return false;
      const segmentId = tail(selection.segmentId);
      return segmentId === undefined || segmentIds.includes(segmentId);
    });
    if (!mine.length) continue;
    for (const selection of mine) if (addsServices([selection], raw)) placed.add(selection);
    const folded = toAdditionalServices(/** @type {any} */ (mine), raw);
    const travelerPricings = [];
    for (const tp of objects(folded.travelerPricings)) {
      const details = fareDetails(tp)
        .filter((detail) => isObject(detail.additionalServices))
        .map((detail) => ({
          segmentId: String(detail.segmentId),
          additionalServices: detail.additionalServices,
        }));
      if (!details.length) continue;
      /** @type {Record<string, unknown>} */
      const entry = { travelerId: String(tp.travelerId) };
      put(entry, 'fareOption', str(tp.fareOption));
      put(entry, 'travelerType', str(tp.travelerType));
      entry.fareDetailsBySegment = details;
      travelerPricings.push(entry);
    }
    if (travelerPricings.length) out.push({ type: 'flight-offer', id, travelerPricings });
  }
  const lost = entries.find((entry) => !placed.has(entry.selection));
  if (lost) {
    throw invalid(
      'The seat, bag or service matches no passenger and segment of the order, or names nothing that can be booked',
      lost.path,
      'not_found'
    );
  }
  return out;
}

/** `StakeholderGender` of the order APIs (C‑24). */
const ORDER_GENDERS = new Set(['MALE', 'FEMALE', 'UNSPECIFIED', 'UNDISCLOSED']);

/** Wire `Name` members out of SDK traveler fields (only those given). */
function patchName(fields) {
  /** @type {Record<string, unknown>} */
  const name = {};
  put(name, 'firstName', str(fields.firstName));
  put(name, 'lastName', str(fields.lastName));
  put(name, 'middleName', str(fields.middleName));
  put(name, 'secondLastName', str(fields.secondLastName));
  return name;
}

/** `travelers[]` of a PATCH: document updates and name corrections merged per traveler id. */
function patchTravelers(documents, name, wireTravelers) {
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();
  /** Ids of the travelers something actually changes on. @type {Set<string>} */
  const changed = new Set();
  const entryFor = (passengerId, path) => {
    const id = tail(passengerId);
    if (id === undefined) throw invalid('The passenger to update is required', path, 'required');
    if (!byId.has(id)) {
      /** @type {Record<string, any>} */
      const entry = { id };
      const current = wireTravelers.find((t) => str(t.id) === id);
      if (current) {
        put(entry, 'dateOfBirth', str(current.dateOfBirth));
        put(entry, 'gender', str(current.gender));
        if (isObject(current.name)) entry.name = { ...current.name };
      }
      byId.set(id, entry);
    }
    return /** @type {Record<string, any>} */ (byId.get(id));
  };

  objects(asList(documents)).forEach((update, index) => {
    const entry = entryFor(
      update.passengerId ?? update.travelerId,
      `documents[${index}].passengerId`
    );
    const converted = objects(update.documents)
      .map((doc) => toIdentityDocument(doc))
      .filter((doc) => doc !== undefined);
    if (!converted.length) return;
    entry.documents = [...(entry.documents ?? []), ...converted];
    changed.add(entry.id);
  });

  if (isObject(name)) {
    const fields = isObject(name.fields) ? name.fields : name;
    const entry = entryFor(name.passengerId ?? name.travelerId, 'name.passengerId');
    const corrections = patchName(fields);
    if (Object.keys(corrections).length) {
      entry.name = { ...(entry.name ?? {}), ...corrections };
      changed.add(entry.id);
    }
    const dob = normalizeDate(fields.dob);
    if (dob) {
      entry.dateOfBirth = dob;
      changed.add(entry.id);
    }
    // only values of the order enum are sent (C‑24): anything else is not a correction Amadeus can take
    const undisclosed =
      str(fields.gender)?.toUpperCase() === 'X' &&
      str(fields.genderDetail)?.toLowerCase() === 'undisclosed';
    const gender = undisclosed ? 'UNDISCLOSED' : toWire(GENDER, str(fields.gender));
    if (gender !== undefined && ORDER_GENDERS.has(gender)) {
      entry.gender = gender;
      changed.add(entry.id);
    }
  }
  return [...byId.values()].filter((entry) => changed.has(entry.id));
}

/**
 * Build a `PATCH /v1/booking/flight-orders/{id}` body (§2.9 `trips.requests.*`, `trips.ancillaries`): a
 * partial `{ data: { type: 'flight-order', … } }` holding only what changes. Amadeus applies it at once
 * and answers with the whole order (no quote, C‑33).
 *
 * - `documents` (`{ passengerId, documents }`, one or several) → `travelers[] { id, documents[] }` through
 *   `toIdentityDocument`; `name` (`{ passengerId, fields }`) → `travelers[] { id, name, dateOfBirth?,
 *   gender? }` (best effort, undocumented on Amadeus; a gender outside MALE / FEMALE / UNSPECIFIED /
 *   UNDISCLOSED is not sent). With the order as `context` the traveler's current name, birth date and
 *   gender are sent along, as in the documented example.
 * - `contact` → `contacts[]`: the STANDARD contact (or the purpose the contact states), plus the INVOICE
 *   contact and the `GSTIN` remark when it carries `gst`.
 * - `seats` / `bags` / `otherServices` (`SelectedAncillary`‑like entries; a seat number may be given as
 *   `detail` or `seatNumber`, a service as a bare name) → minimal `flightOffers[] { type, id,
 *   travelerPricings[] { travelerId, fareDetailsBySegment[] { segmentId, additionalServices } } }` built
 *   with `toAdditionalServices`, in schema spelling (`chargeableSeat { number }`). With the order as
 *   `context` an entry may address a whole slice or trip and `fareOption` / `travelerType` are copied so
 *   the body validates; without it every entry must name its passenger and segment (the offer id is
 *   read from the scoped segment id, else `'1'`). An entry that lands on no passenger × segment, or
 *   asks for nothing bookable, is refused — the issue path names it (`seats[1]`) — rather than dropped.
 * - `remarks` → `remarks { general[], airline[] }` (free text, split at 200 characters).
 *
 * `context` is the booking being changed: a `Booking` (its `raw` order), a wire order / envelope, or
 * `{ offers, travelers }`.
 * @param {OrderChanges} changes
 * @param {Booking|Record<string, unknown>} [context]
 * @returns {{ data: Record<string, unknown> }}
 * @throws {ValidationError} when an entry cannot be located (no passenger, no segment, nothing matching)
 *   or names nothing that can be booked
 */
export function toPatchRequest(changes, context) {
  const c = isObject(changes) ? changes : {};
  const order = contextOrder(context);
  const rawOffers = objects(order.flightOffers)
    .map(rawOf)
    .filter((offer) => isObject(offer));
  /** @type {Record<string, unknown>} */
  const data = { type: WIRE_TYPE };

  const selections = [
    ...patchSelections(c.seats, 'seats'),
    ...patchSelections(c.bags, 'bags'),
    ...patchSelections(c.otherServices, 'otherServices'),
  ];
  if (selections.length) data.flightOffers = patchOffers(selections, rawOffers);

  const travelers = patchTravelers(c.documents, c.name, objects(order.travelers));
  if (travelers.length) data.travelers = travelers;

  const remarks = { general: [], airline: [] };
  if (isObject(c.contact)) {
    /** @type {Record<string, unknown>[]} */
    const contacts = [];
    const standard = toContact(
      /** @type {Contact} */ (c.contact),
      str(c.contact.purpose) ?? 'standard'
    );
    if (standard && Object.keys(standard).some((k) => k !== 'purpose')) contacts.push(standard);
    if (isObject(c.contact.gst) && (str(c.contact.gst.number) || str(c.contact.gst.company))) {
      const invoice = toContact(/** @type {Contact} */ (c.contact), 'invoice');
      // a contact patched as the INVOICE contact already is the invoice contact
      if (invoice && !contacts.some((entry) => entry.purpose === 'INVOICE')) contacts.push(invoice);
      const invoiceRemark = gstRemark(
        c.contact.gst,
        rawOffers.map((offer) => String(offer.id))
      );
      if (invoiceRemark) remarks.general.push(invoiceRemark);
    }
    if (contacts.length) data.contacts = contacts;
  }
  collectRemarks(c.remarks, remarks);
  put(data, 'remarks', finishRemarks(remarks));
  return { data };
}

/**
 * Body of `POST /v1/booking/flight-orders/{id}/issuance` (§2.7 `booking.finalize`, C‑29, C‑30): `{ data:
 * { formOfPayments } }` from method names (`'cash'`, `'account'`, …), `{ method }` entries or wire forms
 * of payment without card data; `undefined` (no body — it is optional for GDS content) when none is
 * given. The translation of what the customer paid with happens server side; the SDK call is a trigger.
 * @param {(string|Record<string, unknown>)[]|string|Record<string, unknown>|null} [formOfPayments]
 * @returns {{ data: { formOfPayments: Record<string, unknown>[] } }|undefined}
 * @throws {ValidationError} when card data is passed, or more than six forms of payment
 */
export function toIssuanceRequest(formOfPayments) {
  const forms = toFormOfPayments(formOfPayments, 'formOfPayments', wireIds);
  return forms.length ? { data: { formOfPayments: forms } } : undefined;
}

// ── response: fromFlightOrder (§3.12) ───────────────────────────────────────────────────────────

/** Whether a value looks like a wire `FlightOrder`. */
function looksLikeOrder(v) {
  return isObject(v) && (v.type === WIRE_TYPE || Array.isArray(v.flightOffers));
}

/**
 * The envelope and the order of any accepted input: `Success_Booking` (`{ data, dictionaries, included,
 * warnings, meta }`), the by‑reference envelope (`data` an array), the unwrapped `HttpResponse` whose
 * `raw` is the envelope, a bare order or a bare array of orders.
 */
function unwrapOrder(envelope, reference) {
  /** @type {Record<string, any>} */
  let env = {};
  if (Array.isArray(envelope)) env = { data: envelope };
  else if (isObject(envelope)) {
    if (isObject(envelope.raw) && 'data' in envelope.raw && !looksLikeOrder(envelope)) {
      env = envelope.raw;
    } else if (looksLikeOrder(envelope)) env = { data: envelope };
    else env = envelope;
  }
  const data = env.data;
  /** @type {Record<string, any>|undefined} */
  let order;
  if (Array.isArray(data)) {
    order = reference ? selectOrderByReference(data, reference) : data.find(isObject);
  } else if (isObject(data)) order = data;
  return { env, order };
}

/** `PaxCounts` out of the traveler pricings (each traveler once). */
function paxCounts(travelerPricings) {
  /** @type {PaxCounts} */
  const counts = { adults: 0, children: 0, infants: 0 };
  const seen = new Set();
  for (const tp of travelerPricings) {
    const id = str(tp.travelerId);
    if (id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    switch (code(tp.travelerType)) {
      case 'CHILD':
        counts.children++;
        break;
      case 'HELD_INFANT':
        counts.infants++;
        break;
      case 'SEATED_INFANT':
        counts.infantsSeated = (counts.infantsSeated ?? 0) + 1;
        break;
      case 'YOUNG':
        counts.youth = (counts.youth ?? 0) + 1;
        break;
      case 'SENIOR':
        counts.seniors = (counts.seniors ?? 0) + 1;
        break;
      default:
        counts.adults++;
    }
  }
  return counts;
}

/** Billed grand total of a raw offer (`billedPrice`, in the billing currency); `undefined` without one. */
function billedTotal(raw) {
  const billed = isObject(raw.billedPrice) ? raw.billedPrice : undefined;
  const price = isObject(raw.price) ? raw.price : {};
  if (!billed || (billed.grandTotal ?? billed.total) === undefined) return undefined;
  const currency = str(billed.currency) ?? str(price.billingCurrency) ?? str(price.currency);
  return stripFlags(toMoney(billed.grandTotal ?? billed.total, currency));
}

/** Priced grand total of a raw offer: `price.grandTotal` (`total`) in `price.currency`. */
function pricedTotal(raw) {
  const price = isObject(raw.price) ? raw.price : {};
  return stripFlags(toMoney(price.grandTotal ?? price.total, price));
}

/** Grand total of a raw offer: the billed figure when one is given, else `grandTotal` (`total`). */
function offerTotal(raw) {
  return billedTotal(raw) ?? pricedTotal(raw);
}

/**
 * Totals of the offers of one order, all in one currency so they can be added up: the billed figures
 * when every offer has one in the same currency, the mixed reading (billed where given) when that
 * happens to agree, else the priced `grandTotal`s — a sum must never quietly leave an offer out because
 * only some offers were billed in another currency. Offers without any figure stay `undefined`.
 * @param {Record<string, any>[]} rawOffers
 * @returns {(Money|undefined)[]}
 */
function orderTotals(rawOffers) {
  const sameCurrency = (list) => {
    const known = list.filter((m) => m !== undefined);
    return known.every((m) => m.currency === known[0].currency);
  };
  const mixed = rawOffers.map(offerTotal);
  if (sameCurrency(mixed)) return mixed;
  const priced = rawOffers.map(pricedTotal);
  return sameCurrency(priced) ? priced : mixed;
}

/** `10 KG`, `2 bags`, … out of a wire bag entry. */
function bagLabel(bag) {
  const weight = num(bag.weight);
  const quantity = num(bag.quantity);
  const weightText = weight !== undefined ? `${weight} ${code(bag.weightUnit) ?? 'KG'}` : undefined;
  if (quantity !== undefined && quantity > 0 && weightText) return `${quantity} × ${weightText}`;
  if (weightText) return weightText;
  if (quantity !== undefined && quantity > 0)
    return `${quantity} ${quantity === 1 ? 'bag' : 'bags'}`;
  return undefined;
}

/**
 * The ancillaries booked on the order, read from `fareDetailsBySegment[].additionalServices`: one
 * selection per traveler and seat / service per segment (the seat from `chargeableSeat.number`, else
 * `chargeableSeatNumber` — the only spelling of the by‑reference API), and one per traveler and
 * chargeable bag for the segments the bag covers (per slice when the catalogue says it is bookable by
 * itinerary). A bag's `quantity` counts selected units: the wire pieces divided by the pieces of the
 * catalogue option, the inverse of `toAdditionalServices`. `price` is the catalogue price of
 * `included.bags` × quantity when the envelope carries it, else zero — the amounts are part of the
 * order total either way.
 * @returns {SelectedAncillary[]}
 */
function bookedAncillaries(rawOffers, offers, included) {
  const catalogue = isObject(included) && isObject(included.bags) ? included.bags : {};
  /** @type {SelectedAncillary[]} */
  const out = [];
  rawOffers.forEach((raw, index) => {
    const offerId = offers[index].id;
    const currency = isObject(raw.price) ? str(raw.price.currency) : undefined;
    const segments = rawSegments(raw);
    const sliceOf = new Map(
      segments.map(({ itinerary, segment }) => [String(segment.id), itinerary])
    );
    /** @type {Map<string, { selection: SelectedAncillary, segments: string[], slice: number|undefined }>} */
    const bags = new Map();
    for (const tp of objects(raw.travelerPricings)) {
      const passengerId = str(tp.travelerId);
      for (const detail of fareDetails(tp)) {
        const services = detail.additionalServices;
        if (!isObject(services)) continue;
        const wireSegment = String(detail.segmentId);
        const segmentId = scopeId(offerId, wireSegment);
        const base = `${segmentId}:${passengerId ?? ''}`;
        for (const [key, type] of [
          ['chargeableCheckedBags', 'baggage'],
          ['chargeableCabinBags', 'cabin_baggage'],
        ]) {
          const bag = services[key];
          if (!isObject(bag)) continue;
          const serviceId = str(bag.id) ?? type;
          const entry = own(catalogue, serviceId);
          const perSlice = isObject(entry) && entry.bookableByItinerary === true;
          const slice = perSlice ? sliceOf.get(wireSegment) : undefined;
          // the wire counts pieces; a catalogue option of several pieces is one selected unit
          const pieces = Math.max(1, Math.trunc(num(bag.quantity) ?? 1));
          const groupKey = [passengerId, type, serviceId, slice ?? '*', pieces].join('|');
          const existing = bags.get(groupKey);
          if (existing) {
            existing.segments.push(wireSegment);
            continue;
          }
          const perUnit = isObject(entry) ? Math.trunc(num(entry.quantity) ?? 1) : 1;
          const quantity = perUnit > 1 && pieces % perUnit === 0 ? pieces / perUnit : pieces;
          const unit = isObject(entry?.price)
            ? stripFlags(toMoney(entry.price.amount, entry.price))
            : undefined;
          let price = zeroMoney(unit?.currency ?? currency);
          if (unit) {
            try {
              price = multiplyMoney(unit, quantity);
            } catch {
              price = unit;
            }
          }
          /** @type {SelectedAncillary} */
          const selection = {
            id: scopeId(offerId, `${type}:${serviceId}:${passengerId ?? ''}:${slice ?? 'all'}`),
            serviceId,
            type,
            quantity,
            price,
          };
          put(selection, 'passengerId', passengerId);
          put(selection, 'detail', bagLabel(bag));
          bags.set(groupKey, { selection, segments: [wireSegment], slice });
        }
        const seatNumber = seatNumberOf(services);
        if (isObject(services.chargeableSeat) || seatNumber !== undefined) {
          /** @type {SelectedAncillary} */
          const seat = {
            id: `${base}:seat`,
            serviceId: str(services.chargeableSeat?.id) ?? 'seat',
            type: 'seat',
            segmentId,
            quantity: 1,
            price: zeroMoney(currency),
          };
          put(seat, 'passengerId', passengerId);
          put(seat, 'detail', seatNumber);
          out.push(seat);
        }
        for (const name of asList(services.otherServices)) {
          const wire = str(name);
          if (!wire) continue;
          /** @type {SelectedAncillary} */
          const service = {
            id: `${base}:${wire.toLowerCase()}`,
            serviceId: wire,
            type: fromWire(SERVICE_NAME, wire) ?? 'other',
            segmentId,
            quantity: 1,
            price: zeroMoney(currency),
          };
          put(service, 'passengerId', passengerId);
          out.push(service);
        }
      }
    }
    const ids = new Set();
    for (const { selection, segments: covered, slice } of bags.values()) {
      // a bag is located as precisely as it is booked: one segment, one slice, else the whole offer
      const within = uniq(covered.map((id) => sliceOf.get(id)));
      if (covered.length === 1) selection.segmentId = scopeId(offerId, covered[0]);
      else if (slice !== undefined) selection.sliceId = scopeId(offerId, slice);
      else if (within.length === 1 && within[0] !== undefined) {
        selection.sliceId = scopeId(offerId, within[0]);
      }
      // the same bag booked in another quantity on other segments is a selection of its own
      if (ids.has(selection.id)) selection.id = `${selection.id}:${covered[0]}`;
      ids.add(selection.id);
      out.push(selection);
    }
  });
  return out;
}

/**
 * `Success_Booking` → `Booking` (§3.12, C‑26, C‑28 … C‑30, C‑32); shared by create 201, management GET
 * (also after PATCH), issuance 200 and the by‑reference lookup, whose `data` is an array: the first
 * order is taken, or the one holding `ctx.reference` (`selectOrderByReference`). Accepted too: the
 * unwrapped `HttpResponse` whose `raw` is the envelope, and a bare order. No order gives `undefined`.
 *
 * - `id` ← `id`; `reference` ← the facade's (`data.reference` / `meta.reference`), else
 *   `ctx.bookingReference`, else the PNR; `type: 'flight'`; `pnr`, `airlineLocators`, `records` ←
 *   `fromAssociatedRecords`; `createdAt` ← the first record's `creationDate` (office‑local).
 * - `status` ← `ctx.status` / `meta.status` (any letter case) when the facade overrides it, else
 *   `deriveStatus`.
 * - `tickets` ← `fromTickets` (e‑tickets, segment ids scoped like the segments), `emds` ← EMD / MCO
 *   documents, `documents` ← one `{ type: 'eticket', label, available: status === 'issued' }` per ticket.
 * - `itinerary` ← `{ id: order id, status: 'booked', offers: flightOffers through fromFlightOffer (ids
 *   scoped under `ctx.sessionId` or the order id), passengers, slots (one per traveler pricing), price
 *   (summed over the offers), ancillaries (booked seats / bags / services), travelers, contact }`.
 * - `travelers` ← `fromTravelerRecord`; `contact` ← `fromContacts` (GST from the INVOICE contact + remark).
 * - `payment` ← `total` = Σ `grandTotal` (the billed figures when they add up in one currency; offers
 *   priced in another currency than the first cannot be added and are left out); `paid` =
 *   `total` once a ticket is issued or the status says ticketed, else zero (the OTA ledger is
 *   authoritative); `due` the rest; `dueBy` ← the hold deadline while unpaid; on a cancelled, refunded,
 *   expired or failed booking nothing is due any more (and there is no `dueBy`); `methods` ←
 *   `fromFormOfPayments` (redacted).
 * - `holdExpiresAt` ← `fromTicketingAgreement` (else `automatedProcess[DELAYED]`) while nothing is
 *   ticketed; `localTimeOnly: true` when office stamps carry no offset (`ctx.officeTz` unknown, C‑1).
 * - `availableActions: []`, `protections: []` (facade policy / products), `warnings` ← the envelope's
 *   `warnings[]` verbatim, `source` ← the first offer's, `metadata` ← `{ queuingOfficeId, ownerOfficeId,
 *   remarks, automatedProcess, commissions, formOfIdentifications, warnings, raw }`.
 * - `raw` ← the order — with card numbers masked and security codes and 3‑D Secure proofs removed should
 *   the backend have echoed them (C‑29); the input itself is never touched.
 * @param {Record<string, unknown>|Record<string, unknown>[]|null|undefined} envelope
 * @param {OrderContext} [ctx]
 * @returns {(Booking & { raw: Record<string, unknown>, localTimeOnly?: true })|undefined}
 */
export function fromFlightOrder(envelope, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  const { env, order: wireOrder } = unwrapOrder(envelope, str(c.reference));
  if (!isObject(wireOrder)) return undefined;
  const order = redactOrder(wireOrder);
  const meta = isObject(env.meta) ? env.meta : {};
  const dictionaries = isObject(env.dictionaries) ? env.dictionaries : c.dictionaries;
  const id = str(order.id) ?? '';
  const scope = str(c.sessionId) ?? (id || undefined);
  const officeTz = c.officeTz;
  const officeId = str(order.ownerOfficeId) ?? str(order.queuingOfficeId);

  const rawOffers = objects(order.flightOffers);
  /** @type {Record<string, unknown>} */
  const offerCtx = {};
  put(offerCtx, 'sessionId', scope);
  put(offerCtx, 'dictionaries', dictionaries);
  put(offerCtx, 'places', c.places);
  put(offerCtx, 'tz', c.tz);
  const offers = rawOffers.map((fo) => fromFlightOffer(fo, offerCtx));
  /** @type {Map<string, string>} */
  const segmentIds = new Map();
  rawOffers.forEach((raw, index) => {
    for (const { segment } of rawSegments(raw)) {
      const wire = str(segment.id);
      if (wire !== undefined && !segmentIds.has(wire)) {
        segmentIds.set(wire, scopeId(offers[index].id, wire));
      }
    }
  });

  const travelerPricings = rawOffers.flatMap((fo) => objects(fo.travelerPricings));
  const travelers = objects(order.travelers).map((t) => fromTravelerRecord(t, travelerPricings));
  const contact = fromContacts(order.contacts, order.travelers, order.remarks, {
    dialCodeFor: c.dialCodeFor,
  });
  const locators = fromAssociatedRecords(order.associatedRecords, offers, { officeTz, officeId });
  const createdAt = locators.records.find((r) => r.createdAt !== undefined)?.createdAt ?? '';
  const hold = holdTermsOf(order, officeTz);
  const warnings = /** @type {Issue[]} */ (objects(env.warnings));

  const override = [c.status, meta.status, order.status]
    .map((s) => str(s)?.toLowerCase())
    .find((s) => s !== undefined && BOOKING_STATUSES.has(s));
  const status = /** @type {BookingStatus} */ (
    override ?? deriveStatus(order, { now: c.now, officeTz, pending: c.pending })
  );

  const documentsOnFile = fromTickets(order.tickets, { types: 'all', segmentIds });
  const tickets = documentsOnFile.filter((t) => t.type === 'eticket' || t.type === 'pticket');
  const emds = documentsOnFile.filter((t) => t.type !== 'eticket' && t.type !== 'pticket');
  const issued = tickets.some((t) => (t.status ?? 'issued') === 'issued');
  // paid: a ticket is issued, or the facade says so; nothing is owed on a booking nobody travels on
  const paid = issued || status === 'ticketed' || status === 'partially_ticketed';
  const dead = DEAD_STATUSES.has(status);

  const totals = orderTotals(rawOffers);
  /** @type {Record<string, Money>} */
  const offerTotals = {};
  rawOffers.forEach((raw, index) => {
    if (totals[index] && str(raw.id) !== undefined) put(offerTotals, str(raw.id), totals[index]);
  });
  const total = sumMoney(totals) ?? zeroMoney(undefined);
  const zero = zeroMoney(total.currency);
  /** @type {PaymentSummary} */
  const payment = {
    total,
    paid: paid ? { ...total } : zero,
    due: paid || dead ? zero : { ...total },
    methods: /** @type {PaymentSummary['methods']} */ (
      fromFormOfPayments(order.formOfPayments, { total, offerTotals })
    ),
  };
  const holdExpiresAt = issued ? undefined : hold.holdExpiresAt;
  if (!paid && !dead) put(payment, 'dueBy', holdExpiresAt);

  let price;
  try {
    price = combineOffers(offers, offerCtx)?.price;
  } catch {
    price = offers[0]?.price;
  }
  price ??= { total: { ...total }, base: zero, taxes: zero, fees: zero, perPax: zero };

  /** @type {Record<string, any>} */
  const itinerary = {
    id,
    status: 'booked',
    offers,
    passengers: paxCounts(travelerPricings),
    slots: pricingSlots(rawOffers).map((slot) => ({ ...slot, travelerId: slot.id })),
    price,
    ancillaries: bookedAncillaries(rawOffers, offers, env.included),
    travelers,
    contact,
    expiresAt: '',
    createdAt,
  };

  /** @type {Record<string, unknown>} */
  const metadata = {};
  put(metadata, 'queuingOfficeId', str(order.queuingOfficeId));
  put(metadata, 'ownerOfficeId', str(order.ownerOfficeId));
  put(metadata, 'remarks', isObject(order.remarks) ? order.remarks : undefined);
  for (const key of ['automatedProcess', 'commissions', 'formOfIdentifications']) {
    if (Array.isArray(order[key]) && order[key].length) metadata[key] = order[key];
  }
  if (warnings.length) metadata.warnings = warnings;
  metadata.raw = order;

  /** @type {Record<string, any>} */
  const booking = {
    id,
    reference:
      str(order.reference) ?? str(meta.reference) ?? str(c.bookingReference) ?? locators.pnr ?? id,
    type: 'flight',
    status,
  };
  put(booking, 'pnr', locators.pnr);
  booking.airlineLocators = locators.airlineLocators;
  booking.tickets = tickets;
  booking.itinerary = itinerary;
  booking.travelers = travelers;
  booking.contact = contact;
  booking.payment = payment;
  put(booking, 'holdExpiresAt', holdExpiresAt);
  booking.createdAt = createdAt;
  booking.documents = tickets.map((ticket) => ({
    type: 'eticket',
    label: ticket.number ? `E-ticket ${ticket.number}` : 'E-ticket',
    available: (ticket.status ?? 'issued') === 'issued',
    passengerId: ticket.passengerId,
    number: ticket.number,
  }));
  booking.availableActions = [];
  booking.protections = [];
  booking.metadata = metadata;
  booking.records = locators.records;
  if (emds.length) booking.emds = emds;
  if (warnings.length) booking.warnings = warnings;
  put(booking, 'source', str(rawOffers[0]?.source));
  const stamps = [createdAt, holdExpiresAt].filter((s) => typeof s === 'string' && s !== '');
  if (stamps.some((s) => instantOf(s)?.exact !== true)) booking.localTimeOnly = true;
  booking.raw = order;
  return /** @type {Booking & { raw: Record<string, unknown>, localTimeOnly?: true }} */ (booking);
}

// ── fare rules of an order: changes and refunds (§2.9, §3.14) ───────────────────────────────────

const CHANGE_CATEGORIES = new Set(['REBOOK', 'EXCHANGE', 'REISSUE', 'REVALIDATION']);
const REFUND_CATEGORIES = new Set(['REFUND', 'CANCELLATION']);

/**
 * Every `{ fareRules, offer, sdkId }` set reachable from the input of the fare‑rule readers: a
 * `FareRules` object (paired with `ctx.offers[i]`), a list of them, a raw `FlightOffer` / `Offer`, a
 * list of offers, a wire order, an envelope or a `Booking`. `offer` is always the raw `FlightOffer`,
 * `sdkId` the id of the `Offer` it came wrapped in. Offers without `fareRules` are kept (their slices
 * still have to be listed). `orderId` is the id of the order met on the way.
 */
function ruleSets(input, ctx) {
  /** SDK id of an `Offer` (the wire object it wraps has none). */
  const sdkIdOf = (offer) =>
    isObject(offer) && rawOf(offer) !== offer ? str(offer.id) : undefined;
  const known = objects(ctx.offers ?? (isObject(ctx.offer) ? [ctx.offer] : undefined));
  /** @type {{ fareRules: Record<string, any>|undefined, offer: Record<string, any>|undefined, sdkId: string|undefined }[]} */
  const sets = [];
  let orderId;
  const visit = (node, index) => {
    if (Array.isArray(node)) {
      node.forEach((entry, i) => visit(entry, i));
      return;
    }
    if (!isObject(node)) return;
    if (Array.isArray(node.rules)) {
      const offer = known[index ?? 0];
      sets.push({ fareRules: node, offer: rawOf(offer), sdkId: sdkIdOf(offer) });
      return;
    }
    const raw = rawOf(node);
    if (isObject(raw) && (Array.isArray(raw.itineraries) || isObject(raw.fareRules))) {
      sets.push({
        fareRules: isObject(raw.fareRules) ? raw.fareRules : undefined,
        offer: raw,
        sdkId: sdkIdOf(node),
      });
      return;
    }
    if (Array.isArray(node.flightOffers)) {
      orderId ??= str(node.id);
      visit(node.flightOffers);
      return;
    }
    if (isObject(node.raw) && Array.isArray(node.raw.flightOffers)) {
      // a `Booking`: its converted offers know the ids its slices were given
      const converted = objects(node.itinerary?.offers);
      const aligned =
        converted.length === node.raw.flightOffers.length &&
        converted.every((offer) => sdkIdOf(offer) !== undefined);
      if (aligned) {
        orderId ??= str(node.raw.id) ?? str(node.id);
        visit(converted);
      } else visit(node.raw);
      return;
    }
    if (node.data !== undefined) visit(node.data);
  };
  visit(input, undefined);
  return { sets, orderId };
}

/** Rules of a `FareRules` object in the given categories. */
function rulesIn(fareRules, categories) {
  return objects(fareRules?.rules).filter((rule) => categories.has(code(rule.category) ?? ''));
}

/** Whether a rule applies to any of `ids` (`applicability[key]` absent or empty = applies to all). */
function appliesTo(rule, key, ids) {
  const list = isObject(rule.applicability) ? rule.applicability[key] : undefined;
  if (!Array.isArray(list) || list.length === 0) return true;
  return list.map(String).some((id) => ids.includes(id));
}

/** Texts of `descriptions[]`. */
function descriptionsOf(rule) {
  return objects(rule.descriptions)
    .map((d) => str(d.text))
    .filter((text) => text !== undefined);
}

/**
 * Order fare rules of `GET …?fareRules=rebooks` → `ChangeOptions` (§2.9 `trips.changes.options`, §3.14;
 * partial: Amadeus has no deadlines). The `Extended_TermAndCondition`s of category REBOOK / EXCHANGE /
 * REISSUE / REVALIDATION are grouped by itinerary: a slice is `changeable` when a rule that is not
 * `notApplicable` applies to one of its segments (`applicability.segmentIds`, absent = all); its
 * `penalty` is the largest `maxPenaltyAmount` of those rules in `fareRules.currency` (zero when the
 * change is free, absent when chargeable but unquantified); `rebookConditions` unites
 * `reshopValidatingAirlineCodes` and keeps the first `waiverCode`. `passengers[]` lists every traveler
 * of the offers with whether a permitting rule names them (`applicability.travelerIds`); `notes` are the
 * rule descriptions. The input may be a `FareRules` object (pass its offer as `ctx.offers`), a
 * `FlightOffer` / `Offer`, a list of those, a wire order / envelope or a `Booking`. Slice ids are those
 * of the offer's slices: under the SDK id of an `Offer` (a `Booking`'s offers included), else scoped like
 * `fromFlightOrder` does (`ctx.sessionId`, else `ctx.bookingId`, else the order id). The input stays on
 * `raw` (card data in refund previews masked, as on `Booking.raw`).
 * @param {unknown} fareRules
 * @param {{ sessionId?: string, bookingId?: string, offers?: (Record<string, unknown>|Offer)[], offer?: Record<string, unknown>|Offer }} [ctx]
 * @returns {ChangeOptions & { raw: unknown }}
 */
export function fromRebookRules(fareRules, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  const input = redactAny(fareRules);
  const { sets, orderId } = ruleSets(input, c);
  const scope = str(c.sessionId) ?? str(c.bookingId) ?? orderId;
  /** @type {ChangeOptions['slices']} */
  const slices = [];
  /** @type {Map<string, boolean>} */
  const passengers = new Map();
  /** @type {string[]} */
  const notes = [];

  sets.forEach(({ fareRules: rulesObject, offer, sdkId }, index) => {
    const rules = rulesIn(rulesObject, CHANGE_CATEGORIES);
    const permitting = rules.filter((rule) => rule.notApplicable !== true);
    const currency = str(rulesObject?.currency) ?? str(offer?.price?.currency);
    const offerId = sdkId ?? scopeId(scope, str(offer?.id) ?? String(index + 1));
    const itineraries = offer ? objects(offer.itineraries) : [];
    const groups = itineraries.length
      ? itineraries.map((it) => objects(it.segments).map((s) => String(s.id)))
      : [undefined];
    groups.forEach((segmentIds, sliceIndex) => {
      const applicable = segmentIds
        ? permitting.filter((rule) => appliesTo(rule, 'segmentIds', segmentIds))
        : permitting;
      /** @type {ChangeOptions['slices'][number]} */
      const slice = { sliceId: scopeId(offerId, sliceIndex), changeable: applicable.length > 0 };
      const amounts = applicable
        .filter((rule) => rule.isChargeable !== false)
        .map((rule) => stripFlags(toMoney(rule.maxPenaltyAmount, currency)))
        .filter((m) => m !== undefined);
      let penalty;
      for (const amount of amounts) {
        try {
          if (!penalty || compareMoney(amount, penalty) > 0) penalty = amount;
        } catch {
          penalty ??= amount;
        }
      }
      if (
        !penalty &&
        applicable.length &&
        applicable.every((rule) => rule.isChargeable === false)
      ) {
        penalty = zeroMoney(currency);
      }
      put(slice, 'penalty', penalty);
      const conditions = applicable.map((rule) => rule.rebookConditions).filter(isObject);
      if (conditions.length) {
        /** @type {NonNullable<ChangeOptions['slices'][number]['rebookConditions']>} */
        const rebookConditions = {};
        const airlines = uniq(
          conditions.flatMap((cond) => asList(cond.reshopValidatingAirlineCodes).map(String))
        );
        if (airlines.length) rebookConditions.reshopValidatingAirlineCodes = airlines;
        put(
          rebookConditions,
          'waiverCode',
          conditions.map((cond) => str(cond.waiverCode)).find(Boolean)
        );
        if (Object.keys(rebookConditions).length) slice.rebookConditions = rebookConditions;
      }
      slices.push(slice);
    });

    const travelerIds = uniq([
      ...objects(offer?.travelerPricings).map((tp) => str(tp.travelerId)),
      ...rules.flatMap((rule) =>
        asList(isObject(rule.applicability) ? rule.applicability.travelerIds : undefined).map(
          String
        )
      ),
    ]).filter((id) => id !== undefined);
    for (const travelerId of travelerIds) {
      const allowed = permitting.some((rule) => appliesTo(rule, 'travelerIds', [travelerId]));
      passengers.set(travelerId, passengers.get(travelerId) === true || allowed);
    }
    for (const rule of rules) notes.push(...descriptionsOf(rule));
  });

  return {
    changeable: slices.some((slice) => slice.changeable),
    slices,
    passengers: [...passengers].map(([passengerId, changeable]) => ({ passengerId, changeable })),
    notes: uniq(notes),
    raw: input,
  };
}

/** Members of `TicketRefund` that are `ElementaryPrice`s. */
const REFUND_FIELDS = Object.freeze([
  'farePaid',
  'fareUsed',
  'fareRefund',
  'totalRefund',
  'cancellationPenalty',
  'totalTax',
]);

/**
 * Order fare rules of `GET …?fareRules=refunds` → `CancelQuote` for the **whole order** (§2.9
 * `trips.cancellation.quote`, §3.14; partial: scope, protection cover, ETA and void eligibility are the
 * OTA's). Every REFUND / CANCELLATION rule's `refundingPreview` (`TicketRefund`, `ElementaryPrice`s with
 * `currencyCode`, a trailing `'A'` stripped) is added up as it is given — one preview per rule, taken
 * as the refund of the travelers the rule names: `refund` ← Σ `totalRefund`, `penalty` ← Σ
 * `cancellationPenalty`, `breakdown` ← Σ `farePaid` / `fareUsed` / `fareRefund` / `totalTax`,
 * `nonRefundable` ← `farePaid + totalTax − refund − penalty` (never negative), `refundMethods:
 * ['original']` when a preview names `paymentDetails`. Rules that are all `notApplicable` give a zero
 * refund with the order total as `nonRefundable`; refund rules without any preview — or no refund rule
 * at all — give `undefined` (nothing to quote from). `id` ← `ctx.id` (else `<bookingId>:cancel`),
 * `bookingId` ← `ctx.bookingId` or the order id, `scope: {}`, `voidEligible: false`, `expiresAt` ←
 * `ctx.expiresAt` (else `''`); the input stays on `raw`, with any card data of `paymentDetails` masked
 * (C‑29). Inputs as for `fromRebookRules`.
 * @param {unknown} fareRules
 * @param {{ id?: string, bookingId?: string, expiresAt?: DateTime, offers?: (Record<string, unknown>|Offer)[], offer?: Record<string, unknown>|Offer }} [ctx]
 * @returns {(CancelQuote & { raw: unknown })|undefined}
 * @throws {ValidationError} when the figures of the previews are in different currencies
 */
export function fromRefundPreview(fareRules, ctx = {}) {
  const c = isObject(ctx) ? ctx : {};
  const input = redactAny(fareRules);
  const { sets, orderId } = ruleSets(input, c);
  const rules = sets.flatMap(({ fareRules: rulesObject }) =>
    rulesIn(rulesObject, REFUND_CATEGORIES).map((rule) => ({
      rule,
      currency: str(rulesObject?.currency),
    }))
  );
  if (!rules.length) return undefined;
  const previews = rules.filter(({ rule }) => isObject(rule.refundingPreview));
  const refundable = rules.some(({ rule }) => rule.notApplicable !== true);
  if (!previews.length && refundable) return undefined;

  /** @type {Record<string, Money|undefined>} */
  const sums = {};
  // one currency for the whole quote: the figures are subtracted from one another below
  let currency;
  for (const { rule, currency: ruleCurrency } of previews) {
    for (const field of REFUND_FIELDS) {
      const price = rule.refundingPreview[field];
      if (!isObject(price)) continue;
      const amount = stripFlags(toMoney(price.amount, str(price.currencyCode) ?? ruleCurrency));
      if (!amount) continue;
      currency ??= amount.currency;
      if (amount.currency !== currency) {
        throw invalid(
          'Refund previews in different currencies cannot be added up',
          `fareRules.rules.refundingPreview.${field}`,
          'currency_mismatch',
          { expected: currency, actual: amount.currency }
        );
      }
      if (!sums[field]) {
        sums[field] = amount;
        continue;
      }
      try {
        sums[field] = addMoney(/** @type {Money} */ (sums[field]), amount);
      } catch {
        /* an amount that is not a decimal adds nothing */
      }
    }
  }
  currency ??= rules.map((r) => r.currency).find(Boolean);
  const zero = zeroMoney(currency);
  const pick = (field) => sums[field] ?? zero;
  const refund = pick('totalRefund');
  const penalty = pick('cancellationPenalty');
  let nonRefundable;
  if (previews.length) {
    try {
      const rest = subtractMoney(
        subtractMoney(addMoney(pick('farePaid'), pick('totalTax')), refund),
        penalty
      );
      nonRefundable = compareMoney(rest, zero) > 0 ? rest : zero;
    } catch {
      nonRefundable = zero;
    }
  } else {
    nonRefundable =
      sumMoney(sets.map(({ offer }) => (offer ? offerTotal(offer) : undefined))) ?? zero;
  }

  const bookingId = str(c.bookingId) ?? orderId ?? '';
  /** @type {CancelQuote & { raw: unknown }} */
  const quote = {
    id: str(c.id) ?? scopeId(bookingId || undefined, 'cancel'),
    bookingId,
    scope: {},
    refund,
    penalty,
    nonRefundable,
    refundMethods: previews.some(
      ({ rule }) => objects(rule.refundingPreview.paymentDetails).length > 0
    )
      ? ['original']
      : [],
    voidEligible: false,
    expiresAt: str(c.expiresAt) ?? '',
    raw: input,
  };
  if (previews.length) {
    quote.breakdown = {
      farePaid: pick('farePaid'),
      fareUsed: pick('fareUsed'),
      fareRefund: pick('fareRefund'),
      totalTax: pick('totalTax'),
    };
  }
  return quote;
}

// ── trips (§2.9 `trips.get`, §3.12 `Trip.*`) ────────────────────────────────────────────────────

/** Whether a booked segment is one the customer flies (`PASSIVE` / `GHOST` / `STAFF` are not). */
function isActiveSegment(segment) {
  return segment.segmentType === undefined || segment.segmentType === 'active';
}

/**
 * `Booking` → `Trip` (§2.9 `trips.get`, §3.12): the booking plus
 *
 * - `phase`: `'cancelled'` when the booking is cancelled / refunded / expired / failed or every segment
 *   is cancelled; `'past'` when every remaining segment is flown (`isFlown`) or has certainly landed
 *   before `now` (a timestamp without UTC offset only counts once it has passed in every time zone);
 *   otherwise `'upcoming'`;
 * - `nextSegment`: for an upcoming trip, the first segment that is `ACTIVE`, not cancelled, not flown
 *   and not already landed (`PASSIVE` / `GHOST` / `STAFF` segments are skipped). Segments are taken in
 *   itinerary order; they are re‑ordered by departure only when every departure carries a UTC offset
 *   — local times of different airports cannot be compared (C‑1);
 * - `flightStatuses`: per segment `'cancelled'` (booking status CANCELLED), `'landed'` (flown) or
 *   `'scheduled'` — booking states, not operational flight status.
 *
 * `now` is epoch milliseconds, a `Date` or an ISO string; without it only `isFlown` decides. The input
 * is not mutated; non‑object input gives `undefined`.
 * @param {Booking|null|undefined} booking
 * @param {Clock} [now]
 * @returns {Trip|undefined}
 */
export function toTrip(booking, now) {
  if (!isObject(booking)) return undefined;
  const nowMs = toMs(now);
  /** @type {Segment[]} */
  const segments = objects(booking.itinerary?.offers)
    .flatMap((offer) => objects(offer.slices))
    .flatMap((slice) => objects(slice.segments));
  // Itinerary order is the order of travel. Only instants can refine it (split bookings listed out of
  // order): wall‑clock times of different airports do not compare (C‑1), so without an offset on
  // every departure the segments stay as the offers list them.
  const departures = segments.map((segment) => instantOf(segment.departureAt));
  const ordered = departures.every((at) => at?.exact === true)
    ? segments
        .map((segment, index) => ({
          segment,
          index,
          at: /** @type {{ ms: number }} */ (departures[index]).ms,
        }))
        .sort((a, b) => a.at - b.at || a.index - b.index)
        .map((entry) => entry.segment)
    : segments;
  const remaining = ordered.filter((segment) => segment.status !== 'cancelled');
  const flying = remaining.filter(isActiveSegment);
  const travelled = flying.length ? flying : remaining;
  const done = (segment) => segment.flown === true || isBefore(segment.arrivalAt, nowMs);

  /** @type {Trip['phase']} */
  let phase = 'upcoming';
  if (
    DEAD_STATUSES.has(/** @type {string} */ (booking.status)) ||
    (segments.length > 0 && remaining.length === 0)
  ) {
    phase = 'cancelled';
  } else if (travelled.length > 0 && travelled.every(done)) {
    phase = 'past';
  }

  /** @type {FlightStatus[]} */
  const flightStatuses = ordered.map((segment) => ({
    segmentId: segment.id,
    status:
      segment.status === 'cancelled'
        ? 'cancelled'
        : segment.flown === true
          ? 'landed'
          : 'scheduled',
  }));
  /** @type {Record<string, any>} */
  const trip = { ...booking, phase, flightStatuses };
  const next = phase === 'upcoming' ? flying.find((segment) => !done(segment)) : undefined;
  if (next) trip.nextSegment = next;
  else delete trip.nextSegment;
  return /** @type {Trip} */ (trip);
}
