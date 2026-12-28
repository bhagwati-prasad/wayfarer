/**
 * Ancillaries module (docs/api/06-itinerary.md §3, docs/BACKEND-MAPPING.md §2.6): everything a
 * traveler can add to a cart — the catalogue, seats (maps, selection with the local restriction
 * checks, auto‑assignment), checked bags and meals with replace semantics, insurance with an explicit
 * accept / decline decision, protections, extras and bundles — plus the pure read side (`selected`,
 * `total`, `summary`, `validate`). It works on the current itinerary (`ctx.modules.itinerary
 * .current()`, read at call time) or, through `withContext({ bookingId })` / `catalog({ context })`,
 * on a booking after purchase (`/v1/bookings/{id}/…`). The `ancillaries` slice holds the data of ONE
 * cart at a time (`context` names it); the server re‑prices the cart on every change and its answer is
 * the source of truth for `selected` and `itinerary.current.price`. Changes are sent one at a time, in
 * call order, and never repeated by the module; an answer that was overtaken — the cart was replaced
 * or cleared, its flights or travelers changed, the selection moved on while a seat map was on its
 * way, the module was destroyed — is not written to the state. It must not import a sibling module,
 * keep module‑level mutable state, start timers, touch the DOM / storage, log through `console`,
 * inspect raw status codes or throw anything but the classes of `src/errors/index.js`; it never
 * decides prices itself, never persists anything and never copies traveler data (names, dates of
 * birth, documents) into its slice, an event or a log line.
 */

import {
  AbortError,
  ApiError,
  ItineraryExpiredError,
  ValidationError,
  isSdkError,
} from '../errors/index.js';
import { ageAt } from '../utils/datetime.js';
import { add as addMoney, money } from '../utils/money.js';
import { deepEqual, isPlainObject } from '../utils/object.js';

/** @typedef {import('../core/context.js').ModuleContext} ModuleContext */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').PaxType} PaxType */
/** @typedef {import('../types.js').Itinerary} Itinerary */
/** @typedef {import('../types.js').Traveler} Traveler */
/** @typedef {import('../types.js').PassengerSlot} PassengerSlot */
/** @typedef {import('../types.js').Segment} Segment */
/** @typedef {import('../types.js').Slice} Slice */
/** @typedef {import('../types.js').AncillaryType} AncillaryType */
/** @typedef {import('../types.js').AncillaryCatalog} AncillaryCatalog */
/** @typedef {import('../types.js').Service} Service */
/** @typedef {import('../types.js').SelectedAncillary} SelectedAncillary */
/** @typedef {import('../types.js').SeatMap} SeatMap */
/** @typedef {import('../types.js').SeatRow} SeatRow */
/** @typedef {import('../types.js').Seat} Seat */
/** @typedef {import('../types.js').InsuranceQuote} InsuranceQuote */
/** @typedef {import('../types.js').Protection} Protection */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').ValidationResult} ValidationResult */

/**
 * Which cart the module works on: nothing (the current itinerary) or a booking after purchase.
 * @typedef {{ bookingId?: string }} AncillariesContext
 */

/**
 * The cart the `ancillaries` slice currently describes.
 * @typedef {{ type: 'itinerary'|'booking', id: string }} CartRef
 */

/**
 * Explicit insurance decision (some markets require one before booking).
 * @typedef {'added'|'declined'|'pending'} InsuranceDecision
 */

/**
 * `ancillaries.insurance` of the store.
 * @typedef {Object} InsuranceState
 * @property {InsuranceQuote[]|null} quotes  Quotes loaded for the cart (`null` until loaded).
 * @property {InsuranceDecision} decision
 * @property {string|null} quoteId  Quote added to the cart.
 * @property {string[]|null} passengerIds  Travelers insured (`null` = everyone).
 * @property {boolean} required  The backend asks for an explicit decision before booking.
 */

/**
 * The `ancillaries` store slice (docs/README.md §5, plus `context`).
 * @typedef {Object} AncillariesState
 * @property {CartRef|null} context  Cart the data below belongs to (`null`: the current itinerary).
 * @property {AncillaryCatalog|null} catalog
 * @property {Record<string, SeatMap>} seatMapsBySegment
 * @property {SelectedAncillary[]} selected
 * @property {InsuranceState} insurance
 * @property {Protection[]} protections  Protections selected.
 * @property {Money|null} total  Sum of `selected` (`null` while nothing is selected).
 */

/**
 * One line of `ancillaries.summary()`.
 * @typedef {Object} AncillarySummaryItem
 * @property {string} id  Selection id.
 * @property {AncillaryType} type
 * @property {string} typeLabel  Localised kind (`'Seat'`, `'Baggage'`, …).
 * @property {string} label  What was chosen (service label, seat number, plan, protection).
 * @property {string} [detail]
 * @property {string} [passengerId]
 * @property {string} [segmentId]
 * @property {string} [sliceId]
 * @property {number} quantity
 * @property {Money} price
 */

/**
 * Scope of a generic selection.
 * @typedef {Object} AncillaryScope
 * @property {string} [passengerId]
 * @property {string} [segmentId]
 * @property {string} [sliceId]
 * @property {number} [quantity]
 */

/**
 * Public API of the module (`client.ancillaries`). Every network function takes a trailing
 * `opts?: RequestOpts`; the read functions are synchronous and never touch the network.
 * @typedef {Object} AncillariesApi
 * @property {(options?: { fresh?: boolean, context?: AncillariesContext }, opts?: RequestOpts) => Promise<AncillaryCatalog>} catalog
 * @property {(type?: AncillaryType) => SelectedAncillary[]} selected
 * @property {(type?: AncillaryType) => Money} total
 * @property {(t?: ((key: string, vars?: Record<string, unknown>, opts?: { default?: string }) => string) | AncillaryType) => { items: AncillarySummaryItem[], total: Money }} summary
 * @property {(params: AncillaryScope & { serviceId: string }, opts?: RequestOpts) => Promise<Itinerary>} add
 * @property {(selectionId: string, opts?: RequestOpts) => Promise<Itinerary>} remove
 * @property {(type?: AncillaryType, opts?: RequestOpts) => Promise<Itinerary>} clear
 * @property {{
 *   map: (segmentId: string, options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<SeatMap>,
 *   select: (params: { segmentId: string, passengerId: string, seatNumber: string }, opts?: RequestOpts) => Promise<Itinerary>,
 *   unselect: (params: { segmentId: string, passengerId: string }, opts?: RequestOpts) => Promise<Itinerary>,
 *   canSelect: (seat: Seat, passenger: Traveler|PassengerSlot|string, segment?: Segment|string) => { ok: boolean, reason?: string },
 *   selection: (segmentId?: string) => SelectedAncillary[],
 *   autoAssign: (options?: { segmentIds?: string[], together?: boolean, preference?: 'window'|'aisle'|'front' }, opts?: RequestOpts) => Promise<Itinerary>
 * }} seats
 * @property {{
 *   options: (filter?: { passengerId?: string, sliceId?: string }) => Service[],
 *   set: (params: { passengerId: string, sliceId: string, serviceId: string|null }, opts?: RequestOpts) => Promise<Itinerary>,
 *   selection: () => SelectedAncillary[]
 * }} baggage
 * @property {{
 *   options: (segmentId: string, passengerId?: string) => Service[],
 *   set: (params: { segmentId: string, passengerId: string, serviceId: string|null }, opts?: RequestOpts) => Promise<Itinerary>,
 *   selection: () => SelectedAncillary[]
 * }} meals
 * @property {{
 *   quotes: (options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<InsuranceQuote[]>,
 *   add: (quoteId: string, options?: { passengerIds?: string[] }, opts?: RequestOpts) => Promise<Itinerary>,
 *   remove: (opts?: RequestOpts) => Promise<Itinerary>,
 *   decline: (opts?: RequestOpts) => Promise<void>,
 *   decision: () => InsuranceDecision
 * }} insurance
 * @property {{
 *   list: () => Protection[],
 *   add: (id: string, opts?: RequestOpts) => Promise<Itinerary>,
 *   remove: (id: string, opts?: RequestOpts) => Promise<Itinerary>,
 *   selected: () => Protection[]
 * }} protections
 * @property {{
 *   list: (type?: AncillaryType) => Service[],
 *   add: (serviceId: string, scope?: AncillaryScope|null, opts?: RequestOpts) => Promise<Itinerary>,
 *   remove: (selectionId: string, opts?: RequestOpts) => Promise<Itinerary>
 * }} extras
 * @property {{
 *   list: () => Service[],
 *   apply: (bundleId: string, opts?: RequestOpts) => Promise<Itinerary>
 * }} bundles
 * @property {() => ValidationResult} validate
 * @property {(context?: AncillariesContext|null) => AncillariesApi} withContext  The same API bound
 *   to a booking (`{ bookingId }`); without a booking id, the API of the current itinerary.
 * @property {() => void} [destroy]  Only on the module itself, not on a bound view.
 */

const SLICE = 'ancillaries';
const TAG = 'ancillaries';

/** @type {Readonly<InsuranceState>} */
const INSURANCE_INITIAL = Object.freeze({
  quotes: null,
  decision: 'pending',
  quoteId: null,
  passengerIds: null,
  required: false,
});

/** @type {Readonly<AncillariesState>} */
const INITIAL = Object.freeze({
  context: null,
  catalog: null,
  seatMapsBySegment: Object.freeze({}),
  selected: Object.freeze([]),
  insurance: INSURANCE_INITIAL,
  protections: Object.freeze([]),
  total: null,
});

/**
 * Post‑booking routes (docs/api/08-trips.md "Post‑booking ancillaries": `ancillaries.*` against
 * `/bookings/{id}/…`). `core/endpoints.js` only lists `ancillaries.catalogForBooking`; the rest is
 * added by the factory when missing, named after it.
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

/**
 * Read‑only helpers. The default policy gates `ancillaries.*` at `'guest'`, which would turn a
 * synchronous getter into a promise (and a guest login) for an anonymous caller, so these are
 * returned unwrapped (docs/api/01-core.md §1.1).
 */
const PURE = Object.freeze([
  'selected',
  'total',
  'summary',
  'validate',
  'withContext',
  'seats.canSelect',
  'seats.selection',
  'baggage.options',
  'baggage.selection',
  'meals.options',
  'meals.selection',
  'insurance.decision',
  'protections.list',
  'protections.selected',
  'extras.list',
  'bundles.list',
]);

/**
 * Events of the itinerary module after which the cart may hold other selections, flights or
 * travelers (`setPassengers` and `reprice` announce a moved price instead of `itinerary:updated`).
 */
const ITINERARY_EVENTS = Object.freeze([
  'itinerary:created',
  'itinerary:updated',
  'itinerary:priceChanged',
  'itinerary:cleared',
]);
/** Itinerary statuses after which the cart takes no more changes (the itinerary module's rule). */
const CLOSED_STATUSES = new Set(['booked', 'abandoned']);
/** Kinds with a dedicated group; everything else in the catalogue is an "extra". */
const NON_EXTRA_TYPES = new Set(['seat', 'baggage', 'meal', 'insurance', 'protection', 'bundle']);
/** Wire pattern of a seat number (BACKEND-MAPPING §2.6: `chargeableSeat.number`). */
const SEAT_NUMBER_RE = /^[1-9][0-9]{0,2}[A-Z]?$/;
/** A seat number inside a selection's free‑text detail (`'Seat 12 A'`, `'12A (window)'`). */
const SEAT_IN_TEXT_RE = /(?:^|[^0-9A-Z])0*([1-9][0-9]{0,2})\s?([A-Z])(?![0-9A-Z])/;
/** Seat characteristic codes that mark an emergency‑exit seat. */
const EXIT_CODES = new Set(['E', 'EXIT', 'EXIT_ROW']);
/** Minimum age to sit in an emergency‑exit row. */
const EXIT_ROW_MIN_AGE = 15;
/** Exclusive upper bound of the child band when the itinerary states no age rules. */
const DEFAULT_CHILD_MAX = 12;
const SEAT_PREFERENCES = Object.freeze(['window', 'aisle', 'front']);
const INSURANCE_DECISIONS = new Set(['added', 'declined', 'pending']);
/** ISO‑4217 "no currency": the zero total of a cart whose currency is not known yet. */
const NO_CURRENCY = 'XXX';
/** Feature flag that makes the insurance decision mandatory when the backend does not say so. */
const INSURANCE_REQUIRED_FLAG = 'insuranceDecisionRequired';

const SEAT_MESSAGES = Object.freeze({
  invalid_seat: 'This is not a seat',
  infant_on_lap: 'A lap infant travels on an adult’s lap and cannot be given a seat',
  unavailable: 'This seat is not available',
  no_infant: 'This seat cannot be taken by a traveler with an infant',
  adult_only: 'This seat is for adults only',
  no_child: 'This seat cannot be taken by a child',
  exit_row_age: `Exit row seats need a traveler aged ${EXIT_ROW_MIN_AGE} or more`,
  exit_row_infant: 'Exit row seats cannot be taken by a traveler with an infant',
});

// ── small helpers ────────────────────────────────────────────────────────────────────────────────

const noop = () => {};

/** @param {unknown} v @returns {string|undefined} a non‑empty trimmed string */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {any[]} */
function list(v) {
  return Array.isArray(v) ? v : [];
}

/** @param {unknown} o @param {string} key @returns {any} own property, never an inherited one */
function own(o, key) {
  return isPlainObject(o) && Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined;
}

/**
 * @param {string} path @param {string} code @param {string} message @param {object} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, message, params) {
  /** @type {ValidationIssue} */
  const out = { path, code, message };
  if (params) out.params = params;
  return out;
}

/** @param {string} message @param {ValidationIssue[]} issues @returns {ValidationError} */
function invalid(message, issues) {
  return new ValidationError(message, { issues });
}

/**
 * The backend answered `2xx` with something that is not the documented shape.
 * @param {string} what
 * @returns {ApiError}
 */
