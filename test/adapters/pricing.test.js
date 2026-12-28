// Tests for src/adapters/amadeus/pricing.js (docs/BACKEND-MAPPING.md §2.3 `offers.reprice` /
// `offers.combine`, §2.4, §3.5 – 3.7, §3.10, §3.11, C-3, C-21 … C-26): the pricing request and its
// renumbering map, travelers / contacts / documents on the wire (validated against the Amadeus
// Traveler and pricing definitions), the priced response with its change diff, booking requirements,
// the ancillary catalogue, `toAdditionalServices` and `combineOffers`. Pure functions over the JSON
// fixtures: no network, no DOM, no clock, no timers; money is compared as decimal strings, never as
// floats, and inputs are snapshotted so a mutation shows.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  toPricingRequest,
  toTravelers,
  toContact,
  toIdentityDocument,
  fromIdentityDocument,
  fromPricingResponse,
  fromBookingRequirements,
  fromBags,
  fromOtherServices,
  fromCreditCardFees,
  fromDetailedFareRules,
  toAdditionalServices,
  toAssociatedAdultIds,
  combineOffers,
} from '../../src/adapters/amadeus/pricing.js';
import { fromFlightOffer } from '../../src/adapters/amadeus/search.js';
import { ValidationError } from '../../src/errors/index.js';
import { expectValid } from '../helpers/swagger.js';

const PRICING = 'FlightOffersPrice';
const ORDERS = 'FlightCreateOrders';
// Each validateAgainst() compiles the (large) spec; give the schema checks room.
const SLOW = { timeout: 60_000 };

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, '../../src/mock/fixtures/amadeus');
const load = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const pricingFx = load('pricing.json');
const changedFx = load('pricing-price-changed.json');
const roundtripFx = load('search-roundtrip.json');
const onewayOutFx = load('search-oneway-out.json');
const onewayInFx = load('search-oneway-in.json');

const PRICED = pricingFx.data.flightOffers[0];
const REPRICED = changedFx.data.flightOffers[0];
const ROUNDTRIP_2 = roundtripFx.data.find((o) => o.id === '2');
const ROUNDTRIP_3 = roundtripFx.data.find((o) => o.id === '3');
const OUT_2 = onewayOutFx.data.find((o) => o.id === '2');
const IN_3 = onewayInFx.data.find((o) => o.id === '3');

const CTX = { sessionId: 's1' };
const snapshot = (v) => JSON.stringify(v);
const segmentIds = (offer) => offer.itineraries.flatMap((it) => it.segments.map((s) => s.id));
const fdbsOf = (offer, travelerId) =>
  offer.travelerPricings.find((tp) => tp.travelerId === travelerId).fareDetailsBySegment;

/**
 * Amadeus `departure.at` / `arrival.at` are local wall‑clock strings although the schema says
 * `format: date-time` (C‑1); ajv‑formats enforces RFC 3339, so structural checks run on a copy with the
 * timestamps pinned to `Z`. Nothing else is touched.
 */
function rfc(offer) {
  const at = (v) => (typeof v === 'string' && /T\d{2}:\d{2}:\d{2}$/.test(v) ? `${v}Z` : v);
  const out = {
    ...offer,
    itineraries: offer.itineraries.map((it) => ({
      ...it,
      segments: it.segments.map((s) => ({
        ...s,
        departure: { ...s.departure, at: at(s.departure.at) },
        arrival: { ...s.arrival, at: at(s.arrival.at) },
      })),
    })),
  };
  if (out.lastTicketingDateTime) out.lastTicketingDateTime = at(out.lastTicketingDateTime);
  return out;
}

const withRfcOffers = (data) => ({ ...data, flightOffers: data.flightOffers.map(rfc) });

// ── traveler capture inputs ─────────────────────────────────────────────────────────────────────

const CONTACT = {
  email: 'lead@example.com',
  phone: { countryCode: '+91', number: '98765 43210', type: 'mobile' },
  address: {
    line1: '12 MG Road',
    line2: 'Flat 4B',
    city: 'Bengalūru',
    state: 'Karnataka',
    postalCode: '560001',
    countryCode: 'in',
  },
  emergency: { name: 'Ravi Kumár', phone: { countryCode: '+91', number: '91234-56789' } },
  gst: {
    number: '29ABCDE1234F1Z5',
    company: 'Acme Travels Pvt Ltd',
    address: '7 Residency Rd, Bengaluru',
  },
  company: 'Acme',
  language: 'EN',
};

const TRAVELERS = [
  {
    type: 'ADT',
    title: 'Mr',
    firstName: 'Arjun',
    middleName: 'K',
    lastName: 'Sharma',
    gender: 'M',
    dob: '1988-02-14',
    nationality: 'in',
    documents: [
      {
        type: 'passport',
        number: 'Z1234567',
        issuingCountry: 'IN',
        expiry: '2031-05-01',
        issueDate: '2021-05-02',
        issuanceLocation: 'Bengaluru',
      },
      {
        type: 'visa',
        number: 'V998877',
        issuingCountry: 'US',
        expiry: '2027-01-01',
        validityCountry: 'us',
      },
      { type: 'driving_licence', number: 'DL1', issuingCountry: 'IN', expiry: '2030-01-01' },
    ],
    knownTravelerNumber: 'KTN123',
    loyalty: [{ airline: 'ai', number: '12345' }],
    mealPref: 'VGML',
  },
  {
    id: 'tp_9',
    type: 'ADT',
    firstName: 'Priya',
    lastName: 'Sharma',
    gender: 'F',
    dob: '1990-07-30',
    email: 'priya@example.com',
    phone: { countryCode: '1', number: '(415) 555-0101' },
    redressNumber: 'RD777',
  },
  { type: 'CHD', firstName: 'Ira', lastName: 'Sharma', gender: 'F', dob: '2018-03-03' },
  {
    type: 'INF',
    firstName: 'Vir',
    lastName: 'Sharma',
    gender: 'M',
    dob: '2025-06-06',
    associatedAdultId: '1',
  },
];

const SLOTS = [
  { id: '1', type: 'ADT', index: 0 },
  { id: '2', type: 'ADT', index: 1, travelerId: 'tp_9' },
  { id: '3', type: 'CHD', index: 2 },
  { id: '4', type: 'INF', index: 3 },
];

// ── toPricingRequest ────────────────────────────────────────────────────────────────────────────

describe('toPricingRequest', () => {
  it(
    'builds a single-offer body with the offer ids kept, validates against FlightOfferPricingIn',
    SLOW,
    () => {
      const before = snapshot(ROUNDTRIP_2);
      const { body, query, map } = toPricingRequest([ROUNDTRIP_2]);
      expect(body.data.type).toBe('flight-offers-pricing');
      expect(body.data.flightOffers).toHaveLength(1);
      expect(body.data.flightOffers[0]).not.toBe(ROUNDTRIP_2);
      expect(body.data.flightOffers[0].id).toBe('2');
      expect(segmentIds(body.data.flightOffers[0])).toEqual(['2', '11']);
      expect(body.data.additionalInformation).toEqual({ fareRules: true });
      expect(body.data.travelers).toBeUndefined();
      expect(body.data.payments).toBeUndefined();
      expect(query).toEqual({ forceClass: true });
      expect(map.offers).toEqual({ 2: { index: 0, id: '2' } });
      expect(map.segments['11']).toEqual({ index: 0, offerId: '2', id: '11' });
      expect(snapshot(ROUNDTRIP_2)).toBe(before);
      expectValid(PRICING, 'FlightOfferPricingIn', withRfcOffers(body.data));
    }
  );

  it(
    'renumbers two one-way offers (offers 1..n, segments unique, fareDetails remapped) and validates',
    SLOW,
    () => {
      const { body, map } = toPricingRequest([OUT_2, IN_3]);
      const [first, second] = body.data.flightOffers;
      expect([first.id, second.id]).toEqual(['1', '2']);
      expect(segmentIds(first)).toEqual(['1']);
      expect(segmentIds(second)).toEqual(['2']);
      for (const tp of second.travelerPricings) {
        expect(tp.fareDetailsBySegment.map((f) => f.segmentId)).toEqual(['2']);
      }
      expect(map.offers).toEqual({ 1: { index: 0, id: '2' }, 2: { index: 1, id: '3' } });
      expect(map.byIndex[1]).toEqual({ id: '2', segments: { 3: '2' } });
      expect(map.segments['2']).toEqual({ index: 1, offerId: '2', id: '3' });
      expect(OUT_2.id).toBe('2');
      expect(IN_3.id).toBe('3');
      expectValid(PRICING, 'FlightOfferPricingIn', withRfcOffers(body.data));
    }
  );

  it('renumbers offers whose ids are distinct but whose segment ids collide', () => {
    const { body } = toPricingRequest([ROUNDTRIP_2, ROUNDTRIP_3]);
    expect(body.data.flightOffers.map((o) => o.id)).toEqual(['1', '2']);
    expect(body.data.flightOffers.flatMap(segmentIds)).toEqual(['1', '2', '3', '4', '5']);
  });

  it('maps travelers, payments, include aliases, fareRules and forceClass options', SLOW, () => {
    const { body, query } = toPricingRequest([OUT_2, IN_3], {
      travelers: TRAVELERS,
      contact: CONTACT,
      slots: SLOTS,
      payments: [
        { brand: 'amex', bin: '3774 00' },
        { brand: 'VISA', binNumber: 411111 },
      ],
      include: ['bags', 'otherServices', 'fare_rules'],
      fareRules: false,
      forceClass: false,
    });
    expect(body.data.travelers).toHaveLength(4);
    expect(body.data.travelers.map((t) => t.id)).toEqual(['1', '2', '3', '4']);
    expect(body.data.travelers[0].name.firstName).toBe('Arjun');
    expect(body.data.payments).toEqual([
      { brand: 'AMERICAN_EXPRESS', binNumber: 377400, flightOfferIds: ['1', '2'] },
      { brand: 'VISA', binNumber: 411111, flightOfferIds: ['1', '2'] },
    ]);
    expect(body.data.additionalInformation).toEqual({ fareRules: false });
    expect(query).toEqual({
      forceClass: false,
      include: ['credit-card-fees', 'bags', 'other-services', 'detailed-fare-rules'],
    });
    expectValid(PRICING, 'FlightOfferPricingIn', withRfcOffers(body.data));
  });

  it('accepts a csv include string and Amadeus-shaped travelers as given', () => {
    const amadeusTravelers = [{ id: '1', name: { firstName: 'A', lastName: 'B' } }];
    const { body, query } = toPricingRequest(ROUNDTRIP_2, {
      travelers: amadeusTravelers,
      include: 'detailed-fare-rules,bags',
    });
    expect(body.data.travelers).toEqual(amadeusTravelers);
    expect(body.data.travelers[0]).not.toBe(amadeusTravelers[0]);
    expect(query.include).toEqual(['bags', 'detailed-fare-rules']);
  });

  it('translates payment flightOfferIds (SDK-scoped, original wire ids) through the renumbering map', () => {
    const { body } = toPricingRequest([ROUNDTRIP_2, ROUNDTRIP_3], {
      payments: [{ brand: 'mastercard', flightOfferIds: ['s1:3'] }],
    });
    expect(body.data.payments).toEqual([{ brand: 'MASTERCARD', flightOfferIds: ['2'] }]);
  });

  it('accepts Offer objects through their raw payload', () => {
    const offer = fromFlightOffer(ROUNDTRIP_2, { ...CTX, dictionaries: roundtripFx.dictionaries });
    const { body } = toPricingRequest([offer]);
    expect(body.data.flightOffers[0].id).toBe('2');
    expect(body.data.flightOffers[0].travelerPricings).toHaveLength(4);
  });

  it('rejects no offer and more than six offers with a ValidationError', () => {
    expect(() => toPricingRequest([])).toThrow(ValidationError);
    expect(() => toPricingRequest(undefined)).toThrow(ValidationError);
    const seven = Array.from({ length: 7 }, () => ROUNDTRIP_2);
    let error;
    try {
      toPricingRequest(seven);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0]).toMatchObject({ path: 'offers', code: 'too_many' });
  });
});

// ── toTravelers / toContact / documents ─────────────────────────────────────────────────────────

describe('toTravelers', () => {
  it(
    'maps the family to Amadeus travelers that validate against the pricing Traveler definition',
    SLOW,
    () => {
      const before = snapshot(TRAVELERS);
      const out = toTravelers(TRAVELERS, CONTACT, SLOTS, {
        countryFor: (dial) => (dial === '+91' ? 'IN' : undefined),
      });
      expect(snapshot(TRAVELERS)).toBe(before);
      expect(out.map((t) => t.id)).toEqual(['1', '2', '3', '4']);
      const [lead, second, child, infant] = out;

      expect(lead.dateOfBirth).toBe('1988-02-14');
      expect(lead.gender).toBe('MALE');
      expect(lead.name).toEqual({ firstName: 'Arjun', lastName: 'Sharma', middleName: 'K' });
      expect(lead.title).toBeUndefined();
      expect(lead.mealPref).toBeUndefined();
      expect(lead.documents).toHaveLength(3);
      expect(lead.documents[0]).toEqual({
        documentType: 'PASSPORT',
        number: 'Z1234567',
        issuanceDate: '2021-05-02',
        expiryDate: '2031-05-01',
        issuanceCountry: 'IN',
        issuanceLocation: 'Bengaluru',
        nationality: 'IN',
        holder: true,
      });
      expect(lead.documents[1]).toMatchObject({ documentType: 'VISA', validityCountry: 'US' });
      expect(lead.documents[2]).toEqual({
        documentType: 'KNOWN_TRAVELER',
        number: 'KTN123',
        holder: true,
      });
      expect(lead.contact.emailAddress).toBe('lead@example.com');
      expect(lead.contact.phones).toEqual([
        { deviceType: 'MOBILE', countryCallingCode: '91', number: '9876543210' },
      ]);
      expect(lead.contact.address).toEqual({
        lines: ['12 MG Road', 'Flat 4B'],
        postalCode: '560001',
        cityName: 'Bengaluru',
        stateName: 'Karnataka',
        countryCode: 'IN',
      });
      expect(lead.emergencyContact).toEqual({
        addresseeName: 'Ravi Kumar',
        countryCode: 'IN',
        number: '9123456789',
      });
      expect(lead.loyaltyPrograms).toEqual([{ programOwner: 'AI', id: '12345' }]);

      expect(second.gender).toBe('FEMALE');
      expect(second.contact).toEqual({
        emailAddress: 'priya@example.com',
        phones: [{ deviceType: 'MOBILE', countryCallingCode: '+1', number: '4155550101' }],
      });
      expect(second.emergencyContact).toBeUndefined();
      expect(second.documents).toEqual([
        { documentType: 'REDRESS', number: 'RD777', holder: true },
      ]);

      expect(child.contact).toBeUndefined();
      expect(child.documents).toBeUndefined();
      // The pricing Traveler has no associatedAdultId: the link is on travelerPricings[] alone.
      expect(infant).toEqual({
        id: '4',
        dateOfBirth: '2025-06-06',
        gender: 'MALE',
        name: { firstName: 'Vir', lastName: 'Sharma' },
      });
      expect(out.some((t) => 'associatedAdultId' in t)).toBe(false);
      expect(toAssociatedAdultIds(TRAVELERS, SLOTS)).toEqual({ 4: '1' });

      for (const t of out) expectValid(PRICING, 'Traveler', t);
    }
  );

  it(
    'maps gender X to UNSPECIFIED / UNDISCLOSED, which the orders Traveler definition accepts',
    SLOW,
    () => {
      const [x, undisclosed] = toTravelers([
        { type: 'ADT', firstName: 'Sam', lastName: 'Lee', gender: 'X', dob: '1990-01-01' },
        {
          type: 'ADT',
          firstName: 'Kim',
          lastName: 'Lee',
          gender: 'X',
          genderDetail: 'undisclosed',
          dob: '1991-01-01',
        },
      ]);
      expect(x.gender).toBe('UNSPECIFIED');
      expect(undisclosed.gender).toBe('UNDISCLOSED');
      expect([x.id, undisclosed.id]).toEqual(['1', '2']);
      expectValid(ORDERS, 'Traveler', x);
      expectValid(ORDERS, 'Traveler', undisclosed);
    }
  );

  it('prefers slotId, then the slot naming the traveler, then order + type, then the position', () => {
    const out = toTravelers(
      [
        { slotId: '7', type: 'ADT', firstName: 'A', lastName: 'A' },
        { id: 'tp_9', type: 'ADT', firstName: 'B', lastName: 'B' },
        { type: 'CHD', firstName: 'C', lastName: 'C' },
        { type: 'ADT', firstName: 'D', lastName: 'D' },
      ],
      undefined,
      [
        { id: '1', type: 'ADT', index: 0 },
        { id: '2', type: 'ADT', index: 1, travelerId: 'tp_9' },
        { id: '3', type: 'CHD', index: 2 },
      ]
    );
    expect(out.map((t) => t.id)).toEqual(['7', '2', '3', '1']);
    expect(toTravelers([{ type: 'ADT', firstName: 'E', lastName: 'E' }])[0].id).toBe('1');
  });

  it('gives the emergency contact an ISO country from the address when no dial lookup is given', () => {
    const [lead] = toTravelers(TRAVELERS.slice(0, 1), CONTACT, SLOTS);
    expect(lead.emergencyContact.countryCode).toBe('IN');
    const [other] = toTravelers(TRAVELERS.slice(0, 1), {
      ...CONTACT,
      address: undefined,
      emergency: { name: 'Jo', phone: { countryCode: 'us', number: '555 0100' } },
    });
    expect(other.emergencyContact).toEqual({
      addresseeName: 'Jo',
      countryCode: 'US',
      number: '5550100',
    });
  });

  it('returns [] for nothing', () => {
    expect(toTravelers(undefined)).toEqual([]);
    expect(toTravelers(null, CONTACT)).toEqual([]);
  });
});

