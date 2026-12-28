// Tests for src/adapters/amadeus/orders.js (docs/BACKEND-MAPPING.md §2.7, §2.9, §3.10, §3.12, §3.13,
// C-26 … C-33): the Create Orders, PATCH and issuance bodies (validated against the FlightOrder
// definitions of the Amadeus specs), and the way a `FlightOrder` reads back as `Booking`, status,
// tickets, records, payment summary, contacts, remarks, change / refund rules and `Trip`. Pure
// functions over the JSON fixtures: no network, no DOM, no timers, and no clock but the `now` a test
// passes in; card data must never show up in what the adapter returns.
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
import {
  combineOffers,
  fromBags,
  toAssociatedAdultIds,
} from '../../src/adapters/amadeus/pricing.js';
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

// Dates and amounts are read off the fixtures (they are re-dated now and then); the expectations
// below state how the adapter must transform them, not what the fixtures happen to hold.
const IST = '+05:30';
const DAY = 86_400_000;
/** Office-local stamps of the created / held orders (no offset on the wire). */
const CREATED_AT = createdFx.data.associatedRecords[0].creationDate;
const HOLD_AT = createdFx.data.ticketingAgreement.dateTime;
const HELD_CREATED_AT = heldFx.data.associatedRecords[0].creationDate;
const HELD_UNTIL = heldFx.data.ticketingAgreement.dateTime;
/** The two segments of the booked round trip (airport-local times, no offset on the wire). */
const [OUT_SEG, BACK_SEG] = ticketedFx.data.flightOffers[0].itineraries.map((it) => it.segments[0]);
/** UTC ISO instant of a wall-clock time read in `offset` (`'Z'`, `'+05:30'`), moved by `minutes`. */
const instant = (local, offset, minutes = 0) =>
  new Date(Date.parse(`${local.slice(0, 19)}${offset}`) + minutes * 60_000).toISOString();
