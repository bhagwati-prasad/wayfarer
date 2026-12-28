// Tests for src/mock/handlers/search.js: every search route of the in-memory facade answers with
// the documented shapes (Amadeus fixtures wrapped as the facade does, `{ data }` envelopes for the
// OTA-defined routes, RFC 9457 problem documents on failure), sessions are stateful and shared
// through `options.db`, and every scenario switch / request marker of the file header works.
// Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in between).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/search.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { validateAgainst } from '../helpers/swagger.js';

const BASE = 'https://api.ota.com';
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, '../../src/mock/fixtures');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));
const roundtrip = fixture('amadeus/search-roundtrip.json');
const onewayOut = fixture('amadeus/search-oneway-out.json');
const onewayIn = fixture('amadeus/search-oneway-in.json');
const international = fixture('amadeus/search-international.json');
const multicity = fixture('amadeus/search-multicity.json');

const SEARCH = '/v2/shopping/flight-offers';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Compiling the (large) search spec takes a while on a busy machine.
const SLOW = 60_000;

const RT = [
  ['DEL', 'BOM', '2027-11-20'],
  ['BOM', 'DEL', '2027-11-27'],
];

/** A `GetFlightOffersQuery` body for the given `[origin, destination, date]` slices. */
function searchBody(slices, { oneWay = true } = {}) {
  return {
    currencyCode: 'INR',
    originDestinations: slices.map(([origin, destination, date], i) => ({
      id: String(i + 1),
      originLocationCode: origin,
      destinationLocationCode: destination,
      departureDateTimeRange: { date },
    })),
    travelers: [{ id: '1', travelerType: 'ADULT' }],
    sources: ['GDS'],
    searchCriteria: { maxFlightOffers: 250, addOneWayOffers: oneWay },
  };
}

const post = (path, body, { base = BASE, headers = {} } = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const get = (path, { base = BASE, headers = {} } = {}) => fetch(`${base}${path}`, { headers });

/** Open a session and return its envelope. */
async function open(slices = RT, how, target) {
  const res = await post(SEARCH, searchBody(slices, how), target);
  expect(res.status).toBe(200);
  return res.json();
}

function expectMoney(m) {
  expect(m).toEqual({
    amount: expect.stringMatching(/^\d+(\.\d+)?$/),
    currency: expect.stringMatching(/^[A-Z]{3}$/),
  });
}

function expectPlace(p) {
  expect(p).toMatchObject({
    code: expect.stringMatching(/^[A-Z]{3}$/),
    type: expect.stringMatching(/^(airport|city|metro)$/),
    name: expect.any(String),
    city: expect.any(String),
    country: expect.any(String),
    countryCode: expect.stringMatching(/^[A-Z]{2}$/),
    tz: expect.stringMatching(/^[A-Za-z]+\/[A-Za-z_]+$/),
  });
}

/**
 * `offer` validates against the `FlightOffer` definition of the search spec. Amadeus times are local
 * wall-clock times without an offset, which the spec's own `date-time` format rejects (C-1).
 */
function expectFlightOffer(offer) {
  const { errors } = validateAgainst('FlightOffersSearch', 'FlightOffer', offer);
  const real = errors.filter((e) => !(e.keyword === 'format' && e.params.format === 'date-time'));
  expect(real.map((e) => `${e.instancePath} ${e.message}`)).toEqual([]);
}

/** RFC 9457 problem document with the SDK extension members. */
async function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  const problem = await res.json();
  expect(problem).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    title: expect.any(String),
    status,
    detail: expect.any(String),
    code,
    requestId: expect.any(String),
  });
  expect(res.headers.get('x-request-id')).toBe(problem.requestId);
  return problem;
}

/** Facade `meta` every session answer carries. */
function expectSessionMeta(meta, { pending }) {
  expect(meta).toMatchObject({
    sessionId: expect.stringMatching(/^srch_\d+$/),
    expiresAt: expect.stringMatching(ISO),
    count: expect.any(Number),
    providersPending: pending,
    status: pending > 0 ? 'streaming' : 'complete',
    hasMore: false,
  });
}

// ── the default export ───────────────────────────────────────────────────────────────────────────

describe('handlers (default backend)', () => {
  it('registers each search route exactly once', () => {
    const routes = handlers.map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(routes).size).toBe(routes.length);
    expect(routes.sort()).toEqual(
      [
        `POST ${BASE}/v2/shopping/flight-offers`,
        `GET ${BASE}/v2/shopping/flight-offers`,
        `GET ${BASE}/v1/flights/search/:id`,
        `GET ${BASE}/v1/flights/search/:id/stream`,
        `GET ${BASE}/v1/flights/search/:id/alternatives`,
        `GET ${BASE}/v1/flights/prices/grid`,
        `GET ${BASE}/v1/flights/prices/calendar`,
        `GET ${BASE}/v1/flights/prices/graph`,
        `GET ${BASE}/v1/flights/prices/insights`,
        `GET ${BASE}/v1/flights/explore`,
      ].sort()
    );
  });

  it('covers every search.* endpoint key except the availability route owned by offers', () => {
    const table = createEndpoints().all();
    const patterns = new Set(handlers.map((h) => `${h.info.method} ${h.info.path}`));
    const owned = Object.keys(table).filter((key) => key.startsWith('search.'));
    expect(owned.length).toBeGreaterThanOrEqual(15);
    for (const key of owned) {
      const { method, path } = table[key];
      const pattern = `${method} ${BASE}${path.replace('{id}', ':id')}`;
      if (key === 'search.availability') expect(patterns.has(pattern), key).toBe(false);
      else expect(patterns.has(pattern), key).toBe(true);
    }
  });

  it('answers a search out of the box with two providers pending', async () => {
    server.use(...handlers);
    const res = await post(SEARCH, searchBody(RT));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const envelope = await res.json();
    expectSessionMeta(envelope.meta, { pending: 2 });
    expect(envelope.data).toHaveLength(14);
  });
});