describe('toContact', () => {
  it('serialises the standard contact and validates against the Contact definition', SLOW, () => {
    const out = toContact(CONTACT, 'standard', { addressee: TRAVELERS[0] });
    expect(out).toEqual({
      addresseeName: { firstName: 'Arjun', lastName: 'Sharma', middleName: 'K' },
      purpose: 'STANDARD',
      emailAddress: 'lead@example.com',
      phones: [{ deviceType: 'MOBILE', countryCallingCode: '91', number: '9876543210' }],
      address: {
        lines: ['12 MG Road', 'Flat 4B'],
        postalCode: '560001',
        cityName: 'Bengaluru',
        stateName: 'Karnataka',
        countryCode: 'IN',
      },
      companyName: 'Acme',
      language: 'EN',
    });
    expectValid(ORDERS, 'Contact', out);
    expect(toContact(CONTACT).purpose).toBe('STANDARD');
  });

  it('serialises the GST block as the INVOICE contact', SLOW, () => {
    const out = toContact(CONTACT, 'invoice');
    expect(out).toEqual({
      purpose: 'INVOICE',
      companyName: 'Acme Travels Pvt Ltd',
      emailAddress: 'lead@example.com',
      address: { lines: ['7 Residency Rd, Bengaluru'], countryCode: 'IN' },
      phones: [{ deviceType: 'MOBILE', countryCallingCode: '91', number: '9876543210' }],
    });
    expectValid(ORDERS, 'Contact', out);
    expect(toContact({ email: 'a@b.c' }, 'INVOICE').address).toBeUndefined();
  });

  it('gives undefined for a missing contact', () => {
    expect(toContact(undefined)).toBeUndefined();
    expect(toContact(null, 'invoice')).toBeUndefined();
  });
});

describe('toIdentityDocument / fromIdentityDocument', () => {
  const passport = {
    type: 'passport',
    number: 'Z1234567',
    issuingCountry: 'in',
    nationality: 'IN',
    expiry: '2031-05-01',
    issueDate: '2021-05-02T00:00:00.000Z',
    issuanceLocation: 'Bengaluru',
    birthPlace: 'Mysuru',
    birthCountry: 'IN',
    holder: false,
  };

  it('round-trips a passport and validates the wire document', SLOW, () => {
    const wire = toIdentityDocument(passport);
    expect(wire).toEqual({
      documentType: 'PASSPORT',
      number: 'Z1234567',
      issuanceDate: '2021-05-02',
      expiryDate: '2031-05-01',
      issuanceCountry: 'IN',
      issuanceLocation: 'Bengaluru',
      nationality: 'IN',
      birthPlace: 'Mysuru',
      birthCountry: 'IN',
      holder: false,
    });
    expectValid(PRICING, 'IdentityDocument', wire);
    const back = fromIdentityDocument(wire);
    expect(back).toEqual({
      ...passport,
      issuingCountry: 'IN',
      issueDate: '2021-05-02',
      raw: wire,
    });
  });

  it('maps the enum both ways, defaults holder and drops unsupported types', () => {
    expect(toIdentityDocument({ type: 'national_id', number: '1', issuingCountry: 'FR' })).toEqual({
      documentType: 'IDENTITY_CARD',
      number: '1',
      issuanceCountry: 'FR',
      holder: true,
    });
    expect(
      toIdentityDocument({ type: 'visa', number: 'V1' }, { nationality: 'in' }).nationality
    ).toBe('IN');
    expect(toIdentityDocument({ type: 'driving_licence', number: 'DL' })).toBeUndefined();
    expect(toIdentityDocument({ type: 'other', number: 'X' })).toBeUndefined();
    expect(toIdentityDocument(null)).toBeUndefined();
    expect(fromIdentityDocument({ documentType: 'IDENTITY_CARD', number: '1' }).type).toBe(
      'national_id'
    );
    expect(fromIdentityDocument({ documentType: 'KNOWN_TRAVELER', number: 'K' }).type).toBe(
      'known_traveler'
    );
    expect(fromIdentityDocument({ documentType: 'MYSTERY', number: 'M' }).type).toBe('other');
    expect(fromIdentityDocument(undefined)).toBeUndefined();
  });
});

// ── fromPricingResponse ─────────────────────────────────────────────────────────────────────────

describe('fromPricingResponse — pricing.json (unchanged price)', () => {
  const places = {
    DEL: { code: 'DEL', name: 'Indira Gandhi International', tz: 'Asia/Kolkata' },
    BOM: { code: 'BOM', name: 'Chhatrapati Shivaji Maharaj International', tz: 'Asia/Kolkata' },
  };
  const before = snapshot(pricingFx);
  const result = fromPricingResponse(pricingFx, {
    ctx: { ...CTX, places },
    previous: [ROUNDTRIP_2],
  });

  it('converts the priced offer with scoped ids, the priced FlightOffer on raw and hydrated places', () => {
    expect(snapshot(pricingFx)).toBe(before);
    expect(result.offers).toHaveLength(1);
    const [offer] = result.offers;
    expect(offer.id).toBe('s1:1');
    expect(offer.raw).toBe(PRICED);
    expect(offer.price.total).toEqual({ amount: '32017.54', currency: 'INR' });
    expect(offer.slices).toHaveLength(2);
    expect(offer.slices[0].origin.code).toBe('DEL');
    expect(offer.slices[0].origin.name).toBe('Indira Gandhi International');
    expect(result.combined).toBeUndefined();
    expect(result.raw).toBe(pricingFx);
  });

  it('builds partial places from dictionaries.locations when no places lookup is given', () => {
    const bare = fromPricingResponse(pricingFx, { ctx: CTX });
    const origin = bare.offers[0].slices[0].origin;
    expect(origin).toMatchObject({ code: 'DEL', cityCode: 'DEL', countryCode: 'IN' });
    expect(origin.name).toBeUndefined();
  });

  it('reports no change and equal from / to against the search offer', () => {
    expect(result.changed).toBe(false);
    expect(result.changeReasons).toEqual([]);
    expect(result.from).toEqual({ amount: '32017.54', currency: 'INR' });
    expect(result.to).toEqual({ amount: '32017.54', currency: 'INR' });
  });

  it('surfaces the warnings verbatim and attaches them to the offer they point at', () => {
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toBe(pricingFx.warnings[0]);
    expect(result.offers[0].warnings).toEqual([pricingFx.warnings[0]]);
  });

  it('derives TravelerRequirements: per-type OR, per-traveler kept, contact rules, 3DS', () => {
    const { requirements } = result;
    expect(Object.keys(requirements.perType).sort()).toEqual(['ADT', 'CHD', 'INF']);
    expect(requirements.perType.ADT.fields).toEqual([
      { path: 'gender', required: true, options: ['M', 'F'] },
      { path: 'dob', required: true },
    ]);
    expect(requirements.perType.ADT.documents).toEqual([
      { types: ['passport', 'national_id', 'visa'], required: false },
    ]);
    expect(requirements.perType.INF.fields).toContainEqual({
      path: 'contact.address',
      required: false,
    });
    expect(requirements.perType.CHD.fields).not.toContainEqual(
      expect.objectContaining({ path: 'contact.address' })
    );
    expect(requirements.apis).toBe(false);
    expect(requirements.contact).toEqual([
      { path: 'email', required: true },
      { path: 'phone.number', required: true, pattern: '^[0-9]{1,15}$' },
      { path: 'phone.countryCode', required: true, pattern: '^[0-9+]{2,5}$' },
      { path: 'phone.type', required: true, options: ['mobile'] },
    ]);
    expect(requirements.threeDsRequired).toBe(true);
    expect(result.threeDsRequired).toBe(true);
    expect(Object.keys(requirements.perTraveler)).toEqual(['1', '2', '3', '4']);
    expect(requirements.perTraveler['4'].fields).toContainEqual({
      path: 'contact.address',
      required: false,
    });
    expect(requirements.perTraveler['1'].documents).toEqual([
      { types: ['passport', 'national_id', 'visa'], required: false },
    ]);
    expect(requirements.ageRules).toEqual({
      infantMax: 2,
      childMax: 12,
      refDate: 'departure',
      infantPerAdult: 1,
      maxPax: 9,
    });
    expect(requirements.nameRules).toEqual({
      maxLength: 35,
      charset: 'latin',
      maxCombinedLength: 59,
    });
    expect(requirements.gstAvailable).toBe(false);
    expect(requirements.raw).toBe(pricingFx.data.bookingRequirements);
  });

  it('seeds the ancillary catalogue from included.bags and included[other-services]', () => {
    const { catalog } = result;
    expect(catalog.seatMapsAvailable).toEqual([]);
    expect(catalog.protections).toEqual([]);
    expect(catalog.services).toHaveLength(5);
    const [bag1, bag2, priority, checkin, fastTrack] = catalog.services;
    expect(bag1).toMatchObject({
      id: '1',
      type: 'baggage',
      code: 'CHECKED_BAG',
      label: '1 × 10 KG',
      price: { amount: '1500.00', currency: 'INR' },
      scope: 'per_passenger',
      eligiblePassengerTypes: ['ADT', 'CHD'],
    });
    expect(bag1.segmentId).toBeUndefined();
    expect(bag1.sliceId).toBeUndefined();
    expect(bag1.meta).toMatchObject({
      quantity: 1,
      weight: 10,
      weightUnit: 'KG',
      weightKg: 10,
      segmentIds: ['2', '11'],
      travelerIds: ['1', '2', '3'],
      bookableByItinerary: false,
    });
    expect(bag1.raw).toBe(pricingFx.included.bags['1']);
    expect(bag2).toMatchObject({ id: '2', label: '1 × 15 KG', price: { amount: '2250.00' } });
    expect(priority).toMatchObject({
      id: 'other-services:1',
      type: 'priority_boarding',
      code: 'PRIORITY_BOARDING',
      label: 'PRIORITY BOARDING',
      price: { amount: '499.00', currency: 'INR' },
      scope: 'per_passenger',
      eligiblePassengerTypes: ['ADT', 'CHD'],
    });
    expect(checkin).toMatchObject({ type: 'airport_checkin', scope: 'per_passenger' });
    expect(fastTrack).toMatchObject({
      id: 'other-services:3',
      type: 'fast_track',
      scope: 'per_passenger_slice',
      segmentId: 's1:1:2',
      sliceId: 's1:1:0',
      price: { amount: '350.00', currency: 'INR' },
    });
  });

  it('maps credit card fees and detailed fare rules', () => {
    expect(result.cardFees).toHaveLength(3);
    expect(result.cardFees[2]).toEqual({
      id: '3',
      brand: 'AMERICAN_EXPRESS',
      amount: { amount: '1250.00', currency: 'INR' },
      offerId: 's1:1',
      raw: pricingFx.included['credit-card-fees']['3'],
    });
    expect(result.detailedFareRules).toHaveLength(4);
    expect(result.detailedFareRules[0]).toMatchObject({
      title: 'ECONOMY VALUE — Penalties',
      fareBasis: 'UU1YXSII',
      segmentId: '2',
      category: 'PENALTIES',
    });
    expect(result.detailedFareRules[0].text).toContain('CHARGE INR 3500');
    expect(result.detailedFareRules[1].title).toBe('ECONOMY VALUE — Min stay');
  });

  it('accepts the unwrapped HttpResponse shape (raw envelope) and a bare FlightOfferPricingOut', () => {
    const viaResponse = fromPricingResponse(
      { data: pricingFx.data, meta: { dictionaries: pricingFx.dictionaries }, raw: pricingFx },
      { ctx: CTX }
    );
    expect(viaResponse.offers[0].id).toBe('s1:1');
    expect(viaResponse.catalog.services).toHaveLength(5);
    const bare = fromPricingResponse(pricingFx.data, { ctx: CTX });
    expect(bare.offers).toHaveLength(1);
    expect(bare.catalog.services).toEqual([]);
    expect(bare.cardFees).toEqual([]);
    expect(bare.warnings).toEqual([]);
    expect(bare.changed).toBe(false);
    expect(bare.from).toBeUndefined();
    expect(bare.to).toEqual({ amount: '32017.54', currency: 'INR' });
  });

  it('copes with an empty or missing envelope', () => {
    const empty = fromPricingResponse(undefined);
    expect(empty.offers).toEqual([]);
    expect(empty.changed).toBe(false);
    expect(empty.requirements.perType).toEqual({});
    expect(empty.threeDsRequired).toBe(false);
  });
});

