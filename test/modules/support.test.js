// Tests for src/modules/support.js: every documented function of `client.support` against the MSW
// handlers of src/mock/handlers/support.js — happy paths (JSON and multipart), local validation
// (fields and attachment limits), problem documents mapped to SdkError subclasses, the
// `support:ticketUpdated` event, slice transitions, access gating, session changes and destroy().
import { describe, it, expect, afterEach, vi } from 'vitest';
import { http, HttpResponse, delay } from 'msw';
import { server } from '../setup.js';
import { createTestClient, createTestContext, TEST_USER } from '../helpers/ctx.js';
import { createSupportModule } from '../../src/modules/support.js';
import { createHandlers } from '../../src/mock/handlers/support.js';
import { createMockDb } from '../../src/mock/db.js';
import {
  AbortError,
  ApiError,
  AuthError,
  ConflictError,
  NotFoundError,
  RateLimitError,
  UnprocessableError,
  UnsupportedError,
  ValidationError,
} from '../../src/errors/index.js';

const BASE = 'https://api.ota.com';
const NOW = Date.parse('2026-12-14T10:00:00Z');
const MINUTE_MS = 60 * 1000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Contexts built by a test, destroyed afterwards; and whatever else a test wants undone. */
const open = [];
const cleanups = [];

afterEach(() => {
  while (open.length) open.pop().destroy();
  while (cleanups.length) cleanups.pop()();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/**
 * A module on a fresh context, talking to a fresh mock backend.
 * @param {{ backend?: object, authenticated?: boolean, guest?: boolean, config?: object, modules?: object, timers?: object }} [options]
 */
function setup(options = {}) {
  const { backend, ...rest } = options;
  const db = createMockDb({ now: () => NOW });
  server.use(...createHandlers({ db, now: () => NOW, ...(backend || {}) }));
  const t = createTestContext({ now: NOW, authenticated: true, ...rest });
  open.push(t);
  const support = createSupportModule(t.ctx);
  return { ...t, support, db, state: () => t.store.get('support') };
}

/** `METHOD path?query` of every request that reached the network. */
function calls(t) {
  return t
    .emitted('http:request')
    .filter((e) => !e.payload.fromCache)
    .map((e) => `${e.payload.method} ${String(e.payload.url).replace(BASE, '')}`);
}

/**
 * Record what really goes over the wire: method, path, headers and the body (parsed JSON, or the
 * `FormData` of a multipart request). Await `settled()` before reading the bodies.
 */
function wire() {
  const seen = [];
  const pending = [];
  const onStart = ({ request }) => {
    const type = request.headers.get('content-type') || '';
    const entry = {
      method: request.method,
      path: request.url.replace(BASE, ''),
      headers: Object.fromEntries(request.headers),
      multipart: type.includes('multipart/form-data'),
      body: undefined,
    };
    seen.push(entry);
    const copy = request.clone();
    pending.push(
      (entry.multipart ? copy.formData() : copy.text()).then(
        (body) => {
          entry.body = typeof body === 'string' ? (body ? JSON.parse(body) : undefined) : body;
        },
        () => undefined
      )
    );
  };
  server.events.on('request:start', onStart);
  cleanups.push(() => server.events.removeListener('request:start', onStart));
  return { seen, settled: () => Promise.all(pending) };
}

/** Run `fn`, returning what it rejects with (fails when it resolves). */
async function rejection(fn) {
  let rejected = false;
  let error;
  try {
    await fn();
  } catch (e) {
    rejected = true;
    error = e;
  }
  expect(rejected, 'expected a rejection').toBe(true);
  return error;
}

/** Wait (a few milliseconds at most) until `condition()` holds. */
async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await delay(2);
  expect(condition()).toBe(true);
}

/** A handler that holds `METHOD path` until `release()` is called, then answers `{ data }`. */
function gated(method, path, data) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  server.use(
    http[method](`${BASE}${path}`, async () => {
      await gate;
      return HttpResponse.json({ data });
    })
  );
  return release;
}

/**
 * Timers for a test context that count what is still armed (the SDK's own timers only: the ones
 * of the HTTP mock underneath are not its business).
 */