// ── POST /v2/shopping/flight-offers ──────────────────────────────────────────────────────────────

describe('POST /v2/shopping/flight-offers', () => {
  it(
    'answers the roundtrip fixture with its one-way offers (native split)',
    async () => {
      server.use(...createHandlers());
      const envelope = await open();
      expect(Object.keys(envelope).sort()).toEqual(['data', 'dictionaries', 'meta']);
      expect(envelope.data).toEqual(roundtrip.data);
      expect(envelope.dictionaries).toEqual(roundtrip.dictionaries);
      expect(envelope.meta.oneWayCombinations).toEqual(roundtrip.meta.oneWayCombinations);
      expect(envelope.meta.count).toBe(14);
      expect(envelope.meta.split).toBe('native');
      expectSessionMeta(envelope.meta, { pending: 2 });
      // still a valid Flight Offers Search payload once wrapped
      expectFlightOffer(envelope.data[0]);
      expectFlightOffer(envelope.data[13]);
    },
    SLOW
  );

  it('leaves the one-way offers out when the body does not ask for them', async () => {
    server.use(...createHandlers());
    const envelope = await open(RT, { oneWay: false });
    expect(envelope.data).toEqual(roundtrip.data.filter((o) => !o.oneWay));
    expect(envelope.meta.count).toBe(8);
    expect(envelope.meta.oneWayCombinations).toBeUndefined();
    expect(envelope.meta.split).toBeUndefined();
  });

  it('chooses the fixture by slice count and route', async () => {
    server.use(...createHandlers({ pending: 0 }));
    const out = await open([['DEL', 'BOM', '2027-11-20']]);
    expect(out.data).toEqual(onewayOut.data);
    expect(out.meta.split).toBeUndefined();
    expectSessionMeta(out.meta, { pending: 0 });
    const back = await open([['BOM', 'DEL', '2027-11-27']]);
    expect(back.data).toEqual(onewayIn.data);
    expect(back.dictionaries).toEqual(onewayIn.dictionaries);
    const abroad = await open([
      ['DEL', 'LHR', '2027-12-10'],
      ['LHR', 'DEL', '2027-12-20'],
    ]);
    expect(abroad.data).toEqual(international.data);
    expect(abroad.meta.oneWayCombinations).toEqual(international.meta.oneWayCombinations);
    const multi = await open([
      ['DEL', 'BLR', '2027-12-01'],
      ['BLR', 'HYD', '2027-12-04'],
      ['HYD', 'DEL', '2027-12-07'],
    ]);
    expect(multi.data).toEqual(multicity.data);
    expect(multi.meta.oneWayCombinations).toHaveLength(3);
    // an unknown domestic-looking pair still gets the roundtrip fixture
    const other = await open([
      ['MAA', 'CCU', '2027-11-20'],
      ['CCU', 'MAA', '2027-11-27'],
    ]);
    expect(other.data).toEqual(roundtrip.data);
    // every search opens its own session
    const ids = [out, back, abroad, multi, other].map((e) => e.meta.sessionId);
    expect(ids).toEqual(['srch_1', 'srch_2', 'srch_3', 'srch_4', 'srch_5']);
  });

  it("split: 'unsupported' flags the facade and drops the one-way offers; 'none' drops them silently", async () => {
    server.use(...createHandlers({ split: 'unsupported' }));
    const flagged = await open();
    expect(flagged.meta.split).toBe('unsupported');
    expect(flagged.data.some((o) => o.oneWay)).toBe(false);
    expect(flagged.data).toHaveLength(8);
    expect(flagged.meta.oneWayCombinations).toBeUndefined();
    // a one-slice search is never flagged
    expect((await open([['DEL', 'BOM', '2027-11-20']])).meta.split).toBeUndefined();

    server.use(...createHandlers({ split: 'none' }));
    const silent = await open();
    expect(silent.meta.split).toBeUndefined();
    expect(silent.data).toHaveLength(8);
  });

  it('rejects a malformed body with an Amadeus-style 400', async () => {
    server.use(...createHandlers());
    const none = await expectProblem(await post(SEARCH, {}), 400, 'VALIDATION_FAILED');
    expect(none.errors).toEqual([
      {
        status: 400,
        code: 477,
        title: 'INVALID FORMAT',
        detail: expect.any(String),
        source: { pointer: '/originDestinations' },
      },
    ]);
    const tooMany = Array.from({ length: 7 }, () => RT[0]);
    await expectProblem(await post(SEARCH, searchBody(tooMany)), 400, 'VALIDATION_FAILED');
    const noPax = await expectProblem(
      await post(SEARCH, { ...searchBody(RT), travelers: [] }),
      400,
      'VALIDATION_FAILED'
    );
    expect(noPax.errors[0].source.pointer).toBe('/travelers');
    const badCode = await expectProblem(
      await post(SEARCH, searchBody([['DEL', 'B0M', '2027-11-20']])),
      400,
      'VALIDATION_FAILED'
    );
    expect(badCode.errors[0].source.pointer).toBe('/originDestinations/0/destinationLocationCode');
    const badDate = await expectProblem(
      await post(SEARCH, searchBody([['DEL', 'BOM', '20-11-2027']])),
      400,
      'VALIDATION_FAILED'
    );
    expect(badDate.errors[0].source.pointer).toBe(
      '/originDestinations/0/departureDateTimeRange/date'
    );
    // not JSON at all
    const raw = await fetch(`${BASE}${SEARCH}`, { method: 'POST', body: 'nope' });
    await expectProblem(raw, 400, 'VALIDATION_FAILED');
  });

  it('answers a date that is no calendar day with a 400, never with an exception', async () => {
    server.use(...createHandlers());
    const route = 'origin=DEL&destination=BOM';
    const quick = 'originLocationCode=DEL&destinationLocationCode=BOM&adults=1';
    const impossible = await expectProblem(
      await post(SEARCH, searchBody([['DEL', 'BOM', '2027-02-30']])),
      400,
      'VALIDATION_FAILED'
    );
    expect(impossible.errors[0].source.pointer).toBe(
      '/originDestinations/0/departureDateTimeRange/date'
    );
    for (const path of [
      `${SEARCH}?${quick}&departureDate=2027-02-30`,
      `${SEARCH}?${quick}&departureDate=2027-11-20&returnDate=2027-11-31`,
      `/v1/flights/prices/grid?${route}&departureDate=2027-02-30`,
      `/v1/flights/prices/grid?${route}&departureDate=2027-11-20&returnDate=2027-13-01`,
      `/v1/flights/prices/graph?${route}&from=2027-02-30&to=2027-03-02`,
      `/v1/flights/prices/graph?${route}&from=2027-02-27&to=2027-02-29`,
      '/v1/flights/explore?origin=DEL&from=2027-11-31&to=2027-12-05',
      '/v1/flights/explore?origin=DEL&month=2027-13',
    ]) {
      await expectProblem(await get(path), 400, 'VALIDATION_FAILED');
    }
  });

  it('request markers select the error scenarios', async () => {
    server.use(...createHandlers());
    const from = (origin) => post(SEARCH, searchBody([[origin, 'BOM', '2027-11-20']]));
    const invalid = await expectProblem(await from('ZZV'), 400, 'VALIDATION_FAILED');
    expect(invalid.errors[0]).toMatchObject({ code: 477, source: { pointer: expect.any(String) } });
    const failed = await expectProblem(await from('ZZE'), 500, 'INTERNAL_ERROR');
    expect(failed.errors[0]).toMatchObject({ status: 500, code: 141 });
    const limitedRes = await from('ZZR');
    expect(limitedRes.headers.get('retry-after')).toBe('2');
    await expectProblem(limitedRes, 429, 'RATE_LIMITED');
    const emptyRes = await from('ZZN');
    const empty = await emptyRes.json();
    expect(emptyRes.status).toBe(200);
    expect(empty.data).toEqual([]);
    expect(empty.meta.count).toBe(0);
    expect(empty.meta.sessionId).toBe('srch_1');
    // the caller's request id is echoed
    const echoed = await post(SEARCH, searchBody([['ZZE', 'BOM', '2027-11-20']]), {
      headers: { 'X-Request-Id': 'req_abc' },
    });
    expect((await echoed.json()).requestId).toBe('req_abc');
  });

  it('scenario.create forces the outcome of every search', async () => {
    const body = searchBody(RT);
    server.use(...createHandlers({ scenario: { create: 'error' } }));
    await expectProblem(await post(SEARCH, body), 500, 'INTERNAL_ERROR');
    server.use(...createHandlers({ scenario: { create: 'invalid' } }));
    await expectProblem(await post(SEARCH, body), 400, 'VALIDATION_FAILED');
    server.use(...createHandlers({ scenario: { create: 'rate_limited' } }));
    await expectProblem(await post(SEARCH, body), 429, 'RATE_LIMITED');
    server.use(...createHandlers({ scenario: { create: 'empty' } }));
    const empty = await (await post(SEARCH, body)).json();
    expect(empty.data).toEqual([]);
    expect(empty.meta.oneWayCombinations).toEqual([]);
    server.use(...createHandlers({ scenario: { create: 'ok' } }));
    expect((await (await post(SEARCH, body)).json()).data).toHaveLength(14);
  });
});