function malformed(what) {
  return new ApiError(`The ancillaries backend returned a malformed ${what}`, {
    code: 'INVALID_RESPONSE',
    status: 502,
    retryable: false,
  });
}

/**
 * An options bag: `undefined` / `null` → `{}`, a plain object as is.
 * @param {unknown} value @param {string} name
 * @returns {Record<string, any>}
 */
function bag(value, name) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw invalid(`${name} must be an object`, [issue(name, 'type', `${name} must be an object`)]);
  }
  return value;
}

/** @param {unknown} value @returns {value is SelectedAncillary} */
function isSelection(value) {
  return isPlainObject(value) && typeof value.id === 'string' && typeof value.type === 'string';
}

/** @param {unknown} m @returns {m is Money} */
function isMoney(m) {
  return isPlainObject(m) && typeof m.amount === 'string' && typeof m.currency === 'string';
}

/**
 * Sum of the selections' prices. Prices in another currency than the first one are left out (a cart
 * is priced in one currency; a getter must not throw for a backend that breaks that).
 * @param {SelectedAncillary[]} selections
 * @returns {Money|null} `null` for an empty list (it has no currency of its own)
 */
function totalOf(selections) {
  /** @type {Money|null} */
  let total = null;
  for (const selection of selections) {
    if (!isMoney(selection.price)) continue;
    try {
      total = total
        ? addMoney(total, selection.price)
        : money(selection.price.amount, selection.price.currency);
    } catch {
      // another currency or a malformed amount: not part of this total
    }
  }
  return total;
}

/**
 * The calendar date of a timestamp as it is written: the local date at the airport, never moved
 * into another time zone.
 * @param {unknown} value  ISO‑8601 timestamp (`2027-03-10T06:45:00+05:30`) or date
 * @returns {string} `YYYY-MM-DD`, `''` when there is none
 */
function localDateOf(value) {
  const text = str(value);
  return text && /^\d{4}-\d{2}-\d{2}(?!\d)/.test(text) ? text.slice(0, 10) : '';
}

/** @param {unknown} passengers @returns {string} the passenger counts of a cart, in a stable order */
function paxCountsOf(passengers) {
  if (!isPlainObject(passengers)) return '';
  return Object.keys(passengers)
    .filter((key) => typeof passengers[key] === 'number')
    .sort()
    .map((key) => `${key}:${passengers[key]}`)
    .join(',');
}

/** @param {AncillaryCatalog|null} catalog @param {string|undefined} id @returns {Service|undefined} */
function serviceOf(catalog, id) {
  if (!catalog || !id) return undefined;
  return (
    list(catalog.services).find((s) => s && s.id === id) ||
    list(catalog.bundles).find((s) => s && s.id === id)
  );
}

/** @param {unknown} data @returns {AncillaryCatalog} */
function asCatalog(data) {
  if (!isPlainObject(data)) throw malformed('catalogue');
  /** @type {AncillaryCatalog} */
  const catalog = {
    ...data,
    services: list(data.services).filter(isPlainObject),
    seatMapsAvailable: list(data.seatMapsAvailable).filter((id) => typeof id === 'string'),
    protections: list(data.protections).filter(isPlainObject),
  };
  if (Array.isArray(data.insurance)) catalog.insurance = data.insurance.filter(isPlainObject);
  if (Array.isArray(data.bundles)) catalog.bundles = data.bundles.filter(isPlainObject);
  return catalog;
}

/** @param {unknown} data @param {string} segmentId @returns {SeatMap} */
function asSeatMap(data, segmentId) {
  if (!isPlainObject(data) || !Array.isArray(data.cabins)) throw malformed('seat map');
  return /** @type {SeatMap} */ ({ ...data, segmentId, legend: list(data.legend) });
}

/** @param {SeatMap|undefined} map @param {string} number @returns {{ seat: Seat, row: SeatRow }|undefined} */
function findSeat(map, number) {
  if (!map) return undefined;
  for (const cabin of list(map.cabins)) {
    for (const row of list(cabin && cabin.rows)) {
      for (const seat of list(row && row.seats)) {
        if (seat && seat.number === number) return { seat, row };
      }
    }
  }
  return undefined;
}

/** @param {unknown} value @returns {string|undefined} a seat number in the wire spelling */
function seatNumberOf(value) {
  const text = str(value);
  if (!text) return undefined;
  const number = text.toUpperCase();
  return SEAT_NUMBER_RE.test(number) ? number : undefined;
}

/**
 * The seat a seat selection holds, read from its `detail` the way the pricing adapter reads it
 * (`toAdditionalServices`): the wire spelling as it is, else a seat number found in free text
 * (`'Seat 12 A'`, `'012a'` → `'12A'`).
 * @param {{ detail?: unknown }|null|undefined} selection
 * @returns {string|undefined}
 */
function seatOfSelection(selection) {
  const text = str(selection && selection.detail);
  if (!text) return undefined;
  const upper = text.toUpperCase();
  const compact = upper.replace(/\s+/g, '').replace(/^0+(?=[1-9])/, '');
  if (SEAT_NUMBER_RE.test(compact)) return compact;
  const found = SEAT_IN_TEXT_RE.exec(upper);
  return found ? `${found[1]}${found[2]}` : undefined;
}

/** @param {Seat} seat @param {SeatRow|undefined} row @returns {boolean} */
function isExitSeat(seat, row) {
  if (row && row.exitRow === true) return true;
  if (list(seat.restrictions).includes('exit_row')) return true;
  return list(seat.characteristics).some(
    (code) => typeof code === 'string' && EXIT_CODES.has(code.toUpperCase())
  );
}

/** @param {SelectedAncillary[]} selections @returns {Map<string, string|undefined>} `segment|seat` → holder */
function heldSeats(selections) {
  /** @type {Map<string, string|undefined>} */
  const held = new Map();
  for (const selection of selections) {
    if (selection.type !== 'seat' || !selection.segmentId) continue;
    const number = seatOfSelection(selection);
    if (number) held.set(`${selection.segmentId}|${number}`, selection.passengerId);
  }
  return held;
}

/**
 * The seats a seat map shows as held by this cart (`selectedBy` names one of its travelers), as seat
 * selections — what `reconcileSeatMaps` takes as the selection the map was drawn from.
 * @param {SeatMap} map
 * @param {(passengerId: string) => boolean} isMine
 * @returns {SelectedAncillary[]}
 */
function seatsHeldIn(map, isMine) {
  /** @type {SelectedAncillary[]} */
  const out = [];
  for (const cabin of list(map.cabins)) {
    for (const row of list(cabin && cabin.rows)) {
      for (const seat of list(row && row.seats)) {
        const holder = str(seat && seat.selectedBy);
        if (!holder || !isMine(holder)) continue;
        out.push(
          /** @type {SelectedAncillary} */ ({
            id: '',
            serviceId: '',
            type: 'seat',
            segmentId: map.segmentId,
            passengerId: holder,
            quantity: 1,
            detail: seat.number,
          })
        );
      }
    }
  }
  return out;
}

/**
 * `map` with one seat shown as taken (the server refused it). The seat a traveler of the cart holds
 * and a seat that is already unavailable are left alone; untouched rows keep their reference.
 * @param {SeatMap} map @param {string} number
 * @returns {SeatMap}
 */
function withSeatTaken(map, number) {
  const found = findSeat(map, number);
  if (!found || found.seat.available === false || found.seat.selectedBy !== undefined) return map;
  return {
    ...map,
    cabins: map.cabins.map((cabin) =>
      list(cabin.rows).includes(found.row)
        ? {
            ...cabin,
            rows: cabin.rows.map((row) =>
              row === found.row
                ? {
                    ...row,
                    seats: row.seats.map((seat) =>
                      seat === found.seat ? { ...seat, available: false } : seat
                    ),
                  }
                : row
            ),
          }
        : cabin
    ),
  };
}

/**
 * Mark the seats this cart holds in the loaded seat maps (`selectedBy`, not available) and release
 * the ones it held before and no longer does (`previous`). Seats the cart never held are left as the
 * server described them. Untouched maps, cabins, rows and seats keep their reference.
 * @param {Record<string, SeatMap>} maps
 * @param {SelectedAncillary[]} selections
 * @param {SelectedAncillary[]} [previous]
 * @returns {Record<string, SeatMap>}
 */
function reconcileSeatMaps(maps, selections, previous = []) {
  const mine = heldSeats(selections);
  const before = heldSeats(previous);
  let changedAny = false;
  /** @type {Record<string, SeatMap>} */
  const out = {};
  for (const segmentId of Object.keys(maps)) {
    const map = maps[segmentId];
    let mapChanged = false;
    const cabins = list(map.cabins).map((cabin) => {
      let cabinChanged = false;
      const rows = list(cabin.rows).map((row) => {
        let rowChanged = false;
        const seats = list(row.seats).map((seat) => {
          const key = `${segmentId}|${seat.number}`;
          if (mine.has(key)) {
            const holder = mine.get(key);
            if (seat.available === false && seat.selectedBy === holder) return seat;
            rowChanged = true;
            /** @type {Seat} */
            const held = { ...seat, available: false };
            if (holder) held.selectedBy = holder;
            else delete held.selectedBy;
            return held;
          }
          if (!before.has(key) || (seat.available === true && seat.selectedBy === undefined)) {
            return seat;
          }
          rowChanged = true;
          const { selectedBy: _selectedBy, ...free } = seat;
          return { ...free, available: true };
        });
        if (!rowChanged) return row;
        cabinChanged = true;
        return { ...row, seats };
      });
      if (!cabinChanged) return cabin;
      mapChanged = true;
      return { ...cabin, rows };
    });
    out[segmentId] = mapChanged ? { ...map, cabins } : map;
    if (mapChanged) changedAny = true;
  }
  return changedAny ? out : maps;
}

/**
 * What a cart says about itself: its segments, slices and travelers, indexed by every id a caller
 * may use for them (a passenger is known by its slot id and by its traveler id).
 * @typedef {Object} CartInfo
 * @property {Record<string, any>|null} itinerary
 * @property {Map<string, { segment: Segment, sliceId: string }>} segments
 * @property {Map<string, Slice>} slices
 * @property {Map<string, PassengerInfo>} passengers
 * @property {Set<string>} withInfant  Ids of the travelers a lap infant travels with.
 * @property {number} childMax
 * @property {string} firstDate  Local date of the first departure (`''` when unknown).
 * @property {string} shape  What a catalogue, quotes and seat maps depend on: the segments, the
 *   slices and the passenger mix (ids and fare types only, nothing about who travels).
 */

/**
 * @typedef {Object} PassengerInfo
 * @property {string} id  Canonical passenger id (the slot id when there is one).
 * @property {PaxType} [type]
 * @property {string} [dob]
 * @property {string[]} aliases  Every id the passenger is known by.
 */

/**
 * @param {Record<string, any>|null} itinerary
 * @returns {CartInfo}
 */
function describeCart(itinerary) {
  /** @type {CartInfo} */
  const info = {
    itinerary,
    segments: new Map(),
    slices: new Map(),
    passengers: new Map(),
    withInfant: new Set(),
    childMax: DEFAULT_CHILD_MAX,
    firstDate: '',
    shape: '',
  };
  if (!isPlainObject(itinerary)) return info;
  for (const offer of list(itinerary.offers)) {
    for (const slice of list(offer && offer.slices)) {
      if (!isPlainObject(slice) || !str(slice.id)) continue;
      info.slices.set(slice.id, /** @type {Slice} */ (/** @type {unknown} */ (slice)));
      for (const segment of list(slice.segments)) {
        if (isPlainObject(segment) && str(segment.id)) {
          info.segments.set(segment.id, {
            segment: /** @type {Segment} */ (/** @type {unknown} */ (segment)),
            sliceId: slice.id,
          });
          const date = localDateOf(segment.departureAt);
          if (date && (!info.firstDate || date < info.firstDate)) info.firstDate = date;
        }
      }
    }
  }
  const mix = list(itinerary.slots)
    .map((slot) => (isPlainObject(slot) && str(slot.type)) || '')
    .sort();
  info.shape = [
    [...info.segments.keys()].join(','),
    [...info.slices.keys()].join(','),
    mix.length > 0 ? mix.join(',') : paxCountsOf(itinerary.passengers),
  ].join('|');
  const travelers = list(itinerary.travelers).filter(isPlainObject);
  const taken = new Set();
  for (const slot of list(itinerary.slots)) {
    if (!isPlainObject(slot) || !str(slot.id)) continue;
    const traveler = travelers.find(
      (t) => t.slotId === slot.id || (str(slot.travelerId) && t.id === slot.travelerId)
    );
    if (traveler) taken.add(traveler);
    /** @type {PassengerInfo} */
    const passenger = { id: slot.id, aliases: [slot.id] };
    const type = str(slot.type) || (traveler && str(traveler.type));
    if (type) passenger.type = /** @type {PaxType} */ (type);
    if (traveler && str(traveler.dob)) passenger.dob = traveler.dob;
    for (const alias of [str(slot.travelerId), traveler && str(traveler.id)]) {
      if (alias && !passenger.aliases.includes(alias)) passenger.aliases.push(alias);
    }
    for (const alias of passenger.aliases) {
      if (!info.passengers.has(alias)) info.passengers.set(alias, passenger);
    }
  }
  for (const traveler of travelers) {
    const id = str(traveler.id);
    if (taken.has(traveler) || !id || info.passengers.has(id)) continue;
    /** @type {PassengerInfo} */
    const passenger = { id, aliases: [id] };
    if (str(traveler.type)) passenger.type = traveler.type;
    if (str(traveler.dob)) passenger.dob = traveler.dob;
    info.passengers.set(id, passenger);
  }
  for (const traveler of travelers) {
    if (traveler.type !== 'INF') continue;
    const adult = str(traveler.associatedAdultId);
    if (!adult) continue;
    const known = info.passengers.get(adult);
    for (const alias of known ? known.aliases : [adult]) info.withInfant.add(alias);
  }
  const childMax = itinerary.requirements?.ageRules?.childMax;
  if (typeof childMax === 'number' && Number.isFinite(childMax) && childMax > 0) {
    info.childMax = childMax;
  }
  return info;
}

