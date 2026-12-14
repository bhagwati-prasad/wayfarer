// Every Amadeus-shaped fixture in src/mock/fixtures/amadeus/ must be a faithful body of the operation
// it stands for (docs/CONTRIBUTING.md §6, BACKEND-MAPPING §6): each part validates against the matching
// definition of the swagger file it was taken from, uses schema spellings only (C-35) and is internally
// consistent in the ways the adapters rely on — ids, totals, dictionaries, schedules, dates — and
// consistent with the sibling fixtures that describe the same flights, offer or order.
// This file reads the fixtures and the specs only; it must not import SDK code (the adapters are tested
// against these fixtures, not the other way round).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { validateAgainst, danglingRefs, loadSpec } from '../helpers/swagger.js';

const here = dirname(fileURLToPath(import.meta.url));
const DIR = resolve(here, '../../src/mock/fixtures/amadeus');
const load = (name) => JSON.parse(readFileSync(resolve(DIR, name), 'utf8'));
// Each validateAgainst() call compiles the (large) spec; give the heavier fixtures room.
const SLOW = 60_000;

const SEARCH = 'FlightOffersSearch';
const PRICING = 'FlightOffersPrice';
const UPSELL = 'BrandedFaresUpsell';
const AVAILABILITY = 'FlightAvailabilitiesSearch';
const CREATE = 'FlightCreateOrders';
const MANAGEMENT = 'FlightOrderManagement';
const ISSUE = 'FlightOrderIssue';
const BY_REFERENCE = 'GetFlightOrderByRecordLocator';

const ORDER_PATH = '/booking/flight-orders/{flight-orderId}';
// fixture → [spec, method, path, status] of the operation whose success body it is.
const OPERATIONS = {
  'search-roundtrip.json': [SEARCH, 'post', '/shopping/flight-offers', '200'],
  'search-oneway-out.json': [SEARCH, 'post', '/shopping/flight-offers', '200'],
  'search-oneway-in.json': [SEARCH, 'post', '/shopping/flight-offers', '200'],
  'search-international.json': [SEARCH, 'post', '/shopping/flight-offers', '200'],
  'search-multicity.json': [SEARCH, 'post', '/shopping/flight-offers', '200'],
  'pricing.json': [PRICING, 'post', '/shopping/flight-offers/pricing', '200'],
  'pricing-price-changed.json': [PRICING, 'post', '/shopping/flight-offers/pricing', '200'],
  'upsell.json': [UPSELL, 'post', '/shopping/flight-offers/upselling', '200'],
  'availability.json': [
    AVAILABILITY,
    'post',
    '/shopping/availability/flight-availabilities',
    '200',
  ],
  'order-created.json': [CREATE, 'post', '/booking/flight-orders', '201'],
  'order-held.json': [MANAGEMENT, 'get', ORDER_PATH, '200'],
  'order-ticketed.json': [MANAGEMENT, 'get', ORDER_PATH, '200'],
  'order-by-reference.json': [BY_REFERENCE, 'get', '/booking/flight-orders/by-reference', '200'],
  'issuance.json': [ISSUE, 'post', `${ORDER_PATH}/issuance`, '200'],
};
const FIXTURES = Object.keys(OPERATIONS);
// errors/<code>-<slug>.json → [spec, method, path, status] of an operation documented to raise it.
const ERROR_FIXTURES = {
  '37200-price-discrepancy.json': [CREATE, 'post', '/booking/flight-orders', '400'],
  '34651-segment-sell-failure.json': [CREATE, 'post', '/booking/flight-orders', '400'],
  '34107-not-applicable-fare.json': [CREATE, 'post', '/booking/flight-orders', '400'],
  '36870-booking-failed.json': [CREATE, 'post', '/booking/flight-orders', '400'],
  '477-invalid-format.json': [CREATE, 'post', '/booking/flight-orders', '400'],
  '4926-invalid-data-received.json': [
    BY_REFERENCE,
    'get',
    '/booking/flight-orders/by-reference',
    '400',
  ],
  '2668-parameter-combination-invalid.json': [
    PRICING,
    'post',
    '/shopping/flight-offers/pricing',
    '400',
  ],
  '39397-no-upsell-offers.json': [UPSELL, 'post', '/shopping/flight-offers/upselling', '400'],
  '2552-simultaneous-update.json': [MANAGEMENT, 'patch', ORDER_PATH, '409'],
  '9112-ticketing-tkt.json': [ISSUE, 'post', `${ORDER_PATH}/issuance`, '400'],
};

const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DURATION = /^PT(?:(\d+)H)?(?:(\d+)M)?$/;
const FAMILY = ['1', '2', '3', '4'];
const SOLO = ['1'];
/**
 * The fixtures were written in December 2026: every trip, ticketing and booking date sits after this
 * day so that code running on a real clock does not see departed flights, lapsed ticketing limits or
 * expired holds. When the calendar catches up, shift all those dates together (and the infant's date
 * of birth with them) and move this floor.
 */
const NOT_BEFORE = '2027-01-01';
/** Dates of a person or a document, the only ones allowed to lie before {@link NOT_BEFORE}. */
const PERSONAL_DATES = ['dateOfBirth', 'issuanceDate', 'expiryDate'];
/** IANA zone of every airport the fixtures use (wall-clock times carry no offset, C-1). */
const AIRPORT_TZ = {
  AMD: 'Asia/Kolkata',
  BLR: 'Asia/Kolkata',
  BOM: 'Asia/Kolkata',
  DEL: 'Asia/Kolkata',
  HYD: 'Asia/Kolkata',
  JAI: 'Asia/Kolkata',
  AUH: 'Asia/Dubai',
  DXB: 'Asia/Dubai',
  DOH: 'Asia/Qatar',
  LHR: 'Europe/London',
};
/** [min, max) age in years per traveler type, at departure (pricing spec prose, BACKEND-MAPPING §2.4). */
const AGE_BAND = { ADULT: [12, Infinity], CHILD: [2, 12], HELD_INFANT: [0, 2] };
const SEATED = (type) => type !== 'HELD_INFANT';

const paise = (amount) => Math.round(Number(amount) * 100);
const sum = (list) => list.reduce((a, b) => a + b, 0);
const uniq = (list) => new Set(list).size === list.length;
const sorted = (list) => list.slice().sort();
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const segmentsOf = (offer) => offer.itineraries.flatMap((it) => it.segments);
const segmentIds = (offer) => segmentsOf(offer).map((s) => s.id);
const travelerIds = (offer) => offer.travelerPricings.map((tp) => tp.travelerId);
const fdbsOf = (offer) => offer.travelerPricings.flatMap((tp) => tp.fareDetailsBySegment);
const taxesOf = (price) => sum((price.taxes || []).map((t) => paise(t.amount)));
const feesOf = (price) => sum((price.fees || []).map((f) => paise(f.amount)));
const servicesOf = (price) => sum((price.additionalServices || []).map((s) => paise(s.amount)));
const flightKey = (s) => `${s.carrierCode}${s.number}@${s.departure.iataCode}@${s.departure.at}`;
const flightsOf = (offer) => segmentsOf(offer).map((s) => `${flightKey(s)}#${s.id}`);
const dateOf = (dateTime) => dateTime.slice(0, 10);
const addDays = (date, days) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** Completed years between two `YYYY-MM-DD` dates. */
const ageOn = (dateOfBirth, date) =>
  Number(date.slice(0, 4)) -
  Number(dateOfBirth.slice(0, 4)) -
  (date.slice(5) < dateOfBirth.slice(5) ? 1 : 0);

/** Every FlightOffer a fixture carries, whatever its envelope. */
function offersIn(fx) {
  if (Array.isArray(fx.data)) return fx.data.flatMap((d) => d.flightOffers || [d]);
  return fx.data.flightOffers;
}

function minutesOf(duration, label) {
  const match = DURATION.exec(duration);
  expect(match && (match[1] || match[2]), `${label} ISO-8601 duration ${duration}`).toBeTruthy();
  expect(Number(match[2] || 0), `${label} minutes of ${duration}`).toBeLessThan(60);
  return Number(match[1] || 0) * 60 + Number(match[2] || 0);
}

