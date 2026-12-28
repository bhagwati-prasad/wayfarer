// Tests for src/mock/handlers/support.js: every route of the in-memory support backend answers
// with the shapes of src/types.js ({ data, meta? } envelopes on success, RFC 9457 problem documents
// on failure), tickets and callbacks are stateful and shared through options.db, uploads are
// checked against the attachment limits, and the documented error scenarios can be selected.
// Requests go through the MSW server of test/setup.js with plain fetch (no SDK code in between).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../setup.js';
import { createHandlers, handlers } from '../../src/mock/handlers/support.js';
import { createMockDb } from '../../src/mock/db.js';
import { createEndpoints } from '../../src/core/endpoints.js';
import { isPhone } from '../../src/utils/validation.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '../../src/mock/fixtures');
const fixture = (name) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const STATUSES = ['open', 'pending', 'resolved', 'closed'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const SEEDED = ['tkt_1', 'tkt_2', 'tkt_3'];
const NEW_TICKET = Object.freeze({
  category: 'baggage',
  subject: 'Damaged suitcase',
  message: 'My suitcase arrived with a broken wheel.',
});
const PHONE = Object.freeze({ countryCode: '91', number: '9811012345' });

/**
 * One request against the mock backend. A `FormData` body is sent as multipart form data.
 * @param {string} method @param {string} path
 * @param {{ body?: unknown, headers?: Record<string, string>, auth?: boolean, base?: string }} [options]
 */
async function call(method, path, options = {}) {
  const { body, headers = {}, auth = true, base = BASE } = options;
  const multipart = body instanceof FormData;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(auth ? { Authorization: 'Bearer acc_test' } : {}),
      ...(body !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined || multipart || typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : undefined };
}

const file = (name, size, type) => new File([new Uint8Array(size)], name, { type });

/** A multipart ticket message. */
function form(fields, files = []) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  for (const f of files) body.append('attachments', f);
  return body;
}

// ── shape checks (src/types.js) ──────────────────────────────────────────────────────────────────

function expectTicket(ticket) {
  const keys = ['category', 'id', 'messages', 'status', 'subject', 'updatedAt'];
  if (ticket.bookingId !== undefined) keys.unshift('bookingId');
  expect(Object.keys(ticket).sort()).toEqual(keys);
  expect(typeof ticket.id).toBe('string');
  expect(ticket.subject.length).toBeGreaterThan(0);
  expect(ticket.category.length).toBeGreaterThan(0);
  expect(STATUSES).toContain(ticket.status);
  if (ticket.bookingId !== undefined) expect(typeof ticket.bookingId).toBe('string');
  expect(ticket.updatedAt).toMatch(ISO);
  expect(ticket.messages.length).toBeGreaterThan(0);
  for (const message of ticket.messages) {
    const allowed = ['at', 'attachments', 'from', 'id', 'text'];
    for (const key of Object.keys(message)) expect(allowed).toContain(key);
    expect(typeof message.id).toBe('string');
    expect(['user', 'agent']).toContain(message.from);
    expect(message.text.length).toBeGreaterThan(0);
    expect(message.at).toMatch(ISO);
    if (message.attachments !== undefined) {
      expect(message.attachments.length).toBeGreaterThan(0);
      for (const ref of message.attachments) expect(ref).toMatch(/^https:\/\/cdn\.ota\.com\//);
    }
  }
  const last = ticket.messages[ticket.messages.length - 1];
  expect(Date.parse(ticket.updatedAt)).toBeGreaterThanOrEqual(Date.parse(last.at));
}

function expectContactOptions(options) {
  const allowed = ['callback', 'chat', 'email', 'hours', 'phone', 'whatsapp'];
  for (const key of Object.keys(options)) expect(allowed).toContain(key);
  expect(typeof options.chat).toBe('boolean');
  expect(typeof options.callback).toBe('boolean');
  for (const key of ['phone', 'hours', 'whatsapp', 'email']) {
    if (options[key] !== undefined) expect(options[key].length).toBeGreaterThan(0);
  }
  if (options.phone !== undefined) expect(isPhone(options.phone)).toBe(true);
  if (options.whatsapp !== undefined) expect(isPhone(options.whatsapp)).toBe(true);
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
  it('are the four files the handlers read', () => {
    expect(readdirSync(resolve(FIXTURES, 'support')).sort()).toEqual([
      'callback.json',
      'chat.json',
      'contact-options.json',
      'tickets.json',
    ]);
  });

  it('describe the contact options of several markets and a default', () => {
    const { markets, booking } = fixture('support/contact-options.json');
    expect(Object.keys(markets)).toContain('default');
    expect(Object.keys(markets).length).toBeGreaterThan(2);
    for (const [code, options] of Object.entries(markets)) {
      if (code !== 'default') expect(code).toMatch(/^[A-Z]{2}$/);
      expectContactOptions(options);
    }
    // every switch has both positions somewhere, so a UI can be tried against each
    const all = Object.values(markets);
    expect(new Set(all.map((o) => o.chat)).size).toBe(2);
    expect(new Set(all.map((o) => o.callback)).size).toBe(2);
    expect(all.some((o) => o.whatsapp) && all.some((o) => !o.whatsapp)).toBe(true);
    expect(markets.default).toMatchObject({ chat: true, callback: true });
    expectContactOptions({ ...markets.default, ...booking });
  });

  it('seed one pending, one resolved and one closed ticket', () => {
    const tickets = fixture('support/tickets.json');
    tickets.forEach(expectTicket);
    expect(tickets.map((t) => t.id)).toEqual(SEEDED);
    expect(tickets.map((t) => t.status)).toEqual(['pending', 'resolved', 'closed']);
    const messageIds = tickets.flatMap((t) => t.messages.map((m) => m.id));
    expect(new Set(messageIds).size).toBe(messageIds.length);
    // newest first, and every conversation in order
    const updated = tickets.map((t) => Date.parse(t.updatedAt));
    expect([...updated].sort((a, b) => b - a)).toEqual(updated);
    for (const t of tickets) {
      const at = t.messages.map((m) => Date.parse(m.at));
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(t.messages[0].from).toBe('user');
      expect(Date.parse(t.updatedAt)).toBeLessThan(NOW);
    }
    expect(tickets.some((t) => t.messages.some((m) => m.attachments))).toBe(true);
  });

  it('configure callbacks and chat', () => {
    const callback = fixture('support/callback.json');
    expect(Number.isInteger(callback.etaMinutes) && callback.etaMinutes > 0).toBe(true);
    expect(Number.isInteger(callback.maxDaysAhead) && callback.maxDaysAhead > 0).toBe(true);
    const chat = fixture('support/chat.json');
    expect(chat.provider.length).toBeGreaterThan(0);
    expect(Number.isInteger(chat.ttlSec) && chat.ttlSec > 0).toBe(true);
  });
});