/**
 * The seat maps of the segments that are on the cart (all of them while the cart names none).
 * @param {Record<string, SeatMap>} maps @param {CartInfo} info
 * @returns {Record<string, SeatMap>} `maps` itself when nothing left
 */
function mapsOnCart(maps, info) {
  if (info.segments.size === 0 || Object.keys(maps).every((key) => info.segments.has(key))) {
    return maps;
  }
  return Object.fromEntries(Object.entries(maps).filter(([key]) => info.segments.has(key)));
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the ancillaries module: registers the `ancillaries` slice, adds the post‑booking endpoint
 * keys that are missing from the table and returns the access‑guarded API (the pure read helpers
 * stay unguarded so they remain synchronous). Effects: state `ancillaries` (initial) · listeners on
 * `itinerary:created|updated|priceChanged|cleared` (removed by `destroy()`).
 * @param {ModuleContext} ctx
 * @returns {AncillariesApi & { destroy: () => void }}
 */
export function createAncillariesModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL });
  for (const [key, method, path] of BOOKING_ENDPOINTS) {
    if (!ctx.endpoints.has(key)) ctx.endpoints.set(key, { method, path });
  }

  let destroyed = false;
  /** Tail of the change queue: the next change starts when this settles. @type {Promise<unknown>} */
  let tail = Promise.resolve();
  /**
   * The itinerary as the module last saw it: its id and `CartInfo.shape`. The cached catalogue and
   * quotes were loaded for that shape. @type {{ id: string, shape: string }|null}
   */
  let seen = null;
  /** Moves whenever `seen` does: a catalogue or quotes asked for before are no longer cached. */
  let epoch = 0;
  /** @type {Array<() => void>} */
  const offs = [];

  // ── state access ──

  /** @returns {AncillariesState} */
  function slice() {
    const state = ctx.store.get(SLICE);
    return isPlainObject(state) ? /** @type {AncillariesState} */ (state) : INITIAL;
  }

  /** @param {string} path @returns {unknown} a value of another slice, `undefined` when absent */
  function peek(path) {
    const name = path.split('.')[0];
    if (!ctx.store.hasSlice(name)) return undefined;
    try {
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
      if (level === 'open' || ctx.auth.isAuthenticated()) return true;
      return level === 'guest' && ctx.auth.isGuest();
    } catch {
      return false;
    }
  }

  /**
   * The current itinerary, read synchronously: the itinerary module's `current()` when calling it
   * has no side effect (see `callsThrough`) and it answers at once, else `itinerary.current` of the
   * store — which is what that getter reads.
   * @returns {Record<string, any>|null}
   */
  function itineraryNow() {
    try {
      const sibling = ctx.modules.itinerary;
      if (sibling && typeof sibling.current === 'function' && callsThrough('itinerary.current')) {
        const value = sibling.current();
        if (isPlainObject(value)) return value;
        if (value === null) return null;
        // a promise is not an answer; make sure it never becomes an unhandled rejection
        if (value && typeof value.then === 'function') value.then(noop, noop);
      }
    } catch {
      // fall through to the store
    }
    const stored = peek('itinerary.current');
    return isPlainObject(stored) ? stored : null;
  }

  /**
   * The itinerary of a booking, when another module keeps the booking in the store.
   * @param {string} bookingId
   * @returns {Record<string, any>|null}
   */
  function bookingItinerary(bookingId) {
    for (const path of ['booking.current', 'trips.current']) {
      const booking = peek(path);
      if (isPlainObject(booking) && booking.id === bookingId && isPlainObject(booking.itinerary)) {
        return booking.itinerary;
      }
    }
    const trip = own(peek('trips.byId'), bookingId);
    return isPlainObject(trip) && isPlainObject(trip.itinerary) ? trip.itinerary : null;
  }

  /** @param {string|undefined} bookingId @returns {CartInfo} */
  function infoOf(bookingId) {
    return describeCart(bookingId ? bookingItinerary(bookingId) : itineraryNow());
  }

  /**
   * Whether the slice describes `cart`. An itinerary must still be the current one (an answer for
   * a cart that was replaced or cleared meanwhile belongs nowhere); an untagged slice (fresh, or
   * reset by the itinerary module) belongs to the current itinerary and to no other cart.
   * @param {AncillariesState} state @param {CartRef} cart
   * @returns {boolean}
   */
  function owns(state, cart) {
    if (cart.type === 'itinerary') {
      const current = itineraryNow();
      if (!current || current.id !== cart.id) return false;
      if (!state.context) return true;
    }
    return (
      state.context !== null && state.context.type === cart.type && state.context.id === cart.id
    );
  }

  /**
   * Note the itinerary as it is now. `true` when its flights or its passenger mix are not the ones
   * the module saw before: what was loaded for the cart (catalogue, quotes, seat maps of segments
   * that left) is stale then. Whenever the note changes, loads that are still on their way are not
   * cached (`epoch`).
   * @param {string} id @param {CartInfo} info
   * @returns {boolean}
   */
  function shapeMoved(id, info) {
    const moved = seen !== null && seen.id === id && seen.shape !== info.shape;
    if (seen === null || seen.id !== id || moved) {
      if (seen !== null) epoch += 1;
      seen = { id, shape: info.shape };
    }
    return moved;
  }

  /**
   * `state` without what was loaded for another shape of the cart: the catalogue, the insurance
   * quotes and the seat maps of segments that are no longer on it.
   * @param {AncillariesState} state @param {CartInfo} info
   * @returns {AncillariesState}
   */
  function withoutStale(state, info) {
    const maps = mapsOnCart(state.seatMapsBySegment, info);
    const insurance =
      state.insurance.quotes === null ? state.insurance : { ...state.insurance, quotes: null };
    const clean =
      state.catalog === null && insurance === state.insurance && maps === state.seatMapsBySegment;
    return clean ? state : { ...state, catalog: null, insurance, seatMapsBySegment: maps };
  }

  /**
   * Recompute what is derived from `selected`: the total, the selected protections and the
   * insurance decision (an insurance line means `'added'`; when the line disappears the decision is
   * open again, while an explicit `'declined'` stays).
   * @param {AncillariesState} next
   * @param {AncillariesState} [prev]
   * @returns {AncillariesState}
   */
  function derive(next, prev) {
    const selected = next.selected;
    const before = prev ? prev.selected : [];
    const total = totalOf(selected);
    const protections = selected
      .filter((s) => s.type === 'protection')
      .map((s) => {
        const known = list(next.catalog && next.catalog.protections).find(
          (p) => p && p.id === s.serviceId
        );
        if (known) return known;
        const kept = list(prev && prev.protections).find((p) => p && p.id === s.serviceId);
        return (
          kept ||
          /** @type {Protection} */ ({
            id: s.serviceId,
            type: s.detail || 'protection',
            label: s.detail || s.serviceId,
            price: s.price,
            terms: '',
          })
        );
      });
    let insurance = next.insurance;
    const line = selected.find((s) => s.type === 'insurance');
    if (line) {
      if (insurance.decision !== 'added' || insurance.quoteId !== line.serviceId) {
        insurance = { ...insurance, decision: 'added', quoteId: line.serviceId };
      }
    } else if (insurance.decision === 'added' && before.some((s) => s.type === 'insurance')) {
      insurance = { ...insurance, decision: 'pending', quoteId: null, passengerIds: null };
    }
    return {
      ...next,
      total: deepEqual(total, next.total) ? next.total : total,
      protections: deepEqual(protections, next.protections) ? next.protections : protections,
      insurance,
    };
  }

  /**
   * Make the slice describe `cart`: an untagged slice (fresh, or reset by the itinerary module) is
   * adopted as it is, the data of another cart is dropped. An itinerary's selections are seeded from
   * the itinerary itself, and what was loaded for other flights or another passenger mix of it is
   * dropped (`withoutStale`). Effects: state `ancillaries` (only when the cart, its flights or its
   * passenger mix changed).
   * @param {CartRef} cart
   * @returns {AncillariesState}
   */
  function adopt(cart) {
    const state = slice();
    if (!state.context || !owns(state, cart)) {
      const base = !state.context && cart.type === 'itinerary' ? state : INITIAL;
      let selected = base.selected;
      if (cart.type === 'itinerary' && selected.length === 0) {
        const current = itineraryNow();
        if (current && current.id === cart.id) {
          selected = list(current.ancillaries).filter(isSelection);
        }
      }
      const next = derive({ ...base, context: { type: cart.type, id: cart.id }, selected }, base);
      ctx.store.set(SLICE, () => next, { action: 'ancillaries/context' });
    }
    if (cart.type === 'itinerary') {
      const info = describeCart(itineraryNow());
      if (shapeMoved(cart.id, info)) {
        commit(cart, (current) => withoutStale(current, info), 'sync');
      }
    }
    return slice();
  }

  /**
   * Apply `updater` to the slice when it still describes `cart` (a response that arrives after the
   * slice moved to another cart is dropped); what it writes is tagged with the cart.
   * Effects: state `ancillaries`.
   * @param {CartRef} cart
   * @param {(state: AncillariesState) => AncillariesState} updater
   * @param {string} action
   */
  function commit(cart, updater, action) {
    ctx.store.set(
      SLICE,
      (state) => {
        if (!owns(state, cart)) return state;
        const next = updater(state);
        return next.context ? next : { ...next, context: { type: cart.type, id: cart.id } };
      },
      { action: `ancillaries/${action}` }
    );
  }

  /**
   * The state a read helper works on: the slice when it describes the helper's cart, else an empty
   * view (seeded with the itinerary's own selections for the itinerary).
   * @param {string|undefined} bookingId
   * @returns {AncillariesState}
   */
  function viewOf(bookingId) {
    const state = slice();
    if (bookingId) return owns(state, { type: 'booking', id: bookingId }) ? state : INITIAL;
    if (!state.context) return seeded(state);
    // the slice of a booking, or of an itinerary that is no longer the current one, is not this view
    const current = itineraryNow();
    const mine =
      state.context.type === 'itinerary' && current !== null && current.id === state.context.id;
    return mine ? state : seeded(INITIAL);
  }

  /** @param {AncillariesState} state @returns {AncillariesState} `state` with the itinerary's selections */
  function seeded(state) {
    if (state.selected.length > 0) return state;
    const selected = list(itineraryNow()?.ancillaries).filter(isSelection);
    return selected.length > 0 ? derive({ ...state, selected }, state) : state;
  }

  // ── requests ──

  function assertAlive() {
    if (destroyed) {
      throw new AbortError('The ancillaries module was destroyed', { reason: 'destroyed' });
    }
  }

  /**
   * Await a request of the module. An answer that arrives after `destroy()` is not applied: the
   * call rejects with `AbortError{reason:'destroyed'}` instead.
   * @template T
   * @param {Promise<T>} request
   * @returns {Promise<T>}
   */
  async function answered(request) {
    const res = await request;
    assertAlive();
    return res;
  }

  /**
   * The cart a network function works on. An itinerary must exist and not have expired; to be
   * changed (`change`) it must also not be booked or abandoned — what is bought after that goes
   * through the booking (`withContext({ bookingId })`). Checked before any request.
   * @param {string|undefined} bookingId
   * @param {boolean} [change]  the function alters the cart
   * @returns {CartRef}
   * @throws {ValidationError} without an itinerary, or to change one that is booked / abandoned
   * @throws {ItineraryExpiredError} for an expired itinerary
   */
  function requireCart(bookingId, change = false) {
    if (bookingId) return { type: 'booking', id: bookingId };
    const current = itineraryNow();
    const id = current ? str(current.id) : undefined;
    if (!current || !id) {
      throw invalid('There is no active itinerary', [
        issue('itinerary', 'required', 'Create an itinerary before choosing ancillaries'),
      ]);
    }
    if (current.status === 'expired') {
      throw new ItineraryExpiredError('The itinerary has expired', { itineraryId: id });
    }
    if (change && CLOSED_STATUSES.has(current.status)) {
      throw invalid(`The itinerary is ${current.status}`, [
        issue('itinerary', 'not_active', `The itinerary is ${current.status}`, {
          status: current.status,
        }),
      ]);
    }
    return { type: 'itinerary', id };
  }

  /**
   * @param {CartRef} cart
   * @param {string} name  key without the module prefix (`'seats.select'`)
   * @param {Record<string, string>} [params]
   * @returns {string}
   */
  function pathOf(cart, name, params) {
    const key = `ancillaries.${name}${cart.type === 'booking' ? 'ForBooking' : ''}`;
    return ctx.endpoints.get(key, { id: cart.id, ...params });
  }

  /**
   * Request options: the module tag under the caller's `opts`, plus the query of this call.
   * @param {RequestOpts|undefined} opts
   * @param {Record<string, unknown>} [query]
   * @returns {RequestOpts}
   */
  function req(opts, query) {
    /** @type {RequestOpts} */
    const out = { tag: TAG, ...(isPlainObject(opts) ? opts : {}) };
    if (query) out.query = { ...(isPlainObject(out.query) ? out.query : {}), ...query };
    return out;
  }

  /**
   * Run `task` after every change queued before it has settled (changes to one server‑side cart are
   * applied in call order, so each sees the result of the previous one).
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function enqueue(task) {
    const run = tail.then(task, task);
    tail = run.then(noop, noop);
    return run;
  }

  /** @param {unknown} decision @returns {decision is InsuranceDecision} */
  function isDecision(decision) {
    return typeof decision === 'string' && INSURANCE_DECISIONS.has(decision);
  }

  /**
   * Insurance facts a response may carry in `meta.insurance` (`{ decision?, required? }`).
   * @param {InsuranceState} insurance
   * @param {unknown} meta
   * @returns {InsuranceState}
   */
  function withInsuranceMeta(insurance, meta) {
    const hint = isPlainObject(meta) && isPlainObject(meta.insurance) ? meta.insurance : null;
    if (!hint) return insurance;
    let next = insurance;
    if (isDecision(hint.decision) && hint.decision !== next.decision) {
      next = { ...next, decision: hint.decision };
      if (hint.decision !== 'added') next = { ...next, quoteId: null, passengerIds: null };
    }
    if (typeof hint.required === 'boolean' && hint.required !== next.required) {
      next = { ...next, required: hint.required };
    }
    return next;
  }

  /**
   * Take the cart the server answered a change with: `selected` (and what derives from it), the seat
   * maps and — for the current itinerary — `itinerary.current.price` / `.ancillaries`.
   * Effects: state `ancillaries`, `itinerary`.
   * @param {CartRef} cart
   * @param {{ data: unknown, meta?: unknown }} res
   * @param {string} action
   * @returns {{ itinerary: Itinerary, before: SelectedAncillary[], after: SelectedAncillary[] }}
   */
  function applyCart(cart, res, action) {
    const data = res ? res.data : undefined;
    if (!isPlainObject(data) || !Array.isArray(data.ancillaries)) throw malformed('itinerary');
    const after = data.ancillaries.filter(isSelection);
    const before = selectionOf(cart, after);
    /** @type {Itinerary} */
    let itinerary = /** @type {Itinerary} */ (/** @type {unknown} */ (data));
    ctx.store.batch(() => {
      commit(
        cart,
        (state) => {
          const selected = deepEqual(after, state.selected) ? state.selected : after;
          return derive(
            {
              ...state,
              selected,
              seatMapsBySegment: reconcileSeatMaps(state.seatMapsBySegment, after, state.selected),
              insurance: withInsuranceMeta(state.insurance, res.meta),
            },
            state
          );
        },
        action
      );
      if (cart.type !== 'itinerary') return;
      const current = itineraryNow();
      if (!current || current.id !== cart.id) return;
      /** @type {Record<string, any>} */
      const merged = { ...current, ancillaries: after };
      if (isPlainObject(data.price)) merged.price = data.price;
      itinerary = /** @type {Itinerary} */ (/** @type {unknown} */ (merged));
      const stored = peek('itinerary.current');
      if (isPlainObject(stored) && stored.id === cart.id) {
        ctx.store.set('itinerary', (state) => ({ ...state, current: merged }), {
          action: `ancillaries/${action}`,
        });
        itinerary = /** @type {Itinerary} */ (peek('itinerary.current'));
      }
    });
    return { itinerary, before, after };
  }

  /**
   * What `cart` holds as far as the module knows: the slice when it describes the cart, else the
   * itinerary's own record of it. A cart nothing is known about (a booking the slice has left, an
   * itinerary that was replaced) reads as `fallback`.
   * @param {CartRef} cart
   * @param {SelectedAncillary[]} [fallback]
   * @returns {SelectedAncillary[]}
   */
  function selectionOf(cart, fallback = []) {
    const state = slice();
    if (owns(state, cart)) return state.selected;
    if (cart.type !== 'itinerary') return fallback;
    const current = itineraryNow();
    return current && current.id === cart.id
      ? list(current.ancillaries).filter(isSelection)
      : fallback;
  }

  /**
   * The cart as it stands, for a change that turned out to need no request.
   * @param {CartRef} cart
   * @returns {Itinerary}
   */
  function currentCart(cart) {
    const known = cart.type === 'booking' ? bookingItinerary(cart.id) : itineraryNow();
    if (known && cart.type === 'itinerary') return /** @type {Itinerary} */ (known);
    return /** @type {Itinerary} */ (
      /** @type {unknown} */ ({
        ...(known || { id: cart.id, status: cart.type === 'booking' ? 'booked' : 'active' }),
        ancillaries: selectionOf(cart),
      })
    );
  }

  /** @param {CartRef} cart @returns {AncillariesContext & { itineraryId?: string }} */
  function contextOf(cart) {
    return cart.type === 'booking' ? { bookingId: cart.id } : { itineraryId: cart.id };
  }

  /**
   * What every event of the module says about the cart it is about: whose it is, the whole selection
   * after the change and what that costs — so a listener can mirror the cart from any of them.
   * @param {CartRef} cart @param {SelectedAncillary[]} selected
   * @returns {{ context: ReturnType<typeof contextOf>, selected: SelectedAncillary[], total: Money|null }}
   */
  function cartFacts(cart, selected) {
    return { context: contextOf(cart), selected, total: totalOf(selected) };
  }

  /**
   * Announce a change made through the generic functions: `ancillaries:changed` always, plus the
   * event of every dedicated group whose selections changed with it (compared with what the module
   * knew of the cart before; a group is never claimed to have changed on a guess).
   * @param {CartRef} cart
   * @param {string} action
   * @param {{ before: SelectedAncillary[], after: SelectedAncillary[] }} change
   * @param {Record<string, unknown>} [extra]
   */
  function announce(cart, action, change, extra = {}) {
    const state = owns(slice(), cart) ? slice() : derive({ ...INITIAL, selected: change.after });
    const facts = cartFacts(cart, change.after);
    ctx.events.emit('ancillaries:changed', { action, ...facts, ...extra });
    const differs = (/** @type {string} */ type) =>
      !deepEqual(
        change.before.filter((s) => s.type === type),
        change.after.filter((s) => s.type === type)
      );
    if (differs('seat')) {
      ctx.events.emit('seats:changed', {
        action,
        ...facts,
        selection: change.after.filter((s) => s.type === 'seat'),
      });
    }
    if (differs('insurance')) {
      ctx.events.emit('insurance:changed', {
        action,
        ...facts,
        decision: state.insurance.decision,
        quoteId: state.insurance.quoteId,
      });
    }
    if (differs('protection')) {
      ctx.events.emit('protections:changed', {
        action,
        ...facts,
        protections: state.protections,
      });
    }
  }

  // ── seat rules ──

  /**
   * Normalise whatever names a passenger (a traveler, a slot or an id) into the facts the seat
   * rules need.
   * @param {unknown} passenger
   * @param {CartInfo} info
   * @returns {{ aliases: string[], type?: PaxType, dob?: string, withInfant: boolean }}
   */
  function passengerFacts(passenger, info) {
    /** @type {string[]} */
    const aliases = [];
    /** @type {PaxType|undefined} */
    let type;
    /** @type {string|undefined} */
    let dob;
    const push = (/** @type {unknown} */ id) => {
      const text = str(id);
      if (text && !aliases.includes(text)) aliases.push(text);
    };
    if (isPlainObject(passenger)) {
      push(passenger.slotId);
      push(passenger.id);
      push(passenger.travelerId);
      type = /** @type {PaxType|undefined} */ (str(passenger.type));
      dob = str(passenger.dob);
    } else {
      push(passenger);
    }
    for (const alias of aliases.slice()) {
      const known = info.passengers.get(alias);
      if (!known) continue;
      known.aliases.forEach(push);
      type = type || known.type;
      dob = dob || known.dob;
    }
    return { aliases, type, dob, withInfant: aliases.some((alias) => info.withInfant.has(alias)) };
  }

  /**
   * The seat rules (docs/api/06 §3): a lap infant gets no seat; a taken seat is only the holder's;
   * `no_infant`, `adult_only`, `no_child` as the seat states them; an exit row needs a traveler aged
   * 15 or more who does not travel with an infant.
   * @param {Seat} seat
   * @param {ReturnType<typeof passengerFacts>} pax
   * @param {{ row?: SeatRow, date?: string, childMax: number, ignoreAvailability?: boolean }} when
   * @returns {{ ok: boolean, reason?: string }}
   */
  function seatVerdict(seat, pax, when) {
    if (pax.type === 'INF') return { ok: false, reason: 'infant_on_lap' };
    const holder = str(seat.selectedBy);
    const isHolder = holder !== undefined && pax.aliases.includes(holder);
    if (
      !when.ignoreAvailability &&
      !isHolder &&
      (seat.available === false || holder !== undefined)
    ) {
      return { ok: false, reason: 'unavailable' };
    }
    /** @type {number|undefined} */
    let age;
    if (pax.dob && when.date) {
      try {
        age = ageAt(pax.dob, when.date);
      } catch {
        age = undefined;
      }
    }
    const infant = pax.type === 'INS';
    const minor =
      pax.type === 'CHD' || infant || (age !== undefined && age >= 0 && age < when.childMax);
    const restrictions = list(seat.restrictions);
    if (restrictions.includes('no_infant') && (infant || pax.withInfant)) {
      return { ok: false, reason: 'no_infant' };
    }
    if (restrictions.includes('adult_only') && minor) return { ok: false, reason: 'adult_only' };
    if (restrictions.includes('no_child') && minor) return { ok: false, reason: 'no_child' };
    if (isExitSeat(seat, when.row)) {
      if (minor || (age !== undefined && age < EXIT_ROW_MIN_AGE)) {
        return { ok: false, reason: 'exit_row_age' };
      }
      if (pax.withInfant) return { ok: false, reason: 'exit_row_infant' };
    }
    return { ok: true };
  }

  /**
   * The travel date the age rules of a seat are checked on: the local departure date of the segment
   * (as the airport's clock shows it, never converted), else of the cart's first flight, else today.
   * @param {unknown} segment  a `Segment` or a segment id
   * @param {CartInfo} info
   * @returns {{ id?: string, date?: string }}
   */
  function segmentFacts(segment, info) {
    const id = isPlainObject(segment) ? str(segment.id) : str(segment);
    const known = id ? info.segments.get(id) : undefined;
    const date =
      (isPlainObject(segment) && localDateOf(segment.departureAt)) ||
      (known && localDateOf(known.segment.departureAt)) ||
      info.firstDate;
    return { id, date: date || new Date(ctx.now()).toISOString().slice(0, 10) };
  }

  // ── api (one set per cart: the current itinerary, or a booking) ──

  /**
   * Build the API of one cart.
   * @param {string|undefined} boundBookingId  `undefined`: the current itinerary
   * @returns {Record<string, any>}
   */
  function build(boundBookingId) {
    /**
     * Everything purchasable for the cart: services (bags, meals, extras), the segments with a seat
     * map, insurance quotes, protection products and bundles. Cached per cart, for its flights and
     * its passenger mix (a change of either drops it); `fresh` reloads.
     * `context: { bookingId }` reads the catalogue of a booking (as `withContext(context).catalog`).
     * Effects: net `GET /itineraries/{id}/ancillaries` | `GET /bookings/{id}/ancillaries` · state
     * `ancillaries.catalog` (and `ancillaries.insurance.quotes` when the catalogue carries quotes).
     * @param {{ fresh?: boolean, context?: AncillariesContext }} [options]
     * @param {RequestOpts} [opts]
     * @returns {Promise<AncillaryCatalog>}
     * @throws {ValidationError} without an active itinerary, or for a malformed `context`
     */
    async function catalog(options, opts) {
      assertAlive();
      const o = bag(options, 'options');
      const bookingId = o.context === undefined ? boundBookingId : bookingOf(o.context);
      const cart = requireCart(bookingId);
      const state = adopt(cart);
      if (o.fresh !== true && state.catalog) return state.catalog;
      const asked = epoch;
      const res = await answered(ctx.http.get(pathOf(cart, 'catalog'), req(opts)));
      const loaded = asCatalog(res.data);
      // the flights or the travelers of the cart changed meanwhile: an answer about the cart as
      // it was is handed to the caller, never cached
      if (cart.type === 'itinerary' && asked !== epoch) return loaded;
      commit(
        cart,
        (current) => {
          let insurance = withInsuranceMeta(current.insurance, res.meta);
          if (loaded.insurance && insurance.quotes === null) {
            insurance = { ...insurance, quotes: loaded.insurance };
          }
          return derive({ ...current, catalog: loaded, insurance }, current);
        },
        'catalog'
      );
      return owns(slice(), cart) && slice().catalog ? slice().catalog : loaded;
    }

    /**
     * The ancillaries selected on the cart, optionally of one kind. Effects: none.
     * @param {AncillaryType} [type]
     * @returns {SelectedAncillary[]}
     */
    function selected(type) {
      const all = viewOf(boundBookingId).selected;
      return type === undefined || type === null ? all.slice() : all.filter((s) => s.type === type);
    }

    /** @returns {string} the currency a zero total is expressed in */
    function currency() {
      const view = viewOf(boundBookingId);
      const candidates = [
        view.total,
        ...view.selected.map((s) => s.price),
        (boundBookingId ? bookingItinerary(boundBookingId) : itineraryNow())?.price?.total,
        ...list(view.catalog && view.catalog.services).map((s) => s.price),
      ];
      for (const candidate of candidates) {
        if (isMoney(candidate) && /^[A-Za-z]{3}$/.test(candidate.currency)) {
          return candidate.currency.toUpperCase();
        }
      }
      const preferred = str(peek('prefs.currency')) || str(ctx.config && ctx.config.currency);
      return preferred && /^[A-Za-z]{3}$/.test(preferred) ? preferred.toUpperCase() : NO_CURRENCY;
    }

    /**
     * What the selected ancillaries (of one kind) cost. An empty selection is zero in the cart's
     * currency (`XXX` while no currency is known). Effects: none.
     * @param {AncillaryType} [type]
     * @returns {Money}
     */
    function total(type) {
      return totalOf(selected(type)) || money('0', currency());
    }

    /**
     * View model of the selection for a summary panel: one item per selection with a localised kind
     * and a label, plus the total. `t` is a translate function (default: the client's i18n); a kind
     * given instead narrows the summary to it. Effects: none.
     * @param {((key: string, vars?: Record<string, unknown>, opts?: { default?: string }) => string) | AncillaryType} [t]
     * @returns {{ items: AncillarySummaryItem[], total: Money }}
     */
    function summary(t) {
      const type = typeof t === 'string' ? t : undefined;
      const translate =
        typeof t === 'function'
          ? t
          : ctx.i18n && typeof ctx.i18n.t === 'function'
            ? ctx.i18n.t
            : undefined;
      const view = viewOf(boundBookingId);
      const say = (/** @type {string} */ key, /** @type {string} */ fallback) => {
        if (!translate) return fallback;
        try {
          const text = translate(key, {}, { default: fallback });
          return typeof text === 'string' && text !== '' ? text : fallback;
        } catch {
          return fallback;
        }
      };
      const items = selected(type).map((selection) => {
        const service = serviceOf(view.catalog, selection.serviceId);
        const protection = view.protections.find((p) => p.id === selection.serviceId);
        const quote = list(view.insurance.quotes).find((q) => q && q.id === selection.serviceId);
        const kind = String(selection.type);
        const typeLabel = say(
          `common.ancillaryTypes.${kind}`,
          kind.charAt(0).toUpperCase() + kind.slice(1).replace(/_/g, ' ')
        );
        /** @type {AncillarySummaryItem} */
        const item = {
          id: selection.id,
          type: selection.type,
          typeLabel,
          label:
            (service && str(service.label)) ||
            (protection && str(protection.label)) ||
            (quote && [str(quote.provider), str(quote.plan)].filter(Boolean).join(' ')) ||
            str(selection.detail) ||
            typeLabel,
          quantity: selection.quantity,
          price: selection.price,
        };
        for (const key of ['detail', 'passengerId', 'segmentId', 'sliceId']) {
          if (selection[key] !== undefined) item[key] = selection[key];
        }
        return item;
      });
      return { items, total: total(type) };
    }

    /**
     * Validate the scope of a generic selection against the catalogue and the cart.
     * @param {Record<string, any>} p
     * @param {AncillariesState} state
     * @param {CartInfo} info
     * @param {{ replace?: boolean, kind?: (service: Service) => boolean, kindName?: string }} [rule]
     * @returns {{ body: Record<string, unknown>, service: Service|undefined }}
     */
    function checkSelection(p, state, info, rule = {}) {
      /** @type {ValidationIssue[]} */
      const issues = [];
      const serviceId = str(p.serviceId);
      if (!serviceId) issues.push(issue('serviceId', 'required', 'serviceId is required'));
      const service = serviceOf(state.catalog, serviceId);
      if (serviceId && state.catalog && !service) {
        issues.push(
          issue('serviceId', 'unknown_service', `Service ${serviceId} is not in the catalogue`)
        );
      }
      if (service && rule.kind && !rule.kind(service)) {
        issues.push(
          issue('serviceId', 'wrong_type', `Service ${serviceId} is not ${rule.kindName}`, {
            type: service.type,
          })
        );
      }
      const quantity = p.quantity === undefined || p.quantity === null ? 1 : p.quantity;
      if (!Number.isInteger(quantity) || quantity < 1) {
        issues.push(issue('quantity', 'range', 'quantity must be a positive integer'));
      }
      /** @type {Record<string, string|undefined>} */
      const where = {};
      for (const key of ['passengerId', 'segmentId', 'sliceId']) {
        if (p[key] !== undefined && p[key] !== null && !str(p[key])) {
          issues.push(issue(key, 'type', `${key} must be a non-empty string`));
        }
        where[key] = str(p[key]);
      }
      if (service) {
        // a service sold for one segment / slice needs no scope from the caller, but must agree
        for (const key of ['segmentId', 'sliceId']) {
          const fixed = str(service[key]);
          if (!fixed) continue;
          if (where[key] && where[key] !== fixed) {
            issues.push(
              issue(key, 'scope', `Service ${service.id} is sold for ${key} ${fixed} only`, {
                expected: fixed,
              })
            );
          }
          where[key] = where[key] || fixed;
        }
        const needs = {
          per_passenger: ['passengerId'],
          per_passenger_segment: ['passengerId', 'segmentId'],
          per_passenger_slice: ['passengerId', 'sliceId'],
          per_booking: [],
        }[service.scope];
        for (const key of needs || []) {
          if (!where[key] && !issues.some((i) => i.path === key)) {
            issues.push(
              issue(key, 'required', `${key} is required for a ${service.scope} service`, {
                scope: service.scope,
              })
            );
          }
        }
        if (service.scope === 'per_booking' && where.passengerId) {
          issues.push(
            issue('passengerId', 'scope', `Service ${service.id} is sold once per booking`, {
              scope: service.scope,
            })
          );
        }
      }
      const pax = where.passengerId ? info.passengers.get(where.passengerId) : undefined;
      if (where.passengerId && info.passengers.size > 0 && !pax) {
        issues.push(
          issue(
            'passengerId',
            'unknown_passenger',
            `Passenger ${where.passengerId} is not on the cart`
          )
        );
      }
      if (where.segmentId && info.segments.size > 0 && !info.segments.has(where.segmentId)) {
        issues.push(
          issue('segmentId', 'unknown_segment', `Segment ${where.segmentId} is not on the cart`)
        );
      }
      if (where.sliceId && info.slices.size > 0 && !info.slices.has(where.sliceId)) {
        issues.push(issue('sliceId', 'unknown_slice', `Slice ${where.sliceId} is not on the cart`));
      }
      if (pax) where.passengerId = pax.id;
      const eligible = service ? list(service.eligiblePassengerTypes) : [];
      if (pax && pax.type && eligible.length > 0 && !eligible.includes(pax.type)) {
        issues.push(
          issue(
            'passengerId',
            'passenger_not_eligible',
            `Service ${serviceId} is not sold to ${pax.type} travelers`,
            { type: pax.type, eligible }
          )
        );
      }
      const max = service ? service.maxQuantity : undefined;
      if (typeof max === 'number' && Number.isInteger(quantity) && quantity >= 1) {
        const already = rule.replace
          ? 0
          : state.selected
              .filter(
                (s) =>
                  s.serviceId === serviceId &&
                  samePassenger(s.passengerId, where.passengerId, info) &&
                  (s.segmentId || undefined) === where.segmentId &&
                  (s.sliceId || undefined) === where.sliceId
              )
              .reduce((n, s) => n + (Number.isInteger(s.quantity) ? s.quantity : 1), 0);
        if (already + quantity > max) {
          issues.push(
            issue(
              'quantity',
              'max_quantity',
              `At most ${max} of service ${serviceId} can be selected`,
              {
                max,
                selected: already,
              }
            )
          );
        }
      }
      if (issues.length > 0) throw invalid('Invalid ancillary selection', issues);
      /** @type {Record<string, unknown>} */
      const body = { serviceId, quantity };
      for (const key of ['passengerId', 'segmentId', 'sliceId']) {
        if (where[key]) body[key] = where[key];
      }
      if (rule.replace) body.replace = true;
      return { body, service };
    }

    /**
     * Add a service of the catalogue to the cart. The scope (`passengerId` / `segmentId` /
     * `sliceId` as the service's `scope` asks, defaults taken from a service bound to one segment or
     * slice), the traveler's eligibility and `maxQuantity` are checked locally — against the loaded
     * catalogue; without one only the shape is — and the server re‑prices the cart.
     * Effects: net `POST /itineraries/{id}/ancillaries` · state `ancillaries.selected`,
     * `itinerary.price` · emit `ancillaries:changed`.
     * @param {AncillaryScope & { serviceId: string }} params
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError} · {ApiError} `SERVICE_UNAVAILABLE`
     */
    function add(params, opts) {
      return change('add', opts, (cart, state, info) => {
        const { body } = checkSelection(bag(params, 'params'), state, info);
        return { send: () => ctx.http.post(pathOf(cart, 'add'), body, req(opts)) };
      });
    }

    /**
     * Remove one selection. Effects: net `DELETE /itineraries/{id}/ancillaries/{selectionId}` · state
     * `ancillaries.selected`, `itinerary.price` · emit `ancillaries:changed` (and the event of the
     * selection's own group when it was a seat, the insurance or a protection).
     * @param {string} selectionId
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function remove(selectionId, opts) {
      return change('remove', opts, (cart) => {
        const id = str(selectionId);
        if (!id) {
          throw invalid('selectionId is required', [
            issue('selectionId', 'required', 'selectionId is required'),
          ]);
        }
        return {
          send: () => ctx.http.delete(pathOf(cart, 'remove', { selectionId: id }), req(opts)),
          extra: { selectionId: id },
        };
      });
    }

    /**
     * Remove every selection, or every selection of one kind. Effects: net `DELETE
     * /itineraries/{id}/ancillaries[?type=]` · state `ancillaries.selected`, `itinerary.price` ·
     * emit `ancillaries:changed` (and the events of the groups it emptied).
     * @param {AncillaryType} [type]
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function clear(type, opts) {
      return change('clear', opts, (cart) => {
        if (type !== undefined && type !== null && !str(type)) {
          throw invalid('type must be an ancillary type', [
            issue('type', 'type', 'type must be a non-empty string'),
          ]);
        }
        const kind = str(type);
        return {
          send: () =>
            ctx.http.delete(pathOf(cart, 'clear'), req(opts, kind ? { type: kind } : undefined)),
          extra: kind ? { ancillaryType: kind } : {},
        };
      });
    }

    /**
     * Shared pipeline of the generic changes: queue → cart → local validation (`prepare` throws
     * `ValidationError`) → request → state → events.
     * @param {string} action
     * @param {RequestOpts|undefined} opts
     * @param {(cart: CartRef, state: AncillariesState, info: CartInfo) => ({ send: () => Promise<any>, extra?: Record<string, unknown> } | null)} prepare
     *   `null`: nothing to do, resolve with the cart as it stands
     * @returns {Promise<Itinerary>}
     */
    function change(action, opts, prepare) {
      return enqueue(async () => {
        assertAlive();
        const cart = requireCart(boundBookingId, true);
        const state = adopt(cart);
        const plan = prepare(cart, state, infoOf(boundBookingId));
        if (!plan) return currentCart(cart);
        const res = await answered(plan.send());
        const result = applyCart(cart, res, action);
        announce(cart, action, result, plan.extra);
        return result.itinerary;
      });
    }

    // ── seats ──

    /**
     * Seat map of one segment (cabins, rows, seats with availability, price, characteristics and
     * restrictions). Cached per segment; `fresh` reloads.
     * Effects: net `GET /itineraries/{id}/seatmaps/{segmentId}` · state `ancillaries.seatMapsBySegment`.
     * @param {string} segmentId
     * @param {{ fresh?: boolean }} [options]
     * @param {RequestOpts} [opts]
     * @returns {Promise<SeatMap>}
     * @throws {ValidationError}
     */
    async function seatMap(segmentId, options, opts) {
      assertAlive();
      const o = bag(options, 'options');
      const cart = requireCart(boundBookingId);
      const id = str(segmentId);
      if (!id) {
        throw invalid('segmentId is required', [
          issue('segmentId', 'required', 'segmentId is required'),
        ]);
      }
      const info = infoOf(boundBookingId);
      if (info.segments.size > 0 && !info.segments.has(id)) {
        throw invalid(`Segment ${id} is not on the cart`, [
          issue('segmentId', 'unknown_segment', `Segment ${id} is not on the cart`),
        ]);
      }
      const cached = own(adopt(cart).seatMapsBySegment, id);
      if (o.fresh !== true && cached) return cached;
      return loadSeatMap(cart, id, opts);
    }

    /**
     * @param {CartRef} cart @param {string} segmentId @param {RequestOpts} [opts]
     * @returns {Promise<SeatMap>}
     */
    async function loadSeatMap(cart, segmentId, opts) {
      const asked = owns(slice(), cart) ? slice().selected : null;
      const res = await answered(ctx.http.get(pathOf(cart, 'seats.map', { segmentId }), req(opts)));
      const loaded = asSeatMap(res.data, segmentId);
      const info = infoOf(boundBookingId);
      // the segment left the cart while its map was on the way: nothing to keep
      if (info.segments.size > 0 && !info.segments.has(segmentId)) return loaded;
      commit(
        cart,
        (state) => {
          // A selection that changed meanwhile is newer than this map: a seat the map still shows
          // as held by a traveler of the cart, and that the cart gave back since, is released.
          const drawnFrom =
            asked !== null && state.selected !== asked
              ? seatsHeldIn(loaded, (id) => info.passengers.size === 0 || info.passengers.has(id))
              : [];
          return {
            ...state,
            seatMapsBySegment: reconcileSeatMaps(
              { ...state.seatMapsBySegment, [segmentId]: loaded },
              state.selected,
              drawnFrom
            ),
          };
        },
        'seats/map'
      );
      const stored = owns(slice(), cart) ? own(slice().seatMapsBySegment, segmentId) : undefined;
      return stored || loaded;
    }

    /**
     * Whether `passenger` (a traveler, a passenger slot or a passenger id) may take `seat` on
     * `segment` (a segment or its id; it gives the travel date for age rules and the row of the
     * seat). Reasons: `infant_on_lap`, `unavailable`, `no_infant`, `adult_only`, `no_child`,
     * `exit_row_age` (under 15, or a child / infant fare), `exit_row_infant`, `invalid_seat`.
     * Effects: none.
     * @param {Seat} seat
     * @param {Traveler|PassengerSlot|string} passenger
     * @param {Segment|string} [segment]
     * @returns {{ ok: boolean, reason?: string }}
     */
    function canSelect(seat, passenger, segment) {
      if (!isPlainObject(seat) || !str(seat.number)) return { ok: false, reason: 'invalid_seat' };
      const info = infoOf(boundBookingId);
      const where = segmentFacts(segment, info);
      const found = where.id
        ? findSeat(own(viewOf(boundBookingId).seatMapsBySegment, where.id), seat.number)
        : undefined;
      return seatVerdict(seat, passengerFacts(passenger, info), {
        row: found ? found.row : undefined,
        date: where.date,
        childMax: info.childMax,
      });
    }

    /**
     * The seats selected, optionally on one segment. Effects: none.
     * @param {string} [segmentId]
     * @returns {SelectedAncillary[]}
     */
    function seatSelection(segmentId) {
      const seats = selected('seat');
      const id = str(segmentId);
      return id ? seats.filter((s) => s.segmentId === id) : seats;
    }

    /**
     * Shared pipeline of the seat changes (see `change`): emits `seats:changed` only. The request is
     * sent once; a refused seat is never asked for again by the module.
     * @param {string} action
     * @param {(cart: CartRef, state: AncillariesState, info: CartInfo) => { send: () => Promise<any>, extra: Record<string, unknown>, segmentId?: string, seatNumber?: string }} prepare
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     */
    function seatChange(action, prepare, opts) {
      return enqueue(async () => {
        assertAlive();
        const cart = requireCart(boundBookingId, true);
        const state = adopt(cart);
        const plan = prepare(cart, state, infoOf(boundBookingId));
        let res;
        try {
          res = await answered(plan.send());
        } catch (e) {
          // The seat went to someone else: show the map as it is now, then fail as the server did.
          const code = isSdkError(e) ? e.code : undefined;
          const { segmentId, seatNumber } = plan;
          if (segmentId && (code === 'SEAT_TAKEN' || code === 'SERVICE_UNAVAILABLE')) {
            try {
              await loadSeatMap(
                cart,
                segmentId,
                isPlainObject(opts) && opts.signal ? { signal: opts.signal } : undefined
              );
            } catch (refreshError) {
              ctx.logger?.warn?.('ancillaries: seat map refresh after a conflict failed', {
                error: refreshError,
              });
              // no fresh map: the one in the state must at least stop offering the refused seat
              if (seatNumber && !destroyed) {
                commit(
                  cart,
                  (current) => {
                    const map = own(current.seatMapsBySegment, segmentId);
                    const marked = map ? withSeatTaken(map, seatNumber) : map;
                    return marked === map
                      ? current
                      : {
                          ...current,
                          seatMapsBySegment: { ...current.seatMapsBySegment, [segmentId]: marked },
                        };
                  },
                  'seats/conflict'
                );
              }
            }
          }
          throw e;
        }
        const result = applyCart(cart, res, action);
        ctx.events.emit('seats:changed', {
          action: action.split('/')[1],
          ...cartFacts(cart, result.after),
          ...plan.extra,
          selection: result.after.filter((s) => s.type === 'seat'),
        });
        return result.itinerary;
      });
    }

    /**
     * Give a traveler a seat on a segment (a seat the traveler already holds there is replaced: one
     * seat per traveler per segment). Checked locally first: the ids, the seat number, that no other
     * traveler of the cart holds the seat and — when the seat map is loaded — that the seat exists
     * and `canSelect` allows it; a lap infant is refused even without a map. On `SEAT_TAKEN` the seat
     * map of the segment is reloaded before the error is rethrown (when that fails, the loaded map
     * stops offering the seat); the selection itself is not sent again.
     * Effects: net `POST /itineraries/{id}/seats` · state `ancillaries.selected`,
     * `ancillaries.seatMapsBySegment` (seat marked taken), `itinerary.price` · emit `seats:changed`.
     * @param {{ segmentId: string, passengerId: string, seatNumber: string }} params
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError} · {ApiError} `SEAT_TAKEN` (a `ConflictError`)
     */
    function select(params, opts) {
      return seatChange(
        'seats/select',
        (cart, state, info) => {
          const p = bag(params, 'params');
          /** @type {ValidationIssue[]} */
          const issues = [];
          const segmentId = requireSegment(p.segmentId, info, issues);
          const passenger = requirePassenger(p.passengerId, info, issues);
          const seatNumber = seatNumberOf(p.seatNumber);
          if (!str(p.seatNumber)) {
            issues.push(issue('seatNumber', 'required', 'seatNumber is required'));
          } else if (!seatNumber) {
            issues.push(
              issue('seatNumber', 'format', 'seatNumber must look like 12A', {
                pattern: SEAT_NUMBER_RE.source,
              })
            );
          }
          if (issues.length === 0 && segmentId && passenger && seatNumber) {
            const pax = passengerFacts(passenger.id, info);
            const map = own(state.seatMapsBySegment, segmentId);
            const found = findSeat(map, seatNumber);
            const other = state.selected.find(
              (s) =>
                s.type === 'seat' &&
                s.segmentId === segmentId &&
                seatOfSelection(s) === seatNumber &&
                !samePassenger(s.passengerId, passenger.id, info)
            );
            if (other) {
              issues.push(
                issue(
                  'seatNumber',
                  'seat_conflict',
                  `Seat ${seatNumber} is held by another traveler`,
                  {
                    passengerId: other.passengerId,
                  }
                )
              );
            } else if (map && !found) {
              issues.push(
                issue('seatNumber', 'unknown_seat', `Seat ${seatNumber} is not on this aircraft`)
              );
            } else if (found) {
              const verdict = seatVerdict(found.seat, pax, {
                row: found.row,
                date: segmentFacts(segmentId, info).date,
                childMax: info.childMax,
              });
              if (!verdict.ok) {
                const reason = verdict.reason || 'unavailable';
                issues.push(issue('seatNumber', reason, SEAT_MESSAGES[reason] || reason));
              }
            } else if (pax.type === 'INF') {
              issues.push(issue('passengerId', 'infant_on_lap', SEAT_MESSAGES.infant_on_lap));
            }
          }
          if (issues.length > 0) throw invalid('Invalid seat selection', issues);
          const body = { segmentId, passengerId: passenger?.id, seatNumber };
          return {
            send: () => ctx.http.post(pathOf(cart, 'seats.select'), body, req(opts)),
            extra: body,
            segmentId,
            seatNumber,
          };
        },
        opts
      );
    }

    /**
     * Give a traveler's seat on a segment back.
     * Effects: net `DELETE /itineraries/{id}/seats?segmentId=&passengerId=` · state
     * `ancillaries.selected`, `ancillaries.seatMapsBySegment` (seat released), `itinerary.price` ·
     * emit `seats:changed`.
     * @param {{ segmentId: string, passengerId: string }} params
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function unselect(params, opts) {
      return seatChange(
        'seats/unselect',
        (cart, _state, info) => {
          const p = bag(params, 'params');
          /** @type {ValidationIssue[]} */
          const issues = [];
          const segmentId = requireSegment(p.segmentId, info, issues);
          const passenger = requirePassenger(p.passengerId, info, issues);
          if (issues.length > 0) throw invalid('Invalid seat selection', issues);
          const query = { segmentId, passengerId: passenger?.id };
          return {
            send: () => ctx.http.delete(pathOf(cart, 'seats.unselect'), req(opts, query)),
            extra: query,
          };
        },
        opts
      );
    }

    /**
     * Let the backend seat everyone who can hold a seat (on the given segments, or all).
     * Effects: net `POST /itineraries/{id}/seats/auto` · state `ancillaries.selected`,
     * `ancillaries.seatMapsBySegment`, `itinerary.price` · emit `seats:changed`.
     * @param {{ segmentIds?: string[], together?: boolean, preference?: 'window'|'aisle'|'front' }} [options]
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function autoAssign(options, opts) {
      return seatChange(
        'seats/autoAssign',
        (cart, _state, info) => {
          const o = bag(options, 'options');
          /** @type {ValidationIssue[]} */
          const issues = [];
          /** @type {Record<string, unknown>} */
          const body = { together: o.together === undefined ? true : o.together };
          if (typeof body.together !== 'boolean') {
            issues.push(issue('together', 'type', 'together must be a boolean'));
          }
          if (o.segmentIds !== undefined && o.segmentIds !== null) {
            if (!Array.isArray(o.segmentIds) || o.segmentIds.length === 0) {
              issues.push(
                issue('segmentIds', 'type', 'segmentIds must be a non-empty array of segment ids')
              );
            } else {
              /** @type {string[]} */
              const segmentIds = [];
              o.segmentIds.forEach((value, i) => {
                const id = str(value);
                if (!id) {
                  issues.push(issue(`segmentIds[${i}]`, 'type', 'segment id must be a string'));
                } else if (info.segments.size > 0 && !info.segments.has(id)) {
                  issues.push(
                    issue(`segmentIds[${i}]`, 'unknown_segment', `Segment ${id} is not on the cart`)
                  );
                } else if (!segmentIds.includes(id)) {
                  segmentIds.push(id);
                }
              });
              body.segmentIds = segmentIds;
            }
          }
          if (o.preference !== undefined && o.preference !== null) {
            if (!SEAT_PREFERENCES.includes(o.preference)) {
              issues.push(
                issue(
                  'preference',
                  'enum',
                  `preference must be one of ${SEAT_PREFERENCES.join(', ')}`,
                  {
                    options: SEAT_PREFERENCES,
                  }
                )
              );
            }
            body.preference = o.preference;
          }
          if (issues.length > 0) throw invalid('Invalid seat assignment options', issues);
          return {
            send: () => ctx.http.post(pathOf(cart, 'seats.autoAssign'), body, req(opts)),
            extra: { auto: true, ...body },
          };
        },
        opts
      );
    }

    // ── baggage / meals (one choice per traveler and slice / segment) ──

    /** @param {'baggage'|'meal'} type @returns {Service[]} */
    function servicesOf(type) {
      return list(viewOf(boundBookingId).catalog?.services).filter((s) => s.type === type);
    }

    /** @param {Service} service @param {string|undefined} passengerId @param {CartInfo} info */
    function sellsTo(service, passengerId, info) {
      const pax = passengerId ? info.passengers.get(passengerId) : undefined;
      const eligible = list(service.eligiblePassengerTypes);
      return !pax || !pax.type || eligible.length === 0 || eligible.includes(pax.type);
    }

    /**
     * Checked‑bag options of the catalogue, optionally for one traveler (eligibility) and one slice.
     * Effects: none.
     * @param {{ passengerId?: string, sliceId?: string }} [filter]
     * @returns {Service[]}
     */
    function baggageOptions(filter) {
      const f = isPlainObject(filter) ? filter : {};
      const info = infoOf(boundBookingId);
      const sliceId = str(f.sliceId);
      return servicesOf('baggage').filter((service) => {
        if (sliceId) {
          if (service.sliceId && service.sliceId !== sliceId) return false;
          const at = service.segmentId ? info.segments.get(service.segmentId) : undefined;
          if (at && at.sliceId !== sliceId) return false;
        }
        return sellsTo(service, str(f.passengerId), info);
      });
    }

    /**
     * Meal options of the catalogue for a segment, optionally for one traveler (eligibility).
     * Effects: none.
     * @param {string} segmentId
     * @param {string} [passengerId]
     * @returns {Service[]}
     */
    function mealOptions(segmentId, passengerId) {
      const id = str(segmentId);
      const info = infoOf(boundBookingId);
      return servicesOf('meal').filter(
        (service) =>
          (!id || !service.segmentId || service.segmentId === id) &&
          sellsTo(service, str(passengerId), info)
      );
    }

    /**
     * Replace‑semantics setter shared by `baggage.set` and `meals.set`: one choice of `type` per
     * traveler and `scopeKey`. A service replaces the current choice in one request (`replace:
     * true`); `null` removes the current choice(s); choosing what is already chosen does nothing.
     * @param {'baggage'|'meal'} type
     * @param {'sliceId'|'segmentId'} scopeKey
     * @param {unknown} params
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     */
    function setChoice(type, scopeKey, params, opts) {
      return enqueue(async () => {
        assertAlive();
        const cart = requireCart(boundBookingId, true);
        const state = adopt(cart);
        const info = infoOf(boundBookingId);
        const p = bag(params, 'params');
        /** @type {ValidationIssue[]} */
        const issues = [];
        const passenger = requirePassenger(p.passengerId, info, issues);
        const where =
          scopeKey === 'segmentId'
            ? requireSegment(p.segmentId, info, issues)
            : requireSlice(p.sliceId, info, issues);
        if (p.serviceId !== null && !str(p.serviceId)) {
          issues.push(
            issue('serviceId', 'required', 'serviceId is required (null removes the choice)')
          );
        }
        if (issues.length > 0) throw invalid(`Invalid ${type} choice`, issues);
        const inScope = (/** @type {SelectedAncillary} */ s) => {
          if (s[scopeKey] === where) return true;
          if (scopeKey !== 'sliceId' || !s.segmentId) return false;
          return info.segments.get(s.segmentId)?.sliceId === where;
        };
        const existing = state.selected.filter(
          (s) => s.type === type && samePassenger(s.passengerId, passenger?.id, info) && inScope(s)
        );
        const extra = { ancillaryType: type, passengerId: passenger?.id, [scopeKey]: where };
        if (p.serviceId === null) {
          if (existing.length === 0) return currentCart(cart);
          const before = state.selected;
          /** @type {ReturnType<typeof applyCart>|undefined} */
          let result;
          try {
            for (const selection of existing) {
              // the answer to an earlier removal may show this one gone with it already
              const latest = result;
              if (latest && !latest.after.some((s) => s.id === selection.id)) continue;
              const res = await answered(
                ctx.http.delete(pathOf(cart, 'remove', { selectionId: selection.id }), req(opts))
              );
              result = applyCart(cart, res, `${type}/set`);
            }
          } catch (e) {
            // some of the choices are gone already: listeners hear about the cart as it is now
            if (result && !destroyed) {
              const partial = { ...extra, serviceId: null, partial: true };
              announce(cart, 'set', { before, after: result.after }, partial);
            }
            throw e;
          }
          const done = /** @type {ReturnType<typeof applyCart>} */ (result);
          announce(cart, 'set', { before, after: done.after }, { ...extra, serviceId: null });
          return done.itinerary;
        }
        const { body } = checkSelection(
          { serviceId: p.serviceId, passengerId: passenger?.id, [scopeKey]: where, quantity: 1 },
          state,
          info,
          { replace: true, kind: (service) => service.type === type, kindName: `a ${type} option` }
        );
        if (
          existing.length === 1 &&
          existing[0].serviceId === body.serviceId &&
          existing[0].quantity === 1
        ) {
          return currentCart(cart);
        }
        const res = await answered(ctx.http.post(pathOf(cart, 'add'), body, req(opts)));
        const result = applyCart(cart, res, `${type}/set`);
        announce(cart, 'set', result, { ...extra, serviceId: body.serviceId });
        return result.itinerary;
      });
    }

    /**
     * Choose the checked bag of a traveler on a slice (`serviceId: null` removes it). One choice per
     * traveler per slice: a new one replaces the current one.
     * Effects: net `POST /itineraries/{id}/ancillaries` (`replace: true`) | `DELETE
     * /itineraries/{id}/ancillaries/{selectionId}` · state `ancillaries.selected`, `itinerary.price` ·
     * emit `ancillaries:changed`.
     * @param {{ passengerId: string, sliceId: string, serviceId: string|null }} params
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError} · {ApiError} `SERVICE_UNAVAILABLE`
     */
    function baggageSet(params, opts) {
      return setChoice('baggage', 'sliceId', params, opts);
    }

    /**
     * Choose the meal of a traveler on a segment (`serviceId: null` removes it); replace semantics
     * as `baggage.set`. Effects: as `baggage.set`.
     * @param {{ segmentId: string, passengerId: string, serviceId: string|null }} params
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError} · {ApiError} `SERVICE_UNAVAILABLE`
     */
    function mealsSet(params, opts) {
      return setChoice('meal', 'segmentId', params, opts);
    }

    // ── insurance ──

    /**
     * Insurance quotes for the cart. Cached per cart (the catalogue's quotes count) until its
     * flights or its passenger mix change; `fresh` reloads.
     * Effects: net `GET /itineraries/{id}/insurance` · state `ancillaries.insurance`.
     * @param {{ fresh?: boolean }} [options]
     * @param {RequestOpts} [opts]
     * @returns {Promise<InsuranceQuote[]>}
     */
    async function quotes(options, opts) {
      assertAlive();
      const o = bag(options, 'options');
      const cart = requireCart(boundBookingId);
      const state = adopt(cart);
      if (o.fresh !== true && Array.isArray(state.insurance.quotes)) return state.insurance.quotes;
      const asked = epoch;
      const res = await answered(ctx.http.get(pathOf(cart, 'insurance.quotes'), req(opts)));
      const data = res.data;
      const loaded = Array.isArray(data)
        ? data
        : isPlainObject(data) && Array.isArray(data.items)
          ? data.items
          : null;
      if (!loaded) throw malformed('list of insurance quotes');
      const found = loaded.filter(isPlainObject);
      // quotes are priced per traveler: an answer for another passenger mix is not cached
      if (cart.type === 'itinerary' && asked !== epoch) return found;
      commit(
        cart,
        (current) => ({
          ...current,
          insurance: { ...withInsuranceMeta(current.insurance, res.meta), quotes: found },
        }),
        'insurance/quotes'
      );
      const stored = owns(slice(), cart) ? slice().insurance.quotes : null;
      return stored || found;
    }

    /**
     * Shared pipeline of the insurance changes: emits `insurance:changed` only.
     * @param {string} action
     * @param {(cart: CartRef, state: AncillariesState, info: CartInfo) => { send: () => Promise<any>, settle: (insurance: InsuranceState) => InsuranceState, cleanUp?: () => Promise<any> }} prepare
     * @returns {Promise<Itinerary>}
     */
    function insuranceChange(action, prepare) {
      return enqueue(async () => {
        assertAlive();
        const cart = requireCart(boundBookingId, true);
        const state = adopt(cart);
        const plan = prepare(cart, state, infoOf(boundBookingId));
        const res = await answered(plan.send());
        // `decline` may answer without a cart (204). The selection then stands as it is, unless
        // an insurance is on it: the cart without it is asked for, so state and price stay true.
        const carriesCart = isPlainObject(res.data) && Array.isArray(res.data.ancillaries);
        /** @type {Itinerary} */
        let itinerary;
        let selected = selectionOf(cart, state.selected);
        if (carriesCart || action !== 'decline') {
          ({ itinerary, after: selected } = applyCart(cart, res, `insurance/${action}`));
        } else if (selected.some((s) => s.type === 'insurance') && plan.cleanUp) {
          const cleaned = await answered(plan.cleanUp());
          ({ itinerary, after: selected } = applyCart(cart, cleaned, `insurance/${action}`));
        } else {
          itinerary = currentCart(cart);
        }
        commit(
          cart,
          (current) => {
            const insurance = plan.settle(withInsuranceMeta(current.insurance, res.meta));
            return deepEqual(insurance, current.insurance) ? current : { ...current, insurance };
          },
          `insurance/${action}`
        );
        const settled = owns(slice(), cart) ? slice().insurance : plan.settle(state.insurance);
        ctx.events.emit('insurance:changed', {
          action,
          ...cartFacts(cart, selected),
          decision: settled.decision,
          quoteId: settled.quoteId,
          passengerIds: settled.passengerIds,
        });
        return itinerary;
      });
    }

    /**
     * Add an insurance quote to the cart (for everyone, or for `passengerIds`) and record the
     * decision as `'added'`. Effects: net `POST /itineraries/{id}/insurance` · state
     * `ancillaries.insurance`, `ancillaries.selected`, `itinerary.price` · emit `insurance:changed`.
     * @param {string} quoteId
     * @param {{ passengerIds?: string[] }} [options]
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function insuranceAdd(quoteId, options, opts) {
      return insuranceChange('add', (cart, state, info) => {
        const o = bag(options, 'options');
        /** @type {ValidationIssue[]} */
        const issues = [];
        const id = str(quoteId);
        if (!id) issues.push(issue('quoteId', 'required', 'quoteId is required'));
        else if (
          Array.isArray(state.insurance.quotes) &&
          !state.insurance.quotes.some((q) => q.id === id)
        ) {
          issues.push(issue('quoteId', 'unknown_quote', `Insurance quote ${id} is not on offer`));
        }
        /** @type {string[]|null} */
        let passengerIds = null;
        if (o.passengerIds !== undefined && o.passengerIds !== null) {
          if (!Array.isArray(o.passengerIds) || o.passengerIds.length === 0) {
            issues.push(
              issue(
                'passengerIds',
                'type',
                'passengerIds must be a non-empty array of passenger ids'
              )
            );
          } else {
            passengerIds = [];
            o.passengerIds.forEach((value, i) => {
              /** @type {ValidationIssue[]} */
              const found = [];
              const passenger = requirePassenger(value, info, found, `passengerIds[${i}]`);
              issues.push(...found);
              if (passenger && passengerIds && !passengerIds.includes(passenger.id)) {
                passengerIds.push(passenger.id);
              }
            });
          }
        }
        if (issues.length > 0) throw invalid('Invalid insurance selection', issues);
        /** @type {Record<string, unknown>} */
        const body = { quoteId: id };
        if (passengerIds) body.passengerIds = passengerIds;
        return {
          send: () => ctx.http.post(pathOf(cart, 'insurance.add'), body, req(opts)),
          settle: (insurance) => ({
            ...insurance,
            decision: 'added',
            quoteId: /** @type {string} */ (id),
            passengerIds,
          }),
        };
      });
    }

    /**
     * Take the insurance off the cart; the decision is open again (an explicit decline stays).
     * Effects: net `DELETE /itineraries/{id}/insurance` · state `ancillaries.insurance`,
     * `ancillaries.selected`, `itinerary.price` · emit `insurance:changed`.
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     */
    function insuranceRemove(opts) {
      return insuranceChange('remove', (cart) => ({
        send: () => ctx.http.delete(pathOf(cart, 'insurance.remove'), req(opts)),
        settle: (insurance) => ({
          ...insurance,
          decision: insurance.decision === 'declined' ? 'declined' : 'pending',
          quoteId: null,
          passengerIds: null,
        }),
      }));
    }

    /**
     * Record that the traveler explicitly declined insurance; an insurance on the cart goes with it
     * (the backend's answer carries the cart without it, else `DELETE /itineraries/{id}/insurance`
     * is sent as well). Effects: net `POST /itineraries/{id}/insurance/decline` · state
     * `ancillaries.insurance` (and `ancillaries.selected`, `itinerary.price` when an insurance was
     * removed) · emit `insurance:changed`.
     * @param {RequestOpts} [opts]
     * @returns {Promise<void>}
     */
    function insuranceDecline(opts) {
      return insuranceChange('decline', (cart) => ({
        send: () => ctx.http.post(pathOf(cart, 'insurance.decline'), undefined, req(opts)),
        cleanUp: () => ctx.http.delete(pathOf(cart, 'insurance.remove'), req(opts)),
        settle: (insurance) => ({
          ...insurance,
          decision: 'declined',
          quoteId: null,
          passengerIds: null,
        }),
      })).then(noop);
    }

    /**
     * The insurance decision of the cart. Effects: none.
     * @returns {InsuranceDecision}
     */
    function insuranceDecision() {
      return viewOf(boundBookingId).insurance.decision;
    }

    // ── protections ──

    /**
     * Protection products on offer (from the loaded catalogue). Effects: none.
     * @returns {Protection[]}
     */
    function protectionsList() {
      return list(viewOf(boundBookingId).catalog?.protections).slice();
    }

    /**
     * Protections selected. Effects: none.
     * @returns {Protection[]}
     */
    function protectionsSelected() {
      return viewOf(boundBookingId).protections.slice();
    }

    /**
     * @param {'add'|'remove'} action
     * @param {unknown} id
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     */
    function protectionChange(action, id, opts) {
      return enqueue(async () => {
        assertAlive();
        const cart = requireCart(boundBookingId, true);
        const state = adopt(cart);
        const protectionId = str(id);
        if (!protectionId) {
          throw invalid('A protection id is required', [issue('id', 'required', 'id is required')]);
        }
        if (
          action === 'add' &&
          state.catalog &&
          !list(state.catalog.protections).some((p) => p.id === protectionId)
        ) {
          throw invalid(`Protection ${protectionId} is not on offer`, [
            issue('id', 'unknown_protection', `Protection ${protectionId} is not on offer`),
          ]);
        }
        const res =
          action === 'add'
            ? await answered(
                ctx.http.post(pathOf(cart, 'protections.add'), { id: protectionId }, req(opts))
              )
            : await answered(
                ctx.http.delete(pathOf(cart, 'protections.remove'), req(opts, { id: protectionId }))
              );
        const result = applyCart(cart, res, `protections/${action}`);
        ctx.events.emit('protections:changed', {
          action,
          ...cartFacts(cart, result.after),
          id: protectionId,
          protections: owns(slice(), cart)
            ? slice().protections
            : derive({ ...INITIAL, selected: result.after }).protections,
        });
        return result.itinerary;
      });
    }

    /**
     * Add a protection product (price‑drop protection, cancel for any reason, flexible ticket, …).
     * Effects: net `POST /itineraries/{id}/protections` · state `ancillaries.protections`,
     * `ancillaries.selected`, `itinerary.price` · emit `protections:changed`.
     * @param {string} id
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function protectionsAdd(id, opts) {
      return protectionChange('add', id, opts);
    }

    /**
     * Remove a protection product. Effects: net `DELETE /itineraries/{id}/protections?id=` · state
     * `ancillaries.protections`, `ancillaries.selected`, `itinerary.price` · emit
     * `protections:changed`.
     * @param {string} id
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function protectionsRemove(id, opts) {
      return protectionChange('remove', id, opts);
    }

    // ── extras / bundles ──

    /**
     * Extras of the catalogue — every service that is not a seat, a checked bag, a meal, an
     * insurance, a protection or a bundle (priority boarding, lounge, fast track, wifi, carbon
     * offset, airport transfer, extra cabin baggage, …) — optionally of one kind. Effects: none.
     * @param {AncillaryType} [type]
     * @returns {Service[]}
     */
    function extrasList(type) {
      const kind = str(type);
      return list(viewOf(boundBookingId).catalog?.services).filter(
        (service) => !NON_EXTRA_TYPES.has(service.type) && (!kind || service.type === kind)
      );
    }

    /**
     * Add an extra (`scope`: `{ passengerId?, segmentId?, sliceId?, quantity? }` as the service's
     * scope asks). Effects: as `add`.
     * @param {string} serviceId
     * @param {AncillaryScope|null} [scope]
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError} · {ApiError} `SERVICE_UNAVAILABLE`
     */
    function extrasAdd(serviceId, scope, opts) {
      return change('add', opts, (cart, state, info) => {
        const { body } = checkSelection({ ...bag(scope, 'scope'), serviceId }, state, info, {
          kind: (service) => !NON_EXTRA_TYPES.has(service.type),
          kindName: 'an extra',
        });
        return { send: () => ctx.http.post(pathOf(cart, 'add'), body, req(opts)) };
      });
    }

    /**
     * Remove an extra by its selection id. Effects: as `remove`.
     * @param {string} selectionId
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError}
     */
    function extrasRemove(selectionId, opts) {
      return remove(selectionId, opts);
    }

    /**
     * Bundles of the catalogue (seat + bag + meal priced as one). Effects: none.
     * @returns {Service[]}
     */
    function bundlesList() {
      return list(viewOf(boundBookingId).catalog?.bundles).slice();
    }

    /**
     * Apply a bundle to the cart; it replaces a bundle applied before.
     * Effects: net `POST /itineraries/{id}/ancillaries` (`replace: true`) · state
     * `ancillaries.selected`, `itinerary.price` · emit `ancillaries:changed`.
     * @param {string} bundleId
     * @param {RequestOpts} [opts]
     * @returns {Promise<Itinerary>}
     * @throws {ValidationError} · {ApiError} `SERVICE_UNAVAILABLE`
     */
    function bundlesApply(bundleId, opts) {
      return change('bundle', opts, (cart, state) => {
        const id = str(bundleId);
        /** @type {ValidationIssue[]} */
        const issues = [];
        if (!id) issues.push(issue('bundleId', 'required', 'bundleId is required'));
        else if (state.catalog && !list(state.catalog.bundles).some((b) => b.id === id)) {
          issues.push(issue('bundleId', 'unknown_bundle', `Bundle ${id} is not on offer`));
        }
        if (issues.length > 0) throw invalid('Invalid bundle', issues);
        const body = { serviceId: id, quantity: 1, replace: true };
        return {
          send: () => ctx.http.post(pathOf(cart, 'add'), body, req(opts)),
          extra: { bundleId: id },
        };
      });
    }

    // ── validate ──

    /**
     * Check the selection before booking. Seats are optional; it flags a seat for a lap infant, two
     * seats for one traveler on a segment, one seat for two travelers, a seat its traveler may not
     * take (loaded seat maps), a selection for a traveler / segment / slice that is not on the cart,
     * a quantity above `maxQuantity`, a traveler a service is not sold to, more than one checked‑bag
     * / meal choice per traveler and slice / segment, and a pending insurance decision where one is
     * mandatory (the backend's `meta.insurance.required`, or the feature flag
     * `insuranceDecisionRequired`). Effects: none.
     * @returns {ValidationResult}
     */
    function validate() {
      const view = viewOf(boundBookingId);
      const info = infoOf(boundBookingId);
      /** @type {ValidationIssue[]} */
      const issues = [];
      /** @type {Map<string, number>} */
      const seen = new Map();
      const once = (/** @type {string} */ key) => {
        const n = (seen.get(key) || 0) + 1;
        seen.set(key, n);
        return n === 1;
      };
      view.selected.forEach((selection, i) => {
        const path = `selected[${i}]`;
        const pax = selection.passengerId ? info.passengers.get(selection.passengerId) : undefined;
        const who = pax ? pax.id : selection.passengerId || '';
        if (selection.passengerId && info.passengers.size > 0 && !pax) {
          issues.push(
            issue(
              `${path}.passengerId`,
              'unknown_passenger',
              `Passenger ${selection.passengerId} is not on the cart`
            )
          );
        }
        const at = selection.segmentId ? info.segments.get(selection.segmentId) : undefined;
        if (selection.segmentId && info.segments.size > 0 && !at) {
          issues.push(
            issue(
              `${path}.segmentId`,
              'segment_not_in_itinerary',
              `Segment ${selection.segmentId} is not on the cart`
            )
          );
        }
        if (selection.sliceId && info.slices.size > 0 && !info.slices.has(selection.sliceId)) {
          issues.push(
            issue(
              `${path}.sliceId`,
              'slice_not_in_itinerary',
              `Slice ${selection.sliceId} is not on the cart`
            )
          );
        }
        const service = serviceOf(view.catalog, selection.serviceId);
        if (service && typeof service.maxQuantity === 'number') {
          if (selection.quantity > service.maxQuantity) {
            issues.push(
              issue(
                `${path}.quantity`,
                'max_quantity',
                `At most ${service.maxQuantity} of service ${service.id} can be selected`,
                { max: service.maxQuantity }
              )
            );
          }
        }
        const eligible = service ? list(service.eligiblePassengerTypes) : [];
        if (pax && pax.type && eligible.length > 0 && !eligible.includes(pax.type)) {
          issues.push(
            issue(
              `${path}.passengerId`,
              'passenger_not_eligible',
              `Service ${selection.serviceId} is not sold to ${pax.type} travelers`,
              { type: pax.type, eligible }
            )
          );
        }
        if (selection.type === 'seat') {
          const number = seatOfSelection(selection);
          if (!once(`seat|${who}|${selection.segmentId}`)) {
            issues.push(
              issue(path, 'duplicate_seat', 'A traveler can hold one seat per segment only')
            );
          }
          if (number && !once(`seatNumber|${selection.segmentId}|${number}`)) {
            issues.push(
              issue(path, 'seat_conflict', `Seat ${number} is selected for more than one traveler`)
            );
          }
          const facts = passengerFacts(selection.passengerId, info);
          const found =
            number && selection.segmentId
              ? findSeat(own(view.seatMapsBySegment, selection.segmentId), number)
              : undefined;
          const verdict = found
            ? seatVerdict(found.seat, facts, {
                row: found.row,
                date: segmentFacts(selection.segmentId, info).date,
                childMax: info.childMax,
                ignoreAvailability: true,
              })
            : { ok: facts.type !== 'INF', reason: 'infant_on_lap' };
          if (!verdict.ok) {
            const reason = verdict.reason || 'unavailable';
            issues.push(
              issue(
                path,
                reason === 'infant_on_lap' ? 'seat_for_lap_infant' : reason,
                SEAT_MESSAGES[reason] || reason
              )
            );
          }
        } else if (selection.type === 'baggage') {
          const sliceId = selection.sliceId || (at ? at.sliceId : selection.segmentId);
          if (!once(`baggage|${who}|${sliceId}`)) {
            issues.push(
              issue(path, 'duplicate_baggage', 'One checked-bag choice per traveler per slice')
            );
          }
        } else if (selection.type === 'meal') {
          if (!once(`meal|${who}|${selection.segmentId}`)) {
            issues.push(issue(path, 'duplicate_meal', 'One meal choice per traveler per segment'));
          }
        }
      });
      const mandatory =
        view.insurance.required === true ||
        (ctx.features &&
          typeof ctx.features.isEnabled === 'function' &&
          ctx.features.isEnabled(INSURANCE_REQUIRED_FLAG, false) === true);
      if (mandatory && view.insurance.decision === 'pending') {
        issues.push(
          issue(
            'insurance',
            'insurance_decision_required',
            'Insurance must be either added or explicitly declined'
          )
        );
      }
      return { valid: issues.length === 0, issues };
    }

    return {
      catalog,
      selected,
      total,
      summary,
      add,
      remove,
      clear,
      seats: {
        map: seatMap,
        select,
        unselect,
        canSelect,
        selection: seatSelection,
        autoAssign,
      },
      baggage: {
        options: baggageOptions,
        set: baggageSet,
        selection: () => selected('baggage'),
      },
      meals: { options: mealOptions, set: mealsSet, selection: () => selected('meal') },
      insurance: {
        quotes,
        add: insuranceAdd,
        remove: insuranceRemove,
        decline: insuranceDecline,
        decision: insuranceDecision,
      },
      protections: {
        list: protectionsList,
        add: protectionsAdd,
        remove: protectionsRemove,
        selected: protectionsSelected,
      },
      extras: { list: extrasList, add: extrasAdd, remove: extrasRemove },
      bundles: { list: bundlesList, apply: bundlesApply },
      validate,
      withContext,
    };
  }

  // ── argument checks shared by the groups ──

  /**
   * @param {unknown} a @param {unknown} b @param {CartInfo} info
   * @returns {boolean} whether two passenger ids name the same traveler
   */
  function samePassenger(a, b, info) {
    const x = str(a);
    const y = str(b);
    if (x === y) return true;
    if (!x || !y) return false;
    const known = info.passengers.get(x);
    return known !== undefined && known === info.passengers.get(y);
  }

  /**
   * @param {unknown} value @param {CartInfo} info @param {ValidationIssue[]} issues
   * @param {string} [path]
   * @returns {{ id: string }|undefined} the passenger under its canonical id
   */
  function requirePassenger(value, info, issues, path = 'passengerId') {
    const id = str(value);
    if (!id) {
      issues.push(issue(path, 'required', `${path} is required`));
      return undefined;
    }
    const known = info.passengers.get(id);
    if (!known && info.passengers.size > 0) {
      issues.push(issue(path, 'unknown_passenger', `Passenger ${id} is not on the cart`));
      return undefined;
    }
    return { id: known ? known.id : id };
  }

  /**
   * @param {unknown} value @param {CartInfo} info @param {ValidationIssue[]} issues
   * @returns {string|undefined}
   */
  function requireSegment(value, info, issues) {
    const id = str(value);
    if (!id) {
      issues.push(issue('segmentId', 'required', 'segmentId is required'));
      return undefined;
    }
    if (info.segments.size > 0 && !info.segments.has(id)) {
      issues.push(issue('segmentId', 'unknown_segment', `Segment ${id} is not on the cart`));
      return undefined;
    }
    return id;
  }

  /**
   * @param {unknown} value @param {CartInfo} info @param {ValidationIssue[]} issues
   * @returns {string|undefined}
   */
  function requireSlice(value, info, issues) {
    const id = str(value);
    if (!id) {
      issues.push(issue('sliceId', 'required', 'sliceId is required'));
      return undefined;
    }
    if (info.slices.size > 0 && !info.slices.has(id)) {
      issues.push(issue('sliceId', 'unknown_slice', `Slice ${id} is not on the cart`));
      return undefined;
    }
    return id;
  }

  /**
   * @param {unknown} context
   * @returns {string|undefined} the booking id of a context (`undefined`: the current itinerary)
   * @throws {ValidationError} for a context that is not `{ bookingId?: string }`
   */
  function bookingOf(context) {
    if (context === undefined || context === null) return undefined;
    if (!isPlainObject(context)) {
      throw invalid('context must be an object such as { bookingId }', [
        issue('context', 'type', 'context must be an object such as { bookingId }'),
      ]);
    }
    if (context.bookingId === undefined || context.bookingId === null) return undefined;
    const id = str(context.bookingId);
    if (!id) {
      throw invalid('context.bookingId must be a booking id', [
        issue('context.bookingId', 'type', 'context.bookingId must be a non-empty string'),
      ]);
    }
    return id;
  }

  // ── composition ──

  /**
   * Guard the network functions of an API under `ancillaries.<fn>` and put the read‑only helpers
   * back unguarded (they must stay synchronous for an anonymous caller).
   * @param {Record<string, any>} api
   * @returns {Record<string, any>}
   */
  function guard(api) {
    const guarded = ctx.access.wrap(SLICE, api);
    for (const path of PURE) {
      const [group, name] = path.includes('.') ? path.split('.') : [undefined, path];
      if (group) guarded[group][name] = api[group][name];
      else guarded[name] = api[name];
    }
    return guarded;
  }

  /**
   * The same API bound to another cart: `{ bookingId }` works on that booking after purchase
   * (`/v1/bookings/{id}/…`; trips uses it), no booking id on the current itinerary. A bound view has
   * no `destroy()`: it lives and dies with the module. Effects: none.
   * @param {AncillariesContext|null} [context]
   * @returns {AncillariesApi}
   * @throws {ValidationError} for a malformed context
   */
  function withContext(context) {
    const bookingId = bookingOf(context);
    if (!bookingId) return itineraryApi;
    return /** @type {AncillariesApi} */ (guard(build(bookingId)));
  }

  /**
   * Follow the cart: a new or changed itinerary brings its own selections; seat maps of segments
   * that left the cart are dropped, and so are a catalogue and quotes that were loaded for other
   * flights or another passenger mix (the next `catalog()` loads them again, and a load still on
   * its way is not cached); a cleared one empties the slice. A slice that currently describes a
   * booking is left alone. Effects: state `ancillaries`.
   * @param {unknown} payload
   */
  function onItinerary(payload) {
    if (destroyed) return;
    const state = slice();
    const elsewhere = state.context !== null && state.context.type === 'booking';
    const type = isPlainObject(payload) ? payload.type : undefined;
    if (type === 'itinerary:cleared') {
      if (seen !== null) {
        seen = null;
        epoch += 1;
      }
      if (!elsewhere && state !== INITIAL && !deepEqual(state, INITIAL)) ctx.store.reset(SLICE);
      return;
    }
    if (elsewhere) return;
    const given =
      isPlainObject(payload) && isPlainObject(payload.itinerary) ? payload.itinerary : null;
    // an event about a cart that is not the current one any more says nothing about this slice
    const now = itineraryNow();
    const current = given && (!now || now.id === given.id) ? given : now;
    const id = current ? str(current.id) : undefined;
    if (!current || !id) return;
    const base = state.context && state.context.id !== id ? INITIAL : state;
    const info = describeCart(current);
    // other flights or another passenger mix: what was loaded for the cart as it was is stale,
    // and so is a catalogue that sells for segments / slices the cart no longer has
    let stale = shapeMoved(id, info);
    if (!stale && base.catalog && info.segments.size > 0) {
      const sold = [...list(base.catalog.services), ...list(base.catalog.bundles)];
      stale =
        base.catalog.seatMapsAvailable.some((key) => !info.segments.has(key)) ||
        sold.some((s) => str(s.segmentId) && !info.segments.has(s.segmentId)) ||
        sold.some((s) => str(s.sliceId) && !info.slices.has(s.sliceId));
    }
    const { catalog, insurance } = stale ? withoutStale(base, info) : base;
    // seat maps of segments that left the cart go in any case
    const maps = mapsOnCart(base.seatMapsBySegment, info);
    let selected = base.selected;
    if (Array.isArray(current.ancillaries)) {
      const theirs = current.ancillaries.filter(isSelection);
      if (!deepEqual(theirs, selected)) selected = theirs;
    }
    const context =
      base.context && base.context.id === id ? base.context : { type: 'itinerary', id };
    const next = derive(
      {
        ...base,
        context: /** @type {CartRef} */ (context),
        catalog,
        insurance,
        selected,
        seatMapsBySegment: reconcileSeatMaps(maps, selected, base.selected),
      },
      base
    );
    if (!deepEqual(next, state)) {
      ctx.store.set(SLICE, () => next, { action: 'ancillaries/sync' });
    }
  }

  /**
   * Stop the module: abort its in‑flight requests, drop its listeners and refuse further changes
   * (network functions then reject with `AbortError{reason:'destroyed'}`). The slice is left to the
   * store. Effects: net abort · listeners removed.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const off of offs.splice(0)) {
      try {
        off();
      } catch {
        // a listener that is already gone is fine
      }
    }
    try {
      ctx.http.abort(TAG, 'destroyed');
    } catch {
      // the client may already be torn down
    }
  }

  for (const event of ITINERARY_EVENTS) offs.push(ctx.events.on(event, onItinerary));

  const itineraryApi = /** @type {AncillariesApi & { destroy: () => void }} */ (
    guard({ ...build(undefined), destroy })
  );
  return itineraryApi;
}
