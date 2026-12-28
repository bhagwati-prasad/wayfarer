/**
 * Account module of the Wayfarer SDK (docs/api/09-account.md §1, docs/BACKEND-MAPPING.md §2.10; every
 * route is backend‑defined, none is Amadeus‑shaped): the profile of the signed‑in customer (`me`,
 * `update`), OTP‑verified e‑mail / phone changes, password change and the credential‑free password
 * reset, the server copy of the preferences (mirrored into the client `prefs` slice and i18n on
 * `set`), billing addresses, GST / company billing profiles, the in‑app notification inbox and push
 * tokens, signed‑in devices, MFA enrolment, linked social providers, consent records, the data
 * export and the account deletion (which ends with `auth.logout()`). It owns the `account` slice
 * `{ user, preferences, addresses, billingProfiles, notifications, consents, sessions, mfa }` — never
 * persisted, flagged `secret`, lists `null` until they were fetched — and drops it (aborting what is
 * in flight) when the signed‑in user changes. Answers reach the slice in the order the calls were
 * made, whatever order the network delivers them in: the answer of an older call never replaces
 * what a newer call stored (the choice made last stays, in the slice, in the client preferences
 * and for the telemetry consent), and a read that started before a write is stored with that
 * write on top. Its requests are never cached and never share the answer of an identical request
 * in flight (both are keyed without the user). It must not: reach the network other than through
 * `ctx.http` and the `account.*` endpoint keys, use the internals of `auth/session.js` (only the
 * public `ctx.auth` API), import another domain module, keep module‑level mutable state, start
 * timers, log through `console`, keep passwords, one‑time codes, TOTP secrets or recovery codes
 * in the store, let a caller's id rewrite the path of a request, or throw anything but the
 * classes of `errors/index.js`.
 */

import {
  AbortError,
  ApiError,
  AuthError,
  NotFoundError,
  ValidationError,
} from '../errors/index.js';
import { uuid } from '../utils/id.js';
import { clone, deepEqual, deepFreeze, isPlainObject } from '../utils/object.js';
import { isEmail, isGstin, isIata, isPhone, isPostalCode } from '../utils/validation.js';

/** @typedef {import('../types.js').Address} Address */
/** @typedef {import('../types.js').DateTime} DateTime */
/** @typedef {import('../types.js').Phone} Phone */
/** @typedef {import('../types.js').Preferences} Preferences */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').User} User */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */

/**
 * A saved billing address (`account.addresses.*`): a postal `Address` with an id.
 * @typedef {Address & { id: string, label?: string, name?: string, isDefault: boolean, updatedAt?: DateTime }} SavedAddress
 */

/**
 * A saved GST / company invoice profile (`account.billingProfiles.*`).
 * @typedef {Object} BillingProfile
 * @property {string} id       profile id
 * @property {string} gst      tax registration number (an Indian GSTIN, upper case, for `IN`)
 * @property {string} company  registered company name
 * @property {Address} address registered address
 * @property {string} [email]  e‑mail the invoice is sent to
 */

/**
 * One entry of the in‑app inbox (`account.notifications.*`).
 * @typedef {Object} Notification
 * @property {string} id            notification id
 * @property {string} type          kind, e.g. `price_alert`, `schedule_change`, `refund` (open set)
 * @property {string} title         headline
 * @property {string} [body]        text
 * @property {boolean} read         whether it was read
 * @property {DateTime} createdAt   creation time
 * @property {string} [url]         deep link
 * @property {Record<string, unknown>} [data]  payload of the kind (booking id, alert id, …)
 */

/**
 * One page of the inbox: a `Page<Notification>` plus the unread count when the backend reports it.
 * @typedef {import('../types.js').Page<Notification> & { unread?: number }} NotificationPage
 */

/**
 * One consent record (`account.consents.*`).
 * @typedef {Object} Consent
 * @property {'marketing'|'analytics'|'personalization'|'terms'|string} type  what was consented to
 * @property {boolean} granted     current decision
 * @property {string} [version]    policy version the decision refers to
 * @property {DateTime} [at]       when it was recorded
 */

/**
 * One signed‑in device (`account.sessions.*`).
 * @typedef {Object} AccountSession
 * @property {string} id         session id
 * @property {string} device     device / browser label
 * @property {string} ip         last IP address
 * @property {DateTime} lastSeen last activity
 * @property {boolean} current   the session this client runs in
 */

/** @typedef {'totp'|'sms'|'email'} MfaMethod */

/**
 * MFA state of the account. `pending` (an addition of this module) is the enrolment waiting for
 * `mfa.confirm`; it never carries the TOTP secret.
 * @typedef {Object} MfaState
 * @property {boolean} enabled
 * @property {string[]} methods
 * @property {{ challengeId: string, method: MfaMethod }|null} pending
 */

/**
 * The inbox as the slice keeps it: the pages listed so far for one view (`unreadOnly` or all).
 * @typedef {Object} NotificationsState
 * @property {ReadonlyArray<Notification>} items
 * @property {string|null} cursor      cursor of the next page
 * @property {boolean} hasMore
 * @property {number|null} total       total count when the backend knows it
 * @property {number|null} unread      unread count, `null` while unknown
 * @property {boolean} unreadOnly      the view `items` belongs to
 * @property {boolean} loaded          a page was listed
 */

/**
 * State of the `account` slice (docs/README.md §5). Lists are `null` until they were fetched.
 * @typedef {Object} AccountState
 * @property {Readonly<User>|null} user
 * @property {Readonly<Preferences>|null} preferences
 * @property {ReadonlyArray<SavedAddress>|null} addresses
 * @property {ReadonlyArray<BillingProfile>|null} billingProfiles
 * @property {Readonly<NotificationsState>} notifications
 * @property {ReadonlyArray<Consent>|null} consents
 * @property {ReadonlyArray<AccountSession>|null} sessions
 * @property {Readonly<MfaState>|null} mfa
 */

/**
 * Payload of `account:updated`.
 * @typedef {Object} AccountUpdate
 * @property {'profile'|'identifier'|'preferences'} reason
 * @property {string[]} changed            fields concerned
 * @property {User} [user]                 the user after the change (`profile`, `identifier`)
 * @property {Preferences} [preferences]   the preferences after the change (`preferences`)
 */

/**
 * What `changeEmail` / `changePhone` resolve with: the challenge to hand to `verifyChange`.
 * @typedef {{ challengeId: string, expiresAt?: DateTime, sentTo?: string, resendAfterMs?: number }} ChangeChallenge
 */

/**
 * Public API of the module (`client.account`).
 * @typedef {Object} AccountApi
 * @property {(options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<User>} me
 * @property {(patch: Partial<User> & Record<string, unknown>, opts?: RequestOpts) => Promise<User>} update
 * @property {(input: { email: string }, opts?: RequestOpts) => Promise<ChangeChallenge>} changeEmail
 * @property {(input: { phone: Phone|string }, opts?: RequestOpts) => Promise<ChangeChallenge>} changePhone
 * @property {(input: { challengeId: string, code: string }, opts?: RequestOpts) => Promise<User>} verifyChange
 * @property {(input: { current: string, next: string }, opts?: RequestOpts) => Promise<void>} changePassword
 * @property {(input: { identifier: string }, opts?: RequestOpts) => Promise<void>} requestPasswordReset
 * @property {(input: { token: string, password: string }, opts?: RequestOpts) => Promise<void>} resetPassword
 * @property {{
 *   get: (options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<Preferences>,
 *   set: (patch: Partial<Preferences>, opts?: RequestOpts) => Promise<Preferences>,
 * }} preferences
 * @property {{
 *   list: (opts?: RequestOpts) => Promise<SavedAddress[]>,
 *   create: (address: Address & { label?: string, name?: string, isDefault?: boolean }, opts?: RequestOpts) => Promise<SavedAddress>,
 *   update: (id: string, patch: Partial<SavedAddress>, opts?: RequestOpts) => Promise<SavedAddress>,
 *   remove: (id: string, opts?: RequestOpts) => Promise<void>,
 *   setDefault: (id: string, opts?: RequestOpts) => Promise<SavedAddress>,
 * }} addresses
 * @property {{
 *   list: (opts?: RequestOpts) => Promise<BillingProfile[]>,
 *   create: (profile: { gst: string, company: string, address: Address, email?: string }, opts?: RequestOpts) => Promise<BillingProfile>,
 *   remove: (id: string, opts?: RequestOpts) => Promise<void>,
 * }} billingProfiles
 * @property {{
 *   list: (options?: { unreadOnly?: boolean, cursor?: string, limit?: number }, opts?: RequestOpts) => Promise<NotificationPage>,
 *   markRead: (ids: string|string[]|'all', opts?: RequestOpts) => Promise<void>,
 *   unreadCount: (opts?: RequestOpts) => Promise<number>,
 *   registerPush: (input: { token: string, platform: string }, opts?: RequestOpts) => Promise<void>,
 *   unregisterPush: (token: string, opts?: RequestOpts) => Promise<void>,
 * }} notifications
 * @property {{
 *   list: (opts?: RequestOpts) => Promise<AccountSession[]>,
 *   revoke: (id: string, opts?: RequestOpts) => Promise<void>,
 *   revokeOthers: (opts?: RequestOpts) => Promise<void>,
 * }} sessions
 * @property {{
 *   status: (opts?: RequestOpts) => Promise<{ enabled: boolean, methods: string[] }>,
 *   enable: (input: { method: MfaMethod }, opts?: RequestOpts) => Promise<{ secret?: string, qr?: string, challengeId: string }>,
 *   confirm: (input: { challengeId: string, code: string }, opts?: RequestOpts) => Promise<{ recoveryCodes: string[] }>,
 *   disable: (input: { code: string }, opts?: RequestOpts) => Promise<{ enabled: boolean, methods: string[] }>,
 *   recoveryCodes: (options?: { regenerate?: boolean }, opts?: RequestOpts) => Promise<{ recoveryCodes: string[] }>,
 * }} mfa
 * @property {{
 *   list: (opts?: RequestOpts) => Promise<string[]>,
 *   link: (provider: string, input: { code?: string, idToken?: string, redirectUri?: string }, opts?: RequestOpts) => Promise<string[]>,
 *   unlink: (provider: string, opts?: RequestOpts) => Promise<string[]>,
 * }} providers
 * @property {{
 *   get: (opts?: RequestOpts) => Promise<Consent[]>,
 *   set: (input: { marketing?: boolean, analytics?: boolean, personalization?: boolean, terms?: string }, opts?: RequestOpts) => Promise<Consent[]>,
 * }} consents
 * @property {(opts?: RequestOpts) => Promise<{ requestId: string, eta: DateTime|null }>} exportData
 * @property {(requestId: string, opts?: RequestOpts) => Promise<{ status: string, url?: string, expiresAt?: DateTime }>} exportStatus
 * @property {(input?: { password?: string, otpChallenge?: string|{ challengeId: string, code?: string }, reason?: string }, opts?: RequestOpts) => Promise<void>} delete
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'account';
/** Tag of the `/v1/me…` requests: aborted when the signed‑in user changes and by `destroy()`. */
const TAG = 'account';
/** Tag of the credential‑free password‑reset requests: only `destroy()` aborts them. */
const PUBLIC_TAG = 'account.public';

/** Client‑side password policy (the backend owns the full one and answers `422` for the rest). */
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;
const MAX_NAME_LENGTH = 100;
const MAX_TEXT_LENGTH = 200;
const MAX_REASON_LENGTH = 500;
const MAX_PAGE_SIZE = 100;

const MFA_METHODS = Object.freeze(['totp', 'sms', 'email']);
const CONSENT_FLAGS = Object.freeze(['marketing', 'analytics', 'personalization']);
const GENDERS = Object.freeze(['M', 'F', 'X']);
/** Members of `Preferences` mirrored into the client `prefs` slice by `preferences.set`. */
const CLIENT_PREF_KEYS = Object.freeze(['locale', 'currency', 'homeAirport', 'hour12']);
/** `User` fields the backend owns: dropped from an `update` body. */
const USER_SERVER_KEYS = Object.freeze([
  'id',
  'verified',
  'providers',
  'createdAt',
  'updatedAt',
  'tier',
  'raw',
]);
/** `User` fields that change through `changeEmail` / `changePhone` only. */
const USER_IDENTIFIER_KEYS = Object.freeze(['email', 'phone']);
/** Record fields the backend owns: dropped from an address / billing profile body. */
const RECORD_SERVER_KEYS = Object.freeze(['id', 'createdAt', 'updatedAt', 'raw']);
const ADDRESS_REQUIRED = Object.freeze(['line1', 'city', 'postalCode', 'countryCode']);
const ADDRESS_TEXT = Object.freeze([
  'line1',
  'line2',
  'city',
  'state',
  'postalBox',
  'label',
  'name',
]);
/** Keys that can never name a field (prototype‑pollution vectors). */
const UNSAFE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const LOCALE_RE = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{1,8})*$/;
/** A one‑time code, a recovery code or an authenticator code: a short token without spaces. */
const CODE_RE = /^[A-Za-z0-9-]{4,64}$/;
const PROVIDER_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const PLATFORM_RE = /^[A-Za-z][A-Za-z0-9_-]{1,31}$/;
/** A tax registration number outside India: letters, digits and hyphens. */
const TAX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{3,19}$/;
const ABSOLUTE_URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/;
/** A path segment the URL parser resolves away (`/addresses/..` is `/`): never an id. */
const DOT_SEGMENT_RE = /^\.{1,2}$/;
const PHONE_SEPARATORS_RE = /[\s().-]/g;
/** A phone number the way people type it, national or international: 7–15 digits. */
const LOOSE_PHONE_RE = /^\+?\d{7,15}$/;