function trackedTimers() {
  const active = new Set();
  return {
    active,
    timers: {
      setTimeout: (fn, ms) => {
        const handle = setTimeout(() => {
          active.delete(handle);
          fn();
        }, ms);
        active.add(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        active.delete(handle);
        clearTimeout(handle);
      },
      setInterval: (fn, ms) => {
        const handle = setInterval(fn, ms);
        active.add(handle);
        return handle;
      },
      clearInterval: (handle) => {
        active.delete(handle);
        clearInterval(handle);
      },
    },
  };
}

/** Give the client's bootstrap other attachment limits. */
function limitAttachments(t, attachments) {
  t.store.set('bootstrap', (s) => ({ ...s, limits: { ...s.limits, attachments } }), {
    action: 'test/limits',
  });
}

const paths = (error) => error.issues.map((i) => `${i.path}:${i.code}`);
const file = (name, size, type) => new File([new Uint8Array(size)], name, { type });

const NEW_TICKET = Object.freeze({
  category: 'baggage',
  subject: 'Damaged suitcase',
  message: 'My suitcase arrived with a broken wheel.',
});
const PHONE = Object.freeze({ countryCode: '91', number: '9811012345' });
const SEEDED = ['tkt_1', 'tkt_2', 'tkt_3'];
const EMPTY_LIST = {
  byId: {},
  ids: [],
  cursor: null,
  hasMore: false,
  total: null,
  loaded: false,
  status: null,
};

function expectTicket(ticket) {
  expect(Object.keys(ticket).sort()).toEqual(
    ['bookingId', 'category', 'id', 'messages', 'status', 'subject', 'updatedAt']
      .filter((k) => k !== 'bookingId' || ticket.bookingId !== undefined)
      .sort()
  );
  expect(typeof ticket.id).toBe('string');
  expect(typeof ticket.subject).toBe('string');
  expect(typeof ticket.category).toBe('string');
  expect(['open', 'pending', 'resolved', 'closed']).toContain(ticket.status);
  expect(ticket.updatedAt).toMatch(ISO);
  for (const message of ticket.messages) {
    expect(typeof message.id).toBe('string');
    expect(['user', 'agent']).toContain(message.from);
    expect(typeof message.text).toBe('string');
    expect(message.at).toMatch(ISO);
    for (const ref of message.attachments || []) expect(typeof ref).toBe('string');
  }
}

// ── shape ────────────────────────────────────────────────────────────────────────────────────────

describe('createSupportModule', () => {
  it('registers the slice and exposes every documented function', () => {
    const { support, state, store } = setup();
    expect(state()).toEqual({ tickets: EMPTY_LIST });
    expect(typeof support.contactOptions).toBe('function');
    for (const name of ['create', 'list', 'get', 'reply', 'close']) {
      expect(typeof support.tickets[name], `tickets.${name}`).toBe('function');
    }
    expect(Object.keys(support.tickets).sort()).toEqual([
      'close',
      'create',
      'get',
      'list',
      'reply',
    ]);
    expect(typeof support.callback.request).toBe('function');
    expect(typeof support.chat.token).toBe('function');
    expect(typeof support.faq).toBe('function');
    expect(typeof support.destroy).toBe('function');
    expect(Object.keys(support).sort()).toEqual([
      'callback',
      'chat',
      'contactOptions',
      'destroy',
      'faq',
      'tickets',
    ]);
    // what the customer wrote stays out of snapshots
    expect(store.snapshot().slices).not.toHaveProperty('support');
  });

  it('follows the default access policy: tickets need a login, the rest is open', () => {
    const { access } = setup();
    for (const fn of ['create', 'list', 'get', 'reply', 'close']) {
      expect(access.levelOf(`support.tickets.${fn}`)).toBe('auth');
    }
    for (const key of [
      'support.contactOptions',
      'support.callback.request',
      'support.chat.token',
      'support.faq',
      'support.destroy',
    ]) {
      expect(access.levelOf(key), key).toBe('open');
    }
  });

  it('uses the paths of the endpoint table', async () => {
    const t = setup({
      authenticated: true,
      config: { endpoints: { 'support.contactOptions': '/v9/help/contact' } },
      backend: { endpoints: { 'support.contactOptions': '/v9/help/contact' } },
    });
    await t.support.contactOptions();
    expect(calls(t)).toEqual(['GET /v9/help/contact']);
  });
});

// ── contact options ──────────────────────────────────────────────────────────────────────────────

describe('contactOptions', () => {
  it('answers the options of the default market, also to an anonymous caller', async () => {
    const t = setup({ authenticated: false });
    const options = await t.support.contactOptions();
    expect(options).toEqual({
      phone: '+1 800 555 0142',
      hours: '24 hours, every day',
      chat: true,
      email: 'help@ota.com',
      callback: true,
    });
    expect(calls(t)).toEqual(['GET /v1/support/contact-options']);
    expect(t.emitted('auth:required')).toEqual([]);
    expect(t.emitted('auth:guest')).toEqual([]);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
  });

  it('asks for another market or a booking through query parameters', async () => {
    const t = setup();
    const india = await t.support.contactOptions({ market: 'IN' });
    expect(india).toMatchObject({ whatsapp: '+91 98110 55501', chat: true, callback: true });
    const booked = await t.support.contactOptions({ bookingId: 'bkg_sample', market: 'GB' });
    expect(booked.callback).toBe(true);
    expect(booked.hours).toContain('priority line');
    expect(calls(t)).toEqual([
      'GET /v1/support/contact-options?market=IN',
      'GET /v1/support/contact-options?bookingId=bkg_sample&market=GB',
    ]);
  });

  it("defaults to the client's market (X-Market)", async () => {
    const t = setup({ config: { market: 'AE' } });
    const options = await t.support.contactOptions();
    expect(options).toMatchObject({ chat: false, callback: true, email: 'care.ae@ota.com' });
    expect(options).not.toHaveProperty('raw');
    expect(calls(t)).toEqual(['GET /v1/support/contact-options']);
  });

  it('drops unknown members and blank strings of the answer', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/support/contact-options`, () =>
        HttpResponse.json({
          data: { phone: '  ', hours: 9, chat: 'yes', callback: true, email: 'a@b.co', vip: true },
        })
      )
    );
    expect(await t.support.contactOptions()).toEqual({
      chat: false,
      callback: true,
      email: 'a@b.co',
    });
  });

  it('validates its arguments before any request', async () => {
    const t = setup();
    const cases = [
      [() => t.support.contactOptions('IN'), ['options:type']],
      [() => t.support.contactOptions({ bookingId: {} }), ['options.bookingId:type']],
      [() => t.support.contactOptions({ market: 'not a market' }), ['options.market:pattern']],
      [
        () => t.support.contactOptions({ bookingId: '', market: '' }),
        ['options.bookingId:type', 'options.market:pattern'],
      ],
      [() => t.support.contactOptions({}, 'fast'), ['opts:type']],
      [() => t.support.contactOptions({}, { query: 'x=1' }), ['opts.query:type']],
    ];
    for (const [attempt, expected] of cases) {
      const error = await rejection(attempt);
      expect(error).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual(expected);
    }
    expect(calls(t)).toEqual([]);
  });

  it('forwards the request options and maps problem documents', async () => {
    const t = setup();
    await t.support.contactOptions({ market: 'IN' }, { query: { source: 'footer' } });
    expect(calls(t)).toEqual(['GET /v1/support/contact-options?source=footer&market=IN']);

    const limited = await rejection(() =>
      t.support.contactOptions({}, { headers: { 'X-Mock-Scenario': 'rate-limited' } })
    );
    expect(limited).toBeInstanceOf(RateLimitError);
    expect(limited.retryAfterMs).toBe(1000);
    expect(limited.problem).toMatchObject({ status: 429, code: 'RATE_LIMITED' });

    const failed = await rejection(() =>
      t.support.contactOptions({}, { headers: { 'X-Mock-Scenario': 'server-error' } })
    );
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed.status).toBe(500);

    const missing = await rejection(() => t.support.contactOptions({ bookingId: 'bkg_missing' }));
    expect(missing).toBeInstanceOf(NotFoundError);

    const controller = new AbortController();
    controller.abort();
    expect(
      await rejection(() => t.support.contactOptions({}, { signal: controller.signal }))
    ).toBeInstanceOf(AbortError);
  });

  it('rejects a malformed answer', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/support/contact-options`, () => HttpResponse.json({ data: 'call us' }))
    );
    const error = await rejection(() => t.support.contactOptions());
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
  });
});

// ── tickets.create ───────────────────────────────────────────────────────────────────────────────