describe('fromPricingResponse — pricing-price-changed.json (price moved)', () => {
  it('diffs grandTotal, per-traveler totals and booking class against the previous raw offer', () => {
    const result = fromPricingResponse(changedFx, { ctx: CTX, previous: [PRICED] });
    expect(result.changed).toBe(true);
    expect(result.from).toEqual({ amount: '32017.54', currency: 'INR' });
    expect(result.to).toEqual({ amount: '34411.54', currency: 'INR' });
    expect(result.changeReasons).toEqual(
      expect.arrayContaining(['grandTotal', 'travelerTotal', 'class', 'warning'])
    );
    expect(result.changeReasons).not.toContain('brandedFare');
    expect(result.changeReasons).not.toContain('currency');
    expect(result.offers[0].raw).toBe(REPRICED);
    expect(result.offers[0].price.total.amount).toBe('34411.54');
    expect(result.warnings[0].code).toBe(37200);
  });

  it('accepts the previous offer as a converted Offer and as a single object', () => {
    const previousOffer = fromFlightOffer(PRICED, CTX);
    expect(fromPricingResponse(changedFx, { ctx: CTX, previous: previousOffer }).from.amount).toBe(
      '32017.54'
    );
    expect(fromPricingResponse(changedFx, { ctx: CTX, previous: PRICED }).changed).toBe(true);
  });

  it('flags a silent class or brand change even when the totals are identical (C-21)', () => {
    const reclassed = JSON.parse(JSON.stringify(pricingFx));
    reclassed.warnings = [];
    reclassed.data.flightOffers[0].travelerPricings[1].fareDetailsBySegment[1].class = 'W';
    const byClass = fromPricingResponse(reclassed, { ctx: CTX, previous: [PRICED] });
    expect(byClass.changed).toBe(true);
    expect(byClass.changeReasons).toEqual(['class']);
    expect(byClass.from).toEqual(byClass.to);

    const rebranded = JSON.parse(JSON.stringify(pricingFx));
    rebranded.warnings = [];
    rebranded.data.flightOffers[0].travelerPricings[0].fareDetailsBySegment[0].brandedFare =
      'ECOFLEX';
    expect(fromPricingResponse(rebranded, { ctx: CTX, previous: [PRICED] }).changeReasons).toEqual([
      'brandedFare',
    ]);
  });

  it('counts a 37200 warning as a change even without a previous offer', () => {
    const result = fromPricingResponse(changedFx, { ctx: CTX });
    expect(result.changed).toBe(true);
    expect(result.changeReasons).toEqual(['warning']);
    expect(result.from).toBeUndefined();
  });
});

describe('fromPricingResponse — several offers (split mode)', () => {
  it('prices the renumbered one-way pair and synthesises the combined offer named after the originals', () => {
    const request = toPricingRequest([OUT_2, IN_3]);
    const envelope = {
      data: { type: 'flight-offers-pricing', flightOffers: request.body.data.flightOffers },
      dictionaries: onewayOutFx.dictionaries,
    };
    const result = fromPricingResponse(envelope, { ctx: CTX, previous: [OUT_2, IN_3] });
    expect(result.offers.map((o) => o.id)).toEqual(['s1:1', 's1:2']);
    expect(result.changed).toBe(false);
    expect(result.from).toEqual({ amount: '32451.45', currency: 'INR' });
    expect(result.to).toEqual({ amount: '32451.45', currency: 'INR' });
    const { combined } = result;
    expect(combined.id).toBe('s1:2+3');
    expect(combined.slices).toHaveLength(2);
    expect(combined.price.total).toEqual({ amount: '32451.45', currency: 'INR' });
    expect(combined.tickets).toHaveLength(2);
    expect(combined.raw).toEqual([
      request.body.data.flightOffers[0],
      request.body.data.flightOffers[1],
    ]);
  });
});

// ── fromBookingRequirements ─────────────────────────────────────────────────────────────────────

describe('fromBookingRequirements', () => {
  const tps = [
    { travelerId: '1', travelerType: 'ADULT' },
    { travelerId: '2', travelerType: 'ADULT' },
    { travelerId: '3', travelerType: 'CHILD' },
  ];

  it('ORs per-traveler flags per PaxType and keeps them per traveler', () => {
    const br = {
      mailingAddressRequired: true,
      invoiceAddressRequired: true,
      postalCodeRequired: false,
      travelerRequirements: [
        {
          travelerId: '1',
          documentRequired: true,
          genderRequired: false,
          dateOfBirthRequired: true,
        },
        {
          travelerId: '2',
          documentRequired: false,
          genderRequired: true,
          redressRequiredIfAny: true,
          spanishResidentDiscountRequired: true,
          documentIssuanceCityRequired: true,
        },
        { travelerId: '3', airFranceDiscountRequired: false },
      ],
    };
    const out = fromBookingRequirements(br, tps);
    expect(out.perType.ADT.documents).toEqual([
      { types: ['passport', 'national_id', 'visa'], required: true },
    ]);
    expect(out.perType.ADT.fields).toEqual([
      { path: 'gender', required: true, options: ['M', 'F'] },
      { path: 'dob', required: true },
      { path: 'documents[].issuanceLocation', required: true },
      { path: 'redressNumber', required: false },
      { path: 'discountEligibility', required: true, options: ['SPANISH_RESIDENT'] },
    ]);
    expect(out.perType.CHD).toEqual({
      fields: [{ path: 'discountEligibility', required: false }],
      documents: [],
    });
    expect(out.perTraveler['1'].documents[0].required).toBe(true);
    expect(out.perTraveler['2'].documents[0].required).toBe(false);
    expect(out.perTraveler['1'].fields).toEqual([
      { path: 'gender', required: false, options: ['M', 'F'] },
      { path: 'dob', required: true },
    ]);
    expect(out.apis).toBe(true);
    expect(out.contact).toEqual([
      { path: 'address.postalCode', required: false },
      { path: 'address', required: true },
      { path: 'gst.address', required: true },
    ]);
    expect(out.gstAvailable).toBe(true);
    expect(out.threeDsRequired).toBeUndefined();
  });

  it('falls back to ADT for an unknown traveler, honours options and copes with no input', () => {
    const out = fromBookingRequirements(
      {
        travelerRequirements: [{ travelerId: '9', genderRequired: true }],
        threeDomainSecureRequirements: [
          { flightOfferIds: ['1'], is3dsAuthenticationRequired: false },
        ],
      },
      [],
      { ageRules: { maxPax: 18 }, nameRules: { maxLength: 29 }, gstAvailable: true }
    );
    expect(Object.keys(out.perType)).toEqual(['ADT']);
    expect(out.threeDsRequired).toBe(false);
    expect(out.ageRules.maxPax).toBe(18);
    expect(out.ageRules.infantMax).toBe(2);
    expect(out.nameRules).toEqual({ maxLength: 29, charset: 'latin', maxCombinedLength: 59 });
    expect(out.gstAvailable).toBe(true);

    const empty = fromBookingRequirements(undefined, tps);
    expect(Object.keys(empty.perType).sort()).toEqual(['ADT', 'CHD']);
    expect(empty.perType.ADT).toEqual({ fields: [], documents: [] });
    expect(empty.contact).toEqual([]);
    expect(empty.apis).toBe(false);
    expect(empty.perTraveler).toBeUndefined();
    expect(empty.threeDsRequired).toBeUndefined();
    expect(empty.raw).toBeUndefined();
  });
});

// ── catalogue helpers ───────────────────────────────────────────────────────────────────────────

describe('fromBags / fromOtherServices / fromCreditCardFees / fromDetailedFareRules', () => {
  it('strips the additional-collection suffix, converts LB and copes without a context', () => {
    const [bag] = fromBags({
      7: {
        quantity: 2,
        weight: 50,
        weightUnit: 'LB',
        name: 'CHECKED_BAG',
        price: { amount: '514.13A', currencyCode: 'usd' },
        bookableByItinerary: true,
        segmentIds: ['40'],
        travelerIds: ['1'],
        descriptions: ['TWO BAGS', 'UP TO 23KG EACH'],
      },
    });
    expect(bag).toMatchObject({
      id: '7',
      type: 'baggage',
      label: 'TWO BAGS',
      description: 'UP TO 23KG EACH',
      price: { amount: '514.13', currency: 'USD' },
      scope: 'per_passenger_slice',
      segmentId: '40',
    });
    expect(bag.eligiblePassengerTypes).toBeUndefined();
    expect(bag.meta).toMatchObject({ additionalCollection: true, weightKg: 22.7, quantity: 2 });
    expect(fromBags({ 1: { name: 'CHECKED_BAG' } })).toEqual([]);
    expect(fromBags(undefined)).toEqual([]);
    expect(
      fromBags({ 2: { name: 'CABIN_BAG', price: { amount: '5', currencyCode: 'EUR' } } })[0]
    ).toMatchObject({
      type: 'cabin_baggage',
      label: 'Cabin bag',
      price: { amount: '5.00', currency: 'EUR' },
    });
  });

  it('derives the service scope from the bookable flags and lower-cases unknown names', () => {
    const price = { amount: '10.00', currencyCode: 'EUR' };
    const services = fromOtherServices({
      a: { name: 'FAST_TRACK', price, bookableByTraveler: true, bookableByItinerary: true },
      b: { name: 'PRIORITY_BOARDING', price, bookableByTraveler: true },
      c: { name: 'AIRPORT_CHECKIN', price, bookableByItinerary: true },
      d: { name: 'LOUNGE_ACCESS', price },
      e: { name: 'NO_PRICE' },
    });
    expect(services.map((s) => [s.id, s.type, s.scope, s.label])).toEqual([
      ['other-services:a', 'fast_track', 'per_passenger_slice', 'Fast track'],
      ['other-services:b', 'priority_boarding', 'per_passenger', 'Priority boarding'],
      ['other-services:c', 'airport_checkin', 'per_booking', 'Airport checkin'],
      ['other-services:d', 'lounge_access', 'per_booking', 'Lounge access'],
    ]);
    expect(fromOtherServices(null)).toEqual([]);
  });

  it('maps card fees and skips entries without an amount', () => {
    expect(
      fromCreditCardFees({
        1: { brand: 'VISA' },
        2: { brand: 'DINERS', amount: '3', currency: 'EUR' },
      })
    ).toEqual([
      {
        id: '2',
        brand: 'DINERS',
        amount: { amount: '3.00', currency: 'EUR' },
        raw: { brand: 'DINERS', amount: '3', currency: 'EUR' },
      },
    ]);
    expect(fromCreditCardFees([])).toEqual([]);
    expect(fromCreditCardFees('nope')).toEqual([]);
  });

  it('parses detailed fare rules as a map, a single object or an array, dropping duplicates', () => {
    const single = {
      fareBasis: 'YFLEX',
      fareNotes: {
        descriptions: [{ descriptionType: 'PENALTIES', text: 'NONE' }, { text: 'FREE TEXT' }],
      },
    };
    expect(fromDetailedFareRules(single)).toEqual([
      { title: 'YFLEX — Penalties', text: 'NONE', fareBasis: 'YFLEX', category: 'PENALTIES' },
      { title: 'YFLEX', text: 'FREE TEXT', fareBasis: 'YFLEX' },
    ]);
    const duplicated = fromDetailedFareRules([single, { ...single, segmentId: '2' }]);
    expect(duplicated).toHaveLength(2);
    expect(fromDetailedFareRules(pricingFx.included['detailed-fare-rules'])).toHaveLength(4);
    expect(fromDetailedFareRules(undefined)).toEqual([]);
    expect(fromDetailedFareRules({ 1: { fareBasis: 'X' } })).toEqual([]);
  });
});

// ── toAdditionalServices ────────────────────────────────────────────────────────────────────────

describe('toAdditionalServices', () => {
  const selections = [
    {
      id: 'sel1',
      serviceId: '1',
      type: 'baggage',
      passengerId: 's1:1',
      quantity: 1,
      price: { amount: '1500.00', currency: 'INR' },
    },
    {
      id: 'sel2',
      serviceId: '1',
      type: 'baggage',
      passengerId: '1',
      segmentId: 's1:1:11',
      quantity: 1,
      price: { amount: '1500.00', currency: 'INR' },
    },
    {
      id: 'sel3',
      serviceId: 'seat-2-12A',
      type: 'seat',
      passengerId: '2',
      segmentId: 's1:1:2',
      quantity: 1,
      detail: '12a',
      price: { amount: '0', currency: 'INR' },
    },
    {
      id: 'sel4',
      serviceId: '1',
      type: 'priority_boarding',
      sliceId: 's1:1:1',
      quantity: 1,
      price: { amount: '499.00', currency: 'INR' },
    },
    {
      id: 'sel5',
      serviceId: 'm1',
      type: 'meal',
      passengerId: '3',
      quantity: 1,
      price: { amount: '0', currency: 'INR' },
    },
    {
      id: 'sel6',
      serviceId: '2',
      type: 'cabin_baggage',
      passengerId: '3',
      quantity: 2,
      price: { amount: '0', currency: 'INR' },
    },
  ];

  it(
    'rebuilds fareDetailsBySegment[].additionalServices from the selection and validates the offer',
    SLOW,
    () => {
      const before = snapshot(PRICED);
      const out = toAdditionalServices(selections, PRICED);
      expect(snapshot(PRICED)).toBe(before);
      expect(out).not.toBe(PRICED);

      const t1 = fdbsOf(out, '1');
      expect(t1[0].additionalServices).toEqual({ chargeableCheckedBags: { id: '1', quantity: 1 } });
      expect(t1[1].additionalServices).toEqual({
        chargeableCheckedBags: { id: '1', quantity: 2 },
        otherServices: ['PRIORITY_BOARDING'],
      });

      const t2 = fdbsOf(out, '2');
      expect(t2[0].additionalServices).toEqual({
        chargeableSeat: { id: 'seat-2-12A', number: '12A' },
      });
      expect(t2[1].additionalServices).toEqual({ otherServices: ['PRIORITY_BOARDING'] });

      const t3 = fdbsOf(out, '3');
      expect(t3[0].additionalServices).toEqual({ chargeableCabinBags: { id: '2', quantity: 2 } });
      expect(t3[1].additionalServices).toEqual({
        chargeableCabinBags: { id: '2', quantity: 2 },
        otherServices: ['PRIORITY_BOARDING'],
      });

      const t4 = fdbsOf(out, '4');
      expect(t4[0].additionalServices).toBeUndefined();
      expect(t4[1].additionalServices).toEqual({ otherServices: ['PRIORITY_BOARDING'] });

      expectValid(PRICING, 'FlightOffer', rfc(out));
    }
  );

  it('clears the previous additionalServices when nothing is selected and accepts an Offer', () => {
    expect(fdbsOf(PRICED, '1')[0].additionalServices).toBeDefined();
    const cleared = toAdditionalServices([], fromFlightOffer(PRICED, CTX));
    for (const tp of cleared.travelerPricings) {
      for (const f of tp.fareDetailsBySegment) expect(f.additionalServices).toBeUndefined();
    }
    expect(cleared.id).toBe('1');
    expect(toAdditionalServices(undefined, undefined)).toEqual({});
  });
});

