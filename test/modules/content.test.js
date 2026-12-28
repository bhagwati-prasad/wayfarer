// Tests for src/modules/content.js (docs/api/04-reference-data.md §2): every documented function
// against the mock CMS of src/mock/handlers/content.js (through the MSW server of test/setup.js),
// plus inline handlers where the answer of the backend matters (conversion, cache headers) and a
// controllable fake fetch where the timing of a request does (prefs changing, invalidate() or a
// later read overtaking a read on its way, destroy). Each context and module is destroyed after its
// test.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { http as msw, HttpResponse } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_BASE_URL, TEST_GUEST } from '../helpers/ctx.js';
import { createContentModule } from '../../src/modules/content.js';
import { createHandlers } from '../../src/mock/handlers/content.js';
import policiesFixture from '../../src/mock/fixtures/content/policies.json';
import pagesFixture from '../../src/mock/fixtures/content/pages.json';
import destinationsFixture from '../../src/mock/fixtures/content/destinations.json';
import airlinePoliciesFixture from '../../src/mock/fixtures/content/airline-policies.json';
import airportsFixture from '../../src/mock/fixtures/content/airports.json';
import {
  AbortError,
  ApiError,
  AuthError,
  NetworkError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../src/errors/index.js';

const BASE = TEST_BASE_URL;
const NOW = Date.parse('2027-01-15T10:00:00Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const INDIA = { locale: 'en-IN', currency: 'INR', market: 'IN' };
const TRIP = {
  origin: 'DEL',
  destination: 'DXB',
  nationality: 'IN',
  departureDate: '2027-03-01',
};

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────

/** @type {Array<{ t: any, content: any }>} */
const live = [];

afterEach(() => {
  while (live.length) {
    const { t, content } = live.pop();
    try {
      content.destroy();
      t.destroy();
    } catch {
      // already destroyed
    }
  }
  vi.useRealTimers();
});

/**
 * A content module on a fresh test context for an Indian client, with a settable clock (`clock.at`).
 * `mock` are the options of the mock backend (`false`: no MSW handlers of the module).
 */
function setup(options = {}, mock = {}) {
  if (mock !== false) server.use(...createHandlers({ now: () => NOW, ...mock }));
  const clock = { at: NOW };
  const t = createTestContext({
    now: () => clock.at,
    ...options,
    config: { ...INDIA, ...(options.config || {}) },
  });
  quiet(t);
  const content = createContentModule(t.ctx);
  live.push({ t, content });
  return { t, content, clock };
}

/**
 * `Connection: close` keeps MSW's intercepted keep-alive socket from being reused across requests
 * (each reuse adds a `secureConnect` once-listener, and its idle timers would count as fake timers).
 */
function quiet(t) {
  t.http.setHeader('Connection', 'close');
  return t;
}

/** Paths (with query) of the requests that really went to the network. */
function network(t) {
  return t
    .emitted('http:request')
    .map((r) => r.payload)
    .filter((p) => !p.fromCache && !p.deduped)
    .map((p) => decodeURIComponent(p.url.replace(BASE, '')));
}

/** Actions of the commits made to the `content` slice (its registration aside). */
function commits(t) {
  return t
    .emitted('state:change')
    .map((r) => r.payload)
    .filter((p) => p.slice === 'content' && p.action !== '@@init')
    .map((p) => p.action);
}

/** The `content.cache` record. */
function cached(t) {
  return t.store.get('content').cache;
}

/** Let the store flush its batched notifications. */
async function tick() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** The error a promise rejects with (fails when it resolves). */
async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

/** Expect a synchronous or asynchronous `ValidationError` naming `paths`; no request may be made. */
async function expectInvalid(t, run, paths) {
  const before = t.emitted('http:request').length;
  let error;
  try {
    await run();
  } catch (e) {
    error = e;
  }
  expect(error, `no error for ${paths}`).toBeInstanceOf(ValidationError);
  expect(error.issues.map((i) => i.path)).toEqual(paths);
  for (const i of error.issues) {
    expect(typeof i.code).toBe('string');
    expect(typeof i.message).toBe('string');
  }
  expect(error.message).toBe(error.issues[0].message);
  expect(t.emitted('http:request').length).toBe(before);
  return error;
}

/** An inline route answering `{ data }` (or what `reply` returns) and recording its requests. */
function route(path, reply, headers = {}) {
  const seen = [];
  server.use(
    msw.get(`${BASE}${path}`, ({ request, params }) => {
      const url = new URL(request.url);
      seen.push({ url, params, headers: request.headers, query: url.searchParams });
      const answer =
        typeof reply === 'function' ? reply(seen[seen.length - 1], seen.length) : reply;
      return answer instanceof Response ? answer : HttpResponse.json({ data: answer }, { headers });
    })
  );
  return seen;
}

function problem(status, code, extensions = {}) {
  return HttpResponse.json(
    {
      type: `${BASE}/problems/${code.toLowerCase().replace(/_/g, '-')}`,
      title: code,
      status,
      detail: `mock ${code}`,
      code,
      requestId: 'req_inline',
      ...extensions,
    },
    { status, headers: { 'Content-Type': 'application/problem+json' } }
  );
}

/** Fake timers that leave `setImmediate` / microtasks alone (Response bodies need them). */
function useFakeTimers() {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    now: NOW,
  });
}

/**
 * A fetch whose responses the test releases by hand (`calls[i].respond(data, headers)`), or that
 * `auto(call)` answers at once with `{ data, headers? }`; aborts are honoured.
 */
