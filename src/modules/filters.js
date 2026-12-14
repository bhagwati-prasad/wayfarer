/**
 * Pure filter / facet / sort / rank engine of the Wayfarer SDK (docs/api/05-search.md §2): decides
 * which offers match a `Filters` object, sorts and ranks them (`best` = weighted score of price,
 * duration, stops, self-transfer / airport-change penalty and departure sanity), awards the
 * `cheapest | fastest | best | earliest` tags, computes `Facets` (counts and min prices per bucket, a
 * 20-bin price histogram, per-slice departure / arrival buckets, feature counts), merges facets of
 * incremental batches, de-duplicates offers by segment signature and cabin and answers whether two
 * per-slice offers can be combined. It works alike on combined offers and on per-slice `SliceOffer`
 * lists (slice `j` of an offer is trip slice `sliceIndex + j`). Times are always read as the airport
 * wall clock of the first / last segment (never converted to the host zone); a flight is only ever
 * timed between two times that carry a UTC offset (the wall clocks of two airports do not measure
 * it), while a connection or a turnaround, read at one airport, may fall back on its wall clock.
 * Money is compared and binned in exact minor units through `utils/money.js`.
 * `createFiltersModule(ctx)` exposes the same functions as `client.filters`.
 * It must not perform I/O, read or write the store, emit events, start timers, log, keep
 * module-level mutable state or mutate its inputs; the only errors it throws are `ValidationError`
 * (a bad sort, weight, bin count or slice index) and `ConfigError` (a context without `access`).
 */

import { ConfigError, ValidationError } from '../errors/index.js';
import { durationBetween, formatDuration, parseLocal, timeBucket } from '../utils/datetime.js';
import { compare as compareMoney, formatMoney, money, toMinor } from '../utils/money.js';

/** @typedef {import('../types.js').Offer} Offer */
/** @typedef {import('../types.js').SliceOffer} SliceOffer */
/** @typedef {import('../types.js').Filters} Filters */
/** @typedef {import('../types.js').Facets} Facets */
/** @typedef {import('../types.js').FacetBucket} FacetBucket */
/** @typedef {import('../types.js').Sort} Sort */
/** @typedef {import('../types.js').ResultsSummary} ResultsSummary */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').TimeBucket} TimeBucket */

/**
 * Weights of the `best` score (lower score = better offer). Each component is normalised to 0..1
 * before it is weighted.
 * @typedef {Object} RankWeights
 * @property {number} price  price, min-max normalised over the set
 * @property {number} duration  total duration, min-max normalised over the set
 * @property {number} stops  total stops, min-max normalised over the set
 * @property {number} selfTransfer  1 when the offer has a self-transfer or an airport change
 * @property {number} departure  departure sanity: 0 between 06:00 and 22:00, rising to 1 at 02:00
 */

/**
 * An active-filter chip: `key` is the filter key, `label` a short description and `remove` the
 * partial `Filters` that switches the filter off again (`search.setFilters(chip.remove)`).
 * @typedef {Object} Chip
 * @property {keyof Filters} key
 * @property {string} label
 * @property {Partial<Filters>} remove
 */

/**
 * Translate function accepted by `activeChips` (`i18n.t` fits).
 * @typedef {(key: string, vars?: Record<string, unknown>, opts?: { default?: string }) => string} Translate
 */

/**
 * The API `createFiltersModule` returns (`client.filters`).
 * @typedef {Object} FiltersApi
 * @property {typeof applyFilters} applyFilters
 * @property {typeof matches} matches
 * @property {typeof sortOffers} sortOffers
 * @property {typeof rank} rank
 * @property {typeof tagOffers} tagOffers
 * @property {typeof computeFacets} computeFacets
 * @property {typeof defaultFilters} defaultFilters
 * @property {typeof isDefault} isDefault
 * @property {typeof activeChips} activeChips  `t` and `options.locale` default to the client's i18n
 * @property {typeof mergeFacets} mergeFacets
 * @property {typeof dedupeOffers} dedupeOffers
 * @property {typeof groupBySlice} groupBySlice
 * @property {typeof priceBounds} priceBounds
 * @property {typeof priceHistogram} priceHistogram
 * @property {typeof summarize} summarize
 * @property {typeof combinable} combinable
 * @property {typeof TIME_BUCKETS} TIME_BUCKETS
 * @property {typeof SORT_KEYS} SORT_KEYS
 * @property {typeof DEFAULT_WEIGHTS} DEFAULT_WEIGHTS
 * @property {() => void} destroy  nothing to release (the engine holds no state)
 */

// ── constants ───────────────────────────────────────────────────────────────────────────────────

/**
 * The four time-of-day buckets in chronological order (00-06, 06-12, 12-18, 18-24). Boundaries are
 * those of `utils/datetime.js#timeBucket`; `'night'` is accepted in filters as an alias of
 * `'early_morning'`.
 * @type {ReadonlyArray<TimeBucket>}
 */
export const TIME_BUCKETS = Object.freeze(['early_morning', 'morning', 'afternoon', 'evening']);

/**
 * Sort keys accepted by `sortOffers`.
 * @type {ReadonlyArray<Sort['key']>}
 */
export const SORT_KEYS = Object.freeze([
  'best',
  'price',
  'duration',
  'departure',
  'arrival',
  'emissions',
]);

/**
 * Default weights of the `best` score: price 0.45, duration 0.25, stops 0.15, self-transfer or
 * airport-change penalty 0.10, departure sanity 0.05.
 * @type {Readonly<RankWeights>}
 */
export const DEFAULT_WEIGHTS = Object.freeze({
  price: 0.45,
  duration: 0.25,
  stops: 0.15,
  selfTransfer: 0.1,
  departure: 0.05,
});

/** Bins of `Facets.price.histogram`. */
const HISTOGRAM_BINS = 20;

/** Most bins `priceHistogram` accepts (a histogram is drawn, not analysed). */
const MAX_BINS = 1000;

/**
 * Most trip slices the per-slice time facets cover. A search holds at most a handful of slices; the
 * bound keeps a junk `sliceIndex` / `sliceCount` from allocating buckets without end.
 */
const MAX_FACET_SLICES = 64;

/** Tags `tagOffers` owns (in the order they are written). */
const COMPUTED_TAGS = Object.freeze(['cheapest', 'fastest', 'best', 'earliest']);

/** Departures between 06:00 and 22:00 (minutes of day) carry no sanity penalty. */
const SANE_FROM = 6 * 60;
const SANE_TO = 22 * 60;
/** Minutes outside those hours after which the penalty is 1 (02:00 is the worst departure). */
const SANE_SPAN = 4 * 60;
const DAY_MINUTES = 24 * 60;

/** `AI101`, `6E 201`, `EZY8001`, `101`: optional carrier, number without leading zeros, suffix. */
const FLIGHT_RE = /^([A-Z][A-Z0-9]|[A-Z0-9][A-Z]|[A-Z]{3})?0*(\d+)([A-Z]?)$/;

/** Filter keys in the order chips are listed (the order of the filters panel). */
const FILTER_KEYS = Object.freeze([
  'stops',
  'airlines',
  'alliances',
  'price',
  'departure',
  'arrival',
  'durationMax',
  'layoverMin',
  'layoverMax',
  'layoverAirports',
  'excludeAirports',
  'baggageIncluded',
  'refundable',
  'selfTransfer',
  'aircraft',
  'flightNumbers',
  'cabinOnly',
]);

// ── small helpers ───────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObj(v) {
  return typeof v === 'object' && v !== null;
}

/** @param {unknown} v @returns {any[]} */
function list(v) {
  return Array.isArray(v) ? v : [];
}