// ── exports and routes ───────────────────────────────────────────────────────────────────────────

describe('createHandlers', () => {
  it('registers every support.* route exactly once, at the paths of the endpoint table', () => {
    const table = createEndpoints().all();
    const keys = Object.keys(table).filter((k) => k.startsWith('support.'));
    expect(keys).toEqual([
      'support.callback.request',
      'support.chat.token',
      'support.contactOptions',
      'support.tickets.close',
      'support.tickets.create',
      'support.tickets.get',
      'support.tickets.list',
      'support.tickets.reply',
    ]);
    const expected = keys
      .map((k) => `${table[k].method} ${BASE}${table[k].path.replace('{id}', ':id')}`)
      .sort();
    const routes = (list) => list.map((h) => `${h.info.method} ${h.info.path}`).sort();
    expect(routes(handlers)).toEqual(expected);
    expect(routes(createHandlers())).toEqual(expected);
    expect(new Set(expected).size).toBe(8);
    for (const route of expected) expect(route).toContain('/v1/support/');
    // tolerant of junk options
    expect(createHandlers(null)).toHaveLength(8);
    expect(createHandlers({ db: {}, limits: 'none', scenarios: [] })).toHaveLength(8);
  });

  it('answers out of the box with the default handlers', async () => {
    server.use(...handlers);
    const options = await call('GET', '/v1/support/contact-options');
    expect(options.status).toBe(200);
    expectContactOptions(options.json.data);
    const list = await call('GET', '/v1/support/tickets');
    expect(list.json.data.map((t) => t.id)).toEqual(SEEDED);
  });

  it('follows baseUrl and endpoint overrides', async () => {
    const other = 'https://sandbox.ota.test/';
    server.use(
      ...createHandlers({
        baseUrl: other,
        now: () => NOW,
        endpoints: {
          'support.tickets.get': '/help/cases/{id}',
          'support.contactOptions': { method: 'GET', path: 'https://help.ota.test/contact' },
        },
      })
    );
    const ticket = await call('GET', '/help/cases/tkt_2', { base: 'https://sandbox.ota.test' });
    expect(ticket.json.data.id).toBe('tkt_2');
    const list = await call('GET', '/v1/support/tickets', { base: 'https://sandbox.ota.test' });
    expect(list.json.data).toHaveLength(3);
    const contact = await call('GET', '/contact', { base: 'https://help.ota.test' });
    expect(contact.json.data.chat).toBe(true);
    // problem types stay canonical whatever the origin
    const missing = await call('GET', '/help/cases/nope', { base: 'https://sandbox.ota.test' });
    expectProblem(missing, 404, 'NOT_FOUND');
  });

  it('can add latency', async () => {
    backend({ delayMs: 40 });
    const started = Date.now();
    await call('GET', '/v1/support/contact-options');
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });
});

// ── contact options ──────────────────────────────────────────────────────────────────────────────

describe('GET /v1/support/contact-options', () => {
  it('answers the default market without credentials', async () => {
    backend();
    const res = await call('GET', '/v1/support/contact-options', { auth: false });
    expect(res.status).toBe(200);
    expect(Object.keys(res.json)).toEqual(['data']);
    expectContactOptions(res.json.data);
    expect(res.json.data).toEqual(fixture('support/contact-options.json').markets.default);
  });

  it('answers per market: query parameter first, then X-Market, else the default', async () => {
    backend();
    const { markets } = fixture('support/contact-options.json');
    const byQuery = await call('GET', '/v1/support/contact-options?market=in');
    expect(byQuery.json.data).toEqual(markets.IN);
    const byHeader = await call('GET', '/v1/support/contact-options', {
      headers: { 'X-Market': 'AE' },
    });
    expect(byHeader.json.data).toEqual(markets.AE);
    const both = await call('GET', '/v1/support/contact-options?market=GB', {
      headers: { 'X-Market': 'AE' },
    });
    expect(both.json.data).toEqual(markets.GB);
    const unknown = await call('GET', '/v1/support/contact-options?market=ZZ');
    expect(unknown.json.data).toEqual(markets.default);
    for (const res of [byQuery, byHeader, both, unknown]) expectContactOptions(res.json.data);
  });

  it('overlays the priority line for a booking', async () => {
    backend();
    const { markets, booking } = fixture('support/contact-options.json');
    const res = await call('GET', '/v1/support/contact-options?market=GB&bookingId=bkg_sample');
    expect(res.json.data).toEqual({ ...markets.GB, ...booking });
    expect(res.json.data.callback).toBe(true);
    expectContactOptions(res.json.data);
  });

  it('rejects a malformed market and an unknown booking', async () => {
    backend();
    const bad = await call('GET', '/v1/support/contact-options?market=not%20a%20market');
    expectProblem(bad, 422, 'VALIDATION_FAILED');
    expect(pointers(bad)).toEqual(['market:format']);
    const missing = await call('GET', '/v1/support/contact-options?bookingId=bkg_missing');
    expectProblem(missing, 404, 'NOT_FOUND');
  });

  it('takes other options through contactOptions / bookingContact', async () => {
    backend({
      contactOptions: {
        default: { chat: false, callback: false, email: 'hello@agency.test' },
        FR: { phone: '+33 1 55 55 01 42', chat: true, callback: false },
      },
      bookingContact: { hours: 'always' },
    });
    const fallback = await call('GET', '/v1/support/contact-options');
    expect(fallback.json.data).toEqual({
      chat: false,
      callback: false,
      email: 'hello@agency.test',
    });
    const france = await call('GET', '/v1/support/contact-options?market=FR&bookingId=b1');
    expect(france.json.data).toEqual({
      phone: '+33 1 55 55 01 42',
      chat: true,
      callback: false,
      hours: 'always',
    });
  });
});

