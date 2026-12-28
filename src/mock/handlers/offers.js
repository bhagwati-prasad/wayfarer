/**
 * MSW handlers for the offer routes of the OTA backend (docs/api/05-search.md §3,
 * docs/BACKEND-MAPPING.md §1.2 / §2.3): the three Amadeus‑shaped operations this file owns —
 * `POST /v1/shopping/flight-offers/pricing` (also `offers.combine` and `itinerary.price`),
 * `POST /v1/shopping/flight-offers/upselling`, `POST /v1/shopping/availability/flight-availabilities`
 * — and the OTA‑defined `GET /v1/flights/offers/{id}` with its `/details`, `/fare-rules`, `/baggage`,
 * `/emissions`, `/price-lock` and `/seatmaps` sub‑routes. `createHandlers(options)` returns the
 * handlers of one backend. Behaviour:
 *
 * - **pricing** prices what was sent and echoes its ids, as Amadeus does. One offer flying the trip
 *   of `pricing.json` on its fare (AI 865 / AI 864, ECO VALUE, same party) gets that fixture; any
 *   other offer comes back as sent with generic `fareRules`, `included` and `bookingRequirements`
 *   built for its own segments and travelers; an offer whose id ends with `-changed` answers
 *   `pricing-price-changed.json` (or, when the fixture does not describe it, the same offer 598.50
 *   dearer per traveler with a 37200 warning); several offers are priced side by side (a combined
 *   pricing; an offer that leaves an airport before the one ahead of it has landed there answers
 *   2668 — local times of two different airports are never compared, C‑1). `included` is limited
 *   to the sub‑resources named in `?include=` when the parameter is present (`strictInclude: true`
 *   also drops it when the parameter is absent).
 * - **upselling** answers `upsell.json` for the offer it describes (matched by flights and party,
 *   `meta.oneWayUpselledCombinations[].flightOfferId` echoing the id sent) and `400` / 39397 for any
 *   other offer: it has no branded fares.
 * - **availability** answers the entries of `availability.json` for the origin‑destination they
 *   describe (DEL → BOM on 2027‑11‑20) and, for any other one, availabilities synthesised from the
 *   flights of the Amadeus search fixtures (booking classes and seat counts of the offers that fly
 *   them); `includedCarrierCodes` is honoured; an unknown route answers an empty list.
 * - **lookups by id** resolve, part by part for a `+`‑joined combined id, against the collection
 *   `offers.flightOffers` of the mock db (SDK offer id → raw `FlightOffer`; seeded from
 *   `options.offers`, and any other handlers file sharing the db may register what it returned),
 *   then against the search session the id is scoped under when the search handlers share the db
 *   (`search.sessions`, read only: `<session>:<wire id>` is the offer of that session and lives as
 *   long as it does — `410` once it expired, `404` for a wire id it never returned), then — for an
 *   upsold id (`<session>:u<base>:<wire id>`) — against `upsell.json`, else by wire id against
 *   `search-roundtrip.json`.
 *
 * Error scenarios are selected per route with `options.scenarios` (`{ pricing, upsell, availability,
 * lookup }`), per request with the header `X-Mock-Scenario`, or by an id marker: pricing
 * `not_combinable` (2668) · `invalid` / id `…-invalid` (4926) · `sold_out` / id `…-soldout` (34651) ·
 * `expired` / id `…-expired` (410 `OFFER_EXPIRED`) · `changed` / id `…-changed` · `error` (500);
 * upsell `none` / id `…-noupsell` (39397) · `error`; availability `closed` (every flight
 * `NOT_AVAILABLE`) · `empty` · `error`; lookup `missing` / id `…-missing` (404) · `expired` / id
 * `…-expired` (410). A pricing or upselling body without offers answers `400` / 32171.
 * Successes answer the Amadeus envelopes (`{ data, meta?, dictionaries, warnings?, included? }`) or
 * `{ data }` for the OTA‑defined routes; failures answer RFC 9457 `application/problem+json`
 * `{ type, title, status, detail, code, requestId }` with the Amadeus `errors[]` extension where an
 * Amadeus code applies (code and class per `adapters/amadeus/common.js#fromIssueArray`, C‑5).
 * Dev / test only: it prices nothing for real, keeps no module‑level mutable state (the state lives
 * in the db of one `createHandlers()` call and is read from it on every request, so `db.reset()`
 * starts over), writes to no collection but its own and must never be imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { fromIssueArray } from '../../adapters/amadeus/common.js';
import { add, money, multiply } from '../../utils/money.js';
import { createMockDb, isMockDb } from '../db.js';
import pricingFixture from '../fixtures/amadeus/pricing.json';
import priceChangedFixture from '../fixtures/amadeus/pricing-price-changed.json';
import upsellFixture from '../fixtures/amadeus/upsell.json';
import availabilityFixture from '../fixtures/amadeus/availability.json';
import searchRoundtrip from '../fixtures/amadeus/search-roundtrip.json';
import searchOnewayOut from '../fixtures/amadeus/search-oneway-out.json';
import searchOnewayIn from '../fixtures/amadeus/search-oneway-in.json';
import searchInternational from '../fixtures/amadeus/search-international.json';
import searchMulticity from '../fixtures/amadeus/search-multicity.json';
import notCombinableError from '../fixtures/amadeus/errors/2668-parameter-combination-invalid.json';
import invalidDataError from '../fixtures/amadeus/errors/4926-invalid-data-received.json';
import sellFailureError from '../fixtures/amadeus/errors/34651-segment-sell-failure.json';
import noUpsellError from '../fixtures/amadeus/errors/39397-no-upsell-offers.json';
import baggageFixture from '../fixtures/offers/baggage.json';
import detailsFixture from '../fixtures/offers/details.json';
import emissionsFixture from '../fixtures/offers/emissions.json';
import fareRulesFixture from '../fixtures/offers/fare-rules.json';
import priceLockFixture from '../fixtures/offers/price-lock.json';
import seatMapFixture from '../fixtures/offers/seatmap.json';

/** @typedef {Record<string, any>} FlightOffer  Raw Amadeus `FlightOffer`. */

