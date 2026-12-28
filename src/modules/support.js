/**
 * `support` module of the Wayfarer SDK (docs/api/08-trips.md §2, docs/BACKEND-MAPPING.md §2.10):
 * the customer‑care reads and writes of the OTA backend — the contact options of a market or a
 * booking (phone, opening hours, chat, WhatsApp, e‑mail, callback), support tickets (create with
 * optional file attachments, list by status with cursor paging, read, reply, close), callback
 * requests, the short‑lived token that boots a third‑party chat widget, and `faq`, which delegates
 * to `content.faq`. Every call goes through `ctx.http` with the path of `ctx.endpoints` (tags
 * `support` and `support.tickets`); a new ticket travels as multipart form data through
 * `http.upload` (as the spec asks; JSON only where `FormData` does not exist and nothing is
 * attached), a reply as multipart when files are attached and as JSON otherwise, and the attachment
 * limits (count, size per file, total size, media types; defaults below, overridable through
 * `bootstrap.limits.attachments`) are checked before anything is sent. Whatever belongs to one
 * customer (tickets, callbacks, chat tokens) is requested with `cache: false` and `dedupe: false`,
 * so it never reaches the response cache and is never answered by another user's request in
 * flight; every write carries an `Idempotency-Key` of its own. Tickets seen in any answer are kept
 * in the `support` slice (`{ tickets: { byId, ids, cursor, hasMore, total, loaded, status } }`,
 * memory only, flagged `secret`, dropped when another user signs in): an answer that was overtaken
 * by a newer one (a slow read behind a reply, an older list behind the latest) does not replace
 * what is stored, and `support:ticketUpdated` is emitted after a create, a reply and a close. It
 * must not keep module‑level mutable state, start timers, touch `window` / `document` / storage,
 * call `fetch` itself, cache or log the chat token, persist anything, log through `console`, or
 * throw anything but the classes of `src/errors/index.js`; its one listener (session changes) is
 * released by `destroy()`.
 */

import { AbortError, ApiError, UnsupportedError, ValidationError } from '../errors/index.js';
import { idempotencyKey as derivedKey, uuid } from '../utils/id.js';
import { clone, deepFreeze, isPlainObject } from '../utils/object.js';
import { isPhone } from '../utils/validation.js';

/** @typedef {import('../core/context.js').ModuleContext} ModuleContext */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').DateTime} DateTime */
/** @typedef {import('../types.js').Phone} Phone */
/** @typedef {import('../types.js').Ticket} Ticket */
/** @typedef {import('./content.js').FaqEntry} FaqEntry */

/** @typedef {Ticket['status']} TicketStatus */

/**
 * Ways to reach customer care (`support.contactOptions`).
 * @typedef {Object} ContactOptions
 * @property {string} [phone]  number to call
 * @property {string} [hours]  opening hours, as text of the backend
 * @property {boolean} chat  whether live chat is available (`support.chat.token`)
 * @property {string} [whatsapp]  WhatsApp number
 * @property {string} [email]  support mailbox
 * @property {boolean} callback  whether a callback can be requested (`support.callback.request`)
 */

/**
 * One page of tickets (`support.tickets.list`).
 * @typedef {Object} TicketPage
 * @property {Ticket[]} items
 * @property {string} [cursor]  cursor of the next page
 * @property {number} [total]  total count when the backend knows it
 * @property {boolean} hasMore
 */

/**
 * A scheduled callback (`support.callback.request`).
 * @typedef {Object} CallbackTicket
 * @property {string} id
 * @property {DateTime|null} eta  when the agent is expected to call (`null` when the backend
 *   gave no estimate)
 */

/**
 * Credentials of the chat widget (`support.chat.token`). Never stored by the SDK.
 * @typedef {Object} ChatToken
 * @property {string} token
 * @property {string} provider  chat vendor the token is for (`intercom`, `zendesk`, …)
 * @property {DateTime|null} expiresAt
 */

/**
 * What `support.tickets.create` / `reply` accept as an attachment: a `File` or `Blob`.
 * @typedef {Blob & { name?: string }} Attachment
 */

/**
 * Attachment limits checked before an upload.
 * @typedef {Object} AttachmentLimits
 * @property {number} maxFiles  files per ticket message
 * @property {number} maxFileBytes  size of one file
 * @property {number} maxTotalBytes  size of all files of one message
 * @property {string[]} types  accepted media types (`image/png`, `image/*`, `*` + `/*` for any)
 */

/**
 * The `support` slice (memory only).
 * @typedef {Object} SupportState
 * @property {Readonly<{
 *   byId: Readonly<Record<string, Readonly<Ticket>>>,
 *   ids: readonly string[],
 *   cursor: string|null,
 *   hasMore: boolean,
 *   total: number|null,
 *   loaded: boolean,
 *   status: TicketStatus|null
 * }>} tickets  `byId`: every ticket seen; `ids`: the listed tickets, most recently updated first,
 *   for the `status` filter of the last `tickets.list` (`null` = all); `cursor` / `hasMore` /
 *   `total`: paging of that list; `loaded`: whether a list was fetched for the current user.
 */

/**
 * Payload of `support:ticketUpdated` (the emitter adds `type` and `at`).
 * @typedef {Object} TicketUpdate
 * @property {'created'|'replied'|'closed'} reason
 * @property {string} id  ticket id
 * @property {Ticket} ticket
 */

/**
 * Public API of the module (`client.support`).
 * @typedef {Object} SupportApi
 * @property {(options?: { bookingId?: string, market?: string }, opts?: RequestOpts) => Promise<ContactOptions>} contactOptions
 * @property {{
 *   create: (params: { bookingId?: string, category: string, subject: string, message: string, attachments?: Attachment[] }, opts?: RequestOpts) => Promise<Ticket>,
 *   list: (options?: { status?: TicketStatus, cursor?: string }, opts?: RequestOpts) => Promise<TicketPage>,
 *   get: (id: string, opts?: RequestOpts) => Promise<Ticket>,
 *   reply: (id: string, params: { message: string, attachments?: Attachment[] }, opts?: RequestOpts) => Promise<Ticket>,
 *   close: (id: string, opts?: RequestOpts) => Promise<Ticket>
 * }} tickets
 * @property {{ request: (params: { phone: Phone, preferredTime?: DateTime|Date, bookingId?: string, topic?: string }, opts?: RequestOpts) => Promise<CallbackTicket> }} callback
 * @property {{ token: (options?: { bookingId?: string }, opts?: RequestOpts) => Promise<ChatToken> }} chat
 * @property {(query?: string, opts?: RequestOpts) => Promise<FaqEntry[]>} faq
 * @property {() => void} destroy
 */

const SLICE = 'support';
/** Tag of the requests anyone may make (contact options, callback, chat token). */
const TAG = 'support';
/** Tag of the ticket requests, which belong to the signed‑in user (aborted when the user changes). */
const TICKETS_TAG = 'support.tickets';
const EVENT = 'support:ticketUpdated';