function fakeBackend(auto) {
  const calls = [];
  const fetch = vi.fn(
    (url, init = {}) =>
      new Promise((resolve, reject) => {
        const call = {
          url: String(url).replace(BASE, ''),
          headers: new Headers(init.headers || {}),
          aborted: false,
          reason: undefined,
          respond: (data, headers = {}) =>
            resolve(
              new Response(JSON.stringify({ data }), {
                status: 200,
                headers: { 'content-type': 'application/json', ...headers },
              })
            ),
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
        const answer = auto ? auto(call) : undefined;
        if (answer) call.respond(answer.data, answer.headers);
      })
  );
  return { fetch, calls };
}

const DOCUMENTED = [
  'banners',
  'deals',
  'offers',
  'faq',
  'policy',
  'page',
  'destination',
  'travelRequirements',
  'airlinePolicies',
  'airportInfo',
  'announcements',
  'invalidate',
];

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

describe('createContentModule', () => {
  it('registers the content slice and exposes every documented function', () => {
    const { t, content } = setup();
    expect(t.store.hasSlice('content')).toBe(true);
    expect(t.store.get('content')).toEqual({ cache: {} });
    expect(Object.keys(content).sort()).toEqual([...DOCUMENTED, 'destroy'].sort());
    for (const name of Object.keys(content)) expect(typeof content[name], name).toBe('function');
  });

  it('is open to anonymous callers under the default access policy', async () => {
    const { t, content } = setup();
    for (const name of DOCUMENTED) expect(t.access.levelOf(`content.${name}`), name).toBe('open');
    expect((await content.policy('terms')).version).toBe('2026-09-01');
    expect(t.store.get('session').status).toBe('anonymous');
    expect(t.emitted('auth:required')).toEqual([]);
    expect(t.emitted('auth:guest')).toEqual([]);
  });

  it('keeps the slice in memory only and emits nothing but the store commits', async () => {
    const { t, content } = setup();
    await content.banners('home_hero');
    await content.deals();
    await content.airlinePolicies('AI');
    await t.store.persistence?.flush?.();
    expect(
      t.storage.keys().filter((k) => k.includes('content') && !k.startsWith('cache:'))
    ).toEqual([]);
    const domain = t
      .emitted()
      .map((r) => r.type)
      .filter((type) => !/^(http|state|telemetry):/.test(type));
    expect(domain).toEqual([]);
    expect(commits(t)).toEqual(['content/banners', 'content/deals']);
  });

  it('is wired by createClient like any module', async () => {
    server.use(...createHandlers({ now: () => NOW }));
    const client = createTestClient({ modules: { content: createContentModule }, isolate: true });
    client.http.setHeader('Connection', 'close');
    try {
      expect(client.store.get('content')).toEqual({ cache: {} });
      const page = await client.content.page('contact');
      expect(page.title).toBe('Contact us');
    } finally {
      client.destroy();
    }
  });
});

// ── banners ──────────────────────────────────────────────────────────────────────────────────────

describe('content.banners', () => {
  it('answers the banners of a slot for the market and language of the client', async () => {
    const { t, content } = setup();
    const list = await content.banners('home_hero');
    expect(list.map((b) => b.id)).toEqual(['bnr_home_monsoon', 'bnr_home_app']);
    expect(list[0]).toEqual({
      id: 'bnr_home_monsoon',
      slot: 'home_hero',
      title: 'Monsoon getaways from ₹2,999',
      subtitle: 'Book by Sunday and fly until the end of September',
      imageUrl: 'https://cdn.ota.com/banners/home-monsoon.jpg',
      imageAlt: 'Backwaters under a cloudy sky',
      cta: { label: 'See deals', url: '/deals?theme=monsoon' },
      theme: 'dark',
      priority: 1,
    });
    expect(network(t)).toEqual(['/v1/content/banners?slot=home_hero']);
    expect(t.emitted('http:request')[0].payload.tag).toBe('content');
  });

  it('keeps the answer in content.cache for the lifetime the server grants', async () => {
    const { t, content, clock } = setup();
    const first = await content.banners('home_hero');
    const key = 'banners:home_hero:en-IN:IN';
    expect(Object.keys(cached(t))).toEqual([key]);
    expect(cached(t)[key]).toEqual({ data: first, expiresAt: NOW + 5 * MINUTE });
    expect(commits(t)).toEqual(['content/banners']);

    clock.at = NOW + 5 * MINUTE - 1;
    const second = await content.banners('home_hero');
    expect(second).toEqual(first);
    expect(network(t)).toHaveLength(1);
    expect(t.emitted('http:request')).toHaveLength(1);
    expect(commits(t)).toEqual(['content/banners']);

    clock.at = NOW + 5 * MINUTE;
    await content.banners('home_hero');
    expect(network(t)).toHaveLength(2);
    expect(cached(t)[key].expiresAt).toBe(NOW + 10 * MINUTE);
    expect(commits(t)).toEqual(['content/banners', 'content/banners']);
  });

  it('hands every caller its own copy of a frozen entry', async () => {
    const { t, content } = setup();
    const first = await content.banners('home_hero');
    first[0].title = 'mutated';
    first[0].cta.url = '/elsewhere';
    first.pop();
    const second = await content.banners('home_hero');
    expect(second).toHaveLength(2);
    expect(second[0].title).toBe('Monsoon getaways from ₹2,999');
    expect(second[0].cta.url).toBe('/deals?theme=monsoon');
    expect(second).not.toBe(cached(t)['banners:home_hero:en-IN:IN'].data);
    const entry = cached(t)['banners:home_hero:en-IN:IN'];
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.data)).toBe(true);
    expect(Object.isFrozen(entry.data[0].cta)).toBe(true);
    expect(Object.isFrozen(second)).toBe(false);
  });

  it('sends an explicit market / locale as query parameters and caches them apart', async () => {
    const { t, content } = setup();
    const gulf = await content.banners('home_hero', { market: 'AE' });
    expect(gulf.map((b) => b.id)).toEqual(['bnr_home_gulf', 'bnr_home_app']);
    const hindi = await content.banners('home_hero', { locale: 'hi' });
    expect(hindi[0].title).toBe('मानसून की छुट्टियाँ ₹2,999 से');
    expect(hindi[0].cta).toEqual({ label: 'ऑफ़र देखें', url: '/deals?theme=monsoon' });
    await content.banners('checkout', { market: 'AE', locale: 'hi' });
    expect(network(t)).toEqual([
      '/v1/content/banners?slot=home_hero&market=AE',
      '/v1/content/banners?slot=home_hero&locale=hi',
      '/v1/content/banners?slot=checkout&market=AE&locale=hi',
    ]);
    expect(Object.keys(cached(t))).toEqual([
      'banners:home_hero:en-IN:AE',
      'banners:home_hero:hi:IN',
      'banners:checkout:hi:AE',
    ]);
    await content.banners('home_hero', { market: 'AE' });
    await content.banners('home_hero', { locale: 'hi' });
    expect(network(t)).toHaveLength(3);
  });

  it('never serves an entry in another language or market than the client now has', async () => {
    const { t, content } = setup();
    const english = await content.banners('checkout');
    expect(english[0].title).toBe('Free cancellation within 24 hours');
    t.store.set('prefs', { locale: 'hi-IN' });
    const hindi = await content.banners('checkout');
    expect(hindi[0].title).toBe('24 घंटे के भीतर मुफ़्त रद्दीकरण');
    t.store.set('prefs', { market: 'AE' });
    await content.banners('checkout');
    expect(Object.keys(cached(t))).toEqual([
      'banners:checkout:en-IN:IN',
      'banners:checkout:hi-IN:IN',
      'banners:checkout:hi-IN:AE',
    ]);
    t.store.set('prefs', { locale: 'en-IN', market: 'IN' });
    expect(await content.banners('checkout')).toEqual(english);
    expect(network(t)).toHaveLength(3);
  });

  it('scopes the key with "-" when the client has no locale or market', async () => {
    const { t, content } = setup({ config: { locale: undefined, market: undefined } });
    expect((await content.banners('home_hero')).map((b) => b.id)).toEqual(['bnr_home_app']);
    expect(Object.keys(cached(t))).toEqual(['banners:home_hero:-:-']);
  });

  it('opts.cache: false forces a fresh read that replaces the entry', async () => {
    const { t, content, clock } = setup();
    await content.banners('checkout');
    clock.at = NOW + MINUTE;
    await content.banners('checkout', {}, { cache: false });
    expect(network(t)).toHaveLength(2);
    expect(cached(t)['banners:checkout:en-IN:IN'].expiresAt).toBe(NOW + 6 * MINUTE);
    await content.banners('checkout');
    expect(network(t)).toHaveLength(2);
  });

  it('opts.cache: { ttlMs, key? } overrides the lifetime and the key of the entry', async () => {
    const { t, content, clock } = setup();
    await content.banners('checkout', {}, { cache: { ttlMs: 1000 } });
    expect(cached(t)['banners:checkout:en-IN:IN'].expiresAt).toBe(NOW + 1000);
    clock.at = NOW + 1000;
    await content.banners('checkout', {}, { cache: { ttlMs: 2 * HOUR, key: 'my-banners' } });
    expect(cached(t)['my-banners'].expiresAt).toBe(NOW + 1000 + 2 * HOUR);
    clock.at += HOUR;
    await content.banners('checkout', {}, { cache: { ttlMs: 2 * HOUR, key: 'my-banners' } });
    expect(network(t)).toHaveLength(2);
    // The response cache of http is never used for a read kept in the slice.
    expect(t.storage.keys('cache:')).toEqual([]);
  });

  it('uses one hour when the server grants no lifetime, less Age when it sends one', async () => {
    const { t, content } = setup({}, { cacheControl: { 'content.banners': null } });
    await content.banners('checkout');
    expect(cached(t)['banners:checkout:en-IN:IN'].expiresAt).toBe(NOW + HOUR);

    route('/v1/content/banners', [{ id: 'b1', title: 'One' }], {
      'Cache-Control': 'public, s-maxage=5, MAX-AGE = 600',
      Age: '100',
    });
    await content.banners('aged');
    expect(cached(t)['banners:aged:en-IN:IN'].expiresAt).toBe(NOW + 500 * 1000);

    route('/v1/content/banners', [{ id: 'b1', title: 'One' }], { 'Cache-Control': 'private' });
    await content.banners('private');
    expect(cached(t)['banners:private:en-IN:IN'].expiresAt).toBe(NOW + HOUR);
  });

  it('caps an absurd max-age at one year', async () => {
    const { t, content } = setup({}, false);
    route('/v1/content/banners', [{ id: 'b1', title: 'One' }], {
      'Cache-Control': `max-age=${'9'.repeat(400)}`,
    });
    await content.banners('checkout');
    expect(cached(t)['banners:checkout:en-IN:IN'].expiresAt).toBe(NOW + 365 * DAY);
    await content.banners('checkout');
    expect(network(t)).toHaveLength(1);
  });

  it.each([['no-store'], ['private, no-cache'], ['max-age=0'], ['max-age=60']])(
    'does not keep an answer the server forbids keeping (%s) and drops the older entry',
    async (cacheControl) => {
      const { t, content } = setup();
      await content.banners('checkout');
      expect(Object.keys(cached(t))).toEqual(['banners:checkout:en-IN:IN']);
      const headers = {
        'Cache-Control': cacheControl,
        ...(cacheControl === 'max-age=60' && { Age: '75' }),
      };
      route('/v1/content/banners', [{ id: 'fresh', title: 'Fresh' }], headers);
      const list = await content.banners('checkout', {}, { cache: false });
      expect(list).toEqual([{ id: 'fresh', slot: 'checkout', title: 'Fresh' }]);
      expect(cached(t)).toEqual({});
      expect(commits(t)).toEqual(['content/banners', 'content/banners']);
      await content.banners('checkout');
      await content.banners('checkout');
      expect(network(t)).toHaveLength(4);
      expect(commits(t)).toHaveLength(2);
      // Not even for the lifetime a caller names.
      await content.banners('checkout', {}, { cache: { ttlMs: HOUR, key: 'mine' } });
      expect(cached(t)).toEqual({});
    }
  );

  it('converts the wire records: documented members only, records without an id dropped', async () => {
    const { content } = setup();
    route('/v1/content/banners', {
      items: [
        {
          id: ' b1 ',
          title: 'Hello',
          subtitle: '',
          imageUrl: 42,
          cta: { label: 'Go', url: '/go', target: '_blank' },
          priority: '1',
          internalNote: 'not for the UI',
          markets: ['IN'],
        },
        { id: 'b2', slot: 'other_slot', cta: { label: 'No url' }, priority: 3 },
        { title: 'No id' },
        null,
        'text',
      ],
    });
    expect(await content.banners('home_hero')).toEqual([
      { id: 'b1', slot: 'home_hero', title: 'Hello', cta: { label: 'Go', url: '/go' } },
      { id: 'b2', slot: 'other_slot', title: '', priority: 3 },
    ]);
    route('/v1/content/banners', { unexpected: true });
    expect(await content.banners('home_hero', {}, { cache: false })).toEqual([]);
  });

  it('shares one request and one commit between concurrent identical calls', async () => {
    const { t, content } = setup();
    const [a, b, c] = await Promise.all([
      content.banners('home_hero'),
      content.banners('home_hero'),
      content.banners('home_hero'),
    ]);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(b).not.toBe(a);
    expect(network(t)).toHaveLength(1);
    await tick();
    expect(commits(t)).toEqual(['content/banners']);
  });

  it('rejects malformed arguments before any request', async () => {
    const { t, content } = setup();
    const missing = await expectInvalid(t, () => content.banners(), ['slot']);
    expect(missing.issues[0].code).toBe('required');
    const bad = await expectInvalid(t, () => content.banners('home hero'), ['slot']);
    expect(bad.issues[0].code).toBe('format');
    await expectInvalid(t, () => content.banners(42), ['slot']);
    await expectInvalid(t, () => content.banners('a'.repeat(65)), ['slot']);
    await expectInvalid(t, () => content.banners('home_hero', 'IN'), ['options']);
    await expectInvalid(t, () => content.banners('', { market: 'in/x', locale: 'h' }), [
      'slot',
      'options.market',
      'options.locale',
    ]);
    await expectInvalid(t, () => content.banners('home_hero', {}, 'fast'), ['opts']);
    await expectInvalid(t, () => content.banners('home_hero', {}, { query: 'a=1' }), [
      'opts.query',
    ]);
    await expectInvalid(t, () => content.banners('home_hero', {}, { headers: 'X-Trace: 1' }), [
      'opts.headers',
    ]);
    await expectInvalid(t, () => content.banners('home_hero', {}, { cache: true }), ['opts.cache']);
    await expectInvalid(t, () => content.banners('home_hero', {}, { cache: { ttlMs: 0 } }), [
      'opts.cache.ttlMs',
    ]);
    await expectInvalid(
      t,
      () => content.banners('home_hero', {}, { cache: { ttlMs: 5, key: '' } }),
      ['opts.cache.key']
    );
    await expectInvalid(
      t,
      () => content.banners('home_hero', {}, { cache: { ttlMs: 5, key: '__proto__' } }),
      ['opts.cache.key']
    );
    expect(cached(t)).toEqual({});
  });

  it('accepts null for the options and opts bags', async () => {
    const { content } = setup();
    expect(await content.banners('checkout', null, null)).toHaveLength(1);
  });
});

// ── deals ────────────────────────────────────────────────────────────────────────────────────────