describe('tickets.create', () => {
  it('posts JSON, stores the ticket and emits support:ticketUpdated', async () => {
    const t = setup();
    const { seen, settled } = wire();
    const ticket = await t.support.tickets.create({ ...NEW_TICKET, bookingId: 'bkg_sample' });
    await settled();

    expectTicket(ticket);
    expect(ticket).toMatchObject({
      id: 'tkt_4',
      subject: 'Damaged suitcase',
      category: 'baggage',
      status: 'open',
      bookingId: 'bkg_sample',
      updatedAt: '2026-12-14T10:00:00Z',
    });
    expect(ticket.messages).toEqual([
      { id: 'msg_8', from: 'user', text: NEW_TICKET.message, at: '2026-12-14T10:00:00Z' },
    ]);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/v1/support/tickets',
      multipart: false,
    });
    expect(seen[0].headers['content-type']).toContain('application/json');
    expect(seen[0].headers.authorization).toBe('Bearer acc_test');
    expect(seen[0].headers['idempotency-key']).toMatch(/^support-[0-9a-f-]{36}$/);
    expect(seen[0].body).toEqual({ ...NEW_TICKET, bookingId: 'bkg_sample' });

    // seen, but no list was loaded yet
    expect(t.state().tickets).toEqual({ ...EMPTY_LIST, byId: { tkt_4: ticket } });
    expect(Object.isFrozen(t.state().tickets.byId.tkt_4)).toBe(true);
    const events = t.emitted('support:ticketUpdated');
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ reason: 'created', id: 'tkt_4', ticket });
    expect(typeof events[0].payload.at).toBe('number');

    // the caller owns what it got
    ticket.messages.push({ id: 'x' });
    expect(t.state().tickets.byId.tkt_4.messages).toHaveLength(1);
    expect(t.db.collection('tickets').get('tkt_4').subject).toBe('Damaged suitcase');
  });

  it('trims the fields and gives every call an idempotency key of its own', async () => {
    const t = setup();
    const { seen, settled } = wire();
    await t.support.tickets.create({
      category: ' refund ',
      subject: '  Where is my refund?  ',
      message: '\nLine one\nline two\n',
      bookingId: 4711,
    });
    await t.support.tickets.create({ ...NEW_TICKET });
    await t.support.tickets.create({ ...NEW_TICKET }, { idempotencyKey: 'mine-1' });
    await settled();
    expect(seen[0].body).toEqual({
      category: 'refund',
      subject: 'Where is my refund?',
      message: 'Line one\nline two',
      bookingId: '4711',
    });
    const keys = seen.map((s) => s.headers['idempotency-key']);
    expect(keys[2]).toBe('mine-1');
    expect(new Set(keys).size).toBe(3);
    // same key again: the backend answers the first ticket, nothing new is created
    const again = await t.support.tickets.create({ ...NEW_TICKET }, { idempotencyKey: 'mine-1' });
    expect(again.id).toBe('tkt_6');
    expect(t.db.collection('tickets').size).toBe(6);
  });

  it('is repeated by the retry policy under the same idempotency key', async () => {
    const t = setup({ config: { retries: 1 } });
    const { seen, settled } = wire();
    let failed = false;
    server.use(
      http.post(`${BASE}/v1/support/tickets`, () => {
        if (failed) return undefined; // the mock backend answers the second attempt
        failed = true;
        return HttpResponse.json(
          {
            type: 'https://api.ota.com/problems/server-unavailable',
            title: 'Service unavailable',
            status: 503,
            detail: 'Try again',
            code: 'SERVER_UNAVAILABLE',
          },
          {
            status: 503,
            headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '0' },
          }
        );
      })
    );
    const ticket = await t.support.tickets.create({
      ...NEW_TICKET,
      attachments: [file('wheel.jpg', 64, 'image/jpeg')],
    });
    await settled();
    expect(ticket.id).toBe('tkt_4');
    expect(seen.map((s) => s.path)).toEqual(['/v1/support/tickets', '/v1/support/tickets']);
    expect(seen[1].headers['idempotency-key']).toBe(seen[0].headers['idempotency-key']);
    expect(seen[1].body.getAll('attachments').map((f) => f.size)).toEqual([64]);
    expect(t.emitted('http:retry')).toHaveLength(1);
    expect(t.db.collection('tickets').size).toBe(4);
    expect(t.emitted('support:ticketUpdated')).toHaveLength(1);
  });

  it('uploads attachments as multipart form data', async () => {
    const t = setup();
    const { seen, settled } = wire();
    const photo = file('wheel.jpg', 2048, 'image/jpeg');
    const report = file('report.pdf', 4096, '');
    const scan = new Blob([new Uint8Array(512)], { type: 'image/png' });
    const progress = [];
    const ticket = await t.support.tickets.create(
      { ...NEW_TICKET, bookingId: 'bkg_sample', attachments: [photo, report, scan] },
      { onProgress: (p) => progress.push(p.loaded) }
    );
    await settled();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1/support/tickets', multipart: true });
    expect(seen[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(seen[0].headers['idempotency-key']).toMatch(/^support-/);
    const form = seen[0].body;
    expect(form.get('category')).toBe('baggage');
    expect(form.get('subject')).toBe('Damaged suitcase');
    expect(form.get('message')).toBe(NEW_TICKET.message);
    expect(form.get('bookingId')).toBe('bkg_sample');
    const files = form.getAll('attachments');
    expect(files.map((f) => [f.name, f.size, f.type])).toEqual([
      ['wheel.jpg', 2048, 'image/jpeg'],
      // a file without a type travels as the catch-all type; the SDK went by its extension
      ['report.pdf', 4096, 'application/octet-stream'],
      ['attachment-3', 512, 'image/png'],
    ]);

    expectTicket(ticket);
    expect(ticket.messages[0].attachments).toEqual([
      'https://cdn.ota.com/support/attachments/att_3/wheel.jpg',
      'https://cdn.ota.com/support/attachments/att_4/report.pdf',
      'https://cdn.ota.com/support/attachments/att_5/attachment-3',
    ]);
    expect(progress.length).toBeGreaterThan(0);
    expect(t.emitted('support:ticketUpdated')).toHaveLength(1);
  });

  it('validates the fields before any request', async () => {
    const t = setup();
    const cases = [
      [undefined, ['params:required']],
      ['help', ['params:type']],
      [{}, ['category:required', 'subject:required', 'message:required']],
      [
        { category: 7, subject: '   ', message: null },
        ['category:type', 'subject:required', 'message:required'],
      ],
      [
        {
          category: 'c'.repeat(65),
          subject: 's'.repeat(201),
          message: 'm'.repeat(5001),
        },
        ['category:maxLength', 'subject:maxLength', 'message:maxLength'],
      ],
      [{ ...NEW_TICKET, subject: 'bell\u0007' }, ['subject:pattern']],
      [{ ...NEW_TICKET, bookingId: { id: 1 } }, ['bookingId:type']],
      [{ ...NEW_TICKET, attachments: 'wheel.jpg' }, ['attachments:type']],
      [
        { ...NEW_TICKET, attachments: ['wheel.jpg', {}] },
        ['attachments[0]:type', 'attachments[1]:type'],
      ],
    ];
    for (const [params, expected] of cases) {
      const error = await rejection(() => t.support.tickets.create(params));
      expect(error).toBeInstanceOf(ValidationError);
      expect(paths(error), JSON.stringify(expected)).toEqual(expected);
    }
    const long = await rejection(() =>
      t.support.tickets.create({ ...NEW_TICKET, subject: 's'.repeat(201) })
    );
    expect(long.issues[0].params).toEqual({ max: 200, length: 201 });
    expect(await rejection(() => t.support.tickets.create({ ...NEW_TICKET }, []))).toBeInstanceOf(
      ValidationError
    );
    expect(calls(t)).toEqual([]);
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
  });

  it('checks the default attachment limits before uploading', async () => {
    const t = setup();
    const tooMany = await rejection(() =>
      t.support.tickets.create({
        ...NEW_TICKET,
        attachments: Array.from({ length: 6 }, (_, i) => file(`p${i}.png`, 10, 'image/png')),
      })
    );
    expect(tooMany).toBeInstanceOf(ValidationError);
    expect(paths(tooMany)).toEqual(['attachments:maxFiles']);
    expect(tooMany.issues[0].params).toEqual({ max: 5, count: 6 });

    const badFiles = await rejection(() =>
      t.support.tickets.create({
        ...NEW_TICKET,
        attachments: [
          file('tool.exe', 10, 'application/x-msdownload'),
          file('empty.png', 0, 'image/png'),
          file('notes', 10, ''),
          file('archive.zip', 10, ''),
          file('fine.PDF', 10, ''),
          file('ok.txt', 10, 'text/plain;charset=utf-8'),
        ].slice(0, 5),
      })
    );
    expect(paths(badFiles)).toEqual([
      'attachments[0]:fileType',
      'attachments[1]:fileEmpty',
      'attachments[2]:fileType',
      'attachments[3]:fileType',
    ]);
    expect(badFiles.issues[0].params.type).toBe('application/x-msdownload');
    expect(badFiles.issues[0].params.allowed).toContain('application/pdf');

    const big = await rejection(() =>
      t.support.tickets.create({
        ...NEW_TICKET,
        attachments: [file('scan.pdf', 10 * 1024 * 1024 + 1, 'application/pdf')],
      })
    );
    expect(paths(big)).toEqual(['attachments[0]:fileSize']);
    expect(big.issues[0].params).toEqual({ max: 10 * 1024 * 1024, size: 10 * 1024 * 1024 + 1 });
    expect(calls(t)).toEqual([]);
  });

  it('applies the attachment limits of the bootstrap', async () => {
    const t = setup({ backend: { limits: { types: ['*/*'] } } });
    limitAttachments(t, {
      maxFiles: 2,
      maxFileBytes: 100,
      maxTotalBytes: 150,
      types: ['image/*', 'Application/ZIP', 'nonsense'],
    });
    const error = await rejection(() =>
      t.support.tickets.create({
        ...NEW_TICKET,
        attachments: [
          file('a.png', 90, 'image/png'),
          file('b.zip', 101, 'application/zip'),
          file('c.pdf', 10, 'application/pdf'),
        ],
      })
    );
    expect(paths(error)).toEqual([
      'attachments:maxFiles',
      'attachments[1]:fileSize',
      'attachments[2]:fileType',
      'attachments:totalSize',
    ]);
    expect(error.issues[3].params).toEqual({ max: 150, size: 201 });
    expect(calls(t)).toEqual([]);

    // within the limits: sent
    const ticket = await t.support.tickets.create({
      ...NEW_TICKET,
      attachments: [file('a.webp', 90, 'image/webp'), file('b.zip', 60, 'application/zip')],
    });
    expect(ticket.messages[0].attachments).toHaveLength(2);

    // any type
    limitAttachments(t, { types: ['*/*'] });
    await t.support.tickets.create({
      ...NEW_TICKET,
      attachments: [file('whatever.bin', 10, '')],
    });
    // nonsense limits fall back to the defaults
    limitAttachments(t, { maxFiles: -1, maxFileBytes: 'big', types: [] });
    const fallback = await rejection(() =>
      t.support.tickets.create({
        ...NEW_TICKET,
        attachments: [file('whatever.bin', 10, '')],
      })
    );
    expect(paths(fallback)).toEqual(['attachments[0]:fileType']);
  });

  it('maps a backend rejection of the upload to UnprocessableError', async () => {
    const t = setup({ backend: { limits: { maxFiles: 1 } } });
    const error = await rejection(() =>
      t.support.tickets.create({
        ...NEW_TICKET,
        attachments: [file('a.png', 10, 'image/png'), file('b.png', 10, 'image/png')],
      })
    );
    expect(error).toBeInstanceOf(UnprocessableError);
    expect(error.status).toBe(422);
    expect(error.problem.code).toBe('VALIDATION_FAILED');
    expect(error.issues[0]).toMatchObject({
      code: 'max_files',
      source: { pointer: '/attachments' },
    });
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });

    const missing = await rejection(() =>
      t.support.tickets.create({ ...NEW_TICKET, bookingId: 'bkg_missing' })
    );
    expect(missing).toBeInstanceOf(NotFoundError);
  });

  it('needs FormData for attachments only', async () => {
    const t = setup();
    vi.stubGlobal('FormData', undefined);
    const error = await rejection(() =>
      t.support.tickets.create({ ...NEW_TICKET, attachments: [file('a.png', 10, 'image/png')] })
    );
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('FormData');
    expect(calls(t)).toEqual([]);
    vi.unstubAllGlobals();
    const ticket = await t.support.tickets.create({ ...NEW_TICKET, attachments: [] });
    expect(ticket.id).toBe('tkt_4');
  });

  it('rejects an answer that is not a ticket', async () => {
    const t = setup();
    server.use(
      http.post(`${BASE}/v1/support/tickets`, () =>
        HttpResponse.json({ data: { subject: 'no id' } }, { status: 201 })
      )
    );
    const error = await rejection(() => t.support.tickets.create({ ...NEW_TICKET }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
  });

  it('normalises what the backend sends', async () => {
    const t = setup();
    server.use(
      http.post(`${BASE}/v1/support/tickets`, () =>
        HttpResponse.json(
          {
            data: {
              id: 77,
              status: 'escalated',
              priority: 'high',
              bookingId: 12,
              messages: [
                { from: 'bot', text: 'Hello', at: '2026-12-14T10:00:00Z', attachments: 'x' },
                'noise',
                {
                  id: 'm-2',
                  from: 'user',
                  at: '2026-12-14T10:01:00Z',
                  attachments: [
                    'a.pdf',
                    { url: 'https://cdn.ota.com/b.pdf' },
                    { name: 'c.pdf' },
                    3,
                  ],
                },
              ],
            },
          },
          { status: 201 }
        )
      )
    );
    expect(await t.support.tickets.create({ ...NEW_TICKET })).toEqual({
      id: '77',
      subject: '',
      category: 'other',
      status: 'open',
      bookingId: '12',
      messages: [
        { id: 'm1', from: 'agent', text: 'Hello', at: '2026-12-14T10:00:00Z' },
        {
          id: 'm-2',
          from: 'user',
          text: '',
          at: '2026-12-14T10:01:00Z',
          attachments: ['a.pdf', 'https://cdn.ota.com/b.pdf', 'c.pdf'],
        },
      ],
      updatedAt: '2026-12-14T10:01:00Z',
    });
  });
});