// ── combineOffers ───────────────────────────────────────────────────────────────────────────────

describe('combineOffers', () => {
  const request = toPricingRequest([OUT_2, IN_3]);
  const [rawOut, rawIn] = request.body.data.flightOffers;
  const ctx = { ...CTX, dictionaries: onewayOutFx.dictionaries };
  const outOffer = fromFlightOffer(rawOut, ctx);
  const inOffer = fromFlightOffer(rawIn, ctx);

  it('synthesises the combined offer: ids joined, slices concatenated, price summed, tickets per offer', () => {
    const combined = combineOffers([outOffer, inOffer], { ...ctx, ids: ['2', '3'] });
    expect(combined.id).toBe('s1:2+3');
    expect(combined.slices).toEqual([...outOffer.slices, ...inOffer.slices]);
    expect(combined.price.total).toEqual({ amount: '32451.45', currency: 'INR' });
    expect(combined.price.base.amount).toBe(
      (Number(outOffer.price.base.amount) + Number(inOffer.price.base.amount)).toFixed(2)
    );
    expect(combined.passengers.map((p) => [p.type, p.count])).toEqual([
      ['ADT', 2],
      ['CHD', 1],
      ['INF', 1],
    ]);
    const adult = combined.passengers.find((p) => p.type === 'ADT');
    const adultOut = outOffer.passengers.find((p) => p.type === 'ADT');
    const adultIn = inOffer.passengers.find((p) => p.type === 'ADT');
    expect(adult.unit.total.amount).toBe(
      (Number(adultOut.unit.total.amount) + Number(adultIn.unit.total.amount)).toFixed(2)
    );
    expect(combined.tickets).toHaveLength(2);
    expect(combined.tickets.map((t) => t.segmentIds)).toEqual([['s1:1:1'], ['s1:2:2']]);
    expect(combined.tickets.map((t) => t.carrier)).toEqual([outOffer.owner, inOffer.owner]);
    expect(new Set(combined.tickets.map((t) => t.id)).size).toBe(2);
    const synthesised = combineOffers(
      [
        { ...outOffer, tickets: undefined },
        { ...inOffer, tickets: [] },
      ],
      CTX
    );
    expect(synthesised.tickets).toEqual([
      { id: 's1:1', segmentIds: ['s1:1:1'], carrier: outOffer.owner },
      { id: 's1:2', segmentIds: ['s1:2:2'], carrier: inOffer.owner },
    ]);
    expect(combined.owner).toEqual(outOffer.owner);
    expect(combined.oneWayCombinable).toBe(false);
    expect(combined.selfTransfer).toBe(false);
    expect(combined.baggage.bySegment).toBe(true);
    expect(combined.raw).toEqual([rawOut, rawIn]);
    expect(combined.lastTicketingDate).toBe(
      [outOffer.lastTicketingDate, inOffer.lastTicketingDate].filter(Boolean).sort()[0]
    );
  });

  it('names the offer after the wire ids when no ids are given', () => {
    expect(combineOffers([outOffer, inOffer], CTX).id).toBe('s1:1+2');
    expect(combineOffers([outOffer, inOffer]).id).toBe('1+2');
  });

  it('keeps the most restrictive conditions, the smallest seat counts and the earliest deadline', () => {
    const base = (over) => ({
      ...outOffer,
      ...over,
      price: outOffer.price,
      passengers: outOffer.passengers,
    });
    const a = base({
      id: 'a',
      conditions: {
        refundable: true,
        changeable: true,
        changePenalty: { amount: '3000.00', currency: 'INR' },
        holdAllowed: true,
        notes: ['n1'],
        voidUntil: '2026-11-02T00:00:00+05:30',
      },
      seatsLeft: 7,
      bookableSeats: 7,
      emissionsKg: 95,
      lastTicketingDate: '2026-10-25',
      tickets: [{ id: 'tk', segmentIds: ['x'], carrier: outOffer.owner }],
      instantTicketingRequired: true,
      warnings: [{ code: 1 }],
    });
    const b = base({
      id: 'b',
      conditions: {
        refundable: 'partial',
        changeable: false,
        changePenalty: { amount: '4500.00', currency: 'INR' },
        cancelPenalty: { amount: '1000.00', currency: 'INR' },
        holdAllowed: false,
        notes: ['n1', 'n2'],
        voidUntil: '2026-11-01T00:00:00+05:30',
      },
      seatsLeft: 3,
      bookableSeats: 3,
      emissionsKg: 105,
      lastTicketingDate: '2026-10-21',
    });
    const combined = combineOffers([a, b], CTX);
    expect(combined.conditions).toEqual({
      refundable: 'partial',
      changeable: false,
      changePenalty: { amount: '4500.00', currency: 'INR' },
      cancelPenalty: { amount: '1000.00', currency: 'INR' },
      holdAllowed: false,
      voidUntil: '2026-11-01T00:00:00+05:30',
      notes: ['n1', 'n2'],
    });
    expect(combined.seatsLeft).toBe(3);
    expect(combined.bookableSeats).toBe(3);
    expect(combined.emissionsKg).toBe(200);
    expect(combined.lastTicketingDate).toBe('2026-10-21');
    expect(combined.instantTicketingRequired).toBe(true);
    expect(combined.paymentCardRequired).toBeUndefined();
    expect(combined.tickets[0]).toEqual({ id: 'tk', segmentIds: ['x'], carrier: outOffer.owner });
    expect(combined.tickets).toHaveLength(2);
    expect(combined.warnings).toEqual([{ code: 1 }]);
    const c = base({ id: 'c', conditions: { refundable: false, changeable: true } });
    expect(combineOffers([a, c], CTX).conditions.refundable).toBe(false);
  });

  it('refuses offers priced in different currencies with a ValidationError', () => {
    const euro = {
      ...inOffer,
      price: { ...inOffer.price, total: { amount: '200.00', currency: 'EUR' } },
    };
    let error;
    try {
      combineOffers([outOffer, euro], CTX);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0]).toMatchObject({
      path: 'offers[1].price.total.currency',
      code: 'currency_mismatch',
      params: { expected: 'INR', actual: 'EUR' },
    });
  });

  it('returns a single offer as it is and undefined for none', () => {
    expect(combineOffers([outOffer], CTX)).toBe(outOffer);
    expect(combineOffers([], CTX)).toBeUndefined();
    expect(combineOffers(undefined)).toBeUndefined();
  });
});

// ── review hardening: requests ──────────────────────────────────────────────────────────────────

const OUT_3 = onewayOutFx.data.find((o) => o.id === '3'); // two segments: '3', '4'
const IN_2 = onewayInFx.data.find((o) => o.id === '2'); // one segment: '2'
const copy = (v) => JSON.parse(JSON.stringify(v));
const INR = (amount) => ({ amount, currency: 'INR' });
const servicesOf = (offer) =>
  offer.travelerPricings.map((tp) => tp.fareDetailsBySegment.map((f) => f.additionalServices));

describe('toPricingRequest — offers and payments as the caller holds them', () => {
  const paidOffers = (flightOfferIds, offers = [OUT_2, IN_3]) =>
    toPricingRequest(offers, { payments: [{ brand: 'visa', flightOfferIds }] }).body.data
      .payments[0].flightOfferIds;

  it('names the offers a payment covers by their input ids, not by the renumbered ones', () => {
    // OUT_2 (wire id '2') and IN_3 ('3') travel as '1' and '2'.
    expect(paidOffers(['2'])).toEqual(['1']);
    expect(paidOffers(['s1:2'])).toEqual(['1']);
    expect(paidOffers([3, 's1:2'])).toEqual(['2', '1']);
    expect(paidOffers(['s1:2+3'])).toEqual(['1', '2']);
    expect(paidOffers('3')).toEqual(['2']);
    expect(paidOffers(['3', 's1:3'])).toEqual(['2']);
    expect(paidOffers(undefined)).toEqual(['1', '2']);
    // An id no input offer carries is left for the backend to judge.
    expect(paidOffers(['9'])).toEqual(['9']);
  });

  it('covers every offer sharing the wire id a payment names (offers of separate searches)', () => {
    expect(paidOffers(['2'], [OUT_2, IN_2])).toEqual(['1', '2']);
  });

  it('keeps at most six payments and drops the ones that name no card', () => {
    const brands = ['visa', 'mc', 'amex', 'diners', 'maestro', 'visa debit', 'uatp', 'visa'];
    const { body } = toPricingRequest(ROUNDTRIP_2, {
      payments: brands.map((brand) => ({ brand })),
    });
    expect(body.data.payments.map((p) => p.brand)).toEqual([
      'VISA',
      'MASTERCARD',
      'AMERICAN_EXPRESS',
      'DINERS',
      'MAESTRO',
      'VISA_DEBIT',
    ]);
    const none = toPricingRequest(ROUNDTRIP_2, {
      payments: [{ flightOfferIds: ['2'] }, { bin: '41111' }, null],
      include: ['bags'],
    });
    expect(none.body.data.payments).toBeUndefined();
    expect(none.query.include).toEqual(['bags']);
  });

  it('expands a combined offer to the offers it was made of', SLOW, () => {
    const first = toPricingRequest([OUT_2, IN_3]);
    const priced = fromPricingResponse(
      { data: { flightOffers: copy(first.body.data.flightOffers) } },
      { ctx: CTX, map: first.map }
    );
    expect(priced.combined.id).toBe('s1:2+3');
    const again = toPricingRequest(priced.combined, {
      payments: [{ brand: 'visa', flightOfferIds: [priced.combined.id] }],
    });
    expect(again.body.data.flightOffers.map((o) => [o.id, segmentIds(o)])).toEqual([
      ['1', ['1']],
      ['2', ['2']],
    ]);
    expect(again.map.offers).toEqual({ 1: { index: 0, id: '2' }, 2: { index: 1, id: '3' } });
    expect(again.body.data.payments[0].flightOfferIds).toEqual(['1', '2']);
    expectValid(PRICING, 'FlightOfferPricingIn', withRfcOffers(again.body.data));
    // Mixed with a plain offer, and counted against the limit of six after expansion.
    expect(
      toPricingRequest([priced.combined, ROUNDTRIP_2]).body.data.flightOffers.map((o) => o.id)
    ).toEqual(['1', '2', '3']);
    const four = [priced.combined, priced.combined, priced.combined, priced.combined];
    expect(() => toPricingRequest(four)).toThrow(ValidationError);
  });

  it('refuses an Offer that does not carry its raw FlightOffer', () => {
    const offer = fromFlightOffer(ROUNDTRIP_2, CTX);
    const rawless = { ...offer };
    delete rawless.raw;
    const attempts = [
      [[offer, rawless], 'offers[1].raw'],
      [rawless, 'offers[0].raw'],
      [[{ ...offer, raw: { id: '2' } }], 'offers[0].raw'],
      [[{ ...offer, raw: [] }], 'offers[0].raw'],
      [[{ ...offer, raw: [ROUNDTRIP_2, { id: '9' }] }], 'offers[0].raw'],
    ];
    for (const [input, path] of attempts) {
      let error;
      try {
        toPricingRequest(input);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues).toEqual([{ path, code: 'raw_missing', message: expect.any(String) }]);
    }
  });

  it('leaves the offers it was given untouched when it renumbers them', () => {
    const before = snapshot([ROUNDTRIP_2, ROUNDTRIP_3]);
    const { body } = toPricingRequest([ROUNDTRIP_2, ROUNDTRIP_3]);
    expect(snapshot([ROUNDTRIP_2, ROUNDTRIP_3])).toBe(before);
    expect(
      body.data.flightOffers[1].travelerPricings[0].fareDetailsBySegment.map((f) => f.segmentId)
    ).toEqual(['3', '4', '5']);
  });

  it('keeps unknown include values after the known ones, once each', () => {
    const { query } = toPricingRequest(ROUNDTRIP_2, {
      include: ['Seat Maps', 'BAGS', 'bags', 'card_fees', 'seat-maps', ' ', 7],
    });
    expect(query).toEqual({
      forceClass: true,
      include: ['credit-card-fees', 'bags', 'seat-maps', '7'],
    });
  });

  it(
    'sends SDK travelers within the pricing gender enum and resolves the emergency country',
    SLOW,
    () => {
      const { body } = toPricingRequest([ROUNDTRIP_2], {
        travelers: [
          { type: 'ADT', firstName: 'Sam', lastName: 'Lee', gender: 'X', dob: '1990-01-01' },
          { type: 'ADT', firstName: 'Kim', lastName: 'Lee', gender: 'f', dob: '1991-01-01' },
        ],
        contact: {
          email: 'sam@example.com',
          phone: { countryCode: '44', number: '+44 7911 123456' },
          emergency: { name: 'Jo Lee', phone: { countryCode: '+44', number: '7911 123457' } },
        },
        countryFor: (dial) => (dial === '+44' ? 'gb' : undefined),
      });
      const [sam, kim] = body.data.travelers;
      expect(sam).not.toHaveProperty('gender');
      expect(kim.gender).toBe('FEMALE');
      expect(sam.contact.phones).toEqual([
        { deviceType: 'MOBILE', countryCallingCode: '44', number: '7911123456' },
      ]);
      expect(sam.emergencyContact).toEqual({
        addresseeName: 'Jo Lee',
        countryCode: 'GB',
        number: '7911123457',
      });
      for (const t of body.data.travelers) expectValid(PRICING, 'Traveler', t);
      expectValid(PRICING, 'FlightOfferPricingIn', withRfcOffers(body.data));
    }
  );
});

// ── review hardening: travelers ─────────────────────────────────────────────────────────────────