describe('content.deals', () => {
  it('answers fare deals with places, a price and dates', async () => {
    const { t, content } = setup();
    const list = await content.deals();
    expect(list.map((d) => d.id)).toEqual([
      'deal_del_dxb',
      'deal_del_goi',
      'deal_bom_goi',
      'deal_bom_sin',
      'deal_del_lhr',
      'deal_blr_del',
      'deal_sin_bkk',
    ]);
    expect(list[0]).toEqual({
      id: 'deal_del_dxb',
      title: 'Delhi to Dubai',
      origin: {
        code: 'DEL',
        type: 'airport',
        name: 'Indira Gandhi International Airport',
        city: 'Delhi',
        cityCode: 'DEL',
        country: 'India',
        countryCode: 'IN',
        tz: 'Asia/Kolkata',
      },
      destination: {
        code: 'DXB',
        type: 'airport',
        name: 'Dubai International Airport',
        city: 'Dubai',
        cityCode: 'DXB',
        country: 'United Arab Emirates',
        countryCode: 'AE',
        tz: 'Asia/Dubai',
      },
      price: { amount: '18450.00', currency: 'INR' },
      originalPrice: { amount: '21900.00', currency: 'INR' },
      departureDate: '2027-02-14',
      returnDate: '2027-02-19',
      tripType: 'round_trip',
      cabin: 'economy',
      airline: 'EK',
      theme: 'international',
      imageUrl: 'https://cdn.ota.com/deals/dxb.jpg',
      bookBy: '2027-01-21T23:59:59Z',
    });
    expect(network(t)).toEqual(['/v1/content/deals']);
  });

  it('sends the filters and keeps each combination in content.cache for ten minutes', async () => {
    const { t, content, clock } = setup();
    const fromDelhi = await content.deals({ from: 'del' });
    expect(fromDelhi.map((d) => d.id)).toEqual(['deal_del_dxb', 'deal_del_goi', 'deal_del_lhr']);
    const beach = await content.deals({ from: 'BOM', to: ' goi ', theme: 'beach', limit: 5 });
    expect(beach.map((d) => d.id)).toEqual(['deal_bom_goi']);
    await content.deals();
    expect(network(t)).toEqual([
      '/v1/content/deals?from=DEL',
      '/v1/content/deals?from=BOM&to=GOI&limit=5&theme=beach',
      '/v1/content/deals',
    ]);
    expect(Object.keys(cached(t))).toEqual([
      'deals:en-IN:IN:INR:{"from":"DEL"}',
      'deals:en-IN:IN:INR:{"from":"BOM","limit":5,"theme":"beach","to":"GOI"}',
      'deals:en-IN:IN:INR',
    ]);
    expect(cached(t)['deals:en-IN:IN:INR'].expiresAt).toBe(NOW + 10 * MINUTE);
    expect(commits(t)).toEqual(['content/deals', 'content/deals', 'content/deals']);

    expect(await content.deals({ from: 'DEL' })).toEqual(fromDelhi);
    expect(network(t)).toHaveLength(3);
    t.store.set('prefs', { currency: 'USD' });
    await content.deals({ from: 'DEL' });
    expect(Object.keys(cached(t))).toContain('deals:en-IN:IN:USD:{"from":"DEL"}');
    clock.at = NOW + 10 * MINUTE;
    await content.deals();
    expect(network(t)).toHaveLength(5);
  });

  it('never answers more deals than the limit asked for', async () => {
    const { content } = setup();
    expect(await content.deals({ limit: 2 })).toHaveLength(2);
    route(
      '/v1/content/deals',
      ['BOM', 'GOI', 'SIN', 'DXB'].map((to) => ({
        origin: 'del',
        destination: { code: to },
        price: { amount: 100, currency: 'inr' },
      }))
    );
    const list = await content.deals({ limit: 3 }, { cache: false });
    expect(list.map((d) => d.destination.code)).toEqual(['BOM', 'GOI', 'SIN']);
  });

  it('converts bare codes to partial places, numbers to money and drops unusable deals', async () => {
    const { content } = setup();
    route('/v1/content/deals', [
      {
        origin: 'del',
        destination: { code: 'dxb', type: 'city', name: 'Dubai', lat: 25.25, internal: 1 },
        price: { amount: 18450.5, currency: 'inr' },
        originalPrice: { amount: '20000' },
        departureDate: '2027-02-30',
        returnDate: '2027-03-05',
        tripType: 'open_jaw',
        cabin: 'business',
        airline: 'ek',
        bookBy: '2027-02-01T00:00:00Z',
        departInDays: 3,
      },
      { id: 'no-price', origin: 'DEL', destination: 'DXB' },
      { id: 'no-origin', destination: 'DXB', price: { amount: '1', currency: 'INR' } },
      {
        id: 'bad-code',
        origin: 'DELHI',
        destination: 'DXB',
        price: { amount: '1', currency: 'INR' },
      },
    ]);
    expect(await content.deals()).toEqual([
      {
        id: 'DEL-DXB-2027-03-05',
        origin: { code: 'DEL', type: 'airport' },
        destination: { code: 'DXB', type: 'city', name: 'Dubai', lat: 25.25 },
        price: { amount: '18450.50', currency: 'INR' },
        returnDate: '2027-03-05',
        cabin: 'business',
        airline: 'EK',
        bookBy: '2027-02-01T00:00:00Z',
      },
    ]);
  });

  it('keeps money as decimal strings: no float artefact, no malformed amount or currency', async () => {
    const { content } = setup();
    const deal = (to, price) => ({ origin: 'DEL', destination: to, price });
    route('/v1/content/deals', [
      deal('BOM', { amount: 0.1 + 0.2, currency: 'usd' }),
      deal('GOI', { amount: 1e21, currency: 'INR' }),
      deal('SIN', { amount: 4999, currency: 'JPY' }),
      deal('DXB', { amount: ' 18450.00 ', currency: 'INR' }),
      deal('BKK', { amount: '12.345', currency: 'inr' }),
      deal('LHR', { amount: 'abc', currency: 'INR' }),
      deal('JFK', { amount: '1e3', currency: 'INR' }),
      deal('DOH', { amount: '1,000.00', currency: 'INR' }),
      deal('CDG', { amount: 10, currency: 'rupees' }),
      deal('FRA', { amount: null, currency: 'INR' }),
      deal('KUL', { amount: true, currency: 'INR' }),
    ]);
    const list = await content.deals();
    expect(list.map((d) => [d.destination.code, d.price])).toEqual([
      ['BOM', { amount: '0.30', currency: 'USD' }],
      ['GOI', { amount: '1000000000000000000000.00', currency: 'INR' }],
      ['SIN', { amount: '4999', currency: 'JPY' }],
      // A decimal string is kept as the backend wrote it.
      ['DXB', { amount: '18450.00', currency: 'INR' }],
      ['BKK', { amount: '12.345', currency: 'INR' }],
    ]);
  });

  it('rejects malformed options before any request', async () => {
    const { t, content } = setup();
    await expectInvalid(t, () => content.deals({ from: 'DELHI' }), ['options.from']);
    await expectInvalid(t, () => content.deals({ to: 42 }), ['options.to']);
    for (const limit of [0, 51, 1.5, '3', NaN]) {
      const error = await expectInvalid(t, () => content.deals({ limit }), ['options.limit']);
      expect(error.issues[0]).toMatchObject({ code: 'range', params: { min: 1, max: 50 } });
    }
    await expectInvalid(t, () => content.deals({ theme: 'a b' }), ['options.theme']);
    await expectInvalid(t, () => content.deals({ from: 'D', to: 'X', limit: -1, theme: '' }), [
      'options.from',
      'options.to',
      'options.limit',
      'options.theme',
    ]);
    await expectInvalid(t, () => content.deals([]), ['options']);
    await expectInvalid(t, () => content.deals({}, 5), ['opts']);
  });
});

// ── offers ───────────────────────────────────────────────────────────────────────────────────────

describe('content.offers', () => {
  it('answers the bank / coupon offer cards of the market', async () => {
    const { t, content } = setup();
    const list = await content.offers();
    expect(list.map((o) => o.id)).toEqual([
      'ofr_hdfc_cards',
      'ofr_upi_cashback',
      'ofr_first_flight',
      'ofr_wallet_topup',
    ]);
    expect(list[0]).toEqual({
      id: 'ofr_hdfc_cards',
      title: '10% off with HDFC Bank credit cards',
      description: 'Instant discount on flights paid in full with an HDFC Bank credit card.',
      type: 'bank',
      code: 'HDFCFLY',
      issuer: 'HDFC Bank',
      paymentMethods: ['card', 'emi'],
      pages: ['home', 'results', 'checkout'],
      discount: { percent: 10, max: { amount: '1500.00', currency: 'INR' } },
      minSpend: { amount: '5000.00', currency: 'INR' },
      validUntil: '2099-12-31T23:59:59+05:30',
      terms: [
        'Valid once per card per calendar month.',
        'Applies to the base fare and taxes; ancillaries are excluded.',
        'Not combinable with other bank offers.',
      ],
      termsUrl: 'https://www.ota.com/offers/hdfc-cards',
      imageUrl: 'https://cdn.ota.com/offers/hdfc.png',
    });
    expect(network(t)).toEqual(['/v1/content/offers']);
  });

  it('filters by page and payment method and is fresh on every call', async () => {
    const { t, content } = setup();
    const checkout = await content.offers({ page: 'checkout', paymentMethod: 'card' });
    expect(checkout.map((o) => o.id)).toEqual(['ofr_hdfc_cards']);
    expect((await content.offers({ paymentMethod: 'upi' })).map((o) => o.code)).toEqual([
      'UPI300',
      'FLYFIRST',
    ]);
    await content.offers({ page: 'checkout', paymentMethod: 'card' });
    expect(network(t)).toEqual([
      '/v1/content/offers?page=checkout&paymentMethod=card',
      '/v1/content/offers?paymentMethod=upi',
      '/v1/content/offers?page=checkout&paymentMethod=card',
    ]);
    expect(cached(t)).toEqual({});
    expect(commits(t)).toEqual([]);
    expect(t.storage.keys('cache:')).toEqual([]);
  });

  it('is cached by http when the caller asks, under a key invalidate() knows', async () => {
    const { t, content, clock } = setup();
    const opts = { cache: { ttlMs: 10 * MINUTE } };
    const first = await content.offers({ page: 'home' }, opts);
    const second = await content.offers({ page: 'home' }, opts);
    expect(second).toEqual(first);
    expect(network(t)).toHaveLength(1);
    expect(t.emitted('http:request')[1].payload.fromCache).toBe(true);
    expect(t.storage.keys('cache:')).toHaveLength(1);
    expect(cached(t)).toEqual({});

    clock.at = NOW + 10 * MINUTE + 1;
    await content.offers({ page: 'home' }, opts);
    expect(network(t)).toHaveLength(2);
    content.invalidate('offers');
    await content.offers({ page: 'home' }, opts);
    expect(network(t)).toHaveLength(3);
  });

  it('defaults the type and the terms of a sparse record', async () => {
    const { content } = setup();
    route('/v1/content/offers', [
      { id: 'o1', title: 'Coupon', code: 'SAVE', pages: ['home', 'cart'], discount: {} },
      { id: 'o2', title: 'Plain', type: 'cashback', discount: { percent: 5, amount: 3 } },
      { id: 'o3' },
      { title: 'No id' },
    ]);
    expect(await content.offers()).toEqual([
      { id: 'o1', title: 'Coupon', code: 'SAVE', pages: ['home'], type: 'coupon', terms: [] },
      { id: 'o2', title: 'Plain', discount: { percent: 5 }, type: 'other', terms: [] },
    ]);
  });

  it('rejects an unknown page or a malformed payment method before any request', async () => {
    const { t, content } = setup();
    const error = await expectInvalid(t, () => content.offers({ page: 'cart' }), ['options.page']);
    expect(error.issues[0]).toMatchObject({
      code: 'enum',
      params: { values: ['home', 'results', 'checkout'] },
    });
    await expectInvalid(t, () => content.offers({ paymentMethod: 'credit card' }), [
      'options.paymentMethod',
    ]);
    await expectInvalid(t, () => content.offers(7), ['options']);
  });
});

// ── faq ──────────────────────────────────────────────────────────────────────────────────────────

