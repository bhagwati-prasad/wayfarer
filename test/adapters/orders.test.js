import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  toFlightOrderRequest,
  toHoldAgreement,
  toPatchRequest,
  toIssuanceRequest,
  fromFlightOrder,
  deriveStatus,
  fromTickets,
  fromAssociatedRecords,
  fromFormOfPayments,
  fromTicketingAgreement,
  fromTravelerRecord,
  fromContacts,
  fromRebookRules,
  fromRefundPreview,
  selectOrderByReference,
  toTrip,
  fromRemarks,
} from '../../src/adapters/amadeus/orders.js';
import { fromFlightOffer } from '../../src/adapters/amadeus/search.js';
import { ValidationError } from '../../src/errors/index.js';
import { expectValid } from '../helpers/swagger.js';

const ORDERS = 'FlightCreateOrders';
const MANAGEMENT = 'FlightOrderManagement';
const ISSUE = 'FlightOrderIssue';
// Each expectValid() compiles the (large) spec; give the schema checks room.
const SLOW = { timeout: 60_000 };

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, '../../src/mock/fixtures/amadeus');
const load = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const pricingFx = load('pricing.json');
const createdFx = load('order-created.json');
const heldFx = load('order-held.json');
const ticketedFx = load('order-ticketed.json');
const byReferenceFx = load('order-by-reference.json');
const issuanceFx = load('issuance.json');

const PRICED = pricingFx.data.flightOffers[0];
const ORDER_ID = 'eJzTd9f3NjIJdzUGAAp%2FAiY%3D';
const HELD_ID = 'eJzTd9cPCzMxMzcBAAyBAjc%3D';
const OFFICE_TZ = 'Asia/Kolkata';
const INR = (amount) => ({ amount, currency: 'INR' });
const TOTAL = INR('32017.54');

const copy = (v) => JSON.parse(JSON.stringify(v));
const snapshot = (v) => JSON.stringify(v);
/** A converted object without its `raw` members (for whole-object comparisons). */
const strip = (v) =>
  JSON.parse(JSON.stringify(v, (key, value) => (key === 'raw' ? undefined : value)));
/** The order of a fixture with some members replaced. */
const orderWith = (fx, patch) => ({ ...copy(fx.data), ...patch });
/** A copy of the ticketed order whose segments carry the given booking statuses / flags. */
function withSegments(change) {
  const order = copy(ticketedFx.data);
  let index = 0;
  for (const itinerary of order.flightOffers[0].itineraries) {
    for (const segment of itinerary.segments) Object.assign(segment, change(segment, index++));
  }
  return order;
}

/**
 * Amadeus `departure.at` / `arrival.at` are local wall‑clock strings although the schema says
 * `format: date-time` (C‑1); ajv‑formats enforces RFC 3339, so structural checks run on a copy with the
 * timestamps pinned to `Z`. Nothing else is touched.
 */
function rfc(offer) {
  const at = (v) => (typeof v === 'string' && /T\d{2}:\d{2}:\d{2}$/.test(v) ? `${v}Z` : v);
  if (!Array.isArray(offer.itineraries)) return offer;
  return {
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
}
const withRfcOffers = (data) =>
  data.flightOffers ? { ...data, flightOffers: data.flightOffers.map(rfc) } : data;

// ── capture inputs ──────────────────────────────────────────────────────────────────────────────

const GST = {
  number: '29ABCDE1234F1Z5',
  company: 'Acme Travels Pvt Ltd',
  address: '7 Residency Rd, Bengaluru',
};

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
  gst: GST,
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
      },
    ],
    knownTravelerNumber: 'KTN123',
    loyalty: [{ airline: 'ai', number: '12345' }],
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
  },
  { type: 'CHD', firstName: 'Ira', lastName: 'Sharma', gender: 'F', dob: '2018-03-03' },
  {
    type: 'INF',
    firstName: 'Vir',
    lastName: 'Sharma',
    gender: 'M',
    dob: '2025-06-06',
    associatedAdultId: 'tp_9',
  },
];

const SLOTS = [
  { id: '1', type: 'ADT', index: 0 },
  { id: '2', type: 'ADT', index: 1, travelerId: 'tp_9' },
  { id: '3', type: 'CHD', index: 2 },
  { id: '4', type: 'INF', index: 3 },
];

const OFFER = fromFlightOffer(PRICED, { sessionId: 's1' });
const itineraryOf = (extra = {}) => ({
  id: 'it_1',
  status: 'active',
  offers: [OFFER],
  slots: SLOTS,
  ancillaries: [],
  ...extra,
});

// ── toFlightOrderRequest ────────────────────────────────────────────────────────────────────────

