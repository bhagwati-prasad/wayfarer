// Tests for src/mock/handlers/places.js: every route of the in-memory reference-data backend
// answers with the shapes of src/types.js ({ data, meta? } envelopes on success, RFC 9457 problem
// documents on failure), the fixtures match those shapes, the autocomplete matches as documented,
// the catalogues are shared through options.db (looked up on every request, seeded again after
// db.reset()) and the error scenarios are selectable.
// Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in between).
import { describe, it, expect, beforeEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/places.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';

const BASE = 'https://api.ota.com';
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures/places');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const PLACE_KEYS = [
  'code',
  'type',
  'name',
  'city',
  'cityCode',
  'country',
  'countryCode',
  'tz',
  'lat',
  'lng',
  'airports',
  'distanceKm',
];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

// `Connection: close` keeps MSW's intercepted keep-alive socket from being reused across tests
// (each reuse adds a `secureConnect` once-listener, which trips Node's MaxListeners warning).
async function call(path, { headers, base = BASE } = {}) {
  const response = await fetch(`${base}${path}`, { headers: { Connection: 'close', ...headers } });
  const type = response.headers.get('content-type') || '';
  const body = /json/.test(type) ? await response.json() : await response.text();
  return { status: response.status, body, headers: response.headers, type };
}

function expectOnlyKeys(value, keys) {
  expect(Object.keys(value).filter((k) => !keys.includes(k))).toEqual([]);
}

function isTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function expectPlace(p, { nested = false } = {}) {
  expectOnlyKeys(p, PLACE_KEYS);
  expect(p.code).toMatch(/^[A-Z]{3}$/);
  expect(['airport', 'city', 'metro']).toContain(p.type);
  expect(typeof p.name).toBe('string');
  expect(p.name).not.toBe('');
  expect(typeof p.city).toBe('string');
  expect(typeof p.country).toBe('string');
  expect(p.countryCode).toMatch(/^[A-Z]{2}$/);
  expect(isTimeZone(p.tz)).toBe(true);
  expect(typeof p.lat).toBe('number');
  expect(typeof p.lng).toBe('number');
  expect(Math.abs(p.lat)).toBeLessThanOrEqual(90);
  expect(Math.abs(p.lng)).toBeLessThanOrEqual(180);
  if (p.type === 'airport') {
    expect(p.cityCode).toMatch(/^[A-Z]{3}$/);
    expect(p.airports).toBeUndefined();
  } else {
    expect(nested).toBe(false);
    expect(Array.isArray(p.airports)).toBe(true);
    expect(p.airports.length).toBeGreaterThanOrEqual(2);
    for (const a of p.airports) {
      expectPlace(a, { nested: true });
      expect(a.type).toBe('airport');
      expect(a.cityCode).toBe(p.code);
    }
  }
  if (p.distanceKm !== undefined) {
    expect(typeof p.distanceKm).toBe('number');
    expect(p.distanceKm).toBeGreaterThanOrEqual(0);
  }
}

function expectMoney(m) {
  expect(m).toEqual({
    amount: expect.stringMatching(/^\d+(\.\d+)?$/),
    currency: expect.stringMatching(/^[A-Z]{3}$/),
  });
}