describe('content.faq', () => {
  it('answers FAQ entries, by category and / or free-text query', async () => {
    const { t, content } = setup();
    const all = await content.faq();
    expect(all).toHaveLength(8);
    expect(all[0]).toEqual({
      id: 'faq_booking_confirm',
      question: 'How do I know my booking is confirmed?',
      answer:
        '<p>You receive a confirmation email with your booking reference and e-ticket numbers as soon as the airline issues the tickets. You can also find the trip under <strong>My trips</strong>.</p>',
      category: 'booking',
      tags: ['confirmation', 'e-ticket', 'email'],
      updatedAt: '2026-09-12T08:00:00Z',
    });
    const baggage = await content.faq({ category: 'baggage' });
    expect(baggage.map((f) => f.id)).toEqual(['faq_baggage_allowance', 'faq_baggage_extra']);
    const found = await content.faq({ query: '  refund \n wallet ' });
    expect(found.map((f) => f.id)).toEqual(['faq_cancel_refund_time']);
    const both = await content.faq({ category: 'payment', query: 'refund' });
    expect(both.map((f) => f.id)).toEqual(['faq_payment_failed']);
    await content.faq({ query: '   ' });
    expect(network(t)).toEqual([
      '/v1/content/faq',
      '/v1/content/faq?category=baggage',
      '/v1/content/faq?q=refund wallet',
      '/v1/content/faq?category=payment&q=refund',
      '/v1/content/faq',
    ]);
    expect(cached(t)).toEqual({});
  });

  it('follows the language of the client', async () => {
    const { content } = setup({ config: { locale: 'hi-IN' } });
    const [entry] = await content.faq({ query: 'refund timeline' });
    expect(entry.question).toBe('रिफ़ंड में कितना समय लगता है?');
  });

  it('drops entries without a question or an answer and derives a missing id', async () => {
    const { content } = setup();
    route('/v1/content/faq', {
      items: [
        { question: 'Q1?', answer: '<p>A1</p>', tags: ['a', 3, ''], score: 0.9 },
        { id: 'f2', question: 'Q2?' },
        { id: 'f3', answer: 'A3' },
      ],
    });
    expect(await content.faq()).toEqual([
      { id: 'Q1?', question: 'Q1?', answer: '<p>A1</p>', tags: ['a'] },
    ]);
  });

  it('rejects a malformed category or query before any request', async () => {
    const { t, content } = setup();
    await expectInvalid(t, () => content.faq({ category: 'a/b' }), ['options.category']);
    await expectInvalid(t, () => content.faq({ query: 42 }), ['options.query']);
    const long = await expectInvalid(t, () => content.faq({ query: 'a'.repeat(201) }), [
      'options.query',
    ]);
    expect(long.issues[0]).toMatchObject({ code: 'max', params: { max: 200 } });
    expect((await content.faq({ query: 'a'.repeat(200) })).length).toBe(0);
    await expectInvalid(t, () => content.faq('refund'), ['options']);
  });
});

// ── announcements ────────────────────────────────────────────────────────────────────────────────

describe('content.announcements', () => {
  it('answers the service notices of the market of the client, or of the one asked', async () => {
    const { t, content } = setup();
    const list = await content.announcements();
    expect(list.map((a) => a.id)).toEqual(['ann_fr_strike', 'ann_del_fog', 'ann_maintenance']);
    expect(list[0]).toEqual({
      id: 'ann_fr_strike',
      severity: 'critical',
      category: 'strike',
      title: 'Air traffic control strike in France',
      message:
        'Flights to, from and over France may be cancelled on the strike days. Affected bookings can be changed free of charge.',
      startsAt: '2026-01-01T00:00:00Z',
      endsAt: '2099-12-31T23:59:59Z',
      airports: ['CDG', 'ORY'],
      airlines: ['AF'],
      dismissible: false,
    });
    const gulf = await content.announcements({ market: 'AE' });
    expect(gulf.map((a) => a.id)).toEqual(['ann_fr_strike']);
    await content.announcements();
    expect(network(t)).toEqual([
      '/v1/content/announcements',
      '/v1/content/announcements?market=AE',
      '/v1/content/announcements',
    ]);
    expect(cached(t)).toEqual({});
  });

  it('defaults the severity and mirrors a missing title or message', async () => {
    const { content } = setup();
    route('/v1/content/announcements', [
      { id: 'a1', message: 'Only a message', severity: 'fatal', airports: ['del'] },
      { id: 'a2', title: 'Only a title', severity: 'warning' },
      { id: 'a3' },
      { title: 'No id', message: 'x' },
    ]);
    expect(await content.announcements()).toEqual([
      {
        id: 'a1',
        severity: 'info',
        title: 'Only a message',
        message: 'Only a message',
        airports: ['DEL'],
      },
      { id: 'a2', severity: 'warning', title: 'Only a title', message: 'Only a title' },
    ]);
  });

  it('rejects a malformed market before any request', async () => {
    const { t, content } = setup();
    await expectInvalid(t, () => content.announcements({ market: 'IN/AE' }), ['options.market']);
    await expectInvalid(t, () => content.announcements('IN'), ['options']);
  });
});

// ── policy ───────────────────────────────────────────────────────────────────────────────────────

describe('content.policy', () => {
  it('answers a legal text with its version, exactly as documented', async () => {
    const { t, content } = setup();
    for (const fixture of policiesFixture) {
      const policy = await content.policy(fixture.key);
      expect(policy).toEqual({
        version: fixture.version,
        title: fixture.title,
        html: fixture.html,
        updatedAt: fixture.updatedAt,
      });
    }
    expect(network(t)).toEqual(policiesFixture.map((p) => `/v1/content/policies/${p.key}`));
  });

  it('keeps each policy in content.cache for the day the server grants', async () => {
    const { t, content, clock } = setup();
    const terms = await content.policy('terms');
    expect(cached(t)).toEqual({
      'policy:terms:en-IN:IN': { data: terms, expiresAt: NOW + DAY },
    });
    expect(commits(t)).toEqual(['content/policy']);
    clock.at = NOW + DAY - 1;
    expect(await content.policy('terms')).toEqual(terms);
    expect(network(t)).toHaveLength(1);
    clock.at = NOW + DAY;
    await content.policy('terms');
    expect(network(t)).toHaveLength(2);
  });

  it('follows the language of the client and caches the languages apart', async () => {
    const { t, content } = setup({ config: { locale: 'hi-IN' } });
    const terms = await content.policy('terms');
    expect(terms).toMatchObject({ version: '2026-09-01', title: 'उपयोग की शर्तें' });
    t.store.set('prefs', { locale: 'en-GB' });
    expect((await content.policy('terms')).title).toBe('Terms of use');
    expect(Object.keys(cached(t))).toEqual(['policy:terms:hi-IN:IN', 'policy:terms:en-GB:IN']);
  });

  it('rejects with NotFoundError for an unknown policy and caches nothing', async () => {
    const { t, content } = setup();
    const error = await rejection(content.policy('gdpr'));
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(error.problem).toMatchObject({
      type: 'https://api.ota.com/problems/not-found',
      detail: 'Unknown policy gdpr',
    });
    expect(cached(t)).toEqual({});
    expect(commits(t)).toEqual([]);
  });

  it('rejects with NotFoundError when the backend answers without a record', async () => {
    const { t, content } = setup({}, { scenarios: { 'content.policy': 'empty' } });
    const error = await rejection(content.policy('terms'));
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.message).toBe('Unknown policy terms');
    expect(cached(t)).toEqual({});
  });

  it('fills the documented members of a sparse record', async () => {
    const { content } = setup();
    route('/v1/content/policies/:key', { version: 7, html: ' <p>Text</p> ', locale: 'en' });
    expect(await content.policy('custom_key-1')).toEqual({
      version: '7',
      title: '',
      html: '<p>Text</p>',
      updatedAt: null,
    });
  });

  it('rejects a missing or malformed key before any request', async () => {
    const { t, content } = setup();
    await expectInvalid(t, () => content.policy(), ['key']);
    await expectInvalid(t, () => content.policy('terms/../admin'), ['key']);
    await expectInvalid(t, () => content.policy('terms', 'now'), ['opts']);
  });
});

// ── page, destination ────────────────────────────────────────────────────────────────────────────

describe('content.page', () => {
  it('answers a page with its SEO block, fresh on every call', async () => {
    const { t, content } = setup();
    const page = await content.page('about-us');
    expect(page).toEqual({
      title: pagesFixture[0].title,
      html: pagesFixture[0].html,
      seo: pagesFixture[0].seo,
    });
    expect(await content.page('internal-preview')).toMatchObject({ seo: { noindex: true } });
    await content.page('about-us');
    expect(network(t)).toEqual([
      '/v1/content/pages/about-us',
      '/v1/content/pages/internal-preview',
      '/v1/content/pages/about-us',
    ]);
    expect(cached(t)).toEqual({});
  });

  it('always carries a seo object', async () => {
    const { content } = setup();
    route('/v1/content/pages/:slug', { title: 'Bare', seo: { title: 'T', robots: 'noindex' } });
    expect(await content.page('bare')).toEqual({ title: 'Bare', html: '', seo: { title: 'T' } });
    route('/v1/content/pages/:slug', { title: 'Bare' });
    expect(await content.page('bare')).toEqual({ title: 'Bare', html: '', seo: {} });
  });

  it('rejects with NotFoundError for an unknown page', async () => {
    const { content } = setup();
    const error = await rejection(content.page('careers'));
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.problem.detail).toBe('Unknown page careers');
  });

  it('rejects a missing or malformed slug before any request', async () => {
    const { t, content } = setup();
    await expectInvalid(t, () => content.page(''), ['slug']);
    await expectInvalid(t, () => content.page('a/b'), ['slug']);
    await expectInvalid(t, () => content.page('.hidden'), ['slug']);
    await expectInvalid(t, () => content.page(null), ['slug']);
  });
});

describe('content.destination', () => {
  it('answers the guide of a destination', async () => {
    const { t, content } = setup();
    const guide = await content.destination('dxb');
    const fixture = { ...destinationsFixture[0] };
    delete fixture.i18n;
    expect(guide).toEqual(fixture);
    expect(guide.highlights[0]).toEqual({
      title: 'Burj Khalifa',
      description: 'The view from level 148 at sunset.',
      imageUrl: 'https://cdn.ota.com/destinations/dxb-burj.jpg',
    });
    expect(guide.climate[0]).toEqual({ month: 1, highC: 24, lowC: 14, rainMm: 11 });
    expect(network(t)).toEqual(['/v1/content/destinations/DXB']);
    expect(cached(t)).toEqual({});
  });

  it('keeps the code asked for and drops malformed members', async () => {
    const { content } = setup();
    route('/v1/content/destinations/:code', {
      code: 'xxx',
      currency: 'aed',
      airports: ['dxb', 5],
      highlights: [{ description: 'no title' }, { title: 'Kept', rating: 5 }],
      climate: [{ highC: 30 }, { month: 2, highC: 25 }],
      rating: 4.7,
    });
    expect(await content.destination('GOI')).toEqual({
      code: 'GOI',
      name: 'GOI',
      currency: 'AED',
      airports: ['DXB'],
      highlights: [{ title: 'Kept' }],
      climate: [{ month: 2, highC: 25 }],
    });
  });

  it('rejects with NotFoundError for an unknown destination and ValidationError for a bad code', async () => {
    const { t, content } = setup();
    expect(await rejection(content.destination('XXX'))).toBeInstanceOf(NotFoundError);
    const error = await expectInvalid(t, () => content.destination('DUBAI'), ['code']);
    expect(error.issues[0].code).toBe('iata');
    await expectInvalid(t, () => content.destination(), ['code']);
  });
});

