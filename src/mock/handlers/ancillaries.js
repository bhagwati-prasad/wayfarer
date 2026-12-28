/**
 * MSW handlers for the OTA ancillaries backend (docs/api/06-itinerary.md §3, docs/BACKEND-MAPPING.md
 * §2.6; every route is backend‑defined, none is Amadeus‑shaped). `createHandlers(options)` returns
 * the handlers of one stateful, in‑memory backend that serves the same routes for a cart before
 * purchase (`/v1/itineraries/{id}/…`, keys `ancillaries.*`) and for a booking after purchase
 * (`/v1/bookings/{id}/…`, keys `ancillaries.*ForBooking`): the catalogue (services, the segments with
 * a seat map, insurance quotes, protections, bundles), seat maps (two cabins, an exit row, seats
 * taken by others), seat selection / release / auto‑assignment, generic selections with scope,
 * eligibility and `maxQuantity` checks and `replace` semantics, insurance quotes / add / remove /
 * decline with the decision kept per cart, and protections. Every change answers the cart
 * (`Itinerary`) with its selections and a re‑priced total (`price.ancillaries`, and `price.total` =
 * flights + selections in exact decimals; ancillaries a stored cart already prices are not counted
 * twice). State: the selections of a cart live in `db.collection('selections')` (key = itinerary id
 * or booking id, value = `SelectedAncillary[]`), the insurance decision and the seats lost to a
 * conflict in `db.collection('ancillaries.carts')`. The cart itself is read from the `itineraries` /
 * `bookings` collections of a shared db (never written); an id unknown there is served from the
 * built‑in demo cart (three segments, two adults, a child and a lap infant), all prices are
 * expressed in the cart's currency, and selections for flights or travelers the cart no longer has
 * are dropped.
 * Error scenarios (RFC 9457 `application/problem+json`): seat `12A` (`options.takenSeats`) always
 * answers `409 SEAT_TAKEN` and shows as taken afterwards, as does a seat somebody outside the cart
 * holds (a seat of a fellow traveler is refused the same way but free again once it is given back);
 * service `svc_lounge_sold_out` (`options.unavailableServices`) answers `400 SERVICE_UNAVAILABLE`
 * with the Amadeus issue 38034 in `errors[]`; itinerary `itn_missing` / booking `bkg_missing` answer
 * `404 NOT_FOUND`, itinerary `itn_expired` (or one whose record says `expired`) `410
 * ITINERARY_EXPIRED`, a change to a booked or abandoned itinerary `409 CONFLICT`; an unknown
 * service, selection, quote or protection is `404`; a bad scope, quantity, passenger or segment is
 * `422 VALIDATION_FAILED` with `errors[]`; without `Authorization` / `X-Guest-Token` every route
 * answers `401 UNAUTHENTICATED` (`options.requireAuth`). Dev / test only: it never talks to a real
 * backend, keeps no module‑level mutable state and must never be imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { add, money, multiply, subtract } from '../../utils/money.js';
import { createMockDb, isMockDb } from '../db.js';
import catalogFixture from '../fixtures/ancillaries/catalog.json';
import seatMapFixture from '../fixtures/ancillaries/seatmap.json';
import quotesFixture from '../fixtures/ancillaries/insurance-quotes.json';
import itineraryFixture from '../fixtures/ancillaries/itinerary.json';

/** @typedef {import('../../types.js').Money} Money */
/** @typedef {import('../../types.js').Itinerary} Itinerary */
/** @typedef {import('../../types.js').AncillaryCatalog} AncillaryCatalog */
/** @typedef {import('../../types.js').Service} Service */
/** @typedef {import('../../types.js').SelectedAncillary} SelectedAncillary */
/** @typedef {import('../../types.js').SeatMap} SeatMap */
/** @typedef {import('../../types.js').Seat} Seat */
/** @typedef {import('../../types.js').InsuranceQuote} InsuranceQuote */

/**
 * Options of `createHandlers`.
 * @typedef {Object} AncillariesMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`).
 * @property {boolean} [requireAuth]  Answer `401` without an `Authorization` or `X-Guest-Token`
 *   header (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private one).
 * @property {AncillaryCatalog} [catalog]  Catalogue template (default: the fixture);
 *   `seatMapsAvailable` and `insurance` are filled per cart.
 * @property {SeatMap} [seatMap]  Seat map template served for every segment (default: the fixture).
 * @property {InsuranceQuote[]} [insuranceQuotes]  Quotes (default: the fixture); `price` is
 *   `perPax` × insured travelers.
 * @property {Itinerary} [itinerary]  Cart served for ids the db does not know (default: the fixture).
 * @property {string[]} [takenSeats]  Seat numbers that always answer `409 SEAT_TAKEN` although the
 *   map shows them free until then (default `['12A']`).
 * @property {string[]} [unavailableServices]  Service ids that answer `400 SERVICE_UNAVAILABLE`
 *   (default `['svc_lounge_sold_out']`).
 * @property {boolean} [insuranceDecisionRequired]  Report `meta.insurance.required` (default `false`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const DEFAULT_CURRENCY = 'INR';
const SELECTIONS = 'selections';
const CARTS = 'ancillaries.carts';
const MISSING = Object.freeze({ itinerary: 'itn_missing', booking: 'bkg_missing' });
const EXPIRED_ITINERARY = 'itn_expired';
/** Itinerary statuses that take no more changes (`409 CONFLICT`, as the itinerary routes answer). */
const CLOSED_STATUSES = Object.freeze(['booked', 'abandoned']);
const SEAT_PREFERENCES = Object.freeze(['window', 'aisle', 'front']);
const SCOPE_NEEDS = Object.freeze({
  per_passenger: ['passengerId'],
  per_passenger_segment: ['passengerId', 'segmentId'],
  per_passenger_slice: ['passengerId', 'sliceId'],
  per_booking: [],
});