describe('toFlightOrderRequest', () => {
  const build = (options = {}, itinerary = itineraryOf()) =>
    toFlightOrderRequest(itinerary, { travelers: TRAVELERS, contact: CONTACT, ...options });

  it(
    'builds the Create Orders body for 2 adults + 1 child + 1 infant with GST and validates against FlightOrder',
    SLOW,
    () => {
      const itinerary = itineraryOf();
      const before = snapshot([itinerary, TRAVELERS, CONTACT]);
      const { data } = build(
        {
          metadata: { channel: 'web', campaign: 'diwali 2026', nested: { a: 1 }, optIn: true },
          ticketingAgreement: { option: 'DELAY_TO_CANCEL', delay: '1D' },
          formOfPayments: ['cash'],
          remarks: ['WINDOW SEAT PLEASE', { text: 'WCHR', airlineCode: 'ai', travelerIds: ['1'] }],
        },
        itinerary
      );

      expect(data.type).toBe('flight-order');
      // priced offers verbatim, as deep copies
      expect(data.flightOffers).toEqual([PRICED]);
      expect(data.flightOffers[0]).not.toBe(PRICED);

      // travelers carry the travelerPricings ids; the lead holds the booking contact
      expect(data.travelers.map((t) => t.id)).toEqual(['1', '2', '3', '4']);
      expect(data.travelers.map((t) => t.id)).toEqual(
        PRICED.travelerPricings.map((tp) => tp.travelerId)
      );
      expect(data.travelers[0]).toMatchObject({
        dateOfBirth: '1988-02-14',
        gender: 'MALE',
        name: { firstName: 'Arjun', middleName: 'K', lastName: 'Sharma' },
        contact: {
          emailAddress: 'lead@example.com',
          phones: [{ deviceType: 'MOBILE', countryCallingCode: '91', number: '9876543210' }],
        },
        emergencyContact: { addresseeName: 'Ravi Kumar', countryCode: 'IN', number: '9123456789' },
        loyaltyPrograms: [{ programOwner: 'AI', id: '12345' }],
      });
      expect(data.travelers[0].documents.map((d) => d.documentType)).toEqual([
        'PASSPORT',
        'KNOWN_TRAVELER',
      ]);
      expect(data.travelers[1].contact.emailAddress).toBe('priya@example.com');
      expect(data.travelers[2]).toEqual({
        id: '3',
        dateOfBirth: '2018-03-03',
        gender: 'FEMALE',
        name: { firstName: 'Ira', lastName: 'Sharma' },
      });
      // the infant's adult is named by SDK traveler id and travels as wire id
      expect(data.travelers[3].associatedAdultId).toBe('2');

      // contact fan-out: STANDARD + INVOICE (C-26)
      expect(data.contacts.map((c) => c.purpose)).toEqual(['STANDARD', 'INVOICE']);
      expect(data.contacts[0]).toMatchObject({
        addresseeName: { firstName: 'Arjun', lastName: 'Sharma' },
        emailAddress: 'lead@example.com',
        companyName: 'Acme',
        language: 'EN',
        address: { lines: ['12 MG Road', 'Flat 4B'], cityName: 'Bengaluru', countryCode: 'IN' },
      });
      expect(data.contacts[1]).toMatchObject({
        companyName: 'Acme Travels Pvt Ltd',
        emailAddress: 'lead@example.com',
        address: { lines: ['7 Residency Rd, Bengaluru'], countryCode: 'IN' },
      });

      // remarks: metadata, the GST number as INVOICE remark, the caller's own
      expect(data.remarks.general).toEqual([
        { subType: 'GENERAL_MISCELLANEOUS', text: 'META CHANNEL web' },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'META CAMPAIGN diwali 2026' },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'META OPTIN true' },
        {
          subType: 'INVOICE',
          text: 'GSTIN 29ABCDE1234F1Z5 ACME TRAVELS PVT LTD',
          flightOfferIds: ['1'],
        },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'WINDOW SEAT PLEASE' },
      ]);
      expect(data.remarks.airline).toEqual([
        {
          subType: 'OTHER_SERVICE_INFORMATION',
          airlineCode: 'AI',
          text: 'WCHR',
          travelerIds: ['1'],
        },
      ]);

      expect(data.ticketingAgreement).toEqual({ option: 'DELAY_TO_CANCEL', delay: '1D' });
      expect(data.formOfPayments).toEqual([{ other: { method: 'CASH' } }]);

      expectValid(ORDERS, 'FlightOrder', withRfcOffers(data));
      expect(snapshot([itinerary, TRAVELERS, CONTACT])).toBe(before);
    }
  );

  it('omits what was not asked for: no agreement, no form of payment, no remarks without GST or metadata', () => {
    const plain = { ...CONTACT };
    delete plain.gst;
    const { data } = build({ contact: plain });
    expect(Object.keys(data)).toEqual(['type', 'flightOffers', 'travelers', 'contacts']);
    expect(data.contacts.map((c) => c.purpose)).toEqual(['STANDARD']);
  });

  it('round-trips the GST details through the INVOICE contact and remark', () => {
    const { data } = build();
    const booking = fromFlightOrder({ data });
    expect(booking.contact.gst).toEqual(GST);
    expect(booking.contact).toMatchObject({
      email: 'lead@example.com',
      phone: { countryCode: '91', number: '9876543210', type: 'mobile' },
      company: 'Acme',
      language: 'EN',
      purpose: 'standard',
      emergency: { name: 'Ravi Kumar', phone: { countryCode: 'IN', number: '9123456789' } },
      address: {
        line1: '12 MG Road',
        line2: 'Flat 4B',
        city: 'Bengaluru',
        state: 'Karnataka',
        postalCode: '560001',
        countryCode: 'IN',
      },
    });

    const invoiced = { ...GST, email: 'accounts@acme.example' };
    const again = fromFlightOrder(build({ contact: { ...CONTACT, gst: invoiced } }));
    expect(again.contact.gst).toEqual(invoiced);

    // a GST block without its own address falls back to the contact address and reads back without one
    const bare = { number: '29abcde1234f1z5', company: 'Acme Travels Pvt Ltd' };
    const third = fromFlightOrder(build({ contact: { ...CONTACT, gst: bare } }));
    expect(third.contact.gst).toEqual({
      number: '29ABCDE1234F1Z5',
      company: 'Acme Travels Pvt Ltd',
    });
  });

  it('takes travelers and contact from the itinerary and accepts a HoldOption as ticketing agreement', () => {
    const itinerary = itineraryOf({ travelers: TRAVELERS, contact: CONTACT });
    const hold = {
      id: 'hold_72',
      label: 'Hold for 3 days',
      fee: INR('499.00'),
      holdUntil: '2026-10-21T18:00:00+05:30',
      refundableFee: false,
      onExpiry: 'convert_to_paid',
    };
    const { data } = toFlightOrderRequest(itinerary, {
      ticketingAgreement: hold,
      now: '2026-10-18T09:35:00Z',
    });
    expect(data.travelers).toHaveLength(4);
    expect(data.contacts).toHaveLength(2);
    expect(data.ticketingAgreement).toEqual({ option: 'DELAY_TO_QUEUE', delay: '3D' });
  });

  it('keeps the priced object when it already carries the selected ancillaries and folds in the others', () => {
    const bags = ['1', '2', '3'].map((passengerId) => ({
      id: `sel_${passengerId}`,
      serviceId: '1',
      type: 'baggage',
      passengerId,
      quantity: 1,
      price: INR('1500.00'),
    }));
    const insurance = { id: 'sel_ins', serviceId: 'ins_1', type: 'insurance', quantity: 1 };
    const reflected = build({}, itineraryOf({ ancillaries: [...bags, insurance] }));
    expect(reflected.data.flightOffers).toEqual([PRICED]);

    const seat = {
      id: 'sel_seat',
      serviceId: 'seat_12a',
      type: 'seat',
      passengerId: '1',
      segmentId: 's1:1:2',
      quantity: 1,
      detail: '12a',
    };
    const folded = build({}, itineraryOf({ ancillaries: [...bags, seat] })).data.flightOffers[0];
    const details = (travelerId) =>
      folded.travelerPricings.find((tp) => tp.travelerId === travelerId).fareDetailsBySegment;
    expect(details('1')[0].additionalServices).toEqual({
      chargeableCheckedBags: { id: '1', quantity: 1 },
      chargeableSeat: { id: 'seat_12a', number: '12A' },
    });
    expect(details('1')[1].additionalServices).toEqual({
      chargeableCheckedBags: { id: '1', quantity: 1 },
    });
    expect(details('4')[0].additionalServices).toBeUndefined();
    // the priced fixture itself is untouched
    expect(PRICED.travelerPricings[0].fareDetailsBySegment[0].additionalServices).toEqual({
      chargeableCheckedBags: { id: '1', weight: 10, weightUnit: 'KG' },
    });
  });

  it('re-keys slots that do not use the traveler pricing ids, by type and order', () => {
    const slots = [
      { id: 'slot_d', type: 'INF', index: 3 },
      { id: 'slot_a', type: 'ADT', index: 0 },
      { id: 'slot_b', type: 'ADT', index: 1 },
      { id: 'slot_c', type: 'CHD', index: 2 },
    ];
    const travelers = [
      { ...TRAVELERS[3], slotId: 'slot_d', associatedAdultId: 'slot_b' },
      { ...TRAVELERS[1], slotId: 'slot_b' },
      { ...TRAVELERS[0], slotId: 'slot_a' },
      { ...TRAVELERS[2], slotId: 'slot_c' },
    ];
    const { data } = toFlightOrderRequest(itineraryOf({ slots }), { travelers, contact: CONTACT });
    expect(data.travelers.map((t) => [t.id, t.name.firstName])).toEqual([
      ['4', 'Vir'],
      ['2', 'Priya'],
      ['1', 'Arjun'],
      ['3', 'Ira'],
    ]);
    expect(data.travelers[0].associatedAdultId).toBe('2');
    // the lead (the first adult in the list) carries the booking contact next to her own email
    expect(data.travelers[1].contact).toMatchObject({
      emailAddress: 'priya@example.com',
      address: { lines: ['12 MG Road', 'Flat 4B'], countryCode: 'IN' },
    });
    expect(data.travelers[1].emergencyContact.number).toBe('9123456789');
    expect(data.travelers[2].contact).toBeUndefined();
  });

  it('unfolds a combined offer of split mode into the priced one-way offers', () => {
    const outbound = { ...PRICED, id: '1', itineraries: [PRICED.itineraries[0]] };
    const inbound = { ...PRICED, id: '2', itineraries: [PRICED.itineraries[1]] };
    const combined = { ...OFFER, id: 's1:1+2', raw: [outbound, inbound] };
    const { data } = toFlightOrderRequest({ offers: [combined] }, { travelers: TRAVELERS });
    expect(data.flightOffers).toEqual([outbound, inbound]);
    expect(data.travelers.map((t) => t.id)).toEqual(['1', '2', '3', '4']);
  });

  it('accepts raw offers and Amadeus-shaped travelers as given', () => {
    const wireTravelers = createdFx.data.travelers;
    const { data } = toFlightOrderRequest([PRICED], { travelers: wireTravelers });
    expect(data.flightOffers).toEqual([PRICED]);
    expect(data.travelers).toEqual(wireTravelers);
    expect(data.travelers[0]).not.toBe(wireTravelers[0]);
    expect(data.contacts).toBeUndefined();
  });

  it(
    'renumbers offers whose ids collide and points remarks and payments at the new ids',
    SLOW,
    () => {
      const outbound = fromFlightOffer(PRICED, { sessionId: 'out' });
      const inbound = fromFlightOffer(PRICED, { sessionId: 'in' });
      const { data } = toFlightOrderRequest(
        { offers: [outbound, inbound] },
        {
          travelers: TRAVELERS,
          contact: CONTACT,
          formOfPayments: [{ method: 'account', flightOfferIds: ['in:1'] }],
        }
      );
      expect(data.flightOffers.map((fo) => fo.id)).toEqual(['1', '2']);
      const segmentIds = data.flightOffers.flatMap((fo) =>
        fo.itineraries.flatMap((it) => it.segments.map((s) => s.id))
      );
      expect(new Set(segmentIds).size).toBe(4);
      expect(data.remarks.general[0].flightOfferIds).toEqual(['1', '2']);
      expect(data.formOfPayments).toEqual([
        { other: { method: 'ACCOUNT', flightOfferIds: ['2'] } },
      ]);
      expectValid(ORDERS, 'FlightOrder', withRfcOffers(data));
      expect(PRICED.id).toBe('1');
    }
  );

  it('translates the offer ids a caller remark names, even when they collide with the new ids', () => {
    // wire ids 2 and 3 with the same segment ids: renumbered to 1 and 2
    const { data } = toFlightOrderRequest(
      [
        { ...PRICED, id: '2' },
        { ...PRICED, id: '3' },
      ],
      {
        travelers: TRAVELERS,
        contact: CONTACT,
        remarks: [
          { text: 'RETURN LEG ONLY', flightOfferIds: ['3'] },
          { text: 'BOTH LEGS', subType: 'ITINERARY', category: 'Z', flightOfferIds: ['2', '3'] },
        ],
      }
    );
    expect(data.flightOffers.map((fo) => fo.id)).toEqual(['1', '2']);
    expect(data.remarks.general).toEqual([
      {
        subType: 'INVOICE',
        text: 'GSTIN 29ABCDE1234F1Z5 ACME TRAVELS PVT LTD',
        flightOfferIds: ['1', '2'],
      },
      { subType: 'GENERAL_MISCELLANEOUS', text: 'RETURN LEG ONLY', flightOfferIds: ['2'] },
      { subType: 'ITINERARY', category: 'Z', text: 'BOTH LEGS', flightOfferIds: ['1', '2'] },
    ]);
  });

  it('folds a selection the priced offer reflects only in part', () => {
    const fdbs = (ancillaries, travelerId) =>
      build({}, itineraryOf({ ancillaries }))
        .data.flightOffers[0].travelerPricings.find((tp) => tp.travelerId === travelerId)
        .fareDetailsBySegment.map((d) => d.additionalServices);
    const bag = { id: 'a', serviceId: '1', type: 'baggage', passengerId: '1', quantity: 1 };
    // same bag, same traveler: the priced object stays (weight details and all)
    expect(fdbs([bag], '1')[0]).toEqual({
      chargeableCheckedBags: { id: '1', weight: 10, weightUnit: 'KG' },
    });
    // another bag product, a bag for the infant, an extra service: the selection is folded in
    expect(fdbs([{ ...bag, serviceId: '7' }], '1')[0]).toEqual({
      chargeableCheckedBags: { id: '7', quantity: 1 },
    });
    expect(fdbs([{ ...bag, passengerId: '4' }], '4')[1]).toEqual({
      chargeableCheckedBags: { id: '1', quantity: 1 },
    });
    const boarding = { id: 'b', serviceId: 'pb', type: 'priority_boarding', passengerId: '2' };
    expect(fdbs([bag, boarding], '2')[0]).toEqual({ otherServices: ['PRIORITY_BOARDING'] });
    // a selection scoped under another offer of the itinerary is not this offer's business
    const foreign = { ...bag, serviceId: '7', segmentId: 's9:4:2' };
    const other = fromFlightOffer({ ...PRICED, id: '4' }, { sessionId: 's9' });
    const two = toFlightOrderRequest(
      { offers: [OFFER, other], ancillaries: [foreign] },
      { travelers: TRAVELERS }
    ).data.flightOffers;
    expect(two[0].travelerPricings[0].fareDetailsBySegment[0].additionalServices).toEqual({
      chargeableCheckedBags: { id: '1', weight: 10, weightUnit: 'KG' },
    });
    expect(two[1].travelerPricings[0].fareDetailsBySegment[0].additionalServices).toEqual({
      chargeableCheckedBags: { id: '7', quantity: 1 },
    });
  });

  it('drops an associatedAdultId that names nobody in the order', () => {
    const travelers = [...TRAVELERS.slice(0, 3), { ...TRAVELERS[3], associatedAdultId: 'ghost' }];
    const { data } = build({ travelers });
    expect(data.travelers[3]).toEqual({
      id: '4',
      dateOfBirth: '2025-06-06',
      gender: 'MALE',
      name: { firstName: 'Vir', lastName: 'Sharma' },
    });
    // a wire id is kept as it is
    const wired = [...TRAVELERS.slice(0, 3), { ...TRAVELERS[3], associatedAdultId: '1' }];
    expect(build({ travelers: wired }).data.travelers[3].associatedAdultId).toBe('1');
  });

  it('refuses requests that cannot be built with a ValidationError', () => {
    const issueOf = (fn) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        return e.issues[0];
      }
      throw new Error('expected a ValidationError');
    };
    expect(
      issueOf(() => toFlightOrderRequest({ offers: [] }, { travelers: TRAVELERS }))
    ).toMatchObject({
      path: 'offers',
      code: 'empty',
    });
    expect(issueOf(() => toFlightOrderRequest(undefined))).toMatchObject({ path: 'offers' });
    expect(
      issueOf(() => toFlightOrderRequest(new Array(7).fill(PRICED), { travelers: TRAVELERS }))
    ).toMatchObject({ path: 'offers', code: 'too_many', params: { max: 6, actual: 7 } });
    expect(issueOf(() => toFlightOrderRequest(itineraryOf(), {}))).toMatchObject({
      path: 'travelers',
      code: 'empty',
    });
    expect(
      issueOf(() => toFlightOrderRequest(itineraryOf(), { travelers: TRAVELERS.slice(0, 2) }))
    ).toMatchObject({
      path: 'travelers',
      code: 'count_mismatch',
      params: { expected: 4, actual: 2 },
    });
    // an Offer that lost its wire payload cannot be booked (C-3)
    const bare = { ...OFFER };
    delete bare.raw;
    expect(
      issueOf(() => toFlightOrderRequest({ offers: [bare] }, { travelers: TRAVELERS }))
    ).toMatchObject({ path: 'offers[0].raw', code: 'missing_raw' });
    const crowd = new Array(19).fill(TRAVELERS[0]);
    expect(issueOf(() => toFlightOrderRequest(itineraryOf(), { travelers: crowd }))).toMatchObject({
      path: 'travelers',
      code: 'too_many',
      params: { max: 18, actual: 19 },
    });
    // card data never leaves through the SDK (C-29)
    const card = { creditCard: { brand: 'VISA', number: '4111111111111111', securityCode: '737' } };
    expect(issueOf(() => build({ formOfPayments: [card] }))).toMatchObject({
      path: 'formOfPayments[0].creditCard',
      code: 'card_not_allowed',
    });
  });
});

// ── toHoldAgreement / fromTicketingAgreement ────────────────────────────────────────────────────

describe('toHoldAgreement', () => {
  const NOW = '2026-10-18T09:35:00Z';
  const option = (onExpiry, extra = {}) => ({
    id: 'hold_1',
    label: 'Hold',
    fee: INR('499.00'),
    holdUntil: '2026-10-21T18:00:00+05:30',
    refundableFee: false,
    onExpiry,
    ...extra,
  });

  it.each([
    ['drop', 'DELAY_TO_CANCEL'],
    ['charge', 'DELAY_TO_QUEUE'],
    ['convert_to_paid', 'DELAY_TO_QUEUE'],
    ['queue', 'DELAY_TO_QUEUE'],
  ])('maps onExpiry %s to %s with whole days rounded down', (onExpiry, wire) => {
    expect(toHoldAgreement(option(onExpiry), NOW)).toEqual({ option: wire, delay: '3D' });
  });

  it('validates against the TicketingAgreement definition for every onExpiry value', SLOW, () => {
    for (const onExpiry of ['drop', 'charge', 'convert_to_paid', 'queue']) {
      expectValid(ORDERS, 'TicketingAgreement', toHoldAgreement(option(onExpiry), NOW));
    }
  });

  it('prefers the declared agreement, never goes below one day and leaves the delay out when unknown', () => {
    const declared = { ticketingAgreement: { option: 'delay_to_queue', delayDays: 5 } };
    expect(toHoldAgreement(option('drop', declared), NOW)).toEqual({
      option: 'DELAY_TO_QUEUE',
      delay: '5D',
    });
    // 6 hours left: Amadeus cannot express hours, the minimum is one day
    expect(toHoldAgreement(option('drop', { holdUntil: '2026-10-18T15:35:00Z' }), NOW)).toEqual({
      option: 'DELAY_TO_CANCEL',
      delay: '1D',
    });
    // clocks as epoch milliseconds or Date
    expect(toHoldAgreement(option('drop'), Date.parse(NOW)).delay).toBe('3D');
    expect(toHoldAgreement(option('drop'), new Date(NOW)).delay).toBe('3D');
    expect(toHoldAgreement(option('drop'))).toEqual({ option: 'DELAY_TO_CANCEL' });
    expect(toHoldAgreement(option(undefined), NOW)).toEqual({
      option: 'DELAY_TO_CANCEL',
      delay: '3D',
    });
  });

  it('passes a wire agreement through, drops read-only members and handles CONFIRM / no input', () => {
    const wire = {
      option: 'DELAY_TO_QUEUE',
      delay: '2D',
      dateTime: '2026-10-20',
      segmentIds: ['1'],
    };
    expect(toHoldAgreement(wire)).toEqual({ option: 'DELAY_TO_QUEUE', delay: '2D' });
    expect(
      toHoldAgreement(option('drop', { ticketingAgreement: { option: 'confirm' } }), NOW)
    ).toEqual({
      option: 'CONFIRM',
    });
    expect(toHoldAgreement(undefined)).toBeUndefined();
    expect(toHoldAgreement('drop')).toBeUndefined();
  });
});