// ── travel requirements ──────────────────────────────────────────────────────────────────────────

describe('content.travelRequirements', () => {
  it('answers the visa, transit, health and document rules of an itinerary', async () => {
    const { t, content } = setup();
    const rules = await content.travelRequirements(TRIP);
    expect(rules).toEqual({
      origin: 'DEL',
      destination: 'DXB',
      nationality: 'IN',
      destinationCountry: 'AE',
      visa: {
        type: 'e_visa',
        required: true,
        maxStayDays: 30,
        description:
          'Apply online at least four working days before departure. Holders of a valid US visa or green card get a visa on arrival.',
        applyUrl: 'https://www.ota.com/visa/ae',
      },
      transit: [],
      health: [
        {
          type: 'insurance',
          title: 'Travel medical insurance',
          required: false,
          description: 'Recommended; mandatory for some visa types.',
        },
      ],
      documents: [
        {
          type: 'passport',
          title: 'Passport',
          required: true,
          minValidityMonths: 6,
          description: 'Machine-readable, valid for six months from arrival.',
        },
        { type: 'return_ticket', title: 'Return or onward ticket', required: true },
      ],
      summary:
        'An electronic visa is required for IN passport holders travelling to United Arab Emirates.',
      disclaimer:
        'Entry rules change at short notice. Check with the embassy or the airline before you travel.',
      source: 'Wayfarer travel desk',
      updatedAt: '2026-11-30T00:00:00Z',
    });
    expect(network(t)).toEqual([
      '/v1/content/travel-requirements?origin=DEL&destination=DXB&nationality=IN&departureDate=2027-03-01',
    ]);
  });

  it('normalises the query: upper-cased codes, unique transit countries, optional return', async () => {
    const { t, content } = setup();
    const rules = await content.travelRequirements({
      origin: 'del',
      destination: 'jfk',
      nationality: 'in',
      departureDate: '2027-03-01',
      returnDate: '2027-03-20',
      transitCountries: ['gb', 'AE', 'GB'],
    });
    expect(rules.visa).toMatchObject({ type: 'unknown', required: true });
    expect(rules.transit.map((x) => [x.country, x.visaRequired])).toEqual([
      ['GB', true],
      ['AE', false],
    ]);
    expect(network(t)).toEqual([
      '/v1/content/travel-requirements?origin=DEL&destination=JFK&nationality=IN&departureDate=2027-03-01&returnDate=2027-03-20&transitCountries=GB,AE',
    ]);
    await content.travelRequirements({ ...TRIP, transitCountries: [], returnDate: null });
    expect(network(t)[1]).toBe(
      '/v1/content/travel-requirements?origin=DEL&destination=DXB&nationality=IN&departureDate=2027-03-01'
    );
  });

  it('is fresh on every call (the server forbids keeping it) unless the caller insists', async () => {
    const { t, content } = setup();
    await content.travelRequirements(TRIP);
    await content.travelRequirements(TRIP);
    expect(network(t)).toHaveLength(2);
    expect(cached(t)).toEqual({});
    // Even when asked to cache: the answer is `no-store`, so http drops it again.
    await content.travelRequirements(TRIP, { cache: { ttlMs: HOUR } });
    expect(t.storage.keys('cache:')).toEqual([]);
    await content.travelRequirements(TRIP, { cache: { ttlMs: HOUR } });
    expect(network(t)).toHaveLength(4);
  });

  it('fills the documented members of a sparse answer', async () => {
    const { content } = setup();
    route('/v1/content/travel-requirements', {
      visa: { maxStayDays: 14, fee: 20 },
      transit: [{ country: 'ae', visaRequired: false }, { country: 'QA' }],
      health: [{ type: 'vaccination', title: 'Yellow fever', required: true, risk: 'high' }],
      documents: 'passport',
    });
    expect(await content.travelRequirements(TRIP)).toEqual({
      origin: 'DEL',
      destination: 'DXB',
      nationality: 'IN',
      visa: { type: 'unknown', required: true, maxStayDays: 14 },
      transit: [{ country: 'AE', visaRequired: false }],
      health: [{ type: 'vaccination', title: 'Yellow fever', required: true }],
      documents: [],
    });
    route('/v1/content/travel-requirements', { visa: { type: 'not_required' } });
    expect((await content.travelRequirements(TRIP)).visa).toEqual({
      type: 'not_required',
      required: false,
    });
    route('/v1/content/travel-requirements', { visa: { type: 'e_visa', required: false } });
    expect((await content.travelRequirements(TRIP)).visa).toEqual({
      type: 'e_visa',
      required: false,
    });
  });

  it('maps backend problems: 404 → NotFoundError, 422 → UnprocessableError, null → NotFoundError', async () => {
    const { content } = setup();
    const unknown = await rejection(content.travelRequirements({ ...TRIP, destination: 'ZZZ' }));
    expect(unknown).toBeInstanceOf(NotFoundError);
    expect(unknown.problem.detail).toBe('Unknown destination ZZZ');

    route('/v1/content/travel-requirements', () =>
      problem(422, 'VALIDATION_FAILED', { fieldErrors: { departureDate: ['is in the past'] } })
    );
    const rejected = await rejection(content.travelRequirements(TRIP));
    expect(rejected).toBeInstanceOf(UnprocessableError);
    expect(rejected.fieldErrors).toEqual({ departureDate: ['is in the past'] });
    expect(rejected.problem.requestId).toBe('req_inline');

    route('/v1/content/travel-requirements', null);
    const empty = await rejection(content.travelRequirements(TRIP));
    expect(empty).toBeInstanceOf(NotFoundError);
    expect(empty.message).toBe('Unknown travel requirements DEL-DXB');
  });

  it('rejects a malformed query before any request', async () => {
    const { t, content } = setup();
    await expectInvalid(t, () => content.travelRequirements(), ['query']);
    await expectInvalid(t, () => content.travelRequirements('DEL-DXB'), ['query']);
    const all = await expectInvalid(t, () => content.travelRequirements({}), [
      'query.origin',
      'query.destination',
      'query.nationality',
      'query.departureDate',
    ]);
    expect(all.issues.map((i) => i.code)).toEqual(['required', 'required', 'required', 'required']);
    await expectInvalid(
      t,
      () =>
        content.travelRequirements({
          origin: 'DELHI',
          destination: 1,
          nationality: 'IND',
          departureDate: '2027-02-30',
        }),
      ['query.origin', 'query.destination', 'query.nationality', 'query.departureDate']
    );
    await expectInvalid(t, () => content.travelRequirements({ ...TRIP, departureDate: '1/3/27' }), [
      'query.departureDate',
    ]);
    await expectInvalid(t, () => content.travelRequirements({ ...TRIP, returnDate: 'soon' }), [
      'query.returnDate',
    ]);
    const before = await expectInvalid(
      t,
      () => content.travelRequirements({ ...TRIP, returnDate: '2027-02-28' }),
      ['query.returnDate']
    );
    expect(before.issues[0].code).toBe('range');
    await expectInvalid(t, () => content.travelRequirements({ ...TRIP, transitCountries: 'AE' }), [
      'query.transitCountries',
    ]);
    await expectInvalid(
      t,
      () => content.travelRequirements({ ...TRIP, transitCountries: ['AE', 'GBR'] }),
      ['query.transitCountries']
    );
    const eleven = ['AA', 'AB', 'AC', 'AD', 'AE', 'AF', 'AG', 'AH', 'AI', 'AJ', 'AK'];
    const many = await expectInvalid(
      t,
      () => content.travelRequirements({ ...TRIP, transitCountries: eleven }),
      ['query.transitCountries']
    );
    expect(many.issues[0]).toMatchObject({ code: 'max', params: { max: 10 } });
    // Same-day return is fine.
    await content.travelRequirements({ ...TRIP, returnDate: TRIP.departureDate });
  });
});

// ── airline policies, airport information ────────────────────────────────────────────────────────

describe('content.airlinePolicies', () => {
  it('answers the six documented sections, null where the CMS has none', async () => {
    const { t, content } = setup();
    const air = await content.airlinePolicies('ai');
    const fixture = airlinePoliciesFixture[0];
    expect(air).toEqual({
      baggage: fixture.baggage,
      checkIn: fixture.checkIn,
      infants: fixture.infants,
      pets: fixture.pets,
      specialAssistance: fixture.specialAssistance,
      contact: fixture.contact,
    });
    const sq = await content.airlinePolicies('SQ');
    expect(Object.keys(sq)).toEqual([
      'baggage',
      'checkIn',
      'infants',
      'pets',
      'specialAssistance',
      'contact',
    ]);
    expect(sq.pets).toBeNull();
    expect(sq.specialAssistance).toBeNull();
    expect(sq.contact).toEqual({
      phone: '+91 22 6272 3333',
      url: 'https://www.singaporeair.com/en_UK/in/contact-us/',
    });
    expect(network(t)).toEqual([
      '/v1/content/airlines/AI/policies',
      '/v1/content/airlines/SQ/policies',
    ]);
  });

  it('is kept by the storage cache of http for one hour, not by the slice', async () => {
    const { t, content, clock } = setup();
    const first = await content.airlinePolicies('AI');
    expect(t.storage.keys('cache:')).toHaveLength(1);
    expect(t.storage.get(t.storage.keys('cache:')[0]).key).toBe('content:airlinePolicies:AI:en-IN');
    expect(cached(t)).toEqual({});
    expect(commits(t)).toEqual([]);

    clock.at = NOW + HOUR - 1;
    const second = await content.airlinePolicies('ai');
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(network(t)).toHaveLength(1);
    expect(t.emitted('http:request')[1].payload.fromCache).toBe(true);

    clock.at = NOW + HOUR + 1;
    await content.airlinePolicies('AI');
    expect(network(t)).toHaveLength(2);
  });

  it('caches the languages apart and honours opts.cache', async () => {
    const { t, content } = setup();
    await content.airlinePolicies('AI');
    t.store.set('prefs', { locale: 'hi-IN' });
    const hindi = await content.airlinePolicies('AI');
    expect(hindi.infants.summary).toMatch(/^प्रति वयस्क/);
    expect(network(t)).toHaveLength(2);
    await content.airlinePolicies('AI', { cache: false });
    expect(network(t)).toHaveLength(3);
    await content.airlinePolicies('EK', { cache: { ttlMs: MINUTE, key: 'ek-policies' } });
    await content.airlinePolicies('EK', { cache: { ttlMs: MINUTE, key: 'ek-policies' } });
    expect(network(t)).toHaveLength(4);
    const keys = t.storage.keys('cache:').map((k) => t.storage.get(k).key);
    expect(keys.sort()).toEqual([
      'content:airlinePolicies:AI:en-IN',
      'content:airlinePolicies:AI:hi-IN',
      'ek-policies',
    ]);
  });

  it.each([['no-store'], ['public, max-age=600'], ['max-age=7200', { Age: '3601' }]])(
    'does not keep an answer the server forbids keeping or grants less than the hour for (%s)',
    async (cacheControl, extra = {}) => {
      const { t, content } = setup({}, false);
      const seen = route(
        '/v1/content/airlines/:code/policies',
        { baggage: { summary: '7 kg' } },
        { 'Cache-Control': cacheControl, ...extra }
      );
      await content.airlinePolicies('AI');
      expect(t.storage.keys('cache:')).toEqual([]);
      await content.airlinePolicies('AI');
      expect(seen).toHaveLength(2);
      // A caller naming its own lifetime keeps the answer, unless the server forbids keeping it.
      await content.airlinePolicies('AI', { cache: { ttlMs: 2 * HOUR } });
      expect(t.storage.keys('cache:')).toHaveLength(cacheControl === 'no-store' ? 0 : 1);
    }
  );

  it('keeps for the hour an answer the server grants at least that for, or says nothing about', async () => {
    const { t, content } = setup({}, { cacheControl: { 'content.airlinePolicies': null } });
    await content.airlinePolicies('AI');
    route(
      '/v1/content/airlines/EK/policies',
      { baggage: { summary: '7 kg' } },
      { 'Cache-Control': 'max-age=3600' }
    );
    await content.airlinePolicies('EK');
    expect(t.storage.keys('cache:')).toHaveLength(2);
    await content.airlinePolicies('AI');
    await content.airlinePolicies('EK');
    expect(network(t)).toHaveLength(2);
  });

  it('does not keep an answer without a record in the response cache', async () => {
    const { t, content } = setup({}, false);
    const seen = route('/v1/content/airlines/:code/policies', (_request, n) =>
      n === 1 ? null : { baggage: { summary: '7 kg' } }
    );
    expect(await rejection(content.airlinePolicies('AI'))).toBeInstanceOf(NotFoundError);
    expect(t.storage.keys('cache:')).toEqual([]);
    expect((await content.airlinePolicies('AI')).baggage).toEqual({ summary: '7 kg' });
    expect(seen).toHaveLength(2);
    expect(t.storage.keys('cache:')).toHaveLength(1);
  });

  it('rejects with NotFoundError for an unknown airline and ValidationError for a bad code', async () => {
    const { t, content } = setup();
    const error = await rejection(content.airlinePolicies('ZZ'));
    expect(error).toBeInstanceOf(NotFoundError);
    expect(t.storage.keys('cache:')).toEqual([]);
    await expectInvalid(t, () => content.airlinePolicies('AIR INDIA'), ['code']);
    await expectInvalid(t, () => content.airlinePolicies('A'), ['code']);
    await expectInvalid(t, () => content.airlinePolicies(), ['code']);
    route('/v1/content/airlines/:code/policies', null);
    expect((await rejection(content.airlinePolicies('6E'))).message).toBe('Unknown airline 6E');
  });
});

