/**
 * Amadeus Flight Availabilities Search ↔ SDK conversions (docs/BACKEND-MAPPING.md §6 `availability.js`,
 * §2.3 `offers.availability`, §3.15, §4 C‑1 / C‑9 / C‑10 / C‑35): the re‑query built from a cached offer
 * or from search params (`toAvailabilityRequest` — Amadeus has no "availability by offer id"), the
 * response converter (`fromAvailability`: the live verdict `{ available, seatsLeft, classes, reason }`
 * for one offer, or the unpriced `SliceOffer[]` flagged `priced: false` when no offer is given — this
 * API carries no money), `matchSegments` (offer flights ↔ `FlightAvailability` segments by carrier,
 * number, origin and local departure), `fromClosedStatus` (wire closed status →
 * `OfferUnavailableError.reason`) and the tolerant readers `readAvailabilityClasses` /
 * `readBookableSeats` for the schema spelling `availabilityClasses[].numberOfBookableSeats` and the
 * spec example's `classAvailabilities[].availabilty` (sic). Pure functions only: no I/O, no state, no
 * timers, no DOM, no logging; inputs are never mutated; every converted object keeps its untouched wire
 * payload on `raw`; ids are scoped with `common.scopeId`; places come from the optional `places` lookup
 * or partial `Place`s built from `dictionaries.locations` (C‑19, through `search.js#fromItinerary`). It
 * must not throw for an unavailable offer (it reports `reason`; the module raises
 * `OfferUnavailableError`) nor invent prices, baggage or conditions. An offer this API cannot describe
 * (NDC content) is answered from its own `numberOfBookableSeats` — the static fallback of §2.3 — and
 * never from another source's inventory. The only error constructed is a `ValidationError` for a
 * request that cannot be built.
 */

import { ValidationError } from '../../errors/index.js';
import { CABIN, PAX_TYPE, normalizeDate, readEither, scopeId, toWire } from './common.js';
import { fromItinerary } from './search.js';

/** @typedef {import('../../types.js').Offer} Offer */
/** @typedef {import('../../types.js').SliceOffer} SliceOffer */
/** @typedef {import('../../types.js').SearchParams} SearchParams */
/** @typedef {import('../../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('./common.js').Dictionaries} Dictionaries */
/** @typedef {import('./search.js').ConvertContext} ConvertContext */

/**
 * Why an offer cannot be booked (`OfferUnavailableError.reason`).
 * @typedef {'sold_out'|'withdrawn'|'schedule_changed'|'waitlist'|'on_request'} UnavailableReason
 */

/**
 * `GetFlightAvailabilitiesQuery` body of `POST /v1/shopping/availability/flight-availabilities`. The
 * object returned by `toAvailabilityRequest` also carries a **non‑enumerable** `meta` (never
 * serialised) noting the transport the operation requires: `{ method: 'POST', headers: {
 * 'X-HTTP-Method-Override': 'GET' } }` (a facade concern, C‑5) — plus `uncoveredSource` (`'NDC'`)
 * when the offer's own content source is one this API does not serve, i.e. when the call can be
 * skipped because `fromAvailability` answers that offer statically.
 * @typedef {{
 *   originDestinations: Record<string, any>[],
 *   travelers: { id: string, travelerType: string, associatedAdultId?: string }[],
 *   sources: string[],
 *   searchCriteria: Record<string, any>,
 *   meta?: { method: 'POST', headers: Record<string, string>, uncoveredSource?: string },
 * }} GetFlightAvailabilitiesQuery
 */

/**
 * One booking class of a flight, normalised by `readAvailabilityClasses`.
 * @typedef {Object} ClassAvailability
 * @property {string} class  Booking class (RBD)
 * @property {number} [seats]  Seats bookable in one request, 1..9 where 9 means "9 or more" (C‑9)
 * @property {string} [closedStatus]  `WAITLIST_OPEN` | `WAITLIST_CLOSED` | `ON_REQUEST` (wire value)
 * @property {boolean} available  Open for sale: no closed status and not zero seats
 * @property {UnavailableReason} [reason]  Why it is not, when it is not
 * @property {Record<string, any>} [tourAllotment]  Tour allotment the class belongs to, verbatim
 * @property {Record<string, any>} raw  The untouched `AvailabilityClass`
 */

/**
 * One offer flight located (or not) in an availability response (`matchSegments`).
 * @typedef {Object} SegmentMatch
 * @property {string} segmentId  SDK segment id (the wire id for raw offers)
 * @property {number} sliceIndex
 * @property {number} segmentIndex  Position inside the slice
 * @property {string} [bookingClass]  RBD the offer books on this flight
 * @property {boolean} matched  The flight is in the response
 * @property {Record<string, any>} [availability]  The `FlightAvailability` it was found in
 * @property {Record<string, any>} [segment]  The matching `Extended_Segment`
 * @property {string} [rescheduledTo]  Unmatched only: local departure of the same flight number found
 *   at another time on the same day
 */

/**
 * Availability of the booked class on one offer flight (`AvailabilityResult.classes[]`).
 * @typedef {Object} SegmentAvailability
 * @property {string} segmentId
 * @property {number} sliceIndex
 * @property {string} [class]  RBD the offer books
 * @property {boolean} matched  The flight is in the response
 * @property {boolean} available  The flight is open in that class for the whole party
 * @property {number} [seats]  `numberOfBookableSeats` of that class (1..9, 9 = "9 or more")
 * @property {string} [closedStatus]  Segment‑ or class‑level closed status (wire value)
 * @property {UnavailableReason} [reason]
 * @property {ClassAvailability[]} all  Every booking class the flight reports
 * @property {Record<string, any>} [raw]  The matched `Extended_Segment`
 */

/**
 * Live verdict for one offer (`fromAvailability` with `offer`).
 * @typedef {Object} AvailabilityResult
 * @property {boolean} available  Every flight matched, none closed, the booked classes open for the party
 * @property {number|undefined} seatsLeft  Smallest seat count of the booked classes; `undefined` when
 *   it is 9 ("9 or more", C‑9) or unknown
 * @property {number} [bookableSeats]  The same count before the "9 or more" cut (1..9)
 * @property {SegmentAvailability[]} classes  One entry per offer flight, in itinerary order (`[]` for
 *   a static verdict)
 * @property {UnavailableReason|undefined} reason  Most severe reason when not available
 * @property {true} [static]  The verdict is the static fallback: it comes from the offer's own
 *   `numberOfBookableSeats` as of the search, not from a live answer
 * @property {Record<string, any>} raw  The untouched envelope
 */

/**
 * An unpriced slice offer built from one `FlightAvailability` (§3.15): schedule and booking classes
 * only. `price` and `conditions` are absent (no money in this API), `passengers` and `baggage.items`
 * are empty; `slices[0].segments[]` additionally carry `availabilityClasses` (and `closedStatus`).
 * @typedef {Omit<SliceOffer, 'price'|'conditions'> & {
 *   priced: false,
 *   available: boolean,
 *   reason?: UnavailableReason,
 *   price?: undefined,
 *   conditions?: undefined,
 * }} UnpricedSliceOffer
 */