/** @type {Readonly<NotificationsState>} */
const NOTIFICATIONS_INITIAL = Object.freeze({
  items: Object.freeze([]),
  cursor: null,
  hasMore: false,
  total: null,
  unread: null,
  unreadOnly: false,
  loaded: false,
});

/** @type {Readonly<AccountState>} */
const INITIAL = Object.freeze({
  user: null,
  preferences: null,
  addresses: null,
  billingProfiles: null,
  notifications: NOTIFICATIONS_INITIAL,
  consents: null,
  sessions: null,
  mfa: null,
});

// ── small helpers (pure) ─────────────────────────────────────────────────────────────────────────

/** @param {object} o @param {string} key @returns {boolean} */
function hasOwn(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {unknown} v @returns {string|undefined} the trimmed string, `undefined` when blank */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {string|undefined} an id: a non‑blank string or a finite number */
function idOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return str(v);
}

/**
 * One issue; like `utils/validation.js`, the message is the i18n key `validation.<code>`.
 * @param {string} path @param {string} code @param {object} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, params) {
  /** @type {ValidationIssue} */
  const out = { path, code, message: `validation.${code}` };
  if (params !== undefined) out.params = params;
  return out;
}

/** @param {string} message @param {ValidationIssue[]} issues @returns {ValidationError} */
function invalid(message, issues) {
  return new ValidationError(message, { issues });
}

/** The backend answered `2xx` with something that is not the documented shape. @param {string} what */
function malformed(what) {
  return new ApiError(`The account backend returned a malformed ${what}`, {
    code: 'INVALID_RESPONSE',
    status: 502,
    retryable: false,
  });
}

/**
 * A required object argument.
 * @param {unknown} value @param {string} name
 * @returns {Record<string, any>}
 * @throws {ValidationError}
 */
function requireObject(value, name) {
  if (!isPlainObject(value)) {
    throw invalid(`${name} must be an object`, [issue(name, 'type', { expected: 'object' })]);
  }
  return value;
}

/**
 * An optional object argument (`undefined` / `null` → `{}`).
 * @param {unknown} value @param {string} name
 * @returns {Record<string, any>}
 * @throws {ValidationError}
 */
function optionalObject(value, name) {
  return value === undefined || value === null ? {} : requireObject(value, name);
}

/**
 * A required id argument.
 * @param {unknown} value @param {string} name
 * @returns {string}
 * @throws {ValidationError}
 */
function requireId(value, name) {
  const id = idOf(value);
  if (!id) throw invalid(`${name} is required`, [issue(name, 'required')]);
  // Ids travel in the path: `.` / `..` would be resolved away and address another route.
  if (DOT_SEGMENT_RE.test(id)) throw invalid(`${name} is not an id`, [issue(name, 'format')]);
  return id;
}

/** @param {unknown} v @returns {boolean} a real `YYYY-MM-DD` calendar date */
function isDateStr(v) {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return dt.toISOString().slice(0, 10) === v;
}

/**
 * Canonical BCP‑47 form of a locale tag (`en_in` → `en-IN`), the way `utils/i18n.js` writes it; the
 * trimmed tag when `Intl` rejects it.
 * @param {string} tag
 * @returns {string}
 */
function canonicalLocale(tag) {
  const raw = tag.trim().replace(/_/g, '-');
  try {
    const canon = Intl.getCanonicalLocales(raw)[0];
    if (canon) return canon;
  } catch {
    // not a well‑formed tag: keep it as written, the backend decides
  }
  return raw;
}

/**
 * A one‑time / authenticator / recovery code as a string (numbers are accepted).
 * @param {unknown} value
 * @returns {string|undefined} `undefined` when it cannot be a code
 */
function codeOf(value) {
  const text =
    typeof value === 'number' && Number.isFinite(value) ? String(value) : str(value) || '';
  const compact = text.replace(/\s+/g, '');
  return CODE_RE.test(compact) ? compact : undefined;
}

/** A deep copy of `input` without `keys` and without the unsafe keys. @param {object} input @param {readonly string[]} keys */
function bodyWithout(input, keys) {
  /** @type {Record<string, any>} */
  const body = clone(input);
  for (const key of [...keys, ...UNSAFE_KEYS]) delete body[key];
  return body;
}

/** @param {unknown} a @param {unknown} b @returns {boolean} the same e‑mail address */
function sameEmail(a, b) {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    a.trim().toLowerCase() === b.trim().toLowerCase()
  );
}

/** Digits of a phone (`Phone` object or string), for comparisons. @param {unknown} p */
function phoneDigits(p) {
  if (typeof p === 'string') return p.replace(/\D/g, '');
  if (isPlainObject(p)) return `${p.countryCode ?? ''}${p.number ?? ''}`.replace(/\D/g, '');
  return '';
}

// ── payload normalisers (pure) ───────────────────────────────────────────────────────────────────

/**
 * A frozen `User` out of a payload (bare, or under `user`); `null` when it is not one.
 * @param {unknown} data
 * @returns {Readonly<User>|null}
 */
function toUser(data) {
  const src = isPlainObject(data) && !idOf(data.id) && isPlainObject(data.user) ? data.user : data;
  if (!isPlainObject(src)) return null;
  const id = idOf(src.id);
  if (!id) return null;
  /** @type {Record<string, any>} */
  const out = bodyWithout(src, []);
  out.id = id;
  const verified = isPlainObject(out.verified) ? out.verified : {};
  out.verified = { email: verified.email === true, phone: verified.phone === true };
  out.providers = toProviders(out.providers) || [];
  return /** @type {Readonly<User>} */ (deepFreeze(out));
}

/** @param {unknown} data @returns {Readonly<User>} @throws {ApiError} */
function asUser(data) {
  const user = toUser(data);
  if (!user) throw malformed('user');
  return user;
}

/**
 * The user as the slice holds it. `auth` writes the user of a login into `account.user` the way
 * the backend sent it (possibly without `verified` / `providers`); such a one is brought into the
 * shape of `toUser`, one that has it already is handed back as it is.
 * @param {unknown} stored
 * @returns {Readonly<User>|null}
 */
function storedUser(stored) {
  if (!isPlainObject(stored)) return null;
  const v = stored.verified;
  const shaped =
    typeof stored.id === 'string' &&
    stored.id.trim() !== '' &&
    isPlainObject(v) &&
    typeof v.email === 'boolean' &&
    typeof v.phone === 'boolean' &&
    Array.isArray(stored.providers) &&
    stored.providers.every((p) => typeof p === 'string');
  return shaped ? /** @type {Readonly<User>} */ (/** @type {unknown} */ (stored)) : toUser(stored);
}

/**
 * `user` with another list of linked providers (`null` stays `null`).
 * @param {Readonly<User>|null} user @param {string[]} providers
 * @returns {Readonly<User>|null}
 */
function withProviders(user, providers) {
  if (!user || deepEqual(user.providers, providers)) return user;
  return /** @type {Readonly<User>} */ (deepFreeze({ ...user, providers: providers.slice() }));
}

/**
 * Provider names out of a list of strings or of `{ provider | id | name }` rows (a row flagged
 * `linked: false` is left out); `null` when `data` is not a list.
 * @param {unknown} data
 * @returns {string[]|null}
 */
function toProviders(data) {
  const rows = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.providers)
      ? data.providers
      : isPlainObject(data) && Array.isArray(data.items)
        ? data.items
        : null;
  if (!rows) return null;
  /** @type {string[]} */
  const out = [];
  for (const row of rows) {
    const name = isPlainObject(row)
      ? row.linked === false
        ? undefined
        : str(row.provider) || str(row.id) || str(row.name)
      : str(row);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** @param {unknown} data @returns {Readonly<Preferences>} @throws {ApiError} */
function asPreferences(data) {
  const src =
    isPlainObject(data) && isPlainObject(data.preferences) && data.locale === undefined
      ? data.preferences
      : data;
  if (!isPlainObject(src)) throw malformed('preferences document');
  /** @type {Record<string, any>} */
  const out = bodyWithout(src, []);
  const channels = isPlainObject(out.notifications) ? out.notifications : {};
  /** @type {Record<string, boolean>} */
  const notifications = { email: false, sms: false, push: false, marketing: false };
  for (const [key, value] of Object.entries(channels)) {
    if (typeof value === 'boolean') notifications[key] = value;
  }
  out.notifications = notifications;
  return /** @type {Readonly<Preferences>} */ (deepFreeze(out));
}

/** The rows of a list payload (an array, or `{ items }`); `null` when it is neither. @param {unknown} data */
function rowsOf(data) {
  if (Array.isArray(data)) return data;
  return isPlainObject(data) && Array.isArray(data.items) ? data.items : null;
}

/**
 * Records with an id out of a list payload; rows without one are skipped, duplicates dropped.
 * @param {unknown} data @param {string} what
 * @param {(row: Record<string, any>) => Record<string, any>} [shape]
 * @returns {Readonly<Record<string, any>>[]}
 * @throws {ApiError} when `data` is no list
 */
function asRecordList(data, what, shape) {
  const rows = rowsOf(data);
  if (!rows) throw malformed(`${what} list`);
  /** @type {Readonly<Record<string, any>>[]} */
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const record = toRecord(row, shape);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    out.push(record);
  }
  return out;
}

/**
 * A frozen record with a string `id`; `null` when `row` has none.
 * @param {unknown} row
 * @param {(row: Record<string, any>) => Record<string, any>} [shape]
 * @returns {Readonly<Record<string, any>>|null}
 */
function toRecord(row, shape) {
  if (!isPlainObject(row)) return null;
  const id = idOf(row.id);
  if (!id) return null;
  /** @type {Record<string, any>} */
  const out = bodyWithout(row, []);
  out.id = id;
  return deepFreeze(shape ? shape(out) : out);
}

/** @param {unknown} data @param {string} what @param {(row: Record<string, any>) => Record<string, any>} [shape] @throws {ApiError} */
function asRecord(data, what, shape) {
  const record = toRecord(data, shape);
  if (!record) throw malformed(what);
  return record;
}

/** @param {Record<string, any>} row */
function shapeAddress(row) {
  row.isDefault = row.isDefault === true;
  if (typeof row.countryCode === 'string') row.countryCode = row.countryCode.toUpperCase();
  return row;
}

/** @param {Record<string, any>} row */
function shapeNotification(row) {
  row.read = row.read === true || (row.read === undefined && Boolean(str(row.readAt)));
  return row;
}

/** @param {Record<string, any>} row */
function shapeSession(row) {
  row.current = row.current === true;
  return row;
}

/**
 * Consent records out of a list of `{ type, granted, version, at }` rows or a `{ type: record }` map.
 * @param {unknown} data
 * @returns {Readonly<Consent>[]}
 * @throws {ApiError}
 */
function asConsents(data) {
  let rows = rowsOf(data);
  if (!rows && isPlainObject(data)) {
    rows = Object.entries(data).map(([type, value]) =>
      isPlainObject(value) ? { ...value, type } : { type, granted: value === true }
    );
  }
  if (!rows) throw malformed('consent list');
  /** @type {Readonly<Consent>[]} */
  const out = [];
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const type = str(row.type);
    if (!type || UNSAFE_KEYS.includes(type) || out.some((c) => c.type === type)) continue;
    /** @type {Record<string, any>} */
    const record = bodyWithout(row, []);
    record.type = type;
    record.granted = record.granted === true;
    out.push(/** @type {Readonly<Consent>} */ (deepFreeze(record)));
  }
  return out;
}

/**
 * `{ enabled, methods }` out of an MFA payload; `null` when it carries neither.
 * @param {unknown} data
 * @returns {{ enabled: boolean, methods: string[] }|null}
 */
function toMfaStatus(data) {
  if (!isPlainObject(data)) return null;
  if (typeof data.enabled !== 'boolean' && !Array.isArray(data.methods)) return null;
  const methods = (Array.isArray(data.methods) ? data.methods : [])
    .map((m) => str(m))
    .filter((m) => m !== undefined);
  return {
    enabled: typeof data.enabled === 'boolean' ? data.enabled : methods.length > 0,
    methods: /** @type {string[]} */ (methods),
  };
}

/** @param {unknown} data @returns {string[]} @throws {ApiError} */
function asRecoveryCodes(data) {
  const list = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.recoveryCodes)
      ? data.recoveryCodes
      : null;
  if (!list) throw malformed('recovery code list');
  return list.map((c) => str(c)).filter((c) => c !== undefined);
}