// ── tickets: reads ───────────────────────────────────────────────────────────────────────────────

describe('GET /v1/support/tickets', () => {
  it('lists the tickets of the customer, most recently updated first', async () => {
    backend();
    const res = await call('GET', '/v1/support/tickets');
    expect(res.status).toBe(200);
    expect(Object.keys(res.json).sort()).toEqual(['data', 'meta']);
    res.json.data.forEach(expectTicket);
    expect(res.json.data.map((t) => t.id)).toEqual(SEEDED);
    expect(res.json.meta).toEqual({ hasMore: false, total: 3 });
    expect(res.json.data).toEqual(fixture('support/tickets.json'));
  });

  it('filters by status', async () => {
    backend();
    for (const status of STATUSES) {
      const res = await call('GET', `/v1/support/tickets?status=${status}`);
      expect(res.status).toBe(200);
      expect(res.json.data.every((t) => t.status === status)).toBe(true);
      expect(res.json.meta.total).toBe(res.json.data.length);
    }
    const open = await call('GET', '/v1/support/tickets?status=open');
    expect(open.json).toEqual({ data: [], meta: { hasMore: false, total: 0 } });
    const closed = await call('GET', '/v1/support/tickets?status=closed');
    expect(closed.json.data.map((t) => t.id)).toEqual(['tkt_3']);
  });

  it('pages with limit and cursor', async () => {
    backend({ pageSize: 2 });
    const first = await call('GET', '/v1/support/tickets');
    expect(first.json.data.map((t) => t.id)).toEqual(['tkt_1', 'tkt_2']);
    expect(first.json.meta).toEqual({ cursor: 'tkt_2', hasMore: true, total: 3 });
    const second = await call('GET', `/v1/support/tickets?cursor=${first.json.meta.cursor}`);
    expect(second.json.data.map((t) => t.id)).toEqual(['tkt_3']);
    expect(second.json.meta).toEqual({ hasMore: false, total: 3 });

    const one = await call('GET', '/v1/support/tickets?limit=1&cursor=tkt_1');
    expect(one.json.data.map((t) => t.id)).toEqual(['tkt_2']);
    expect(one.json.meta).toEqual({ cursor: 'tkt_2', hasMore: true, total: 3 });
    const all = await call('GET', '/v1/support/tickets?limit=100');
    expect(all.json.data).toHaveLength(3);
  });

  it('rejects an unknown status, limit or cursor', async () => {
    backend();
    const res = await call('GET', '/v1/support/tickets?status=archived&limit=0&cursor=tkt_nope');
    expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(pointers(res)).toEqual(['status:enum', 'limit:range', 'cursor:invalid']);
    for (const limit of ['101', '1.5', 'many']) {
      expectProblem(
        await call('GET', `/v1/support/tickets?limit=${limit}`),
        422,
        'VALIDATION_FAILED'
      );
    }
    // a cursor of another filter is not part of this list
    const cross = await call('GET', '/v1/support/tickets?status=closed&cursor=tkt_1');
    expect(pointers(cross)).toEqual(['cursor:invalid']);
  });

  it('needs credentials unless requireAuth is off', async () => {
    backend();
    const routes = [
      ['GET', '/v1/support/tickets'],
      ['GET', '/v1/support/tickets/tkt_1'],
      ['POST', '/v1/support/tickets', NEW_TICKET],
      ['POST', '/v1/support/tickets/tkt_1/messages', { message: 'Hello' }],
      ['POST', '/v1/support/tickets/tkt_1/close'],
    ];
    for (const [method, path, body] of routes) {
      const res = await call(method, path, { auth: false, body });
      expectProblem(res, 401, 'UNAUTHENTICATED');
      expect(res.json.reason).toBe('unauthenticated');
    }
    expect(db.collection('tickets').size).toBe(0);

    backend({ requireAuth: false });
    const open = await call('GET', '/v1/support/tickets', { auth: false });
    expect(open.status).toBe(200);
    expect(open.json.data).toHaveLength(3);
  });
});

describe('GET /v1/support/tickets/{id}', () => {
  it('answers one ticket with its conversation', async () => {
    backend();
    const res = await call('GET', '/v1/support/tickets/tkt_2');
    expect(res.status).toBe(200);
    expect(Object.keys(res.json)).toEqual(['data']);
    expectTicket(res.json.data);
    expect(res.json.data).toEqual(fixture('support/tickets.json')[1]);
    // a copy: changing the answer changes nothing
    expect(res.json.data).not.toBe(db.collection('tickets').get('tkt_2'));
  });

  it('answers 404 for an unknown ticket', async () => {
    backend();
    const res = await call('GET', '/v1/support/tickets/tkt_99');
    expectProblem(res, 404, 'NOT_FOUND');
    expect(res.json.detail).toContain('tkt_99');
  });
});

// ── tickets: create ──────────────────────────────────────────────────────────────────────────────