// ── tickets.list ─────────────────────────────────────────────────────────────────────────────────

describe('tickets.list', () => {
  it('lists the tickets, most recently updated first, and caches them', async () => {
    const t = setup();
    const page = await t.support.tickets.list();
    expect(page.items.map((x) => x.id)).toEqual(SEEDED);
    page.items.forEach(expectTicket);
    expect(page).toMatchObject({ hasMore: false, total: 3 });
    expect(page).not.toHaveProperty('cursor');
    expect(calls(t)).toEqual(['GET /v1/support/tickets']);

    const { tickets } = t.state();
    expect(tickets).toMatchObject({
      ids: SEEDED,
      cursor: null,
      hasMore: false,
      total: 3,
      loaded: true,
      status: null,
    });
    expect(tickets.byId.tkt_2).toEqual(page.items[1]);
    expect(Object.isFrozen(tickets.ids)).toBe(true);
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
    expect(t.emitted('state:change').length).toBeGreaterThan(0);
  });

  it('filters by status', async () => {
    const t = setup();
    const page = await t.support.tickets.list({ status: 'closed' });
    expect(page.items.map((x) => x.id)).toEqual(['tkt_3']);
    expect(calls(t)).toEqual(['GET /v1/support/tickets?status=closed']);
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_3'], status: 'closed', total: 1 });
  });

  it('appends the next page of the same list and replaces it otherwise', async () => {
    const t = setup({ backend: { pageSize: 2 } });
    const first = await t.support.tickets.list();
    expect(first).toMatchObject({ hasMore: true, cursor: 'tkt_2', total: 3 });
    expect(first.items.map((x) => x.id)).toEqual(['tkt_1', 'tkt_2']);
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_1', 'tkt_2'], cursor: 'tkt_2' });

    const second = await t.support.tickets.list({ cursor: first.cursor });
    expect(second.items.map((x) => x.id)).toEqual(['tkt_3']);
    expect(second).toMatchObject({ hasMore: false, total: 3 });
    expect(second).not.toHaveProperty('cursor');
    expect(t.state().tickets).toMatchObject({
      ids: SEEDED,
      cursor: null,
      hasMore: false,
      loaded: true,
    });
    expect(calls(t)).toEqual(['GET /v1/support/tickets', 'GET /v1/support/tickets?cursor=tkt_2']);

    // the same page again adds nothing twice
    await t.support.tickets.list({ cursor: 'tkt_2' });
    expect(t.state().tickets.ids).toEqual(SEEDED);

    // a first page, or another filter, starts over
    await t.support.tickets.list({ status: 'pending' }, { query: { limit: 1 } });
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_1'], status: 'pending', total: 1 });
    expect(Object.keys(t.state().tickets.byId).sort()).toEqual(SEEDED);
    expect(calls(t).pop()).toBe('GET /v1/support/tickets?limit=1&status=pending');
  });

  it('validates its options before any request', async () => {
    const t = setup();
    const unknown = await rejection(() => t.support.tickets.list({ status: 'archived' }));
    expect(unknown).toBeInstanceOf(ValidationError);
    expect(paths(unknown)).toEqual(['options.status:enum']);
    expect(unknown.issues[0].params.values).toEqual(['open', 'pending', 'resolved', 'closed']);
    const both = await rejection(() => t.support.tickets.list({ status: 1, cursor: {} }));
    expect(paths(both)).toEqual(['options.status:enum', 'options.cursor:type']);
    expect(paths(await rejection(() => t.support.tickets.list('open')))).toEqual(['options:type']);
    expect(calls(t)).toEqual([]);
  });

  it('reads the page from the payload or the envelope and rejects anything else', async () => {
    const t = setup();
    server.use(
      http.get(`${BASE}/v1/support/tickets`, () =>
        HttpResponse.json({
          data: { items: [{ id: 'a' }, { subject: 'no id' }, null], nextCursor: 'c2', total: 9.7 },
        })
      )
    );
    const page = await t.support.tickets.list();
    expect(page).toMatchObject({ cursor: 'c2', hasMore: true, total: 9 });
    expect(page.items.map((x) => x.id)).toEqual(['a']);

    server.use(http.get(`${BASE}/v1/support/tickets`, () => HttpResponse.json({ data: {} })));
    const error = await rejection(() => t.support.tickets.list());
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
    expect(t.state().tickets.ids).toEqual(['a']);
  });

  it('answers an empty page and maps backend failures', async () => {
    const t = setup();
    const empty = await t.support.tickets.list({}, { headers: { 'X-Mock-Scenario': 'empty' } });
    expect(empty).toEqual({ items: [], hasMore: false, total: 0 });
    expect(t.state().tickets).toMatchObject({ ids: [], loaded: true, total: 0 });

    const down = await rejection(() =>
      t.support.tickets.list({}, { headers: { 'X-Mock-Scenario': 'unavailable' } })
    );
    expect(down).toBeInstanceOf(ApiError);
    expect(down.status).toBe(503);
    expect(down.retryable).toBe(true);

    const invalid = await rejection(() => t.support.tickets.list({ cursor: 'tkt_nope' }));
    expect(invalid).toBeInstanceOf(UnprocessableError);
    expect(invalid.issues[0].source).toEqual({ parameter: 'cursor' });
  });
});