describe('fromTicketingAgreement', () => {
  it('derives holdExpiresAt and onExpiry from the created and held orders', () => {
    expect(fromTicketingAgreement(createdFx.data.ticketingAgreement, OFFICE_TZ)).toEqual({
      option: 'delay_to_cancel',
      delayDays: 1,
      onExpiry: 'drop',
      holdExpiresAt: '2026-10-19T00:00:00.000+05:30',
    });
    expect(fromTicketingAgreement(heldFx.data.ticketingAgreement, OFFICE_TZ)).toEqual({
      option: 'delay_to_queue',
      delayDays: 3,
      onExpiry: 'queue',
      holdExpiresAt: '2026-10-21T00:00:00.000+05:30',
    });
  });

  it('keeps the wall clock and flags localTimeOnly when the office zone is unknown', () => {
    expect(fromTicketingAgreement(heldFx.data.ticketingAgreement)).toEqual({
      option: 'delay_to_queue',
      delayDays: 3,
      onExpiry: 'queue',
      holdExpiresAt: '2026-10-21T00:00:00.000',
      localTimeOnly: true,
    });
  });

  it('reads the schema form (a bare date) as local midnight in the office', () => {
    const ta = { option: 'DELAY_TO_CANCEL', dateTime: '2026-10-19' };
    expect(fromTicketingAgreement(ta, OFFICE_TZ).holdExpiresAt).toBe('2026-10-19T00:00:00+05:30');
    expect(fromTicketingAgreement(ta)).toMatchObject({
      holdExpiresAt: '2026-10-19T00:00:00',
      localTimeOnly: true,
    });
    // a lookup keyed by office id works too
    const byOffice = { DELI12345: OFFICE_TZ };
    expect(fromTicketingAgreement(ta, byOffice, { officeId: 'DELI12345' }).holdExpiresAt).toBe(
      '2026-10-19T00:00:00+05:30'
    );
  });

  it('derives the deadline from the creation date plus the delay when Amadeus sent no dateTime', () => {
    const ta = { option: 'DELAY_TO_QUEUE', delay: '3D' };
    expect(fromTicketingAgreement(ta, OFFICE_TZ, { createdAt: '2026-10-18T15:05:00.000' })).toEqual(
      {
        option: 'delay_to_queue',
        delayDays: 3,
        onExpiry: 'queue',
        holdExpiresAt: '2026-10-21T00:00:00+05:30',
      }
    );
    expect(fromTicketingAgreement(ta, OFFICE_TZ).holdExpiresAt).toBeUndefined();
  });

  it('yields no hold for CONFIRM or a missing agreement', () => {
    expect(
      fromTicketingAgreement({ option: 'CONFIRM', dateTime: '2026-10-19' }, OFFICE_TZ)
    ).toEqual({
      option: 'confirm',
    });
    expect(fromTicketingAgreement(undefined)).toEqual({});
  });
});

// ── toPatchRequest / toIssuanceRequest ──────────────────────────────────────────────────────────

describe('toPatchRequest', () => {
  const booking = fromFlightOrder(ticketedFx);

  it('builds a schema-valid ancillary patch with the booking as context', SLOW, () => {
    const before = snapshot(ticketedFx);
    const { data } = toPatchRequest(
      {
        seats: [{ passengerId: '1', segmentId: `${ORDER_ID}:1:2`, detail: '12a' }],
        bags: [{ passengerId: '2', quantity: 2, serviceId: '1' }],
        otherServices: [{ type: 'priority_boarding', passengerId: '1', segmentId: '11' }],
      },
      booking
    );
    expect(data).toEqual({
      type: 'flight-order',
      flightOffers: [
        {
          type: 'flight-offer',
          id: '1',
          travelerPricings: [
            {
              travelerId: '1',
              fareOption: 'STANDARD',
              travelerType: 'ADULT',
              fareDetailsBySegment: [
                { segmentId: '2', additionalServices: { chargeableSeat: { number: '12A' } } },
                { segmentId: '11', additionalServices: { otherServices: ['PRIORITY_BOARDING'] } },
              ],
            },
            {
              travelerId: '2',
              fareOption: 'STANDARD',
              travelerType: 'ADULT',
              fareDetailsBySegment: [
                {
                  segmentId: '2',
                  additionalServices: { chargeableCheckedBags: { id: '1', quantity: 2 } },
                },
                {
                  segmentId: '11',
                  additionalServices: { chargeableCheckedBags: { id: '1', quantity: 2 } },
                },
              ],
            },
          ],
        },
      ],
    });
    expectValid(MANAGEMENT, 'FlightOrder', data);
    expect(snapshot(ticketedFx)).toBe(before);
  });

  it('builds the documented minimal seat patch without a context', () => {
    const { data } = toPatchRequest({
      seats: [
        { passengerId: '1', segmentId: 'ord:1:20', detail: '28A' },
        { passengerId: '1', segmentId: 'ord:1:30', detail: '12C' },
      ],
    });
    expect(data).toEqual({
      type: 'flight-order',
      flightOffers: [
        {
          type: 'flight-offer',
          id: '1',
          travelerPricings: [
            {
              travelerId: '1',
              fareDetailsBySegment: [
                { segmentId: '20', additionalServices: { chargeableSeat: { number: '28A' } } },
                { segmentId: '30', additionalServices: { chargeableSeat: { number: '12C' } } },
              ],
            },
          ],
        },
      ],
    });
  });

  it(
    'patches traveler documents and name corrections, with the current identity when known',
    SLOW,
    () => {
      const documents = {
        passengerId: '3',
        documents: [
          {
            type: 'passport',
            number: 'P7654321',
            issuingCountry: 'in',
            expiry: '2030-01-01',
            nationality: 'IN',
          },
          { type: 'driving_licence', number: 'DL1', issuingCountry: 'IN', expiry: '2030-01-01' },
        ],
      };
      const bare = toPatchRequest({ documents }).data;
      expect(bare).toEqual({
        type: 'flight-order',
        travelers: [
          {
            id: '3',
            documents: [
              {
                documentType: 'PASSPORT',
                number: 'P7654321',
                expiryDate: '2030-01-01',
                issuanceCountry: 'IN',
                nationality: 'IN',
                holder: true,
              },
            ],
          },
        ],
      });

      const { data } = toPatchRequest(
        {
          documents: [documents],
          name: { passengerId: '3', fields: { firstName: 'AARAAV', gender: 'M' } },
        },
        booking
      );
      expect(data.travelers).toEqual([
        {
          id: '3',
          dateOfBirth: '2018-02-05',
          gender: 'MALE',
          name: { firstName: 'AARAAV', lastName: 'SHARMA' },
          documents: bare.travelers[0].documents,
        },
      ]);
      expectValid(MANAGEMENT, 'Traveler', data.travelers[0]);

      // a flat name correction for another traveler, by wire or scoped id
      const flat = toPatchRequest({ name: { passengerId: 'x:2', lastName: 'Sharma-Rao' } }).data;
      expect(flat.travelers).toEqual([{ id: '2', name: { lastName: 'Sharma-Rao' } }]);
      // nothing convertible, nothing sent
      const none = toPatchRequest({
        documents: { passengerId: '1', documents: [documents.documents[1]] },
      });
      expect(none).toEqual({ data: { type: 'flight-order' } });
    }
  );

  it(
    'patches the contact (with GST as INVOICE contact + remark) and free-text remarks',
    SLOW,
    () => {
      const gst = { number: '07AAAAA0000A1Z5', company: 'New Co' };
      const { data } = toPatchRequest(
        {
          contact: {
            email: 'new@example.com',
            phone: { countryCode: '91', number: '9000000001' },
            gst,
          },
          remarks: [
            'PLEASE CALL BEFORE CHANGES',
            { text: 'WCHR  wheelchair\nto the gate', airlineCode: 'AI', passengerId: '1' },
            { text: 'x'.repeat(250) },
          ],
        },
        booking
      );
      expect(data.contacts).toEqual([
        {
          purpose: 'STANDARD',
          emailAddress: 'new@example.com',
          phones: [{ deviceType: 'MOBILE', countryCallingCode: '91', number: '9000000001' }],
        },
        {
          purpose: 'INVOICE',
          companyName: 'New Co',
          emailAddress: 'new@example.com',
          phones: [{ deviceType: 'MOBILE', countryCallingCode: '91', number: '9000000001' }],
        },
      ]);
      expect(data.remarks.general).toEqual([
        { subType: 'INVOICE', text: 'GSTIN 07AAAAA0000A1Z5 NEW CO', flightOfferIds: ['1'] },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'PLEASE CALL BEFORE CHANGES' },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'x'.repeat(200) },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'x'.repeat(50) },
      ]);
      expect(data.remarks.airline).toEqual([
        {
          subType: 'OTHER_SERVICE_INFORMATION',
          airlineCode: 'AI',
          text: 'WCHR wheelchair to the gate',
          travelerIds: ['1'],
        },
      ]);
      expectValid(MANAGEMENT, 'Remarks', data.remarks);
      for (const contact of data.contacts) expectValid(MANAGEMENT, 'Contact', contact);
      // the patched GST reads back
      expect(fromContacts(data.contacts, [], data.remarks).gst).toEqual(gst);

      // a wire Remarks object passes through; an airline remark without a code applies to any airline
      const wire = toPatchRequest({
        remarks: { general: [{ subType: 'ITINERARY', text: 'HAPPY JOURNEY' }], airline: ['VIP'] },
      }).data.remarks;
      expect(wire).toEqual({
        general: [{ subType: 'ITINERARY', text: 'HAPPY JOURNEY' }],
        airline: [{ subType: 'OTHER_SERVICE_INFORMATION', airlineCode: 'YY', text: 'VIP' }],
      });
    }
  );

  it('accepts the order, its envelope or { offers, travelers } as context and addresses whole slices', () => {
    const bag = {
      passengerId: '3',
      sliceId: `${ORDER_ID}:1:1`,
      quantity: 1,
      serviceId: '1',
      type: 'cabin_baggage',
    };
    const expected = [
      {
        type: 'flight-offer',
        id: '1',
        travelerPricings: [
          {
            travelerId: '3',
            fareOption: 'STANDARD',
            travelerType: 'CHILD',
            fareDetailsBySegment: [
              {
                segmentId: '11',
                additionalServices: { chargeableCabinBags: { id: '1', quantity: 1 } },
              },
            ],
          },
        ],
      },
    ];
    expect(toPatchRequest({ bags: [bag] }, ticketedFx).data.flightOffers).toEqual(expected);
    expect(toPatchRequest({ bags: [bag] }, ticketedFx.data).data.flightOffers).toEqual(expected);
    const loose = { offers: booking.itinerary.offers, travelers: ticketedFx.data.travelers };
    expect(toPatchRequest({ bags: bag }, loose).data.flightOffers).toEqual(expected);
    // an undisclosed gender travels as UNDISCLOSED
    const name = {
      passengerId: '2',
      fields: { gender: 'X', genderDetail: 'undisclosed', dob: '1990-07-24' },
    };
    expect(toPatchRequest({ name }, loose).data.travelers).toEqual([
      {
        id: '2',
        dateOfBirth: '1990-07-24',
        gender: 'UNDISCLOSED',
        name: { firstName: 'PRIYA', lastName: 'SHARMA' },
      },
    ]);
  });

  it('returns the bare envelope for nothing and refuses entries it cannot locate', () => {
    expect(toPatchRequest({})).toEqual({ data: { type: 'flight-order' } });
    expect(toPatchRequest(undefined)).toEqual({ data: { type: 'flight-order' } });
    expect(() => toPatchRequest({ bags: [{ passengerId: '1', quantity: 1 }] })).toThrow(
      ValidationError
    );
    expect(() => toPatchRequest({ seats: [{ segmentId: '2', detail: '1A' }] })).toThrow(
      ValidationError
    );
    expect(() => toPatchRequest({ documents: { documents: [] } })).toThrow(ValidationError);
    // a segment the order does not have
    expect(() =>
      toPatchRequest({ seats: [{ passengerId: '1', segmentId: '99', detail: '1A' }] }, booking)
    ).toThrow(ValidationError);
  });
});