describe('POST /v1/support/tickets', () => {
  it('opens a ticket from JSON and lists it first', async () => {
    backend();
    const res = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, bookingId: 'bkg_sample', priority: 'urgent' },
    });
    expect(res.status).toBe(201);
    expectTicket(res.json.data);
    expect(res.json.data).toEqual({
      id: 'tkt_4',
      subject: 'Damaged suitcase',
      category: 'baggage',
      status: 'open',
      bookingId: 'bkg_sample',
      messages: [
        { id: 'msg_8', from: 'user', text: NEW_TICKET.message, at: '2026-12-14T10:00:00Z' },
      ],
      updatedAt: '2026-12-14T10:00:00Z',
    });
    const list = await call('GET', '/v1/support/tickets');
    expect(list.json.data.map((t) => t.id)).toEqual(['tkt_4', ...SEEDED]);
    expect(list.json.meta.total).toBe(4);
    const read = await call('GET', '/v1/support/tickets/tkt_4');
    expect(read.json.data).toEqual(res.json.data);
    expect(db.collection('tickets').get('tkt_4').status).toBe('open');
  });

  it('opens a ticket from multipart form data with attachments', async () => {
    backend();
    const res = await call('POST', '/v1/support/tickets', {
      body: form({ ...NEW_TICKET, bookingId: 'bkg_sample' }, [
        file('wheel one.jpg', 2048, 'image/jpeg'),
        file('report.pdf', 4096, ''),
        file('notes.txt', 16, 'text/plain;charset=utf-8'),
      ]),
    });
    expect(res.status).toBe(201);
    expectTicket(res.json.data);
    expect(res.json.data).toMatchObject({ id: 'tkt_4', bookingId: 'bkg_sample', status: 'open' });
    // ids never collide with the ones the seeded tickets refer to (att_1, att_2)
    expect(res.json.data.messages[0].attachments).toEqual([
      'https://cdn.ota.com/support/attachments/att_3/wheel%20one.jpg',
      'https://cdn.ota.com/support/attachments/att_4/report.pdf',
      'https://cdn.ota.com/support/attachments/att_5/notes.txt',
    ]);
    // the bytes themselves are not kept
    expect(JSON.stringify(db.collection('tickets').get('tkt_4')).length).toBeLessThan(1000);
  });

  it('stores the text of a multipart field as it was typed', async () => {
    backend();
    // a multipart encoder writes every line break as CR LF, whatever the customer typed
    const typed = 'Line one\nline two\n\nline four';
    const viaForm = await call('POST', '/v1/support/tickets', {
      body: form({ ...NEW_TICKET, message: typed }),
    });
    const viaJson = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, message: typed },
    });
    expect(viaForm.status).toBe(201);
    expect(viaForm.json.data.messages[0].text).toBe(typed);
    expect(viaJson.json.data.messages[0].text).toBe(typed);
    // and the limit counts what was typed: 5000 characters with line breaks still fit
    const long = `${'m'.repeat(2499)}\n${'m'.repeat(2498)}\nm`;
    expect(long).toHaveLength(5000);
    const atLimit = await call('POST', '/v1/support/tickets/tkt_1/messages', {
      body: form({ message: long }),
    });
    expect(atLimit.status).toBe(201);
    expect(atLimit.json.data.messages.at(-1).text).toBe(long);
  });

  it('keeps the attachment references of a JSON body', async () => {
    backend();
    const refs = ['https://cdn.ota.com/support/attachments/att_9/photo.png'];
    const res = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, attachments: refs },
    });
    expect(res.status).toBe(201);
    expect(res.json.data.messages[0].attachments).toEqual(refs);
    const bad = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, attachments: [{ name: 'photo.png' }] },
    });
    expect(pointers(bad)).toEqual(['/attachments:type']);
    const many = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, attachments: Array.from({ length: 6 }, (_, i) => `ref-${i}`) },
    });
    expect(pointers(many)).toEqual(['/attachments:max_files']);
  });

  it('validates the fields', async () => {
    backend();
    const empty = await call('POST', '/v1/support/tickets', { body: {} });
    expectProblem(empty, 422, 'VALIDATION_FAILED');
    expect(pointers(empty)).toEqual([
      '/category:required',
      '/subject:required',
      '/message:required',
    ]);
    const wrong = await call('POST', '/v1/support/tickets', {
      body: { category: 7, subject: 's'.repeat(201), message: 'm'.repeat(5001) },
    });
    expect(pointers(wrong)).toEqual([
      '/category:type',
      '/subject:max_length',
      '/message:max_length',
    ]);
    for (const body of ['[]', '"help"', 'not json']) {
      const res = await call('POST', '/v1/support/tickets', { body });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(pointers(res)).toEqual([':type']);
    }
    const blank = await call('POST', '/v1/support/tickets', {
      body: form({ category: 'baggage', subject: '  ', message: '' }),
    });
    expect(pointers(blank)).toEqual(['/subject:type', '/message:required']);
    const missing = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, bookingId: 'bkg_missing' },
    });
    expectProblem(missing, 404, 'NOT_FOUND');
    // a booking id is a string (a number is read as one); anything else is not dropped silently
    for (const bookingId of [{ id: 'bkg_sample' }, ['bkg_sample'], true]) {
      const res = await call('POST', '/v1/support/tickets', {
        body: { ...NEW_TICKET, bookingId },
      });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(pointers(res)).toEqual(['/bookingId:type']);
    }
    expect((await call('GET', '/v1/support/tickets')).json.meta.total).toBe(3);
    const numbered = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, bookingId: 4711 },
    });
    expect(numbered.json.data.bookingId).toBe('4711');
  });

  it('enforces the attachment limits', async () => {
    backend({ limits: { maxFiles: 3, maxFileBytes: 100, maxTotalBytes: 150 } });
    const res = await call('POST', '/v1/support/tickets', {
      body: form(NEW_TICKET, [
        file('a.png', 90, 'image/png'),
        file('b.pdf', 101, 'application/pdf'),
        file('c.exe', 10, 'application/x-msdownload'),
        file('d.gif', 0, 'image/gif'),
      ]),
    });
    expectProblem(res, 422, 'VALIDATION_FAILED');
    expect(pointers(res)).toEqual([
      '/attachments:max_files',
      '/attachments/1:file_size',
      '/attachments/2:file_type',
      '/attachments/3:file_empty',
      '/attachments:total_size',
    ]);
    expect(res.json.errors[1].detail).toContain('b.pdf');
    expect((await call('GET', '/v1/support/tickets')).json.meta.total).toBe(3);

    const strayFile = new FormData();
    for (const [key, value] of Object.entries(NEW_TICKET)) strayFile.append(key, value);
    strayFile.append('avatar', file('me.png', 10, 'image/png'));
    const stray = await call('POST', '/v1/support/tickets', { body: strayFile });
    expect(pointers(stray)).toEqual(['/avatar:type']);

    // the defaults are those of the SDK: five files, common image types, PDF and text
    backend();
    const tooMany = await call('POST', '/v1/support/tickets', {
      body: form(
        NEW_TICKET,
        Array.from({ length: 6 }, (_, i) => file(`p${i}.png`, 8, 'image/png'))
      ),
    });
    expect(pointers(tooMany)).toEqual(['/attachments:max_files']);
    const zipped = await call('POST', '/v1/support/tickets', {
      body: form(NEW_TICKET, [file('all.zip', 8, 'application/zip')]),
    });
    expect(pointers(zipped)).toEqual(['/attachments/0:file_type']);

    backend({ limits: { types: ['image/*'] } });
    const image = await call('POST', '/v1/support/tickets', {
      body: form(NEW_TICKET, [file('x.avif', 8, 'image/avif')]),
    });
    expect(image.status).toBe(201);
    const pdf = await call('POST', '/v1/support/tickets', {
      body: form(NEW_TICKET, [file('x.pdf', 8, 'application/pdf')]),
    });
    expect(pointers(pdf)).toEqual(['/attachments/0:file_type']);
  });

  it('answers the first ticket again for a repeated Idempotency-Key', async () => {
    backend();
    const headers = { 'Idempotency-Key': 'key-1' };
    const first = await call('POST', '/v1/support/tickets', { body: NEW_TICKET, headers });
    expect(first.status).toBe(201);
    const again = await call('POST', '/v1/support/tickets', {
      body: { ...NEW_TICKET, subject: 'Something else' },
      headers,
    });
    expect(again.status).toBe(200);
    expect(again.json.data).toEqual(first.json.data);
    expect(db.collection('tickets').size).toBe(4);
    const other = await call('POST', '/v1/support/tickets', {
      body: NEW_TICKET,
      headers: { 'Idempotency-Key': 'key-2' },
    });
    expect(other.status).toBe(201);
    expect(other.json.data.id).toBe('tkt_5');
  });

  it('lets an agent answer at once with autoReply', async () => {
    backend({ autoReply: true });
    const res = await call('POST', '/v1/support/tickets', { body: NEW_TICKET });
    expectTicket(res.json.data);
    expect(res.json.data.status).toBe('pending');
    expect(res.json.data.messages.map((m) => m.from)).toEqual(['user', 'agent']);
    expect(new Set(res.json.data.messages.map((m) => m.id)).size).toBe(2);

    backend({ autoReply: 'We are on it.' });
    const custom = await call('POST', '/v1/support/tickets', { body: NEW_TICKET });
    expect(custom.json.data.messages[1].text).toBe('We are on it.');
  });
});