describe('toTravelers — ids, enums and phones', () => {
  const person = (over) => ({ type: 'ADT', firstName: 'A', lastName: 'A', ...over });

  it('never hands a slot another traveler declares, or is named by, to one listed earlier', () => {
    const slots = [
      { id: '1', type: 'ADT', index: 0 },
      { id: '2', type: 'ADT', index: 1, travelerId: 'tp_2' },
      { id: '3', type: 'ADT', index: 2 },
    ];
    const out = toTravelers(
      [
        person({ firstName: 'First' }),
        person({ firstName: 'Named', id: 'tp_2' }),
        person({ firstName: 'Declared', slotId: '1' }),
      ],
      undefined,
      slots
    );
    expect(out.map((t) => [t.name.firstName, t.id])).toEqual([
      ['First', '3'],
      ['Named', '2'],
      ['Declared', '1'],
    ]);
    // Two travelers claiming one slot still get distinct ids.
    const twice = toTravelers([person({ slotId: '1' }), person({ slotId: '1' })], undefined, slots);
    expect(twice.map((t) => t.id)).toEqual(['1', '2']);
    // Without slots a declared id is skipped by the positional numbering.
    expect(toTravelers([person({}), person({ slotId: '1' }), person({})]).map((t) => t.id)).toEqual(
      ['2', '1', '3']
    );
  });

  it('never sends associatedAdultId on a traveler and pairs lap infants through toAssociatedAdultIds', () => {
    const slots = [
      { id: '5', type: 'ADT' },
      { id: '6', type: 'ADT' },
      { id: '7', type: 'INF' },
      { id: '8', type: 'INF' },
      { id: '9', type: 'CHD' },
    ];
    const family = [
      person({ id: 'tp_a', associatedAdultId: '6' }),
      person({ id: 'tp_b', slotId: '6' }),
      person({ type: 'INF', associatedAdultId: 'tp_a' }),
      person({ type: 'INF', associatedAdultId: '6' }),
      person({ type: 'CHD', id: 'tp_c' }),
    ];
    const before = snapshot(family);
    // Traveler (Stakeholder + contact, loyalty, discounts) has no such property in the Price,
    // Create Orders and Order Management specs: the wire travelers never carry it, for either target.
    for (const options of [undefined, { target: 'pricing' }, { target: 'orders' }]) {
      const out = toTravelers(family, undefined, slots, options);
      expect(out.map((t) => t.id)).toEqual(['5', '6', '7', '8', '9']);
      expect(out.filter((t) => 'associatedAdultId' in t)).toEqual([]);
    }
    // The pairing is still there for callers, in the wire ids toTravelers hands out: lap infants
    // only, the adult named by SDK traveler id, slot id or wire id.
    expect(toAssociatedAdultIds(family, slots)).toEqual({ 7: '5', 8: '6' });
    expect(snapshot(family)).toBe(before);
    // The same body through toPricingRequest.
    const { body } = toPricingRequest(PRICED, { travelers: family, slots });
    expect(body.data.travelers.filter((t) => 'associatedAdultId' in t)).toEqual([]);
    expect(body.data.flightOffers[0].travelerPricings.map((tp) => tp.associatedAdultId)).toEqual(
      PRICED.travelerPricings.map((tp) => tp.associatedAdultId)
    );
  });

  it('pairs no infant with a child, an infant or itself, and keeps an adult outside the list', () => {
    const list = [
      person({ type: 'CHD', id: 'tp_c' }),
      person({ type: 'INF', associatedAdultId: 'tp_c' }),
      person({ type: 'INF', slotId: '3', associatedAdultId: '3' }),
      person({ type: 'INF', associatedAdultId: '12' }),
      person({ type: 'INS', associatedAdultId: '1' }),
    ];
    expect(toTravelers(list).map((t) => t.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(toAssociatedAdultIds(list)).toEqual({ 4: '12' });
    // Nothing to pair: an empty map, never a throw.
    expect(toAssociatedAdultIds([person({}), person({ type: 'INF' })])).toEqual({});
    expect(toAssociatedAdultIds(undefined)).toEqual({});
    expect(toAssociatedAdultIds(null, null)).toEqual({});
    expect(
      toAssociatedAdultIds([null, 'x', person({ type: 'INF', associatedAdultId: 7 })])
    ).toEqual({ 1: '7' });
  });

  it('writes phones as digits and never repeats the calling code in the number', SLOW, () => {
    const phoneOf = (phone) => toTravelers([person({ phone })])[0].contact?.phones?.[0];
    const phones = [
      phoneOf({ countryCode: '91', number: '+91 98765 43210' }),
      phoneOf({ countryCode: '0091', number: '0091-98765-43210', type: 'landline' }),
      phoneOf({ countryCode: '+1', number: '+1 (415) 555-0101', type: 'FAX' }),
      phoneOf({ countryCode: '1868', number: '555 0100' }),
    ];
    expect(phones).toEqual([
      { deviceType: 'MOBILE', countryCallingCode: '91', number: '9876543210' },
      { deviceType: 'LANDLINE', countryCallingCode: '91', number: '9876543210' },
      { deviceType: 'FAX', countryCallingCode: '+1', number: '4155550101' },
      { deviceType: 'MOBILE', countryCallingCode: '1868', number: '5550100' },
    ]);
    for (const phone of phones) {
      expect(phone.number).toMatch(/^[0-9]{1,15}$/);
      expect(phone.countryCallingCode).toMatch(/^[0-9+]{2,5}$/);
      expectValid(PRICING, 'Phone', phone);
    }
    // A national number that merely starts with the digits of the code is not shortened …
    expect(phoneOf({ countryCode: '91', number: '91234 56789' }).number).toBe('9123456789');
    // … nor is the international prefix of another country.
    expect(phoneOf({ countryCode: '91', number: '+44 7911 123456' }).number).toBe('447911123456');
    // An ISO code is not a calling code; a number without digits is no phone at all.
    expect(phoneOf({ countryCode: 'IN', number: '98765 43210' })).toEqual({
      deviceType: 'MOBILE',
      number: '9876543210',
    });
    expect(phoneOf({ countryCode: '91', number: 'n/a' })).toBeUndefined();
    expect(phoneOf({ countryCode: '91', number: '1234567890123456789' }).number).toBe(
      '123456789012345'
    );
  });

  it('sends a gender only when it is a value of the target enum', () => {
    const gender = (over, options) =>
      toTravelers([person(over)], undefined, undefined, options)[0].gender;
    expect(gender({ gender: 'm' })).toBe('MALE');
    expect(gender({ gender: 'Female' })).toBe('FEMALE');
    expect(gender({ gender: 'x' })).toBe('UNSPECIFIED');
    expect(gender({ gender: 'x', genderDetail: 'Undisclosed' })).toBe('UNDISCLOSED');
    expect(gender({ gender: 'other' })).toBeUndefined();
    expect(gender({})).toBeUndefined();
    expect(gender({ gender: 'X' }, { target: 'pricing' })).toBeUndefined();
    expect(
      gender({ gender: 'X', genderDetail: 'undisclosed' }, { target: 'pricing' })
    ).toBeUndefined();
    expect(gender({ gender: 'F' }, { target: 'pricing' })).toBe('FEMALE');
    expect(gender({ gender: 'X' }, { target: 'orders' })).toBe('UNSPECIFIED');
  });

  it(
    'lists a known traveler or redress number once and transliterates the Latin-only fields',
    SLOW,
    () => {
      const [t] = toTravelers(
        [
          person({
            firstName: 'Søren',
            lastName: 'Müller',
            documents: [
              { type: 'known_traveler', number: 'KTN1' },
              { type: 'REDRESS', number: 'RD1' },
            ],
            knownTravelerNumber: 'KTN1',
            redressNumber: 'RD2',
            loyalty: Array.from({ length: 12 }, (_, i) => ({
              airline: 'lh',
              number: `L${i}`,
            })).concat([{ airline: 'ai' }]),
            discountEligibility: [
              {
                subType: 'spanish_resident',
                travelerType: 'spanish_citizen',
                cityName: 'Cádiz',
                cardNumber: '12568215z',
              },
            ],
          }),
        ],
        {
          email: 'a@b.c',
          phone: { countryCode: '45', number: '12 34 56 78' },
          address: {
            line1: 'Rynek 1',
            city: 'Kraków – Śródmieście, Małopolskie Voivodeship',
            postalCode: '31-001',
            countryCode: 'pl',
          },
          emergency: {
            name: 'Søren Østergård-Straße',
            phone: { countryCode: 'dk', number: '87 65 43 21' },
          },
        }
      );
      expect(t.documents.map((d) => [d.documentType, d.number])).toEqual([
        ['KNOWN_TRAVELER', 'KTN1'],
        ['REDRESS', 'RD1'],
        ['REDRESS', 'RD2'],
      ]);
      // Names travel as given (the modules validate them against nameRules); free-text Latin fields do not.
      expect(t.name).toEqual({ firstName: 'Søren', lastName: 'Müller' });
      expect(t.contact.address.cityName).toBe('Krakow Srodmiescie Malopolskie Voiv');
      expect(t.contact.address.cityName).toMatch(/^[a-zA-Z -]{1,35}$/);
      expect(t.emergencyContact).toEqual({
        addresseeName: 'Soren Ostergard-Strasse',
        countryCode: 'DK',
        number: '87654321',
      });
      expect(t.loyaltyPrograms).toHaveLength(10);
      expect(t.loyaltyPrograms[0]).toEqual({ programOwner: 'LH', id: 'L0' });
      expect(t.discountEligibility).toEqual([
        {
          subType: 'SPANISH_RESIDENT',
          travelerType: 'SPANISH_CITIZEN',
          cityName: 'CADIZ',
          cardNumber: '12568215Z',
        },
      ]);
      expectValid(ORDERS, 'Traveler', t);
    }
  );
});

describe('fromIdentityDocument — letter case', () => {
  it('reads a document type whatever its letter case', () => {
    expect(fromIdentityDocument({ documentType: 'passport', number: 'P1' }).type).toBe('passport');
    expect(fromIdentityDocument({ documentType: 'Identity_Card', number: 'I1' }).type).toBe(
      'national_id'
    );
    expect(fromIdentityDocument({ documentType: 'visa' }).type).toBe('visa');
    expect(fromIdentityDocument({ number: 'N' }).type).toBe('other');
  });
});

// ── review hardening: priced response ───────────────────────────────────────────────────────────

describe('fromPricingResponse — ids restored through the renumbering map (C-3)', () => {
  // OUT_3 (wire id '3', segments '3' + '4') and IN_2 ('2', segment '2') travel as offers '1' / '2'
  // with segments '1' + '2' / '3'; the response echoes those ids, as does `included`.
  const request = toPricingRequest([OUT_3, IN_2]);
  const price = { amount: '900.00', currencyCode: 'INR' };
  const envelope = {
    data: { type: 'flight-offers-pricing', flightOffers: copy(request.body.data.flightOffers) },
    included: {
      bags: {
        1: {
          quantity: 1,
          weight: 15,
          weightUnit: 'KG',
          name: 'CHECKED_BAG',
          price,
          bookableByItinerary: true,
          segmentIds: ['1', '2'],
          travelerIds: ['1', '2', '3'],
        },
        2: {
          quantity: 2,
          name: 'CHECKED_BAG',
          price: { amount: '1700' },
          bookableByItinerary: true,
          segmentIds: ['3'],
          travelerIds: ['1'],
        },
        3: {
          quantity: 1,
          name: 'CHECKED_BAG',
          price,
          bookableByItinerary: false,
          segmentIds: ['1', '2', '3'],
          travelerIds: ['1', '2', '3'],
        },
      },
      'other-services': {
        1: {
          name: 'FAST_TRACK',
          price,
          bookableByTraveler: true,
          bookableByItinerary: true,
          segmentIds: ['3'],
          travelerIds: ['1', '2'],
        },
      },
      'credit-card-fees': { 1: { brand: 'VISA', amount: '10', flightOfferId: '2' } },
      'detailed-fare-rules': {
        1: {
          fareBasis: 'UU1YXSII',
          name: 'ECONOMY VALUE',
          segmentId: '3',
          fareNotes: { descriptions: [{ descriptionType: 'PENALTIES', text: 'NONE' }] },
        },
      },
    },
    warnings: [
      { code: 10151, title: 'NOT PRICED', source: { pointer: '/data/flightOffers/1/price' } },
    ],
    dictionaries: onewayOutFx.dictionaries,
  };
  const before = snapshot(envelope);
  const result = fromPricingResponse(envelope, {
    ctx: CTX,
    previous: [OUT_3, IN_2],
    map: request.map,
  });

  it('gives the priced offers the ids of the offers that were sent, on a copy of the wire object', () => {
    expect(snapshot(envelope)).toBe(before);
    expect(result.offers.map((o) => o.id)).toEqual(['s1:3', 's1:2']);
    // The echoed offers are the request offers, so restoring their ids gives the search offers back.
    expect(result.offers[0].raw).toEqual(OUT_3);
    expect(result.offers[1].raw).toEqual(IN_2);
    expect(result.offers[0].raw).not.toBe(envelope.data.flightOffers[0]);
    expect(envelope.data.flightOffers.map((o) => [o.id, segmentIds(o)])).toEqual([
      ['1', ['1', '2']],
      ['2', ['3']],
    ]);
    expect(result.offers[0].slices[0].segments.map((s) => s.id)).toEqual(['s1:3:3', 's1:3:4']);
    expect(result.offers[1].slices[0].id).toBe('s1:2:0');
    expect(result.offers[1].warnings).toEqual(envelope.warnings);
    expect(result.offers[0].warnings).toBeUndefined();
    expect(result.raw).toBe(envelope);
  });

  it('names and fills the combined offer with the restored offers', () => {
    expect(result.combined.id).toBe('s1:3+2');
    expect(result.combined.raw).toEqual([OUT_3, IN_2]);
    expect(result.combined.slices.map((s) => s.id)).toEqual(['s1:3:0', 's1:2:0']);
    expect(result.combined.price.total).toEqual(INR('31188.94'));
    expect(result.changed).toBe(false);
    expect(result.changes).toEqual([]);
    expect(result.from).toEqual(INR('31188.94'));
    expect(result.to).toEqual(INR('31188.94'));
  });

  it('reports the catalogue, card fees and fare rules in the restored id space', () => {
    const [outBag, inBag, tripBag, fastTrack] = result.catalog.services;
    expect(outBag).toMatchObject({ id: '1', sliceId: 's1:3:0', scope: 'per_passenger_slice' });
    expect(outBag.segmentId).toBeUndefined();
    expect(outBag.meta).toMatchObject({
      segmentIds: ['3', '4'],
      offerId: '3',
      sdkOfferId: 's1:3',
      quantity: 1,
      weight: 15,
      weightUnit: 'KG',
    });
    expect(inBag).toMatchObject({
      id: '2',
      segmentId: 's1:2:2',
      sliceId: 's1:2:0',
      // No currency on the wire: the currency of the offer the bag belongs to.
      price: INR('1700.00'),
      eligiblePassengerTypes: ['ADT'],
    });
    expect(inBag.meta).toMatchObject({
      segmentIds: ['2'],
      offerId: '2',
      sdkOfferId: 's1:2',
      quantity: 2,
    });
    // A bag sold for the whole trip belongs to no single offer.
    expect(tripBag.segmentId).toBeUndefined();
    expect(tripBag.sliceId).toBeUndefined();
    expect(tripBag.meta.segmentIds).toEqual(['3', '4', '2']);
    expect(tripBag.meta).not.toHaveProperty('offerId');
    expect(fastTrack).toMatchObject({
      id: 'other-services:1',
      segmentId: 's1:2:2',
      sliceId: 's1:2:0',
    });
    expect(fastTrack.raw).toBe(envelope.included['other-services']['1']);
    expect(result.cardFees).toEqual([
      {
        id: '1',
        brand: 'VISA',
        amount: INR('10.00'),
        offerId: 's1:2',
        raw: envelope.included['credit-card-fees']['1'],
      },
    ]);
    expect(result.detailedFareRules).toEqual([
      {
        title: 'ECONOMY VALUE — Penalties',
        text: 'NONE',
        fareBasis: 'UU1YXSII',
        segmentId: '2',
        offerId: 's1:2',
        category: 'PENALTIES',
      },
    ]);
  });

  it('accepts the whole request in place of its map, or the map on the context', () => {
    const viaRequest = fromPricingResponse(envelope, { ctx: CTX, map: request });
    const viaCtx = fromPricingResponse(envelope, { ctx: { ...CTX, map: request.map } });
    expect(viaRequest.offers.map((o) => o.id)).toEqual(['s1:3', 's1:2']);
    expect(viaCtx.offers.map((o) => o.id)).toEqual(['s1:3', 's1:2']);
    expect(viaCtx.combined.id).toBe('s1:3+2');
  });

  it('takes the ids as the response carries them when no map is given', () => {
    const plain = fromPricingResponse(envelope, { ctx: CTX, previous: [OUT_3, IN_2] });
    expect(plain.offers.map((o) => o.id)).toEqual(['s1:1', 's1:2']);
    expect(plain.offers[0].raw).toBe(envelope.data.flightOffers[0]);
    expect(plain.combined.id).toBe('s1:3+2');
    expect(plain.catalog.services[1]).toMatchObject({ segmentId: 's1:2:3', sliceId: 's1:2:0' });
    expect(plain.catalog.services[1].meta).toMatchObject({ segmentIds: ['3'], offerId: '2' });
    expect(plain.cardFees[0].offerId).toBe('s1:2');
  });

  it('keeps the very wire object when the map changes nothing (single offer)', () => {
    const single = toPricingRequest([PRICED]);
    const priced = fromPricingResponse(pricingFx, {
      ctx: CTX,
      previous: [PRICED],
      map: single.map,
    });
    expect(priced.offers[0].raw).toBe(PRICED);
    expect(priced.offers[0].id).toBe('s1:1');
    expect(priced.catalog.services[4]).toMatchObject({ segmentId: 's1:1:2', sliceId: 's1:1:0' });
  });

  it('scopes every offer under its own session in fan-out mode, where wire ids collide', () => {
    // Two separate one-way searches both call their offer '2' and its segment '2'.
    const fanout = toPricingRequest([OUT_2, IN_2]);
    const body = {
      data: { flightOffers: copy(fanout.body.data.flightOffers) },
      included: {
        bags: {
          1: {
            quantity: 1,
            name: 'CHECKED_BAG',
            price,
            bookableByItinerary: true,
            segmentIds: ['2'],
            travelerIds: ['1'],
          },
        },
        'credit-card-fees': {
          1: { brand: 'VISA', amount: '5.00', currency: 'INR', flightOfferId: '1' },
        },
      },
    };
    const priced = fromPricingResponse(body, {
      ctx: { sessionId: 's1', sessionIds: ['s1-0', 's1-1'] },
      map: fanout.map,
    });
    expect(priced.offers.map((o) => o.id)).toEqual(['s1-0:2', 's1-1:2']);
    expect(priced.offers.map((o) => o.raw.id)).toEqual(['2', '2']);
    expect(priced.combined.id).toBe('s1:2+2');
    const [bag] = priced.catalog.services;
    expect(bag).toMatchObject({ segmentId: 's1-1:2:2', sliceId: 's1-1:2:0' });
    expect(bag.meta).toMatchObject({ offerId: '2', sdkOfferId: 's1-1:2', segmentIds: ['2'] });
    expect(priced.cardFees[0].offerId).toBe('s1-0:2');
    // The SDK id tells the two offers apart when the bag is folded back in.
    const selection = [
      { id: 'sel', serviceId: '1', type: 'baggage', passengerId: '1', quantity: 1 },
    ];
    const fold = (offer) =>
      servicesOf(toAdditionalServices(selection, offer, { services: priced.catalog.services }))[0];
    expect(fold(priced.offers[0])).toEqual([undefined]);
    expect(fold(priced.offers[1])).toEqual([{ chargeableCheckedBags: { id: '1', quantity: 1 } }]);
    // The combined offer goes back out renumbered.
    expect(toPricingRequest(priced.combined).body.data.flightOffers.map((o) => o.id)).toEqual([
      '1',
      '2',
    ]);
  });
});

describe('fromPricingResponse — what changed (C-21)', () => {
  const quiet = (fx = pricingFx) => ({ ...copy(fx), warnings: [] });

  it('lists every difference with its offer, traveler, segment and both values', () => {
    const result = fromPricingResponse(changedFx, { ctx: CTX, previous: [PRICED] });
    expect(result.changes).toHaveLength(13);
    expect(result.changes[0]).toEqual({
      reason: 'grandTotal',
      offerIndex: 0,
      offerId: 's1:1',
      from: INR('32017.54'),
      to: INR('34411.54'),
    });
    expect(
      result.changes
        .filter((c) => c.reason === 'travelerTotal')
        .map((c) => [c.travelerId, c.from.amount, c.to.amount])
    ).toEqual([
      ['1', '11186.75', '12026.75'],
      ['2', '11186.75', '12026.75'],
      ['3', '8615.56', '9245.56'],
      ['4', '1028.48', '1112.48'],
    ]);
    const classes = result.changes.filter((c) => c.reason === 'class');
    expect(classes).toHaveLength(8);
    expect(classes[1]).toEqual({
      reason: 'class',
      offerIndex: 0,
      offerId: 's1:1',
      travelerId: '1',
      segmentId: 's1:1:11',
      from: 'U',
      to: 'W',
    });
    expect([...new Set(result.changes.map((c) => c.reason))]).toEqual(
      result.changeReasons.filter((reason) => reason !== 'warning')
    );
  });

  it('counts a traveler priced on one side only', () => {
    const fewer = quiet();
    fewer.data.flightOffers[0].travelerPricings.pop();
    const lost = fromPricingResponse(fewer, { ctx: CTX, previous: [PRICED] });
    expect(lost.changed).toBe(true);
    expect(lost.changeReasons).toEqual(['travelerTotal']);
    expect(lost.changes).toEqual([
      {
        reason: 'travelerTotal',
        offerIndex: 0,
        offerId: 's1:1',
        travelerId: '4',
        from: INR('1028.48'),
      },
    ]);
    const gained = fromPricingResponse(quiet(), {
      ctx: CTX,
      previous: [fewer.data.flightOffers[0]],
    });
    expect(gained.changes).toEqual([
      {
        reason: 'travelerTotal',
        offerIndex: 0,
        offerId: 's1:1',
        travelerId: '4',
        to: INR('1028.48'),
      },
    ]);
  });

  it('reports a price that went down, and equal amounts written differently as no change', () => {
    const cheaper = quiet();
    cheaper.data.flightOffers[0].price.grandTotal = '30000';
    const down = fromPricingResponse(cheaper, { ctx: CTX, previous: [PRICED] });
    expect(down.changed).toBe(true);
    expect(down.changeReasons).toEqual(['grandTotal']);
    expect(down.from).toEqual(INR('32017.54'));
    expect(down.to).toEqual(INR('30000.00'));

    const rewritten = quiet();
    rewritten.data.flightOffers[0].price.grandTotal = '32017.540';
    rewritten.data.flightOffers[0].travelerPricings[0].price.total = '11186.750';
    expect(fromPricingResponse(rewritten, { ctx: CTX, previous: [PRICED] }).changed).toBe(false);
  });

  it('flags a currency switch as a currency and a grand-total change', () => {
    const usd = quiet();
    usd.data.flightOffers[0].price.currency = 'USD';
    const result = fromPricingResponse(usd, { ctx: CTX, previous: [PRICED] });
    expect(result.changeReasons).toEqual(['currency', 'grandTotal']);
    expect(result.changes[0]).toEqual({
      reason: 'currency',
      offerIndex: 0,
      offerId: 's1:1',
      from: 'INR',
      to: 'USD',
    });
    expect(result.from).toEqual(INR('32017.54'));
    expect(result.to).toEqual({ amount: '32017.54', currency: 'USD' });
  });

  it('counts a different number of offers as a change', () => {
    const result = fromPricingResponse(quiet(), { ctx: CTX, previous: [PRICED, OUT_2] });
    expect(result.changed).toBe(true);
    expect(result.changeReasons).toEqual(['grandTotal']);
    expect(result.changes).toEqual([]);
    expect(result.from).toEqual(INR('47605.39'));
    expect(result.to).toEqual(INR('32017.54'));
  });

  it('has nothing to compare an unpriced previous offer with', () => {
    const unpriced = { ...PRICED, price: undefined, travelerPricings: undefined };
    const result = fromPricingResponse(quiet(), { ctx: CTX, previous: [unpriced] });
    expect(result.changed).toBe(false);
    expect(result.changes).toEqual([]);
    expect(result.from).toBeUndefined();
    expect(result.to).toEqual(INR('32017.54'));
  });

  it('takes a combined Offer as the previous state of the offers it was made of', () => {
    const request = toPricingRequest([OUT_2, IN_3]);
    const body = { data: { flightOffers: copy(request.body.data.flightOffers) } };
    const first = fromPricingResponse(body, { ctx: CTX, map: request.map });
    const dearer = copy(body);
    dearer.data.flightOffers[1].price.grandTotal = '17000.00';
    const second = fromPricingResponse(dearer, {
      ctx: CTX,
      previous: first.combined,
      map: request.map,
    });
    expect(second.changed).toBe(true);
    expect(second.changes).toEqual([
      {
        reason: 'grandTotal',
        offerIndex: 1,
        offerId: 's1:3',
        from: INR('16863.60'),
        to: INR('17000.00'),
      },
    ]);
    expect(second.from).toEqual(INR('32451.45'));
    expect(second.to).toEqual(INR('32587.85'));
  });

  it('refuses offers that come back priced in different currencies', () => {
    const request = toPricingRequest([OUT_2, IN_3]);
    const mixed = { data: { flightOffers: copy(request.body.data.flightOffers) } };
    mixed.data.flightOffers[1].price.currency = 'EUR';
    let error;
    try {
      fromPricingResponse(mixed, { ctx: CTX, previous: [OUT_2, IN_3] });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0]).toMatchObject({
      path: 'offers[1].price.total.currency',
      code: 'currency_mismatch',
      params: { expected: 'INR', actual: 'EUR' },
    });
  });

  it('reads dictionaries and warnings from meta when the envelope was unwrapped without raw', () => {
    const result = fromPricingResponse(
      {
        data: pricingFx.data,
        meta: {
          dictionaries: { carriers: { AI: 'AIR INDIA TEST' } },
          warnings: pricingFx.warnings,
        },
      },
      { ctx: CTX }
    );
    expect(result.offers[0].owner).toEqual({ code: 'AI', name: 'AIR INDIA TEST' });
    expect(result.warnings).toEqual(pricingFx.warnings);
    expect(result.offers[0].warnings).toEqual(pricingFx.warnings);
  });

  it('lists the segments a seat was requested on as seatMapsAvailable', () => {
    const seated = toAdditionalServices(
      [
        {
          id: 'a',
          type: 'seat',
          passengerId: '1',
          segmentId: 's1:1:11',
          detail: '12A',
          quantity: 1,
        },
        {
          id: 'b',
          type: 'seat',
          passengerId: '2',
          segmentId: 's1:1:11',
          detail: '12B',
          quantity: 1,
        },
      ],
      PRICED
    );
    const result = fromPricingResponse(
      { ...pricingFx, data: { ...pricingFx.data, flightOffers: [seated] } },
      { ctx: CTX }
    );
    expect(result.catalog.seatMapsAvailable).toEqual(['s1:1:11']);
  });

  it('gives every catalogue service an id of its own', () => {
    const { services } = fromPricingResponse(pricingFx, { ctx: CTX }).catalog;
    expect(services.map((s) => s.id)).toEqual([
      '1',
      '2',
      'other-services:1',
      'other-services:2',
      'other-services:3',
    ]);
    expect(new Set(services.map((s) => s.id)).size).toBe(services.length);
  });
});

// ── review hardening: requirements and catalogue ────────────────────────────────────────────────

describe('fromBookingRequirements — merging', () => {
  const tps = [
    { travelerId: '1', travelerType: 'ADULT' },
    { travelerId: '2', travelerType: 'ADULT' },
    { travelerId: '3', travelerType: 'CHILD' },
  ];
  const DOCUMENT_TYPES = ['passport', 'national_id', 'visa'];

  it('ORs a traveler listed twice instead of keeping its last entry, and reads numeric ids', () => {
    const out = fromBookingRequirements(
      {
        travelerRequirements: [
          { travelerId: 1, documentRequired: true, genderRequired: true },
          {
            travelerId: '1',
            documentRequired: false,
            genderRequired: false,
            dateOfBirthRequired: true,
          },
        ],
        threeDomainSecureRequirements: [
          { flightOfferIds: ['1'], is3dsAuthenticationRequired: false },
          { flightOfferIds: ['2'], is3dsAuthenticationRequired: true },
        ],
      },
      tps
    );
    const merged = {
      fields: [
        { path: 'gender', required: true, options: ['M', 'F'] },
        { path: 'dob', required: true },
      ],
      documents: [{ types: DOCUMENT_TYPES, required: true }],
    };
    expect(out.perTraveler).toEqual({ 1: merged });
    expect(out.perType.ADT).toEqual(merged);
    expect(out.perType.CHD).toEqual({ fields: [], documents: [] });
    expect(out.apis).toBe(true);
    expect(out.threeDsRequired).toBe(true);
  });

  it('keeps one traveler optional while the type as a whole is required', () => {
    const out = fromBookingRequirements(
      {
        travelerRequirements: [
          { travelerId: '1', documentRequired: false, dateOfBirthRequired: false },
          { travelerId: '2', documentRequired: true, dateOfBirthRequired: true },
        ],
      },
      tps
    );
    expect(out.perType.ADT.documents).toEqual([{ types: DOCUMENT_TYPES, required: true }]);
    expect(out.perType.ADT.fields).toEqual([{ path: 'dob', required: true }]);
    expect(out.perTraveler['1']).toEqual({
      fields: [{ path: 'dob', required: false }],
      documents: [{ types: DOCUMENT_TYPES, required: false }],
    });
    expect(out.perTraveler['2'].documents[0].required).toBe(true);
    // The per-type rule is its own object: tightening it did not touch the traveler's.
    expect(out.perTraveler['1'].documents[0]).not.toBe(out.perType.ADT.documents[0]);
  });

  it('unites the discount programmes and lets a required residence require the address', () => {
    const out = fromBookingRequirements(
      {
        phoneNumberRequired: true,
        mobilePhoneNumberRequired: false,
        mailingAddressRequired: false,
        travelerRequirements: [
          {
            travelerId: '3',
            spanishResidentDiscountRequired: true,
            airFranceDiscountRequired: true,
            residenceRequired: true,
          },
        ],
      },
      tps
    );
    expect(out.perType.CHD.fields).toEqual([
      { path: 'contact.address', required: true },
      {
        path: 'discountEligibility',
        required: true,
        options: [
          'SPANISH_RESIDENT',
          'AIR_FRANCE_DOMESTIC',
          'AIR_FRANCE_COMBINED',
          'AIR_FRANCE_METROPOLITAN',
        ],
      },
    ]);
    expect(out.perType.ADT).toEqual({ fields: [], documents: [] });
    expect(out.contact).toEqual([
      { path: 'phone.number', required: true, pattern: '^[0-9]{1,15}$' },
      { path: 'phone.type', required: false, options: ['mobile'] },
      { path: 'address', required: true },
    ]);
    expect(out.apis).toBe(false);
  });
});

describe('fromBags / fromOtherServices / fromCreditCardFees — currency and locators', () => {
  it('gives a price without a currency the currency of the offer it belongs to', () => {
    const [bag] = fromBags(
      { 1: { name: 'CHECKED_BAG', quantity: 1, price: { amount: '10' }, segmentIds: ['2'] } },
      { rawOffers: [PRICED] }
    );
    expect(bag.price).toEqual(INR('10.00'));
    // The currency on the wire wins, under either key and in any letter case.
    expect(
      fromOtherServices(
        { 1: { name: 'FAST_TRACK', price: { amount: '7', currency: 'eur' } } },
        { rawOffers: [PRICED] }
      )[0].price
    ).toEqual({ amount: '7.00', currency: 'EUR' });
    // Without any offer the figure is kept as written rather than dropped.
    expect(fromBags({ 1: { name: 'CHECKED_BAG', price: { amount: '10' } } })[0].price).toEqual({
      amount: '10',
      currency: '',
    });
    const fee = { brand: 'VISA', amount: '3', flightOfferId: '1' };
    expect(fromCreditCardFees({ 1: fee }, { sessionId: 's9', rawOffers: [PRICED] })).toEqual([
      { id: '1', brand: 'VISA', amount: INR('3.00'), offerId: 's9:1', raw: fee },
    ]);
    expect(fromCreditCardFees({ 1: fee })[0]).toMatchObject({
      amount: { amount: '3', currency: '' },
      offerId: '1',
    });
  });

  it('reads a bare id where the spec example writes one instead of a list (C-35)', () => {
    const [service] = fromOtherServices(
      {
        1: {
          name: 'FAST_TRACK',
          price: { amount: '350.00', currencyCode: 'INR' },
          bookableByTraveler: true,
          bookableByItinerary: true,
          segmentIds: '11',
          travelerIds: 4,
        },
      },
      { sessionId: 's1', rawOffers: [PRICED], travelerPricings: PRICED.travelerPricings }
    );
    expect(service).toMatchObject({
      id: 'other-services:1',
      segmentId: 's1:1:11',
      sliceId: 's1:1:1',
      scope: 'per_passenger_slice',
      eligiblePassengerTypes: ['INF'],
    });
    expect(service.meta).toEqual({
      segmentIds: ['11'],
      travelerIds: ['4'],
      offerId: '1',
      sdkOfferId: 's1:1',
      bookableByItinerary: true,
      bookableByTraveler: true,
    });
  });

  it('locates a bag covering one whole itinerary as a slice, not as a segment', () => {
    const [bag] = fromBags(
      {
        5: {
          name: 'CHECKED_BAG',
          quantity: 1,
          price: { amount: '1', currencyCode: 'INR' },
          bookableByItinerary: true,
          segmentIds: ['3', '4'],
        },
      },
      { sessionId: 's1', rawOffers: [ROUNDTRIP_3] }
    );
    expect(bag).toMatchObject({ id: '5', sliceId: 's1:3:0', scope: 'per_passenger_slice' });
    expect(bag.segmentId).toBeUndefined();
    expect(bag.eligiblePassengerTypes).toBeUndefined();
  });
});

// ── review hardening: folding ancillaries ───────────────────────────────────────────────────────

describe('toAdditionalServices — what the wire can carry', () => {
  const bag = (over) => ({ id: 'sel', type: 'baggage', passengerId: '1', quantity: 1, ...over });
  const seat = (over) => ({ id: 'sel', type: 'seat', segmentId: 's1:1:2', quantity: 1, ...over });
  const firstOf = (offer, travelerId) => fdbsOf(offer, travelerId)[0].additionalServices;

  it('adds up one bag and replaces it by a different one, never mixing the two', () => {
    const same = toAdditionalServices(
      [bag({ serviceId: '1' }), bag({ serviceId: '1', quantity: 2 })],
      PRICED
    );
    expect(firstOf(same, '1')).toEqual({ chargeableCheckedBags: { id: '1', quantity: 3 } });
    const other = toAdditionalServices(
      [bag({ serviceId: '1', quantity: 2 }), bag({ serviceId: '2' })],
      PRICED
    );
    expect(firstOf(other, '1')).toEqual({ chargeableCheckedBags: { id: '2', quantity: 1 } });
    const anonymous = toAdditionalServices([bag({}), bag({})], PRICED);
    expect(firstOf(anonymous, '1')).toEqual({ chargeableCheckedBags: { quantity: 2 } });
    // An empty id is no id for a bag either: it is not sent as `id: ''`.
    const blank = toAdditionalServices([bag({ serviceId: '' }), bag({ serviceId: ' ' })], PRICED);
    expect(firstOf(blank, '1')).toEqual({ chargeableCheckedBags: { quantity: 2 } });
    const noId = toAdditionalServices([bag({ serviceId: {} }), bag({ serviceId: NaN })], PRICED);
    expect(firstOf(noId, '1')).toEqual({ chargeableCheckedBags: { quantity: 2 } });
    // Checked and cabin bags live side by side.
    const both = toAdditionalServices(
      [bag({ serviceId: '1' }), bag({ serviceId: '4', type: 'cabin_baggage' })],
      PRICED
    );
    expect(firstOf(both, '1')).toEqual({
      chargeableCheckedBags: { id: '1', quantity: 1 },
      chargeableCabinBags: { id: '4', quantity: 1 },
    });
  });

  it('floors odd quantities at one unit', () => {
    const quantityOf = (quantity) =>
      firstOf(toAdditionalServices([bag({ serviceId: '1', quantity })], PRICED), '1')
        .chargeableCheckedBags.quantity;
    expect([0, -2, 2.9, '3', undefined, 'many'].map(quantityOf)).toEqual([1, 1, 2, 3, 1, 1]);
  });

  it(
    'writes the seat number in the schema spelling and sends nothing that is not one',
    SLOW,
    () => {
      const seatOf = (detail, over = {}) =>
        firstOf(toAdditionalServices([seat({ passengerId: '2', detail, ...over })], PRICED), '2');
      expect(seatOf('12a')).toEqual({ chargeableSeat: { number: '12A' } });
      expect(seatOf(' 12 a ')).toEqual({ chargeableSeat: { number: '12A' } });
      expect(seatOf('012A')).toEqual({ chargeableSeat: { number: '12A' } });
      expect(seatOf('Seat 7 c (window)')).toEqual({ chargeableSeat: { number: '7C' } });
      expect(seatOf('window')).toBeUndefined();
      expect(seatOf('row 12 exit')).toBeUndefined();
      expect(seatOf(undefined)).toBeUndefined();
      expect(seatOf('window', { serviceId: 'st_1' })).toEqual({ chargeableSeat: { id: 'st_1' } });
      // An empty or blank service id is no id: with no seat number either, nothing is emitted —
      // never `chargeableSeat { id: '' }` — and the segment keeps no empty additionalServices.
      for (const serviceId of ['', '   ', 's1:', null]) {
        expect(seatOf('window', { serviceId })).toBeUndefined();
        expect(seatOf(undefined, { serviceId })).toBeUndefined();
        expect(seatOf('12a', { serviceId })).toEqual({ chargeableSeat: { number: '12A' } });
        const nothing = toAdditionalServices(
          [seat({ passengerId: '2', detail: 'aisle', serviceId })],
          PRICED
        );
        expect(servicesOf(nothing).flat()).toEqual(new Array(8).fill(undefined));
        expect(snapshot(nothing)).not.toContain('chargeableSeat');
      }
      // A numeric id is an id.
      expect(seatOf('window', { serviceId: 0 })).toEqual({ chargeableSeat: { id: '0' } });
      // What is no id at all is not turned into one (`'[object Object]'`, `'true'`, `'NaN'`).
      for (const serviceId of [{}, [], ['st_1'], true, false, NaN, Infinity, () => 'st_1']) {
        expect(seatOf('window', { serviceId })).toBeUndefined();
        expect(seatOf('12a', { serviceId })).toEqual({ chargeableSeat: { number: '12A' } });
      }
      const out = toAdditionalServices(
        [seat({ passengerId: '2', detail: 'Seat 33d', serviceId: 'st_9' })],
        PRICED
      );
      expect(firstOf(out, '2')).toEqual({ chargeableSeat: { id: 'st_9', number: '33D' } });
      expectValid(PRICING, 'FlightOffer', rfc(out));
    }
  );

  it('gives a seat to one seated traveler only, never to a lap infant', () => {
    const nobody = [
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
    ];
    // Four travelers and no passenger named: whose seat would it be?
    expect(servicesOf(toAdditionalServices([seat({ detail: '12A' })], PRICED))).toEqual(nobody);
    // Traveler 4 is the HELD_INFANT.
    expect(
      servicesOf(toAdditionalServices([seat({ detail: '12A', passengerId: '4' })], PRICED))
    ).toEqual(nobody);
    // An adult with a lap infant: the seat can only be the adult's.
    const pair = {
      ...PRICED,
      travelerPricings: [PRICED.travelerPricings[0], PRICED.travelerPricings[3]],
    };
    expect(servicesOf(toAdditionalServices([seat({ detail: '12A' })], pair))).toEqual([
      [{ chargeableSeat: { number: '12A' } }, undefined],
      [undefined, undefined],
    ]);
  });

  it('ignores a selection for a traveler, segment or slice the offer does not have', () => {
    const out = toAdditionalServices(
      [
        bag({ serviceId: '1', passengerId: '9' }),
        bag({ serviceId: '1', segmentId: 's1:1:99' }),
        bag({ serviceId: '1', sliceId: 's1:1:5' }),
        { id: 'x', serviceId: 'ins', type: 'insurance', quantity: 1 },
        { id: 'y', serviceId: 'z', quantity: 1 },
        null,
      ],
      PRICED
    );
    expect(servicesOf(out).flat()).toEqual(new Array(8).fill(undefined));
  });

  it(
    'folds a bag the way its catalogue entry prices it, and a service only where it is sold',
    SLOW,
    () => {
      // pricing.json: bag '2' = 1 × 15 KG for travelers 1–3 (not the infant); fast track on segment '2'.
      const { catalog } = fromPricingResponse(pricingFx, { ctx: CTX });
      const selections = [
        { id: 'a', serviceId: '2', type: 'baggage', quantity: 1 },
        { id: 'b', serviceId: 'other-services:3', type: 'fast_track', quantity: 1 },
      ];
      const before = snapshot([selections, catalog.services.map((s) => s.meta)]);
      const out = toAdditionalServices(selections, PRICED, { services: catalog.services });
      expect(snapshot([selections, catalog.services.map((s) => s.meta)])).toBe(before);
      const wireBag = { id: '2', quantity: 1, weight: 15, weightUnit: 'KG' };
      const sold = [
        { chargeableCheckedBags: wireBag, otherServices: ['FAST_TRACK'] },
        { chargeableCheckedBags: wireBag },
      ];
      expect(servicesOf(out)).toEqual([sold, sold, sold, [undefined, undefined]]);
      expectValid(PRICING, 'FlightOffer', rfc(out));
      // The catalogue itself is accepted too; without it the selection goes everywhere, bare.
      expect(toAdditionalServices(selections, PRICED, { catalog })).toEqual(out);
      expect(servicesOf(toAdditionalServices(selections, PRICED))[3]).toEqual([
        { chargeableCheckedBags: { id: '2', quantity: 1 }, otherServices: ['FAST_TRACK'] },
        { chargeableCheckedBags: { id: '2', quantity: 1 }, otherServices: ['FAST_TRACK'] },
      ]);
    }
  );

  it('multiplies the selected units by the pieces of the bag option', () => {
    const services = [
      {
        id: '7',
        type: 'baggage',
        label: '2 bags',
        price: INR('3000.00'),
        scope: 'per_passenger',
        meta: { quantity: 2 },
      },
      {
        id: '8',
        type: 'cabin_baggage',
        label: '8 KG',
        price: INR('500.00'),
        scope: 'per_passenger',
        meta: { weight: 18, weightUnit: 'lb' },
      },
    ];
    const out = toAdditionalServices(
      [bag({ serviceId: '7', quantity: 2 }), bag({ serviceId: '8', type: 'cabin_baggage' })],
      PRICED,
      { services }
    );
    expect(firstOf(out, '1')).toEqual({
      chargeableCheckedBags: { id: '7', quantity: 4 },
      chargeableCabinBags: { id: '8', quantity: 1, weight: 18, weightUnit: 'LB' },
    });
    // An entry of another kind under the same id is not this selection's service.
    const mismatch = toAdditionalServices([bag({ serviceId: '8' })], PRICED, { services });
    expect(firstOf(mismatch, '1')).toEqual({ chargeableCheckedBags: { id: '8', quantity: 1 } });
  });

  it('leaves out a service that belongs to another offer, by wire id and by SDK id', () => {
    const selection = [bag({ serviceId: '1' })];
    const folded = (offer, meta) =>
      servicesOf(
        toAdditionalServices(selection, offer, {
          services: [
            {
              id: '1',
              type: 'baggage',
              label: 'Bag',
              price: INR('1.00'),
              scope: 'per_passenger',
              meta,
            },
          ],
        })
      )[0][0];
    expect(folded(PRICED, { offerId: '1' })).toEqual({
      chargeableCheckedBags: { id: '1', quantity: 1 },
    });
    expect(folded(PRICED, { offerId: '2' })).toBeUndefined();
    const offer = fromFlightOffer(PRICED, CTX);
    expect(folded(offer, { offerId: '1', sdkOfferId: 's1:1' })).toBeDefined();
    expect(folded(offer, { offerId: '1', sdkOfferId: 's2:1' })).toBeUndefined();
    // A bare wire object has no SDK id to be told apart by.
    expect(folded(PRICED, { offerId: '1', sdkOfferId: 's2:1' })).toBeDefined();
  });

  it('reads the example spelling fareDetailBySegment (C-35)', () => {
    const misspelt = copy(PRICED);
    for (const tp of misspelt.travelerPricings) {
      tp.fareDetailBySegment = tp.fareDetailsBySegment;
      delete tp.fareDetailsBySegment;
    }
    const out = toAdditionalServices([bag({ serviceId: '2', segmentId: '11' })], misspelt);
    expect(out.travelerPricings[0].fareDetailBySegment.map((f) => f.additionalServices)).toEqual([
      undefined,
      { chargeableCheckedBags: { id: '2', quantity: 1 } },
    ]);
    expect(out.travelerPricings[1].fareDetailBySegment[0].additionalServices).toBeUndefined();
  });
});

// ── review hardening: combined offers ───────────────────────────────────────────────────────────

describe('combineOffers — merging', () => {
  const request = toPricingRequest([OUT_2, IN_3]);
  const [rawOut, rawIn] = request.body.data.flightOffers;
  const ctx = { ...CTX, dictionaries: onewayOutFx.dictionaries };
  const outOffer = fromFlightOffer(rawOut, ctx);
  const inOffer = fromFlightOffer(rawIn, ctx);
  const withConditions = (offer, conditions) => ({ ...offer, conditions });
  const bare = (offer) => {
    const out = { ...offer };
    delete out.raw;
    return out;
  };

  it('does not repeat the session in ids that already are SDK ids', () => {
    expect(combineOffers([outOffer, inOffer], { ...CTX, ids: ['s1:2', 's1:3'] }).id).toBe('s1:2+3');
    expect(combineOffers([outOffer, inOffer], { ...CTX, ids: ['2', 3] }).id).toBe('s1:2+3');
    // Ids of another session are kept whole; a list of the wrong length is ignored.
    expect(combineOffers([outOffer, inOffer], { ...CTX, ids: ['s7:2', '3'] }).id).toBe('s1:s7:2+3');
    expect(combineOffers([outOffer, inOffer], { ...CTX, ids: ['2'] }).id).toBe('s1:1+2');
    // Offers without a raw payload are named by their own ids, unscoped.
    expect(combineOffers([bare(outOffer), bare(inOffer)], CTX).id).toBe('s1:1+2');
    expect(combineOffers([bare(outOffer), bare(inOffer)]).id).toBe('1+2');
  });

  it('flattens an offer that is already combined', () => {
    const pair = combineOffers([outOffer, inOffer], CTX);
    const third = fromFlightOffer({ ...rawOut, id: '7' }, ctx);
    const triple = combineOffers([pair, third], CTX);
    expect(triple.id).toBe('s1:1+2+7');
    expect(triple.raw).toEqual([rawOut, rawIn, { ...rawOut, id: '7' }]);
    expect(triple.slices).toHaveLength(3);
    expect(triple.tickets.map((t) => t.id)).toEqual(['s1:1:t1', 's1:2:t1', 's1:7:t1']);
    expect(triple.price.total).toEqual(INR('48039.30'));
  });

  it('never mutates the offers it combines', () => {
    const before = snapshot([outOffer, inOffer]);
    const combined = combineOffers([outOffer, inOffer], CTX);
    combined.passengers[0].travelerIds.push('99');
    combined.passengers[0].unit.total.amount = '0';
    expect(snapshot([outOffer, inOffer])).toBe(before);
  });

  it('counts unknown conditions as restrictive and keeps a yes only when every offer says so', () => {
    const flexible = { refundable: true, changeable: true, holdAllowed: true };
    expect(
      combineOffers([withConditions(outOffer, flexible), withConditions(inOffer, flexible)], CTX)
        .conditions
    ).toEqual(flexible);
    expect(
      combineOffers([withConditions(outOffer, flexible), withConditions(inOffer, undefined)], CTX)
        .conditions
    ).toEqual({ refundable: false, changeable: false, holdAllowed: true });
    expect(
      combineOffers(
        [
          withConditions(outOffer, { refundable: 'partial', changeable: true }),
          withConditions(inOffer, { refundable: true, changeable: true, holdAllowed: false }),
        ],
        CTX
      ).conditions
    ).toEqual({ refundable: 'partial', changeable: true, holdAllowed: false });
    // Penalties in different currencies cannot be ranked: the first one stands.
    expect(
      combineOffers(
        [
          withConditions(outOffer, { ...flexible, changePenalty: INR('100.00') }),
          withConditions(inOffer, {
            ...flexible,
            changePenalty: { amount: '50.00', currency: 'EUR' },
          }),
        ],
        CTX
      ).conditions.changePenalty
    ).toEqual(INR('100.00'));
  });

  it('orders deadlines by instant when they state their offset, by text otherwise', () => {
    // 23:30 at +05:30 is 18:00Z, before 20:00Z — although it sorts after it as text.
    const early = '2027-10-20T23:30:00+05:30';
    const late = '2027-10-20T20:00:00Z';
    const combined = combineOffers(
      [
        {
          ...withConditions(outOffer, { refundable: true, changeable: true, voidUntil: late }),
          expiresAt: late,
        },
        {
          ...withConditions(inOffer, { refundable: true, changeable: true, voidUntil: early }),
          expiresAt: early,
        },
      ],
      CTX
    );
    expect(combined.expiresAt).toBe(early);
    expect(combined.conditions.voidUntil).toBe(early);
    const local = combineOffers(
      [
        { ...outOffer, expiresAt: '2027-10-20T23:30:00', lastTicketingDate: '2027-10-21' },
        { ...inOffer, expiresAt: '2027-10-20T20:00:00', lastTicketingDate: '2027-10-20' },
      ],
      CTX
    );
    expect(local.expiresAt).toBe('2027-10-20T20:00:00');
    expect(local.lastTicketingDate).toBe('2027-10-20');
  });

  it('sums emissions only when every offer states them', () => {
    const emissions = (a, b) =>
      combineOffers(
        [
          { ...outOffer, emissionsKg: a },
          { ...inOffer, emissionsKg: b },
        ],
        CTX
      ).emissionsKg;
    expect(emissions(95.3, 104.9)).toBe(200.2);
    expect(emissions(95.3, undefined)).toBeUndefined();
    expect(emissions(undefined, undefined)).toBeUndefined();
  });

  it('merges passenger groups by type and sums every price member', () => {
    const unit = (total) => ({
      total: INR(total),
      base: INR(total),
      taxes: INR('0.00'),
      fees: INR('0.00'),
      perPax: INR(total),
    });
    const a = {
      ...outOffer,
      price: {
        ...outOffer.price,
        discounts: INR('10.00'),
        ancillaries: INR('5.00'),
        billing: { amount: '100.00', currency: 'EUR' },
      },
      passengers: [
        {
          type: 'ADT',
          count: 2,
          unit: unit('100.00'),
          fareOption: 'STANDARD',
          travelerIds: ['1', '2'],
        },
      ],
    };
    const b = {
      ...inOffer,
      price: {
        ...inOffer.price,
        ancillaries: INR('7.50'),
        billing: { amount: '80.00', currency: 'EUR' },
      },
      passengers: [
        { type: 'ADT', count: 1, unit: unit('50.00'), travelerIds: ['2', '5'] },
        { type: 'CHD', count: 1, unit: unit('30.00') },
      ],
    };
    const combined = combineOffers([a, b], CTX);
    expect(combined.passengers).toEqual([
      {
        type: 'ADT',
        count: 2,
        unit: unit('150.00'),
        fareOption: 'STANDARD',
        travelerIds: ['1', '2', '5'],
      },
      { type: 'CHD', count: 1, unit: unit('30.00') },
    ]);
    expect(combined.price.discounts).toEqual(INR('10.00'));
    expect(combined.price.ancillaries).toEqual(INR('12.50'));
    expect(combined.price.billing).toEqual({ amount: '180.00', currency: 'EUR' });
    expect(combined.price.perPax.amount).toBe(
      (Number(outOffer.price.perPax.amount) + Number(inOffer.price.perPax.amount)).toFixed(2)
    );
    // Billing figures in different currencies are not added up.
    const usd = { ...b, price: { ...b.price, billing: { amount: '90.00', currency: 'USD' } } };
    expect(combineOffers([a, usd], CTX).price.billing).toBeUndefined();
  });

  it('compares currencies whatever their letter case and refuses an unpriced offer', () => {
    const lower = {
      ...inOffer,
      price: { ...inOffer.price, total: { ...inOffer.price.total, currency: 'inr' } },
    };
    expect(combineOffers([outOffer, lower], CTX).price.total).toEqual(INR('32451.45'));
    let error;
    try {
      combineOffers([outOffer, { ...inOffer, price: undefined }], CTX);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0]).toMatchObject({
      path: 'offers[1].price.total.currency',
      code: 'currency_mismatch',
      params: { expected: 'INR', actual: '' },
    });
  });
});