/** @param {unknown} v @returns {number|undefined} a finite number, else `undefined` */
function finite(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** @param {unknown} v @returns {number|undefined} a finite number above zero, else `undefined` */
function positive(v) {
  const n = finite(v);
  return n !== undefined && n > 0 ? n : undefined;
}

/**
 * A finite number, also when it arrives as a numeric string (a bound read from a URL or a form
 * field); `undefined` for anything else, the empty string included.
 * @param {unknown} v @returns {number|undefined}
 */
function numberOf(v) {
  if (typeof v === 'string') return v.trim() === '' ? undefined : finite(Number(v));
  return finite(v);
}

/** @param {unknown} v @returns {string|undefined} trimmed non-empty text */
function text(v) {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s === '' ? undefined : s;
}

/**
 * Upper-cased code of a string or of an object carrying `code` (a `Place`, `Airline`, `Aircraft`).
 * @param {unknown} v @returns {string|undefined}
 */
function codeOf(v) {
  const s = text(isObj(v) ? v.code : v);
  return s === undefined ? undefined : s.toUpperCase();
}

/** Display name of a `Place`. @param {unknown} v @returns {string|undefined} */
function placeName(v) {
  return isObj(v) ? (text(v.name) ?? text(v.city)) : undefined;
}

/** @param {string} path @param {string} code @param {string} message @param {unknown} [value] */
function invalid(path, code, message, value) {
  let shown;
  try {
    shown = String(value);
  } catch {
    // a value without a string form (a null-prototype object) must not turn into a TypeError
    shown = typeof value;
  }
  return new ValidationError(message, {
    issues: [{ path, code, message, params: { value: shown } }],
  });
}

/** Three-way comparison of numbers or strings (code units, locale independent). */
function compareValues(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Order of two offer ids, used to break ties: natural order first (a run of digits compares as a
 * number, so `'sess:2'` comes before `'sess:10'` — the order a provider numbered its offers in),
 * then code units, so two different ids never compare equal.
 * @param {string} a @param {string} b @returns {number}
 */
function compareIds(a, b) {
  if (a === b) return 0;
  // runs of digits and runs of other characters: 'sess:10' → 'sess:', '10'
  const x = a.match(/\d+|\D+/g) || [];
  const y = b.match(/\d+|\D+/g) || [];
  const isNumber = (chunk) => chunk.charCodeAt(0) >= 48 && chunk.charCodeAt(0) <= 57;
  const shared = Math.min(x.length, y.length);
  for (let i = 0; i < shared; i++) {
    if (x[i] === y[i]) continue;
    if (!isNumber(x[i]) || !isNumber(y[i])) return x[i] < y[i] ? -1 : 1;
    const p = x[i].replace(/^0+(?=\d)/, '');
    const q = y[i].replace(/^0+(?=\d)/, '');
    if (p.length !== q.length) return p.length < q.length ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return compareValues(x.length, y.length) || compareValues(a, b);
}

/** @param {unknown} value @returns {ReturnType<typeof parseLocal>|undefined} */
function parseTime(value) {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    return parseLocal(value);
  } catch {
    return undefined;
  }
}

/**
 * Minutes from `a` to `b`, offset corrected when both carry an offset, else the difference of the
 * two wall clocks — exact only when both are read at the same place (a connection, the turnaround
 * between two slices); `undefined` when unknown.
 * @param {ReturnType<typeof parseLocal>|undefined} a @param {ReturnType<typeof parseLocal>|undefined} b
 * @returns {number|undefined}
 */
function minutesBetween(a, b) {
  return a && b ? durationBetween(a, b) : undefined;
}

/**
 * Minutes flown from `a` to `b`: only when both carry a UTC offset. Offset-less local times of two
 * airports are never subtracted (the result would be off by the difference of their time zones);
 * `undefined` then, and when the result is not positive.
 * @param {ReturnType<typeof parseLocal>|undefined} a @param {ReturnType<typeof parseLocal>|undefined} b
 * @returns {number|undefined}
 */
function elapsed(a, b) {
  if (!a || !b || a.offsetMinutes === null || b.offsetMinutes === null) return undefined;
  return positive(durationBetween(a, b));
}

/** @param {ReturnType<typeof parseLocal>|undefined} parsed @returns {TimeBucket|undefined} */
function bucketOf(parsed) {
  return parsed ? timeBucket(parsed) : undefined;
}

/**
 * Canonical total of an offer (`price.total` normalised by `money()`), `undefined` for an unpriced
 * offer (availability results) or a malformed amount.
 * @param {unknown} offer @returns {Money|undefined}
 */
function totalOf(offer) {
  const price = isObj(offer) && isObj(offer.price) ? offer.price : undefined;
  const total = price && isObj(price.total) ? price.total : undefined;
  if (!total) return undefined;
  try {
    return money(total.amount, total.currency);
  } catch {
    return undefined;
  }
}

/**
 * Parse a flight designator into carrier and number (`'AI 0101'` → `{ carrier: 'AI', number: '101' }`).
 * @param {unknown} value @returns {{ carrier: string, number: string }|undefined}
 */
function parseFlight(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const compact = String(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (compact === '') return undefined;
  const m = FLIGHT_RE.exec(compact);
  if (!m) return { carrier: '', number: compact };
  return { carrier: m[1] || '', number: `${m[2]}${m[3]}` };
}

/** Lookup key of a flight: `AI101` with a carrier, `#101` for a bare number. */
function flightKey(carrier, number) {
  return carrier ? `${carrier}${number}` : `#${number}`;
}

/** @param {unknown} rule @returns {boolean} whether a `BagRule` grants an included allowance */
function isIncludedBag(rule) {
  if (!isObj(rule) || rule.included !== true) return false;
  const quantity = finite(rule.quantity);
  const weight = finite(rule.weightKg);
  if (quantity === undefined && weight === undefined) return true;
  return (quantity !== undefined && quantity > 0) || (weight !== undefined && weight > 0);
}

/**
 * Whether checked baggage is included for the adult (else the first listed) passenger type on every
 * item of the allowance (every segment when it is listed per segment).
 * @param {Record<string, any>} offer @returns {boolean}
 */
function hasIncludedBaggage(offer) {
  const items = list(isObj(offer.baggage) ? offer.baggage.items : undefined).filter(isObj);
  if (items.length === 0) {
    return isObj(offer.pricingOptions) && offer.pricingOptions.includedCheckedBagsOnly === true;
  }
  const paxType = items.some((item) => item.paxType === 'ADT') ? 'ADT' : items[0].paxType;
  return items
    .filter((item) => item.paxType === paxType)
    .every((item) => list(item.checked).some(isIncludedBag));
}

// ── offer profile (everything the engine reads from one offer, computed once) ───────────────────

/**
 * @typedef {Object} LayoverProfile
 * @property {string|undefined} code  connection airport
 * @property {string|undefined} name
 * @property {number|undefined} minutes  connection time, `undefined` when unknown
 * @property {boolean} selfTransfer
 * @property {boolean} airportChange
 */

/**
 * @typedef {Object} SliceProfile
 * @property {number} index  trip slice index (`sliceIndex + j` for a `SliceOffer`)
 * @property {string|undefined} id  slice id
 * @property {number|undefined} stops
 * @property {number|undefined} duration  minutes
 * @property {TimeBucket|undefined} departureBucket  bucket of the first segment's local departure
 * @property {TimeBucket|undefined} arrivalBucket  bucket of the last segment's local arrival
 * @property {number|undefined} departureWall  local departure as wall-clock milliseconds
 * @property {number|undefined} arrivalWall  local arrival as wall-clock milliseconds
 * @property {number|undefined} departureMinutes  minutes of the local day of the departure
 * @property {ReturnType<typeof parseLocal>|undefined} departure
 * @property {ReturnType<typeof parseLocal>|undefined} arrival
 * @property {LayoverProfile[]} layovers
 * @property {string} signature  `carrier+number@YYYY-MM-DDTHH:mm` per segment, joined by `>`; `''`
 *   unless every segment names a flight number and a departure time (the flights are then unknown)
 * @property {string} cabins  cabin of every segment (`''` when unknown), joined by `,`
 */

/**
 * @typedef {Object} Profile
 * @property {boolean} isOffer  `false` for a list entry that is not an object
 * @property {string} id
 * @property {SliceProfile[]} slices
 * @property {Money|undefined} total  canonical total, `undefined` when unpriced
 * @property {bigint|undefined} minor  the total in exact minor units
 * @property {number|undefined} price  the total as a number
 * @property {number|undefined} stops  most stops of any slice
 * @property {number} totalStops  stops of all slices
 * @property {number|undefined} duration  total minutes of all slices
 * @property {number|undefined} longest  minutes of the longest slice
 * @property {Map<string, string|undefined>} airlines  marketing carrier code → name
 * @property {(string|undefined)[]} carrierAlliances  alliance key of every marketing carrier
 * @property {Map<string, string>} alliances  alliance key → display name
 * @property {Map<string, string|undefined>} aircraft  aircraft code → name
 * @property {Set<string>} flights  flight keys (`AI101` and `#101`)
 * @property {Set<string>} cabins  cabins flown (known ones)
 * @property {Set<string>} airports  every airport a segment touches
 * @property {LayoverProfile[]} layovers
 * @property {boolean} baggageIncluded
 * @property {boolean} refundable
 * @property {boolean} selfTransfer
 * @property {boolean} airportChange
 * @property {number|undefined} emissions
 * @property {string} identity  what makes two offers duplicates: the slice signatures joined by `|`
 *   plus the cabins flown; `''` as soon as the flights of one slice are unknown
 */

/** Case-insensitive lookup key of a free-text facet value (alliance names). */
function textKey(value) {
  return String(value).trim().toUpperCase();
}

/**
 * @param {Record<string, any>} slice @param {number} index
 * @param {Profile} profile  offer-level sets filled while the segments are read
 * @returns {SliceProfile}
 */
function sliceProfile(slice, index, profile) {
  const segments = list(slice.segments).filter(isObj);
  const first = segments[0];
  const last = segments[segments.length - 1];
  const departure =
    parseTime(first ? first.departureAt : undefined) ?? parseTime(slice.departureAt);
  const arrival = parseTime(last ? last.arrivalAt : undefined) ?? parseTime(slice.arrivalAt);

  /** @type {string[]} */
  const parts = [];
  /** @type {string[]} */
  const cabins = [];
  // a slice is only identified by its flights when every one names a number and a departure time
  let identified = segments.length > 0;
  for (const segment of segments) {
    const carrier = codeOf(segment.marketingCarrier);
    if (carrier !== undefined) {
      const airline = isObj(segment.marketingCarrier) ? segment.marketingCarrier : {};
      if (!profile.airlines.has(carrier) || profile.airlines.get(carrier) === undefined) {
        profile.airlines.set(carrier, text(airline.name));
      }
      const alliance = text(airline.alliance);
      profile.carrierAlliances.push(alliance === undefined ? undefined : textKey(alliance));
      if (alliance !== undefined && !profile.alliances.has(textKey(alliance))) {
        profile.alliances.set(textKey(alliance), alliance);
      }
    }
    const aircraft = codeOf(segment.aircraft);
    if (aircraft !== undefined && !profile.aircraft.has(aircraft)) {
      profile.aircraft.set(
        aircraft,
        isObj(segment.aircraft) ? text(segment.aircraft.name) : undefined
      );
    }
    const flight = parseFlight(segment.flightNumber);
    if (flight) {
      profile.flights.add(flightKey('', flight.number));
      const owner = flight.carrier || carrier;
      if (owner) profile.flights.add(flightKey(owner, flight.number));
    }
    const cabin = text(segment.cabin);
    if (cabin !== undefined) profile.cabins.add(cabin.toLowerCase());
    cabins.push(cabin === undefined ? '' : cabin.toLowerCase());
    // a technical stop touches its airport too, although nobody changes flights there
    const touched = [segment.origin, segment.destination];
    for (const stop of list(segment.technicalStops)) {
      touched.push(isObj(stop) ? (stop.airport ?? stop) : stop);
    }
    for (const place of touched) {
      const airport = codeOf(place);
      if (airport !== undefined) profile.airports.add(airport);
    }
    // the designator in its normal form (`AI 0915`, `915` and 915 on an AI segment are one flight)
    // and the departure as the airport wall clock to the minute, however the time is written
    const departs = parseTime(segment.departureAt);
    if (flight && departs) {
      const at = departs.wall.toISOString().slice(0, 16);
      parts.push(`${flight.carrier || carrier || ''}${flight.number}@${at}`);
    } else {
      identified = false;
    }
  }
  if (segments.length === 0) {
    for (const place of [slice.origin, slice.destination]) {
      const airport = codeOf(place);
      if (airport !== undefined) profile.airports.add(airport);
    }
  }

  const givenStops = finite(slice.stops);
  const stops =
    givenStops !== undefined && givenStops >= 0
      ? Math.trunc(givenStops)
      : segments.length > 0
        ? segments.length - 1
        : undefined;

  const layovers = layoversOf(slice, segments);
  // the stated duration, else the offset-corrected elapsed time, else the sum of the parts; never
  // the difference of two offset-less wall clocks (two airports, two time zones)
  const duration =
    positive(slice.durationMinutes) ??
    elapsed(departure, arrival) ??
    summedDuration(segments, layovers);

  const signature = identified ? parts.join('>') : '';
  return {
    index,
    id: text(slice.id),
    stops,
    duration,
    departure,
    arrival,
    departureBucket: bucketOf(departure),
    arrivalBucket: bucketOf(arrival),
    departureWall: departure ? departure.wall.getTime() : undefined,
    arrivalWall: arrival ? arrival.wall.getTime() : undefined,
    departureMinutes: departure
      ? departure.wall.getUTCHours() * 60 + departure.wall.getUTCMinutes()
      : undefined,
    layovers,
    signature,
    cabins: cabins.join(','),
  };
}

/**
 * Duration of a slice as the sum of its flights (stated minutes, else offset-corrected elapsed time)
 * and its connections; `undefined` as soon as one part is unknown.
 * @param {Record<string, any>[]} segments @param {LayoverProfile[]} layovers
 * @returns {number|undefined}
 */
function summedDuration(segments, layovers) {
  if (segments.length === 0 || layovers.length !== segments.length - 1) return undefined;
  let total = 0;
  for (const segment of segments) {
    const flown =
      positive(segment.durationMinutes) ??
      elapsed(parseTime(segment.departureAt), parseTime(segment.arrivalAt));
    if (flown === undefined) return undefined;
    total += flown;
  }
  for (const layover of layovers) {
    if (layover.minutes === undefined) return undefined;
    total += layover.minutes;
  }
  return total;
}

/**
 * Connections of a slice: the listed `layovers`, completed from the neighbouring segments (airport,
 * connection time — offset corrected when both times carry an offset, else the difference of the
 * two wall clocks, which are read at the same place —, airport change) where a field is missing;
 * derived from the segments alone for every connection the slice does not list.
 * @param {Record<string, any>} slice @param {Record<string, any>[]} segments
 * @returns {LayoverProfile[]}
 */
function layoversOf(slice, segments) {
  const given = list(slice.layovers).filter(isObj);
  const count = Math.max(given.length, segments.length - 1, 0);
  /** @type {LayoverProfile[]} */
  const out = [];
  for (let i = 0; i < count; i++) {
    const layover = given[i] || {};
    const previous = segments[i];
    const next = segments[i + 1];
    const airport = isObj(layover.airport) || text(layover.airport) ? layover.airport : undefined;
    const landed = previous ? previous.destination : undefined;
    let minutes = finite(layover.durationMinutes);
    if (minutes === undefined || minutes <= 0) {
      const derived =
        previous && next
          ? minutesBetween(parseTime(previous.arrivalAt), parseTime(next.departureAt))
          : undefined;
      minutes = derived !== undefined && derived > 0 ? derived : undefined;
    }
    const from = previous ? codeOf(previous.destination) : undefined;
    const to = next ? codeOf(next.origin) : undefined;
    out.push({
      code: codeOf(airport) ?? codeOf(landed),
      name: placeName(airport) ?? placeName(landed),
      minutes,
      selfTransfer: layover.selfTransfer === true,
      airportChange:
        typeof layover.airportChange === 'boolean'
          ? layover.airportChange
          : from !== undefined && to !== undefined && from !== to,
    });
  }
  return out;
}

/**
 * Read one offer (combined or per-slice) into the values the engine works on.
 * @param {unknown} offer @returns {Profile}
 */
function profileOf(offer) {
  const o = isObj(offer) ? offer : {};
  const base = Number.isInteger(o.sliceIndex) && o.sliceIndex >= 0 ? o.sliceIndex : 0;
  const total = totalOf(o);
  /** @type {Profile} */
  const profile = {
    isOffer: isObj(offer),
    id: o.id === undefined || o.id === null ? '' : String(o.id),
    slices: [],
    total,
    minor: total ? toMinor(total) : undefined,
    price: total ? Number(total.amount) : undefined,
    stops: undefined,
    totalStops: 0,
    duration: undefined,
    longest: undefined,
    airlines: new Map(),
    carrierAlliances: [],
    alliances: new Map(),
    aircraft: new Map(),
    flights: new Set(),
    cabins: new Set(),
    airports: new Set(),
    layovers: [],
    baggageIncluded: hasIncludedBaggage(o),
    refundable:
      isObj(o.conditions) &&
      (o.conditions.refundable === true || o.conditions.refundable === 'partial'),
    selfTransfer: o.selfTransfer === true,
    airportChange: false,
    emissions: finite(o.emissionsKg),
    identity: '',
  };
  profile.slices = list(o.slices)
    .filter(isObj)
    .map((slice, j) => sliceProfile(slice, base + j, profile));

  let duration = 0;
  let complete = profile.slices.length > 0;
  for (const slice of profile.slices) {
    if (slice.stops !== undefined) {
      profile.stops =
        profile.stops === undefined ? slice.stops : Math.max(profile.stops, slice.stops);
      profile.totalStops += slice.stops;
    }
    if (slice.duration === undefined) complete = false;
    else {
      duration += slice.duration;
      profile.longest =
        profile.longest === undefined ? slice.duration : Math.max(profile.longest, slice.duration);
    }
    for (const layover of slice.layovers) {
      profile.layovers.push(layover);
      if (layover.selfTransfer) profile.selfTransfer = true;
      if (layover.airportChange) profile.airportChange = true;
    }
  }
  if (complete) profile.duration = duration;
  if (profile.airlines.size === 0) {
    // no segment names a carrier: the selling airline stands in for it
    const owner = codeOf(o.owner);
    if (owner !== undefined) {
      const airline = isObj(o.owner) ? o.owner : {};
      const alliance = text(airline.alliance);
      profile.airlines.set(owner, text(airline.name));
      profile.carrierAlliances.push(alliance === undefined ? undefined : textKey(alliance));
      if (alliance !== undefined) profile.alliances.set(textKey(alliance), alliance);
    }
  }
  if (profile.slices.length > 0 && profile.slices.every((slice) => slice.signature !== '')) {
    const flights = profile.slices.map((slice) => slice.signature).join('|');
    profile.identity = `${flights}#${profile.slices.map((slice) => slice.cabins).join('|')}`;
  }
  return profile;
}

// ── filters ─────────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} values @param {(v: unknown) => string|number|undefined} normalize */
function setOf(values, normalize) {
  const out = new Set();
  for (const value of list(values)) {
    const key = normalize(value);
    if (key !== undefined) out.add(key);
  }
  return out;
}

/** @param {unknown} v @returns {number|undefined} a stop count */
function stopCount(v) {
  const n = numberOf(v);
  return n !== undefined && Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** @param {unknown} v @returns {TimeBucket|undefined} a canonical bucket (`night` → `early_morning`) */
function bucketName(v) {
  const name = text(v);
  if (name === undefined) return undefined;
  const key = name.toLowerCase();
  if (key === 'night') return 'early_morning';
  return TIME_BUCKETS.includes(/** @type {TimeBucket} */ (key))
    ? /** @type {TimeBucket} */ (key)
    : undefined;
}

/**
 * Time filter (`departure` / `arrival`) as `slice index → allowed buckets`; slices with no valid
 * bucket are left out.
 * @param {unknown} record @returns {Map<number, Set<TimeBucket>>}
 */
function bucketFilter(record) {
  /** @type {Map<number, Set<TimeBucket>>} */
  const out = new Map();
  if (!isObj(record)) return out;
  for (const key of Object.keys(record)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0) continue;
    const buckets = /** @type {Set<TimeBucket>} */ (setOf(record[key], bucketName));
    if (buckets.size > 0) out.set(index, buckets);
  }
  return out;
}

/** @param {unknown} values @returns {Set<string>} flight keys of a `flightNumbers` filter */
function flightFilter(values) {
  return /** @type {Set<string>} */ (
    setOf(values, (value) => {
      const flight = parseFlight(value);
      return flight ? flightKey(flight.carrier, flight.number) : undefined;
    })
  );
}

/**
 * The normalised form of a `Filters` object: sets and numbers ready to test, `undefined` / empty
 * for a key that restricts nothing. Bounds are numbers; a numeric string (`'30000'`, as a URL or a
 * form field delivers it) is read as its number rather than silently dropped.
 * @param {unknown} filters
 */
function readFilters(filters) {
  const f = isObj(filters) ? filters : {};
  const price = isObj(f.price) ? f.price : {};
  return {
    stops: /** @type {Set<number>} */ (setOf(f.stops, stopCount)),
    airlines: /** @type {Set<string>} */ (setOf(f.airlines, codeOf)),
    alliances: /** @type {Set<string>} */ (
      setOf(f.alliances, (v) => (text(v) === undefined ? undefined : textKey(v)))
    ),
    priceMin: numberOf(price.min),
    priceMax: numberOf(price.max),
    departure: bucketFilter(f.departure),
    arrival: bucketFilter(f.arrival),
    durationMax: numberOf(f.durationMax),
    layoverMin: numberOf(f.layoverMin),
    layoverMax: numberOf(f.layoverMax),
    layoverAirports: /** @type {Set<string>} */ (setOf(f.layoverAirports, codeOf)),
    excludeAirports: /** @type {Set<string>} */ (setOf(f.excludeAirports, codeOf)),
    baggageIncluded: f.baggageIncluded === true,
    refundable: f.refundable === true,
    noSelfTransfer: f.selfTransfer === false,
    aircraft: /** @type {Set<string>} */ (setOf(f.aircraft, codeOf)),
    flightNumbers: flightFilter(f.flightNumbers),
    cabinOnly:
      text(f.cabinOnly) === undefined ? undefined : String(f.cabinOnly).trim().toLowerCase(),
  };
}

/**
 * Compile `filters` into a list of tests over an offer profile. Allow-lists and ranges only exclude
 * an offer on positive evidence (missing data never excludes); the feature toggles require the
 * feature.
 * @param {unknown} filters
 * @returns {Array<(p: Profile) => boolean>}
 */
function compileFilters(filters) {
  const f = readFilters(filters);
  /** @type {Array<(p: Profile) => boolean>} */
  const tests = [];
  const all = (iterable, test) => {
    for (const item of iterable) if (!test(item)) return false;
    return true;
  };

  if (f.stops.size > 0) tests.push((p) => p.stops === undefined || f.stops.has(p.stops));
  if (f.airlines.size > 0) tests.push((p) => all(p.airlines.keys(), (c) => f.airlines.has(c)));
  if (f.alliances.size > 0) {
    tests.push((p) => all(p.carrierAlliances, (a) => a !== undefined && f.alliances.has(a)));
  }
  if (f.priceMin !== undefined || f.priceMax !== undefined) {
    tests.push(
      (p) =>
        p.price === undefined ||
        ((f.priceMin === undefined || p.price >= f.priceMin) &&
          (f.priceMax === undefined || p.price <= f.priceMax))
    );
  }
  if (f.departure.size > 0) {
    tests.push((p) =>
      all(p.slices, (s) => {
        const allowed = f.departure.get(s.index);
        return !allowed || s.departureBucket === undefined || allowed.has(s.departureBucket);
      })
    );
  }
  if (f.arrival.size > 0) {
    tests.push((p) =>
      all(p.slices, (s) => {
        const allowed = f.arrival.get(s.index);
        return !allowed || s.arrivalBucket === undefined || allowed.has(s.arrivalBucket);
      })
    );
  }
  if (f.durationMax !== undefined) {
    const max = f.durationMax;
    tests.push((p) => p.longest === undefined || p.longest <= max);
  }
  if (f.layoverMin !== undefined) {
    const min = f.layoverMin;
    tests.push((p) => all(p.layovers, (l) => l.minutes === undefined || l.minutes >= min));
  }
  if (f.layoverMax !== undefined) {
    const max = f.layoverMax;
    tests.push((p) => all(p.layovers, (l) => l.minutes === undefined || l.minutes <= max));
  }
  if (f.layoverAirports.size > 0) {
    tests.push((p) =>
      all(p.layovers, (l) => l.code === undefined || f.layoverAirports.has(l.code))
    );
  }
  if (f.excludeAirports.size > 0) {
    tests.push((p) => all(p.airports, (a) => !f.excludeAirports.has(a)));
  }
  if (f.baggageIncluded) tests.push((p) => p.baggageIncluded);
  if (f.refundable) tests.push((p) => p.refundable);
  if (f.noSelfTransfer) tests.push((p) => !p.selfTransfer);
  if (f.aircraft.size > 0) tests.push((p) => all(p.aircraft.keys(), (c) => f.aircraft.has(c)));
  if (f.flightNumbers.size > 0) {
    tests.push((p) => {
      for (const key of p.flights) if (f.flightNumbers.has(key)) return true;
      return false;
    });
  }
  if (f.cabinOnly !== undefined) {
    const cabin = f.cabinOnly;
    tests.push((p) => all(p.cabins, (c) => c === cabin));
  }
  return tests;
}

/**
 * Whether one offer passes `filters`. Semantics per key — `stops`: the most stops of any slice is
 * listed · `airlines` / `aircraft`: every marketing carrier / aircraft flown is listed · `alliances`:
 * every marketing carrier belongs to a listed alliance · `price`: the total lies within
 * `min..max` (numeric comparison) · `departure` / `arrival`: per trip slice index, the airport-local
 * time of the first departure / last arrival falls in a listed bucket (`night` = `early_morning`) ·
 * `durationMax`: no slice is longer · `layoverMin` / `layoverMax`: every connection lies within ·
 * `layoverAirports`: every connection airport is listed (non-stop offers pass) · `excludeAirports`:
 * no segment touches a listed airport (origin, destination or a technical stop) ·
 * `baggageIncluded` / `refundable`: `true` requires the feature (`'partial'` counts as refundable) ·
 * `selfTransfer: false` hides self-transfer offers · `flightNumbers`: the offer contains one of the
 * flights (`'AI101'`, `'AI 101'` or a bare `'101'`) · `cabinOnly`: no segment flies another cabin.
 * An empty list or a missing key restricts nothing, and data an offer does not carry (an unpriced
 * offer's price, an unknown aircraft, a duration that only two offset-less local times could give)
 * never excludes it. Numeric bounds may arrive as numeric strings (`price.max: '30000'`).
 * Effects: none.
 * @param {Offer|SliceOffer} offer
 * @param {Filters|null} [filters]
 * @returns {boolean}
 */
export function matches(offer, filters) {
  const tests = compileFilters(filters);
  if (tests.length === 0) return true;
  const profile = profileOf(offer);
  return tests.every((test) => test(profile));
}

/**
 * The offers that pass `filters` (see `matches`), in their original order; a new array of the same
 * offer objects. Effects: none.
 * @template {Offer|SliceOffer} T
 * @param {T[]} offers
 * @param {Filters|null} [filters]
 * @returns {T[]}
 */
export function applyFilters(offers, filters) {
  const input = list(offers);
  const tests = compileFilters(filters);
  if (tests.length === 0) return input.slice();
  return input.filter((offer) => {
    const profile = profileOf(offer);
    return tests.every((test) => test(profile));
  });
}

// ── ranking and sorting ─────────────────────────────────────────────────────────────────────────

/**
 * `DEFAULT_WEIGHTS` overridden by the given ones.
 * @param {unknown} weights @returns {RankWeights}
 * @throws {ValidationError} when a given weight is not a non-negative finite number
 */
function resolveWeights(weights) {
  /** @type {RankWeights} */
  const out = { ...DEFAULT_WEIGHTS };
  if (weights === undefined || weights === null) return out;
  if (!isObj(weights)) {
    throw invalid(
      'weights',
      'invalid_type',
      'weights must be an object of component → number',
      weights
    );
  }
  for (const key of Object.keys(DEFAULT_WEIGHTS)) {
    const value = weights[key];
    if (value === undefined) continue;
    if (finite(value) === undefined || value < 0) {
      throw invalid(
        `weights.${key}`,
        'invalid_weight',
        `weights.${key} must be a non-negative finite number`,
        value
      );
    }
    out[key] = value;
  }
  return out;
}

/** Departure sanity penalty (0..1) of a local time of day. @param {number} minutes */
function departurePenalty(minutes) {
  if (minutes >= SANE_FROM && minutes <= SANE_TO) return 0;
  const distance =
    minutes < SANE_FROM
      ? Math.min(SANE_FROM - minutes, minutes + DAY_MINUTES - SANE_TO)
      : Math.min(minutes - SANE_TO, SANE_FROM + DAY_MINUTES - minutes);
  return Math.min(1, distance / SANE_SPAN);
}

/**
 * `best` score of every profile (lower is better): each component normalised to 0..1 over the set,
 * then weighted. A value an offer lacks scores the worst (1) for that component.
 * @param {Profile[]} profiles @param {RankWeights} weights @returns {number[]}
 */
function bestScores(profiles, weights) {
  /** @param {(p: Profile) => number|undefined} read */
  const normalizer = (read) => {
    let min = Infinity;
    let max = -Infinity;
    for (const p of profiles) {
      const v = read(p);
      if (v === undefined) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return (p) => {
      if (min === Infinity) return 0;
      const v = read(p);
      if (v === undefined) return 1;
      return max > min ? (v - min) / (max - min) : 0;
    };
  };
  const price = normalizer((p) => p.price);
  const duration = normalizer((p) => p.duration);
  const stops = normalizer((p) => (p.slices.length > 0 ? p.totalStops : undefined));
  return profiles.map((p) => {
    const times = p.slices
      .map((s) => s.departureMinutes)
      .filter((m) => m !== undefined)
      .map((m) => departurePenalty(/** @type {number} */ (m)));
    const sanity = times.length > 0 ? times.reduce((a, b) => a + b, 0) / times.length : 0;
    return (
      weights.price * price(p) +
      weights.duration * duration(p) +
      weights.stops * stops(p) +
      weights.selfTransfer * (p.selfTransfer || p.airportChange ? 1 : 0) +
      weights.departure * sanity
    );
  });
}

/** Price order of two priced profiles (`money.compare` within a currency, numeric across). */
function comparePrice(a, b) {
  const x = /** @type {Money} */ (a.total);
  const y = /** @type {Money} */ (b.total);
  if (x.currency === y.currency) return compareMoney(x, y);
  return compareValues(/** @type {number} */ (a.price), /** @type {number} */ (b.price));
}

/**
 * Validate a `Sort` (a bare key string is accepted; `undefined` means best first).
 * @param {unknown} sort @returns {{ key: Sort['key'], sign: 1|-1 }}
 * @throws {ValidationError}
 */
function readSort(sort) {
  const s =
    typeof sort === 'string' ? { key: sort } : sort === undefined || sort === null ? {} : sort;
  if (!isObj(s)) throw invalid('sort', 'invalid_type', 'sort must be { key, dir? }', sort);
  const key = s.key === undefined ? 'best' : s.key;
  if (!SORT_KEYS.includes(key)) {
    throw invalid(
      'sort.key',
      'invalid_sort_key',
      `sort.key must be one of ${SORT_KEYS.join(', ')}`,
      key
    );
  }
  const dir = s.dir === undefined || s.dir === null ? 'asc' : s.dir;
  if (dir !== 'asc' && dir !== 'desc') {
    throw invalid('sort.dir', 'invalid_sort_dir', "sort.dir must be 'asc' or 'desc'", dir);
  }
  return { key, sign: dir === 'desc' ? -1 : 1 };
}

/**
 * Sort a list of offers. Keys — `best`: the weighted score (see `rank`) · `price`: total ·
 * `duration`: total minutes of all slices · `departure` / `arrival`: airport-local departure /
 * arrival of the first slice · `emissions`: `emissionsKg`. `dir` defaults to `'asc'` (best, cheapest,
 * shortest, earliest, cleanest first); `'desc'` reverses the order of the values. The sort is stable
 * in both directions (offers with equal values keep their input order) and offers that lack the value
 * (an unpriced offer, unknown emissions) always come last. Returns a new array of the same objects.
 * Effects: none.
 * @template {Offer|SliceOffer} T
 * @param {T[]} offers
 * @param {Sort} [sort]  default `{ key: 'best', dir: 'asc' }`
 * @param {{ weights?: Partial<RankWeights> }} [options]  weights of the `best` score
 * @returns {T[]}
 * @throws {ValidationError} for an unknown `sort.key` / `sort.dir` or an invalid weight
 */
export function sortOffers(offers, sort, options = {}) {
  const { key, sign } = readSort(sort);
  const input = list(offers);
  const profiles = input.map(profileOf);
  const order = input.map((_, i) => i);

  /** @type {(i: number) => unknown} */
  let read;
  /** @type {(a: number, b: number) => number} */
  let compare = (a, b) => compareValues(read(a), read(b));
  if (key === 'best') {
    const scores = bestScores(
      profiles,
      resolveWeights(isObj(options) ? options.weights : undefined)
    );
    read = (i) => scores[i];
  } else if (key === 'price') {
    read = (i) => profiles[i].price;
    compare = (a, b) => comparePrice(profiles[a], profiles[b]);
  } else if (key === 'duration') {
    read = (i) => profiles[i].duration;
  } else if (key === 'departure') {
    read = (i) => (profiles[i].slices[0] ? profiles[i].slices[0].departureWall : undefined);
  } else if (key === 'arrival') {
    read = (i) => (profiles[i].slices[0] ? profiles[i].slices[0].arrivalWall : undefined);
  } else {
    read = (i) => profiles[i].emissions;
  }

  order.sort((a, b) => {
    const missingA = read(a) === undefined;
    const missingB = read(b) === undefined;
    if (missingA || missingB) return missingA === missingB ? 0 : missingA ? 1 : -1;
    return sign * compare(a, b);
  });
  return order.map((i) => input[i]);
}

/**
 * Offers ordered by the `best` score, best first: price 0.45, duration 0.25, stops 0.15,
 * self-transfer / airport-change penalty 0.10 and departure sanity 0.05 by default
 * (`DEFAULT_WEIGHTS`); price, duration and stops are min-max normalised over the given set, so the
 * score is relative to it. Equal scores keep their input order. Returns a new array of the same
 * objects. Effects: none.
 * @template {Offer|SliceOffer} T
 * @param {T[]} offers
 * @param {Partial<RankWeights>} [weights]  overrides merged over `DEFAULT_WEIGHTS`
 * @returns {T[]}
 * @throws {ValidationError} when a weight is not a non-negative finite number
 */
export function rank(offers, weights) {
  return sortOffers(offers, { key: 'best', dir: 'asc' }, { weights });
}

/**
 * Index of the winner of each computed tag (`-1` when no offer qualifies). Ties are common — every
 * return option of the earliest outbound departs at the same time, the same flights are sold in two
 * cabins — and are broken first by the better `best` score (of the equally fast offers the tag goes
 * to the one a traveller would rather take, not to a business fare at four times the price), then
 * by the smaller id (`compareIds`: natural order, so `'s:2'` wins over `'s:10'`), and only between
 * two entries with the very same id by input order: the result does not depend on how the list is
 * ordered. Entries that are not offers never win.
 * @param {Profile[]} profiles @param {unknown} weights
 * @returns {Record<'cheapest'|'fastest'|'best'|'earliest', number>}
 */
function winners(profiles, weights) {
  const scores = bestScores(profiles, resolveWeights(weights));
  /**
   * @param {(i: number) => boolean} eligible
   * @param {(a: number, b: number) => number} compare
   */
  const pick = (eligible, compare) => {
    let best = -1;
    for (let i = 0; i < profiles.length; i++) {
      if (!eligible(i)) continue;
      if (best < 0) {
        best = i;
        continue;
      }
      const order =
        compare(i, best) ||
        compareValues(scores[i], scores[best]) ||
        compareIds(profiles[i].id, profiles[best].id);
      if (order < 0) best = i;
    }
    return best;
  };
  const departure = (i) =>
    profiles[i].slices[0] ? profiles[i].slices[0].departureWall : undefined;
  return {
    cheapest: pick(
      (i) => profiles[i].total !== undefined,
      (a, b) => comparePrice(profiles[a], profiles[b])
    ),
    fastest: pick(
      (i) => profiles[i].duration !== undefined,
      (a, b) => compareValues(profiles[a].duration, profiles[b].duration)
    ),
    best: pick(
      (i) => profiles[i].isOffer,
      (a, b) => compareValues(scores[a], scores[b])
    ),
    earliest: pick(
      (i) => departure(i) !== undefined,
      (a, b) => compareValues(departure(a), departure(b))
    ),
  };
}

/**
 * Award the `cheapest`, `fastest`, `best` and `earliest` tags: exactly one offer gets each (none when
 * no offer qualifies, e.g. `cheapest` among unpriced offers). Ties are broken deterministically,
 * whatever the order of the list: by the better `best` score (among equally fast offers the tag
 * goes to the cheaper, shorter-connection one), then by the smaller id in natural order (`'s:2'`
 * before `'s:10'`). Returns new offer objects (shallow copies with a new `tags` array: the computed
 * tags first, then the offer's other tags, so `raw` and every other field are carried over by
 * reference); previously computed tags are replaced, the input is not touched.
 * Effects: none.
 * @template {Offer|SliceOffer} T
 * @param {T[]} offers
 * @param {Partial<RankWeights>} [weights]  weights of the `best` score
 * @returns {T[]}
 * @throws {ValidationError} when a weight is invalid
 */
export function tagOffers(offers, weights) {
  const input = list(offers);
  const won = winners(input.map(profileOf), weights);
  return input.map((offer, i) => {
    if (!isObj(offer)) return offer;
    const computed = COMPUTED_TAGS.filter((tag) => won[tag] === i);
    const kept = list(offer.tags).filter(
      (tag, at, tags) => !COMPUTED_TAGS.includes(tag) && tags.indexOf(tag) === at
    );
    return { ...offer, tags: [...computed, ...kept] };
  });
}

/**
 * Highlights of a result set: the `cheapest`, `fastest`, `best` and `earliest` offers (the same
 * winners `tagOffers` tags, as the original objects) and the number of offers. Effects: none.
 * @param {(Offer|SliceOffer)[]} offers
 * @param {Partial<RankWeights>} [weights]  weights of the `best` score
 * @returns {ResultsSummary}
 * @throws {ValidationError} when a weight is invalid
 */
export function summarize(offers, weights) {
  const input = list(offers);
  const won = winners(input.map(profileOf), weights);
  /** @type {ResultsSummary} */
  const summary = { count: input.length };
  for (const tag of COMPUTED_TAGS) {
    if (won[tag] >= 0) summary[tag] = input[won[tag]];
  }
  return summary;
}

// ── price range and histogram ───────────────────────────────────────────────────────────────────

/**
 * Totals of the offers priced in `currency` — by default the currency of the first priced offer —
 * as numbers (`values`, for the range) and in exact minor units (`minors`, for the bins).
 * @param {Profile[]} profiles @param {string} [currency]
 * @returns {{ currency: string|undefined, values: number[], minors: bigint[] }}
 */
function pricesOf(profiles, currency) {
  let code = currency;
  /** @type {number[]} */
  const values = [];
  /** @type {bigint[]} */
  const minors = [];
  for (const p of profiles) {
    if (!p.total) continue;
    if (code === undefined) code = p.total.currency;
    if (p.total.currency !== code) continue;
    values.push(/** @type {number} */ (p.price));
    minors.push(/** @type {bigint} */ (p.minor));
  }
  return { currency: code, values, minors };
}

/** @param {number[]} values @returns {{ min: number, max: number }} */
function boundsOf(values) {
  if (values.length === 0) return { min: 0, max: 0 };
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

/** Bin of `value` among `bins` equal bins over `min..max` (the last bin includes `max`). */
function binOf(value, min, max, bins) {
  if (!(max > min)) return 0;
  const at = Math.floor(((value - min) / (max - min)) * bins);
  return Math.min(bins - 1, Math.max(0, at));
}

/**
 * Counts of `minors` (totals in minor units) over `bins` equal bins between their lowest and their
 * highest value. Integer arithmetic throughout: a total on a bin boundary always falls in the upper
 * bin, which floats cannot promise (`(0.3 − 0.1) / (0.5 − 0.1) · 2` is `0.999…`).
 * @param {bigint[]} minors @param {number} bins @returns {number[]}
 */
function histogramOf(minors, bins) {
  const out = new Array(bins).fill(0);
  if (minors.length === 0) return out;
  let min = minors[0];
  let max = minors[0];
  for (const v of minors) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  const count = BigInt(bins);
  for (const v of minors) {
    const at = span > 0n ? Number(((v - min) * count) / span) : 0;
    out[Math.min(bins - 1, at)] += 1;
  }
  return out;
}

/** @param {unknown} bins @returns {number} */
function readBins(bins) {
  if (bins === undefined || bins === null) return HISTOGRAM_BINS;
  if (!Number.isInteger(bins) || bins < 1 || bins > MAX_BINS) {
    throw invalid(
      'bins',
      'invalid_bins',
      `bins must be an integer between 1 and ${MAX_BINS}`,
      bins
    );
  }
  return /** @type {number} */ (bins);
}

/**
 * Lowest and highest total among the priced offers, as numbers (`{ min: 0, max: 0 }` when none is
 * priced). Offers priced in another currency than the first priced one are left out. Effects: none.
 * @param {(Offer|SliceOffer)[]} offers
 * @returns {{ min: number, max: number }}
 */
export function priceBounds(offers) {
  return boundsOf(pricesOf(list(offers).map(profileOf)).values);
}

/**
 * Distribution of the totals over `bins` equal bins between `priceBounds(offers)`: bin `i` counts
 * the offers in `[min + i·w, min + (i + 1)·w)`, the last bin includes `max`; when every price is the
 * same they all fall in bin 0. The bins sum to the number of priced offers (those `priceBounds`
 * reads) and are computed on exact minor units, never on floats. Effects: none.
 * @param {(Offer|SliceOffer)[]} offers
 * @param {number} [bins]  default 20, at most 1000
 * @returns {number[]}
 * @throws {ValidationError} when `bins` is not an integer between 1 and 1000
 */
export function priceHistogram(offers, bins) {
  return histogramOf(pricesOf(list(offers).map(profileOf)).minors, readBins(bins));
}

// ── facets ──────────────────────────────────────────────────────────────────────────────────────

/** @typedef {Map<string, { value: string|number, count: number, minPrice?: Money, label?: string }>} BucketMap */

/** Lookup key of a bucket value (numbers and case-insensitive text never collide). */
function bucketKey(value) {
  return typeof value === 'number' ? `n:${value}` : `s:${textKey(value)}`;
}

/**
 * Count one offer in the bucket of `value`.
 * @param {BucketMap} map @param {string|number} value @param {string|undefined} label
 * @param {Money|undefined} total  the offer's total in the facet currency
 */
function countIn(map, value, label, total) {
  const key = bucketKey(value);
  let bucket = map.get(key);
  if (!bucket) {
    bucket = { value, count: 0 };
    map.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.label === undefined && label !== undefined) bucket.label = label;
  if (total && (!bucket.minPrice || compareMoney(total, bucket.minPrice) < 0)) {
    bucket.minPrice = { amount: total.amount, currency: total.currency };
  }
}

/** Buckets ordered by display label, then value (case-insensitive code units). */
function byLabel(a, b) {
  return (
    compareValues(textKey(a.label ?? a.value), textKey(b.label ?? b.value)) ||
    compareValues(String(a.value), String(b.value))
  );
}

/** Buckets ordered by numeric value. */
function byNumber(a, b) {
  return compareValues(Number(a.value), Number(b.value));
}

/** Time buckets in chronological order (unknown values last). */
function byTimeBucket(a, b) {
  const at = (bucket) => {
    const i = TIME_BUCKETS.indexOf(bucket.value);
    return i < 0 ? TIME_BUCKETS.length : i;
  };
  return at(a) - at(b);
}

/**
 * @param {BucketMap} map @param {(a: FacetBucket, b: FacetBucket) => number} order
 * @returns {FacetBucket[]}
 */
function bucketList(map, order) {
  return Array.from(map.values(), (bucket) => {
    /** @type {FacetBucket} */
    const out = { value: bucket.value, count: bucket.count };
    if (bucket.minPrice) out.minPrice = bucket.minPrice;
    if (bucket.label !== undefined) out.label = bucket.label;
    return out;
  }).sort(order);
}

/** A bucket map holding the four time buckets with a zero count. @returns {BucketMap} */
function timeBuckets() {
  /** @type {BucketMap} */
  const map = new Map();
  for (const bucket of TIME_BUCKETS) map.set(bucketKey(bucket), { value: bucket, count: 0 });
  return map;
}

/**
 * Facets of a result set (combined offers or per-slice `SliceOffer`s). Every bucket carries the
 * number of offers in it and the cheapest total among them (`minPrice`, in the facet currency);
 * `airlines`, `layoverAirports` and `aircraft` buckets also carry a display `label`.
 * `stops`: most stops of any slice · `airlines` / `aircraft` / `layoverAirports`: one count per
 * offer that involves the value (the offers that disappear when the value is taken off an
 * all-inclusive allow-list), ordered by label · `alliances`: the offers flown entirely by members of
 * the alliance (what the single-alliance filter keeps) · `price`: range of the totals and a 20-bin
 * histogram (`priceHistogram`) · `duration`: range of the longest slice · `layover`: range of all
 * connection times · `departure` / `arrival`: for each trip slice index `0..sliceCount-1` the four
 * `TIME_BUCKETS` (zero counts included), by the airport-local time of the first departure / last
 * arrival; `sliceCount` is a minimum (a higher slice index among the offers extends it, up to 64
 * slices) · `features`: offers with included checked baggage, refundable offers, self-transfer
 * offers. Offers priced in another currency than `currency` (default: the first priced offer's)
 * are counted but do not contribute prices. Effects: none.
 * @param {(Offer|SliceOffer)[]} offers
 * @param {{ currency?: string, sliceCount?: number }} [options]
 * @returns {Facets}
 */
export function computeFacets(offers, options = {}) {
  const o = isObj(options) ? options : {};
  const profiles = list(offers).filter(isObj).map(profileOf);
  const wanted = text(o.currency);
  const { currency, values, minors } = pricesOf(
    profiles,
    wanted === undefined ? undefined : wanted.toUpperCase()
  );

  /** @type {BucketMap} */
  const stops = new Map();
  /** @type {BucketMap} */
  const airlines = new Map();
  /** @type {BucketMap} */
  const alliances = new Map();
  /** @type {BucketMap} */
  const layoverAirports = new Map();
  /** @type {BucketMap} */
  const aircraft = new Map();
  /** @type {Map<number, BucketMap>} */
  const departure = new Map();
  /** @type {Map<number, BucketMap>} */
  const arrival = new Map();
  const features = { baggageIncluded: 0, refundable: 0, selfTransfer: 0 };
  /** @type {number[]} */
  const durations = [];
  /** @type {number[]} */
  const connections = [];

  const requested = finite(o.sliceCount);
  let sliceCount = requested !== undefined && requested > 0 ? Math.trunc(requested) : 0;
  for (const p of profiles) {
    for (const slice of p.slices) sliceCount = Math.max(sliceCount, slice.index + 1);
  }
  sliceCount = Math.min(sliceCount, MAX_FACET_SLICES);
  for (let i = 0; i < sliceCount; i++) {
    departure.set(i, timeBuckets());
    arrival.set(i, timeBuckets());
  }

  for (const p of profiles) {
    const total = p.total && p.total.currency === currency ? p.total : undefined;
    if (p.stops !== undefined) countIn(stops, p.stops, undefined, total);
    for (const [code, name] of p.airlines) countIn(airlines, code, name ?? code, total);
    // an offer belongs to an alliance when every carrier is a member (what the filter keeps)
    const [alliance] = p.carrierAlliances;
    if (alliance !== undefined && p.carrierAlliances.every((key) => key === alliance)) {
      countIn(alliances, /** @type {string} */ (p.alliances.get(alliance)), undefined, total);
    }
    for (const [code, name] of p.aircraft) countIn(aircraft, code, name ?? code, total);
    /** @type {Set<string>} */
    const seen = new Set();
    for (const layover of p.layovers) {
      if (layover.minutes !== undefined) connections.push(layover.minutes);
      if (layover.code === undefined || seen.has(layover.code)) continue;
      seen.add(layover.code);
      countIn(layoverAirports, layover.code, layover.name ?? layover.code, total);
    }
    for (const slice of p.slices) {
      if (slice.index >= sliceCount) continue;
      if (slice.departureBucket !== undefined) {
        countIn(
          /** @type {BucketMap} */ (departure.get(slice.index)),
          slice.departureBucket,
          undefined,
          total
        );
      }
      if (slice.arrivalBucket !== undefined) {
        countIn(
          /** @type {BucketMap} */ (arrival.get(slice.index)),
          slice.arrivalBucket,
          undefined,
          total
        );
      }
    }
    if (p.longest !== undefined) durations.push(p.longest);
    if (p.baggageIncluded) features.baggageIncluded += 1;
    if (p.refundable) features.refundable += 1;
    if (p.selfTransfer) features.selfTransfer += 1;
  }

  /** @param {Map<number, BucketMap>} bySlice @returns {Record<number, FacetBucket[]>} */
  const perSlice = (bySlice) => {
    /** @type {Record<number, FacetBucket[]>} */
    const out = {};
    for (const [index, map] of bySlice) out[index] = bucketList(map, byTimeBucket);
    return out;
  };

  return {
    stops: bucketList(stops, byNumber),
    airlines: bucketList(airlines, byLabel),
    alliances: bucketList(alliances, byLabel),
    price: { ...boundsOf(values), histogram: histogramOf(minors, HISTOGRAM_BINS) },
    duration: boundsOf(durations),
    layover: boundsOf(connections),
    layoverAirports: bucketList(layoverAirports, byLabel),
    departure: perSlice(departure),
    arrival: perSlice(arrival),
    aircraft: bucketList(aircraft, byLabel),
    features,
  };
}

/** @param {unknown} range @returns {{ min: number, max: number }|undefined} a non-empty range */
function readRange(range) {
  if (!isObj(range)) return undefined;
  const min = finite(range.min);
  const max = finite(range.max);
  if (min === undefined || max === undefined) return undefined;
  return min === 0 && max === 0 ? undefined : { min, max };
}

/** Union of two ranges (`{ min: 0, max: 0 }` stands for "no data"). */
function mergeRange(a, b) {
  const x = readRange(a);
  const y = readRange(b);
  if (!x && !y) return { min: 0, max: 0 };
  if (!x || !y) return { .../** @type {{ min: number, max: number }} */ (x || y) };
  return { min: Math.min(x.min, y.min), max: Math.max(x.max, y.max) };
}

/** Cheaper of two bucket prices (the first on a tie or when they cannot be compared). */
function cheaperOf(a, b) {
  if (!isObj(a)) return isObj(b) ? b : undefined;
  if (!isObj(b)) return a;
  try {
    return compareMoney(b, a) < 0 ? b : a;
  } catch {
    return a;
  }
}

/**
 * @param {unknown} a @param {unknown} b @param {(a: FacetBucket, b: FacetBucket) => number} order
 * @param {BucketMap} [seed]  buckets that must exist in the result
 * @returns {FacetBucket[]}
 */
function mergeBuckets(a, b, order, seed) {
  /** @type {BucketMap} */
  const map = seed || new Map();
  for (const bucket of [...list(a), ...list(b)]) {
    if (!isObj(bucket) || bucket.value === undefined || bucket.value === null) continue;
    const key = bucketKey(bucket.value);
    let merged = map.get(key);
    if (!merged) {
      merged = { value: bucket.value, count: 0 };
      map.set(key, merged);
    }
    merged.count += finite(bucket.count) ?? 0;
    if (merged.label === undefined && text(bucket.label) !== undefined) merged.label = bucket.label;
    const price = cheaperOf(merged.minPrice, bucket.minPrice);
    if (price) merged.minPrice = { amount: price.amount, currency: price.currency };
  }
  return bucketList(map, order);
}

/** @param {unknown} a @param {unknown} b @returns {Record<number, FacetBucket[]>} */
function mergePerSlice(a, b) {
  const x = isObj(a) ? a : {};
  const y = isObj(b) ? b : {};
  const indexes = Array.from(new Set([...Object.keys(x), ...Object.keys(y)]), Number)
    .filter((i) => Number.isInteger(i) && i >= 0)
    .sort(compareValues);
  /** @type {Record<number, FacetBucket[]>} */
  const out = {};
  for (const index of indexes)
    out[index] = mergeBuckets(x[index], y[index], byTimeBucket, timeBuckets());
  return out;
}

/**
 * A price facet that describes at least one priced offer: one with counts in its histogram, or with
 * a range other than the `0..0` of "no data" (facets that carry a range but no distribution still
 * bound the prices). Counts that are not positive numbers read as 0.
 * @param {unknown} price @returns {{ min: number, max: number, histogram: number[] }|undefined}
 */
function readPrice(price) {
  if (!isObj(price)) return undefined;
  const min = finite(price.min);
  const max = finite(price.max);
  if (min === undefined || max === undefined) return undefined;
  const histogram = list(price.histogram).map((n) => positive(n) ?? 0);
  const counted = histogram.some((n) => n > 0);
  if (!counted && min === 0 && max === 0) return undefined;
  return { min, max, histogram: counted ? histogram : [] };
}

/** Union of two price facets; the histograms are re-binned over the merged range. */
function mergePrice(a, b) {
  const x = readPrice(a);
  const y = readPrice(b);
  const sides = [x, y].filter(Boolean);
  const longest = Math.max(
    list(isObj(a) ? a.histogram : undefined).length,
    list(isObj(b) ? b.histogram : undefined).length
  );
  const bins = longest > 0 ? longest : HISTOGRAM_BINS;
  const histogram = new Array(bins).fill(0);
  if (sides.length === 0) return { min: 0, max: 0, histogram };
  const min = Math.min(...sides.map((s) => s.min));
  const max = Math.max(...sides.map((s) => s.max));
  for (const side of sides) {
    // a side without a distribution widens the range and adds no counts
    if (side.histogram.length === 0) continue;
    const width = (side.max - side.min) / side.histogram.length;
    side.histogram.forEach((count, i) => {
      if (count > 0) histogram[binOf(side.min + (i + 0.5) * width, min, max, bins)] += count;
    });
  }
  return { min, max, histogram };
}

/**
 * Combine the facets of two disjoint batches of offers into the facets of their union, for
 * incremental results: bucket counts add up, `minPrice` is the cheaper one, ranges are united,
 * feature counts add up and the per-slice time buckets are merged per slice index. The result equals
 * `computeFacets` of the union, except that the price histogram is re-binned from the bin centres of
 * both inputs (exact totals, approximate distribution when the ranges differ). Either side may be
 * missing or empty (the placeholder facets of a session without results). Effects: none.
 * @param {Facets|null} [a]
 * @param {Facets|null} [b]
 * @returns {Facets}
 */
export function mergeFacets(a, b) {
  const x = isObj(a) ? a : {};
  const y = isObj(b) ? b : {};
  const fx = isObj(x.features) ? x.features : {};
  const fy = isObj(y.features) ? y.features : {};
  const sum = (key) => (finite(fx[key]) ?? 0) + (finite(fy[key]) ?? 0);
  return {
    stops: mergeBuckets(x.stops, y.stops, byNumber),
    airlines: mergeBuckets(x.airlines, y.airlines, byLabel),
    alliances: mergeBuckets(x.alliances, y.alliances, byLabel),
    price: mergePrice(x.price, y.price),
    duration: mergeRange(x.duration, y.duration),
    layover: mergeRange(x.layover, y.layover),
    layoverAirports: mergeBuckets(x.layoverAirports, y.layoverAirports, byLabel),
    departure: mergePerSlice(x.departure, y.departure),
    arrival: mergePerSlice(x.arrival, y.arrival),
    aircraft: mergeBuckets(x.aircraft, y.aircraft, byLabel),
    features: {
      baggageIncluded: sum('baggageIncluded'),
      refundable: sum('refundable'),
      selfTransfer: sum('selfTransfer'),
    },
  };
}

// ── default filters, active filters, chips ──────────────────────────────────────────────────────

/**
 * `slice index → []` for every trip slice of a per-slice facet record (plus `extra` indexes).
 * @param {unknown} record @param {Iterable<number>} [extra]
 * @returns {Record<number, TimeBucket[]>}
 */
function emptyTimes(record, extra = []) {
  const indexes = new Set(extra);
  for (const key of isObj(record) ? Object.keys(record) : []) {
    const index = Number(key);
    if (Number.isInteger(index) && index >= 0) indexes.add(index);
  }
  /** @type {Record<number, TimeBucket[]>} */
  const out = {};
  for (const index of Array.from(indexes).sort(compareValues)) out[index] = [];
  return out;
}

/**
 * The filters that hide nothing, neither of the set `facets` describes nor of offers that arrive
 * later: empty allow-lists, no price / duration / layover bound (`price: {}`; an absent bound
 * restricts nothing, so the defaults never go stale while results keep loading), an empty bucket
 * list for every trip slice of the facets, the feature toggles off and self-transfer offers
 * included. `applyFilters(offers, defaultFilters(facets))` returns every offer and
 * `isDefault(defaultFilters(facets), anyFacets)` is `true`. Range controls start from the facet
 * ranges (`facets.price.min/max`, `facets.duration.max`, `facets.layover`); a bound set to (or
 * beyond) them still counts as default for `isDefault` / `activeChips`. Effects: none.
 * @param {Facets|null} [facets]
 * @returns {Filters}
 */
export function defaultFilters(facets) {
  const f = isObj(facets) ? facets : {};
  return {
    stops: [],
    airlines: [],
    alliances: [],
    price: {},
    departure: emptyTimes(f.departure),
    arrival: emptyTimes(f.arrival),
    layoverAirports: [],
    excludeAirports: [],
    baggageIncluded: false,
    refundable: false,
    selfTransfer: true,
    aircraft: [],
    flightNumbers: [],
  };
}

/** Whether an allow-list names every value the facet knows (so it restricts nothing). */
function coversFacet(selected, buckets, normalize) {
  const values = list(buckets)
    .filter(isObj)
    .map((bucket) => normalize(bucket.value));
  return values.length > 0 && values.every((value) => value !== undefined && selected.has(value));
}

/**
 * The filter keys that restrict the set `facets` describes, in panel order.
 * @param {unknown} filters @param {unknown} facets
 * @returns {{ active: (keyof Filters)[], read: ReturnType<typeof readFilters> }}
 */
function activeKeys(filters, facets) {
  const f = readFilters(filters);
  const x = isObj(facets) ? facets : {};
  const price = readPrice(x.price);
  const duration = readRange(x.duration);
  const layover = readRange(x.layover);
  const timeActive = (byIndex) => {
    for (const buckets of byIndex.values()) if (buckets.size < TIME_BUCKETS.length) return true;
    return false;
  };
  /** @type {Record<string, boolean>} */
  const state = {
    stops: f.stops.size > 0 && !coversFacet(f.stops, x.stops, stopCount),
    airlines: f.airlines.size > 0 && !coversFacet(f.airlines, x.airlines, codeOf),
    alliances: f.alliances.size > 0,
    price:
      (f.priceMin !== undefined && (!price || f.priceMin > price.min)) ||
      (f.priceMax !== undefined && (!price || f.priceMax < price.max)),
    departure: timeActive(f.departure),
    arrival: timeActive(f.arrival),
    durationMax: f.durationMax !== undefined && (!duration || f.durationMax < duration.max),
    layoverMin:
      f.layoverMin !== undefined && f.layoverMin > 0 && (!layover || f.layoverMin > layover.min),
    layoverMax: f.layoverMax !== undefined && (!layover || f.layoverMax < layover.max),
    layoverAirports:
      f.layoverAirports.size > 0 && !coversFacet(f.layoverAirports, x.layoverAirports, codeOf),
    excludeAirports: f.excludeAirports.size > 0,
    baggageIncluded: f.baggageIncluded,
    refundable: f.refundable,
    selfTransfer: f.noSelfTransfer,
    aircraft: f.aircraft.size > 0 && !coversFacet(f.aircraft, x.aircraft, codeOf),
    flightNumbers: f.flightNumbers.size > 0,
    cabinOnly: f.cabinOnly !== undefined,
  };
  return {
    active: /** @type {(keyof Filters)[]} */ (FILTER_KEYS.filter((key) => state[key])),
    read: f,
  };
}

/**
 * Whether `filters` restrict nothing of the set `facets` describes: every key is missing, empty, at
 * (or beyond) the facet bounds, or an allow-list naming every facet value. `alliances`,
 * `excludeAirports`, `flightNumbers` and `cabinOnly` count as active as soon as they hold a value;
 * without facets every bound and every non-empty allow-list does. Effects: none.
 * @param {Filters|null} [filters]
 * @param {Facets|null} [facets]
 * @returns {boolean}
 */
export function isDefault(filters, facets) {
  return activeKeys(filters, facets).active.length === 0;
}

/** Replace `{name}` placeholders. @param {string} template @param {Record<string, unknown>} vars */
function interpolate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
  );
}

/** Up to three labels in full, else the first two and `+N`. @param {string[]} labels */
function joinLabels(labels) {
  if (labels.length <= 3) return labels.join(', ');
  return `${labels.slice(0, 2).join(', ')} +${labels.length - 2}`;
}

/** Currency of a facet set, read from the first bucket price. @param {Record<string, any>} facets */
function facetCurrency(facets) {
  const lists = [
    facets.stops,
    facets.airlines,
    facets.alliances,
    facets.layoverAirports,
    facets.aircraft,
  ];
  for (const key of ['departure', 'arrival']) {
    if (isObj(facets[key])) lists.push(...Object.values(facets[key]));
  }
  for (const buckets of lists) {
    for (const bucket of list(buckets)) {
      if (isObj(bucket) && isObj(bucket.minPrice) && text(bucket.minPrice.currency)) {
        return String(bucket.minPrice.currency).trim().toUpperCase();
      }
    }
  }
  return undefined;
}

/**
 * Chips of the active filters, one per filter key that restricts the result set (see `isDefault`),
 * in the order of the filters panel. `label` is a short description ("Non-stop, 1 stop",
 * "Air India, IndiGo +2", "Up to ₹8,000", "Departure: Outbound – Morning") built with `t`
 * (`common.*` keys of the bundled messages, `filters.chips.*` keys with an English default), or in
 * English without it; bucket labels come from the facets (airline, airport and aircraft names).
 * `remove` is the partial `Filters` that switches the filter off when it replaces that key
 * (`search.setFilters(chip.remove)`): `{ stops: [] }`, `{ price: {} }`, `{ departure: { 0: [], 1: [] } }`
 * (every trip slice), `{ refundable: false }`, `{ selfTransfer: true }`, and the key set to
 * `undefined` for `durationMax`, `layoverMin`, `layoverMax` and `cabinOnly`. Effects: none.
 * @param {Filters|null} [filters]
 * @param {Facets|null} [facets]
 * @param {Translate|null} [t]  translate function (`i18n.t`)
 * @param {{ locale?: string|string[], currency?: string }} [options]  locale of the formatted
 *   prices and durations (default: the runtime locale) and the currency of the price chip (default:
 *   the currency of the facet prices)
 * @returns {Chip[]}
 */
export function activeChips(filters, facets, t, options = {}) {
  const { active, read } = activeKeys(filters, facets);
  if (active.length === 0) return [];
  const x = isObj(facets) ? facets : {};
  const o = isObj(options) ? options : {};

  /** @param {string} key @param {Record<string, unknown>} vars @param {string} fallback */
  const tr = (key, vars, fallback) => {
    if (typeof t === 'function') {
      try {
        const out = t(key, vars, { default: fallback });
        if (typeof out === 'string' && out !== '' && out !== key) return out;
      } catch {
        // an unusable translator must not break the chips: use the English default below
      }
    }
    return interpolate(fallback, vars);
  };
  /**
   * Display text of a selected value: the facet label, else the facet value, else `fallback`.
   * @param {unknown} buckets @param {string} value @param {string} [fallback]
   */
  const facetLabel = (buckets, value, fallback = value) => {
    const hit = list(buckets).find((b) => isObj(b) && bucketKey(b.value) === bucketKey(value));
    if (!hit) return fallback;
    return text(hit.label) ?? String(hit.value);
  };
  /** @param {number} minutes */
  const duration = (minutes) => {
    try {
      return formatDuration(minutes, { locale: o.locale });
    } catch {
      return `${Math.floor(minutes / 60)}h ${Math.round(minutes % 60)}m`;
    }
  };
  const currency = (text(o.currency) ?? facetCurrency(x) ?? '').toUpperCase();
  /** @param {number} amount */
  const price = (amount) => {
    try {
      return formatMoney(money(amount, currency), {
        locale: o.locale,
        fraction: Number.isInteger(amount) ? 0 : 'auto',
      });
    } catch {
      return String(amount);
    }
  };
  const sliceCount = Math.max(
    isObj(x.departure) ? Object.keys(x.departure).length : 0,
    ...[...read.departure.keys(), ...read.arrival.keys()].map((i) => i + 1)
  );
  /** @param {number} index */
  const sliceLabel = (index) => {
    if (sliceCount === 2 && index === 0) return tr('common.outbound', {}, 'Outbound');
    if (sliceCount === 2 && index === 1) return tr('common.inbound', {}, 'Return');
    return tr('common.leg', { index: index + 1 }, 'Flight {index}');
  };
  /** @param {Map<number, Set<TimeBucket>>} byIndex */
  const timeDetail = (byIndex) =>
    Array.from(byIndex.keys())
      .sort(compareValues)
      .filter(
        (index) => /** @type {Set<TimeBucket>} */ (byIndex.get(index)).size < TIME_BUCKETS.length
      )
      .map((index) => {
        const chosen = /** @type {Set<TimeBucket>} */ (byIndex.get(index));
        const names = TIME_BUCKETS.filter((bucket) => chosen.has(bucket)).map((bucket) =>
          tr(`common.timeBuckets.${bucket}`, {}, bucket.replace('_', ' '))
        );
        return sliceCount > 1 ? `${sliceLabel(index)} – ${names.join(', ')}` : names.join(', ');
      })
      .join('; ');
  /** @param {Set<string>} selected @param {unknown} buckets */
  const names = (selected, buckets) =>
    joinLabels(Array.from(selected, (value) => facetLabel(buckets, value)).sort(compareValues));

  /** @type {Record<string, () => { label: string, remove: Partial<Filters> }>} */
  const build = {
    stops: () => ({
      label: joinLabels(
        Array.from(read.stops)
          .sort(compareValues)
          .map((count) =>
            tr(
              'common.stops.count',
              { count },
              count === 0 ? 'Non-stop' : count === 1 ? '1 stop' : `${count} stops`
            )
          )
      ),
      remove: { stops: [] },
    }),
    airlines: () => ({ label: names(read.airlines, x.airlines), remove: { airlines: [] } }),
    alliances: () => {
      // alliance names are free text: show the facet's spelling, else the one the filter carries
      const given = list(isObj(filters) ? filters.alliances : undefined).filter(
        (value) => text(value) !== undefined
      );
      const labels = Array.from(read.alliances, (key) =>
        facetLabel(x.alliances, key, String(given.find((value) => textKey(value) === key)).trim())
      );
      return { label: joinLabels(labels.sort(compareValues)), remove: { alliances: [] } };
    },
    price: () => {
      const range = readPrice(x.price);
      const min = read.priceMin !== undefined && (!range || read.priceMin > range.min);
      const max = read.priceMax !== undefined && (!range || read.priceMax < range.max);
      const vars = {
        min: min ? price(/** @type {number} */ (read.priceMin)) : '',
        max: max ? price(/** @type {number} */ (read.priceMax)) : '',
      };
      const label =
        min && max
          ? tr('filters.chips.priceRange', vars, '{min} – {max}')
          : max
            ? tr('filters.chips.priceMax', vars, 'Up to {max}')
            : tr('filters.chips.priceMin', vars, 'From {min}');
      return { label, remove: { price: {} } };
    },
    departure: () => ({
      label: tr(
        'filters.chips.departure',
        { detail: timeDetail(read.departure) },
        'Departure: {detail}'
      ),
      remove: { departure: emptyTimes(x.departure, read.departure.keys()) },
    }),
    arrival: () => ({
      label: tr('filters.chips.arrival', { detail: timeDetail(read.arrival) }, 'Arrival: {detail}'),
      remove: { arrival: emptyTimes(x.arrival, read.arrival.keys()) },
    }),
    durationMax: () => ({
      label: tr(
        'filters.chips.durationMax',
        { duration: duration(/** @type {number} */ (read.durationMax)) },
        'Duration up to {duration}'
      ),
      remove: { durationMax: undefined },
    }),
    layoverMin: () => ({
      label: tr(
        'filters.chips.layoverMin',
        { duration: duration(/** @type {number} */ (read.layoverMin)) },
        'Layover from {duration}'
      ),
      remove: { layoverMin: undefined },
    }),
    layoverMax: () => ({
      label: tr(
        'filters.chips.layoverMax',
        { duration: duration(/** @type {number} */ (read.layoverMax)) },
        'Layover up to {duration}'
      ),
      remove: { layoverMax: undefined },
    }),
    layoverAirports: () => ({
      label: tr(
        'filters.chips.layoverAirports',
        { airports: names(read.layoverAirports, x.layoverAirports) },
        'Via {airports}'
      ),
      remove: { layoverAirports: [] },
    }),
    excludeAirports: () => ({
      label: tr(
        'filters.chips.excludeAirports',
        { airports: joinLabels(Array.from(read.excludeAirports).sort(compareValues)) },
        'Excluding {airports}'
      ),
      remove: { excludeAirports: [] },
    }),
    baggageIncluded: () => ({
      label: tr('filters.chips.baggageIncluded', {}, 'Checked bag included'),
      remove: { baggageIncluded: false },
    }),
    refundable: () => ({
      label: tr('common.refundable.yes', {}, 'Refundable'),
      remove: { refundable: false },
    }),
    selfTransfer: () => ({
      label: tr('filters.chips.noSelfTransfer', {}, 'No self-transfer'),
      remove: { selfTransfer: true },
    }),
    aircraft: () => ({
      label: tr(
        'filters.chips.aircraft',
        { aircraft: names(read.aircraft, x.aircraft) },
        'Aircraft: {aircraft}'
      ),
      remove: { aircraft: [] },
    }),
    flightNumbers: () => ({
      label: tr(
        'filters.chips.flightNumbers',
        {
          flights: joinLabels(
            Array.from(read.flightNumbers, (key) => key.replace(/^#/, '')).sort(compareValues)
          ),
        },
        'Flight {flights}'
      ),
      remove: { flightNumbers: [] },
    }),
    cabinOnly: () => {
      const cabin = /** @type {string} */ (read.cabinOnly);
      const name = tr(`common.cabins.${cabin}`, {}, cabin.replace(/_/g, ' '));
      return {
        label: tr('filters.chips.cabinOnly', { cabin: name }, '{cabin} only'),
        remove: { cabinOnly: undefined },
      };
    },
  };
  return active.map((key) => ({ key, ...build[key]() }));
}

// ── de-duplication, grouping, combinability ─────────────────────────────────────────────────────

/**
 * Drop offers that fly exactly the same flights in the same cabins, keeping the cheaper one. Two
 * offers are duplicates when their segment signatures are equal (marketing carrier + flight number
 * in normal form + local departure minute of every segment of every slice) and every segment is
 * flown in the same cabin: the same flights in business are another product, not a dearer copy, and
 * dropping it would leave `cabinOnly` with nothing to show. Fare brand, baggage and source do not
 * count (the cheapest fare of an itinerary stands for it; `offers.brandedFares` lists the others).
 * The kept offer takes the position of the first occurrence; on equal prices, or when the prices
 * cannot be compared (different currencies), the first one stays; a priced offer beats an unpriced
 * one. Offers whose flights are not fully known (no segments, a segment without a flight number or
 * a departure time) are never merged: two of them may well be different journeys. Returns a new
 * array of the same objects. Effects: none.
 * @template {Offer|SliceOffer} T
 * @param {T[]} offers
 * @returns {T[]}
 */
export function dedupeOffers(offers) {
  /** @type {any[]} */
  const out = [];
  /** @type {Map<string, { at: number, total: Money|undefined }>} */
  const seen = new Map();
  for (const offer of list(offers)) {
    const profile = profileOf(offer);
    const known = profile.identity === '' ? undefined : seen.get(profile.identity);
    if (!known) {
      if (profile.identity !== '') {
        seen.set(profile.identity, { at: out.length, total: profile.total });
      }
      out.push(offer);
      continue;
    }
    const total = profile.total;
    const cheaper =
      total !== undefined &&
      (known.total === undefined ||
        (known.total.currency === total.currency && compareMoney(total, known.total) < 0));
    if (cheaper) {
      out[known.at] = offer;
      known.total = total;
    }
  }
  return out;
}

/**
 * Group offers by the flights they use on one trip slice: the map key is the segment signature of
 * that slice (`AI101@2026-11-02T06:45>AI131@2026-11-02T11:20`), the value the offers sharing it, in
 * input order; keys appear in the order they are first seen. For a combined round trip,
 * `groupBySlice(offers, 0)` yields one entry per distinct outbound with every offer (return option)
 * built on it. `SliceOffer`s are addressed by their trip slice index; offers without that slice are
 * left out, and a slice whose flights are not fully known (no segments, a segment without a flight
 * number or a departure time) is keyed by `#<slice id>`, else `#<offer id>`, instead of being
 * grouped with others on partial evidence. Effects: none.
 * @template {Offer|SliceOffer} T
 * @param {T[]} offers
 * @param {number} [sliceIndex]  trip slice index, default 0
 * @returns {Map<string, T[]>}
 * @throws {ValidationError} when `sliceIndex` is not a non-negative integer
 */
export function groupBySlice(offers, sliceIndex = 0) {
  if (!Number.isInteger(sliceIndex) || sliceIndex < 0) {
    throw invalid(
      'sliceIndex',
      'invalid_slice_index',
      'sliceIndex must be a non-negative integer',
      sliceIndex
    );
  }
  /** @type {Map<string, any[]>} */
  const groups = new Map();
  for (const offer of list(offers)) {
    if (!isObj(offer)) continue;
    const profile = profileOf(offer);
    const slice = profile.slices.find((s) => s.index === sliceIndex);
    if (!slice) continue;
    const key = slice.signature || `#${slice.id ?? profile.id}`;
    const group = groups.get(key);
    if (group) group.push(offer);
    else groups.set(key, [offer]);
  }
  return groups;
}

/**
 * Whether two per-slice offers can be combined into one itinerary. `false` when either offer is
 * missing, both are the same offer or serve the same slice, either is flagged
 * `oneWayCombinable: false`, they are priced in different currencies, or the later one departs before
 * the earlier one arrives. Otherwise `combinableWith` decides: when at least one of the two lists it,
 * one of them must name the other; when neither does, combinability is unknown and the pair is
 * allowed (pricing validates it). The offers are ordered by `sliceIndex` when both carry one, else
 * as passed. Effects: none.
 * @param {SliceOffer} outbound
 * @param {SliceOffer} inbound
 * @returns {boolean}
 */
export function combinable(outbound, inbound) {
  if (!isObj(outbound) || !isObj(inbound) || outbound === inbound) return false;
  const outId = outbound.id === undefined || outbound.id === null ? '' : String(outbound.id);
  const inId = inbound.id === undefined || inbound.id === null ? '' : String(inbound.id);
  if (outId === '' || inId === '' || outId === inId) return false;
  if (outbound.oneWayCombinable === false || inbound.oneWayCombinable === false) return false;
  const outIndex = Number.isInteger(outbound.sliceIndex) ? outbound.sliceIndex : undefined;
  const inIndex = Number.isInteger(inbound.sliceIndex) ? inbound.sliceIndex : undefined;
  if (outIndex !== undefined && outIndex === inIndex) return false;

  const lists = [
    [outbound.combinableWith, inId],
    [inbound.combinableWith, outId],
  ].filter(([ids]) => Array.isArray(ids));
  if (lists.length > 0 && !lists.some(([ids, other]) => ids.map(String).includes(other))) {
    return false;
  }

  const a = profileOf(outbound);
  const b = profileOf(inbound);
  if (a.total && b.total && a.total.currency !== b.total.currency) return false;
  const swapped = outIndex !== undefined && inIndex !== undefined && inIndex < outIndex;
  const first = swapped ? b : a;
  const second = swapped ? a : b;
  const lastSlice = first.slices[first.slices.length - 1];
  const nextSlice = second.slices[0];
  const gap = minutesBetween(
    lastSlice ? lastSlice.arrival : undefined,
    nextSlice ? nextSlice.departure : undefined
  );
  return gap === undefined || gap >= 0;
}

// ── module factory ──────────────────────────────────────────────────────────────────────────────

/**
 * Create the `filters` module (`client.filters`): the pure functions and constants of this script
 * behind the access guard (`filters.*` is `'open'` by default), plus `destroy()`. `activeChips`
 * falls back to the client's `i18n.t` and locale when the caller passes none. The module registers
 * no slice and holds no state, timers or listeners. Effects: none.
 * @param {import('../core/context.js').ModuleContext} ctx
 * @returns {FiltersApi}
 * @throws {ConfigError} when `ctx.access` is missing
 */
export function createFiltersModule(ctx) {
  if (!isObj(ctx) || !isObj(ctx.access) || typeof ctx.access.wrap !== 'function') {
    throw new ConfigError('createFiltersModule: ctx.access.wrap is required', {
      details: { path: 'ctx.access' },
    });
  }
  const i18n = isObj(ctx.i18n) ? ctx.i18n : undefined;
  const api = {
    applyFilters,
    matches,
    sortOffers,
    rank,
    tagOffers,
    computeFacets,
    defaultFilters,
    isDefault,
    /** @type {typeof activeChips} */
    activeChips(filters, facets, t, options) {
      const translate =
        typeof t === 'function' || !i18n || typeof i18n.t !== 'function' ? t : i18n.t;
      const given = isObj(options) ? options : {};
      const locale =
        given.locale === undefined && i18n && typeof i18n.getLocale === 'function'
          ? i18n.getLocale()
          : given.locale;
      return activeChips(filters, facets, translate, { ...given, locale });
    },
    mergeFacets,
    dedupeOffers,
    groupBySlice,
    priceBounds,
    priceHistogram,
    summarize,
    combinable,
    TIME_BUCKETS,
    SORT_KEYS,
    destroy() {},
  };
  const wrapped = /** @type {any} */ (ctx.access.wrap('filters', api));
  wrapped.DEFAULT_WEIGHTS = DEFAULT_WEIGHTS;
  return /** @type {FiltersApi} */ (wrapped);
}