describe('content.airportInfo', () => {
  it('answers terminals, transfers, lounges and tips', async () => {
    const { t, content } = setup();
    const info = await content.airportInfo('del');
    const fixture = airportsFixture[0];
    expect(info).toEqual({
      terminals: fixture.terminals,
      transfers: fixture.transfers,
      lounges: fixture.lounges,
      tips: fixture.tips,
    });
    await content.airportInfo('DEL');
    expect(network(t)).toEqual(['/v1/content/airports/DEL', '/v1/content/airports/DEL']);
    expect(cached(t)).toEqual({});
  });

  it('always carries the four documented lists', async () => {
    const { content } = setup();
    route('/v1/content/airports/:code', {
      terminals: [{ code: 'T1', name: 'Terminal 1', airlines: ['ai'], gates: 40 }, { code: 'T2' }],
      transfers: [{ type: 'bus', name: 'Bus 4', price: { amount: 2, currency: 'eur' } }, {}],
      tips: 'none',
    });
    expect(await content.airportInfo('XYZ')).toEqual({
      terminals: [{ code: 'T1', name: 'Terminal 1', airlines: ['AI'] }],
      transfers: [{ type: 'bus', name: 'Bus 4', price: { amount: '2.00', currency: 'EUR' } }],
      lounges: [],
      tips: [],
    });
  });

  it('rejects with NotFoundError for an unknown airport and ValidationError for a bad code', async () => {
    const { t, content } = setup();
    expect(await rejection(content.airportInfo('GOI'))).toBeInstanceOf(NotFoundError);
    await expectInvalid(t, () => content.airportInfo('DE'), ['code']);
  });
});

// ── invalidate ───────────────────────────────────────────────────────────────────────────────────

describe('content.invalidate', () => {
  /** A module with entries in the slice and in the response cache of http. */
  async function filled() {
    const s = setup();
    await s.content.banners('home_hero');
    await s.content.banners('checkout');
    await s.content.policy('terms');
    await s.content.policy('privacy');
    await s.content.deals({ from: 'DEL' });
    await s.content.airlinePolicies('AI');
    await s.content.airlinePolicies('EK');
    await s.content.faq({}, { cache: { ttlMs: HOUR } });
    route('/v1/unrelated', { ok: true });
    await s.t.http.get('/v1/unrelated', { cache: { ttlMs: HOUR, key: 'places:content:x' } });
    return s;
  }
  const httpKeys = (t) =>
    t.storage
      .keys('cache:')
      .map((k) => t.storage.get(k).key)
      .sort();

  it('forgets everything the module cached, and nothing else, without a key', async () => {
    const { t, content } = await filled();
    expect(Object.keys(cached(t))).toHaveLength(5);
    expect(httpKeys(t)).toEqual([
      'content:airlinePolicies:AI:en-IN',
      'content:airlinePolicies:EK:en-IN',
      'content:faq:en-IN:IN',
      'places:content:x',
    ]);
    const before = network(t).length;
    expect(content.invalidate()).toBeUndefined();
    expect(cached(t)).toEqual({});
    expect(httpKeys(t)).toEqual(['places:content:x']);
    await tick();
    expect(commits(t).slice(-1)).toEqual(['content/invalidate']);

    await content.banners('home_hero');
    await content.policy('terms');
    await content.airlinePolicies('AI');
    await content.faq({}, { cache: { ttlMs: HOUR } });
    expect(network(t)).toHaveLength(before + 4);
  });

  it('forgets one function or one record by logical key prefix', async () => {
    const { t, content } = await filled();
    content.invalidate('policy:terms');
    expect(Object.keys(cached(t))).toEqual([
      'banners:home_hero:en-IN:IN',
      'banners:checkout:en-IN:IN',
      'policy:privacy:en-IN:IN',
      'deals:en-IN:IN:INR:{"from":"DEL"}',
    ]);
    content.invalidate('banners');
    expect(Object.keys(cached(t))).toEqual([
      'policy:privacy:en-IN:IN',
      'deals:en-IN:IN:INR:{"from":"DEL"}',
    ]);
    content.invalidate('deals:en-IN:IN:INR:{"from":"DEL"}');
    expect(Object.keys(cached(t))).toEqual(['policy:privacy:en-IN:IN']);

    content.invalidate('airlinePolicies:AI');
    expect(httpKeys(t)).toEqual([
      'content:airlinePolicies:EK:en-IN',
      'content:faq:en-IN:IN',
      'places:content:x',
    ]);
    content.invalidate('content:airlinePolicies');
    content.invalidate('content:policy');
    expect(httpKeys(t)).toEqual(['content:faq:en-IN:IN', 'places:content:x']);
    expect(cached(t)).toEqual({});
    content.invalidate('faq');
    expect(httpKeys(t)).toEqual(['places:content:x']);
  });

  it('matches whole key segments only and commits only when something goes', async () => {
    const { t, content } = await filled();
    await tick();
    const before = commits(t).length;
    content.invalidate('pol');
    content.invalidate('policy:ter');
    content.invalidate('banners:home');
    content.invalidate('airline');
    content.invalidate('places');
    content.invalidate('x');
    content.invalidate('.*');
    await tick();
    expect(Object.keys(cached(t))).toHaveLength(5);
    expect(httpKeys(t)).toHaveLength(4);
    expect(commits(t)).toHaveLength(before);
    content.invalidate();
    content.invalidate();
    await tick();
    expect(commits(t)).toHaveLength(before + 1);
  });

  it("forgets an entry stored under the caller's own key", async () => {
    const { t, content } = setup();
    await content.banners('checkout', {}, { cache: { ttlMs: HOUR, key: 'my-banners' } });
    await content.page('contact', { cache: { ttlMs: HOUR, key: 'my-page' } });
    expect(Object.keys(cached(t))).toEqual(['my-banners']);
    expect(httpKeys(t)).toEqual(['my-page']);
    content.invalidate('my-banners');
    content.invalidate('my-page');
    expect(cached(t)).toEqual({});
    expect(httpKeys(t)).toEqual([]);
  });

  it('rejects a key that is not a non-empty string', async () => {
    const { t, content } = await filled();
    for (const key of ['', '   ', 42, {}, false]) {
      expect(() => content.invalidate(key)).toThrow(ValidationError);
    }
    const error = await expectInvalid(t, () => content.invalidate(''), ['key']);
    expect(error.issues[0].code).toBe('format');
    expect(Object.keys(cached(t))).toHaveLength(5);
    content.invalidate(null);
    expect(cached(t)).toEqual({});
  });

  it('survives a failing cache store', async () => {
    const { t, content } = setup();
    await content.policy('terms');
    vi.spyOn(t.http.cache, 'clear').mockImplementation(() => {
      throw new Error('storage is gone');
    });
    expect(() => content.invalidate()).not.toThrow();
    expect(cached(t)).toEqual({});
  });
});

// ── errors and request options ───────────────────────────────────────────────────────────────────

describe('content: errors', () => {
  it('maps a backend failure to the SdkError taxonomy on every function, caching nothing', async () => {
    const { t, content } = setup({}, { scenarios: { '*': 'server-error' } });
    const calls = [
      () => content.banners('home_hero'),
      () => content.deals(),
      () => content.offers(),
      () => content.faq(),
      () => content.policy('terms'),
      () => content.page('about-us'),
      () => content.destination('DXB'),
      () => content.travelRequirements(TRIP),
      () => content.airlinePolicies('AI'),
      () => content.airportInfo('DEL'),
      () => content.announcements(),
    ];
    for (const run of calls) {
      const error = await rejection(run());
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 500, code: 'INTERNAL_ERROR', retryable: true });
      expect(error.problem.type).toBe('https://api.ota.com/problems/internal-error');
      expect(typeof error.requestId).toBe('string');
    }
    expect(network(t)).toHaveLength(calls.length);
    expect(cached(t)).toEqual({});
    expect(t.storage.keys('cache:')).toEqual([]);
    expect(t.emitted('http:error')).toHaveLength(calls.length);
  });

  it('keeps a fresh entry when a forced refresh fails', async () => {
    const { t, content } = setup();
    const banners = await content.banners('checkout');
    const error = await rejection(
      content.banners(
        'checkout',
        {},
        { cache: false, headers: { 'X-Mock-Scenario': 'server-error' } }
      )
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(await content.banners('checkout')).toEqual(banners);
    expect(network(t)).toHaveLength(2);
  });

  it('rejects with NetworkError when the backend is unreachable', async () => {
    const { content } = setup({}, false);
    server.use(msw.get(`${BASE}/v1/content/faq`, () => HttpResponse.error()));
    expect(await rejection(content.faq())).toBeInstanceOf(NetworkError);
  });
});