/**
 * Post‑booking keys the SDK module adds to its endpoint table when they are missing
 * (`src/modules/ancillaries.js`); the same rows are added here so both sides agree on the paths.
 * @type {ReadonlyArray<readonly [string, string, string]>}
 */
const BOOKING_ENDPOINTS = Object.freeze([
  ['ancillaries.addForBooking', 'POST', '/v1/bookings/{id}/ancillaries'],
  ['ancillaries.clearForBooking', 'DELETE', '/v1/bookings/{id}/ancillaries'],
  ['ancillaries.removeForBooking', 'DELETE', '/v1/bookings/{id}/ancillaries/{selectionId}'],
  ['ancillaries.seats.mapForBooking', 'GET', '/v1/bookings/{id}/seatmaps/{segmentId}'],
  ['ancillaries.seats.selectForBooking', 'POST', '/v1/bookings/{id}/seats'],
  ['ancillaries.seats.unselectForBooking', 'DELETE', '/v1/bookings/{id}/seats'],
  ['ancillaries.seats.autoAssignForBooking', 'POST', '/v1/bookings/{id}/seats/auto'],
  ['ancillaries.insurance.quotesForBooking', 'GET', '/v1/bookings/{id}/insurance'],
  ['ancillaries.insurance.addForBooking', 'POST', '/v1/bookings/{id}/insurance'],
  ['ancillaries.insurance.removeForBooking', 'DELETE', '/v1/bookings/{id}/insurance'],
  ['ancillaries.insurance.declineForBooking', 'POST', '/v1/bookings/{id}/insurance/decline'],
  ['ancillaries.protections.addForBooking', 'POST', '/v1/bookings/{id}/protections'],
  ['ancillaries.protections.removeForBooking', 'DELETE', '/v1/bookings/{id}/protections'],
]);

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  SEAT_TAKEN: 'Seat no longer available',
  SERVICE_UNAVAILABLE: 'Service not available',
  ITINERARY_EXPIRED: 'Itinerary expired',
  CONFLICT: 'Conflict',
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

/** @param {unknown} v @returns {v is Money} */
function isMoney(v) {
  return isObject(v) && typeof v.amount === 'string' && typeof v.currency === 'string';
}

/**
 * Express every `Money` found in `value` in `currency` (amounts are kept: the mock has one price
 * list and no exchange rates). Mutates and returns `value`, which must be a private copy.
 * @template T
 * @param {T} value @param {string} currency
 * @returns {T}
 */
function inCurrency(value, currency) {
  if (Array.isArray(value)) {
    value.forEach((entry, i) => {
      value[i] = inCurrency(entry, currency);
    });
    return value;
  }
  if (!isObject(value)) return value;
  if (isMoney(value) && Object.keys(value).length === 2) {
    return /** @type {any} */ (money(value.amount, currency));
  }
  for (const key of Object.keys(value)) value[key] = inCurrency(value[key], currency);
  return value;
}