/** @type {readonly TicketStatus[]} */
const TICKET_STATUSES = Object.freeze(['open', 'pending', 'resolved', 'closed']);
const PHONE_TYPES = Object.freeze(['mobile', 'landline', 'fax']);

const MAX_CATEGORY_LENGTH = 64;
const MAX_SUBJECT_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 5000;
const MAX_TOPIC_LENGTH = 200;
const MIB = 1024 * 1024;

/** Limits applied unless `bootstrap.limits.attachments` says otherwise. @type {Readonly<AttachmentLimits>} */
const DEFAULT_ATTACHMENT_LIMITS = deepFreeze({
  maxFiles: 5,
  maxFileBytes: 10 * MIB,
  maxTotalBytes: 25 * MIB,
  types: [
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/heic',
    'application/pdf',
    'text/plain',
  ],
});

/** Media type of a file that came without one, by the extension of its name. */
const EXTENSION_TYPES = Object.freeze({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
  txt: 'text/plain',
});

const MARKET_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;
const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/(\*|[a-z0-9][a-z0-9!#$&^_.+-]*)$/;
/** ISO‑8601 timestamp with a UTC offset (seconds and fraction optional). */
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;
/** What `isPhone` ignores inside a national number. */
const PHONE_SEPARATORS_RE = /[\s().-]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** @type {Readonly<SupportState>} */
const INITIAL = deepFreeze({
  tickets: {
    byId: {},
    ids: [],
    cursor: null,
    hasMore: false,
    total: null,
    loaded: false,
    status: null,
  },
});

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {string|undefined} the trimmed string, `undefined` when blank */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {string|undefined} an id: a non‑blank string or a finite number */
function idOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return str(v);
}

/** @param {unknown} v @returns {boolean} */
function isNil(v) {
  return v === undefined || v === null;
}

/** @param {object} o @param {string} key @returns {boolean} */
function hasOwn(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {unknown} v @returns {v is Attachment} whether `v` is a `Blob` / `File` (feature‑detected) */
function isBlob(v) {
  return typeof Blob !== 'undefined' && v instanceof Blob;
}

/** @param {unknown} v @returns {v is Date} whether `v` is a `Date`, of this realm or another */
function isDate(v) {
  return Object.prototype.toString.call(v) === '[object Date]';
}

/**
 * Whether `text` is an ISO‑8601 timestamp with a UTC offset that names a real instant: a day its
 * month has (`Date.parse` alone rolls 30 February over into March), an hour up to 23, minutes and
 * seconds up to 59, an offset within a day.
 * @param {string} text
 * @returns {boolean}
 */
function isDateTime(text) {
  const m = DATE_TIME_RE.exec(text);
  if (!m) return false;
  const [year, month, day, hour, minute] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return false;
  // day 0 of the next month is the last day of this one
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return false;
  if (m[7] !== undefined && (Number(m[7]) > 23 || Number(m[8]) > 59)) return false;
  return Number.isFinite(Date.parse(text));
}

/**
 * Set `key` on `target` as an own data property; a plain assignment of the key `__proto__` would
 * swap the prototype of `target` instead.
 * @param {object} target @param {string} key @param {unknown} value
 */
function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * @param {Readonly<Record<string, Readonly<Ticket>>>} byId @param {string} id
 * @returns {Readonly<Ticket>|undefined} the stored ticket `id` (own entries only)
 */
function ownTicket(byId, id) {
  return hasOwn(byId, id) ? byId[id] : undefined;
}

/**
 * `byId` with `tickets` put in (a new frozen map; whatever the id, it becomes an own entry).
 * @param {Readonly<Record<string, Readonly<Ticket>>>} byId @param {Readonly<Ticket>[]} tickets
 * @returns {Readonly<Record<string, Readonly<Ticket>>>}
 */
function withTickets(byId, tickets) {
  /** @type {Record<string, Readonly<Ticket>>} */
  const out = {};
  for (const key of Object.keys(byId)) setOwn(out, key, byId[key]);
  for (const ticket of tickets) setOwn(out, ticket.id, ticket);
  return Object.freeze(out);
}

/**
 * Which of two copies of one ticket is the later one: by `updatedAt`, then by the length of the
 * conversation (it only grows).
 * @param {Readonly<Ticket>} a @param {Readonly<Ticket>} b
 * @returns {number} positive when `a` is later, negative when `b` is, `0` when they cannot be told apart
 */
function compareAge(a, b) {
  const at = Date.parse(a.updatedAt);
  const bt = Date.parse(b.updatedAt);
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
  return a.messages.length - b.messages.length;
}

/**
 * @param {Readonly<Ticket>|undefined} a @param {Readonly<Ticket>} b
 * @returns {boolean} whether `a` shows the ticket as `b` does (same update, status and conversation length)
 */
function sameVersion(a, b) {
  return (
    !!a &&
    a.updatedAt === b.updatedAt &&
    a.status === b.status &&
    a.messages.length === b.messages.length
  );
}

/**
 * @param {string} path
 * @param {string} code
 * @param {string} message
 * @param {object} [params]
 * @returns {ValidationIssue}
 */
function issue(path, code, message, params) {
  return params ? { path, code, message, params } : { path, code, message };
}

/**
 * The `ValidationError` for `issues` (the first message is the error message).
 * @param {ValidationIssue[]} issues
 * @returns {ValidationError}
 */
function invalid(issues) {
  return new ValidationError(issues[0].message, { issues });
}

/** The backend answered `2xx` with something that is not the documented shape. @param {string} what */
function malformed(what) {
  return new ApiError(`The support backend returned a malformed ${what}`, {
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
  if (isNil(value)) throw invalid([issue(name, 'required', `${name} is required`)]);
  if (!isPlainObject(value)) throw invalid([issue(name, 'type', `${name} must be an object`)]);
  return value;
}

/**
 * An optional object argument (`undefined` / `null` → `{}`).
 * @param {unknown} value @param {string} name
 * @returns {Record<string, any>}
 * @throws {ValidationError}
 */
function optionalObject(value, name) {
  return isNil(value) ? {} : requireObject(value, name);
}

/**
 * A required id argument.
 * @param {unknown} value @param {string} name
 * @returns {string}
 * @throws {ValidationError}
 */
function requireId(value, name) {
  const id = idOf(value);
  if (!id) {
    throw invalid([
      isNil(value) || value === ''
        ? issue(name, 'required', `${name} is required`)
        : issue(name, 'type', `${name} must be a non-empty string`),
    ]);
  }
  return id;
}

/**
 * The trailing `RequestOpts` of a network function (never mutated).
 * @param {unknown} opts
 * @returns {RequestOpts}
 * @throws {ValidationError}
 */
function optsOf(opts) {
  if (isNil(opts)) return {};
  if (!isPlainObject(opts)) throw invalid([issue('opts', 'type', 'opts must be an object')]);
  const o = /** @type {RequestOpts} */ (opts);
  if (!isNil(o.query) && !isPlainObject(o.query)) {
    throw invalid([issue('opts.query', 'type', 'opts.query must be an object')]);
  }
  return o;
}

/**
 * An optional id member (`bookingId`, `cursor`); reported when it is of the wrong kind.
 * @param {unknown} value @param {string} path @param {ValidationIssue[]} issues
 * @returns {string|undefined}
 */
function optionalId(value, path, issues) {
  if (isNil(value)) return undefined;
  const id = idOf(value);
  if (!id) issues.push(issue(path, 'type', `${path} must be a non-empty string`));
  return id;
}

/**
 * A text member: trimmed, at most `max` characters, no control characters (line breaks and tabs
 * are fine). Reported (and `undefined`) when it is missing while required, or malformed.
 * @param {unknown} value @param {string} path @param {number} max @param {boolean} required
 * @param {ValidationIssue[]} issues
 * @returns {string|undefined}
 */
function textOf(value, path, max, required, issues) {
  if (isNil(value)) {
    if (required) issues.push(issue(path, 'required', `${path} is required`));
    return undefined;
  }
  if (typeof value !== 'string') {
    issues.push(issue(path, 'type', `${path} must be a string`));
    return undefined;
  }
  const text = value.trim();
  if (text === '') {
    if (required) issues.push(issue(path, 'required', `${path} is required`));
    return undefined;
  }
  if (text.length > max) {
    issues.push(
      issue(path, 'maxLength', `${path} must be at most ${max} characters`, {
        max,
        length: text.length,
      })
    );
    return undefined;
  }
  if (CONTROL_CHARS_RE.test(text)) {
    issues.push(issue(path, 'pattern', `${path} must not contain control characters`));
    return undefined;
  }
  return text;
}

/** @param {unknown} v @returns {number|undefined} a positive integer */
function positiveInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
}

/**
 * The limits in force: the defaults, with whatever `bootstrap.limits.attachments` overrides.
 * @param {unknown} given
 * @returns {AttachmentLimits}
 */
function resolveLimits(given) {
  const g = isPlainObject(given) ? given : {};
  const types = Array.isArray(g.types)
    ? g.types
        .map((t) => (typeof t === 'string' ? t.trim().toLowerCase() : ''))
        .filter((t) => t === '*' || t === '*/*' || MEDIA_TYPE_RE.test(t))
    : [];
  return {
    maxFiles: positiveInt(g.maxFiles) ?? DEFAULT_ATTACHMENT_LIMITS.maxFiles,
    maxFileBytes: positiveInt(g.maxFileBytes) ?? DEFAULT_ATTACHMENT_LIMITS.maxFileBytes,
    maxTotalBytes: positiveInt(g.maxTotalBytes) ?? DEFAULT_ATTACHMENT_LIMITS.maxTotalBytes,
    types: types.length > 0 ? types : [...DEFAULT_ATTACHMENT_LIMITS.types],
  };
}

/**
 * The media type of a file: its own (parameters dropped), else the one its extension stands for
 * (also when its own is the catch‑all `application/octet-stream`).
 * @param {Attachment} file
 * @returns {string} `''` when unknown
 */
function mediaTypeOf(file) {
  const own = typeof file.type === 'string' ? file.type.split(';')[0].trim().toLowerCase() : '';
  if (own && own !== 'application/octet-stream') return own;
  const name = typeof file.name === 'string' ? file.name : '';
  const dot = name.lastIndexOf('.');
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return hasOwn(EXTENSION_TYPES, extension) ? EXTENSION_TYPES[extension] : own;
}

/**
 * @param {string} type @param {string[]} allowed
 * @returns {boolean} whether `type` is one of `allowed` (exact, `image/*`, or any)
 */
function typeAllowed(type, allowed) {
  if (allowed.includes('*') || allowed.includes('*/*')) return true;
  if (!type) return false;
  return allowed.some((a) => a === type || (a.endsWith('/*') && type.startsWith(a.slice(0, -1))));
}

/**
 * Check the attachments of a ticket message against the limits.
 * @param {unknown} value  `undefined` / `null` (none) or an array of `File` / `Blob`
 * @param {string} path
 * @param {AttachmentLimits} limits
 * @param {ValidationIssue[]} issues
 * @returns {Attachment[]} the files (meaningful only when nothing was reported)
 */
function attachmentsOf(value, path, limits, issues) {
  if (isNil(value)) return [];
  if (!Array.isArray(value)) {
    issues.push(issue(path, 'type', `${path} must be an array of files`));
    return [];
  }
  if (value.length > limits.maxFiles) {
    issues.push(
      issue(path, 'maxFiles', `At most ${limits.maxFiles} files can be attached`, {
        max: limits.maxFiles,
        count: value.length,
      })
    );
  }
  let total = 0;
  let measurable = true;
  value.forEach((entry, i) => {
    const at = `${path}[${i}]`;
    if (!isBlob(entry)) {
      issues.push(issue(at, 'type', `${at} must be a File or Blob`));
      measurable = false;
      return;
    }
    total += entry.size;
    if (entry.size === 0) {
      issues.push(issue(at, 'fileEmpty', `${at} is an empty file`));
    } else if (entry.size > limits.maxFileBytes) {
      issues.push(
        issue(at, 'fileSize', `${at} is larger than ${limits.maxFileBytes} bytes`, {
          max: limits.maxFileBytes,
          size: entry.size,
        })
      );
    }
    const type = mediaTypeOf(entry);
    if (!typeAllowed(type, limits.types)) {
      issues.push(
        issue(at, 'fileType', `${at} is of a type that cannot be attached`, {
          type,
          allowed: [...limits.types],
        })
      );
    }
  });
  if (measurable && total > limits.maxTotalBytes) {
    issues.push(
      issue(path, 'totalSize', `The attachments are larger than ${limits.maxTotalBytes} bytes`, {
        max: limits.maxTotalBytes,
        size: total,
      })
    );
  }
  return /** @type {Attachment[]} */ (value);
}

/**
 * Multipart body of a ticket message: the text fields, then every file under `attachments`.
 * @param {Record<string, string|undefined>} fields
 * @param {Attachment[]} files
 * @returns {FormData}
 * @throws {UnsupportedError} where `FormData` does not exist
 */
function toForm(fields, files) {
  if (typeof FormData === 'undefined') {
    throw new UnsupportedError('File attachments need FormData in this environment', {
      feature: 'FormData',
    });
  }
  const form = new FormData();
  for (const key of Object.keys(fields)) {
    const value = fields[key];
    if (value !== undefined) form.append(key, value);
  }
  files.forEach((file, i) => {
    form.append('attachments', file, str(file.name) || `attachment-${i + 1}`);
  });
  return form;
}

// ── readers of what the backend answers ──────────────────────────────────────────────────────────

/**
 * @param {unknown} raw
 * @returns {string[]} attachment references: strings, or the `url` / `name` of an object
 */
function toAttachmentRefs(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {string[]} */
  const out = [];
  for (const entry of raw) {
    const ref = isPlainObject(entry) ? str(entry.url) || str(entry.name) : str(entry);
    if (ref) out.push(ref);
  }
  return out;
}

/**
 * @param {unknown} raw @param {number} index
 * @returns {Ticket['messages'][number]|undefined}
 */
function toMessage(raw, index) {
  if (!isPlainObject(raw)) return undefined;
  /** @type {Ticket['messages'][number]} */
  const out = {
    id: idOf(raw.id) || `m${index + 1}`,
    from: raw.from === 'user' ? 'user' : 'agent',
    text: typeof raw.text === 'string' ? raw.text : '',
    at: str(raw.at) || '',
  };
  const attachments = toAttachmentRefs(raw.attachments);
  if (attachments.length > 0) out.attachments = attachments;
  return out;
}

/**
 * A `Ticket` out of a backend record (unknown members dropped), frozen; `undefined` when the
 * record has no id.
 * @param {unknown} raw
 * @returns {Readonly<Ticket>|undefined}
 */
function toTicket(raw) {
  if (!isPlainObject(raw)) return undefined;
  const id = idOf(raw.id);
  if (!id) return undefined;
  const messages = /** @type {Ticket['messages']} */ (
    (Array.isArray(raw.messages) ? raw.messages : []).map(toMessage).filter(Boolean)
  );
  const last = messages.length > 0 ? messages[messages.length - 1].at : '';
  /** @type {Ticket} */
  const out = {
    id,
    subject: str(raw.subject) || '',
    category: str(raw.category) || 'other',
    status: TICKET_STATUSES.includes(raw.status) ? raw.status : 'open',
    messages,
    updatedAt: str(raw.updatedAt) || last,
  };
  const bookingId = idOf(raw.bookingId);
  if (bookingId) out.bookingId = bookingId;
  return deepFreeze(out);
}

/** @param {unknown} raw @returns {Readonly<Ticket>} @throws {ApiError} */
function asTicket(raw) {
  const ticket = toTicket(raw);
  if (!ticket) throw malformed('ticket');
  return ticket;
}

/**
 * One page of tickets out of a response: the rows are `data` (an array) or `data.items` (a ticket
 * listed twice counts once); cursor, `hasMore` and `total` come from the payload, else from the
 * envelope `meta`, and `hasMore` is only ever `true` next to a cursor.
 * @param {{ data?: unknown, meta?: Record<string, unknown> }} res
 * @returns {{ items: Readonly<Ticket>[], cursor: string|null, hasMore: boolean, total: number|null }}
 * @throws {ApiError}
 */
function asTicketPage(res) {
  const data = res.data;
  const rows = Array.isArray(data) ? data : isPlainObject(data) ? data.items : undefined;
  if (!Array.isArray(rows)) throw malformed('ticket list');
  /** @type {Readonly<Ticket>[]} */
  const items = [];
  const seen = new Set();
  for (const row of rows) {
    const ticket = toTicket(row);
    if (!ticket || seen.has(ticket.id)) continue;
    seen.add(ticket.id);
    items.push(ticket);
  }
  const meta = isPlainObject(res.meta) ? res.meta : {};
  const own = isPlainObject(data) ? data : {};
  const pick = (/** @type {string} */ key) => (own[key] !== undefined ? own[key] : meta[key]);
  const cursor = idOf(pick('cursor')) || idOf(pick('nextCursor')) || null;
  const more = pick('hasMore');
  const total = pick('total');
  return {
    items,
    cursor,
    // without a cursor there is no way to ask for more, whatever the backend claims
    hasMore: cursor !== null && more !== false,
    total:
      typeof total === 'number' && Number.isFinite(total) && total >= 0 ? Math.floor(total) : null,
  };
}

/** @param {unknown} data @returns {ContactOptions} @throws {ApiError} */
function asContactOptions(data) {
  if (!isPlainObject(data)) throw malformed('contact options');
  /** @type {ContactOptions} */
  const out = { chat: data.chat === true, callback: data.callback === true };
  for (const key of /** @type {const} */ (['phone', 'hours', 'whatsapp', 'email'])) {
    const value = str(data[key]);
    if (value) out[key] = value;
  }
  return out;
}

/** @param {unknown} data @returns {CallbackTicket} @throws {ApiError} */
function asCallback(data) {
  const id = isPlainObject(data) ? idOf(data.id) : undefined;
  if (!id) throw malformed('callback');
  return { id, eta: str(/** @type {Record<string, unknown>} */ (data).eta) || null };
}

/** @param {unknown} data @returns {ChatToken} @throws {ApiError} */
function asChatToken(data) {
  const token = isPlainObject(data) ? str(data.token) : undefined;
  const provider = isPlainObject(data) ? str(data.provider) : undefined;
  if (!token || !provider) throw malformed('chat token');
  return {
    token,
    provider,
    expiresAt: str(/** @type {Record<string, unknown>} */ (data).expiresAt) || null,
  };
}

// ── module factory ───────────────────────────────────────────────────────────────────────────────

/**
 * Create the `support` module (`client.support`). Registers the `support` slice (memory only,
 * flagged `secret`: a ticket carries what the customer wrote, so it stays out of
 * `store.snapshot()` and devtools payloads) and listens to `auth:login|logout|expired` to drop the
 * tickets of a previous user and abort their requests (the ticket functions check the session
 * again when they are called). Every function is guarded under `support.<fn>`:
 * `support.tickets.*` is `'auth'` in the default policy, the rest `'open'`
 * (docs/api/01-core.md §1.1).
 * Effects: state `support` (initial) · listener on `ctx.events` until `destroy()`.
 * @param {ModuleContext} ctx
 * @returns {SupportApi}
 */
export function createSupportModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL, secret: true });

  let destroyed = false;
  /** Bumped when the signed‑in user changes: an answer of an older generation never reaches the store. */
  let generation = 0;
  /** Counts the writes to the ticket store; a request notes it when it starts. */
  let tick = 0;
  /** Ticket id → `tick` of the write its stored copy came from (to spot an answer that was overtaken). */
  const stamps = new Map();
  /** `tickets.list` calls started, and the one whose first page the cached list came from. */
  let listSeq = 0;
  let listApplied = 0;

  // ── session ──

  /** The signed‑in user's id (`''` when unknown), `null` when nobody is signed in. */
  function sessionKey() {
    const auth = ctx.auth;
    if (!auth || typeof auth.isAuthenticated !== 'function' || !auth.isAuthenticated()) return null;
    const user = typeof auth.getUser === 'function' ? auth.getUser() : null;
    return (user && idOf(user.id)) || '';
  }

  let owner = sessionKey();

  /**
   * Another user (or nobody) may be signed in now: forget the tickets of the previous one and stop
   * their requests. Runs on `auth:login|logout|expired` and at the start of every ticket function,
   * so a call made from a listener that hears of the login before this module does is already made
   * for the new user. On an event, a sign‑out always counts, and so does a login whose user is
   * unknown: it cannot be told from another user's. Without one, a user who merely became known
   * (the session was restored first, the profile arrived later) is the same customer; were it a
   * login after all, its event resets the tickets.
   * @param {{ type?: string }} [event]
   */
  function syncSession(event) {
    if (destroyed) return;
    const type = isPlainObject(event) ? event.type : undefined;
    const next = sessionKey();
    const replaced = type
      ? type === 'auth:logout' || next !== owner || (next === '' && type === 'auth:login')
      : next !== owner && !(owner === '' && next);
    if (!replaced) return;
    owner = next;
    generation += 1;
    stamps.clear();
    listApplied = listSeq;
    try {
      ctx.http.abort(TICKETS_TAG, 'session_changed');
    } catch {
      // nothing in flight to abort
    }
    commit((s) => (s.tickets === INITIAL.tickets ? s : { ...s, tickets: INITIAL.tickets }), {
      action: 'support/session',
    });
  }

  const offSession = ctx.events.on(['auth:login', 'auth:logout', 'auth:expired'], syncSession);

  // ── state ──

  /** @returns {SupportState} the slice, with every member of the expected kind */
  function slice() {
    const s = /** @type {any} */ (ctx.store.get(SLICE));
    const t = isPlainObject(s) && isPlainObject(s.tickets) ? s.tickets : null;
    if (!t) return INITIAL;
    if (t === INITIAL.tickets) return /** @type {SupportState} */ (s);
    return {
      tickets: {
        byId: isPlainObject(t.byId) ? t.byId : INITIAL.tickets.byId,
        ids: Array.isArray(t.ids) ? t.ids : INITIAL.tickets.ids,
        cursor: idOf(t.cursor) || null,
        hasMore: t.hasMore === true,
        total: typeof t.total === 'number' ? t.total : null,
        loaded: t.loaded === true,
        status: TICKET_STATUSES.includes(t.status) ? t.status : null,
      },
    };
  }

  /**
   * @param {(s: SupportState) => SupportState} updater
   * @param {{ action: string }} meta
   */
  function commit(updater, meta) {
    if (destroyed) return;
    ctx.store.set(
      SLICE,
      (/** @type {unknown} */ prev) => {
        const s = slice();
        const next = updater(s);
        // An updater that changes nothing hands back what it got: keep the stored object as it is.
        return next === s ? prev : next;
      },
      meta
    );
  }

  /** @param {number} gen @returns {boolean} whether an answer started at `gen` may still be stored */
  function isCurrent(gen) {
    return !destroyed && gen === generation;
  }

  /**
   * Whether an answer may replace the stored copy of its ticket. It always may, unless another
   * answer about the same ticket was stored while its request was on its way (`began` is the
   * `tick` the request started at): then the two are told apart by what they carry — a read gives
   * way unless it is strictly later (it may have been taken before the write that overtook it),
   * the answer of a write gives way only to a strictly later copy.
   * @param {Readonly<Ticket>|undefined} stored @param {Readonly<Ticket>} ticket
   * @param {number} began @param {boolean} write
   * @returns {boolean}
   */
  function admits(stored, ticket, began, write) {
    if (!stored || (stamps.get(ticket.id) || 0) <= began) return true;
    const order = compareAge(ticket, stored);
    return write ? order >= 0 : order > 0;
  }

  /**
   * Store one ticket, unless a later copy overtook it (see `admits`), and keep a loaded list in
   * step: the ticket leaves the list once its status no longer matches the filter; one that was
   * just created, or that a reply or a close changed (`how: 'changed'`; closing a closed ticket
   * changes nothing), moves to the top, since the list is ordered by last update, and `total`
   * follows when the ticket is new to the list or left it. Whether a ticket that is not among the
   * loaded pages was counted already is known for a complete list (it was not) and for an
   * unfiltered one (every existing ticket is); for a filtered list with pages still to come, the
   * status of the stored copy decides.
   * @param {Readonly<Ticket>} ticket @param {string} action
   * @param {'read'|'created'|'changed'} how @param {number} began
   */
  function putTicket(ticket, action, how, began) {
    if (destroyed) return;
    const prev = ownTicket(slice().tickets.byId, ticket.id);
    if (!admits(prev, ticket, began, how !== 'read')) return;
    tick += 1;
    stamps.set(ticket.id, tick);
    commit(
      (s) => {
        const t = s.tickets;
        const byId = withTickets(t.byId, [ticket]);
        let ids = t.ids;
        let total = t.total;
        if (t.loaded) {
          const listed = ids.includes(ticket.id);
          const matches = t.status === null || t.status === ticket.status;
          if (listed && !matches) {
            ids = Object.freeze(ids.filter((id) => id !== ticket.id));
            if (total !== null) total = Math.max(0, total - 1);
          } else if (how === 'created' || (how === 'changed' && !sameVersion(prev, ticket))) {
            let counted = listed;
            if (!listed && how !== 'created' && t.hasMore) {
              counted = t.status === null || (!!prev && prev.status === t.status);
            }
            if (total !== null && counted !== matches) {
              total = Math.max(0, total + (matches ? 1 : -1));
            }
            if (matches && ids[0] !== ticket.id) {
              ids = Object.freeze([ticket.id, ...ids.filter((id) => id !== ticket.id)]);
            }
          }
        }
        return { ...s, tickets: Object.freeze({ ...t, byId, ids, total }) };
      },
      { action }
    );
  }

  /**
   * A write was applied that the store could not be told about (its answer was unusable, the
   * ticket could not be read back): the cached list is marked not loaded, so the next
   * `tickets.list` fetches what is missing. Skipped when the user changed meanwhile.
   * @param {number} gen
   */
  function markUnread(gen) {
    if (!isCurrent(gen)) return;
    commit(
      (s) =>
        s.tickets.loaded ? { ...s, tickets: Object.freeze({ ...s.tickets, loaded: false }) } : s,
      { action: 'support/tickets/unread' }
    );
  }

  /**
   * Store a ticket that changed and announce it (with the stored copy, should a later one have
   * overtaken this answer); skipped when the user changed meanwhile.
   * @param {Readonly<Ticket>} ticket @param {number} gen @param {number} began
   * @param {TicketUpdate['reason']} reason
   */
  function settle(ticket, gen, began, reason) {
    if (!isCurrent(gen)) return;
    putTicket(
      ticket,
      `support/tickets/${reason}`,
      reason === 'created' ? 'created' : 'changed',
      began
    );
    const stored = ownTicket(slice().tickets.byId, ticket.id) || ticket;
    /** @type {TicketUpdate} */
    const payload = { reason, id: ticket.id, ticket: clone(stored) };
    ctx.events.emit(EVENT, payload);
  }

  // ── plumbing ──

  /** @throws {AbortError} once the module is destroyed */
  function alive() {
    if (destroyed) {
      throw new AbortError('The support module was destroyed', { reason: 'destroyed' });
    }
  }

  /**
   * Options of one request: the tag, then the caller's `RequestOpts`, then what the call fixes.
   * @param {string} tag @param {RequestOpts} opts @param {Record<string, unknown>} [extra]
   * @returns {Record<string, unknown>}
   */
  function requestOpts(tag, opts, extra) {
    return { tag, ...opts, ...(extra || {}) };
  }

  /**
   * Options of a request about one customer (tickets, callbacks, chat tokens), whatever the caller
   * asked for: never written to or answered from the response cache of `http` — it is keyed by
   * method and URL, not by user, and backed by storage — and never joined to an identical request
   * in flight, which may be another user's.
   * @param {string} tag @param {RequestOpts} opts @param {Record<string, unknown>} [extra]
   * @returns {Record<string, unknown>}
   */
  function privateOpts(tag, opts, extra) {
    return requestOpts(tag, opts, { ...(extra || {}), cache: false, dedupe: false });
  }

  /**
   * Options of a `POST` that changes something: private (see `privateOpts`), with an
   * `Idempotency-Key` of its own for this call (unless the caller brought one), so the retry
   * policy of `http` may repeat it after a network failure without the backend applying it twice
   * (CONTRIBUTING §4). The key is never derived from the request: two calls are two intents, and a
   * backend that remembers keys would answer the second with the stored result of the first.
   * @param {string} tag @param {RequestOpts} opts @param {Record<string, unknown>} [extra]
   * @returns {Record<string, unknown>}
   */
  function onceOpts(tag, opts, extra) {
    return privateOpts(tag, opts, {
      idempotencyKey: isNil(opts.idempotencyKey) ? `support-${uuid()}` : opts.idempotencyKey,
      ...(extra || {}),
    });
  }

  /** @param {RequestOpts} opts @param {Record<string, unknown>} own @returns {Record<string, unknown>} */
  function queryOf(opts, own) {
    /** @type {Record<string, unknown>} */
    const query = { ...(isPlainObject(opts.query) ? opts.query : {}) };
    for (const key of Object.keys(own)) if (own[key] !== undefined) query[key] = own[key];
    return query;
  }

  /** @returns {AttachmentLimits} the limits of the backend, when the bootstrap named them */
  function attachmentLimits() {
    const bootstrap = /** @type {any} */ (ctx.store.get('bootstrap'));
    const limits =
      isPlainObject(bootstrap) && isPlainObject(bootstrap.limits) ? bootstrap.limits : {};
    return resolveLimits(limits.attachments);
  }

  /**
   * Send a ticket message. Multipart through `http.upload` when files are attached or `multipart`
   * is asked for (and `FormData` exists), JSON otherwise. `http` cannot derive an idempotency key
   * from form data, so `opts.idempotencyKey: true` is resolved here, from the fields and the
   * name, size and type of every file.
   * @param {string} path @param {Record<string, string|undefined>} fields
   * @param {Attachment[]} files @param {RequestOpts} opts @param {boolean} multipart
   */
  function send(path, fields, files, opts, multipart) {
    /** @type {Record<string, string>} */
    const body = {};
    for (const key of Object.keys(fields)) {
      const value = fields[key];
      if (value !== undefined) body[key] = value;
    }
    if (files.length === 0 && !(multipart && typeof FormData !== 'undefined')) {
      return ctx.http.post(path, body, onceOpts(TICKETS_TAG, opts));
    }
    const form = toForm(body, files);
    const key =
      opts.idempotencyKey === true
        ? derivedKey(`support:${path}`, {
            ...body,
            attachments: files.map((f) => [str(f.name) || '', f.size, mediaTypeOf(f)]),
          })
        : undefined;
    return ctx.http.upload(
      path,
      form,
      onceOpts(TICKETS_TAG, opts, key ? { idempotencyKey: key } : undefined)
    );
  }

  /**
   * The ticket out of the answer to a write about ticket `id`; read back (same signal, timeout,
   * headers and tag) when the backend answered with something else (the new message, nothing).
   * The write was applied by then: should the ticket not be readable, the cached list is marked
   * not loaded (the next `tickets.list` fetches what the store could not be given) and the
   * failure is passed on. Nothing is read back once the module is destroyed or the user changed.
   * @param {unknown} data @param {string} id @param {RequestOpts} opts @param {number} gen
   * @returns {Promise<Readonly<Ticket>>}
   * @throws {AbortError} when the module was destroyed or the session changed meanwhile
   */
  async function ticketFrom(data, id, opts, gen) {
    const ticket = toTicket(data);
    if (ticket && ticket.id === id) return ticket;
    alive();
    if (!isCurrent(gen)) {
      throw new AbortError('The session changed before the ticket was read back', {
        reason: 'session_changed',
      });
    }
    // what the caller meant for the write does not belong on the read
    const { idempotencyKey: _key, query: _query, ...rest } = opts;
    try {
      const res = await ctx.http.get(
        ctx.endpoints.get('support.tickets.get', { id }),
        privateOpts(TICKETS_TAG, rest)
      );
      return asTicket(res.data);
    } catch (e) {
      markUnread(gen);
      throw e;
    }
  }

  // ── contact options ──

  /**
   * How to reach customer care: for the client's market (sent as `X-Market`), another `market`,
   * or the options that apply to one booking. Effects: net `GET /v1/support/contact-options`.
   * @param {{ bookingId?: string, market?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<ContactOptions>}
   * @throws {ValidationError} for a malformed booking id or market
   */
  async function contactOptions(options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const bookingId = optionalId(o.bookingId, 'options.bookingId', issues);
    /** @type {string|undefined} */
    let market;
    if (!isNil(o.market)) {
      market = str(o.market);
      if (!market || !MARKET_RE.test(market)) {
        issues.push(issue('options.market', 'pattern', 'options.market must be a market code'));
      }
    }
    if (issues.length > 0) throw invalid(issues);
    const r = optsOf(opts);
    const res = await ctx.http.get(
      ctx.endpoints.get('support.contactOptions'),
      requestOpts(TAG, r, { query: queryOf(r, { bookingId, market }) })
    );
    return asContactOptions(res.data);
  }

  // ── tickets ──

  /**
   * Open a support ticket. The request is multipart form data (fields `category`, `subject`,
   * `message`, `bookingId`, files under `attachments`); only where `FormData` does not exist is a
   * ticket without attachments sent as JSON. The attachment limits are checked first. Effects: net
   * `POST /v1/support/tickets` (multipart) · state `support.tickets` · emit `support:ticketUpdated`.
   * @param {{ bookingId?: string, category: string, subject: string, message: string, attachments?: Attachment[] }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<Ticket>}
   * @throws {ValidationError} for a missing / over‑long field or attachments beyond the limits
   * @throws {UnsupportedError} for attachments where `FormData` does not exist
   * @throws {ApiError} `INVALID_RESPONSE` when the backend accepted the ticket without answering it
   */
  async function createTicket(params, opts = {}) {
    alive();
    syncSession();
    const p = requireObject(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const category = textOf(p.category, 'category', MAX_CATEGORY_LENGTH, true, issues);
    const subject = textOf(p.subject, 'subject', MAX_SUBJECT_LENGTH, true, issues);
    const message = textOf(p.message, 'message', MAX_MESSAGE_LENGTH, true, issues);
    const bookingId = optionalId(p.bookingId, 'bookingId', issues);
    const files = attachmentsOf(p.attachments, 'attachments', attachmentLimits(), issues);
    if (issues.length > 0) throw invalid(issues);
    const r = optsOf(opts);
    const gen = generation;
    const began = tick;
    const res = await send(
      ctx.endpoints.get('support.tickets.create'),
      { category, subject, message, bookingId },
      files,
      r,
      true
    );
    const ticket = toTicket(res.data);
    if (!ticket) {
      // the backend took the ticket (2xx) without showing it: the cached list is behind
      markUnread(gen);
      throw malformed('ticket');
    }
    settle(ticket, gen, began, 'created');
    return clone(ticket);
  }

  /**
   * One page of the customer's tickets, most recently updated first. Without `cursor` the page
   * replaces the cached list — unless a `tickets.list` that was started later has been answered
   * already, in which case only the tickets are remembered; with the cursor the cached list
   * stopped at (same `status`) the page is appended, with any other cursor the cached list is
   * left alone. Effects: net `GET /v1/support/tickets` · state `support.tickets`.
   * @param {{ status?: TicketStatus, cursor?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<TicketPage>}
   * @throws {ValidationError} for an unknown status or a malformed cursor
   */
  async function listTickets(options = {}, opts = {}) {
    alive();
    syncSession();
    const o = optionalObject(options, 'options');
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {TicketStatus|null} */
    let status = null;
    if (!isNil(o.status)) {
      if (TICKET_STATUSES.includes(o.status)) status = o.status;
      else {
        issues.push(
          issue(
            'options.status',
            'enum',
            `options.status must be one of ${TICKET_STATUSES.join(', ')}`,
            {
              values: [...TICKET_STATUSES],
            }
          )
        );
      }
    }
    const cursor = optionalId(o.cursor, 'options.cursor', issues);
    if (issues.length > 0) throw invalid(issues);
    const r = optsOf(opts);
    const gen = generation;
    const began = tick;
    listSeq += 1;
    const seq = listSeq;
    const res = await ctx.http.get(
      ctx.endpoints.get('support.tickets.list'),
      privateOpts(TICKETS_TAG, r, { query: queryOf(r, { status: status ?? undefined, cursor }) })
    );
    const page = asTicketPage(res);
    if (isCurrent(gen)) {
      const known = slice().tickets;
      // a copy that was stored while this page was on its way stays, unless the page has a later one
      const admitted = page.items.filter((t) =>
        admits(ownTicket(known.byId, t.id), t, began, false)
      );
      if (admitted.length > 0) tick += 1;
      for (const t of admitted) stamps.set(t.id, tick);
      const replaces = !cursor && seq >= listApplied;
      if (replaces) listApplied = seq;
      commit(
        (s) => {
          const before = s.tickets;
          const byId = withTickets(before.byId, admitted);
          const appends =
            Boolean(cursor) &&
            before.loaded &&
            before.status === status &&
            before.cursor === cursor;
          if (!replaces && !appends) {
            return admitted.length > 0 ? { ...s, tickets: Object.freeze({ ...before, byId }) } : s;
          }
          // a ticket whose stored copy has left the filter since is not listed
          const fits = (/** @type {string} */ id) => status === null || byId[id].status === status;
          const listed = new Set(appends ? before.ids : []);
          const ids = appends ? [...before.ids] : [];
          for (const t of page.items) {
            if (listed.has(t.id) || !fits(t.id)) continue;
            listed.add(t.id);
            ids.push(t.id);
          }
          return {
            ...s,
            tickets: Object.freeze({
              byId,
              ids: Object.freeze(ids),
              cursor: page.cursor,
              hasMore: page.hasMore,
              total: page.total === null && appends ? before.total : page.total,
              loaded: true,
              status,
            }),
          };
        },
        { action: 'support/tickets/list' }
      );
    }
    /** @type {TicketPage} */
    const out = { items: page.items.map((t) => clone(t)), hasMore: page.hasMore };
    if (page.cursor !== null) out.cursor = page.cursor;
    if (page.total !== null) out.total = page.total;
    return out;
  }

  /**
   * One ticket with its whole conversation, always read from the backend (an agent may have
   * answered). Effects: net `GET /v1/support/tickets/{id}` · state `support.tickets.byId`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<Ticket>}
   * @throws {ValidationError} when `id` is empty
   */
  async function getTicket(id, opts = {}) {
    alive();
    syncSession();
    const key = requireId(id, 'id');
    const r = optsOf(opts);
    const gen = generation;
    const began = tick;
    const res = await ctx.http.get(
      ctx.endpoints.get('support.tickets.get', { id: key }),
      privateOpts(TICKETS_TAG, r)
    );
    const ticket = asTicket(res.data);
    if (isCurrent(gen)) putTicket(ticket, 'support/tickets/get', 'read', began);
    return clone(ticket);
  }

  /**
   * Add a message of the customer to a ticket (multipart with `attachments`, else JSON); resolves
   * with the updated ticket. Effects: net `POST /v1/support/tickets/{id}/messages` · state
   * `support.tickets` · emit `support:ticketUpdated`.
   * @param {string} id
   * @param {{ message: string, attachments?: Attachment[] }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<Ticket>}
   * @throws {ValidationError} for an empty id / message or attachments beyond the limits
   * @throws {UnsupportedError} for attachments where `FormData` does not exist
   */
  async function replyTicket(id, params, opts = {}) {
    alive();
    syncSession();
    const key = requireId(id, 'id');
    const p = requireObject(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const message = textOf(p.message, 'message', MAX_MESSAGE_LENGTH, true, issues);
    const files = attachmentsOf(p.attachments, 'attachments', attachmentLimits(), issues);
    if (issues.length > 0) throw invalid(issues);
    const r = optsOf(opts);
    const gen = generation;
    const began = tick;
    const res = await send(
      ctx.endpoints.get('support.tickets.reply', { id: key }),
      { message },
      files,
      r,
      false
    );
    const ticket = await ticketFrom(res.data, key, r, gen);
    settle(ticket, gen, began, 'replied');
    return clone(ticket);
  }

  /**
   * Close a ticket (closing a closed one is not an error). Effects: net
   * `POST /v1/support/tickets/{id}/close` · state `support.tickets` · emit `support:ticketUpdated`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<Ticket>}
   * @throws {ValidationError} when `id` is empty
   */
  async function closeTicket(id, opts = {}) {
    alive();
    syncSession();
    const key = requireId(id, 'id');
    const r = optsOf(opts);
    const gen = generation;
    const began = tick;
    const res = await ctx.http.post(
      ctx.endpoints.get('support.tickets.close', { id: key }),
      undefined,
      onceOpts(TICKETS_TAG, r)
    );
    const ticket = await ticketFrom(res.data, key, r, gen);
    settle(ticket, gen, began, 'closed');
    return clone(ticket);
  }

  // ── callback ──

  /**
   * Ask an agent to call back. `preferredTime` is an ISO‑8601 timestamp with a UTC offset (sent as
   * written, so the offset the customer meant survives) or a `Date`, in the future; without it the
   * backend picks the next free slot. Effects: net `POST /v1/support/callbacks`.
   * @param {{ phone: Phone, preferredTime?: DateTime|Date, bookingId?: string, topic?: string }} params
   * @param {RequestOpts} [opts]
   * @returns {Promise<CallbackTicket>}
   * @throws {ValidationError} for a missing / invalid phone, a past or malformed time, a bad topic
   */
  async function requestCallback(params, opts = {}) {
    alive();
    const p = requireObject(params, 'params');
    /** @type {ValidationIssue[]} */
    const issues = [];
    /** @type {Record<string, unknown>} */
    const body = {};

    if (isNil(p.phone)) {
      issues.push(issue('phone', 'required', 'phone is required'));
    } else if (!isPlainObject(p.phone)) {
      issues.push(issue('phone', 'type', 'phone must be an object { countryCode, number }'));
    } else if (!isPhone(/** @type {Phone} */ (p.phone))) {
      issues.push(issue('phone', 'phone', 'phone must be a valid phone number'));
    } else {
      /** @type {Phone} */
      const phone = {
        countryCode: String(p.phone.countryCode).trim(),
        number: String(p.phone.number).replace(PHONE_SEPARATORS_RE, ''),
      };
      if (!isNil(p.phone.type)) {
        if (PHONE_TYPES.includes(p.phone.type)) phone.type = p.phone.type;
        else {
          issues.push(
            issue('phone.type', 'enum', `phone.type must be one of ${PHONE_TYPES.join(', ')}`, {
              values: [...PHONE_TYPES],
            })
          );
        }
      }
      body.phone = phone;
    }

    if (!isNil(p.preferredTime)) {
      const given = p.preferredTime;
      /** @type {string|undefined} */
      let at;
      if (isDate(given)) {
        if (Number.isFinite(given.getTime())) at = given.toISOString();
      } else if (typeof given === 'string' && isDateTime(given.trim())) {
        at = given.trim();
      }
      if (!at) {
        issues.push(
          issue(
            'preferredTime',
            'date',
            'preferredTime must be an ISO-8601 timestamp with a UTC offset'
          )
        );
      } else if (Date.parse(at) <= ctx.now()) {
        issues.push(issue('preferredTime', 'future', 'preferredTime must be in the future'));
      } else {
        body.preferredTime = at;
      }
    }

    const bookingId = optionalId(p.bookingId, 'bookingId', issues);
    if (bookingId) body.bookingId = bookingId;
    const topic = textOf(p.topic, 'topic', MAX_TOPIC_LENGTH, false, issues);
    if (topic) body.topic = topic;
    if (issues.length > 0) throw invalid(issues);

    const r = optsOf(opts);
    const res = await ctx.http.post(
      ctx.endpoints.get('support.callback.request'),
      body,
      onceOpts(TAG, r)
    );
    return asCallback(res.data);
  }

  // ── chat ──

  /**
   * A short‑lived token to boot the third‑party chat widget with the caller's context (and a
   * booking's, when given). Minted on every call; never cached, stored or logged by the SDK.
   * Effects: net `POST /v1/support/chat/token`.
   * @param {{ bookingId?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<ChatToken>}
   * @throws {ValidationError} for a malformed booking id
   */
  async function chatToken(options = {}, opts = {}) {
    alive();
    const o = optionalObject(options, 'options');
    /** @type {ValidationIssue[]} */
    const issues = [];
    const bookingId = optionalId(o.bookingId, 'options.bookingId', issues);
    if (issues.length > 0) throw invalid(issues);
    const r = optsOf(opts);
    const res = await ctx.http.post(
      ctx.endpoints.get('support.chat.token'),
      bookingId ? { bookingId } : {},
      onceOpts(TAG, r)
    );
    return asChatToken(res.data);
  }

  // ── faq ──

  /**
   * Search the help centre: delegates to `content.faq({ query })` (every entry without a query).
   * Effects: those of `content.faq` (net `GET /v1/content/faq`).
   * @param {string} [query]
   * @param {RequestOpts} [opts]
   * @returns {Promise<FaqEntry[]>}
   * @throws {ValidationError} when `query` is not a string
   * @throws {UnsupportedError} when the client has no `content` module
   */
  async function faq(query, opts = {}) {
    alive();
    if (!isNil(query) && typeof query !== 'string') {
      throw invalid([issue('query', 'type', 'query must be a string')]);
    }
    const content = ctx.modules ? ctx.modules.content : undefined;
    if (!content || typeof content.faq !== 'function') {
      throw new UnsupportedError('support.faq needs the content module', {
        feature: 'content.faq',
      });
    }
    return content.faq(typeof query === 'string' ? { query } : {}, opts);
  }

  // ── lifecycle ──

  /**
   * Stop the module: the session listener is removed, requests still in flight are aborted (their
   * callers reject with `AbortError{reason:'destroyed'}`) and a late answer no longer writes the
   * store or emits. The module owns no timer. Idempotent.
   * Effects: net abort tags `support`, `support.tickets`.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stamps.clear();
    if (typeof offSession === 'function') offSession();
    for (const tag of [TAG, TICKETS_TAG]) {
      try {
        ctx.http.abort(
          tag,
          new AbortError('The support module was destroyed', { reason: 'destroyed' })
        );
      } catch {
        // the client may be gone already
      }
    }
  }

  /** @type {SupportApi} */
  const api = {
    contactOptions,
    tickets: {
      create: createTicket,
      list: listTickets,
      get: getTicket,
      reply: replyTicket,
      close: closeTicket,
    },
    callback: { request: requestCallback },
    chat: { token: chatToken },
    faq,
    destroy,
  };
  return ctx.access.wrap('support', api);
}
