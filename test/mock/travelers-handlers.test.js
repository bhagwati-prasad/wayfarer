// Tests for src/mock/handlers/travelers.js: every route of the in-memory travelers backend answers
// with the shapes of src/types.js ({ data, meta? } envelopes on success, RFC 9457 problem documents
// on failure), the profiles are stateful and shared through options.db, the fixtures are consistent
// with the SDK's own traveler rules, and the documented error scenarios can be selected.
// Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in between).
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/travelers.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { schemas, validate } from '../../src/utils/validation.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const PAX_TYPES = ['ADT', 'CHD', 'INF', 'INS', 'YTH', 'SRC', 'STU'];
const DOCUMENT_TYPES = ['passport', 'national_id', 'visa', 'driving_licence', 'other'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const PRIYA = Object.freeze({
  firstName: 'Priya',
  lastName: 'Sharma',
  gender: 'F',
  dob: '1990-07-23',
});
const PASSPORT = Object.freeze({
  type: 'passport',
  number: 'M1234567',
  issuingCountry: 'IN',
  expiry: '2031-01-01',
});

/**
 * One request against the mock backend.
 * @param {string} method @param {string} path
 * @param {{ body?: unknown, headers?: Record<string, string>, auth?: boolean, base?: string }} [options]
 */
async function call(method, path, options = {}) {
  const { body, headers = {}, auth = true, base = BASE } = options;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(auth ? { Authorization: 'Bearer acc_test' } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

// ── shape checks (src/types.js) ──────────────────────────────────────────────────────────────────

function expectDocument(doc) {
  expect(typeof doc.id).toBe('string');
  expect(DOCUMENT_TYPES).toContain(doc.type);
  expect(typeof doc.number).toBe('string');
  expect(doc.issuingCountry).toMatch(/^[A-Z]{2}$/);
  expect(doc.expiry).toMatch(DATE);
}

function expectProfile(profile) {
  expect(typeof profile.id).toBe('string');
  expect(PAX_TYPES).toContain(profile.type);
  expect(typeof profile.firstName).toBe('string');
  expect(typeof profile.lastName).toBe('string');
  expect(['M', 'F', 'X']).toContain(profile.gender);
  expect(profile.dob).toMatch(DATE);
  expect(typeof profile.isDefault).toBe('boolean');
  expect(profile.updatedAt).toMatch(ISO);
  for (const doc of profile.documents || []) expectDocument(doc);
  for (const account of profile.loyalty || []) {
    expect(account.airline).toMatch(/^[A-Z0-9]{2}$/);
    expect(typeof account.number).toBe('string');
  }
}

function expectProblem(res, status, code) {
  expect(res.status).toBe(status);
  expect(res.headers.get('content-type')).toContain('application/problem+json');
  expect(res.json).toMatchObject({
    type: `https://api.ota.com/problems/${code.toLowerCase().replace(/_/g, '-')}`,
    status,
    code,
  });
  expect(typeof res.json.title).toBe('string');
  expect(typeof res.json.detail).toBe('string');
  expect(typeof res.json.requestId).toBe('string');
  expect(res.headers.get('x-request-id')).toBe(res.json.requestId);
}

const pointers = (res) =>
  res.json.errors.map((e) => `${e.source.pointer ?? e.source.parameter}:${e.code}`);

let db;

/** Install a fresh backend for the test (returns its db). */
function backend(options = {}) {
  db = createMockDb({ now: () => NOW });
  server.use(...createHandlers({ db, now: () => NOW, ...options }));
  return db;
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

describe('fixtures', () => {
  it('seed a default adult, a child and an infant that pass the SDK traveler rules', () => {
    const profiles = fixture('travelers/profiles.json');
    expect(profiles).toHaveLength(3);
    profiles.forEach(expectProfile);
    expect(profiles.map((p) => p.type)).toEqual(['ADT', 'CHD', 'INF']);
    expect(profiles.filter((p) => p.isDefault).map((p) => p.id)).toEqual(['trv_1']);
    expect(new Set(profiles.map((p) => p.id)).size).toBe(3);
    for (const profile of profiles) {
      // the fixture travel dates are in 2027: each profile still fits its passenger type then
      const requirements = {
        perType: {
          [profile.type]: { fields: [], documents: [{ types: DOCUMENT_TYPES, required: false }] },
        },
      };
      const result = validate(schemas.traveler(requirements, profile.type), profile, {
        today: '2026-12-14',
        travelDate: '2027-06-30',
      });
      expect(result, profile.id).toEqual({ valid: true, issues: [] });
    }
  });

  it('describe loyalty programmes, assistance codes and meals', () => {
    const programmes = fixture('travelers/loyalty-programmes.json');
    expect(programmes.length).toBeGreaterThanOrEqual(8);
    for (const p of programmes) {
      expect(p.airline).toMatch(/^[A-Z0-9]{2}$/);
      expect(typeof p.name).toBe('string');
      expect(() => new RegExp(p.pattern)).not.toThrow();
    }
    expect(new Set(programmes.map((p) => p.airline)).size).toBe(programmes.length);
    // the loyalty accounts of the seeded profiles match their programme
    for (const profile of fixture('travelers/profiles.json')) {
      for (const account of profile.loyalty || []) {
        const programme = programmes.find((p) => p.airline === account.airline);
        expect(new RegExp(programme.pattern).test(account.number)).toBe(true);
      }
    }
    const ssr = fixture('travelers/ssr.json');
    for (const row of ssr) {
      expect(row.code).toMatch(/^[A-Z]{4}$/);
      expect(typeof row.label).toBe('string');
      expect(typeof row.requiresNote).toBe('boolean');
    }
    expect(ssr.map((r) => r.code)).toEqual(
      expect.arrayContaining(['WCHR', 'WCHS', 'WCHC', 'BLND', 'DEAF'])
    );
    const meals = fixture('travelers/meals.json');
    for (const row of meals) {
      expect(row.code).toMatch(/^[A-Z]{4}$/);
      expect(typeof row.label).toBe('string');
      if (row.airlines) expect(row.airlines.every((a) => /^[A-Z0-9]{2}$/.test(a))).toBe(true);
    }
    expect(new Set(meals.map((m) => m.code)).size).toBe(meals.length);
  });
});

// ── routing ──────────────────────────────────────────────────────────────────────────────────────

describe('routes', () => {
  it('registers one handler per travelers endpoint, without duplicates', () => {
    const table = createEndpoints().all();
    const keys = Object.keys(table).filter((k) => k.startsWith('travelers.'));
    expect(keys).toHaveLength(15);
    const built = createHandlers();
    const ids = built.map((h) => `${h.info.method} ${h.info.path}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(
      keys
        .map((k) => `${table[k].method} ${BASE}${table[k].path.replace(/\{(\w+)\}/g, ':$1')}`)
        .sort()
    );
    // only routes of this module's namespace
    expect(
      ids.every((id) => /\/v1\/(me\/travelers|loyalty-programmes|reference\/(ssr|meals))/.test(id))
    ).toBe(true);
    expect(Array.isArray(handlers)).toBe(true);
    expect(handlers).toHaveLength(15);
  });

  it('answers every route of the module with the default handlers', async () => {
    server.use(...handlers);
    const list = await call('GET', '/v1/me/travelers');
    expect(list.status).toBe(200);
    expect(list.json.data).toHaveLength(3);
    const created = await call('POST', '/v1/me/travelers', { body: PRIYA });
    expect(created.status).toBe(201);
    const id = created.json.data.id;
    expect((await call('GET', `/v1/me/travelers/${id}`)).status).toBe(200);
    expect((await call('PATCH', `/v1/me/travelers/${id}`, { body: { title: 'Ms' } })).status).toBe(
      200
    );
    expect((await call('POST', `/v1/me/travelers/${id}/default`)).status).toBe(200);
    const withDoc = await call('POST', `/v1/me/travelers/${id}/documents`, { body: PASSPORT });
    expect(withDoc.status).toBe(201);
    const docId = withDoc.json.data.documents[0].id;
    expect(
      (
        await call('PATCH', `/v1/me/travelers/${id}/documents/${docId}`, {
          body: { expiry: '2032-01-01' },
        })
      ).status
    ).toBe(200);
    expect((await call('DELETE', `/v1/me/travelers/${id}/documents/${docId}`)).status).toBe(200);
    expect(
      (
        await call('POST', `/v1/me/travelers/${id}/loyalty`, {
          body: { airline: 'BA', number: '12345678' },
        })
      ).status
    ).toBe(201);
    expect((await call('DELETE', `/v1/me/travelers/${id}/loyalty?airline=BA`)).status).toBe(200);
    expect(
      (await call('POST', '/v1/me/travelers/import', { body: { bookingId: 'bkg_sample' } })).status
    ).toBe(201);
    expect((await call('DELETE', `/v1/me/travelers/${id}`)).status).toBe(204);
    expect((await call('GET', '/v1/loyalty-programmes', { auth: false })).status).toBe(200);
    expect((await call('GET', '/v1/reference/ssr', { auth: false })).status).toBe(200);
    expect((await call('GET', '/v1/reference/meals', { auth: false })).status).toBe(200);
  });
});

// ── profiles ─────────────────────────────────────────────────────────────────────────────────────

describe('profiles', () => {
  beforeEach(() => {
    backend();
  });

  it('lists the seeded profiles in an envelope', async () => {
    const res = await call('GET', '/v1/me/travelers');
    expect(res.status).toBe(200);
    expect(Object.keys(res.json)).toEqual(['data']);
    res.json.data.forEach(expectProfile);
    expect(res.json.data.map((p) => [p.id, p.type, p.isDefault])).toEqual([
      ['trv_1', 'ADT', true],
      ['trv_2', 'CHD', false],
      ['trv_3', 'INF', false],
    ]);
    const one = await call('GET', '/v1/me/travelers/trv_2');
    expect(one.json.data).toEqual(res.json.data[1]);
  });

  it('creates, patches and deletes a profile, keeping the state', async () => {
    const created = await call('POST', '/v1/me/travelers', {
      body: {
        ...PRIYA,
        id: 'client',
        updatedAt: 'client',
        documents: [PASSPORT],
        loyalty: [{ airline: 'ba', number: '12345678' }],
      },
    });
    expect(created.status).toBe(201);
    const profile = created.json.data;
    expectProfile(profile);
    expect(profile).toMatchObject({
      id: 'trv_4',
      type: 'ADT',
      isDefault: false,
      updatedAt: '2026-12-14T10:00:00Z',
    });
    expect(profile.documents[0].id).toMatch(/^doc_/);
    expect(profile.loyalty).toEqual([{ airline: 'BA', number: '12345678' }]);
    expect(db.collection('travelers').get('trv_4')).toEqual(profile);
    expect((await call('GET', '/v1/me/travelers')).json.data.map((p) => p.id)).toEqual([
      'trv_1',
      'trv_2',
      'trv_3',
      'trv_4',
    ]);

    const patched = await call('PATCH', '/v1/me/travelers/trv_4', {
      body: { middleName: 'Devi', relation: 'spouse', loyalty: null, id: 'nope' },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.data).toMatchObject({
      id: 'trv_4',
      middleName: 'Devi',
      relation: 'spouse',
      firstName: 'Priya',
    });
    expect(patched.json.data).not.toHaveProperty('loyalty');
    expect((await call('GET', '/v1/me/travelers/trv_4')).json.data).toEqual(patched.json.data);

    const removed = await call('DELETE', '/v1/me/travelers/trv_4');
    expect(removed.status).toBe(204);
    expect(removed.json).toBeUndefined();
    expectProblem(await call('GET', '/v1/me/travelers/trv_4'), 404, 'NOT_FOUND');
    // ids are never reused
    expect((await call('POST', '/v1/me/travelers', { body: PRIYA })).json.data.id).toBe('trv_5');
  });

  it('issues the document ids itself, keeping only those the profile already had', async () => {
    const created = await call('POST', '/v1/me/travelers', {
      body: { ...PRIYA, documents: [{ ...PASSPORT, id: 'doc_1' }] },
    });
    const [first] = created.json.data.documents;
    // doc_1 belongs to trv_1: a client cannot claim it
    expect(first.id).toMatch(/^doc_/);
    expect(first.id).not.toBe('doc_1');
    const visa = { type: 'visa', number: 'V1234567', issuingCountry: 'US', expiry: '2030-01-01' };
    const patched = await call('PATCH', `/v1/me/travelers/${created.json.data.id}`, {
      body: {
        documents: [
          first,
          { ...visa, id: 'doc_2' },
          { ...PASSPORT, number: 'M7654321', id: first.id },
        ],
      },
    });
    const ids = patched.json.data.documents.map((d) => d.id);
    expect(ids[0]).toBe(first.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain('doc_2');
    const everyId = [...db.collection('travelers').values()].flatMap((p) =>
      (p.documents || []).map((d) => d.id)
    );
    expect(new Set(everyId).size).toBe(everyId.length);
  });

  it('derives the passenger type and keeps exactly one default', async () => {
    const infant = await call('POST', '/v1/me/travelers', {
      body: {
        firstName: 'Kabir',
        lastName: 'Sharma',
        gender: 'M',
        dob: '2026-01-10',
        isDefault: true,
      },
    });
    expect(infant.json.data).toMatchObject({ type: 'INF', isDefault: true });
    const child = await call('POST', '/v1/me/travelers', {
      body: { firstName: 'Anaya', lastName: 'Sharma', gender: 'F', dob: '2019-05-01' },
    });
    expect(child.json.data).toMatchObject({ type: 'CHD', isDefault: false });
    const defaults = async () =>
      (await call('GET', '/v1/me/travelers')).json.data.filter((p) => p.isDefault).map((p) => p.id);
    expect(await defaults()).toEqual([infant.json.data.id]);

    const moved = await call('POST', '/v1/me/travelers/trv_2/default');
    expect(moved.status).toBe(200);
    expect(moved.json.data).toMatchObject({ id: 'trv_2', isDefault: true });
    expect(await defaults()).toEqual(['trv_2']);
    await call('PATCH', '/v1/me/travelers/trv_3', { body: { isDefault: true } });
    expect(await defaults()).toEqual(['trv_3']);
    await call('PATCH', '/v1/me/travelers/trv_3', { body: { title: 'Miss' } });
    expect(await defaults()).toEqual(['trv_3']);
    expectProblem(await call('POST', '/v1/me/travelers/trv_9/default'), 404, 'NOT_FOUND');
  });

  it('makes the first profile of an empty account the default', async () => {
    backend({ profiles: [] });
    expect((await call('GET', '/v1/me/travelers')).json.data).toEqual([]);
    const first = await call('POST', '/v1/me/travelers', { body: PRIYA });
    expect(first.json.data).toMatchObject({ id: 'trv_1', isDefault: true });
  });

  it('rejects invalid bodies with 422 and field pointers', async () => {
    const res = await call('POST', '/v1/me/travelers', {
      body: {
        firstName: ' ',
        gender: 'Q',
        dob: '2026-02-30',
        type: 'XYZ',
        nationality: 'IND',
        documents: [{ type: 'licence', issuingCountry: 'IND', expiry: 'soon' }],
        loyalty: [{ airline: 'BA', number: '12AB' }, { airline: 'BAW' }],
      },
    });
    expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(pointers(res)).toEqual([
      '/firstName:required',
      '/lastName:required',
      '/gender:enum',
      '/dob:date',
      '/type:enum',
      '/nationality:pattern',
      '/documents/0/number:required',
      '/documents/0/type:enum',
      '/documents/0/issuingCountry:pattern',
      '/documents/0/expiry:date',
      '/loyalty/0/number:pattern',
      '/loyalty/1/airline:pattern',
      '/loyalty/1/number:required',
    ]);
    expect(res.json.detail).toBe(res.json.errors[0].detail);

    expect(
      pointers(await call('POST', '/v1/me/travelers', { body: { ...PRIYA, dob: '2030-01-01' } }))
    ).toEqual(['/dob:past']);
    // a patch checks the given fields only
    expect((await call('PATCH', '/v1/me/travelers/trv_1', { body: { title: 'Dr' } })).status).toBe(
      200
    );
    expect(
      pointers(
        await call('PATCH', '/v1/me/travelers/trv_1', { body: { lastName: null, documents: {} } })
      )
    ).toEqual(['/lastName:required', '/documents:type']);
    expectProblem(
      await call('POST', '/v1/me/travelers', { body: 'not json' }),
      422,
      'VALIDATION_FAILED'
    );
    expectProblem(await call('POST', '/v1/me/travelers', { body: [1] }), 422, 'VALIDATION_FAILED');
    expect(db.collection('travelers').size).toBe(3);
  });

  it('answers 409 for a person already saved and beyond the profile limit', async () => {
    const duplicate = await call('POST', '/v1/me/travelers', {
      body: { firstName: 'ROHAN', lastName: 'sharma ', gender: 'M', dob: '1988-04-12' },
    });
    expectProblem(duplicate, 409, 'CONFLICT');
    expect(duplicate.json.existingId).toBe('trv_1');
    expectProblem(
      await call('PATCH', '/v1/me/travelers/trv_2', {
        body: { firstName: 'Rohan', dob: '1988-04-12' },
      }),
      409,
      'CONFLICT'
    );

    backend({ maxProfiles: 3 });
    const full = await call('POST', '/v1/me/travelers', { body: PRIYA });
    expectProblem(full, 409, 'CONFLICT');
    expect(full.json.limit).toBe(3);
  });

  it('answers 404 for unknown profiles', async () => {
    for (const [method, path, body] of [
      ['GET', '/v1/me/travelers/trv_9'],
      ['PATCH', '/v1/me/travelers/trv_9', { title: 'Dr' }],
      ['DELETE', '/v1/me/travelers/trv_9'],
      ['POST', '/v1/me/travelers/trv_9/documents', PASSPORT],
      ['POST', '/v1/me/travelers/trv_9/loyalty', { airline: 'BA', number: '12345678' }],
      ['DELETE', '/v1/me/travelers/trv_9/loyalty?airline=BA'],
    ]) {
      const res = await call(method, path, { body });
      expectProblem(res, 404, 'NOT_FOUND');
      expect(res.json.detail).toContain('trv_9');
    }
  });
});

// ── documents and loyalty ────────────────────────────────────────────────────────────────────────

describe('documents', () => {
  beforeEach(() => {
    backend();
  });

  it('adds, patches and removes documents, answering the updated profile', async () => {
    const added = await call('POST', '/v1/me/travelers/trv_3/documents', {
      body: { ...PASSPORT, id: 'client', nationality: 'IN' },
    });
    expect(added.status).toBe(201);
    expectProfile(added.json.data);
    expect(added.json.data.id).toBe('trv_3');
    const [doc] = added.json.data.documents;
    expect(doc).toMatchObject({ ...PASSPORT, nationality: 'IN' });
    expect(doc.id).not.toBe('client');
    // ids do not collide with the seeded documents
    expect(['doc_1', 'doc_2']).not.toContain(doc.id);

    const patched = await call('PATCH', `/v1/me/travelers/trv_3/documents/${doc.id}`, {
      body: { expiry: '2033-03-03', nationality: null },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.data.documents).toEqual([
      { ...PASSPORT, id: doc.id, expiry: '2033-03-03' },
    ]);

    const removed = await call('DELETE', `/v1/me/travelers/trv_3/documents/${doc.id}`);
    expect(removed.status).toBe(200);
    expect(removed.json.data.documents).toEqual([]);
    expect((await call('GET', '/v1/me/travelers/trv_3')).json.data.documents).toEqual([]);
  });

  it('rejects invalid, duplicate and unknown documents', async () => {
    const invalid = await call('POST', '/v1/me/travelers/trv_3/documents', {
      body: { type: 'passport', issuingCountry: 'IN', expiry: '2031-02-30', birthCountry: 'India' },
    });
    expectProblem(invalid, 422, 'VALIDATION_FAILED');
    expect(pointers(invalid)).toEqual([
      '/number:required',
      '/birthCountry:pattern',
      '/expiry:date',
    ]);
    expectProblem(
      await call('POST', '/v1/me/travelers/trv_1/documents', {
        body: { type: 'passport', number: 'N4518723', issuingCountry: 'IN', expiry: '2031-05-31' },
      }),
      409,
      'CONFLICT'
    );
    expectProblem(
      await call('PATCH', '/v1/me/travelers/trv_1/documents/doc_9', { body: {} }),
      404,
      'NOT_FOUND'
    );
    expectProblem(await call('DELETE', '/v1/me/travelers/trv_1/documents/doc_2'), 404, 'NOT_FOUND');
    expect(
      pointers(
        await call('PATCH', '/v1/me/travelers/trv_1/documents/doc_1', {
          body: { number: '', expiry: 'x' },
        })
      )
    ).toEqual(['/number:required', '/expiry:date']);
  });
});

describe('loyalty', () => {
  beforeEach(() => {
    backend();
  });

  it('adds or replaces the account of an airline and removes it', async () => {
    const added = await call('POST', '/v1/me/travelers/trv_1/loyalty', {
      body: { airline: 'ba', number: ' 12345678 ' },
    });
    expect(added.status).toBe(201);
    expect(added.json.data.loyalty).toEqual([
      { airline: 'AI', programme: 'Maharaja Club', number: 'AI12345678' },
      { airline: 'BA', number: '12345678', programme: 'The British Airways Club' },
    ]);
    const replaced = await call('POST', '/v1/me/travelers/trv_1/loyalty', {
      body: { airline: 'AI', number: '987654321', programme: 'Flying Returns' },
    });
    expect(
      replaced.json.data.loyalty.map((a) => `${a.airline}:${a.number}:${a.programme}`)
    ).toEqual(['AI:987654321:Flying Returns', 'BA:12345678:The British Airways Club']);
    // an airline without a listed programme takes any number
    expect(
      (
        await call('POST', '/v1/me/travelers/trv_1/loyalty', {
          body: { airline: 'TK', number: 'TK-1' },
        })
      ).status
    ).toBe(201);

    const removed = await call('DELETE', '/v1/me/travelers/trv_1/loyalty?airline=ai');
    expect(removed.status).toBe(200);
    expect(removed.json.data.loyalty.map((a) => a.airline)).toEqual(['BA', 'TK']);
    expectProblem(
      await call('DELETE', '/v1/me/travelers/trv_1/loyalty?airline=AI'),
      404,
      'NOT_FOUND'
    );
  });

  it('rejects a number that does not match its programme, a bad airline and an eleventh account', async () => {
    const mismatch = await call('POST', '/v1/me/travelers/trv_1/loyalty', {
      body: { airline: 'BA', number: '12AB' },
    });
    expectProblem(mismatch, 422, 'VALIDATION_FAILED');
    expect(pointers(mismatch)).toEqual(['/number:pattern']);
    expect(
      pointers(await call('POST', '/v1/me/travelers/trv_1/loyalty', { body: { airline: 'BAW' } }))
    ).toEqual(['/airline:pattern', '/number:required']);
    const missing = await call('DELETE', '/v1/me/travelers/trv_1/loyalty');
    expectProblem(missing, 422, 'VALIDATION_FAILED');
    expect(pointers(missing)).toEqual(['airline:required']);
    const malformed = await call('DELETE', '/v1/me/travelers/trv_1/loyalty?airline=BAW');
    expectProblem(malformed, 422, 'VALIDATION_FAILED');
    expect(pointers(malformed)).toEqual(['airline:pattern']);
    expect(db.collection('travelers').get('trv_1').loyalty).toHaveLength(1);

    for (const airline of ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9']) {
      expect(
        (
          await call('POST', '/v1/me/travelers/trv_1/loyalty', {
            body: { airline, number: '123456' },
          })
        ).status
      ).toBe(201);
    }
    const eleventh = await call('POST', '/v1/me/travelers/trv_1/loyalty', {
      body: { airline: 'C1', number: '123456' },
    });
    expectProblem(eleventh, 422, 'VALIDATION_FAILED');
    expect(pointers(eleventh)).toEqual(['/loyalty:maxLength']);
    // replacing one of the ten is still fine
    expect(
      (
        await call('POST', '/v1/me/travelers/trv_1/loyalty', {
          body: { airline: 'B9', number: '654321' },
        })
      ).status
    ).toBe(201);
  });
});

// ── import ───────────────────────────────────────────────────────────────────────────────────────

describe('import from a booking', () => {
  it('imports the sample order: known people are completed, new ones created', async () => {
    backend();
    const res = await call('POST', '/v1/me/travelers/import', {
      body: { bookingId: 'bkg_sample' },
    });
    expect(res.status).toBe(201);
    expect(res.json.meta).toEqual({
      bookingId: 'bkg_sample',
      created: 1,
      updated: 3,
      skipped: 0,
    });
    res.json.data.forEach(expectProfile);
    expect(res.json.data.map((p) => [p.id, p.firstName])).toEqual([
      ['trv_1', 'Rohan'],
      ['trv_4', 'PRIYA'],
      ['trv_2', 'Aarav'],
      ['trv_3', 'Myra'],
    ]);
    // the passport of the order is added next to the one on file, booking-only fields are left out
    const rohan = res.json.data[0];
    expect(rohan.documents.map((d) => d.number)).toEqual(['N4518723', 'Z4518723']);
    expect(rohan.loyalty).toHaveLength(1);
    for (const profile of res.json.data) {
      for (const key of ['slotId', 'associatedAdultId', 'raw'])
        expect(profile).not.toHaveProperty(key);
    }
    // importing again changes nothing more
    const again = await call('POST', '/v1/me/travelers/import', {
      body: { bookingId: 'bkg_sample' },
    });
    expect(again.json.meta).toMatchObject({ created: 0, updated: 4 });
    expect(again.json.data[0].documents).toHaveLength(2);
    expect(db.collection('travelers').size).toBe(4);
  });

  it('reads the bookings collection of a shared db (domain bookings and flight orders)', async () => {
    backend({ bookings: {} });
    expectProblem(
      await call('POST', '/v1/me/travelers/import', { body: { bookingId: 'bkg_sample' } }),
      404,
      'NOT_FOUND'
    );
    db.collection('bookings').set('bkg_1', {
      id: 'bkg_1',
      status: 'ticketed',
      travelers: [
        {
          id: 'p1',
          slotId: 's1',
          type: 'ADT',
          ...PRIYA,
          email: 'priya@example.com',
          associatedAdultId: 'x',
        },
        {
          id: 'p2',
          slotId: 's2',
          type: 'CHD',
          firstName: 'Aarav',
          lastName: 'Sharma',
          gender: 'M',
          dob: '2018-02-05',
          nationality: 'IN',
        },
      ],
    });
    const domain = await call('POST', '/v1/me/travelers/import', {
      body: { bookingId: 'bkg_1', select: ['s1'] },
    });
    expect(domain.status).toBe(201);
    expect(domain.json.meta).toMatchObject({ created: 1, updated: 0 });
    expect(domain.json.data).toHaveLength(1);
    expect(domain.json.data[0]).toMatchObject({
      id: 'trv_4',
      firstName: 'Priya',
      email: 'priya@example.com',
    });
    expect(domain.json.data[0]).not.toHaveProperty('associatedAdultId');

    const order = fixture('amadeus/order-created.json').data;
    db.collection('bookings').set('bkg_2', { id: 'bkg_2', order });
    const wire = await call('POST', '/v1/me/travelers/import', {
      body: { bookingId: 'bkg_2', select: ['4', '2'] },
    });
    expect(wire.json.data.map((p) => p.firstName)).toEqual(['Priya', 'Myra']);
    expect(wire.json.meta).toMatchObject({ created: 0, updated: 2 });
    // a booking without travelers imports nothing
    db.collection('bookings').set('bkg_3', { id: 'bkg_3' });
    expect(
      (await call('POST', '/v1/me/travelers/import', { body: { bookingId: 'bkg_3' } })).json.data
    ).toEqual([]);
  });

  it('skips travelers that cannot be a profile and leaves invalid documents and accounts out', async () => {
    backend();
    db.collection('bookings').set('bkg_odd', {
      id: 'bkg_odd',
      travelers: [
        // no gender, no date of birth: not a TravelerProfile
        { id: 'p1', slotId: 's1', type: 'ADT', firstName: 'Nameless', lastName: 'Guest' },
        {
          id: 'p2',
          slotId: 's2',
          type: 'ADT',
          ...PRIYA,
          documents: [
            { ...PASSPORT, id: 'doc_1' },
            { type: 'passport', number: 'X1' },
            'not a document',
          ],
          loyalty: [{ airline: 'BA', number: '12AB' }, { airline: 'TK', number: 'TK-1' }, null],
        },
      ],
    });
    const res = await call('POST', '/v1/me/travelers/import', { body: { bookingId: 'bkg_odd' } });
    expect(res.status).toBe(201);
    expect(res.json.meta).toEqual({ bookingId: 'bkg_odd', created: 1, updated: 0, skipped: 1 });
    expect(res.json.data).toHaveLength(1);
    const [profile] = res.json.data;
    expectProfile(profile);
    expect(profile.firstName).toBe('Priya');
    expect(profile.documents.map((d) => d.number)).toEqual(['M1234567']);
    // the id is issued here: the booking's own would collide with the seeded doc_1
    expect(profile.documents[0].id).not.toBe('doc_1');
    expect(profile.loyalty).toEqual([{ airline: 'TK', number: 'TK-1' }]);
    expect(db.collection('travelers').size).toBe(4);
  });

  it('rejects a missing booking id, an unknown selection and too many profiles', async () => {
    backend({ maxProfiles: 3 });
    expect(pointers(await call('POST', '/v1/me/travelers/import', { body: {} }))).toEqual([
      '/bookingId:required',
    ]);
    expect(
      pointers(
        await call('POST', '/v1/me/travelers/import', {
          body: { bookingId: 'bkg_sample', select: 'all' },
        })
      )
    ).toEqual(['/select:type']);
    expect(
      pointers(
        await call('POST', '/v1/me/travelers/import', {
          body: { bookingId: 'bkg_sample', select: ['1', '9'] },
        })
      )
    ).toEqual(['/select/1:unknown']);
    expectProblem(
      await call('POST', '/v1/me/travelers/import', { body: { bookingId: 'bkg_0' } }),
      404,
      'NOT_FOUND'
    );
    // Priya would be a fourth profile: the import is refused as a whole, nothing is half saved
    const before = JSON.stringify([...db.collection('travelers').values()]);
    const full = await call('POST', '/v1/me/travelers/import', {
      body: { bookingId: 'bkg_sample' },
    });
    expectProblem(full, 409, 'CONFLICT');
    expect(full.json.limit).toBe(3);
    expect(JSON.stringify([...db.collection('travelers').values()])).toBe(before);
  });
});

// ── reference lists ──────────────────────────────────────────────────────────────────────────────

describe('reference lists', () => {
  beforeEach(() => {
    backend();
  });

  it('answers programmes, assistance codes and meals without credentials', async () => {
    const programmes = await call('GET', '/v1/loyalty-programmes', { auth: false });
    expect(programmes.status).toBe(200);
    expect(programmes.json.data).toEqual(fixture('travelers/loyalty-programmes.json'));
    const ssr = await call('GET', '/v1/reference/ssr', { auth: false });
    expect(ssr.json.data).toEqual(fixture('travelers/ssr.json'));
    const meals = await call('GET', '/v1/reference/meals', { auth: false });
    expect(meals.json.data.length).toBe(fixture('travelers/meals.json').length);
    for (const row of meals.json.data) expect(Object.keys(row)).toEqual(['code', 'label']);
  });

  it('filters meals by airline', async () => {
    const codes = async (query) =>
      (await call('GET', `/v1/reference/meals${query}`)).json.data.map((m) => m.code);
    expect(await codes('?airline=6E')).toEqual([
      'AVML',
      'VGML',
      'VLML',
      'VJML',
      'DBML',
      'GFML',
      'CHML',
      'BBML',
    ]);
    expect(await codes('?airline=ba')).toContain('KSML');
    expect(await codes('?airline=ba')).not.toContain('VJML');
    // an airline the catalogue does not know offers the common meals
    expect(await codes('?airline=ZZ')).toEqual([
      'AVML',
      'VGML',
      'VLML',
      'DBML',
      'GFML',
      'CHML',
      'BBML',
    ]);
    const bad = await call('GET', '/v1/reference/meals?airline=IndiGo');
    expectProblem(bad, 422, 'VALIDATION_FAILED');
    expect(pointers(bad)).toEqual(['airline:pattern']);
  });

  it('takes other programmes through options', async () => {
    backend({ programmes: [{ airline: 'ZZ', name: 'Zed Club', pattern: '^Z[0-9]{3}$' }] });
    expect((await call('GET', '/v1/loyalty-programmes')).json.data).toEqual([
      { airline: 'ZZ', name: 'Zed Club', pattern: '^Z[0-9]{3}$' },
    ]);
    expect(
      (
        await call('POST', '/v1/me/travelers/trv_1/loyalty', {
          body: { airline: 'ZZ', number: 'Z12' },
        })
      ).status
    ).toBe(422);
    expect(
      (
        await call('POST', '/v1/me/travelers/trv_1/loyalty', {
          body: { airline: 'ZZ', number: 'z123' },
        })
      ).status
    ).toBe(201);
  });
});

// ── auth and scenarios ───────────────────────────────────────────────────────────────────────────

describe('authentication', () => {
  it('answers 401 on every /v1/me route without credentials', async () => {
    backend();
    for (const [method, path, body] of [
      ['GET', '/v1/me/travelers'],
      ['POST', '/v1/me/travelers', PRIYA],
      ['GET', '/v1/me/travelers/trv_1'],
      ['PATCH', '/v1/me/travelers/trv_1', { title: 'Dr' }],
      ['DELETE', '/v1/me/travelers/trv_1'],
      ['POST', '/v1/me/travelers/trv_1/default'],
      ['POST', '/v1/me/travelers/trv_1/documents', PASSPORT],
      ['PATCH', '/v1/me/travelers/trv_1/documents/doc_1', { expiry: '2032-01-01' }],
      ['DELETE', '/v1/me/travelers/trv_1/documents/doc_1'],
      ['POST', '/v1/me/travelers/trv_1/loyalty', { airline: 'BA', number: '12345678' }],
      ['DELETE', '/v1/me/travelers/trv_1/loyalty?airline=AI'],
      ['POST', '/v1/me/travelers/import', { bookingId: 'bkg_sample' }],
    ]) {
      const res = await call(method, path, { body, auth: false });
      expectProblem(res, 401, 'UNAUTHENTICATED');
      expect(res.json.reason).toBe('unauthenticated');
    }
    // nothing changed
    expect([...db.collection('travelers').values()]).toEqual(fixture('travelers/profiles.json'));
  });

  it('can be switched off', async () => {
    backend({ requireAuth: false });
    expect((await call('GET', '/v1/me/travelers', { auth: false })).status).toBe(200);
  });
});

describe('scenarios', () => {
  it('forces a failure per route through options', async () => {
    backend({
      scenarios: { 'travelers.list': 'server-error', 'travelers.create': 'unavailable' },
      retryAfterSec: 3,
    });
    expectProblem(await call('GET', '/v1/me/travelers'), 500, 'INTERNAL_ERROR');
    const down = await call('POST', '/v1/me/travelers', { body: PRIYA });
    expectProblem(down, 503, 'SERVER_UNAVAILABLE');
    expect(down.headers.get('retry-after')).toBe('3');
    expect(db.collection('travelers').size).toBe(3);
    // other routes are untouched
    expect((await call('GET', '/v1/me/travelers/trv_1')).status).toBe(200);
  });

  it('forces a failure on every route with the wildcard, or per request with a header', async () => {
    backend({ scenarios: { '*': 'rate-limited' } });
    const limited = await call('GET', '/v1/reference/ssr');
    expectProblem(limited, 429, 'RATE_LIMITED');
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(limited.json.retryAfter).toBe(1);
    expectProblem(await call('DELETE', '/v1/me/travelers/trv_1'), 429, 'RATE_LIMITED');
    // the header wins over the options
    expectProblem(
      await call('GET', '/v1/me/travelers', { headers: { 'X-Mock-Scenario': 'server-error' } }),
      500,
      'INTERNAL_ERROR'
    );

    backend();
    const custom = await call('GET', '/v1/loyalty-programmes', {
      headers: { 'X-Mock-Scenario': 'unavailable', 'X-Request-Id': 'req_custom' },
    });
    expectProblem(custom, 503, 'SERVER_UNAVAILABLE');
    expect(custom.json.requestId).toBe('req_custom');
    expect(
      (await call('GET', '/v1/loyalty-programmes', { headers: { 'X-Mock-Scenario': 'nonsense' } }))
        .status
    ).toBe(200);
  });

  it('answers empty lists with the empty scenario', async () => {
    backend();
    const header = { 'X-Mock-Scenario': 'empty' };
    expect((await call('GET', '/v1/me/travelers', { headers: header })).json).toEqual({ data: [] });
    expect((await call('GET', '/v1/reference/meals', { headers: header })).json).toEqual({
      data: [],
    });
    expectProblem(
      await call('GET', '/v1/me/travelers', { headers: header, auth: false }),
      401,
      'UNAUTHENTICATED'
    );
    // routes that answer one record ignore it
    expect((await call('GET', '/v1/me/travelers/trv_1', { headers: header })).json.data.id).toBe(
      'trv_1'
    );
  });
});

// ── options ──────────────────────────────────────────────────────────────────────────────────────

describe('options', () => {
  it('listens on another base url and on overridden endpoint paths', async () => {
    server.use(
      ...createHandlers({
        baseUrl: 'https://mock.example.test/',
        endpoints: {
          'travelers.list': '/api/passengers',
          'travelers.get': '/api/passengers/{id}',
          'travelers.documents.remove': {
            method: 'POST',
            path: '/api/passengers/{id}/documents/{docId}/delete',
          },
        },
      })
    );
    const base = 'https://mock.example.test';
    expect((await call('GET', '/api/passengers', { base })).json.data).toHaveLength(3);
    expect((await call('GET', '/api/passengers/trv_2', { base })).json.data.id).toBe('trv_2');
    expect(
      (await call('POST', '/api/passengers/trv_1/documents/doc_1/delete', { base })).json.data
        .documents
    ).toEqual([]);
    expect((await call('POST', '/v1/me/travelers', { base, body: PRIYA })).status).toBe(201);
  });

  it('seeds other profiles, stamps updatedAt with its clock and delays answers', async () => {
    let clock = NOW;
    server.use(
      ...createHandlers({
        now: () => clock,
        delayMs: 30,
        profiles: [
          {
            firstName: 'Asha',
            lastName: 'Rao',
            gender: 'F',
            dob: '1985-01-01',
            type: 'ADT',
            isDefault: true,
          },
        ],
      })
    );
    const started = Date.now();
    const list = await call('GET', '/v1/me/travelers');
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(list.json.data).toHaveLength(1);
    expect(list.json.data[0]).toMatchObject({
      id: 'trv_1',
      firstName: 'Asha',
      updatedAt: '2026-12-14T10:00:00Z',
    });
    clock += 60 * 60 * 1000;
    const patched = await call('PATCH', '/v1/me/travelers/trv_1', { body: { title: 'Dr' } });
    expect(patched.json.data.updatedAt).toBe('2026-12-14T11:00:00Z');
  });

  it('keeps separate state per createHandlers call unless a db is shared', async () => {
    const shared = createMockDb({ now: () => NOW });
    // seeded at creation, before any request
    createHandlers({ db: shared });
    expect([...shared.collection('travelers').keys()]).toEqual(['trv_1', 'trv_2', 'trv_3']);

    server.use(...createHandlers({ db: shared, baseUrl: 'https://a.example.test' }));
    server.use(...createHandlers({ db: shared, baseUrl: 'https://b.example.test' }));
    server.use(...createHandlers({ baseUrl: 'https://c.example.test' }));
    await call('POST', '/v1/me/travelers', { base: 'https://a.example.test', body: PRIYA });
    const ids = async (base) =>
      (await call('GET', '/v1/me/travelers', { base })).json.data.map((p) => p.id);
    expect(await ids('https://a.example.test')).toEqual(['trv_1', 'trv_2', 'trv_3', 'trv_4']);
    expect(await ids('https://b.example.test')).toEqual(['trv_1', 'trv_2', 'trv_3', 'trv_4']);
    expect(await ids('https://c.example.test')).toEqual(['trv_1', 'trv_2', 'trv_3']);

    // records another file or a test put there are never replaced by the seed
    const own = createMockDb();
    own.collection('travelers').set('mine', {
      id: 'mine',
      ...PRIYA,
      type: 'ADT',
      isDefault: true,
      updatedAt: '2026-01-01T00:00:00Z',
    });
    server.use(...createHandlers({ db: own, baseUrl: 'https://d.example.test' }));
    expect(await ids('https://d.example.test')).toEqual(['mine']);
    // a reset db is seeded again on the next request
    shared.reset();
    expect(await ids('https://b.example.test')).toEqual(['trv_1', 'trv_2', 'trv_3']);
  });

  it('keeps its request counter in the db, so ids stay unique across backends that share one', async () => {
    const shared = createMockDb({ now: () => NOW });
    server.use(...createHandlers({ db: shared, baseUrl: 'https://a.example.test' }));
    server.use(...createHandlers({ db: shared, baseUrl: 'https://b.example.test' }));
    const ids = [];
    for (const base of ['https://a.example.test', 'https://b.example.test']) {
      const res = await call('GET', '/v1/me/travelers/trv_9', { base });
      expectProblem(res, 404, 'NOT_FOUND');
      ids.push(res.json.requestId);
    }
    expect(ids).toEqual(['req_mock_1', 'req_mock_2']);
    // a reset db starts over, like every other sequence of the backend
    shared.reset();
    expect(
      (await call('GET', '/v1/me/travelers/trv_9', { base: 'https://a.example.test' })).json
        .requestId
    ).toBe('req_mock_1');
  });

  it('completes seeded profiles: passenger type from the date of birth, a boolean default flag', async () => {
    server.use(
      ...createHandlers({
        now: () => NOW,
        profiles: [
          { firstName: 'Asha', lastName: 'Rao', gender: 'F', dob: '1985-01-01', isDefault: 'yes' },
          { firstName: 'Ira', lastName: 'Rao', gender: 'F', dob: '2020-06-01' },
          'not a profile',
        ],
      })
    );
    const list = await call('GET', '/v1/me/travelers');
    expect(list.json.data).toHaveLength(2);
    list.json.data.forEach(expectProfile);
    expect(list.json.data.map((p) => [p.id, p.type, p.isDefault])).toEqual([
      ['trv_1', 'ADT', false],
      ['trv_2', 'CHD', false],
    ]);
  });

  it('ignores malformed options', async () => {
    server.use(...createHandlers(null));
    expect((await call('GET', '/v1/me/travelers')).json.data).toHaveLength(3);
  });
});
