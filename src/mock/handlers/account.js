/**
 * MSW handlers for the account backend behind `account` (docs/api/09-account.md §1,
 * docs/BACKEND-MAPPING.md §2.10; every route is backend‑defined, none is Amadeus‑shaped).
 * `createHandlers(options)` returns the handlers of one stateful, in‑memory backend for ONE signed‑in
 * customer: the user (read, patch, OTP‑verified e‑mail / phone change, password change, the
 * credential‑free password reset), preferences, billing addresses, GST billing profiles, the
 * notification inbox (cursor pages, read marks, push tokens), devices, MFA enrolment with recovery
 * codes, linked providers, consent records, the data export (ready after `exportPolls` status
 * reads) and the account deletion (an erasure: every collection of the customer is emptied, only
 * the tombstone in `account.meta` stays). Everything lives in collections of the mock db prefixed
 * `account.` (`options.db`, else a private one: `account.users`, `account.credentials`,
 * `account.preferences`, `account.addresses`, `account.billingProfiles`, `account.notifications`,
 * `account.pushTokens`, `account.sessions`, `account.mfa`, `account.challenges`,
 * `account.consents`, `account.exports`, `account.meta`; ids and request ids come from the
 * sequences of that db), seeded once per db from `fixtures/account/*.json` unless records are
 * there already. One‑time codes are never sent anywhere: every challenge accepts
 * `options.otpCode` (default `123456`); the token of a password reset is the id of its `reset`
 * record in `account.challenges` (what the e‑mail would carry), and the seeded `rst_demo` is
 * valid until used. A phone number is known with or without its dial code, and stored as a
 * `Phone` of digits only. URLs are `baseUrl` + the path of
 * `createEndpoints().get(key)`; successes answer `{ data, meta? }` envelopes (or `204`), failures
 * RFC 9457 `application/problem+json` documents `{ type, title, status, detail, code, requestId }`.
 * Error scenarios: `/v1/me/*` without an `Authorization` header (unless `requireAuth: false`) or
 * after the account was deleted answers `401 UNAUTHENTICATED`; an unknown address, billing
 * profile, session, challenge, export or provider link answers `404 NOT_FOUND`; an invalid body
 * or parameter answers `422 VALIDATION_FAILED` with `errors[]` (`source.pointer` /
 * `source.parameter` names the field — a missing address line, a malformed GSTIN, a password
 * without a digit, …); a wrong current password or provider code answers `403 INVALID_CREDENTIALS`
 * and a wrong / spent one‑time code or reset token `403 OTP_INVALID` / `403 OTP_EXPIRED` (403, not
 * 401: the session itself is fine, so a client must not refresh it and replay the secret); an
 * e‑mail or phone of `takenEmails` / `takenPhones`, a duplicate GSTIN, one address more than
 * `maxAddresses`, an MFA method or provider that is already there, or MFA calls in the wrong
 * state answer `409 CONFLICT`; `options.scenarios` (endpoint key or `'*'` → scenario) or the
 * request header `X-Mock-Scenario` select `server-error` (500), `unavailable` (503 +
 * `Retry-After`), `rate-limited` (429 + `Retry-After`) or `empty` (an empty list; ignored by
 * routes that answer one record). Dev / test only: no module‑level mutable state (everything
 * lives in the db of one `createHandlers()` call), never imported by `src/index.js`.
 */

import { http, HttpResponse, delay } from 'msw';
import { createEndpoints } from '../../core/endpoints.js';
import { isEmail, isGstin, isPhone, isPostalCode } from '../../utils/validation.js';
import { createMockDb, isMockDb } from '../db.js';
import userFixture from '../fixtures/account/user.json';
import preferencesFixture from '../fixtures/account/preferences.json';
import addressesFixture from '../fixtures/account/addresses.json';
import billingProfilesFixture from '../fixtures/account/billing-profiles.json';
import notificationsFixture from '../fixtures/account/notifications.json';
import sessionsFixture from '../fixtures/account/sessions.json';
import consentsFixture from '../fixtures/account/consents.json';

/** @typedef {import('../../types.js').User} User */
/** @typedef {import('../../types.js').Preferences} Preferences */
/** @typedef {import('../../types.js').Issue} Issue */

/** @typedef {'server-error'|'unavailable'|'rate-limited'|'empty'} AccountMockScenario */

/**
 * Options of `createHandlers`.
 * @typedef {Object} AccountMockOptions
 * @property {string} [baseUrl]  Origin the handlers listen on (default `https://api.ota.com`).
 * @property {Record<string, string|{ method?: string, path: string }>} [endpoints]  Endpoint
 *   overrides, as `config.endpoints` (so a host with custom paths mocks the same ones).
 * @property {number} [delayMs]  Artificial latency per response (default `0`: none).
 * @property {() => number} [now]  Clock in epoch ms (default `Date.now`); stamps records and
 *   expires challenges.
 * @property {boolean} [requireAuth]  Answer `401` on `/v1/me/*` without an `Authorization` header
 *   (default `true`).
 * @property {import('../db.js').MockDb} [db]  Shared backend state (default: a private db).
 * @property {User} [user]  The customer seeded instead of the fixture.
 * @property {string} [password]  The customer's current password (default `Passw0rd!`).
 * @property {string} [otpCode]  Code every challenge accepts (default `123456`).
 * @property {Preferences} [preferences]  Preferences seeded instead of the fixture.
 * @property {Record<string, any>[]} [addresses]  Addresses seeded instead of the fixture (`[]`: none).
 * @property {Record<string, any>[]} [billingProfiles]  Billing profiles seeded instead of the fixture.
 * @property {Record<string, any>[]} [notifications]  Inbox seeded instead of the fixture, newest first.
 * @property {Record<string, any>[]} [sessions]  Devices seeded instead of the fixture.
 * @property {Record<string, any>[]} [consents]  Consent records seeded instead of the fixture.
 * @property {{ enabled?: boolean, methods?: string[] }} [mfa]  MFA state seeded (default: off).
 * @property {string[]} [takenEmails]  Addresses owned by another account (default `taken@example.com`).
 * @property {string[]} [takenPhones]  Numbers (digits) owned by another account (default `919999999999`).
 * @property {string[]} [providers]  Providers that can be linked (default `google`, `apple`, `facebook`).
 * @property {string} [policyVersion]  Version stamped on consent records (default `2026-01`).
 * @property {number} [pageSize]  Default inbox page size (default `20`).
 * @property {number} [maxAddresses]  Addresses one customer may save (default `10`).
 * @property {number} [challengeTtlMs]  Lifetime of a challenge / reset token (default 10 minutes).
 * @property {number} [exportPolls]  Status reads answered `processing` before an export is `ready`
 *   (default `1`).
 * @property {Record<string, AccountMockScenario>} [scenarios]  Endpoint key (`'account.me'`) or
 *   `'*'` → scenario forced on that route.
 * @property {number} [retryAfterSec]  `Retry-After` of the `unavailable` / `rate-limited`
 *   scenarios (default `1`).
 */