describe('toIssuanceRequest', () => {
  it('sends forms of payment without card data and nothing when none is given', SLOW, () => {
    expect(toIssuanceRequest()).toBeUndefined();
    expect(toIssuanceRequest([])).toBeUndefined();
    expect(toIssuanceRequest('cash')).toEqual({
      data: { formOfPayments: [{ other: { method: 'CASH' } }] },
    });
    const body = toIssuanceRequest([
      { method: 'account', flightOfferIds: [`${ORDER_ID}:1`] },
      { other: { method: 'CHECK' } },
      {
        b2bWallet: {
          cardId: '99',
          cardFriendlyName: 'CB1',
          virtualCreditCardDetails: { number: '4012' },
        },
      },
    ]);
    expect(body).toEqual({
      data: {
        formOfPayments: [
          { other: { method: 'ACCOUNT', flightOfferIds: ['1'] } },
          { other: { method: 'CHECK' } },
          { b2bWallet: { cardFriendlyName: 'CB1' } },
        ],
      },
    });
    for (const fop of body.data.formOfPayments) expectValid(ISSUE, 'FormOfPayment', fop);
  });

  it('refuses card numbers and security codes (C-29)', () => {
    expect(() =>
      toIssuanceRequest([{ creditCard: { brand: 'VISA', number: '4111111111111111' } }])
    ).toThrow(ValidationError);
    expect(() => toIssuanceRequest({ method: 'card', number: '4111111111111111' })).toThrow(
      ValidationError
    );
    expect(() => toIssuanceRequest({ method: 'card', securityCode: '737' })).toThrow(
      ValidationError
    );
  });
});

// ── fromFlightOrder ─────────────────────────────────────────────────────────────────────────────

describe('fromFlightOrder — order-created.json', () => {
  const booking = fromFlightOrder(createdFx, { officeTz: OFFICE_TZ });

  it('reads the PNR, the airline locators and every record', () => {
    expect(booking.id).toBe(ORDER_ID);
    expect(booking.type).toBe('flight');
    expect(booking.reference).toBe('Q8ZX4M');
    expect(booking.pnr).toBe('Q8ZX4M');
    expect(booking.airlineLocators).toEqual([{ airline: 'AI', locator: 'H7K2PQ' }]);
    expect(strip(booking.records)).toEqual([
      {
        reference: 'Q8ZX4M',
        system: 'GDS',
        offerId: `${ORDER_ID}:1`,
        createdAt: '2026-10-18T14:42:00.000+05:30',
      },
      {
        reference: 'H7K2PQ',
        system: 'AI',
        offerId: `${ORDER_ID}:1`,
        createdAt: '2026-10-18T14:42:00.000+05:30',
      },
    ]);
    expect(booking.createdAt).toBe('2026-10-18T14:42:00.000+05:30');
    expect(booking.source).toBe('GDS');
  });

  it('derives the status, the hold deadline and the payment summary', () => {
    expect(booking.status).toBe('on_hold');
    expect(booking.holdExpiresAt).toBe('2026-10-19T00:00:00.000+05:30');
    expect(booking.payment).toEqual({
      total: TOTAL,
      paid: INR('0.00'),
      due: TOTAL,
      methods: [{ type: 'cash', amount: TOTAL }],
      dueBy: '2026-10-19T00:00:00.000+05:30',
    });
    expect(booking.tickets).toEqual([]);
    expect(booking.documents).toEqual([]);
    expect(booking.availableActions).toEqual([]);
    expect(booking.protections).toEqual([]);
    expect(booking.localTimeOnly).toBeUndefined();

    // booking.create reads the same order as awaiting payment; the facade may override outright
    expect(fromFlightOrder(createdFx, { pending: 'pending_payment' }).status).toBe(
      'pending_payment'
    );
    expect(fromFlightOrder(createdFx, { status: 'processing' }).status).toBe('processing');
    expect(fromFlightOrder({ ...createdFx, meta: { status: 'failed' } }).status).toBe('failed');
    expect(fromFlightOrder({ ...createdFx, meta: { status: 'bogus' } }).status).toBe('on_hold');
    // the hold has lapsed once the office is past midnight
    const late = { officeTz: OFFICE_TZ, now: '2026-10-18T18:31:00Z' };
    expect(fromFlightOrder(createdFx, late).status).toBe('expired');
    expect(fromFlightOrder(createdFx, { ...late, now: '2026-10-18T18:29:00Z' }).status).toBe(
      'on_hold'
    );
  });

  it('keeps office stamps as wall-clock times when the office zone is unknown', () => {
    const local = fromFlightOrder(createdFx);
    expect(local.createdAt).toBe('2026-10-18T14:42:00.000');
    expect(local.holdExpiresAt).toBe('2026-10-19T00:00:00.000');
    expect(local.localTimeOnly).toBe(true);
  });

  it('fans the contacts in: STANDARD contact, emergency contact and GST from the INVOICE contact + remark', () => {
    expect(strip(booking.contact)).toEqual({
      email: 'rohan.sharma@example.com',
      phone: { countryCode: '91', number: '9811012345', type: 'mobile' },
      emergency: { name: 'VIKRAM SHARMA', phone: { countryCode: 'IN', number: '9811099887' } },
      address: {
        line1: '12 Lodhi Road',
        line2: 'Jor Bagh',
        city: 'New Delhi',
        state: 'Delhi',
        postalCode: '110003',
        countryCode: 'IN',
      },
      gst: {
        number: '06AABCA1234F1Z5',
        company: 'ACME INFOTECH PVT LTD',
        address: 'Tower B, Cyber City, Gurugram, Haryana, 122002',
        email: 'accounts@acme-infotech.example',
      },
      purpose: 'standard',
    });
    expect(booking.contact.raw).toBe(createdFx.data.contacts);

    const dialled = fromFlightOrder(createdFx, { dialCodeFor: (iso) => ({ IN: '91' })[iso] });
    expect(dialled.contact.emergency.phone).toEqual({ countryCode: '91', number: '9811099887' });
  });

  it('converts the travelers with their types from the traveler pricings', () => {
    expect(booking.travelers.map((t) => [t.id, t.type, t.firstName, t.gender])).toEqual([
      ['1', 'ADT', 'ROHAN', 'M'],
      ['2', 'ADT', 'PRIYA', 'F'],
      ['3', 'CHD', 'AARAV', 'M'],
      ['4', 'INF', 'MYRA', 'F'],
    ]);
    expect(strip(booking.travelers[0])).toEqual({
      id: '1',
      slotId: '1',
      type: 'ADT',
      firstName: 'ROHAN',
      lastName: 'SHARMA',
      gender: 'M',
      dob: '1988-04-12',
      nationality: 'IN',
      documents: [
        {
          type: 'passport',
          number: 'Z4518723',
          issuingCountry: 'IN',
          expiry: '2031-05-31',
          nationality: 'IN',
          issueDate: '2021-06-01',
          issuanceLocation: 'DELHI',
          birthPlace: 'NEW DELHI',
          validityCountry: 'IN',
          holder: true,
        },
      ],
      loyalty: [{ airline: 'AI', number: 'AI12345678' }],
      email: 'rohan.sharma@example.com',
      phone: { countryCode: '91', number: '9811012345', type: 'mobile' },
    });
    expect(strip(booking.travelers[3])).toEqual({
      id: '4',
      slotId: '4',
      type: 'INF',
      firstName: 'MYRA',
      lastName: 'SHARMA',
      gender: 'F',
      dob: '2025-09-14',
      associatedAdultId: '1',
    });
    expect(booking.travelers[0].raw).toBe(createdFx.data.travelers[0]);
  });

  it('wraps the flight offers in an itinerary scoped under the order id', () => {
    const { itinerary } = booking;
    expect(itinerary.id).toBe(ORDER_ID);
    expect(itinerary.status).toBe('booked');
    expect(itinerary.passengers).toEqual({ adults: 2, children: 1, infants: 1 });
    expect(itinerary.slots).toEqual([
      { id: '1', type: 'ADT', index: 0, travelerId: '1' },
      { id: '2', type: 'ADT', index: 1, travelerId: '2' },
      { id: '3', type: 'CHD', index: 2, travelerId: '3' },
      { id: '4', type: 'INF', index: 3, travelerId: '4' },
    ]);
    expect(itinerary.price.total).toEqual(TOTAL);
    expect(itinerary.price.base).toEqual(INR('27915.75'));
    expect(itinerary.travelers).toBe(booking.travelers);
    expect(itinerary.contact).toBe(booking.contact);

    const [offer] = itinerary.offers;
    expect(offer.id).toBe(`${ORDER_ID}:1`);
    expect(offer.owner.code).toBe('AI');
    expect(offer.raw).toBe(createdFx.data.flightOffers[0]);
    expect(offer.slices.map((s) => s.id)).toEqual([`${ORDER_ID}:1:0`, `${ORDER_ID}:1:1`]);
    const segment = offer.slices[0].segments[0];
    expect(segment).toMatchObject({
      id: `${ORDER_ID}:1:2`,
      flightNumber: '865',
      departureAt: '2026-11-20T07:00:00',
      arrivalAt: '2026-11-20T09:15:00',
      status: 'confirmed',
      flown: false,
      segmentType: 'active',
      localTimeOnly: true,
    });
    // partial places from dictionaries.locations until hydrated (C-19)
    expect(segment.origin).toMatchObject({ code: 'DEL', cityCode: 'DEL', countryCode: 'IN' });
    expect(segment.origin.name).toBeUndefined();
    // a different scope on request
    expect(fromFlightOrder(createdFx, { sessionId: 'trip1' }).itinerary.offers[0].id).toBe(
      'trip1:1'
    );
  });

  it('hydrates places and attaches airport offsets from the places lookup', () => {
    const places = {
      DEL: {
        code: 'DEL',
        name: 'Indira Gandhi International',
        type: 'airport',
        tz: 'Asia/Kolkata',
      },
      BOM: {
        code: 'BOM',
        name: 'Chhatrapati Shivaji Maharaj',
        type: 'airport',
        tz: 'Asia/Kolkata',
      },
    };
    const hydrated = fromFlightOrder(createdFx, { places });
    const segment = hydrated.itinerary.offers[0].slices[0].segments[0];
    expect(segment.origin).toMatchObject({ code: 'DEL', name: 'Indira Gandhi International' });
    expect(segment.destination.name).toBe('Chhatrapati Shivaji Maharaj');
    expect(segment.departureAt).toBe('2026-11-20T07:00:00+05:30');
    expect(segment.arrivalAt).toBe('2026-11-20T09:15:00+05:30');
    expect(segment.localTimeOnly).toBeUndefined();
  });

  it('keeps the untouched order on raw and exposes the provider metadata', () => {
    const before = snapshot(createdFx);
    const fresh = fromFlightOrder(createdFx, { officeTz: OFFICE_TZ });
    expect(fresh.raw).toBe(createdFx.data);
    expect(fresh.metadata).toEqual({
      queuingOfficeId: 'DELI12345',
      ownerOfficeId: 'DELI12345',
      remarks: createdFx.data.remarks,
      raw: createdFx.data,
    });
    expect(snapshot(createdFx)).toBe(before);
  });

  it('returns undefined when there is no order', () => {
    expect(fromFlightOrder(undefined)).toBeUndefined();
    expect(fromFlightOrder({})).toBeUndefined();
    expect(fromFlightOrder({ data: [] })).toBeUndefined();
  });
});