// ── tickets: reply and close ─────────────────────────────────────────────────────────────────────

describe('POST /v1/support/tickets/{id}/messages', () => {
  it('adds the message, re-opens the ticket and moves it to the top', async () => {
    backend();
    const res = await call('POST', '/v1/support/tickets/tkt_2/messages', {
      body: { message: '  The GSTIN is wrong.  ' },
    });
    expect(res.status).toBe(201);
    expectTicket(res.json.data);
    expect(res.json.data).toMatchObject({
      id: 'tkt_2',
      status: 'open',
      updatedAt: '2026-12-14T10:00:00Z',
    });
    expect(res.json.data.messages).toHaveLength(3);
    expect(res.json.data.messages[2]).toEqual({
      id: 'msg_8',
      from: 'user',
      text: 'The GSTIN is wrong.',
      at: '2026-12-14T10:00:00Z',
    });
    const list = await call('GET', '/v1/support/tickets');
    expect(list.json.data.map((t) => t.id)).toEqual(['tkt_2', 'tkt_1', 'tkt_3']);

    // two writes in the same instant: the later one sorts first
    await call('POST', '/v1/support/tickets/tkt_1/messages', { body: { message: '4242' } });
    const after = await call('GET', '/v1/support/tickets?status=open');
    expect(after.json.data.map((t) => t.id)).toEqual(['tkt_1', 'tkt_2']);
  });

  it('accepts multipart form data with attachments', async () => {
    backend();
    const res = await call('POST', '/v1/support/tickets/tkt_1/messages', {
      body: form({ message: 'Statement attached.' }, [
        file('statement.pdf', 1024, 'application/pdf'),
      ]),
    });
    expect(res.status).toBe(201);
    expectTicket(res.json.data);
    expect(res.json.data.messages[2]).toMatchObject({
      from: 'user',
      text: 'Statement attached.',
      attachments: ['https://cdn.ota.com/support/attachments/att_3/statement.pdf'],
    });
  });

  it('validates the message and the attachments', async () => {
    backend({ limits: { maxFiles: 1 } });
    const empty = await call('POST', '/v1/support/tickets/tkt_1/messages', { body: {} });
    expectProblem(empty, 422, 'VALIDATION_FAILED');
    expect(pointers(empty)).toEqual(['/message:required']);
    const long = await call('POST', '/v1/support/tickets/tkt_1/messages', {
      body: { message: 'm'.repeat(5001) },
    });
    expect(pointers(long)).toEqual(['/message:max_length']);
    const files = await call('POST', '/v1/support/tickets/tkt_1/messages', {
      body: form({ message: 'Two files' }, [
        file('a.png', 8, 'image/png'),
        file('b.png', 8, 'image/png'),
      ]),
    });
    expect(pointers(files)).toEqual(['/attachments:max_files']);
    expect(db.collection('tickets').get('tkt_1').messages).toHaveLength(2);
  });

  it('answers 409 for a closed ticket and 404 for an unknown one', async () => {
    backend();
    const closed = await call('POST', '/v1/support/tickets/tkt_3/messages', {
      body: { message: 'Hello?' },
    });
    expectProblem(closed, 409, 'CONFLICT');
    expect(closed.json).toMatchObject({ reason: 'ticket_closed', ticketId: 'tkt_3' });
    expect(db.collection('tickets').get('tkt_3').messages).toHaveLength(3);
    const missing = await call('POST', '/v1/support/tickets/tkt_99/messages', {
      body: { message: 'Hello?' },
    });
    expectProblem(missing, 404, 'NOT_FOUND');
  });

  it('does not add a message twice for a repeated Idempotency-Key', async () => {
    backend();
    const headers = { 'Idempotency-Key': 'reply-1' };
    const body = { message: 'Card ending 4242.' };
    const first = await call('POST', '/v1/support/tickets/tkt_1/messages', { body, headers });
    expect(first.status).toBe(201);
    const again = await call('POST', '/v1/support/tickets/tkt_1/messages', { body, headers });
    expect(again.status).toBe(200);
    expect(again.json.data).toEqual(first.json.data);
    expect(again.json.data.messages).toHaveLength(3);
    // the same key on another ticket is another request
    const other = await call('POST', '/v1/support/tickets/tkt_2/messages', { body, headers });
    expect(other.status).toBe(201);
  });

  it('leaves the ticket pending after an automatic agent reply', async () => {
    backend({ autoReply: true });
    const res = await call('POST', '/v1/support/tickets/tkt_2/messages', {
      body: { message: 'Still wrong.' },
    });
    expect(res.json.data.status).toBe('pending');
    expect(res.json.data.messages.slice(-2).map((m) => m.from)).toEqual(['user', 'agent']);
    expectTicket(res.json.data);
  });
});