describe('fromPricingResponse — chargeable bags already on the offer', () => {
  it('prices the bag rule from the bag option it names in included.bags', () => {
    const before = snapshot(pricingFx);
    const result = fromPricingResponse(pricingFx, { ctx: CTX });
    const itemOf = (offer, paxType, segmentId) =>
      offer.baggage.items.find((i) => i.paxType === paxType && i.segmentId === segmentId);
    // Travelers 1–3 carry bag option '1' (10 KG, INR 1500) on both segments; the infant carries none.
    const adult = itemOf(result.offers[0], 'ADT', 's1:1:11');
    expect(adult.checked).toEqual([
      { included: true, weightKg: 15 },
      { included: false, weightKg: 10, price: INR('1500.00') },
    ]);
    expect(itemOf(result.offers[0], 'CHD', 's1:1:2').checked[1].price).toEqual(INR('1500.00'));
    expect(itemOf(result.offers[0], 'INF', 's1:1:2').checked).toEqual([
      { included: true, weightKg: 15 },
    ]);
    // The price is the rule's own object, and nothing of the envelope moved.
    expect(adult.checked[1].price).not.toBe(result.catalog.services[0].price);
    expect(snapshot(pricingFx)).toBe(before);
    // Without `included` there is no option to read a price from.
    const bare = fromPricingResponse(pricingFx.data, { ctx: CTX });
    expect(itemOf(bare.offers[0], 'ADT', 's1:1:11').checked[1]).toEqual({
      included: false,
      weightKg: 10,
    });
  });

  it('follows the restored segment ids of a renumbered request', () => {
    const carrying = toAdditionalServices(
      [{ id: 'sel', serviceId: '2', type: 'baggage', passengerId: '1', quantity: 1 }],
      IN_2
    );
    const request = toPricingRequest([OUT_3, carrying]);
    const body = {
      data: { flightOffers: copy(request.body.data.flightOffers) },
      included: {
        bags: {
          2: {
            quantity: 1,
            name: 'CHECKED_BAG',
            price: { amount: '1700.00', currencyCode: 'INR' },
            bookableByItinerary: true,
            segmentIds: ['3'],
            travelerIds: ['1'],
          },
        },
      },
    };
    const { offers } = fromPricingResponse(body, { ctx: CTX, map: request.map });
    const adult = offers[1].baggage.items.find((i) => i.paxType === 'ADT');
    expect(adult.segmentId).toBe('s1:2:2');
    expect(adult.checked.find((rule) => rule.included === false)).toEqual({
      included: false,
      quantity: 1,
      price: INR('1700.00'),
    });
    expect(offers[0].baggage.items.every((i) => i.checked.every((rule) => rule.included))).toBe(
      true
    );
  });
});