// ── GET /v2/shopping/flight-offers (quick path) ──────────────────────────────────────────────────

describe('GET /v2/shopping/flight-offers', () => {
  it('answers combined offers for one or two bounds', async () => {
    server.use(...createHandlers({ pending: 0 }));
    const query =
      'originLocationCode=DEL&destinationLocationCode=BOM&departureDate=2027-11-20&adults=1';
    const oneWay = await (await get(`${SEARCH}?${query}`)).json();
    expect(oneWay.data).toEqual(onewayOut.data);
    expectSessionMeta(oneWay.meta, { pending: 0 });
    const both = await (await get(`${SEARCH}?${query}&returnDate=2027-11-27`)).json();
    expect(both.data).toEqual(roundtrip.data.filter((o) => !o.oneWay));
    expect(both.meta.split).toBeUndefined();
    // the session can be read back
    const again = await (await get(`/v1/flights/search/${both.meta.sessionId}`)).json();
    expect(again.data).toEqual(both.data);

    await expectProblem(await get(`${SEARCH}?originLocationCode=DEL`), 400, 'VALIDATION_FAILED');
    await expectProblem(
      await get(
        `${SEARCH}?originLocationCode=DEL&destinationLocationCode=BOM&departureDate=x&adults=1`
      ),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(
        `${SEARCH}?originLocationCode=DEL&destinationLocationCode=BOM&departureDate=2027-11-20`
      ),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(`${SEARCH}?${query.replace('DEL', 'ZZE')}`),
      500,
      'INTERNAL_ERROR'
    );
  });
});

// ── GET /v1/flights/search/{id} ──────────────────────────────────────────────────────────────────