// ── tickets.get ──────────────────────────────────────────────────────────────────────────────────

describe('tickets.get', () => {
  it('reads one ticket from the backend every time and remembers it', async () => {
    const t = setup();
    const ticket = await t.support.tickets.get('tkt_2');
    expectTicket(ticket);
    expect(ticket).toMatchObject({ id: 'tkt_2', status: 'resolved', category: 'invoice' });
    expect(ticket.messages[1].attachments).toEqual([
      'https://cdn.ota.com/support/attachments/att_2/invoice-WF7K2M.pdf',
    ]);
    expect(t.state().tickets).toEqual({ ...EMPTY_LIST, byId: { tkt_2: ticket } });

    // an agent answers meanwhile: the next read shows it
    const record = t.db.collection('tickets').get('tkt_2');
    record.messages.push({
      id: 'msg_x',
      from: 'agent',
      text: 'Anything else?',
      at: record.updatedAt,
    });
    const again = await t.support.tickets.get('tkt_2');
    expect(again.messages).toHaveLength(3);
    expect(t.state().tickets.byId.tkt_2.messages).toHaveLength(3);
    expect(calls(t)).toEqual(['GET /v1/support/tickets/tkt_2', 'GET /v1/support/tickets/tkt_2']);
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
  });

  it('keeps a loaded list in step with what it reads', async () => {
    const t = setup();
    await t.support.tickets.list({ status: 'pending' });
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_1'], total: 1 });
    // same status: the list keeps its order
    await t.support.tickets.get('tkt_1');
    expect(t.state().tickets.ids).toEqual(['tkt_1']);
    // a ticket outside the filter is remembered, not listed
    await t.support.tickets.get('tkt_3');
    expect(t.state().tickets.ids).toEqual(['tkt_1']);
    expect(Object.keys(t.state().tickets.byId).sort()).toEqual(['tkt_1', 'tkt_3']);
    // an agent resolved it: it leaves the list of pending tickets
    t.db.collection('tickets').get('tkt_1').status = 'resolved';
    await t.support.tickets.get('tkt_1');
    expect(t.state().tickets).toMatchObject({ ids: [], total: 0 });
    expect(t.state().tickets.byId.tkt_1.status).toBe('resolved');
  });

  it('encodes the id, validates it and maps an unknown ticket to NotFoundError', async () => {
    const t = setup();
    for (const bad of [undefined, null, '', '   ', {}, []]) {
      const error = await rejection(() => t.support.tickets.get(bad));
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('id');
    }
    expect(calls(t)).toEqual([]);

    const missing = await rejection(() => t.support.tickets.get('tkt/9 x'));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(missing.problem).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(calls(t)).toEqual(['GET /v1/support/tickets/tkt%2F9%20x']);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
  });
});

// ── tickets.reply ────────────────────────────────────────────────────────────────────────────────

describe('tickets.reply', () => {
  it('adds a message, re-opens the ticket and moves it to the top of the list', async () => {
    const t = setup();
    await t.support.tickets.list();
    const { seen, settled } = wire();
    const ticket = await t.support.tickets.reply('tkt_2', { message: '  The GSTIN is wrong.  ' });
    await settled();

    expectTicket(ticket);
    expect(ticket.status).toBe('open');
    expect(ticket.messages).toHaveLength(3);
    expect(ticket.messages[2]).toEqual({
      id: 'msg_8',
      from: 'user',
      text: 'The GSTIN is wrong.',
      at: '2026-12-14T10:00:00Z',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/v1/support/tickets/tkt_2/messages',
      multipart: false,
      body: { message: 'The GSTIN is wrong.' },
    });
    expect(seen[0].headers['idempotency-key']).toMatch(/^support-/);

    expect(t.state().tickets).toMatchObject({ ids: ['tkt_2', 'tkt_1', 'tkt_3'], total: 3 });
    expect(t.state().tickets.byId.tkt_2).toEqual(ticket);
    const events = t.emitted('support:ticketUpdated');
    expect(events.map((e) => [e.payload.reason, e.payload.id])).toEqual([['replied', 'tkt_2']]);
    expect(events[0].payload.ticket).toEqual(ticket);
  });

  it('uploads attachments as multipart form data', async () => {
    const t = setup({ backend: { autoReply: true } });
    const { seen, settled } = wire();
    const ticket = await t.support.tickets.reply('tkt_1', {
      message: 'Card ending 4242, statement attached.',
      attachments: [file('statement.pdf', 1024, 'application/pdf')],
    });
    await settled();
    expect(seen[0]).toMatchObject({ path: '/v1/support/tickets/tkt_1/messages', multipart: true });
    expect(seen[0].body.get('message')).toBe('Card ending 4242, statement attached.');
    expect(seen[0].body.getAll('attachments').map((f) => f.name)).toEqual(['statement.pdf']);
    // the backend acknowledged at once: an agent message follows and the ticket waits for the customer
    expect(ticket.status).toBe('pending');
    expect(ticket.messages.slice(-2).map((m) => m.from)).toEqual(['user', 'agent']);
    expect(ticket.messages[2].attachments).toEqual([
      'https://cdn.ota.com/support/attachments/att_3/statement.pdf',
    ]);
  });

  it('validates before any request', async () => {
    const t = setup();
    const cases = [
      [() => t.support.tickets.reply('', { message: 'x' }), ['id:required']],
      [() => t.support.tickets.reply('tkt_1'), ['params:required']],
      [() => t.support.tickets.reply('tkt_1', 'hello'), ['params:type']],
      [() => t.support.tickets.reply('tkt_1', {}), ['message:required']],
      [() => t.support.tickets.reply('tkt_1', { message: ' \n ' }), ['message:required']],
      [
        () => t.support.tickets.reply('tkt_1', { message: 'x'.repeat(5001) }),
        ['message:maxLength'],
      ],
      [
        () =>
          t.support.tickets.reply('tkt_1', { message: 'x', attachments: [file('a.exe', 5, '')] }),
        ['attachments[0]:fileType'],
      ],
    ];
    for (const [attempt, expected] of cases) {
      const error = await rejection(attempt);
      expect(error).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual(expected);
    }
    expect(calls(t)).toEqual([]);
  });

  it('maps a closed or unknown ticket to ConflictError / NotFoundError', async () => {
    const t = setup();
    const closed = await rejection(() => t.support.tickets.reply('tkt_3', { message: 'Hello?' }));
    expect(closed).toBeInstanceOf(ConflictError);
    expect(closed.status).toBe(409);
    expect(closed.details).toMatchObject({ reason: 'ticket_closed', ticketId: 'tkt_3' });
    const missing = await rejection(() => t.support.tickets.reply('tkt_99', { message: 'Hello?' }));
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
    expect(t.db.collection('tickets').get('tkt_3').messages).toHaveLength(3);
  });

  it('reads the ticket back when the backend answers with the message only', async () => {
    const t = setup();
    server.use(
      http.post(`${BASE}/v1/support/tickets/tkt_1/messages`, () =>
        HttpResponse.json(
          { data: { id: 'msg_new', from: 'user', text: 'Hi', at: '2026-12-14T10:00:00Z' } },
          { status: 201 }
        )
      )
    );
    const ticket = await t.support.tickets.reply(
      'tkt_1',
      { message: 'Hi' },
      { timeoutMs: 5000, query: { notify: false } }
    );
    expect(ticket.id).toBe('tkt_1');
    expect(ticket.messages).toHaveLength(2);
    expect(calls(t)).toEqual([
      'POST /v1/support/tickets/tkt_1/messages?notify=false',
      'GET /v1/support/tickets/tkt_1',
    ]);
    expect(t.emitted('support:ticketUpdated')).toHaveLength(1);

    // the same when a close answers with nothing at all
    server.use(
      http.post(`${BASE}/v1/support/tickets/tkt_1/close`, () => {
        t.db.collection('tickets').get('tkt_1').status = 'closed';
        return new HttpResponse(null, { status: 204 });
      })
    );
    const closed = await t.support.tickets.close('tkt_1');
    expect(closed).toMatchObject({ id: 'tkt_1', status: 'closed' });
    expect(calls(t).slice(-2)).toEqual([
      'POST /v1/support/tickets/tkt_1/close',
      'GET /v1/support/tickets/tkt_1',
    ]);
    expect(t.emitted('support:ticketUpdated').map((e) => e.payload.reason)).toEqual([
      'replied',
      'closed',
    ]);
  });
});