describe('POST /v1/support/tickets/{id}/close', () => {
  it('closes the ticket, once', async () => {
    let clock = NOW;
    db = createMockDb({ now: () => clock });
    server.use(...createHandlers({ db, now: () => clock }));
    const res = await call('POST', '/v1/support/tickets/tkt_1/close');
    expect(res.status).toBe(200);
    expectTicket(res.json.data);
    expect(res.json.data).toMatchObject({
      id: 'tkt_1',
      status: 'closed',
      updatedAt: '2026-12-14T10:00:00Z',
    });
    expect(res.json.data.messages).toHaveLength(2);

    clock += 5 * MINUTE_MS;
    const again = await call('POST', '/v1/support/tickets/tkt_1/close', { body: {} });
    expect(again.status).toBe(200);
    expect(again.json.data).toEqual(res.json.data);

    const closed = await call('GET', '/v1/support/tickets?status=closed');
    expect(closed.json.data.map((t) => t.id)).toEqual(['tkt_1', 'tkt_3']);
    const reply = await call('POST', '/v1/support/tickets/tkt_1/messages', {
      body: { message: 'One more thing' },
    });
    expectProblem(reply, 409, 'CONFLICT');
  });

  it('answers 404 for an unknown ticket', async () => {
    backend();
    expectProblem(await call('POST', '/v1/support/tickets/tkt_99/close'), 404, 'NOT_FOUND');
  });
});

// ── shared state ─────────────────────────────────────────────────────────────────────────────────

describe('state', () => {
  it('is shared through options.db and private otherwise', async () => {
    const shared = createMockDb({ now: () => NOW });
    server.use(
      ...createHandlers({ db: shared, now: () => NOW }),
      ...createHandlers({ db: shared, now: () => NOW, baseUrl: 'https://b.ota.test' }),
      ...createHandlers({ now: () => NOW, baseUrl: 'https://c.ota.test' })
    );
    const created = await call('POST', '/v1/support/tickets', { body: NEW_TICKET });
    expect(created.json.data.id).toBe('tkt_4');
    const viaB = await call('GET', '/v1/support/tickets', { base: 'https://b.ota.test' });
    expect(viaB.json.data.map((t) => t.id)).toEqual(['tkt_4', ...SEEDED]);
    await call('POST', '/v1/support/tickets/tkt_4/close', { base: 'https://b.ota.test' });
    const viaA = await call('GET', '/v1/support/tickets/tkt_4');
    expect(viaA.json.data.status).toBe('closed');
    // another file sharing the db sees the records
    expect([...shared.collection('tickets').keys()]).toEqual([...SEEDED, 'tkt_4']);
    expectTicket(shared.collection('tickets').get('tkt_4'));

    const viaC = await call('GET', '/v1/support/tickets', { base: 'https://c.ota.test' });
    expect(viaC.json.data.map((t) => t.id)).toEqual(SEEDED);
  });

  it('seeds once, never over existing records, and again after a reset', async () => {
    const own = createMockDb({ now: () => NOW });
    const mine = {
      id: 'tkt_1',
      subject: 'Put there by a test',
      category: 'other',
      status: 'open',
      messages: [{ id: 'msg_1', from: 'user', text: 'Hi', at: '2026-12-01T00:00:00Z' }],
      updatedAt: '2026-12-01T00:00:00Z',
    };
    own.collection('tickets').set('tkt_1', mine);
    server.use(...createHandlers({ db: own, now: () => NOW }));
    const list = await call('GET', '/v1/support/tickets');
    expect(list.json.data).toEqual([mine]);
    // new ids skip the ones in use
    const created = await call('POST', '/v1/support/tickets', { body: NEW_TICKET });
    expect(created.json.data.id).toBe('tkt_2');
    expect(created.json.data.messages[0].id).toBe('msg_2');

    own.reset();
    const fresh = await call('GET', '/v1/support/tickets');
    expect(fresh.json.data.map((t) => t.id)).toEqual(SEEDED);
    // removing a record by hand is seen at once
    own.collection('tickets').delete('tkt_2');
    expectProblem(await call('GET', '/v1/support/tickets/tkt_2'), 404, 'NOT_FOUND');
  });

  it('takes other seeds through options.tickets', async () => {
    backend({ tickets: [] });
    const none = await call('GET', '/v1/support/tickets');
    expect(none.json).toEqual({ data: [], meta: { hasMore: false, total: 0 } });
    const first = await call('POST', '/v1/support/tickets', { body: NEW_TICKET });
    expect(first.json.data.id).toBe('tkt_1');

    backend({
      tickets: [
        { subject: 'No id, no status', category: 'other', messages: [] },
        'junk',
        { id: 'case-7', subject: 'Seven', category: 'other', status: 'resolved', messages: [] },
      ],
    });
    const seeded = await call('GET', '/v1/support/tickets');
    expect(seeded.json.data.map((t) => [t.id, t.status, t.updatedAt])).toEqual([
      ['tkt_1', 'open', '2026-12-14T10:00:00Z'],
      ['case-7', 'resolved', '2026-12-14T10:00:00Z'],
    ]);
  });
});

// ── callbacks ────────────────────────────────────────────────────────────────────────────────────