/**
 * Create the MSW handlers of one stateful, in‑memory ancillaries backend. Effects: none until a
 * request is handled; then state in `options.db` (or a private db) and a timer when `delayMs` is set.
 * @param {AncillariesMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  for (const [key, method, path] of BOOKING_ENDPOINTS) {
    if (!endpoints.has(key)) endpoints.set(key, { method, path });
  }
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const requireAuth = o.requireAuth !== false;
  const db = isMockDb(o.db) ? o.db : createMockDb({ now });
  /** @type {AncillaryCatalog} */
  const catalogTemplate = copy(isObject(o.catalog) ? o.catalog : catalogFixture);
  /** @type {SeatMap} */
  const seatMapTemplate = copy(isObject(o.seatMap) ? o.seatMap : seatMapFixture);
  /** @type {InsuranceQuote[]} */
  const quotesTemplate = copy(Array.isArray(o.insuranceQuotes) ? o.insuranceQuotes : quotesFixture);
  /** @type {Itinerary} */
  const demoCart = copy(isObject(o.itinerary) ? o.itinerary : itineraryFixture);
  const alwaysTaken = new Set(
    (Array.isArray(o.takenSeats) ? o.takenSeats : ['12A']).map((n) => String(n).toUpperCase())
  );
  const unavailable = new Set(
    Array.isArray(o.unavailableServices)
      ? o.unavailableServices.map(String)
      : ['svc_lounge_sold_out']
  );
  const decisionRequired = o.insuranceDecisionRequired === true;
  let requestSeq = 0;

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`SEAT_TAKEN`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   */
  function problem(request, status, code, detail, extensions = {}) {
    requestSeq += 1;
    const requestId = request.headers.get('x-request-id') || `req_mock_${requestSeq}`;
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
   * A `422 VALIDATION_FAILED` reply naming one field.
   * @param {string} field  body field or query parameter
   * @param {string} code @param {string} detail @param {'pointer'|'parameter'} [where]
   * @returns {Reply}
   */
  function invalid(field, code, detail, where = 'pointer') {
    const source = where === 'pointer' ? { pointer: `/${field}` } : { parameter: field };
    return new Reply(422, 'VALIDATION_FAILED', detail, { errors: [{ code, detail, source }] });
  }

  /**
   * Wrap a resolver: optional latency, credentials, `Reply` → problem document.
   * @param {(info: { request: Request, params: Record<string, any> }) => unknown} resolver
   */
  function handle(resolver) {
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      try {
        const { headers } = info.request;
        if (requireAuth && !headers.get('authorization') && !headers.get('x-guest-token')) {
          throw new Reply(401, 'UNAUTHENTICATED', 'A guest or user session is required', {
            reason: 'unauthenticated',
          });
        }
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
    const path = endpoints
      .get(key, { id: '__id__', selectionId: '__selectionId__', segmentId: '__segmentId__' })
      .replace(/__(id|selectionId|segmentId)__/g, ':$1');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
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

  /**
   * @param {unknown} record
   * @returns {Itinerary|undefined} the itinerary a db record holds (itself, or its `itinerary`)
   */
  function itineraryIn(record) {
    for (const candidate of [record, isObject(record) ? record.itinerary : undefined]) {
      if (
        isObject(candidate) &&
        Array.isArray(candidate.offers) &&
        Array.isArray(candidate.slots)
      ) {
        return /** @type {Itinerary} */ (/** @type {unknown} */ (candidate));
      }
    }
    return undefined;
  }

  /**
   * The cart of a request: the itinerary (or the booking's itinerary) of the shared db when it
   * holds one under `id`, else the demo cart under that id.
   * @param {'itinerary'|'booking'} kind
   * @param {string} id
   * @param {boolean} [change]  the request alters the cart
   */
  function cartOf(kind, id, change = false) {
    if (id === MISSING[kind]) {
      throw new Reply(
        404,
        'NOT_FOUND',
        `${kind === 'booking' ? 'Booking' : 'Itinerary'} ${id} was not found`
      );
    }
    const collection = kind === 'booking' ? 'bookings' : 'itineraries';
    const record = db.has(collection) ? db.collection(collection).get(id) : undefined;
    /** @type {Itinerary} */
    const base = copy(itineraryIn(record)) || {
      ...copy(demoCart),
      id,
      ...(kind === 'booking' ? { status: 'booked' } : {}),
    };
    if (kind === 'itinerary' && (id === EXPIRED_ITINERARY || base.status === 'expired')) {
      throw new Reply(410, 'ITINERARY_EXPIRED', `Itinerary ${id} has expired`, { itineraryId: id });
    }
    // as the itinerary routes: a booked or abandoned cart is read, never changed
    if (kind === 'itinerary' && change && CLOSED_STATUSES.includes(String(base.status))) {
      throw new Reply(409, 'CONFLICT', `Itinerary ${id} is ${base.status}`, {
        itineraryId: id,
        itineraryStatus: base.status,
      });
    }
    /** @type {Map<string, { id: string, sliceId: string, cabin?: string, aircraft?: object }>} */
    const segments = new Map();
    /** @type {Map<string, string[]>} */
    const slices = new Map();
    for (const offer of list(base.offers)) {
      for (const slice of list(offer && offer.slices)) {
        if (!isObject(slice) || !str(slice.id)) continue;
        const ids = [];
        for (const segment of list(slice.segments)) {
          if (!isObject(segment) || !str(segment.id)) continue;
          ids.push(segment.id);
          segments.set(segment.id, {
            id: segment.id,
            sliceId: slice.id,
            cabin: str(segment.cabin),
            aircraft: isObject(segment.aircraft) ? segment.aircraft : undefined,
          });
        }
        slices.set(slice.id, ids);
      }
    }
    /** @type {Map<string, { id: string, type: string }>} passengers by slot id and traveler id */
    const passengers = new Map();
    const slots = list(base.slots).filter((s) => isObject(s) && str(s.id));
    for (const slot of slots) {
      const passenger = { id: slot.id, type: str(slot.type) || 'ADT' };
      passengers.set(slot.id, passenger);
      if (str(slot.travelerId)) passengers.set(slot.travelerId, passenger);
    }
    for (const traveler of list(base.travelers)) {
      if (!isObject(traveler) || !str(traveler.id)) continue;
      const slot = str(traveler.slotId) ? passengers.get(traveler.slotId) : undefined;
      if (slot && !passengers.has(traveler.id)) passengers.set(traveler.id, slot);
    }
    /** @type {Set<string>} slot ids of the adults a lap infant travels with */
    const withInfant = new Set();
    for (const traveler of list(base.travelers)) {
      if (!isObject(traveler) || traveler.type !== 'INF') continue;
      const adult = passengers.get(String(traveler.associatedAdultId));
      if (adult) withInfant.add(adult.id);
    }
    const currency =
      (isObject(base.price) && isMoney(base.price.total) && str(base.price.total.currency)) ||
      DEFAULT_CURRENCY;
    return {
      kind,
      id,
      base,
      segments,
      slices,
      passengers,
      withInfant,
      slotIds: slots.map((s) => s.id),
      currency,
    };
  }

  /** @typedef {ReturnType<typeof cartOf>} Cart */

  /** @param {string} id @returns {SelectedAncillary[]} the selections of a cart (a copy is never kept) */
  function selectionsOf(id) {
    const stored = db.collection(SELECTIONS).get(id);
    return Array.isArray(stored) ? stored : [];
  }

  /** @param {string} id @param {SelectedAncillary[]} selections */
  function saveSelections(id, selections) {
    db.collection(SELECTIONS).set(id, selections);
  }

  /**
   * Drop the selections a cart can no longer carry: those for a segment or a slice the itinerary
   * routes took off it, and those of a traveler who left (docs/api/06 §1: "ancillaries for removed
   * segments are dropped"), so every route answers the cart as it flies now. A cart that names no
   * segments or no travelers is not judged. Effects: state `selections` (when something left).
   * @param {Cart} cart
   * @returns {Cart} the same cart
   */
  function pruned(cart) {
    const stored = selectionsOf(cart.id);
    const on = (/** @type {Map<string, unknown>} */ known, /** @type {unknown} */ id) =>
      !str(id) || known.size === 0 || known.has(/** @type {string} */ (id));
    const kept = stored.filter(
      (s) =>
        on(cart.segments, s.segmentId) &&
        on(cart.slices, s.sliceId) &&
        on(cart.passengers, s.passengerId)
    );
    if (kept.length !== stored.length) saveSelections(cart.id, kept);
    return cart;
  }

  /**
   * Insurance decision and conflict seats of a cart.
   * @param {string} id
   * @returns {{ insurance: { decision: 'pending'|'added'|'declined', quoteId: string|null, passengerIds: string[]|null }, conflicts: Record<string, string[]> }}
   */
  function stateOf(id) {
    const carts = db.collection(CARTS);
    let state = carts.get(id);
    if (!isObject(state)) {
      state = {
        insurance: { decision: 'pending', quoteId: null, passengerIds: null },
        conflicts: {},
      };
      carts.set(id, state);
    }
    return state;
  }

  /** @param {Cart} cart @returns {Money} */
  function zero(cart) {
    return money('0', cart.currency);
  }

  /** @param {Cart} cart @param {SelectedAncillary[]} selections @returns {Money} */
  function totalOf(cart, selections) {
    return selections.reduce((total, s) => add(total, s.price), zero(cart));
  }

  /**
   * What the flights of a cart cost: its total without the ancillaries a record of the shared db
   * may already have folded into it (`price.ancillaries`), so they are never counted twice.
   * @param {Cart} cart
   * @returns {Money}
   */
  function flightsOf(cart) {
    const price = cart.base.price;
    if (!isObject(price) || !isMoney(price.total)) return zero(cart);
    const total = money(price.total.amount, cart.currency);
    return isMoney(price.ancillaries)
      ? subtract(total, money(price.ancillaries.amount, cart.currency))
      : total;
  }

  /**
   * The cart as the API answers it: the itinerary with its selections and a re‑priced total.
   * @param {Cart} cart
   * @returns {Itinerary}
   */
  function viewOf(cart) {
    const selections = copy(selectionsOf(cart.id));
    const extras = totalOf(cart, selections);
    const flights = flightsOf(cart);
    const price = {
      base: flights,
      taxes: zero(cart),
      fees: zero(cart),
      perPax: flights,
      ...(isObject(cart.base.price) ? copy(cart.base.price) : {}),
      total: add(flights, extras),
      ancillaries: extras,
    };
    return { ...cart.base, price, ancillaries: selections };
  }

  /** @param {Cart} cart */
  function metaOf(cart) {
    const { insurance } = stateOf(cart.id);
    return { insurance: { decision: insurance.decision, required: decisionRequired } };
  }

  /** @param {Cart} cart @param {number} [status] */
  function answer(cart, status = 200) {
    return HttpResponse.json({ data: viewOf(cart), meta: metaOf(cart) }, { status });
  }

  /**
   * @param {Cart} cart @param {unknown} value @param {string} field @param {'pointer'|'parameter'} [where]
   * @returns {{ id: string, type: string }} the passenger under its slot id
   */
  function passengerOf(cart, value, field = 'passengerId', where = 'pointer') {
    const id = str(value);
    if (!id) throw invalid(field, 'required', `${field} is required`, where);
    const passenger = cart.passengers.get(id);
    if (!passenger) throw invalid(field, 'unknown', `Passenger ${id} is not on this cart`, where);
    return passenger;
  }

  /**
   * @param {Cart} cart @param {unknown} value @param {'pointer'|'parameter'} [where]
   * @returns {string}
   */
  function segmentOf(cart, value, where = 'pointer') {
    const id = str(value);
    if (!id) throw invalid('segmentId', 'required', 'segmentId is required', where);
    if (!cart.segments.has(id)) {
      throw invalid('segmentId', 'unknown', `Segment ${id} is not on this cart`, where);
    }
    return id;
  }

  // ── catalogue ──

  /** @param {Cart} cart @returns {InsuranceQuote[]} quotes priced for everyone on the cart */
  function quotesOf(cart) {
    const insured = Math.max(1, cart.slotIds.length);
    return inCurrency(copy(quotesTemplate), cart.currency).map((quote) => ({
      ...quote,
      price: multiply(quote.perPax, insured),
    }));
  }

  /** @param {Cart} cart @returns {AncillaryCatalog} */
  function catalogOf(cart) {
    const catalog = inCurrency(copy(catalogTemplate), cart.currency);
    return {
      ...catalog,
      services: list(catalog.services),
      seatMapsAvailable: [...cart.segments.keys()],
      insurance: quotesOf(cart),
      protections: list(catalog.protections),
      bundles: list(catalog.bundles),
    };
  }

  // ── seats ──

  /** @param {Cart} cart @param {string} segmentId @returns {Map<string, string|undefined>} seat → holder */
  function heldSeats(cart, segmentId) {
    /** @type {Map<string, string|undefined>} */
    const held = new Map();
    for (const selection of selectionsOf(cart.id)) {
      if (selection.type === 'seat' && selection.segmentId === segmentId && selection.detail) {
        held.set(selection.detail, selection.passengerId);
      }
    }
    return held;
  }

  /**
   * The seat map of a segment as this cart sees it: the template, the seats the cart holds
   * (`selectedBy`) and the seats lost to a conflict marked as taken.
   * @param {Cart} cart @param {string} segmentId
   * @returns {SeatMap}
   */
  function seatMapOf(cart, segmentId) {
    /** @type {SeatMap} */
    const map = inCurrency(copy(seatMapTemplate), cart.currency);
    map.segmentId = segmentId;
    const segment = cart.segments.get(segmentId);
    if (segment && segment.aircraft) map.aircraft = copy(segment.aircraft);
    const held = heldSeats(cart, segmentId);
    const lost = new Set(stateOf(cart.id).conflicts[segmentId] || []);
    for (const cabin of list(map.cabins)) {
      for (const row of list(cabin.rows)) {
        for (const seat of list(row.seats)) {
          if (held.has(seat.number)) {
            seat.available = false;
            const holder = held.get(seat.number);
            if (holder) seat.selectedBy = holder;
          } else if (lost.has(seat.number)) {
            seat.available = false;
          }
        }
      }
    }
    return map;
  }

  /** @param {SeatMap} map @returns {{ seat: Seat, exitRow: boolean, cabin: string }[]} seats in map order */
  function seatsIn(map) {
    const out = [];
    for (const cabin of list(map.cabins)) {
      for (const row of list(cabin.rows)) {
        for (const seat of list(row.seats)) {
          out.push({ seat, exitRow: row.exitRow === true, cabin: cabin.cabin });
        }
      }
    }
    return out;
  }

  /**
   * Whether a passenger may hold a seat (the rules the SDK also checks before it asks).
   * @param {Cart} cart @param {{ id: string, type: string }} passenger
   * @param {{ seat: Seat, exitRow: boolean }} entry
   * @returns {string|undefined} why not
   */
  function seatRefusal(cart, passenger, entry) {
    if (passenger.type === 'INF') return 'A lap infant cannot be given a seat';
    const restrictions = list(entry.seat.restrictions);
    const minor = passenger.type === 'CHD' || passenger.type === 'INS';
    const infant = passenger.type === 'INS' || cart.withInfant.has(passenger.id);
    if (restrictions.includes('no_infant') && infant) {
      return 'This seat cannot be taken by a traveler with an infant';
    }
    if ((restrictions.includes('adult_only') || restrictions.includes('no_child')) && minor) {
      return 'This seat cannot be taken by a child';
    }
    if (entry.exitRow && (minor || infant)) return 'Exit row seats need an adult without an infant';
    return undefined;
  }

  /**
   * @param {Cart} cart @param {string} segmentId @param {{ id: string, type: string }} passenger
   * @param {Seat} seat
   * @returns {SelectedAncillary}
   */
  function seatSelection(cart, segmentId, passenger, seat) {
    return {
      id: db.nextId('sel'),
      serviceId: 'seat',
      type: 'seat',
      passengerId: passenger.id,
      segmentId,
      quantity: 1,
      price: isMoney(seat.price) ? money(seat.price.amount, cart.currency) : zero(cart),
      detail: seat.number,
    };
  }

  /** @param {Cart} cart @param {Record<string, any>} body */
  function selectSeat(cart, body) {
    const segmentId = segmentOf(cart, body.segmentId);
    const passenger = passengerOf(cart, body.passengerId);
    const number = str(body.seatNumber) ? String(body.seatNumber).trim().toUpperCase() : undefined;
    if (!number) throw invalid('seatNumber', 'required', 'seatNumber is required');
    const map = seatMapOf(cart, segmentId);
    const entry = seatsIn(map).find((e) => e.seat.number === number);
    if (!entry) throw invalid('seatNumber', 'unknown', `Seat ${number} is not on this aircraft`);
    const refusal = seatRefusal(cart, passenger, entry);
    if (refusal) throw invalid('seatNumber', 'restricted', refusal);
    const mine = entry.seat.selectedBy === passenger.id;
    if (alwaysTaken.has(number) || (!entry.seat.available && !mine)) {
      // A seat lost to another cart stays lost; one a fellow traveler of this cart holds is only
      // refused, so it is free again as soon as that traveler gives it back.
      if (entry.seat.selectedBy === undefined) {
        const state = stateOf(cart.id);
        const lost = new Set(state.conflicts[segmentId] || []);
        lost.add(number);
        state.conflicts[segmentId] = [...lost];
      }
      throw new Reply(409, 'SEAT_TAKEN', `Seat ${number} has just been taken`, {
        segmentId,
        seatNumber: number,
      });
    }
    const kept = selectionsOf(cart.id).filter(
      (s) => !(s.type === 'seat' && s.segmentId === segmentId && s.passengerId === passenger.id)
    );
    saveSelections(cart.id, [...kept, seatSelection(cart, segmentId, passenger, entry.seat)]);
  }

  /** @param {Cart} cart @param {Record<string, any>} body */
  function autoAssign(cart, body) {
    let segmentIds = [...cart.segments.keys()];
    if (body.segmentIds !== undefined && body.segmentIds !== null) {
      if (!Array.isArray(body.segmentIds) || body.segmentIds.length === 0) {
        throw invalid('segmentIds', 'type', 'segmentIds must be a non-empty array');
      }
      segmentIds = body.segmentIds.map((id) => segmentOf(cart, id));
    }
    const preference = body.preference;
    if (preference !== undefined && preference !== null && !SEAT_PREFERENCES.includes(preference)) {
      throw invalid(
        'preference',
        'enum',
        `preference must be one of ${SEAT_PREFERENCES.join(', ')}`
      );
    }
    const together = body.together !== false;
    const seated = cart.slotIds
      .map((id) => /** @type {{ id: string, type: string }} */ (cart.passengers.get(id)))
      .filter((p) => p.type !== 'INF');
    const selections = selectionsOf(cart.id).slice();
    for (const segmentId of segmentIds) {
      const waiting = seated.filter(
        (p) =>
          !selections.some(
            (s) => s.type === 'seat' && s.segmentId === segmentId && s.passengerId === p.id
          )
      );
      if (waiting.length === 0) continue;
      const cabin = cart.segments.get(segmentId)?.cabin;
      const entries = seatsIn(seatMapOf(cart, segmentId));
      // standard seats only: free of charge, unrestricted, outside the exit rows
      const free = entries.filter(
        (e) =>
          e.seat.available &&
          !alwaysTaken.has(e.seat.number) &&
          !e.exitRow &&
          !isMoney(e.seat.price) &&
          list(e.seat.restrictions).length === 0 &&
          (!cabin || !entries.some((x) => x.cabin === cabin) || e.cabin === cabin)
      );
      const rank = (/** @type {{ seat: Seat }} */ e) => {
        const codes = list(e.seat.characteristics);
        if (preference === 'window') return codes.includes('W') ? 0 : 1;
        if (preference === 'aisle') return codes.includes('A') ? 0 : 1;
        return 0;
      };
      const rowOf = (/** @type {{ seat: Seat }} */ e) => parseInt(e.seat.number, 10);
      let chosen = [];
      if (together) {
        const rows = [...new Set(free.map(rowOf))];
        const row = rows.find((n) => free.filter((e) => rowOf(e) === n).length >= waiting.length);
        if (row !== undefined) {
          chosen = free
            .filter((e) => rowOf(e) === row)
            .sort((a, b) => rank(a) - rank(b))
            .slice(0, waiting.length);
        }
      }
      if (chosen.length < waiting.length) {
        chosen = free
          .slice()
          .sort((a, b) => rank(a) - rank(b))
          .slice(0, waiting.length);
      }
      waiting.forEach((passenger, i) => {
        if (chosen[i]) {
          selections.push(seatSelection(cart, segmentId, passenger, chosen[i].seat));
        }
      });
    }
    saveSelections(cart.id, selections);
  }

  // ── generic selections ──

  /** @param {Cart} cart @param {string} id @returns {Service|undefined} */
  function serviceOf(cart, id) {
    const catalog = catalogOf(cart);
    return [...catalog.services, ...list(catalog.bundles)].find((s) => s.id === id);
  }

  /** @param {Cart} cart @param {SelectedAncillary} s @returns {string|undefined} the slice a selection is on */
  function sliceOfSelection(cart, s) {
    return s.sliceId || (s.segmentId ? cart.segments.get(s.segmentId)?.sliceId : undefined);
  }

  /** @param {Cart} cart @param {Record<string, any>} body */
  function addSelection(cart, body) {
    const serviceId = str(body.serviceId);
    if (!serviceId) throw invalid('serviceId', 'required', 'serviceId is required');
    const service = serviceOf(cart, serviceId);
    if (!service) throw new Reply(404, 'NOT_FOUND', `Service ${serviceId} was not found`);
    if (unavailable.has(serviceId)) {
      const detail = `Service ${serviceId} is not available any more`;
      throw new Reply(400, 'SERVICE_UNAVAILABLE', detail, {
        serviceId,
        errors: [
          {
            status: 400,
            code: 38034,
            title: 'ONE OR MORE SERVICES ARE NOT AVAILABLE',
            detail,
            source: { pointer: '/serviceId' },
          },
        ],
      });
    }
    const quantity = body.quantity === undefined || body.quantity === null ? 1 : body.quantity;
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw invalid('quantity', 'range', 'quantity must be a positive integer');
    }
    const eligible = list(service.eligiblePassengerTypes);
    let selections = selectionsOf(cart.id).slice();

    if (service.type === 'bundle') {
      // one bundle per cart, sold to every eligible traveler (or once, when sold per booking)
      const buyers =
        service.scope === 'per_booking'
          ? 1
          : cart.slotIds.filter((id) => {
              const type = /** @type {{ type: string }} */ (cart.passengers.get(id)).type;
              return type !== 'INF' && (eligible.length === 0 || eligible.includes(type));
            }).length;
      selections = selections.filter((s) => s.type !== 'bundle');
      selections.push({
        id: db.nextId('sel'),
        serviceId,
        type: 'bundle',
        quantity: Math.max(1, buyers),
        price: multiply(service.price, Math.max(1, buyers)),
        detail: service.label,
      });
      saveSelections(cart.id, selections);
      return;
    }

    /** @type {{ passengerId?: string, segmentId?: string, sliceId?: string }} */
    const where = {};
    const needs = SCOPE_NEEDS[service.scope] || [];
    if (needs.includes('passengerId')) {
      const passenger = passengerOf(cart, body.passengerId);
      if (eligible.length > 0 && !eligible.includes(passenger.type)) {
        throw invalid(
          'passengerId',
          'not_eligible',
          `Service ${serviceId} is not sold to ${passenger.type} travelers`
        );
      }
      where.passengerId = passenger.id;
    } else if (body.passengerId !== undefined && body.passengerId !== null) {
      throw invalid('passengerId', 'scope', `Service ${serviceId} is sold once per booking`);
    }
    if (needs.includes('segmentId')) {
      where.segmentId = segmentOf(cart, body.segmentId ?? service.segmentId);
      if (service.segmentId && where.segmentId !== service.segmentId) {
        throw invalid('segmentId', 'scope', `Service ${serviceId} is sold for another segment`);
      }
    }
    if (needs.includes('sliceId')) {
      const sliceId = str(body.sliceId ?? service.sliceId);
      if (!sliceId) throw invalid('sliceId', 'required', 'sliceId is required');
      if (!cart.slices.has(sliceId)) {
        throw invalid('sliceId', 'unknown', `Slice ${sliceId} is not on this cart`);
      }
      if (service.sliceId && sliceId !== service.sliceId) {
        throw invalid('sliceId', 'scope', `Service ${serviceId} is sold for another slice`);
      }
      where.sliceId = sliceId;
    }

    const sameScope = (/** @type {SelectedAncillary} */ s) =>
      (s.passengerId || undefined) === where.passengerId &&
      (where.segmentId ? s.segmentId === where.segmentId : true) &&
      (where.sliceId ? sliceOfSelection(cart, s) === where.sliceId : true);
    if (body.replace === true) {
      // replace semantics: one choice of this kind per traveler and slice / segment
      selections = selections.filter((s) => !(s.type === service.type && sameScope(s)));
    }
    const existing = selections.find((s) => s.serviceId === serviceId && sameScope(s));
    const wanted = (existing ? existing.quantity : 0) + quantity;
    if (typeof service.maxQuantity === 'number' && wanted > service.maxQuantity) {
      throw invalid(
        'quantity',
        'max_quantity',
        `At most ${service.maxQuantity} of service ${serviceId} can be selected`
      );
    }
    /** @type {SelectedAncillary} */
    const selection = {
      id: existing ? existing.id : db.nextId('sel'),
      serviceId,
      type: service.type,
      ...where,
      quantity: wanted,
      price: multiply(service.price, wanted),
      detail: service.label,
    };
    selections = existing
      ? selections.map((s) => (s === existing ? selection : s))
      : [...selections, selection];
    saveSelections(cart.id, selections);
  }

  /** Keep the insurance decision in step with the selections after a generic removal. @param {Cart} cart */
  function settleInsurance(cart) {
    const state = stateOf(cart.id);
    const insured = selectionsOf(cart.id).some((s) => s.type === 'insurance');
    if (!insured && state.insurance.decision === 'added') {
      state.insurance = { decision: 'pending', quoteId: null, passengerIds: null };
    }
  }

  // ── routes ──

  /**
   * The routes of one kind of cart: `[method, endpoint key, resolver]`.
   * @param {'itinerary'|'booking'} kind
   * @returns {Array<[string, string, (info: { request: Request, params: Record<string, any> }) => unknown]>}
   */
  function routes(kind) {
    const key = (/** @type {string} */ name) =>
      `ancillaries.${name}${kind === 'booking' ? 'ForBooking' : ''}`;
    /** The cart of a request (`change`: the request alters it). */
    const cartIn = (/** @type {Record<string, any>} */ params, change = false) =>
      pruned(cartOf(kind, String(params.id), change));
    return [
      [
        'GET',
        key('catalog'),
        ({ params }) => {
          const cart = cartIn(params);
          return HttpResponse.json({ data: catalogOf(cart), meta: metaOf(cart) });
        },
      ],
      [
        'POST',
        key('add'),
        async ({ request, params }) => {
          const cart = cartIn(params, true);
          addSelection(cart, await bodyOf(request));
          return answer(cart, 201);
        },
      ],
      [
        'DELETE',
        key('remove'),
        ({ params }) => {
          const cart = cartIn(params, true);
          const selectionId = String(params.selectionId);
          const selections = selectionsOf(cart.id);
          if (!selections.some((s) => s.id === selectionId)) {
            throw new Reply(404, 'NOT_FOUND', `Selection ${selectionId} was not found`);
          }
          saveSelections(
            cart.id,
            selections.filter((s) => s.id !== selectionId)
          );
          settleInsurance(cart);
          return answer(cart);
        },
      ],
      [
        'DELETE',
        key('clear'),
        ({ request, params }) => {
          const cart = cartIn(params, true);
          const query = new URL(request.url).searchParams;
          const type = str(query.get('type'));
          const passengerId = str(query.get('passengerId'))
            ? passengerOf(cart, query.get('passengerId'), 'passengerId', 'parameter').id
            : undefined;
          const segmentId = str(query.get('segmentId'));
          const sliceId = str(query.get('sliceId'));
          saveSelections(
            cart.id,
            selectionsOf(cart.id).filter(
              (s) =>
                !(
                  (!type || s.type === type) &&
                  (!passengerId || s.passengerId === passengerId) &&
                  (!segmentId || s.segmentId === segmentId) &&
                  (!sliceId || sliceOfSelection(cart, s) === sliceId)
                )
            )
          );
          settleInsurance(cart);
          return answer(cart);
        },
      ],
      [
        'GET',
        key('seats.map'),
        ({ params }) => {
          const cart = cartIn(params);
          const segmentId = String(params.segmentId);
          if (!cart.segments.has(segmentId)) {
            throw new Reply(404, 'NOT_FOUND', `Segment ${segmentId} is not on this cart`);
          }
          return HttpResponse.json({ data: seatMapOf(cart, segmentId) });
        },
      ],
      [
        'POST',
        key('seats.select'),
        async ({ request, params }) => {
          const cart = cartIn(params, true);
          selectSeat(cart, await bodyOf(request));
          return answer(cart, 201);
        },
      ],
      [
        'DELETE',
        key('seats.unselect'),
        ({ request, params }) => {
          const cart = cartIn(params, true);
          const query = new URL(request.url).searchParams;
          const segmentId = segmentOf(cart, query.get('segmentId'), 'parameter');
          const passenger = passengerOf(cart, query.get('passengerId'), 'passengerId', 'parameter');
          saveSelections(
            cart.id,
            selectionsOf(cart.id).filter(
              (s) =>
                !(s.type === 'seat' && s.segmentId === segmentId && s.passengerId === passenger.id)
            )
          );
          return answer(cart);
        },
      ],
      [
        'POST',
        key('seats.autoAssign'),
        async ({ request, params }) => {
          const cart = cartIn(params, true);
          autoAssign(cart, await bodyOf(request));
          return answer(cart);
        },
      ],
      [
        'GET',
        key('insurance.quotes'),
        ({ params }) => {
          const cart = cartIn(params);
          return HttpResponse.json({ data: quotesOf(cart), meta: metaOf(cart) });
        },
      ],
      [
        'POST',
        key('insurance.add'),
        async ({ request, params }) => {
          const cart = cartIn(params, true);
          const body = await bodyOf(request);
          const quoteId = str(body.quoteId);
          if (!quoteId) throw invalid('quoteId', 'required', 'quoteId is required');
          const quote = quotesOf(cart).find((q) => q.id === quoteId);
          if (!quote) throw new Reply(404, 'NOT_FOUND', `Insurance quote ${quoteId} was not found`);
          /** @type {string[]|null} */
          let passengerIds = null;
          if (body.passengerIds !== undefined && body.passengerIds !== null) {
            if (!Array.isArray(body.passengerIds) || body.passengerIds.length === 0) {
              throw invalid('passengerIds', 'type', 'passengerIds must be a non-empty array');
            }
            passengerIds = [
              ...new Set(
                body.passengerIds.map((id, i) => passengerOf(cart, id, `passengerIds/${i}`).id)
              ),
            ];
          }
          const insured = passengerIds ? passengerIds.length : Math.max(1, cart.slotIds.length);
          saveSelections(cart.id, [
            ...selectionsOf(cart.id).filter((s) => s.type !== 'insurance'),
            {
              id: db.nextId('sel'),
              serviceId: quoteId,
              type: 'insurance',
              quantity: insured,
              price: multiply(quote.perPax, insured),
              detail: `${quote.provider} ${quote.plan}`,
            },
          ]);
          stateOf(cart.id).insurance = { decision: 'added', quoteId, passengerIds };
          return answer(cart, 201);
        },
      ],
      [
        'DELETE',
        key('insurance.remove'),
        ({ params }) => {
          const cart = cartIn(params, true);
          saveSelections(
            cart.id,
            selectionsOf(cart.id).filter((s) => s.type !== 'insurance')
          );
          settleInsurance(cart);
          return answer(cart);
        },
      ],
      [
        'POST',
        key('insurance.decline'),
        ({ params }) => {
          const cart = cartIn(params, true);
          saveSelections(
            cart.id,
            selectionsOf(cart.id).filter((s) => s.type !== 'insurance')
          );
          stateOf(cart.id).insurance = { decision: 'declined', quoteId: null, passengerIds: null };
          return answer(cart);
        },
      ],
      [
        'POST',
        key('protections.add'),
        async ({ request, params }) => {
          const cart = cartIn(params, true);
          const id = str((await bodyOf(request)).id);
          if (!id) throw invalid('id', 'required', 'id is required');
          const protection = catalogOf(cart).protections.find((p) => p.id === id);
          if (!protection) throw new Reply(404, 'NOT_FOUND', `Protection ${id} was not found`);
          const selections = selectionsOf(cart.id);
          if (!selections.some((s) => s.type === 'protection' && s.serviceId === id)) {
            saveSelections(cart.id, [
              ...selections,
              {
                id: db.nextId('sel'),
                serviceId: id,
                type: 'protection',
                quantity: 1,
                price: protection.price,
                detail: protection.type,
              },
            ]);
          }
          return answer(cart, 201);
        },
      ],
      [
        'DELETE',
        key('protections.remove'),
        ({ request, params }) => {
          const cart = cartIn(params, true);
          const id = str(new URL(request.url).searchParams.get('id'));
          if (!id) throw invalid('id', 'required', 'id is required', 'parameter');
          saveSelections(
            cart.id,
            selectionsOf(cart.id).filter((s) => !(s.type === 'protection' && s.serviceId === id))
          );
          return answer(cart);
        },
      ],
    ];
  }

  // One handler per method + path: keys that a host points at the same route are served once.
  const seen = new Set();
  /** @type {import('msw').HttpHandler[]} */
  const out = [];
  for (const [method, key, resolver] of [...routes('itinerary'), ...routes('booking')]) {
    const pattern = url(key);
    const id = `${method} ${pattern}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const register = { GET: http.get, POST: http.post, DELETE: http.delete }[method];
    out.push(register(pattern, handle(resolver)));
  }
  return out;
}

/** Handlers of one default ancillaries backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