describe('content: request options', () => {
  it('forwards headers, extra query, tag and signal to http', async () => {
    const { t, content } = setup({}, false);
    const seen = route('/v1/content/faq', []);
    await content.faq(
      { category: 'baggage' },
      { headers: { 'X-Trace': 'abc' }, query: { preview: true, category: 'ignored' }, tag: 'home' }
    );
    expect(seen[0].headers.get('x-trace')).toBe('abc');
    expect(seen[0].headers.get('accept-language')).toBe('en-IN');
    expect(seen[0].headers.get('x-market')).toBe('IN');
    expect(seen[0].headers.get('x-currency')).toBe('INR');
    expect(Object.fromEntries(seen[0].query)).toEqual({ preview: 'true', category: 'baggage' });
    expect(t.emitted('http:request')[0].payload.tag).toBe('home');

    const controller = new AbortController();
    controller.abort();
    const error = await rejection(content.faq({}, { signal: controller.signal }));
    expect(error).toBeInstanceOf(AbortError);
    expect(seen).toHaveLength(1);
  });

  it('counts an extra query in the cache key of the read', async () => {
    const { t, content } = setup();
    await content.policy('terms', { query: { preview: 1 } });
    await content.policy('terms');
    await content.banners('checkout', {}, { query: { locale: 'hi', variant: 'b' } });
    expect(network(t)).toEqual([
      '/v1/content/policies/terms?preview=1',
      '/v1/content/policies/terms',
      '/v1/content/banners?locale=hi&variant=b&slot=checkout',
    ]);
    expect(Object.keys(cached(t))).toEqual([
      'policy:terms:en-IN:IN:{"preview":1}',
      'policy:terms:en-IN:IN',
      'banners:checkout:hi:IN:{"variant":"b"}',
    ]);
  });

  it("does not mutate the caller's arguments", async () => {
    const { content } = setup();
    const options = Object.freeze({ from: 'del', limit: 2 });
    const headers = new Headers({ 'X-Trace': 'abc' });
    const opts = Object.freeze({
      query: Object.freeze({ a: 1 }),
      cache: Object.freeze({ ttlMs: 5 }),
      headers: Object.freeze({ 'X-Trace': 'abc' }),
    });
    await content.deals(options, opts);
    const query = Object.freeze({ ...TRIP, transitCountries: Object.freeze(['ae']) });
    await content.travelRequirements(query, opts);
    await content.policy('terms', { headers });
    expect(options).toEqual({ from: 'del', limit: 2 });
    expect(query.transitCountries).toEqual(['ae']);
    // The scope headers the module pins go on a copy, never on the caller's own Headers.
    expect(Array.from(headers.keys())).toEqual(['x-trace']);
  });
});

// ── access gating ────────────────────────────────────────────────────────────────────────────────

describe('content: access gating', () => {
  it("an 'auth' level rejects an anonymous caller with AuthError before any request", async () => {
    const { t, content } = setup({
      config: { access: { rules: { 'content.offers': 'auth' } } },
    });
    const error = await rejection(content.offers());
    expect(error).toBeInstanceOf(AuthError);
    expect(error).toMatchObject({ reason: 'unauthenticated', key: 'content.offers' });
    expect(t.emitted('auth:required').map((r) => r.payload.key)).toEqual(['content.offers']);
    expect(t.emitted('http:request')).toEqual([]);
    // The other functions stay open, and a signed-in caller passes.
    expect(await content.faq({ category: 'payment' })).toHaveLength(1);
    t.authenticateAs();
    expect((await content.offers()).length).toBeGreaterThan(0);
    expect(t.emitted('auth:required')).toHaveLength(1);
  });

  it("a 'guest' level silently creates a guest session first", async () => {
    const { t, content } = setup({
      config: { access: { rules: { 'content.*': 'guest' } } },
    });
    let handshakes = 0;
    server.use(
      msw.post(`${BASE}/v1/sessions/guest`, () => {
        handshakes += 1;
        return HttpResponse.json(TEST_GUEST);
      })
    );
    expect(t.auth.isGuest()).toBe(false);
    const list = await content.deals({ limit: 1 });
    expect(list).toHaveLength(1);
    expect(handshakes).toBe(1);
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    expect(t.emitted('auth:required')).toEqual([]);
    await content.page('contact');
    expect(handshakes).toBe(1);
    // destroy() is never gated.
    expect(() => content.destroy()).not.toThrow();
  });

  it('a host policy change applies to the functions already wrapped', async () => {
    const { t, content } = setup();
    await content.policy('terms');
    t.access.setPolicy({ default: 'open', rules: { 'content.policy': 'auth' } });
    expect(await rejection(content.policy('terms'))).toBeInstanceOf(AuthError);
  });
});

// ── clock, cache housekeeping ────────────────────────────────────────────────────────────────────