describe('fromFlightOrder — order-held.json', () => {
  const booking = fromFlightOrder(heldFx, { officeTz: OFFICE_TZ });

  it('reads the held order: PNR, queue-on-expiry hold and its deadline', () => {
    expect(booking.id).toBe(HELD_ID);
    expect(booking.pnr).toBe('K3PL7R');
    expect(booking.airlineLocators).toEqual([{ airline: 'AI', locator: 'M2D8XV' }]);
    expect(booking.status).toBe('on_hold');
    expect(booking.createdAt).toBe('2026-10-18T15:05:00.000+05:30');
    expect(booking.holdExpiresAt).toBe('2026-10-21T00:00:00.000+05:30');
    expect(booking.payment.dueBy).toBe('2026-10-21T00:00:00.000+05:30');
    expect(booking.payment.paid).toEqual(INR('0.00'));
    expect(booking.payment.due).toEqual(TOTAL);
    expect(booking.metadata.automatedProcess).toBe(heldFx.data.automatedProcess);
    expect(fromTicketingAgreement(heldFx.data.ticketingAgreement, OFFICE_TZ).onExpiry).toBe(
      'queue'
    );
  });

  it('tells a running hold from an expired one, with and without the office zone', () => {
    const at = (now, officeTz) => fromFlightOrder(heldFx, { now, officeTz }).status;
    // local midnight in Delhi is 18:30 UTC the day before
    expect(at('2026-10-20T18:29:00Z', OFFICE_TZ)).toBe('on_hold');
    expect(at('2026-10-20T18:31:00Z', OFFICE_TZ)).toBe('expired');
    expect(at(Date.parse('2026-10-20T18:31:00Z'), OFFICE_TZ)).toBe('expired');
    // zone unknown: expired only once midnight has passed in every time zone
    expect(at('2026-10-20T18:31:00Z')).toBe('on_hold');
    expect(at('2026-10-21T11:59:00Z')).toBe('on_hold');
    expect(at('2026-10-21T12:01:00Z')).toBe('expired');
  });

  it('falls back to the DELAYED automated process when the agreement gives no deadline', () => {
    const order = orderWith(heldFx, { ticketingAgreement: { option: 'CONFIRM' } });
    const confirmed = fromFlightOrder({ data: order }, { officeTz: OFFICE_TZ });
    expect(confirmed.status).toBe('confirmed');
    // creation date (18 Oct) + 3D, at local midnight
    expect(confirmed.holdExpiresAt).toBe('2026-10-21T00:00:00+05:30');

    order.automatedProcess[0].dateTime = '2026-10-20T12:00:00Z';
    expect(fromFlightOrder({ data: order }).holdExpiresAt).toBe('2026-10-20T12:00:00Z');
  });

  it('lists the booked ancillaries with the catalogue price of included.bags', () => {
    expect(booking.itinerary.ancillaries).toEqual(
      ['1', '2', '3'].map((passengerId) => ({
        id: `${HELD_ID}:1:baggage:1:${passengerId}:all`,
        serviceId: '1',
        type: 'baggage',
        quantity: 1,
        price: INR('1500.00'),
        passengerId,
        detail: '10 KG',
      }))
    );
    // no catalogue in the envelope: the selection is still listed, the price unknown (zero)
    const [first] = fromFlightOrder(createdFx).itinerary.ancillaries;
    expect(first).toMatchObject({ type: 'baggage', passengerId: '1', price: INR('0.00') });
  });

  it('lists booked seats and other services per segment', () => {
    const order = copy(heldFx.data);
    const details = order.flightOffers[0].travelerPricings[0].fareDetailsBySegment;
    details[0].additionalServices = {
      chargeableSeat: { id: 's1', number: '12A' },
      otherServices: ['PRIORITY_BOARDING'],
    };
    delete details[1].additionalServices;
    const selections = fromFlightOrder({ data: order }).itinerary.ancillaries;
    expect(selections.filter((s) => s.passengerId === '1')).toEqual([
      {
        id: `${HELD_ID}:1:2:1:seat`,
        serviceId: 's1',
        type: 'seat',
        segmentId: `${HELD_ID}:1:2`,
        quantity: 1,
        price: INR('0.00'),
        passengerId: '1',
        detail: '12A',
      },
      {
        id: `${HELD_ID}:1:2:1:priority_boarding`,
        serviceId: 'PRIORITY_BOARDING',
        type: 'priority_boarding',
        segmentId: `${HELD_ID}:1:2`,
        quantity: 1,
        price: INR('0.00'),
        passengerId: '1',
      },
    ]);
  });
});

describe('fromFlightOrder — order-ticketed.json', () => {
  const booking = fromFlightOrder(ticketedFx, { officeTz: OFFICE_TZ });

  it('is ticketed, with one e-ticket per traveler over both segments', () => {
    expect(booking.status).toBe('ticketed');
    expect(strip(booking.tickets)).toEqual(
      ['0982140012345', '0982140012346', '0982140012347', '0982140012348'].map((number, i) => ({
        passengerId: String(i + 1),
        number,
        segmentIds: [`${ORDER_ID}:1:2`, `${ORDER_ID}:1:11`],
        type: 'eticket',
        status: 'issued',
      }))
    );
    expect(booking.tickets[0].raw).toBe(ticketedFx.data.tickets[0]);
    // the ticket segment ids are the booking's segment ids
    const segmentIds = booking.itinerary.offers[0].slices.flatMap((s) =>
      s.segments.map((g) => g.id)
    );
    expect(booking.tickets[0].segmentIds).toEqual(segmentIds);
    expect(booking.emds).toBeUndefined();
    expect(booking.documents).toEqual(
      booking.tickets.map((t) => ({
        type: 'eticket',
        label: `E-ticket ${t.number}`,
        available: true,
        passengerId: t.passengerId,
        number: t.number,
      }))
    );
  });

  it('counts the order as paid and drops the hold deadline', () => {
    expect(booking.payment).toEqual({
      total: TOTAL,
      paid: TOTAL,
      due: INR('0.00'),
      methods: [{ type: 'cash', amount: TOTAL }],
    });
    expect(booking.holdExpiresAt).toBeUndefined();
    expect(booking.pnr).toBe('Q8ZX4M');
  });

  it('separates EMDs from tickets and marks unavailable documents', () => {
    const order = copy(ticketedFx.data);
    order.tickets[3].documentStatus = 'VOID';
    order.tickets.push({
      documentType: 'EMD',
      documentNumber: '0984550001111',
      documentStatus: 'ISSUED',
      travelerId: '1',
      segmentIds: ['2'],
    });
    const partial = fromFlightOrder({ data: order });
    expect(partial.status).toBe('partially_ticketed');
    expect(partial.tickets).toHaveLength(4);
    expect(strip(partial.emds)).toEqual([
      {
        passengerId: '1',
        number: '0984550001111',
        segmentIds: [`${ORDER_ID}:1:2`],
        type: 'emd',
        status: 'issued',
      },
    ]);
    expect(partial.documents.map((d) => d.available)).toEqual([true, true, true, false]);
    expect(partial.payment.paid).toEqual(TOTAL);
  });

  it('never keeps card numbers or security codes, not even on raw (C-29)', () => {
    const order = copy(ticketedFx.data);
    const card = {
      brand: 'VISA',
      holder: 'ROHAN SHARMA',
      number: '4111111111111111',
      expiryDate: '2030-08',
      securityCode: '8642',
      flightOfferIds: ['1'],
    };
    order.formOfPayments = [{ creditCard: card }];
    order.flightOffers[0].fareRules.rules[0].refundingPreview.paymentDetails = [
      { creditCard: { ...card } },
    ];
    const before = snapshot(order);
    const carded = fromFlightOrder({ data: order });

    expect(carded.payment.methods).toEqual([
      { type: 'card', last4: '1111', brand: 'visa', amount: TOTAL },
    ]);
    const serialised = JSON.stringify(carded);
    expect(serialised).not.toContain('4111111111111111');
    expect(serialised).not.toContain('8642');
    expect(serialised).not.toContain('securityCode');
    expect(carded.raw.formOfPayments[0].creditCard).toEqual({
      brand: 'VISA',
      holder: 'ROHAN SHARMA',
      number: 'XXXXXXXXXXXX1111',
      expiryDate: '2030-08',
      flightOfferIds: ['1'],
    });
    expect(
      carded.itinerary.offers[0].raw.fareRules.rules[0].refundingPreview.paymentDetails
    ).toEqual([{ creditCard: carded.raw.formOfPayments[0].creditCard }]);
    // everything else on raw is the order as received, and the input itself is untouched
    expect(carded.raw.travelers).toBe(order.travelers);
    expect(snapshot(order)).toBe(before);
    // an order without card data is kept by reference
    expect(booking.raw).toBe(ticketedFx.data);
  });
});

describe('fromFlightOrder — split booking (two one-way offers)', () => {
  /** The ticketed round trip re-cut as two one-way offers with a record each. */
  function splitOrder() {
    const order = copy(ticketedFx.data);
    const [offer] = order.flightOffers;
    const part = (id, itinerary, segmentId, grandTotal) => ({
      ...copy(offer),
      id,
      itineraries: [offer.itineraries[itinerary]],
      price: { ...offer.price, total: grandTotal, grandTotal },
      travelerPricings: offer.travelerPricings.map((tp) => ({
        ...tp,
        fareDetailsBySegment: tp.fareDetailsBySegment.filter((d) => d.segmentId === segmentId),
      })),
    });
    order.flightOffers = [part('1', 0, '2', '16000.00'), part('2', 1, '11', '16017.54')];
    order.associatedRecords = [
      {
        reference: 'AAA111',
        originSystemCode: 'GDS',
        flightOfferId: '1',
        creationDate: '2026-10-18T14:42:00.000',
      },
      {
        reference: 'BBB222',
        originSystemCode: 'GDS',
        flightOfferId: '2',
        creationDate: '2026-10-18T14:43:00.000',
      },
      { reference: 'H7K2PQ', originSystemCode: 'AI', flightOfferId: '2' },
    ];
    order.formOfPayments = [
      { other: { method: 'CASH', flightOfferIds: ['1'] } },
      { other: { method: 'ACCOUNT', flightOfferIds: ['2'] } },
    ];
    return order;
  }

  it('keeps one record per offer, sums the offers and scopes segments under their own offer', () => {
    const booking = fromFlightOrder({ data: splitOrder(), dictionaries: ticketedFx.dictionaries });
    expect(booking.status).toBe('ticketed');
    expect(booking.pnr).toBe('AAA111');
    expect(booking.airlineLocators).toEqual([{ airline: 'AI', locator: 'H7K2PQ' }]);
    expect(booking.records.map((r) => [r.reference, r.system, r.offerId])).toEqual([
      ['AAA111', 'GDS', `${ORDER_ID}:1`],
      ['BBB222', 'GDS', `${ORDER_ID}:2`],
      ['H7K2PQ', 'AI', `${ORDER_ID}:2`],
    ]);
    expect(booking.createdAt).toBe('2026-10-18T14:42:00.000');
    expect(booking.itinerary.offers.map((o) => o.id)).toEqual([`${ORDER_ID}:1`, `${ORDER_ID}:2`]);
    expect(booking.itinerary.price.total).toEqual(TOTAL);
    expect(booking.itinerary.passengers).toEqual({ adults: 2, children: 1, infants: 1 });
    expect(booking.tickets[0].segmentIds).toEqual([`${ORDER_ID}:1:2`, `${ORDER_ID}:2:11`]);
    expect(booking.payment.total).toEqual(TOTAL);
    expect(booking.payment.methods).toEqual([
      { type: 'cash', amount: INR('16000.00') },
      { type: 'account', amount: INR('16017.54') },
    ]);
    // bags are listed per offer; each one-way offer is one segment
    expect(booking.itinerary.ancillaries.map((a) => [a.passengerId, a.segmentId])).toEqual([
      ['1', `${ORDER_ID}:1:2`],
      ['2', `${ORDER_ID}:1:2`],
      ['3', `${ORDER_ID}:1:2`],
      ['1', `${ORDER_ID}:2:11`],
      ['2', `${ORDER_ID}:2:11`],
      ['3', `${ORDER_ID}:2:11`],
    ]);
  });

  it('counts the other passenger types and prefers the billed total', () => {
    const order = splitOrder();
    const types = ['SENIOR', 'YOUNG', 'SEATED_INFANT', 'HELD_INFANT'];
    for (const offer of order.flightOffers) {
      offer.travelerPricings.forEach((tp, i) => (tp.travelerType = types[i]));
      offer.price.billingCurrency = 'USD';
    }
    order.flightOffers[0].billedPrice = { currency: 'USD', grandTotal: '190.10' };
    order.flightOffers[1].billedPrice = { grandTotal: '191' };
    delete order.tickets;
    const booking = fromFlightOrder({ data: order });
    expect(booking.itinerary.passengers).toEqual({
      adults: 0,
      children: 0,
      infants: 1,
      seniors: 1,
      youth: 1,
      infantsSeated: 1,
    });
    expect(booking.travelers.map((t) => t.type)).toEqual(['SRC', 'YTH', 'INS', 'INF']);
    expect(booking.payment.total).toEqual({ amount: '381.10', currency: 'USD' });
    expect(booking.payment.due).toEqual({ amount: '381.10', currency: 'USD' });
    expect(booking.payment.paid).toEqual({ amount: '0.00', currency: 'USD' });
  });

  it('prices bags that are bookable by itinerary once per slice', () => {
    const order = copy(heldFx.data);
    const included = { bags: { 1: { ...heldFx.included.bags['1'], bookableByItinerary: true } } };
    order.flightOffers[0].travelerPricings[0].fareDetailsBySegment[0].additionalServices = {
      chargeableCheckedBags: { id: '1', quantity: 2 },
    };
    const { ancillaries } = fromFlightOrder({ data: order, included }).itinerary;
    expect(ancillaries.filter((a) => a.passengerId === '1')).toEqual([
      {
        id: `${HELD_ID}:1:baggage:1:1:0`,
        serviceId: '1',
        type: 'baggage',
        quantity: 2,
        price: INR('3000.00'),
        passengerId: '1',
        detail: '2 bags',
        segmentId: `${HELD_ID}:1:2`,
      },
      {
        id: `${HELD_ID}:1:baggage:1:1:1`,
        serviceId: '1',
        type: 'baggage',
        quantity: 1,
        price: INR('1500.00'),
        passengerId: '1',
        detail: '10 KG',
        segmentId: `${HELD_ID}:1:11`,
      },
    ]);
  });
});