/** `YYYY-MM-DD` of a stamp plus `days` calendar days. */
const plusDays = (stamp, days) =>
  new Date(Date.parse(`${stamp.slice(0, 10)}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
/** A time well before the trip of the fixtures. */
const BEFORE_TRIP = instant(OUT_SEG.departure.at, 'Z', -30 * 24 * 60);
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
      // Traveler has no associatedAdultId in the Create Orders spec: the infant's adult is the one
      // the priced offer names on travelerPricings[], and nothing is repeated on travelers[]
      expect(data.travelers[3]).toEqual({
        id: '4',
        dateOfBirth: '2025-06-06',
        gender: 'MALE',
        name: { firstName: 'Vir', lastName: 'Sharma' },
      });
      expect(data.travelers.some((t) => 'associatedAdultId' in t)).toBe(false);
      expect(
        data.flightOffers[0].travelerPricings.map((tp) => [tp.travelerId, tp.associatedAdultId])
      ).toEqual(PRICED.travelerPricings.map((tp) => [tp.travelerId, tp.associatedAdultId]));
      expect(PRICED.travelerPricings[3].associatedAdultId).toBe('1');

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
    // the pairing the SDK travelers state stays off the wire travelers, in whatever spelling
    expect('associatedAdultId' in data.travelers[0]).toBe(false);
    expect(toAssociatedAdultIds(travelers, slots)).toEqual({ slot_d: 'slot_b' });
    // … which is given in the ids of the slots handed over; the body translates them into wire ids
    // (data.travelers[i] is the i-th traveler), to hold against the pairing Amadeus priced. That one
    // stays as priced: the adapter moves no adult to honour the SDK's choice, the caller does.
    const wireOf = Object.fromEntries(travelers.map((t, i) => [t.slotId, data.travelers[i].id]));
    expect(
      Object.entries(toAssociatedAdultIds(travelers, slots)).map(([infant, adult]) => [
        wireOf[infant],
        wireOf[adult],
      ])
    ).toEqual([['4', '2']]);
    expect(
      data.flightOffers[0].travelerPricings
        .filter((tp) => tp.associatedAdultId !== undefined)
        .map((tp) => [tp.travelerId, tp.associatedAdultId])
    ).toEqual([['4', '1']]);
    // With slots that already carry the wire ids the helper answers in wire ids itself.
    const wired = travelers.map((t) => ({ ...t, slotId: wireOf[t.slotId] }));
    wired[0].associatedAdultId = wireOf.slot_b;
    expect(toAssociatedAdultIds(wired)).toEqual({ 4: '2' });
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

  it('never sends associatedAdultId on travelers[], whatever the SDK traveler names', SLOW, () => {
    const infant = {
      id: '4',
      dateOfBirth: '2025-06-06',
      gender: 'MALE',
      name: { firstName: 'Vir', lastName: 'Sharma' },
    };
    // an SDK traveler id, a slot id, a wire id, nobody of the order: none of them reaches the wire
    for (const associatedAdultId of ['tp_9', '2', '1', 'ghost', undefined]) {
      const travelers = [...TRAVELERS.slice(0, 3), { ...TRAVELERS[3], associatedAdultId }];
      const { data } = build({ travelers });
      expect(data.travelers[3]).toEqual(infant);
      // the priced offer keeps the link Amadeus priced the infant with
      expect(data.flightOffers[0].travelerPricings[3]).toMatchObject({
        travelerId: '4',
        travelerType: 'HELD_INFANT',
        associatedAdultId: '1',
      });
    }
    expectValid(ORDERS, 'Traveler', infant);
    // Amadeus-shaped travelers are the caller's own wire objects and go out as given
    const wire = build().data.travelers.map((t) =>
      t.id === '4' ? { ...t, associatedAdultId: '1' } : t
    );
    expect(build({ travelers: wire }).data.travelers[3].associatedAdultId).toBe('1');
  });

  it('books a split-mode combined offer part by part, even when the parts share wire ids', () => {
    // fan-out mode (C-8): two one-way searches that both answered with offer '1' and segment '2'
    const leg = (itinerary, sessionId) =>
      fromFlightOffer(
        {
          ...PRICED,
          id: '1',
          itineraries: [
            {
              ...PRICED.itineraries[itinerary],
              segments: [{ ...PRICED.itineraries[itinerary].segments[0], id: '2' }],
            },
          ],
          travelerPricings: PRICED.travelerPricings.map((tp) => ({
            ...tp,
            fareDetailsBySegment: [{ segmentId: '2', cabin: 'ECONOMY', class: 'U' }],
          })),
        },
        { sessionId }
      );
    const outbound = leg(0, 'out');
    const inbound = leg(1, 'in');
    const combined = combineOffers([outbound, inbound]);
    expect(combined.raw).toHaveLength(2);
    const [returnSegment] = inbound.slices[0].segments;
    expect(returnSegment.id).toBe('in:1:2');
    const seat = {
      id: 'sel_seat',
      serviceId: 'seat_12a',
      type: 'seat',
      passengerId: '1',
      segmentId: returnSegment.id,
      quantity: 1,
      detail: '12A',
    };
    const { data } = toFlightOrderRequest(
      { offers: [combined], ancillaries: [seat] },
      {
        travelers: TRAVELERS,
        remarks: [{ text: 'RETURN LEG ONLY', flightOfferIds: [inbound.id] }],
        formOfPayments: [
          { method: 'cash', flightOfferIds: [outbound.id] },
          { method: 'account', flightOfferIds: [inbound.id] },
        ],
      }
    );
    // side by side, renumbered so offer and segment ids are unique (C-3)
    expect(data.flightOffers.map((fo) => fo.id)).toEqual(['1', '2']);
    expect(data.flightOffers.map((fo) => fo.itineraries[0].segments[0].id)).toEqual(['1', '2']);
    expect(data.flightOffers.map((fo) => fo.itineraries[0].segments[0].departure.iataCode)).toEqual(
      PRICED.itineraries.map((it) => it.segments[0].departure.iataCode)
    );
    // the seat is on the return flight only — not on the outbound segment that shared its wire id
    const services = data.flightOffers.map((fo) =>
      fo.travelerPricings.map((tp) => tp.fareDetailsBySegment[0].additionalServices)
    );
    expect(services[0]).toEqual([undefined, undefined, undefined, undefined]);
    expect(services[1]).toEqual([
      { chargeableSeat: { id: 'seat_12a', number: '12A' } },
      undefined,
      undefined,
      undefined,
    ]);
    // and what the caller said about `in:1` is said about offer 2
    expect(data.remarks.general).toEqual([
      { subType: 'GENERAL_MISCELLANEOUS', text: 'RETURN LEG ONLY', flightOfferIds: ['2'] },
    ]);
    expect(data.formOfPayments).toEqual([
      { other: { method: 'CASH', flightOfferIds: ['1'] } },
      { other: { method: 'ACCOUNT', flightOfferIds: ['2'] } },
    ]);
    expect(outbound.raw.id).toBe('1');
    expect(inbound.raw.itineraries[0].segments[0].id).toBe('2');
  });

  it('finds the parts of a combined offer by its id when the slices do not tell', () => {
    // a combined offer that lost its slices (restored from storage, say): `s1:1+2` still names its parts
    const outbound = { ...PRICED, id: '1', itineraries: [PRICED.itineraries[0]] };
    const inbound = { ...PRICED, id: '2', itineraries: [PRICED.itineraries[1]] };
    const strip1 = (raw, keep) => ({
      ...raw,
      travelerPricings: raw.travelerPricings.map((tp) => ({
        ...tp,
        fareDetailsBySegment: [{ segmentId: keep, cabin: 'ECONOMY', class: 'U' }],
      })),
    });
    const combined = { id: 's1:1+2', raw: [strip1(outbound, '2'), strip1(inbound, '11')] };
    const priority = {
      id: 'pb',
      serviceId: 'other-services:1',
      type: 'priority_boarding',
      passengerId: '1',
      sliceId: 's1:2:0',
      quantity: 1,
    };
    const { data } = toFlightOrderRequest(
      { offers: [combined], ancillaries: [priority] },
      { travelers: TRAVELERS, formOfPayments: [{ method: 'cash', offerIds: ['s1:2'] }] }
    );
    const services = data.flightOffers.map(
      (fo) => fo.travelerPricings[0].fareDetailsBySegment[0].additionalServices
    );
    expect(services).toEqual([undefined, { otherServices: ['PRIORITY_BOARDING'] }]);
    expect(data.formOfPayments).toEqual([{ other: { method: 'CASH', flightOfferIds: ['2'] } }]);
  });

  it('translates SDK-scoped offer ids in remarks when two offers share a wire id', () => {
    const outbound = fromFlightOffer(PRICED, { sessionId: 'out' });
    const inbound = fromFlightOffer(PRICED, { sessionId: 'in' });
    const { data } = toFlightOrderRequest(
      { offers: [outbound, inbound] },
      {
        travelers: TRAVELERS,
        remarks: [
          { text: 'SECOND OFFER', flightOfferIds: ['in:1'] },
          { text: 'FIRST OFFER', offerIds: ['out:1'] },
          { text: 'BOTH', flightOfferIds: ['out:1', 'in:1'] },
        ],
      }
    );
    expect(data.remarks.general.map((r) => [r.text, r.flightOfferIds])).toEqual([
      ['SECOND OFFER', ['2']],
      ['FIRST OFFER', ['1']],
      ['BOTH', ['1', '2']],
    ]);
  });

  it('folds selections and addresses remarks by the ids the itinerary uses for its passengers', () => {
    const slots = [
      { id: 'slot_a', type: 'ADT', index: 0 },
      { id: 'slot_b', type: 'ADT', index: 1 },
      { id: 'slot_c', type: 'CHD', index: 2 },
      { id: 'slot_d', type: 'INF', index: 3 },
    ];
    const travelers = TRAVELERS.map((t, i) => ({ ...t, slotId: slots[i].id }));
    const seat = (passengerId, detail) => ({
      id: `sel_${detail}`,
      serviceId: 'seat',
      type: 'seat',
      passengerId,
      segmentId: 's1:1:2',
      quantity: 1,
      detail,
    });
    const ancillaries = [seat('slot_c', '14C'), seat('tp_9', '14B'), seat('1', '14A')];
    const itinerary = itineraryOf({ slots, ancillaries });
    const before = snapshot(itinerary);
    const { data } = toFlightOrderRequest(itinerary, {
      travelers,
      contact: { email: 'lead@example.com' },
      remarks: [
        { text: 'WCHR', airlineCode: 'AI', passengerId: 'slot_b' },
        { text: 'FAMILY', travelerIds: ['tp_9', 'slot_d', '3'] },
      ],
    });
    expect(data.travelers.map((t) => [t.id, t.name.firstName])).toEqual([
      ['1', 'Arjun'],
      ['2', 'Priya'],
      ['3', 'Ira'],
      ['4', 'Vir'],
    ]);
    // a slot id, an SDK traveler id and a wire id each reach their traveler pricing
    const seats = data.flightOffers[0].travelerPricings.map((tp) => [
      tp.travelerId,
      tp.fareDetailsBySegment[0].additionalServices?.chargeableSeat?.number,
    ]);
    expect(seats).toEqual([
      ['1', '14A'],
      ['2', '14B'],
      ['3', '14C'],
      ['4', undefined],
    ]);
    expect(data.remarks.airline[0].travelerIds).toEqual(['2']);
    expect(data.remarks.general[0].travelerIds).toEqual(['2', '4', '3']);
    expect(snapshot(itinerary)).toBe(before);
  });

  it('keeps a bag as it was priced when the catalogue it was chosen from is passed along', () => {
    // one unit of bag option 1 is two pieces of 23 KG, bookable for traveler 1
    const bag = { id: '1', quantity: 2, weight: 23, weightUnit: 'KG' };
    const priced = copy(PRICED);
    for (const tp of priced.travelerPricings) {
      for (const detail of tp.fareDetailsBySegment) {
        if (tp.travelerId === '1') detail.additionalServices = { chargeableCheckedBags: bag };
        else delete detail.additionalServices;
      }
    }
    const offer = fromFlightOffer(priced, { sessionId: 's1' });
    const services = fromBags(
      {
        1: {
          ...bag,
          id: undefined,
          name: 'CHECKED_BAG',
          price: { amount: '3000.00', currencyCode: 'INR' },
          segmentIds: ['2', '11'],
          travelerIds: ['1'],
        },
      },
      { rawOffers: [priced], sessionId: 's1' }
    );
    const selection = { id: 'a', serviceId: '1', type: 'baggage', passengerId: '1', quantity: 1 };
    const book = (ancillaries, options) =>
      toFlightOrderRequest({ offers: [offer], ancillaries }, { travelers: TRAVELERS, ...options })
        .data.flightOffers;
    // the selected unit is what the priced object carries: it is booked verbatim
    expect(book([selection], { services })).toEqual([priced]);
    expect(book([selection], { catalog: { services } })).toEqual([priced]);
    // two units are four pieces, with the weight Amadeus priced
    const [doubled] = book([{ ...selection, quantity: 2 }], { services });
    expect(
      doubled.travelerPricings[0].fareDetailsBySegment.map((d) => d.additionalServices)
    ).toEqual([
      { chargeableCheckedBags: { id: '1', quantity: 4, weight: 23, weightUnit: 'KG' } },
      { chargeableCheckedBags: { id: '1', quantity: 4, weight: 23, weightUnit: 'KG' } },
    ]);
    expect(doubled.travelerPricings[1].fareDetailsBySegment[0].additionalServices).toBeUndefined();
    // a catalogue read under another session still names the bag: the selection is not lost over it
    const elsewhere = services.map((service) => ({
      ...service,
      meta: { ...service.meta, sdkOfferId: 'cart-7:1' },
    }));
    expect(book([selection], { services: elsewhere })).toEqual([priced]);
  });

  it('recognises a seat the priced offer carries in either spelling', () => {
    const seat = {
      id: 'sel_seat',
      serviceId: 'seat_12a',
      type: 'seat',
      passengerId: '2',
      segmentId: 's1:1:2',
      quantity: 1,
      detail: '12a',
    };
    for (const services of [
      { chargeableSeatNumber: '12A' },
      { chargeableSeat: { id: 'seat_12a', number: '12A' } },
    ]) {
      const priced = copy(PRICED);
      for (const tp of priced.travelerPricings) {
        for (const detail of tp.fareDetailsBySegment) delete detail.additionalServices;
      }
      priced.travelerPricings[1].fareDetailsBySegment[0].additionalServices = services;
      const offer = fromFlightOffer(priced, { sessionId: 's1' });
      const { data } = toFlightOrderRequest(
        { offers: [offer], ancillaries: [seat] },
        { travelers: TRAVELERS }
      );
      // already priced with that seat: the priced object goes out untouched
      expect(data.flightOffers).toEqual([priced]);
      // another seat replaces it
      const moved = toFlightOrderRequest(
        { offers: [offer], ancillaries: [{ ...seat, detail: '15F' }] },
        { travelers: TRAVELERS }
      ).data.flightOffers[0];
      expect(moved.travelerPricings[1].fareDetailsBySegment[0].additionalServices).toEqual({
        chargeableSeat: { id: 'seat_12a', number: '15F' },
      });
    }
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
    // … nor does a 3-D Secure proof
    const proof = {
      method: 'cash',
      paymentOperationContext: { threeDomainSecure: { cavv: 'AAA=' } },
    };
    expect(issueOf(() => build({ formOfPayments: ['cash', proof] }))).toMatchObject({
      path: 'formOfPayments[1].creditCard',
      code: 'card_not_allowed',
    });
    // what the customer selected is booked or refused, never quietly left behind
    const seat = { id: 'x', serviceId: 'seat', type: 'seat', quantity: 1, detail: '12A' };
    const meal = { id: 'm', serviceId: 'veg', type: 'meal', passengerId: '1', quantity: 1 };
    const refused = (selection) =>
      issueOf(() => build({}, itineraryOf({ ancillaries: [meal, null, selection] })));
    // … for a passenger the offers do not price
    expect(refused({ ...seat, passengerId: '9', segmentId: 's1:1:2' })).toMatchObject({
      path: 'ancillaries[2]',
      code: 'not_found',
    });
    // … on a segment the offers do not fly
    expect(refused({ ...seat, passengerId: '1', segmentId: 's1:1:99' })).toMatchObject({
      path: 'ancillaries[2]',
      code: 'not_found',
    });
    // … a seat for a lap infant, or one that names neither a seat number nor a seat product
    expect(refused({ ...seat, passengerId: '4', segmentId: 's1:1:2' }).code).toBe('not_found');
    const vague = { ...seat, passengerId: '1', segmentId: 's1:1:2', detail: 'window' };
    delete vague.serviceId;
    expect(refused(vague).code).toBe('not_found');
    // an empty or blank service id is no seat product either: `chargeableSeat { id: '' }` books nothing
    for (const serviceId of ['', '   ', 's1:', {}, true, NaN]) {
      expect(refused({ ...vague, serviceId })).toMatchObject({
        path: 'ancillaries[2]',
        code: 'not_found',
      });
      expect(refused({ ...vague, serviceId, detail: undefined }).code).toBe('not_found');
    }
    // … while the same selection with a seat number is placed, without an empty id
    const numbered = build(
      {},
      itineraryOf({ ancillaries: [{ ...vague, serviceId: '', detail: '12A' }] })
    ).data.flightOffers[0];
    expect(
      numbered.travelerPricings[0].fareDetailsBySegment.map((d) => d.additionalServices)
    ).toContainEqual({ chargeableSeat: { number: '12A' } });
    // kinds Amadeus has no field for are the OTA's business: skipped, not refused
    expect(build({}, itineraryOf({ ancillaries: [meal] })).data.flightOffers).toEqual([PRICED]);
    // a payment is never quietly left off the order
    expect(issueOf(() => build({ formOfPayments: new Array(7).fill('cash') }))).toMatchObject({
      path: 'formOfPayments',
      code: 'too_many',
      params: { max: 6, actual: 7 },
    });
    expect(build({ formOfPayments: new Array(6).fill('cash') }).data.formOfPayments).toHaveLength(
      6
    );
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

  it('reads a delay in any spelling of whole days and never sends a fraction or a negative', () => {
    const delayOf = (ticketingAgreement, extra = {}) =>
      toHoldAgreement({ onExpiry: 'drop', ticketingAgreement, ...extra }, NOW)?.delay;
    expect(delayOf({ option: 'delay_to_cancel', delayDays: 4 })).toBe('4D');
    expect(delayOf({ option: 'delay_to_cancel', delayDays: '4' })).toBe('4D');
    expect(delayOf({ option: 'delay_to_cancel', delayDays: 2.9 })).toBe('2D');
    expect(delayOf({ option: 'DELAY_TO_CANCEL', delay: '2d' })).toBe('2D');
    expect(delayOf({ option: 'DELAY_TO_CANCEL', delay: 'P5D' })).toBe('5D');
    expect(delayOf({ option: 'DELAY_TO_CANCEL', delayDays: 0 })).toBe('1D');
    // a negative or unreadable delay is no delay: the hold deadline decides
    const until = { holdUntil: '2026-10-20T10:00:00Z' };
    expect(delayOf({ option: 'DELAY_TO_CANCEL', delayDays: -3 }, until)).toBe('2D');
    expect(delayOf({ option: 'DELAY_TO_CANCEL', delay: 'soon' }, until)).toBe('2D');
    expect(delayOf({ option: 'DELAY_TO_CANCEL', delay: 'PT5H' })).toBeUndefined();
    // a deadline that has already passed still asks for the shortest hold Amadeus knows
    expect(delayOf(undefined, { holdUntil: '2026-10-01T00:00:00Z' })).toBe('1D');
  });
});

describe('fromTicketingAgreement', () => {
  it('derives holdExpiresAt and onExpiry from the created and held orders', () => {
    expect(HOLD_AT).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000$/);
    expect(fromTicketingAgreement(createdFx.data.ticketingAgreement, OFFICE_TZ)).toEqual({
      option: 'delay_to_cancel',
      delayDays: 1,
      onExpiry: 'drop',
      holdExpiresAt: `${HOLD_AT}${IST}`,
    });
    expect(fromTicketingAgreement(heldFx.data.ticketingAgreement, OFFICE_TZ)).toEqual({
      option: 'delay_to_queue',
      delayDays: 3,
      onExpiry: 'queue',
      holdExpiresAt: `${HELD_UNTIL}${IST}`,
    });
  });

  it('keeps the wall clock and flags localTimeOnly when the office zone is unknown', () => {
    expect(fromTicketingAgreement(heldFx.data.ticketingAgreement)).toEqual({
      option: 'delay_to_queue',
      delayDays: 3,
      onExpiry: 'queue',
      holdExpiresAt: HELD_UNTIL,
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
    // month and year roll over on the calendar, not on a clock
    const yearEnd = fromTicketingAgreement({ option: 'DELAY_TO_CANCEL', delay: 'P2D' }, 'UTC', {
      createdAt: '2027-12-30T23:59:00.000',
    });
    expect(yearEnd).toMatchObject({ delayDays: 2, holdExpiresAt: '2028-01-01T00:00:00+00:00' });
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

  it('refuses a single entry it cannot place instead of dropping it, naming the entry', () => {
    const issueOf = (changes, context) => {
      try {
        toPatchRequest(changes, context);
      } catch (e) {
        expect(e).toBeInstanceOf(ValidationError);
        return e.issues[0];
      }
      throw new Error('expected a ValidationError');
    };
    const good = { passengerId: '1', segmentId: '2', seatNumber: '12A' };
    // one good seat does not excuse the others
    expect(
      issueOf({ seats: [good, { passengerId: '2', segmentId: '99', detail: '12B' }] }, booking)
    ).toMatchObject({ path: 'seats[1]', code: 'not_found' });
    expect(
      issueOf({ seats: [good, { passengerId: '9', segmentId: '2', detail: '12B' }] }, booking)
    ).toMatchObject({ path: 'seats[1]', code: 'not_found' });
    // a seat without a seat number, a kind Amadeus has no field for: nothing would be booked
    expect(
      issueOf({ seats: [good, { passengerId: '2', segmentId: '2', detail: 'window' }] }, booking)
    ).toMatchObject({ path: 'seats[1]', code: 'not_found' });
    // … and an empty service id does not turn that into a seat product
    const blank = { passengerId: '2', segmentId: '2', detail: 'window', serviceId: '' };
    expect(issueOf({ seats: [good, blank] }, booking)).toMatchObject({
      path: 'seats[1]',
      code: 'not_found',
    });
    expect(
      issueOf({ seats: [good], otherServices: [{ type: 'lounge', passengerId: '1' }] }, booking)
    ).toMatchObject({ path: 'otherServices[0]', code: 'not_found' });
    // without the order the entry that lacks its passenger or segment is named too
    expect(issueOf({ seats: [good, { segmentId: '2', detail: '1A' }] })).toMatchObject({
      path: 'seats[1].passengerId',
      code: 'required',
    });
    expect(issueOf({ bags: [{ passengerId: '1', quantity: 1 }] })).toMatchObject({
      path: 'bags[0].segmentId',
      code: 'required',
    });
    // `seatNumber` (as `ancillaries.seats.select` spells it) works like `detail`
    expect(
      toPatchRequest({ seats: [good] }, booking).data.flightOffers[0].travelerPricings
    ).toEqual([
      {
        travelerId: '1',
        fareOption: 'STANDARD',
        travelerType: 'ADULT',
        fareDetailsBySegment: [
          { segmentId: '2', additionalServices: { chargeableSeat: { number: '12A' } } },
        ],
      },
    ]);
  });

  it('accepts a bare service name, sends only order genders and never two INVOICE contacts', () => {
    // a service by name: every traveler, every segment of the order
    const { flightOffers } = toPatchRequest({ otherServices: ['fast_track'] }, booking).data;
    expect(flightOffers[0].travelerPricings.map((tp) => tp.travelerId)).toEqual([
      '1',
      '2',
      '3',
      '4',
    ]);
    for (const tp of flightOffers[0].travelerPricings) {
      expect(tp.fareDetailsBySegment).toEqual([
        { segmentId: '2', additionalServices: { otherServices: ['FAST_TRACK'] } },
        { segmentId: '11', additionalServices: { otherServices: ['FAST_TRACK'] } },
      ]);
    }
    // without the order a bare name says neither who nor where
    expect(() => toPatchRequest({ otherServices: ['fast_track'] })).toThrow(ValidationError);

    const gender = (fields) =>
      toPatchRequest({ name: { passengerId: '1', fields } }).data.travelers?.[0].gender;
    expect(gender({ gender: 'f' })).toBe('FEMALE');
    expect(gender({ gender: 'X' })).toBe('UNSPECIFIED');
    expect(gender({ gender: 'x', genderDetail: 'Undisclosed' })).toBe('UNDISCLOSED');
    expect(gender({ gender: 'undisclosed' })).toBe('UNDISCLOSED');
    // not a value of StakeholderGender: nothing to correct
    expect(toPatchRequest({ name: { passengerId: '1', gender: 'robot' } })).toEqual({
      data: { type: 'flight-order' },
    });

    const gst = { number: '07AAAAA0000A1Z5', company: 'New Co' };
    const { contacts } = toPatchRequest({
      contact: { email: 'accounts@new.example', purpose: 'invoice', gst },
    }).data;
    expect(contacts).toEqual([
      { purpose: 'INVOICE', companyName: 'New Co', emailAddress: 'accounts@new.example' },
    ]);

    const { general } = toPatchRequest({
      remarks: [
        { text: 'TOUR', subType: 'tour code', category: ' z ' },
        { text: 'X', category: 'ZZ' },
      ],
    }).data.remarks;
    expect(general).toEqual([
      { subType: 'TOUR_CODE', category: 'Z', text: 'TOUR' },
      { subType: 'GENERAL_MISCELLANEOUS', text: 'X' },
    ]);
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

    // an agency wallet keeps its reporting data (as copies), never its read-only card details
    const reportingData = [{ name: 'COSTCENTER', value: 'CC-42' }];
    const wallet = toIssuanceRequest({
      b2bWallet: { cardUsageName: 'TRIP 42', reportingData, flightOfferIds: ['ord:1', 'ord:1'] },
    });
    expect(wallet).toEqual({
      data: {
        formOfPayments: [
          { b2bWallet: { cardUsageName: 'TRIP 42', reportingData, flightOfferIds: ['1'] } },
        ],
      },
    });
    expect(wallet.data.formOfPayments[0].b2bWallet.reportingData[0]).not.toBe(reportingData[0]);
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
    // the 3-D Secure proof of a card payment is server-side material as well
    expect(() =>
      toIssuanceRequest({
        method: 'account',
        paymentOperationContext: { threeDomainSecure: { authenticationValue: 'AAA=' } },
      })
    ).toThrow(ValidationError);
  });

  it('refuses more forms of payment than an order can hold rather than dropping some', () => {
    expect(toIssuanceRequest(new Array(6).fill('cash')).data.formOfPayments).toHaveLength(6);
    let issue;
    try {
      toIssuanceRequest(new Array(7).fill('cash'));
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      [issue] = e.issues;
    }
    expect(issue).toMatchObject({
      path: 'formOfPayments',
      code: 'too_many',
      params: { max: 6, actual: 7 },
    });
    // blank entries are not payments
    expect(toIssuanceRequest(['', '  ', null])).toBeUndefined();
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
        createdAt: `${CREATED_AT}${IST}`,
      },
      {
        reference: 'H7K2PQ',
        system: 'AI',
        offerId: `${ORDER_ID}:1`,
        createdAt: `${CREATED_AT}${IST}`,
      },
    ]);
    expect(booking.createdAt).toBe(`${CREATED_AT}${IST}`);
    expect(booking.source).toBe('GDS');
  });

  it('derives the status, the hold deadline and the payment summary', () => {
    expect(booking.status).toBe('on_hold');
    expect(booking.holdExpiresAt).toBe(`${HOLD_AT}${IST}`);
    expect(booking.payment).toEqual({
      total: TOTAL,
      paid: INR('0.00'),
      due: TOTAL,
      methods: [{ type: 'cash', amount: TOTAL }],
      dueBy: `${HOLD_AT}${IST}`,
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
    // the hold has lapsed once the office is past its local midnight
    const late = { officeTz: OFFICE_TZ, now: instant(HOLD_AT, IST, 1) };
    expect(fromFlightOrder(createdFx, late).status).toBe('expired');
    expect(fromFlightOrder(createdFx, { ...late, now: instant(HOLD_AT, IST, -1) }).status).toBe(
      'on_hold'
    );
  });

  it('owes nothing on a booking nobody travels on, and takes the facade status in any spelling', () => {
    // expired hold: the money is no longer due and there is no deadline to pay by
    const expired = fromFlightOrder(createdFx, {
      officeTz: OFFICE_TZ,
      now: instant(HOLD_AT, IST, 1),
    });
    expect(expired.status).toBe('expired');
    expect(expired.payment).toEqual({
      total: TOTAL,
      paid: INR('0.00'),
      due: INR('0.00'),
      methods: [{ type: 'cash', amount: TOTAL }],
    });
    expect(expired.holdExpiresAt).toBe(`${HOLD_AT}${IST}`);
    for (const status of ['cancelled', 'refunded', 'failed']) {
      const dead = fromFlightOrder(createdFx, { status });
      expect(dead.payment.due).toEqual(INR('0.00'));
      expect(dead.payment.dueBy).toBeUndefined();
    }
    // the facade knows the tickets before Amadeus lists them
    const ticketed = fromFlightOrder(createdFx, { status: 'TICKETED' });
    expect(ticketed.status).toBe('ticketed');
    expect(ticketed.payment).toMatchObject({ paid: TOTAL, due: INR('0.00') });
    expect(ticketed.payment.dueBy).toBeUndefined();
  });

  it('keeps office stamps as wall-clock times when the office zone is unknown', () => {
    const local = fromFlightOrder(createdFx);
    expect(CREATED_AT).not.toMatch(/(Z|[+-]\d{2}:?\d{2})$/);
    expect(local.createdAt).toBe(CREATED_AT);
    expect(local.holdExpiresAt).toBe(HOLD_AT);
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
      dob: createdFx.data.travelers[3].dateOfBirth,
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
      departureAt: OUT_SEG.departure.at,
      arrivalAt: OUT_SEG.arrival.at,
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
    expect(segment.departureAt).toBe(`${OUT_SEG.departure.at}${IST}`);
    expect(segment.arrivalAt).toBe(`${OUT_SEG.arrival.at}${IST}`);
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
    expect(booking.createdAt).toBe(`${HELD_CREATED_AT}${IST}`);
    expect(booking.holdExpiresAt).toBe(`${HELD_UNTIL}${IST}`);
    expect(booking.payment.dueBy).toBe(`${HELD_UNTIL}${IST}`);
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
    expect(instant(HELD_UNTIL, IST)).toMatch(/T18:30:00\.000Z$/);
    expect(at(instant(HELD_UNTIL, IST, -1), OFFICE_TZ)).toBe('on_hold');
    expect(at(instant(HELD_UNTIL, IST, 1), OFFICE_TZ)).toBe('expired');
    expect(at(Date.parse(instant(HELD_UNTIL, IST, 1)), OFFICE_TZ)).toBe('expired');
    // zone unknown: expired only once midnight has passed in every time zone (UTC−12 is the last)
    expect(at(instant(HELD_UNTIL, IST, 1))).toBe('on_hold');
    expect(at(instant(HELD_UNTIL, 'Z', 12 * 60 - 1))).toBe('on_hold');
    expect(at(instant(HELD_UNTIL, 'Z', 12 * 60 + 1))).toBe('expired');
  });

  it('falls back to the DELAYED automated process when the agreement gives no deadline', () => {
    const order = orderWith(heldFx, { ticketingAgreement: { option: 'CONFIRM' } });
    const confirmed = fromFlightOrder({ data: order }, { officeTz: OFFICE_TZ });
    expect(confirmed.status).toBe('confirmed');
    // creation date + 3D, at local midnight
    expect(order.automatedProcess[0]).toMatchObject({ code: 'DELAYED', delay: '3D' });
    expect(confirmed.holdExpiresAt).toBe(`${plusDays(HELD_CREATED_AT, 3)}T00:00:00${IST}`);

    order.automatedProcess[0].dateTime = '2026-10-20T12:00:00Z';
    expect(fromFlightOrder({ data: order }).holdExpiresAt).toBe('2026-10-20T12:00:00Z');
  });

  it('prefers a deadline Amadeus states over one worked out from a delay', () => {
    // the agreement only gives a delay; the automated process knows the exact time
    const order = orderWith(heldFx, {
      ticketingAgreement: { option: 'DELAY_TO_QUEUE', delay: '3D' },
    });
    const derived = `${plusDays(HELD_CREATED_AT, 3)}T00:00:00`;
    expect(fromFlightOrder({ data: order }).holdExpiresAt).toBe(derived);
    order.automatedProcess[0].dateTime = `${plusDays(HELD_CREATED_AT, 2)}T18:00:00`;
    const stated = fromFlightOrder({ data: order }, { officeTz: OFFICE_TZ });
    expect(stated.holdExpiresAt).toBe(`${plusDays(HELD_CREATED_AT, 2)}T18:00:00${IST}`);
    expect(stated.payment.dueBy).toBe(stated.holdExpiresAt);
    // and the agreement's own dateTime over both
    order.ticketingAgreement.dateTime = plusDays(HELD_CREATED_AT, 1);
    expect(fromFlightOrder({ data: order }, { officeTz: OFFICE_TZ }).holdExpiresAt).toBe(
      `${plusDays(HELD_CREATED_AT, 1)}T00:00:00${IST}`
    );
    // the expiry check follows the same deadline
    const status = (now) => deriveStatus(order, { now, officeTz: OFFICE_TZ });
    const deadline = `${plusDays(HELD_CREATED_AT, 1)}T00:00:00`;
    expect(status(instant(deadline, IST, -1))).toBe('on_hold');
    expect(status(instant(deadline, IST, 1))).toBe('expired');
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

  it('reads a booked seat in the only spelling the by-reference API has (chargeableSeatNumber)', () => {
    const envelope = copy(byReferenceFx);
    const [order] = envelope.data;
    order.flightOffers[0].travelerPricings[1].fareDetailsBySegment[1].additionalServices = {
      chargeableSeatNumber: '33d',
    };
    const seats = fromFlightOrder(envelope).itinerary.ancillaries.filter((a) => a.type === 'seat');
    expect(seats).toEqual([
      {
        id: `${ORDER_ID}:1:11:2:seat`,
        serviceId: 'seat',
        type: 'seat',
        segmentId: `${ORDER_ID}:1:11`,
        quantity: 1,
        price: INR('0.00'),
        passengerId: '2',
        detail: '33D',
      },
    ]);
  });

  it('counts a bag in catalogue units and lists different quantities separately', () => {
    // option 1 is sold as two pieces for 3000: four pieces on the wire are two units
    const included = {
      bags: {
        1: {
          ...heldFx.included.bags['1'],
          quantity: 2,
          price: { amount: '3000.00', currencyCode: 'INR' },
        },
      },
    };
    const order = copy(heldFx.data);
    const [first, second] = order.flightOffers[0].travelerPricings[0].fareDetailsBySegment;
    first.additionalServices = { chargeableCheckedBags: { id: '1', quantity: 4, weight: 23 } };
    second.additionalServices = { chargeableCheckedBags: { id: '1', quantity: 4, weight: 23 } };
    const mine = (data) =>
      fromFlightOrder({ data, included }).itinerary.ancillaries.filter(
        (a) => a.passengerId === '1'
      );
    expect(mine(order)).toEqual([
      {
        id: `${HELD_ID}:1:baggage:1:1:all`,
        serviceId: '1',
        type: 'baggage',
        quantity: 2,
        price: INR('6000.00'),
        passengerId: '1',
        detail: '4 × 23 KG',
      },
    ]);
    // three pieces are no whole number of units: the pieces are reported as they are
    first.additionalServices.chargeableCheckedBags.quantity = 3;
    second.additionalServices.chargeableCheckedBags.quantity = 3;
    expect(mine(order)[0]).toMatchObject({ quantity: 3, price: INR('9000.00') });
    // another quantity on the way back is another selection, with an id of its own
    second.additionalServices.chargeableCheckedBags.quantity = 2;
    const split = mine(order);
    expect(split.map((a) => [a.id, a.quantity, a.segmentId, a.price.amount])).toEqual([
      [`${HELD_ID}:1:baggage:1:1:all`, 3, `${HELD_ID}:1:2`, '9000.00'],
      [`${HELD_ID}:1:baggage:1:1:all:11`, 1, `${HELD_ID}:1:11`, '3000.00'],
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

  it('drops the 3-D Secure proof of a card and masks agency virtual cards (C-29)', () => {
    const order = copy(ticketedFx.data);
    order.formOfPayments = [
      {
        creditCard: {
          brand: 'VISA',
          number: 'XXXXXXXXXXXX1111',
          paymentOperationContext: {
            threeDomainSecure: { cavv: 'AAABBBCCC=', authenticationValue: 'ZZZ999=' },
          },
        },
      },
      {
        b2bWallet: {
          cardId: '77',
          virtualCreditCardDetails: {
            brand: 'VISA',
            number: '4000 0000 0000 4242',
            amount: '10.00',
          },
        },
      },
    ];
    const before = snapshot(order);
    const carded = fromFlightOrder({ data: order });
    const serialised = JSON.stringify(carded);
    for (const secret of [
      'AAABBBCCC=',
      'ZZZ999=',
      'paymentOperationContext',
      '4000 0000',
      '400000',
    ]) {
      expect(serialised).not.toContain(secret);
    }
    expect(carded.raw.formOfPayments).toEqual([
      { creditCard: { brand: 'VISA', number: 'XXXXXXXXXXXX1111' } },
      {
        b2bWallet: {
          cardId: '77',
          virtualCreditCardDetails: { brand: 'VISA', number: 'XXXXXXXXXXXX4242', amount: '10.00' },
        },
      },
    ]);
    expect(carded.payment.methods).toEqual([
      { type: 'card', last4: '1111', brand: 'visa' },
      { type: 'ota_wallet', last4: '4242' },
    ]);
    expect(snapshot(order)).toBe(before);
  });

  it('shows nothing paid and nothing due once every ticket is refunded', () => {
    const order = copy(ticketedFx.data);
    for (const ticket of order.tickets) ticket.documentStatus = 'REFUNDED';
    const refunded = fromFlightOrder({ data: order }, { officeTz: OFFICE_TZ });
    expect(refunded.status).toBe('refunded');
    expect(refunded.payment).toEqual({
      total: TOTAL,
      paid: INR('0.00'),
      due: INR('0.00'),
      methods: [{ type: 'cash', amount: TOTAL }],
    });
    expect(refunded.documents.map((d) => d.available)).toEqual([false, false, false, false]);
    // segments cancelled with the tickets still open: paid, not flown, nothing more to pay
    const grounded = fromFlightOrder({
      data: withSegments(() => ({ bookingStatus: 'CANCELLED' })),
    });
    expect(grounded.status).toBe('cancelled');
    expect(grounded.payment).toMatchObject({ paid: TOTAL, due: INR('0.00') });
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

  it('never leaves an offer out of the total because only some offers were billed', () => {
    const order = splitOrder();
    delete order.tickets;
    // offer 1 billed in USD, offer 2 not billed at all: the two figures do not add up
    order.flightOffers[0].billedPrice = { currency: 'USD', grandTotal: '190.10' };
    const booking = fromFlightOrder({ data: order });
    // the priced totals do: 16000.00 + 16017.54
    expect(booking.payment.total).toEqual(TOTAL);
    expect(booking.payment.due).toEqual(TOTAL);
    expect(booking.payment.methods).toEqual([
      { type: 'cash', amount: INR('16000.00') },
      { type: 'account', amount: INR('16017.54') },
    ]);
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

describe('fromFlightOrder — multi-city and one-way orders', () => {
  /** The ticketed round trip with a third itinerary of two segments (DEL → BLR → COK). */
  function multiCity() {
    const order = copy(ticketedFx.data);
    const [offer] = order.flightOffers;
    const leg = (id, from, departs, to, arrives) => ({
      ...copy(BACK_SEG),
      id,
      departure: { iataCode: from, at: departs },
      arrival: { iataCode: to, at: arrives },
    });
    const later = plusDays(BACK_SEG.arrival.at, 4);
    offer.itineraries.push({
      duration: 'PT5H5M',
      segments: [
        leg('21', 'DEL', `${later}T08:00:00`, 'BLR', `${later}T10:45:00`),
        leg('22', 'BLR', `${later}T12:00:00`, 'COK', `${later}T13:05:00`),
      ],
    });
    for (const tp of offer.travelerPricings) {
      const [, last] = tp.fareDetailsBySegment;
      tp.fareDetailsBySegment.push(
        { ...copy(last), segmentId: '21' },
        { ...copy(last), segmentId: '22' }
      );
    }
    return { order, later };
  }

  it('keeps three slices apart: ids, tickets, change rules and the next flight', () => {
    const { order, later } = multiCity();
    const partial = fromFlightOrder({ data: order });
    // the tickets of the fixture cover the first two flights only
    expect(partial.status).toBe('partially_ticketed');
    const [offer] = partial.itinerary.offers;
    expect(offer.slices.map((slice) => [slice.id, slice.stops, slice.segments.length])).toEqual([
      [`${ORDER_ID}:1:0`, 0, 1],
      [`${ORDER_ID}:1:1`, 0, 1],
      [`${ORDER_ID}:1:2`, 1, 2],
    ]);
    // the fare rules name segments 2 and 11: the third slice cannot be changed
    expect(
      fromRebookRules(partial).slices.map((slice) => [slice.sliceId, slice.changeable])
    ).toEqual([
      [`${ORDER_ID}:1:0`, true],
      [`${ORDER_ID}:1:1`, true],
      [`${ORDER_ID}:1:2`, false],
    ]);
    // a bag booked on every segment is one selection for the whole trip
    expect(
      partial.itinerary.ancillaries.map((a) => [a.id, a.passengerId, a.segmentId, a.sliceId])
    ).toEqual(
      ['1', '2', '3'].map((passengerId) => [
        `${ORDER_ID}:1:baggage:1:${passengerId}:all`,
        passengerId,
        undefined,
        undefined,
      ])
    );

    for (const ticket of order.tickets) ticket.segmentIds = ['2', '11', '21', '22'];
    const full = fromFlightOrder({ data: order });
    expect(full.status).toBe('ticketed');
    expect(full.tickets[0].segmentIds).toEqual(
      ['2', '11', '21', '22'].map((id) => `${ORDER_ID}:1:${id}`)
    );
    // between the second and the third slice: the connection of the third slice is next
    const between = toTrip(full, instant(`${later}T00:00:00`, 'Z', -24 * 60));
    expect(between.phase).toBe('upcoming');
    expect(between.nextSegment.id).toBe(`${ORDER_ID}:1:21`);
    expect(between.flightStatuses.map((f) => f.segmentId)).toEqual(full.tickets[0].segmentIds);
    // once the first leg of the connection has certainly landed, its second leg is
    const midway = toTrip(full, instant(`${later}T10:45:00`, 'Z', 12 * 60 + 1));
    expect(midway.nextSegment.id).toBe(`${ORDER_ID}:1:22`);
  });

  it('locates a bag on the slice it is booked for when it does not cover the whole trip', () => {
    const { order } = multiCity();
    for (const tp of order.flightOffers[0].travelerPricings) {
      tp.fareDetailsBySegment.forEach((detail, index) => {
        if (index < 2 || tp.travelerId !== '1') delete detail.additionalServices;
      });
    }
    // traveler 1 carries the bag on the two segments of the third slice only
    expect(fromFlightOrder({ data: order }).itinerary.ancillaries).toEqual([
      {
        id: `${ORDER_ID}:1:baggage:1:1:all`,
        serviceId: '1',
        type: 'baggage',
        quantity: 1,
        price: INR('0.00'),
        passengerId: '1',
        detail: '10 KG',
        sliceId: `${ORDER_ID}:1:2`,
      },
    ]);
  });

  it('reads a one-way order: one slice, one ticket coupon each', () => {
    const order = copy(ticketedFx.data);
    const [offer] = order.flightOffers;
    offer.itineraries.pop();
    for (const tp of offer.travelerPricings) tp.fareDetailsBySegment.pop();
    for (const ticket of order.tickets) ticket.segmentIds = ['2'];
    const oneWay = fromFlightOrder({ data: order });
    expect(oneWay.status).toBe('ticketed');
    expect(oneWay.itinerary.offers[0].slices.map((slice) => slice.id)).toEqual([`${ORDER_ID}:1:0`]);
    expect(oneWay.itinerary.ancillaries.map((a) => a.segmentId)).toEqual(
      ['1', '2', '3'].map(() => `${ORDER_ID}:1:2`)
    );
    expect(fromRebookRules(oneWay).slices.map((slice) => slice.sliceId)).toEqual([
      `${ORDER_ID}:1:0`,
    ]);
    const trip = toTrip(oneWay, instant(OUT_SEG.arrival.at, 'Z', 12 * 60 + 1));
    expect(trip.phase).toBe('past');
    expect(trip.nextSegment).toBeUndefined();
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
    // a refund cancels the itinerary as well: still a refund, not a mere cancellation
    const cancelSegments = (order) => {
      for (const itinerary of order.flightOffers[0].itineraries) {
        for (const segment of itinerary.segments) segment.bookingStatus = 'CANCELLED';
      }
      return order;
    };
    expect(deriveStatus(cancelSegments(all('REFUNDED')))).toBe('refunded');
    expect(deriveStatus(cancelSegments(copy(mixed)))).toBe('refunded');
    expect(deriveStatus(cancelSegments(all('VOID')))).toBe('cancelled');
    expect(deriveStatus(cancelSegments(all('ISSUED')))).toBe('cancelled');
    // exchanged originals next to the new tickets do not make the order partial
    const exchanged = copy(ticketed);
    exchanged.tickets.push(
      ...ticketed.tickets.map((t) => ({
        ...t,
        documentNumber: `${t.documentNumber}X`,
        documentStatus: 'EXCHANGED',
      }))
    );
    expect(deriveStatus(exchanged)).toBe('ticketed');
    // … and when the new tickets are refunded, the exchanged ones do not hide the refund
    for (const ticket of exchanged.tickets) {
      if (ticket.documentStatus === 'ISSUED') ticket.documentStatus = 'REFUNDED';
    }
    expect(deriveStatus(exchanged)).toBe('refunded');
    // exchanged documents alone are no refund and no cancellation
    const onlyExchanged = all('EXCHANGED');
    expect(deriveStatus(onlyExchanged)).toBe(deriveStatus(orderWith(ticketedFx, { tickets: [] })));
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
    // wire spelling of the kinds works as well
    expect(fromTickets(documents, { types: ['EMD', 'Pticket'] }).map((t) => t.type)).toEqual([
      'emd',
      'pticket',
    ]);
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
      { reference: 'Q8ZX4M', system: 'GDS', offerId: '1', createdAt: CREATED_AT },
      { reference: 'H7K2PQ', system: 'AI', offerId: '1', createdAt: CREATED_AT },
    ]);
    expect(raw.records[0].raw).toBe(associatedRecords[0]);

    const offers = flightOffers.map((fo) => fromFlightOffer(fo, { sessionId: 'ord' }));
    const scoped = fromAssociatedRecords(associatedRecords, offers, { officeTz: OFFICE_TZ });
    expect(scoped.records.map((r) => [r.offerId, r.createdAt])).toEqual([
      ['ord:1', `${CREATED_AT}${IST}`],
      ['ord:1', `${CREATED_AT}${IST}`],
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

  it('reads a bare booking shell (raw order only) under the order id', () => {
    const shell = { id: 'bk_1', raw: ticketedFx.data };
    expect(strip(fromRebookRules(shell))).toEqual(expected);
    expect(fromRefundPreview(shell).bookingId).toBe(ORDER_ID);
  });

  it('names the slices as the booking does, whatever scope the booking was read under', () => {
    const trip = fromFlightOrder(ticketedFx, { sessionId: 'trip1' });
    const sliceIds = trip.itinerary.offers[0].slices.map((slice) => slice.id);
    expect(sliceIds).toEqual(['trip1:1:0', 'trip1:1:1']);
    expect(fromRebookRules(trip).slices.map((slice) => slice.sliceId)).toEqual(sliceIds);
    // an Offer brings its own id: no context needed
    const [converted] = trip.itinerary.offers;
    expect(fromRebookRules(converted).slices.map((slice) => slice.sliceId)).toEqual(sliceIds);
    expect(fromRebookRules([converted]).slices.map((slice) => slice.sliceId)).toEqual(sliceIds);
    expect(
      fromRebookRules(converted.raw.fareRules, { offer: converted }).slices.map((s) => s.sliceId)
    ).toEqual(sliceIds);
    // the quote of the same booking still belongs to the order
    expect(fromRefundPreview(trip)).toMatchObject({
      id: `${ORDER_ID}:cancel`,
      bookingId: ORDER_ID,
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
  /** Paise of a two-decimal amount string and back: exact, like the adapter (never a float). */
  const paise = (amount) => {
    expect(amount).toMatch(/^\d+\.\d{2}$/);
    return BigInt(amount.replace('.', ''));
  };
  const rupees = (minor) => {
    const text = String(minor).padStart(3, '0');
    return INR(`${text.slice(0, -2)}.${text.slice(-2)}`);
  };
  const price = (amount) => ({ amount, currencyCode: 'INR' });

  it('turns the refunding preview of the ticketed order into a cancel quote', () => {
    const { refundingPreview: preview } = ticketedFx.data.flightOffers[0].fareRules.rules.find(
      (rule) => rule.refundingPreview
    );
    const figure = (field) => INR(preview[field].amount);
    // what the customer loses beyond the penalty: fare + taxes paid, less the refund and the penalty
    const kept =
      paise(preview.farePaid.amount) +
      paise(preview.totalTax.amount) -
      paise(preview.totalRefund.amount) -
      paise(preview.cancellationPenalty.amount);
    expect(kept >= 0n).toBe(true);

    const quote = fromRefundPreview(ticketedFx, { expiresAt: '2026-10-20T10:00:00Z' });
    expect(strip(quote)).toEqual({
      id: `${ORDER_ID}:cancel`,
      bookingId: ORDER_ID,
      scope: {},
      refund: figure('totalRefund'),
      penalty: figure('cancellationPenalty'),
      nonRefundable: rupees(kept),
      refundMethods: ['original'],
      voidEligible: false,
      expiresAt: '2026-10-20T10:00:00Z',
      breakdown: {
        farePaid: figure('farePaid'),
        fareUsed: figure('fareUsed'),
        fareRefund: figure('fareRefund'),
        totalTax: figure('totalTax'),
      },
    });
    expect(quote.raw).toBe(ticketedFx);
  });

  it('adds up several previews, strips the additional-collection suffix and keeps what is lost', () => {
    const offer = {
      id: '1',
      fareRules: {
        currency: 'INR',
        rules: [
          {
            category: 'REFUND',
            refundingPreview: {
              farePaid: price('9795.00'),
              fareUsed: price('0.00'),
              fareRefund: price('6295.00'),
              totalTax: price('2342.00'),
              cancellationPenalty: price('3500.00'),
              totalRefund: price('8637.00'),
              paymentDetails: [{ other: { method: 'CASH' } }],
            },
          },
          {
            category: 'CANCELLATION',
            refundingPreview: {
              farePaid: price('7346.25'),
              fareUsed: price('2000.00'),
              totalTax: price('1269.31'),
              cancellationPenalty: price('3500.00A'),
              // no currency of its own: the rules' currency applies
              totalRefund: { amount: '2615.56' },
            },
          },
          // a change rule and a refund rule without a preview add nothing
          { category: 'EXCHANGE', refundingPreview: { totalRefund: price('99999.00') } },
          { category: 'REFUND', maxPenaltyAmount: '500.00' },
        ],
      },
    };
    const before = snapshot(offer);
    const quote = fromRefundPreview(offer, { id: 'cq_1', bookingId: 'bk_1' });
    expect(strip(quote)).toEqual({
      id: 'cq_1',
      bookingId: 'bk_1',
      scope: {},
      refund: INR('11252.56'),
      penalty: INR('7000.00'),
      // (9795.00 + 2342.00 + 7346.25 + 1269.31) − 11252.56 − 7000.00
      nonRefundable: INR('2500.00'),
      refundMethods: ['original'],
      voidEligible: false,
      expiresAt: '',
      breakdown: {
        farePaid: INR('17141.25'),
        fareUsed: INR('2000.00'),
        fareRefund: INR('6295.00'),
        totalTax: INR('3611.31'),
      },
    });
    expect(snapshot(offer)).toBe(before);

    // a refund larger than what was paid never turns into a negative loss
    const generous = copy(offer);
    generous.fareRules.rules[0].refundingPreview.totalRefund = price('99999.99');
    expect(fromRefundPreview(generous).nonRefundable).toEqual(INR('0.00'));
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

    // one preview whose own figures disagree cannot be subtracted from one another either
    const mixed = {
      fareRules: {
        rules: [
          {
            category: 'REFUND',
            refundingPreview: {
              farePaid: { amount: '100.00', currencyCode: 'EUR' },
              totalRefund: { amount: '8000.00', currencyCode: 'INR' },
            },
          },
        ],
      },
    };
    let issue;
    try {
      fromRefundPreview(mixed);
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      [issue] = e.issues;
    }
    expect(issue).toMatchObject({
      path: 'fareRules.rules.refundingPreview.totalRefund',
      code: 'currency_mismatch',
      params: { expected: 'EUR', actual: 'INR' },
    });
  });
});

// ── toTrip ──────────────────────────────────────────────────────────────────────────────────────

describe('toTrip', () => {
  const booking = fromFlightOrder(ticketedFx, { officeTz: OFFICE_TZ });
  const OUT = `${ORDER_ID}:1:2`;
  const BACK = `${ORDER_ID}:1:11`;

  it('adds the phase, the next segment and booking-level flight statuses', () => {
    const before = snapshot(strip(booking));
    const trip = toTrip(booking, BEFORE_TRIP);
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
    // wall-clock times without offset: a local arrival has passed everywhere 12 hours later in UTC
    const landed = (segment, minutes) => instant(segment.arrival.at, 'Z', 12 * 60 + minutes);
    expect(toTrip(booking, landed(OUT_SEG, -1)).nextSegment.id).toBe(OUT);
    expect(toTrip(booking, landed(OUT_SEG, 1)).nextSegment.id).toBe(BACK);
    expect(toTrip(booking, Date.parse(landed(BACK_SEG, -1))).phase).toBe('upcoming');
    const over = toTrip(booking, new Date(landed(BACK_SEG, 1)));
    expect(over.phase).toBe('past');
    expect(over.nextSegment).toBeUndefined();
  });

  it('is exact when the segments carry airport offsets', () => {
    const places = {
      DEL: { code: 'DEL', tz: 'Asia/Kolkata' },
      BOM: { code: 'BOM', tz: 'Asia/Kolkata' },
    };
    const exact = fromFlightOrder(ticketedFx, { places });
    // the instants are known to the minute: local arrival in IST, five and a half hours ahead of UTC
    expect(toTrip(exact, instant(OUT_SEG.arrival.at, IST, -1)).nextSegment.id).toBe(OUT);
    expect(toTrip(exact, instant(OUT_SEG.arrival.at, IST, 1)).nextSegment.id).toBe(BACK);
    expect(toTrip(exact, instant(BACK_SEG.arrival.at, IST, -1)).phase).toBe('upcoming');
    expect(toTrip(exact, instant(BACK_SEG.arrival.at, IST, 1)).phase).toBe('past');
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
      const trip = toTrip({ ...booking, status }, BEFORE_TRIP);
      expect(trip.phase).toBe('cancelled');
      expect(trip.nextSegment).toBeUndefined();
    }
    const cancelled = fromFlightOrder({
      data: withSegments(() => ({ bookingStatus: 'CANCELLED' })),
    });
    const trip = toTrip(cancelled, BEFORE_TRIP);
    expect(cancelled.status).toBe('cancelled');
    expect(trip.phase).toBe('cancelled');
    expect(trip.flightStatuses.map((f) => f.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('skips cancelled and non-active segments when looking for the next flight', () => {
    const firstCancelled = fromFlightOrder({
      data: withSegments((s, i) => (i === 0 ? { bookingStatus: 'CANCELLED' } : {})),
    });
    const trip = toTrip(firstCancelled, BEFORE_TRIP);
    expect(trip.phase).toBe('upcoming');
    expect(trip.nextSegment.id).toBe(BACK);
    expect(trip.flightStatuses[0]).toEqual({ segmentId: OUT, status: 'cancelled' });

    const firstPassive = fromFlightOrder({
      data: withSegments((s, i) => (i === 0 ? { segmentType: 'PASSIVE' } : {})),
    });
    expect(toTrip(firstPassive, BEFORE_TRIP).nextSegment.id).toBe(BACK);
  });

  it('keeps the itinerary order when local times of different airports cannot be compared (C-1)', () => {
    // Tokyo 23:00 → Honolulu 11:00 the same local day, then on to Los Angeles at 13:00: by the wall
    // clock the second flight "leaves" ten hours before the first
    const order = copy(ticketedFx.data);
    const [offer] = order.flightOffers;
    const hop = (segment, from, departs, to, arrives) => ({
      ...segment,
      departure: { iataCode: from, at: departs },
      arrival: { iataCode: to, at: arrives },
    });
    offer.itineraries = [
      {
        segments: [
          hop(OUT_SEG, 'NRT', '2027-03-10T23:00:00', 'HNL', '2027-03-10T11:00:00'),
          hop(BACK_SEG, 'HNL', '2027-03-10T13:00:00', 'LAX', '2027-03-10T21:00:00'),
        ],
      },
    ];
    const pacific = fromFlightOrder({ data: order });
    const trip = toTrip(pacific, '2027-03-01T00:00:00Z');
    expect(trip.nextSegment.origin.code).toBe('NRT');
    expect(trip.flightStatuses.map((f) => f.segmentId)).toEqual([OUT, BACK]);

    // with the airport offsets the instants are known, and they agree with the itinerary
    const tz = { NRT: 'Asia/Tokyo', HNL: 'Pacific/Honolulu', LAX: 'America/Los_Angeles' };
    const exact = fromFlightOrder({ data: order }, { tz });
    const [first, second] = exact.itinerary.offers[0].slices[0].segments;
    expect([first.departureAt, second.departureAt]).toEqual([
      '2027-03-10T23:00:00+09:00',
      '2027-03-10T13:00:00-10:00',
    ]);
    expect(toTrip(exact, '2027-03-01T00:00:00Z').nextSegment.id).toBe(OUT);
    // NRT 23:00 JST is 14:00 UTC; the flight lands 11:00 HST = 21:00 UTC
    expect(toTrip(exact, '2027-03-10T21:01:00Z').nextSegment.id).toBe(BACK);
  });

  it('orders the offers of a split booking by departure once every instant is known', () => {
    // the return offer is listed first
    const order = copy(ticketedFx.data);
    const [offer] = order.flightOffers;
    const part = (id, itinerary) => ({
      ...copy(offer),
      id,
      itineraries: [offer.itineraries[itinerary]],
    });
    order.flightOffers = [part('1', 1), part('2', 0)];
    const places = {
      DEL: { code: 'DEL', tz: 'Asia/Kolkata' },
      BOM: { code: 'BOM', tz: 'Asia/Kolkata' },
    };
    const outId = `${ORDER_ID}:2:${OUT_SEG.id}`;
    const backId = `${ORDER_ID}:1:${BACK_SEG.id}`;
    const exact = toTrip(fromFlightOrder({ data: order }, { places }), BEFORE_TRIP);
    expect(exact.flightStatuses.map((f) => f.segmentId)).toEqual([outId, backId]);
    expect(exact.nextSegment.id).toBe(outId);
    // without offsets nothing is known for certain: the order of the booking stands
    const local = toTrip(fromFlightOrder({ data: order }), BEFORE_TRIP);
    expect(local.flightStatuses.map((f) => f.segmentId)).toEqual([backId, outId]);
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
