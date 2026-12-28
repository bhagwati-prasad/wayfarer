// Tests for src/modules/offers.js against the mock offer routes (src/mock/handlers/offers.js) and
// the Amadeus fixtures: every documented function — lookup, details, fare rules, branded fares,
// combine, reprice, availability, selection, previews, deep links — with its happy path, validation,
// problem+json mapping, events, state transitions, the selection expiry timer, access gating and
// destroy() — plus the races and shapes that break a module in production: answers that come back
// out of order or after destroy(), a pick overtaken by another, a slice another script registered,
// wrote or restored, ids and timestamps that must not be taken at face value. The search results
// the module reads are seeded into a `search` slice (docs/README.md §5), both as `SearchSession`
// lists and the way the search module really keeps them; no sibling module is imported.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { http, HttpResponse } from 'msw';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createTestContext } from '../helpers/ctx.js';
import { deepFreeze } from '../../src/utils/object.js';
import * as offersModule from '../../src/modules/offers.js';
import { createHandlers } from '../../src/mock/handlers/offers.js';
import {
  fromFlightOffer,
  fromSearchResponse,
  mergeOneWaySearches,
} from '../../src/adapters/amadeus/search.js';
import {
  AbortError,
  ApiError,
  AuthError,
  NotFoundError,
  OfferExpiredError,
  OfferUnavailableError,
  SearchExpiredError,
  ValidationError,
} from '../../src/errors/index.js';

const { createOffersModule } = offersModule;
const BASE = 'https://api.ota.com';
const PRICING = `${BASE}/v1/shopping/flight-offers/pricing`;
const UPSELL = `${BASE}/v1/shopping/flight-offers/upselling`;
const AVAILABILITY = `${BASE}/v1/shopping/availability/flight-availabilities`;
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));
const amadeus = (name) => fixture(`amadeus/${name}.json`);
const MINUTE = 60_000;
const inMinutes = (n, from = Date.now()) => new Date(from + n * MINUTE).toISOString();

/** @type {Array<() => void>} */
const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
  vi.useRealTimers();
});

/** The `search` slice as the search module keeps it, filled from a converted session. */
function seedSearch(t, session, extra = {}) {
  if (!t.store.hasSlice('search')) {
    t.store.registerSlice('search', {
      initial: {
        status: 'idle',
        sessionId: null,
        params: null,
        offers: { byId: {}, allIds: [] },
        sliceOffers: [],
        expiresAt: null,
        resultMode: 'per_slice',
      },
    });
  }
  t.store.set('search', (s) => ({
    ...s,
    status: 'complete',
    sessionId: session.id,
    params: session.params,
    offers: {
      byId: Object.fromEntries(session.offers.map((o) => [o.id, o])),
      allIds: session.offers.map((o) => o.id),
    },
    sliceOffers: session.sliceOffers ?? [],
    expiresAt: session.meta.expiresAt,
    resultMode: session.resultMode,
    ...extra,
  }));
}

/**
 * A test context with the offers module, the mock offer routes and (unless `search: false`) the
 * round-trip search of `search-roundtrip.json` as session `s1`.
 */
function setup({ search = true, mock = {}, expiresAt, ...options } = {}) {
  server.use(...createHandlers(mock));
  const t = createTestContext(options);
  const offers = createOffersModule(t.ctx);
  const session = fromSearchResponse(amadeus('search-roundtrip'), {
    sessionId: 's1',
    expiresAt: expiresAt ?? inMinutes(20),
  });
  if (search) seedSearch(t, session);
  cleanups.push(() => {
    offers.destroy();
    t.destroy();
  });
  return { t, offers, session, state: () => t.store.get('offers') };
}

/**
 * The `search` slice exactly as `modules/search.js` keeps it: every offer of the session in
 * `offers.byId`, the combined results in `allIds`, offer *ids* per slice, the session `meta`.
 */
function seedSearchAsModule(t, session, extra = {}) {
  const sliceOffers = session.sliceOffers ?? [];
  seedSearch(t, session, {
    offers: {
      byId: Object.fromEntries([...session.offers, ...sliceOffers.flat()].map((o) => [o.id, o])),
      allIds: session.offers.map((o) => o.id),
    },
    sliceOffers: sliceOffers.map((list) => list.map((o) => o.id)),
    meta: session.meta,
    ...extra,
  });
}

/** A promise settled from outside (to hold a mocked answer back). */
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Wait, without letting real time pass, until `count` requests of the module reached the transport. */
async function inflight(t, count, tag = 'offers') {
  for (let i = 0; i < 200 && t.http.inflight(tag) < count; i++) await Promise.resolve();
  expect(t.http.inflight(tag)).toBe(count);
}

/**
 * A transport that holds a request back until the gate `pick(url, headers)` names for it opens,
 * then sends it (to the mock routes). Requests `pick` names no gate for go straight through.
 */
function gated(pick) {
  return async (input, init = {}) => {
    const gate = pick(String(input?.url ?? input), new Headers(init.headers));
    if (gate) await gate.promise;
    return fetch(input, init);
  };
}

/** Add offers to the seeded search results (combined list). */
function addOffers(t, ...list) {
  t.store.set('search', (s) => ({
    ...s,
    offers: {
      byId: { ...s.offers.byId, ...Object.fromEntries(list.map((o) => [o.id, o])) },
      allIds: [...s.offers.allIds, ...list.map((o) => o.id)],
    },
  }));
}

/** Record the requests to `url` and let the mock routes answer them. */
function capture(method, url) {
  const calls = [];
  server.use(
    http[method](url, async ({ request }) => {
      calls.push({
        url: new URL(request.url),
        headers: request.headers,
        body: method === 'post' ? await request.clone().json() : undefined,
      });
    })
  );
  return calls;
}

const requests = (t) => t.emitted('http:request');
const scenario = (name) => ({ headers: { 'X-Mock-Scenario': name } });
const rejection = (promise) =>
  promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e) => e
  );
const thrown = (fn) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected a throw');
};