describe('enums on the wire — card brands and contact purposes', () => {
  it('quotes card fees only for brands of the PaymentBrand enum', SLOW, () => {
    const { body, query } = toPricingRequest(ROUNDTRIP_2, {
      payments: [
        { brand: 'RuPay' },
        { brand: 'upi', bin: '508500 12' },
        { brand: 'visa ixaris' },
        { brand: 'Master Card', binNumber: '5555-55' },
        { brand: 'PYTON' },
      ],
    });
    expect(body.data.payments).toEqual([
      { binNumber: 508500, flightOfferIds: ['2'] },
      { brand: 'VISA_IXARIS', flightOfferIds: ['2'] },
      { brand: 'MASTERCARD', binNumber: 555555, flightOfferIds: ['2'] },
      { brand: 'PYTON', flightOfferIds: ['2'] },
    ]);
    expect(query.include).toEqual(['credit-card-fees']);
    expectValid(PRICING, 'FlightOfferPricingIn', withRfcOffers(body.data));
    // Nothing Amadeus could quote: no payments, no include.
    const none = toPricingRequest(ROUNDTRIP_2, { payments: [{ brand: 'RuPay' }] });
    expect(none.body.data.payments).toBeUndefined();
    expect(none.query).toEqual({ forceClass: true });
  });

  it('sends a contact purpose only as a ContactPurpose value', SLOW, () => {
    expect(toContact(CONTACT, 'standard-without-transmission').purpose).toBe(
      'STANDARD_WITHOUT_TRANSMISSION'
    );
    expect(toContact(CONTACT, 'Invoice').purpose).toBe('INVOICE');
    expect(toContact(CONTACT, undefined).purpose).toBe('STANDARD');
    const odd = toContact(CONTACT, 'billing');
    expect(odd.purpose).toBe('STANDARD');
    expect(odd.emailAddress).toBe('lead@example.com');
    expectValid(ORDERS, 'Contact', odd);
  });

  it('does not let a hostile wire id re-point the prototype of the id map', () => {
    const { map } = toPricingRequest([{ ...ROUNDTRIP_2, id: '__proto__' }]);
    expect(Object.getPrototypeOf(map.offers)).toBe(Object.prototype);
    expect(Object.keys(map.offers)).toEqual([]);
    expect(map.byIndex).toHaveLength(1);
  });
});