describe('POST /v1/support/callbacks', () => {
  it('schedules a callback without credentials', async () => {
    backend();
    const res = await call('POST', '/v1/support/callbacks', {
      auth: false,
      body: { phone: { ...PHONE, type: 'mobile' }, topic: 'refund', bookingId: 'bkg_sample' },
    });
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ data: { id: 'cb_1', eta: '2026-12-14T10:15:00Z' } });
    expect(db.collection('support.callbacks').get('cb_1')).toMatchObject({
      id: 'cb_1',
      eta: '2026-12-14T10:15:00Z',
      phone: { countryCode: '91', number: '9811012345', type: 'mobile' },
      topic: 'refund',
      bookingId: 'bkg_sample',
      status: 'scheduled',
    });
  });

  it('honours a preferred time within the allowed window', async () => {
    backend({ callback: { etaMinutes: 5, maxDaysAhead: 2 } });
    const preferred = await call('POST', '/v1/support/callbacks', {
      body: { phone: PHONE, preferredTime: '2026-12-15T09:30:00+05:30' },
    });
    expect(preferred.json.data).toEqual({ id: 'cb_1', eta: '2026-12-15T04:00:00Z' });
    const asap = await call('POST', '/v1/support/callbacks', {
      body: { phone: { countryCode: '+44', number: '20 5550 0142' } },
    });
    expect(asap.json.data).toEqual({ id: 'cb_2', eta: '2026-12-14T10:05:00Z' });

    const cases = [
      ['tomorrow', 'format'],
      ['2026-12-15T09:30:00', 'format'],
      [1765792800000, 'format'],
      // no real instant: Date.parse would roll these over (31 November into 1 December, a past day)
      ['2026-11-31T10:00:00Z', 'format'],
      ['2026-12-15T24:00:00Z', 'format'],
      ['2026-12-15T10:00:00+24:00', 'format'],
      ['2026-12-14T10:00:00Z', 'past'],
      [new Date(NOW + 2 * DAY_MS + MINUTE_MS).toISOString(), 'too_far'],
    ];
    for (const [preferredTime, code] of cases) {
      const res = await call('POST', '/v1/support/callbacks', {
        body: { phone: { countryCode: '1', number: '4155550142' }, preferredTime },
      });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(pointers(res)).toEqual([`/preferredTime:${code}`]);
    }
  });

  it('validates the phone and the topic', async () => {
    backend();
    const cases = [
      [{}, ['/phone:required']],
      [{ phone: '+919811012345' }, ['/phone:format']],
      [{ phone: { countryCode: '0', number: '9811012345' } }, ['/phone:format']],
      [{ phone: { countryCode: '91', number: '12' } }, ['/phone:format']],
      // E.164: 15 digits at most, dial code included (what the SDK's isPhone accepts)
      [{ phone: { countryCode: '999', number: '12345678901234' } }, ['/phone:format']],
      [{ phone: { ...PHONE, type: 'pager' } }, ['/phone/type:enum']],
      [{ phone: PHONE, bookingId: { id: 'bkg_sample' } }, ['/bookingId:type']],
      [{ phone: PHONE, topic: 't'.repeat(201) }, ['/topic:max_length']],
    ];
    for (const [body, expected] of cases) {
      const res = await call('POST', '/v1/support/callbacks', { body });
      expectProblem(res, 422, 'VALIDATION_FAILED');
      expect(pointers(res)).toEqual(expected);
    }
    expect(pointers(await call('POST', '/v1/support/callbacks', { body: '[]' }))).toEqual([
      ':type',
    ]);
    const missing = await call('POST', '/v1/support/callbacks', {
      body: { phone: PHONE, bookingId: 'bkg_missing' },
    });
    expectProblem(missing, 404, 'NOT_FOUND');
    expect(db.collection('support.callbacks').size).toBe(0);
    // the longest number the SDK lets through is accepted
    const longest = { countryCode: '999', number: '123456789012' };
    expect(isPhone(longest)).toBe(true);
    expect(isPhone({ countryCode: '999', number: '12345678901234' })).toBe(false);
    expect((await call('POST', '/v1/support/callbacks', { body: { phone: longest } })).status).toBe(
      201
    );
  });

  it('answers 409 while a callback is scheduled for the same number', async () => {
    let clock = NOW;
    db = createMockDb({ now: () => clock });
    server.use(...createHandlers({ db, now: () => clock }));
    const first = await call('POST', '/v1/support/callbacks', { body: { phone: PHONE } });
    expect(first.status).toBe(201);
    const again = await call('POST', '/v1/support/callbacks', {
      body: { phone: { countryCode: '+91', number: '98110 12345' } },
    });
    expectProblem(again, 409, 'CONFLICT');
    expect(again.json).toMatchObject({ reason: 'callback_pending', callbackId: 'cb_1' });
    // another number is fine
    const other = await call('POST', '/v1/support/callbacks', {
      body: { phone: { countryCode: '91', number: '9811099999' } },
    });
    expect(other.json.data.id).toBe('cb_2');
    // once the agent has called, a new callback can be asked for
    clock += 16 * MINUTE_MS;
    const later = await call('POST', '/v1/support/callbacks', { body: { phone: PHONE } });
    expect(later.status).toBe(201);
    expect(later.json.data).toEqual({ id: 'cb_3', eta: '2026-12-14T10:31:00Z' });
  });

  it('answers the first callback again for a repeated Idempotency-Key', async () => {
    backend();
    const headers = { 'Idempotency-Key': 'cb-key' };
    const first = await call('POST', '/v1/support/callbacks', { body: { phone: PHONE }, headers });
    const again = await call('POST', '/v1/support/callbacks', { body: { phone: PHONE }, headers });
    expect(again.status).toBe(200);
    expect(again.json).toEqual(first.json);
    expect(db.collection('support.callbacks').size).toBe(1);
  });

  it('answers 409 where the market offers no callback, unless a booking has the priority line', async () => {
    backend();
    const none = await call('POST', '/v1/support/callbacks', {
      body: { phone: PHONE },
      headers: { 'X-Market': 'GB' },
    });
    expectProblem(none, 409, 'CONFLICT');
    expect(none.json.reason).toBe('callback_unavailable');
    const byBody = await call('POST', '/v1/support/callbacks', {
      body: { phone: PHONE, market: 'GB' },
    });
    expectProblem(byBody, 409, 'CONFLICT');
    const booked = await call('POST', '/v1/support/callbacks', {
      body: { phone: PHONE, bookingId: 'bkg_sample' },
      headers: { 'X-Market': 'GB' },
    });
    expect(booked.status).toBe(201);
  });
});

// ── chat ─────────────────────────────────────────────────────────────────────────────────────────