const DEFAULT_BASE_URL = 'https://api.ota.com';
const DEFAULT_PASSWORD = 'Passw0rd!';
const DEFAULT_OTP_CODE = '123456';
const DEFAULT_POLICY_VERSION = '2026-01';
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const DEFAULT_MAX_ADDRESSES = 10;
const DEFAULT_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const EXPORT_ETA_MS = 15 * 60 * 1000;
const EXPORT_LINK_TTL_MS = 24 * 60 * 60 * 1000;
const RESEND_AFTER_MS = 30 * 1000;
const PASSWORD_MIN_LENGTH = 8;
const RECOVERY_CODE_COUNT = 8;
const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const ME = 'me';
const SCENARIOS = Object.freeze(['server-error', 'unavailable', 'rate-limited', 'empty']);
const MFA_METHODS = Object.freeze(['totp', 'sms', 'email']);
const CONSENT_FLAGS = Object.freeze(['marketing', 'analytics', 'personalization']);
const GENDERS = Object.freeze(['M', 'F', 'X']);
const DEFAULT_PROVIDERS = Object.freeze(['google', 'apple', 'facebook']);
const DEFAULT_TAKEN_EMAILS = Object.freeze(['taken@example.com']);
const DEFAULT_TAKEN_PHONES = Object.freeze(['919999999999']);
/** Endpoint keys of the routes that need no login. */
const PUBLIC_KEYS = Object.freeze(['account.requestPasswordReset', 'account.resetPassword']);
/** `User` fields a client can never set through `PATCH /v1/me`. */
const USER_READ_ONLY = Object.freeze(['id', 'verified', 'providers', 'createdAt', 'tier']);
/** Record fields a client can never set. */
const READ_ONLY = Object.freeze([
  'id',
  'updatedAt',
  'createdAt',
  '__proto__',
  'constructor',
  'prototype',
]);
const ADDRESS_REQUIRED = Object.freeze(['line1', 'city', 'postalCode', 'countryCode']);
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const IATA_RE = /^[A-Za-z]{3}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;
const CURSOR_RE = /^o_(\d+)$/;

const TITLES = Object.freeze({
  NOT_FOUND: 'Not found',
  UNAUTHENTICATED: 'Authentication required',
  VALIDATION_FAILED: 'Validation failed',
  CONFLICT: 'Conflict',
  INVALID_CREDENTIALS: 'Invalid credentials',
  OTP_INVALID: 'Invalid one-time code',
  OTP_EXPIRED: 'One-time code expired',
  INTERNAL_ERROR: 'Internal error',
  SERVER_UNAVAILABLE: 'Service unavailable',
  RATE_LIMITED: 'Too many requests',
});