describe('toAdditionalServices — combined offers', () => {
  it('refuses a combined offer: its flight offers are folded one at a time', () => {
    const request = toPricingRequest([OUT_2, IN_3]);
    const { combined } = fromPricingResponse(
      { data: { flightOffers: copy(request.body.data.flightOffers) } },
      { ctx: CTX, map: request.map }
    );
    const selection = [{ id: 'sel', serviceId: '1', type: 'baggage', quantity: 1 }];
    let error;
    try {
      toAdditionalServices(selection, combined);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues).toEqual([
      {
        path: 'offer.raw',
        code: 'combined_offer',
        message: expect.any(String),
        params: { offers: 2 },
      },
    ]);
    const folded = combined.raw.map((raw) => toAdditionalServices(selection, raw));
    expect(folded.map((offer) => offer.id)).toEqual(['2', '3']);
    expect(servicesOf(folded[1])[0]).toEqual([{ chargeableCheckedBags: { id: '1', quantity: 1 } }]);
    // … and the pair goes back out renumbered, bags included.
    const next = toPricingRequest(folded);
    expect(next.body.data.flightOffers.map((o) => o.id)).toEqual(['1', '2']);
    expect(servicesOf(next.body.data.flightOffers[1])[3]).toEqual([
      { chargeableCheckedBags: { id: '1', quantity: 1 } },
    ]);
  });
});

describe('included maps — shapes the spec examples allow (C-35)', () => {
  const price = { amount: '5', currencyCode: 'EUR' };

  it('reads one entry given bare, a list, and a map with stray members', () => {
    expect(
      fromBags({ quantity: 1, name: 'CHECKED_BAG', price }).map((s) => [s.id, s.label])
    ).toEqual([['1', '1 bag']]);
    expect(fromOtherServices({ name: 'FAST_TRACK', price }).map((s) => s.id)).toEqual([
      'other-services:1',
    ]);
    expect(fromCreditCardFees({ brand: 'VISA', amount: '3', currency: 'EUR' })).toHaveLength(1);
    expect(
      fromBags([{ name: 'CHECKED_BAG', price }, null, { name: 'CABIN_BAG', price }]).map((s) => [
        s.id,
        s.type,
      ])
    ).toEqual([
      ['1', 'baggage'],
      ['3', 'cabin_baggage'],
    ]);
    expect(
      fromBags({ 4: { name: 'CHECKED_BAG', price }, note: 'two options', 5: null }).map((s) => s.id)
    ).toEqual(['4']);
  });

  it('accepts either spelling of the response type (C-21)', () => {
    const singular = { ...pricingFx, data: { ...pricingFx.data, type: 'flight-offer-pricing' } };
    expect(pricingFx.data.type).toBe('flight-offers-pricing');
    expect(fromPricingResponse(singular, { ctx: CTX }).offers[0].id).toBe('s1:1');
    expect(toPricingRequest(PRICED).body.data.type).toBe('flight-offers-pricing');
  });
});
