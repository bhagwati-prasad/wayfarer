// Tests for src/modules/places.js (docs/api/04-reference-data.md §1): every documented function
// against the mock backend of src/mock/handlers/places.js (through the MSW server of test/setup.js),
// plus a controllable fake fetch where the timing of a request matters (debounce, geolocation
// timeout, cache expiry, aborts, answers that arrive late). Each context and module is destroyed
// after its test.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { http as msw, HttpResponse } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_BASE_URL } from '../helpers/ctx.js';
import { resolvePlace } from '../../src/adapters/amadeus/common.js';
import { createPlacesModule } from '../../src/modules/places.js';
import { createHandlers } from '../../src/mock/handlers/places.js';
import placesFixture from '../../src/mock/fixtures/places/places.json';
import airlinesFixture from '../../src/mock/fixtures/places/airlines.json';
import alliancesFixture from '../../src/mock/fixtures/places/alliances.json';
import countriesFixture from '../../src/mock/fixtures/places/countries.json';
import currenciesFixture from '../../src/mock/fixtures/places/currencies.json';
import popularFixture from '../../src/mock/fixtures/places/popular.json';
import {
  AbortError,
  ApiError,
  AuthError,
  NotFoundError,
  RateLimitError,
  UnprocessableError,
  ValidationError,
} from '../../src/errors/index.js';

const BASE = TEST_BASE_URL;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const byFixture = Object.fromEntries(placesFixture.map((p) => [p.code, p]));
const DEL = byFixture.DEL;
const LON_AIRPORTS = ['LHR', 'LGW', 'STN', 'LCY'];

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

/** @type {Array<{ t: any, places: any }>} */
const live = [];