describe('content: cache housekeeping', () => {
  it('expires entries by the clock and starts no timer (fake timers)', async () => {
    const backend = fakeBackend((call) =>
      call.url.startsWith('/v1/content/banners')
        ? { data: [{ id: 'b1', title: 'One' }], headers: { 'Cache-Control': 'max-age=300' } }
        : { data: { version: '1', title: 'Terms', html: '<p>x</p>' } }
    );
    // The context settles first: persisting its `prefs` is a debounce of its own, on real timers.
    const { t, content } = setup({ fetch: backend.fetch, now: undefined }, false);
    await tick();
    useFakeTimers();
    expect(vi.getTimerCount()).toBe(0);

    await content.banners('checkout');
    await content.policy('terms');
    expect(cached(t)['banners:checkout:en-IN:IN'].expiresAt).toBe(NOW + 5 * MINUTE);
    expect(cached(t)['policy:terms:en-IN:IN'].expiresAt).toBe(NOW + HOUR);
    expect(vi.getTimerCount()).toBe(0);

    vi.setSystemTime(NOW + 5 * MINUTE - 1);
    await content.banners('checkout');
    expect(backend.calls).toHaveLength(2);
    vi.advanceTimersByTime(1);
    await content.banners('checkout');
    await content.policy('terms');
    expect(backend.calls.map((c) => c.url)).toEqual([
      '/v1/content/banners?slot=checkout',
      '/v1/content/policies/terms',
      '/v1/content/banners?slot=checkout',
    ]);
    expect(cached(t)['banners:checkout:en-IN:IN'].expiresAt).toBe(NOW + 10 * MINUTE);
    expect(vi.getTimerCount()).toBe(0);

    // Nothing was waiting for the entries to expire: an hour later no timer has fired or is left.
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(backend.calls).toHaveLength(3);
    expect(Object.keys(cached(t))).toHaveLength(2);
    content.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('prunes expired entries whenever it writes', async () => {
    const { t, content, clock } = setup();
    await content.banners('checkout');
    await content.banners('home_hero');
    await content.policy('terms');
    expect(Object.keys(cached(t))).toHaveLength(3);
    clock.at = NOW + 6 * MINUTE;
    // Expired entries are ignored at once, and removed by the next write.
    expect(Object.keys(cached(t))).toHaveLength(3);
    await content.deals();
    expect(Object.keys(cached(t))).toEqual(['policy:terms:en-IN:IN', 'deals:en-IN:IN:INR']);
  });

  it('keeps at most 200 entries, dropping the ones that expire first', async () => {
    const { t, content } = setup();
    const entries = {};
    for (let i = 0; i < 200; i++)
      entries[`seed:${i}`] = { data: i, expiresAt: NOW + (i + 1) * HOUR };
    t.store.set('content', { cache: entries });
    await content.policy('terms');
    const keys = Object.keys(cached(t));
    expect(keys).toHaveLength(200);
    expect(keys).toContain('policy:terms:en-IN:IN');
    expect(keys).not.toContain('seed:0');
    expect(keys).toContain('seed:1');
    await content.policy('privacy');
    expect(Object.keys(cached(t))).toHaveLength(200);
    expect(cached(t)).not.toHaveProperty('seed:1');
    // The new policies expire in a day: later than seed:2 … seed:22, so those go first.
    expect(cached(t)).toHaveProperty(['policy:terms:en-IN:IN']);
  });

  it('ignores a malformed entry put in the slice by someone else', async () => {
    const { t, content } = setup();
    t.store.set('content', {
      cache: {
        'policy:terms:en-IN:IN': { data: { version: 'stale' } },
        'policy:privacy:en-IN:IN': 'nonsense',
        'policy:cookie:en-IN:IN': { data: { version: 'stale' }, expiresAt: '99999999999999' },
      },
    });
    expect((await content.policy('terms')).version).toBe('2026-09-01');
    expect((await content.policy('privacy')).version).toBe('2026-05-20');
    // The entry with a text expiry is never served, and the first write swept it away.
    expect(Object.keys(cached(t))).toEqual(['policy:terms:en-IN:IN', 'policy:privacy:en-IN:IN']);
    t.store.set('content', { cache: null });
    expect((await content.policy('refund')).version).toBe('2026-03-10');
    expect(Object.keys(cached(t))).toEqual(['policy:refund:en-IN:IN']);
    expect(() => content.invalidate()).not.toThrow();
  });
});

// ── reads on their way: scope, invalidation, order of the answers ────────────────────────────────

describe('content: reads on their way', () => {
  const POLICY = (version, title = 'Terms') => ({ version, title, html: '<p>x</p>' });
  const scopeOf = (headers) =>
    ['accept-language', 'x-market', 'x-currency'].map((name) => headers.get(name));
  /** The response cache of http: logical key → cached data. */
  const stored = (t) =>
    Object.fromEntries(
      t.storage.keys('cache:').map((k) => [t.storage.get(k).key, t.storage.get(k).data])
    );

  it('sends a read in the scope its key names, even when the prefs change right after the call', async () => {
    const { t, content } = setup();
    const pending = content.policy('terms');
    t.store.set('prefs', { locale: 'hi-IN' });
    expect((await pending).title).toBe('Terms of use');
    expect(cached(t)['policy:terms:en-IN:IN'].data.title).toBe('Terms of use');
    expect((await content.policy('terms')).title).toBe('उपयोग की शर्तें');
    expect(Object.keys(cached(t))).toEqual(['policy:terms:en-IN:IN', 'policy:terms:hi-IN:IN']);
  });

  it('pins the locale, market and currency of the key as the headers of the request', async () => {
    const { t, content } = setup({}, false);
    const seen = route('/v1/content/deals', []);
    const pending = content.deals();
    t.store.set('prefs', { locale: 'hi-IN', market: 'AE', currency: 'AED' });
    await pending;
    expect(scopeOf(seen[0].headers)).toEqual(['en-IN', 'IN', 'INR']);
    expect(Object.keys(cached(t))).toEqual(['deals:en-IN:IN:INR']);
    await content.deals();
    expect(scopeOf(seen[1].headers)).toEqual(['hi-IN', 'AE', 'AED']);
    expect(Object.keys(cached(t))).toEqual(['deals:en-IN:IN:INR', 'deals:hi-IN:AE:AED']);
  });

  it('never shares the request of a read sent in another language (slice)', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const english = content.policy('terms');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(1));
    t.store.set('prefs', { locale: 'hi-IN' });
    const hindi = content.policy('terms');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    expect(backend.calls.map((c) => c.headers.get('accept-language'))).toEqual(['en-IN', 'hi-IN']);
    backend.calls[1].respond(POLICY('1', 'शर्तें'));
    backend.calls[0].respond(POLICY('1', 'Terms'));
    expect((await english).title).toBe('Terms');
    expect((await hindi).title).toBe('शर्तें');
    expect(cached(t)['policy:terms:en-IN:IN'].data.title).toBe('Terms');
    expect(cached(t)['policy:terms:hi-IN:IN'].data.title).toBe('शर्तें');
  });

  it('never shares the request of a read sent in another language (response cache)', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const english = content.airlinePolicies('AI');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(1));
    t.store.set('prefs', { locale: 'hi-IN' });
    const hindi = content.airlinePolicies('AI');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    backend.calls[0].respond({ baggage: { summary: 'Seven kilos' } });
    backend.calls[1].respond({ baggage: { summary: 'सात किलो' } });
    expect((await english).baggage.summary).toBe('Seven kilos');
    expect((await hindi).baggage.summary).toBe('सात किलो');
    expect(stored(t)).toEqual({
      'content:airlinePolicies:AI:en-IN': { baggage: { summary: 'Seven kilos' } },
      'content:airlinePolicies:AI:hi-IN': { baggage: { summary: 'सात किलो' } },
    });
  });

  it('still shares one request between identical reads in one scope', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const reads = [content.faq(), content.faq(), content.policy('terms'), content.policy('terms')];
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    backend.calls[0].respond([]);
    backend.calls[1].respond(POLICY('1'));
    await Promise.all(reads);
    expect(backend.calls.map((c) => c.url)).toEqual([
      '/v1/content/faq',
      '/v1/content/policies/terms',
    ]);
    expect(t.http.inflight()).toBe(0);
  });

  it("does not let one caller's abort reject the identical read of another caller", async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const controller = new AbortController();
    const cancelled = rejection(content.banners('checkout', {}, { signal: controller.signal }));
    const kept = content.banners('checkout');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    controller.abort();
    const error = await cancelled;
    expect(error).toBeInstanceOf(AbortError);
    expect(backend.calls.map((c) => c.aborted)).toEqual([true, false]);
    backend.calls[1].respond([{ id: 'b1', title: 'One' }]);
    expect(await kept).toEqual([{ id: 'b1', slot: 'checkout', title: 'One' }]);
    expect(Object.keys(cached(t))).toEqual(['banners:checkout:en-IN:IN']);
  });

  it('gives a read started right after an abort (unmount, then mount) a request that lives', async () => {
    const backend = fakeBackend();
    const { content } = setup({ fetch: backend.fetch }, false);
    const first = new AbortController();
    const second = new AbortController();
    const unmounted = rejection(content.policy('terms', { signal: first.signal }));
    await vi.waitFor(() => expect(backend.calls).toHaveLength(1));
    first.abort();
    // Same tick: the aborted request has not settled yet.
    const mounted = content.policy('terms', { signal: second.signal });
    expect(await unmounted).toBeInstanceOf(AbortError);
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    backend.calls[1].respond(POLICY('1'));
    expect((await mounted).version).toBe('1');
  });

  it("keys a read by the caller's own Accept-Language / X-Market / X-Currency header", async () => {
    const { t, content } = setup();
    const hindi = await content.policy('terms', { headers: { 'accept-language': 'hi' } });
    expect(hindi.title).toBe('उपयोग की शर्तें');
    expect((await content.policy('terms')).title).toBe('Terms of use');
    expect(Object.keys(cached(t))).toEqual(['policy:terms:hi:IN', 'policy:terms:en-IN:IN']);

    const seen = route('/v1/content/deals', []);
    await content.deals({}, { headers: new Headers({ 'X-Market': 'AE', 'X-Currency': 'AED' }) });
    expect(scopeOf(seen[0].headers)).toEqual(['en-IN', 'AE', 'AED']);
    expect(Object.keys(cached(t))).toContain('deals:en-IN:AE:AED');
    // A blank header of the caller names no scope: the one of the client is sent instead.
    await content.deals({}, { headers: { 'accept-language': ' ', 'X-Trace': 'abc' } });
    expect(scopeOf(seen[1].headers)).toEqual(['en-IN', 'IN', 'INR']);
    expect(seen[1].headers.get('x-trace')).toBe('abc');
  });

  it('does not keep an answer invalidate() overtook; the next read gets a request of its own', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const before = content.policy('terms');
    const untouched = content.policy('privacy');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    content.invalidate('policy:terms');
    const after = content.policy('terms');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(3));

    backend.calls[0].respond(POLICY('old'));
    backend.calls[1].respond(POLICY('p1', 'Privacy'));
    // The overtaken read still answers its caller, but only the other one is kept.
    expect((await before).version).toBe('old');
    expect((await untouched).version).toBe('p1');
    expect(Object.keys(cached(t))).toEqual(['policy:privacy:en-IN:IN']);

    backend.calls[2].respond(POLICY('new'));
    expect((await after).version).toBe('new');
    expect(cached(t)['policy:terms:en-IN:IN'].data.version).toBe('new');
    await tick();
    expect(commits(t)).toEqual(['content/policy', 'content/policy']);
  });

  it('invalidate() without a key overtakes every read on its way', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const reads = [content.banners('checkout'), content.deals(), content.policy('terms')];
    await vi.waitFor(() => expect(backend.calls).toHaveLength(3));
    content.invalidate();
    backend.calls[0].respond([{ id: 'b1', title: 'One' }]);
    backend.calls[1].respond([]);
    backend.calls[2].respond(POLICY('1'));
    const [banners, , policy] = await Promise.all(reads);
    expect(banners).toEqual([{ id: 'b1', slot: 'checkout', title: 'One' }]);
    expect(policy.version).toBe('1');
    await tick();
    expect(cached(t)).toEqual({});
    expect(commits(t)).toEqual([]);
  });

  it('drops from the response cache of http an answer invalidate() overtook', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const before = content.airlinePolicies('AI');
    const untouched = content.airlinePolicies('EK');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    content.invalidate('airlinePolicies:AI');
    const after = content.airlinePolicies('AI');
    await vi.waitFor(() => expect(backend.calls).toHaveLength(3));
    backend.calls[0].respond({ baggage: { summary: 'old' } });
    backend.calls[1].respond({ baggage: { summary: 'ek' } });
    expect((await before).baggage.summary).toBe('old');
    await untouched;
    expect(Object.keys(stored(t))).toEqual(['content:airlinePolicies:EK:en-IN']);
    backend.calls[2].respond({ baggage: { summary: 'new' } });
    expect((await after).baggage.summary).toBe('new');
    expect(stored(t)['content:airlinePolicies:AI:en-IN']).toEqual({ baggage: { summary: 'new' } });
  });

  it('does not let a late answer replace the one of a later read (slice)', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const opts = { cache: false, dedupe: false };
    const first = content.policy('terms', opts);
    const second = content.policy('terms', opts);
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    backend.calls[1].respond(POLICY('2'));
    expect((await second).version).toBe('2');
    backend.calls[0].respond(POLICY('1'));
    expect((await first).version).toBe('1');
    expect(cached(t)['policy:terms:en-IN:IN'].data.version).toBe('2');
    await tick();
    expect(commits(t)).toEqual(['content/policy']);
  });

  it('never serves from the response cache a late answer that a later read overtook', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const first = content.airlinePolicies('AI', { dedupe: false });
    const second = content.airlinePolicies('AI', { dedupe: false });
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    backend.calls[1].respond({ baggage: { summary: 'newer' } });
    await second;
    expect(stored(t)['content:airlinePolicies:AI:en-IN']).toEqual({
      baggage: { summary: 'newer' },
    });
    backend.calls[0].respond({ baggage: { summary: 'older' } });
    expect((await first).baggage.summary).toBe('older');
    // http stored the late answer over the newer one: the entry goes, rather than serve it.
    expect(stored(t)).toEqual({});
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('content.destroy', () => {
  it('aborts the requests in flight and keeps a late answer out of the store', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const pending = [content.banners('home_hero'), content.faq(), content.airlinePolicies('AI')];
    const outcomes = Promise.all(pending.map(rejection));
    await vi.waitFor(() => expect(backend.calls).toHaveLength(3));
    expect(t.http.inflight('content')).toBe(3);

    content.destroy();
    const errors = await outcomes;
    for (const error of errors) {
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(backend.calls.every((c) => c.aborted)).toBe(true);
    expect(t.http.inflight()).toBe(0);
    expect(cached(t)).toEqual({});
    expect(commits(t)).toEqual([]);
  });

  it('leaves the requests of other tags alone but never writes after destroy', async () => {
    const backend = fakeBackend();
    const { t, content } = setup({ fetch: backend.fetch }, false);
    const own = content.policy('terms', { tag: 'legal' });
    const other = t.http.get('/v1/places/DEL', { tag: 'places' });
    await vi.waitFor(() => expect(backend.calls).toHaveLength(2));
    content.destroy();
    expect(backend.calls.map((c) => c.aborted)).toEqual([false, false]);
    backend.calls[0].respond({ version: '1', title: 'T', html: '<p>x</p>' });
    backend.calls[1].respond({ code: 'DEL' });
    expect(await own).toEqual({ version: '1', title: 'T', html: '<p>x</p>', updatedAt: null });
    expect((await other).data).toEqual({ code: 'DEL' });
    await tick();
    expect(cached(t)).toEqual({});
    expect(commits(t)).toEqual([]);
  });

  it('is idempotent and leaves no timer and no listener behind', async () => {
    const backend = fakeBackend((call) => ({
      data: call.url.includes('/airlines/') ? { baggage: { summary: '7 kg' } } : [],
    }));
    const t = quiet(createTestContext({ config: INDIA, fetch: backend.fetch }));
    await tick();
    useFakeTimers();
    const listeners = t.events.listenerCount();
    const content = createContentModule(t.ctx);
    live.push({ t, content });
    expect(t.events.listenerCount()).toBe(listeners);
    expect(vi.getTimerCount()).toBe(0);
    await content.banners('home_hero');
    await content.airlinePolicies('AI');
    await content.offers();
    expect(vi.getTimerCount()).toBe(0);
    expect(content.destroy()).toBeUndefined();
    expect(() => content.destroy()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(t.events.listenerCount()).toBe(listeners);
    expect(t.http.inflight()).toBe(0);
    // Reads of the store keep working: what was cached is still served.
    expect(await content.banners('home_hero')).toEqual([]);
    expect(backend.calls).toHaveLength(3);
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('survives an http that cannot abort', () => {
    const { t, content } = setup();
    vi.spyOn(t.http, 'abort').mockImplementation(() => {
      throw new Error('gone');
    });
    expect(() => content.destroy()).not.toThrow();
  });
});