/** @param {unknown} data @returns {ChangeChallenge} @throws {ApiError} */
function asChallenge(data) {
  const challengeId = isPlainObject(data) ? idOf(data.challengeId) || idOf(data.id) : undefined;
  if (!challengeId) throw malformed('challenge');
  /** @type {Record<string, any>} */
  const out = bodyWithout(/** @type {object} */ (data), ['id']);
  out.challengeId = challengeId;
  return /** @type {ChangeChallenge} */ (out);
}

/**
 * One page of the inbox out of a response: the rows are `data` (an array) or `data.items`; cursor,
 * `hasMore`, `total` and `unread` come from the payload, else from the envelope `meta`.
 * @param {{ data?: unknown, meta?: Record<string, unknown> }} res
 * @returns {{ items: Readonly<Notification>[], cursor: string|null, hasMore: boolean, total: number|null, unread: number|null }}
 * @throws {ApiError}
 */
function asNotificationPage(res) {
  const data = res.data;
  const items = /** @type {Readonly<Notification>[]} */ (
    asRecordList(data, 'notification', shapeNotification)
  );
  const meta = isPlainObject(res.meta) ? res.meta : {};
  const own = isPlainObject(data) ? data : {};
  const pick = (/** @type {string} */ key) => (own[key] !== undefined ? own[key] : meta[key]);
  const count = (/** @type {unknown} */ v) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null;
  const cursor = idOf(pick('cursor')) || idOf(pick('nextCursor')) || null;
  const more = pick('hasMore');
  return {
    items,
    cursor,
    hasMore: typeof more === 'boolean' ? more : cursor !== null,
    total: count(pick('total')),
    unread: count(pick('unread')),
  };
}

// ── validation (pure) ────────────────────────────────────────────────────────────────────────────

/**
 * What is wrong with a new password.
 * @param {unknown} value @param {string} path
 * @returns {ValidationIssue[]}
 */
function passwordIssues(value, path) {
  if (typeof value !== 'string' || value === '') return [issue(path, 'required')];
  if (value.trim() === '') return [issue(path, 'password_blank')];
  if (value.length < PASSWORD_MIN_LENGTH) {
    return [issue(path, 'minLength', { min: PASSWORD_MIN_LENGTH })];
  }
  if (value.length > PASSWORD_MAX_LENGTH) {
    return [issue(path, 'maxLength', { max: PASSWORD_MAX_LENGTH })];
  }
  return [];
}

/**
 * What is wrong with a postal address (a patch checks the given fields only; `null` clears an
 * optional field).
 * @param {Record<string, any>} body @param {{ partial: boolean, base?: Record<string, any>, prefix?: string }} rule
 * @returns {ValidationIssue[]}
 */
function addressIssues(body, rule) {
  /** @type {ValidationIssue[]} */
  const issues = [];
  const at = (/** @type {string} */ key) => (rule.prefix ? `${rule.prefix}.${key}` : key);
  for (const key of ADDRESS_REQUIRED) {
    const given = hasOwn(body, key);
    if ((!rule.partial || given) && !str(body[key])) issues.push(issue(at(key), 'required'));
  }
  for (const key of ADDRESS_TEXT) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') issues.push(issue(at(key), 'type', { expected: 'string' }));
    else if (value.trim().length > MAX_TEXT_LENGTH) {
      issues.push(issue(at(key), 'maxLength', { max: MAX_TEXT_LENGTH }));
    }
  }
  const country = str(body.countryCode);
  if (country && !COUNTRY_RE.test(country)) issues.push(issue(at('countryCode'), 'country'));
  const postalCode = str(body.postalCode);
  if (postalCode) {
    const base = rule.base && str(rule.base.countryCode);
    const where = country && COUNTRY_RE.test(country) ? country : base;
    if (!isPostalCode(postalCode, where)) {
      issues.push(issue(at('postalCode'), 'postalCode', where ? { country: where } : undefined));
    }
  }
  if (body.isDefault !== undefined && typeof body.isDefault !== 'boolean') {
    issues.push(issue(at('isDefault'), 'type', { expected: 'boolean' }));
  }
  return issues;
}

/**
 * What is wrong with a profile patch (`null` clears an optional field).
 * @param {Record<string, any>} body @param {string} today `YYYY-MM-DD`
 * @returns {ValidationIssue[]}
 */
function userIssues(body, today) {
  /** @type {ValidationIssue[]} */
  const issues = [];
  for (const key of ['firstName', 'lastName']) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') issues.push(issue(key, 'type', { expected: 'string' }));
    else if (value.trim() === '') issues.push(issue(key, 'required'));
    else if (value.trim().length > MAX_NAME_LENGTH) {
      issues.push(issue(key, 'maxLength', { max: MAX_NAME_LENGTH }));
    }
  }
  if (body.dob !== undefined && body.dob !== null) {
    if (!isDateStr(body.dob)) issues.push(issue('dob', 'date'));
    else if (body.dob > today) issues.push(issue('dob', 'past'));
  }
  if (body.gender !== undefined && body.gender !== null && !GENDERS.includes(body.gender)) {
    issues.push(issue('gender', 'enum', { allowed: [...GENDERS] }));
  }
  if (
    body.nationality !== undefined &&
    body.nationality !== null &&
    !(typeof body.nationality === 'string' && COUNTRY_RE.test(body.nationality.trim()))
  ) {
    issues.push(issue('nationality', 'country'));
  }
  for (const key of ['avatar', 'avatarUrl', 'title']) {
    if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'string') {
      issues.push(issue(key, 'type', { expected: 'string' }));
    }
  }
  return issues;
}

/**
 * What is wrong with a preferences patch (`null` clears an optional member).
 * @param {Record<string, any>} body
 * @returns {ValidationIssue[]}
 */
function preferencesIssues(body) {
  /** @type {ValidationIssue[]} */
  const issues = [];
  if (hasOwn(body, 'locale') && !(typeof body.locale === 'string' && LOCALE_RE.test(body.locale))) {
    issues.push(issue('locale', 'locale'));
  }
  if (
    hasOwn(body, 'currency') &&
    !(typeof body.currency === 'string' && CURRENCY_RE.test(body.currency))
  ) {
    issues.push(issue('currency', 'currency'));
  }
  if (hasOwn(body, 'homeAirport') && body.homeAirport !== null && !isIata(body.homeAirport)) {
    issues.push(issue('homeAirport', 'iata'));
  }
  for (const key of ['seatPref', 'mealPref']) {
    if (!hasOwn(body, key) || body[key] === null) continue;
    if (typeof body[key] !== 'string') issues.push(issue(key, 'type', { expected: 'string' }));
    else if (body[key].length > MAX_TEXT_LENGTH) {
      issues.push(issue(key, 'maxLength', { max: MAX_TEXT_LENGTH }));
    }
  }
  if (hasOwn(body, 'hour12') && body.hour12 !== null && typeof body.hour12 !== 'boolean') {
    issues.push(issue('hour12', 'type', { expected: 'boolean' }));
  }
  if (hasOwn(body, 'notifications')) {
    if (!isPlainObject(body.notifications)) {
      issues.push(issue('notifications', 'type', { expected: 'object' }));
    } else {
      for (const [channel, value] of Object.entries(body.notifications)) {
        if (typeof value !== 'boolean') {
          issues.push(issue(`notifications.${channel}`, 'type', { expected: 'boolean' }));
        }
      }
    }
  }
  return issues;
}

// ── reducers of the slice (pure) ─────────────────────────────────────────────────────────────────

/**
 * The inbox with one listed page: a page asked for with the cursor of the cached view (same
 * `unreadOnly`) is appended to it, any other page starts the view over. The unread count is left
 * to the caller.
 * @param {Readonly<NotificationsState>} before
 * @param {ReturnType<typeof asNotificationPage>} page
 * @param {{ cursor: string|undefined, unreadOnly: boolean }} asked
 * @returns {Readonly<NotificationsState>}
 */
function withPage(before, page, asked) {
  const append = Boolean(asked.cursor) && before.loaded && before.unreadOnly === asked.unreadOnly;
  let items = page.items;
  if (append) {
    const seen = new Set(before.items.map((n) => n.id));
    items = [...before.items, ...page.items.filter((n) => !seen.has(n.id))];
  }
  return Object.freeze({
    items: Object.freeze(items),
    cursor: page.cursor,
    hasMore: page.hasMore,
    total: page.total,
    unread: before.unread,
    unreadOnly: asked.unreadOnly,
    loaded: true,
  });
}

/**
 * The inbox after a read mark. `reported` is the unread count the backend answered; without it the
 * count is `0` for `'all'`, else reduced by the cached items that were marked (by `least` when
 * that is more: what an earlier pass over the cache counted). With `counted: false` the items are
 * marked and the count is left as it is.
 * @param {Readonly<NotificationsState>} before
 * @param {{ all: boolean, ids: string[], reported: number|undefined, counted: boolean, least?: number }} mark
 * @returns {Readonly<NotificationsState>}
 */
function withReadMarks(before, mark) {
  const wanted = new Set(mark.ids);
  let marked = 0;
  const items = before.items.map((n) => {
    if (n.read || (!mark.all && !wanted.has(n.id))) return n;
    marked += 1;
    return /** @type {Readonly<Notification>} */ (deepFreeze({ ...n, read: true }));
  });
  let unread = before.unread;
  if (!mark.counted) unread = before.unread;
  else if (mark.reported !== undefined) unread = Math.floor(mark.reported);
  else if (mark.all) unread = 0;
  else if (unread !== null) unread = Math.max(0, unread - Math.max(marked, mark.least || 0));
  if (marked === 0 && unread === before.unread) return before;
  return Object.freeze({ ...before, items: Object.freeze(items), unread });
}

/**
 * @param {{ enabled: boolean, methods: string[] }} status
 * @param {MfaState['pending']} pending
 * @returns {Readonly<MfaState>}
 */
function mfaState(status, pending) {
  return deepFreeze({ enabled: status.enabled, methods: status.methods.slice(), pending });
}

// ── order of the answers ─────────────────────────────────────────────────────────────────────────

/**
 * Bookkeeping of the calls that store into one slice member.
 * @typedef {Object} Lane
 * @property {number} open  calls in flight
 * @property {Map<string, number>} newest  facet → start of the newest call whose answer was taken
 * @property {{ at: number, apply: (value: any) => any }[]} journal  writes stored while other calls
 *   were in flight, in the order they were stored, each with the start of its call
 */

/**
 * One call under way: the slice member it stores into, when it started and for which user.
 * @typedef {{ member: string, lane: Lane, at: number, gen: number, done: boolean }} Call
 */

/**
 * The order keeper of one module instance. Answers come back in any order; the slice has to end up
 * as if they had come back in the order the calls were made — an answer is only as new as its
 * call (the backend is taken to serve one customer's requests in the order they were sent). Per
 * slice member, and per `facet` of it, the keeper knows which call was started last: `claim` takes
 * the facet for a call unless a call that started later has it, which is what `superseded` tells
 * (the answer of an older call is not put over what a newer call stored). It also knows which
 * writes were stored while other calls were still in flight (`record`), so that a read that
 * started before such a write did is stored with the write applied on top (`replay`) instead of
 * undoing it. The book of a member is dropped once no call is in flight on it. Effects: none (the
 * state lives in the object returned by one call).
 * @returns {{
 *   begin: (member: string, gen: number) => Call,
 *   end: (call: Call) => void,
 *   superseded: (call: Call, facet?: string) => boolean,
 *   claim: (call: Call, facet?: string) => boolean,
 *   record: (call: Call, apply: (value: any) => any) => void,
 *   replay: (call: Call, apply: (value: any) => any) => ((value: any) => any),
 *   reset: () => void,
 * }}
 */
function createOrder() {
  let clock = 0;
  /** @type {Map<string, Lane>} */
  let lanes = new Map();
  return {
    begin(member, gen) {
      let lane = lanes.get(member);
      if (!lane) {
        lane = { open: 0, newest: new Map(), journal: [] };
        lanes.set(member, lane);
      }
      lane.open += 1;
      clock += 1;
      return { member, lane, at: clock, gen, done: false };
    },
    end(call) {
      if (call.done) return;
      call.done = true;
      call.lane.open -= 1;
      // Nothing older can come back once the lane is idle: whatever starts next is the newest.
      if (call.lane.open === 0) {
        call.lane.journal.length = 0;
        call.lane.newest.clear();
      }
    },
    superseded(call, facet = '') {
      return (call.lane.newest.get(facet) || 0) > call.at;
    },
    claim(call, facet = '') {
      if ((call.lane.newest.get(facet) || 0) > call.at) return false;
      call.lane.newest.set(facet, call.at);
      return true;
    },
    record(call, apply) {
      // Only a call that is still in flight can come back with an older picture.
      if (call.lane.open > 1) call.lane.journal.push({ at: call.at, apply });
    },
    replay(call, apply) {
      const later = call.lane.journal.filter((entry) => entry.at > call.at);
      if (later.length === 0) return apply;
      return (value) => later.reduce((v, entry) => entry.apply(v), apply(value));
    },
    reset() {
      lanes = new Map();
    },
  };
}

// ── module factory ───────────────────────────────────────────────────────────────────────────────