// ── constants and small helpers ─────────────────────────────────────────────────────────────────

/** `FlightOfferSource` of this API: no NDC (§2.3). */
const SOURCES = Object.freeze(['GDS', 'LTC', 'PYTON', 'EAC']);
const DEFAULT_SOURCES = Object.freeze(['GDS']);
const MAX_ORIGIN_DESTINATIONS = 6;
const MAX_TRAVELERS = 18;
/** Travelers are built one past the limit at most: an absurd count is reported, never materialised. */
const TRAVELER_CAP = MAX_TRAVELERS + 1;
const MAX_CARRIER_CODES = 99;
const MAX_INCLUDED_CONNECTION_POINTS = 2;
const MAX_EXCLUDED_CONNECTION_POINTS = 3;
/** `numberOfBookableSeats` value that means "9 or more" (C‑9). */
const SEATS_UNLIMITED = 9;
const IATA_RE = /^[A-Z]{3}$/;
const CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const LOCAL_RE = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2}))?)?/;

/** Wire traveler types an infant may be associated with. */
const ADULT_TYPES = new Set(['ADULT', 'YOUNG', 'SENIOR', 'STUDENT']);

/** Segment‑ and class‑level `closedStatus` → `OfferUnavailableError.reason` (§2.3). */
const CLOSED_STATUS_REASON = Object.freeze({
  NOT_AVAILABLE: 'sold_out',
  CANCELLED: 'schedule_changed',
  DEPARTED: 'withdrawn',
  WAITLIST_OPEN: 'waitlist',
  WAITLIST_CLOSED: 'waitlist',
  ON_REQUEST: 'on_request',
});

/** Reasons from the most to the least severe (the overall verdict reports the first one present). */
const REASON_SEVERITY = Object.freeze([
  'schedule_changed',
  'withdrawn',
  'sold_out',
  'waitlist',
  'on_request',
]);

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

/** Non‑negative whole count out of a loosely typed value (`'2'`, `2.0`), `0` otherwise. */
function count(v) {
  const n = num(v);
  return n !== undefined && n > 0 ? Math.floor(n) : 0;
}