// ── tickets.close ────────────────────────────────────────────────────────────────────────────────

describe('tickets.close', () => {
  it('closes the ticket, updates the list and emits support:ticketUpdated', async () => {
    const t = setup();
    await t.support.tickets.list({ status: 'pending' });
    const { seen, settled } = wire();
    const ticket = await t.support.tickets.close('tkt_1');
    await settled();
    expectTicket(ticket);
    expect(ticket).toMatchObject({
      id: 'tkt_1',
      status: 'closed',
      updatedAt: '2026-12-14T10:00:00Z',
    });
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1/support/tickets/tkt_1/close' });
    expect(seen[0].body).toBeUndefined();

    // it is no longer a pending ticket
    expect(t.state().tickets).toMatchObject({ ids: [], total: 0, status: 'pending' });
    expect(t.state().tickets.byId.tkt_1.status).toBe('closed');
    expect(t.emitted('support:ticketUpdated').map((e) => e.payload.reason)).toEqual(['closed']);

    // closing again is not an error, and both calls carry the same derived idempotency key
    const again = await t.support.tickets.close('tkt_1');
    expect(again.status).toBe('closed');
    await settled();
    expect(seen[1].headers['idempotency-key']).toBe(seen[0].headers['idempotency-key']);
    expect(seen[0].headers['idempotency-key']).toBeTruthy();
    expect(t.emitted('support:ticketUpdated')).toHaveLength(2);
  });

  it('moves a closed ticket to the top of an unfiltered or matching list', async () => {
    const t = setup();
    await t.support.tickets.list();
    await t.support.tickets.close('tkt_2');
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_2', 'tkt_1', 'tkt_3'], total: 3 });

    await t.support.tickets.list({ status: 'closed' });
    expect(t.state().tickets.ids).toEqual(['tkt_2', 'tkt_3']);
    await t.support.tickets.close('tkt_1');
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_1', 'tkt_2', 'tkt_3'], total: 3 });
  });

  it('validates the id and maps an unknown ticket to NotFoundError', async () => {
    const t = setup();
    expect(await rejection(() => t.support.tickets.close())).toBeInstanceOf(ValidationError);
    expect(calls(t)).toEqual([]);
    expect(await rejection(() => t.support.tickets.close('tkt_99'))).toBeInstanceOf(NotFoundError);
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
  });
});

// ── the list after a create ──────────────────────────────────────────────────────────────────────

describe('a new ticket and the cached list', () => {
  it('is put first in a loaded list it belongs to', async () => {
    const t = setup();
    await t.support.tickets.list();
    const created = await t.support.tickets.create({ ...NEW_TICKET });
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_4', ...SEEDED], total: 4, loaded: true });
    expect(t.state().tickets.byId.tkt_4).toEqual(created);
    // and the backend agrees
    expect((await t.support.tickets.list()).items.map((x) => x.id)).toEqual(['tkt_4', ...SEEDED]);
  });

  it('is only remembered when the loaded list filters it out', async () => {
    const t = setup();
    await t.support.tickets.list({ status: 'closed' });
    await t.support.tickets.create({ ...NEW_TICKET });
    expect(t.state().tickets).toMatchObject({ ids: ['tkt_3'], total: 1, status: 'closed' });
    expect(t.state().tickets.byId).toHaveProperty('tkt_4');
  });
});

// ── callback ─────────────────────────────────────────────────────────────────────────────────────