/**
 * Options of `createHandlers`.
 * @typedef {Object} OffersMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default: the clock of the db).
 * @property {boolean} [requireAuth]  Answer `401` without an `Authorization` header (default
 *   `false`: the offer routes are open in the default access policy).
 * @property {import('../db.js').MockDb} [db]  Shared mock state; a private one otherwise.
 * @property {Record<string, FlightOffer>} [offers]  Offers known by id (SDK id → raw `FlightOffer`),
 *   registered in the db collection `offers.flightOffers`.
 * @property {{ pricing?: string, upsell?: string, availability?: string, lookup?: string }} [scenarios]
 *   Scenario answered by a route for every request (see the file header); a request header
 *   `X-Mock-Scenario` wins.
 * @property {boolean} [strictInclude]  Return `included` sub‑resources only when `?include=` names
 *   them (default `false`: a request without the parameter gets them all, as the fixture has them).
 * @property {number} [sessionTtlMs]  Validity stamped as `meta.expiresAt` on lookups (default 30 min).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const DEFAULT_TTL_MS = 30 * 60 * 1000;
/** Name of the db collection this file owns: SDK offer id → raw `FlightOffer`. */
const OFFERS_COLLECTION = 'offers.flightOffers';
/** Bookkeeping of this file in the db: which backends seeded their `options.offers` already. */
const SEEDS_COLLECTION = 'offers.seeds';
/** Collection of the search handlers (read only here): session id → `{ envelope, expiresAt }`. */
const SEARCH_SESSIONS = 'search.sessions';
const MAX_OFFERS = 6;
/** What a `changed` pricing adds per traveler when the fixture does not describe the trip. */
const CHANGE_PER_TRAVELER = '598.50';
const SEARCH_FIXTURES = Object.freeze([
  searchRoundtrip,
  searchOnewayOut,
  searchOnewayIn,
  searchInternational,
  searchMulticity,
]);

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  OFFER_EXPIRED: 'Offer expired',
  INTERNAL_ERROR: 'Internal error',
});

/** Amadeus issue for a request body that lacks its mandatory part. */
const MISSING_DATA = Object.freeze({
  status: 400,
  code: 32171,
  title: 'MANDATORY DATA MISSING',
  detail: 'At least one flight offer is required',
  source: Object.freeze({ pointer: '/data/flightOffers' }),
});