describe('fromFlightOrder — order-by-reference.json', () => {
  it('takes the order out of the data array', () => {
    const booking = fromFlightOrder(byReferenceFx);
    expect(booking.id).toBe(ORDER_ID);
    expect(booking.pnr).toBe('Q8ZX4M');
    expect(booking.airlineLocators).toEqual([{ airline: 'AI', locator: 'H7K2PQ' }]);
    expect(booking.status).toBe('ticketed');
    expect(booking.tickets.map((t) => t.passengerId)).toEqual(['1', '2', '3', '4']);
    expect(booking.raw).toBe(byReferenceFx.data[0]);
  });

  it('selects the order that holds the reference, whatever the record', () => {
    expect(fromFlightOrder(byReferenceFx, { reference: 'q8zx4m' }).id).toBe(ORDER_ID);
    expect(fromFlightOrder(byReferenceFx, { reference: 'H7K2PQ' }).pnr).toBe('Q8ZX4M');
    expect(fromFlightOrder(byReferenceFx, { reference: 'ZZZZZZ' })).toBeUndefined();

    const other = orderWith(heldFx, {});
    const many = { ...byReferenceFx, data: [other, byReferenceFx.data[0]] };
    expect(fromFlightOrder(many, { reference: 'Q8ZX4M' }).id).toBe(ORDER_ID);
    expect(fromFlightOrder(many, { reference: 'K3PL7R' }).id).toBe(HELD_ID);
    expect(fromFlightOrder(many).id).toBe(HELD_ID);
  });

  it('uses the OTA reference when the facade or the caller provides one', () => {
    expect(fromFlightOrder(byReferenceFx, { bookingReference: 'WF-7781' }).reference).toBe(
      'WF-7781'
    );
    const faced = { ...byReferenceFx, meta: { ...byReferenceFx.meta, reference: 'WF-0001' } };
    expect(fromFlightOrder(faced, { bookingReference: 'WF-7781' }).reference).toBe('WF-0001');
  });
});

describe('selectOrderByReference', () => {
  it('finds the order by any of its record locators, case-insensitively', () => {
    const [order] = byReferenceFx.data;
    expect(selectOrderByReference(byReferenceFx.data, 'Q8ZX4M')).toBe(order);
    expect(selectOrderByReference(byReferenceFx.data, ' h7k2pq ')).toBe(order);
    expect(selectOrderByReference(byReferenceFx, 'Q8ZX4M')).toBe(order);
    expect(selectOrderByReference(order, 'Q8ZX4M')).toBe(order);
  });

  it('gives undefined for an unknown locator, an empty result or no reference', () => {
    expect(selectOrderByReference(byReferenceFx.data, 'ZZZZZZ')).toBeUndefined();
    expect(selectOrderByReference([], 'Q8ZX4M')).toBeUndefined();
    expect(selectOrderByReference({ data: [] }, 'Q8ZX4M')).toBeUndefined();
    expect(selectOrderByReference(undefined, 'Q8ZX4M')).toBeUndefined();
    expect(selectOrderByReference(byReferenceFx.data, '')).toBeUndefined();
    expect(selectOrderByReference(byReferenceFx.data, undefined)).toBeUndefined();
  });
});

describe('fromFlightOrder — issuance.json', () => {
  it('reads the issued order: ticketed in one synchronous answer (C-30)', () => {
    const booking = fromFlightOrder(issuanceFx, { officeTz: OFFICE_TZ });
    expect(booking.status).toBe('ticketed');
    expect(booking.pnr).toBe('Q8ZX4M');
    expect(booking.tickets.map((t) => [t.passengerId, t.number, t.status])).toEqual([
      ['1', '0982140012345', 'issued'],
      ['2', '0982140012346', 'issued'],
      ['3', '0982140012347', 'issued'],
      ['4', '0982140012348', 'issued'],
    ]);
    expect(booking.payment.due).toEqual(INR('0.00'));
    expect(booking.documents).toHaveLength(4);
  });

  it('accepts the unwrapped HttpResponse and a bare order', () => {
    const reference = strip(fromFlightOrder(issuanceFx));
    const response = {
      data: issuanceFx.data,
      raw: issuanceFx,
      meta: { dictionaries: issuanceFx.dictionaries },
      status: 200,
    };
    expect(strip(fromFlightOrder(response))).toEqual(reference);
    // a bare order has no dictionaries of its own: they come from the context
    const bare = fromFlightOrder(issuanceFx.data, { dictionaries: issuanceFx.dictionaries });
    expect(strip(bare)).toEqual(reference);
    expect(
      fromFlightOrder(issuanceFx.data).itinerary.offers[0].slices[0].origin.cityCode
    ).toBeUndefined();
  });

  it('surfaces envelope warnings verbatim', () => {
    const warnings = [{ status: 200, code: 0, title: 'PricingOrFareBasisDiscrepancyWarning' }];
    const booking = fromFlightOrder({ ...issuanceFx, warnings });
    expect(booking.warnings).toEqual(warnings);
    expect(booking.metadata.warnings).toEqual(warnings);
  });
});

// ── deriveStatus ────────────────────────────────────────────────────────────────────────────────

describe('deriveStatus', () => {
  const ticketed = ticketedFx.data;

  it('reads the fixtures', () => {
    expect(deriveStatus(createdFx.data)).toBe('on_hold');
    expect(deriveStatus(heldFx.data)).toBe('on_hold');
    expect(deriveStatus(ticketed)).toBe('ticketed');
    expect(deriveStatus(byReferenceFx.data[0])).toBe('ticketed');
    expect(deriveStatus(issuanceFx.data)).toBe('ticketed');
  });

  it('is ticketed only when every traveler holds an issued ticket for every segment', () => {
    const missingTraveler = orderWith(ticketedFx, { tickets: ticketed.tickets.slice(0, 3) });
    expect(deriveStatus(missingTraveler)).toBe('partially_ticketed');

    const missingSegment = copy(ticketed);
    missingSegment.tickets[1].segmentIds = ['2'];
    expect(deriveStatus(missingSegment)).toBe('partially_ticketed');

    const oneVoid = copy(ticketed);
    oneVoid.tickets[0].documentStatus = 'VOID';
    expect(deriveStatus(oneVoid)).toBe('partially_ticketed');

    // tickets without segment ids or status cover the whole trip
    const loose = orderWith(ticketedFx, {
      tickets: ['1', '2', '3', '4'].map((travelerId) => ({ documentType: 'ETICKET', travelerId })),
    });
    expect(deriveStatus(loose)).toBe('ticketed');

    // an EMD is not a ticket
    const emdOnly = orderWith(ticketedFx, {
      tickets: [
        { documentType: 'EMD', documentStatus: 'ISSUED', travelerId: '1', segmentIds: ['2'] },
      ],
    });
    expect(deriveStatus(emdOnly)).toBe('on_hold');

    // a cancelled segment needs no ticket
    const dropped = withSegments((s, i) => (i === 1 ? { bookingStatus: 'CANCELLED' } : {}));
    dropped.tickets.forEach((t) => (t.segmentIds = ['2']));
    expect(deriveStatus(dropped)).toBe('ticketed');
  });

  it('reads void and refunded documents', () => {
    const all = (documentStatus) =>
      orderWith(ticketedFx, { tickets: ticketed.tickets.map((t) => ({ ...t, documentStatus })) });
    expect(deriveStatus(all('VOID'))).toBe('cancelled');
    expect(deriveStatus(all('REFUNDED'))).toBe('refunded');
    const mixed = all('REFUNDED');
    mixed.tickets[0].documentStatus = 'VOID';
    expect(deriveStatus(mixed)).toBe('refunded');
  });

  it('reads the segment statuses when nothing is ticketed', () => {
    const unticketed = (status, at = 0) => {
      const order = withSegments((s, i) => (i === at ? { bookingStatus: status } : {}));
      delete order.tickets;
      return order;
    };
    expect(deriveStatus(unticketed('DENIED', 1))).toBe('failed');
    expect(deriveStatus(unticketed('PENDING'))).toBe('processing');
    expect(deriveStatus(unticketed('WAITLISTED'))).toBe('processing');
    expect(deriveStatus(unticketed('CONFIRMED'))).toBe('on_hold');

    const allCancelled = withSegments(() => ({ bookingStatus: 'CANCELLED' }));
    expect(deriveStatus(allCancelled)).toBe('cancelled');
    // issued tickets outrank a denied segment: money and documents exist
    const deniedButTicketed = withSegments((s, i) => (i === 1 ? { bookingStatus: 'DENIED' } : {}));
    deniedButTicketed.tickets.pop();
    expect(deriveStatus(deniedButTicketed)).toBe('partially_ticketed');
  });

  it('reads the ticketing agreement of an un-ticketed order', () => {
    const order = (ticketingAgreement) => {
      const unticketed = { ...copy(ticketed), ticketingAgreement };
      delete unticketed.tickets;
      return unticketed;
    };
    expect(deriveStatus(order({ option: 'DELAY_TO_CANCEL', delay: '1D' }))).toBe('on_hold');
    expect(deriveStatus(order({ option: 'DELAY_TO_QUEUE', delay: '1D' }))).toBe('on_hold');
    expect(deriveStatus(order({ option: 'DELAY_TO_CANCEL' }), { pending: 'pending_payment' })).toBe(
      'pending_payment'
    );
    expect(deriveStatus(order({ option: 'CONFIRM' }))).toBe('confirmed');
    expect(deriveStatus(order(undefined))).toBe('confirmed');
    // the example spelling of the spec (C-35)
    const misspelt = order(undefined);
    delete misspelt.ticketingAgreement;
    misspelt.ticketingAggreement = { option: 'DELAY_TO_QUEUE' };
    expect(deriveStatus(misspelt)).toBe('on_hold');
    // deadline passed with no tickets
    const due = order({ option: 'DELAY_TO_CANCEL', dateTime: '2026-10-19' });
    expect(deriveStatus(due, { now: '2026-10-18T18:31:00Z', officeTz: OFFICE_TZ })).toBe('expired');
    expect(deriveStatus(due, { now: new Date('2026-10-18T18:29:00Z'), officeTz: OFFICE_TZ })).toBe(
      'on_hold'
    );
  });

  it('copes with nothing', () => {
    expect(deriveStatus(undefined)).toBe('confirmed');
    expect(deriveStatus({})).toBe('confirmed');
  });
});

// ── leaf readers ────────────────────────────────────────────────────────────────────────────────

describe('fromTickets', () => {
  const documents = [
    ...ticketedFx.data.tickets.slice(0, 1),
    {
      documentType: 'EMD',
      documentNumber: '0984550001111',
      documentStatus: 'ISSUED',
      travelerId: 2,
    },
    {
      documentType: 'MCO',
      documentNumber: '0984550002222',
      documentStatus: 'EXCHANGED',
      travelerId: '2',
    },
    { documentType: 'PTICKET', documentNumber: '0981110003333', travelerId: '3', segmentIds: [11] },
  ];

  it('returns flight tickets by default, with wire segment ids when no map is given', () => {
    expect(strip(fromTickets(documents))).toEqual([
      {
        passengerId: '1',
        number: '0982140012345',
        segmentIds: ['2', '11'],
        type: 'eticket',
        status: 'issued',
      },
      { passengerId: '3', number: '0981110003333', segmentIds: ['11'], type: 'pticket' },
    ]);
    expect(fromTickets(documents)[0].raw).toBe(documents[0]);
  });

  it('selects other document kinds and scopes segment ids through a map or a record', () => {
    expect(strip(fromTickets(documents, { types: ['emd', 'mco'] }))).toEqual([
      { passengerId: '2', number: '0984550001111', segmentIds: [], type: 'emd', status: 'issued' },
      {
        passengerId: '2',
        number: '0984550002222',
        segmentIds: [],
        type: 'mco',
        status: 'exchanged',
      },
    ]);
    expect(fromTickets(documents, { types: 'all' })).toHaveLength(4);
    const map = new Map([['2', 'ord:1:2']]);
    expect(fromTickets(documents, { segmentIds: map })[0].segmentIds).toEqual(['ord:1:2', '11']);
    expect(fromTickets(documents, { segmentIds: { 11: 'ord:1:11' } })[1].segmentIds).toEqual([
      'ord:1:11',
    ]);
    expect(fromTickets(undefined)).toEqual([]);
  });
});