/** Array of objects out of anything. @returns {Record<string, any>[]} */
function objects(v) {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

/** Distinct values, first occurrence wins. @template T @param {T[]} list @returns {T[]} */
function uniq(list) {
  return [...new Set(list)];
}

/** Upper‑cased trimmed code or `undefined`. */
function code(v) {
  const s = str(v)?.trim().toUpperCase();
  return s || undefined;
}

/** Wire id as a string (ids arrive as integers in some examples, C‑35). */
function wireId(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return str(v);
}

/** @returns {ValidationIssue} */
function issue(path, issueCode, message, params) {
  /** @type {ValidationIssue} */
  const out = { path, code: issueCode, message };
  if (params) out.params = params;
  return out;
}

/** True when the object looks like an Amadeus `FlightOffer`. */
function isWireOffer(v) {
  return isObject(v) && (Array.isArray(v.itineraries) || Array.isArray(v.travelerPricings));
}

/**
 * The worst of a list of reasons (`REASON_SEVERITY` order), `undefined` for none.
 * @param {(string|undefined)[]} reasons
 * @returns {UnavailableReason|undefined}
 */
function worstReason(reasons) {
  return /** @type {UnavailableReason|undefined} */ (
    REASON_SEVERITY.find((reason) => reasons.includes(reason))
  );
}

/**
 * Local wall‑clock parts of a timestamp (`2026-11-20T07:00:00`, with or without a UTC offset — the
 * offset is ignored because the string already reads in airport time, C‑1; it is never parsed into
 * an instant). `date` is a real calendar date and `time` a real clock time, else `undefined`; `minute`
 * is the text flights are compared by, as written.
 * @returns {{ date: string|undefined, time: string|undefined, minute: string }}
 */
function localParts(at) {
  const m = LOCAL_RE.exec(String(at ?? '').trim());
  if (!m) return { date: normalizeDate(at), time: undefined, minute: '' };
  const [, day, hh, mm, ss] = m;
  const date = normalizeDate(day);
  if (hh === undefined) return { date, time: undefined, minute: day };
  const onTheClock = Number(hh) < 24 && Number(mm) < 60 && Number(ss ?? '0') < 60;
  return {
    date,
    time: onTheClock ? `${hh}:${mm}:${ss ?? '00'}` : undefined,
    minute: `${day}T${hh}:${mm}`,
  };
}

/** `carrier|number|origin|local minute`: the key flights are matched by (§2.3). */
function flightKey(carrierCode, number, origin, at) {
  const flightNumber = String(number ?? '')
    .trim()
    .replace(/^0+(?=.)/, '');
  return [
    String(carrierCode ?? '').toUpperCase(),
    flightNumber,
    String(origin ?? '').toUpperCase(),
    localParts(at).minute,
  ].join('|');
}

// ── the offer as a list of flights ──────────────────────────────────────────────────────────────

/**
 * @typedef {Object} FlightRef
 * @property {string} segmentId
 * @property {string|undefined} carrierCode
 * @property {string} flightNumber
 * @property {string|undefined} origin
 * @property {string|undefined} destination
 * @property {string|undefined} departureAt  Local wall‑clock departure
 * @property {string|undefined} bookingClass
 */

/**
 * @typedef {Object} Journey
 * @property {FlightRef[][]} slices
 * @property {{ id: string, travelerType: string, associatedAdultId?: string }[]} travelers
 * @property {string[]} sources  Distinct content sources of the offer (one per slice offer of a
 *   combined one), upper‑cased; `[]` when it states none
 * @property {number|undefined} bookableSeats  Static `numberOfBookableSeats` of the offer (the
 *   smallest over the per‑slice offers of a combined one), `undefined` when it states none
 */

/** First ADULT `travelerPricings[]` entry, else the first one (`tp0` in the mapping). */
function firstAdult(raw) {
  const list = objects(raw.travelerPricings);
  return list.find((tp) => code(tp.travelerType) === 'ADULT') ?? list[0];
}

/**
 * Whole, non‑negative seat count out of a number or a plain decimal string (`'4'`, `'4.0'`),
 * `undefined` otherwise — exponent, hexadecimal and signed strings are not seat counts.
 */
function seatCount(v) {
  if (typeof v === 'string' && !/^\s*\d+(?:\.\d+)?\s*$/.test(v)) return undefined;
  const seats = num(v);
  return seats === undefined || seats < 0 ? undefined : Math.trunc(seats);
}

/** Booking class of the first ADULT on a wire segment (both `fareDetailsBySegment` spellings). */
function bookedClass(tp0, segmentId) {
  if (!isObject(tp0) || segmentId === undefined || segmentId === null) return undefined;
  const wanted = String(segmentId);
  const detail = objects(readEither(tp0, 'fareDetailsBySegment', 'fareDetailBySegment')).find(
    (d) => String(d.segmentId) === wanted
  );
  return code(detail?.class);
}

/** `travelers[]` out of wire `travelerPricings[]` (ids and infant association kept). */
function travelersFromPricings(travelerPricings) {
  return associateInfants(
    objects(travelerPricings).map((tp, index) => {
      /** @type {{ id: string, travelerType: string, associatedAdultId?: string }} */
      const traveler = {
        id: wireId(tp.travelerId) ?? String(index + 1),
        travelerType: code(tp.travelerType) ?? 'ADULT',
      };
      const adult = wireId(tp.associatedAdultId);
      if (adult !== undefined) traveler.associatedAdultId = adult;
      return traveler;
    })
  );
}

/**
 * Tie every lap infant that names no adult to the next adult nobody else is tied to (one infant per
 * adult, C‑6) — `ADULT` travelers first, then the other adult fares in traveler order; an infant left
 * without an adult is sent as it is.
 */
function associateInfants(travelers) {
  const taken = new Set(travelers.map((t) => t.associatedAdultId).filter((id) => id !== undefined));
  const candidates = travelers.filter((t) => ADULT_TYPES.has(t.travelerType) && !taken.has(t.id));
  const free = [
    ...candidates.filter((t) => t.travelerType === 'ADULT'),
    ...candidates.filter((t) => t.travelerType !== 'ADULT'),
  ].map((t) => t.id);
  for (const traveler of travelers) {
    if (traveler.travelerType !== 'HELD_INFANT' || traveler.associatedAdultId) continue;
    const adult = free.shift();
    if (adult !== undefined) traveler.associatedAdultId = adult;
  }
  return travelers;
}

/** `travelers[]` out of SDK `PaxPrice[]` (`{ type, count, travelerIds? }`). */
function travelersFromPassengers(passengers) {
  /** @type {{ id: string, travelerType: string, associatedAdultId?: string }[]} */
  const travelers = [];
  const used = new Set();
  for (const group of objects(passengers)) {
    const travelerType = toWire(PAX_TYPE, str(group.type)) ?? 'ADULT';
    const ids = Array.isArray(group.travelerIds) ? group.travelerIds : [];
    const size = Math.min(
      Math.max(count(group.count), ids.length),
      TRAVELER_CAP - travelers.length
    );
    for (let i = 0; i < size; i++) {
      let id = wireId(ids[i]);
      if (id === undefined || used.has(id)) {
        let n = travelers.length + 1;
        while (used.has(String(n))) n++;
        id = String(n);
      }
      used.add(id);
      travelers.push({ id, travelerType });
    }
  }
  return associateInfants(travelers);
}

/**
 * `travelers[]` out of `PaxCounts` (adults first, lap infants last, ids `'1'..'N'`). A lap infant is
 * held by an `ADULT` traveler only — the rule of `search.js#toSearchRequest` (C‑6: one per adult), so a
 * party the search refuses for its lap infants is never accepted here: more infants than `adults` is
 * an issue, however many youth or seniors travel along. (The search's cap of nine seated travelers is
 * not this API's: its only bound is eighteen travelers.)
 */
function travelersFromCounts(passengers, issues) {
  const p = isObject(passengers) ? passengers : {};
  /** @type {{ id: string, travelerType: string, associatedAdultId?: string }[]} */
  const travelers = [];
  const push = (travelerType, n) => {
    for (let i = 0; i < n && travelers.length < TRAVELER_CAP; i++) {
      travelers.push({ id: String(travelers.length + 1), travelerType });
    }
  };
  push('ADULT', count(p.adults));
  push('CHILD', count(p.children));
  push('SEATED_INFANT', count(p.infantsSeated));
  push('YOUNG', count(p.youth));
  push('SENIOR', count(p.seniors));
  const adults = count(p.adults);
  const infants = count(p.infants);
  if (infants > adults) {
    issues.push(
      issue('passengers.infants', 'infants_exceed_adults', 'each lap infant needs one adult', {
        infants,
        adults,
      })
    );
  } else {
    push('HELD_INFANT', infants);
  }
  return associateInfants(travelers);
}

/**
 * An offer as the flights it books, slice by slice: from the raw `FlightOffer` when there is one
 * (`Offer.raw`, the per‑slice `raw[]` of a combined split‑mode offer, or a wire offer given directly —
 * wire times are the local ones availability answers with), else from the SDK `slices[]`. `undefined`
 * when the input is not an offer.
 * @param {unknown} offer
 * @returns {Journey|undefined}
 */
function describeOffer(offer) {
  if (!isObject(offer)) return undefined;
  const sdkSlices = Array.isArray(offer.slices) ? offer.slices : [];
  const raws = Array.isArray(offer.raw)
    ? offer.raw.filter(isWireOffer)
    : isWireOffer(offer.raw)
      ? [offer.raw]
      : isWireOffer(offer)
        ? [offer]
        : [];

  if (raws.length) {
    /** @type {FlightRef[][]} */
    const slices = [];
    for (const raw of raws) {
      const tp0 = firstAdult(raw);
      for (const itinerary of objects(raw.itineraries)) {
        const sdkSegments = objects(sdkSlices[slices.length]?.segments);
        slices.push(
          objects(itinerary.segments).map((segment, k) => {
            const departure = isObject(segment.departure) ? segment.departure : {};
            const arrival = isObject(segment.arrival) ? segment.arrival : {};
            return {
              segmentId:
                str(sdkSegments[k]?.id) ?? wireId(segment.id) ?? `${slices.length + 1}.${k + 1}`,
              carrierCode: code(segment.carrierCode),
              flightNumber: String(segment.number ?? ''),
              origin: code(departure.iataCode),
              destination: code(arrival.iataCode),
              departureAt: str(departure.at),
              bookingClass: bookedClass(tp0, segment.id),
            };
          })
        );
      }
    }
    const stated = raws.map((raw) => seatCount(raw.numberOfBookableSeats));
    return {
      slices,
      travelers: travelersFromPricings(raws[0].travelerPricings),
      sources: uniq(raws.map((raw) => code(raw.source)).filter((c) => c !== undefined)),
      bookableSeats: stated.some((seats) => seats !== undefined)
        ? Math.min(.../** @type {number[]} */ (stated.filter((seats) => seats !== undefined)))
        : seatCount(offer.bookableSeats),
    };
  }

  if (!sdkSlices.some((slice) => isObject(slice) && Array.isArray(slice.segments)))
    return undefined;
  return {
    bookableSeats: seatCount(offer.bookableSeats) ?? seatCount(offer.seatsLeft),
    slices: objects(sdkSlices).map((slice, i) =>
      objects(slice.segments).map((segment, k) => ({
        segmentId: str(segment.id) ?? `${i + 1}.${k + 1}`,
        carrierCode: code(segment.marketingCarrier?.code),
        flightNumber: String(segment.flightNumber ?? ''),
        origin: code(segment.origin?.code),
        destination: code(segment.destination?.code),
        departureAt: str(segment.departureAt),
        bookingClass: code(segment.bookingClass),
      }))
    ),
    travelers: travelersFromPassengers(offer.passengers),
    sources: uniq([code(offer.source)].filter((c) => c !== undefined)),
  };
}

// ── request: toAvailabilityRequest (§2.3 `offers.availability`) ─────────────────────────────────

/** Validate one origin / destination pair and its date; issues are appended. */
function checkOriginDestination(od, path, issues) {
  if (!IATA_RE.test(od.originLocationCode)) {
    issues.push(issue(`${path}.origin`, 'invalid_iata', 'origin must be a three-letter IATA code'));
  }
  if (!IATA_RE.test(od.destinationLocationCode)) {
    issues.push(
      issue(`${path}.destination`, 'invalid_iata', 'destination must be a three-letter IATA code')
    );
  }
  if (!od.departureDateTime.date) {
    issues.push(issue(`${path}.date`, 'invalid_date', 'date must be YYYY-MM-DD'));
  }
}

/** `originDestinations[]` out of the offer's slices: first origin, last destination, local departure. */
function originDestinationsOfJourney(journey, issues) {
  return journey.slices.map((flights, i) => {
    const first = flights[0];
    const last = flights[flights.length - 1];
    const when = localParts(first?.departureAt);
    /** @type {Record<string, any>} */
    const od = {
      id: String(i + 1),
      originLocationCode: first?.origin ?? '',
      destinationLocationCode: last?.destination ?? '',
      departureDateTime: when.time ? { date: when.date, time: when.time } : { date: when.date },
    };
    checkOriginDestination(od, `slices[${i}]`, issues);
    return od;
  });
}

/** Upper‑cased, deduped code list capped at `max`; `undefined` when empty. */
function codeList(values, max) {
  if (!Array.isArray(values)) return undefined;
  const codes = uniq(values.map(code).filter((c) => c !== undefined)).slice(0, max);
  return codes.length ? codes : undefined;
}

/** `originDestinations[]` out of `SearchParams.slices[]` (date, optional `timeWindow.from`, `via`). */
function originDestinationsOfParams(params, issues) {
  const slices = Array.isArray(params.slices) ? params.slices : [];
  const via = isObject(params.via) ? params.via : {};
  const included = codeList(via.include, MAX_INCLUDED_CONNECTION_POINTS);
  const excluded = codeList(via.exclude, MAX_EXCLUDED_CONNECTION_POINTS);
  return slices.map((slice, i) => {
    const s = isObject(slice) ? slice : {};
    const path = `slices[${i}]`;
    /** @type {Record<string, any>} */
    const od = {
      id: String(i + 1),
      originLocationCode: code(s.origin) ?? '',
      destinationLocationCode: code(s.destination) ?? '',
      departureDateTime: { date: normalizeDate(s.date) },
    };
    const from = isObject(s.timeWindow) ? s.timeWindow.from : undefined;
    if (from !== undefined && from !== null && from !== '') {
      const m = CLOCK_RE.exec(String(from).trim());
      if (m && Number(m[1]) < 24 && Number(m[2]) < 60 && Number(m[3] ?? '0') < 60) {
        od.departureDateTime.time = `${m[1].padStart(2, '0')}:${m[2]}:${m[3] ?? '00'}`;
      } else {
        issues.push(
          issue(`${path}.timeWindow`, 'invalid_time', 'timeWindow.from must be a HH:mm local time')
        );
      }
    }
    if (included) od.includedConnectionPoints = included;
    if (excluded) od.excludedConnectionPoints = excluded;
    checkOriginDestination(od, path, issues);
    return od;
  });
}

/**
 * Wire `TravelClass` of `params.cabin` (any letter case, spaces or hyphens for the underscore), as
 * `search.js` reads it. No cabin is fine (C‑10: no restriction is sent); a value that is none of the
 * four cabins is reported instead of being sent to fail as a 400.
 */
function cabinOfParams(value, issues) {
  if (value === undefined || value === null || value === '') return undefined;
  const text = typeof value === 'string' ? value.trim().replace(/[\s-]+/g, '_') : '';
  const wire = toWire(CABIN, text);
  if (wire !== undefined && Object.prototype.hasOwnProperty.call(CABIN.fromWire, wire)) return wire;
  issues.push(
    issue('cabin', 'invalid_cabin', 'cabin must be economy, premium_economy, business or first', {
      value,
    })
  );
  return undefined;
}

/** `flightFilters` of a params‑driven query: carriers, cabin and connections (C‑10, C‑12). */
function filtersOfParams(params, originDestinationIds, issues) {
  /** @type {Record<string, any>} */
  const filters = {};
  const airlines = isObject(params.airlines) ? params.airlines : {};
  const includedCarrierCodes = codeList(airlines.include, MAX_CARRIER_CODES);
  const excludedCarrierCodes = codeList(airlines.exclude, MAX_CARRIER_CODES);
  if (includedCarrierCodes || excludedCarrierCodes) {
    filters.carrierRestrictions = {};
    if (includedCarrierCodes)
      filters.carrierRestrictions.includedCarrierCodes = includedCarrierCodes;
    if (excludedCarrierCodes)
      filters.carrierRestrictions.excludedCarrierCodes = excludedCarrierCodes;
  }
  const cabin = cabinOfParams(params.cabin, issues);
  if (cabin) filters.cabinRestrictions = [{ cabin, originDestinationIds }];
  /** @type {Record<string, any>} */
  const connection = {};
  const maxStops = num(params.maxStops);
  if (params.directOnly === true) connection.maxNumberOfConnections = 0;
  else if (maxStops !== undefined) {
    connection.maxNumberOfConnections = Math.min(2, Math.max(0, Math.trunc(maxStops)));
  }
  if (params.allowSelfTransfer === true) connection.airportChangeAllowed = true;
  if (Object.keys(connection).length) filters.connectionRestriction = connection;
  return filters;
}

/**
 * The first content source of an offer that this API cannot describe, `undefined` when it serves them
 * all (`GDS | LTC | PYTON | EAC`; an offer that states none is taken as GDS). NDC — and any source
 * Amadeus adds later — is not served: its inventory and booking classes are not the ones a GDS
 * availability answers with.
 * @param {Journey} journey
 * @returns {string|undefined}
 */
function uncoveredSource(journey) {
  return journey.sources.find((source) => !SOURCES.includes(source));
}

/** `sources[]` restricted to this API's enum (NDC dropped), defaulting to `['GDS']`. */
function sourceList(...candidates) {
  for (const candidate of candidates) {
    const values = Array.isArray(candidate) ? candidate : candidate ? [candidate] : [];
    const list = uniq(values.map(code).filter((c) => c !== undefined && SOURCES.includes(c)));
    if (list.length) return list;
  }
  return [...DEFAULT_SOURCES];
}

/**
 * Build the `GetFlightAvailabilitiesQuery` body of `POST /v1/shopping/availability/flight-availabilities`
 * (§2.3 `offers.availability`). Amadeus has no lookup by offer id, so the offer is re‑queried by its
 * flights:
 *
 * - from an **offer** (an `Offer`, its raw `FlightOffer`, or a combined split‑mode `Offer` whose `raw`
 *   is one `FlightOffer` per slice): one `originDestinations[]` entry per slice (`id` `'1'..`, first
 *   origin, last destination, `departureDateTime { date, time }` = the local departure of the first
 *   flight), `travelers[]` from the offer's traveler pricings (ids and `associatedAdultId` kept) or its
 *   `passengers`, and `searchCriteria { includeClosedContent, flightFilters.carrierRestrictions.
 *   includedCarrierCodes` = the marketing carriers flown, `class` = the booking class when every flight
 *   books the same one `}`;
 * - from **`SearchParams`** (schedule / availability search): `slices[]` → `originDestinations[]`
 *   (`date`, `timeWindow.from` → `time`, `via` → connection points), `passengers` → `travelers[]`
 *   (at most one lap infant per `adults` traveler, the rule of `search.js#toSearchRequest`),
 *   `airlines` → carrier restrictions, `cabin` → `cabinRestrictions`, `directOnly` / `maxStops` /
 *   `allowSelfTransfer` → `connectionRestriction`.
 *
 * `sources` come from `options.sources`, else `params.sources`, else the offer's own sources, limited to
 * `GDS | LTC | PYTON | EAC` (this API has no NDC) and defaulting to `['GDS']`. `includeClosedContent`
 * defaults to `true` so closed classes, cancelled and departed flights come back with their
 * `closedStatus` instead of silently disappearing. The operation requires the header
 * `X-HTTP-Method-Override: GET`: it is noted on the returned body's non‑enumerable `meta`
 * (`{ method, headers }`), which `JSON.stringify` and object spreads leave out. For an offer whose own
 * content source this API does not serve (NDC) the body can only ask for GDS inventory, which does not
 * describe that offer: `meta.uncoveredSource` then names the source, the call may be skipped, and
 * `fromAvailability` answers such an offer from its static seat count either way. Passenger counts are
 * never expanded beyond the limit they are checked against. The input is not mutated.
 * @param {Offer|SearchParams|Record<string, any>} offerOrParams
 * @param {{ sources?: string[], includeClosedContent?: boolean }} [options]
 * @returns {GetFlightAvailabilitiesQuery}
 * @throws {ValidationError} with `issues[]` for no slice or more than six, malformed IATA codes or
 *   dates, no traveler or more than eighteen, more lap infants than adults, an unknown cabin
 */
export function toAvailabilityRequest(offerOrParams, options = {}) {
  const o = isObject(options) ? options : {};
  const input = isObject(offerOrParams) ? offerOrParams : {};
  /** @type {ValidationIssue[]} */
  const issues = [];
  /** @type {Record<string, any>} */
  const searchCriteria = { includeClosedContent: o.includeClosedContent !== false };
  const journey = describeOffer(input);
  let originDestinations;
  let travelers;
  let sources;

  if (journey) {
    originDestinations = originDestinationsOfJourney(journey, issues);
    travelers = journey.travelers;
    sources = sourceList(o.sources, journey.sources);
    const flights = journey.slices.flat();
    const carriers = uniq(flights.map((f) => f.carrierCode).filter((c) => c !== undefined)).slice(
      0,
      MAX_CARRIER_CODES
    );
    if (carriers.length) {
      searchCriteria.flightFilters = { carrierRestrictions: { includedCarrierCodes: carriers } };
    }
    const classes = uniq(flights.map((f) => f.bookingClass));
    if (classes.length === 1 && classes[0] !== undefined) searchCriteria.class = classes[0];
  } else {
    originDestinations = originDestinationsOfParams(input, issues);
    travelers = travelersFromCounts(input.passengers, issues);
    sources = sourceList(o.sources, input.sources);
    const filters = filtersOfParams(
      input,
      originDestinations.map((od) => od.id),
      issues
    );
    if (Object.keys(filters).length) searchCriteria.flightFilters = filters;
  }

  if (originDestinations.length === 0) {
    issues.push(issue('slices', 'required', 'at least one slice is required'));
  }
  if (originDestinations.length > MAX_ORIGIN_DESTINATIONS) {
    issues.push(
      issue('slices', 'too_many', `at most ${MAX_ORIGIN_DESTINATIONS} slices are supported`, {
        max: MAX_ORIGIN_DESTINATIONS,
      })
    );
  }
  if (travelers.length === 0) {
    issues.push(issue('passengers', 'required', 'at least one traveler is required'));
  }
  if (travelers.length > MAX_TRAVELERS) {
    issues.push(
      issue('passengers', 'too_many', `at most ${MAX_TRAVELERS} travelers are supported`, {
        max: MAX_TRAVELERS,
      })
    );
  }
  if (issues.length) throw new ValidationError('Invalid availability request', { issues });

  /** @type {GetFlightAvailabilitiesQuery} */
  const body = { originDestinations, travelers, sources, searchCriteria };
  /** @type {NonNullable<GetFlightAvailabilitiesQuery['meta']>} */
  const meta = { method: 'POST', headers: Object.freeze({ 'X-HTTP-Method-Override': 'GET' }) };
  const uncovered = journey ? uncoveredSource(journey) : undefined;
  if (uncovered !== undefined) meta.uncoveredSource = uncovered;
  Object.defineProperty(body, 'meta', {
    value: Object.freeze(meta),
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return body;
}

// ── tolerant readers (C‑35) ─────────────────────────────────────────────────────────────────────

/**
 * Wire closed status → `OfferUnavailableError.reason` (§2.3): segment level `NOT_AVAILABLE` →
 * `'sold_out'`, `CANCELLED` → `'schedule_changed'`, `DEPARTED` → `'withdrawn'`; booking‑class level
 * `WAITLIST_OPEN` / `WAITLIST_CLOSED` → `'waitlist'`, `ON_REQUEST` → `'on_request'`. Case and
 * surrounding blanks are ignored; an unknown non‑empty status is still a closure and reads as
 * `'sold_out'` (C‑35); no status (`undefined`, `null`, `''`) gives `undefined`.
 * @param {string|null|undefined} status
 * @returns {UnavailableReason|undefined}
 */
export function fromClosedStatus(status) {
  const key = code(status);
  if (!key) return undefined;
  const normalised = key.replace(/[\s-]+/g, '_');
  return /** @type {UnavailableReason} */ (
    Object.prototype.hasOwnProperty.call(CLOSED_STATUS_REASON, normalised)
      ? CLOSED_STATUS_REASON[normalised]
      : 'sold_out'
  );
}

/**
 * Seat count of one booking‑class entry, whatever the spelling (C‑35): the schema's
 * `numberOfBookableSeats`, else the spec example's `availabilty` (sic) / `availability`; numbers and
 * numeric strings alike, truncated to a whole count — the first spelling that holds a count wins, so a
 * `null` under one does not hide the other. `undefined` when absent or not a number. The value is 1..9
 * and **9 means "9 or more"** (C‑9).
 * @param {Record<string, any>|null|undefined} availabilityClass
 * @returns {number|undefined}
 */
export function readBookableSeats(availabilityClass) {
  for (const key of ['numberOfBookableSeats', 'availabilty', 'availability']) {
    const seats = seatCount(readEither(availabilityClass, key));
    if (seats !== undefined) return seats;
  }
  return undefined;
}

/**
 * Booking classes of an availability segment, whatever the spelling (C‑35): the schema's
 * `availabilityClasses[]`, else the spec example's `classAvailabilities[]` (the first that holds
 * entries, so a `null` or an empty list under one spelling does not hide the other). Each entry becomes `{ class, seats?, closedStatus?, available, reason?, tourAllotment?, raw }`:
 * `class` upper‑cased, `seats` through `readBookableSeats`, `closedStatus` verbatim, `available` = no
 * closed status and not zero seats, `reason` through `fromClosedStatus`, `tourAllotment` verbatim (the
 * spec example spells it `allotmentDetails`). Entries without a class are skipped; a segment without
 * either list gives `[]`.
 * @param {Record<string, any>|null|undefined} segment
 * @returns {ClassAvailability[]}
 */
export function readAvailabilityClasses(segment) {
  /** @type {ClassAvailability[]} */
  const out = [];
  const list = ['availabilityClasses', 'classAvailabilities']
    .map((key) => readEither(segment, key))
    .find((value) => Array.isArray(value) && value.length > 0);
  for (const entry of objects(list)) {
    const bookingClass = code(entry.class);
    if (!bookingClass) continue;
    const seats = readBookableSeats(entry);
    const closedStatus = str(entry.closedStatus);
    const available = !closedStatus && seats !== 0;
    /** @type {ClassAvailability} */
    const item = { class: bookingClass, available, raw: entry };
    if (seats !== undefined) item.seats = seats;
    if (closedStatus) item.closedStatus = closedStatus;
    if (!available) item.reason = fromClosedStatus(closedStatus) ?? 'sold_out';
    const allotment = [entry.tourAllotment, entry.allotmentDetails].find(isObject);
    if (allotment) item.tourAllotment = allotment;
    out.push(item);
  }
  return out;
}

// ── matching (§2.3) ─────────────────────────────────────────────────────────────────────────────

/** The envelope out of a plain envelope, an unwrapped `HttpResponse` or a bare `data` array. */
function unwrapEnvelope(envelope) {
  if (Array.isArray(envelope)) return { data: envelope };
  if (!isObject(envelope)) return {};
  if (isObject(envelope.raw) && Array.isArray(envelope.raw.data)) return envelope.raw;
  return envelope;
}

/**
 * Locate every flight of an offer in an availability response (§2.3): flights are matched by
 * `(carrierCode, number, departure.iataCode, departure.at)` — the local departure compared to the
 * minute, flight numbers without leading zeros. A slice is first looked for as a whole (a
 * `FlightAvailability` flying exactly its flights in order, preferring the one whose
 * `originDestinationId` is the slice's position — connections are sold as one journey), then flight by
 * flight in any `FlightAvailability`. An unmatched flight reports `rescheduledTo` when the same flight
 * number leaves the same airport on the same day at another time. `offer` is an `Offer` (its `raw` is
 * preferred, SDK segment ids are reported), a combined split‑mode `Offer` or a raw `FlightOffer`;
 * `availabilities` is the `data[]` array or the envelope. The result has one entry per offer flight in
 * itinerary order (`[]` when `offer` is not an offer).
 * @param {Offer|Record<string, any>} offer
 * @param {Record<string, any>[]|{ data?: Record<string, any>[] }|null|undefined} availabilities
 * @returns {SegmentMatch[]}
 */
export function matchSegments(offer, availabilities) {
  const journey = describeOffer(offer);
  if (!journey) return [];
  const candidates = objects(unwrapEnvelope(availabilities).data).map((availability) => {
    const segments = objects(availability.segments);
    return {
      availability,
      originDestinationId: wireId(availability.originDestinationId),
      segments,
      keys: segments.map((s) =>
        flightKey(s.carrierCode, s.number, s.departure?.iataCode, s.departure?.at)
      ),
    };
  });

  /** @type {SegmentMatch[]} */
  const out = [];
  journey.slices.forEach((flights, sliceIndex) => {
    const keys = flights.map((f) =>
      flightKey(f.carrierCode, f.flightNumber, f.origin, f.departureAt)
    );
    const od = String(sliceIndex + 1);
    const whole = candidates.filter(
      (c) =>
        c.keys.length === keys.length && keys.length > 0 && c.keys.every((k, i) => k === keys[i])
    );
    const journeyMatch = whole.find((c) => c.originDestinationId === od) ?? whole[0];
    flights.forEach((flight, segmentIndex) => {
      let holder = journeyMatch;
      let position = segmentIndex;
      if (!holder) {
        const holders = candidates.filter((c) => c.keys.includes(keys[segmentIndex]));
        holder = holders.find((c) => c.originDestinationId === od) ?? holders[0];
        position = holder ? holder.keys.indexOf(keys[segmentIndex]) : -1;
      }
      /** @type {SegmentMatch} */
      const match = {
        segmentId: flight.segmentId,
        sliceIndex,
        segmentIndex,
        matched: Boolean(holder),
      };
      if (flight.bookingClass) match.bookingClass = flight.bookingClass;
      if (holder) {
        match.availability = holder.availability;
        match.segment = holder.segments[position];
      } else {
        const sameFlight = keys[segmentIndex].split('|').slice(0, 3).join('|');
        const day = localParts(flight.departureAt).date;
        for (const candidate of candidates) {
          const moved = candidate.segments.find(
            (s, i) =>
              candidate.keys[i].startsWith(`${sameFlight}|`) &&
              day !== undefined &&
              localParts(s.departure?.at).date === day
          );
          if (moved) {
            match.rescheduledTo = String(moved.departure.at);
            break;
          }
        }
      }
      out.push(match);
    });
  });
  return out;
}

// ── response: fromAvailability (§2.3, §3.15) ────────────────────────────────────────────────────

/**
 * The static fallback (§2.3, C‑9): the verdict the offer's own `numberOfBookableSeats` supports when no
 * live answer applies. The offer stays available unless that count is below the party's seated
 * travelers; no count at all leaves it available with nothing claimed (pricing validates it next).
 * @param {Journey} journey
 * @param {number} seated
 * @param {Record<string, any>} env
 * @returns {AvailabilityResult}
 */
function staticVerdict(journey, seated, env) {
  const { bookableSeats } = journey;
  const available = bookableSeats === undefined || bookableSeats >= Math.max(seated, 1);
  /** @type {AvailabilityResult} */
  const result = {
    available,
    seatsLeft:
      bookableSeats !== undefined && bookableSeats < SEATS_UNLIMITED ? bookableSeats : undefined,
    classes: [],
    reason: available ? undefined : 'sold_out',
    static: true,
    raw: env,
  };
  if (bookableSeats !== undefined) result.bookableSeats = bookableSeats;
  return result;
}

/**
 * The verdict for one offer: every flight located, its booked class read, the party's seated count
 * compared (C‑9) — or the static fallback when it is asked for or the offer's content source is not
 * one this API serves.
 * @param {unknown} offer
 * @param {Record<string, any>} env
 * @param {boolean} forceStatic
 * @returns {AvailabilityResult}
 */
function assessOffer(offer, env, forceStatic) {
  const journey = describeOffer(offer);
  const seated = journey
    ? journey.travelers.filter((t) => t.travelerType !== 'HELD_INFANT').length
    : 0;
  if (journey && (forceStatic || uncoveredSource(journey) !== undefined)) {
    return staticVerdict(journey, seated, env);
  }
  /** @type {SegmentAvailability[]} */
  const classes = matchSegments(offer, objects(env.data)).map((match) => {
    /** @type {SegmentAvailability} */
    const entry = {
      segmentId: match.segmentId,
      sliceIndex: match.sliceIndex,
      matched: match.matched,
      available: false,
      all: [],
    };
    if (match.bookingClass) entry.class = match.bookingClass;
    if (!match.matched || !match.segment) {
      entry.reason = match.rescheduledTo ? 'schedule_changed' : 'withdrawn';
      return entry;
    }
    entry.raw = match.segment;
    entry.all = readAvailabilityClasses(match.segment);
    const segmentClosed = str(match.segment.closedStatus);
    if (segmentClosed) {
      entry.closedStatus = segmentClosed;
      entry.reason = fromClosedStatus(segmentClosed);
      return entry;
    }
    if (match.bookingClass) {
      const booked = entry.all.find((c) => c.class === match.bookingClass);
      if (!booked) {
        entry.reason = 'sold_out';
        return entry;
      }
      if (booked.seats !== undefined) entry.seats = booked.seats;
      if (!booked.available) {
        if (booked.closedStatus) entry.closedStatus = booked.closedStatus;
        entry.reason = booked.reason ?? 'sold_out';
        return entry;
      }
    } else {
      // The offer names no booking class: the flight is as available as its best open class.
      const open = entry.all.filter((c) => c.available);
      if (open.length === 0) {
        entry.reason = worstReason(entry.all.map((c) => c.reason)) ?? 'sold_out';
        return entry;
      }
      const counts = open.map((c) => c.seats).filter((s) => s !== undefined);
      if (counts.length) entry.seats = Math.max(...counts);
    }
    if (entry.seats !== undefined && seated > 0 && entry.seats < seated) {
      entry.reason = 'sold_out';
      return entry;
    }
    entry.available = true;
    return entry;
  });

  const available = classes.length > 0 && classes.every((c) => c.available);
  // A live count exists only when every flight is open in its class (party size aside).
  const countable =
    classes.length > 0 &&
    classes.every((c) => c.matched && !c.closedStatus && c.seats !== undefined && c.seats > 0);
  const bookableSeats = countable ? Math.min(...classes.map((c) => c.seats)) : undefined;
  /** @type {AvailabilityResult} */
  const result = {
    available,
    seatsLeft:
      bookableSeats !== undefined && bookableSeats < SEATS_UNLIMITED ? bookableSeats : undefined,
    classes,
    reason: available ? undefined : (worstReason(classes.map((c) => c.reason)) ?? 'withdrawn'),
    raw: env,
  };
  if (bookableSeats !== undefined) result.bookableSeats = bookableSeats;
  return result;
}

/**
 * Wire ids the availabilities are converted under, by position in `data`: the entry's own id, or a
 * positional stand‑in when it is missing (its 1‑based position, `'#n'` when another entry owns that
 * id) or repeats an earlier one (`'2#3'`, C‑35) — two unpriced offers never share an SDK id.
 * @param {Record<string, any>[]} data
 * @returns {string[]}
 */
function conversionIds(data) {
  const own = data.map((availability) => wireId(availability.id));
  const taken = new Set(own.filter((id) => id !== undefined));
  const seen = new Set();
  return own.map((id, index) => {
    let unique = id ?? String(index + 1);
    if (seen.has(unique) || (id === undefined && taken.has(unique))) {
      unique = `${id ?? ''}#${index + 1}`;
      while (taken.has(unique) || seen.has(unique)) unique += '#';
    }
    seen.add(unique);
    return unique;
  });
}

/**
 * One `FlightAvailability` → unpriced `SliceOffer` (§3.15).
 * @param {Record<string, any>} availability
 * @param {string} wireOfferId  Id the offer is converted under (`conversionIds`)
 * @param {ConvertContext} ctx
 * @param {Dictionaries|undefined} dictionaries
 * @returns {UnpricedSliceOffer}
 */
function toSliceOffer(availability, wireOfferId, ctx, dictionaries) {
  const id = scopeId(ctx.sessionId, wireOfferId);
  const cabin = ctx.cabin ?? ctx.params?.cabin;
  const cabinWire = toWire(CABIN, cabin);
  const wireSegments = objects(availability.segments);
  // No fare here: the stand‑in "fare details" only name the requested cabin, so each segment claims
  // that cabin and reads the CO₂ figure of that cabin rather than of the first one listed.
  const tp0 = cabinWire
    ? {
        fareDetailsBySegment: wireSegments
          .filter((segment) => segment.id !== undefined && segment.id !== null)
          .map((segment) => ({ segmentId: segment.id, cabin: cabinWire })),
      }
    : undefined;
  const slice = fromItinerary(
    { duration: availability.duration, segments: wireSegments },
    {
      ...ctx,
      dictionaries,
      offerId: id,
      sliceIndex: 0,
      cabin,
      travelerPricings: [],
      tp0,
    }
  );

  /** @type {(UnavailableReason|undefined)[]} */
  const reasons = [];
  /** @type {(number|undefined)[]} */
  const best = [];
  slice.segments.forEach((segment, k) => {
    const wire = wireSegments[k] ?? {};
    const extended = /** @type {Record<string, any>} */ (segment);
    // Availability has no cabin (C‑10): only the requested one may be claimed.
    if (!cabin) delete extended.cabin;
    const classes = readAvailabilityClasses(wire);
    extended.availabilityClasses = classes;
    const closedStatus = str(wire.closedStatus);
    if (closedStatus) {
      extended.closedStatus = closedStatus;
      reasons.push(fromClosedStatus(closedStatus));
      best.push(undefined);
      return;
    }
    const open = classes.filter((c) => c.available);
    if (open.length === 0) {
      reasons.push(worstReason(classes.map((c) => c.reason)) ?? 'sold_out');
      best.push(undefined);
      return;
    }
    const counts = open.map((c) => c.seats).filter((s) => s !== undefined);
    best.push(counts.length ? Math.max(...counts) : undefined);
  });

  const owner = slice.segments[0]?.marketingCarrier;
  const position = num(availability.originDestinationId);
  /** @type {UnpricedSliceOffer} */
  const offer = {
    id,
    owner: owner ? { ...owner } : { code: '', name: '' },
    slices: [slice],
    passengers: [],
    baggage: { items: [] },
    tags: [],
    expiresAt: str(ctx.expiresAt) ?? '',
    sliceIndex: position !== undefined && position >= 1 ? Math.trunc(position) - 1 : 0,
    priced: false,
    available: slice.segments.length > 0 && reasons.length === 0,
    selfTransfer: false,
  };
  const reason = worstReason(reasons);
  if (reason) offer.reason = reason;
  if (offer.available && best.every((seats) => seats !== undefined)) {
    const bookableSeats = Math.min(.../** @type {number[]} */ (best));
    offer.bookableSeats = bookableSeats;
    if (bookableSeats < SEATS_UNLIMITED) offer.seatsLeft = bookableSeats;
  }
  const emissions = slice.segments.map((segment) => segment.emissionsKg);
  if (emissions.some((e) => e !== undefined)) {
    offer.emissionsKg = Math.round(emissions.reduce((acc, e) => acc + (e ?? 0), 0) * 10) / 10;
  }
  const source = str(availability.source);
  if (source) offer.source = source;
  if (typeof availability.instantTicketingRequired === 'boolean') {
    offer.instantTicketingRequired = availability.instantTicketingRequired;
  }
  if (typeof availability.paymentCardRequired === 'boolean') {
    offer.paymentCardRequired = availability.paymentCardRequired;
  }
  offer.raw = availability;
  return offer;
}

/**
 * Amadeus availability response → SDK (§2.3 `offers.availability`, §3.15, C‑9, C‑10).
 *
 * **With `options.offer`** (an `Offer`, a combined split‑mode `Offer` or a raw `FlightOffer`) the
 * result is the live verdict for that offer, `{ available, seatsLeft, classes, reason }`:
 * `classes[]` has one entry per offer flight (`matchSegments`) with the booked class's
 * `numberOfBookableSeats`, any closed status and every class the flight reports (`all`); `available` =
 * every flight matched, no segment `closedStatus`, the booked class listed and open
 * (`WAITLIST_OPEN` / `WAITLIST_CLOSED` / `ON_REQUEST` are not) with at least as many seats as the
 * party's seated travelers; `seatsLeft` = the smallest seat count of the booked classes, left
 * `undefined` when it is 9 because 9 means "9 or more" (C‑9; the raw 1..9 value is on `bookableSeats`)
 * or when a flight is closed or missing; `reason` = the most severe of `schedule_changed` (cancelled,
 * or the flight now leaves at another time), `withdrawn` (departed, or the flight is not in the
 * response), `sold_out` (not available, class not listed, too few seats), `waitlist`, `on_request` —
 * for the module to raise `OfferUnavailableError{ reason }`. An offer that names no booking class is
 * judged on its best open class.
 *
 * The **static fallback** of §2.3 answers instead — `{ available, seatsLeft, bookableSeats, classes:
 * [], reason, static: true }` from the offer's own `numberOfBookableSeats` (`Offer.bookableSeats` /
 * `seatsLeft` for an `Offer` without raw; the smallest over the slices of a combined offer), available
 * unless that count is below the seated party (`'sold_out'`), `seatsLeft` again only below 9 — when
 * `options.static` is `true` (the live call was not made or failed; `envelope` may be anything) and
 * whenever the offer's content source is not one this API serves (`NDC`): a GDS answer does not
 * describe NDC inventory, so it must neither confirm nor withdraw such an offer.
 *
 * **Without `offer`** every `FlightAvailability` becomes an unpriced `SliceOffer` (`priced: false`):
 * `id` scoped under `ctx.sessionId`, `sliceIndex` ← `originDestinationId − 1`, one slice through
 * `search.js#fromItinerary` (carriers / aircraft / places from the dictionaries or `ctx.places`,
 * offsets when the zones are known, technical stops) whose segments also carry `availabilityClasses`
 * (normalised) and `closedStatus`; `cabin` is only the requested one (`ctx.cabin` / `ctx.params.cabin`)
 * and is absent otherwise; no `price` / `conditions`, empty `passengers` / `baggage.items`;
 * `available` / `reason` summarise the segments, `bookableSeats` / `seatsLeft` come from the best open
 * class of each flight; `emissionsKg` sums the segments' CO₂ for the requested cabin (the first figure
 * listed without one); the `FlightAvailability` stays on `raw`. An entry whose `id` is missing or
 * repeats is converted under a positional stand‑in, so ids stay unique within one answer.
 *
 * `envelope` is the response body, the unwrapped `HttpResponse` of it (`raw`) or the bare `data` array;
 * `dictionaries` come from the envelope, else from `ctx`.
 * @param {{ data?: Record<string, any>[], dictionaries?: Dictionaries, meta?: Record<string, any>, raw?: Record<string, any> }|Record<string, any>[]|null|undefined} envelope
 * @param {{ ctx?: ConvertContext, offer?: Offer|Record<string, any>, static?: boolean }} [options]
 * @returns {AvailabilityResult|UnpricedSliceOffer[]}
 */
export function fromAvailability(envelope, options = {}) {
  const o = isObject(options) ? options : {};
  const ctx = isObject(o.ctx) ? o.ctx : {};
  const env = unwrapEnvelope(envelope);
  if (o.offer !== undefined && o.offer !== null) {
    return assessOffer(o.offer, env, o.static === true);
  }
  const meta = isObject(env.meta) ? env.meta : {};
  const dictionaries = isObject(env.dictionaries)
    ? env.dictionaries
    : isObject(meta.dictionaries)
      ? meta.dictionaries
      : ctx.dictionaries;
  const data = objects(env.data);
  const ids = conversionIds(data);
  return data.map((availability, index) =>
    toSliceOffer(availability, ids[index], ctx, dictionaries)
  );
}