/** Amadeus issue for a failure of the provider itself. */
const SYSTEM_ERROR = Object.freeze({
  status: 500,
  code: 141,
  title: 'SYSTEM ERROR HAS OCCURRED',
  detail: 'The provider did not answer',
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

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

/** @template T @param {T[]} list @returns {T[]} distinct values, first occurrence kept */
function uniq(list) {
  return [...new Set(list)];
}

/** Array of plain objects out of anything. */
function objects(list) {
  return Array.isArray(list) ? list.filter(isObject) : [];
}

/** Segments of a raw offer (or availability) in itinerary order. */
function segmentsOf(offer) {
  if (Array.isArray(offer.segments)) return objects(offer.segments);
  return objects(offer.itineraries).flatMap((it) => objects(it.segments));
}

/** `travelerPricings[]` of a raw offer. */
function travelersOf(offer) {
  return objects(offer.travelerPricings);
}

/** `fareDetailsBySegment[]` of a traveler pricing. */
function fareDetails(tp) {
  return objects(tp.fareDetailsBySegment);
}

/** One flight as carrier + number + origin + local departure to the minute. */
function flightKey(segment) {
  const departure = isObject(segment.departure) ? segment.departure : {};
  return `${segment.carrierCode}${segment.number}@${departure.iataCode}@${String(departure.at ?? '').slice(0, 16)}`;
}

/** The flights of a list of segments, in order. */
function signature(segments) {
  return segments.map(flightKey).join('|');
}

/** True when two raw offers fly the same flights for the same number of travelers. */
function sameTrip(a, b) {
  const flights = signature(segmentsOf(a));
  return (
    flights !== '' &&
    flights === signature(segmentsOf(b)) &&
    travelersOf(a).length === travelersOf(b).length
  );
}

/** The fare of the first traveler, flight by flight: fare basis, booking class and brand. */
function fareOf(offer) {
  return fareDetails(travelersOf(offer)[0] ?? {})
    .map((d) => `${d.fareBasis}/${d.class}/${d.brandedFare}`)
    .join('|');
}

/** True when two raw offers are the same trip sold on the same fare. */
function sameOffer(a, b) {
  return sameTrip(a, b) && fareOf(a) === fareOf(b);
}

/** Normalised scenario name (`Not-Combinable` → `not_combinable`), `undefined` when empty. */
function scenarioName(value) {
  const name = str(value);
  return name === undefined ? undefined : name.toLowerCase().replace(/[\s-]+/g, '_');
}

/** Entries of a wire map with every value passed through `fn`. */
function mapValues(table, fn) {
  return Object.fromEntries(
    Object.entries(isObject(table) ? table : {}).map(([k, v]) => [k, fn(v)])
  );
}

/** `code → value` tables of every Amadeus fixture, merged (a constant lookup, never written). */
const DICTIONARIES = Object.freeze(
  [pricingFixture, upsellFixture, availabilityFixture, ...SEARCH_FIXTURES].reduce(
    (acc, fixture) => {
      const dictionaries = isObject(fixture.dictionaries) ? fixture.dictionaries : {};
      for (const key of ['locations', 'aircraft', 'currencies', 'carriers']) {
        acc[key] = { ...acc[key], ...(isObject(dictionaries[key]) ? dictionaries[key] : {}) };
      }
      return acc;
    },
    { locations: {}, aircraft: {}, currencies: {}, carriers: {} }
  )
);

/** The `dictionaries` of a response about these offers / availabilities: only the codes they use. */
function dictionariesFor(items) {
  const segments = items.flatMap(segmentsOf);
  const pickFrom = (table, codes) =>
    Object.fromEntries(
      uniq(codes.filter((c) => typeof c === 'string' && table[c] !== undefined)).map((c) => [
        c,
        table[c],
      ])
    );
  /** @type {Record<string, unknown>} */
  const out = {};
  const locations = pickFrom(
    DICTIONARIES.locations,
    segments.flatMap((s) => [s.departure?.iataCode, s.arrival?.iataCode])
  );
  const aircraft = pickFrom(
    DICTIONARIES.aircraft,
    segments.map((s) => s.aircraft?.code)
  );
  const carriers = pickFrom(
    DICTIONARIES.carriers,
    segments.flatMap((s) => [s.carrierCode, s.operating?.carrierCode])
  );
  const currencies = pickFrom(
    DICTIONARIES.currencies,
    items.map((item) => item.price?.currency)
  );
  if (Object.keys(locations).length) out.locations = locations;
  if (Object.keys(aircraft).length) out.aircraft = aircraft;
  if (Object.keys(currencies).length) out.currencies = currencies;
  if (Object.keys(carriers).length) out.carriers = carriers;
  return out;
}

/**
 * A fixture offer under the ids of the offer that was sent: offer id, segment ids (by position) and
 * traveler ids (by position), with every reference inside the offer following.
 * @param {FlightOffer} template
 * @param {FlightOffer} sent
 * @returns {{ offer: FlightOffer, ids: { offers: Map<string, string>, segments: Map<string, string>, travelers: Map<string, string> } }}
 */
function adopt(template, sent) {
  const offer = copy(template);
  const ids = { offers: new Map(), segments: new Map(), travelers: new Map() };
  ids.offers.set(String(template.id), String(sent.id));
  offer.id = String(sent.id);
  const sentSegments = segmentsOf(sent);
  segmentsOf(offer).forEach((segment, i) => {
    const to = sentSegments[i]?.id;
    if (to === undefined || to === null) return;
    ids.segments.set(String(segment.id), String(to));
    segment.id = String(to);
  });
  const sentTravelers = travelersOf(sent);
  travelersOf(offer).forEach((tp, i) => {
    const to = sentTravelers[i]?.travelerId;
    if (to !== undefined && to !== null) ids.travelers.set(String(tp.travelerId), String(to));
  });
  const rename = (map, id) => map.get(String(id)) ?? id;
  for (const tp of travelersOf(offer)) {
    tp.travelerId = rename(ids.travelers, tp.travelerId);
    if (tp.associatedAdultId !== undefined) {
      tp.associatedAdultId = rename(ids.travelers, tp.associatedAdultId);
    }
    for (const detail of fareDetails(tp)) detail.segmentId = rename(ids.segments, detail.segmentId);
  }
  return { offer, ids };
}

/** `included` / `bookingRequirements` of a fixture, following the ids `adopt` assigned. */
function adoptReferences(body, ids) {
  const rename = (map, id) => map.get(String(id)) ?? id;
  const list = (map, values) =>
    Array.isArray(values) ? values.map((v) => rename(map, v)) : values;
  const included = isObject(body.included) ? body.included : {};
  for (const fee of Object.values(included['credit-card-fees'] ?? {})) {
    if (isObject(fee)) fee.flightOfferId = rename(ids.offers, fee.flightOfferId);
  }
  for (const key of ['bags', 'other-services']) {
    for (const service of Object.values(included[key] ?? {})) {
      if (!isObject(service)) continue;
      service.segmentIds = list(ids.segments, service.segmentIds);
      service.travelerIds = list(ids.travelers, service.travelerIds);
    }
  }
  for (const rule of Object.values(included['detailed-fare-rules'] ?? {})) {
    if (isObject(rule)) rule.segmentId = rename(ids.segments, rule.segmentId);
  }
  const requirements = isObject(body.data?.bookingRequirements)
    ? body.data.bookingRequirements
    : {};
  for (const entry of objects(requirements.travelerRequirements)) {
    entry.travelerId = rename(ids.travelers, entry.travelerId);
  }
  for (const entry of objects(requirements.threeDomainSecureRequirements)) {
    entry.flightOfferIds = list(ids.offers, entry.flightOfferIds);
  }
}

/** Generic `included` for offers the fixture does not describe, built on its entries. */
function includedFor(offers) {
  const template = pricingFixture.included;
  const segmentIds = offers.flatMap((o) => segmentsOf(o).map((s) => String(s.id)));
  const travelerIds = uniq(
    offers.flatMap((o) =>
      travelersOf(o)
        .filter((tp) => tp.travelerType !== 'HELD_INFANT')
        .map((tp) => String(tp.travelerId))
    )
  );
  const currency = str(offers[0]?.price?.currency) ?? 'INR';
  const service = (entry) => ({
    ...copy(entry),
    price: { ...entry.price, currencyCode: currency },
    segmentIds: entry.segmentIds.length === 1 ? segmentIds.slice(0, 1) : segmentIds,
    travelerIds,
  });
  /** @type {Record<string, unknown>} */
  const fees = {};
  /** @type {Record<string, unknown>} */
  const rules = {};
  const notes = Object.values(template['detailed-fare-rules'])[0].fareNotes;
  for (const offer of offers) {
    for (const fee of Object.values(template['credit-card-fees'])) {
      fees[String(Object.keys(fees).length + 1)] = {
        ...fee,
        currency,
        flightOfferId: String(offer.id),
      };
    }
    const details = fareDetails(travelersOf(offer)[0] ?? {});
    for (const segment of segmentsOf(offer)) {
      const detail = details.find((d) => String(d.segmentId) === String(segment.id)) ?? {};
      rules[String(Object.keys(rules).length + 1)] = {
        fareBasis: str(detail.fareBasis) ?? 'YOW',
        name:
          str(detail.brandedFareLabel) ?? str(detail.brandedFare) ?? str(detail.cabin) ?? 'FARE',
        segmentId: String(segment.id),
        fareNotes: copy(notes),
      };
    }
  }
  return {
    'credit-card-fees': fees,
    bags: mapValues(template.bags, service),
    'other-services': mapValues(template['other-services'], service),
    'detailed-fare-rules': rules,
  };
}

/** Generic `bookingRequirements`: documents are asked for when a flight crosses a border. */
function requirementsFor(offers) {
  const base = pricingFixture.data.bookingRequirements;
  const country = (iata) => DICTIONARIES.locations[iata]?.countryCode;
  const international = offers.flatMap(segmentsOf).some((s) => {
    const from = country(s.departure?.iataCode);
    const to = country(s.arrival?.iataCode);
    return from !== undefined && to !== undefined && from !== to;
  });
  return {
    emailAddressRequired: base.emailAddressRequired,
    mobilePhoneNumberRequired: base.mobilePhoneNumberRequired,
    phoneCountryCodeRequired: base.phoneCountryCodeRequired,
    travelerRequirements: uniq(
      offers.flatMap((o) => travelersOf(o).map((tp) => String(tp.travelerId)))
    ).map((travelerId) => ({
      travelerId,
      genderRequired: true,
      dateOfBirthRequired: true,
      documentRequired: international,
    })),
  };
}

/** An offer priced as it was sent; `fareRules` attached when asked for and not there yet. */
function pricedAsSent(offer, withRules) {
  const priced = copy(offer);
  priced.type = 'flight-offer';
  if (withRules && !isObject(priced.fareRules)) {
    priced.fareRules = {
      ...copy(pricingFixture.data.flightOffers[0].fareRules),
      currency: str(priced.price?.currency) ?? 'INR',
    };
  }
  return priced;
}

/** Make a priced offer dearer by `CHANGE_PER_TRAVELER` per traveler (exact decimal arithmetic). */
function raisePrice(offer) {
  const price = isObject(offer.price) ? offer.price : {};
  const currency = str(price.currency);
  if (currency === undefined) return;
  const step = money(CHANGE_PER_TRAVELER, currency);
  const raise = (amount, by) => add(money(String(amount), currency), by).amount;
  let travelers = 0;
  for (const tp of travelersOf(offer)) {
    if (!isObject(tp.price) || tp.price.total === undefined) continue;
    tp.price.total = raise(tp.price.total, step);
    if (tp.price.base !== undefined) tp.price.base = raise(tp.price.base, step);
    travelers += 1;
  }
  const delta = multiply(step, Math.max(travelers, 1));
  for (const key of ['total', 'grandTotal', 'base']) {
    if (price[key] !== undefined) price[key] = raise(price[key], delta);
  }
}

/**
 * True when an offer of one request leaves an airport before the offer ahead of it has landed
 * there. Amadeus times are local wall clocks without an offset (C‑1), so only two times of the
 * same airport are compared; an open jaw is left to the scenario options.
 */
function overlaps(offers) {
  for (let i = 1; i < offers.length; i++) {
    const previous = segmentsOf(offers[i - 1]);
    const next = segmentsOf(offers[i]);
    const arrival = previous[previous.length - 1]?.arrival;
    const departure = next[0]?.departure;
    const landed = str(arrival?.at);
    const leaves = str(departure?.at);
    if (landed === undefined || leaves === undefined) continue;
    if (str(arrival.iataCode) === str(departure.iataCode) && leaves < landed) return true;
  }
  return false;
}

/**
 * Every itinerary the Amadeus search fixtures know, with the booking classes its offers sell.
 * @returns {Map<string, { segments: Record<string, any>[], duration: string|undefined, source: string, classes: Map<string, Map<string, number>> }>}
 */
function buildInventory() {
  const inventory = new Map();
  for (const fixture of SEARCH_FIXTURES) {
    for (const offer of objects(fixture.data)) {
      const details = fareDetails(travelersOf(offer)[0] ?? {});
      for (const itinerary of objects(offer.itineraries)) {
        const segments = objects(itinerary.segments);
        const key = signature(segments);
        if (key === '') continue;
        if (!inventory.has(key)) {
          inventory.set(key, {
            segments,
            duration: str(itinerary.duration),
            source: str(offer.source) ?? 'GDS',
            classes: new Map(),
          });
        }
        const entry = inventory.get(key);
        const seats = Math.min(9, Math.max(1, Number(offer.numberOfBookableSeats) || 9));
        for (const segment of segments) {
          const booked = str(
            details.find((d) => String(d.segmentId) === String(segment.id))?.class
          );
          if (booked === undefined) continue;
          const flight = flightKey(segment);
          if (!entry.classes.has(flight)) entry.classes.set(flight, new Map());
          const known = entry.classes.get(flight);
          known.set(booked, Math.max(known.get(booked) ?? 0, seats));
        }
      }
    }
  }
  return inventory;
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the MSW handlers of one mock offers backend. Effects: none until a request is handled
 * (then a timer when `delayMs` is set); `options.offers` are registered in the db at creation.
 * @param {OffersMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const db = isMockDb(o.db)
    ? o.db
    : createMockDb(typeof o.now === 'function' ? { now: o.now } : {});
  const now = typeof o.now === 'function' ? o.now : () => db.now();
  const requireAuth = o.requireAuth === true;
  const strictInclude = o.strictInclude === true;
  const ttlMs =
    typeof o.sessionTtlMs === 'number' && o.sessionTtlMs > 0 ? o.sessionTtlMs : DEFAULT_TTL_MS;
  const scenarios = isObject(o.scenarios) ? o.scenarios : {};

  // ── state of this backend: the offers it can look up by id, in the db ──
  const seeds = Object.entries(isObject(o.offers) ? o.offers : {}).filter(([, offer]) =>
    isObject(offer)
  );

  /**
   * The offers known by id: the collection of the db, read on every use (a `db.reset()` replaces
   * it) and seeded with `options.offers` once per db — at creation, and again after a reset.
   * @returns {Map<string, FlightOffer>}
   */
  function known() {
    const collection = db.collection(OFFERS_COLLECTION);
    const bookkeeping = db.collection(SEEDS_COLLECTION);
    const seeded = bookkeeping.get('backends') ?? new Set();
    if (!seeded.has(seeds)) {
      seeded.add(seeds);
      bookkeeping.set('backends', seeded);
      for (const [id, offer] of seeds) collection.set(id, copy(offer));
    }
    return collection;
  }
  known();

  /** The itineraries of the search fixtures, walked once by a backend asked for availability. */
  let inventory = null;

  // ── responses ──

  /** @param {Request} request @returns {string} */
  function requestIdOf(request) {
    return request.headers.get('x-request-id') || db.nextId('req_mock');
  }

  /** @param {string} code @returns {string} problem type URL */
  function typeOf(code) {
    return `${DEFAULT_BASE_URL}/problems/${code.toLowerCase().replace(/_/g, '-')}`;
  }

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`NOT_FOUND`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   */
  function problem(request, status, code, detail, extensions = {}) {
    const requestId = requestIdOf(request);
    return HttpResponse.json(
      {
        type: typeOf(code),
        title: TITLES[code] || code,
        status,
        detail,
        code,
        requestId,
        ...extensions,
      },
      { status, headers: { 'Content-Type': 'application/problem+json', 'X-Request-Id': requestId } }
    );
  }

  /**
   * Problem response for an Amadeus failure: `title` / `detail` from the first issue, the canonical
   * SDK `code` (and `reason`) of the C‑5 table, the issues verbatim as the `errors` extension.
   * @param {Request} request
   * @param {number} status
   * @param {Record<string, unknown>[]} errors  Amadeus `Issue[]`
   */
  function amadeusProblem(request, status, errors) {
    const requestId = requestIdOf(request);
    const mapped = fromIssueArray(copy(errors), { httpStatus: status, requestId }).problem;
    const { type: _blank, ...rest } = mapped;
    return HttpResponse.json(
      { type: typeOf(String(mapped.code)), ...rest, detail: mapped.detail ?? mapped.title },
      { status, headers: { 'Content-Type': 'application/problem+json', 'X-Request-Id': requestId } }
    );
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
   * Wrap a resolver: optional latency, the auth gate, `Reply` → problem document.
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   */
  function handle(resolver) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      if (requireAuth && !info.request.headers.get('authorization')) {
        return problem(info.request, 401, 'UNAUTHENTICATED', 'Sign in to look at offers', {
          reason: 'unauthenticated',
        });
      }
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

  /**
   * One handler per distinct method + URL among `keys` (several keys share the pricing path).
   * @param {string[]} keys
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   * @returns {import('msw').HttpHandler[]}
   */
  function route(keys, resolver) {
    const table = endpoints.all();
    const seen = new Set();
    /** @type {import('msw').HttpHandler[]} */
    const out = [];
    for (const key of keys) {
      const method = String(table[key]?.method ?? 'GET').toLowerCase();
      const target = url(key);
      if (seen.has(`${method} ${target}`) || typeof http[method] !== 'function') continue;
      seen.add(`${method} ${target}`);
      out.push(http[method](target, handle(resolver)));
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

  /** Scenario of a request: the `X-Mock-Scenario` header, else the option of the route. */
  function scenarioOf(request, name) {
    return scenarioName(request.headers.get('x-mock-scenario')) ?? scenarioName(scenarios[name]);
  }

  /** Scenario an offer id asks for through its suffix (`…-changed`), if any. */
  function markerOf(offers, markers) {
    for (const offer of offers) {
      const id = String(offer.id ?? '');
      for (const [suffix, scenario] of Object.entries(markers)) {
        if (id.endsWith(suffix)) return scenario;
      }
    }
    return undefined;
  }

  // ── pricing ──

  /** `included` limited to what `?include=` names (csv or repeated). */
  function limitIncluded(body, request) {
    const params = new URL(request.url).searchParams.getAll('include');
    const wanted = params
      .flatMap((p) => p.split(','))
      .map((p) => p.trim())
      .filter(Boolean);
    if (wanted.length === 0) {
      if (strictInclude) delete body.included;
      return;
    }
    const included = isObject(body.included) ? body.included : {};
    body.included = Object.fromEntries(
      Object.entries(included).filter(([k]) => wanted.includes(k))
    );
    if (Object.keys(body.included).length === 0) delete body.included;
  }

  /** The pricing answer for one offer. */
  function priceOne(sent, changed, withRules) {
    // The fixtures describe one fare of one trip; `pricing-price-changed.json` is that same offer
    // after its fare moved (another booking class), so the request is compared with `pricing.json`.
    const fixture = changed ? priceChangedFixture : pricingFixture;
    const template = fixture.data.flightOffers[0];
    if (sameOffer(sent, pricingFixture.data.flightOffers[0])) {
      const body = copy(fixture);
      const { offer, ids } = adopt(template, sent);
      body.data.flightOffers = [offer];
      adoptReferences(body, ids);
      return body;
    }
    const priced = pricedAsSent(sent, withRules);
    /** @type {Record<string, any>} */
    const body = {
      data: {
        type: 'flight-offers-pricing',
        flightOffers: [priced],
        bookingRequirements: requirementsFor([priced]),
      },
      included: includedFor([priced]),
      dictionaries: dictionariesFor([priced]),
    };
    if (changed) {
      const before = priced.price?.grandTotal;
      raisePrice(priced);
      body.warnings = [
        {
          status: 200,
          code: 37200,
          title: 'PRICE DISCREPANCY',
          detail: `Current grandTotal price (${priced.price?.grandTotal}) is different from request (${before})`,
          source: { pointer: '/data/flightOffers/0/price/grandTotal' },
        },
      ];
    }
    return body;
  }

  const pricing = route(['offers.reprice', 'offers.combine'], async ({ request }) => {
    const body = await bodyOf(request);
    const data = isObject(body.data) ? body.data : {};
    const sent = objects(data.flightOffers);
    if (sent.length === 0) return amadeusProblem(request, 400, [MISSING_DATA]);
    const scenario =
      scenarioOf(request, 'pricing') ??
      markerOf(sent, {
        '-changed': 'changed',
        '-invalid': 'invalid',
        '-soldout': 'sold_out',
        '-expired': 'expired',
      });
    if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
    if (scenario === 'expired') {
      throw new Reply(410, 'OFFER_EXPIRED', 'The offer is no longer valid: search again', {
        offerId: String(sent[0].id),
      });
    }
    if (scenario === 'invalid' || sent.length > MAX_OFFERS) {
      return amadeusProblem(request, 400, invalidDataError.errors);
    }
    if (scenario === 'sold_out') return amadeusProblem(request, 400, sellFailureError.errors);
    if (scenario === 'not_combinable' || overlaps(sent)) {
      return amadeusProblem(request, 400, notCombinableError.errors);
    }
    const withRules = data.additionalInformation?.fareRules !== false;
    const changed = scenario === 'changed';
    /** @type {Record<string, any>} */
    let answer;
    if (sent.length === 1) {
      answer = priceOne(sent[0], changed, withRules);
    } else {
      const priced = sent.map((offer) => pricedAsSent(offer, withRules));
      if (changed) priced.forEach(raisePrice);
      answer = {
        data: {
          type: 'flight-offers-pricing',
          flightOffers: priced,
          bookingRequirements: requirementsFor(priced),
        },
        included: includedFor(priced),
        dictionaries: dictionariesFor(priced),
      };
    }
    limitIncluded(answer, request);
    return HttpResponse.json(answer);
  });

  // ── upselling ──

  const upselling = route(['offers.brandedFares'], async ({ request }) => {
    const body = await bodyOf(request);
    const sent = objects(isObject(body.data) ? body.data.flightOffers : undefined);
    if (sent.length === 0) return amadeusProblem(request, 400, [MISSING_DATA]);
    const scenario = scenarioOf(request, 'upsell') ?? markerOf(sent, { '-noupsell': 'none' });
    if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
    const base = sent.find((offer) => sameTrip(offer, upsellFixture.data[0]));
    if (scenario === 'none' || !base) return amadeusProblem(request, 400, noUpsellError.errors);
    const answer = copy(upsellFixture);
    answer.meta.oneWayUpselledCombinations = [
      {
        flightOfferId: String(base.id),
        upselledFlightOfferIds: answer.data.map((offer) => String(offer.id)),
      },
    ];
    return HttpResponse.json(answer);
  });

  // ── availability ──

  /** An availability synthesised from one known itinerary. */
  function synthesise(entry, carriers) {
    if (carriers && !entry.segments.every((s) => carriers.includes(s.carrierCode)))
      return undefined;
    return {
      type: 'flight-availability',
      id: '',
      originDestinationId: '',
      source: entry.source,
      instantTicketingRequired: false,
      paymentCardRequired: false,
      ...(entry.duration ? { duration: entry.duration } : {}),
      segments: entry.segments.map((segment) => {
        const classes = [...(entry.classes.get(flightKey(segment)) ?? new Map())];
        const extended = copy(segment);
        if (classes.length) {
          extended.availabilityClasses = classes.map(([booked, seats]) => ({
            numberOfBookableSeats: seats,
            class: booked,
          }));
        } else {
          extended.closedStatus = 'NOT_AVAILABLE';
        }
        return extended;
      }),
    };
  }

  const availability = route(['offers.availability'], async ({ request }) => {
    const body = await bodyOf(request);
    const requested = objects(body.originDestinations);
    if (requested.length === 0) {
      return amadeusProblem(request, 400, [
        {
          ...MISSING_DATA,
          detail: 'At least one origin-destination is required',
          source: { pointer: '/originDestinations' },
        },
      ]);
    }
    const scenario = scenarioOf(request, 'availability');
    if (scenario === 'error') return amadeusProblem(request, 500, [SYSTEM_ERROR]);
    const criteria = isObject(body.searchCriteria) ? body.searchCriteria : {};
    const included = criteria.flightFilters?.carrierRestrictions?.includedCarrierCodes;
    const carriers = Array.isArray(included) && included.length ? included.map(String) : undefined;
    if (inventory === null) inventory = buildInventory();

    /** @type {Record<string, any>[]} */
    const data = [];
    /** Entries built from the search fixtures (the others are the availability fixture's). */
    const synthesised = [];
    for (const od of scenario === 'empty' ? [] : requested) {
      const origin = str(od.originLocationCode);
      const destination = str(od.destinationLocationCode);
      const date = str(od.departureDateTime?.date);
      const serves = (segments) =>
        segments.length > 0 &&
        segments[0].departure?.iataCode === origin &&
        segments[segments.length - 1].arrival?.iataCode === destination &&
        String(segments[0].departure?.at ?? '').slice(0, 10) === date;
      const fromFixture = objects(availabilityFixture.data)
        .filter((entry) => serves(segmentsOf(entry)))
        .filter(
          (entry) => !carriers || segmentsOf(entry).every((s) => carriers.includes(s.carrierCode))
        )
        .map(copy);
      const found = fromFixture.length
        ? fromFixture
        : [...inventory.values()]
            .filter((entry) => serves(entry.segments))
            .map((entry) => synthesise(entry, carriers))
            .filter(isObject);
      for (const entry of found) {
        entry.originDestinationId = String(od.id ?? data.length + 1);
        data.push(entry);
        if (fromFixture.length === 0) synthesised.push(entry);
      }
    }
    // Ids are scoped to the response: availabilities `1..n`, segments numbered across all of them.
    let segmentCount = 0;
    data.forEach((entry, index) => {
      entry.id = String(index + 1);
      for (const segment of segmentsOf(entry)) {
        segmentCount += 1;
        segment.id = String(segmentCount);
        if (scenario === 'closed') {
          delete segment.availabilityClasses;
          segment.closedStatus = 'NOT_AVAILABLE';
        }
      }
    });
    // The fixture's own dictionaries describe its entries; synthesised ones get what they use.
    const dictionaries = dictionariesFor(synthesised);
    if (synthesised.length < data.length) {
      for (const [key, table] of Object.entries(copy(availabilityFixture.dictionaries))) {
        dictionaries[key] = { ...table, ...(isObject(dictionaries[key]) ? dictionaries[key] : {}) };
      }
    }
    return HttpResponse.json({ meta: { count: data.length }, data, dictionaries });
  });

  // ── lookups by id (OTA‑defined) ──

  /**
   * The search session a scope names, when the search handlers share this db (they own the
   * collection; it is only read here).
   * @param {string|undefined} scope
   * @returns {{ envelope: Record<string, any>, expiresAt: number }|undefined}
   */
  function searchSession(scope) {
    if (scope === undefined || !db.has(SEARCH_SESSIONS)) return undefined;
    const session = db.collection(SEARCH_SESSIONS).get(scope);
    return isObject(session) && isObject(session.envelope) ? session : undefined;
  }

  /**
   * One part of an offer id. `part` is relative to the session the whole id starts with (`lead`):
   * a wire id (`13`), an upsold offer (`u2:3`) or — in a combined id — a slice offer of a fan‑out
   * search, which keeps the id it has under the session of its own slice (`s1-0:2`, C‑8).
   * @param {string} part
   * @param {string|undefined} lead
   * @param {boolean} alone  the part is the whole id
   * @returns {{ sdkId: string, offer: FlightOffer|undefined, session?: { expiresAt: number } }}
   */
  function resolvePart(part, lead, alone) {
    const at = part.lastIndexOf(':');
    const scope = at < 0 ? undefined : part.slice(0, at);
    const wireId = at < 0 ? part : part.slice(at + 1);
    const qualified = lead === undefined ? part : `${lead}:${part}`;
    const ownSession = searchSession(scope);
    const upsold = scope !== undefined && !ownSession && /^u/.test(scope);
    const sdkId = alone || scope === undefined || upsold ? qualified : part;
    const registered = known().get(sdkId) ?? known().get(qualified) ?? known().get(part);
    if (isObject(registered)) return { sdkId, offer: copy(registered) };
    const byWireId = (list) => objects(list).find((f) => String(f.id) === wireId);
    const session = scope === undefined ? searchSession(lead) : ownSession;
    if (session) return { sdkId, offer: copy(byWireId(session.envelope.data)), session };
    return { sdkId, offer: copy(byWireId((upsold ? upsellFixture : searchRoundtrip).data)) };
  }

  /**
   * The raw offer(s) an SDK offer id stands for (see the file header for the order of the sources).
   * @param {Request} request
   * @param {string} id
   * @returns {{ id: string, sessionId: string, offers: FlightOffer[], ids: string[], expiresAt: number }}
   */
  function lookup(request, id) {
    const scenario = scenarioOf(request, 'lookup');
    const gone = () =>
      new Reply(410, 'OFFER_EXPIRED', `Offer ${id} is no longer valid: search again`, {
        offerId: id,
      });
    if (scenario === 'expired' || id.endsWith('-expired')) throw gone();
    const colon = id.indexOf(':');
    const lead = colon > 0 ? id.slice(0, colon) : undefined;
    const sessionId = lead ?? 'mock-session';
    const registered = known().get(id);
    if (isObject(registered)) {
      return { id, sessionId, offers: [copy(registered)], ids: [id], expiresAt: now() + ttlMs };
    }
    const local = lead === undefined ? id : id.slice(colon + 1);
    const parts = local.split('+');
    const found = parts.map((part) => resolvePart(part, lead, parts.length === 1));
    if (scenario === 'missing' || id.endsWith('-missing') || found.some((f) => !f.offer)) {
      throw new Reply(404, 'NOT_FOUND', `Offer ${id} was not found`, { offerId: id });
    }
    // An offer of a cached search lives as long as its session does.
    const deadlines = found
      .map((f) => (f.session ? Number(f.session.expiresAt) : NaN))
      .filter((at) => Number.isFinite(at));
    const expiresAt = deadlines.length ? Math.min(...deadlines) : now() + ttlMs;
    if (expiresAt <= now()) throw gone();
    return {
      id,
      sessionId,
      offers: found.map((f) => /** @type {FlightOffer} */ (f.offer)),
      ids: parts.length === 1 ? [id] : found.map((f) => f.sdkId),
      expiresAt,
    };
  }

  /** SDK id of a segment of a looked‑up offer (`<offer id>:<segment id>`). */
  function segmentRef(found, offer, segment) {
    return `${found.ids[found.offers.indexOf(offer)]}:${segment.id}`;
  }

  /** A fixture amount in the currency of the looked‑up offer. */
  function inCurrency(found, value) {
    const currency = str(found.offers[0]?.price?.currency);
    return currency && isObject(value) ? { ...value, currency } : value;
  }

  const lookups = [
    ...route(['offers.get'], ({ request, params }) => {
      const found = lookup(request, String(params.id));
      return HttpResponse.json({
        data: found.offers.length === 1 ? found.offers[0] : found.offers,
        meta: {
          sessionId: found.sessionId,
          expiresAt: iso(found.expiresAt),
          count: found.offers.length,
        },
        dictionaries: dictionariesFor(found.offers),
      });
    }),

    ...route(['offers.details'], ({ request, params }) => {
      const found = lookup(request, String(params.id));
      /** @type {Record<string, unknown>} */
      const amenitiesBySegment = {};
      for (const offer of found.offers) {
        for (const segment of segmentsOf(offer)) {
          amenitiesBySegment[segmentRef(found, offer, segment)] = copy(detailsFixture.amenities);
        }
      }
      return HttpResponse.json({
        data: {
          id: found.id,
          fareRules: { ...copy(fareRulesFixture), raw: [] },
          amenitiesBySegment,
          warnings: copy(detailsFixture.warnings),
          onTimePct: detailsFixture.onTimePct,
        },
      });
    }),

    ...route(['offers.fareRules'], ({ request, params }) => {
      lookup(request, String(params.id));
      const full = new URL(request.url).searchParams.get('full') === 'true';
      const rules = copy(fareRulesFixture);
      if (!full) rules.raw = [];
      return HttpResponse.json({ data: rules });
    }),

    ...route(['offers.baggageOptions'], ({ request, params }) => {
      const found = lookup(request, String(params.id));
      return HttpResponse.json({
        data: copy(baggageFixture).map((service) => ({
          ...service,
          price: inCurrency(found, service.price),
        })),
      });
    }),

    ...route(['offers.emissions'], ({ request, params }) => {
      const found = lookup(request, String(params.id));
      // The first figure each segment states (LB converted), else the fixture's estimate.
      const weights = found.offers.flatMap(segmentsOf).map((segment) => {
        const figure = objects(segment.co2Emissions)[0];
        const weight = Number(figure?.weight);
        if (!Number.isFinite(weight)) return undefined;
        return figure.weightUnit === 'LB' ? weight * 0.4536 : weight;
      });
      const kg = weights.every((w) => w !== undefined)
        ? Math.round(weights.reduce((acc, w) => acc + w, 0) * 10) / 10
        : emissionsFixture.kg;
      return HttpResponse.json({ data: { kg, vsTypicalPct: emissionsFixture.vsTypicalPct } });
    }),

    ...route(['offers.priceLockOptions'], ({ request, params }) => {
      const found = lookup(request, String(params.id));
      // A fare that must be ticketed at once cannot be frozen.
      const options = found.offers.some((offer) => offer.instantTicketingRequired === true)
        ? []
        : copy(priceLockFixture).map((option) => ({
            ...option,
            fee: inCurrency(found, option.fee),
            capAmount: inCurrency(found, option.capAmount),
          }));
      return HttpResponse.json({ data: options });
    }),

    ...route(['offers.seatMapPreview'], ({ request, params }) => {
      const found = lookup(request, String(params.id));
      const maps = found.offers.flatMap((offer) =>
        segmentsOf(offer).map((segment) => {
          const map = copy(seatMapFixture);
          map.segmentId = segmentRef(found, offer, segment);
          const code = str(segment.aircraft?.code);
          if (code) map.aircraft = { code, name: DICTIONARIES.aircraft[code] ?? code };
          for (const cabin of map.cabins) {
            for (const row of cabin.rows) {
              for (const seat of row.seats) {
                if (seat.price) seat.price = inCurrency(found, seat.price);
              }
            }
          }
          return map;
        })
      );
      return HttpResponse.json({ data: maps });
    }),
  ];

  return [...pricing, ...upselling, ...availability, ...lookups];
}

/** Handlers of one default offers backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