describe('callback.request', () => {
  it('schedules a callback, also for an anonymous caller', async () => {
    const t = setup({ authenticated: false });
    const { seen, settled } = wire();
    const callback = await t.support.callback.request({
      phone: { countryCode: ' +91 ', number: '98110-12345', type: 'mobile' },
      topic: '  refund ',
      bookingId: 'bkg_sample',
    });
    await settled();
    expect(callback).toEqual({
      id: 'cb_1',
      eta: new Date(NOW + 15 * MINUTE_MS).toISOString().replace('.000', ''),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/v1/support/callbacks' });
    expect(seen[0].body).toEqual({
      phone: { countryCode: '+91', number: '9811012345', type: 'mobile' },
      topic: 'refund',
      bookingId: 'bkg_sample',
    });
    expect(seen[0].headers['idempotency-key']).toMatch(/^support-/);
    expect(seen[0].headers).not.toHaveProperty('authorization');
    expect(t.emitted('auth:required')).toEqual([]);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
  });

  it('asks for a preferred time given as a timestamp or a Date', async () => {
    const t = setup();
    const { seen, settled } = wire();
    const first = await t.support.callback.request({
      phone: PHONE,
      preferredTime: '2026-12-15T09:30:00+05:30',
    });
    expect(first.eta).toBe('2026-12-15T04:00:00Z');
    const second = await t.support.callback.request({
      phone: { countryCode: 44, number: 2055500142 },
      preferredTime: new Date(NOW + 60 * MINUTE_MS),
    });
    expect(second).toEqual({ id: 'cb_2', eta: '2026-12-14T11:00:00Z' });
    await settled();
    expect(seen[0].body).toEqual({ phone: PHONE, preferredTime: '2026-12-15T09:30:00+05:30' });
    expect(seen[1].body).toEqual({
      phone: { countryCode: '44', number: '2055500142' },
      preferredTime: '2026-12-14T11:00:00.000Z',
    });
  });

  it('validates before any request', async () => {
    const t = setup();
    const cases = [
      [undefined, ['params:required']],
      [{}, ['phone:required']],
      [{ phone: '+919811012345' }, ['phone:type']],
      [{ phone: { countryCode: '91', number: '12' } }, ['phone:phone']],
      [{ phone: { ...PHONE, type: 'pager' } }, ['phone.type:enum']],
      [{ phone: PHONE, preferredTime: 'tomorrow' }, ['preferredTime:date']],
      [{ phone: PHONE, preferredTime: '2026-12-15T09:30:00' }, ['preferredTime:date']],
      [{ phone: PHONE, preferredTime: new Date(NaN) }, ['preferredTime:date']],
      [{ phone: PHONE, preferredTime: 1765792800000 }, ['preferredTime:date']],
      [{ phone: PHONE, preferredTime: '2026-12-14T10:00:00Z' }, ['preferredTime:future']],
      [{ phone: PHONE, preferredTime: new Date(NOW - 1) }, ['preferredTime:future']],
      [
        { phone: PHONE, topic: 't'.repeat(201), bookingId: [] },
        ['bookingId:type', 'topic:maxLength'],
      ],
      [{ phone: PHONE, topic: 5 }, ['topic:type']],
    ];
    for (const [params, expected] of cases) {
      const error = await rejection(() => t.support.callback.request(params));
      expect(error, JSON.stringify(expected)).toBeInstanceOf(ValidationError);
      expect(paths(error)).toEqual(expected);
    }
    expect(calls(t)).toEqual([]);
  });

  it('maps a market without callbacks and a pending callback to ConflictError', async () => {
    const t = setup({ config: { market: 'GB' } });
    const unavailable = await rejection(() => t.support.callback.request({ phone: PHONE }));
    expect(unavailable).toBeInstanceOf(ConflictError);
    expect(unavailable.details.reason).toBe('callback_unavailable');

    // a booking gets the priority line, which calls back
    const first = await t.support.callback.request({ phone: PHONE, bookingId: 'bkg_sample' });
    expect(first.id).toBe('cb_1');
    const pending = await rejection(() =>
      t.support.callback.request({ phone: PHONE, bookingId: 'bkg_sample' })
    );
    expect(pending).toBeInstanceOf(ConflictError);
    expect(pending.details).toMatchObject({ reason: 'callback_pending', callbackId: 'cb_1' });

    const far = await rejection(() =>
      t.support.callback.request({
        phone: { countryCode: '91', number: '9811099999' },
        bookingId: 'bkg_sample',
        preferredTime: '2027-03-01T10:00:00Z',
      })
    );
    expect(far).toBeInstanceOf(UnprocessableError);
    expect(far.fieldErrors).toHaveProperty('preferredTime');
  });

  it('rejects an answer without an id and tolerates one without an eta', async () => {
    const t = setup();
    server.use(
      http.post(`${BASE}/v1/support/callbacks`, () => HttpResponse.json({ data: { id: 'cb_x' } }))
    );
    expect(await t.support.callback.request({ phone: PHONE })).toEqual({ id: 'cb_x', eta: null });
    server.use(
      http.post(`${BASE}/v1/support/callbacks`, () => HttpResponse.json({ data: { eta: 'soon' } }))
    );
    const error = await rejection(() => t.support.callback.request({ phone: PHONE }));
    expect(error).toBeInstanceOf(ApiError);
    expect(error.code).toBe('INVALID_RESPONSE');
  });
});

// ── chat ─────────────────────────────────────────────────────────────────────────────────────────

describe('chat.token', () => {
  it('mints a token on every call and keeps none of them', async () => {
    const t = setup();
    const { seen, settled } = wire();
    const first = await t.support.chat.token();
    const second = await t.support.chat.token({ bookingId: 'bkg_sample' });
    await settled();
    expect(first).toEqual({
      token: expect.stringMatching(/^mock-chat-user-1-/),
      provider: 'intercom',
      expiresAt: '2026-12-14T10:15:00Z',
    });
    expect(second.token).toMatch(/^mock-chat-user-2-/);
    expect(second.token).not.toBe(first.token);
    expect(seen.map((s) => [s.method, s.path, s.body])).toEqual([
      ['POST', '/v1/support/chat/token', {}],
      ['POST', '/v1/support/chat/token', { bookingId: 'bkg_sample' }],
    ]);
    expect(seen[0].headers['idempotency-key']).not.toBe(seen[1].headers['idempotency-key']);
    expect(JSON.stringify(t.store.getSnapshot())).not.toContain('mock-chat');
    expect(JSON.stringify(t.storage.keys().map((k) => t.storage.get(k)))).not.toContain(
      'mock-chat'
    );
  });

  it('works for an anonymous visitor', async () => {
    const t = setup({ authenticated: false });
    const token = await t.support.chat.token();
    expect(token.token).toMatch(/^mock-chat-visitor-/);
    expect(t.emitted('auth:required')).toEqual([]);
  });

  it('validates, maps a market without chat and rejects a malformed answer', async () => {
    const t = setup({ config: { market: 'AE' } });
    const bad = await rejection(() => t.support.chat.token({ bookingId: false }));
    expect(bad).toBeInstanceOf(ValidationError);
    expect(paths(bad)).toEqual(['options.bookingId:type']);
    expect(paths(await rejection(() => t.support.chat.token('now')))).toEqual(['options:type']);
    expect(calls(t)).toEqual([]);

    const none = await rejection(() => t.support.chat.token());
    expect(none).toBeInstanceOf(ConflictError);
    expect(none.details.reason).toBe('chat_unavailable');

    server.use(
      http.post(`${BASE}/v1/support/chat/token`, () =>
        HttpResponse.json({ data: { token: 'abc' } })
      )
    );
    const malformed = await rejection(() => t.support.chat.token());
    expect(malformed).toBeInstanceOf(ApiError);
    expect(malformed.code).toBe('INVALID_RESPONSE');
  });
});

// ── faq ──────────────────────────────────────────────────────────────────────────────────────────

describe('faq', () => {
  const ENTRIES = [{ id: 'faq_1', question: 'How do I cancel?', answer: '<p>Open the trip.</p>' }];

  it('delegates to content.faq({ query }) with the request options', async () => {
    const faq = vi.fn(async () => ENTRIES);
    const t = setup({ authenticated: false, modules: { content: { faq } } });
    const opts = { timeoutMs: 1000 };
    expect(await t.support.faq('cancel', opts)).toBe(ENTRIES);
    expect(faq).toHaveBeenCalledWith({ query: 'cancel' }, opts);
    await t.support.faq();
    expect(faq).toHaveBeenLastCalledWith({}, {});
    await t.support.faq(null);
    expect(faq).toHaveBeenLastCalledWith({}, {});
    expect(calls(t)).toEqual([]);
  });

  it('passes on what content.faq rejects with', async () => {
    const failure = new ValidationError('too long', { issues: [] });
    const t = setup({
      modules: {
        content: {
          faq: async () => {
            throw failure;
          },
        },
      },
    });
    expect(await rejection(() => t.support.faq('x'))).toBe(failure);
  });

  it('rejects a query that is not a string, and a client without the content module', async () => {
    const t = setup();
    const bad = await rejection(() => t.support.faq({ query: 'cancel' }));
    expect(bad).toBeInstanceOf(ValidationError);
    expect(paths(bad)).toEqual(['query:type']);
    const none = await rejection(() => t.support.faq('cancel'));
    expect(none).toBeInstanceOf(UnsupportedError);
    expect(none.feature).toBe('content.faq');
    t.register('content', { faq: 'nope' });
    expect(await rejection(() => t.support.faq('cancel'))).toBeInstanceOf(UnsupportedError);
  });
});

// ── access ───────────────────────────────────────────────────────────────────────────────────────

describe('access gating', () => {
  it('rejects every ticket function for an anonymous caller before any request', async () => {
    const t = setup({ authenticated: false });
    const { tickets } = t.support;
    const attempts = {
      'support.tickets.create': () => tickets.create({ ...NEW_TICKET }),
      'support.tickets.list': () => tickets.list(),
      'support.tickets.get': () => tickets.get('tkt_1'),
      'support.tickets.reply': () => tickets.reply('tkt_1', { message: 'Hello' }),
      'support.tickets.close': () => tickets.close('tkt_1'),
    };
    for (const [key, attempt] of Object.entries(attempts)) {
      const error = await rejection(attempt);
      expect(error, key).toBeInstanceOf(AuthError);
      expect(error.reason).toBe('unauthenticated');
      expect(error.key).toBe(key);
    }
    expect(t.emitted('auth:required').map((e) => e.payload.key)).toEqual(Object.keys(attempts));
    expect(calls(t)).toEqual([]);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
  });

  it('does not let a guest session through either', async () => {
    const t = setup({ authenticated: false, guest: true });
    expect(t.auth.isGuest()).toBe(true);
    expect(await rejection(() => t.support.tickets.list())).toBeInstanceOf(AuthError);
    expect(t.emitted('auth:required')).toHaveLength(1);
    // the open functions work for a guest
    expect((await t.support.contactOptions()).chat).toBe(true);
  });

  it('honours the access policy of the client: guest level creates a guest session first', async () => {
    let guestSessions = 0;
    const t = setup({
      authenticated: false,
      config: {
        access: {
          rules: { 'support.callback.request': 'guest', 'support.contactOptions': 'auth' },
        },
      },
    });
    server.use(
      http.post(`${BASE}/v1/sessions/guest`, () => {
        guestSessions += 1;
        return HttpResponse.json({ guestId: 'g_new', guestToken: 'gt_new' });
      })
    );
    const gatedError = await rejection(() => t.support.contactOptions());
    expect(gatedError).toBeInstanceOf(AuthError);
    expect(gatedError.key).toBe('support.contactOptions');

    const callback = await t.support.callback.request({ phone: PHONE });
    expect(callback.id).toBe('cb_1');
    expect(guestSessions).toBe(1);
    expect(t.auth.isGuest()).toBe(true);
    expect(t.emitted('auth:guest')).toHaveLength(1);
    expect(calls(t)).toEqual(['POST /v1/sessions/guest', 'POST /v1/support/callbacks']);
    // the session is reused
    await t.support.callback.request({ phone: { countryCode: '91', number: '9811000000' } });
    expect(guestSessions).toBe(1);
  });

  it('maps a 401 of the backend to AuthError when the policy lets the call through', async () => {
    const t = setup({
      authenticated: false,
      config: { access: { rules: { 'support.tickets.*': 'open' } } },
    });
    const error = await rejection(() => t.support.tickets.list());
    expect(error).toBeInstanceOf(AuthError);
    expect(error.status).toBe(401);
    expect(error.problem.code).toBe('UNAUTHENTICATED');
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
  });
});

// ── session changes ──────────────────────────────────────────────────────────────────────────────

describe('session changes', () => {
  it('drops the tickets of the previous user on logout or when another user signs in', async () => {
    const t = setup();
    await t.support.tickets.list();
    expect(t.state().tickets.loaded).toBe(true);

    // the same user again: nothing changes
    const before = t.state();
    t.authenticateAs({ ...TEST_USER });
    expect(t.state()).toBe(before);

    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });

    await t.support.tickets.get('tkt_1');
    expect(Object.keys(t.state().tickets.byId)).toEqual(['tkt_1']);
    t.auth.clearTokens();
    expect(t.auth.isAuthenticated()).toBe(false);
    expect(t.emitted('auth:logout')).toHaveLength(1);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
  });

  it('aborts the ticket requests in flight, not the open ones', async () => {
    const t = setup();
    const releaseList = gated('get', '/v1/support/tickets', []);
    const releaseOptions = gated('get', '/v1/support/contact-options', {
      chat: true,
      callback: false,
    });
    const list = rejection(() => t.support.tickets.list());
    const options = t.support.contactOptions();
    await until(() => t.http.inflight('support.tickets') === 1 && t.http.inflight('support') === 1);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    releaseList();
    releaseOptions();
    const error = await list;
    expect(error).toBeInstanceOf(AbortError);
    expect(error.reason).toBe('session_changed');
    expect(await options).toEqual({ chat: true, callback: false });
  });

  it('never stores or announces an answer that belongs to the previous user', async () => {
    const t = setup();
    const stale = {
      id: 'tkt_old',
      subject: 'Old',
      category: 'other',
      status: 'open',
      messages: [],
    };
    const releaseCreate = gated('post', '/v1/support/tickets', stale);
    const releaseList = gated('get', '/v1/support/tickets', [stale]);
    // a tag of the caller's own keeps the requests out of the module's abort
    const created = t.support.tickets.create({ ...NEW_TICKET }, { tag: 'mine' });
    const listed = t.support.tickets.list({}, { tag: 'mine' });
    await until(() => t.http.inflight('mine') === 2);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    releaseCreate();
    releaseList();
    expect((await created).id).toBe('tkt_old');
    expect((await listed).items).toHaveLength(1);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
  });
});

