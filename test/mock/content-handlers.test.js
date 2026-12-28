// Tests for src/mock/handlers/content.js: every route of the in-memory CMS backend answers with the
// shapes the content module documents ({ data } envelopes on success, RFC 9457 problem documents on
// failure), the fixtures match those shapes, answers follow the locale / market / clock as the file
// header says, the records are shared through options.db (looked up on every request, seeded again
// after a reset, unreadable ones tolerated) and the error scenarios are selectable. Requests go
// through the MSW server of test/setup.js with plain fetch (no SDK code in between).
import { describe, it, expect, beforeEach } from 'vitest';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/content.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import bannersFixture from '../../src/mock/fixtures/content/banners.json';
import dealsFixture from '../../src/mock/fixtures/content/deals.json';
import offersFixture from '../../src/mock/fixtures/content/offers.json';
import faqFixture from '../../src/mock/fixtures/content/faq.json';
import policiesFixture from '../../src/mock/fixtures/content/policies.json';
import pagesFixture from '../../src/mock/fixtures/content/pages.json';
import destinationsFixture from '../../src/mock/fixtures/content/destinations.json';
import travelFixture from '../../src/mock/fixtures/content/travel-requirements.json';
import airlinePoliciesFixture from '../../src/mock/fixtures/content/airline-policies.json';
import airportsFixture from '../../src/mock/fixtures/content/airports.json';
import announcementsFixture from '../../src/mock/fixtures/content/announcements.json';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2027-01-15T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TRAVEL = '/v1/content/travel-requirements';
const TRIP = 'origin=DEL&destination=DXB&nationality=IN&departureDate=2027-03-01';

/** A valid request for every route of the module, by endpoint key. */
const SAMPLE = {
  'content.banners': '/v1/content/banners?slot=home_hero',
  'content.deals': '/v1/content/deals',
  'content.offers': '/v1/content/offers',
  'content.faq': '/v1/content/faq',
  'content.policy': '/v1/content/policies/terms',
  'content.page': '/v1/content/pages/about-us',
  'content.destination': '/v1/content/destinations/DXB',
  'content.travelRequirements': `${TRAVEL}?${TRIP}`,
  'content.airlinePolicies': '/v1/content/airlines/AI/policies',
  'content.airportInfo': '/v1/content/airports/DEL',
  'content.announcements': '/v1/content/announcements',
};
const SINGLE = [
  'content.policy',
  'content.page',
  'content.destination',
  'content.travelRequirements',
  'content.airlinePolicies',
  'content.airportInfo',
];

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

// `Connection: close` keeps MSW's intercepted keep-alive socket from being reused across tests
// (each reuse adds a `secureConnect` once-listener, which trips Node's MaxListeners warning).
async function call(path, { headers, base = BASE } = {}) {
  const response = await fetch(`${base}${path}`, { headers: { Connection: 'close', ...headers } });
  const type = response.headers.get('content-type') || '';
  const body = /json/.test(type) ? await response.json() : await response.text();
  return { status: response.status, body, headers: response.headers, type };
}

/** The `data` of a successful answer. */
async function data(path, init) {
  const res = await call(path, init);
  expect(res.status, `${path} → ${JSON.stringify(res.body)}`).toBe(200);
  expect(Object.keys(res.body)).toEqual(['data']);
  return res.body.data;
}

function use(options = {}) {
  server.use(...createHandlers({ now: () => NOW, ...options }));
}

function expectOnlyKeys(value, keys) {
  expect(Object.keys(value).filter((k) => !keys.includes(k))).toEqual([]);
}

function expectText(value) {
  expect(typeof value).toBe('string');
  expect(value.trim()).not.toBe('');
}

function expectOptional(value, check) {
  if (value !== undefined) check(value);
}

function expectStrings(list) {
  expect(Array.isArray(list)).toBe(true);
  for (const item of list) expectText(item);
}