describe('POST /v1/support/chat/token', () => {
  it('mints a short-lived token that must not be cached', async () => {
    backend();
    const first = await call('POST', '/v1/support/chat/token', { body: {} });
    expect(first.status).toBe(200);
    expect(Object.keys(first.json)).toEqual(['data']);
    expect(Object.keys(first.json.data).sort()).toEqual(['expiresAt', 'provider', 'token']);
    expect(first.json.data).toMatchObject({
      provider: 'intercom',
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expect(first.json.data.token).toMatch(/^mock-chat-user-1-/);
    expect(first.headers.get('cache-control')).toBe('no-store');

    const second = await call('POST', '/v1/support/chat/token', {
      body: { bookingId: 'bkg_sample' },
    });
    expect(second.json.data.token).not.toBe(first.json.data.token);
    // no body at all, and no credentials: a visitor token
    const visitor = await call('POST', '/v1/support/chat/token', { auth: false });
    expect(visitor.status).toBe(200);
    expect(visitor.json.data.token).toMatch(/^mock-chat-visitor-3-/);
  });

  it('takes the vendor and lifetime from options.chat', async () => {
    backend({ chat: { provider: 'zendesk', ttlSec: 60 } });
    const res = await call('POST', '/v1/support/chat/token', { body: {} });
    expect(res.json.data).toMatchObject({ provider: 'zendesk', expiresAt: '2026-12-14T10:01:00Z' });
  });

  it('answers 409 where the market has no chat, 404 for an unknown booking, 422 for a bad body', async () => {
    backend();
    const none = await call('POST', '/v1/support/chat/token', {
      body: {},
      headers: { 'X-Market': 'AE' },
    });
    expectProblem(none, 409, 'CONFLICT');
    expect(none.json.reason).toBe('chat_unavailable');
    const missing = await call('POST', '/v1/support/chat/token', {
      body: { bookingId: 'bkg_missing' },
    });
    expectProblem(missing, 404, 'NOT_FOUND');
    const bad = await call('POST', '/v1/support/chat/token', { body: '["x"]' });
    expectProblem(bad, 422, 'VALIDATION_FAILED');
  });
});

// ── scenarios ────────────────────────────────────────────────────────────────────────────────────

describe('scenarios', () => {
  const ROUTES = [
    ['GET', '/v1/support/contact-options'],
    ['POST', '/v1/support/tickets', NEW_TICKET],
    ['GET', '/v1/support/tickets'],
    ['GET', '/v1/support/tickets/tkt_1'],
    ['POST', '/v1/support/tickets/tkt_1/messages', { message: 'Hello' }],
    ['POST', '/v1/support/tickets/tkt_1/close'],
    ['POST', '/v1/support/callbacks', { phone: PHONE }],
    ['POST', '/v1/support/chat/token', {}],
  ];

  it('are selected per request with X-Mock-Scenario, on every route', async () => {
    backend({ retryAfterSec: 7 });
    for (const [method, path, body] of ROUTES) {
      const failed = await call(method, path, {
        body,
        headers: { 'X-Mock-Scenario': 'server-error' },
      });
      expectProblem(failed, 500, 'INTERNAL_ERROR');
      const down = await call(method, path, {
        body,
        headers: { 'X-Mock-Scenario': 'unavailable' },
      });
      expectProblem(down, 503, 'SERVER_UNAVAILABLE');
      expect(down.headers.get('retry-after')).toBe('7');
      const limited = await call(method, path, {
        body,
        headers: { 'X-Mock-Scenario': 'rate-limited' },
      });
      expectProblem(limited, 429, 'RATE_LIMITED');
      expect(limited.headers.get('retry-after')).toBe('7');
      expect(limited.json.retryAfter).toBe(7);
    }
    // nothing was written meanwhile
    expect(db.collection('tickets').size).toBe(0);
    expect(db.collection('support.callbacks').size).toBe(0);
    // an unknown scenario is ignored
    const fine = await call('GET', '/v1/support/tickets', {
      headers: { 'X-Mock-Scenario': 'meltdown' },
    });
    expect(fine.status).toBe(200);
  });

  it('are forced per route or for all of them through options.scenarios', async () => {
    backend({
      scenarios: { 'support.tickets.list': 'empty', 'support.chat.token': 'unavailable' },
    });
    const empty = await call('GET', '/v1/support/tickets');
    expect(empty.json).toEqual({ data: [], meta: { hasMore: false, total: 0 } });
    expectProblem(
      await call('POST', '/v1/support/chat/token', { body: {} }),
      503,
      'SERVER_UNAVAILABLE'
    );
    // the other routes work, and the header wins over the option
    expect((await call('GET', '/v1/support/tickets/tkt_1')).status).toBe(200);
    const header = await call('GET', '/v1/support/tickets', {
      headers: { 'X-Mock-Scenario': 'rate-limited' },
    });
    expectProblem(header, 429, 'RATE_LIMITED');
    // an empty list still needs credentials
    expectProblem(
      await call('GET', '/v1/support/tickets', { auth: false }),
      401,
      'UNAUTHENTICATED'
    );

    backend({ scenarios: { '*': 'server-error' } });
    for (const [method, path, body] of ROUTES) {
      expectProblem(await call(method, path, { body }), 500, 'INTERNAL_ERROR');
    }
  });

  it('ignore "empty" on the routes that answer one record', async () => {
    backend();
    const headers = { 'X-Mock-Scenario': 'empty' };
    const ticket = await call('GET', '/v1/support/tickets/tkt_1', { headers });
    expect(ticket.json.data.id).toBe('tkt_1');
    const options = await call('GET', '/v1/support/contact-options', { headers });
    expectContactOptions(options.json.data);
  });

  it('number the problems of a backend and echo a request id', async () => {
    backend();
    const first = await call('GET', '/v1/support/tickets/nope');
    const second = await call('GET', '/v1/support/tickets/nope');
    expect([first.json.requestId, second.json.requestId]).toEqual(['req_mock_1', 'req_mock_2']);
    const echoed = await call('GET', '/v1/support/tickets/nope', {
      headers: { 'X-Request-Id': 'req_from_client' },
    });
    expect(echoed.json.requestId).toBe('req_from_client');
  });
});