describe('modules/offers', () => {
  describe('factory', () => {
    it('exports exactly one factory', () => {
      expect(Object.keys(offersModule)).toEqual(['createOffersModule']);
    });

    it('registers the offers slice and returns the documented API', () => {
      const { t, offers, state } = setup({ search: false });
      expect(state()).toEqual({
        selection: { offerId: null, bySlice: {} },
        detailsById: {},
        fareFamiliesById: {},
        repriceById: {},
        byId: {},
      });
      expect(Object.keys(offers).sort()).toEqual(
        [
          'availability',
          'baggageOptions',
          'brandedFares',
          'combine',
          'deselect',
          'destroy',
          'details',
          'emissions',
          'fareRules',
          'fromUrl',
          'get',
          'priceLockOptions',
          'reprice',
          'seatMapPreview',
          'select',
          'selectFareFamily',
          'selected',
          'selection',
          'share',
          'toUrl',
        ].sort()
      );
      for (const name of Object.keys(offers)) {
        expect(t.access.levelOf(`offers.${name}`)).toBe('open');
      }
    });
  });

  describe('get', () => {
    it('resolves an offer of the search results without a request', async () => {
      const { t, offers, session } = setup();
      expect(await offers.get('s1:2')).toBe(session.offers[1]);
      expect(await offers.get('s1:13')).toBe(session.sliceOffers[1][1]);
      expect(requests(t)).toHaveLength(0);
    });

    it('fetches an unknown offer, converts it and keeps it', async () => {
      const { t, offers, state } = setup({
        mock: { now: () => Date.parse('2030-01-01T00:00:00Z') },
      });
      const calls = capture('get', `${BASE}/v1/flights/offers/:id`);
      const offer = await offers.get('s9:5', {}, { headers: { 'X-Test': 'yes' } });
      expect(calls).toHaveLength(1);
      expect(calls[0].url.pathname).toBe('/v1/flights/offers/s9%3A5');
      expect(calls[0].headers.get('x-test')).toBe('yes');
      expect(offer).toMatchObject({
        id: 's9:5',
        owner: { code: 'AI', name: 'AIR INDIA' },
        price: { total: { amount: '123044.40', currency: 'INR' } },
        expiresAt: '2030-01-01T00:30:00Z',
      });
      expect(offer.slices.map((s) => s.id)).toEqual(['s9:5:0', 's9:5:1']);
      expect(offer.raw.id).toBe('5');
      expect(state().byId['s9:5']).toBe(offer);
      expect(t.store.get('search').offers.byId['s9:5']).toBe(offer);
      expect(t.store.get('search').offers.allIds).not.toContain('s9:5');
      expect(await offers.get('s9:5')).toBe(offer);
      expect(requests(t)).toHaveLength(1);
    });

    it('caps the offers it keeps, never dropping a selected one', async () => {
      const { offers, session, state, t } = setup({ search: false });
      const filler = Object.fromEntries(
        Array.from({ length: 200 }, (_, i) => [`x:${i}`, { ...session.offers[0], id: `x:${i}` }])
      );
      t.store.set('offers', (s) => ({ ...s, byId: filler }));
      offers.select('x:0');
      await offers.get('s9:5');
      const kept = Object.keys(state().byId);
      expect(kept).toHaveLength(200);
      expect(kept).toContain('x:0');
      expect(kept).not.toContain('x:1');
      expect(kept[kept.length - 1]).toBe('s9:5');
    });

    it('works without a search slice', async () => {
      const { t, offers, state } = setup({ search: false });
      const offer = await offers.get('s4:2');
      expect(offer.id).toBe('s4:2');
      expect(state().byId['s4:2']).toBe(offer);
      expect(t.store.hasSlice('search')).toBe(false);
    });

    it('accepts an offer the backend already answers in SDK shape', async () => {
      const { offers, session } = setup();
      const ready = { ...session.offers[0], id: 'p1:77', raw: undefined };
      server.use(
        http.get(`${BASE}/v1/flights/offers/:id`, () => HttpResponse.json({ data: ready }))
      );
      expect(await offers.get('p1:77')).toEqual(ready);
    });

    it('rebuilds a combined offer from the parts the backend answers', async () => {
      const { offers } = setup({ search: false });
      const combined = await offers.get('s1:10+13');
      expect(combined.id).toBe('s1:10+13');
      expect(combined.slices).toHaveLength(2);
      expect(combined.raw.map((f) => f.id)).toEqual(['10', '13']);
      expect(combined.price.total).toEqual({ amount: '32017.54', currency: 'INR' });
    });

    it('maps the backend problems', async () => {
      const { offers } = setup();
      const missing = await rejection(offers.get('s1:999'));
      expect(missing).toBeInstanceOf(NotFoundError);
      expect(missing.problem).toMatchObject({ status: 404, code: 'NOT_FOUND' });
      const expired = await rejection(offers.get('s1:2-expired'));
      expect(expired).toBeInstanceOf(OfferExpiredError);
      expect(expired.offerId).toBe('s1:2-expired');
      server.use(http.get(`${BASE}/v1/flights/offers/:id`, () => HttpResponse.json({ data: {} })));
      expect(await rejection(offers.get('s1:777'))).toBeInstanceOf(NotFoundError);
    });

    it('reprices when a fresh offer is asked for', async () => {
      const { offers, session } = setup();
      const calls = capture('post', PRICING);
      const fresh = await offers.get('s1:2', { fresh: true });
      expect(calls).toHaveLength(1);
      expect(fresh.id).toBe('s1:2');
      expect(fresh).not.toBe(session.offers[1]);
      expect(fresh.raw.fareRules).toBeDefined();
    });

    it('rejects a missing id before any request', async () => {
      const { t, offers } = setup();
      for (const bad of [undefined, null, '', '  ', 42]) {
        const error = await rejection(offers.get(bad));
        expect(error).toBeInstanceOf(ValidationError);
        expect(error.issues).toEqual([
          expect.objectContaining({ path: 'offerId', code: 'required' }),
        ]);
      }
      expect(requests(t)).toHaveLength(0);
    });

    it('rejects a dot segment: as a path segment it would address another route', async () => {
      const { t, offers } = setup();
      for (const bad of ['.', '..']) {
        for (const call of [
          () => offers.get(bad),
          () => offers.details(bad),
          () => offers.fareRules(bad),
          () => offers.reprice(bad),
          () => offers.brandedFares(bad),
          () => offers.availability(bad),
          () => offers.seatMapPreview(bad),
          () => offers.baggageOptions(bad),
          () => offers.emissions(bad),
          () => offers.priceLockOptions(bad),
        ]) {
          const error = await rejection(call());
          expect(error).toBeInstanceOf(ValidationError);
          expect(error.issues).toEqual([
            expect.objectContaining({ path: 'offerId', code: 'invalid' }),
          ]);
        }
        const combined = await rejection(offers.combine(['s1:10', bad]));
        expect(combined.issues).toEqual([
          expect.objectContaining({ path: 'sliceOfferIds[1]', code: 'invalid' }),
        ]);
        expect(thrown(() => offers.toUrl(bad))).toBeInstanceOf(ValidationError);
      }
      expect(requests(t)).toHaveLength(0);
    });

    it('keeps the id that was asked for when the backend answers under another one', async () => {
      const { t, offers, session, state } = setup();
      const other = { ...session.offers[0], id: 'p1:78', raw: undefined };
      server.use(
        http.get(`${BASE}/v1/flights/offers/:id`, () => HttpResponse.json({ data: other }))
      );
      const offer = await offers.get('p1:77');
      expect(offer).toEqual({ ...other, id: 'p1:77' });
      expect(Object.keys(state().byId)).toEqual(['p1:77']);
      // The store is keyed by the id asked for: no second request.
      expect(await offers.get('p1:77')).toBe(offer);
      expect(requests(t)).toHaveLength(1);
    });

    it('rebuilds a combination of fan-out slices under the session of each slice', async () => {
      const { offers } = setup({ search: false });
      const out = amadeus('search-oneway-out').data[1];
      const back = amadeus('search-oneway-in').data[1];
      server.use(
        http.get(`${BASE}/v1/flights/offers/:id`, () =>
          HttpResponse.json({ data: [out, back], meta: { sessionId: 's1' } })
        )
      );
      const combined = await offers.get('s1:s1-0:2+s1-1:2');
      expect(combined.id).toBe('s1:s1-0:2+s1-1:2');
      // Both wire offers are "2": only their own scopes keep the slices apart (C-8).
      expect(combined.slices.map((s) => s.id)).toEqual(['s1-0:2:0', 's1-1:2:0']);
      expect(combined.slices.map((s) => s.origin.code)).toEqual(['DEL', 'BOM']);
    });

    it('reads the search slice the way the search module keeps it', async () => {
      const { t, offers } = setup({ search: false });
      const session = mergeOneWaySearches(
        [amadeus('search-oneway-out'), amadeus('search-oneway-in')],
        { sessionId: 's1', expiresAt: inMinutes(20) }
      );
      // Every offer in `byId`, ids (not offers) per slice.
      seedSearchAsModule(t, session);
      expect(t.store.get('search').sliceOffers[0][1]).toBe('s1-0:2');
      expect(await offers.get('s1-0:2')).toBe(session.sliceOffers[0][1]);
      expect(requests(t)).toHaveLength(0);
      offers.select('s1-0:2', { sliceIndex: 0 });
      expect(offers.selection()).toEqual({ bySlice: { 0: 's1-0:2' } });

      // A fan-out slice is scoped under a session of its own: it still expires with the search.
      t.store.set('search', { status: 'expired' });
      const error = thrown(() => offers.select('s1-1:2', { sliceIndex: 1 }));
      expect(error).toBeInstanceOf(SearchExpiredError);
      expect(error.sessionId).toBe('s1');
      expect(offers.selection()).toEqual({ bySlice: { 0: 's1-0:2' } });
    });

    it('knows the slice sessions of a fan-out search (search.meta.sessionIds)', async () => {
      const { t, offers } = setup({ search: false });
      const session = mergeOneWaySearches(
        [amadeus('search-oneway-out'), amadeus('search-oneway-in')],
        { sessionId: 's1', expiresAt: inMinutes(20) }
      );
      seedSearchAsModule(t, session, { meta: { ...session.meta, sessionIds: ['s1-0', 's1-1'] } });
      // The deep link and the events name the search session, not the session of one slice.
      expect(offers.toUrl('s1-0:2', { base: '/r' })).toBe('/r?offer=s1-0%3A2&session=s1');
      offers.select('s1-0:2', { sliceIndex: 0 });
      expect(t.emitted('offer:selected')[0].payload.sessionId).toBe('s1');
      // An offer this module derives from a slice offer is not listed anywhere: its scope tells.
      const derived = { ...session.sliceOffers[1][1], id: 's1-1:u2:1' };
      t.store.set('offers', (s) => ({ ...s, byId: { ...s.byId, [derived.id]: derived } }));
      t.store.set('search', { status: 'expired' });
      expect(thrown(() => offers.select(derived.id, { sliceIndex: 1 }))).toBeInstanceOf(
        SearchExpiredError
      );
    });
  });

  describe('inputs', () => {
    it('never mutates what it is given: stored offers, id lists, options', async () => {
      const { t, offers, state } = setup();
      // Frozen all the way down (raw payloads included): any write throws in strict mode.
      t.store.set('search', (s) => deepFreeze({ ...s }));
      const ids = Object.freeze(['s1:13', 's1:10']);
      const opts = deepFreeze({ headers: { 'X-Test': '1' }, query: { include: 'bags' } });
      const options = Object.freeze({ sliceIndex: 0 });

      offers.select('s1:10', options);
      const combined = await offers.combine(ids, opts);
      expect(ids).toEqual(['s1:13', 's1:10']);
      expect(opts).toEqual({ headers: { 'X-Test': '1' }, query: { include: 'bags' } });
      expect(combined.id).toBe('s1:10+13');

      await offers.reprice('s1:2', opts);
      await offers.fareRules('s1:2', Object.freeze({ full: true }), opts);
      await offers.details('s1:3', opts);
      await offers.availability('s1:2', opts);
      await offers.brandedFares('s1:2', opts);
      // What the module stored itself is not rewritten in place either.
      t.store.set('offers', (s) => deepFreeze({ ...s }));
      t.store.set('search', (s) => deepFreeze({ ...s }));
      await offers.reprice('s1:2', opts);
      await offers.reprice(combined.id, opts);
      await offers.selectFareFamily('s1:2', 'ECOFLEX', opts);
      offers.deselect(Object.freeze({ sliceIndex: 0 }));
      expect(offers.share('s1:2', Object.freeze({ base: '/r' })).url).toContain('offer=s1%3A2');
      expect(state().repriceById[combined.id].offer.id).toBe(combined.id);
      expect(t.emitted('error')).toHaveLength(0);
    });

    it('keeps the slice in memory: nothing of it reaches storage', async () => {
      const { t, offers } = setup();
      offers.select('s1:2');
      await offers.reprice('s1:2');
      await offers.details('s1:2');
      await offers.brandedFares('s1:2');
      await t.store.persist.flush();
      // Whatever the transport keeps there (a device id), no key or value is about an offer.
      const stored = t.storage.keys().map((key) => JSON.stringify([key, t.storage.get(key)]));
      expect(stored.join('\n')).not.toMatch(/offers|selection|s1:2|flightOffer/i);
    });

    it('sends a pricing call once: no retry of its own on a server fault', async () => {
      const { offers } = setup({ config: { retries: 2 } });
      const calls = capture('post', PRICING);
      const fault = await rejection(offers.reprice('s1:2', scenario('error')));
      expect(fault).toMatchObject({ status: 500, retryable: true });
      expect(calls).toHaveLength(1);
      const upsells = capture('post', UPSELL);
      await rejection(offers.brandedFares('s1:2', scenario('error')));
      expect(upsells).toHaveLength(1);
    });

    it('keeps its own tag when the caller passes none', async () => {
      const gate = deferred();
      const { t, offers } = setup({ fetch: gated(() => gate) });
      const pending = rejection(offers.reprice('s1:2', { tag: undefined }));
      await inflight(t, 1);
      offers.destroy();
      expect((await pending).reason).toBe('destroyed');
      gate.resolve();
    });
  });

  describe('the slice as other scripts leave it', () => {
    /** A context whose `offers` slice exists before the module does. */
    function late(initial) {
      server.use(...createHandlers());
      const t = createTestContext();
      t.store.registerSlice('offers', { initial });
      const offers = createOffersModule(t.ctx);
      cleanups.push(() => {
        offers.destroy();
        t.destroy();
      });
      return { t, offers, state: () => t.store.get('offers') };
    }

    it('works on a slice the search module registered first (no byId table)', async () => {
      // What search.selectSliceOffer registers when no offers module has done so.
      const { t, offers, state } = late({
        selection: { offerId: null, bySlice: {} },
        detailsById: {},
        fareFamiliesById: {},
        repriceById: {},
      });
      const offer = await offers.get('s9:5');
      expect(state().byId).toEqual({ 's9:5': offer });
      offers.select('s9:5');
      expect(offers.selected()).toBe(offer);
      const { offer: priced } = await offers.reprice('s9:5');
      expect(state().byId['s9:5']).toBe(priced);
      expect(state().repriceById['s9:5'].offer).toBe(priced);
      expect((await offers.details('s9:5')).id).toBe('s9:5');
      expect(t.emitted('error')).toHaveLength(0);
    });

    it('does not trust a restored snapshot (payments puts one back after a redirect)', async () => {
      const { t, offers, state } = setup({ search: false });
      await offers.get('s9:5');
      t.store.restore({
        slices: {
          offers: {
            selection: { offerId: 42, bySlice: { 0: 's1:10', x: 's1:13', 1: 7, 2: '' } },
            byId: null,
            detailsById: 'x',
            fareFamiliesById: 7,
            repriceById: [],
          },
        },
      });
      expect(offers.selection()).toEqual({ bySlice: { 0: 's1:10' } });
      expect(offers.selected()).toBeNull();
      // Every table is usable again once it is written to.
      const offer = await offers.get('s9:5');
      expect(state().byId).toEqual({ 's9:5': offer });
      expect((await offers.details('s1:3')).id).toBe('s1:3');
      expect((await offers.reprice('s1:2')).offer.id).toBe('s1:2');
      expect(await offers.brandedFares('s1:2')).toHaveLength(3);
      for (const table of ['detailsById', 'fareFamiliesById', 'repriceById']) {
        expect(Object.keys(state()[table]).length, table).toBeGreaterThan(0);
      }

      t.store.restore({ slices: { offers: { selection: null } } });
      expect(offers.selection()).toEqual({ bySlice: {} });
      await offers.get('s1:2');
      offers.select('s1:2');
      expect(state().selection).toEqual({ offerId: 's1:2', bySlice: {} });
      offers.deselect({ sliceIndex: 0 });
      expect(state().selection).toEqual({ offerId: null, bySlice: {} });

      // A list of families that holds anything but families is read for what it has.
      t.store.restore({
        slices: { offers: { fareFamiliesById: { 's1:2': [null, 7, { code: 'GHOST' }] } } },
      });
      const ghost = await rejection(offers.selectFareFamily('s1:2', 'GHOST'));
      expect(ghost).toBeInstanceOf(ValidationError);
      expect(ghost.issues[0]).toMatchObject({
        code: 'unknown_family',
        params: { available: ['GHOST'] },
      });
    });

    it('caps every per-offer table, never dropping what belongs to a selected offer', async () => {
      const { t, offers, state } = setup();
      const keys = Array.from({ length: 200 }, (_, i) => `x:${i}`);
      const filled = (value) => Object.fromEntries(keys.map((key) => [key, value]));
      t.store.set('offers', (s) => ({
        ...s,
        selection: { offerId: 'x:0', bySlice: {} },
        detailsById: filled({ id: 'x' }),
        repriceById: filled({ changed: false }),
        fareFamiliesById: filled([]),
      }));
      await offers.details('s1:3');
      await offers.reprice('s1:2');
      await offers.brandedFares('s1:2');
      for (const table of ['detailsById', 'repriceById', 'fareFamiliesById']) {
        const kept = Object.keys(state()[table]);
        expect(kept, table).toHaveLength(200);
        expect(kept, table).toContain('x:0');
        expect(kept, table).not.toContain('x:1');
        expect(kept, table).toContain('x:2');
      }
      expect(state().detailsById['s1:3']).toBeDefined();
      expect(state().repriceById['s1:2']).toBeDefined();
      expect(state().fareFamiliesById['s1:2']).toHaveLength(3);
    });
  });

  describe('reprice', () => {
    it('re-validates the fare and stores the priced offer', async () => {
      const { t, offers, session, state } = setup();
      t.store.set('search', (s) => ({
        ...s,
        offers: {
          ...s.offers,
          byId: { ...s.offers.byId, 's1:2': { ...session.offers[1], tags: ['cheapest'] } },
        },
      }));
      const calls = capture('post', PRICING);
      const result = await offers.reprice('s1:2');

      expect(calls).toHaveLength(1);
      expect(calls[0].url.searchParams.get('forceClass')).toBe('true');
      expect(calls[0].url.searchParams.has('include')).toBe(false);
      expect(calls[0].headers.has('x-http-method-override')).toBe(false);
      expect(calls[0].body.data).toMatchObject({
        type: 'flight-offers-pricing',
        additionalInformation: { fareRules: true },
      });
      expect(calls[0].body.data.flightOffers).toEqual([session.offers[1].raw]);

      expect(result.changed).toBe(false);
      expect(result.from).toEqual({ amount: '32017.54', currency: 'INR' });
      expect(result.to).toEqual({ amount: '32017.54', currency: 'INR' });
      expect(result.changeReasons).toEqual([]);
      expect(result.offer.id).toBe('s1:2');
      expect(result.offer.slices.map((s) => s.id)).toEqual(['s1:2:0', 's1:2:1']);
      // The priced FlightOffer replaces raw; what pricing cannot tell is carried over.
      expect(result.offer.raw.fareRules.rules.length).toBeGreaterThan(0);
      expect(result.offer.conditions).toMatchObject({ refundable: 'partial', changeable: true });
      expect(result.offer.tags).toEqual(['cheapest']);
      expect(result.offer.expiresAt).toBe(session.offers[1].expiresAt);
      expect(result.warnings).toHaveLength(1);

      expect(state().repriceById['s1:2']).toMatchObject({
        offer: result.offer,
        changed: false,
        at: expect.any(Number),
      });
      expect(state().byId['s1:2']).toBe(result.offer);
      expect(t.store.get('search').offers.byId['s1:2']).toBe(result.offer);
      expect(await offers.get('s1:2')).toBe(result.offer);
      expect(t.emitted('offer:priceChanged')).toHaveLength(0);
    });

    it('reports a price change with from / to and emits offer:priceChanged', async () => {
      const { t, offers, state } = setup();
      await offers.details('s1:2');
      expect(state().detailsById['s1:2']).toBeDefined();

      const result = await offers.reprice('s1:2', scenario('changed'));
      expect(result.changed).toBe(true);
      expect(result.from).toEqual({ amount: '32017.54', currency: 'INR' });
      expect(result.to).toEqual({ amount: '34411.54', currency: 'INR' });
      expect(result.changeReasons).toEqual(
        expect.arrayContaining(['grandTotal', 'travelerTotal', 'class', 'warning'])
      );
      expect(
        result.changes.some((c) => c.reason === 'class' && c.from === 'U' && c.to === 'W')
      ).toBe(true);
      expect(result.offer.price.total.amount).toBe('34411.54');

      const events = t.emitted('offer:priceChanged');
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({
        type: 'offer:priceChanged',
        offerId: 's1:2',
        offer: result.offer,
        from: { amount: '32017.54', currency: 'INR' },
        to: { amount: '34411.54', currency: 'INR' },
      });
      expect(state().repriceById['s1:2'].changed).toBe(true);
      // The details were assembled from the payload that was replaced.
      expect(state().detailsById['s1:2']).toBeUndefined();
      expect(t.emitted('state:change').some((e) => e.payload.action === 'offers/reprice')).toBe(
        true
      );
    });

    it('keeps the offer id when the backend does not echo it', async () => {
      const { offers } = setup();
      // pricing.json numbers the offer "1"; the search called it "2".
      server.use(http.post(PRICING, () => HttpResponse.json(amadeus('pricing'))));
      const result = await offers.reprice('s1:2');
      expect(result.offer.id).toBe('s1:2');
      expect(result.offer.raw.id).toBe('2');
      expect(result.offer.slices[0].segments[0].id).toBe('s1:2:2');
      expect(result.changed).toBe(false);
    });

    it('maps a sell failure to OfferUnavailableError and emits offer:unavailable', async () => {
      const { t, offers, state } = setup();
      const error = await rejection(offers.reprice('s1:2', scenario('sold_out')));
      expect(error).toBeInstanceOf(OfferUnavailableError);
      expect(error).toMatchObject({ offerId: 's1:2', reason: 'sold_out', status: 400 });
      expect(error.problem.errors[0].code).toBe(34651);
      const events = t.emitted('offer:unavailable');
      expect(events).toHaveLength(1);
      expect(events[0].payload).toMatchObject({ offerId: 's1:2', reason: 'sold_out', error });
      expect(state().repriceById).toEqual({});
    });

    it('maps any other rejected pricing to OfferUnavailableError{withdrawn}', async () => {
      const { t, offers } = setup();
      const error = await rejection(offers.reprice('s1:2', scenario('invalid')));
      expect(error).toBeInstanceOf(OfferUnavailableError);
      expect(error).toMatchObject({ offerId: 's1:2', reason: 'withdrawn' });
      expect(error.issues[0].code).toBe(4926);
      expect(error.cause).toBeInstanceOf(ApiError);
      expect(t.emitted('offer:unavailable')).toHaveLength(1);
    });

    it('infers OfferExpiredError locally, before any request', async () => {
      const { t, offers } = setup({ expiresAt: inMinutes(-1) });
      const error = await rejection(offers.reprice('s1:2'));
      expect(error).toBeInstanceOf(OfferExpiredError);
      expect(error.offerId).toBe('s1:2');
      expect(requests(t)).toHaveLength(0);
      expect(t.emitted('offer:expired')[0].payload).toMatchObject({ offerId: 's1:2', error });
    });

    it('maps a backend OFFER_EXPIRED and lets server faults through', async () => {
      const { t, offers } = setup();
      const expired = await rejection(offers.reprice('s1:2', scenario('expired')));
      expect(expired).toBeInstanceOf(OfferExpiredError);
      expect(expired.offerId).toBe('s1:2');
      expect(expired.problem.offerId).toBe('2');
      expect(t.emitted('offer:expired')).toHaveLength(1);

      const fault = await rejection(offers.reprice('s1:2', scenario('error')));
      expect(fault).toBeInstanceOf(ApiError);
      expect(fault).not.toBeInstanceOf(OfferUnavailableError);
      expect(fault).toMatchObject({ status: 500, retryable: true });
      expect(t.emitted('offer:unavailable')).toHaveLength(0);
    });

    it('stores the answer of the latest call when an earlier one comes back after it', async () => {
      const gates = { first: deferred(), second: deferred() };
      const { t, offers, state } = setup({
        fetch: gated((url, headers) =>
          headers.get('x-mock-scenario') === 'changed' ? gates.second : gates.first
        ),
      });
      const first = offers.reprice('s1:2');
      const second = offers.reprice('s1:2', scenario('changed'));
      await inflight(t, 2);

      gates.second.resolve();
      const latest = await second;
      expect(latest.changed).toBe(true);
      expect(state().byId['s1:2']).toBe(latest.offer);

      gates.first.resolve();
      const stale = await first;
      // The earlier call still gets its own answer, but the newer one stays in the store.
      expect(stale).toMatchObject({ changed: false, offer: { id: 's1:2' } });
      expect(stale.offer.price.total.amount).toBe('32017.54');
      expect(state().byId['s1:2']).toBe(latest.offer);
      expect(t.store.get('search').offers.byId['s1:2']).toBe(latest.offer);
      expect(state().repriceById['s1:2']).toMatchObject({ changed: true, offer: latest.offer });
      expect(t.emitted('offer:priceChanged')).toHaveLength(1);
    });

    it('stores each answer when they come back in the order they were asked for', async () => {
      const gates = { first: deferred(), second: deferred(), open: deferred() };
      gates.open.resolve();
      const { t, offers, state } = setup({
        fetch: gated((url, headers) => {
          const name = headers.get('x-mock-scenario');
          return name === 'changed' ? gates.first : name === null ? gates.second : gates.open;
        }),
      });
      const first = offers.reprice('s1:2', scenario('changed'));
      const second = offers.reprice('s1:2');
      await inflight(t, 2);
      gates.first.resolve();
      const dearer = await first;
      expect(state().byId['s1:2']).toBe(dearer.offer);
      gates.second.resolve();
      const latest = await second;
      expect(state().byId['s1:2']).toBe(latest.offer);
      expect(state().repriceById['s1:2'].changed).toBe(false);
      // A failed call never blocks the ones after it.
      await rejection(offers.reprice('s1:2', scenario('sold_out')));
      const again = await offers.reprice('s1:2');
      expect(state().byId['s1:2']).toBe(again.offer);
    });

    it('keeps an id that does not end with the wire id of the offer', async () => {
      const { t, offers, session, state } = setup();
      // A backend-issued id: the adapters would scope the priced offer as "s1:1", another offer.
      addOffers(t, { ...session.offers[0], id: 'off_81f3' });
      const neighbour = t.store.get('search').offers.byId['s1:1'];
      const { offer } = await offers.reprice('off_81f3');
      expect(offer.id).toBe('off_81f3');
      expect(offer.raw.fareRules).toBeDefined();
      expect(Object.keys(state().byId)).toEqual(['off_81f3']);
      expect(Object.keys(state().repriceById)).toEqual(['off_81f3']);
      expect(t.store.get('search').offers.byId['s1:1']).toBe(neighbour);
      expect(await offers.get('off_81f3')).toBe(offer);
    });

    it('adds to the include a caller asks for instead of replacing its own', async () => {
      const { offers } = setup();
      const calls = capture('post', PRICING);
      await offers.fareRules(
        's1:2',
        { full: true },
        { query: { include: 'bags, other-services' } }
      );
      expect(calls[0].url.searchParams.get('include')).toBe(
        'detailed-fare-rules,bags,other-services'
      );
      // Any other parameter of the caller wins (forceClass=false lets the class move, C-21).
      await offers.reprice('s1:2', { query: { forceClass: false, include: 'bags' } });
      expect(calls[1].url.searchParams.get('forceClass')).toBe('false');
      expect(calls[1].url.searchParams.get('include')).toBe('bags');
    });

    it('rejects an offer that carries no provider payload', async () => {
      const { t, offers, session } = setup();
      addOffers(t, { ...session.offers[0], id: 'p1:1', raw: undefined });
      const error = await rejection(offers.reprice('p1:1'));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].code).toBe('raw_missing');
      expect(requests(t)).toHaveLength(0);
      expect(await rejection(offers.reprice())).toBeInstanceOf(ValidationError);
    });
  });

  describe('combine', () => {
    it('prices the slice offers together and synthesises the combined offer', async () => {
      const { t, offers, session, state } = setup();
      const calls = capture('post', PRICING);
      const combined = await offers.combine(['s1:10', 's1:13']);

      // Offer and segment ids are renumbered to be unique within the request (C-3).
      expect(calls).toHaveLength(1);
      expect(calls[0].body.data.flightOffers.map((f) => f.id)).toEqual(['1', '2']);
      expect(calls[0].body.data.flightOffers.map((f) => f.itineraries[0].segments[0].id)).toEqual([
        '1',
        '2',
      ]);
      expect(calls[0].url.searchParams.get('forceClass')).toBe('true');

      expect(combined.id).toBe('s1:10+13');
      expect(combined.slices.map((s) => s.id)).toEqual(['s1:10:0', 's1:13:0']);
      expect(combined.price.total).toEqual({ amount: '32017.54', currency: 'INR' });
      expect(combined.raw.map((f) => f.id)).toEqual(['10', '13']);
      expect(combined.tickets).toHaveLength(2);
      expect(combined.expiresAt).toBe(session.meta.expiresAt);

      expect(state().byId['s1:10+13']).toBe(combined);
      expect(t.store.get('search').offers.byId['s1:10+13']).toBe(combined);
      // The priced parts replace the slice offers, keeping their place in the search.
      expect(state().byId['s1:10']).toMatchObject({
        id: 's1:10',
        sliceIndex: 0,
        combinableWith: ['s1:12', 's1:13', 's1:14'],
      });
      expect(state().byId['s1:10'].raw.fareRules).toBeDefined();
      expect(state().repriceById['s1:10+13']).toMatchObject({ offer: combined, changed: false });
      expect(t.emitted('offer:priceChanged')).toHaveLength(0);
      expect(await offers.get('s1:10+13')).toBe(combined);
    });

    it('describes and upsells a combined offer part by part', async () => {
      const { offers, state } = setup();
      const combined = await offers.combine(['s1:10', 's1:13']);
      const details = await offers.details(combined.id);
      expect(Object.keys(details.amenitiesBySegment)).toEqual(['s1:10:2', 's1:13:11']);
      expect(details.fareRules.summary).toEqual(combined.conditions);
      expect(details.fareRules.penalties).toHaveLength(4);

      // Both slice offers travel in the upsell body; these one-way fares have no families.
      const calls = capture('post', UPSELL);
      expect(await offers.brandedFares(combined.id)).toEqual([]);
      expect(calls[0].body.data.flightOffers.map((f) => f.id)).toEqual(['10', '13']);
      expect(state().fareFamiliesById[combined.id]).toEqual([]);
    });

    it('reprices a combined offer under the same id', async () => {
      const { offers } = setup();
      const combined = await offers.combine(['s1:10', 's1:13']);
      const calls = capture('post', PRICING);
      const result = await offers.reprice(combined.id);
      expect(calls[0].body.data.flightOffers).toHaveLength(2);
      expect(result.offer.id).toBe('s1:10+13');
      expect(result.offer.slices.map((s) => s.id)).toEqual(['s1:10:0', 's1:13:0']);
      expect(result.changed).toBe(false);
      expect(result.to).toEqual({ amount: '32017.54', currency: 'INR' });
    });

    it('announces a price that moved while combining', async () => {
      const { t, offers } = setup();
      const combined = await offers.combine(['s1:10', 's1:13'], scenario('changed'));
      // 2 offers × 4 travelers × 598.50
      expect(combined.price.total.amount).toBe('36805.54');
      const [event] = t.emitted('offer:priceChanged');
      expect(event.payload).toMatchObject({
        offerId: 's1:10+13',
        from: { amount: '32017.54', currency: 'INR' },
        to: { amount: '36805.54', currency: 'INR' },
      });
    });

    it('combines the slice offers of a fan-out search, each under its own session', async () => {
      const { t, offers } = setup({ search: false });
      const session = mergeOneWaySearches(
        [amadeus('search-oneway-out'), amadeus('search-oneway-in')],
        { sessionId: 's1', expiresAt: inMinutes(20) }
      );
      seedSearch(t, session);
      const ids = [session.sliceOffers[0][1].id, session.sliceOffers[1][1].id];
      expect(ids).toEqual(['s1-0:2', 's1-1:2']);
      const combined = await offers.combine(ids);
      expect(combined.id).toBe('s1:s1-0:2+s1-1:2');
      expect(combined.slices.map((s) => s.id)).toEqual(['s1-0:2:0', 's1-1:2:0']);
      const again = await offers.reprice(combined.id);
      expect(again.offer.id).toBe(combined.id);
      expect(again.offer.slices.map((s) => s.id)).toEqual(['s1-0:2:0', 's1-1:2:0']);
      // The pick counts as part of the search even though its parts are scoped differently.
      t.store.set('search', { status: 'expired' });
      expect(thrown(() => offers.select(combined.id))).toBeInstanceOf(SearchExpiredError);
    });

    it('prices a single slice offer as it is', async () => {
      const { offers } = setup();
      const offer = await offers.combine(['s1:10']);
      expect(offer.id).toBe('s1:10');
      expect(offer.raw.fareRules).toBeDefined();
    });

    it('validates the ids before any request', async () => {
      const { t, offers } = setup();
      const cases = [
        [undefined, 'required'],
        [[], 'required'],
        ['s1:10', 'required'],
        [['s1:10', ''], 'required'],
        [['s1:10', 's1:10'], 'duplicate'],
        [['s1:10', 's1:11', 's1:12', 's1:13', 's1:14', 's1:9', 's1:1'], 'too_many'],
        // two offers of the same slice
        [['s1:9', 's1:10'], 'not_combinable'],
        // a whole-trip offer is not a slice offer
        [['s1:2', 's1:13'], 'not_combinable'],
      ];
      for (const [ids, code] of cases) {
        const error = await rejection(offers.combine(ids));
        expect(error, JSON.stringify(ids)).toBeInstanceOf(ValidationError);
        expect(error.issues.map((i) => i.code)).toContain(code);
      }
      expect(requests(t)).toHaveLength(0);
      const combined = await offers.combine(['s1:10', 's1:13']);
      const nested = await rejection(offers.combine([combined.id, 's1:14']));
      expect(nested.issues.map((i) => i.code)).toContain('already_combined');
      expect(requests(t)).toHaveLength(1);
    });

    it('prices the slice offers in trip order, whatever order they were picked in', async () => {
      const { offers } = setup();
      const calls = capture('post', PRICING);
      const combined = await offers.combine(['s1:13', 's1:10']);
      expect(combined.id).toBe('s1:10+13');
      expect(combined.slices.map((s) => s.origin.code)).toEqual(['DEL', 'BOM']);
      expect(
        calls[0].body.data.flightOffers.map((f) => f.itineraries[0].segments[0].departure.iataCode)
      ).toEqual(['DEL', 'BOM']);
    });

    it('maps Amadeus 2668 to a ValidationError (not combinable)', async () => {
      const { t, offers } = setup();
      const error = await rejection(offers.combine(['s1:10', 's1:13'], scenario('not-combinable')));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues).toEqual([
        expect.objectContaining({
          path: 'sliceOfferIds',
          code: 'not_combinable',
          params: { offerIds: ['s1:10', 's1:13'], providerCode: 2668 },
        }),
      ]);
      expect(error.cause).toBeInstanceOf(ApiError);
      expect(t.emitted('offer:unavailable')).toHaveLength(0);
    });

    it('maps any other rejected pricing to OfferUnavailableError', async () => {
      const { t, offers } = setup();
      const error = await rejection(offers.combine(['s1:10', 's1:13'], scenario('sold_out')));
      expect(error).toBeInstanceOf(OfferUnavailableError);
      expect(error.reason).toBe('sold_out');
      expect(t.emitted('offer:unavailable')).toHaveLength(1);
    });
  });

  describe('fareRules', () => {
    it('answers from the rules an offer carries, without a request', async () => {
      const { t, offers } = setup();
      // Offer 5 of the search fixture came with fareRules.
      const rules = await offers.fareRules('s1:5');
      expect(requests(t)).toHaveLength(0);
      expect(rules.summary).toEqual(expect.objectContaining({ changeable: expect.any(Boolean) }));
      expect(Array.isArray(rules.penalties)).toBe(true);
    });

    it('prices the offer when it carries no rules', async () => {
      const { offers } = setup();
      const calls = capture('post', PRICING);
      const rules = await offers.fareRules('s1:2');
      expect(calls).toHaveLength(1);
      expect(calls[0].url.searchParams.has('include')).toBe(false);
      expect(rules.summary).toMatchObject({
        refundable: 'partial',
        changeable: true,
        changePenalty: { amount: '3000.00', currency: 'INR' },
        cancelPenalty: { amount: '3500.00', currency: 'INR' },
      });
      expect(rules.penalties).toEqual([
        {
          type: 'change',
          when: 'before_departure',
          amount: { amount: '3000.00', currency: 'INR' },
        },
        {
          type: 'cancel',
          when: 'before_departure',
          amount: { amount: '3500.00', currency: 'INR' },
        },
      ]);
    });

    it('asks for the detailed fare rules when full', async () => {
      const { offers, state } = setup();
      const calls = capture('post', PRICING);
      const rules = await offers.fareRules('s1:2', { full: true });
      expect(calls[0].url.searchParams.get('include')).toBe('detailed-fare-rules');
      expect(rules.raw.length).toBe(4);
      expect(rules.raw[0]).toMatchObject({
        title: expect.stringContaining('ECONOMY VALUE'),
        text: expect.stringContaining('CANCELLATIONS'),
        fareBasis: 'UU1YXSII',
        segmentId: '2',
        offerId: 's1:2',
      });
      // Reading the rules does not replace the stored offer.
      expect(state().repriceById).toEqual({});
      expect(state().byId).toEqual({});
    });

    it('merges the rules of a combined offer', async () => {
      const { offers } = setup();
      const combined = await offers.combine(['s1:10', 's1:13']);
      const rules = await offers.fareRules(combined.id);
      expect(rules.summary).toEqual(combined.conditions);
      expect(rules.penalties).toHaveLength(4);
    });

    it('uses the OTA route for an offer without provider payload', async () => {
      const { t, offers, session } = setup();
      addOffers(t, { ...session.offers[0], id: 's1:1', raw: undefined });
      const calls = capture('get', `${BASE}/v1/flights/offers/:id/fare-rules`);
      const summary = await offers.fareRules('s1:1');
      expect(summary).toEqual({ ...fixture('offers/fare-rules.json'), raw: [] });
      const full = await offers.fareRules('s1:1', { full: true });
      expect(full).toEqual(fixture('offers/fare-rules.json'));
      expect(calls.map((c) => c.url.search)).toEqual(['', '?full=true']);
    });

    it('maps a pricing failure', async () => {
      const { offers } = setup();
      const error = await rejection(offers.fareRules('s1:2', { full: true }, scenario('sold_out')));
      expect(error).toBeInstanceOf(OfferUnavailableError);
      expect(await rejection(offers.fareRules(''))).toBeInstanceOf(ValidationError);
    });
  });

  describe('details', () => {
    /** Offer 3 (DEL → AMD → BOM, then BOM → DEL) with a few things worth warning about. */
    function awkwardOffer(change) {
      const raw = JSON.parse(JSON.stringify(amadeus('search-roundtrip').data[2]));
      change(raw);
      return fromFlightOffer(raw, {
        sessionId: 's1',
        dictionaries: amadeus('search-roundtrip').dictionaries,
        expiresAt: inMinutes(20),
      });
    }

    it('assembles the details from the offer, caches them and tracks view_item', async () => {
      const { t, offers, session, state } = setup();
      const details = await offers.details('s1:3');
      expect(requests(t)).toHaveLength(0);
      expect(details).toMatchObject({ id: 's1:3', price: session.offers[2].price });
      expect(Object.keys(details.amenitiesBySegment)).toEqual(['s1:3:3', 's1:3:4', 's1:3:11']);
      for (const list of Object.values(details.amenitiesBySegment)) {
        expect(Array.isArray(list)).toBe(true);
      }
      expect(details.amenitiesBySegment['s1:3:3']).toEqual(
        session.offers[2].slices[0].segments[0].amenities ?? []
      );
      expect(details.fareRules).toEqual({
        summary: session.offers[2].conditions,
        penalties: [],
        raw: [],
      });
      expect(details.warnings).toEqual([]);
      expect(state().detailsById['s1:3']).toBe(details);

      expect(await offers.details('s1:3')).toBe(details);
      const views = t.emitted('telemetry:track').filter((e) => e.payload.event === 'view_item');
      expect(views).toHaveLength(2);
      expect(views[0].payload.props).toMatchObject({
        item_list_id: 's1',
        currency: 'INR',
        value: 31188.94,
        items: [{ item_id: 's1:3', item_brand: 'AI', item_name: 'DEL → BOM → DEL' }],
      });
    });

    it('derives the warnings of BACKEND-MAPPING §2.3', async () => {
      const { t, offers } = setup();
      const awkward = awkwardOffer((raw) => {
        raw.id = '31';
        raw.instantTicketingRequired = true;
        raw.paymentCardRequired = true;
        raw.nonHomogeneous = true;
        const [first, second] = raw.itineraries[0].segments;
        first.blacklistedInEU = true;
        first.numberOfStops = 1;
        first.stops = [
          {
            iataCode: 'JAI',
            duration: 'PT40M',
            arrivalAt: '2027-11-20T10:00:00',
            departureAt: '2027-11-20T10:40:00',
          },
        ];
        // Next morning, from another airport.
        second.departure = { iataCode: 'JAI', at: '2027-11-21T07:30:00' };
        second.arrival.at = '2027-11-21T09:00:00';
      });
      const tight = awkwardOffer((raw) => {
        raw.id = '32';
        raw.itineraries[0].segments[1].departure.at = '2027-11-20T11:50:00';
      });
      addOffers(t, awkward, tight);

      expect((await offers.details('s1:31')).warnings).toEqual([
        'airport_change',
        'overnight_layover',
        'long_layover',
        'technical_stop',
        'blacklisted_in_eu',
        'multiple_pnrs',
        'instant_ticketing_required',
        'payment_card_required',
      ]);
      expect((await offers.details('s1:32')).warnings).toEqual(['short_connection']);
    });

    it('takes the layover thresholds from bootstrap.limits', async () => {
      const { t, offers } = setup();
      // 75 minutes in Ahmedabad: fine by default, short for a market that wants 90.
      t.store.set('bootstrap', (s) => ({
        ...s,
        limits: { shortConnectionMinutes: 90, longLayoverMinutes: 60 },
      }));
      expect((await offers.details('s1:3')).warnings).toEqual(['long_layover', 'short_connection']);
    });

    it('uses the rules and provider warnings of a priced offer', async () => {
      const { offers } = setup();
      await offers.reprice('s1:2');
      const details = await offers.details('s1:2');
      expect(details.fareRules.penalties.map((p) => p.type)).toEqual(['change', 'cancel']);
      expect(details.fareRules.raw.length).toBeGreaterThan(0);
      expect(details.providerWarnings).toEqual([expect.objectContaining({ code: 10151 })]);
      expect(details.warnings).toEqual([]);
    });

    it('asks the OTA route to describe an offer without provider payload', async () => {
      const { t, offers, session, state } = setup();
      addOffers(t, { ...session.offers[2], raw: undefined });
      // `own` copies win over the search results, so drop nothing: the raw-less offer is listed.
      const calls = capture('get', `${BASE}/v1/flights/offers/:id/details`);
      const details = await offers.details('s1:3');
      expect(calls).toHaveLength(1);
      expect(details.id).toBe('s1:3');
      expect(details.slices).toEqual(session.offers[2].slices);
      expect(details.amenitiesBySegment['s1:3:3'].map((a) => a.type)).toEqual([
        'wifi',
        'power',
        'meal',
        'seat_pitch',
      ]);
      expect(details.fareRules.summary.refundable).toBe('partial');
      expect(details.onTimePct).toBe(82);
      expect(state().detailsById['s1:3']).toBe(details);
    });

    it('does not keep a description of an offer that was replaced while it was on its way', async () => {
      const gate = deferred();
      const { t, offers, session, state } = setup({ fetch: gated(() => gate) });
      addOffers(t, { ...session.offers[2], raw: undefined });
      const pending = offers.details('s1:3');
      await inflight(t, 1);
      // The search results are refreshed meanwhile: the same id now names another object.
      addOffers(t, { ...session.offers[2], raw: undefined, tags: ['cheapest'] });
      gate.resolve();
      const details = await pending;
      expect(details.id).toBe('s1:3');
      expect(details.tags).toEqual([]);
      expect(state().detailsById).toEqual({});
      // The next call describes the offer that is in the store now, and keeps that.
      const fresh = await offers.details('s1:3');
      expect(fresh.tags).toEqual(['cheapest']);
      expect(state().detailsById['s1:3']).toBe(fresh);
    });

    it('rejects a missing id and an unknown offer', async () => {
      const { offers } = setup();
      expect(await rejection(offers.details(null))).toBeInstanceOf(ValidationError);
      expect(await rejection(offers.details('s1:999'))).toBeInstanceOf(NotFoundError);
    });
  });

  describe('brandedFares', () => {
    it('upsells the raw offer and stores the families and their offers', async () => {
      const { t, offers, session, state } = setup();
      const calls = capture('post', UPSELL);
      const families = await offers.brandedFares('s1:2');

      expect(calls).toHaveLength(1);
      expect(calls[0].body).toEqual({
        data: { type: 'flight-offers-upselling', flightOffers: [session.offers[1].raw] },
      });
      expect(
        families.map((f) => [f.code, f.name, f.tier, f.offerId, f.priceDelta.amount, f.isCurrent])
      ).toEqual([
        ['ECOVALUE', 'ECO VALUE', 1, 's1:u2:1', '0.00', true],
        ['ECOCLASSIC', 'ECO CLASSIC', 2, 's1:u2:2', '7182.00', false],
        ['ECOFLEX', 'ECO FLEX', 3, 's1:u2:3', '16758.00', false],
      ]);
      expect(families[1].features.length).toBeGreaterThan(0);
      expect(state().fareFamiliesById['s1:2']).toBe(families);

      // Each family's offer is a full, priceable offer of its own.
      const flex = await offers.get('s1:u2:3');
      expect(flex).toMatchObject({
        id: 's1:u2:3',
        price: { total: { amount: '48775.54', currency: 'INR' } },
        expiresAt: session.offers[1].expiresAt,
      });
      expect(flex.raw.id).toBe('3');
      expect(state().byId['s1:u2:3']).toBe(flex);
      expect(t.store.get('search').offers.byId['s1:u2:3']).toBe(flex);
      expect(requests(t)).toHaveLength(1);
      const repriced = await offers.reprice('s1:u2:3');
      expect(repriced.offer.id).toBe('s1:u2:3');
      expect(repriced.offer.fareFamily).toMatchObject({ code: 'ECOFLEX', tier: 3 });
    });

    it('answers from the store until a fresh read is asked for', async () => {
      const { t, offers } = setup();
      const first = await offers.brandedFares('s1:2');
      expect(await offers.brandedFares('s1:2')).toBe(first);
      expect(requests(t)).toHaveLength(1);
      const again = await offers.brandedFares('s1:2', { cache: false });
      expect(again).toEqual(first);
      expect(requests(t)).toHaveLength(2);
    });

    it('resolves [] when the offer has no branded fares (39397)', async () => {
      const { t, offers, state } = setup();
      expect(await offers.brandedFares('s1:1')).toEqual([]);
      expect(state().fareFamiliesById['s1:1']).toEqual([]);
      expect(t.emitted('http:error')).toHaveLength(1);
      expect(await offers.brandedFares('s1:1')).toEqual([]);
      expect(requests(t)).toHaveLength(1);
    });

    it('resolves [] without a request for an offer without provider payload', async () => {
      const { t, offers, session } = setup();
      addOffers(t, { ...session.offers[0], id: 'p1:1', raw: undefined });
      expect(await offers.brandedFares('p1:1')).toEqual([]);
      expect(requests(t)).toHaveLength(0);
    });

    it('rejects on any other failure', async () => {
      const { offers, state } = setup();
      const error = await rejection(offers.brandedFares('s1:2', scenario('error')));
      expect(error).toBeInstanceOf(ApiError);
      expect(error.status).toBe(500);
      expect(state().fareFamiliesById).toEqual({});
      expect(await rejection(offers.brandedFares(''))).toBeInstanceOf(ValidationError);
    });
  });

  describe('selectFareFamily', () => {
    it("swaps the selection to the family's offer", async () => {
      const { t, offers } = setup();
      offers.select('s1:2');
      await offers.brandedFares('s1:2');
      const before = t.emitted().length;

      const flex = await offers.selectFareFamily('s1:2', 'ECOFLEX');
      expect(flex.id).toBe('s1:u2:3');
      expect(offers.selection()).toEqual({ offerId: 's1:u2:3', bySlice: {} });
      expect(offers.selected()).toBe(flex);
      const emitted = t
        .emitted()
        .slice(before)
        .filter((e) => e.type.startsWith('offer:'));
      expect(emitted.map((e) => e.type)).toEqual(['offer:fareFamilyChanged', 'offer:selected']);
      expect(emitted[0].payload).toMatchObject({
        offerId: 's1:u2:3',
        previousOfferId: 's1:2',
        baseOfferId: 's1:2',
        family: { code: 'ECOFLEX' },
        offer: flex,
      });

      // Picking a sibling later still goes through the base offer.
      const classic = await offers.selectFareFamily('s1:2', 'ECOCLASSIC');
      expect(classic.id).toBe('s1:u2:2');
      expect(offers.selection().offerId).toBe('s1:u2:2');
      expect(t.emitted('offer:fareFamilyChanged')[1].payload.previousOfferId).toBe('s1:u2:3');
    });

    it('swaps one slice of a combined offer for a per-slice family', async () => {
      const { offers, state } = setup();
      offers.select('s1:10', { sliceIndex: 0 });
      offers.select('s1:13', { sliceIndex: 1 });
      const combined = await offers.combine(['s1:10', 's1:13']);
      offers.select(combined.id);

      // Two families for the outbound, one for the return (ids restart at "1", as Amadeus does).
      const [out, back] = combined.raw;
      const flex = JSON.parse(JSON.stringify(out));
      flex.price.grandTotal = '19587.85';
      flex.price.total = '19587.85';
      for (const tp of flex.travelerPricings) {
        tp.fareDetailsBySegment[0].brandedFare = 'ECOFLEX';
        tp.fareDetailsBySegment[0].brandedFareLabel = 'ECO FLEX';
      }
      server.use(
        http.post(UPSELL, () =>
          HttpResponse.json({
            meta: {
              count: 3,
              oneWayUpselledCombinations: [
                { flightOfferId: '10', upselledFlightOfferIds: ['1', '2'] },
                { flightOfferId: '13', upselledFlightOfferIds: ['3'] },
              ],
            },
            data: [
              { ...out, id: '1' },
              { ...flex, id: '2' },
              { ...back, id: '3' },
            ],
          })
        )
      );
      const families = await offers.brandedFares(combined.id);
      expect(families.map((f) => [f.code, f.sliceIndex])).toEqual([
        ['ECOVALUE', 0],
        ['ECOFLEX', 0],
        ['ECOVALUE', 1],
      ]);
      expect(state().fareFamiliesById['s1:10'].map((f) => f.code)).toEqual(['ECOVALUE', 'ECOFLEX']);
      expect(state().fareFamiliesById['s1:13']).toHaveLength(1);

      const picked = await offers.selectFareFamily(combined.id, 'ECOFLEX');
      expect(picked.price.total.amount).toBe('19587.85');
      expect(offers.selection()).toEqual({ bySlice: { 0: picked.id, 1: 's1:13' } });
      // The same through the slice offer the family belongs to.
      const value = await offers.selectFareFamily('s1:10', 'ECOVALUE');
      expect(offers.selection()).toEqual({ bySlice: { 0: value.id, 1: 's1:13' } });
    });

    it('loads the families when they are not in the store yet', async () => {
      const { t, offers } = setup();
      const classic = await offers.selectFareFamily('s1:2', 'ECOCLASSIC');
      expect(requests(t)).toHaveLength(1);
      expect(classic.fareFamily).toMatchObject({ code: 'ECOCLASSIC', tier: 2 });
      expect(offers.selection().offerId).toBe('s1:u2:2');
    });

    it('rejects an unknown family and a missing code', async () => {
      const { offers } = setup();
      const unknown = await rejection(offers.selectFareFamily('s1:2', 'FIRSTSUITE'));
      expect(unknown).toBeInstanceOf(ValidationError);
      expect(unknown.issues[0]).toMatchObject({
        path: 'familyCode',
        code: 'unknown_family',
        params: { available: ['ECOVALUE', 'ECOCLASSIC', 'ECOFLEX'] },
      });
      const none = await rejection(offers.selectFareFamily('s1:1', 'ECOFLEX'));
      expect(none.issues[0].params.available).toEqual([]);
      const missing = await rejection(offers.selectFareFamily('s1:2'));
      expect(missing.issues[0]).toMatchObject({ path: 'familyCode', code: 'required' });
      expect(offers.selection()).toEqual({ bySlice: {} });
    });

    it('rejects once the search has expired', async () => {
      const { t, offers } = setup();
      await offers.brandedFares('s1:2');
      t.store.set('search', { status: 'expired' });
      expect(await rejection(offers.selectFareFamily('s1:2', 'ECOFLEX'))).toBeInstanceOf(
        SearchExpiredError
      );
      expect(t.emitted('offer:fareFamilyChanged')).toHaveLength(0);
    });

    it('writes the selection before it announces the change', async () => {
      const { t, offers } = setup();
      offers.select('s1:2');
      await offers.brandedFares('s1:2');
      const seen = [];
      t.events.on('offer:fareFamilyChanged', () => seen.push(offers.selection().offerId));
      t.events.on('offer:selected', () => seen.push(offers.selected()?.id));
      await offers.selectFareFamily('s1:2', 'ECOFLEX');
      expect(seen).toEqual(['s1:u2:3', 's1:u2:3']);
      await Promise.resolve();
      expect(t.emitted('state:change').map((e) => e.payload.action)).toContain(
        'offers/selectFareFamily'
      );
    });

    it('gives way to a pick made while the families were loading', async () => {
      const gate = deferred();
      const { t, offers, state } = setup({ fetch: gated(() => gate) });
      const pending = rejection(offers.selectFareFamily('s1:2', 'ECOFLEX'));
      await inflight(t, 1);
      offers.select('s1:3');
      gate.resolve();
      const error = await pending;
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('superseded');
      expect(offers.selection()).toEqual({ offerId: 's1:3', bySlice: {} });
      expect(t.emitted('offer:fareFamilyChanged')).toHaveLength(0);
      expect(t.emitted('offer:selected').map((e) => e.payload.offerId)).toEqual(['s1:3']);
      // What it loaded is kept for the next pick.
      expect(state().fareFamiliesById['s1:2']).toHaveLength(3);
    });

    it('gives way to a selection another script wrote to the slice meanwhile', async () => {
      const gate = deferred();
      const { t, offers } = setup({ fetch: gated(() => gate) });
      const pending = rejection(offers.selectFareFamily('s1:2', 'ECOFLEX'));
      await inflight(t, 1);
      // As search.selectSliceOffer does.
      t.store.set('offers', (s) => ({
        ...s,
        selection: { offerId: null, bySlice: { 0: 's1:10' } },
      }));
      gate.resolve();
      expect((await pending).reason).toBe('superseded');
      expect(offers.selection()).toEqual({ bySlice: { 0: 's1:10' } });
    });

    it('lets the last of two family picks win, whatever order the answers come in', async () => {
      const gates = { flex: deferred(), classic: deferred() };
      const { t, offers } = setup({
        fetch: gated((url, headers) => gates[headers.get('x-pick')]),
      });
      const flex = rejection(
        offers.selectFareFamily('s1:2', 'ECOFLEX', { headers: { 'X-Pick': 'flex' } })
      );
      const classic = offers.selectFareFamily('s1:2', 'ECOCLASSIC', {
        headers: { 'X-Pick': 'classic' },
      });
      await inflight(t, 2);
      gates.flex.resolve();
      expect((await flex).reason).toBe('superseded');
      expect(offers.selection()).toEqual({ bySlice: {} });
      gates.classic.resolve();
      expect((await classic).id).toBe('s1:u2:2');
      expect(offers.selection().offerId).toBe('s1:u2:2');
      expect(t.emitted('offer:fareFamilyChanged')).toHaveLength(1);
    });

    it("asks for the families again when a family's offer left the cache", async () => {
      const { t, offers, state } = setup({ search: false });
      await offers.get('s4:2');
      await offers.brandedFares('s4:2');
      // Without a search slice to mirror them, the upsold offers only live in `offers.byId`.
      t.store.set('offers', (s) => ({ ...s, byId: { 's4:2': s.byId['s4:2'] } }));
      const calls = capture('post', UPSELL);
      const flex = await offers.selectFareFamily('s4:2', 'ECOFLEX');
      expect(calls).toHaveLength(1);
      expect(flex.id).toBe('s4:u2:3');
      expect(state().byId['s4:u2:3']).toBe(flex);
      expect(offers.selection().offerId).toBe('s4:u2:3');
    });
  });

  describe('availability', () => {
    /** A one-way fan-out search: `s1-0:<n>` out, `s1-1:<n>` back. */
    function fanout(t) {
      const session = mergeOneWaySearches(
        [amadeus('search-oneway-out'), amadeus('search-oneway-in')],
        { sessionId: 's1', expiresAt: inMinutes(20) }
      );
      seedSearch(t, session);
      return session;
    }

    it('re-queries the flights of the offer and reads the booked class', async () => {
      const { t, offers } = setup({ search: false });
      fanout(t);
      const calls = capture('post', AVAILABILITY);
      const result = await offers.availability('s1-0:2');
      expect(calls).toHaveLength(1);
      expect(calls[0].body).toMatchObject({
        originDestinations: [
          {
            id: '1',
            originLocationCode: 'DEL',
            destinationLocationCode: 'BOM',
            departureDateTime: { date: '2027-11-20', time: '07:00:00' },
          },
        ],
        sources: ['GDS'],
        searchCriteria: { includeClosedContent: true, class: 'U' },
      });
      expect(calls[0].body.travelers).toHaveLength(4);
      expect(calls[0].body.meta).toBeUndefined();
      // The method override is a facade concern (C-5).
      expect(calls[0].headers.has('x-http-method-override')).toBe(false);
      expect(result).toMatchObject({ available: true, seatsLeft: 3, bookableSeats: 3 });
      expect(result.classes).toEqual([
        expect.objectContaining({ segmentId: 's1-0:2:2', class: 'U', seats: 3, matched: true }),
      ]);
      expect(result.static).toBeUndefined();
    });

    it('checks every slice of a round trip', async () => {
      const { offers } = setup();
      const result = await offers.availability('s1:2');
      expect(result).toMatchObject({ available: true, seatsLeft: 3 });
      expect(result.classes.map((c) => c.matched)).toEqual([true, true]);
    });

    it('raises OfferUnavailableError with the reason of the verdict', async () => {
      const { t, offers } = setup({ search: false });
      fanout(t);
      // SG 8701 is closed (NOT_AVAILABLE) in availability.json.
      const error = await rejection(offers.availability('s1-0:7'));
      expect(error).toBeInstanceOf(OfferUnavailableError);
      expect(error).toMatchObject({ offerId: 's1-0:7', reason: 'sold_out' });
      expect(t.emitted('offer:unavailable')[0].payload).toMatchObject({
        offerId: 's1-0:7',
        reason: 'sold_out',
        error,
      });
    });

    it('reports a class on request as not available without raising', async () => {
      const { t, offers } = setup();
      const raw = JSON.parse(JSON.stringify(amadeus('search-oneway-out').data[1]));
      raw.id = '41';
      for (const tp of raw.travelerPricings) tp.fareDetailsBySegment[0].class = 'S';
      addOffers(t, fromFlightOffer(raw, { sessionId: 's1', expiresAt: inMinutes(20) }));
      const result = await offers.availability('s1:41');
      expect(result).toMatchObject({ available: false, reason: 'on_request' });
      expect(t.emitted('offer:unavailable')).toHaveLength(0);
    });

    it('falls back to the static seat count when the live call fails', async () => {
      const { offers } = setup();
      const result = await offers.availability('s1:2', scenario('error'));
      expect(result).toEqual({
        available: true,
        seatsLeft: 4,
        bookableSeats: 4,
        static: true,
        classes: [],
      });
    });

    it('skips the call for content the API does not serve (NDC)', async () => {
      const { t, offers } = setup();
      const raw = { ...amadeus('search-oneway-out').data[1], id: '51', source: 'NDC' };
      addOffers(t, fromFlightOffer(raw, { sessionId: 's1', expiresAt: inMinutes(20) }));
      const result = await offers.availability('s1:51');
      expect(requests(t)).toHaveLength(0);
      expect(result).toMatchObject({ available: true, static: true, seatsLeft: 4 });
    });

    it('lets an abort through instead of answering statically', async () => {
      const { offers } = setup();
      const controller = new AbortController();
      controller.abort();
      const error = await rejection(offers.availability('s1:2', { signal: controller.signal }));
      expect(error).toBeInstanceOf(AbortError);
      expect(await rejection(offers.availability(''))).toBeInstanceOf(ValidationError);
    });
  });

  describe('select / deselect / selection / selected', () => {
    it('records a whole-trip pick and emits offer:selected (select_item)', async () => {
      const { t, offers, session, state } = setup();
      expect(offers.selection()).toEqual({ bySlice: {} });
      expect(offers.selected()).toBeNull();

      expect(offers.select('s1:2')).toBeUndefined();
      expect(state().selection).toEqual({ offerId: 's1:2', bySlice: {} });
      expect(offers.selection()).toEqual({ offerId: 's1:2', bySlice: {} });
      expect(offers.selected()).toBe(session.offers[1]);

      const [event] = t.emitted('offer:selected');
      expect(event.payload).toMatchObject({
        type: 'offer:selected',
        at: expect.any(Number),
        offerId: 's1:2',
        offer: session.offers[1],
        sessionId: 's1',
      });
      expect(event.payload.sliceIndex).toBeUndefined();
      const tracked = t.emitted('telemetry:track').map((e) => e.payload);
      expect(tracked).toEqual([
        expect.objectContaining({
          event: 'select_item',
          props: expect.objectContaining({ item_list_id: 's1' }),
        }),
      ]);
      // Store notifications are batched per microtask.
      await Promise.resolve();
      expect(t.emitted('state:change').map((e) => e.payload.action)).toContain('offers/select');

      // The returned selection is a copy.
      offers.selection().bySlice[0] = 'x';
      expect(offers.selection().bySlice).toEqual({});
    });

    it('records per-slice picks and keeps them under their combination', async () => {
      const { t, offers } = setup();
      offers.select('s1:10', { sliceIndex: 0 });
      offers.select('s1:13', { sliceIndex: 1 });
      expect(offers.selection()).toEqual({ bySlice: { 0: 's1:10', 1: 's1:13' } });
      expect(offers.selected()).toBeNull();
      expect(t.emitted('offer:selected').map((e) => e.payload.sliceIndex)).toEqual([0, 1]);

      const combined = await offers.combine(['s1:10', 's1:13']);
      offers.select(combined.id);
      expect(offers.selection()).toEqual({
        offerId: 's1:10+13',
        bySlice: { 0: 's1:10', 1: 's1:13' },
      });
      expect(offers.selected()).toBe(combined);

      // Changing a slice invalidates the combination…
      offers.select('s1:14', { sliceIndex: 1 });
      expect(offers.selection()).toEqual({ bySlice: { 0: 's1:10', 1: 's1:14' } });
      // …and a whole-trip offer that is not their combination drops the slice picks.
      offers.select('s1:2');
      expect(offers.selection()).toEqual({ offerId: 's1:2', bySlice: {} });
    });

    it('validates the pick', () => {
      const { t, offers } = setup();
      const unknown = thrown(() => offers.select('s1:999'));
      expect(unknown).toBeInstanceOf(ValidationError);
      expect(unknown.issues[0].code).toBe('unknown_offer');
      expect(thrown(() => offers.select()).issues[0].code).toBe('required');
      for (const bad of [-1, 1.5, '0', NaN]) {
        const error = thrown(() => offers.select('s1:10', { sliceIndex: bad }));
        expect(error).toBeInstanceOf(ValidationError);
        expect(error.issues[0].path).toBe('sliceIndex');
      }
      const mismatch = thrown(() => offers.select('s1:10', { sliceIndex: 1 }));
      expect(mismatch.issues[0]).toMatchObject({
        code: 'slice_mismatch',
        params: { expected: 0, actual: 1 },
      });
      expect(thrown(() => offers.deselect({ sliceIndex: -2 }))).toBeInstanceOf(ValidationError);
      expect(offers.selection()).toEqual({ bySlice: {} });
      expect(t.emitted('offer:selected')).toHaveLength(0);
    });

    it('throws SearchExpiredError once the session has expired', async () => {
      const { t, offers } = setup();
      t.store.set('search', { status: 'expired' });
      const error = thrown(() => offers.select('s1:2'));
      expect(error).toBeInstanceOf(SearchExpiredError);
      expect(error.sessionId).toBe('s1');
      expect(offers.selection()).toEqual({ bySlice: {} });

      t.store.set('search', { status: 'complete', expiresAt: inMinutes(-1) });
      expect(thrown(() => offers.select('s1:2', {}))).toBeInstanceOf(SearchExpiredError);

      // An offer of another session answers for itself.
      t.store.set('search', { expiresAt: inMinutes(20) });
      const other = await offers.get('s7:3');
      t.store.set('offers', (s) => ({
        ...s,
        byId: { ...s.byId, 's7:3': { ...other, expiresAt: inMinutes(-5) } },
      }));
      const stale = thrown(() => offers.select('s7:3'));
      expect(stale).toBeInstanceOf(SearchExpiredError);
      expect(stale.sessionId).toBe('s7');
      expect(t.emitted('offer:selected')).toHaveLength(0);
    });

    it('never reads an expiry without a UTC offset in the zone of the host', async () => {
      const { t, offers, session } = setup();
      const wallClock = (hoursAgo) =>
        new Date(Date.now() - hoursAgo * 60 * MINUTE).toISOString().slice(0, 19);
      addOffers(
        t,
        // Six hours ago on some wall clock: not over in every zone yet (UTC−12 is the last one).
        { ...session.offers[0], id: 's1:95', expiresAt: wallClock(6) },
        { ...session.offers[0], id: 's1:96', expiresAt: wallClock(13) }
      );
      expect(() => offers.select('s1:95')).not.toThrow();
      expect((await offers.reprice('s1:95')).offer.id).toBe('s1:95');
      expect(thrown(() => offers.select('s1:96'))).toBeInstanceOf(SearchExpiredError);
      expect(await rejection(offers.reprice('s1:96'))).toBeInstanceOf(OfferExpiredError);
      // With an offset the instant is exact.
      addOffers(t, {
        ...session.offers[0],
        id: 's1:97',
        expiresAt: new Date(Date.now() - 1000 + 330 * MINUTE).toISOString().replace('Z', '+05:30'),
      });
      expect(thrown(() => offers.select('s1:97'))).toBeInstanceOf(SearchExpiredError);
    });

    it('clears the selection and emits offer:deselected', () => {
      const { t, offers } = setup();
      offers.deselect();
      expect(t.emitted('offer:deselected')).toHaveLength(0);

      offers.select('s1:2');
      offers.deselect();
      expect(offers.selection()).toEqual({ bySlice: {} });
      expect(offers.selected()).toBeNull();
      expect(t.emitted('offer:deselected')[0].payload).toMatchObject({
        offerId: 's1:2',
        bySlice: {},
      });
      offers.deselect();
      expect(t.emitted('offer:deselected')).toHaveLength(1);
    });

    it('clears a slice together with the later ones', async () => {
      const { t, offers } = setup({ search: false });
      const session = fromSearchResponse(amadeus('search-multicity'), {
        sessionId: 'm1',
        expiresAt: inMinutes(20),
      });
      seedSearch(t, session);
      const picks = session.sliceOffers.map((list) => list[0].id);
      picks.forEach((id, sliceIndex) => offers.select(id, { sliceIndex }));
      expect(offers.selection().bySlice).toEqual({ 0: picks[0], 1: picks[1], 2: picks[2] });

      offers.deselect({ sliceIndex: 1 });
      expect(offers.selection()).toEqual({ bySlice: { 0: picks[0] } });
      expect(t.emitted('offer:deselected')[0].payload).toMatchObject({
        sliceIndex: 1,
        offerId: picks[1],
        offerIds: [picks[1], picks[2]],
      });
      offers.deselect({ sliceIndex: 2 });
      expect(t.emitted('offer:deselected')).toHaveLength(1);
    });
  });

  describe('selection expiry timer', () => {
    const NOW = Date.parse('2027-06-01T10:00:00Z');

    function timed(expiries = {}) {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const context = setup({ expiresAt: inMinutes(10, NOW) });
      for (const [id, minutes] of Object.entries(expiries)) {
        const offer = context.t.store.get('search').offers.byId[id];
        context.t.store.set('search', (s) => ({
          ...s,
          offers: {
            ...s.offers,
            byId: { ...s.offers.byId, [id]: { ...offer, expiresAt: inMinutes(minutes, NOW) } },
          },
        }));
      }
      return context;
    }

    it('emits offer:expired when the selected offer runs out', () => {
      const { t, offers } = timed();
      expect(vi.getTimerCount()).toBe(0);
      offers.select('s1:2');
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10 * MINUTE - 1);
      expect(t.emitted('offer:expired')).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(t.emitted('offer:expired').map((e) => e.payload)).toEqual([
        expect.objectContaining({
          type: 'offer:expired',
          offerId: 's1:2',
          sessionId: 's1',
          expiresAt: inMinutes(10, NOW),
        }),
      ]);
      // Announced once; the pick itself stays.
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60 * MINUTE);
      expect(t.emitted('offer:expired')).toHaveLength(1);
      expect(offers.selection().offerId).toBe('s1:2');
    });

    it('follows the selection: one timer, re-armed on every change', () => {
      const { t, offers } = timed({ 's1:1': 5, 's1:3': 30 });
      offers.select('s1:1');
      offers.select('s1:3');
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(6 * MINUTE);
      expect(t.emitted('offer:expired')).toHaveLength(0);
      offers.deselect();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60 * MINUTE);
      expect(t.emitted('offer:expired')).toHaveLength(0);
    });

    it('announces each slice pick as it expires', () => {
      const { t, offers } = timed();
      const { sliceOffers } = t.store.get('search');
      t.store.set('search', (s) => ({
        ...s,
        sliceOffers: [
          sliceOffers[0].map((o) => ({ ...o, expiresAt: inMinutes(5, NOW) })),
          sliceOffers[1].map((o) => ({ ...o, expiresAt: inMinutes(8, NOW) })),
        ],
      }));
      offers.select('s1:10', { sliceIndex: 0 });
      offers.select('s1:13', { sliceIndex: 1 });
      vi.advanceTimersByTime(5 * MINUTE);
      expect(t.emitted('offer:expired').map((e) => e.payload.offerId)).toEqual(['s1:10']);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(3 * MINUTE);
      expect(t.emitted('offer:expired').map((e) => e.payload.offerId)).toEqual(['s1:10', 's1:13']);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('waits in steps for an expiry further away than a timer can hold', () => {
      const days = 40;
      const { t, offers } = timed({ 's1:1': days * 24 * 60 });
      offers.select('s1:1');
      vi.advanceTimersByTime(2147483647);
      expect(t.emitted('offer:expired')).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(days * 24 * 60 * MINUTE - 2147483647);
      expect(t.emitted('offer:expired')).toHaveLength(1);
    });

    it('arms no timer for an offer without an expiry', () => {
      const { t, offers } = timed();
      const offer = t.store.get('search').offers.byId['s1:1'];
      addOffers(t, { ...offer, id: 's1:91', expiresAt: '' });
      offers.select('s1:91');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('follows a selection another script writes to the slice', async () => {
      const { t } = timed();
      // As search.selectSliceOffer does once the combination is priced.
      t.store.set('offers', (s) => ({ ...s, selection: { offerId: 's1:2', bySlice: {} } }), {
        action: 'search/combined',
      });
      expect(vi.getTimerCount()).toBe(0);
      // Store notifications are batched per microtask.
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10 * MINUTE);
      expect(t.emitted('offer:expired').map((e) => e.payload.offerId)).toEqual(['s1:2']);
      expect(vi.getTimerCount()).toBe(0);

      // A cleared selection has nothing left to watch.
      t.store.set('offers', (s) => ({ ...s, selection: { offerId: null, bySlice: {} } }));
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('follows a selection restored from a snapshot, also one made before the module', async () => {
      const { t } = timed({ 's1:1': 5 });
      t.store.restore({ slices: { offers: { selection: { offerId: 's1:1', bySlice: {} } } } });
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(5 * MINUTE);
      expect(t.emitted('offer:expired').map((e) => e.payload.offerId)).toEqual(['s1:1']);

      // The slice already holds a selection when the module is created.
      const late = createTestContext();
      seedSearch(
        late,
        fromSearchResponse(amadeus('search-roundtrip'), {
          sessionId: 's1',
          expiresAt: inMinutes(10, NOW + 5 * MINUTE),
        })
      );
      late.store.restore({ slices: { offers: { selection: { offerId: 's1:2', bySlice: {} } } } });
      const offers = createOffersModule(late.ctx);
      cleanups.push(() => {
        offers.destroy();
        late.destroy();
      });
      expect(offers.selection()).toEqual({ offerId: 's1:2', bySlice: {} });
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(10 * MINUTE);
      expect(late.emitted('offer:expired').map((e) => e.payload.offerId)).toEqual(['s1:2']);
      offers.destroy();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('re-arms on the new expiry when the selected offer is priced again', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      // The pricing answer shortens the validity from ten minutes to two.
      const priced = { ...amadeus('pricing'), meta: { expiresAt: inMinutes(2, NOW) } };
      const { t, offers } = setup({
        expiresAt: inMinutes(10, NOW),
        fetch: async () =>
          new Response(JSON.stringify(priced), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      });
      offers.select('s1:2');
      const { offer } = await offers.reprice('s1:2');
      expect(offer.expiresAt).toBe(inMinutes(2, NOW));
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(2 * MINUTE - 1);
      expect(t.emitted('offer:expired')).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(t.emitted('offer:expired').map((e) => e.payload)).toEqual([
        expect.objectContaining({ offerId: 's1:2', expiresAt: inMinutes(2, NOW) }),
      ]);
    });

    it('destroy() clears the timer and silences the module', () => {
      const { t, offers } = timed();
      offers.select('s1:2');
      expect(vi.getTimerCount()).toBe(1);
      offers.destroy();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60 * MINUTE);
      expect(t.emitted('offer:expired')).toHaveLength(0);
      offers.destroy();
      t.destroy();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('destroy', () => {
    it('aborts the requests in flight', async () => {
      // A transport that only settles when its signal aborts.
      const started = [];
      const hanging = (input, init) =>
        new Promise((_, reject) => {
          started.push(String(input?.url ?? input));
          init.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
          );
        });
      const { t, offers, state } = setup({ fetch: hanging });
      const pending = rejection(offers.reprice('s1:2'));
      // Let the request reach the transport without letting real time pass.
      for (let i = 0; i < 50 && started.length === 0; i++) await Promise.resolve();
      expect(started).toEqual([PRICING + '?forceClass=true']);
      expect(t.http.inflight('offers')).toBe(1);
      offers.destroy();
      const error = await pending;
      expect(error).toBeInstanceOf(AbortError);
      expect(t.http.inflight('offers')).toBe(0);
      expect(state().repriceById).toEqual({});
      expect(t.emitted('offer:unavailable')).toHaveLength(0);
    });

    it('does not apply an answer that arrives after it', async () => {
      // A request under the caller's own tag is not aborted with the module's.
      const gate = deferred();
      const { t, offers, state } = setup({ fetch: gated(() => gate) });
      const pricing = rejection(offers.reprice('s1:2', { tag: 'mine', ...scenario('changed') }));
      const families = rejection(offers.selectFareFamily('s1:2', 'ECOFLEX', { tag: 'mine' }));
      const lookup = rejection(offers.get('s9:5', {}, { tag: 'mine' }));
      await inflight(t, 3, 'mine');
      offers.destroy();
      expect(t.http.inflight('mine')).toBe(3);
      gate.resolve();
      for (const error of [await pricing, await families, await lookup]) {
        expect(error).toBeInstanceOf(AbortError);
        expect(error.reason).toBe('destroyed');
      }
      expect(state()).toEqual({
        selection: { offerId: null, bySlice: {} },
        detailsById: {},
        fareFamiliesById: {},
        repriceById: {},
        byId: {},
      });
      expect(t.store.get('search').offers.byId['s9:5']).toBeUndefined();
      expect(t.emitted().filter((e) => e.type.startsWith('offer:'))).toEqual([]);
      // Only the transport reports (`http_request`): nothing is viewed or selected any more.
      expect(
        t.emitted('telemetry:track').filter((e) => e.payload.event !== 'http_request')
      ).toEqual([]);
    });

    it('refuses new work afterwards, but still answers reads', async () => {
      const { t, offers, state } = setup();
      offers.select('s1:2');
      await offers.details('s1:2');
      offers.destroy();
      const before = t.emitted().length;
      for (const call of [
        () => offers.get('s9:5'),
        () => offers.details('s1:3'),
        () => offers.fareRules('s1:2'),
        () => offers.brandedFares('s1:2'),
        () => offers.selectFareFamily('s1:2', 'ECOFLEX'),
        () => offers.combine(['s1:10', 's1:13']),
        () => offers.reprice('s1:2'),
        () => offers.availability('s1:2'),
        () => offers.seatMapPreview('s1:2'),
        () => offers.baggageOptions('s1:2'),
        () => offers.emissions('s1:2'),
        () => offers.priceLockOptions('s1:2'),
      ]) {
        const error = await rejection(call());
        expect(error).toBeInstanceOf(AbortError);
        expect(error.reason).toBe('destroyed');
      }
      expect(thrown(() => offers.select('s1:3'))).toBeInstanceOf(AbortError);
      expect(thrown(() => offers.deselect())).toBeInstanceOf(AbortError);
      expect(requests(t)).toHaveLength(0);
      expect(t.emitted()).toHaveLength(before);
      expect(state().selection).toEqual({ offerId: 's1:2', bySlice: {} });
      // Reads keep working: nothing is written, sent or emitted for them.
      expect(offers.selection()).toEqual({ offerId: 's1:2', bySlice: {} });
      expect(offers.selected().id).toBe('s1:2');
      expect((await offers.details('s1:2')).id).toBe('s1:2');
      expect(offers.toUrl('s1:2', { base: '/r' })).toBe('/r?offer=s1%3A2&session=s1');
      expect(offers.fromUrl('/r?offer=s1%3A2')).toEqual({ sessionId: 's1', offerId: 's1:2' });
      expect(t.emitted()).toHaveLength(before);
    });

    it('stops following the slice', async () => {
      vi.useFakeTimers();
      const { t, offers } = setup();
      offers.destroy();
      t.store.set('offers', (s) => ({ ...s, selection: { offerId: 's1:2', bySlice: {} } }));
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('is not gated and can run twice', () => {
      const { t, offers } = setup({ config: { access: { rules: { 'offers.*': 'auth' } } } });
      expect(() => {
        offers.destroy();
        offers.destroy();
      }).not.toThrow();
      expect(t.emitted('auth:required')).toHaveLength(0);
    });
  });

  describe('pre-cart previews', () => {
    it('reads seat maps, bag prices, price-lock options and emissions', async () => {
      const { offers } = setup();
      const calls = capture('get', `${BASE}/v1/flights/offers/:id/seatmaps`);
      const maps = await offers.seatMapPreview('s1:2', { headers: { 'X-Test': '1' } });
      expect(calls[0].url.pathname).toBe('/v1/flights/offers/s1%3A2/seatmaps');
      expect(calls[0].headers.get('x-test')).toBe('1');
      expect(maps.map((m) => m.segmentId)).toEqual(['s1:2:2', 's1:2:11']);
      expect(maps[0].cabins[0].rows[0].seats[0]).toMatchObject({ number: '10A', available: true });

      expect(await offers.baggageOptions('s1:2')).toEqual(fixture('offers/baggage.json'));
      expect(await offers.priceLockOptions('s1:2')).toEqual(fixture('offers/price-lock.json'));
      expect(await offers.emissions('s1:2')).toEqual({ kg: 190, vsTypicalPct: -8 });
    });

    it('addresses a combined offer by its id', async () => {
      const { offers } = setup();
      const combined = await offers.combine(['s1:10', 's1:13']);
      const calls = capture('get', `${BASE}/v1/flights/offers/:id/seatmaps`);
      const maps = await offers.seatMapPreview(combined.id);
      expect(calls[0].url.pathname).toBe('/v1/flights/offers/s1%3A10%2B13/seatmaps');
      expect(maps).toHaveLength(2);
    });

    it('tolerates an answer that is not a list', async () => {
      const { offers } = setup();
      server.use(
        http.get(`${BASE}/v1/flights/offers/:id/baggage`, () => HttpResponse.json({ data: null })),
        http.get(`${BASE}/v1/flights/offers/:id/price-lock`, () => HttpResponse.json({ data: {} })),
        http.get(`${BASE}/v1/flights/offers/:id/seatmaps`, () => HttpResponse.json({ data: 'x' }))
      );
      expect(await offers.baggageOptions('s1:2')).toEqual([]);
      expect(await offers.priceLockOptions('s1:2')).toEqual([]);
      expect(await offers.seatMapPreview('s1:2')).toEqual([]);
    });

    it('falls back to the estimate of the offer when the backend has no emissions', async () => {
      const { t, offers, session } = setup();
      addOffers(t, { ...session.offers[1], id: 's1:999' });
      expect(await offers.emissions('s1:999')).toEqual({ kg: session.offers[1].emissionsKg });
      expect(session.offers[1].emissionsKg).toBe(190);
      // Nothing to fall back to: the backend's answer stands.
      expect(await rejection(offers.emissions('s1:998'))).toBeInstanceOf(NotFoundError);
      server.use(
        http.get(`${BASE}/v1/flights/offers/:id/emissions`, () => HttpResponse.json({ data: {} }))
      );
      expect(await offers.emissions('s1:2')).toEqual({ kg: 190 });
    });

    it('prices the offer for its bags when the backend has no bag route', async () => {
      const { t, offers, session, state } = setup();
      // An Amadeus-only facade: no OTA route, the bags are in `included.bags` of a pricing answer.
      server.use(
        http.get(`${BASE}/v1/flights/offers/:id/baggage`, () =>
          HttpResponse.json(
            { type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND' },
            { status: 404, headers: { 'Content-Type': 'application/problem+json' } }
          )
        )
      );
      const calls = capture('post', PRICING);
      const bags = await offers.baggageOptions('s1:2');
      expect(calls).toHaveLength(1);
      expect(calls[0].url.searchParams.get('include')).toBe('bags');
      expect(calls[0].body.data.flightOffers).toEqual([session.offers[1].raw]);
      const wire = amadeus('pricing').included.bags;
      expect(bags.map((b) => [b.id, b.type, b.price])).toEqual(
        Object.entries(wire).map(([id, bag]) => [
          id,
          'baggage',
          { amount: bag.price.amount, currency: bag.price.currencyCode },
        ])
      );
      for (const bag of bags) {
        expect(bag).toMatchObject({ label: expect.any(String), scope: expect.any(String) });
      }
      // Asking for bag prices replaces nothing in the store.
      expect(state().byId).toEqual({});
      expect(state().repriceById).toEqual({});

      // Nothing to price from: the answer of the backend stands.
      addOffers(t, { ...session.offers[0], id: 'p1:1', raw: undefined });
      expect(await rejection(offers.baggageOptions('p1:1'))).toBeInstanceOf(NotFoundError);
      expect(await rejection(offers.baggageOptions('s1:999'))).toBeInstanceOf(NotFoundError);
      expect(calls).toHaveLength(1);
      // A failure of the pricing call is the offer's, as for the fare rules.
      const error = await rejection(offers.baggageOptions('s1:2', scenario('sold_out')));
      expect(error).toBeInstanceOf(OfferUnavailableError);
    });

    it('validates the id and maps the backend problems', async () => {
      const { t, offers } = setup();
      for (const fn of ['seatMapPreview', 'baggageOptions', 'emissions', 'priceLockOptions']) {
        const invalid = await rejection(offers[fn](''));
        expect(invalid, fn).toBeInstanceOf(ValidationError);
        expect(await rejection(offers[fn]('s1:2-expired')), fn).toBeInstanceOf(OfferExpiredError);
      }
      expect(await rejection(offers.baggageOptions('s1:2-missing'))).toBeInstanceOf(NotFoundError);
      expect(requests(t)).toHaveLength(5);
    });
  });

  describe('share / toUrl / fromUrl', () => {
    it('builds a deep link that embeds the session and the offer', () => {
      const { offers } = setup();
      const url = offers.toUrl('s1:2', { base: 'https://ota.example/flights/results?lang=en#top' });
      expect(url).toBe('https://ota.example/flights/results?lang=en&offer=s1%3A2&session=s1#top');
      expect(offers.fromUrl(url)).toEqual({ sessionId: 's1', offerId: 's1:2' });
      // Outside a browser and without a base the link is a bare query.
      expect(offers.toUrl('s1:u2:3')).toBe('?offer=s1%3Au2%3A3&session=s1');
      expect(offers.fromUrl('?offer=s1%3Au2%3A3&session=s1')).toEqual({
        sessionId: 's1',
        offerId: 's1:u2:3',
      });
    });

    it('builds on the search deep link when the search module offers one', () => {
      const toUrl = vi.fn(
        (params, options) => `${options.base ?? 'https://ota.example/s'}?q=DEL-BOM`
      );
      const { offers } = setup({ modules: { search: { toUrl } } });
      expect(offers.toUrl('s1:2')).toBe('https://ota.example/s?q=DEL-BOM&offer=s1%3A2&session=s1');
      expect(offers.toUrl('s1:2', { base: 'https://b.example/x' })).toBe(
        'https://b.example/x?q=DEL-BOM&offer=s1%3A2&session=s1'
      );
      expect(toUrl).toHaveBeenLastCalledWith(undefined, { base: 'https://b.example/x' });
      // An offer of another session has no search link to build on.
      expect(offers.toUrl('s7:1', { base: 'https://b.example/x' })).toBe(
        'https://b.example/x?offer=s7%3A1&session=s7'
      );
    });

    it('still links the offer when the search module cannot build its link', () => {
      const { offers } = setup({
        modules: {
          search: {
            toUrl: () => {
              throw new ValidationError('no search to link');
            },
          },
        },
      });
      expect(offers.toUrl('s1:2', { base: '/results' })).toBe('/results?offer=s1%3A2&session=s1');
    });

    it('reads a deep link back', () => {
      const { offers } = setup();
      expect(offers.fromUrl('https://ota.example/#/results?offer=s1%3A2')).toEqual({
        sessionId: 's1',
        offerId: 's1:2',
      });
      expect(offers.fromUrl('https://ota.example/r?offer=abc')).toEqual({
        sessionId: undefined,
        offerId: 'abc',
      });
      expect(offers.fromUrl('/r?offer=urn%3As%3A7%3A1&session=urn%3As%3A7')).toEqual({
        sessionId: 'urn:s:7',
        offerId: 'urn:s:7:1',
      });
      expect(offers.fromUrl(new URL('https://ota.example/r?offer=s1%3A2&session=s1'))).toEqual({
        sessionId: 's1',
        offerId: 's1:2',
      });
      expect(offers.fromUrl('https://ota.example/results?from=DEL')).toBeNull();
      expect(offers.fromUrl('')).toBeNull();
      // No page to read outside a browser.
      expect(offers.fromUrl()).toBeNull();
    });

    it('shares a link with a one-line description', () => {
      const { offers } = setup({ config: { locale: 'en-IN' } });
      const shared = offers.share('s1:2', { base: 'https://ota.example/r' });
      expect(shared.url).toBe('https://ota.example/r?offer=s1%3A2&session=s1');
      const parts = shared.text.split(' · ');
      expect(parts).toHaveLength(4);
      expect(parts[0]).toBe('DEL → BOM → DEL');
      expect(parts[1]).toMatch(/20.*2027.*27.*2027/);
      expect(parts[2]).toBe('AIR INDIA');
      expect(parts[3]).toMatch(/32,017\.54/);
      expect(offers.share('s9:1')).toEqual({ url: '?offer=s9%3A1&session=s9', text: '' });
    });

    it('validates the id', () => {
      const { offers } = setup();
      expect(thrown(() => offers.toUrl(''))).toBeInstanceOf(ValidationError);
      expect(thrown(() => offers.share(undefined))).toBeInstanceOf(ValidationError);
    });
  });

  describe('access gating', () => {
    it('is open by default: an anonymous caller needs no session', async () => {
      const { t, offers } = setup();
      offers.select('s1:2');
      await offers.reprice('s1:2');
      expect(t.auth.isAuthenticated()).toBe(false);
      expect(t.auth.isGuest()).toBe(false);
      expect(t.emitted('auth:required')).toHaveLength(0);
    });

    it("rejects an anonymous caller of an 'auth' function before any request", async () => {
      const { t, offers } = setup({
        config: { access: { rules: { 'offers.reprice': 'auth', 'offers.select': 'auth' } } },
      });
      const error = await rejection(offers.reprice('s1:2'));
      expect(error).toBeInstanceOf(AuthError);
      expect(error.reason).toBe('unauthenticated');
      expect(await rejection(Promise.resolve().then(() => offers.select('s1:2')))).toBeInstanceOf(
        AuthError
      );
      expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual([
        'offers.reprice',
        'offers.select',
      ]);
      expect(requests(t)).toHaveLength(0);
      expect(offers.selection()).toEqual({ bySlice: {} });

      t.authenticateAs();
      expect((await offers.reprice('s1:2')).offer.id).toBe('s1:2');
    });

    it('checks the key of the function a call is delegated to', async () => {
      const { t, offers } = setup({
        config: { access: { rules: { 'offers.reprice': 'auth', 'offers.brandedFares': 'auth' } } },
      });
      // get({ fresh }) is a reprice, selectFareFamily loads the families when it has to.
      expect(await rejection(offers.get('s1:2', { fresh: true }))).toBeInstanceOf(AuthError);
      expect(await rejection(offers.selectFareFamily('s1:2', 'ECOFLEX'))).toBeInstanceOf(AuthError);
      expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual([
        'offers.reprice',
        'offers.brandedFares',
      ]);
      expect(requests(t)).toHaveLength(0);
      expect(offers.selection()).toEqual({ bySlice: {} });
      // What needs neither stays open.
      expect((await offers.get('s1:2')).id).toBe('s1:2');

      t.authenticateAs();
      expect((await offers.get('s1:2', { fresh: true })).raw.fareRules).toBeDefined();
      expect((await offers.selectFareFamily('s1:2', 'ECOFLEX')).id).toBe('s1:u2:3');
    });

    it("creates a guest session for a 'guest' function", async () => {
      const { t, offers } = setup({
        config: { access: { rules: { 'offers.seatMapPreview': 'guest' } } },
      });
      const guestCalls = [];
      server.use(
        http.post(`${BASE}/v1/sessions/guest`, () => {
          guestCalls.push(1);
          return HttpResponse.json({ guestId: 'g_1', guestToken: 'gt_1' });
        })
      );
      const maps = await offers.seatMapPreview('s1:2');
      expect(maps).toHaveLength(2);
      expect(guestCalls).toHaveLength(1);
      expect(t.auth.isGuest()).toBe(true);
      expect(t.emitted('auth:guest')).toHaveLength(1);
      await offers.seatMapPreview('s1:2');
      expect(guestCalls).toHaveLength(1);
    });
  });
});