afterEach(() => {
  while (live.length) {
    const { t, places } = live.pop();
    try {
      places.destroy();
      t.destroy();
    } catch {
      // already destroyed
    }
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * A places module on a fresh test context. `mock` are the options of the mock backend (`false`:
 * no MSW handlers, the test injects its own fetch).
 */
function setup(options = {}, mock = {}) {
  if (mock !== false) server.use(...createHandlers(mock));
  const t = createTestContext(options);
  // keeps MSW's intercepted keep-alive socket from being reused (MaxListeners warning)
  t.http.setHeader('Connection', 'close');
  const places = createPlacesModule(t.ctx);
  live.push({ t, places });
  return { t, places };
}

/** Requests that really went out (cache hits and deduped followers excluded), as path + query. */
function network(t) {
  return t
    .emitted('http:request')
    .filter((e) => !e.payload.fromCache && !e.payload.deduped)
    .map((e) => e.payload.url.replace(BASE, ''));
}

/** Actions committed to the `places` slice (the store's own `@@init` excluded). */
function sliceActions(t) {
  return t
    .emitted('state:change')
    .filter((e) => e.payload.slice === 'places' && !e.payload.action.startsWith('@@'))
    .map((e) => e.payload.action);
}

/** Requests answered from the cache. */
function cached(t) {
  return t.emitted('http:request').filter((e) => e.payload.fromCache);
}

const codes = (list) => list.map((p) => p.code);

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Let everything that is already scheduled run (the http pipeline up to its fetch). */
function macrotask() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settle(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

async function expectInvalid(promise, path, code) {
  const r = await settle(promise);
  expect(r.ok).toBe(false);
  expect(r.error).toBeInstanceOf(ValidationError);
  expect(r.error.code).toBe('VALIDATION_FAILED');
  expect(r.error.issues.length).toBeGreaterThan(0);
  const issue = r.error.issues.find((i) => i.path === path);
  expect(issue, `issue at ${path} in ${JSON.stringify(r.error.issues)}`).toBeDefined();
  if (code) expect(issue.code).toBe(code);
  expect(typeof issue.message).toBe('string');
  return r.error;
}

/**
 * A fetch whose responses the test releases by hand: `calls[i].respond(data)` answers
 * `{ data }`, `calls[i].fail(status, problem)` a problem document; aborts are honoured.
 */
function fakeBackend(auto) {
  const calls = [];
  const fetch = vi.fn(
    (url, init = {}) =>
      new Promise((resolve, reject) => {
        const json = (status, body, type, headers = {}) =>
          resolve(
            new Response(JSON.stringify(body), {
              status,
              headers: { 'content-type': type, ...headers },
            })
          );
        const call = {
          url: String(url).replace(BASE, ''),
          init,
          aborted: false,
          reason: undefined,
          respond: (data, headers) => json(200, { data }, 'application/json', headers),
          fail: (status, body) => json(status, body, 'application/problem+json'),
        };
        calls.push(call);
        const signal = init.signal;
        if (signal) {
          const onAbort = () => {
            call.aborted = true;
            call.reason = signal.reason;
            reject(signal.reason);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
        if (auto) {
          const data = auto(call);
          if (data !== undefined) call.respond(data);
        }
      })
  );
  return { fetch, calls };
}

/** Answer the latest request of a fake backend once it went out, then await `promise`. */
async function answer(backend, promise, data, headers) {
  await macrotask();
  backend.calls[backend.calls.length - 1].respond(data, headers);
  return promise;
}

/** Fake timers that leave `setImmediate` / microtasks alone (Response bodies need them). */
function useFakeTimers() {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
}

function stubGeolocation(getCurrentPosition, permission) {
  const navigator = { geolocation: { getCurrentPosition: vi.fn(getCurrentPosition) } };
  if (permission) {
    navigator.permissions = { query: vi.fn(async () => ({ state: permission })) };
  }
  vi.stubGlobal('navigator', navigator);
  return navigator;
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

describe('createPlacesModule', () => {
  it('registers the places slice and exposes every documented function', () => {
    const { t, places } = setup();
    expect(t.store.hasSlice('places')).toBe(true);
    expect(t.store.get('places')).toEqual({ byCode: {} });
    const fns = [
      'search',
      'searchDebounced',
      'get',
      'getMany',
      'nearby',
      'detectLocation',
      'popular',
      'popularRoutes',
      'resolveMetro',
      'alliances',
      'countries',
      'currencies',
      'exchangeRates',
      'destroy',
    ];
    for (const name of fns) expect(typeof places[name], name).toBe('function');
    expect(Object.keys(places).sort()).toEqual([...fns, 'aircraft', 'airlines', 'recent'].sort());
    expect(Object.keys(places.airlines).sort()).toEqual(['get', 'list', 'logoUrl']);
    expect(Object.keys(places.aircraft)).toEqual(['get']);
    expect(Object.keys(places.recent).sort()).toEqual(['add', 'clear', 'list', 'remove']);
    for (const group of [places.airlines, places.aircraft, places.recent]) {
      for (const fn of Object.values(group)) expect(typeof fn).toBe('function');
    }
  });

  it('is open to anonymous callers under the default access policy', () => {
    const { t } = setup();
    for (const key of [
      'places.search',
      'places.searchDebounced',
      'places.get',
      'places.getMany',
      'places.nearby',
      'places.detectLocation',
      'places.popular',
      'places.popularRoutes',
      'places.resolveMetro',
      'places.airlines.list',
      'places.airlines.get',
      'places.airlines.logoUrl',
      'places.alliances',
      'places.aircraft.get',
      'places.countries',
      'places.currencies',
      'places.exchangeRates',
      'places.recent.list',
      'places.recent.add',
      'places.recent.remove',
      'places.recent.clear',
      'places.destroy',
    ]) {
      expect(t.access.levelOf(key), key).toBe('open');
    }
  });

  it('adds the airline logo endpoint only when the table lacks it', () => {
    const { t } = setup();
    expect(t.endpoints.get('places.airlines.logoUrl', { code: 'AI' })).toBe('/v1/airlines/AI/logo');
    const custom = setup({
      config: { endpoints: { 'places.airlines.logoUrl': 'https://cdn.ota.com/air/{code}.svg' } },
    });
    expect(custom.t.endpoints.get('places.airlines.logoUrl', { code: 'AI' })).toBe(
      'https://cdn.ota.com/air/AI.svg'
    );
  });

  it('emits no event of its own (only http:* and state:change)', async () => {
    const { t, places } = setup();
    await places.search('lon');
    await places.get('DEL');
    places.recent.add(DEL);
    await flush();
    const types = new Set(t.emitted().map((e) => e.type));
    types.delete('telemetry:track'); // the telemetry hub mirrors http timings
    expect([...types].sort()).toEqual(['http:request', 'http:response', 'state:change']);
    expect(t.emitted('places:*')).toEqual([]);
  });
});

// ── search ───────────────────────────────────────────────────────────────────────────────────────

describe('places.search', () => {
  it('returns places, metros with their airports, and indexes them in the slice', async () => {
    const { t, places } = setup();
    const result = await places.search('lon');
    expect(codes(result)).toEqual(['LON']);
    expect(result[0]).toMatchObject({
      code: 'LON',
      type: 'metro',
      name: 'London',
      country: 'United Kingdom',
      countryCode: 'GB',
      tz: 'Europe/London',
    });
    expect(codes(result[0].airports)).toEqual(LON_AIRPORTS);
    expect(result[0].airports[0]).toEqual(byFixture.LHR);
    expect(network(t)).toEqual(['/v1/places/search?q=lon&limit=8']);
    expect(t.emitted('http:request')[0].payload).toMatchObject({ method: 'GET', tag: 'places' });

    const { byCode } = t.store.get('places');
    expect(Object.keys(byCode).sort()).toEqual(['LON', ...LON_AIRPORTS].sort());
    expect(byCode.LHR).toEqual(byFixture.LHR);
    expect(codes(byCode.LON.airports)).toEqual(LON_AIRPORTS);
    // the caller's objects are not the stored ones
    result[0].name = 'mutated';
    result[0].airports.length = 0;
    expect(t.store.get('places').byCode.LON.name).toBe('London');
    expect(t.store.get('places').byCode.LON.airports).toHaveLength(4);

    await flush();
    expect(sliceActions(t)).toEqual(['places/remember']);
  });

  it('sends every option as a query parameter', async () => {
    const { t, places } = setup();
    const result = await places.search('  London   ', {
      types: ['city', 'airport', 'airport'],
      limit: 3,
      country: 'gb',
      near: { lat: 51.5, lng: -0.1 },
      lang: 'en-GB',
    });
    expect(network(t)).toEqual([
      '/v1/places/search?q=London&types=airport%2Ccity&limit=3&country=GB&lat=51.5&lng=-0.1&lang=en-GB',
    ]);
    expect(result).toHaveLength(3);
    result.forEach((p) => {
      expect(p.type).toBe('airport');
      expect(typeof p.distanceKm).toBe('number');
    });
    expect(codes(result)).toEqual(['LCY', 'LHR', 'LGW']);
    await places.search('new york');
    expect(network(t)[1]).toBe('/v1/places/search?q=new%20york&limit=8');
  });

  it('resolves [] below 2 characters without a request', async () => {
    const { t, places } = setup();
    expect(await places.search('')).toEqual([]);
    expect(await places.search('d')).toEqual([]);
    expect(await places.search('   d  ')).toEqual([]);
    expect(t.emitted('http:request')).toEqual([]);
    expect(codes(await places.search('de'))).toContain('DEL');
  });

  it('rejects invalid arguments with ValidationError before any request', async () => {
    const { t, places } = setup();
    await expectInvalid(places.search(42), 'query', 'type');
    await expectInvalid(places.search(undefined), 'query', 'type');
    await expectInvalid(places.search('x'.repeat(101)), 'query', 'max');
    await expectInvalid(places.search('del', 'airport'), 'options', 'type');
    await expectInvalid(places.search('del', { types: 'airport' }), 'options.types', 'enum');
    await expectInvalid(places.search('del', { types: ['planet'] }), 'options.types', 'enum');
    await expectInvalid(places.search('del', { limit: 0 }), 'options.limit', 'range');
    await expectInvalid(places.search('del', { limit: 51 }), 'options.limit', 'range');
    await expectInvalid(places.search('del', { limit: 2.5 }), 'options.limit', 'range');
    await expectInvalid(places.search('del', { country: 'IND' }), 'options.country', 'format');
    await expectInvalid(places.search('del', { near: 'here' }), 'options.near', 'type');
    await expectInvalid(places.search('del', { near: { lat: 91, lng: 0 } }), 'options.near.lat');
    await expectInvalid(places.search('del', { near: { lat: 0 } }), 'options.near.lng', 'range');
    await expectInvalid(places.search('del', { lang: 'not a tag' }), 'options.lang', 'format');
    await expectInvalid(places.search('del', {}, 'opts'), 'opts', 'type');
    await expectInvalid(places.search('del', {}, { query: 'x=1' }), 'opts.query', 'type');
    // every problem of one call is reported together
    const error = await expectInvalid(places.search(1, { limit: 0, country: 'x' }), 'query');
    expect(error.issues.map((i) => i.path)).toEqual(['query', 'options.limit', 'options.country']);
    // a below-minimum query does not hide bad options
    await expectInvalid(places.search('d', { limit: 0 }), 'options.limit');
    expect(t.emitted('http:request')).toEqual([]);
  });

  it('accepts null / undefined options and an empty types list', async () => {
    const { t, places } = setup();
    expect(codes(await places.search('mum', null))).toEqual(['BOM']);
    expect(codes(await places.search('mum', undefined, undefined))).toEqual(['BOM']);
    expect(codes(await places.search('mumb', { types: [], near: null, lang: undefined }))).toEqual([
      'BOM',
    ]);
    expect(network(t)).toEqual([
      '/v1/places/search?q=mum&limit=8',
      '/v1/places/search?q=mumb&limit=8',
    ]);
  });

  it('caches answers for 24 h under a places:search key scoped by the locale', async () => {
    let now = Date.parse('2027-01-10T00:00:00Z');
    const { t, places } = setup({ now: () => now, config: { locale: 'en-IN' } });
    const first = await places.search('mum');
    const second = await places.search('mum');
    expect(second).toEqual(first);
    expect(network(t)).toHaveLength(1);
    expect(cached(t)).toHaveLength(1);
    expect(t.storage.keys('cache:')).toHaveLength(1);
    const entry = t.storage.get(t.storage.keys('cache:')[0]);
    expect(entry.key).toMatch(/^places:search:en-IN:/);
    expect(entry.key).toContain('"q":"mum"');

    now += DAY - 1000;
    await places.search('mum');
    expect(network(t)).toHaveLength(1);
    now += 2000;
    await places.search('mum');
    expect(network(t)).toHaveLength(2);

    // another locale is another entry
    t.store.set('prefs', { locale: 'fr-FR' });
    await places.search('mum');
    expect(network(t)).toHaveLength(3);
    // the logical key makes the family clearable
    t.http.cache.clear('places:search');
    await places.search('mum');
    expect(network(t)).toHaveLength(4);
  });

  it('honours the caller cache options: false, a ttl, a key', async () => {
    let now = Date.parse('2027-01-10T00:00:00Z');
    const { t, places } = setup({ now: () => now });
    await places.search('mum');
    await places.search('mum', {}, { cache: false });
    expect(network(t)).toHaveLength(2);

    await places.search('goa', {}, { cache: { ttlMs: 1000 } });
    now += 500;
    await places.search('goa', {}, { cache: { ttlMs: 1000 } });
    expect(network(t)).toHaveLength(3);
    now += 600;
    await places.search('goa', {}, { cache: { ttlMs: 1000 } });
    expect(network(t)).toHaveLength(4);

    await places.search('doh', {}, { cache: { ttlMs: 5000, key: 'my-key' } });
    const keys = t.storage.keys('cache:').map((k) => t.storage.get(k).key);
    expect(keys).toContain('my-key');
    t.http.cache.invalidate('my-key');
    await places.search('doh', {}, { cache: { ttlMs: 5000, key: 'my-key' } });
    expect(network(t)).toHaveLength(6);
    // a malformed cache option is reported by http
    const r = await settle(places.search('doh', {}, { cache: true }));
    expect(r.error).toBeInstanceOf(ValidationError);
  });

  it('dedupes identical concurrent calls', async () => {
    const { t, places } = setup({}, { delayMs: 20 });
    const [a, b] = await Promise.all([places.search('dub'), places.search('dub')]);
    expect(codes(a)).toEqual(['DXB']);
    expect(b).toEqual(a);
    expect(network(t)).toHaveLength(1);
  });

  it('does not index names requested in another language than the client', async () => {
    const { t, places } = setup({ config: { locale: 'en-IN' } });
    await places.search('mum', { lang: 'hi-IN' });
    expect(t.store.get('places').byCode).toEqual({});
    await places.search('mum', { lang: 'en-GB' });
    expect(Object.keys(t.store.get('places').byCode)).toEqual(['BOM']);
  });

  it('forwards opts to http: headers, tag, extra query, signal', async () => {
    const { t, places } = setup();
    const seen = [];
    server.use(
      msw.get(`${BASE}/v1/places/search`, ({ request }) => {
        seen.push({ url: request.url, trace: request.headers.get('x-trace') });
        return HttpResponse.json({ data: [DEL] });
      })
    );
    const result = await places.search(
      'del',
      { limit: 2 },
      { headers: { 'X-Trace': 't-1' }, tag: 'autocomplete', query: { debug: 1, limit: 99 } }
    );
    expect(result).toEqual([DEL]);
    expect(seen).toEqual([{ url: `${BASE}/v1/places/search?debug=1&limit=2&q=del`, trace: 't-1' }]);
    expect(t.emitted('http:request')[0].payload.tag).toBe('autocomplete');

    const controller = new AbortController();
    controller.abort();
    const r = await settle(places.search('bom', {}, { signal: controller.signal }));
    expect(r.error).toBeInstanceOf(AbortError);
  });

  it('maps backend problems to SdkError subclasses', async () => {
    const { t, places } = setup({}, { retryAfterSec: 0 });
    const scenario = (name) => ({ headers: { 'X-Mock-Scenario': name } });

    const failed = await settle(places.search('del', {}, scenario('server-error')));
    expect(failed.error).toBeInstanceOf(ApiError);
    expect(failed.error).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', retryable: true });
    expect(failed.error.problem).toMatchObject({
      type: 'https://api.ota.com/problems/internal-error',
      status: 500,
    });
    expect(typeof failed.error.requestId).toBe('string');

    const down = await settle(places.search('del', {}, scenario('unavailable')));
    expect(down.error).toBeInstanceOf(ApiError);
    expect(down.error).toMatchObject({ status: 503, code: 'SERVER_UNAVAILABLE' });

    const limited = await settle(places.search('del', {}, scenario('rate-limited')));
    expect(limited.error).toBeInstanceOf(RateLimitError);
    expect(limited.error).toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfterMs: 0 });
    expect(t.emitted('http:retry')).toHaveLength(1);
    expect(t.emitted('http:error')).toHaveLength(3);
    // nothing of a failed answer is cached or indexed
    expect(t.storage.keys('cache:')).toEqual([]);
    expect(t.store.get('places').byCode).toEqual({});
  });

  it('drops a cached answer the server marks no-store', async () => {
    const { t, places } = setup();
    const empty = { headers: { 'X-Mock-Scenario': 'empty' } }; // answered with Cache-Control: no-store
    expect(await places.search('del', {}, empty)).toEqual([]);
    expect(t.storage.keys('cache:')).toEqual([]);
    expect(codes(await places.search('del'))).toEqual(['DEL']);
    expect(network(t)).toHaveLength(2);
    expect(t.storage.keys('cache:')).toHaveLength(1);
  });

  it('keeps an answer only as long as the server grants (max-age less Age), at most the default', async () => {
    let now = Date.parse('2027-01-10T00:00:00Z');
    const MINUTE = 60 * 1000;
    const backend = fakeBackend();
    const { t, places } = setup({ fetch: backend.fetch, now: () => now }, false);
    const BOM = byFixture.BOM;

    await answer(backend, places.search('mum'), [BOM], { 'cache-control': 'public, max-age=600' });
    now += 9 * MINUTE;
    expect(await places.search('mum')).toEqual([BOM]);
    expect(backend.calls).toHaveLength(1);
    now += 2 * MINUTE;
    // expired after the ten minutes the server granted, not after the default 24 h
    await answer(backend, places.search('mum'), [BOM], {
      'cache-control': 'public, max-age=86400',
      age: '82800',
    });
    expect(backend.calls).toHaveLength(2);
    now += 59 * MINUTE;
    await places.search('mum');
    expect(backend.calls).toHaveLength(2);
    now += 2 * MINUTE;
    // a server that grants more than the default (or says nothing) gets the default
    await answer(backend, places.search('mum'), [BOM], { 'cache-control': 'max-age=31536000' });
    expect(backend.calls).toHaveLength(3);
    now += DAY - MINUTE;
    await places.search('mum');
    expect(backend.calls).toHaveLength(3);
    now += 2 * MINUTE;
    await answer(backend, places.search('mum'), [BOM]);
    expect(backend.calls).toHaveLength(4);
    expect(t.storage.keys('cache:')).toHaveLength(1);

    // the caller's own lifetime is only overruled by a server that forbids keeping
    const own = { cache: { ttlMs: HOUR } };
    await answer(backend, places.search('goa', {}, own), [], { 'cache-control': 'max-age=60' });
    now += 30 * MINUTE;
    await places.search('goa', {}, own);
    expect(backend.calls).toHaveLength(5);
    await answer(backend, places.search('doh', {}, own), [], { 'cache-control': 'no-cache' });
    await answer(backend, places.search('doh', {}, own), [], { 'cache-control': 'max-age=0' });
    expect(backend.calls).toHaveLength(7);
  });

  it('scopes the cache by the language the request carries and keeps foreign names out of the index', async () => {
    const { t, places } = setup({ config: { locale: 'en-IN' } });
    const seen = [];
    server.use(
      msw.get(`${BASE}/v1/places/search`, ({ request }) => {
        const lang = request.headers.get('accept-language');
        seen.push(lang);
        return HttpResponse.json({ data: [{ ...byFixture.BOM, name: `Mumbai (${lang})` }] });
      })
    );
    const inFrench = { headers: { 'accept-language': 'fr-FR' } };
    expect((await places.search('mum', {}, inFrench))[0].name).toBe('Mumbai (fr-FR)');
    expect(t.store.get('places').byCode).toEqual({});
    // the client's own language is neither answered from the French entry nor poisoned by it
    expect((await places.search('mum'))[0].name).toBe('Mumbai (en-IN)');
    expect(seen).toEqual(['fr-FR', 'en-IN']);
    expect(t.store.get('places').byCode.BOM.name).toBe('Mumbai (en-IN)');

    expect((await places.search('mum', {}, inFrench))[0].name).toBe('Mumbai (fr-FR)');
    expect((await places.search('mum'))[0].name).toBe('Mumbai (en-IN)');
    expect(seen).toHaveLength(2);
    const keys = t.storage.keys('cache:').map((k) => t.storage.get(k).key);
    expect(keys.map((k) => k.split(':').slice(0, 3).join(':')).sort()).toEqual([
      'places:search:en-IN',
      'places:search:fr-FR',
    ]);

    // lookups by code: a foreign-language caller is not answered from the index either
    const french = await places.get('BOM', { headers: { 'Accept-Language': 'fr-FR' } });
    expect(french).toEqual(byFixture.BOM);
    expect(network(t).slice(2)).toEqual(['/v1/places/BOM']);
    expect(t.store.get('places').byCode.BOM.name).toBe('Mumbai (en-IN)');
    expect(Object.keys(await places.getMany(['BOM'], inFrench))).toEqual(['BOM']);
    expect(network(t).slice(3)).toEqual(['/v1/places?codes=BOM']);
    // the same language as the client (another region) is the client's own
    expect((await places.get('BOM', { headers: { 'Accept-Language': 'en-GB' } })).name).toBe(
      'Mumbai (en-IN)'
    );
    expect(network(t)).toHaveLength(4);
  });

  it('never writes a search around a position to the cache unless the caller asks', async () => {
    const { t, places } = setup();
    const near = { lat: 19.0712345, lng: 72.8712345 };
    expect(codes(await places.search('mum', { near }))).toEqual(['BOM']);
    await places.search('mum', { near });
    expect(network(t)).toHaveLength(2);
    expect(t.storage.keys('cache:')).toEqual([]);
    const stored = () => JSON.stringify(t.storage.keys().map((k) => [k, t.storage.get(k)]));
    expect(stored()).not.toContain('19.07');
    // still indexed (reference data), without the distance
    expect(t.store.get('places').byCode.BOM).toEqual(byFixture.BOM);

    const optIn = { cache: { ttlMs: 60000 } };
    await places.search('mum', { near }, optIn);
    await places.search('mum', { near }, optIn);
    expect(network(t)).toHaveLength(3);
    expect(stored()).toContain('19.07');
  });

  it('does not share the request of a caller that can abort it', async () => {
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const controller = new AbortController();
    const first = settle(places.search('del', {}, { signal: controller.signal }));
    const second = settle(places.search('del'));
    const third = settle(places.search('del'));
    await macrotask();
    // the abortable read travels alone; the two others share one request
    expect(backend.calls).toHaveLength(2);
    controller.abort();
    const aborted = await first;
    expect(aborted.error).toBeInstanceOf(AbortError);
    expect(backend.calls.map((c) => c.aborted)).toEqual([true, false]);
    backend.calls[1].respond([DEL]);
    expect((await second).value).toEqual([DEL]);
    expect((await third).value).toEqual([DEL]);

    // the caller can still ask for the shared request
    const other = new AbortController();
    const shared = settle(places.search('bom', {}, { signal: other.signal, dedupe: true }));
    const follower = settle(places.search('bom'));
    await macrotask();
    expect(backend.calls).toHaveLength(3);
    backend.calls[2].respond([byFixture.BOM]);
    expect((await shared).value).toEqual([byFixture.BOM]);
    expect((await follower).value).toEqual([byFixture.BOM]);
  });

  it('tolerates paged and sparse answers', async () => {
    const { places } = setup();
    server.use(
      msw.get(`${BASE}/v1/places/search`, () =>
        HttpResponse.json({
          data: {
            items: [
              { code: 'del', name: 'Delhi', cityCode: 'del', countryCode: 'in', extra: true },
              { name: 'no code' },
              null,
              { iataCode: 'XYZ', airports: [{ code: 'XYA', name: 'Child' }, 'junk'] },
            ],
          },
        })
      )
    );
    expect(await places.search('anything')).toEqual([
      { code: 'DEL', type: 'airport', name: 'Delhi', cityCode: 'DEL', countryCode: 'IN' },
      {
        code: 'XYZ',
        type: 'city',
        airports: [{ code: 'XYA', type: 'airport', name: 'Child', cityCode: 'XYZ' }],
      },
    ]);
  });
});

// ── searchDebounced ──────────────────────────────────────────────────────────────────────────────

describe('places.searchDebounced', () => {
  it('collapses a burst into one search after 200 ms and settles every caller with its result', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const p1 = places.searchDebounced('lo');
    const p2 = places.searchDebounced('lon');
    await vi.advanceTimersByTimeAsync(150);
    const p3 = places.searchDebounced('lond', { limit: 3 });
    await vi.advanceTimersByTimeAsync(199);
    expect(backend.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0].url).toBe('/v1/places/search?q=lond&limit=3');

    backend.calls[0].respond([byFixture.LON]);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(codes(r3)).toEqual(['LON']);
    expect(r1).toEqual(r3);
    expect(r2).toEqual(r3);
    expect(r1).not.toBe(r3);
    // every caller owns its places
    expect(r1[0]).not.toBe(r3[0]);
    r1[0].name = 'mutated';
    expect(r2[0].name).toBe('London');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts the debounced search in flight when a newer call arrives and shares the newer outcome', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { t, places } = setup({ fetch: backend.fetch }, false);
    const p1 = places.searchDebounced('del');
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0].aborted).toBe(false);

    const p2 = places.searchDebounced('delh');
    expect(backend.calls[0].aborted).toBe(true);
    expect(backend.calls[0].reason).toBeInstanceOf(AbortError);
    expect(backend.calls[0].reason.reason).toBe('superseded');
    let firstSettled = false;
    p1.then(() => {
      firstSettled = true;
    });
    await vi.advanceTimersByTimeAsync(199);
    expect(firstSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(backend.calls).toHaveLength(2);
    expect(backend.calls[1].url).toBe('/v1/places/search?q=delh&limit=8');
    backend.calls[1].respond([DEL]);
    expect(await p1).toEqual([DEL]);
    expect(await p2).toEqual([DEL]);
    expect(t.emitted('http:abort').map((e) => e.payload.reason)).toEqual(['superseded']);
    expect(t.emitted('http:error')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels what is pending and resolves every caller with [] below 2 characters', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const p1 = places.searchDebounced('lon');
    const p2 = places.searchDebounced('l');
    expect(await p2).toEqual([]);
    expect(await p1).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(backend.calls).toHaveLength(0);

    // also while a debounced search is in flight
    const p3 = places.searchDebounced('lon');
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toHaveLength(1);
    expect(await places.searchDebounced('')).toEqual([]);
    expect(await p3).toEqual([]);
    expect(backend.calls[0].aborted).toBe(true);
  });

  it('rejects every caller with the error of the surviving search', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const p1 = settle(places.searchDebounced('de'));
    const p2 = settle(places.searchDebounced('del'));
    await vi.advanceTimersByTimeAsync(200);
    backend.calls[0].fail(503, {
      type: 'https://api.ota.com/problems/server-unavailable',
      title: 'Service unavailable',
      status: 503,
      code: 'SERVER_UNAVAILABLE',
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.error).toBeInstanceOf(ApiError);
    expect(r1.error.status).toBe(503);
    expect(r2.error).toBe(r1.error);
  });

  it('rejects only the offending call on a validation error', async () => {
    useFakeTimers();
    const backend = fakeBackend((call) => (call.url.includes('q=del') ? [DEL] : []));
    const { places } = setup({ fetch: backend.fetch }, false);
    const good = places.searchDebounced('del');
    await expectInvalid(places.searchDebounced(42), 'query', 'type');
    await expectInvalid(places.searchDebounced('del', { limit: 0 }), 'options.limit');
    await expectInvalid(places.searchDebounced('del', {}, 'opts'), 'opts');
    await vi.advanceTimersByTimeAsync(200);
    expect(await good).toEqual([DEL]);
    expect(backend.calls).toHaveLength(1);
  });

  it('runs independent bursts one after the other and uses the cache', async () => {
    useFakeTimers();
    const backend = fakeBackend((call) => (call.url.includes('q=del') ? [DEL] : [byFixture.BOM]));
    const { t, places } = setup({ fetch: backend.fetch }, false);
    const first = places.searchDebounced('del');
    await vi.advanceTimersByTimeAsync(200);
    expect(await first).toEqual([DEL]);
    const second = places.searchDebounced('mum');
    await vi.advanceTimersByTimeAsync(200);
    expect(await second).toEqual([byFixture.BOM]);
    const third = places.searchDebounced('del');
    await vi.advanceTimersByTimeAsync(200);
    expect(await third).toEqual([DEL]);
    expect(backend.calls.map((c) => c.url)).toEqual([
      '/v1/places/search?q=del&limit=8',
      '/v1/places/search?q=mum&limit=8',
    ]);
    expect(cached(t)).toHaveLength(1);
    expect(Object.keys(t.store.get('places').byCode).sort()).toEqual(['BOM', 'DEL']);
  });

  it('lets the signal of the surviving call abort the search', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const controller = new AbortController();
    const p1 = settle(places.searchDebounced('de'));
    const p2 = settle(places.searchDebounced('del', {}, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toHaveLength(1);
    controller.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.error).toBeInstanceOf(AbortError);
    expect(r2.error).toBeInstanceOf(AbortError);
    expect(backend.calls[0].aborted).toBe(true);
  });

  it('rejects a caller whose own signal aborts without disturbing the others', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const controller = new AbortController();
    const first = settle(places.searchDebounced('de', {}, { signal: controller.signal }));
    const second = places.searchDebounced('del');
    controller.abort();
    const r = await first;
    expect(r.error).toBeInstanceOf(AbortError);
    expect(r.error.reason).toBe('aborted');
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0].aborted).toBe(false);
    backend.calls[0].respond([DEL]);
    expect(await second).toEqual([DEL]);

    // an already aborted signal rejects at once and supersedes nothing
    const pending = places.searchDebounced('mum');
    const dead = await settle(places.searchDebounced('mumb', {}, { signal: controller.signal }));
    expect(dead.error).toBeInstanceOf(AbortError);
    await expectInvalid(places.searchDebounced('mumb', {}, { signal: {} }), 'opts.signal', 'type');
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls[1].url).toBe('/v1/places/search?q=mum&limit=8');
    backend.calls[1].respond([byFixture.BOM]);
    expect(await pending).toEqual([byFixture.BOM]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels the pending and the running search when the last waiting caller aborts', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const first = new AbortController();
    const waiting = settle(places.searchDebounced('lon', {}, { signal: first.signal }));
    expect(vi.getTimerCount()).toBe(1);
    first.abort();
    expect((await waiting).error).toBeInstanceOf(AbortError);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(backend.calls).toHaveLength(0);

    const second = new AbortController();
    const running = settle(places.searchDebounced('lon', {}, { signal: second.signal }));
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toHaveLength(1);
    second.abort();
    expect((await running).error).toBeInstanceOf(AbortError);
    expect(backend.calls[0].aborted).toBe(true);
    await macrotask();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('debounces each opts.tag in its own lane', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { t, places } = setup({ fetch: backend.fetch }, false);
    const origin = places.searchDebounced('del', {}, { tag: 'origin' });
    const destination = places.searchDebounced('mum', {}, { tag: 'destination' });
    const untagged = places.searchDebounced('lon');
    expect(vi.getTimerCount()).toBe(3);
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls.map((c) => c.url)).toEqual([
      '/v1/places/search?q=del&limit=8',
      '/v1/places/search?q=mum&limit=8',
      '/v1/places/search?q=lon&limit=8',
    ]);
    expect(t.emitted('http:request').map((e) => e.payload.tag)).toEqual([
      'origin',
      'destination',
      'places',
    ]);

    // a newer call supersedes the search of its own lane only
    const newer = places.searchDebounced('mumb', {}, { tag: 'destination' });
    expect(backend.calls.map((c) => c.aborted)).toEqual([false, true, false]);
    backend.calls[0].respond([DEL]);
    backend.calls[2].respond([byFixture.LON]);
    expect(await origin).toEqual([DEL]);
    expect(codes(await untagged)).toEqual(['LON']);
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls[3].url).toBe('/v1/places/search?q=mumb&limit=8');
    backend.calls[3].respond([byFixture.BOM]);
    expect(await destination).toEqual([byFixture.BOM]);
    expect(await newer).toEqual([byFixture.BOM]);

    // a short query empties its own lane and leaves the others waiting
    const kept = places.searchDebounced('goa', {}, { tag: 'origin' });
    const dropped = places.searchDebounced('hyd', {}, { tag: 'destination' });
    expect(await places.searchDebounced('h', {}, { tag: 'destination' })).toEqual([]);
    expect(await dropped).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls[4].url).toBe('/v1/places/search?q=goa&limit=8');
    backend.calls[4].respond([byFixture.GOI]);
    expect(await kept).toEqual([byFixture.GOI]);
    expect(backend.calls).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('searches with the arguments as they were when the call was made', async () => {
    useFakeTimers();
    const backend = fakeBackend(() => [DEL]);
    const { places } = setup({ fetch: backend.fetch }, false);
    const options = { limit: 3, types: ['airport'] };
    const opts = { headers: { 'X-Trace': 'first' }, query: { v: 1 } };
    const pending = places.searchDebounced('del', options, opts);
    options.limit = 9;
    options.types.push('city');
    opts.headers['X-Trace'] = 'changed';
    opts.query.v = 2;
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toEqual([DEL]);
    expect(backend.calls[0].url).toBe('/v1/places/search?v=1&q=del&types=airport&limit=3');
    expect(new Headers(backend.calls[0].init.headers).get('x-trace')).toBe('first');
    // the caller's objects are left as the caller made them
    expect(options).toEqual({ limit: 9, types: ['airport', 'city'] });
    expect(opts).toEqual({ headers: { 'X-Trace': 'changed' }, query: { v: 2 } });
  });

  it('never fails or joins an identical plain search when it is superseded', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const debounced = places.searchDebounced('lon');
    await vi.advanceTimersByTimeAsync(200);
    const plain = settle(places.search('lon'));
    await macrotask();
    expect(backend.calls).toHaveLength(2);
    const newer = places.searchDebounced('lond');
    expect(backend.calls.map((c) => c.aborted)).toEqual([true, false]);
    backend.calls[1].respond([byFixture.LON]);
    const result = await plain;
    expect(result.ok).toBe(true);
    expect(codes(result.value)).toEqual(['LON']);
    await vi.advanceTimersByTimeAsync(200);
    backend.calls[2].respond([byFixture.LON]);
    expect(codes(await debounced)).toEqual(['LON']);
    expect(codes(await newer)).toEqual(['LON']);
  });

  it('schedules the debounce through the injected timers and clears it on destroy', async () => {
    const scheduled = [];
    const timers = {
      setTimeout: vi.fn((fn, ms) => {
        const handle = { fn, ms, cleared: false, fired: false };
        scheduled.push(handle);
        return handle;
      }),
      clearTimeout: vi.fn((handle) => {
        if (handle) handle.cleared = true;
      }),
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
    };
    const debounces = () => scheduled.filter((h) => h.ms === 200 && !h.cleared && !h.fired);
    const fire = (handle) => {
      handle.fired = true;
      handle.fn();
    };
    const backend = fakeBackend(() => [DEL]);
    const { places } = setup({ fetch: backend.fetch, timers }, false);
    const first = places.searchDebounced('de');
    expect(debounces()).toHaveLength(1);
    const second = places.searchDebounced('del');
    // the first timer was cleared, not left to fire
    expect(scheduled.filter((h) => h.ms === 200)).toHaveLength(2);
    expect(debounces()).toHaveLength(1);
    expect(backend.calls).toHaveLength(0);
    fire(debounces()[0]);
    expect(await first).toEqual([DEL]);
    expect(await second).toEqual([DEL]);
    expect(backend.calls.map((c) => c.url)).toEqual(['/v1/places/search?q=del&limit=8']);

    const pending = settle(places.searchDebounced('mum'));
    expect(debounces()).toHaveLength(1);
    places.destroy();
    expect(debounces()).toHaveLength(0);
    expect((await pending).error).toBeInstanceOf(AbortError);
  });

  it('leaves no abort listener on the caller signal once the caller is settled', async () => {
    useFakeTimers();
    const backend = fakeBackend(() => [DEL]);
    const { places } = setup({ fetch: backend.fetch }, false);
    const listeners = new Set();
    // a long-lived signal of another realm (no AbortSignal.any shortcut applies to it)
    const signal = {
      aborted: false,
      reason: undefined,
      addEventListener: vi.fn((_type, fn) => listeners.add(fn)),
      removeEventListener: vi.fn((_type, fn) => listeners.delete(fn)),
    };
    const first = places.searchDebounced('de', {}, { signal });
    const second = places.searchDebounced('del', {}, { signal });
    expect(listeners.size).toBe(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(await first).toEqual([DEL]);
    expect(await second).toEqual([DEL]);
    expect(listeners.size).toBe(0);

    const third = places.searchDebounced('mum', {}, { signal });
    expect(listeners.size).toBe(1);
    expect(await places.searchDebounced('m', {}, { signal })).toEqual([]);
    expect(await third).toEqual([]);
    expect(listeners.size).toBe(0);

    const fourth = settle(places.searchDebounced('goa', {}, { signal }));
    expect(listeners.size).toBe(1);
    places.destroy();
    expect((await fourth).error).toBeInstanceOf(AbortError);
    expect(listeners.size).toBe(0);
    expect(signal.addEventListener).toHaveBeenCalledTimes(4);
  });

  it('works against the mock backend with real timers', async () => {
    const { t, places } = setup();
    const p1 = places.searchDebounced('he');
    const p2 = places.searchDebounced('heath');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(codes(r1)).toEqual(['LHR']);
    expect(codes(r2)).toEqual(['LHR']);
    expect(network(t)).toEqual(['/v1/places/search?q=heath&limit=8']);
  });

  it('destroy() cancels the pending debounce and rejects waiting callers', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const pending = settle(places.searchDebounced('lon'));
    expect(vi.getTimerCount()).toBe(1);
    places.destroy();
    expect(vi.getTimerCount()).toBe(0);
    const r = await pending;
    expect(r.error).toBeInstanceOf(AbortError);
    expect(r.error.reason).toBe('destroyed');
    await vi.advanceTimersByTimeAsync(1000);
    expect(backend.calls).toHaveLength(0);
    const after = await settle(places.searchDebounced('lon'));
    expect(after.error).toBeInstanceOf(AbortError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroy() rejects the callers of every lane, pending or in flight', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const running = settle(places.searchDebounced('del', {}, { tag: 'origin' }));
    await vi.advanceTimersByTimeAsync(200);
    const waiting = settle(places.searchDebounced('mum', {}, { tag: 'destination' }));
    const untagged = settle(places.searchDebounced('lon'));
    expect(backend.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(3); // two debounces + the request timeout of http
    places.destroy();
    // the request is tagged by its caller: only the module's own abort handle reaches it
    expect(backend.calls[0].aborted).toBe(true);
    for (const r of await Promise.all([running, waiting, untagged])) {
      expect(r.error).toBeInstanceOf(AbortError);
      expect(r.error.reason).toBe('destroyed');
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(backend.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroy() aborts the debounced search in flight', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const { places } = setup({ fetch: backend.fetch }, false);
    const pending = settle(places.searchDebounced('lon'));
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toHaveLength(1);
    places.destroy();
    expect(backend.calls[0].aborted).toBe(true);
    const r = await pending;
    expect(r.error).toBeInstanceOf(AbortError);
    expect(r.error.reason).toBe('destroyed');
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ── get / getMany / resolveMetro ─────────────────────────────────────────────────────────────────

describe('places.get', () => {
  it('fetches a place once, then serves it from the slice', async () => {
    const { t, places } = setup();
    const place = await places.get('del');
    expect(place).toEqual(DEL);
    expect(network(t)).toEqual(['/v1/places/DEL']);
    expect(t.store.get('places').byCode.DEL).toEqual(DEL);

    const again = await places.get('DEL');
    expect(again).toEqual(DEL);
    expect(again).not.toBe(place);
    expect(t.emitted('http:request')).toHaveLength(1);
    again.name = 'mutated';
    expect((await places.get('DEL')).name).toBe(DEL.name);

    // cache: false forces a fresh read
    await places.get('DEL', { cache: false });
    expect(network(t)).toEqual(['/v1/places/DEL', '/v1/places/DEL']);
  });

  it('returns a metro with its airports and indexes the airports too', async () => {
    const { t, places } = setup();
    const london = await places.get('LON');
    expect(london.type).toBe('metro');
    expect(codes(london.airports)).toEqual(LON_AIRPORTS);
    expect(await places.get('LGW')).toEqual(byFixture.LGW);
    expect(network(t)).toEqual(['/v1/places/LON']);
  });

  it('serves a place from the http cache after the slice was reset', async () => {
    const { t, places } = setup();
    await places.get('DEL');
    t.store.reset('places');
    expect(await places.get('DEL')).toEqual(DEL);
    expect(network(t)).toHaveLength(1);
    expect(cached(t)).toHaveLength(1);
  });

  it('does not let a trimmed autocomplete record stand in for the lookup', async () => {
    const { t, places } = setup();
    server.use(
      msw.get(`${BASE}/v1/places/search`, () =>
        HttpResponse.json({ data: [{ code: 'DEL', name: 'Delhi', city: 'New Delhi' }] })
      )
    );
    expect(await places.search('delhi')).toEqual([
      { code: 'DEL', type: 'airport', name: 'Delhi', city: 'New Delhi' },
    ]);
    // no time zone: not what get() / getMany() exist to supply
    expect(t.store.get('places').byCode).toEqual({});
    expect(await places.get('DEL')).toEqual(DEL);
    expect((await places.getMany(['DEL'])).DEL.tz).toBe('Asia/Kolkata');
    expect(network(t)).toEqual(['/v1/places/search?q=delhi&limit=8', '/v1/places/DEL']);
  });

  it('does not index an answer that was requested before the locale changed', async () => {
    const backend = fakeBackend();
    const { t, places } = setup({ fetch: backend.fetch, config: { locale: 'en-IN' } }, false);
    const pending = places.get('DEL');
    await macrotask();
    const previous = t.store.get('prefs');
    t.store.set('prefs', { locale: 'fr-FR' });
    t.events.emit('prefs:change', { prefs: t.store.get('prefs'), previous, changed: ['locale'] });
    backend.calls[0].respond(DEL);
    // the caller gets what it asked for; the index of the new language stays clean
    expect(await pending).toEqual(DEL);
    expect(t.store.get('places').byCode).toEqual({});
    await answer(backend, places.get('DEL'), { ...DEL, name: 'Aéroport de Delhi' });
    expect(t.store.get('places').byCode.DEL.name).toBe('Aéroport de Delhi');
    expect(backend.calls).toHaveLength(2);
  });

  it('rejects with NotFoundError for an unknown code', async () => {
    const { t, places } = setup();
    const r = await settle(places.get('ZZZ'));
    expect(r.error).toBeInstanceOf(NotFoundError);
    expect(r.error).toMatchObject({ status: 404, code: 'NOT_FOUND', retryable: false });
    expect(r.error.problem).toMatchObject({
      type: 'https://api.ota.com/problems/not-found',
      title: 'Not found',
      detail: 'Unknown place ZZZ',
    });
    expect(r.error.requestId).toBe(r.error.problem.requestId);
    expect(t.emitted('http:error')).toHaveLength(1);
    expect(t.store.get('places').byCode).toEqual({});

    // an empty 200 is a miss as well
    server.use(msw.get(`${BASE}/v1/places/:code`, () => HttpResponse.json({ data: null })));
    const empty = await settle(places.get('QQQ'));
    expect(empty.error).toBeInstanceOf(NotFoundError);
    expect(empty.error.details).toEqual({ code: 'QQQ' });
  });

  it('validates the code before any request', async () => {
    const { t, places } = setup();
    await expectInvalid(places.get('DELHI'), 'code', 'iata');
    await expectInvalid(places.get('D1L'), 'code', 'iata');
    await expectInvalid(places.get(42), 'code', 'iata');
    await expectInvalid(places.get(), 'code', 'iata');
    await expectInvalid(places.get('DEL', 5), 'opts', 'type');
    expect(t.emitted('http:request')).toEqual([]);
  });
});

describe('places.getMany', () => {
  it('resolves codes in one request and skips the ones already known', async () => {
    const { t, places } = setup();
    const first = await places.getMany(['del', 'LON', 'ZZZ', 'DEL']);
    expect(Object.keys(first)).toEqual(['DEL', 'LON']);
    expect(first.DEL).toEqual(DEL);
    expect(codes(first.LON.airports)).toEqual(LON_AIRPORTS);
    expect(network(t)).toEqual(['/v1/places?codes=DEL%2CLON%2CZZZ']);

    // LHR came along as an airport of LON; only BOM is new
    const second = await places.getMany(['DEL', 'BOM', 'LHR']);
    expect(Object.keys(second)).toEqual(['DEL', 'BOM', 'LHR']);
    expect(second.LHR).toEqual(byFixture.LHR);
    expect(network(t)).toEqual(['/v1/places?codes=DEL%2CLON%2CZZZ', '/v1/places?codes=BOM']);

    // everything known: no request at all
    const before = t.emitted('http:request').length;
    expect(Object.keys(await places.getMany(['BOM', 'DEL']))).toEqual(['BOM', 'DEL']);
    expect(t.emitted('http:request')).toHaveLength(before);
    expect(Object.keys(t.store.get('places').byCode).sort()).toEqual(
      ['BOM', 'DEL', 'LON', ...LON_AIRPORTS].sort()
    );
  });

  it('hydrates the partial places of the Amadeus adapters, from its result and from the slice', async () => {
    const { t, places } = setup();
    const dictionaries = { locations: { DEL: { cityCode: 'DEL', countryCode: 'IN' } } };
    expect(resolvePlace('DEL', dictionaries)).toEqual({
      code: 'DEL',
      type: 'city',
      cityCode: 'DEL',
      countryCode: 'IN',
    });
    const lookup = await places.getMany(['DEL', 'LHR']);
    expect(resolvePlace('DEL', dictionaries, lookup)).toEqual(DEL);
    expect(resolvePlace('LHR', dictionaries, t.store.get('places').byCode)).toEqual(byFixture.LHR);
  });

  it('is usable as the places lookup of the adapters (code → full Place)', async () => {
    const { places } = setup();
    const lookup = await places.getMany(['AMD', 'BOM', 'DEL', 'JAI', 'AUH', 'DOH', 'DXB', 'LHR']);
    for (const code of ['AMD', 'BOM', 'DEL', 'JAI', 'AUH', 'DOH', 'DXB', 'LHR']) {
      expect(lookup[code]).toMatchObject({ code, type: 'airport' });
      expect(typeof lookup[code].tz).toBe('string');
      expect(typeof lookup[code].name).toBe('string');
    }
  });

  it('batches 50 codes per request, in parallel', async () => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const all = Array.from(
      { length: 120 },
      (_, i) => `X${letters[(i / 26) | 0]}${letters[i % 26]}`
    );
    const backend = fakeBackend((call) => {
      const list = new URL(BASE + call.url).searchParams.get('codes').split(',');
      return list.map((code) => ({ code, type: 'airport', name: `Airport ${code}`, tz: 'UTC' }));
    });
    const { t, places } = setup({ fetch: backend.fetch }, false);
    const result = await places.getMany([...all].reverse());
    expect(backend.calls).toHaveLength(3);
    const sent = backend.calls.map((c) =>
      new URL(BASE + c.url).searchParams.get('codes').split(',')
    );
    expect(sent.map((list) => list.length)).toEqual([50, 50, 20]);
    expect(sent.flat()).toEqual([...all].sort());
    expect(Object.keys(result)).toEqual([...all].reverse());
    expect(result.XAA).toEqual({ code: 'XAA', type: 'airport', name: 'Airport XAA', tz: 'UTC' });
    expect(Object.keys(t.store.get('places').byCode)).toHaveLength(120);
  });

  it('hands every code its own copy, also for an airport only listed under its metro', async () => {
    const { places } = setup();
    // a backend that answers an airport through its metro record only
    server.use(
      msw.get(`${BASE}/v1/places`, () =>
        HttpResponse.json({ data: [{ ...byFixture.LON, airports: [byFixture.LHR] }] })
      )
    );
    const fresh = await places.getMany(['LON', 'LHR']);
    expect(fresh.LHR).toEqual(byFixture.LHR);
    expect(fresh.LHR).toEqual(fresh.LON.airports[0]);
    expect(fresh.LHR).not.toBe(fresh.LON.airports[0]);
    fresh.LHR.name = 'mutated';
    expect(fresh.LON.airports[0].name).toBe(byFixture.LHR.name);
    // and from the slice
    const known = await places.getMany(['LON', 'LHR']);
    expect(known.LHR).toEqual(byFixture.LHR);
    expect(known.LHR).not.toBe(known.LON.airports[0]);
  });

  it('resolves {} for an empty list and validates the codes', async () => {
    const { t, places } = setup();
    expect(await places.getMany([])).toEqual({});
    await expectInvalid(places.getMany('DEL'), 'codes', 'type');
    await expectInvalid(places.getMany(), 'codes', 'type');
    const error = await expectInvalid(places.getMany(['DEL', 'DELHI', 7]), 'codes[1]', 'iata');
    expect(error.issues.map((i) => i.path)).toEqual(['codes[1]', 'codes[2]']);
    expect(t.emitted('http:request')).toEqual([]);
  });

  it('re-fetches known codes with cache: false and never reuses a caller cache key', async () => {
    const { t, places } = setup();
    await places.getMany(['DEL']);
    await places.getMany(['DEL'], { cache: false });
    expect(network(t)).toEqual(['/v1/places?codes=DEL', '/v1/places?codes=DEL']);

    const custom = { cache: { ttlMs: 60000, key: 'mine' } };
    expect(Object.keys(await places.getMany(['BOM'], custom))).toEqual(['BOM']);
    expect(Object.keys(await places.getMany(['HYD'], custom))).toEqual(['HYD']);
    const keys = t.storage.keys('cache:').map((k) => t.storage.get(k).key);
    expect(keys).not.toContain('mine');
    expect(keys.filter((k) => k.startsWith('places:many:'))).toHaveLength(3);
  });

  it('fails as a whole when one batch fails', async () => {
    const { places } = setup({}, { scenarios: { 'places.getMany': 'server-error' } });
    const r = await settle(places.getMany(['DEL', 'BOM']));
    expect(r.error).toBeInstanceOf(ApiError);
    expect(r.error.status).toBe(500);
  });
});

describe('places.resolveMetro', () => {
  it('lists the airports behind a metro / city code', async () => {
    const { t, places } = setup();
    const airports = await places.resolveMetro('lon');
    expect(codes(airports)).toEqual(LON_AIRPORTS);
    airports.forEach((a) => expect(a).toMatchObject({ type: 'airport', cityCode: 'LON' }));
    expect(network(t)).toEqual(['/v1/places/LON']);
    // known now: no further request, and get() shares the entry
    expect(codes(await places.resolveMetro('LON'))).toEqual(LON_AIRPORTS);
    expect((await places.get('LON')).code).toBe('LON');
    expect(t.emitted('http:request')).toHaveLength(1);
    expect(codes(await places.resolveMetro('MIL'))).toEqual(['MXP', 'LIN']);
  });

  it('resolves an airport code to that airport and an empty city to []', async () => {
    const { places } = setup();
    expect(await places.resolveMetro('DEL')).toEqual([DEL]);
    server.use(
      msw.get(`${BASE}/v1/places/:code`, () =>
        HttpResponse.json({ data: { code: 'XXC', type: 'city', name: 'Empty City' } })
      )
    );
    expect(await places.resolveMetro('XXC')).toEqual([]);
  });

  it('does not answer from the cache entry of places.get when its endpoint is another one', async () => {
    const { t, places } = setup({
      config: { endpoints: { 'places.resolveMetro': '/v1/metros/{code}' } },
    });
    server.use(
      msw.get(`${BASE}/v1/metros/:code`, () =>
        HttpResponse.json({ data: { ...byFixture.LON, airports: [byFixture.LHR] } })
      )
    );
    expect(codes((await places.get('LON')).airports)).toEqual(LON_AIRPORTS);
    t.store.reset('places');
    expect(codes(await places.resolveMetro('LON'))).toEqual(['LHR']);
    expect(network(t)).toEqual(['/v1/places/LON', '/v1/metros/LON']);
    // with the default table both share the entry
    const shared = setup();
    await shared.places.get('LON');
    shared.t.store.reset('places');
    expect(codes(await shared.places.resolveMetro('LON'))).toEqual(LON_AIRPORTS);
    expect(network(shared.t)).toEqual(['/v1/places/LON']);
  });

  it('rejects unknown and malformed codes', async () => {
    const { places } = setup();
    expect((await settle(places.resolveMetro('ZZZ'))).error).toBeInstanceOf(NotFoundError);
    await expectInvalid(places.resolveMetro('LONDON'), 'code', 'iata');
  });
});

// ── nearby / popular ─────────────────────────────────────────────────────────────────────────────

describe('places.nearby', () => {
  it('lists airports around a code or a point with their distance', async () => {
    const { t, places } = setup();
    const around = await places.nearby('lhr');
    expect(codes(around)).toEqual(['LCY', 'LGW', 'STN']);
    around.forEach((p) => expect(p.distanceKm).toBeGreaterThan(0));
    const point = await places.nearby({ lat: 19.07, lng: 72.87 }, { radiusKm: 700, limit: 2 });
    expect(codes(point)).toEqual(['BOM', 'GOI']);
    expect(network(t)).toEqual([
      '/v1/places/nearby?code=LHR&radiusKm=200&limit=5',
      '/v1/places/nearby?lat=19.07&lng=72.87&radiusKm=700&limit=2',
    ]);
    // indexed without the query-specific distance
    expect(t.store.get('places').byCode.LCY).toEqual(byFixture.LCY);
  });

  it('is cached for 24 h per origin and options', async () => {
    let now = Date.parse('2027-01-10T00:00:00Z');
    const { t, places } = setup({ now: () => now });
    const first = await places.nearby('DEL', { radiusKm: 500 });
    expect(await places.nearby('del', { radiusKm: 500 })).toEqual(first);
    expect(network(t)).toHaveLength(1);
    expect(t.storage.get(t.storage.keys('cache:')[0]).key).toMatch(/^places:nearby:/);
    await places.nearby('DEL', { radiusKm: 600 });
    await places.nearby({ lat: 28.5, lng: 77.1 }, { radiusKm: 500 });
    expect(network(t)).toHaveLength(3);
    now += DAY + 1000;
    await places.nearby('DEL', { radiusKm: 500 });
    expect(network(t)).toHaveLength(4);
    await places.nearby('DEL', { radiusKm: 500 }, { cache: false });
    expect(network(t)).toHaveLength(5);
  });

  it('never writes the answer for a position to the cache unless the caller asks', async () => {
    const { t, places } = setup();
    const here = { lat: 19.0712345, lng: 72.8712345 };
    expect(codes(await places.nearby(here))).toEqual(['BOM']);
    await places.nearby(here);
    expect(network(t)).toEqual([
      '/v1/places/nearby?lat=19.0712345&lng=72.8712345&radiusKm=200&limit=5',
      '/v1/places/nearby?lat=19.0712345&lng=72.8712345&radiusKm=200&limit=5',
    ]);
    expect(t.storage.keys('cache:')).toEqual([]);
    const stored = () => JSON.stringify(t.storage.keys().map((k) => [k, t.storage.get(k)]));
    expect(stored()).not.toContain('19.07');
    const optIn = { cache: { ttlMs: 60000 } };
    await places.nearby(here, {}, optIn);
    await places.nearby(here, {}, optIn);
    expect(network(t)).toHaveLength(3);
    expect(t.storage.keys('cache:')).toHaveLength(1);
  });

  it('validates origin, radius and limit', async () => {
    const { t, places } = setup();
    await expectInvalid(places.nearby('DELHI'), 'origin', 'iata');
    await expectInvalid(places.nearby(42), 'origin', 'type');
    await expectInvalid(places.nearby(), 'origin', 'type');
    await expectInvalid(places.nearby({ lat: 0, lng: 181 }), 'origin.lng', 'range');
    await expectInvalid(places.nearby({ lat: '1', lng: 2 }), 'origin.lat', 'range');
    await expectInvalid(places.nearby('DEL', { radiusKm: 0 }), 'options.radiusKm', 'range');
    await expectInvalid(places.nearby('DEL', { radiusKm: '50' }), 'options.radiusKm', 'range');
    await expectInvalid(places.nearby('DEL', { limit: 100 }), 'options.limit', 'range');
    await expectInvalid(places.nearby('DEL', []), 'options', 'type');
    expect(t.emitted('http:request')).toEqual([]);
    expect((await settle(places.nearby('ZZZ'))).error).toBeInstanceOf(NotFoundError);
  });
});

describe('places.popular / places.popularRoutes', () => {
  it('lists popular places for the market of the client and caches per market', async () => {
    const { t, places } = setup({ config: { market: 'IN' } });
    const india = await places.popular();
    expect(codes(india)).toEqual(popularFixture.markets.IN);
    await places.popular();
    expect(network(t)).toEqual(['/v1/places/popular']);
    expect(t.storage.get(t.storage.keys('cache:')[0]).key).toMatch(/^places:popular:-:IN:/);

    t.store.set('prefs', { market: 'GB' });
    const britain = await places.popular();
    expect(codes(britain)).toEqual(popularFixture.markets.GB);
    expect(britain[0].airports).toHaveLength(4);
    expect(network(t)).toHaveLength(2);
    expect(t.store.get('places').byCode.LGW).toEqual(byFixture.LGW);
  });

  it('sends from, market and limit', async () => {
    const { t, places } = setup();
    const list = await places.popular({ from: 'del', market: 'IN', limit: 3 });
    expect(codes(list)).toEqual(['BOM', 'BLR', 'GOI']);
    expect(network(t)).toEqual(['/v1/places/popular?from=DEL&market=IN&limit=3']);
    expect(codes(await places.popular(null))).toEqual(popularFixture.default);
  });

  it('validates the options of popular and popularRoutes', async () => {
    const { t, places } = setup();
    await expectInvalid(places.popular({ from: 'DELHI' }), 'options.from', 'iata');
    await expectInvalid(places.popular({ market: 'in dia' }), 'options.market', 'format');
    await expectInvalid(places.popular({ limit: 0 }), 'options.limit', 'range');
    await expectInvalid(places.popular('IN'), 'options', 'type');
    await expectInvalid(places.popularRoutes({ from: 1 }), 'options.from', 'iata');
    await expectInvalid(places.popularRoutes({ limit: 99 }), 'options.limit', 'range');
    expect(t.emitted('http:request')).toEqual([]);
  });

  it('lists popular routes with full places and prices', async () => {
    const { t, places } = setup({ config: { currency: 'INR', market: 'IN', locale: 'en-IN' } });
    const routes = await places.popularRoutes();
    expect(routes).toHaveLength(10);
    expect(routes[0]).toEqual({
      origin: DEL,
      destination: byFixture.BOM,
      price: { amount: '4850.00', currency: 'INR' },
    });
    await places.popularRoutes();
    expect(network(t)).toEqual(['/v1/routes/popular']);
    expect(t.storage.get(t.storage.keys('cache:')[0]).key).toMatch(/^places:routes:en-IN:IN:INR:/);
    expect(t.store.get('places').byCode.BOM).toEqual(byFixture.BOM);

    const fromDelhi = await places.popularRoutes({ from: 'del', limit: 2 });
    expect(fromDelhi.map((r) => `${r.origin.code}-${r.destination.code}`)).toEqual([
      'DEL-BOM',
      'DEL-BLR',
    ]);
    expect(network(t)[1]).toBe('/v1/routes/popular?from=DEL&limit=2');
  });

  it('hydrates routes whose ends are bare codes', async () => {
    const { t, places } = setup();
    server.use(
      msw.get(`${BASE}/v1/routes/popular`, () =>
        HttpResponse.json({
          data: [
            { origin: 'DEL', destination: 'BOM', price: { amount: 4850, currency: 'inr' } },
            { origin: { code: 'BOM' }, destination: 'QQQ' },
            { origin: 'DEL' },
            'junk',
          ],
        })
      )
    );
    const routes = await places.popularRoutes(
      {},
      { query: { v: 2 }, cache: { ttlMs: 1000, key: 'r' } }
    );
    expect(routes).toEqual([
      { origin: DEL, destination: byFixture.BOM, price: { amount: '4850.00', currency: 'INR' } },
      { origin: byFixture.BOM, destination: { code: 'QQQ', type: 'airport' } },
    ]);
    // every route owns its places
    expect(routes[0].destination).not.toBe(routes[1].origin);
    // the hydration request carries neither the caller's extra query nor its cache key
    expect(network(t)).toEqual(['/v1/routes/popular?v=2', '/v1/places?codes=BOM%2CDEL%2CQQQ']);
  });
});

describe('places.popularRoutes prices', () => {
  it('normalises amounts to the decimals of their currency and drops what is not a price', async () => {
    const { places } = setup();
    const route = (price) => ({ origin: DEL, destination: byFixture.BOM, price });
    server.use(
      msw.get(`${BASE}/v1/routes/popular`, () =>
        HttpResponse.json({
          data: [
            route({ amount: 0.1 + 0.2, currency: 'inr' }),
            route({ amount: '1200.4', currency: 'JPY' }),
            route({ amount: 'abc', currency: 'INR' }),
            route({ amount: '100', currency: 'rupees' }),
            route({ amount: -5, currency: 'INR' }),
            route({ amount: null, currency: 'INR' }),
            route('4850 INR'),
          ],
        })
      )
    );
    const routes = await places.popularRoutes();
    expect(routes.map((r) => r.price)).toEqual([
      { amount: '0.30', currency: 'INR' },
      { amount: '1200', currency: 'JPY' },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(routes.map((r) => 'price' in r)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('hydrates route ends that come back as trimmed records', async () => {
    const { t, places } = setup();
    server.use(
      msw.get(`${BASE}/v1/routes/popular`, () =>
        HttpResponse.json({
          data: [{ origin: { code: 'DEL', name: 'Delhi' }, destination: byFixture.BOM }],
        })
      )
    );
    expect(await places.popularRoutes()).toEqual([{ origin: DEL, destination: byFixture.BOM }]);
    expect(network(t)).toEqual(['/v1/routes/popular', '/v1/places?codes=DEL']);
  });
});

// ── detectLocation ───────────────────────────────────────────────────────────────────────────────

describe('places.detectLocation', () => {
  it('locates by IP and fills prefs.homeAirport only when it is unset', async () => {
    const { t, places } = setup();
    expect(t.store.get('prefs').homeAirport).toBeNull();
    const place = await places.detectLocation({ via: 'ip' });
    expect(place).toEqual(DEL);
    expect(network(t)).toEqual(['/v1/places/geoip']);
    expect(t.store.get('prefs').homeAirport).toBe('DEL');
    expect(t.store.get('places').byCode.DEL).toEqual(DEL);
    await flush();
    const changes = t.emitted('state:change').map((e) => `${e.payload.slice}:${e.payload.action}`);
    expect(changes).toContain('prefs:places/detectLocation');
    expect(t.emitted('prefs:change')).toEqual([]);

    const again = await places.detectLocation({ via: 'ip' }, { headers: { 'X-Mock-Geo': 'BOM' } });
    expect(again.code).toBe('BOM');
    expect(t.store.get('prefs').homeAirport).toBe('DEL');
    // never cached by default
    expect(network(t)).toHaveLength(2);
    expect(t.storage.keys('cache:')).toEqual([]);
  });

  it('resolves null when the backend cannot place the caller', async () => {
    const { t, places } = setup({}, { geo: null });
    expect(await places.detectLocation({ via: 'ip' })).toBeNull();
    expect(t.store.get('prefs').homeAirport).toBeNull();
    server.use(
      msw.get(`${BASE}/v1/places/geoip`, () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND' },
          { status: 404, headers: { 'content-type': 'application/problem+json' } }
        )
      )
    );
    expect(await places.detectLocation({ via: 'ip' })).toBeNull();
    // other failures are not swallowed
    const r = await settle(
      places.detectLocation({ via: 'ip' }, { headers: { 'X-Mock-Scenario': 'x' } })
    );
    expect(r.ok).toBe(true);
    server.use(...createHandlers({ scenarios: { 'places.detectLocation': 'server-error' } }));
    expect((await settle(places.detectLocation({ via: 'ip' }))).error).toBeInstanceOf(ApiError);
  });

  it('never touches navigator for via: ip, and defaults to auto (IP without a granted permission)', async () => {
    const { t, places } = setup();
    let touched = 0;
    vi.stubGlobal('navigator', {
      get geolocation() {
        touched += 1;
        return undefined;
      },
      get permissions() {
        touched += 1;
        return undefined;
      },
    });
    expect((await places.detectLocation({ via: 'ip' })).code).toBe('DEL');
    expect(touched).toBe(0);
    expect((await places.detectLocation({ via: 'auto' })).code).toBe('DEL');
    expect(touched).toBeGreaterThan(0);
    vi.unstubAllGlobals();

    // no geolocation API at all (server, Node): auto falls back to the IP lookup
    vi.stubGlobal('navigator', undefined);
    expect((await places.detectLocation()).code).toBe('DEL');
    expect((await places.detectLocation({ via: 'geolocation' })).code).toBe('DEL');
    expect(network(t)).toEqual([
      '/v1/places/geoip',
      '/v1/places/geoip',
      '/v1/places/geoip',
      '/v1/places/geoip',
    ]);
  });

  it('uses the browser position for via: geolocation, rounded to two decimals', async () => {
    const { t, places } = setup();
    const navigator = stubGeolocation((ok) =>
      ok({ coords: { latitude: 12.971599, longitude: 77.594566 } })
    );
    const place = await places.detectLocation({ via: 'geolocation' });
    expect(place.code).toBe('BLR');
    expect(place.distanceKm).toBeGreaterThan(0);
    expect(network(t)).toEqual(['/v1/places/geoip?lat=12.97&lng=77.59']);
    expect(navigator.geolocation.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(navigator.geolocation.getCurrentPosition.mock.calls[0][2]).toEqual({
      enableHighAccuracy: false,
      timeout: 10000,
      maximumAge: 600000,
    });
    expect(t.store.get('prefs').homeAirport).toBe('BLR');
    expect(t.store.get('places').byCode.BLR).toEqual(byFixture.BLR);
  });

  it('falls back to the IP lookup when geolocation is denied, fails or throws', async () => {
    const { t, places } = setup();
    stubGeolocation((_ok, fail) => fail({ code: 1, message: 'User denied Geolocation' }));
    expect((await places.detectLocation({ via: 'geolocation' })).code).toBe('DEL');
    stubGeolocation(() => {
      throw new Error('insecure context');
    });
    expect((await places.detectLocation({ via: 'geolocation' })).code).toBe('DEL');
    stubGeolocation((ok) => ok({ coords: { latitude: NaN, longitude: 1 } }));
    expect((await places.detectLocation({ via: 'geolocation' })).code).toBe('DEL');
    expect(network(t)).toEqual(['/v1/places/geoip', '/v1/places/geoip', '/v1/places/geoip']);
  });

  it('falls back to the IP lookup when the prompt stays unanswered for 10 s', async () => {
    useFakeTimers();
    const backend = fakeBackend(() => DEL);
    const { places } = setup({ fetch: backend.fetch }, false);
    stubGeolocation(() => {});
    const pending = places.detectLocation({ via: 'geolocation' });
    await vi.advanceTimersByTimeAsync(9999);
    expect(backend.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).code).toBe('DEL');
    expect(backend.calls.map((c) => c.url)).toEqual(['/v1/places/geoip']);
    // what is left is the store's debounced write of prefs.homeAirport, not a timer of the module
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('auto uses geolocation only when the permission is already granted', async () => {
    const { t, places } = setup();
    const position = (ok) => ok({ coords: { latitude: 19.09, longitude: 72.87 } });
    const prompt = stubGeolocation(position, 'prompt');
    expect((await places.detectLocation({ via: 'auto' })).code).toBe('DEL');
    expect(prompt.permissions.query).toHaveBeenCalledWith({ name: 'geolocation' });
    expect(prompt.geolocation.getCurrentPosition).not.toHaveBeenCalled();

    const granted = stubGeolocation(position, 'granted');
    expect((await places.detectLocation()).code).toBe('BOM');
    expect(granted.geolocation.getCurrentPosition).toHaveBeenCalledTimes(1);

    // no Permissions API, or one that throws: treated as not granted
    const bare = stubGeolocation(position);
    expect((await places.detectLocation()).code).toBe('DEL');
    expect(bare.geolocation.getCurrentPosition).not.toHaveBeenCalled();
    const broken = stubGeolocation(position);
    broken.permissions = { query: vi.fn(async () => Promise.reject(new TypeError('nope'))) };
    expect((await places.detectLocation()).code).toBe('DEL');
    expect(network(t)).toEqual([
      '/v1/places/geoip',
      '/v1/places/geoip?lat=19.09&lng=72.87',
      '/v1/places/geoip',
      '/v1/places/geoip',
    ]);
  });

  it('rejects with AbortError when the signal aborts or the module is destroyed while waiting', async () => {
    useFakeTimers();
    const backend = fakeBackend(() => DEL);
    const { places } = setup({ fetch: backend.fetch }, false);
    stubGeolocation(() => {});
    const controller = new AbortController();
    const waiting = settle(
      places.detectLocation({ via: 'geolocation' }, { signal: controller.signal })
    );
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    expect((await waiting).error).toBeInstanceOf(AbortError);
    expect(vi.getTimerCount()).toBe(0);

    const already = new AbortController();
    already.abort();
    const early = await settle(
      places.detectLocation({ via: 'geolocation' }, { signal: already.signal })
    );
    expect(early.error).toBeInstanceOf(AbortError);
    expect(vi.getTimerCount()).toBe(0);

    const second = settle(places.detectLocation({ via: 'geolocation' }));
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    places.destroy();
    const r = await second;
    expect(r.error).toBeInstanceOf(AbortError);
    expect(r.error.reason).toBe('destroyed');
    expect(vi.getTimerCount()).toBe(0);
    expect(backend.calls).toHaveLength(0);
  });

  it('once destroyed, rejects without prompting, locating or writing the preference', async () => {
    useFakeTimers();
    const { t, places } = setup({ fetch: fakeBackend(() => DEL).fetch }, false);
    const navigator = stubGeolocation(
      (ok) => ok({ coords: { latitude: 19, longitude: 72 } }),
      'granted'
    );
    places.destroy();
    for (const via of ['geolocation', 'auto', 'ip']) {
      const r = await settle(places.detectLocation({ via }));
      expect(r.error, via).toBeInstanceOf(AbortError);
      expect(r.error.reason).toBe('destroyed');
    }
    expect(navigator.geolocation.getCurrentPosition).not.toHaveBeenCalled();
    expect(navigator.permissions.query).not.toHaveBeenCalled();
    expect(t.emitted('http:request')).toEqual([]);
    expect(t.store.get('prefs').homeAirport).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not write a suggestion that arrives after destroy()', async () => {
    const backend = fakeBackend();
    const { t, places } = setup({ fetch: backend.fetch }, false);
    const pending = settle(places.detectLocation({ via: 'ip' }, { tag: 'kept' }));
    await macrotask();
    expect(backend.calls).toHaveLength(1);
    places.destroy();
    backend.calls[0].respond(DEL);
    expect((await pending).value).toEqual(DEL);
    expect(t.store.get('prefs').homeAirport).toBeNull();
    expect(t.store.get('places').byCode).toEqual({});
  });

  it('resolves null, and keeps the preference unset, for a suggestion that is not an IATA code', async () => {
    const { t, places } = setup();
    server.use(
      msw.get(`${BASE}/v1/places/geoip`, () =>
        HttpResponse.json({ data: { code: 'not-a-code', name: 'Somewhere', tz: 'UTC' } })
      )
    );
    expect(await places.detectLocation({ via: 'ip' })).toBeNull();
    expect(t.store.get('prefs').homeAirport).toBeNull();
    expect(t.store.get('places').byCode).toEqual({});
  });

  it('never keeps the position it sent, in the cache or anywhere in storage', async () => {
    const { t, places } = setup();
    stubGeolocation((ok) => ok({ coords: { latitude: 12.971599, longitude: 77.594566 } }));
    expect((await places.detectLocation({ via: 'geolocation' })).code).toBe('BLR');
    await flush();
    expect(t.storage.keys('cache:')).toEqual([]);
    const stored = JSON.stringify(t.storage.keys().map((k) => [k, t.storage.get(k)]));
    expect(stored).not.toContain('12.97');
    expect(stored).not.toContain('77.59');
  });

  it('validates via and does not keep an answer the server marks no-store', async () => {
    const { t, places } = setup();
    await expectInvalid(places.detectLocation({ via: 'gps' }), 'options.via', 'enum');
    await expectInvalid(places.detectLocation('ip'), 'options', 'type');
    expect(t.emitted('http:request')).toEqual([]);
    const opts = { cache: { ttlMs: 60000 } };
    await places.detectLocation({ via: 'ip' }, opts);
    await places.detectLocation({ via: 'ip' }, opts);
    expect(network(t)).toHaveLength(2);
    expect(t.storage.keys('cache:')).toEqual([]);
  });
});

// ── reference lists ──────────────────────────────────────────────────────────────────────────────

describe('places.airlines', () => {
  it('lists airlines (cached 24 h) and returns one by code', async () => {
    let now = Date.parse('2027-01-10T00:00:00Z');
    const { t, places } = setup({ now: () => now });
    const list = await places.airlines.list();
    expect(list).toEqual(airlinesFixture);
    await places.airlines.list();
    now += DAY - 1000;
    await places.airlines.list();
    expect(network(t)).toEqual(['/v1/airlines']);
    now += 2000;
    await places.airlines.list();
    expect(network(t)).toEqual(['/v1/airlines', '/v1/airlines']);

    expect(await places.airlines.get('ai')).toEqual({
      code: 'AI',
      name: 'Air India',
      logoUrl: 'https://api.ota.com/v1/airlines/AI/logo',
      alliance: 'Star Alliance',
      lowCost: false,
    });
    await places.airlines.get('AI');
    expect(network(t).slice(2)).toEqual(['/v1/airlines/AI']);
    expect((await places.airlines.get('6E')).lowCost).toBe(true);
  });

  it('rejects unknown and malformed airline codes', async () => {
    const { t, places } = setup();
    const r = await settle(places.airlines.get('ZZ'));
    expect(r.error).toBeInstanceOf(NotFoundError);
    expect(r.error.problem.detail).toBe('Unknown airline ZZ');
    const before = t.emitted('http:request').length;
    await expectInvalid(places.airlines.get('A'), 'code', 'format');
    await expectInvalid(places.airlines.get('TOOLONG'), 'code', 'format');
    await expectInvalid(places.airlines.get(6), 'code', 'format');
    await expectInvalid(places.airlines.list('x'), 'opts', 'type');
    expect(t.emitted('http:request')).toHaveLength(before);
  });

  it('logoUrl is pure and follows the endpoint table', () => {
    const { t, places } = setup();
    expect(places.airlines.logoUrl('6e')).toBe('https://api.ota.com/v1/airlines/6E/logo');
    expect(places.airlines.logoUrl('AI', { size: 64 })).toBe(
      'https://api.ota.com/v1/airlines/AI/logo?size=64'
    );
    expect(places.airlines.logoUrl('AI', null)).toBe('https://api.ota.com/v1/airlines/AI/logo');
    expect(t.emitted()).toEqual([]);
    for (const [args, path] of [
      [['A'], 'code'],
      [[undefined], 'code'],
      [['AI', { size: 4 }], 'options.size'],
      [['AI', { size: 2000 }], 'options.size'],
      [['AI', { size: 32.5 }], 'options.size'],
      [['AI', 'big'], 'options'],
    ]) {
      let error;
      try {
        places.airlines.logoUrl(...args);
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(args)).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe(path);
    }

    const cdn = setup({
      config: { endpoints: { 'places.airlines.logoUrl': 'https://cdn.ota.com/air/{code}.svg' } },
    });
    expect(cdn.places.airlines.logoUrl('ai', { size: 128 })).toBe(
      'https://cdn.ota.com/air/AI.svg?size=128'
    );
    const other = setup({ config: { baseUrl: 'https://flights.example.com/api' } }, false);
    expect(other.places.airlines.logoUrl('AI')).toBe(
      'https://flights.example.com/api/v1/airlines/AI/logo'
    );
  });

  it('the logo URL is served by the mock backend', async () => {
    const { places } = setup();
    const response = await fetch(places.airlines.logoUrl('AI', { size: 48 }), {
      headers: { Connection: 'close' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/svg+xml');
    expect(await response.text()).toContain('width="48"');
  });
});

describe('places.alliances / aircraft / countries / currencies / exchangeRates', () => {
  it('returns the cached reference lists', async () => {
    const { t, places } = setup();
    expect(await places.alliances()).toEqual(alliancesFixture);
    expect(await places.countries()).toEqual(countriesFixture);
    expect(await places.currencies()).toEqual(currenciesFixture);
    expect(await places.aircraft.get('32n')).toEqual({ code: '32N', name: 'Airbus A320neo' });
    await places.alliances();
    await places.countries();
    await places.currencies();
    await places.aircraft.get('32N');
    expect(network(t)).toEqual([
      '/v1/alliances',
      '/v1/countries',
      '/v1/currencies',
      '/v1/aircraft/32N',
    ]);
    expect(cached(t)).toHaveLength(4);
    const keys = t.storage.keys('cache:').map((k) => t.storage.get(k).key);
    expect(keys.map((k) => k.split(':').slice(0, 2).join(':')).sort()).toEqual([
      'places:aircraft',
      'places:alliances',
      'places:countries',
      'places:currencies',
    ]);
  });

  it('normalises sparse reference records', async () => {
    const { places } = setup();
    server.use(
      msw.get(`${BASE}/v1/countries`, () =>
        HttpResponse.json({ data: [{ code: 'in' }, { name: 'x' }, null] })
      ),
      msw.get(`${BASE}/v1/currencies`, () =>
        HttpResponse.json({ data: { items: [{ code: 'jpy', decimals: 0 }, { code: 'inr' }] } })
      ),
      msw.get(`${BASE}/v1/alliances`, () =>
        HttpResponse.json({ data: [{ code: 'star', airlines: ['ai', 7, 'lh'] }, {}] })
      ),
      msw.get(`${BASE}/v1/airlines`, () =>
        HttpResponse.json({ data: [{ code: 'ai', lowCost: 'no' }, 'junk'] })
      )
    );
    expect(await places.countries()).toEqual([
      { code: 'IN', name: 'IN', dialCode: '', currency: '' },
    ]);
    expect(await places.currencies()).toEqual([
      { code: 'JPY', name: 'JPY', symbol: 'JPY', decimals: 0 },
      { code: 'INR', name: 'INR', symbol: 'INR', decimals: 2 },
    ]);
    expect(await places.alliances()).toEqual([
      { code: 'star', name: 'star', airlines: ['AI', 'LH'] },
    ]);
    expect(await places.airlines.list()).toEqual([{ code: 'AI', name: 'AI' }]);
  });

  it('rejects unknown and malformed aircraft codes', async () => {
    const { places } = setup();
    expect((await settle(places.aircraft.get('ZZZ'))).error).toBeInstanceOf(NotFoundError);
    await expectInvalid(places.aircraft.get('A3'), 'code', 'format');
    await expectInvalid(places.aircraft.get('A320NEO'), 'code', 'format');
    await expectInvalid(places.aircraft.get(), 'code', 'format');
  });

  it('quotes exchange rates against the given base or the currency of the client, cached 1 h', async () => {
    let now = Date.parse('2027-01-10T00:00:00Z');
    const { t, places } = setup(
      { now: () => now, config: { currency: 'INR' } },
      { now: () => now }
    );
    const inr = await places.exchangeRates();
    expect(inr.base).toBe('INR');
    expect(inr.rates.INR).toBe(1);
    expect(inr.rates.USD).toBeCloseTo(1 / 83.2, 8);
    expect(inr.asOf).toBe('2027-01-10T00:00:00Z');
    expect(network(t)).toEqual(['/v1/fx?base=INR']);

    const eur = await places.exchangeRates('eur');
    expect(eur.base).toBe('EUR');
    expect(eur.rates.EUR).toBe(1);
    expect(network(t)).toEqual(['/v1/fx?base=INR', '/v1/fx?base=EUR']);

    now += HOUR - 1000;
    expect(await places.exchangeRates('INR')).toEqual(inr);
    expect(network(t)).toHaveLength(2);
    now += 2000;
    const later = await places.exchangeRates('INR');
    expect(later.asOf).toBe('2027-01-10T01:00:01Z');
    expect(network(t)).toHaveLength(3);
  });

  it('lets the backend choose the base without a currency preference', async () => {
    const { t, places } = setup();
    const rates = await places.exchangeRates();
    expect(rates.base).toBe('USD');
    expect(rates.rates.INR).toBe(83.2);
    expect(network(t)).toEqual(['/v1/fx']);
    expect(await places.exchangeRates(null, { cache: false })).toMatchObject({ base: 'USD' });
  });

  it('keys a base-less quote by the currency the request carries', async () => {
    const { t, places } = setup();
    const inEuro = { headers: { 'X-Currency': 'EUR' } };
    expect((await places.exchangeRates(undefined, inEuro)).base).toBe('EUR');
    // not answered from the entry of the caller that overrode the currency
    expect((await places.exchangeRates()).base).toBe('USD');
    expect((await places.exchangeRates(undefined, inEuro)).base).toBe('EUR');
    expect(network(t)).toEqual(['/v1/fx', '/v1/fx']);
    const keys = t.storage.keys('cache:').map((k) => t.storage.get(k).key);
    expect(keys.map((k) => k.split(':').slice(0, 3).join(':')).sort()).toEqual([
      'places:fx:-',
      'places:fx:EUR',
    ]);
    // with a base the answer does not depend on anything else
    await places.exchangeRates('INR');
    await places.exchangeRates('INR', inEuro);
    expect(network(t)).toHaveLength(3);
  });

  it('validates the base and maps a rejected base to UnprocessableError', async () => {
    const { t, places } = setup();
    await expectInvalid(places.exchangeRates('RUPEE'), 'base', 'format');
    await expectInvalid(places.exchangeRates(356), 'base', 'format');
    await expectInvalid(places.exchangeRates('INR', 1), 'opts', 'type');
    expect(t.emitted('http:request')).toEqual([]);
    const r = await settle(places.exchangeRates('XXX'));
    expect(r.error).toBeInstanceOf(UnprocessableError);
    expect(r.error).toMatchObject({ status: 422, code: 'VALIDATION_FAILED' });
    expect(r.error.fieldErrors).toEqual({ base: ['must be a supported currency code'] });
  });

  it('keeps only usable rates', async () => {
    const { places } = setup();
    server.use(
      msw.get(`${BASE}/v1/fx`, () =>
        HttpResponse.json({
          data: { rates: { usd: '0.012', EUR: 0.011, BAD: -1, XX: 2, GBP: 'n/a' } },
        })
      )
    );
    expect(await places.exchangeRates('INR')).toEqual({
      base: 'INR',
      rates: { USD: 0.012, EUR: 0.011 },
    });
  });
});

// ── recent ───────────────────────────────────────────────────────────────────────────────────────

describe('places.recent', () => {
  it('keeps the most recently used places in storage, latest first', () => {
    const { t, places } = setup();
    expect(places.recent.list()).toEqual([]);
    places.recent.add(DEL);
    places.recent.add(byFixture.BOM);
    expect(codes(places.recent.list())).toEqual(['BOM', 'DEL']);
    expect(t.storage.get('recentPlaces')).toEqual([byFixture.BOM, DEL]);
    // re-adding moves a place to the head without duplicating it
    places.recent.add({ ...DEL });
    expect(codes(places.recent.list())).toEqual(['DEL', 'BOM']);
    // no request, no state, no event
    expect(t.emitted()).toEqual([]);
    expect(t.store.get('places')).toEqual({ byCode: {} });
  });

  it('caps the list at 10 and stores neither airports nor distances', () => {
    const { t, places } = setup();
    const airports = placesFixture.filter((p) => p.type === 'airport').slice(0, 12);
    airports.forEach((p) => places.recent.add(p));
    const list = places.recent.list();
    expect(list).toHaveLength(10);
    expect(codes(list)).toEqual(codes(airports).reverse().slice(0, 10));

    places.recent.add({
      ...byFixture.LON,
      airports: [byFixture.LHR],
      distanceKm: 12,
      junk: true,
    });
    expect(places.recent.list()[0]).toEqual(byFixture.LON);
    expect(t.storage.get('recentPlaces')).toHaveLength(10);
    // returned lists are copies
    places.recent.list()[0].name = 'mutated';
    expect(places.recent.list()[0].name).toBe('London');
  });

  it('removes one place and clears the list', () => {
    const { t, places } = setup();
    places.recent.add(DEL);
    places.recent.add(byFixture.BOM);
    places.recent.remove('del');
    expect(codes(places.recent.list())).toEqual(['BOM']);
    places.recent.remove('ZZZ');
    expect(codes(places.recent.list())).toEqual(['BOM']);
    places.recent.clear();
    expect(places.recent.list()).toEqual([]);
    expect(t.storage.has('recentPlaces')).toBe(false);
  });

  it('validates its arguments synchronously', () => {
    const { places } = setup();
    for (const bad of [undefined, null, 'DEL', {}, { code: 'DELHI' }, { name: 'No code' }]) {
      expect(() => places.recent.add(bad)).toThrow(ValidationError);
    }
    expect(() => places.recent.remove('DELHI')).toThrow(ValidationError);
    expect(() => places.recent.remove()).toThrow(ValidationError);
    expect(places.recent.list()).toEqual([]);
  });

  it('survives a new module on the same storage and tolerates corrupt data', () => {
    const { t, places } = setup();
    places.recent.add(DEL);
    const again = createPlacesModule(t.ctx);
    expect(codes(again.recent.list())).toEqual(['DEL']);
    again.destroy();

    t.storage.set('recentPlaces', 'garbage');
    expect(places.recent.list()).toEqual([]);
    t.storage.set('recentPlaces', [DEL, null, { code: 'nope!' }, { ...DEL }, 'x', byFixture.BOM]);
    expect(codes(places.recent.list())).toEqual(['DEL', 'BOM']);
    places.recent.add(byFixture.HYD);
    expect(codes(t.storage.get('recentPlaces'))).toEqual(['HYD', 'DEL', 'BOM']);
  });
});

// ── state ────────────────────────────────────────────────────────────────────────────────────────

describe('places slice', () => {
  it('writes only when an answer brings something new', async () => {
    const { t, places } = setup();
    await places.search('mum');
    await flush();
    await places.search('mumb');
    await places.search('mum', {}, { cache: false });
    await flush();
    expect(sliceActions(t)).toEqual(['places/remember']);
  });

  it('keeps the airports of a known city when a later record has none', async () => {
    const { t, places } = setup();
    await places.get('LON');
    server.use(
      msw.get(`${BASE}/v1/places/search`, () =>
        HttpResponse.json({ data: [{ ...byFixture.LON, name: 'Greater London' }] })
      )
    );
    await places.search('london');
    const london = t.store.get('places').byCode.LON;
    expect(london.name).toBe('Greater London');
    expect(codes(london.airports)).toEqual(LON_AIRPORTS);
  });

  it('does not index partial places', async () => {
    const { t, places } = setup();
    server.use(
      msw.get(`${BASE}/v1/places`, () =>
        HttpResponse.json({
          data: { DEL: { cityCode: 'DEL', countryCode: 'IN' }, BOM: byFixture.BOM },
        })
      )
    );
    const result = await places.getMany(['DEL', 'BOM']);
    expect(result.DEL).toEqual({
      code: 'DEL',
      type: 'airport',
      cityCode: 'DEL',
      countryCode: 'IN',
    });
    expect(Object.keys(t.store.get('places').byCode)).toEqual(['BOM']);
  });

  it('drops the index when the locale changes, not for other preferences', async () => {
    const { t, places } = setup({ config: { locale: 'en-IN', currency: 'INR' } });
    await places.get('DEL');
    const previous = t.store.get('prefs');
    t.store.set('prefs', { currency: 'USD' });
    t.events.emit('prefs:change', { prefs: t.store.get('prefs'), previous, changed: ['currency'] });
    expect(Object.keys(t.store.get('places').byCode)).toEqual(['DEL']);

    const before = t.store.get('prefs');
    t.store.set('prefs', { locale: 'fr-FR' });
    t.events.emit('prefs:change', {
      prefs: t.store.get('prefs'),
      previous: before,
      changed: ['locale'],
    });
    expect(t.store.get('places')).toEqual({ byCode: {} });
    await flush();
    expect(sliceActions(t)).toEqual(['places/remember', 'places/reset']);
    // the next read goes out again, under the key of the new locale
    await places.get('DEL');
    expect(network(t)).toEqual(['/v1/places/DEL', '/v1/places/DEL']);
  });
});

// ── access gating ────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  it('an auth-level function rejects an anonymous caller before any request', async () => {
    const { t, places } = setup({
      config: { access: { rules: { 'places.search': 'auth', 'places.airlines.*': 'auth' } } },
    });
    expect(t.access.levelOf('places.search')).toBe('auth');
    const r = await settle(places.search('del'));
    expect(r.error).toBeInstanceOf(AuthError);
    expect(r.error.reason).toBe('unauthenticated');
    expect(r.error.key).toBe('places.search');
    const nested = await settle(places.airlines.list());
    expect(nested.error).toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual([
      'places.search',
      'places.airlines.list',
    ]);
    expect(t.emitted('http:request')).toEqual([]);
    // other functions stay open
    expect((await places.get('DEL')).code).toBe('DEL');

    t.authenticateAs();
    expect(codes(await places.search('del'))).toEqual(['DEL']);
    expect((await places.airlines.list()).length).toBeGreaterThan(0);
  });

  it('a guest-level function creates a guest session first', async () => {
    let created = 0;
    server.use(
      msw.post(`${BASE}/v1/sessions/guest`, () => {
        created += 1;
        return HttpResponse.json({ guestId: 'g_places', guestToken: 'gt_places' });
      })
    );
    const { t, places } = setup({ config: { access: { rules: { 'places.popular': 'guest' } } } });
    expect(t.auth.isGuest()).toBe(false);
    const list = await places.popular();
    expect(codes(list)).toEqual(popularFixture.default);
    expect(created).toBe(1);
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    expect(network(t)).toEqual(['/v1/sessions/guest', '/v1/places/popular']);
    await places.popular({ limit: 2 });
    expect(created).toBe(1);
  });

  it('destroy is never gated', () => {
    const { t, places } = setup({ config: { access: { default: 'auth' } } });
    expect(() => places.destroy()).not.toThrow();
    expect(t.emitted('auth:required')).toEqual([]);
  });
});

// ── inside a real client ─────────────────────────────────────────────────────────────────────────

describe('inside a client', () => {
  it('is exposed as client.places, follows setLocale and is destroyed with the client', async () => {
    server.use(...createHandlers());
    const client = createTestClient({
      modules: { places: createPlacesModule },
      isolate: true,
      config: { locale: 'en-IN' },
    });
    try {
      client.http.setHeader('Connection', 'close');
      expect(codes(await client.places.search('lon'))).toEqual(['LON']);
      expect(Object.keys(client.store.get('places').byCode)).toContain('LHR');
      client.setLocale('fr-FR');
      expect(client.store.get('places')).toEqual({ byCode: {} });
      expect((await client.places.detectLocation({ via: 'ip' })).code).toBe('DEL');
      expect(client.getPrefs().homeAirport).toBe('DEL');
      expect(client.places.airlines.logoUrl('AI')).toBe('https://api.ota.com/v1/airlines/AI/logo');
      client.places.recent.add(DEL);
      expect(codes(client.places.recent.list())).toEqual(['DEL']);
    } finally {
      client.destroy();
    }
    const r = await settle(client.places.searchDebounced('lon'));
    expect(r.error).toBeInstanceOf(AbortError);
    expect(r.error.reason).toBe('destroyed');
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('destroy', () => {
  it('leaves no timer and no listener behind, and is idempotent', async () => {
    useFakeTimers();
    const backend = fakeBackend();
    const t = createTestContext({ fetch: backend.fetch });
    const baseline = t.events.listenerCount();
    const prefsBaseline = t.events.listenerCount('prefs:change');
    const places = createPlacesModule(t.ctx);
    live.push({ t, places });
    expect(t.events.listenerCount()).toBe(baseline + 1);
    expect(t.events.listenerCount('prefs:change')).toBe(prefsBaseline + 1);

    stubGeolocation(() => {});
    const debounced = settle(places.searchDebounced('lon'));
    const locating = settle(places.detectLocation({ via: 'geolocation' }));
    // the module's own timers: the debounce and the geolocation guard
    expect(vi.getTimerCount()).toBe(2);
    const inflight = settle(places.get('DEL'));
    await macrotask();
    expect(backend.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(3); // + the request timeout of http
    expect(t.http.inflight('places')).toBe(1);

    places.destroy();
    // the module's timers are gone at once; http drops its own when the aborted request settles
    expect(vi.getTimerCount()).toBe(1);
    expect(t.events.listenerCount()).toBe(baseline);
    expect(t.events.listenerCount('prefs:change')).toBe(prefsBaseline);
    for (const r of await Promise.all([debounced, locating, inflight])) {
      expect(r.error).toBeInstanceOf(AbortError);
      expect(r.error.reason).toBe('destroyed');
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(t.http.inflight('places')).toBe(0);
    places.destroy();
    await vi.advanceTimersByTimeAsync(20000);
    expect(backend.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops indexing and reacting to preferences once destroyed', async () => {
    const backend = fakeBackend();
    const { t, places } = setup({ fetch: backend.fetch }, false);
    const pending = settle(places.search('del', {}, { tag: 'kept' }));
    await macrotask();
    expect(backend.calls).toHaveLength(1);
    places.destroy();
    backend.calls[0].respond([DEL]);
    expect((await pending).value).toEqual([DEL]);
    expect(t.store.get('places')).toEqual({ byCode: {} });
    t.events.emit('prefs:change', { prefs: { locale: 'fr' }, previous: { locale: 'en' } });
    expect(t.store.get('places')).toEqual({ byCode: {} });
  });
});