function expectAirline(a) {
  expectOnlyKeys(a, ['code', 'name', 'logoUrl', 'alliance', 'lowCost']);
  expect(a.code).toMatch(/^[A-Z0-9]{2}$/);
  expect(typeof a.name).toBe('string');
  expect(a.logoUrl).toBe(`${BASE}/v1/airlines/${a.code}/logo`);
  if (a.alliance !== undefined) expect(typeof a.alliance).toBe('string');
  expect(typeof a.lowCost).toBe('boolean');
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.type).toMatch(/^application\/problem\+json/);
  expect(res.body).toMatchObject({
    type: `${BASE}/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    status,
    code,
  });
  expect(typeof res.body.title).toBe('string');
  expect(typeof res.body.detail).toBe('string');
  expect(typeof res.body.requestId).toBe('string');
  expect(res.headers.get('x-request-id')).toBe(res.body.requestId);
}

const codes = (list) => list.map((p) => p.code);

beforeEach(() => {
  server.use(...createHandlers());
});

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

describe('fixtures', () => {
  it('ships only the documented JSON files', () => {
    expect(readdirSync(FIXTURES).sort()).toEqual([
      'aircraft.json',
      'airlines.json',
      'alliances.json',
      'countries.json',
      'currencies.json',
      'fx.json',
      'places.json',
      'popular-routes.json',
      'popular.json',
    ]);
  });

  it('places.json is a flat catalogue of about 40 valid places with city groups', () => {
    const places = fixture('places.json');
    expect(places.length).toBeGreaterThanOrEqual(38);
    expect(places.length).toBeLessThanOrEqual(48);
    expect(new Set(codes(places)).size).toBe(places.length);
    const groups = places.filter((p) => p.type !== 'airport');
    expect(groups.map((g) => g.type).sort()).toEqual([
      'city',
      'city',
      'metro',
      'metro',
      'metro',
      'metro',
    ]);
    for (const p of places) {
      expectOnlyKeys(
        p,
        PLACE_KEYS.filter((k) => k !== 'airports' && k !== 'distanceKm')
      );
      expect(p.code).toMatch(/^[A-Z]{3}$/);
      expect(isTimeZone(p.tz)).toBe(true);
      expect(typeof p.name).toBe('string');
      expect(typeof p.city).toBe('string');
      expect(typeof p.country).toBe('string');
      expect(p.countryCode).toMatch(/^[A-Z]{2}$/);
      expect(typeof p.lat).toBe('number');
      expect(typeof p.lng).toBe('number');
      if (p.type === 'airport') {
        expect(p.cityCode).toMatch(/^[A-Z]{3}$/);
        // a city code is either the airport itself or one of the groups
        expect(p.cityCode === p.code || codes(groups).includes(p.cityCode)).toBe(true);
      } else {
        expect(places.filter((a) => a.cityCode === p.code).length).toBeGreaterThanOrEqual(2);
      }
    }
    // every location of the Amadeus fixtures can be hydrated
    for (const code of ['AMD', 'BOM', 'DEL', 'JAI', 'AUH', 'DOH', 'DXB', 'LHR', 'BLR', 'HYD']) {
      expect(codes(places)).toContain(code);
    }
  });

  it('reference fixtures match the types of src/types.js', () => {
    const airlines = fixture('airlines.json');
    airlines.forEach(expectAirline);
    for (const code of ['6E', 'AI', 'IX', 'SG', 'BA', 'EK', 'EY', 'QR', 'QP']) {
      expect(codes(airlines)).toContain(code);
    }
    for (const a of fixture('alliances.json')) {
      expectOnlyKeys(a, ['code', 'name', 'airlines']);
      expect(a.airlines.length).toBeGreaterThan(0);
      for (const code of a.airlines) {
        expect(airlines.find((x) => x.code === code).alliance).toBe(a.name);
      }
    }
    const aircraft = fixture('aircraft.json');
    for (const a of aircraft) {
      expectOnlyKeys(a, ['code', 'name']);
      expect(a.code).toMatch(/^[A-Z0-9]{3}$/);
    }
    for (const code of ['320', '321', '738', '32N', '359', '388', '788', '789', '77W', '7M8']) {
      expect(codes(aircraft)).toContain(code);
    }
    const currencies = fixture('currencies.json');
    for (const c of currencies) {
      expectOnlyKeys(c, ['code', 'name', 'symbol', 'decimals']);
      expect(c.code).toMatch(/^[A-Z]{3}$/);
      expect(Number.isInteger(c.decimals)).toBe(true);
    }
    const places = fixture('places.json');
    const countries = fixture('countries.json');
    for (const c of countries) {
      expectOnlyKeys(c, ['code', 'name', 'dialCode', 'currency', 'flag']);
      expect(c.code).toMatch(/^[A-Z]{2}$/);
      expect(c.dialCode).toMatch(/^\+\d{1,4}$/);
      expect(codes(currencies)).toContain(c.currency);
    }
    for (const p of places) expect(codes(countries)).toContain(p.countryCode);
    const fx = fixture('fx.json');
    expect(fx.rates[fx.base]).toBe(1);
    for (const c of currencies) expect(typeof fx.rates[c.code]).toBe('number');
    expect(fx.asOf).toMatch(ISO);
    const popular = fixture('popular.json');
    for (const list of [popular.default, ...Object.values(popular.markets)]) {
      for (const code of list) expect(codes(places)).toContain(code);
    }
    for (const r of fixture('popular-routes.json')) {
      expect(codes(places)).toContain(r.origin);
      expect(codes(places)).toContain(r.destination);
      expectMoney(r.price);
    }
  });
});

// ── routing ──────────────────────────────────────────────────────────────────────────────────────

describe('routes', () => {
  it('exports default handlers and registers each route exactly once, under places.* keys only', () => {
    expect(Array.isArray(handlers)).toBe(true);
    expect(handlers.length).toBeGreaterThan(0);
    const own = createHandlers();
    const headers = own.map((h) => h.info.header);
    expect(new Set(headers).size).toBe(headers.length);
    const table = createEndpoints().all();
    const allowed = new Set(
      Object.entries(table)
        .filter(([key]) => key.startsWith('places.'))
        .map(([, e]) => `${e.method} ${BASE}${e.path.replace(/\{(\w+)\}/g, ':$1')}`)
    );
    allowed.add(`GET ${BASE}/v1/airlines/:code/logo`);
    for (const header of headers) expect(allowed.has(header)).toBe(true);
    // /v1/places/{code} is shared by places.get and places.resolveMetro: one handler
    expect(headers.filter((h) => h === `GET ${BASE}/v1/places/:code`)).toHaveLength(1);
  });

  it('answers every places.* endpoint key', async () => {
    const endpoints = createEndpoints();
    const query = {
      'places.search': '?q=del',
      'places.nearby': '?code=DEL',
      'places.getMany': '?codes=DEL',
    };
    const sample = {
      'places.get': 'DEL',
      'places.resolveMetro': 'LON',
      'places.airlines.get': 'AI',
      'places.aircraft.get': '320',
    };
    const keys = Object.keys(endpoints.all()).filter((k) => k.startsWith('places.'));
    expect(keys).toHaveLength(15);
    for (const key of keys) {
      const path = endpoints.get(key, { code: sample[key] || 'DEL' });
      const res = await call(`${path}${query[key] || ''}`);
      expect(res.status, key).toBe(200);
      expect(res.body, key).toHaveProperty('data');
    }
  });

  it('honours baseUrl and endpoint overrides', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://mock.example.test/',
        endpoints: { 'places.search': '/v2/autocomplete', 'places.get': '/v2/airports/{code}' },
      })
    );
    const search = await call('/v2/autocomplete?q=mum', { base: 'https://mock.example.test' });
    expect(codes(search.body.data)).toEqual(['BOM']);
    const one = await call('/v2/airports/BOM', { base: 'https://mock.example.test' });
    expect(one.body.data.code).toBe('BOM');
    // places.resolveMetro keeps its default path next to the overridden places.get
    const metro = await call('/v1/places/LON', { base: 'https://mock.example.test' });
    expect(metro.body.data.airports).toHaveLength(4);
  });

  it('applies delayMs and ignores requireAuth (public reference data)', async () => {
    server.use(...createHandlers({ delayMs: 40, requireAuth: true }));
    const started = Date.now();
    const res = await call('/v1/countries');
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    expect(res.status).toBe(200);
  });
});

// ── autocomplete ─────────────────────────────────────────────────────────────────────────────────

describe('GET /v1/places/search', () => {
  it('matches a code prefix and an exact code first', async () => {
    const two = await call('/v1/places/search?q=de');
    expect(two.status).toBe(200);
    expect(two.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(codes(two.body.data)[0]).toBe('DEL');
    two.body.data.forEach((p) => expectPlace(p));
    expect(two.body.meta).toMatchObject({ query: 'de', count: two.body.data.length });

    const exact = await call('/v1/places/search?q=LHR');
    expect(codes(exact.body.data)).toEqual(['LHR']);
    expect(exact.body.data[0]).toMatchObject({
      type: 'airport',
      cityCode: 'LON',
      tz: 'Europe/London',
    });
  });

  it('matches city and name prefixes, words and substrings', async () => {
    expect(codes((await call('/v1/places/search?q=mum')).body.data)).toEqual(['BOM']);
    expect(codes((await call('/v1/places/search?q=Indira%20Gandhi')).body.data)).toEqual(['DEL']);
    expect(codes((await call('/v1/places/search?q=heathrow')).body.data)).toEqual(['LHR']);
    expect(codes((await call('/v1/places/search?q=delhi')).body.data)).toEqual(['DEL']);
    expect(codes((await call('/v1/places/search?q=changi')).body.data)).toEqual(['SIN']);
    expect(codes((await call('/v1/places/search?q=galuru')).body.data)).toEqual(['BLR']);
    expect((await call('/v1/places/search?q=zzzz')).body.data).toEqual([]);
  });

  it('returns a matching city group with its child airports and absorbs them', async () => {
    const res = await call('/v1/places/search?q=lon');
    expect(codes(res.body.data)).toEqual(['LON']);
    const [london] = res.body.data;
    expectPlace(london);
    expect(london.type).toBe('metro');
    expect(codes(london.airports)).toEqual(['LHR', 'LGW', 'STN', 'LCY']);

    const york = await call('/v1/places/search?q=new');
    expect(codes(york.body.data)).toEqual(['NYC', 'DEL']);
    expect(codes(york.body.data[0].airports)).toEqual(['JFK', 'EWR', 'LGA']);

    const milan = await call('/v1/places/search?q=milan');
    expect(milan.body.data).toHaveLength(1);
    expect(milan.body.data[0]).toMatchObject({ code: 'MIL', type: 'city' });
    expect(codes(milan.body.data[0].airports)).toEqual(['MXP', 'LIN']);
  });

  it('tolerates typos (fuzzy match)', async () => {
    expect(codes((await call('/v1/places/search?q=mumbay')).body.data)).toEqual(['BOM']);
    expect(codes((await call('/v1/places/search?q=dehli')).body.data)).toEqual(['DEL']);
    expect(codes((await call('/v1/places/search?q=londn')).body.data)).toEqual(['LON']);
    expect(codes((await call('/v1/places/search?q=singapor')).body.data)).toEqual(['SIN']);
    expect(codes((await call('/v1/places/search?q=frankfrut')).body.data)).toEqual(['FRA']);
    // exact matches outrank fuzzy ones
    const paris = await call('/v1/places/search?q=paris');
    expect(codes(paris.body.data)[0]).toBe('PAR');
  });

  it('filters by types and country, and limits', async () => {
    const airports = await call('/v1/places/search?q=london&types=airport');
    expect(codes(airports.body.data)).toEqual(['LCY', 'LGW', 'LHR', 'STN']);
    airports.body.data.forEach((p) => expect(p.type).toBe('airport'));

    const metros = await call('/v1/places/search?q=london&types=city,metro');
    expect(codes(metros.body.data)).toEqual(['LON']);

    const repeated = await call('/v1/places/search?q=seoul&types=city&types=metro');
    expect(codes(repeated.body.data)).toEqual(['SEL']);

    const india = await call('/v1/places/search?q=in&country=in&limit=50');
    expect(india.body.data.length).toBeGreaterThan(0);
    india.body.data.forEach((p) => expect(p.countryCode).toBe('IN'));

    const limited = await call('/v1/places/search?q=international&limit=3');
    expect(limited.body.data).toHaveLength(3);
    expect(limited.body.meta.total).toBeGreaterThan(3);
    const byDefault = await call('/v1/places/search?q=international');
    expect(byDefault.body.data).toHaveLength(8);
  });

  it('ranks equal matches by distance from lat / lng and reports distanceKm', async () => {
    const nearDelhi = await call('/v1/places/search?q=international&limit=50&lat=28.6&lng=77.2');
    const first = nearDelhi.body.data[0];
    expect(first.code).toBe('DEL');
    expect(first.distanceKm).toBeLessThan(20);
    const distances = nearDelhi.body.data.map((p) => p.distanceKm);
    expect(distances.every((d) => typeof d === 'number')).toBe(true);
    const nearNewYork = await call('/v1/places/search?q=international&limit=50&lat=40.7&lng=-74');
    expect(['JFK', 'EWR']).toContain(nearNewYork.body.data[0].code);
  });

  it('echoes the requested language in meta', async () => {
    const byQuery = await call('/v1/places/search?q=del&lang=hi-IN');
    expect(byQuery.body.meta.lang).toBe('hi-IN');
    const byHeader = await call('/v1/places/search?q=del', {
      headers: { 'Accept-Language': 'fr-FR' },
    });
    expect(byHeader.body.meta.lang).toBe('fr-FR');
  });

  it('answers 422 for malformed parameters', async () => {
    const short = await call('/v1/places/search?q=d');
    expectProblem(short, 422, 'VALIDATION_FAILED');
    expect(short.body.fieldErrors).toEqual({ q: ['must be at least 2 characters'] });
    expectProblem(await call('/v1/places/search'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/search?q=del&types=planet'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/search?q=del&limit=0'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/search?q=del&limit=51'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/search?q=del&country=IND'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/search?q=del&lat=99&lng=0'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/search?q=del&lat=10'), 422, 'VALIDATION_FAILED');
  });
});

// ── nearby / popular / geo-IP ────────────────────────────────────────────────────────────────────

describe('GET /v1/places/nearby', () => {
  it('lists airports around a code, nearest first, without the origin', async () => {
    const res = await call('/v1/places/nearby?code=lhr');
    expect(res.status).toBe(200);
    expect(codes(res.body.data)).toEqual(['LCY', 'LGW', 'STN']);
    res.body.data.forEach((p) => {
      expectPlace(p);
      expect(p.type).toBe('airport');
      expect(p.distanceKm).toBeGreaterThan(0);
      expect(p.distanceKm).toBeLessThanOrEqual(200);
    });
    const km = res.body.data.map((p) => p.distanceKm);
    expect([...km].sort((a, b) => a - b)).toEqual(km);
    expect(res.body.meta).toMatchObject({ origin: { code: 'LHR' }, radiusKm: 200 });
  });

  it('lists airports around coordinates, honouring radiusKm and limit', async () => {
    const res = await call('/v1/places/nearby?lat=19.07&lng=72.87');
    expect(codes(res.body.data)).toEqual(['BOM']);
    expect(res.body.data[0].distanceKm).toBeLessThan(10);

    const wide = await call('/v1/places/nearby?lat=19.07&lng=72.87&radiusKm=700&limit=50');
    expect(codes(wide.body.data)).toEqual(['BOM', 'GOI', 'AMD', 'HYD']);
    const limited = await call('/v1/places/nearby?lat=19.07&lng=72.87&radiusKm=700&limit=2');
    expect(codes(limited.body.data)).toEqual(['BOM', 'GOI']);
    const tiny = await call('/v1/places/nearby?code=SYD&radiusKm=50');
    expect(tiny.body.data).toEqual([]);
  });

  it('answers 404 for an unknown code and 422 for a missing or malformed origin', async () => {
    expectProblem(await call('/v1/places/nearby?code=ZZZ'), 404, 'NOT_FOUND');
    expectProblem(await call('/v1/places/nearby'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/nearby?lat=1&lng=999'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/nearby?code=DEL&radiusKm=0'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places/nearby?code=DEL&limit=x'), 422, 'VALIDATION_FAILED');
  });

  it('answers 422 for an origin that has no coordinates instead of an empty list', async () => {
    const db = createMockDb();
    server.use(...createHandlers({ db }));
    const bare = { ...db.collection('places.catalog').get('LON') };
    delete bare.lat;
    delete bare.lng;
    db.collection('places.catalog').set('LON', bare);
    const res = await call('/v1/places/nearby?code=LON');
    expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(res.body.fieldErrors).toEqual({ code: ['must name a place with coordinates'] });
    // a group with coordinates still works
    expect(codes((await call('/v1/places/nearby?code=PAR&radiusKm=60')).body.data)).toEqual(
      expect.arrayContaining(['CDG', 'ORY'])
    );
  });
});

describe('GET /v1/places/popular', () => {
  it('lists the default popular places, groups with their airports', async () => {
    const res = await call('/v1/places/popular');
    expect(codes(res.body.data)).toEqual(fixture('popular.json').default);
    res.body.data.forEach((p) => expectPlace(p));
    expect(res.body.data.find((p) => p.code === 'LON').airports).toHaveLength(4);
    expect(res.body.meta).toEqual({ market: null });
  });

  it('follows the market (query or X-Market), from and limit', async () => {
    const india = await call('/v1/places/popular?market=IN');
    expect(codes(india.body.data)).toEqual(fixture('popular.json').markets.IN);
    expect(india.body.meta).toEqual({ market: 'IN' });
    const header = await call('/v1/places/popular', { headers: { 'X-Market': 'gb' } });
    expect(codes(header.body.data)).toEqual(fixture('popular.json').markets.GB);

    const fromDelhi = await call('/v1/places/popular?market=IN&from=DEL&limit=3');
    expect(codes(fromDelhi.body.data)).toEqual(['BOM', 'BLR', 'GOI']);
    // an airport origin also hides its own metro
    const fromHeathrow = await call('/v1/places/popular?market=GB&from=LHR');
    expect(codes(fromHeathrow.body.data)).not.toContain('LON');
    expectProblem(await call('/v1/places/popular?from=ZZZ'), 404, 'NOT_FOUND');
    expectProblem(await call('/v1/places/popular?limit=-1'), 422, 'VALIDATION_FAILED');
  });
});

describe('GET /v1/places/geoip', () => {
  it('locates the caller by IP (default DEL, X-Mock-Geo, options.geo) and never allows caching', async () => {
    const res = await call('/v1/places/geoip');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expectPlace(res.body.data);
    expect(res.body.data.code).toBe('DEL');
    expect(res.body.meta).toEqual({ via: 'ip' });

    const marked = await call('/v1/places/geoip', { headers: { 'X-Mock-Geo': 'bom' } });
    expect(marked.body.data.code).toBe('BOM');
    const none = await call('/v1/places/geoip', { headers: { 'X-Mock-Geo': 'none' } });
    expect(none.status).toBe(200);
    expect(none.body.data).toBeNull();

    server.use(...createHandlers({ geo: 'LHR' }));
    expect((await call('/v1/places/geoip')).body.data.code).toBe('LHR');
    server.use(...createHandlers({ geo: null }));
    expect((await call('/v1/places/geoip')).body.data).toBeNull();
  });

  it('resolves coordinates to the nearest airport', async () => {
    const res = await call('/v1/places/geoip?lat=12.97&lng=77.59');
    expect(res.body.data.code).toBe('BLR');
    expect(res.body.data.distanceKm).toBeLessThan(40);
    expect(res.body.meta).toEqual({ via: 'coordinates' });
    expectProblem(await call('/v1/places/geoip?lat=abc&lng=1'), 422, 'VALIDATION_FAILED');
  });
});

// ── lookups by code ──────────────────────────────────────────────────────────────────────────────

describe('GET /v1/places and /v1/places/{code}', () => {
  it('resolves a batch of codes and reports the unknown ones', async () => {
    const res = await call('/v1/places?codes=del,LON,ZZZ,BOM,DEL');
    expect(res.status).toBe(200);
    expect(codes(res.body.data)).toEqual(['DEL', 'LON', 'BOM']);
    res.body.data.forEach((p) => expectPlace(p));
    expect(res.body.data[1].airports).toHaveLength(4);
    expect(res.body.meta).toEqual({ missing: ['ZZZ'] });

    const repeated = await call('/v1/places?codes=DEL&codes=BOM');
    expect(codes(repeated.body.data)).toEqual(['DEL', 'BOM']);
  });

  it('accepts 50 codes and rejects more, none, or malformed ones', async () => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const made = Array.from(
      { length: 51 },
      (_, i) => `Q${letters[i % 26]}${letters[(i / 26) | 0]}`
    );
    const fifty = await call(`/v1/places?codes=${made.slice(0, 50).join(',')}`);
    expect(fifty.status).toBe(200);
    expect(fifty.body.meta.missing).toHaveLength(50);
    const tooMany = await call(`/v1/places?codes=${made.join(',')}`);
    expectProblem(tooMany, 422, 'VALIDATION_FAILED');
    expect(tooMany.body.fieldErrors.codes[0]).toMatch(/at most 50/);
    expectProblem(await call('/v1/places'), 422, 'VALIDATION_FAILED');
    expectProblem(await call('/v1/places?codes=DELHI'), 422, 'VALIDATION_FAILED');
  });

  it('returns one place, a metro with its airports, and 404 for an unknown code', async () => {
    const airport = await call('/v1/places/del');
    expectPlace(airport.body.data);
    expect(airport.body.data).toMatchObject({
      code: 'DEL',
      type: 'airport',
      name: 'Indira Gandhi International Airport',
      city: 'New Delhi',
      cityCode: 'DEL',
      country: 'India',
      countryCode: 'IN',
      tz: 'Asia/Kolkata',
    });
    const metro = await call('/v1/places/TYO');
    expectPlace(metro.body.data);
    expect(codes(metro.body.data.airports)).toEqual(['HND', 'NRT']);

    const missing = await call('/v1/places/ZZZ', { headers: { 'X-Request-Id': 'req_test_1' } });
    expectProblem(missing, 404, 'NOT_FOUND');
    expect(missing.body.requestId).toBe('req_test_1');
    expect(missing.body.detail).toBe('Unknown place ZZZ');
  });
});

describe('GET /v1/routes/popular', () => {
  it('lists routes with full places and a price', async () => {
    const res = await call('/v1/routes/popular');
    expect(res.body.data).toHaveLength(10);
    for (const r of res.body.data) {
      expectOnlyKeys(r, ['origin', 'destination', 'price']);
      expectPlace(r.origin);
      expectPlace(r.destination);
      expectMoney(r.price);
    }
    expect(res.body.data[0]).toMatchObject({
      origin: { code: 'DEL' },
      destination: { code: 'BOM' },
      price: { amount: '4850.00', currency: 'INR' },
    });
  });

  it('filters by origin (also through the city of an airport) and limits', async () => {
    const delhi = await call('/v1/routes/popular?from=DEL&limit=50');
    expect(delhi.body.data.length).toBeGreaterThan(2);
    delhi.body.data.forEach((r) => expect(r.origin.code).toBe('DEL'));
    const heathrow = await call('/v1/routes/popular?from=LHR');
    expect(heathrow.body.data.map((r) => `${r.origin.code}-${r.destination.code}`)).toEqual([
      'LON-NYC',
    ]);
    expect((await call('/v1/routes/popular?limit=2')).body.data).toHaveLength(2);
    expect((await call('/v1/routes/popular?from=SYD')).body.data).toEqual([]);
    expectProblem(await call('/v1/routes/popular?from=ZZZ'), 404, 'NOT_FOUND');
  });
});

// ── reference lists ──────────────────────────────────────────────────────────────────────────────

describe('reference lists', () => {
  it('lists airlines, returns one, and serves its logo', async () => {
    const list = await call('/v1/airlines');
    expect(list.body.data).toEqual(fixture('airlines.json'));
    list.body.data.forEach(expectAirline);

    const one = await call('/v1/airlines/ai');
    expect(one.body.data).toEqual({
      code: 'AI',
      name: 'Air India',
      logoUrl: `${BASE}/v1/airlines/AI/logo`,
      alliance: 'Star Alliance',
      lowCost: false,
    });
    expectProblem(await call('/v1/airlines/ZZ'), 404, 'NOT_FOUND');

    const logo = await call('/v1/airlines/6E/logo?size=32');
    expect(logo.status).toBe(200);
    expect(logo.type).toBe('image/svg+xml');
    expect(logo.body).toMatch(/^<svg [^>]*width="32" height="32"/);
    expect(logo.body).toContain('>6E</text>');
    expectProblem(await call('/v1/airlines/ZZ/logo'), 404, 'NOT_FOUND');
  });

  it('lists alliances, countries and currencies and returns one aircraft', async () => {
    const alliances = await call('/v1/alliances');
    expect(alliances.body.data).toEqual(fixture('alliances.json'));
    expect(alliances.body.data.map((a) => a.code)).toEqual(['star', 'oneworld', 'skyteam']);

    const countries = await call('/v1/countries');
    expect(countries.body.data).toEqual(fixture('countries.json'));
    expect(countries.body.data[0]).toEqual({
      code: 'IN',
      name: 'India',
      dialCode: '+91',
      currency: 'INR',
      flag: '🇮🇳',
    });

    const currencies = await call('/v1/currencies');
    expect(currencies.body.data).toEqual(fixture('currencies.json'));
    expect(currencies.body.data.find((c) => c.code === 'JPY').decimals).toBe(0);

    const aircraft = await call('/v1/aircraft/32n');
    expect(aircraft.body.data).toEqual({ code: '32N', name: 'Airbus A320neo' });
    expectProblem(await call('/v1/aircraft/ZZZ'), 404, 'NOT_FOUND');
  });

  it('quotes FX rates against any supported base', async () => {
    const now = Date.parse('2027-03-01T10:00:00Z');
    server.use(...createHandlers({ now: () => now }));
    const usd = await call('/v1/fx');
    expect(usd.headers.get('cache-control')).toBe('public, max-age=3600');
    expectOnlyKeys(usd.body.data, ['base', 'rates', 'asOf']);
    expect(usd.body.data.base).toBe('USD');
    expect(usd.body.data.asOf).toBe('2027-03-01T10:00:00Z');
    expect(usd.body.data.rates).toEqual(fixture('fx.json').rates);

    const inr = await call('/v1/fx?base=inr');
    expect(inr.body.data.base).toBe('INR');
    expect(inr.body.data.rates.INR).toBe(1);
    expect(inr.body.data.rates.USD).toBeCloseTo(1 / 83.2, 8);
    expect(inr.body.data.rates.EUR).toBeCloseTo(0.92 / 83.2, 8);

    const header = await call('/v1/fx', { headers: { 'X-Currency': 'EUR' } });
    expect(header.body.data.base).toBe('EUR');
    const unknown = await call('/v1/fx?base=XXX');
    expectProblem(unknown, 422, 'VALIDATION_FAILED');
    expect(unknown.body.fieldErrors).toEqual({ base: ['must be a supported currency code'] });
  });
});

// ── state ────────────────────────────────────────────────────────────────────────────────────────

describe('state (options.db)', () => {
  const XXA = {
    code: 'XXA',
    type: 'airport',
    name: 'Example Field',
    city: 'Exampleville',
    cityCode: 'XXA',
    country: 'India',
    countryCode: 'IN',
    tz: 'Asia/Kolkata',
    lat: 20,
    lng: 78,
  };

  it('keeps the catalogues in the places.* collections and reads them on every request', async () => {
    const db = createMockDb();
    server.use(...createHandlers({ db }));
    for (const name of [
      'catalog',
      'airlines',
      'alliances',
      'aircraft',
      'countries',
      'currencies',
      'popular',
      'routes',
      'fx',
    ]) {
      expect(db.has(`places.${name}`)).toBe(true);
      expect(db.collection(`places.${name}`).size).toBeGreaterThan(0);
    }
    expect(db.collection('places.catalog').size).toBe(fixture('places.json').length);
    expect(db.collection('places.routes').size).toBe(fixture('popular-routes.json').length);
    expect([...db.collection('places.popular').keys()]).toEqual([
      'default',
      ...Object.keys(fixture('popular.json').markets),
    ]);
    expect(Object.fromEntries(db.collection('places.fx'))).toEqual(fixture('fx.json').rates);

    expectProblem(await call('/v1/places/XXA'), 404, 'NOT_FOUND');
    db.collection('places.catalog').set('XXA', XXA);
    expect((await call('/v1/places/XXA')).body.data).toEqual(XXA);
    expect(codes((await call('/v1/places/search?q=examplev')).body.data)).toEqual(['XXA']);
    expect((await call('/v1/places?codes=XXA,ZZZ')).body.meta.missing).toEqual(['ZZZ']);

    db.collection('places.catalog').delete('XXA');
    expectProblem(await call('/v1/places/XXA'), 404, 'NOT_FOUND');

    db.collection('places.airlines').set('ZZ', { code: 'ZZ', name: 'Zed Air', lowCost: true });
    expect((await call('/v1/airlines/ZZ')).body.data.name).toBe('Zed Air');
    db.collection('places.aircraft').delete('320');
    expectProblem(await call('/v1/aircraft/320'), 404, 'NOT_FOUND');
  });

  it('serves the popular lists, routes and FX rates from their collections', async () => {
    const db = createMockDb();
    server.use(...createHandlers({ db }));
    db.collection('places.popular').set('FR', ['PAR', 'ZZZ', 'LON']);
    const france = await call('/v1/places/popular?market=fr');
    expect(codes(france.body.data)).toEqual(['PAR', 'LON']);
    expect(france.body.meta).toEqual({ market: 'FR' });
    db.collection('places.popular').set('default', ['SYD']);
    expect(codes((await call('/v1/places/popular?market=ZZ')).body.data)).toEqual(['SYD']);
    db.collection('places.popular').delete('default');
    expect((await call('/v1/places/popular')).body.data).toEqual([]);

    db.collection('places.routes').clear();
    db.collection('places.routes').set('SYD-SIN', {
      origin: 'SYD',
      destination: 'SIN',
      price: { amount: '612.00', currency: 'AUD' },
    });
    const routes = await call('/v1/routes/popular');
    expect(routes.body.data).toHaveLength(1);
    expect(routes.body.data[0]).toMatchObject({
      origin: { code: 'SYD' },
      destination: { code: 'SIN' },
      price: { amount: '612.00', currency: 'AUD' },
    });
    // the stored route is not the object that was answered
    routes.body.data[0].price.amount = '1.00';
    expect(db.collection('places.routes').get('SYD-SIN').price.amount).toBe('612.00');

    db.collection('places.fx').set('INR', 100);
    db.collection('places.fx').set('XTS', 2);
    db.collection('places.fx').delete('EUR');
    const fx = (await call('/v1/fx')).body.data;
    expect(fx.rates.INR).toBe(100);
    expect(fx.rates.XTS).toBe(2);
    expect(fx.rates.EUR).toBeUndefined();
    expect((await call('/v1/fx?base=XTS')).body.data.rates.INR).toBe(50);
    expectProblem(await call('/v1/fx?base=EUR'), 422, 'VALIDATION_FAILED');
  });

  it('seeds again after db.reset() and never serves a collection it held before', async () => {
    const db = createMockDb();
    server.use(...createHandlers({ db }));
    db.collection('places.catalog').set('XXA', XXA);
    expect((await call('/v1/places/XXA')).status).toBe(200);

    db.reset();
    expect(db.has('places.catalog')).toBe(false);
    expect((await call('/v1/places/DEL')).body.data.code).toBe('DEL');
    expect(db.collection('places.catalog').size).toBe(fixture('places.json').length);
    expect(db.collection('places.airlines').size).toBe(fixture('airlines.json').length);
    // what was added before the reset is gone, what is added after it is served
    expectProblem(await call('/v1/places/XXA'), 404, 'NOT_FOUND');
    db.collection('places.airlines').set('ZZ', { code: 'ZZ', name: 'Zed Air', lowCost: true });
    expect((await call('/v1/airlines/ZZ')).body.data.name).toBe('Zed Air');
    expect((await call('/v1/airlines/ZZ/logo')).status).toBe(200);
    expect(codes((await call('/v1/places/popular')).body.data)).toEqual(
      fixture('popular.json').default
    );
    expect((await call('/v1/routes/popular')).body.data).toHaveLength(10);
    expect((await call('/v1/fx')).body.data.rates.INR).toBe(83.2);
  });

  it('seeds once per db: a second handler set does not bring back what a test removed', async () => {
    const db = createMockDb();
    server.use(...createHandlers({ db, baseUrl: 'https://one.example.test' }));
    db.collection('places.catalog').delete('DEL');
    db.collection('places.aircraft').delete('320');
    server.use(...createHandlers({ db, baseUrl: 'https://two.example.test' }));
    for (const base of ['https://one.example.test', 'https://two.example.test']) {
      expectProblem(await call('/v1/places/DEL', { base }), 404, 'NOT_FOUND');
      expectProblem(await call('/v1/aircraft/320', { base }), 404, 'NOT_FOUND');
      expect((await call('/v1/places/BOM', { base })).status).toBe(200);
    }
  });

  it('numbers its request ids from the id sequence of the db', async () => {
    const db = createMockDb();
    server.use(...createHandlers({ db }));
    expect((await call('/v1/places/ZZZ')).body.requestId).toBe('req_mock_1');
    expect((await call('/v1/airlines/ZZ')).body.requestId).toBe('req_mock_2');
    expect(db.nextId('req_mock')).toBe('req_mock_3');
    // a private backend counts on its own
    server.use(...createHandlers());
    expect((await call('/v1/places/ZZZ')).body.requestId).toBe('req_mock_1');
  });

  it('shares one db between handler sets and isolates private ones', async () => {
    const db = createMockDb();
    server.use(
      ...createHandlers({ db, baseUrl: 'https://one.example.test' }),
      ...createHandlers({ db, baseUrl: 'https://two.example.test' })
    );
    db.collection('places.catalog').set('XXA', XXA);
    for (const base of ['https://one.example.test', 'https://two.example.test']) {
      expect((await call('/v1/places/XXA', { base })).body.data.code).toBe('XXA');
    }
    // the default backend of beforeEach has its own private db
    expectProblem(await call('/v1/places/XXA'), 404, 'NOT_FOUND');
  });

  it('seeds without overwriting records that are already in the db, and never leaks references', async () => {
    const db = createMockDb();
    db.collection('places.catalog').set('DEL', { ...XXA, code: 'DEL', name: 'Custom Delhi' });
    server.use(...createHandlers({ db }));
    const res = await call('/v1/places/DEL');
    expect(res.body.data.name).toBe('Custom Delhi');
    expect(db.collection('places.catalog').get('BOM').name).toMatch(/Chhatrapati/);
    // responses are copies: the group record itself never gains `airports`
    await call('/v1/places/LON');
    expect(db.collection('places.catalog').get('LON').airports).toBeUndefined();
  });

  it('seeds a custom catalogue from options.places', async () => {
    const city = { ...XXA, code: 'XXC', type: 'city', name: 'Exampleville', cityCode: undefined };
    const places = [
      { ...XXA, cityCode: 'XXC' },
      { ...XXA, code: 'XXB', name: 'Example Regional', cityCode: 'XXC', lat: 20.3 },
      city,
    ];
    server.use(...createHandlers({ places, geo: 'XXB' }));
    const res = await call('/v1/places/search?q=example');
    expect(codes(res.body.data)).toEqual(['XXC']);
    expect(codes(res.body.data[0].airports)).toEqual(['XXA', 'XXB']);
    expectProblem(await call('/v1/places/DEL'), 404, 'NOT_FOUND');
    expect((await call('/v1/places/geoip')).body.data.code).toBe('XXB');
    expect(codes((await call('/v1/places/nearby?code=XXA')).body.data)).toEqual(['XXB']);
  });
});

// ── error scenarios ──────────────────────────────────────────────────────────────────────────────

describe('error scenarios', () => {
  it('forces a scenario per endpoint key or for every route through options.scenarios', async () => {
    server.use(
      ...createHandlers({
        scenarios: { 'places.search': 'server-error', 'places.airlines.list': 'rate-limited' },
        retryAfterSec: 7,
      })
    );
    expectProblem(await call('/v1/places/search?q=del'), 500, 'INTERNAL_ERROR');
    const limited = await call('/v1/airlines');
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('7');
    expect(limited.body.retryAfter).toBe(7);
    expect((await call('/v1/countries')).status).toBe(200);

    server.use(...createHandlers({ scenarios: { '*': 'unavailable' } }));
    const down = await call('/v1/currencies');
    expectProblem(down, 503, 'SERVER_UNAVAILABLE');
    expect(down.headers.get('retry-after')).toBe('1');
    expectProblem(await call('/v1/places/DEL'), 503, 'SERVER_UNAVAILABLE');
  });

  it('forces a scenario per request through X-Mock-Scenario', async () => {
    const scenario = (name) => ({ headers: { 'X-Mock-Scenario': name } });
    expectProblem(
      await call('/v1/places/popular', scenario('server-error')),
      500,
      'INTERNAL_ERROR'
    );
    expectProblem(await call('/v1/fx', scenario('unavailable')), 503, 'SERVER_UNAVAILABLE');
    expectProblem(await call('/v1/places/DEL', scenario('rate-limited')), 429, 'RATE_LIMITED');
    // unknown values are ignored
    expect((await call('/v1/places/DEL', scenario('whatever'))).status).toBe(200);
  });

  it('answers empty lists / null in the empty scenario', async () => {
    const empty = { headers: { 'X-Mock-Scenario': 'empty' } };
    for (const path of [
      '/v1/places/search?q=del',
      '/v1/places/nearby?code=DEL',
      '/v1/places/popular',
      '/v1/places?codes=DEL',
      '/v1/routes/popular',
      '/v1/airlines',
      '/v1/alliances',
      '/v1/countries',
      '/v1/currencies',
    ]) {
      const res = await call(path, empty);
      expect(res.status, path).toBe(200);
      expect(res.body.data, path).toEqual([]);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect((await call('/v1/places/geoip', empty)).body.data).toBeNull();
    expect((await call('/v1/fx', empty)).body.data.rates).toEqual({});
  });
});