describe('fromAssociatedRecords', () => {
  it('reads the fixture records against raw offers and converted offers', () => {
    const { associatedRecords, flightOffers } = createdFx.data;
    const raw = fromAssociatedRecords(associatedRecords, flightOffers);
    expect(raw.pnr).toBe('Q8ZX4M');
    expect(raw.airlineLocators).toEqual([{ airline: 'AI', locator: 'H7K2PQ' }]);
    expect(strip(raw.records)).toEqual([
      { reference: 'Q8ZX4M', system: 'GDS', offerId: '1', createdAt: '2026-10-18T14:42:00.000' },
      { reference: 'H7K2PQ', system: 'AI', offerId: '1', createdAt: '2026-10-18T14:42:00.000' },
    ]);
    expect(raw.records[0].raw).toBe(associatedRecords[0]);

    const offers = flightOffers.map((fo) => fromFlightOffer(fo, { sessionId: 'ord' }));
    const scoped = fromAssociatedRecords(associatedRecords, offers, { officeTz: OFFICE_TZ });
    expect(scoped.records.map((r) => [r.offerId, r.createdAt])).toEqual([
      ['ord:1', '2026-10-18T14:42:00.000+05:30'],
      ['ord:1', '2026-10-18T14:42:00.000+05:30'],
    ]);
  });

  it('handles split bookings, unknown origin systems and the example date key', () => {
    const offers = [
      {
        id: '1',
        validatingAirlineCodes: ['AI'],
        itineraries: [{ segments: [{ id: '1', carrierCode: 'AI' }] }],
      },
      {
        id: '2',
        validatingAirlineCodes: ['6E'],
        itineraries: [
          { segments: [{ id: '2', carrierCode: '6E', operating: { carrierCode: 'QR' } }] },
        ],
      },
    ];
    const out = fromAssociatedRecords(
      [
        {
          reference: 'AAA111',
          originSystemCode: '1A',
          flightOfferId: '1',
          creationDateTime: '2026-10-18T09:00:00',
        },
        { reference: 'BBB222', originSystemCode: 'GDS', flightOfferId: '2' },
        { reference: 'IND777', originSystemCode: '6E', flightOfferId: '2' },
        { reference: 'QAT888', originSystemCode: 'QR', flightOfferId: '2' },
        { reference: 'XYZ999', originSystemCode: 'SWS', flightOfferId: '1' },
        { reference: 'XYZ999', originSystemCode: 'SWS', flightOfferId: '1' },
        { originSystemCode: 'AI' },
      ],
      offers
    );
    expect(out.pnr).toBe('AAA111');
    expect(out.airlineLocators).toEqual([
      { airline: '6E', locator: 'IND777' },
      { airline: 'QR', locator: 'QAT888' },
      { airline: 'AI', locator: 'XYZ999' },
    ]);
    expect(out.records.map((r) => [r.reference, r.system, r.offerId])).toEqual([
      ['AAA111', '1A', '1'],
      ['BBB222', 'GDS', '2'],
      ['IND777', '6E', '2'],
      ['QAT888', 'QR', '2'],
      ['XYZ999', 'SWS', '1'],
      ['XYZ999', 'SWS', '1'],
    ]);
    expect(out.records[0].createdAt).toBe('2026-10-18T09:00:00');
  });

  it('falls back to the first reference when there is no GDS record, and copes with nothing', () => {
    const ndc = fromAssociatedRecords([{ reference: 'LH4ABC', originSystemCode: 'LH' }]);
    expect(ndc.pnr).toBe('LH4ABC');
    expect(ndc.airlineLocators).toEqual([{ airline: 'LH', locator: 'LH4ABC' }]);
    expect(fromAssociatedRecords(undefined)).toEqual({ airlineLocators: [], records: [] });
  });
});

describe('fromFormOfPayments', () => {
  const fops = [
    {
      creditCard: {
        brand: 'AMERICAN_EXPRESS',
        holder: 'R SHARMA',
        number: '371449635398431',
        expiryDate: '2029-01',
        securityCode: '1234',
        flightOfferIds: ['1'],
      },
    },
    {
      b2bWallet: {
        cardId: '77',
        virtualCreditCardDetails: { number: 'XXXXXXXXXXXX4242' },
        flightOfferIds: ['2'],
      },
    },
    { other: { method: 'ACCOUNT', flightOfferIds: ['1', '2'] } },
    { other: { method: 'NONREFUNDABLE' } },
  ];

  it('masks cards to the last four digits and never copies numbers, codes or raw payloads', () => {
    const offerTotals = { 1: INR('100.00'), 2: INR('50.50') };
    const methods = fromFormOfPayments(fops, { total: INR('150.50'), offerTotals });
    expect(methods).toEqual([
      { type: 'card', last4: '8431', brand: 'american_express', amount: INR('100.00') },
      { type: 'ota_wallet', last4: '4242', amount: INR('50.50') },
      { type: 'account', amount: INR('150.50') },
      { type: 'nonrefundable' },
    ]);
    const serialised = JSON.stringify(methods);
    expect(serialised).not.toContain('371449635398431');
    expect(serialised).not.toContain('1234');
    expect(serialised).not.toContain('SHARMA');
  });

  it('attributes the order total to a single method and reads the fixtures', () => {
    expect(fromFormOfPayments(createdFx.data.formOfPayments, { total: TOTAL })).toEqual([
      { type: 'cash', amount: TOTAL },
    ]);
    expect(fromFormOfPayments(createdFx.data.formOfPayments)).toEqual([{ type: 'cash' }]);
    expect(fromFormOfPayments([{ creditCard: { number: '12' } }])).toEqual([{ type: 'card' }]);
    expect(fromFormOfPayments(undefined)).toEqual([]);
  });
});

describe('fromTravelerRecord', () => {
  it('moves KTN / redress documents to traveler fields and maps the open gender values', () => {
    const wire = {
      id: '7',
      dateOfBirth: '1979-12-01',
      gender: 'UNDISCLOSED',
      name: { firstName: 'ALEX', middleName: 'J', lastName: 'GARCIA', secondLastName: 'LOPEZ' },
      documents: [
        { documentType: 'KNOWN_TRAVELER', number: 'KTN42', holder: true },
        { documentType: 'REDRESS', number: 'RD9', holder: true },
        {
          documentType: 'IDENTITY_CARD',
          number: 'X1',
          expiryDate: '2030-01-01',
          issuanceCountry: 'es',
          nationality: 'es',
        },
      ],
      discountEligibility: [
        { subType: 'SPANISH_RESIDENT', cityName: 'PALMA', certificateNumber: 'C1' },
      ],
    };
    const traveler = fromTravelerRecord(wire, [{ travelerId: '7', travelerType: 'SENIOR' }]);
    expect(strip(traveler)).toEqual({
      id: '7',
      slotId: '7',
      type: 'SRC',
      firstName: 'ALEX',
      middleName: 'J',
      lastName: 'GARCIA',
      secondLastName: 'LOPEZ',
      gender: 'X',
      genderDetail: 'undisclosed',
      dob: '1979-12-01',
      knownTravelerNumber: 'KTN42',
      redressNumber: 'RD9',
      nationality: 'ES',
      documents: [
        {
          type: 'national_id',
          number: 'X1',
          issuingCountry: 'ES',
          expiry: '2030-01-01',
          nationality: 'ES',
        },
      ],
      discountEligibility: [
        { subType: 'SPANISH_RESIDENT', cityName: 'PALMA', certificateNumber: 'C1' },
      ],
    });
    expect(traveler.raw).toBe(wire);
  });

  it('defaults to an adult when no traveler pricing names the traveler and copes with nothing', () => {
    const traveler = fromTravelerRecord(createdFx.data.travelers[2]);
    expect(traveler.type).toBe('ADT');
    expect(traveler.firstName).toBe('AARAV');
    expect(strip(fromTravelerRecord(undefined))).toEqual({
      type: 'ADT',
      firstName: '',
      lastName: '',
    });
  });
});

describe('fromContacts', () => {
  it('falls back to the travelers own contacts when no STANDARD contact exists', () => {
    const { contacts, travelers, remarks } = createdFx.data;
    const invoiceOnly = contacts.filter((c) => c.purpose === 'INVOICE');
    const contact = fromContacts(invoiceOnly, travelers, remarks);
    expect(contact.email).toBe('rohan.sharma@example.com');
    expect(contact.phone).toEqual({ countryCode: '91', number: '9811012345', type: 'mobile' });
    expect(contact.address).toBeUndefined();
    expect(contact.gst.number).toBe('06AABCA1234F1Z5');
    expect(contact.purpose).toBeUndefined();
  });

  it('reads the GST number only from an INVOICE remark and gives empty strings for missing data', () => {
    const { contacts } = createdFx.data;
    expect(fromContacts(contacts).gst).toMatchObject({
      number: '',
      company: 'ACME INFOTECH PVT LTD',
    });
    const remarkOnly = fromContacts([], [], {
      general: [
        { subType: 'GENERAL_MISCELLANEOUS', text: 'GSTIN 11AAAAA1111A1Z1 NOT AN INVOICE REMARK' },
        { subType: 'INVOICE', text: 'GST INVOICE REQUIRED' },
        { subType: 'INVOICE', text: 'GST: 22BBBBB2222B2Z2 Beta Traders' },
      ],
    });
    expect(remarkOnly.gst).toEqual({ number: '22BBBBB2222B2Z2', company: 'Beta Traders' });
    expect(strip(fromContacts(undefined))).toEqual({
      email: '',
      phone: { countryCode: '', number: '' },
    });
    expect(fromContacts(undefined).raw).toEqual([]);
  });
});

describe('fromRemarks', () => {
  it('reads customer-facing remarks back as service requests', () => {
    const requests = fromRemarks(createdFx.data.remarks, {
      bookingId: ORDER_ID,
      createdAt: '2026-10-18T14:42:00.000+05:30',
    });
    expect(strip(requests)).toEqual([
      {
        id: `${ORDER_ID}:rm:g0`,
        bookingId: ORDER_ID,
        type: 'other',
        status: 'submitted',
        createdAt: '2026-10-18T14:42:00.000+05:30',
        note: 'ONLINE BOOKING FROM WAYFARER',
      },
      {
        id: `${ORDER_ID}:rm:a0`,
        bookingId: ORDER_ID,
        type: 'special_assistance',
        status: 'submitted',
        createdAt: '2026-10-18T14:42:00.000+05:30',
        note: 'CTCM 919811012345',
        passengerIds: ['1'],
        airline: 'AI',
      },
    ]);
    expect(requests[1].raw).toBe(createdFx.data.remarks.airline[0]);
  });

  it('skips the GST remark, internal sub-types and host metadata', () => {
    const requests = fromRemarks({
      general: [
        { subType: 'INVOICE', text: 'GSTIN 06AABCA1234F1Z5 ACME' },
        { subType: 'CONFIDENTIAL', text: 'VIP' },
        { subType: 'BACKOFFICE', text: 'ACC 123' },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'META CHANNEL web' },
        { subType: 'GENERAL_MISCELLANEOUS', text: 'METAL DETECTOR CARD HOLDER' },
      ],
      airline: [
        { subType: 'ADVANCED_TICKET_TIME_LIMIT', airlineCode: 'AI', text: 'TKT BY 20OCT' },
        { subType: 'KEYWORD', keyword: 'PARK', airlineCode: 'AF', text: 'CAR PARK' },
      ],
    });
    expect(requests.map((r) => [r.id, r.type, r.note])).toEqual([
      ['rm:g4', 'other', 'METAL DETECTOR CARD HOLDER'],
      ['rm:a1', 'special_assistance', 'CAR PARK'],
    ]);
    expect(fromRemarks(undefined)).toEqual([]);
  });
});

// ── fare rules of an order ──────────────────────────────────────────────────────────────────────