// ── inside a client ──────────────────────────────────────────────────────────────────────────────

describe('inside a client', () => {
  it('is exposed as client.support, reaches content through the client and dies with it', async () => {
    server.use(...createHandlers({ now: () => NOW }));
    const faq = vi.fn(async () => []);
    const client = createTestClient({
      modules: {
        support: createSupportModule,
        content: () => ({ faq, destroy() {} }),
      },
      isolate: true,
    });
    try {
      expect(await rejection(() => client.support.tickets.list())).toBeInstanceOf(AuthError);
      expect((await client.support.contactOptions()).callback).toBe(true);
      await client.support.faq('baggage');
      expect(faq).toHaveBeenCalledWith({ query: 'baggage' }, {});
      client.auth.setTokens({
        accessToken: 'acc_client',
        refreshToken: 'ref_client',
        user: TEST_USER,
      });
      expect((await client.support.tickets.list()).items).toHaveLength(3);
      expect(client.store.get('support.tickets.loaded')).toBe(true);
    } finally {
      client.destroy();
    }
    expect(await rejection(() => client.support.contactOptions())).toBeInstanceOf(AbortError);
  });
});

// ── destroy ──────────────────────────────────────────────────────────────────────────────────────

describe('destroy', () => {
  it('removes its listener, leaves no timer and refuses further work', async () => {
    const tracked = trackedTimers();
    const faq = vi.fn(async () => []);
    const t = setup({ modules: { content: { faq } }, timers: tracked.timers });
    const before = t.events.listenerCount('auth:login');
    expect(before).toBeGreaterThan(0);
    await t.support.tickets.list();
    await t.support.tickets.create({ ...NEW_TICKET });
    await t.support.contactOptions();

    t.support.destroy();
    t.support.destroy();
    for (const event of ['auth:login', 'auth:logout', 'auth:expired']) {
      expect(t.events.listenerCount(event)).toBe(before - 1);
    }
    const snapshot = t.state();
    const requests = calls(t).length;
    const attempts = [
      () => t.support.contactOptions(),
      () => t.support.tickets.create({ ...NEW_TICKET }),
      () => t.support.tickets.list(),
      () => t.support.tickets.get('tkt_1'),
      () => t.support.tickets.reply('tkt_1', { message: 'Hello' }),
      () => t.support.tickets.close('tkt_1'),
      () => t.support.callback.request({ phone: PHONE }),
      () => t.support.chat.token(),
      () => t.support.faq('cancel'),
    ];
    for (const attempt of attempts) {
      const error = await rejection(attempt);
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(faq).not.toHaveBeenCalled();
    expect(calls(t)).toHaveLength(requests);
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    expect(t.state()).toBe(snapshot);

    t.destroy();
    expect(tracked.active.size).toBe(0);
  });

  it('leaves no timer behind under fake timers', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const t = setup();
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    t.auth.clearTokens();
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
    t.support.destroy();
    vi.advanceTimersByTime(60 * 60 * 1000);
    t.destroy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never starts a timer of its own', async () => {
    const faq = vi.fn(async () => []);
    const t = createTestContext({ now: NOW, authenticated: true, modules: { content: { faq } } });
    open.push(t);
    server.use(...createHandlers({ now: () => NOW }));
    const timers = {
      setTimeout: vi.fn(),
      clearTimeout: vi.fn(),
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
    };
    const support = createSupportModule({ ...t.ctx, timers });
    await support.contactOptions();
    const created = await support.tickets.create({
      ...NEW_TICKET,
      attachments: [file('a.png', 10, 'image/png')],
    });
    await support.tickets.list();
    await support.tickets.get(created.id);
    await support.tickets.reply(created.id, { message: 'One more thing.' });
    await support.tickets.close(created.id);
    await support.callback.request({ phone: PHONE });
    await support.chat.token();
    await support.faq('bags');
    t.authenticateAs({ ...TEST_USER, id: 'u_other' });
    support.destroy();
    for (const fn of Object.values(timers)) expect(fn).not.toHaveBeenCalled();
  });

  it('aborts what is in flight and lets a late answer change nothing', async () => {
    const t = setup();
    const releaseList = gated('get', '/v1/support/tickets', []);
    const releaseToken = gated('post', '/v1/support/chat/token', { token: 'x', provider: 'y' });
    const list = rejection(() => t.support.tickets.list());
    const token = rejection(() => t.support.chat.token());
    await until(() => t.http.inflight('support.tickets') === 1 && t.http.inflight('support') === 1);
    t.support.destroy();
    releaseList();
    releaseToken();
    for (const error of [await list, await token]) {
      expect(error).toBeInstanceOf(AbortError);
      expect(error.reason).toBe('destroyed');
    }
    expect(t.http.inflight()).toBe(0);
    expect(t.state()).toEqual({ tickets: EMPTY_LIST });
    expect(t.emitted('support:ticketUpdated')).toEqual([]);
  });
});