/** Deep copy of JSON data (fixtures are shared module values and must never be mutated). */
function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** @param {unknown} v @returns {v is Record<string, any>} */
function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @returns {string|undefined} */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {number} ms @returns {string} ISO‑8601 timestamp with a UTC offset */
function iso(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** @param {unknown} v @returns {boolean} a real `YYYY-MM-DD` calendar date */
function isDate(v) {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return dt.toISOString().slice(0, 10) === v;
}

/** @param {object} o @param {string} key @returns {boolean} */
function given(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {string} pointer @param {string} code @param {string} detail @returns {Issue} */
function fieldError(pointer, code, detail) {
  return { code, detail, source: { pointer } };
}

/** @param {string} parameter @param {string} code @param {string} detail @returns {Issue} */
function parameterError(parameter, code, detail) {
  return { code, detail, source: { parameter } };
}

/** `r***@example.com`: where a code was sent, without spelling the address out. @param {string} email */
function maskEmail(email) {
  const at = email.lastIndexOf('@');
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** Digits of a phone (`{ countryCode, number }` or a string). @param {unknown} phone */
function phoneDigits(phone) {
  if (typeof phone === 'string') return phone.replace(/\D/g, '');
  if (isObject(phone)) return `${phone.countryCode ?? ''}${phone.number ?? ''}`.replace(/\D/g, '');
  return '';
}

/** `***2345`: the tail of a phone number. @param {unknown} phone */
function maskPhone(phone) {
  return `***${phoneDigits(phone).slice(-4)}`;
}

/**
 * A `Phone` (`{ countryCode, number, type? }`, digits only) out of what a client sent: a `Phone`
 * object, or an E.164 string, which is split as dial code + a ten‑digit national number (good
 * enough for a mock).
 * @param {unknown} phone
 * @returns {{ countryCode: string, number: string, type?: string }}
 */
function toPhone(phone) {
  if (isObject(phone)) {
    /** @type {{ countryCode: string, number: string, type?: string }} */
    const out = {
      countryCode: String(phone.countryCode ?? '').replace(/\D/g, ''),
      number: String(phone.number ?? '').replace(/\D/g, ''),
    };
    if (str(phone.type)) out.type = str(phone.type);
    return out;
  }
  const digits = phoneDigits(phone);
  return { countryCode: digits.slice(0, -10), number: digits.slice(-10), type: 'mobile' };
}

/**
 * Whether `identifier` names the phone `phone`: the same digits, or — the way people type their
 * own number — the national part alone (at least seven digits).
 * @param {string} identifier @param {unknown} phone
 */
function samePhone(identifier, phone) {
  if (!/^[\s().+\d-]+$/.test(identifier)) return false;
  const typed = phoneDigits(identifier);
  const digits = phoneDigits(phone);
  if (typed === '' || digits === '') return false;
  const national = typed.replace(/^0+/, '');
  return typed === digits || (national.length >= 7 && digits.endsWith(national));
}

/**
 * Create the MSW handlers of one stateful, in‑memory account backend. Effects: seeds the
 * `account.*` collections of the db once; then in‑memory state of that db only (and a timer when
 * `delayMs` is set).
 * @param {AccountMockOptions} [options]
 * @returns {import('msw').HttpHandler[]}
 */
export function createHandlers(options = {}) {
  const o = isObject(options) ? options : {};
  const baseUrl = (str(o.baseUrl) || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const endpoints = createEndpoints(isObject(o.endpoints) ? o.endpoints : undefined);
  const delayMs = typeof o.delayMs === 'number' && o.delayMs > 0 ? o.delayMs : 0;
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  const requireAuth = o.requireAuth !== false;
  const db = isMockDb(o.db) ? o.db : createMockDb({ now });
  const otpCode = str(o.otpCode) || DEFAULT_OTP_CODE;
  const policyVersion = str(o.policyVersion) || DEFAULT_POLICY_VERSION;
  const positive = (/** @type {unknown} */ v, /** @type {number} */ fallback) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
  const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, positive(o.pageSize, DEFAULT_PAGE_SIZE)));
  const maxAddresses = positive(o.maxAddresses, DEFAULT_MAX_ADDRESSES);
  const challengeTtlMs = positive(o.challengeTtlMs, DEFAULT_CHALLENGE_TTL_MS);
  const exportPolls = positive(o.exportPolls, 1);
  const retryAfterSec = positive(o.retryAfterSec, 1);
  const linkable = (Array.isArray(o.providers) ? o.providers : DEFAULT_PROVIDERS).map((p) =>
    String(p).toLowerCase()
  );
  const takenEmails = (Array.isArray(o.takenEmails) ? o.takenEmails : DEFAULT_TAKEN_EMAILS).map(
    (e) => String(e).toLowerCase()
  );
  const takenPhones = (Array.isArray(o.takenPhones) ? o.takenPhones : DEFAULT_TAKEN_PHONES).map(
    (p) => phoneDigits(String(p))
  );
  const scenarios = isObject(o.scenarios) ? { ...o.scenarios } : {};

  // ── state: everything in `account.*` collections of the shared db ──

  /** @param {string} name @returns {Map<string, any>} the `account.<name>` collection */
  function bag(name) {
    return db.collection(`account.${name}`);
  }

  /**
   * Fill a collection from seed rows (given an id when they have none).
   * @param {string} name @param {unknown} rows @param {string} prefix
   */
  function seedRows(name, rows, prefix) {
    const collection = bag(name);
    if (collection.size > 0) return;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!isObject(row)) continue;
      const record = copy(row);
      record.id = str(record.id) || db.nextId(prefix);
      collection.set(record.id, record);
    }
  }

  /**
   * Seed once per db (again after `db.reset()`), and each collection only while it is empty, so
   * records another file or a test put there are never replaced.
   */
  function seed() {
    const meta = bag('meta');
    if (meta.get('seeded')) return;
    meta.set('seeded', true);
    if (!bag('users').has(ME)) {
      bag('users').set(ME, copy(isObject(o.user) ? o.user : userFixture));
    }
    if (!bag('credentials').has(ME)) {
      bag('credentials').set(ME, { password: str(o.password) || DEFAULT_PASSWORD });
    }
    if (!bag('preferences').has(ME)) {
      bag('preferences').set(
        ME,
        copy(isObject(o.preferences) ? o.preferences : preferencesFixture)
      );
    }
    if (!bag('mfa').has(ME)) {
      const m = isObject(o.mfa) ? o.mfa : {};
      const methods = (Array.isArray(m.methods) ? m.methods : []).filter((x) =>
        MFA_METHODS.includes(x)
      );
      const enabled = m.enabled === true || methods.length > 0;
      bag('mfa').set(ME, {
        enabled,
        methods: enabled && methods.length === 0 ? ['totp'] : methods,
        recoveryCodes: enabled ? newRecoveryCodes() : [],
      });
    }
    seedRows('addresses', Array.isArray(o.addresses) ? o.addresses : addressesFixture, 'adr');
    seedRows(
      'billingProfiles',
      Array.isArray(o.billingProfiles) ? o.billingProfiles : billingProfilesFixture,
      'bil'
    );
    seedRows(
      'notifications',
      Array.isArray(o.notifications) ? o.notifications : notificationsFixture,
      'ntf'
    );
    seedRows('sessions', Array.isArray(o.sessions) ? o.sessions : sessionsFixture, 'ses');
    if (bag('consents').size === 0) {
      for (const row of Array.isArray(o.consents) ? o.consents : consentsFixture) {
        if (isObject(row) && str(row.type)) bag('consents').set(row.type, copy(row));
      }
    }
    if (!bag('challenges').has('rst_demo')) {
      bag('challenges').set('rst_demo', {
        id: 'rst_demo',
        kind: 'reset',
        expiresAt: null,
        used: false,
      });
    }
  }

  /** @returns {Record<string, any>} the customer */
  function user() {
    seed();
    return bag('users').get(ME);
  }

  /** @returns {{ enabled: boolean, methods: string[], recoveryCodes: string[] }} */
  function mfa() {
    seed();
    return bag('mfa').get(ME);
  }

  /** @param {string} name @param {string} prefix @returns {string} an id the collection does not hold */
  function newId(name, prefix) {
    const collection = bag(name);
    let id = db.nextId(prefix);
    while (collection.has(id)) id = db.nextId(prefix);
    return id;
  }

  /** @returns {string[]} a fresh, deterministic set of recovery codes */
  function newRecoveryCodes() {
    /** @type {string[]} */
    const codes = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
      const n = Number(db.nextId('rc').slice(3));
      codes.push(`wf${String(n).padStart(4, '0')}-${String((n * 7919) % 10000).padStart(4, '0')}`);
    }
    return codes;
  }

  // ── responses ──

  /**
   * RFC 9457 problem response.
   * @param {Request} request
   * @param {number} status
   * @param {string} code  canonical SDK code (`NOT_FOUND`)
   * @param {string} detail
   * @param {Record<string, unknown>} [extensions]
   * @param {Record<string, string>} [headers]
   */
  function problem(request, status, code, detail, extensions = {}, headers = {}) {
    const requestId = request.headers.get('x-request-id') || db.nextId('req_mock');
    return HttpResponse.json(
      {
        type: `${DEFAULT_BASE_URL}/problems/${code.toLowerCase().replace(/_/g, '-')}`,
        title: TITLES[code] || code,
        status,
        detail,
        code,
        requestId,
        ...extensions,
      },
      {
        status,
        headers: {
          'Content-Type': 'application/problem+json',
          'X-Request-Id': requestId,
          ...headers,
        },
      }
    );
  }

  /**
   * `{ data, meta? }` envelope.
   * @param {unknown} data @param {number} [status] @param {Record<string, unknown>} [meta]
   */
  function ok(data, status = 200, meta) {
    return HttpResponse.json(meta ? { data, meta } : { data }, { status });
  }

  /** `204 No Content`. */
  function noContent() {
    return new HttpResponse(null, { status: 204 });
  }

  /** Marker thrown by the helpers below to answer with a problem document. */
  class Reply {
    /** @param {number} status @param {string} code @param {string} detail @param {Record<string, unknown>} [extensions] */
    constructor(status, code, detail, extensions) {
      this.status = status;
      this.code = code;
      this.detail = detail;
      this.extensions = extensions;
    }
  }

  /** @param {Issue[]} errors @returns {Reply} a 422 listing every invalid field */
  function invalid(errors) {
    return new Reply(422, 'VALIDATION_FAILED', errors[0].detail || 'The request is invalid', {
      errors,
    });
  }

  /** @param {string} what @returns {Reply} */
  function notFound(what) {
    return new Reply(404, 'NOT_FOUND', `${what} was not found`);
  }

  /** @param {string} detail @param {Record<string, unknown>} [extensions] @returns {Reply} */
  function conflict(detail, extensions) {
    return new Reply(409, 'CONFLICT', detail, extensions);
  }

  /**
   * A refused secret. 403, not 401: the session is valid, the secret in the body is not.
   * @param {'INVALID_CREDENTIALS'|'OTP_INVALID'|'OTP_EXPIRED'} code @param {string} detail
   * @returns {Reply}
   */
  function refused(code, detail) {
    return new Reply(403, code, detail, { reason: code.toLowerCase() });
  }

  /**
   * The scenario forced on a request: the `X-Mock-Scenario` header, else `options.scenarios[key]`
   * (any of the route's keys), else `options.scenarios['*']`.
   * @param {Request} request
   * @param {string[]} keys
   * @returns {AccountMockScenario|undefined}
   */
  function scenarioOf(request, keys) {
    const named = keys.map((k) => scenarios[k]).find((s) => s !== undefined);
    const wanted = str(request.headers.get('x-mock-scenario')) || named || scenarios['*'];
    return SCENARIOS.includes(wanted) ? /** @type {AccountMockScenario} */ (wanted) : undefined;
  }

  /** @param {Request} request @throws {Reply} 401 without credentials or once the account is gone */
  function requireUser(request) {
    if (requireAuth && !request.headers.get('authorization')) {
      throw new Reply(401, 'UNAUTHENTICATED', 'Sign in to manage your account', {
        reason: 'unauthenticated',
      });
    }
    seed();
    if (bag('meta').get('deleted')) {
      throw new Reply(401, 'UNAUTHENTICATED', 'This account was deleted', {
        reason: 'unauthenticated',
      });
    }
  }

  /**
   * Wrap a resolver: optional latency, forced scenario, login check, `Reply` → problem document.
   * @param {string[]} keys  endpoint keys of the route (several keys may share one method + path)
   * @param {(info: { request: Request, params: Record<string, any>, query: URLSearchParams }) => unknown} resolver
   * @param {boolean} list  the route answers a list (so the `empty` scenario applies)
   */
  function handle(keys, resolver, list) {
    const isPublic = keys.every((k) => PUBLIC_KEYS.includes(k));
    return async (/** @type {{ request: Request, params: Record<string, any> }} */ info) => {
      if (delayMs > 0) await delay(delayMs);
      const { request } = info;
      const retry = { 'Retry-After': String(retryAfterSec) };
      const scenario = scenarioOf(request, keys);
      if (scenario === 'server-error') {
        return problem(request, 500, 'INTERNAL_ERROR', 'The account service failed');
      }
      if (scenario === 'unavailable') {
        return problem(
          request,
          503,
          'SERVER_UNAVAILABLE',
          'The account service is down for maintenance',
          {},
          retry
        );
      }
      if (scenario === 'rate-limited') {
        return problem(
          request,
          429,
          'RATE_LIMITED',
          'Too many account requests',
          { retryAfter: retryAfterSec },
          retry
        );
      }
      try {
        if (!isPublic) requireUser(request);
        if (scenario === 'empty' && list) {
          return ok(
            [],
            200,
            keys.some((k) => k.includes('notifications')) ? emptyPage() : undefined
          );
        }
        return await resolver({
          request,
          params: info.params,
          query: new URL(request.url).searchParams,
        });
      } catch (e) {
        if (e instanceof Reply) return problem(request, e.status, e.code, e.detail, e.extensions);
        throw e;
      }
    };
  }

  /** `meta` of an empty inbox page. */
  function emptyPage() {
    return { hasMore: false, total: 0, unread: 0 };
  }

  /** @param {string} key endpoint key @returns {string} MSW URL pattern */
  function url(key) {
    const path = endpoints
      .get(key, { id: '__id__', p: '__p__' })
      .replace('__id__', ':id')
      .replace('__p__', ':p');
    return /^https?:\/\//.test(path) ? path : `${baseUrl}${path}`;
  }

  /** @param {Request} request @returns {Promise<unknown>} the JSON body, `undefined` when absent */
  async function bodyOf(request) {
    try {
      return await request.json();
    } catch {
      return undefined;
    }
  }

  /** @param {Request} request @returns {Promise<Record<string, any>>} @throws {Reply} 422 when not an object */
  async function objectBody(request) {
    const body = await bodyOf(request);
    if (!isObject(body)) {
      throw invalid([fieldError('', 'type', 'The request body must be a JSON object')]);
    }
    return body;
  }

  /** @param {Request} request @returns {Promise<Record<string, any>>} the JSON body, `{}` when absent */
  async function optionalBody(request) {
    const body = await bodyOf(request);
    return isObject(body) ? body : {};
  }

  // ── challenges (one‑time codes and reset tokens) ──

  /**
   * @param {'email'|'phone'|'mfa'|'reset'} kind @param {Record<string, unknown>} [extra]
   * @returns {Record<string, any>}
   */
  function newChallenge(kind, extra = {}) {
    const id = newId('challenges', kind === 'reset' ? 'rst' : 'chl');
    const challenge = { id, kind, expiresAt: now() + challengeTtlMs, used: false, ...extra };
    bag('challenges').set(id, challenge);
    return challenge;
  }

  /**
   * The live challenge of a verification step, checked against its code.
   * @param {unknown} id @param {unknown} code @param {string[]} kinds
   * @returns {Record<string, any>}
   * @throws {Reply} 404 unknown · 403 `OTP_EXPIRED` spent or timed out · 403 `OTP_INVALID` wrong code
   */
  function redeem(id, code, kinds) {
    const challenge = bag('challenges').get(String(id));
    if (!challenge || !kinds.includes(challenge.kind)) {
      throw notFound(`Challenge ${String(id)}`);
    }
    if (challenge.used || (challenge.expiresAt !== null && now() > challenge.expiresAt)) {
      throw refused('OTP_EXPIRED', 'This code has expired, request a new one');
    }
    if (String(code).replace(/\s+/g, '') !== otpCode) {
      throw refused('OTP_INVALID', 'This code is not correct');
    }
    challenge.used = true;
    return challenge;
  }

  /** @param {Record<string, any>} body @returns {{ challengeId: string, code: string }} @throws {Reply} 422 */
  function challengeBody(body) {
    /** @type {Issue[]} */
    const errors = [];
    if (!str(body.challengeId)) {
      errors.push(fieldError('/challengeId', 'required', 'challengeId is required'));
    }
    const code = typeof body.code === 'number' ? String(body.code) : str(body.code);
    if (!code) errors.push(fieldError('/code', 'required', 'code is required'));
    if (errors.length > 0) throw invalid(errors);
    return { challengeId: body.challengeId.trim(), code: /** @type {string} */ (code) };
  }

  /** @param {unknown} value @param {string} pointer @returns {Issue[]} what the password policy refuses */
  function passwordErrors(value, pointer) {
    if (typeof value !== 'string' || value === '') {
      return [fieldError(pointer, 'required', 'A password is required')];
    }
    if (value.length < PASSWORD_MIN_LENGTH) {
      return [
        fieldError(
          pointer,
          'minLength',
          `The password must have at least ${PASSWORD_MIN_LENGTH} characters`
        ),
      ];
    }
    if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) {
      return [fieldError(pointer, 'policy', 'The password must contain a letter and a digit')];
    }
    return [];
  }

  // ── user ──

  /** @param {Record<string, any>} body @returns {Issue[]} what is wrong with a profile patch */
  function userErrors(body) {
    /** @type {Issue[]} */
    const errors = [];
    const today = new Date(now()).toISOString().slice(0, 10);
    const current = user();
    if (
      given(body, 'email') &&
      String(body.email).toLowerCase() !== String(current.email).toLowerCase()
    ) {
      errors.push(fieldError('/email', 'readonly', 'The e-mail changes through POST /v1/me/email'));
    }
    if (given(body, 'phone') && phoneDigits(body.phone) !== phoneDigits(current.phone)) {
      errors.push(fieldError('/phone', 'readonly', 'The phone changes through POST /v1/me/phone'));
    }
    for (const key of ['firstName', 'lastName']) {
      if (given(body, key) && body[key] !== null && !str(body[key])) {
        errors.push(fieldError(`/${key}`, 'required', `${key} must not be blank`));
      }
    }
    if (given(body, 'dob') && body.dob !== null) {
      if (!isDate(body.dob)) {
        errors.push(fieldError('/dob', 'date', 'dob must be a YYYY-MM-DD date'));
      } else if (body.dob > today) {
        errors.push(fieldError('/dob', 'past', 'dob must not be in the future'));
      }
    }
    if (given(body, 'gender') && body.gender !== null && !GENDERS.includes(body.gender)) {
      errors.push(fieldError('/gender', 'enum', `gender must be one of ${GENDERS.join(', ')}`));
    }
    if (
      given(body, 'nationality') &&
      body.nationality !== null &&
      !(typeof body.nationality === 'string' && COUNTRY_RE.test(body.nationality))
    ) {
      errors.push(fieldError('/nationality', 'pattern', 'nationality must be an ISO alpha-2 code'));
    }
    return errors;
  }

  // ── preferences ──

  /** @param {Record<string, any>} body @returns {Issue[]} what is wrong with a preferences patch */
  function preferencesErrors(body) {
    /** @type {Issue[]} */
    const errors = [];
    if (
      given(body, 'locale') &&
      !(typeof body.locale === 'string' && LOCALE_RE.test(body.locale))
    ) {
      errors.push(fieldError('/locale', 'pattern', 'locale must be a BCP-47 tag such as en-IN'));
    }
    if (
      given(body, 'currency') &&
      !(typeof body.currency === 'string' && CURRENCY_RE.test(body.currency))
    ) {
      errors.push(fieldError('/currency', 'pattern', 'currency must be an ISO-4217 code'));
    }
    if (
      given(body, 'homeAirport') &&
      body.homeAirport !== null &&
      !(typeof body.homeAirport === 'string' && IATA_RE.test(body.homeAirport))
    ) {
      errors.push(fieldError('/homeAirport', 'pattern', 'homeAirport must be an IATA code'));
    }
    for (const key of ['seatPref', 'mealPref']) {
      if (given(body, key) && body[key] !== null && typeof body[key] !== 'string') {
        errors.push(fieldError(`/${key}`, 'type', `${key} must be a string`));
      }
    }
    if (given(body, 'hour12') && body.hour12 !== null && typeof body.hour12 !== 'boolean') {
      errors.push(fieldError('/hour12', 'type', 'hour12 must be a boolean'));
    }
    if (given(body, 'notifications')) {
      if (!isObject(body.notifications)) {
        errors.push(fieldError('/notifications', 'type', 'notifications must be an object'));
      } else {
        for (const [channel, value] of Object.entries(body.notifications)) {
          if (typeof value !== 'boolean') {
            errors.push(
              fieldError(`/notifications/${channel}`, 'type', `${channel} must be a boolean`)
            );
          }
        }
      }
    }
    return errors;
  }

  // ── addresses ──

  /**
   * @param {Record<string, any>} body @param {boolean} partial @param {string} [prefix] @param {string} [baseCountry]
   * @returns {Issue[]} what is wrong with an address (a patch checks the given fields only)
   */
  function addressErrors(body, partial, prefix = '', baseCountry) {
    /** @type {Issue[]} */
    const errors = [];
    for (const key of ADDRESS_REQUIRED) {
      if ((!partial || given(body, key)) && !str(body[key])) {
        errors.push(fieldError(`${prefix}/${key}`, 'required', `${key} is required`));
      }
    }
    for (const key of ['line1', 'line2', 'city', 'state', 'postalBox', 'label', 'name']) {
      if (given(body, key) && body[key] !== null && typeof body[key] !== 'string') {
        errors.push(fieldError(`${prefix}/${key}`, 'type', `${key} must be a string`));
      }
    }
    const country = str(body.countryCode);
    if (country && !COUNTRY_RE.test(country)) {
      errors.push(
        fieldError(`${prefix}/countryCode`, 'pattern', 'countryCode must be an ISO alpha-2 code')
      );
    }
    const where = country && COUNTRY_RE.test(country) ? country : baseCountry;
    if (str(body.postalCode) && !isPostalCode(body.postalCode, where)) {
      errors.push(
        fieldError(`${prefix}/postalCode`, 'pattern', 'postalCode is not valid for the country')
      );
    }
    if (given(body, 'isDefault') && typeof body.isDefault !== 'boolean') {
      errors.push(fieldError(`${prefix}/isDefault`, 'type', 'isDefault must be a boolean'));
    }
    return errors;
  }

  /** @param {unknown} id @returns {Record<string, any>} @throws {Reply} 404 */
  function addressOf(id) {
    const hit = bag('addresses').get(String(id));
    if (!hit) throw notFound(`Address ${String(id)}`);
    return hit;
  }

  /** Make `id` the only default address (the first one when `id` is gone). @param {string} [id] */
  function setDefaultAddress(id) {
    const collection = bag('addresses');
    const chosen = id && collection.has(id) ? id : collection.keys().next().value;
    for (const a of collection.values()) a.isDefault = a.id === chosen;
  }

  /**
   * Apply a (validated) body to an address record: `null` clears a field, the country is
   * upper‑cased, `updatedAt` is stamped.
   * @param {Record<string, any>} target @param {Record<string, any>} body
   */
  function assignAddress(target, body) {
    for (const [key, value] of Object.entries(body)) {
      if (READ_ONLY.includes(key)) continue;
      if (value === null || value === undefined) delete target[key];
      else target[key] = copy(value);
    }
    if (typeof target.countryCode === 'string')
      target.countryCode = target.countryCode.toUpperCase();
    target.isDefault = target.isDefault === true;
    target.updatedAt = iso(now());
  }

  // ── notifications ──

  /** @returns {Record<string, any>[]} the inbox, newest first */
  function inbox() {
    return [...bag('notifications').values()].sort((a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt))
    );
  }

  // ── routes ──

  /** @type {import('msw').HttpHandler[]} */
  const routes = [];
  /** Routes registered so far, as `method pattern`. */
  const registered = new Set();
  const table = endpoints.all();

  /**
   * Register the route of one or several endpoint keys once. Keys that resolve to the same method
   * + path (as `account.notifications.list` / `.unreadCount` do) share one handler, whose
   * scenario lookup knows all of them; keys overridden to different routes get a handler each.
   * @param {string|string[]} key
   * @param {Parameters<typeof handle>[1]} resolver
   * @param {boolean} [list]
   */
  function route(key, resolver, list = false) {
    /** @type {Map<string, { method: string, pattern: string, keys: string[] }>} */
    const groups = new Map();
    for (const k of Array.isArray(key) ? key : [key]) {
      const method = table[k].method.toLowerCase();
      const pattern = url(k);
      const id = `${method} ${pattern}`;
      if (registered.has(id)) continue;
      const group = groups.get(id) || { method, pattern, keys: [] };
      group.keys.push(k);
      groups.set(id, group);
    }
    for (const [id, group] of groups) {
      registered.add(id);
      routes.push(http[group.method](group.pattern, handle(group.keys, resolver, list)));
    }
  }

  // ── profile ──

  route('account.me', () => ok(copy(user())));

  route('account.update', async ({ request }) => {
    const body = await objectBody(request);
    const errors = userErrors(body);
    if (errors.length > 0) throw invalid(errors);
    const record = user();
    for (const [key, value] of Object.entries(body)) {
      if (USER_READ_ONLY.includes(key) || READ_ONLY.includes(key)) continue;
      if (key === 'email' || key === 'phone') continue;
      if (value === null) delete record[key];
      else record[key] = copy(value);
    }
    if (typeof record.nationality === 'string')
      record.nationality = record.nationality.toUpperCase();
    return ok(copy(record));
  });

  route('account.changeEmail', async ({ request }) => {
    const body = await objectBody(request);
    const email = str(body.email);
    if (!email) throw invalid([fieldError('/email', 'required', 'email is required')]);
    if (!isEmail(email)) throw invalid([fieldError('/email', 'email', 'email is not valid')]);
    if (email.toLowerCase() === String(user().email || '').toLowerCase()) {
      throw invalid([fieldError('/email', 'same', 'This is already the e-mail of the account')]);
    }
    if (takenEmails.includes(email.toLowerCase())) {
      throw conflict('This e-mail address belongs to another account', { field: 'email' });
    }
    const challenge = newChallenge('email', { value: email });
    return ok(
      {
        challengeId: challenge.id,
        expiresAt: iso(challenge.expiresAt),
        sentTo: maskEmail(email),
        resendAfterMs: RESEND_AFTER_MS,
      },
      202
    );
  });

  route('account.changePhone', async ({ request }) => {
    const body = await objectBody(request);
    if (body.phone === undefined || body.phone === null || body.phone === '') {
      throw invalid([fieldError('/phone', 'required', 'phone is required')]);
    }
    if (!isPhone(body.phone)) throw invalid([fieldError('/phone', 'phone', 'phone is not valid')]);
    const digits = phoneDigits(body.phone);
    if (digits === phoneDigits(user().phone)) {
      throw invalid([fieldError('/phone', 'same', 'This is already the phone of the account')]);
    }
    if (takenPhones.includes(digits)) {
      throw conflict('This phone number belongs to another account', { field: 'phone' });
    }
    const challenge = newChallenge('phone', { value: copy(body.phone) });
    return ok(
      {
        challengeId: challenge.id,
        expiresAt: iso(challenge.expiresAt),
        sentTo: maskPhone(body.phone),
        resendAfterMs: RESEND_AFTER_MS,
      },
      202
    );
  });

  route('account.verifyChange', async ({ request }) => {
    const { challengeId, code } = challengeBody(await objectBody(request));
    const challenge = redeem(challengeId, code, ['email', 'phone']);
    const record = user();
    record.verified = isObject(record.verified) ? record.verified : { email: false, phone: false };
    if (challenge.kind === 'email') {
      record.email = challenge.value;
      record.verified.email = true;
    } else {
      record.phone = toPhone(challenge.value);
      record.verified.phone = true;
    }
    return ok(copy(record));
  });

  route('account.changePassword', async ({ request }) => {
    const body = await objectBody(request);
    if (typeof body.current !== 'string' || body.current === '') {
      throw invalid([fieldError('/current', 'required', 'The current password is required')]);
    }
    const credentials = bag('credentials').get(ME);
    if (body.current !== credentials.password) {
      throw refused('INVALID_CREDENTIALS', 'The current password is not correct');
    }
    const errors = passwordErrors(body.next, '/next');
    if (errors.length === 0 && body.next === body.current) {
      errors.push(fieldError('/next', 'same', 'The new password must differ from the current one'));
    }
    if (errors.length > 0) throw invalid(errors);
    credentials.password = body.next;
    return noContent();
  });

  route('account.requestPasswordReset', async ({ request }) => {
    seed();
    const body = await objectBody(request);
    const identifier = str(body.identifier);
    if (!identifier) {
      throw invalid([fieldError('/identifier', 'required', 'identifier is required')]);
    }
    // The answer never tells whether the account exists; a token is issued only when it does.
    const record = bag('meta').get('deleted') ? undefined : bag('users').get(ME);
    const known =
      record &&
      (identifier.toLowerCase() === String(record.email || '').toLowerCase() ||
        samePhone(identifier, record.phone));
    if (known) newChallenge('reset');
    return ok({ accepted: true }, 202);
  });

  route('account.resetPassword', async ({ request }) => {
    seed();
    const body = await objectBody(request);
    const token = str(body.token);
    if (!token) throw invalid([fieldError('/token', 'required', 'token is required')]);
    const challenge = bag('challenges').get(token);
    if (!challenge || challenge.kind !== 'reset') {
      throw refused('OTP_INVALID', 'This reset link is not valid');
    }
    if (challenge.used || (challenge.expiresAt !== null && now() > challenge.expiresAt)) {
      throw refused('OTP_EXPIRED', 'This reset link has expired, request a new one');
    }
    const errors = passwordErrors(body.password, '/password');
    if (errors.length > 0) throw invalid(errors);
    const credentials = bag('credentials').get(ME);
    // A token that outlived its account opens nothing.
    if (!credentials) throw refused('OTP_INVALID', 'This reset link is not valid');
    challenge.used = true;
    credentials.password = body.password;
    return noContent();
  });

  // ── preferences ──

  route('account.preferences.get', () => ok(copy(bag('preferences').get(ME))));

  route('account.preferences.set', async ({ request }) => {
    const body = await objectBody(request);
    const errors = preferencesErrors(body);
    if (errors.length > 0) throw invalid(errors);
    const record = bag('preferences').get(ME);
    for (const [key, value] of Object.entries(body)) {
      if (READ_ONLY.includes(key)) continue;
      if (key === 'notifications') {
        record.notifications = { ...(record.notifications || {}), ...value };
      } else if (value === null) delete record[key];
      else record[key] = copy(value);
    }
    if (typeof record.currency === 'string') record.currency = record.currency.toUpperCase();
    if (typeof record.homeAirport === 'string')
      record.homeAirport = record.homeAirport.toUpperCase();
    return ok(copy(record));
  });

  // ── addresses ──

  route('account.addresses.list', () => ok(copy([...bag('addresses').values()])), true);

  route('account.addresses.create', async ({ request }) => {
    const body = await objectBody(request);
    const errors = addressErrors(body, false);
    if (errors.length > 0) throw invalid(errors);
    const collection = bag('addresses');
    if (collection.size >= maxAddresses) {
      throw conflict(`No more than ${maxAddresses} addresses can be saved`, {
        limit: maxAddresses,
      });
    }
    /** @type {Record<string, any>} */
    const record = { id: newId('addresses', 'adr') };
    assignAddress(record, body);
    collection.set(record.id, record);
    if (record.isDefault || ![...collection.values()].some((a) => a.isDefault)) {
      setDefaultAddress(record.id);
    }
    return ok(copy(record), 201);
  });

  route('account.addresses.update', async ({ request, params }) => {
    const record = addressOf(params.id);
    const body = await objectBody(request);
    const errors = addressErrors(body, true, '', record.countryCode);
    if (errors.length > 0) throw invalid(errors);
    assignAddress(record, body);
    if (body.isDefault === true) setDefaultAddress(record.id);
    return ok(copy(record));
  });

  route('account.addresses.remove', ({ params }) => {
    const record = addressOf(params.id);
    bag('addresses').delete(record.id);
    if (record.isDefault) setDefaultAddress();
    return noContent();
  });

  route('account.addresses.setDefault', ({ params }) => {
    const record = addressOf(params.id);
    setDefaultAddress(record.id);
    record.updatedAt = iso(now());
    return ok(copy(record));
  });

  // ── billing profiles ──

  route('account.billingProfiles.list', () => ok(copy([...bag('billingProfiles').values()])), true);

  route('account.billingProfiles.create', async ({ request }) => {
    const body = await objectBody(request);
    /** @type {Issue[]} */
    const errors = [];
    if (!str(body.company)) errors.push(fieldError('/company', 'required', 'company is required'));
    if (!isObject(body.address)) {
      errors.push(fieldError('/address', 'required', 'address is required'));
    } else errors.push(...addressErrors(body.address, false, '/address'));
    const country = isObject(body.address) ? str(body.address.countryCode) : undefined;
    const gst = str(body.gst);
    if (!gst) errors.push(fieldError('/gst', 'required', 'gst is required'));
    else if ((!country || country.toUpperCase() === 'IN') && !isGstin(gst)) {
      errors.push(fieldError('/gst', 'gstin', 'gst is not a valid GSTIN'));
    }
    if (given(body, 'email') && body.email !== null && !isEmail(body.email)) {
      errors.push(fieldError('/email', 'email', 'email is not valid'));
    }
    if (errors.length > 0) throw invalid(errors);
    const number = /** @type {string} */ (gst).toUpperCase();
    const collection = bag('billingProfiles');
    const existing = [...collection.values()].find((p) => String(p.gst).toUpperCase() === number);
    if (existing) {
      throw conflict(`A billing profile for ${number} is already saved`, {
        existingId: existing.id,
      });
    }
    /** @type {Record<string, any>} */
    const record = {
      id: newId('billingProfiles', 'bil'),
      gst: number,
      company: str(body.company),
      address: copy(body.address),
      createdAt: iso(now()),
    };
    record.address.countryCode = String(record.address.countryCode).toUpperCase();
    if (str(body.email)) record.email = str(body.email);
    collection.set(record.id, record);
    return ok(copy(record), 201);
  });

  route('account.billingProfiles.remove', ({ params }) => {
    const collection = bag('billingProfiles');
    if (!collection.has(String(params.id))) throw notFound(`Billing profile ${String(params.id)}`);
    collection.delete(String(params.id));
    return noContent();
  });

  // ── notifications ──

  route(
    ['account.notifications.list', 'account.notifications.unreadCount'],
    ({ query }) => {
      const all = inbox();
      const unread = all.filter((n) => n.read !== true).length;
      const unreadOnly = ['true', '1'].includes(String(query.get('unreadOnly')));
      const rows = unreadOnly ? all.filter((n) => n.read !== true) : all;
      let size = pageSize;
      if (query.has('limit')) {
        const limit = Number(query.get('limit'));
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
          throw invalid([
            parameterError('limit', 'range', `limit must be between 1 and ${MAX_PAGE_SIZE}`),
          ]);
        }
        size = limit;
      }
      let start = 0;
      if (query.has('cursor')) {
        const m = CURSOR_RE.exec(String(query.get('cursor')));
        if (!m) throw invalid([parameterError('cursor', 'invalid', 'cursor is not valid')]);
        start = Number(m[1]);
      }
      const items = rows.slice(start, start + size);
      const hasMore = start + size < rows.length;
      /** @type {Record<string, unknown>} */
      const meta = { hasMore, total: rows.length, unread };
      if (hasMore) meta.cursor = `o_${start + size}`;
      return ok(copy(items), 200, meta);
    },
    true
  );

  route('account.notifications.markRead', async ({ request }) => {
    const body = await objectBody(request);
    const collection = bag('notifications');
    let updated = 0;
    if (body.all === true) {
      for (const n of collection.values()) {
        if (n.read !== true) updated += 1;
        n.read = true;
      }
    } else if (Array.isArray(body.ids) && body.ids.length > 0 && body.ids.every((id) => str(id))) {
      for (const id of body.ids) {
        const n = collection.get(String(id).trim());
        if (!n || n.read === true) continue;
        n.read = true;
        updated += 1;
      }
    } else {
      throw invalid([
        fieldError('/ids', 'required', 'ids (a list of ids) or all: true is required'),
      ]);
    }
    const unread = [...collection.values()].filter((n) => n.read !== true).length;
    return ok({ updated, unread });
  });

  route('account.notifications.registerPush', async ({ request }) => {
    const body = await objectBody(request);
    /** @type {Issue[]} */
    const errors = [];
    if (!str(body.token)) errors.push(fieldError('/token', 'required', 'token is required'));
    if (!str(body.platform)) {
      errors.push(fieldError('/platform', 'required', 'platform is required'));
    }
    if (errors.length > 0) throw invalid(errors);
    const record = {
      token: body.token.trim(),
      platform: body.platform.trim().toLowerCase(),
      registeredAt: iso(now()),
    };
    bag('pushTokens').set(record.token, record);
    return ok(copy(record), 201);
  });

  route('account.notifications.unregisterPush', async ({ request, query }) => {
    const body = await optionalBody(request);
    const token = str(body.token) || str(query.get('token'));
    if (!token) throw invalid([fieldError('/token', 'required', 'token is required')]);
    bag('pushTokens').delete(token);
    return noContent();
  });

  // ── sessions ──

  route('account.sessions.list', () => ok(copy([...bag('sessions').values()])), true);

  route('account.sessions.revokeOthers', () => {
    const collection = bag('sessions');
    let revoked = 0;
    for (const s of [...collection.values()]) {
      if (s.current === true) continue;
      collection.delete(s.id);
      revoked += 1;
    }
    return ok(copy([...collection.values()]), 200, { revoked });
  });

  route('account.sessions.revoke', ({ params }) => {
    const collection = bag('sessions');
    if (!collection.has(String(params.id))) throw notFound(`Session ${String(params.id)}`);
    collection.delete(String(params.id));
    return noContent();
  });

  // ── MFA ──

  /** @returns {{ enabled: boolean, methods: string[] }} the public MFA status */
  function mfaStatus() {
    const m = mfa();
    return { enabled: m.enabled, methods: [...m.methods] };
  }

  route('account.mfa.status', () => ok(mfaStatus()));

  route('account.mfa.enable', async ({ request }) => {
    const body = await objectBody(request);
    const method = str(body.method);
    if (!method || !MFA_METHODS.includes(method)) {
      throw invalid([
        fieldError('/method', 'enum', `method must be one of ${MFA_METHODS.join(', ')}`),
      ]);
    }
    if (mfa().methods.includes(method)) {
      throw conflict(`MFA by ${method} is already enabled`, { method });
    }
    const record = user();
    if (method === 'sms' && phoneDigits(record.phone) === '') {
      throw conflict('Add a phone number before enabling MFA by SMS', { method });
    }
    if (method === 'email' && !str(record.email)) {
      throw conflict('Add an e-mail address before enabling MFA by e-mail', { method });
    }
    const challenge = newChallenge('mfa', { method });
    /** @type {Record<string, unknown>} */
    const data = { challengeId: challenge.id, method, expiresAt: iso(challenge.expiresAt) };
    if (method === 'totp') {
      const label = encodeURIComponent(`Wayfarer:${record.email || record.id}`);
      data.secret = TOTP_SECRET;
      data.qr = `otpauth://totp/${label}?secret=${TOTP_SECRET}&issuer=Wayfarer`;
    } else {
      data.sentTo = method === 'sms' ? maskPhone(record.phone) : maskEmail(record.email);
    }
    return ok(data, 201);
  });

  route('account.mfa.confirm', async ({ request }) => {
    const { challengeId, code } = challengeBody(await objectBody(request));
    const challenge = redeem(challengeId, code, ['mfa']);
    const m = mfa();
    if (!m.methods.includes(challenge.method)) m.methods.push(challenge.method);
    m.enabled = true;
    if (m.recoveryCodes.length === 0) m.recoveryCodes = newRecoveryCodes();
    return ok({ ...mfaStatus(), recoveryCodes: [...m.recoveryCodes] });
  });

  route('account.mfa.disable', async ({ request }) => {
    const body = await objectBody(request);
    const code = typeof body.code === 'number' ? String(body.code) : str(body.code);
    if (!code) throw invalid([fieldError('/code', 'required', 'code is required')]);
    const m = mfa();
    if (!m.enabled) throw conflict('MFA is not enabled');
    if (code !== otpCode && !m.recoveryCodes.includes(code)) {
      throw refused('OTP_INVALID', 'This code is not correct');
    }
    m.enabled = false;
    m.methods = [];
    m.recoveryCodes = [];
    return ok(mfaStatus());
  });

  route('account.mfa.recoveryCodes', async ({ request }) => {
    const body = await optionalBody(request);
    if (given(body, 'regenerate') && typeof body.regenerate !== 'boolean') {
      throw invalid([fieldError('/regenerate', 'type', 'regenerate must be a boolean')]);
    }
    const m = mfa();
    if (!m.enabled) throw conflict('MFA is not enabled');
    if (body.regenerate === true || m.recoveryCodes.length === 0) {
      m.recoveryCodes = newRecoveryCodes();
    }
    return ok({ recoveryCodes: [...m.recoveryCodes] });
  });

  // ── providers ──

  /** @returns {string[]} the linked providers (the stored list itself) */
  function linked() {
    const record = user();
    if (!Array.isArray(record.providers)) record.providers = [];
    return record.providers;
  }

  route('account.providers.list', () => ok([...linked()]), true);

  route('account.providers.link', async ({ request, params }) => {
    const provider = String(params.p).toLowerCase();
    if (!linkable.includes(provider)) {
      throw invalid([
        parameterError('p', 'enum', `provider must be one of ${linkable.join(', ')}`),
      ]);
    }
    const body = await objectBody(request);
    const code = str(body.code);
    const idToken = str(body.idToken);
    if (!code && !idToken) {
      throw invalid([fieldError('/code', 'required', 'code or idToken is required')]);
    }
    if (code && !str(body.redirectUri)) {
      throw invalid([fieldError('/redirectUri', 'required', 'redirectUri is required with code')]);
    }
    if (code === 'invalid' || idToken === 'invalid') {
      throw refused('INVALID_CREDENTIALS', `${provider} did not accept this sign-in`);
    }
    if (linked().includes(provider)) {
      throw conflict(`${provider} is already linked to this account`, { provider });
    }
    linked().push(provider);
    return ok([...linked()], 201);
  });

  route('account.providers.unlink', ({ params }) => {
    const provider = String(params.p).toLowerCase();
    const list = linked();
    if (!list.includes(provider)) throw notFound(`A ${provider} link`);
    user().providers = list.filter((p) => p !== provider);
    return ok([...linked()]);
  });

  // ── consents ──

  route('account.consents.get', () => ok(copy([...bag('consents').values()])), true);

  route('account.consents.set', async ({ request }) => {
    const body = await objectBody(request);
    /** @type {Issue[]} */
    const errors = [];
    const known = [...CONSENT_FLAGS, 'terms'];
    for (const key of Object.keys(body)) {
      if (!known.includes(key)) {
        errors.push(fieldError(`/${key}`, 'unknown', `${key} is not a consent type`));
      }
    }
    for (const flag of CONSENT_FLAGS) {
      if (given(body, flag) && typeof body[flag] !== 'boolean') {
        errors.push(fieldError(`/${flag}`, 'type', `${flag} must be a boolean`));
      }
    }
    if (given(body, 'terms') && !str(body.terms)) {
      errors.push(fieldError('/terms', 'required', 'terms must be the accepted policy version'));
    }
    if (errors.length === 0 && Object.keys(body).length === 0) {
      errors.push(fieldError('', 'required', 'At least one consent is required'));
    }
    if (errors.length > 0) throw invalid(errors);
    const collection = bag('consents');
    const at = iso(now());
    for (const flag of CONSENT_FLAGS) {
      if (!given(body, flag)) continue;
      collection.set(flag, { type: flag, granted: body[flag], version: policyVersion, at });
    }
    if (given(body, 'terms')) {
      collection.set('terms', { type: 'terms', granted: true, version: body.terms.trim(), at });
    }
    return ok(copy([...collection.values()]));
  });

  // ── data export / deletion ──

  /** @param {Record<string, any>} record @returns {Record<string, unknown>} public view of an export */
  function exportView(record) {
    if (record.polls <= exportPolls) return { status: 'processing', eta: record.eta };
    return {
      status: 'ready',
      url: `https://downloads.ota.com/exports/${record.id}.zip`,
      expiresAt: iso(record.requestedAt + EXPORT_ETA_MS + EXPORT_LINK_TTL_MS),
    };
  }

  route('account.exportData', () => {
    const collection = bag('exports');
    const pending = [...collection.values()].find((r) => r.polls <= exportPolls);
    if (pending) return ok({ requestId: pending.id, eta: pending.eta, status: 'processing' });
    const record = {
      id: newId('exports', 'exp'),
      requestedAt: now(),
      eta: iso(now() + EXPORT_ETA_MS),
      polls: 0,
    };
    collection.set(record.id, record);
    return ok({ requestId: record.id, eta: record.eta, status: 'queued' }, 202);
  });

  route('account.exportStatus', ({ params }) => {
    const record = bag('exports').get(String(params.id));
    if (!record) throw notFound(`Export ${String(params.id)}`);
    record.polls += 1;
    return ok(exportView(record));
  });

  route('account.delete', async ({ request }) => {
    const body = await optionalBody(request);
    const password =
      typeof body.password === 'string' && body.password !== '' ? body.password : undefined;
    const challenge = body.otpChallenge;
    const hasChallenge = challenge !== undefined && challenge !== null && challenge !== '';
    if (password === undefined && !hasChallenge) {
      throw invalid([
        fieldError('/password', 'required', 'The password or a one-time challenge is required'),
      ]);
    }
    if (password !== undefined && password !== bag('credentials').get(ME).password) {
      throw refused('INVALID_CREDENTIALS', 'The password is not correct');
    }
    if (hasChallenge) {
      // A challenge with a code is checked here; a bare id was verified by the OTP routes.
      const id = isObject(challenge) ? str(challenge.challengeId) : str(challenge);
      if (!id) {
        throw invalid([
          fieldError('/otpChallenge', 'required', 'otpChallenge must carry a challenge id'),
        ]);
      }
      if (
        isObject(challenge) &&
        given(challenge, 'code') &&
        String(challenge.code).replace(/\s+/g, '') !== otpCode
      ) {
        throw refused('OTP_INVALID', 'This code is not correct');
      }
    }
    // Erasure: nothing of the customer stays behind, only the tombstone in `account.meta`.
    for (const name of [
      'users',
      'credentials',
      'preferences',
      'mfa',
      'addresses',
      'billingProfiles',
      'notifications',
      'pushTokens',
      'sessions',
      'consents',
      'exports',
      'challenges',
    ]) {
      bag(name).clear();
    }
    bag('meta').set('deleted', true);
    if (str(body.reason)) bag('meta').set('deletionReason', str(body.reason));
    return noContent();
  });

  // Seed now, so that a file sharing the db sees the account before the first request.
  seed();
  return routes;
}

/** Handlers of one default account backend (aggregated by `mock/handlers/index.js`). */
export const handlers = createHandlers();