function expectMoney(m) {
  expect(m).toEqual({
    amount: expect.stringMatching(/^\d+(\.\d+)?$/),
    currency: expect.stringMatching(/^[A-Z]{3}$/),
  });
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.type).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({
    type: `${BASE}/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    status,
    code,
  });
  expectText(res.body.title);
  expectText(res.body.detail);
  expectText(res.body.requestId);
  expect(res.headers.get('x-request-id')).toBe(res.body.requestId);
}

function expectInvalid(res, field) {
  expectProblem(res, 422, 'VALIDATION_FAILED');
  expect(Object.keys(res.body.fieldErrors)).toEqual([field]);
  expectStrings(res.body.fieldErrors[field]);
}

function expectBanner(b) {
  expectOnlyKeys(b, [
    'id',
    'slot',
    'title',
    'subtitle',
    'imageUrl',
    'imageAlt',
    'cta',
    'theme',
    'priority',
    'startsAt',
    'endsAt',
  ]);
  expectText(b.id);
  expectText(b.slot);
  expectText(b.title);
  for (const key of ['subtitle', 'imageUrl', 'imageAlt', 'theme'])
    expectOptional(b[key], expectText);
  expectOptional(b.cta, (cta) => {
    expect(Object.keys(cta).sort()).toEqual(['label', 'url']);
    expectText(cta.label);
    expectText(cta.url);
  });
  expectOptional(b.priority, (p) => expect(typeof p).toBe('number'));
  expectOptional(b.startsAt, (v) => expect(v).toMatch(ISO));
  expectOptional(b.endsAt, (v) => expect(v).toMatch(ISO));
}

function expectDealPlace(p) {
  expectOnlyKeys(p, ['code', 'type', 'name', 'city', 'cityCode', 'country', 'countryCode', 'tz']);
  expect(p.code).toMatch(/^[A-Z]{3}$/);
  expect(['airport', 'city', 'metro']).toContain(p.type);
  for (const key of ['name', 'city', 'country', 'tz']) expectText(p[key]);
  expect(p.countryCode).toMatch(/^[A-Z]{2}$/);
}

function expectDeal(d) {
  expectOnlyKeys(d, [
    'id',
    'title',
    'origin',
    'destination',
    'price',
    'originalPrice',
    'departureDate',
    'returnDate',
    'tripType',
    'cabin',
    'airline',
    'theme',
    'imageUrl',
    'bookBy',
  ]);
  expectText(d.id);
  expectDealPlace(d.origin);
  expectDealPlace(d.destination);
  expectMoney(d.price);
  expectOptional(d.originalPrice, (m) => {
    expectMoney(m);
    expect(m.currency).toBe(d.price.currency);
    expect(Number(m.amount)).toBeGreaterThan(Number(d.price.amount));
  });
  expect(d.departureDate).toMatch(DATE);
  expect(['one_way', 'round_trip']).toContain(d.tripType);
  if (d.tripType === 'round_trip') {
    expect(d.returnDate).toMatch(DATE);
    expect(d.returnDate > d.departureDate).toBe(true);
  } else {
    expect(d.returnDate).toBeUndefined();
  }
  expect(['economy', 'premium_economy', 'business', 'first']).toContain(d.cabin);
  expect(d.airline).toMatch(/^[A-Z0-9]{2}$/);
  expectText(d.theme);
  expectOptional(d.imageUrl, expectText);
  expectOptional(d.bookBy, (v) => expect(v).toMatch(ISO));
}

function expectOffer(o) {
  expectOnlyKeys(o, [
    'id',
    'title',
    'description',
    'type',
    'code',
    'issuer',
    'paymentMethods',
    'pages',
    'discount',
    'minSpend',
    'validFrom',
    'validUntil',
    'terms',
    'termsUrl',
    'imageUrl',
  ]);
  expectText(o.id);
  expectText(o.title);
  expectText(o.description);
  expect(['bank', 'coupon', 'wallet', 'other']).toContain(o.type);
  for (const key of ['code', 'issuer', 'termsUrl', 'imageUrl']) expectOptional(o[key], expectText);
  expectOptional(o.paymentMethods, expectStrings);
  expectOptional(o.pages, (pages) => {
    for (const p of pages) expect(['home', 'results', 'checkout']).toContain(p);
  });
  expectOptional(o.discount, (d) => {
    expectOnlyKeys(d, ['percent', 'amount', 'max']);
    expect(d.percent !== undefined || d.amount !== undefined).toBe(true);
    expectOptional(d.percent, (p) => expect(p).toBeGreaterThan(0));
    expectOptional(d.amount, expectMoney);
    expectOptional(d.max, expectMoney);
  });
  expectOptional(o.minSpend, expectMoney);
  expectOptional(o.validFrom, (v) => expect(v).toMatch(ISO));
  expectOptional(o.validUntil, (v) => expect(v).toMatch(ISO));
  expectStrings(o.terms);
  expect(o.terms.length).toBeGreaterThan(0);
}

function expectFaq(f) {
  expectOnlyKeys(f, ['id', 'question', 'answer', 'category', 'tags', 'updatedAt']);
  expectText(f.id);
  expectText(f.question);
  expect(f.answer).toMatch(/^<p>/);
  expectText(f.category);
  expectStrings(f.tags);
  expect(f.updatedAt).toMatch(ISO);
}

function expectPolicy(p) {
  expectOnlyKeys(p, ['key', 'version', 'title', 'html', 'updatedAt']);
  expectText(p.key);
  expectText(p.version);
  expectText(p.title);
  expect(p.html).toMatch(/^</);
  expect(p.updatedAt).toMatch(ISO);
}

function expectPage(p) {
  expectOnlyKeys(p, ['slug', 'title', 'html', 'seo']);
  expectText(p.slug);
  expectText(p.title);
  expect(p.html).toMatch(/^</);
  expectOnlyKeys(p.seo, ['title', 'description', 'canonicalUrl', 'imageUrl', 'noindex']);
  for (const key of ['title', 'description', 'canonicalUrl', 'imageUrl']) {
    expectOptional(p.seo[key], expectText);
  }
  expectOptional(p.seo.noindex, (v) => expect(typeof v).toBe('boolean'));
}

function expectDestination(d) {
  expectOnlyKeys(d, [
    'code',
    'name',
    'country',
    'countryCode',
    'summary',
    'html',
    'imageUrl',
    'gallery',
    'bestTimeToVisit',
    'currency',
    'languages',
    'tz',
    'highlights',
    'climate',
    'airports',
    'tips',
    'updatedAt',
  ]);
  expect(d.code).toMatch(/^[A-Z]{3}$/);
  for (const key of ['name', 'country', 'summary', 'imageUrl', 'bestTimeToVisit', 'tz']) {
    expectText(d[key]);
  }
  expect(d.countryCode).toMatch(/^[A-Z]{2}$/);
  expect(d.currency).toMatch(/^[A-Z]{3}$/);
  expectStrings(d.languages);
  expectOptional(d.html, (v) => expect(v).toMatch(/^<p>/));
  expectOptional(d.gallery, expectStrings);
  expectOptional(d.highlights, (list) => {
    for (const h of list) {
      expectOnlyKeys(h, ['title', 'description', 'imageUrl']);
      expectText(h.title);
    }
  });
  expectOptional(d.climate, (list) => {
    for (const c of list) {
      expectOnlyKeys(c, ['month', 'highC', 'lowC', 'rainMm']);
      expect(c.month).toBeGreaterThanOrEqual(1);
      expect(c.month).toBeLessThanOrEqual(12);
      expect(c.highC).toBeGreaterThan(c.lowC);
    }
  });
  for (const a of d.airports) expect(a).toMatch(/^[A-Z]{3}$/);
  expectStrings(d.tips);
  expect(d.updatedAt).toMatch(ISO);
}

function expectTravelRequirements(r) {
  expectOnlyKeys(r, [
    'origin',
    'destination',
    'nationality',
    'destinationCountry',
    'visa',
    'transit',
    'health',
    'documents',
    'summary',
    'disclaimer',
    'source',
    'updatedAt',
  ]);
  expect(r.origin).toMatch(/^[A-Z]{3}$/);
  expect(r.destination).toMatch(/^[A-Z]{3}$/);
  expect(r.nationality).toMatch(/^[A-Z]{2}$/);
  expect(r.destinationCountry).toMatch(/^[A-Z]{2}$/);
  expectOnlyKeys(r.visa, ['type', 'required', 'maxStayDays', 'description', 'applyUrl']);
  expect(['not_required', 'visa_on_arrival', 'e_visa', 'visa_required', 'unknown']).toContain(
    r.visa.type
  );
  expect(r.visa.required).toBe(r.visa.type !== 'not_required');
  expectOptional(r.visa.maxStayDays, (n) => expect(n).toBeGreaterThan(0));
  for (const t of r.transit) {
    expectOnlyKeys(t, ['country', 'visaRequired', 'description']);
    expect(t.country).toMatch(/^[A-Z]{2}$/);
    expect(typeof t.visaRequired).toBe('boolean');
  }
  for (const h of r.health) {
    expectOnlyKeys(h, ['type', 'title', 'required', 'description']);
    expectText(h.type);
    expectText(h.title);
    expect(typeof h.required).toBe('boolean');
  }
  expect(r.documents.length).toBeGreaterThan(0);
  for (const d of r.documents) {
    expectOnlyKeys(d, ['type', 'title', 'required', 'minValidityMonths', 'description']);
    expectText(d.type);
    expectText(d.title);
    expect(typeof d.required).toBe('boolean');
  }
  expectText(r.summary);
  expectText(r.disclaimer);
  expectText(r.source);
  expect(r.updatedAt).toMatch(ISO);
}

function expectAirlinePolicies(p) {
  expectOnlyKeys(p, [
    'code',
    'baggage',
    'checkIn',
    'infants',
    'pets',
    'specialAssistance',
    'contact',
  ]);
  expect(p.code).toMatch(/^[A-Z0-9]{2}$/);
  for (const key of ['baggage', 'checkIn', 'infants', 'pets', 'specialAssistance']) {
    expectOptional(p[key], (section) => {
      expectOnlyKeys(section, ['summary', 'html', 'url']);
      expectText(section.summary);
    });
  }
  expectText(p.baggage.summary);
  expectText(p.checkIn.summary);
  expectOnlyKeys(p.contact, ['phone', 'email', 'url', 'hours']);
  expectText(p.contact.phone);
}

function expectAirportInfo(a) {
  expectOnlyKeys(a, ['code', 'terminals', 'transfers', 'lounges', 'tips']);
  expect(a.code).toMatch(/^[A-Z]{3}$/);
  expect(a.terminals.length).toBeGreaterThan(0);
  for (const t of a.terminals) {
    expectOnlyKeys(t, ['code', 'name', 'airlines', 'facilities']);
    expectText(t.code);
    expectText(t.name);
    for (const airline of t.airlines) expect(airline).toMatch(/^[A-Z0-9]{2}$/);
    expectStrings(t.facilities);
  }
  expect(a.transfers.length).toBeGreaterThan(0);
  for (const t of a.transfers) {
    expectOnlyKeys(t, ['type', 'name', 'description', 'durationMinutes', 'price', 'url']);
    expectText(t.type);
    expectText(t.name);
    expect(t.durationMinutes).toBeGreaterThan(0);
    expectMoney(t.price);
  }
  for (const l of a.lounges) {
    expectOnlyKeys(l, ['name', 'terminal', 'location', 'access', 'hours', 'amenities']);
    expectText(l.name);
    expectStrings(l.access);
    expectStrings(l.amenities);
  }
  expectStrings(a.tips);
}

function expectAnnouncement(a) {
  expectOnlyKeys(a, [
    'id',
    'severity',
    'category',
    'title',
    'message',
    'url',
    'startsAt',
    'endsAt',
    'airports',
    'airlines',
    'dismissible',
  ]);
  expectText(a.id);
  expect(['info', 'warning', 'critical']).toContain(a.severity);
  expectText(a.category);
  expectText(a.title);
  expectText(a.message);
  expectOptional(a.url, expectText);
  expectOptional(a.startsAt, (v) => expect(v).toMatch(ISO));
  expectOptional(a.endsAt, (v) => expect(v).toMatch(ISO));
  expectOptional(a.airports, (list) => {
    for (const code of list) expect(code).toMatch(/^[A-Z]{3}$/);
  });
  expectOptional(a.airlines, expectStrings);
  expectOptional(a.dismissible, (v) => expect(typeof v).toBe('boolean'));
}

/** A fixture record as the wire shows it in English: no `i18n`, no `markets`. */
function wire(record) {
  const rest = { ...record };
  delete rest.i18n;
  delete rest.markets;
  return rest;
}

// ── routes ───────────────────────────────────────────────────────────────────────────────────────

describe('content handlers: routes', () => {
  it('registers exactly one GET handler per content.* endpoint key', () => {
    const table = createEndpoints().all();
    const keys = Object.keys(table).filter((k) => k.startsWith('content.'));
    expect(keys.sort()).toEqual(Object.keys(SAMPLE).sort());
    for (const key of keys) expect(table[key].method).toBe('GET');
    const patterns = createHandlers().map((h) => `${h.info.method} ${h.info.path}`);
    expect(patterns.sort()).toEqual(
      keys.map((k) => `GET ${BASE}${table[k].path.replace(/\{(\w+)\}/g, ':$1')}`).sort()
    );
    expect(new Set(patterns).size).toBe(patterns.length);
    expect(Array.isArray(handlers)).toBe(true);
    expect(handlers).toHaveLength(keys.length);
  });

  it('answers every route with a { data } envelope and the Cache-Control of the route', async () => {
    use();
    const cacheControl = {
      'content.banners': 'public, max-age=300',
      'content.deals': 'public, max-age=600',
      'content.offers': 'public, max-age=300',
      'content.faq': 'public, max-age=3600',
      'content.policy': 'public, max-age=86400',
      'content.page': 'public, max-age=3600',
      'content.destination': 'public, max-age=86400',
      'content.travelRequirements': 'private, no-store',
      'content.airlinePolicies': 'public, max-age=86400',
      'content.airportInfo': 'public, max-age=86400',
      'content.announcements': 'no-cache',
    };
    for (const [key, path] of Object.entries(SAMPLE)) {
      const res = await call(path);
      expect(res.status, key).toBe(200);
      expect(res.type, key).toMatch(/^application\/json/);
      expect(Object.keys(res.body), key).toEqual(['data']);
      expect(Array.isArray(res.body.data), key).toBe(!SINGLE.includes(key));
      expect(res.headers.get('cache-control'), key).toBe(cacheControl[key]);
      expect(res.headers.get('content-language'), key).toBe('en');
      expect(res.headers.get('vary'), key).toBe('Accept-Language, X-Market');
    }
  });

  it('the default handlers export answers too (private state, real clock)', async () => {
    server.use(...handlers);
    const policy = await data('/v1/content/policies/privacy');
    expect(policy).toEqual(wire(policiesFixture.find((p) => p.key === 'privacy')));
    const deals = await data('/v1/content/deals', { headers: { 'X-Market': 'IN' } });
    expect(deals.length).toBeGreaterThan(0);
    for (const deal of deals) {
      expect(deal.departureDate > new Date().toISOString().slice(0, 10)).toBe(true);
    }
  });
});

// ── banners ──────────────────────────────────────────────────────────────────────────────────────

describe('content handlers: banners', () => {
  beforeEach(() => use());

  it('fixture records have the Banner shape (plus markets / i18n)', () => {
    expect(bannersFixture.length).toBeGreaterThanOrEqual(6);
    expect(new Set(bannersFixture.map((b) => b.id)).size).toBe(bannersFixture.length);
    for (const banner of bannersFixture) {
      expectBanner(wire(banner));
      expectOptional(banner.markets, expectStrings);
      expectOptional(banner.i18n, (i18n) => expect(Object.keys(i18n)).toEqual(['hi']));
    }
  });

  it('answers the live banners of a slot for a market, by priority', async () => {
    const list = await data('/v1/content/banners?slot=home_hero&market=IN');
    expect(list.map((b) => b.id)).toEqual(['bnr_home_monsoon', 'bnr_home_app']);
    for (const banner of list) {
      expectBanner(banner);
      expect(banner.slot).toBe('home_hero');
    }
    expect(list[0]).toEqual(wire(bannersFixture.find((b) => b.id === 'bnr_home_monsoon')));
  });

  it('reads the market from X-Market, the query parameter winning, and hides market-only banners otherwise', async () => {
    const path = '/v1/content/banners?slot=home_hero';
    const ids = (list) => list.map((b) => b.id);
    expect(ids(await data(path))).toEqual(['bnr_home_app']);
    expect(ids(await data(path, { headers: { 'X-Market': 'ae' } }))).toEqual([
      'bnr_home_gulf',
      'bnr_home_app',
    ]);
    expect(ids(await data(`${path}&market=IN`, { headers: { 'X-Market': 'AE' } }))).toEqual([
      'bnr_home_monsoon',
      'bnr_home_app',
    ]);
    expect(ids(await data('/v1/content/banners?slot=results_sidebar'))).toEqual([
      'bnr_results_alerts',
      'bnr_results_flex',
    ]);
    expect(await data('/v1/content/banners?slot=nowhere')).toEqual([]);
  });

  it('is locale-aware: the locale parameter, else Accept-Language, else English', async () => {
    const path = '/v1/content/banners?slot=checkout';
    const english = await call(path);
    expect(english.body.data[0].title).toBe('Free cancellation within 24 hours');
    expect(english.headers.get('content-language')).toBe('en');

    const byHeader = await call(path, {
      headers: { 'Accept-Language': 'hi-IN,hi;q=0.9,en;q=0.5' },
    });
    expect(byHeader.body.data[0].title).toBe('24 घंटे के भीतर मुफ़्त रद्दीकरण');
    expect(byHeader.headers.get('content-language')).toBe('hi');

    const byParam = await call(`${path}&locale=hi`, { headers: { 'Accept-Language': 'en-GB' } });
    expect(byParam.body.data[0].title).toBe('24 घंटे के भीतर मुफ़्त रद्दीकरण');
    expect(byParam.body.data[0].imageUrl).toBe(english.body.data[0].imageUrl);
    for (const banner of byParam.body.data) expectBanner(banner);

    const unsupported = await call(`${path}&locale=fr-FR`);
    expect(unsupported.body.data).toEqual(english.body.data);
    expect(unsupported.headers.get('content-language')).toBe('en');
  });

  it('merges a translation one level deep (the cta keeps its url)', async () => {
    const [banner] = await data('/v1/content/banners?slot=home_hero&market=IN&locale=hi');
    expect(banner.cta).toEqual({ label: 'ऑफ़र देखें', url: '/deals?theme=monsoon' });
    expect(banner).not.toHaveProperty('i18n');
    expect(banner).not.toHaveProperty('markets');
  });

  it('checks the startsAt / endsAt window against the clock', async () => {
    server.use(...createHandlers({ now: () => Date.parse('2026-05-01T00:00:00Z') }));
    const list = await data('/v1/content/banners?slot=home_hero');
    expect(list.map((b) => b.id)).toEqual(['bnr_home_summer_2026', 'bnr_home_app']);
  });

  it('rejects a missing or malformed parameter with 422', async () => {
    expectInvalid(await call('/v1/content/banners'), 'slot');
    expectInvalid(await call('/v1/content/banners?slot=home%20hero'), 'slot');
    expectInvalid(await call('/v1/content/banners?slot=home_hero&market=in%2Fx'), 'market');
    expectInvalid(await call('/v1/content/banners?slot=home_hero&locale=h'), 'locale');
  });
});

// ── deals ────────────────────────────────────────────────────────────────────────────────────────

describe('content handlers: deals', () => {
  beforeEach(() => use());
  const IN = { headers: { 'X-Market': 'IN' } };

  it('fixture records carry places, a price and relative dates', () => {
    expect(dealsFixture.length).toBeGreaterThanOrEqual(8);
    for (const deal of dealsFixture) {
      expectDealPlace(deal.origin);
      expectDealPlace(deal.destination);
      expectMoney(deal.price);
      expect(deal.departInDays).toBeGreaterThan(0);
      expect(deal.stayDays !== undefined).toBe(deal.tripType === 'round_trip');
    }
  });

  it('answers deals with dates computed from the clock', async () => {
    const list = await data('/v1/content/deals', IN);
    expect(list.map((d) => d.id)).toEqual([
      'deal_del_dxb',
      'deal_del_goi',
      'deal_bom_goi',
      'deal_bom_sin',
      'deal_del_lhr',
      'deal_blr_del',
      'deal_sin_bkk',
    ]);
    for (const deal of list) {
      expectDeal(deal);
      expect(deal).not.toHaveProperty('departInDays');
    }
    expect(list[0]).toMatchObject({
      departureDate: '2027-02-14',
      returnDate: '2027-02-19',
      bookBy: '2027-01-21T23:59:59Z',
      price: { amount: '18450.00', currency: 'INR' },
    });
    expect(list[2]).toMatchObject({ tripType: 'one_way', departureDate: '2027-01-29' });

    server.use(...createHandlers({ now: () => NOW + 10 * DAY }));
    const later = await data('/v1/content/deals', IN);
    expect(later[0].departureDate).toBe('2027-02-24');
  });

  it('filters by origin, destination (airport or city code), theme, limit and market', async () => {
    const ids = async (query, init = IN) =>
      (await data(`/v1/content/deals${query}`, init)).map((d) => d.id);
    expect(await ids('?from=DEL')).toEqual(['deal_del_dxb', 'deal_del_goi', 'deal_del_lhr']);
    expect(await ids('?to=goi')).toEqual(['deal_del_goi', 'deal_bom_goi']);
    expect(await ids('?to=LON')).toEqual(['deal_del_lhr']);
    expect(await ids('?from=BOM&theme=beach')).toEqual(['deal_bom_goi']);
    expect(await ids('?theme=international&limit=1')).toEqual(['deal_del_dxb']);
    expect(await ids('?limit=2')).toHaveLength(2);
    expect(await ids('?from=DXB')).toEqual([]);
    expect(await ids('?from=DXB&market=AE')).toEqual(['deal_dxb_lhr']);
    expect(await ids('', {})).toEqual(['deal_sin_bkk']);
  });

  it('rejects malformed parameters with 422', async () => {
    expectInvalid(await call('/v1/content/deals?from=DELHI'), 'from');
    expectInvalid(await call('/v1/content/deals?to=1'), 'to');
    expectInvalid(await call('/v1/content/deals?limit=0'), 'limit');
    expectInvalid(await call('/v1/content/deals?limit=51'), 'limit');
    expectInvalid(await call('/v1/content/deals?limit=two'), 'limit');
    // Decimal digits only, whatever Number() would make of the text.
    for (const limit of ['0x5', '1e1', '5.0', '-3', '%2B5']) {
      expectInvalid(await call(`/v1/content/deals?limit=${limit}`), 'limit');
    }
    expect(await data('/v1/content/deals?limit=%205&market=IN')).toHaveLength(5);
    expect((await data('/v1/content/deals?limit=&market=IN')).length).toBeGreaterThan(5);
    expectInvalid(await call('/v1/content/deals?theme=a%20b'), 'theme');
  });
});

// ── offers ───────────────────────────────────────────────────────────────────────────────────────

describe('content handlers: offers', () => {
  beforeEach(() => use());
  const ids = async (query, market = 'IN') =>
    (await data(`/v1/content/offers${query}`, { headers: { 'X-Market': market } })).map(
      (o) => o.id
    );

  it('fixture records have the PromoOffer shape', () => {
    expect(offersFixture.length).toBeGreaterThanOrEqual(5);
    for (const offer of offersFixture) expectOffer(wire(offer));
  });

  it('answers the offers that are valid now, for the market', async () => {
    const list = await data('/v1/content/offers', { headers: { 'X-Market': 'IN' } });
    expect(list.map((o) => o.id)).toEqual([
      'ofr_hdfc_cards',
      'ofr_upi_cashback',
      'ofr_first_flight',
      'ofr_wallet_topup',
    ]);
    for (const offer of list) expectOffer(offer);
    expect(list[0]).toEqual(wire(offersFixture[0]));
    expect(await ids('', 'AE')).toEqual(['ofr_first_flight', 'ofr_wallet_topup']);
  });

  it('filters by page and payment method (an offer naming none applies to all)', async () => {
    expect(await ids('?page=home')).toEqual(['ofr_hdfc_cards', 'ofr_first_flight']);
    expect(await ids('?page=checkout')).toEqual([
      'ofr_hdfc_cards',
      'ofr_upi_cashback',
      'ofr_wallet_topup',
    ]);
    expect(await ids('?paymentMethod=upi')).toEqual(['ofr_upi_cashback', 'ofr_first_flight']);
    expect(await ids('?page=checkout&paymentMethod=card')).toEqual(['ofr_hdfc_cards']);
    expect(await ids('?page=results&paymentMethod=wallet')).toEqual([]);
  });

  it('checks the validity window against the clock', async () => {
    server.use(...createHandlers({ now: () => Date.parse('2026-03-01T00:00:00Z') }));
    expect(await ids('?page=home')).toEqual([
      'ofr_hdfc_cards',
      'ofr_first_flight',
      'ofr_axis_2026',
    ]);
    server.use(...createHandlers({ now: () => Date.parse('2026-01-15T00:00:00Z') }));
    expect(await ids('?page=home')).toEqual(['ofr_hdfc_cards', 'ofr_first_flight']);
  });

  it('rejects an unknown page or a malformed payment method with 422', async () => {
    expectInvalid(await call('/v1/content/offers?page=cart'), 'page');
    expectInvalid(await call('/v1/content/offers?paymentMethod=a%20b'), 'paymentMethod');
  });
});

// ── faq ──────────────────────────────────────────────────────────────────────────────────────────

describe('content handlers: faq', () => {
  beforeEach(() => use());
  const ids = async (query, init) => (await data(`/v1/content/faq${query}`, init)).map((f) => f.id);

  it('fixture records have the FaqEntry shape', () => {
    expect(faqFixture.length).toBeGreaterThanOrEqual(8);
    for (const entry of faqFixture) expectFaq(wire(entry));
  });

  it('answers every entry, or the ones of a category', async () => {
    const all = await data('/v1/content/faq');
    expect(all).toEqual(faqFixture.map(wire));
    for (const entry of all) expectFaq(entry);
    expect(await ids('?category=baggage')).toEqual(['faq_baggage_allowance', 'faq_baggage_extra']);
    expect(await ids('?category=visa')).toEqual([]);
  });

  it('searches question, answer and tags: every word must occur, case and markup ignored', async () => {
    expect(await ids('?q=refund')).toEqual(['faq_cancel_refund_time', 'faq_payment_failed']);
    expect(await ids('?q=cancellation')).toEqual(['faq_cancel_refund_time', 'faq_cancel_fee']);
    expect(await ids('?q=REFUND%20wallet')).toEqual(['faq_cancel_refund_time']);
    expect(await ids('?q=boarding%20pass')).toEqual(['faq_checkin_online']);
    expect(await ids('?q=refund&category=payment')).toEqual(['faq_payment_failed']);
    expect(await ids('?q=strong')).toEqual([]);
    expect(await ids('?q=zeppelin')).toEqual([]);
    expect(await ids('?q=%20%20')).toHaveLength(faqFixture.length);
  });

  it('is locale-aware and still finds a translated entry by its English words', async () => {
    const hindi = { headers: { 'Accept-Language': 'hi' } };
    const list = await data('/v1/content/faq?q=refund%20timeline', hindi);
    expect(list).toHaveLength(1);
    expect(list[0].question).toBe('रिफ़ंड में कितना समय लगता है?');
    expectFaq(list[0]);
    expect(await ids('?q=%E0%A4%B0%E0%A4%BF%E0%A4%AB%E0%A4%BC%E0%A4%82%E0%A4%A1', hindi)).toEqual([
      'faq_cancel_refund_time',
    ]);
    // An entry without a translation is answered in English.
    const untranslated = await data('/v1/content/faq?category=payment', hindi);
    expect(untranslated[0].question).toBe(faqFixture[6].question);
  });

  it('rejects a malformed category or an over-long query with 422', async () => {
    expectInvalid(await call('/v1/content/faq?category=a%2Fb'), 'category');
    expectInvalid(await call(`/v1/content/faq?q=${'a'.repeat(201)}`), 'q');
  });
});

// ── single records ───────────────────────────────────────────────────────────────────────────────

describe('content handlers: policies, pages, destinations', () => {
  beforeEach(() => use());

  it('fixture records have the documented shapes', () => {
    expect(policiesFixture.map((p) => p.key)).toEqual([
      'terms',
      'privacy',
      'cancellation',
      'refund',
      'cookie',
    ]);
    for (const policy of policiesFixture) expectPolicy(wire(policy));
    for (const page of pagesFixture) expectPage(wire(page));
    for (const guide of destinationsFixture) {
      // The LON guide is deliberately minimal; the others are complete.
      if (guide.code !== 'LON') expect(guide.highlights.length).toBeGreaterThan(0);
      expectDestination(wire(guide));
    }
  });

  it('answers every policy with its version, in the language asked', async () => {
    for (const policy of policiesFixture) {
      const answer = await data(`/v1/content/policies/${policy.key}`);
      expectPolicy(answer);
      expect(answer).toEqual(wire(policy));
    }
    const hindi = await call('/v1/content/policies/terms', {
      headers: { 'Accept-Language': 'hi-IN' },
    });
    expect(hindi.headers.get('content-language')).toBe('hi');
    expect(hindi.body.data).toMatchObject({
      key: 'terms',
      version: '2026-09-01',
      title: 'उपयोग की शर्तें',
    });
    expect(hindi.body.data.html).toContain('हमारी सेवा');
    const byParam = await data('/v1/content/policies/privacy?locale=hi');
    expect(byParam.title).toBe('गोपनीयता नीति');
    // No translation: English text.
    expect((await data('/v1/content/policies/refund?locale=hi')).title).toBe('Refund policy');
  });

  it('answers a page with its SEO block, translated one level deep', async () => {
    const page = await data('/v1/content/pages/about-us');
    expectPage(page);
    expect(page).toEqual(wire(pagesFixture[0]));
    const hindi = await data('/v1/content/pages/about-us?locale=hi');
    expect(hindi.title).toBe('हमारे बारे में');
    expect(hindi.seo).toEqual({ ...page.seo, title: 'हमारे बारे में | Wayfarer' });
    expect((await data('/v1/content/pages/internal-preview')).seo).toEqual({ noindex: true });
  });

  it('answers a destination guide whatever the case of the code', async () => {
    const guide = await data('/v1/content/destinations/dxb');
    expectDestination(guide);
    expect(guide).toEqual(wire(destinationsFixture[0]));
    const hindi = await data('/v1/content/destinations/GOI', {
      headers: { 'Accept-Language': 'hi' },
    });
    expect(hindi).toMatchObject({ code: 'GOI', name: 'गोवा', country: 'भारत', currency: 'INR' });
  });

  it('answers 404 for an unknown policy, page or destination', async () => {
    const policy = await call('/v1/content/policies/gdpr');
    expectProblem(policy, 404, 'NOT_FOUND');
    expect(policy.body.detail).toBe('Unknown policy gdpr');
    expectProblem(await call('/v1/content/pages/careers'), 404, 'NOT_FOUND');
    expectProblem(await call('/v1/content/destinations/XXX'), 404, 'NOT_FOUND');
    expectInvalid(await call('/v1/content/policies/terms?locale=x'), 'locale');
  });
});

describe('content handlers: airline policies and airport information', () => {
  beforeEach(() => use());

  it('fixture records have the documented shapes', () => {
    expect(airlinePoliciesFixture.map((a) => a.code)).toEqual(['AI', '6E', 'EK', 'SQ']);
    for (const airline of airlinePoliciesFixture) expectAirlinePolicies(wire(airline));
    expect(airportsFixture.map((a) => a.code)).toEqual(['DEL', 'BOM', 'DXB']);
    for (const airport of airportsFixture) expectAirportInfo(airport);
  });

  it('answers the policies of an airline', async () => {
    const policies = await data('/v1/content/airlines/ai/policies');
    expectAirlinePolicies(policies);
    expect(policies).toEqual(wire(airlinePoliciesFixture[0]));
    expect(Object.keys(policies)).toEqual([
      'code',
      'baggage',
      'checkIn',
      'infants',
      'pets',
      'specialAssistance',
      'contact',
    ]);
    // A carrier the CMS has only some sections for.
    const partial = await data('/v1/content/airlines/SQ/policies');
    expect(partial.pets).toBeUndefined();
    expect(partial.specialAssistance).toBeUndefined();
    const hindi = await data('/v1/content/airlines/AI/policies?locale=hi');
    expect(hindi.infants.summary).toMatch(/^प्रति वयस्क/);
    expect(hindi.baggage).toEqual(policies.baggage);
  });

  it('answers the information of an airport', async () => {
    const info = await data('/v1/content/airports/del');
    expectAirportInfo(info);
    expect(info).toEqual(airportsFixture[0]);
    expect(info.terminals.map((t) => t.code)).toEqual(['T1', 'T2', 'T3']);
    expect(info.transfers[0]).toMatchObject({
      type: 'metro',
      durationMinutes: 21,
      price: { amount: '60.00', currency: 'INR' },
    });
  });

  it('answers 404 for an unknown airline or airport', async () => {
    expectProblem(await call('/v1/content/airlines/ZZ/policies'), 404, 'NOT_FOUND');
    expectProblem(await call('/v1/content/airports/GOI'), 404, 'NOT_FOUND');
  });
});

// ── travel requirements ──────────────────────────────────────────────────────────────────────────

describe('content handlers: travel requirements', () => {
  beforeEach(() => use());
  const rules = (query) => data(`${TRAVEL}?${query}`);

  it('fixture rules are well formed', () => {
    for (const [code, country] of Object.entries(travelFixture.countries)) {
      expect(code).toMatch(/^[A-Z]{2}$/);
      expectText(country.name);
      expect(country.visa.default).toBeDefined();
      expect(country.transit.default).toBeDefined();
      expect(Object.values(travelFixture.airports)).toContain(code);
    }
    for (const [airport, country] of Object.entries(travelFixture.airports)) {
      expect(airport).toMatch(/^[A-Z]{3}$/);
      expect(country).toMatch(/^[A-Z]{2}$/);
    }
  });

  it('answers the visa rule of the nationality, with health and document rules', async () => {
    const answer = await rules(TRIP);
    expectTravelRequirements(answer);
    expect(answer).toMatchObject({
      origin: 'DEL',
      destination: 'DXB',
      nationality: 'IN',
      destinationCountry: 'AE',
      visa: { type: 'e_visa', required: true, maxStayDays: 30 },
      transit: [],
      summary:
        'An electronic visa is required for IN passport holders travelling to United Arab Emirates.',
    });
    expect(answer.visa.applyUrl).toBe('https://www.ota.com/visa/ae');
    expect(answer.documents[0]).toMatchObject({ type: 'passport', minValidityMonths: 6 });
    expect(answer.health).toEqual(travelFixture.countries.AE.health);

    const british = await rules(TRIP.replace('nationality=IN', 'nationality=gb'));
    expect(british.visa).toMatchObject({ type: 'visa_on_arrival', required: true });
    const other = await rules(TRIP.replace('nationality=IN', 'nationality=BR'));
    expect(other.visa).toMatchObject({ type: 'visa_required', required: true });
    const exempt = await rules(
      'origin=DEL&destination=BKK&nationality=IN&departureDate=2027-03-01'
    );
    expectTravelRequirements(exempt);
    expect(exempt.visa).toEqual({
      type: 'not_required',
      required: false,
      maxStayDays: 60,
      description: 'Visa exemption for tourism.',
    });
  });

  it('knows domestic trips and citizens of the destination', async () => {
    const domestic = await rules(
      'origin=DEL&destination=GOI&nationality=IN&departureDate=2027-03-01'
    );
    expectTravelRequirements(domestic);
    expect(domestic).toMatchObject({
      destinationCountry: 'IN',
      visa: { type: 'not_required', required: false },
      health: [],
      summary: 'Domestic flight: no visa or passport needed.',
    });
    expect(domestic.documents.map((d) => d.type)).toEqual(['photo_id']);

    const citizen = await rules(
      'origin=DXB&destination=DEL&nationality=IN&departureDate=2027-03-01'
    );
    expectTravelRequirements(citizen);
    expect(citizen.visa).toEqual({ type: 'not_required', required: false });
    expect(citizen.documents.map((d) => d.type)).toEqual(['passport']);
    expect(citizen.health).toEqual(travelFixture.countries.IN.health);

    // A foreigner on a domestic sector still needs the visa of the country.
    const visitor = await rules(
      'origin=DEL&destination=GOI&nationality=GB&departureDate=2027-03-01'
    );
    expect(visitor.visa.type).toBe('e_visa');
  });

  it('adds one transit rule per connection country and flags a stay beyond the visa', async () => {
    const answer = await rules(
      'origin=DEL&destination=JFK&nationality=IN&departureDate=2027-03-01&transitCountries=gb,AE,GB&transitCountries=KE,IN'
    );
    expectTravelRequirements(answer);
    expect(answer.destinationCountry).toBe('US');
    expect(answer.visa.type).toBe('unknown');
    expect(answer.summary).toBe('Visa rules are not on file for US.');
    expect(answer.transit).toEqual([
      {
        country: 'GB',
        visaRequired: true,
        description: travelFixture.countries.GB.transit.IN.description,
      },
      {
        country: 'AE',
        visaRequired: false,
        description: 'No visa for airside transit of up to 24 hours.',
      },
      {
        country: 'KE',
        visaRequired: false,
        description: 'No transit rules on file; check with the airline.',
      },
    ]);

    const long = await rules(`${TRIP}&returnDate=2027-04-15`);
    expect(long.summary).toMatch(/Your stay of 45 days exceeds the 30 days allowed\.$/);
    const short = await rules(`${TRIP}&returnDate=2027-03-10`);
    expect(short.summary).not.toMatch(/exceeds/);
  });

  it('answers 404 for a destination whose country is unknown and 422 for bad parameters', async () => {
    const unknown = await call(`${TRAVEL}?${TRIP.replace('DXB', 'ZZZ')}`);
    expectProblem(unknown, 404, 'NOT_FOUND');
    expect(unknown.body.detail).toBe('Unknown destination ZZZ');

    const bad = (query) => call(`${TRAVEL}?${query}`);
    expectInvalid(await bad('destination=DXB&nationality=IN&departureDate=2027-03-01'), 'origin');
    expectInvalid(await bad(TRIP.replace('destination=DXB', 'destination=DUBAI')), 'destination');
    expectInvalid(await bad(TRIP.replace('nationality=IN', 'nationality=IND')), 'nationality');
    expectInvalid(await bad('origin=DEL&destination=DXB&nationality=IN'), 'departureDate');
    expectInvalid(await bad(TRIP.replace('2027-03-01', '2027-02-30')), 'departureDate');
    expectInvalid(await bad(`${TRIP}&returnDate=01-04-2027`), 'returnDate');
    expectInvalid(await bad(`${TRIP}&returnDate=2027-02-28`), 'returnDate');
    expectInvalid(await bad(`${TRIP}&transitCountries=AE,GBR`), 'transitCountries');
    const many = 'AA,AB,AC,AD,AE,AF,AG,AH,AI,AJ,AK';
    expectInvalid(await bad(`${TRIP}&transitCountries=${many}`), 'transitCountries');
  });
});

// ── announcements ────────────────────────────────────────────────────────────────────────────────

describe('content handlers: announcements', () => {
  beforeEach(() => use());

  it('fixture records have the Announcement shape', () => {
    for (const notice of announcementsFixture) expectAnnouncement(wire(notice));
  });

  it('answers the live notices of the market, most severe first', async () => {
    const list = await data('/v1/content/announcements?market=IN');
    expect(list.map((a) => [a.id, a.severity])).toEqual([
      ['ann_fr_strike', 'critical'],
      ['ann_del_fog', 'warning'],
      ['ann_maintenance', 'info'],
    ]);
    for (const notice of list) expectAnnouncement(notice);
    const global = await data('/v1/content/announcements');
    expect(global.map((a) => a.id)).toEqual(['ann_fr_strike']);
    const hindi = await data('/v1/content/announcements', {
      headers: { 'X-Market': 'IN', 'Accept-Language': 'hi-IN' },
    });
    expect(hindi[1]).toMatchObject({ id: 'ann_del_fog', title: 'दिल्ली में कोहरे से देरी' });
    expect(hindi[1].airports).toEqual(['DEL']);
  });

  it('checks the window of a notice against the clock', async () => {
    server.use(...createHandlers({ now: () => Date.parse('2026-05-22T12:00:00Z') }));
    const during = await data('/v1/content/announcements?market=IN');
    expect(during.map((a) => a.id)).toEqual([
      'ann_fr_strike',
      'ann_del_fog',
      'ann_cyclone_2026',
      'ann_maintenance',
    ]);
    server.use(...createHandlers({ now: () => Date.parse('2025-12-31T00:00:00Z') }));
    const before = await data('/v1/content/announcements?market=IN');
    expect(before.map((a) => a.id)).toEqual(['ann_del_fog', 'ann_maintenance']);
    expectInvalid(await call('/v1/content/announcements?market=%20%2F'), 'market');
  });
});

// ── state ────────────────────────────────────────────────────────────────────────────────────────

describe('content handlers: state', () => {
  it('seeds the content.* collections of the db and reads them on every request', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    for (const name of [
      'banners',
      'deals',
      'offers',
      'faq',
      'policies',
      'pages',
      'destinations',
      'travelRules',
      'airlinePolicies',
      'airports',
      'announcements',
    ]) {
      expect(db.has(`content.${name}`), name).toBe(true);
      expect(db.collection(`content.${name}`).size, name).toBeGreaterThan(0);
    }
    expect(db.collection('content.policies').size).toBe(policiesFixture.length);

    // A record added, changed or removed at run time shows on the next request.
    db.collection('content.policies').set('gdpr', {
      key: 'gdpr',
      version: '1',
      title: 'GDPR notice',
      html: '<p>Notice.</p>',
      updatedAt: '2027-01-01T00:00:00Z',
    });
    expect((await data('/v1/content/policies/gdpr')).title).toBe('GDPR notice');
    const terms = db.collection('content.policies').get('terms');
    db.collection('content.policies').set('terms', { ...terms, version: '2027-01-10' });
    expect((await data('/v1/content/policies/terms')).version).toBe('2027-01-10');
    db.collection('content.banners').delete('bnr_checkout_protect');
    expect(await data('/v1/content/banners?slot=checkout')).toEqual([]);
    db.collection('content.announcements').set('ann_new', {
      id: 'ann_new',
      severity: 'critical',
      category: 'maintenance',
      title: 'Bookings paused',
      message: 'Back in ten minutes.',
    });
    expect((await data('/v1/content/announcements')).map((a) => a.id)).toEqual([
      'ann_fr_strike',
      'ann_new',
    ]);
  });

  it('shares its records through options.db and never overwrites what is there', async () => {
    const db = createMockDb({ now: () => NOW });
    db.collection('content.pages').set('about-us', {
      slug: 'about-us',
      title: 'About (custom)',
      html: '<p>Custom.</p>',
      seo: {},
    });
    createHandlers({ db });
    db.collection('content.airports').delete('BOM');
    // A second backend on the same db (as createAllHandlers({ db }) builds) sees the same records.
    server.use(...createHandlers({ db, baseUrl: 'https://cms.example.test', now: () => NOW }));
    const other = { base: 'https://cms.example.test' };
    expect((await data('/v1/content/pages/about-us', other)).title).toBe('About (custom)');
    expect((await data('/v1/content/pages/contact', other)).title).toBe('Contact us');
    // Seeding again restores a fixture record that was removed, not one that was replaced.
    expect(db.collection('content.airports').has('BOM')).toBe(true);
    expect(db.collection('content.pages').get('about-us').title).toBe('About (custom)');
  });

  it('keeps separate backends apart and never leaks a record by reference', async () => {
    const a = createMockDb();
    const b = createMockDb();
    createHandlers({ db: a });
    use({ db: b });
    a.collection('content.policies').delete('terms');
    expect((await data('/v1/content/policies/terms')).key).toBe('terms');
    const first = await data('/v1/content/airports/DEL');
    first.tips.push('mutated');
    expect((await data('/v1/content/airports/DEL')).tips).toEqual(airportsFixture[0].tips);
    expect(b.collection('content.policies').get('terms')).not.toBe(policiesFixture[0]);
    expect(policiesFixture[0].i18n.hi.title).toBe('उपयोग की शर्तें');
  });

  it('follows a db.reset(): the fixtures are seeded again and later changes still show', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    db.collection('content.policies').set('gdpr', { key: 'gdpr', version: '1', title: 'GDPR' });
    db.collection('content.policies').delete('terms');
    db.reset();
    expect(db.has('content.policies')).toBe(false);

    // Back to the fixtures, in the collections the db holds now.
    expect((await data('/v1/content/policies/terms')).version).toBe(policiesFixture[0].version);
    expectProblem(await call('/v1/content/policies/gdpr'), 404, 'NOT_FOUND');
    expect(db.collection('content.policies').size).toBe(policiesFixture.length);
    for (const [key, path] of Object.entries(SAMPLE)) {
      expect((await call(path, { headers: { 'X-Market': 'IN' } })).status, key).toBe(200);
    }
    expect((await data('/v1/content/banners?slot=checkout&market=IN')).map((b) => b.id)).toEqual([
      'bnr_checkout_protect',
    ]);

    // A record added after the reset is served; a collection a test emptied stays empty.
    db.collection('content.policies').set('gdpr', { key: 'gdpr', version: '2', title: 'GDPR' });
    expect((await data('/v1/content/policies/gdpr')).version).toBe('2');
    db.collection('content.faq').clear();
    expect(await data('/v1/content/faq')).toEqual([]);
  });

  it('skips a record that is not an object and reads loosely written ones', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    for (const name of ['banners', 'deals', 'offers', 'faq', 'announcements']) {
      db.collection(`content.${name}`).set('broken', null);
      db.collection(`content.${name}`).set('text', 'not a record');
    }
    db.collection('content.policies').set('broken', 'not a record');
    db.collection('content.deals').set('bare', {
      id: 'bare',
      origin: 'del',
      destination: null,
      price: { amount: '100.00', currency: 'INR' },
    });
    db.collection('content.faq').set('untagged', {
      id: 'untagged',
      question: 'Q?',
      answer: 'A',
      tags: 7,
    });
    db.collection('content.announcements').set('odd', {
      id: 'odd',
      severity: 'constructor',
      title: 'Odd severity',
      message: 'Sorted last.',
    });

    const market = { headers: { 'X-Market': 'IN' } };
    expect((await data('/v1/content/banners?slot=home_hero', market)).length).toBeGreaterThan(0);
    expect((await data('/v1/content/offers', market)).length).toBeGreaterThan(0);
    expect((await data('/v1/content/deals?from=DEL&limit=50', market)).map((d) => d.id)).toContain(
      'bare'
    );
    expect(await data('/v1/content/deals?to=GOI&limit=50', market)).not.toContainEqual(
      expect.objectContaining({ id: 'bare' })
    );
    expect((await data('/v1/content/faq?q=q')).map((f) => f.id)).toContain('untagged');
    const notices = await data('/v1/content/announcements', market);
    expect(notices[notices.length - 1].id).toBe('odd');
    expectProblem(await call('/v1/content/policies/broken'), 404, 'NOT_FOUND');
  });

  it('answers unknown visa rules for a country whose rule record is incomplete', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    const rules = db.collection('content.travelRules');
    rules.set('AE', { name: 'United Arab Emirates' });
    let answer = await data(`${TRAVEL}?${TRIP}&transitCountries=QA`);
    expectTravelRequirements(answer);
    expect(answer.visa).toMatchObject({ type: 'unknown', required: true });

    rules.set('AE', { visa: { default: { type: 'on_request', maxStayDays: 14 } }, health: 'none' });
    rules.set('QA', { name: 'Qatar', transit: 'none' });
    answer = await data(`${TRAVEL}?${TRIP}&transitCountries=QA`);
    expectTravelRequirements(answer);
    expect(answer.visa).toEqual({ type: 'unknown', maxStayDays: 14, required: true });
    expect(answer.summary).toBe(
      'Visa rules are not on file for IN passport holders travelling to AE.'
    );
    expect(answer.health).toEqual([]);
    expect(answer.transit).toEqual([
      { country: 'QA', visaRequired: false, description: expect.any(String) },
    ]);

    rules.set('AE', 'not a record');
    answer = await data(`${TRAVEL}?${TRIP}`);
    expect(answer.visa.type).toBe('unknown');
  });

  it('answers a problem document, not a bare exception, when a record cannot be read', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    db.collection('content.banners').set('trap', {
      get slot() {
        throw new Error('unreadable record');
      },
    });
    const res = await call('/v1/content/banners?slot=home_hero');
    expectProblem(res, 500, 'INTERNAL_ERROR');
    expect(res.body.detail).toBe('The content mock failed: unreadable record');
    // The other routes are unaffected.
    expect((await call('/v1/content/faq')).status).toBe(200);
  });

  it('resolves an airport it does not know through the shared places catalogue', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    const query = 'origin=DEL&destination=HKT&nationality=IN&departureDate=2027-03-01';
    expectProblem(await call(`${TRAVEL}?${query}`), 404, 'NOT_FOUND');
    db.collection('places.catalog').set('HKT', { code: 'HKT', type: 'airport', countryCode: 'th' });
    const answer = await data(`${TRAVEL}?${query}`);
    expectTravelRequirements(answer);
    expect(answer).toMatchObject({ destinationCountry: 'TH', visa: { type: 'not_required' } });
  });
});

// ── scenarios and options ────────────────────────────────────────────────────────────────────────

describe('content handlers: error scenarios', () => {
  it('forces a scenario per endpoint key through options.scenarios', async () => {
    use({ scenarios: { 'content.faq': 'server-error', 'content.policy': 'unavailable' } });
    const failed = await call('/v1/content/faq');
    expectProblem(failed, 500, 'INTERNAL_ERROR');
    const down = await call('/v1/content/policies/terms');
    expectProblem(down, 503, 'SERVER_UNAVAILABLE');
    expect(down.headers.get('retry-after')).toBe('1');
    expect((await call('/v1/content/deals')).status).toBe(200);
  });

  it("forces a scenario on every route with '*', the specific key winning", async () => {
    use({ scenarios: { '*': 'rate-limited', 'content.page': 'empty' }, retryAfterSec: 7 });
    for (const [key, path] of Object.entries(SAMPLE)) {
      if (key === 'content.page') continue;
      const res = await call(path);
      expectProblem(res, 429, 'RATE_LIMITED');
      expect(res.headers.get('retry-after'), key).toBe('7');
      expect(res.body.retryAfter).toBe(7);
    }
    expect((await call(SAMPLE['content.page'])).body).toEqual({ data: null });
  });

  it('selects a scenario per request with the X-Mock-Scenario header', async () => {
    use({ scenarios: { 'content.deals': 'server-error' } });
    const header = (name) => ({ headers: { 'X-Mock-Scenario': name } });
    expectProblem(
      await call('/v1/content/banners?slot=checkout', header('server-error')),
      500,
      'INTERNAL_ERROR'
    );
    expectProblem(
      await call('/v1/content/airports/DEL', header('unavailable')),
      503,
      'SERVER_UNAVAILABLE'
    );
    expectProblem(await call('/v1/content/offers', header('rate-limited')), 429, 'RATE_LIMITED');
    // The header wins over options.scenarios; an unknown name falls back to it.
    expect((await call('/v1/content/deals', header('empty'))).body).toEqual({ data: [] });
    expectProblem(await call('/v1/content/deals', header('nonsense')), 500, 'INTERNAL_ERROR');
    expect((await call('/v1/content/banners?slot=checkout', header('nonsense'))).status).toBe(200);
  });

  it('the empty scenario answers [] for lists and null for single records, uncacheable', async () => {
    use({ scenarios: { '*': 'empty' } });
    for (const [key, path] of Object.entries(SAMPLE)) {
      const res = await call(path);
      expect(res.status, key).toBe(200);
      expect(res.body, key).toEqual({ data: SINGLE.includes(key) ? null : [] });
      expect(res.headers.get('cache-control'), key).toBe('private, no-store');
    }
  });

  it('echoes X-Request-Id in a problem document and numbers the others', async () => {
    use();
    const echoed = await call('/v1/content/pages/nope', { headers: { 'X-Request-Id': 'req_abc' } });
    expectProblem(echoed, 404, 'NOT_FOUND');
    expect(echoed.body.requestId).toBe('req_abc');
    const first = await call('/v1/content/pages/nope');
    const second = await call('/v1/content/pages/nope');
    expect(first.body.requestId).toBe('req_mock_1');
    expect(second.body.requestId).toBe('req_mock_2');
  });

  it('takes the request ids from the id sequence of the db (no counter of its own)', async () => {
    const db = createMockDb({ now: () => NOW });
    use({ db });
    expect((await call('/v1/content/pages/nope')).body.requestId).toBe('req_mock_1');
    expect(db.nextId('req_mock')).toBe('req_mock_2');
    expect((await call('/v1/content/pages/nope')).body.requestId).toBe('req_mock_3');
    db.reset();
    expect((await call('/v1/content/pages/nope')).body.requestId).toBe('req_mock_1');
  });
});

describe('content handlers: options', () => {
  it('listens on options.baseUrl and on overridden endpoint paths', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://staging.ota.test/',
        now: () => NOW,
        endpoints: {
          'content.policy': '/cms/legal/{id}',
          'content.faq': { method: 'GET', path: '/cms/help' },
        },
      })
    );
    const base = 'https://staging.ota.test';
    expect((await data('/cms/legal/cookie', { base })).key).toBe('cookie');
    expect(await data('/cms/help?category=payment', { base })).toHaveLength(1);
    expect((await data('/v1/content/pages/contact', { base })).slug).toBe('contact');
    expectProblem(await call('/cms/legal/nope', { base }), 404, 'NOT_FOUND');
  });

  it('replaces or removes Cache-Control through options.cacheControl', async () => {
    use({
      cacheControl: {
        '*': 'public, max-age=30',
        'content.policy': null,
        'content.deals': 'no-store',
      },
    });
    expect((await call('/v1/content/policies/terms')).headers.get('cache-control')).toBeNull();
    expect((await call('/v1/content/deals')).headers.get('cache-control')).toBe('no-store');
    expect((await call('/v1/content/faq')).headers.get('cache-control')).toBe('public, max-age=30');
    expect((await call(`${TRAVEL}?${TRIP}`)).headers.get('cache-control')).toBe(
      'public, max-age=30'
    );
  });

  it('applies delayMs, ignores requireAuth and tolerates bad options', async () => {
    server.use(...createHandlers({ delayMs: 30, requireAuth: true, now: () => NOW }));
    const started = Date.now();
    expect((await call('/v1/content/pages/contact')).status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);

    server.use(...createHandlers(null));
    expect((await call('/v1/content/policies/terms')).status).toBe(200);
    server.use(
      ...createHandlers({ db: {}, scenarios: 'x', cacheControl: 3, delayMs: -1, now: 'soon' })
    );
    expect((await call('/v1/content/policies/terms')).status).toBe(200);
  });
});