const formatters = new Map();
function wallClockAt(zone, ms) {
  if (!formatters.has(zone)) {
    formatters.set(
      zone,
      new Intl.DateTimeFormat('en-GB', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    );
  }
  const parts = Object.fromEntries(
    formatters
      .get(zone)
      .formatToParts(new Date(ms))
      .map((p) => [p.type, Number(p.value)])
  );
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/** Epoch minutes of an airport-local wall-clock time, through the airport's time zone (C-1). */
function instant(localDateTime, iataCode) {
  const zone = AIRPORT_TZ[iataCode];
  expect(zone, `time zone of ${iataCode}`).toBeTruthy();
  expect(localDateTime).toMatch(LOCAL_DATE_TIME);
  const wall = Date.parse(`${localDateTime.slice(0, 19)}Z`);
  let utc = wall;
  for (let i = 0; i < 2; i += 1) utc = wall - (wallClockAt(zone, utc) - utc);
  return utc / 60_000;
}

function pointerGet(obj, pointer) {
  return pointer
    .split('/')
    .slice(1)
    .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((o, k) => (o == null ? o : o[k]), obj);
}

// ── schema conformance ──────────────────────────────────────────────────────────────────────────

/**
 * Spec defects the fixtures are told to keep and the adapters to tolerate (BACKEND-MAPPING §4):
 * C-1 — the specs declare `format: date-time` on wall-clock fields (`departure.at`, `arrival.at`,
 *       `stops[].arrivalAt/departureAt`, `lastTicketingDateTime`, `automatedProcess[].dateTime`) that
 *       Amadeus returns as airport-local times WITHOUT an offset; the fixture keeps that wire format
 *       and this test asserts the stricter local pattern instead of RFC 3339.
 * C-35 — `LocationEntry` / `CurrencyEntry` declare a bogus required `key` property that no real
 *       response carries; ignored, the dictionary values are still validated.
 */
function isKnownSpecDefect(error, payload) {
  if (error.keyword === 'format' && error.params.format === 'date-time') {
    const value = pointerGet(payload, error.instancePath);
    return typeof value === 'string' && LOCAL_DATE_TIME.test(value);
  }
  return (
    error.keyword === 'required' &&
    error.params.missingProperty === 'key' &&
    /\/(locations|currencies)$/.test(error.instancePath)
  );
}

const refName = (ref) => ref.split('/').pop();
/** The richest declaration of the FlightOffer resource (Flight Offers Search). */
const SEARCH_OFFER = {
  spec: loadSpec(SEARCH),
  schema: { $ref: '#/definitions/FlightOffer' },
  borrowed: true,
};
/**
 * Spec drift kept on purpose: the FlightOffer keys each fixture carries that only the search spec
 * declares, not the spec of its own operation (the offer is forwarded verbatim along the flow, and the
 * adapters read these keys wherever they show up). Anything else must be declared by the fixture's spec.
 */
const SEARCH_ONLY_KEYS = {
  'pricing.json': ['brandedFareLabel'],
  'pricing-price-changed.json': ['brandedFareLabel'],
  'upsell.json': ['amenityProvider', 'brandedFareLabel', 'isUpsellOffer', 'mealServices'],
  'order-created.json': [
    'bookingStatus',
    'brandedFareLabel',
    'isFlown',
    'mealServices',
    'segmentType',
  ],
  'order-held.json': ['brandedFareLabel'],
  'order-ticketed.json': ['brandedFareLabel'],
  // by-reference declares chargeableCheckedBags as a plain allowance, without the bag `id`
  'order-by-reference.json': ['brandedFareLabel', 'id'],
  'issuance.json': ['bookingStatus', 'brandedFareLabel', 'isFlown', 'mealServices', 'segmentType'],
};

/** Follow `$ref`s; `null` for the definitions the specs reference but never declare (C-35). */
function deref(spec, schema) {
  let node = schema;
  while (node && node.$ref) {
    const [, section, name] = node.$ref.split('/');
    node = (spec[section] || {})[name] || null;
  }
  return node;
}

/** What an object / array schema declares, `allOf` parts merged; `open` when it cannot be known. */
function shapeOf(spec, schema, shape = { properties: {}, additional: null, items: null }) {
  const node = deref(spec, schema);
  if (!node) return Object.assign(shape, { open: true });
  for (const part of node.allOf || []) shapeOf(spec, part, shape);
  Object.assign(shape.properties, node.properties);
  if (node.additionalProperties === true) shape.open = true;
  else if (node.additionalProperties) shape.additional = node.additionalProperties;
  if (node.items) shape.items = node.items;
  return shape;
}

/**
 * JSON pointers of the keys of `value` that no schema in `alternatives` declares. Amadeus schemas do not
 * set `additionalProperties: false`, so a misspelt or made-up key validates silently: this walk is what
 * enforces "schema spellings, not the examples'" (C-35) for every key of every fixture.
 * A `FlightOffer` is one resource that travels search → pricing → upsell → order and the facade forwards
 * it verbatim, while the eight specs declare it at different revisions: inside a FlightOffer a key may
 * also come from the Flight Offers Search declaration, the richest one. Those keys are collected in
 * `borrowed` and held against {@link SEARCH_ONLY_KEYS}.
 */
function undeclaredKeys(alternatives, value, path = '', out = [], borrowed = new Set()) {
  const isOffer = alternatives.some((a) => a.schema.$ref === SEARCH_OFFER.schema.$ref);
  const schemas =
    isOffer && !alternatives.some((a) => a.spec === SEARCH_OFFER.spec)
      ? [...alternatives, SEARCH_OFFER]
      : alternatives;
  const shapes = schemas.map((a) => ({ ...a, shape: shapeOf(a.spec, a.schema) }));
  if (Array.isArray(value)) {
    const items = shapes
      .filter(({ shape }) => shape.items)
      .map((a) => ({ spec: a.spec, borrowed: a.borrowed, schema: a.shape.items }));
    if (items.length) {
      value.forEach((v, i) => undeclaredKeys(items, v, `${path}/${i}`, out, borrowed));
    }
    return out;
  }
  if (!isObject(value) || shapes.some(({ shape }) => shape.open)) return out;
  for (const [key, child] of Object.entries(value)) {
    const declared = shapes
      .map((a) => ({
        spec: a.spec,
        borrowed: a.borrowed,
        schema: a.shape.properties[key] || a.shape.additional,
      }))
      .filter((a) => a.schema);
    if (!declared.length) out.push(`${path}/${key}`);
    else {
      if (declared.every((a) => a.borrowed) && shapes.some((a) => !a.borrowed)) borrowed.add(key);
      undeclaredKeys(declared, child, `${path}/${key}`, out, borrowed);
    }
  }
  return out;
}

/**
 * `payload` validates against `spec#definition` and uses only property names a schema declares; the
 * FlightOffer keys taken from the search declaration are added to `borrowed`.
 */
function expectMatches(specName, definition, payload, label, borrowed) {
  const { valid, errors } = validateAgainst(specName, definition, payload);
  const real = valid ? [] : errors.filter((e) => !isKnownSpecDefect(e, payload));
  const lines = real.map(
    (e) => `${e.instancePath || '/'} ${e.message} ${JSON.stringify(e.params)}`
  );
  expect(lines, `${label} against ${specName}#${definition}`).toEqual([]);
  const root = [{ spec: loadSpec(specName), schema: { $ref: `#/definitions/${definition}` } }];
  expect(
    undeclaredKeys(root, payload, '', [], borrowed),
    `${label}: keys ${specName} does not declare`
  ).toEqual([]);
}

function responseOf([specName, method, path, status]) {
  const spec = loadSpec(specName);
  const response = spec.paths[path][method].responses[status];
  return response.$ref ? spec.responses[refName(response.$ref)] : response;
}

/**
 * The whole fixture is a body of its operation: only the documented top-level members, the required
 * ones present, each validated against the definition the response schema points at.
 * `included` is an inline map of maps (`bags`, `other-services`, `credit-card-fees`: id → resource);
 * `detailed-fare-rules` is declared as ONE DetailedFareRules but documented — and returned — as the
 * same kind of map (BACKEND-MAPPING §2.3), so its entries are validated one by one too.
 */
function expectEnvelope(name, fx) {
  const operation = OPERATIONS[name];
  const [specName] = operation;
  const { schema } = responseOf(operation);
  const borrowed = new Set();
  expect(
    Object.keys(fx).filter((k) => !schema.properties[k]),
    `${name} members`
  ).toEqual([]);
  for (const key of schema.required) expect(fx, `${name} required ${key}`).toHaveProperty(key);
  for (const [key, value] of Object.entries(fx)) {
    const member = schema.properties[key];
    if (member.$ref) {
      expect(isObject(value), `${name} ${key} is an object`).toBe(true);
      expectMatches(specName, refName(member.$ref), value, `${name} ${key}`, borrowed);
    } else if (member.type === 'array') {
      expect(Array.isArray(value), `${name} ${key} is an array`).toBe(true);
      value.forEach((item, i) =>
        expectMatches(specName, refName(member.items.$ref), item, `${name} ${key}[${i}]`, borrowed)
      );
    } else {
      expect(
        Object.keys(value).filter((k) => !member.properties[k]),
        `${name} ${key} groups`
      ).toEqual([]);
      for (const [group, entries] of Object.entries(value)) {
        const declared = member.properties[group];
        const definition = refName((declared.additionalProperties || declared).$ref);
        expect(Object.keys(entries).length, `${name} ${key}.${group}`).toBeGreaterThan(0);
        for (const [id, entry] of Object.entries(entries)) {
          expectMatches(specName, definition, entry, `${name} ${key}.${group}[${id}]`, borrowed);
        }
      }
    }
  }
  expect(sorted([...borrowed]), `${name}: FlightOffer keys only the search spec declares`).toEqual(
    SEARCH_ONLY_KEYS[name] || []
  );
}

// ── consistency helpers ─────────────────────────────────────────────────────────────────────────

/**
 * Each dictionary section a response carries names exactly the codes its flights use: nothing missing
 * (the adapters resolve names through it) and nothing stale. `locations` is always there; search,
 * upsell and availability also carry `aircraft` and `carriers`, the priced ones `currencies`. Pricing
 * and order bodies come with `locations` only, as on the wire.
 */
function expectDictionaries(dictionaries, segments, label, { validating = [], currencies } = {}) {
  const used = {
    locations: segments.flatMap((s) => [
      s.departure.iataCode,
      s.arrival.iataCode,
      ...(s.stops || []).map((stop) => stop.iataCode),
    ]),
    aircraft: segments.map((s) => s.aircraft.code),
    carriers: [...segments.flatMap((s) => [s.carrierCode, s.operating.carrierCode]), ...validating],
    currencies: currencies || [],
  };
  expect(dictionaries.locations, `${label} dictionaries.locations`).toBeTruthy();
  for (const [section, codes] of Object.entries(used)) {
    if (!dictionaries[section]) continue;
    expect(sorted(Object.keys(dictionaries[section])), `${label} dictionaries.${section}`).toEqual(
      sorted([...new Set(codes)])
    );
  }
  for (const [code, v] of Object.entries(dictionaries.locations)) {
    expect(AIRPORT_TZ, `time zone of ${code}`).toHaveProperty(code);
    expect(v.cityCode).toMatch(/^[A-Z]{3}$/);
    expect(v.countryCode).toMatch(/^[A-Z]{2}$/);
  }
  for (const section of ['aircraft', 'carriers', 'currencies']) {
    for (const text of Object.values(dictionaries[section] || {})) {
      expect(text).toMatch(/^[A-Z0-9][A-Z0-9 -]+$/);
    }
  }
}

/** One flight: wall-clock times, zone-aware duration, technical stops inside the flight. */
function checkSegment(s, label) {
  expect(s.departure.at).toMatch(LOCAL_DATE_TIME);
  expect(s.arrival.at).toMatch(LOCAL_DATE_TIME);
  const departure = instant(s.departure.at, s.departure.iataCode);
  const arrival = instant(s.arrival.at, s.arrival.iataCode);
  expect(arrival - departure, `${label} duration ${s.duration}`).toBe(minutesOf(s.duration, label));
  expect(s.departure.iataCode).not.toBe(s.arrival.iataCode);
  expect(s.numberOfStops, `${label} numberOfStops`).toBe((s.stops || []).length);
  let cursor = departure;
  for (const stop of s.stops || []) {
    const landed = instant(stop.arrivalAt, stop.iataCode);
    const left = instant(stop.departureAt, stop.iataCode);
    expect(landed, `${label} stop ${stop.iataCode} after the previous take-off`).toBeGreaterThan(
      cursor
    );
    expect(left - landed, `${label} stop ${stop.iataCode} duration`).toBe(
      minutesOf(stop.duration, label)
    );
    expect(left, `${label} stop ${stop.iataCode} before the arrival`).toBeLessThan(arrival);
    cursor = left;
  }
  expect(s.blacklistedInEU).toBe(false);
  return { departure, arrival };
}

/** Internal consistency of one FlightOffer (search, pricing, upsell or order flavour). */
function checkOffer(offer, label, { slices, travelers } = {}) {
  expect(offer.type).toBe('flight-offer');
  if (slices) expect(offer.itineraries, `${label} slices`).toHaveLength(slices);
  const segIds = segmentIds(offer);
  expect(uniq(segIds), `${label} segment ids unique`).toBe(true);

  // schedule: chronological slices, connections that can be made, durations that match the clocks
  let previousArrival = -Infinity;
  for (const [i, itinerary] of offer.itineraries.entries()) {
    const times = itinerary.segments.map((s) => checkSegment(s, `${label} segment ${s.id}`));
    for (const [j, s] of itinerary.segments.entries()) {
      expect(s.co2Emissions.length).toBeGreaterThan(0);
      if (j === 0) continue;
      const before = itinerary.segments[j - 1];
      expect(s.departure.iataCode, `${label} connection airport`).toBe(before.arrival.iataCode);
      const layover = times[j].departure - times[j - 1].arrival;
      expect(layover, `${label} layover before segment ${s.id}`).toBeGreaterThanOrEqual(45);
      expect(layover, `${label} layover before segment ${s.id}`).toBeLessThan(24 * 60);
    }
    expect(times[0].departure, `${label} slice ${i} after the previous one`).toBeGreaterThan(
      previousArrival
    );
    previousArrival = times[times.length - 1].arrival;
    expect(previousArrival - times[0].departure, `${label} slice ${i} duration`).toBe(
      minutesOf(itinerary.duration, `${label} slice ${i}`)
    );
  }

  // travelers ↔ segments
  const ids = travelerIds(offer);
  expect(uniq(ids), `${label} traveler ids unique`).toBe(true);
  if (travelers) expect(ids).toEqual(travelers);
  const { currency } = offer.price;
  expect(currency).toBe('INR');
  const itemised = offer.travelerPricings.filter((tp) => tp.price.taxes);
  expect([0, ids.length], `${label} taxes itemised for all travelers or none`).toContain(
    itemised.length
  );
  for (const tp of offer.travelerPricings) {
    expect(
      tp.fareDetailsBySegment.map((f) => f.segmentId),
      `${label} traveler ${tp.travelerId} has one fare detail per segment, in segment order`
    ).toEqual(segIds);
    for (const f of tp.fareDetailsBySegment) {
      expect(f.class).toMatch(/^[A-Z]$/);
      expect(f.fareBasis).toMatch(/^[A-Z0-9]{1,18}$/);
      expect(f.includedCheckedBags, `${label} includedCheckedBags`).toBeTruthy();
      const segment = segmentsOf(offer).find((s) => s.id === f.segmentId);
      if (tp.travelerId === ids[0]) {
        expect(
          segment.co2Emissions.map((e) => e.cabin),
          `${label} segment ${segment.id} emissions are those of the booked cabin`
        ).toEqual([f.cabin]);
      }
    }
    if (tp.travelerType === 'HELD_INFANT') {
      const adult = offer.travelerPricings.find((t) => t.travelerId === tp.associatedAdultId);
      expect(adult && adult.travelerType, `${label} infant ${tp.travelerId} adult`).toBe('ADULT');
    } else {
      expect(tp.associatedAdultId, `${label} traveler ${tp.travelerId}`).toBeUndefined();
    }
    // per traveler: base + taxes + fees = total
    expect(tp.price.currency, `${label} traveler ${tp.travelerId} currency`).toBe(currency);
    if (tp.price.taxes) {
      expect(uniq(tp.price.taxes.map((t) => t.code)), `${label} tax codes`).toBe(true);
      expect(paise(tp.price.base) + taxesOf(tp.price) + feesOf(tp.price)).toBe(
        paise(tp.price.total)
      );
      if (tp.price.refundableTaxes !== undefined) {
        expect(paise(tp.price.refundableTaxes)).toBeLessThanOrEqual(taxesOf(tp.price));
      }
    } else {
      expect(paise(tp.price.total)).toBeGreaterThan(paise(tp.price.base));
    }
  }

  // offer: Σ travelers, base + taxes + fees = total, grandTotal = total (+ priced extra services)
  const totals = offer.travelerPricings.map((tp) => paise(tp.price.total));
  const bases = offer.travelerPricings.map((tp) => paise(tp.price.base));
  expect(paise(offer.price.total), `${label} total = Σ traveler totals`).toBe(sum(totals));
  expect(paise(offer.price.base), `${label} base = Σ traveler bases`).toBe(sum(bases));
  if (itemised.length) {
    const taxes = sum(itemised.map((tp) => taxesOf(tp.price)));
    expect(paise(offer.price.base) + taxes + feesOf(offer.price), `${label} base+taxes+fees`).toBe(
      paise(offer.price.total)
    );
  }
  expect(
    [paise(offer.price.total), paise(offer.price.total) + servicesOf(offer.price)],
    `${label} grandTotal`
  ).toContain(paise(offer.price.grandTotal));
  for (const amount of [offer.price.total, offer.price.base, offer.price.grandTotal]) {
    expect(amount).toMatch(/^\d+\.\d{2}$/);
  }
  if (offer.price.billingCurrency) expect(offer.price.billingCurrency).toBe(currency);
  if (offer.fareRules) expect(offer.fareRules.currency).toBe(currency);

  expect(offer.numberOfBookableSeats).toBeGreaterThanOrEqual(1);
  expect(offer.numberOfBookableSeats).toBeLessThanOrEqual(9);
  // ticketing limit: a date in the fixture era, before the first departure (C-7)
  expect(offer.lastTicketingDate).toMatch(DATE);
  expect(offer.lastTicketingDate >= NOT_BEFORE, `${label} lastTicketingDate`).toBe(true);
  expect(
    offer.lastTicketingDate < dateOf(segmentsOf(offer)[0].departure.at),
    `${label} lastTicketingDate before departure`
  ).toBe(true);
  expect(offer.pricingOptions.fareType.length).toBeGreaterThan(0);
  // "included checked bags only" is true exactly when every fare detail includes a checked bag
  const bagIncluded = (f) =>
    (f.includedCheckedBags.quantity || 0) > 0 || (f.includedCheckedBags.weight || 0) > 0;
  expect(Boolean(offer.pricingOptions.includedCheckedBagsOnly), `${label} bags only`).toBe(
    fdbsOf(offer).every(bagIncluded)
  );
  expect(offer.validatingAirlineCodes.length).toBeGreaterThan(0);
  const marketing = segmentsOf(offer).map((s) => s.carrierCode);
  for (const code of offer.validatingAirlineCodes) {
    expect(marketing, `${label} validating airline markets a segment`).toContain(code);
  }
}

/**
 * A chargeable bag named on a fare detail points at the catalogue of the same body: the bag exists,
 * is sold to that traveler on that segment and has the announced size.
 */
function expectBagsInCatalogue(offer, bags, label) {
  for (const tp of offer.travelerPricings) {
    for (const f of tp.fareDetailsBySegment) {
      const bag = f.additionalServices && f.additionalServices.chargeableCheckedBags;
      if (!bag) continue;
      const entry = bags[bag.id];
      expect(entry, `${label} bag ${bag.id}`).toBeTruthy();
      expect(entry.travelerIds, `${label} bag ${bag.id} travelers`).toContain(tp.travelerId);
      expect(entry.segmentIds, `${label} bag ${bag.id} segments`).toContain(f.segmentId);
      expect([bag.weight, bag.weightUnit]).toEqual([entry.weight, entry.weightUnit]);
    }
  }
}

/** Shared checks for a POST /v2/shopping/flight-offers response. */
function checkSearch(name, { slices, travelers, belowSeated = [] }) {
  const fx = load(name);
  expectEnvelope(name, fx);

  const ids = fx.data.map((o) => o.id);
  expect(ids).toEqual(fx.data.map((_, i) => String(i + 1)));
  expect(fx.meta.count).toBe(fx.data.length);
  for (const o of fx.data) {
    checkOffer(o, `${name} offer ${o.id}`, { slices: o.oneWay ? 1 : slices, travelers });
    expect(paise(o.price.grandTotal)).toBe(paise(o.price.total));
    // the first extra bag is announced on the fare details and priced on the offer, or neither
    const announced = fdbsOf(o).some(
      (f) => f.additionalServices && f.additionalServices.chargeableCheckedBags
    );
    const priced = (o.price.additionalServices || []).filter((s) => s.type === 'CHECKED_BAGS');
    expect(priced, `${name} offer ${o.id} chargeable bag price`).toHaveLength(announced ? 1 : 0);
  }
  expectDictionaries(fx.dictionaries, fx.data.flatMap(segmentsOf), name, {
    validating: fx.data.flatMap((o) => o.validatingAirlineCodes),
    currencies: fx.data.map((o) => o.price.currency),
  });
  // C-9: Amadeus never offers fewer seats than were asked for; the fixtures keep that one probe
  const seated = fx.data[0].travelerPricings.filter((tp) => SEATED(tp.travelerType)).length;
  expect(
    fx.data.filter((o) => o.numberOfBookableSeats < seated).map((o) => o.id),
    `${name} offers with fewer bookable seats than seated travelers`
  ).toEqual(belowSeated);

  const combined = fx.data.filter((o) => !o.oneWay);
  const oneWay = fx.data.filter((o) => o.oneWay);
  const ods = combined[0].itineraries.map((it) => ({
    from: it.segments[0].departure.iataCode,
    to: it.segments[it.segments.length - 1].arrival.iataCode,
  }));
  for (const o of combined) {
    expect(
      o.itineraries.map((it) => ({
        from: it.segments[0].departure.iataCode,
        to: it.segments[it.segments.length - 1].arrival.iataCode,
      })),
      `${name} offer ${o.id} origins and destinations`
    ).toEqual(ods);
  }
  if (fx.meta.oneWayCombinations) {
    const referenced = [];
    const known = fx.data.flatMap((o) => (o.oneWay ? [] : flightsOf(o)));
    for (const combo of fx.meta.oneWayCombinations) {
      const od = ods[Number(combo.originDestinationId) - 1];
      expect(od, `${name} originDestinationId ${combo.originDestinationId}`).toBeTruthy();
      expect(combo.flightOfferIds.length).toBeGreaterThan(0);
      for (const id of combo.flightOfferIds) {
        const offer = fx.data.find((o) => o.id === id);
        expect(offer, `${name} oneWayCombinations → offer ${id}`).toBeTruthy();
        expect(offer.oneWay).toBe(true);
        expect(offer.itineraries).toHaveLength(1);
        const segs = offer.itineraries[0].segments;
        expect(segs[0].departure.iataCode).toBe(od.from);
        expect(segs[segs.length - 1].arrival.iataCode).toBe(od.to);
        // a one-way offer is a slice of a combined offer of the same response, same segment ids
        for (const flight of flightsOf(offer)) expect(known).toContain(flight);
        referenced.push(id);
      }
    }
    expect(uniq(referenced)).toBe(true);
    expect(sorted(referenced)).toEqual(sorted(oneWay.map((o) => o.id)));
    expect(fx.meta.oneWayCombinations.map((c) => c.originDestinationId)).toEqual(
      ods.map((_, i) => String(i + 1))
    );
  } else {
    expect(oneWay).toHaveLength(0);
  }
  return { fx, combined, oneWay, ods };
}

// ── files, spellings, clock ─────────────────────────────────────────────────────────────────────

describe('Amadeus fixtures — files', () => {
  it('ships exactly the documented fixtures, each under 120 KB', () => {
    const files = readdirSync(DIR).filter((f) => f.endsWith('.json'));
    expect(files.sort()).toEqual(FIXTURES.slice().sort());
    const errors = readdirSync(resolve(DIR, 'errors')).filter((f) => f.endsWith('.json'));
    expect(errors.sort()).toEqual(Object.keys(ERROR_FIXTURES).sort());
    for (const f of [...files, ...errors.map((e) => `errors/${e}`)]) {
      expect(statSync(resolve(DIR, f)).size, f).toBeLessThan(120 * 1024);
    }
  });

  it('uses schema spellings only, never the examples’ typos (C-35)', () => {
    const typos = [
      'ticketingAggreement',
      'creationDateTime',
      'fareDetailBySegment',
      'classAvailabilities',
      'availabilty',
      'commissionValue',
    ];
    for (const f of FIXTURES) {
      const text = readFileSync(resolve(DIR, f), 'utf8');
      for (const typo of typos) expect(text, `${f} contains ${typo}`).not.toContain(`"${typo}"`);
    }
  });

  it('does not rely on definitions the search spec references but never declares', () => {
    const dangling = danglingRefs(SEARCH);
    expect(dangling).toContain('commissionValue');
    expect(dangling).toContain('LoyaltyProgram');
  });

  it('catches a key no schema declares, inside and outside a FlightOffer', () => {
    const order = load('order-created.json').data;
    const root = [{ spec: loadSpec(CREATE), schema: { $ref: '#/definitions/FlightOrder' } }];
    expect(undeclaredKeys(root, order)).toEqual([]);
    const offer = order.flightOffers[0];
    const broken = {
      ...order,
      ticketingAggreement: order.ticketingAgreement,
      associatedRecords: [{ ...order.associatedRecords[0], creationDateTime: 'x' }],
      flightOffers: [
        {
          ...offer,
          lastTicketingDay: offer.lastTicketingDate,
          travelerPricings: [{ ...offer.travelerPricings[0], fareDetailBySegment: [] }],
        },
      ],
    };
    expect(sorted(undeclaredKeys(root, broken))).toEqual([
      '/associatedRecords/0/creationDateTime',
      '/flightOffers/0/lastTicketingDay',
      '/flightOffers/0/travelerPricings/0/fareDetailBySegment',
      '/ticketingAggreement',
    ]);
    // a search-only FlightOffer key is tolerated on an order's offer (and reported as borrowed), but
    // not on the order itself
    expect(undeclaredKeys(root, { ...order, isUpsellOffer: true })).toEqual(['/isUpsellOffer']);
    const borrowed = new Set();
    const upsold = { ...order, flightOffers: [{ ...offer, isUpsellOffer: true }] };
    expect(undeclaredKeys(root, upsold, '', [], borrowed)).toEqual([]);
    expect(sorted([...borrowed])).toEqual(
      sorted([...SEARCH_ONLY_KEYS['order-created.json'], 'isUpsellOffer'])
    );
  });

  it('keeps every trip, ticketing and booking date after the fixture epoch', () => {
    const visit = (node, key, out) => {
      if (Array.isArray(node)) node.forEach((child) => visit(child, key, out));
      else if (isObject(node)) Object.entries(node).forEach(([k, child]) => visit(child, k, out));
      else if (typeof node === 'string' && /^\d{4}-\d{2}-\d{2}(T|$)/.test(node))
        out.push([key, node]);
      return out;
    };
    for (const f of FIXTURES) {
      const dates = visit(load(f), '', []).filter(([key]) => !PERSONAL_DATES.includes(key));
      expect(dates.length, `${f} dates`).toBeGreaterThan(0);
      for (const [key, value] of dates) {
        expect(value >= NOT_BEFORE, `${f} ${key} ${value} is before ${NOT_BEFORE}`).toBe(true);
      }
    }
  });

  it('describes each flight identically wherever it appears', () => {
    const seen = new Map();
    const segmentsIn = (fx) =>
      Array.isArray(fx.data) && fx.data[0].type === 'flight-availability'
        ? fx.data.flatMap((a) => a.segments)
        : offersIn(fx).flatMap(segmentsOf);
    for (const f of FIXTURES) {
      for (const s of segmentsIn(load(f))) {
        const schedule = {
          departure: s.departure,
          arrival: s.arrival,
          aircraft: s.aircraft,
          operating: s.operating,
          duration: s.duration,
          numberOfStops: s.numberOfStops,
          stops: s.stops || [],
        };
        const key = flightKey(s);
        if (!seen.has(key)) seen.set(key, { schedule, f });
        expect(schedule, `${key} in ${f} vs ${seen.get(key).f}`).toEqual(seen.get(key).schedule);
      }
    }
    expect(seen.size).toBeGreaterThan(30);
  });
});

describe('search-roundtrip.json (DEL→BOM→DEL, 2 ADT + 1 CHD + 1 INF, INR)', () => {
  it(
    'validates and is consistent',
    () => {
      const { fx, combined, oneWay, ods } = checkSearch('search-roundtrip.json', {
        slices: 2,
        travelers: FAMILY,
        // AI441 + AI9811 is sold with 2 seats to 3 seated travelers on purpose: the adapters must not
        // show it as "2 seats left" (C-9)
        belowSeated: ['3', '11'],
      });
      expect(ods).toEqual([
        { from: 'DEL', to: 'BOM' },
        { from: 'BOM', to: 'DEL' },
      ]);
      expect(combined.length).toBeGreaterThanOrEqual(6);
      expect(oneWay.length).toBeGreaterThanOrEqual(4);
      expect(fx.meta.oneWayCombinations).toHaveLength(2);
      const types = combined[0].travelerPricings.map((tp) => tp.travelerType);
      expect(types).toEqual(['ADULT', 'ADULT', 'CHILD', 'HELD_INFANT']);

      // variety the filters / facets need
      const carriers = new Set(combined.map((o) => o.validatingAirlineCodes[0]));
      expect(carriers.size).toBeGreaterThanOrEqual(4);
      const connections = new Set(combined.map((o) => o.itineraries[0].segments.length));
      expect(connections.size).toBeGreaterThanOrEqual(2);
      const durations = new Set(combined.map((o) => o.itineraries[0].duration));
      expect(durations.size).toBeGreaterThanOrEqual(3);
      const seats = new Set(combined.map((o) => o.numberOfBookableSeats));
      expect(seats.size).toBeGreaterThanOrEqual(3);
      const cabins = new Set(fdbsOf(combined[4]).map((f) => f.cabin));
      expect(cabins).toEqual(new Set(['BUSINESS']));

      // one technical stop, aircraft / carrier / stop airport all resolvable
      const technical = combined.flatMap(segmentsOf).filter((s) => s.numberOfStops > 0);
      expect(technical.length).toBeGreaterThan(0);
      expect(technical[0].stops[0].iataCode).toBe('JAI');
      expect(fx.dictionaries.locations).toHaveProperty('JAI');
      // a codeshare: marketed by AI, operated by IX, both named
      const codeshare = combined.flatMap(segmentsOf).find((s) => s.number === '9811');
      expect([codeshare.carrierCode, codeshare.operating.carrierCode]).toEqual(['AI', 'IX']);
      expect(fx.dictionaries.carriers.IX).toBe('AIR INDIA EXPRESS');

      // amenities, baggage, bag offers, fare rules, instant ticketing, CO2
      expect(fdbsOf(combined[0]).some((f) => f.amenities && f.amenities.length)).toBe(true);
      expect(fdbsOf(combined[0]).some((f) => f.includedCabinBags)).toBe(true);
      expect(combined[0].price.additionalServices[0].type).toBe('CHECKED_BAGS');
      expect(fdbsOf(combined[0])[0].additionalServices.chargeableCheckedBags.id).toBe('1');
      expect(combined.some((o) => o.fareRules && o.fareRules.rules.length)).toBe(true);
      expect(combined.some((o) => o.instantTicketingRequired)).toBe(true);
      expect(combined.some((o) => o.pricingOptions.refundableFare)).toBe(true);
      for (const s of combined.flatMap(segmentsOf)) {
        expect(s.co2Emissions[0].weightUnit).toBe('KG');
        expect(Number.isInteger(s.co2Emissions[0].weight)).toBe(true);
      }
      // branded fares on the AI offers only
      const ai = combined.find((o) => o.id === '2');
      expect(fdbsOf(ai).every((f) => f.brandedFare === 'ECOVALUE')).toBe(true);
      expect(fdbsOf(ai)[0].brandedFareLabel).toBe('ECO VALUE');
      // child / infant pricing
      const [adt, , chd, inf] = ai.travelerPricings;
      expect(paise(chd.price.base)).toBeLessThan(paise(adt.price.base));
      expect(paise(inf.price.total)).toBeLessThan(paise(chd.price.total));
    },
    SLOW
  );
});

describe('search-oneway-*.json (fan-out path, C-8)', () => {
  /** The one-way offers of the round-trip response reappear, same fare, in the fan-out response. */
  function expectSameFares(fanOut, combinationIndex) {
    const roundtrip = load('search-roundtrip.json');
    const twins = roundtrip.meta.oneWayCombinations[combinationIndex].flightOfferIds.map((id) =>
      roundtrip.data.find((o) => o.id === id)
    );
    const signature = (o) => segmentsOf(o).map(flightKey).join('+');
    for (const twin of twins) {
      const match = fanOut.data.find((o) => signature(o) === signature(twin));
      expect(match, `fan-out twin of round-trip offer ${twin.id}`).toBeTruthy();
      expect(match.price.grandTotal).toBe(twin.price.grandTotal);
      expect(match.travelerPricings.map((tp) => tp.price.total)).toEqual(
        twin.travelerPricings.map((tp) => tp.price.total)
      );
      expect(fdbsOf(match).map((f) => f.fareBasis)).toEqual(fdbsOf(twin).map((f) => f.fareBasis));
      expect(match.numberOfBookableSeats).toBe(twin.numberOfBookableSeats);
      expect(match.lastTicketingDate).toBe(twin.lastTicketingDate);
    }
  }

  it(
    'out: DEL→BOM, same travelers, no oneWay flags',
    () => {
      const { fx, ods, oneWay } = checkSearch('search-oneway-out.json', {
        slices: 1,
        travelers: FAMILY,
        belowSeated: ['3'],
      });
      expect(ods).toEqual([{ from: 'DEL', to: 'BOM' }]);
      expect(oneWay).toHaveLength(0);
      expect(fx.meta.oneWayCombinations).toBeUndefined();
      expect(fx.data.length).toBeGreaterThanOrEqual(5);
      expect(fx.data.some((o) => segmentsOf(o).some((s) => s.numberOfStops > 0))).toBe(true);
      expect(fx.data.some((o) => o.itineraries[0].segments.length === 2)).toBe(true);
      expectSameFares(fx, 0);
    },
    SLOW
  );

  it(
    'in: BOM→DEL on the return date',
    () => {
      const { fx, ods } = checkSearch('search-oneway-in.json', { slices: 1, travelers: FAMILY });
      expect(ods).toEqual([{ from: 'BOM', to: 'DEL' }]);
      expect(fx.data.length).toBeGreaterThanOrEqual(5);
      const out = load('search-oneway-out.json');
      const outDates = new Set(out.data.map((o) => dateOf(segmentsOf(o)[0].departure.at)));
      const inDates = new Set(fx.data.map((o) => dateOf(segmentsOf(o)[0].departure.at)));
      expect(outDates.size).toBe(1);
      expect(inDates.size).toBe(1);
      expect([...inDates][0] > [...outDates][0]).toBe(true);
      // the two fan-out halves are the two slices of the round-trip search
      const roundtrip = load('search-roundtrip.json').data[0];
      expect(roundtrip.itineraries.map((it) => dateOf(it.segments[0].departure.at))).toEqual([
        ...outDates,
        ...inDates,
      ]);
      expectSameFares(fx, 1);
    },
    SLOW
  );
});

describe('search-international.json (DEL→DXB→LHR, 1 ADT, INR)', () => {
  it(
    'validates; one-stop EK offer via DXB, long-haul amenities, business option',
    () => {
      const { fx, combined, ods } = checkSearch('search-international.json', {
        slices: 2,
        travelers: SOLO,
      });
      expect(ods).toEqual([
        { from: 'DEL', to: 'LHR' },
        { from: 'LHR', to: 'DEL' },
      ]);
      const viaDxb = combined.find((o) =>
        o.itineraries[0].segments
          .map((s) => s.arrival.iataCode)
          .join('-')
          .startsWith('DXB-LHR')
      );
      expect(viaDxb).toBeTruthy();
      expect(viaDxb.itineraries[0].segments).toHaveLength(2);
      expect(viaDxb.itineraries[0].segments[0].departure.iataCode).toBe('DEL');
      expect(fx.dictionaries.locations.LHR).toEqual({ cityCode: 'LON', countryCode: 'GB' });
      expect(fx.dictionaries.locations.DXB.countryCode).toBe('AE');
      const amenityTypes = new Set(
        fdbsOf(viaDxb).flatMap((f) => (f.amenities || []).map((a) => a.amenityType))
      );
      expect(amenityTypes).toContain('WIFI');
      expect(amenityTypes).toContain('SEAT');
      const business = combined.find((o) => fdbsOf(o)[0].cabin === 'BUSINESS');
      expect(business).toBeTruthy();
      expect(segmentsOf(business)[0].co2Emissions[0].cabin).toBe('BUSINESS');
      // per-traveler taxes present and consistent (checked in checkOffer); UK APD on the return
      const codes = combined[0].travelerPricings[0].price.taxes.map((t) => t.code);
      expect(codes).toContain('GB');
      expect(codes).toContain('YQ');
      // piece and weight baggage concepts both appear
      const allowances = combined.map((o) => fdbsOf(o)[0].includedCheckedBags);
      expect(allowances.some((b) => b.quantity !== undefined)).toBe(true);
      expect(allowances.some((b) => b.weight !== undefined)).toBe(true);
      // a basic fare with no included bag but a chargeable one
      const basic = combined.find((o) => fdbsOf(o)[0].includedCheckedBags.quantity === 0);
      expect(basic.pricingOptions.includedCheckedBagsOnly).toBe(false);
      expect(fdbsOf(basic)[0].additionalServices.chargeableCheckedBags.quantity).toBe(1);
      // overnight arrivals keep the local date; the clocks really cross three time zones
      const back = viaDxb.itineraries[1].segments;
      expect(dateOf(back[1].arrival.at) > dateOf(back[0].departure.at)).toBe(true);
      const [toDxb, toLhr] = viaDxb.itineraries[0].segments;
      expect(instant(toDxb.arrival.at, 'DXB') - instant(toDxb.departure.at, 'DEL')).toBe(225);
      expect(toDxb.arrival.at.slice(11, 16)).toBe('06:30');
      expect(toDxb.departure.at.slice(11, 16)).toBe('04:15');
      expect(instant(toLhr.arrival.at, 'LHR') - instant(toLhr.departure.at, 'DXB')).toBe(460);
    },
    SLOW
  );
});

describe('search-multicity.json (DEL→BLR→HYD→DEL, 1 ADT)', () => {
  it(
    'validates; three ODs with one-way combinations for each',
    () => {
      const { fx, combined, ods } = checkSearch('search-multicity.json', {
        slices: 3,
        travelers: SOLO,
      });
      expect(ods).toEqual([
        { from: 'DEL', to: 'BLR' },
        { from: 'BLR', to: 'HYD' },
        { from: 'HYD', to: 'DEL' },
      ]);
      expect(fx.meta.oneWayCombinations.map((c) => c.originDestinationId)).toEqual(['1', '2', '3']);
      expect(combined.length).toBeGreaterThanOrEqual(3);
      const dates = combined.map((o) =>
        o.itineraries.map((it) => dateOf(it.segments[0].departure.at))
      );
      expect(dates[0]).toEqual(sorted(dates[0]));
      expect(new Set(dates[0]).size).toBe(3);
      for (const perOffer of dates) expect(perOffer).toEqual(dates[0]);
    },
    SLOW
  );
});

/** Shared checks for a POST /v1/shopping/flight-offers/pricing response. */
function checkPricing(name) {
  const fx = load(name);
  expectEnvelope(name, fx);
  const inc = fx.included;
  expect(sorted(Object.keys(inc))).toEqual([
    'bags',
    'credit-card-fees',
    'detailed-fare-rules',
    'other-services',
  ]);

  expect(fx.data.type).toBe('flight-offers-pricing');
  expect(fx.data.flightOffers).toHaveLength(1);
  const offer = fx.data.flightOffers[0];
  checkOffer(offer, `${name} offer`, { slices: 2, travelers: FAMILY });
  expectDictionaries(fx.dictionaries, segmentsOf(offer), name);
  const ids = travelerIds(offer);
  const segIds = segmentIds(offer);
  const offerIds = fx.data.flightOffers.map((o) => o.id);

  // nothing is selected yet: the bags on the fare details are catalogue entries, not purchases
  expect(offer.price.additionalServices).toBeUndefined();
  expect(offer.price.grandTotal).toBe(offer.price.total);
  expectBagsInCatalogue(offer, inc.bags, name);
  for (const tp of offer.travelerPricings) {
    expect(tp.price.taxes.length).toBeGreaterThan(0);
    expect(tp.price.refundableTaxes).toMatch(/^\d+\.\d{2}$/);
  }
  // warnings point into this very body
  expect(fx.warnings.length).toBeGreaterThan(0);
  for (const w of fx.warnings) {
    expect(w.status).toBe(200);
    expect(pointerGet(fx, w.source.pointer), `${name} warning ${w.code} pointer`).toBeDefined();
  }
  const br = fx.data.bookingRequirements;
  expect(br.emailAddressRequired).toBe(true);
  expect(br.travelerRequirements.map((t) => t.travelerId)).toEqual(ids);
  for (const t of br.travelerRequirements) expect(t.dateOfBirthRequired).toBe(true);
  for (const r of br.threeDomainSecureRequirements) {
    for (const id of r.flightOfferIds) expect(offerIds).toContain(id);
    expect(typeof r.is3dsAuthenticationRequired).toBe('boolean');
  }
  for (const b of Object.values(inc.bags)) {
    for (const id of b.segmentIds) expect(segIds).toContain(id);
    for (const id of b.travelerIds) expect(ids).toContain(id);
    expect(b.price.currencyCode).toBe(offer.price.currency);
    expect(b.price.amount).toMatch(/^\d+\.\d{2}$/);
  }
  for (const s of Object.values(inc['other-services'])) {
    for (const id of s.segmentIds) expect(segIds).toContain(id);
    for (const id of s.travelerIds) expect(ids).toContain(id);
    expect(s.price.currencyCode).toBe(offer.price.currency);
  }
  expect(uniq(Object.values(inc['other-services']).map((s) => s.name))).toBe(true);
  const brands = Object.values(inc['credit-card-fees']).map((f) => f.brand);
  expect(uniq(brands)).toBe(true);
  for (const f of Object.values(inc['credit-card-fees'])) {
    expect(offerIds).toContain(f.flightOfferId);
    expect(f.currency).toBe(offer.price.currency);
    expect(f.amount).toMatch(/^\d+\.\d{2}$/);
  }
  const fareBases = new Set(fdbsOf(offer).map((f) => f.fareBasis));
  const ruled = [];
  for (const r of Object.values(inc['detailed-fare-rules'])) {
    expect(segIds).toContain(r.segmentId);
    expect(fareBases).toContain(r.fareBasis);
    expect(r.fareNotes.descriptions.length).toBeGreaterThan(0);
    ruled.push(r.segmentId);
  }
  expect(ruled, `${name} one detailed fare rule per segment`).toEqual(segIds);
  expect(offer.fareRules.rules.map((r) => r.category)).toContain('REFUND');
  expect(offer.fareRules.rules.map((r) => r.category)).toContain('EXCHANGE');
  return { fx, offer };
}

describe('pricing.json / pricing-price-changed.json', () => {
  it(
    'pricing.json prices search-roundtrip offer 2 unchanged, with requirements and included.*',
    () => {
      const { offer } = checkPricing('pricing.json');
      const search = load('search-roundtrip.json');
      const source = search.data.find((o) => o.id === '2');
      expect(offer.price.grandTotal).toBe(source.price.grandTotal);
      expect(offer.price.billingCurrency).toBe('INR');
      expect(offer.price.fees.map((f) => f.type)).toContain('FORM_OF_PAYMENT');
      expect(flightsOf(offer)).toEqual(flightsOf(source));
      expect(offer.travelerPricings.map((tp) => tp.price)).toMatchObject(
        source.travelerPricings.map((tp) => tp.price)
      );
      expect(fdbsOf(offer).map((f) => [f.fareBasis, f.class, f.brandedFare])).toEqual(
        fdbsOf(source).map((f) => [f.fareBasis, f.class, f.brandedFare])
      );
      expect(offer.lastTicketingDate).toBe(source.lastTicketingDate);
    },
    SLOW
  );

  it(
    'pricing-price-changed.json differs in grandTotal and warns with 37200',
    () => {
      const before = load('pricing.json').data.flightOffers[0];
      const { fx, offer } = checkPricing('pricing-price-changed.json');
      expect(offer.price.grandTotal).not.toBe(before.price.grandTotal);
      expect(paise(offer.price.grandTotal)).toBeGreaterThan(paise(before.price.grandTotal));
      const warning = fx.warnings.find((w) => w.code === 37200);
      expect(warning).toBeTruthy();
      expect(warning.title).toBe('PRICE DISCREPANCY');
      expect(warning.detail).toContain(offer.price.grandTotal);
      expect(warning.detail).toContain(before.price.grandTotal);
      expect(pointerGet(fx, warning.source.pointer)).toBe(offer.price.grandTotal);
      // same flights and travelers, another booking class
      expect(flightsOf(offer)).toEqual(flightsOf(before));
      expect(travelerIds(offer)).toEqual(travelerIds(before));
      expect(fdbsOf(offer)[0].class).not.toBe(fdbsOf(before)[0].class);
      // the catalogue did not move, the fare rules follow the new fare basis
      const { included } = load('pricing.json');
      for (const group of ['bags', 'other-services', 'credit-card-fees']) {
        expect(fx.included[group], group).toEqual(included[group]);
      }
    },
    SLOW
  );
});

describe('upsell.json (branded fares for the AI round trip)', () => {
  it(
    'validates; three families, chargeable mix, combinations reference the offers',
    () => {
      const fx = load('upsell.json');
      expectEnvelope('upsell.json', fx);
      expect(fx.data).toHaveLength(3);
      expect(fx.meta.count).toBe(3);
      const ids = fx.data.map((o) => o.id);
      expect(uniq(ids)).toBe(true);
      const brands = [];
      for (const o of fx.data) {
        checkOffer(o, `upsell offer ${o.id}`, { slices: 2, travelers: FAMILY });
        const f = fdbsOf(o);
        expect(new Set(f.map((x) => x.brandedFare)).size).toBe(1);
        expect(new Set(f.map((x) => x.brandedFareLabel)).size).toBe(1);
        brands.push(f[0].brandedFare);
        expect(f.every((x) => x.amenities && x.amenities.length > 0)).toBe(true);
        for (const a of f.flatMap((x) => x.amenities)) {
          expect(typeof a.isChargeable).toBe('boolean');
          expect(a.description).toBeTruthy();
        }
        for (const x of f) expect(uniq(x.amenities.map((a) => a.code))).toBe(true);
      }
      expectDictionaries(fx.dictionaries, fx.data.flatMap(segmentsOf), 'upsell.json', {
        validating: fx.data.flatMap((o) => o.validatingAirlineCodes),
        currencies: fx.data.map((o) => o.price.currency),
      });
      expect(uniq(brands)).toBe(true);
      const all = fx.data.flatMap((o) => fdbsOf(o).flatMap((f) => f.amenities));
      expect(all.some((a) => a.isChargeable)).toBe(true);
      expect(all.some((a) => !a.isChargeable)).toBe(true);
      // every returned offer is reachable from the offer that was sent in
      const priced = load('pricing.json').data.flightOffers[0];
      const reachable = [];
      for (const combo of fx.meta.oneWayUpselledCombinations) {
        expect(combo.flightOfferId).toBe(priced.id);
        for (const id of combo.upselledFlightOfferIds) expect(ids).toContain(id);
        reachable.push(...combo.upselledFlightOfferIds);
      }
      expect(sorted(reachable)).toEqual(sorted(ids));
      // same flights as the priced offer, prices strictly increasing by tier
      for (const o of fx.data) expect(flightsOf(o)).toEqual(flightsOf(priced));
      const totals = fx.data.map((o) => paise(o.price.grandTotal));
      expect(totals).toEqual(totals.slice().sort((a, b) => a - b));
      expect(uniq(totals)).toBe(true);
      expect(totals[0]).toBe(paise(priced.price.grandTotal));
      expect(fdbsOf(fx.data[0]).map((f) => f.fareBasis)).toEqual(
        fdbsOf(priced).map((f) => f.fareBasis)
      );
      expect(fx.data.filter((o) => o.isUpsellOffer)).toHaveLength(2);
      expect(fx.data[0].isUpsellOffer).toBe(false);
    },
    SLOW
  );
});

describe('availability.json (unpriced DEL→BOM)', () => {
  it(
    'validates; classes, waitlist / on-request, closed segment, dictionaries',
    () => {
      const fx = load('availability.json');
      expectEnvelope('availability.json', fx);
      expect(fx.meta.count).toBe(fx.data.length);
      expect(uniq(fx.data.map((a) => a.id))).toBe(true);
      const segIds = fx.data.flatMap((a) => a.segments.map((s) => s.id));
      expect(uniq(segIds)).toBe(true);
      const classes = [];
      let closedSegments = 0;
      for (const a of fx.data) {
        expect(a.type).toBe('flight-availability');
        expect(a.originDestinationId).toBe('1');
        expect(a.segments[0].departure.iataCode).toBe('DEL');
        expect(a.segments[a.segments.length - 1].arrival.iataCode).toBe('BOM');
        const times = a.segments.map((s) =>
          checkSegment(s, `availability ${a.id} segment ${s.id}`)
        );
        expect(times[times.length - 1].arrival - times[0].departure).toBe(
          minutesOf(a.duration, `availability ${a.id}`)
        );
        for (const [i, s] of a.segments.entries()) {
          if (i > 0) expect(s.departure.iataCode).toBe(a.segments[i - 1].arrival.iataCode);
          if (s.closedStatus) closedSegments += 1;
          else expect(s.availabilityClasses.length).toBeGreaterThan(0);
          for (const c of s.availabilityClasses || []) {
            expect(c.class).toMatch(/^[A-Z]$/);
            expect(c.numberOfBookableSeats).toBeGreaterThanOrEqual(1);
            expect(c.numberOfBookableSeats).toBeLessThanOrEqual(9);
            if (c.tourAllotment) expect(c.tourAllotment.remainingSeats).toBeGreaterThanOrEqual(1);
            classes.push(c);
          }
          expect(uniq((s.availabilityClasses || []).map((c) => c.class))).toBe(true);
        }
      }
      expectDictionaries(
        fx.dictionaries,
        fx.data.flatMap((a) => a.segments),
        'availability.json'
      );
      expect(closedSegments).toBeGreaterThan(0);
      expect(classes.some((c) => c.closedStatus === 'WAITLIST_OPEN')).toBe(true);
      expect(classes.some((c) => c.closedStatus === 'ON_REQUEST')).toBe(true);
      expect(classes.some((c) => c.tourAllotment)).toBe(true);
      expect(fx.data.some((a) => a.segments.length === 2)).toBe(true);
      expect(fx.data.some((a) => a.segments.some((s) => s.numberOfStops === 1))).toBe(true);
    },
    SLOW
  );

  it('re-queries flights of search-oneway-out.json and lists their booking classes', () => {
    const offers = load('search-oneway-out.json').data;
    const booked = new Map(
      offers.flatMap((o) =>
        segmentsOf(o).map((s) => [
          flightKey(s),
          o.travelerPricings[0].fareDetailsBySegment.find((f) => f.segmentId === s.id).class,
        ])
      )
    );
    const segments = load('availability.json').data.flatMap((a) => a.segments);
    for (const s of segments) {
      expect(booked.has(flightKey(s)), `${flightKey(s)} is a searched flight`).toBe(true);
      if (s.closedStatus) continue;
      expect(
        s.availabilityClasses.map((c) => c.class),
        `${flightKey(s)} lists the class the search offer books`
      ).toContain(booked.get(flightKey(s)));
    }
  });
});

/** Shared checks for a FlightOrder envelope `data`; `included` is the catalogue of the same body. */
function checkOrder(order, label, { included } = {}) {
  expect(order.type).toBe('flight-order');
  expect(order.id).toMatch(/^[A-Za-z0-9%=+/]+$/);
  expect(order.flightOffers).toHaveLength(1);
  const [offer] = order.flightOffers;
  const offerIds = order.flightOffers.map((o) => o.id);
  const travelers = order.travelers.map((t) => t.id);
  expect(uniq(travelers)).toBe(true);
  const segIds = order.flightOffers.flatMap(segmentIds);
  checkOffer(offer, `${label} offer ${offer.id}`, { slices: 2, travelers });
  for (const s of segmentsOf(offer)) {
    expect(s.bookingStatus).toBe('CONFIRMED');
    expect(s.segmentType).toBe('ACTIVE');
    expect(s.isFlown).toBe(false);
  }
  if (included) expectBagsInCatalogue(offer, included.bags, label);

  // records: one creation stamp, before the ticketing limit of the fare
  expect(order.associatedRecords.length).toBeGreaterThan(0);
  const created = order.associatedRecords[0].creationDate;
  for (const r of order.associatedRecords) {
    expect(offerIds).toContain(r.flightOfferId);
    expect(r.reference).toMatch(/^[A-Z0-9]{6}$/);
    expect(r.creationDate).toMatch(LOCAL_DATE_TIME);
    expect(r.creationDate).toBe(created);
  }
  expect(uniq(order.associatedRecords.map((r) => r.reference))).toBe(true);
  expect(order.associatedRecords.filter((r) => r.originSystemCode === 'GDS')).toHaveLength(1);
  const airline = order.associatedRecords.find((r) => r.originSystemCode !== 'GDS');
  expect(offer.validatingAirlineCodes).toContain(airline.originSystemCode);
  expect(dateOf(created) <= offer.lastTicketingDate, `${label} booked in time`).toBe(true);

  for (const fop of order.formOfPayments) {
    for (const id of fop.other.flightOfferIds) expect(offerIds).toContain(id);
  }
  for (const r of order.remarks.general) {
    for (const id of r.flightOfferIds || []) expect(offerIds).toContain(id);
    for (const id of r.travelerIds || []) expect(travelers).toContain(id);
  }
  for (const r of order.remarks.airline || []) {
    for (const id of r.travelerIds || []) expect(travelers).toContain(id);
    expect(segmentsOf(offer).map((s) => s.carrierCode)).toContain(r.airlineCode);
  }

  // travelers: age band of the priced traveler type on every travel day, valid documents
  const departures = segmentsOf(offer).map((s) => dateOf(s.departure.at));
  for (const t of order.travelers) {
    expect(t.dateOfBirth).toMatch(DATE);
    const { travelerType } = offer.travelerPricings.find((tp) => tp.travelerId === t.id);
    const [min, max] = AGE_BAND[travelerType];
    const ages = [departures[0], departures[departures.length - 1]].map((d) =>
      ageOn(t.dateOfBirth, d)
    );
    expect(
      ages[0],
      `${label} traveler ${t.id} ${travelerType} at departure`
    ).toBeGreaterThanOrEqual(min);
    expect(ages[1], `${label} traveler ${t.id} ${travelerType} at return`).toBeLessThan(max);
    for (const d of t.documents || []) {
      expect(d.expiryDate).toMatch(DATE);
      expect(d.issuanceCountry).toMatch(/^[A-Z]{2}$/);
      expect(d.issuanceDate, `${label} document issuance date`).toMatch(DATE);
      expect(d.issuanceDate > t.dateOfBirth, `${label} document issued after birth`).toBe(true);
      expect(d.issuanceDate < dateOf(created), `${label} document issued before booking`).toBe(
        true
      );
      expect(d.issuanceDate < d.expiryDate, `${label} document expires after issuance`).toBe(true);
      expect(
        d.expiryDate > departures[departures.length - 1],
        `${label} document valid for the trip`
      ).toBe(true);
    }
  }
  expect(uniq(order.travelers.flatMap((t) => (t.documents || []).map((d) => d.number)))).toBe(true);

  // contacts: the lead traveler is the STANDARD contact, also given to the airline
  const lead = order.travelers[0];
  expect(lead.contact.emailAddress).toContain('@');
  expect(lead.contact.phones[0].countryCallingCode).toBe('91');
  expect(order.contacts.map((c) => c.purpose)).toEqual(['STANDARD', 'INVOICE']);
  const [standard, invoice] = order.contacts;
  expect(standard.emailAddress).toBe(lead.contact.emailAddress);
  expect(standard.phones).toEqual(lead.contact.phones);
  expect(standard.addresseeName).toEqual(lead.name);
  expect(invoice.companyName).toBeTruthy();
  expect(order.remarks.general.find((r) => r.subType === 'INVOICE').text).toContain(
    invoice.companyName
  );
  const { countryCallingCode, number } = lead.contact.phones[0];
  expect(order.remarks.airline[0].text).toContain(`${countryCallingCode}${number}`);

  // ticketing agreement: whole days after the booking, at local midnight, within the fare's limit
  const agreement = order.ticketingAgreement;
  expect(agreement.option).toMatch(/^(CONFIRM|DELAY_TO_QUEUE|DELAY_TO_CANCEL)$/);
  expect(agreement.segmentIds).toEqual(segIds);
  expect(agreement.delay).toMatch(/^[1-9]\d*D$/);
  expect(agreement.dateTime).toMatch(LOCAL_DATE_TIME);
  expect(agreement.dateTime.slice(11, 19)).toBe('00:00:00');
  expect(dateOf(agreement.dateTime)).toBe(addDays(dateOf(created), parseInt(agreement.delay, 10)));
  expect(dateOf(agreement.dateTime) <= offer.lastTicketingDate, `${label} hold in time`).toBe(true);

  for (const t of order.tickets || []) {
    expect(travelers).toContain(t.travelerId);
    for (const id of t.segmentIds) expect(segIds).toContain(id);
  }
  return { offerIds, travelers, segIds, offer };
}

function expectFullyTicketed(order, label) {
  const travelers = order.travelers.map((t) => t.id);
  const segIds = order.flightOffers.flatMap(segmentIds);
  expect(order.tickets.length).toBeGreaterThan(0);
  for (const t of order.tickets) {
    expect(t.documentType).toBe('ETICKET');
    expect(t.documentStatus).toBe('ISSUED');
    expect(t.documentNumber).toMatch(/^\d{13}$/);
  }
  expect(uniq(order.tickets.map((t) => t.documentNumber))).toBe(true);
  // one validating airline, one ticket stock
  expect(new Set(order.tickets.map((t) => t.documentNumber.slice(0, 3))).size).toBe(1);
  for (const id of travelers) {
    const covered = order.tickets.filter((t) => t.travelerId === id).flatMap((t) => t.segmentIds);
    expect(covered, `${label} traveler ${id} ticketed once on every segment`).toEqual(segIds);
  }
}

/** A body that describes the order created by order-created.json describes the same order. */
function expectSameOrder(order, label) {
  const created = load('order-created.json').data;
  expect(order.id, `${label} id`).toBe(created.id);
  for (const key of [
    'travelers',
    'contacts',
    'associatedRecords',
    'remarks',
    'formOfPayments',
    'ticketingAgreement',
    'queuingOfficeId',
    'ownerOfficeId',
  ]) {
    expect(order[key], `${label} ${key}`).toEqual(created[key]);
  }
  const offer = { ...order.flightOffers[0] };
  delete offer.fareRules;
  expect(offer, `${label} flight offer`).toEqual(created.flightOffers[0]);
}

describe('flight orders', () => {
  it(
    'order-created.json: 201 body with hold agreement, CASH FOP, contacts and remarks',
    () => {
      const fx = load('order-created.json');
      expectEnvelope('order-created.json', fx);
      const { offer } = checkOrder(fx.data, 'order-created');
      expectDictionaries(fx.dictionaries, segmentsOf(offer), 'order-created');
      expect(fx.data.tickets).toBeUndefined();
      expect(fx.data.ticketingAgreement.option).toBe('DELAY_TO_CANCEL');
      expect(fx.data.ticketingAgreement.delay).toMatch(/^\d+D$/);
      expect(fx.data.formOfPayments).toEqual([
        { other: { method: 'CASH', flightOfferIds: ['1'] } },
      ]);
      expect(fx.data.remarks.general.some((r) => r.subType === 'INVOICE')).toBe(true);
      expect(fx.data.travelers.map((t) => t.gender)).toEqual(['MALE', 'FEMALE', 'MALE', 'FEMALE']);
      expect(fx.data.travelers[0].documents[0].documentType).toBe('PASSPORT');
      expect(fx.data.travelers[0].emergencyContact.countryCode).toBe('IN');
      expect(offer.travelerPricings.map((tp) => tp.travelerType)).toEqual([
        'ADULT',
        'ADULT',
        'CHILD',
        'HELD_INFANT',
      ]);
      // the priced offer is booked verbatim (BACKEND-MAPPING §2.7): only the fare rules stay behind
      // and the segments gain their booking state
      const priced = load('pricing.json').data.flightOffers[0];
      delete priced.fareRules;
      const booked = JSON.parse(JSON.stringify(offer));
      for (const s of segmentsOf(booked)) {
        delete s.bookingStatus;
        delete s.segmentType;
        delete s.isFlown;
      }
      expect(booked).toEqual(priced);
    },
    SLOW
  );

  it(
    'order-held.json: management GET of a queued hold, no tickets, included bags',
    () => {
      const fx = load('order-held.json');
      expectEnvelope('order-held.json', fx);
      const { offer, segIds, travelers } = checkOrder(fx.data, 'order-held', {
        included: fx.included,
      });
      expectDictionaries(fx.dictionaries, segmentsOf(offer), 'order-held');
      for (const b of Object.values(fx.included.bags)) {
        for (const id of b.segmentIds) expect(segIds).toContain(id);
        for (const id of b.travelerIds) expect(travelers).toContain(id);
        expect(b.price.currencyCode).toBe(offer.price.currency);
      }
      expect(fx.data.tickets).toBeUndefined();
      expect(fx.data.ticketingAgreement.option).toBe('DELAY_TO_QUEUE');
      expect(fx.data.ticketingAgreement.dateTime).toMatch(LOCAL_DATE_TIME);
      const [automated] = fx.data.automatedProcess;
      expect(automated.code).toBe('DELAYED');
      expect(automated.queue.number).toBeTruthy();
      expect(automated.delay).toBe(fx.data.ticketingAgreement.delay);
      expect(automated.officeId).toBe(fx.data.queuingOfficeId);
      // another order of the same family for the same flights
      const created = load('order-created.json').data;
      expect(fx.data.id).not.toBe(created.id);
      for (const r of fx.data.associatedRecords) {
        expect(created.associatedRecords.map((c) => c.reference)).not.toContain(r.reference);
      }
      expect(fx.data.travelers).toEqual(created.travelers);
      expect(fx.data.flightOffers).toEqual(created.flightOffers);
    },
    SLOW
  );

  it(
    'order-ticketed.json: tickets per traveler and segment, refund / rebook rules',
    () => {
      const fx = load('order-ticketed.json');
      expectEnvelope('order-ticketed.json', fx);
      const { offer, segIds } = checkOrder(fx.data, 'order-ticketed');
      expectDictionaries(fx.dictionaries, segmentsOf(offer), 'order-ticketed');
      expectFullyTicketed(fx.data, 'order-ticketed');
      expectSameOrder(fx.data, 'order-ticketed');
      const { rules } = offer.fareRules;
      const refund = rules.find((r) => r.category === 'REFUND');
      const rebook = rules.find((r) => r.category === 'EXCHANGE');
      expect(rebook.rebookConditions.reshopValidatingAirlineCodes).toEqual(
        offer.validatingAirlineCodes
      );
      for (const r of [refund, rebook]) {
        for (const id of r.applicability.travelerIds) {
          expect(fx.data.travelers.map((t) => t.id)).toContain(id);
        }
        expect(r.applicability.segmentIds).toEqual(segIds);
      }

      // TicketRefund, for the travelers the rule names (management spec):
      //   FARE PAID − FARE USED = FARE REFUND
      //   total refund = refunded fare + refunded taxes − penalties
      const preview = refund.refundingPreview;
      const amount = (field) => paise(preview[field].amount);
      const named = offer.travelerPricings.filter((tp) =>
        refund.applicability.travelerIds.includes(tp.travelerId)
      );
      expect(named.length).toBeGreaterThan(0);
      for (const field of [
        'farePaid',
        'fareUsed',
        'fareRefund',
        'totalTax',
        'cancellationPenalty',
        'totalRefund',
      ]) {
        expect(preview[field].currencyCode, field).toBe(offer.price.currency);
        expect(preview[field].amount, field).toMatch(/^\d+\.\d{2}$/);
      }
      expect(amount('farePaid')).toBe(sum(named.map((tp) => paise(tp.price.base))));
      expect(amount('totalTax')).toBe(sum(named.map((tp) => taxesOf(tp.price))));
      expect(amount('fareUsed')).toBe(0);
      expect(amount('fareRefund')).toBe(amount('farePaid') - amount('fareUsed'));
      // "INR 3500 PER PASSENGER"
      expect(amount('cancellationPenalty')).toBe(named.length * paise(refund.maxPenaltyAmount));
      const refundableTaxes = sum(named.map((tp) => paise(tp.price.refundableTaxes)));
      expect(amount('totalRefund')).toBe(
        amount('fareRefund') + refundableTaxes - amount('cancellationPenalty')
      );
      expect(amount('totalRefund')).toBeGreaterThan(0);
      expect(preview.paymentDetails.map((p) => p.other.method)).toEqual(
        fx.data.formOfPayments.map((p) => p.other.method)
      );
    },
    SLOW
  );

  it(
    'order-by-reference.json: data is an array of orders found by PNR',
    () => {
      const fx = load('order-by-reference.json');
      expectEnvelope('order-by-reference.json', fx);
      expect(Array.isArray(fx.data)).toBe(true);
      expect(fx.data).toHaveLength(1);
      const { offer } = checkOrder(fx.data[0], 'order-by-reference');
      expectDictionaries(fx.dictionaries, segmentsOf(offer), 'order-by-reference');
      expectFullyTicketed(fx.data[0], 'order-by-reference');
      expectSameOrder(fx.data[0], 'order-by-reference');
      expect(fx.data[0].tickets).toEqual(load('order-ticketed.json').data.tickets);
      const pnr = fx.data[0].associatedRecords.find((r) => r.originSystemCode === 'GDS').reference;
      const self = new URL(fx.meta.links.self);
      expect(self.pathname).toBe('/v1/booking/flight-orders/by-reference');
      expect(Object.fromEntries(self.searchParams)).toEqual({
        reference: pnr,
        originSystemCode: 'GDS',
      });
      expect(fx.meta.count).toBe(1);
    },
    SLOW
  );

  it(
    'issuance.json: the order returned by POST …/issuance is fully ticketed',
    () => {
      const fx = load('issuance.json');
      expectEnvelope('issuance.json', fx);
      const { offer } = checkOrder(fx.data, 'issuance');
      expectDictionaries(fx.dictionaries, segmentsOf(offer), 'issuance');
      expectFullyTicketed(fx.data, 'issuance');
      expectSameOrder(fx.data, 'issuance');
      expect(fx.data.tickets).toEqual(load('order-ticketed.json').data.tickets);
      expect(fx.data.formOfPayments[0].other.method).toBe('CASH');
    },
    SLOW
  );
});

describe('errors/*.json (Issue bodies)', () => {
  /** `code → title` of the table in a response description of the spec. */
  function documentedIssues(operation) {
    const rows = responseOf(operation).description.matchAll(/^\s*(\d+)\s*\|\s*(.+?)\s*$/gm);
    return new Map([...rows].map(([, code, title]) => [Number(code), title]));
  }

  it('each file validates as { errors: Issue[] } with the code in its name', () => {
    for (const [file, operation] of Object.entries(ERROR_FIXTURES)) {
      const [specName, , , status] = operation;
      const fx = load(`errors/${file}`);
      const definition = refName(responseOf(operation).schema.$ref);
      expect(definition).toBe(`Error_${status}`);
      expectMatches(specName, definition, fx, `errors/${file}`);
      expect(fx.errors).toHaveLength(1);
      const issue = fx.errors[0];
      expect(file.startsWith(`${issue.code}-`)).toBe(true);
      expect(Number.isInteger(issue.code)).toBe(true);
      expect(issue.status).toBe(Number(status));
      expect(issue.title).toMatch(/^[A-Z0-9 /-]+$/);
      expect(issue.detail.length).toBeGreaterThan(10);
      if (issue.source) {
        expect(Object.keys(issue.source)).toHaveLength(1);
        if (issue.source.pointer) expect(issue.source.pointer).toMatch(/^(\/[A-Za-z0-9]+)+$/);
      }
    }
    const codes = Object.keys(ERROR_FIXTURES).map((f) => Number(f.split('-')[0]));
    expect(codes.sort((a, b) => a - b)).toEqual(
      [37200, 34651, 34107, 4926, 2668, 39397, 2552, 477, 9112, 36870].sort((a, b) => a - b)
    );
  });

  it('carries the code and the title its operation documents', () => {
    for (const [file, operation] of Object.entries(ERROR_FIXTURES)) {
      const [issue] = load(`errors/${file}`).errors;
      const documented = documentedIssues(operation);
      expect(documented.size, `${file}: codes documented by ${operation[0]}`).toBeGreaterThan(0);
      expect(documented.get(issue.code), `${file}: ${issue.code} in ${operation[0]}`).toBe(
        issue.title
      );
    }
  });

  it('quotes the data of the fixtures the error belongs with', () => {
    const issueOf = (file) => load(`errors/${file}`).errors[0];
    const priced = load('pricing.json').data.flightOffers[0];
    const repriced = load('pricing-price-changed.json');
    const order = load('order-created.json').data;

    // booking the priced offer after the fare moved: the same figures as the re-pricing warning
    const discrepancy = issueOf('37200-price-discrepancy.json');
    expect(discrepancy.detail).toBe(repriced.warnings.find((w) => w.code === 37200).detail);
    expect(discrepancy.detail).toContain(`request (${priced.price.grandTotal})`);
    expect(discrepancy.detail).toContain(`(${repriced.data.flightOffers[0].price.grandTotal})`);
    expect(pointerGet({ data: order }, discrepancy.source.pointer)).toBe(priced.price.grandTotal);

    const fare = issueOf('34107-not-applicable-fare.json');
    expect(fare.detail).toContain(pointerGet({ data: order }, fare.source.pointer));
    expect(pointerGet({ data: order }, fare.source.pointer)).toBe(fdbsOf(priced)[0].fareBasis);

    const sell = issueOf('34651-segment-sell-failure.json');
    expect(pointerGet({ data: order }, sell.source.pointer)).toBe(
      segmentsOf(order.flightOffers[0])[0]
    );

    const pnr = order.associatedRecords.find((r) => r.originSystemCode === 'GDS').reference;
    expect(issueOf('2552-simultaneous-update.json').detail).toContain(pnr);
    // "not found" names a locator no order fixture holds
    const unknown = issueOf('4926-invalid-data-received.json');
    expect(unknown.source).toEqual({ parameter: 'reference' });
    const locators = [order, load('order-held.json').data].flatMap((o) =>
      o.associatedRecords.map((r) => r.reference)
    );
    for (const locator of locators) expect(unknown.detail).not.toContain(locator);

    // a pointer into the travelers of a booking / pricing request
    expect(issueOf('477-invalid-format.json').source.pointer).toBe(
      '/data/travelers/1/documents/0/expiryDate'
    );
    expect(pointerGet({ data: order }, '/data/travelers/1/documents/0/expiryDate')).toMatch(DATE);
  });
});