/**
 * Create the `account` module (`client.account`). Registers the `account` slice (memory only,
 * flagged `secret` so the customer's PII stays out of `store.snapshot()` and devtools payloads),
 * starts it from the session `ctx.auth` already holds (`account.user` is that session's user;
 * whatever an earlier module left in the slice is dropped) and listens to
 * `auth:login|logout|expired` to drop the data of a previous user (and to `auth:refreshed` to keep
 * `session.user` on the latest profile). Every function is guarded under
 * `account.<fn>` (`'auth'` by default) except `requestPasswordReset` / `resetPassword`, which are
 * documented guest‑ok: they pass the guard only when the access policy names them explicitly.
 * Effects: state `account` (initial) · listeners on `ctx.events` until `destroy()`.
 * @param {import('../core/context.js').ModuleContext} ctx
 * @returns {AccountApi}
 */
export function createAccountModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL, secret: true });

  let destroyed = false;
  /** Bumped when the signed‑in user changes: an answer of an older generation never reaches the store. */
  let generation = 0;
  /** In which order the answers of this generation reach the slice. */
  const order = createOrder();

  // ── session ──

  /** @returns {boolean} */
  function isAuthenticated() {
    return Boolean(
      ctx.auth && typeof ctx.auth.isAuthenticated === 'function' && ctx.auth.isAuthenticated()
    );
  }

  /** @returns {Readonly<User>|null} the user `ctx.auth` holds for the signed‑in session */
  function sessionUser() {
    if (!isAuthenticated() || typeof ctx.auth.getUser !== 'function') return null;
    return toUser(ctx.auth.getUser());
  }

  /** The signed‑in user's id (`''` when unknown), `null` when nobody is signed in. */
  function sessionKey() {
    if (!isAuthenticated()) return null;
    const user = sessionUser();
    return user ? user.id : '';
  }

  // ── state ──

  /** @returns {AccountState} the slice, with every member of the expected kind */
  function slice() {
    const stored = ctx.store.get(SLICE);
    if (!isPlainObject(stored)) return INITIAL;
    const s = /** @type {Record<string, any>} */ (stored);
    /** @param {unknown} v @returns {any} the object, `null` for anything else */
    const object = (v) => (isPlainObject(v) ? v : null);
    /** @param {unknown} v @returns {any} the list, `null` for anything else */
    const list = (v) => (Array.isArray(v) ? v : null);
    const n = object(s.notifications);
    return {
      user: storedUser(s.user),
      preferences: object(s.preferences),
      addresses: list(s.addresses),
      billingProfiles: list(s.billingProfiles),
      notifications: n && Array.isArray(n.items) ? n : NOTIFICATIONS_INITIAL,
      consents: list(s.consents),
      sessions: list(s.sessions),
      mfa: object(s.mfa),
    };
  }

  /**
   * @param {(s: AccountState) => AccountState} updater
   * @param {string} action
   */
  function commit(updater, action) {
    if (destroyed) return;
    ctx.store.set(
      SLICE,
      (prev) => {
        const s = slice();
        const next = updater(s);
        // An updater that changes nothing hands back what it got: keep the stored object as it is.
        return next === s ? prev : next;
      },
      { action }
    );
  }

  /** @param {number} gen @returns {boolean} whether an answer started at `gen` may still be stored */
  function isCurrent(gen) {
    return !destroyed && gen === generation;
  }

  /**
   * Copy `account.user` into `session.user` while a session is signed in (the copy the rest of the
   * client reads).
   * @param {string} action
   */
  function mirrorSessionUser(action) {
    const user = slice().user;
    if (destroyed || !user || !isAuthenticated()) return;
    const has = typeof ctx.store.hasSlice === 'function' ? ctx.store.hasSlice('session') : true;
    if (!has) return;
    const session = /** @type {any} */ (ctx.store.get('session'));
    if (!isPlainObject(session) || deepEqual(session.user, user)) return;
    ctx.store.set('session', (s) => (isPlainObject(s) ? { ...s, user } : s), { action });
  }

  /**
   * Commit a change of one slice member; nothing is committed when `apply` leaves it as it is. A
   * change of `user` is mirrored into `session.user`.
   * @param {string} member @param {(current: any) => any} apply @param {string} action
   */
  function put(member, apply, action) {
    commit((s) => {
      const current = /** @type {Record<string, any>} */ (s)[member];
      const next = apply(current);
      return next === current || deepEqual(next, current) ? s : { ...s, [member]: next };
    }, action);
    if (member === 'user') mirrorSessionUser(action);
  }

  /**
   * Run a call whose answer is stored in the slice member `member`, keeping the order book of
   * that member (see `createOrder`).
   * @template T
   * @param {string} member
   * @param {(call: Call) => Promise<T>} run
   * @returns {Promise<T>}
   */
  async function ordered(member, run) {
    const call = order.begin(member, generation);
    try {
      return await run(call);
    } finally {
      order.end(call);
    }
  }

  /**
   * Store the answer of a read. Skipped when the user changed meanwhile, or when a read of the
   * same `facet` that was started later is in the slice already; the writes stored since the call
   * started are applied on top of the answer.
   * @param {Call} call @param {(current: any) => any} apply @param {string} action @param {string} [facet]
   * @returns {boolean} whether the answer was stored
   */
  function storeRead(call, apply, action, facet) {
    if (!isCurrent(call.gen) || !order.claim(call, facet)) return false;
    put(call.member, order.replay(call, apply), action);
    return true;
  }

  /**
   * Store the answer of a write (what the backend says the member is now, or the change it
   * confirmed), unless the user changed meanwhile. When a read that was started after this call
   * is in the slice already (it holds one of the `fresher` facets), the slice knows what this
   * call did and more: it stays as it is.
   * @param {Call} call @param {(current: any) => any} apply  pure: it runs again over a read that
   *   comes back later with an older picture
   * @param {string} action
   * @param {string[]} [fresher]  facets of the reads that make this answer obsolete (default: the
   *   read of the whole member; `[]`: the answer carries what no read does, always store it)
   * @returns {boolean} whether the answer belongs to the user signed in now (stored or obsolete)
   */
  function storeWrite(call, apply, action, fresher = ['']) {
    if (!isCurrent(call.gen)) return false;
    if (fresher.some((facet) => order.superseded(call, facet))) return true;
    order.record(call, apply);
    put(call.member, apply, action);
    return true;
  }

  /**
   * Store the document a `PATCH` answered. The choice made last stays: when the answer of an
   * older patch comes back after the one of a newer patch, the members the newer one decided are
   * kept as they are in the slice instead of being flipped back.
   * @param {Call} call @param {Readonly<Record<string, any>>} doc  the (frozen) answer
   * @param {string[]} keys  the members this call patched
   * @param {string} action
   * @returns {string[]|null} the members of `keys` this call still decides; `null` when the user
   *   changed meanwhile and nothing was stored
   */
  function storePatched(call, doc, keys, action) {
    if (!isCurrent(call.gen)) return null;
    const decided = keys.filter((key) => order.claim(call, `set.${key}`));
    storeWrite(
      call,
      (/** @type {Readonly<Record<string, any>>|null} */ known) => {
        if (!known) return doc;
        /** @type {Record<string, any>} */
        const merged = { ...doc };
        let kept = false;
        for (const key of new Set([...Object.keys(known), ...Object.keys(doc)])) {
          if (!order.superseded(call, `set.${key}`)) continue;
          kept = true;
          if (hasOwn(known, key)) merged[key] = known[key];
          else delete merged[key];
        }
        return kept ? deepFreeze(merged) : doc;
      },
      action
    );
    return decided;
  }

  /**
   * Insert or replace `record` in a cached list (a list that was never fetched stays `null`); with
   * `exclusiveDefault`, a default record takes the flag away from the others.
   * @template {{ id: string, isDefault?: boolean }} R
   * @param {ReadonlyArray<R>|null} list @param {R} record @param {boolean} [exclusiveDefault]
   * @returns {ReadonlyArray<R>|null}
   */
  function upsert(list, record, exclusiveDefault = false) {
    if (!list) return list;
    const next = list.slice();
    const at = next.findIndex((r) => r.id === record.id);
    if (at >= 0) next[at] = record;
    else next.push(record);
    if (!exclusiveDefault || record.isDefault !== true) return Object.freeze(next);
    return Object.freeze(
      next.map((r) =>
        r.id !== record.id && r.isDefault === true
          ? /** @type {R} */ (deepFreeze({ ...r, isDefault: false }))
          : r
      )
    );
  }

  /**
   * A list without the record `id` (the same list when it does not hold it, `null` stays `null`).
   * @template {{ id: string }} R
   * @param {ReadonlyArray<R>|null} list @param {string} id
   * @returns {ReadonlyArray<R>|null}
   */
  function without(list, id) {
    if (!list || !list.some((r) => r.id === id)) return list;
    return Object.freeze(list.filter((r) => r.id !== id));
  }

  /**
   * `auth` writes the user of a login (or of a refresh that carries one) into `account.user` as
   * the backend sent it: put it there in the shape this module documents.
   * @param {string} action
   */
  function tidyUser(action) {
    if (destroyed) return;
    ctx.store.set(
      SLICE,
      (prev) => {
        const s = slice();
        return isPlainObject(prev) && prev.user !== s.user ? { ...s } : prev;
      },
      { action }
    );
  }

  /** Another user (or nobody) is signed in now: forget what belonged to the previous one. */
  function onSessionChange() {
    const next = sessionKey();
    if (next === owner) {
      tidyUser('account/session');
      return;
    }
    owner = next;
    generation += 1;
    order.reset();
    try {
      ctx.http.abort(TAG, 'session_changed');
    } catch {
      // nothing in flight to abort
    }
    const user = sessionUser();
    commit((s) => {
      const fresh = { ...INITIAL, user };
      return deepEqual(s, fresh) ? s : fresh;
    }, 'account/session');
  }

  /**
   * A token refresh whose answer carries no user makes `auth` write its own copy of the user back
   * into `session.user` — the one from the login, older than what `me` / `update` /
   * `verifyChange` stored since (`auth` has no way to be told). Put the fresher one back.
   */
  function onRefreshed() {
    tidyUser('account/user');
    const known = slice().user;
    const held = sessionUser();
    if (known && (!held || held.id === known.id)) mirrorSessionUser('account/user');
  }

  let owner = sessionKey();
  // The store may outlive a module, and nothing says whose data an earlier one left in the slice
  // (`auth` writes `account.user` on its own): start from the session as it is now.
  const seed = sessionUser();
  commit((s) => {
    const fresh = { ...INITIAL, user: seed };
    return deepEqual(s, fresh) ? s : fresh;
  }, 'account/user');
  const offSession = ctx.events.on(['auth:login', 'auth:logout', 'auth:expired'], onSessionChange);
  const offRefreshed = ctx.events.on('auth:refreshed', onRefreshed);

  // ── plumbing ──

  /** @throws {AbortError} once the module is destroyed */
  function alive() {
    if (destroyed) {
      throw new AbortError('The account module was destroyed', { reason: 'destroyed' });
    }
  }

  /**
   * Options of one request: the module tag, then the caller's `RequestOpts`, then what the call
   * fixes. Never cached and never answered by an identical request in flight, whatever the caller
   * asks: the HTTP cache is backed by storage and, like the in‑flight dedupe, keyed without the
   * user — the account of one customer must neither be persisted nor be answered to the next one.
   * @param {RequestOpts|undefined} opts @param {Record<string, unknown>} [extra]
   * @returns {Record<string, unknown>}
   */
  function requestOpts(opts, extra) {
    const given = isPlainObject(opts) ? opts : {};
    return { tag: TAG, ...given, ...(extra || {}), cache: false, dedupe: false };
  }

  /**
   * Options of a credential‑free request (`/v1/auth/password/*`): its own tag and `auth: false`, so
   * no token is attached and a `401` never triggers a session refresh.
   * @param {RequestOpts|undefined} opts
   * @returns {Record<string, unknown>}
   */
  function publicOpts(opts) {
    const given = isPlainObject(opts) ? opts : {};
    return { tag: PUBLIC_TAG, ...given, auth: false, cache: false };
  }

  /**
   * Options of a request whose body carries a secret (a password, a one‑time code, a provider
   * token, a reset token): `idempotencyKey: true` would derive the key — a header, which proxies
   * and servers log — from a hash of that body, so a random key takes its place.
   * @param {Record<string, unknown>} options
   * @returns {Record<string, unknown>}
   */
  function sealed(options) {
    return options.idempotencyKey === true ? { ...options, idempotencyKey: uuid() } : options;
  }

  /** @returns {string} today on the injected clock, `YYYY-MM-DD` (UTC) */
  function today() {
    return new Date(ctx.now()).toISOString().slice(0, 10);
  }

  // ── profile ──

  /**
   * The signed‑in user, from the store once known (`fresh` refetches). Effects: net `GET /v1/me`
   * (first call or `fresh`) · state `account.user`, `session.user`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<User>}
   */
  async function me(options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    const known = slice().user;
    if (known && o.fresh !== true) return clone(known);
    return ordered('user', async (call) => {
      const res = await ctx.http.get(ctx.endpoints.get('account.me'), requestOpts(opts));
      const user = asUser(res.data);
      // The profile carries the linked providers, which `providers.list` reads on their own:
      // whichever of the two was asked for last has the say on them.
      const stored = storeRead(
        call,
        (/** @type {Readonly<User>|null} */ known) =>
          known && order.superseded(call, 'providers')
            ? withProviders(user, [...known.providers])
            : user,
        'account/me'
      );
      if (stored) order.claim(call, 'providers');
      return clone(user);
    });
  }

  /**
   * Change profile fields (name, date of birth, gender, avatar, …; `null` clears an optional one).
   * Fields the backend owns are dropped; `email` / `phone` are accepted only when unchanged (they
   * change through `changeEmail` / `changePhone`). Effects: net `PATCH /v1/me` · state
   * `account.user`, `session.user` · emit `account:updated`.
   * @param {Partial<User> & Record<string, unknown>} patch
   * @param {RequestOpts} [opts]
   * @returns {Promise<User>}
   * @throws {ValidationError} before any request: empty patch, an identifier, or an invalid field
   */
  async function update(patch, opts = {}) {
    alive();
    const body = bodyWithout(requireObject(patch, 'patch'), USER_SERVER_KEYS);
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    const known = slice().user;
    /** @type {ValidationIssue[]} */
    const issues = [];
    for (const key of USER_IDENTIFIER_KEYS) {
      if (!hasOwn(body, key)) continue;
      const current = known ? /** @type {Record<string, any>} */ (known)[key] : undefined;
      const same =
        current !== undefined &&
        (key === 'email'
          ? sameEmail(current, body[key])
          : phoneDigits(current) !== '' && phoneDigits(current) === phoneDigits(body[key]));
      if (!same) issues.push(issue(key, 'readonly'));
      delete body[key];
    }
    issues.push(...userIssues(body, today()));
    if (issues.length > 0) throw invalid('The profile patch is invalid', issues);
    if (Object.keys(body).length === 0) {
      throw invalid('patch has nothing to change', [issue('patch', 'required')]);
    }
    for (const key of ['firstName', 'lastName']) {
      if (typeof body[key] === 'string') body[key] = body[key].trim();
    }
    if (typeof body.nationality === 'string')
      body.nationality = body.nationality.trim().toUpperCase();
    return ordered('user', async (call) => {
      const res = await ctx.http.patch(
        ctx.endpoints.get('account.update'),
        body,
        requestOpts(opts)
      );
      const user = asUser(res.data);
      if (storePatched(call, user, Object.keys(body), 'account/update')) {
        ctx.events.emit('account:updated', {
          reason: 'profile',
          changed: Object.keys(body),
          user: clone(user),
        });
      }
      return clone(user);
    });
  }

  /**
   * Start an e‑mail change: the backend sends a one‑time code to the new address. Nothing changes
   * until `verifyChange`. Effects: net `POST /v1/me/email`.
   * @param {{ email: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<ChangeChallenge>}
   * @throws {ValidationError} for a malformed address or the address already on the account
   */
  async function changeEmail(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    const email = str(i.email);
    if (!email) throw invalid('email is required', [issue('email', 'required')]);
    if (!isEmail(email)) throw invalid('email is not a valid address', [issue('email', 'email')]);
    const known = slice().user;
    if (known && sameEmail(known.email, email)) {
      throw invalid('email is already the address of this account', [issue('email', 'same')]);
    }
    const res = await ctx.http.post(
      ctx.endpoints.get('account.changeEmail'),
      { email },
      requestOpts(opts)
    );
    return asChallenge(res.data);
  }

  /**
   * Start a phone change: the backend sends a one‑time code to the new number. Nothing changes
   * until `verifyChange`. Effects: net `POST /v1/me/phone`.
   * @param {{ phone: Phone|string }} input  `{ countryCode, number }` or an E.164 string
   * @param {RequestOpts} [opts]
   * @returns {Promise<ChangeChallenge>}
   * @throws {ValidationError} for a malformed number or the number already on the account
   */
  async function changePhone(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    const given = typeof i.phone === 'string' ? str(i.phone) : i.phone;
    if (given === undefined || given === null) {
      throw invalid('phone is required', [issue('phone', 'required')]);
    }
    if (!isPhone(given)) throw invalid('phone is not a valid number', [issue('phone', 'phone')]);
    const known = slice().user;
    if (
      known &&
      phoneDigits(known.phone) !== '' &&
      phoneDigits(known.phone) === phoneDigits(given)
    ) {
      throw invalid('phone is already the number of this account', [issue('phone', 'same')]);
    }
    const phone =
      typeof given === 'string' ? given : bodyWithout(/** @type {object} */ (given), []);
    const res = await ctx.http.post(
      ctx.endpoints.get('account.changePhone'),
      { phone },
      requestOpts(opts)
    );
    return asChallenge(res.data);
  }

  /**
   * Finish an e‑mail / phone change with the code that was sent. Effects: net `POST /v1/me/verify`
   * · state `account.user`, `session.user` · emit `account:updated`.
   * @param {{ challengeId: string, code: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<User>}
   * @throws {ValidationError} before any request, when `challengeId` or `code` is missing / malformed
   */
  async function verifyChange(input, opts = {}) {
    alive();
    const { challengeId, code } = challengeInput(input);
    const before = slice().user;
    return ordered('user', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.verifyChange'),
        { challengeId, code },
        sealed(requestOpts(opts))
      );
      const user = asUser(res.data);
      if (storeWrite(call, () => user, 'account/verifyChange')) {
        const changed = USER_IDENTIFIER_KEYS.filter(
          (key) =>
            !before ||
            !deepEqual(
              /** @type {Record<string, any>} */ (before)[key],
              /** @type {Record<string, any>} */ (user)[key]
            )
        );
        ctx.events.emit('account:updated', { reason: 'identifier', changed, user: clone(user) });
      }
      return clone(user);
    });
  }

  /**
   * `{ challengeId, code }` of a verification step.
   * @param {unknown} input
   * @returns {{ challengeId: string, code: string }}
   * @throws {ValidationError}
   */
  function challengeInput(input) {
    const i = requireObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const challengeId = idOf(i.challengeId);
    if (!challengeId) issues.push(issue('challengeId', 'required'));
    const blank = i.code === undefined || i.code === null || i.code === '';
    const code = codeOf(i.code);
    if (blank) issues.push(issue('code', 'required'));
    else if (!code) issues.push(issue('code', 'format'));
    if (issues.length > 0) throw invalid('The verification input is invalid', issues);
    return { challengeId: /** @type {string} */ (challengeId), code: /** @type {string} */ (code) };
  }

  /**
   * Change the password of the signed‑in account. Effects: net `POST /v1/me/password`.
   * @param {{ current: string, next: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} before any request: a missing password, a new one that breaks the
   *   client policy (8–128 characters, not blank) or that equals the current one
   * @throws {import('../errors/index.js').AuthError} `reason: 'invalid_credentials'` when `current` is wrong
   */
  async function changePassword(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (typeof i.current !== 'string' || i.current === '')
      issues.push(issue('current', 'required'));
    issues.push(...passwordIssues(i.next, 'next'));
    if (issues.length === 0 && i.current === i.next) issues.push(issue('next', 'same'));
    if (issues.length > 0) throw invalid('The password change is invalid', issues);
    await ctx.http.post(
      ctx.endpoints.get('account.changePassword'),
      { current: i.current, next: i.next },
      sealed(requestOpts(opts))
    );
  }

  /**
   * Ask for a password‑reset message for an e‑mail address or phone number. Guest‑ok: sent without
   * credentials; the backend answers the same whether the account exists or not. Effects: net
   * `POST /v1/auth/password/forgot`.
   * @param {{ identifier: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `identifier` is neither an e‑mail address nor a phone number
   */
  async function requestPasswordReset(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    const identifier = str(i.identifier);
    if (!identifier) throw invalid('identifier is required', [issue('identifier', 'required')]);
    // Whoever forgot a password types the number as usual, often without the dial code.
    const phone = LOOSE_PHONE_RE.test(identifier.replace(PHONE_SEPARATORS_RE, ''));
    if (!isEmail(identifier) && !phone) {
      throw invalid('identifier must be an e-mail address or a phone number', [
        issue('identifier', 'format'),
      ]);
    }
    await ctx.http.post(
      ctx.endpoints.get('account.requestPasswordReset'),
      { identifier },
      sealed(publicOpts(opts))
    );
  }

  /**
   * Set a new password with the token of the reset message. Guest‑ok: sent without credentials; it
   * does not sign in. Effects: net `POST /v1/auth/password/reset`.
   * @param {{ token: string, password: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} for a missing token or a password that breaks the client policy
   */
  async function resetPassword(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const token = str(i.token);
    if (!token) issues.push(issue('token', 'required'));
    issues.push(...passwordIssues(i.password, 'password'));
    if (issues.length > 0) throw invalid('The password reset is invalid', issues);
    await ctx.http.post(
      ctx.endpoints.get('account.resetPassword'),
      { token, password: i.password },
      sealed(publicOpts(opts))
    );
  }

  // ── preferences ──

  /**
   * The server copy of the preferences, from the store once fetched (`fresh` refetches). Effects:
   * net `GET /v1/me/preferences` (first call or `fresh`) · state `account.preferences`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Preferences>}
   */
  async function getPreferences(options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    const known = slice().preferences;
    if (known && o.fresh !== true) return clone(known);
    return ordered('preferences', async (call) => {
      const res = await ctx.http.get(
        ctx.endpoints.get('account.preferences.get'),
        requestOpts(opts)
      );
      const preferences = asPreferences(res.data);
      storeRead(call, () => preferences, 'account/preferences');
      return clone(preferences);
    });
  }

  /**
   * Mirror saved preferences into the client: the `prefs` slice (persisted by the store), i18n for
   * the locale, then one `prefs:change` `{ prefs, previous, changed }` when anything differs.
   * @param {Record<string, unknown>} partial  members of `CLIENT_PREF_KEYS` to apply
   */
  function applyClientPrefs(partial) {
    const has = typeof ctx.store.hasSlice === 'function' ? ctx.store.hasSlice('prefs') : true;
    if (destroyed || !has) return;
    const previous = /** @type {Record<string, unknown>} */ (ctx.store.get('prefs'));
    if (!isPlainObject(previous)) return;
    /** @type {Record<string, unknown>} */
    const next = { ...previous };
    /** @type {string[]} */
    const changed = [];
    for (const key of CLIENT_PREF_KEYS) {
      if (!hasOwn(partial, key)) continue;
      let value = partial[key];
      if (value === undefined) continue;
      if (key === 'locale' && typeof value === 'string') value = canonicalLocale(value);
      if (key === 'currency' && typeof value === 'string') value = value.toUpperCase();
      if (key === 'homeAirport' && typeof value === 'string') value = value.toUpperCase();
      if (Object.is(previous[key], value)) continue;
      next[key] = value;
      changed.push(key);
    }
    if (changed.length === 0) return;
    ctx.store.set('prefs', next, { action: 'account/preferences' });
    if (changed.includes('locale') && typeof next.locale === 'string') {
      // The slice is written first, so the client's own i18n listener (which mirrors a locale change
      // into `prefs`) finds nothing left to report and `prefs:change` is emitted once, below.
      try {
        if (ctx.i18n.getLocale() !== next.locale) ctx.i18n.setLocale(next.locale);
        const active = ctx.i18n.getLocale();
        const stored = /** @type {any} */ (ctx.store.get('prefs'));
        if (isPlainObject(stored) && stored.locale !== active) {
          ctx.store.set('prefs', { locale: active }, { action: 'prefs/canonical' });
        }
      } catch (e) {
        ctx.logger.warn('account: locale not applied to i18n', { error: e, locale: next.locale });
      }
    }
    ctx.events.emit('prefs:change', { prefs: ctx.store.get('prefs'), previous, changed });
  }

  /**
   * Save preferences (currency, locale, home airport, seat / meal preference, clock, notification
   * channels; `null` clears an optional one) and apply what was saved to the client preferences.
   * Effects: net `PATCH /v1/me/preferences` · state `account.preferences`, `prefs` · storage
   * `prefs` · emit `prefs:change` (when a client preference changed), `account:updated`.
   * @param {Partial<Preferences>} patch
   * @param {RequestOpts} [opts]
   * @returns {Promise<Preferences>}
   * @throws {ValidationError} before any request: empty patch or an invalid member
   */
  async function setPreferences(patch, opts = {}) {
    alive();
    const body = bodyWithout(requireObject(patch, 'patch'), []);
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    if (Object.keys(body).length === 0) {
      throw invalid('patch has nothing to change', [issue('patch', 'required')]);
    }
    const issues = preferencesIssues(body);
    if (issues.length > 0) throw invalid('The preferences patch is invalid', issues);
    if (typeof body.locale === 'string') body.locale = canonicalLocale(body.locale);
    if (typeof body.currency === 'string') body.currency = body.currency.toUpperCase();
    if (typeof body.homeAirport === 'string')
      body.homeAirport = body.homeAirport.trim().toUpperCase();
    return ordered('preferences', async (call) => {
      const res = await ctx.http.patch(
        ctx.endpoints.get('account.preferences.set'),
        body,
        requestOpts(opts)
      );
      const preferences = asPreferences(res.data);
      // The client follows the choice made last, like the slice does (see `storePatched`).
      const decided = storePatched(call, preferences, Object.keys(body), 'account/preferences');
      if (decided) {
        /** @type {Record<string, unknown>} */
        const mirrored = {};
        for (const key of CLIENT_PREF_KEYS) {
          if (!decided.includes(key)) continue;
          const saved = /** @type {Record<string, unknown>} */ (preferences)[key];
          mirrored[key] = saved !== undefined ? saved : body[key];
        }
        applyClientPrefs(mirrored);
        ctx.events.emit('account:updated', {
          reason: 'preferences',
          changed: Object.keys(body),
          preferences: clone(preferences),
        });
      }
      return clone(preferences);
    });
  }

  // ── addresses ──

  /**
   * Saved billing addresses. Effects: net `GET /v1/me/addresses` · state `account.addresses`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<SavedAddress[]>}
   */
  async function listAddresses(opts = {}) {
    alive();
    return ordered('addresses', async (call) => {
      const res = await ctx.http.get(
        ctx.endpoints.get('account.addresses.list'),
        requestOpts(opts)
      );
      const rows = /** @type {Readonly<SavedAddress>[]} */ (
        asRecordList(res.data, 'address', shapeAddress)
      );
      storeRead(call, () => Object.freeze(rows.slice()), 'account/addresses');
      return rows.map((r) => clone(r));
    });
  }

  /**
   * Store an address the backend answered — unless a change of the same address that was asked
   * for later is in the slice already (its word stays), and without the default flag when a later
   * call made another address the default one.
   * @param {Call} call @param {Readonly<SavedAddress>} record @param {string} action
   */
  function putAddress(call, record, action) {
    if (!isCurrent(call.gen) || !order.claim(call, `id.${record.id}`)) return;
    const stale = record.isDefault === true && !order.claim(call, 'default');
    const stored = stale
      ? /** @type {Readonly<SavedAddress>} */ (deepFreeze({ ...record, isDefault: false }))
      : record;
    storeWrite(call, (list) => upsert(list, stored, true), action);
  }

  /**
   * Save a billing address. Effects: net `POST /v1/me/addresses` · state `account.addresses`.
   * @param {Address & { label?: string, name?: string, isDefault?: boolean }} address
   * @param {RequestOpts} [opts]
   * @returns {Promise<SavedAddress>}
   * @throws {ValidationError} before any request, with one issue per invalid field
   */
  async function createAddress(address, opts = {}) {
    alive();
    const body = bodyWithout(requireObject(address, 'address'), RECORD_SERVER_KEYS);
    const issues = addressIssues(body, { partial: false });
    if (issues.length > 0) throw invalid('The address is invalid', issues);
    body.countryCode = String(body.countryCode).trim().toUpperCase();
    return ordered('addresses', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.addresses.create'),
        body,
        requestOpts(opts)
      );
      const created = /** @type {Readonly<SavedAddress>} */ (
        asRecord(res.data, 'address', shapeAddress)
      );
      putAddress(call, created, 'account/addresses/create');
      return clone(created);
    });
  }

  /**
   * Change fields of a saved address (`null` clears an optional field). Effects: net
   * `PATCH /v1/me/addresses/{id}` · state `account.addresses`.
   * @param {string} id
   * @param {Partial<SavedAddress>} patch
   * @param {RequestOpts} [opts]
   * @returns {Promise<SavedAddress>}
   * @throws {ValidationError} before any request: empty `id` / patch, or an invalid patched field
   */
  async function updateAddress(id, patch, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const body = bodyWithout(requireObject(patch, 'patch'), RECORD_SERVER_KEYS);
    for (const name of Object.keys(body)) if (body[name] === undefined) delete body[name];
    if (Object.keys(body).length === 0) {
      throw invalid('patch has nothing to change', [issue('patch', 'required')]);
    }
    const base = (slice().addresses || []).find((a) => a.id === key);
    const issues = addressIssues(body, { partial: true, base });
    if (issues.length > 0) throw invalid('The address is invalid', issues);
    if (typeof body.countryCode === 'string')
      body.countryCode = body.countryCode.trim().toUpperCase();
    return ordered('addresses', async (call) => {
      const res = await ctx.http.patch(
        ctx.endpoints.get('account.addresses.update', { id: key }),
        body,
        requestOpts(opts)
      );
      const updated = /** @type {Readonly<SavedAddress>} */ (
        asRecord(res.data, 'address', shapeAddress)
      );
      putAddress(call, updated, 'account/addresses/update');
      return clone(updated);
    });
  }

  /**
   * Delete a saved address. Effects: net `DELETE /v1/me/addresses/{id}` · state `account.addresses`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function removeAddress(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    return ordered('addresses', async (call) => {
      await ctx.http.delete(
        ctx.endpoints.get('account.addresses.remove', { id: key }),
        requestOpts(opts)
      );
      if (!isCurrent(call.gen) || !order.claim(call, `id.${key}`)) return;
      storeWrite(call, (list) => without(list, key), 'account/addresses/remove');
    });
  }

  /**
   * Make a saved address the default one. Effects: net `POST /v1/me/addresses/{id}/default` ·
   * state `account.addresses`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<SavedAddress>}
   * @throws {ValidationError} when `id` is empty
   */
  async function setDefaultAddress(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    return ordered('addresses', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.addresses.setDefault', { id: key }),
        undefined,
        requestOpts(opts)
      );
      const answered = toRecord(res.data, shapeAddress);
      const cached = isCurrent(call.gen)
        ? (slice().addresses || []).find((a) => a.id === key)
        : undefined;
      const record = /** @type {Readonly<SavedAddress>|undefined} */ (
        answered && answered.id === key
          ? deepFreeze({ ...answered, isDefault: true })
          : cached
            ? deepFreeze({ ...cached, isDefault: true })
            : undefined
      );
      if (!record) throw malformed('address');
      putAddress(call, record, 'account/addresses/default');
      return clone(record);
    });
  }

  // ── billing profiles ──

  /**
   * Saved GST / company invoice profiles. Effects: net `GET /v1/me/billing-profiles` · state
   * `account.billingProfiles`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<BillingProfile[]>}
   */
  async function listBillingProfiles(opts = {}) {
    alive();
    return ordered('billingProfiles', async (call) => {
      const res = await ctx.http.get(
        ctx.endpoints.get('account.billingProfiles.list'),
        requestOpts(opts)
      );
      const rows = /** @type {Readonly<BillingProfile>[]} */ (
        asRecordList(res.data, 'billing profile')
      );
      storeRead(call, () => Object.freeze(rows.slice()), 'account/billingProfiles');
      return rows.map((r) => clone(r));
    });
  }

  /**
   * Save an invoice profile. `gst` is the tax registration number: a valid GSTIN when the address
   * is Indian. Effects: net `POST /v1/me/billing-profiles` · state `account.billingProfiles`.
   * @param {{ gst: string, company: string, address: Address, email?: string }} profile
   * @param {RequestOpts} [opts]
   * @returns {Promise<BillingProfile>}
   * @throws {ValidationError} before any request, with one issue per invalid field
   */
  async function createBillingProfile(profile, opts = {}) {
    alive();
    const body = bodyWithout(requireObject(profile, 'profile'), RECORD_SERVER_KEYS);
    /** @type {ValidationIssue[]} */
    const issues = [];
    const company = str(body.company);
    if (!company) issues.push(issue('company', 'required'));
    else if (company.length > MAX_TEXT_LENGTH) {
      issues.push(issue('company', 'maxLength', { max: MAX_TEXT_LENGTH }));
    }
    if (!isPlainObject(body.address)) issues.push(issue('address', 'required'));
    else issues.push(...addressIssues(body.address, { partial: false, prefix: 'address' }));
    const country = isPlainObject(body.address) ? str(body.address.countryCode) : undefined;
    const gst = str(body.gst);
    if (!gst) issues.push(issue('gst', 'required'));
    else if (!country || country.toUpperCase() === 'IN') {
      if (!isGstin(gst)) issues.push(issue('gst', 'gstin'));
    } else if (!TAX_ID_RE.test(gst)) issues.push(issue('gst', 'format'));
    if (body.email !== undefined && body.email !== null && !isEmail(body.email)) {
      issues.push(issue('email', 'email'));
    }
    if (issues.length > 0) throw invalid('The billing profile is invalid', issues);
    body.gst = /** @type {string} */ (gst).toUpperCase();
    body.company = company;
    body.address.countryCode = String(body.address.countryCode).trim().toUpperCase();
    return ordered('billingProfiles', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.billingProfiles.create'),
        body,
        requestOpts(opts)
      );
      const created = /** @type {Readonly<BillingProfile>} */ (
        asRecord(res.data, 'billing profile')
      );
      storeWrite(call, (list) => upsert(list, created), 'account/billingProfiles/create');
      return clone(created);
    });
  }

  /**
   * Delete an invoice profile. Effects: net `DELETE /v1/me/billing-profiles/{id}` · state
   * `account.billingProfiles`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function removeBillingProfile(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    return ordered('billingProfiles', async (call) => {
      await ctx.http.delete(
        ctx.endpoints.get('account.billingProfiles.remove', { id: key }),
        requestOpts(opts)
      );
      storeWrite(call, (list) => without(list, key), 'account/billingProfiles/remove');
    });
  }

  // ── notifications ──

  /**
   * One page of the in‑app inbox, newest first. Without `cursor` the page replaces the cached
   * inbox; with the cursor of the previous page (same `unreadOnly` view) it is appended. Effects:
   * net `GET /v1/me/notifications` · state `account.notifications`.
   * @param {{ unreadOnly?: boolean, cursor?: string, limit?: number }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<NotificationPage>}
   * @throws {ValidationError} for an option of the wrong kind
   */
  async function listNotifications(options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (o.unreadOnly !== undefined && typeof o.unreadOnly !== 'boolean') {
      issues.push(issue('unreadOnly', 'type', { expected: 'boolean' }));
    }
    const hasCursor = o.cursor !== undefined && o.cursor !== null;
    const cursor = hasCursor ? idOf(o.cursor) : undefined;
    if (hasCursor && !cursor) issues.push(issue('cursor', 'type', { expected: 'string' }));
    if (
      o.limit !== undefined &&
      !(Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= MAX_PAGE_SIZE)
    ) {
      issues.push(issue('limit', 'range', { min: 1, max: MAX_PAGE_SIZE }));
    }
    if (issues.length > 0) throw invalid('The notification options are invalid', issues);
    const unreadOnly = o.unreadOnly === true;
    const given = isPlainObject(opts) ? opts : {};
    /** @type {Record<string, unknown>} */
    const query = { ...(isPlainObject(given.query) ? given.query : {}) };
    if (unreadOnly) query.unreadOnly = true;
    if (cursor) query.cursor = cursor;
    if (o.limit !== undefined) query.limit = o.limit;
    return ordered('notifications', async (call) => {
      const res = await ctx.http.get(
        ctx.endpoints.get('account.notifications.list'),
        requestOpts(opts, { query })
      );
      const page = asNotificationPage(res);
      if (isCurrent(call.gen)) {
        // Two facets with an order of their own: the listed view (the one asked for last stays,
        // whichever answer arrives last) and the unread count (`unreadCount` reads it as well).
        const listed = order.claim(call, 'items');
        const counted = page.unread !== null && order.claim(call, 'unread');
        if (listed || counted) {
          put(
            'notifications',
            order.replay(call, (before) => {
              const next = listed ? withPage(before, page, { cursor, unreadOnly }) : before;
              return counted && next.unread !== page.unread
                ? Object.freeze({ ...next, unread: page.unread })
                : next;
            }),
            'account/notifications'
          );
        }
      }
      /** @type {NotificationPage} */
      const out = { items: page.items.map((n) => clone(n)), hasMore: page.hasMore };
      if (page.cursor !== null) out.cursor = page.cursor;
      if (page.total !== null) out.total = page.total;
      if (page.unread !== null) out.unread = page.unread;
      return out;
    });
  }

  /**
   * Mark notifications as read: one id, several, or `'all'`. Effects: net
   * `POST /v1/me/notifications/read` · state `account.notifications`.
   * @param {string|string[]|'all'} ids
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `ids` is empty or holds something that is not an id
   */
  async function markRead(ids, opts = {}) {
    alive();
    const all = ids === 'all';
    const given = all ? [] : Array.isArray(ids) ? ids : [ids];
    const parsed = given.map((v) => idOf(v));
    if (!all && (given.length === 0 || parsed.some((v) => !v))) {
      throw invalid("ids must be 'all', an id or a non-empty list of ids", [
        issue('ids', given.length === 0 ? 'required' : 'type', { expected: 'string' }),
      ]);
    }
    const wanted = [...new Set(/** @type {string[]} */ (parsed))];
    return ordered('notifications', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.notifications.markRead'),
        all ? { all: true } : { ids: wanted },
        requestOpts(opts)
      );
      const data = isPlainObject(res.data) ? res.data : {};
      const meta = isPlainObject(res.meta) ? res.meta : {};
      const reported = /** @type {number|undefined} */ (
        [data.unread, meta.unread].find(
          (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0
        )
      );
      if (!isCurrent(call.gen)) return;
      // An answer that says what the count is now (a reported number, or `'all'`) is only as
      // new as its call: it does not replace a count that was read, or reported, by a later one.
      const absolute = all || reported !== undefined;
      const counted = !absolute || order.claim(call, 'unread');
      // How many of them the cache held unread when the mark was stored: what a count that was
      // read before the mark, and comes back after it, is too high by.
      const held = slice().notifications.items.filter(
        (n) => !n.read && (all || wanted.includes(n.id))
      ).length;
      storeWrite(
        call,
        (before) => withReadMarks(before, { all, ids: wanted, reported, counted, least: held }),
        'account/notifications/read',
        []
      );
    });
  }

  /**
   * Number of unread notifications (the badge). The inbox route is asked for one unread row and
   * its count. Effects: net `GET /v1/me/notifications` · state `account.notifications.unread`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<number>}
   * @throws {ApiError} `INVALID_RESPONSE` when the backend reports no count
   */
  async function unreadCount(opts = {}) {
    alive();
    const given = isPlainObject(opts) ? opts : {};
    const query = {
      ...(isPlainObject(given.query) ? given.query : {}),
      unreadOnly: true,
      limit: 1,
    };
    return ordered('notifications', async (call) => {
      const res = await ctx.http.get(
        ctx.endpoints.get('account.notifications.unreadCount'),
        requestOpts(opts, { query })
      );
      const page = asNotificationPage(res);
      const count =
        page.unread !== null
          ? page.unread
          : page.total !== null
            ? page.total
            : page.hasMore
              ? null
              : page.items.filter((n) => !n.read).length;
      if (count === null) throw malformed('unread count');
      storeRead(
        call,
        (before) =>
          before.unread === count ? before : Object.freeze({ ...before, unread: count }),
        'account/notifications/unread',
        'unread'
      );
      return count;
    });
  }

  /**
   * Register this device for push notifications. Effects: net `POST /v1/me/push-tokens`.
   * @param {{ token: string, platform: string }} input  `platform`: `web`, `ios`, `android`, …
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `token` or `platform` is missing / malformed
   */
  async function registerPush(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const token = str(i.token);
    if (!token) issues.push(issue('token', 'required'));
    const platform = str(i.platform);
    if (!platform) issues.push(issue('platform', 'required'));
    else if (!PLATFORM_RE.test(platform)) issues.push(issue('platform', 'format'));
    if (issues.length > 0) throw invalid('The push registration is invalid', issues);
    await ctx.http.post(
      ctx.endpoints.get('account.notifications.registerPush'),
      { token, platform: /** @type {string} */ (platform).toLowerCase() },
      requestOpts(opts)
    );
  }

  /**
   * Stop push notifications for a device token (sent in the body, never in the URL). Effects: net
   * `DELETE /v1/me/push-tokens`.
   * @param {string} token
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `token` is empty
   */
  async function unregisterPush(token, opts = {}) {
    alive();
    const value = str(token);
    if (!value) throw invalid('token is required', [issue('token', 'required')]);
    await ctx.http.request({
      ...requestOpts(opts),
      method: 'DELETE',
      path: ctx.endpoints.get('account.notifications.unregisterPush'),
      body: { token: value },
    });
  }

  // ── sessions ──

  /**
   * Devices signed in to the account. Effects: net `GET /v1/me/sessions` · state `account.sessions`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<AccountSession[]>}
   */
  async function listSessions(opts = {}) {
    alive();
    return ordered('sessions', async (call) => {
      const res = await ctx.http.get(ctx.endpoints.get('account.sessions.list'), requestOpts(opts));
      const rows = /** @type {Readonly<AccountSession>[]} */ (
        asRecordList(res.data, 'session', shapeSession)
      );
      storeRead(call, () => Object.freeze(rows.slice()), 'account/sessions');
      return rows.map((r) => clone(r));
    });
  }

  /**
   * Sign a device out. Effects: net `DELETE /v1/me/sessions/{id}` · state `account.sessions`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function revokeSession(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    return ordered('sessions', async (call) => {
      await ctx.http.delete(
        ctx.endpoints.get('account.sessions.revoke', { id: key }),
        requestOpts(opts)
      );
      storeWrite(call, (list) => without(list, key), 'account/sessions/revoke');
    });
  }

  /**
   * Sign every other device out. Effects: net `POST /v1/me/sessions/revoke-others` · state
   * `account.sessions` (the answered list, else the cached one reduced to the current session).
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   */
  async function revokeOtherSessions(opts = {}) {
    alive();
    return ordered('sessions', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.sessions.revokeOthers'),
        undefined,
        requestOpts(opts)
      );
      const answered = rowsOf(res.data)
        ? Object.freeze(
            /** @type {Readonly<AccountSession>[]} */ (
              asRecordList(res.data, 'session', shapeSession)
            )
          )
        : null;
      storeWrite(
        call,
        (/** @type {ReadonlyArray<AccountSession>|null} */ list) => {
          if (answered) return answered;
          if (!list || list.every((x) => x.current)) return list;
          return Object.freeze(list.filter((x) => x.current));
        },
        'account/sessions/revokeOthers'
      );
    });
  }

  // ── MFA ──

  /**
   * Whether MFA is on and with which methods. Effects: net `GET /v1/me/mfa` · state `account.mfa`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ enabled: boolean, methods: string[] }>}
   */
  async function mfaStatus(opts = {}) {
    alive();
    return ordered('mfa', async (call) => {
      const res = await ctx.http.get(ctx.endpoints.get('account.mfa.status'), requestOpts(opts));
      const status = toMfaStatus(res.data);
      if (!status) throw malformed('MFA status');
      // The status says nothing about an enrolment under way: the pending one is kept.
      storeRead(
        call,
        (/** @type {MfaState|null} */ known) => mfaState(status, known ? known.pending : null),
        'account/mfa'
      );
      return status;
    });
  }

  /**
   * Start enrolling an MFA method: an authenticator app answers `secret` / `qr`, SMS and e‑mail
   * send a code. MFA is on only after `mfa.confirm`. Effects: net `POST /v1/me/mfa/enable` · state
   * `account.mfa.pending` (the secret is never stored).
   * @param {{ method: MfaMethod }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ secret?: string, qr?: string, challengeId: string }>}
   * @throws {ValidationError} when `method` is not `totp`, `sms` or `email`
   */
  async function enableMfa(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    const method = str(i.method);
    if (!method) throw invalid('method is required', [issue('method', 'required')]);
    if (!MFA_METHODS.includes(method)) {
      throw invalid('method must be totp, sms or email', [
        issue('method', 'enum', { allowed: [...MFA_METHODS] }),
      ]);
    }
    return ordered('mfa', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.mfa.enable'),
        { method },
        requestOpts(opts)
      );
      const challenge = asChallenge(res.data);
      const pending = {
        challengeId: challenge.challengeId,
        method: /** @type {MfaMethod} */ (method),
      };
      storeWrite(
        call,
        (/** @type {MfaState|null} */ known) =>
          mfaState(
            { enabled: known ? known.enabled : false, methods: known ? [...known.methods] : [] },
            pending
          ),
        'account/mfa/enable',
        []
      );
      return /** @type {{ secret?: string, qr?: string, challengeId: string }} */ (challenge);
    });
  }

  /**
   * Finish the enrolment with a code of the new method; answers the recovery codes (shown once,
   * never stored). When the backend no longer knows the challenge (unknown, spent or timed out)
   * the enrolment stops being pending: `mfa.enable` starts a new one. Effects: net
   * `POST /v1/me/mfa/confirm` · state `account.mfa`.
   * @param {{ challengeId: string, code: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ recoveryCodes: string[] }>}
   * @throws {ValidationError} before any request, when `challengeId` or `code` is missing / malformed
   * @throws {ApiError} `INVALID_RESPONSE` when the backend confirmed without recovery codes (MFA
   *   is on all the same, and `account.mfa` says so)
   */
  async function confirmMfa(input, opts = {}) {
    alive();
    const { challengeId, code } = challengeInput(input);
    return ordered('mfa', async (call) => {
      let res;
      try {
        res = await ctx.http.post(
          ctx.endpoints.get('account.mfa.confirm'),
          { challengeId, code },
          sealed(requestOpts(opts))
        );
      } catch (e) {
        // A dead challenge can never be confirmed: do not leave its enrolment pending for good.
        // (A wrong code is another matter: the challenge lives on.)
        const dead =
          e instanceof NotFoundError || (e instanceof AuthError && e.reason === 'otp_expired');
        if (dead) {
          storeWrite(
            call,
            (/** @type {MfaState|null} */ known) =>
              known && known.pending && known.pending.challengeId === challengeId
                ? mfaState(known, null)
                : known,
            'account/mfa/confirm',
            []
          );
        }
        throw e;
      }
      // The backend confirmed: MFA is on from here, whatever else the answer carries. The state
      // is stored first, so that an answer without recovery codes does not leave the enrolment
      // "pending" for good.
      const answered = toMfaStatus(res.data);
      const pending = isCurrent(call.gen) ? (slice().mfa || { pending: null }).pending : null;
      const enrolled = pending && pending.challengeId === challengeId ? pending.method : undefined;
      storeWrite(
        call,
        (/** @type {MfaState|null} */ known) => {
          if (answered) return mfaState(answered, null);
          const methods = known ? [...known.methods] : [];
          if (enrolled && !methods.includes(enrolled)) methods.push(enrolled);
          return mfaState({ enabled: true, methods }, null);
        },
        'account/mfa/confirm',
        []
      );
      return { recoveryCodes: asRecoveryCodes(res.data) };
    });
  }

  /**
   * Turn MFA off; `code` is a current code of an enrolled method or a recovery code. Effects: net
   * `POST /v1/me/mfa/disable` · state `account.mfa`.
   * @param {{ code: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ enabled: boolean, methods: string[] }>}
   * @throws {ValidationError} when `code` is missing / malformed
   */
  async function disableMfa(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    const blank = i.code === undefined || i.code === null || i.code === '';
    const code = codeOf(i.code);
    if (blank) throw invalid('code is required', [issue('code', 'required')]);
    if (!code) throw invalid('code is malformed', [issue('code', 'format')]);
    return ordered('mfa', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.mfa.disable'),
        { code },
        sealed(requestOpts(opts))
      );
      const status = toMfaStatus(res.data) || { enabled: false, methods: [] };
      const off = mfaState(status, null);
      storeWrite(call, () => off, 'account/mfa/disable', []);
      return status;
    });
  }

  /**
   * The recovery codes of the account; `regenerate` replaces them (the old ones stop working).
   * They are returned, never stored. Effects: net `POST /v1/me/mfa/recovery-codes`.
   * @param {{ regenerate?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ recoveryCodes: string[] }>}
   * @throws {ValidationError} when `regenerate` is not a boolean
   */
  async function recoveryCodes(options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    if (o.regenerate !== undefined && typeof o.regenerate !== 'boolean') {
      throw invalid('regenerate must be a boolean', [
        issue('regenerate', 'type', { expected: 'boolean' }),
      ]);
    }
    const res = await ctx.http.post(
      ctx.endpoints.get('account.mfa.recoveryCodes'),
      { regenerate: o.regenerate === true },
      requestOpts(opts)
    );
    return { recoveryCodes: asRecoveryCodes(res.data) };
  }

  // ── providers ──

  /**
   * @param {unknown} provider
   * @returns {string}
   * @throws {ValidationError}
   */
  function providerName(provider) {
    const name = str(provider);
    if (!name) throw invalid('provider is required', [issue('provider', 'required')]);
    if (!PROVIDER_RE.test(name)) {
      throw invalid('provider is malformed', [issue('provider', 'format')]);
    }
    return name.toLowerCase();
  }

  /**
   * Social logins linked to the account. Effects: net `GET /v1/me/providers` · state
   * `account.user.providers`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<string[]>}
   */
  async function listProviders(opts = {}) {
    alive();
    return ordered('user', async (call) => {
      const res = await ctx.http.get(
        ctx.endpoints.get('account.providers.list'),
        requestOpts(opts)
      );
      const providers = toProviders(res.data);
      if (!providers) throw malformed('provider list');
      // Nothing to store while the user is unknown.
      storeRead(
        call,
        (/** @type {Readonly<User>|null} */ user) => withProviders(user, providers),
        'account/providers',
        'providers'
      );
      return providers.slice();
    });
  }

  /**
   * Store the outcome of a link / unlink on the cached user and answer the providers linked now:
   * the ones the backend answered (a user or a list), else the cached ones with `change` applied.
   * @param {Call} call @param {unknown} data  the answer
   * @param {(cached: readonly string[]) => string[]} change
   * @param {string} action
   * @returns {string[]}
   */
  function storeProviderChange(call, data, change, action) {
    const user = toUser(data);
    const answered = user ? user.providers : toProviders(data);
    /** @param {Readonly<User>|null} known */
    const after = (known) => (answered ? answered.slice() : change(known ? known.providers : []));
    const known = isCurrent(call.gen) ? slice().user : null;
    storeWrite(
      call,
      (/** @type {Readonly<User>|null} */ cached) => withProviders(cached, after(cached)),
      action,
      ['', 'providers']
    );
    return after(known);
  }

  /**
   * Link a social login with the authorisation `code` (plus the `redirectUri` it was issued for)
   * or an `idToken`. Effects: net `POST /v1/me/providers/{p}` · state `account.user.providers`.
   * @param {string} provider
   * @param {{ code?: string, idToken?: string, redirectUri?: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<string[]>} the providers linked afterwards
   * @throws {ValidationError} before any request: malformed provider, neither `code` nor `idToken`,
   *   a `code` without its `redirectUri`, or a `redirectUri` that is not an absolute URL
   */
  async function linkProvider(provider, input, opts = {}) {
    alive();
    const name = providerName(provider);
    const i = requireObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const code = str(i.code);
    const idToken = str(i.idToken);
    const redirectUri = str(i.redirectUri);
    if (!code && !idToken) issues.push(issue('code', 'required'));
    if (code && !redirectUri) issues.push(issue('redirectUri', 'required'));
    if (redirectUri && !ABSOLUTE_URL_RE.test(redirectUri)) issues.push(issue('redirectUri', 'url'));
    if (issues.length > 0) throw invalid('The provider link is invalid', issues);
    /** @type {Record<string, string>} */
    const body = {};
    if (code) body.code = code;
    if (idToken) body.idToken = idToken;
    if (redirectUri) body.redirectUri = redirectUri;
    if (str(i.nonce)) body.nonce = /** @type {string} */ (str(i.nonce));
    return ordered('user', async (call) => {
      const res = await ctx.http.post(
        ctx.endpoints.get('account.providers.link', { p: name }),
        body,
        sealed(requestOpts(opts))
      );
      return storeProviderChange(
        call,
        res.data,
        (cached) => (cached.includes(name) ? cached.slice() : [...cached, name]),
        'account/providers/link'
      );
    });
  }

  /**
   * Unlink a social login. Effects: net `DELETE /v1/me/providers/{p}` · state
   * `account.user.providers`.
   * @param {string} provider
   * @param {RequestOpts} [opts]
   * @returns {Promise<string[]>} the providers linked afterwards
   * @throws {ValidationError} when `provider` is empty / malformed
   */
  async function unlinkProvider(provider, opts = {}) {
    alive();
    const name = providerName(provider);
    return ordered('user', async (call) => {
      const res = await ctx.http.delete(
        ctx.endpoints.get('account.providers.unlink', { p: name }),
        requestOpts(opts)
      );
      return storeProviderChange(
        call,
        res.data,
        (cached) => cached.filter((p) => p !== name),
        'account/providers/unlink'
      );
    });
  }

  // ── consents ──

  /**
   * Consent records of the account (policy version + timestamp). Effects: net
   * `GET /v1/me/consents` · state `account.consents`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<Consent[]>}
   */
  async function getConsents(opts = {}) {
    alive();
    return ordered('consents', async (call) => {
      const res = await ctx.http.get(ctx.endpoints.get('account.consents.get'), requestOpts(opts));
      const consents = asConsents(res.data);
      storeRead(call, () => Object.freeze(consents.slice()), 'account/consents');
      return consents.map((c) => clone(c));
    });
  }

  /** Hand an analytics decision to telemetry (which must never break the call). @param {boolean} granted */
  function telemetryConsent(granted) {
    try {
      ctx.telemetry.setConsent(granted);
    } catch (e) {
      ctx.logger.warn('account: telemetry consent not applied', { error: e });
    }
  }

  /**
   * Record consent decisions: `marketing` / `analytics` / `personalization` on or off, `terms` the
   * accepted policy version. A decision on `analytics` is handed to `telemetry.setConsent`:
   * `analytics: false` stops telemetry at once — before the request, and for good even when the
   * backend fails to record it (withdrawn is withdrawn) — while `analytics: true` turns it on once
   * the backend recorded the grant, unless a later decision was made meanwhile. Effects: net
   * `PUT /v1/me/consents` · state `account.consents` · telemetry consent.
   * @param {{ marketing?: boolean, analytics?: boolean, personalization?: boolean, terms?: string }} input
   * @param {RequestOpts} [opts]
   * @returns {Promise<Consent[]>}
   * @throws {ValidationError} before any request: nothing to record, a flag that is not a boolean or
   *   a blank `terms` version
   */
  async function setConsents(input, opts = {}) {
    alive();
    const i = requireObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {Record<string, boolean|string>} */
    const body = {};
    for (const flag of CONSENT_FLAGS) {
      if (i[flag] === undefined) continue;
      if (typeof i[flag] !== 'boolean') issues.push(issue(flag, 'type', { expected: 'boolean' }));
      else body[flag] = i[flag];
    }
    if (i.terms !== undefined) {
      const version = idOf(i.terms);
      if (!version) issues.push(issue('terms', 'required'));
      else body.terms = version;
    }
    if (issues.length > 0) throw invalid('The consent input is invalid', issues);
    if (Object.keys(body).length === 0) {
      throw invalid('input has nothing to record', [issue('input', 'required')]);
    }
    return ordered('consents', async (call) => {
      if (body.analytics === false) {
        order.claim(call, 'set.analytics');
        telemetryConsent(false);
      }
      const res = await ctx.http.put(
        ctx.endpoints.get('account.consents.set'),
        body,
        requestOpts(opts)
      );
      const consents = asConsents(res.data);
      if (!isCurrent(call.gen)) return consents.map((c) => clone(c));
      // The decision made last stays: the answer of an older call that comes back after the one
      // of a newer call does not flip the records the newer one decided back.
      const decided = Object.keys(body).filter((type) => order.claim(call, `set.${type}`));
      storeWrite(
        call,
        (/** @type {ReadonlyArray<Consent>|null} */ known) =>
          Object.freeze(
            consents.map((c) => {
              const kept = order.superseded(call, `set.${c.type}`) && known;
              return (kept && kept.find((k) => k.type === c.type)) || c;
            })
          ),
        'account/consents'
      );
      // A grant that arrives after the user changed belongs to nobody on this client any more,
      // and one that arrives after a later decision on analytics does not undo that decision.
      if (body.analytics === true && decided.includes('analytics')) {
        const recorded = consents.find((c) => c.type === 'analytics');
        telemetryConsent(recorded ? recorded.granted : true);
      }
      return consents.map((c) => clone(c));
    });
  }

  // ── data portability / deletion ──

  /**
   * Request an export of the account's data (GDPR / DPDP portability). Effects: net
   * `POST /v1/me/export`.
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ requestId: string, eta: DateTime|null }>}
   */
  async function exportData(opts = {}) {
    alive();
    const res = await ctx.http.post(
      ctx.endpoints.get('account.exportData'),
      undefined,
      requestOpts(opts)
    );
    const data = isPlainObject(res.data) ? res.data : {};
    const requestId = idOf(data.requestId) || idOf(data.id);
    if (!requestId) throw malformed('export request');
    return { ...bodyWithout(data, ['id']), requestId, eta: str(data.eta) || null };
  }

  /**
   * Progress of a data export; `url` is the download link once it is ready. Effects: net
   * `GET /v1/me/export/{id}`.
   * @param {string} requestId
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ status: string, url?: string, expiresAt?: DateTime }>}
   * @throws {ValidationError} when `requestId` is empty
   */
  async function exportStatus(requestId, opts = {}) {
    alive();
    const id = requireId(requestId, 'requestId');
    const res = await ctx.http.get(
      ctx.endpoints.get('account.exportStatus', { id }),
      requestOpts(opts)
    );
    const data = isPlainObject(res.data) ? res.data : {};
    const status = str(data.status);
    if (!status) throw malformed('export status');
    return /** @type {{ status: string, url?: string, expiresAt?: DateTime }} */ ({
      ...bodyWithout(data, []),
      status,
    });
  }

  /**
   * Delete the account, confirmed by the password or a verified one‑time challenge, then sign out
   * locally (`auth.logout()`: session, guest identity and the per‑user slices are reset; skipped
   * when the session that asked is no longer the one signed in). Effects: net `POST /v1/me/delete`,
   * then those of `auth.logout()` · emit `auth:logout`.
   * @param {{ password?: string, otpChallenge?: string|{ challengeId: string, code?: string }, reason?: string }} [input]
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} before any request, for a member of the wrong kind
   */
  async function deleteAccount(input = {}, opts = {}) {
    alive();
    const i = optionalObject(input, 'input');
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {Record<string, unknown>} */
    const body = {};
    if (i.password !== undefined && i.password !== null) {
      if (typeof i.password !== 'string' || i.password === '') {
        issues.push(issue('password', 'required'));
      } else body.password = i.password;
    }
    if (i.otpChallenge !== undefined && i.otpChallenge !== null) {
      const challenge = i.otpChallenge;
      if (isPlainObject(challenge)) {
        const challengeId = idOf(challenge.challengeId);
        const hasCode = challenge.code !== undefined && challenge.code !== null;
        const code = hasCode ? codeOf(challenge.code) : undefined;
        if (!challengeId) issues.push(issue('otpChallenge.challengeId', 'required'));
        if (hasCode && !code) issues.push(issue('otpChallenge.code', 'format'));
        body.otpChallenge = code ? { challengeId, code } : { challengeId };
      } else if (idOf(challenge)) body.otpChallenge = idOf(challenge);
      else issues.push(issue('otpChallenge', 'type', { expected: 'string|object' }));
    }
    if (i.reason !== undefined && i.reason !== null) {
      if (typeof i.reason !== 'string')
        issues.push(issue('reason', 'type', { expected: 'string' }));
      else if (i.reason.length > MAX_REASON_LENGTH) {
        issues.push(issue('reason', 'maxLength', { max: MAX_REASON_LENGTH }));
      } else if (i.reason.trim() !== '') body.reason = i.reason.trim();
    }
    if (issues.length > 0) throw invalid('The account deletion input is invalid', issues);
    const who = sessionKey();
    await ctx.http.post(ctx.endpoints.get('account.delete'), body, sealed(requestOpts(opts)));
    // The account is gone: end the local session whatever the caller's `opts` were for — unless
    // it ended meanwhile, or somebody else signed in (whose session is not this call's to end).
    if (sessionKey() === who) await ctx.auth.logout();
  }

  // ── lifecycle ──

  /**
   * Stop the module: drop the session listeners, abort its requests in flight; later calls reject
   * with `AbortError` and no late answer reaches the store. Effects: none besides the aborts.
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    generation += 1;
    offSession();
    offRefreshed();
    for (const tag of [TAG, PUBLIC_TAG]) {
      try {
        ctx.http.abort(tag, 'destroyed');
      } catch {
        // the client may be gone already
      }
    }
  }

  // ── access ──

  /** @param {string} key @returns {boolean} whether the access policy has a rule for `key` itself */
  function hasExplicitRule(key) {
    const policy = typeof ctx.access.policy === 'function' ? ctx.access.policy() : null;
    const rules = policy && isPlainObject(policy.rules) ? policy.rules : {};
    return hasOwn(rules, key);
  }

  /**
   * The password reset is documented guest‑ok (docs/api/09-account.md §1) although the default
   * policy gates `account.*` at `'auth'`: someone who forgot a password cannot sign in. The two
   * functions go through the guard only when the policy has a rule of their own.
   * @template {(...args: any[]) => any} F
   * @param {string} key
   * @param {F} fn
   * @returns {F}
   */
  function open(key, fn) {
    const guarded = ctx.access.guard(key, fn);
    /** @this {unknown} @param {...any} args */
    function opened(...args) {
      return hasExplicitRule(key) ? guarded.apply(this, args) : fn.apply(this, args);
    }
    return /** @type {F} */ (/** @type {unknown} */ (opened));
  }

  const gated = ctx.access.wrap(SLICE, {
    me,
    update,
    changeEmail,
    changePhone,
    verifyChange,
    changePassword,
    preferences: { get: getPreferences, set: setPreferences },
    addresses: {
      list: listAddresses,
      create: createAddress,
      update: updateAddress,
      remove: removeAddress,
      setDefault: setDefaultAddress,
    },
    billingProfiles: {
      list: listBillingProfiles,
      create: createBillingProfile,
      remove: removeBillingProfile,
    },
    notifications: {
      list: listNotifications,
      markRead,
      unreadCount,
      registerPush,
      unregisterPush,
    },
    sessions: { list: listSessions, revoke: revokeSession, revokeOthers: revokeOtherSessions },
    mfa: {
      status: mfaStatus,
      enable: enableMfa,
      confirm: confirmMfa,
      disable: disableMfa,
      recoveryCodes,
    },
    providers: { list: listProviders, link: linkProvider, unlink: unlinkProvider },
    consents: { get: getConsents, set: setConsents },
    exportData,
    exportStatus,
    delete: deleteAccount,
    destroy,
  });

  return {
    ...gated,
    requestPasswordReset: open('account.requestPasswordReset', requestPasswordReset),
    resetPassword: open('account.resetPassword', resetPassword),
  };
}