describe('GET /v1/flights/search/{id}', () => {
  it('serves the cached session, providersPending counting down 2 → 0 across polls', async () => {
    server.use(...createHandlers());
    const created = await open();
    expect(created.meta.providersPending).toBe(2);
    const id = created.meta.sessionId;
    const first = await (await get(`/v1/flights/search/${id}`)).json();
    expect(first.meta).toMatchObject({ sessionId: id, providersPending: 1, status: 'streaming' });
    expect(first.data).toEqual(created.data);
    expect(first.dictionaries).toEqual(created.dictionaries);
    expect(first.meta.oneWayCombinations).toEqual(created.meta.oneWayCombinations);
    expect(first.meta.expiresAt).toBe(created.meta.expiresAt);
    const second = await (await get(`/v1/flights/search/${id}`)).json();
    expect(second.meta).toMatchObject({ providersPending: 0, status: 'complete', split: 'native' });
    const third = await (await get(`/v1/flights/search/${id}`)).json();
    expect(third.meta.providersPending).toBe(0);
    expect(third.data).toEqual(created.data);
  });

  it('honours the pending and retryAfter options', async () => {
    server.use(...createHandlers({ pending: 1, retryAfter: 3 }));
    const res = await post(SEARCH, searchBody(RT));
    expect(res.headers.get('retry-after')).toBe('3');
    const { meta } = await res.json();
    expect(meta.providersPending).toBe(1);
    const poll = await get(`/v1/flights/search/${meta.sessionId}`);
    expect(poll.headers.get('retry-after')).toBeNull(); // complete: nothing to wait for
    expect((await poll.json()).meta.status).toBe('complete');

    server.use(...createHandlers({ pending: 0 }));
    const sync = await post(SEARCH, searchBody(RT));
    expect(sync.headers.get('retry-after')).toBeNull();
    expectSessionMeta((await sync.json()).meta, { pending: 0 });
  });

  it('answers 404 for an unknown session and 410 for an expired one', async () => {
    let clock = Date.parse('2027-06-01T00:00:00Z');
    server.use(...createHandlers({ now: () => clock, ttlMs: 60_000 }));
    await expectProblem(await get('/v1/flights/search/srch_nope'), 404, 'NOT_FOUND');
    const marker = await expectProblem(
      await get('/v1/flights/search/srch_expired'),
      410,
      'SEARCH_EXPIRED'
    );
    expect(marker.sessionId).toBe('srch_expired');

    const { meta } = await open();
    expect(meta.expiresAt).toBe('2027-06-01T00:01:00Z');
    clock += 59_999;
    expect((await get(`/v1/flights/search/${meta.sessionId}`)).status).toBe(200);
    clock += 1;
    const gone = await expectProblem(
      await get(`/v1/flights/search/${meta.sessionId}`),
      410,
      'SEARCH_EXPIRED'
    );
    expect(gone.sessionId).toBe(meta.sessionId);
    await expectProblem(
      await get(`/v1/flights/search/${meta.sessionId}/stream`),
      410,
      'SEARCH_EXPIRED'
    );
    await expectProblem(
      await get(`/v1/flights/search/${meta.sessionId}/alternatives`),
      410,
      'SEARCH_EXPIRED'
    );
  });

  it('scenario.poll forces the outcome of the session routes', async () => {
    server.use(...createHandlers({ scenario: { poll: 'expired' } }));
    const { meta } = await open();
    await expectProblem(await get(`/v1/flights/search/${meta.sessionId}`), 410, 'SEARCH_EXPIRED');
    server.use(...createHandlers({ scenario: { poll: 'error' } }));
    const other = await open();
    await expectProblem(
      await get(`/v1/flights/search/${other.meta.sessionId}`),
      503,
      'SERVER_UNAVAILABLE'
    );
  });

  it('pages through the offers by cursor', async () => {
    server.use(...createHandlers({ pageSize: 6, pending: 0 }));
    const created = await open();
    expect(created.data.map((o) => o.id)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(created.meta).toMatchObject({ count: 14, hasMore: true, cursor: '6' });
    const id = created.meta.sessionId;
    const second = await (await get(`/v1/flights/search/${id}?cursor=6`)).json();
    expect(second.data.map((o) => o.id)).toEqual(['7', '8', '9', '10', '11', '12']);
    expect(second.meta).toMatchObject({ hasMore: true, cursor: '12' });
    const third = await (await get(`/v1/flights/search/${id}?cursor=12`)).json();
    expect(third.data.map((o) => o.id)).toEqual(['13', '14']);
    expect(third.meta.hasMore).toBe(false);
    expect(third.meta.cursor).toBeUndefined();
    // `limit` overrides the page size
    const small = await (await get(`/v1/flights/search/${id}?cursor=2&limit=3`)).json();
    expect(small.data.map((o) => o.id)).toEqual(['3', '4', '5']);
    expect(small.meta.cursor).toBe('5');

    // without a page size everything comes at once, and `limit` still pages on request
    server.use(...createHandlers({ pending: 0 }));
    const all = await open();
    expect(all.data).toHaveLength(14);
    expect(all.meta.cursor).toBeUndefined();
    const limited = await (await get(`/v1/flights/search/${all.meta.sessionId}?limit=10`)).json();
    expect(limited.data).toHaveLength(10);
    expect(limited.meta).toMatchObject({ hasMore: true, cursor: '10' });
  });

  it('applies the filters query on a server-filtered session', async () => {
    server.use(...createHandlers({ serverFiltered: true, pending: 0 }));
    const created = await open(RT, { oneWay: false });
    expect(created.meta.serverFiltered).toBe(true);
    const id = created.meta.sessionId;
    const q = (filters) =>
      `/v1/flights/search/${id}?filters=${encodeURIComponent(JSON.stringify(filters))}`;
    const direct = await (await get(q({ stops: [0] }))).json();
    expect(direct.data).toHaveLength(7);
    expect(direct.meta.count).toBe(7);
    expect(direct.data.every((o) => o.itineraries.every((it) => it.segments.length === 1))).toBe(
      true
    );
    const airIndia = await (await get(q({ airlines: ['ai'] }))).json();
    expect(airIndia.data.map((o) => o.id)).toEqual(['2', '3', '5']);
    const cheap = await (await get(q({ price: { min: 31000, max: 33000 } }))).json();
    expect(cheap.data.map((o) => o.price.grandTotal)).toEqual(['32017.54', '31188.94']);
    const everything = await (await get(`/v1/flights/search/${id}`)).json();
    expect(everything.data).toHaveLength(8);
    await expectProblem(
      await get(`/v1/flights/search/${id}?filters=nope`),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(`/v1/flights/search/${id}?filters=[1]`),
      400,
      'VALIDATION_FAILED'
    );

    // a session that is not server-filtered ignores the query
    server.use(...createHandlers({ pending: 0 }));
    const plain = await open(RT, { oneWay: false });
    expect(plain.meta.serverFiltered).toBeUndefined();
    const ignored = await (
      await get(
        `/v1/flights/search/${plain.meta.sessionId}?filters=${encodeURIComponent('{"stops":[0]}')}`
      )
    ).json();
    expect(ignored.data).toHaveLength(8);
  });
});

// ── GET /v1/flights/search/{id}/stream ───────────────────────────────────────────────────────────

describe('GET /v1/flights/search/{id}/stream', () => {
  /** Parse a server-sent event body into `{ event, data }` frames. */
  const frames = (text) =>
    text
      .split('\n\n')
      .filter(Boolean)
      .map((block) => {
        const lines = block.split('\n');
        return {
          event: lines.find((l) => l.startsWith('event: ')).slice(7),
          data: JSON.parse(lines.find((l) => l.startsWith('data: ')).slice(6)),
        };
      });

  it('plays the countdown as server-sent events and ends with complete', async () => {
    server.use(...createHandlers());
    const created = await open();
    const res = await get(`/v1/flights/search/${created.meta.sessionId}/stream`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = frames(await res.text());
    expect(events.map((e) => e.event)).toEqual(['results', 'results', 'complete']);
    expect(events.map((e) => e.data.meta?.providersPending)).toEqual([1, 0, undefined]);
    expect(events[0].data.data).toEqual(created.data);
    expect(events[1].data.meta).toMatchObject({
      sessionId: created.meta.sessionId,
      status: 'complete',
    });
    expect(events[2].data).toEqual({
      sessionId: created.meta.sessionId,
      status: 'complete',
      providersPending: 0,
    });
    // the stream and the polls share the session: nothing is pending any more
    const poll = await (await get(`/v1/flights/search/${created.meta.sessionId}`)).json();
    expect(poll.meta.providersPending).toBe(0);
    // a complete session still streams its results once
    const again = frames(
      await (await get(`/v1/flights/search/${created.meta.sessionId}/stream`)).text()
    );
    expect(again.map((e) => e.event)).toEqual(['results', 'complete']);
    await expectProblem(await get('/v1/flights/search/srch_nope/stream'), 404, 'NOT_FOUND');
  });
});

// ── price routes ─────────────────────────────────────────────────────────────────────────────────

describe('GET /v1/flights/prices/*', () => {
  const route = 'origin=DEL&destination=BOM';

  it('grid answers a DateGrid around the dates asked for', async () => {
    server.use(...createHandlers());
    const res = await get(
      `/v1/flights/prices/grid?${route}&departureDate=2028-01-10&returnDate=2028-01-12&days=2`
    );
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.rows).toEqual([
      '2028-01-08',
      '2028-01-09',
      '2028-01-10',
      '2028-01-11',
      '2028-01-12',
    ]);
    expect(data.cols).toEqual([
      '2028-01-10',
      '2028-01-11',
      '2028-01-12',
      '2028-01-13',
      '2028-01-14',
    ]);
    expect(data.cells).toHaveLength(5);
    for (const [i, cells] of data.cells.entries()) {
      expect(cells).toHaveLength(5);
      for (const [j, cell] of cells.entries()) {
        // a return before the outbound has no price
        if (data.cols[j] < data.rows[i]) expect(cell).toBeNull();
        else if (cell !== null) expectMoney(cell.price);
      }
    }
    expect(data.cells[4][0]).toBeNull();
    expect(data.cells[2][2]).toEqual({ price: { amount: '30489.00', currency: 'INR' } });

    // default ±3 days; one-way answers a row without cols
    const row = (
      await (await get(`/v1/flights/prices/grid?${route}&departureDate=2028-01-10`)).json()
    ).data;
    expect(row.rows).toHaveLength(7);
    expect(row.cols).toBeUndefined();
    for (const cells of row.cells) {
      expect(cells).toHaveLength(1);
      expectMoney(cells[0].price);
    }
    // no fares from the "no results" origin
    const none = (
      await (
        await get(
          '/v1/flights/prices/grid?origin=ZZN&destination=BOM&departureDate=2028-01-10&days=1'
        )
      ).json()
    ).data;
    expect(none).toEqual({
      rows: ['2028-01-09', '2028-01-10', '2028-01-11'],
      cells: [[null], [null], [null]],
    });

    await expectProblem(await get(`/v1/flights/prices/grid?${route}`), 400, 'VALIDATION_FAILED');
    await expectProblem(
      await get('/v1/flights/prices/grid?departureDate=2028-01-10'),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(`/v1/flights/prices/grid?${route}&departureDate=2028-01-10&days=4`),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(`/v1/flights/prices/grid?${route}&departureDate=2028-01-10&returnDate=soon`),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get('/v1/flights/prices/grid?origin=ZZE&destination=BOM&departureDate=2028-01-10'),
      500,
      'INTERNAL_ERROR'
    );
  });

  it('calendar answers one fare per day of the month asked for', async () => {
    server.use(...createHandlers());
    for (const [month, length] of [
      ['2027-11', 30],
      ['2028-02', 29],
      ['2027-12', 31],
    ]) {
      const { data } = await (
        await get(`/v1/flights/prices/calendar?${route}&month=${month}`)
      ).json();
      expect(data.month).toBe(month);
      const days = Object.keys(data.days);
      expect(days).toHaveLength(length);
      expect(days[0]).toBe(`${month}-01`);
      expect(days.every((d) => DATE.test(d) && d.startsWith(month))).toBe(true);
      for (const day of Object.values(data.days)) {
        expectMoney(day.price);
        expect(['low', 'typical', 'high']).toContain(day.level);
      }
    }
    const fixtureMonth = (
      await (await get(`/v1/flights/prices/calendar?${route}&month=2027-11`)).json()
    ).data;
    expect(fixtureMonth).toEqual(fixture('search/calendar.json'));
    const none = await (
      await get('/v1/flights/prices/calendar?origin=ZZN&destination=BOM&month=2027-11')
    ).json();
    expect(none.data).toEqual({ month: '2027-11', days: {} });
    await expectProblem(
      await get(`/v1/flights/prices/calendar?${route}`),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(`/v1/flights/prices/calendar?${route}&month=2027-13`),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get('/v1/flights/prices/calendar?origin=D&month=2027-11'),
      400,
      'VALIDATION_FAILED'
    );
  });

  it('graph answers one point per day of the range', async () => {
    server.use(...createHandlers());
    const { data } = await (
      await get(`/v1/flights/prices/graph?${route}&from=2028-02-27&to=2028-03-02`)
    ).json();
    expect(data.points.map((p) => p.date)).toEqual([
      '2028-02-27',
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
      '2028-03-02',
    ]);
    for (const point of data.points) expectMoney(point.price);
    const long = (
      await (await get(`/v1/flights/prices/graph?${route}&from=2028-01-01&to=2028-12-31`)).json()
    ).data;
    expect(long.points).toHaveLength(120); // capped
    const none = await (
      await get('/v1/flights/prices/graph?origin=ZZN&destination=BOM&from=2028-01-01&to=2028-01-05')
    ).json();
    expect(none.data).toEqual({ points: [] });
    await expectProblem(
      await get(`/v1/flights/prices/graph?${route}&to=2028-03-02`),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(`/v1/flights/prices/graph?${route}&from=2028-03-02`),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(
      await get(`/v1/flights/prices/graph?${route}&from=2028-03-02&to=2028-03-01`),
      400,
      'VALIDATION_FAILED'
    );
  });

  it('insights answers a PriceInsight for a route or a session', async () => {
    server.use(...createHandlers());
    const byRoute = (
      await (await get(`/v1/flights/prices/insights?${route}&departureDate=2027-11-20`)).json()
    ).data;
    expect(byRoute).toEqual(fixture('search/insights.json'));
    const created = await open();
    const bySession = await get(`/v1/flights/prices/insights?sessionId=${created.meta.sessionId}`);
    expect((await bySession.json()).data.level).toBe('low');
    // reading insights does not consume a poll
    const poll = await (await get(`/v1/flights/search/${created.meta.sessionId}`)).json();
    expect(poll.meta.providersPending).toBe(1);
    await expectProblem(
      await get('/v1/flights/prices/insights?sessionId=srch_nope'),
      404,
      'NOT_FOUND'
    );
    await expectProblem(await get('/v1/flights/prices/insights'), 400, 'VALIDATION_FAILED');
    await expectProblem(
      await get('/v1/flights/prices/insights?origin=ZZE&destination=BOM'),
      500,
      'INTERNAL_ERROR'
    );
  });
});

// ── explore, alternatives ────────────────────────────────────────────────────────────────────────

describe('GET /v1/flights/explore and …/alternatives', () => {
  const codes = async (query) => {
    const res = await get(`/v1/flights/explore?${query}`);
    expect(res.status).toBe(200);
    return (await res.json()).data.map((d) => d.place.code);
  };

  it('explore filters the destinations', async () => {
    server.use(...createHandlers());
    expect(await codes('origin=DEL')).toEqual(['GOI', 'BOM', 'IXL', 'DXB', 'BKK', 'SIN', 'LHR']);
    expect(await codes('origin=BOM')).not.toContain('BOM');
    expect(await codes('origin=DEL&budget=10000')).toEqual(['GOI', 'BOM']);
    expect(await codes('origin=DEL&region=southeast_asia')).toEqual(['BKK', 'SIN']);
    expect(await codes('origin=DEL&region=ae')).toEqual(['DXB']);
    expect(await codes('origin=DEL&themes=beach,mountains')).toEqual(['GOI', 'IXL', 'BKK']);
    expect(await codes('origin=DEL&directOnly=true')).not.toContain('LHR');
    expect(await codes('origin=DEL&month=2027-12')).toEqual(['SIN', 'LHR']);
    expect(await codes('origin=DEL&from=2027-11-18&to=2027-11-20')).toEqual(['GOI', 'BOM', 'BKK']);
    expect(await codes('origin=ZZN')).toEqual([]);
    await expectProblem(await get('/v1/flights/explore'), 400, 'VALIDATION_FAILED');
    await expectProblem(
      await get('/v1/flights/explore?origin=DEL&budget=lots'),
      400,
      'VALIDATION_FAILED'
    );
    await expectProblem(await get('/v1/flights/explore?origin=ZZE'), 500, 'INTERNAL_ERROR');
    await expectProblem(await get('/v1/flights/explore?origin=ZZR'), 429, 'RATE_LIMITED');
  });

  it('alternatives answers nearby airports and adjacent dates of a session', async () => {
    server.use(...createHandlers());
    const created = await open();
    const res = await get(`/v1/flights/search/${created.meta.sessionId}/alternatives`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toEqual(fixture('search/alternatives.json'));
    await expectProblem(await get('/v1/flights/search/srch_nope/alternatives'), 404, 'NOT_FOUND');
  });

  it('alternatives keeps its adjacent dates around the first departure date of the session', async () => {
    server.use(...createHandlers());
    const adjacent = ['2028-02-27', '2028-02-28', '2028-03-01', '2028-03-02'];
    const created = await open([
      ['DEL', 'BOM', '2028-02-29'],
      ['BOM', 'DEL', '2028-03-07'],
    ]);
    const { data } = await (
      await get(`/v1/flights/search/${created.meta.sessionId}/alternatives`)
    ).json();
    expect(data.dates.map((d) => d.date)).toEqual(adjacent);
    for (const entry of data.dates) expectMoney(entry.price);
    expect(data.airports).toEqual(fixture('search/alternatives.json').airports);

    // a session opened through the GET fast path has its date in the query
    const quick = await (
      await get(
        `${SEARCH}?originLocationCode=DEL&destinationLocationCode=BOM&adults=1&departureDate=2028-02-29`
      )
    ).json();
    const viaQuick = await (
      await get(`/v1/flights/search/${quick.meta.sessionId}/alternatives`)
    ).json();
    expect(viaQuick.data.dates.map((d) => d.date)).toEqual(adjacent);
  });
});

// ── options: db, baseUrl, endpoints, auth, delay ─────────────────────────────────────────────────

describe('options', () => {
  it('keeps its sessions in the shared db, where other handler files can read them', async () => {
    const db = createMockDb();
    server.use(
      ...createHandlers({ db, baseUrl: 'https://a.ota.test' }),
      ...createHandlers({ db, baseUrl: 'https://b.ota.test', pending: 0 })
    );
    const created = await open(RT, undefined, { base: 'https://a.ota.test' });
    expect(db.has('search.sessions')).toBe(true);
    const record = db.collection('search.sessions').get(created.meta.sessionId);
    expect(record).toMatchObject({
      id: created.meta.sessionId,
      pending: 2,
      expiresAt: expect.any(Number),
      request: searchBody(RT),
    });
    expect(record.envelope.data).toEqual(roundtrip.data);
    expect(record.envelope.dictionaries).toEqual(roundtrip.dictionaries);

    // the second backend sees (and advances) the very same session
    const viaB = await (
      await get(`/v1/flights/search/${created.meta.sessionId}`, { base: 'https://b.ota.test' })
    ).json();
    expect(viaB.meta.providersPending).toBe(1);
    expect(record.pending).toBe(1);
    const other = await open([['DEL', 'BOM', '2027-11-20']], undefined, {
      base: 'https://b.ota.test',
    });
    expect(other.meta.sessionId).toBe('srch_2'); // one id sequence per db
    expect((await get('/v1/flights/search/srch_2', { base: 'https://a.ota.test' })).status).toBe(
      200
    );

    // separate backends do not share anything
    server.use(...createHandlers({ baseUrl: 'https://c.ota.test' }));
    await expectProblem(
      await get(`/v1/flights/search/${created.meta.sessionId}`, { base: 'https://c.ota.test' }),
      404,
      'NOT_FOUND'
    );
    db.reset();
    await expectProblem(
      await get(`/v1/flights/search/${created.meta.sessionId}`, { base: 'https://a.ota.test' }),
      404,
      'NOT_FOUND'
    );
  });

  it('numbers its problem documents from the db, not from a counter of its own', async () => {
    const db = createMockDb();
    server.use(
      ...createHandlers({ db, baseUrl: 'https://a.ota.test' }),
      ...createHandlers({ db, baseUrl: 'https://b.ota.test' })
    );
    const ids = [];
    for (const base of ['https://a.ota.test', 'https://b.ota.test', 'https://a.ota.test']) {
      const problem = await expectProblem(
        await get('/v1/flights/search/srch_nope', { base }),
        404,
        'NOT_FOUND'
      );
      ids.push(problem.requestId);
    }
    expect(ids).toEqual(['req_mock_search_1', 'req_mock_search_2', 'req_mock_search_3']);
    db.reset();
    const after = await expectProblem(
      await get('/v1/flights/search/srch_nope', { base: 'https://b.ota.test' }),
      404,
      'NOT_FOUND'
    );
    expect(after.requestId).toBe('req_mock_search_1');
    // a request id sent by the client is echoed instead
    const echoed = await get('/v1/flights/search/srch_nope', {
      base: 'https://a.ota.test',
      headers: { 'X-Request-Id': 'req_client_7' },
    });
    expect((await expectProblem(echoed, 404, 'NOT_FOUND')).requestId).toBe('req_client_7');
  });

  it('never mutates the fixtures it answers from', async () => {
    const db = createMockDb();
    server.use(...createHandlers({ db }));
    const created = await open();
    db.collection('search.sessions').get(created.meta.sessionId).envelope.data[0].id = 'changed';
    const fresh = await open();
    expect(fresh.data[0].id).toBe('1');
    expect(fresh.data).toEqual(roundtrip.data);
  });

  it('answers on overridden paths, one handler per distinct route', async () => {
    const custom = createHandlers({
      baseUrl: 'https://flights.example.test/',
      pending: 0,
      endpoints: {
        'search.create': '/api/search',
        'search.get': '/api/search/{id}',
        'search.poll': '/api/search/{id}/poll',
        'search.explore': { method: 'GET', path: '/api/explore' },
      },
    });
    const routes = custom.map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(routes).size).toBe(routes.length);
    expect(routes).toEqual(
      expect.arrayContaining([
        'POST https://flights.example.test/api/search',
        'GET https://flights.example.test/api/search/:id',
        'GET https://flights.example.test/api/search/:id/poll',
        'GET https://flights.example.test/v1/flights/search/:id',
        'GET https://flights.example.test/api/explore',
      ])
    );
    server.use(...custom);
    const base = 'https://flights.example.test';
    const res = await post('/api/search', searchBody(RT), { base });
    const { meta } = await res.json();
    expect(res.status).toBe(200);
    for (const path of [
      `/api/search/${meta.sessionId}`,
      `/api/search/${meta.sessionId}/poll`,
      `/v1/flights/search/${meta.sessionId}`,
    ]) {
      expect((await get(path, { base })).status).toBe(200);
    }
    expect((await (await get('/api/explore?origin=DEL', { base })).json()).data).toHaveLength(7);
    // problem types keep the canonical origin
    const problem = await (await get('/api/search/srch_nope', { base })).json();
    expect(problem.type).toBe('https://api.ota.com/problems/not-found');
  });

  it('requireAuth answers 401 without an Authorization header', async () => {
    server.use(...createHandlers({ requireAuth: true }));
    await expectProblem(await post(SEARCH, searchBody(RT)), 401, 'UNAUTHENTICATED');
    await expectProblem(await get('/v1/flights/explore?origin=DEL'), 401, 'UNAUTHENTICATED');
    const res = await post(SEARCH, searchBody(RT), {
      headers: { Authorization: 'Bearer gt_test' },
    });
    expect(res.status).toBe(200);
    const { meta } = await res.json();
    await expectProblem(await get(`/v1/flights/search/${meta.sessionId}`), 401, 'UNAUTHENTICATED');
    const authed = await get(`/v1/flights/search/${meta.sessionId}`, {
      headers: { Authorization: 'Bearer gt_test' },
    });
    expect(authed.status).toBe(200);
  });

  it('delayMs adds latency and bad options fall back to the defaults', async () => {
    server.use(...createHandlers({ delayMs: 40 }));
    const started = Date.now();
    await open();
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);

    server.use(
      ...createHandlers({
        pending: -1,
        split: 'maybe',
        pageSize: -3,
        ttlMs: 0,
        delayMs: 'slow',
        scenario: 'x',
      })
    );
    const envelope = await open();
    expect(envelope.meta).toMatchObject({ providersPending: 2, split: 'native', hasMore: false });
    expect(envelope.data).toHaveLength(14);
    expect(Date.parse(envelope.meta.expiresAt) - Date.now()).toBeGreaterThan(19 * 60 * 1000);
    expect(createHandlers(null)).toHaveLength(handlers.length);
  });
});

// ── fixtures of the OTA-defined routes ───────────────────────────────────────────────────────────

describe('fixtures/search', () => {
  it('holds exactly the fixtures the handlers use', () => {
    expect(readdirSync(resolve(FIXTURES, 'search')).sort()).toEqual([
      'alternatives.json',
      'calendar.json',
      'explore.json',
      'graph.json',
      'grid.json',
      'insights.json',
    ]);
  });

  it('grid.json is a 7 × 7 DateGrid', () => {
    const grid = fixture('search/grid.json');
    expect(Object.keys(grid).sort()).toEqual(['cells', 'cols', 'rows']);
    expect(grid.rows).toHaveLength(7);
    expect(grid.cols).toHaveLength(7);
    expect([...grid.rows, ...grid.cols].every((d) => DATE.test(d))).toBe(true);
    expect(grid.cells).toHaveLength(7);
    let empty = 0;
    for (const cells of grid.cells) {
      expect(cells).toHaveLength(7);
      for (const cell of cells) {
        if (cell === null) empty += 1;
        else {
          expect(Object.keys(cell)).toEqual(['price']);
          expectMoney(cell.price);
        }
      }
    }
    expect(empty).toBe(2); // a real matrix has holes
  });

  it('calendar.json, graph.json and insights.json match their types', () => {
    const calendar = fixture('search/calendar.json');
    expect(calendar.month).toBe('2027-11');
    expect(Object.keys(calendar.days)).toHaveLength(30);
    const levels = new Set();
    for (const [date, day] of Object.entries(calendar.days)) {
      expect(date).toMatch(DATE);
      expect(Object.keys(day).sort()).toEqual(['level', 'price']);
      expectMoney(day.price);
      levels.add(day.level);
    }
    expect([...levels].sort()).toEqual(['high', 'low', 'typical']);

    const graph = fixture('search/graph.json');
    expect(Object.keys(graph)).toEqual(['points']);
    expect(graph.points).toHaveLength(30);
    for (const point of graph.points) {
      expect(Object.keys(point).sort()).toEqual(['date', 'price']);
      expect(point.date).toMatch(DATE);
      expectMoney(point.price);
    }

    const insight = fixture('search/insights.json');
    expect(Object.keys(insight).sort()).toEqual([
      'advice',
      'history',
      'level',
      'trend',
      'typicalRange',
    ]);
    expect(['low', 'typical', 'high']).toContain(insight.level);
    expect(['rising', 'falling', 'flat']).toContain(insight.trend);
    expect(['buy', 'wait']).toContain(insight.advice);
    expectMoney(insight.typicalRange.min);
    expectMoney(insight.typicalRange.max);
    expect(Number(insight.typicalRange.min.amount)).toBeLessThan(
      Number(insight.typicalRange.max.amount)
    );
    for (const entry of insight.history) {
      expect(entry.date).toMatch(DATE);
      expectMoney(entry.price);
    }
  });

  it('explore.json and alternatives.json hold full places and prices', () => {
    const destinations = fixture('search/explore.json');
    expect(destinations.length).toBeGreaterThanOrEqual(5);
    for (const destination of destinations) {
      expect(Object.keys(destination).sort()).toEqual(['dates', 'place', 'price', 'themes']);
      expectPlace(destination.place);
      expectMoney(destination.price);
      expect(destination.dates.out).toMatch(DATE);
      expect(destination.dates.back).toMatch(DATE);
      expect(destination.dates.back > destination.dates.out).toBe(true);
      expect(destination.themes.every((t) => typeof t === 'string')).toBe(true);
    }
    const alternatives = fixture('search/alternatives.json');
    expect(Object.keys(alternatives).sort()).toEqual(['airports', 'dates']);
    for (const airport of alternatives.airports) {
      expect(Object.keys(airport).sort()).toEqual(['place', 'price']);
      expectPlace(airport.place);
      expectMoney(airport.price);
    }
    for (const entry of alternatives.dates) {
      expect(Object.keys(entry).sort()).toEqual(['date', 'price']);
      expect(entry.date).toMatch(DATE);
      expectMoney(entry.price);
    }
  });
});