describe('fromRebookRules', () => {
  const expected = {
    changeable: true,
    slices: [0, 1].map((index) => ({
      sliceId: `${ORDER_ID}:1:${index}`,
      changeable: true,
      penalty: INR('3000.00'),
      rebookConditions: { reshopValidatingAirlineCodes: ['AI'] },
    })),
    passengers: [
      { passengerId: '1', changeable: true },
      { passengerId: '2', changeable: true },
      { passengerId: '3', changeable: true },
      { passengerId: '4', changeable: false },
    ],
    notes: [
      'CHANGES PERMITTED UP TO 2 HOURS BEFORE DEPARTURE AGAINST A FEE OF INR 3000 PER PASSENGER PLUS FARE DIFFERENCE',
    ],
  };

  it('groups the change rules of the ticketed order by itinerary', () => {
    const options = fromRebookRules(ticketedFx);
    expect(strip(options)).toEqual(expected);
    expect(options.raw).toBe(ticketedFx);
  });

  it('accepts the order, a booking, an offer or the bare rules with their offer', () => {
    const [offer] = ticketedFx.data.flightOffers;
    const booking = fromFlightOrder(ticketedFx);
    expect(strip(fromRebookRules(ticketedFx.data))).toEqual(expected);
    expect(strip(fromRebookRules(booking))).toEqual(expected);
    expect(strip(fromRebookRules(offer, { bookingId: ORDER_ID }))).toEqual(expected);
    expect(strip(fromRebookRules(booking.itinerary.offers[0], { sessionId: ORDER_ID }))).toEqual(
      expected
    );
    expect(
      strip(fromRebookRules(offer.fareRules, { offers: [offer], sessionId: ORDER_ID }))
    ).toEqual(expected);
    // without the offer the rules still say whether a change is possible
    expect(strip(fromRebookRules(offer.fareRules))).toMatchObject({
      changeable: true,
      slices: [{ sliceId: '1:0', changeable: true, penalty: INR('3000.00') }],
    });
  });

  it('honours segment applicability, free changes, waivers and notApplicable', () => {
    const order = copy(ticketedFx.data);
    order.flightOffers[0].fareRules.rules = [
      { category: 'REFUND', maxPenaltyAmount: '9999.00' },
      {
        category: 'EXCHANGE',
        isChargeable: true,
        maxPenaltyAmount: '2500.00',
        applicability: { segmentIds: ['2'], travelerIds: ['1'] },
        rebookConditions: { waiverCode: 'WVR1' },
      },
      {
        category: 'REISSUE',
        isChargeable: true,
        maxPenaltyAmount: '4000.00',
        applicability: { segmentIds: ['2'] },
        rebookConditions: { reshopValidatingAirlineCodes: ['AI', 'UK'] },
      },
      { category: 'REBOOK', notApplicable: true },
    ];
    const options = fromRebookRules(order);
    expect(options.slices).toEqual([
      {
        sliceId: `${ORDER_ID}:1:0`,
        changeable: true,
        penalty: INR('4000.00'),
        rebookConditions: { reshopValidatingAirlineCodes: ['AI', 'UK'], waiverCode: 'WVR1' },
      },
      { sliceId: `${ORDER_ID}:1:1`, changeable: false },
    ]);
    expect(options.passengers.every((p) => p.changeable)).toBe(true);

    order.flightOffers[0].fareRules.rules = [{ category: 'REVALIDATION', isChargeable: false }];
    expect(fromRebookRules(order).slices[0]).toEqual({
      sliceId: `${ORDER_ID}:1:0`,
      changeable: true,
      penalty: INR('0.00'),
    });
  });

  it('reports an order without change rules as not changeable', () => {
    expect(strip(fromRebookRules(createdFx))).toEqual({
      changeable: false,
      slices: [
        { sliceId: `${ORDER_ID}:1:0`, changeable: false },
        { sliceId: `${ORDER_ID}:1:1`, changeable: false },
      ],
      passengers: ['1', '2', '3', '4'].map((passengerId) => ({ passengerId, changeable: false })),
      notes: [],
    });
    expect(strip(fromRebookRules(undefined))).toEqual({
      changeable: false,
      slices: [],
      passengers: [],
      notes: [],
    });
  });
});

describe('fromRefundPreview', () => {
  it('turns the refunding preview of the ticketed order into a cancel quote', () => {
    const quote = fromRefundPreview(ticketedFx, { expiresAt: '2026-10-20T10:00:00Z' });
    expect(strip(quote)).toEqual({
      id: `${ORDER_ID}:cancel`,
      bookingId: ORDER_ID,
      scope: {},
      refund: INR('8637.00'),
      penalty: INR('3500.00'),
      nonRefundable: INR('0.00'),
      refundMethods: ['original'],
      voidEligible: false,
      expiresAt: '2026-10-20T10:00:00Z',
      breakdown: {
        farePaid: INR('9795.00'),
        fareUsed: INR('0.00'),
        fareRefund: INR('6295.00'),
        totalTax: INR('2342.00'),
      },
    });
    expect(quote.raw).toBe(ticketedFx);
  });

  it('adds up several previews, strips the additional-collection suffix and keeps what is lost', () => {
    const [offer] = copy(ticketedFx.data.flightOffers);
    const preview = offer.fareRules.rules[0].refundingPreview;
    const second = {
      category: 'REFUND',
      refundingPreview: {
        farePaid: { amount: '7346.25', currencyCode: 'INR' },
        fareUsed: { amount: '2000.00', currencyCode: 'INR' },
        totalTax: { amount: '1269.31', currencyCode: 'INR' },
        cancellationPenalty: { amount: '3500.00A', currencyCode: 'INR' },
        totalRefund: { amount: '2615.56', currencyCode: 'INR' },
      },
    };
    offer.fareRules.rules.push(second);
    const quote = fromRefundPreview(offer, { id: 'cq_1', bookingId: 'bk_1' });
    expect(quote).toMatchObject({
      id: 'cq_1',
      bookingId: 'bk_1',
      refund: INR('11252.56'),
      penalty: INR('7000.00'),
      // (9795.00 + 2342.00 + 7346.25 + 1269.31) − 11252.56 − 7000.00
      nonRefundable: INR('2500.00'),
      refundMethods: ['original'],
      expiresAt: '',
    });
    expect(quote.breakdown.farePaid).toEqual(INR('17141.25'));
    expect(quote.breakdown.fareUsed).toEqual(INR('2000.00'));
    expect(preview.totalRefund.amount).toBe('8637.00');
  });

  it('quotes a zero refund when refunds are not applicable and nothing when there is no preview', () => {
    const order = copy(ticketedFx.data);
    order.flightOffers[0].fareRules.rules = [{ category: 'REFUND', notApplicable: true }];
    expect(strip(fromRefundPreview(order))).toEqual({
      id: `${ORDER_ID}:cancel`,
      bookingId: ORDER_ID,
      scope: {},
      refund: INR('0.00'),
      penalty: INR('0.00'),
      nonRefundable: TOTAL,
      refundMethods: [],
      voidEligible: false,
      expiresAt: '',
    });
    order.flightOffers[0].fareRules.rules = [{ category: 'REFUND', maxPenaltyAmount: '3500.00' }];
    expect(fromRefundPreview(order)).toBeUndefined();
    expect(fromRefundPreview(createdFx)).toBeUndefined();
    expect(fromRefundPreview(undefined)).toBeUndefined();
  });

  it('never carries the card of a refund preview along (C-29)', () => {
    const order = copy(ticketedFx.data);
    order.flightOffers[0].fareRules.rules[0].refundingPreview.paymentDetails = [
      { creditCard: { brand: 'VISA', number: '4111111111111111', securityCode: '8642' } },
    ];
    const before = snapshot(order);
    for (const input of [
      { data: order },
      order,
      order.flightOffers,
      order.flightOffers[0].fareRules,
    ]) {
      const quote = fromRefundPreview(input);
      expect(quote.refundMethods).toEqual(['original']);
      const serialised = JSON.stringify([quote, fromRebookRules(input)]);
      expect(serialised).not.toContain('4111111111111111');
      expect(serialised).not.toContain('8642');
      expect(serialised).toContain('XXXXXXXXXXXX1111');
    }
    expect(snapshot(order)).toBe(before);
  });

  it('refuses previews in different currencies', () => {
    const [offer] = copy(ticketedFx.data.flightOffers);
    offer.fareRules.rules.push({
      category: 'REFUND',
      refundingPreview: { totalRefund: { amount: '10.00', currencyCode: 'EUR' } },
    });
    expect(() => fromRefundPreview(offer)).toThrow(ValidationError);
  });
});

// ── toTrip ──────────────────────────────────────────────────────────────────────────────────────

describe('toTrip', () => {
  const booking = fromFlightOrder(ticketedFx, { officeTz: OFFICE_TZ });
  const OUT = `${ORDER_ID}:1:2`;
  const BACK = `${ORDER_ID}:1:11`;

  it('adds the phase, the next segment and booking-level flight statuses', () => {
    const before = snapshot(strip(booking));
    const trip = toTrip(booking, '2026-10-25T08:00:00Z');
    expect(trip.phase).toBe('upcoming');
    expect(trip.nextSegment.id).toBe(OUT);
    expect(trip.nextSegment).toBe(booking.itinerary.offers[0].slices[0].segments[0]);
    expect(trip.flightStatuses).toEqual([
      { segmentId: OUT, status: 'scheduled' },
      { segmentId: BACK, status: 'scheduled' },
    ]);
    // still the booking
    expect(trip.id).toBe(booking.id);
    expect(trip.status).toBe('ticketed');
    expect(trip.tickets).toBe(booking.tickets);
    expect(trip.raw).toBe(booking.raw);
    expect(booking.phase).toBeUndefined();
    expect(snapshot(strip(booking))).toBe(before);
  });

  it('moves on once a flight has certainly landed, whatever the time zone', () => {
    // wall-clock times without offset: 09:15 local on 20 Nov has passed everywhere by 21:15 UTC
    expect(toTrip(booking, '2026-11-20T21:14:00Z').nextSegment.id).toBe(OUT);
    expect(toTrip(booking, '2026-11-20T21:16:00Z').nextSegment.id).toBe(BACK);
    expect(toTrip(booking, Date.parse('2026-11-22T00:00:00Z')).phase).toBe('upcoming');
    const over = toTrip(booking, new Date('2026-11-28T08:11:00Z'));
    expect(over.phase).toBe('past');
    expect(over.nextSegment).toBeUndefined();
  });

  it('is exact when the segments carry airport offsets', () => {
    const places = {
      DEL: { code: 'DEL', tz: 'Asia/Kolkata' },
      BOM: { code: 'BOM', tz: 'Asia/Kolkata' },
    };
    const exact = fromFlightOrder(ticketedFx, { places });
    // the outbound lands 09:15 IST = 03:45 UTC
    expect(toTrip(exact, '2026-11-20T03:44:00Z').nextSegment.id).toBe(OUT);
    expect(toTrip(exact, '2026-11-20T03:46:00Z').nextSegment.id).toBe(BACK);
    // the return lands 20:10 IST = 14:40 UTC
    expect(toTrip(exact, '2026-11-27T14:39:00Z').phase).toBe('upcoming');
    expect(toTrip(exact, '2026-11-27T14:41:00Z').phase).toBe('past');
  });

  it('reads isFlown without a clock', () => {
    const flown = (flags) =>
      fromFlightOrder({ data: withSegments((s, i) => ({ isFlown: flags[i] })) });
    const mid = toTrip(flown([true, false]));
    expect(mid.phase).toBe('upcoming');
    expect(mid.nextSegment.id).toBe(BACK);
    expect(mid.flightStatuses.map((f) => f.status)).toEqual(['landed', 'scheduled']);
    expect(toTrip(flown([true, true])).phase).toBe('past');
    expect(toTrip(booking).nextSegment.id).toBe(OUT);
  });

  it('is cancelled for dead bookings and when every segment is cancelled', () => {
    for (const status of ['cancelled', 'refunded', 'expired', 'failed']) {
      const trip = toTrip({ ...booking, status }, '2026-10-25T08:00:00Z');
      expect(trip.phase).toBe('cancelled');
      expect(trip.nextSegment).toBeUndefined();
    }
    const cancelled = fromFlightOrder({
      data: withSegments(() => ({ bookingStatus: 'CANCELLED' })),
    });
    const trip = toTrip(cancelled, '2026-10-25T08:00:00Z');
    expect(cancelled.status).toBe('cancelled');
    expect(trip.phase).toBe('cancelled');
    expect(trip.flightStatuses.map((f) => f.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('skips cancelled and non-active segments when looking for the next flight', () => {
    const firstCancelled = fromFlightOrder({
      data: withSegments((s, i) => (i === 0 ? { bookingStatus: 'CANCELLED' } : {})),
    });
    const trip = toTrip(firstCancelled, '2026-10-25T08:00:00Z');
    expect(trip.phase).toBe('upcoming');
    expect(trip.nextSegment.id).toBe(BACK);
    expect(trip.flightStatuses[0]).toEqual({ segmentId: OUT, status: 'cancelled' });

    const firstPassive = fromFlightOrder({
      data: withSegments((s, i) => (i === 0 ? { segmentType: 'PASSIVE' } : {})),
    });
    expect(toTrip(firstPassive, '2026-10-25T08:00:00Z').nextSegment.id).toBe(BACK);
  });

  it('gives undefined for no booking and copes with a booking without flights', () => {
    expect(toTrip(undefined)).toBeUndefined();
    expect(toTrip({ id: 'b1', status: 'confirmed' })).toMatchObject({
      id: 'b1',
      phase: 'upcoming',
      flightStatuses: [],
    });
  });
});
