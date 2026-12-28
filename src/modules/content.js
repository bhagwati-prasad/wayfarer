/**
 * `content` module of the Wayfarer SDK (docs/api/04-reference-data.md §2, docs/BACKEND-MAPPING.md
 * §2.10): the CMS reads of the OTA backend — promotional banners per slot, fare deals, bank / coupon
 * offer cards, FAQ, versioned legal policies, static pages, destination guides, travel requirements
 * (visa / transit / health / documents), airline policies, airport information and service
 * announcements — plus `invalidate`. Every read is a GET through `ctx.http` (tag `content`; the
 * in‑flight dedupe of the client is used only where sharing a request cannot answer a read wrongly:
 * not across scopes, not past an invalidation, not for a read carrying the caller's `signal`) whose
 * answer is converted to the documented shape (unknown members dropped, money kept as decimal
 * strings). `banners`, `deals` and `policy` are kept in the `content` slice
 * (`{ cache: { [key]: { data, expiresAt } } }`, memory only) for the lifetime the server grants
 * (`Cache-Control: max-age`, less `Age`; one hour when it says nothing; never when it says
 * `no-store` / `no-cache` / `max-age=0`); `airlinePolicies` uses the storage‑backed response cache
 * of `http` (one hour, unless the server grants less); the other reads are fresh unless the caller
 * passes `opts.cache`. Logical keys are `<name>[:<id>]:<locale>[:<market>][:<currency>][:<query>]`,
 * and the locale / market / currency a key names are the ones the request is sent with (pinned as
 * `Accept-Language` / `X-Market` / `X-Currency` when they come from `prefs`; a caller's own header
 * wins and is what the key names), so an answer is never kept or served in another language, market
 * or currency — not even when the prefs change while the request is on its way. `invalidate(key?)`
 * drops everything, one function (`'policy'`) or one record (`'policy:terms'`); a read it overtakes
 * still answers its caller but is not kept, and neither is an answer that arrives after the one of
 * a later read of the same record. It must not keep module‑level mutable state (the reads in flight
 * are tracked per instance), start timers or listeners, touch `window` / `document` / storage
 * directly, call `fetch` itself, emit events of its own (the store emits `state:change`), log
 * through `console`, do float arithmetic on money, convert a timestamp to another zone, or throw
 * anything but the classes of `src/errors/index.js`.
 */

import { AbortError, NotFoundError, ValidationError } from '../errors/index.js';
import { money } from '../utils/money.js';
import { clone, deepEqual, deepFreeze, isPlainObject, stableStringify } from '../utils/object.js';
import { isIata } from '../utils/validation.js';

/** @typedef {import('../core/context.js').ModuleContext} ModuleContext */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').IATA} IATA */
/** @typedef {import('../types.js').DateStr} DateStr */
/** @typedef {import('../types.js').DateTime} DateTime */
/** @typedef {import('../types.js').Money} Money */
/** @typedef {import('../types.js').Place} Place */
/** @typedef {import('../types.js').TripType} TripType */
/** @typedef {import('../types.js').CabinClass} CabinClass */

/**
 * A CMS promotional banner (`content.banners`).
 * @typedef {Object} Banner
 * @property {string} id
 * @property {string} slot  slot it is booked in (`home_hero`, `results_sidebar`, `checkout`, …)
 * @property {string} title  headline (`''` for an image‑only banner)
 * @property {string} [subtitle]
 * @property {string} [imageUrl]
 * @property {string} [imageAlt]
 * @property {{ label: string, url: string }} [cta]  call to action
 * @property {string} [theme]  visual variant chosen by the CMS
 * @property {number} [priority]  position within the slot (lower first)
 * @property {DateTime} [startsAt]
 * @property {DateTime} [endsAt]
 */

/**
 * A fare deal / sale route (`content.deals`). `origin` / `destination` are full places when the
 * CMS sends them, else partial ones (`{ code, type }`, to hydrate with `places.getMany`).
 * @typedef {Object} Deal
 * @property {string} id
 * @property {string} [title]
 * @property {Place} origin
 * @property {Place} destination
 * @property {Money} price  lowest price found for the dates below
 * @property {Money} [originalPrice]  price before the sale
 * @property {DateStr} [departureDate]
 * @property {DateStr} [returnDate]
 * @property {TripType} [tripType]
 * @property {CabinClass} [cabin]
 * @property {string} [airline]  IATA airline code
 * @property {string} [theme]  `beach`, `weekend`, `sale`, …
 * @property {string} [imageUrl]
 * @property {DateTime} [bookBy]  end of the sale
 */

/**
 * A bank / coupon offer card (`content.offers`).
 * @typedef {Object} PromoOffer
 * @property {string} id
 * @property {string} title
 * @property {string} [description]
 * @property {'bank'|'coupon'|'wallet'|'other'} type
 * @property {string} [code]  coupon code to enter (`itinerary.applyPromo`)
 * @property {string} [issuer]  bank / wallet behind the offer
 * @property {string[]} [paymentMethods]  payment method types the offer applies to
 * @property {('home'|'results'|'checkout')[]} [pages]  pages the card is meant for
 * @property {{ percent?: number, amount?: Money, max?: Money }} [discount]
 * @property {Money} [minSpend]
 * @property {DateTime} [validFrom]
 * @property {DateTime} [validUntil]
 * @property {string[]} terms  terms and conditions, one sentence per entry
 * @property {string} [termsUrl]
 * @property {string} [imageUrl]
 */

/**
 * One FAQ entry (`content.faq`, `support.faq`).
 * @typedef {Object} FaqEntry
 * @property {string} id
 * @property {string} question
 * @property {string} answer  HTML
 * @property {string} [category]
 * @property {string[]} [tags]
 * @property {DateTime} [updatedAt]
 */

/**
 * A versioned legal text (`content.policy`); `version` is what consent capture records.
 * @typedef {Object} PolicyDocument
 * @property {string} version
 * @property {string} title
 * @property {string} html
 * @property {DateTime|null} updatedAt
 */

/**
 * A static CMS page (`content.page`).
 * @typedef {Object} ContentPage
 * @property {string} title
 * @property {string} html
 * @property {{ title?: string, description?: string, canonicalUrl?: string, imageUrl?: string, noindex?: boolean }} seo
 */

/**
 * A destination guide (`content.destination`).
 * @typedef {Object} DestinationGuide
 * @property {IATA} code
 * @property {string} name
 * @property {string} [country]
 * @property {string} [countryCode]  ISO‑3166 alpha‑2
 * @property {string} [summary]
 * @property {string} [html]
 * @property {string} [imageUrl]
 * @property {string[]} [gallery]  further image URLs
 * @property {string} [bestTimeToVisit]
 * @property {string} [currency]  ISO‑4217 code used at the destination
 * @property {string[]} [languages]
 * @property {string} [tz]  IANA time zone
 * @property {{ title: string, description?: string, imageUrl?: string }[]} [highlights]
 * @property {{ month: number, highC?: number, lowC?: number, rainMm?: number }[]} [climate]
 * @property {IATA[]} [airports]
 * @property {string[]} [tips]
 * @property {DateTime} [updatedAt]
 */

/**
 * Entry rules for one itinerary (`content.travelRequirements`).
 * @typedef {Object} TravelRequirements
 * @property {IATA} origin
 * @property {IATA} destination
 * @property {string} nationality  ISO‑3166 alpha‑2
 * @property {string} [destinationCountry]  ISO‑3166 alpha‑2
 * @property {{ type: 'not_required'|'visa_on_arrival'|'e_visa'|'visa_required'|'unknown', required: boolean, maxStayDays?: number, description?: string, applyUrl?: string }} visa
 * @property {{ country: string, visaRequired: boolean, description?: string }[]} transit  one per transit country
 * @property {{ type: string, title: string, required: boolean, description?: string }[]} health  vaccinations, tests, forms
 * @property {{ type: string, title: string, required: boolean, minValidityMonths?: number, description?: string }[]} documents
 * @property {string} [summary]
 * @property {string} [disclaimer]
 * @property {string} [source]
 * @property {DateTime} [updatedAt]
 */

/**
 * One section of an airline's policies.
 * @typedef {Object} AirlinePolicySection
 * @property {string} [summary]
 * @property {string} [html]
 * @property {string} [url]  the airline's own page
 */

/**
 * Policies of an airline (`content.airlinePolicies`); a section the CMS does not have is `null`.
 * @typedef {Object} AirlinePolicies
 * @property {AirlinePolicySection|null} baggage
 * @property {AirlinePolicySection|null} checkIn
 * @property {AirlinePolicySection|null} infants
 * @property {AirlinePolicySection|null} pets
 * @property {AirlinePolicySection|null} specialAssistance
 * @property {{ phone?: string, email?: string, url?: string, hours?: string }|null} contact
 */

/**
 * Practical information about an airport (`content.airportInfo`).
 * @typedef {Object} AirportInfo
 * @property {{ code: string, name: string, airlines?: string[], facilities?: string[] }[]} terminals
 * @property {{ type: string, name: string, description?: string, durationMinutes?: number, price?: Money, url?: string }[]} transfers
 * @property {{ name: string, terminal?: string, location?: string, access?: string[], hours?: string, amenities?: string[] }[]} lounges
 * @property {string[]} tips
 */

/**
 * A service notice (`content.announcements`).
 * @typedef {Object} Announcement
 * @property {string} id
 * @property {'info'|'warning'|'critical'} severity
 * @property {string} [category]  `strike`, `weather`, `maintenance`, …
 * @property {string} title
 * @property {string} message
 * @property {string} [url]
 * @property {DateTime} [startsAt]
 * @property {DateTime} [endsAt]
 * @property {IATA[]} [airports]  airports concerned
 * @property {string[]} [airlines]  airlines concerned
 * @property {boolean} [dismissible]
 */

/**
 * Query of `content.travelRequirements`.
 * @typedef {Object} TravelRequirementsQuery
 * @property {IATA} origin
 * @property {IATA} destination
 * @property {string} nationality  ISO‑3166 alpha‑2 of the traveler's passport
 * @property {DateStr} departureDate
 * @property {DateStr} [returnDate]
 * @property {string[]} [transitCountries]  ISO‑3166 alpha‑2 codes of the connection countries
 */

/**
 * One entry of `content.cache`.
 * @typedef {Object} ContentCacheEntry
 * @property {unknown} data  the converted answer (deep‑frozen)
 * @property {number} expiresAt  epoch ms after which the entry is ignored
 */

/**
 * The `content` slice (memory only).
 * @typedef {Object} ContentState
 * @property {Readonly<Record<string, ContentCacheEntry>>} cache
 */

/**
 * Public API of the module (`client.content`).
 * @typedef {Object} ContentApi
 * @property {(slot: string, options?: { market?: string, locale?: string }, opts?: RequestOpts) => Promise<Banner[]>} banners
 * @property {(options?: { from?: IATA, to?: IATA, limit?: number, theme?: string }, opts?: RequestOpts) => Promise<Deal[]>} deals
 * @property {(options?: { page?: 'home'|'results'|'checkout', paymentMethod?: string }, opts?: RequestOpts) => Promise<PromoOffer[]>} offers
 * @property {(options?: { category?: string, query?: string }, opts?: RequestOpts) => Promise<FaqEntry[]>} faq
 * @property {(key: string, opts?: RequestOpts) => Promise<PolicyDocument>} policy
 * @property {(slug: string, opts?: RequestOpts) => Promise<ContentPage>} page
 * @property {(code: IATA, opts?: RequestOpts) => Promise<DestinationGuide>} destination
 * @property {(query: TravelRequirementsQuery, opts?: RequestOpts) => Promise<TravelRequirements>} travelRequirements
 * @property {(code: string, opts?: RequestOpts) => Promise<AirlinePolicies>} airlinePolicies
 * @property {(code: IATA, opts?: RequestOpts) => Promise<AirportInfo>} airportInfo
 * @property {(options?: { market?: string }, opts?: RequestOpts) => Promise<Announcement[]>} announcements
 * @property {(key?: string) => void} invalidate
 * @property {() => void} destroy
 */

/**
 * What one read is made of.
 * @typedef {Object} ReadSpec
 * @property {string} name  logical name (first segment of the cache key)
 * @property {string} endpoint  endpoint key
 * @property {Record<string, string>} [params]  path parameters
 * @property {Record<string, unknown>} query  query of the function
 * @property {string} [id]  record the read is about (second segment of the cache key)
 * @property {string} [idParam]  query parameter carrying `id` (left out of the key's `<query>`)
 * @property {string} vary  prefs the answer varies with: `l`ocale, `m`arket, `c`urrency
 * @property {'state'|'storage'|'none'} mode  `state`: kept in `content.cache`; `storage`: kept by
 *   the response cache of `http`; `none`: fresh unless the caller passes `opts.cache`
 */

/**
 * The locale / market / currency one read is sent in.
 * @typedef {Object} ReadScope
 * @property {string[]} parts  one key segment per dimension the read varies with (`'-'`: none)
 * @property {Record<string, string>} headers  headers pinning the dimensions taken from `prefs`
 */

/**
 * One read on the wire.
 * @typedef {Object} Flight
 * @property {string} path  path of the request (`http` shares in‑flight GETs by URL, headers aside)
 * @property {string} scope  the scope segments of the read, joined
 * @property {string} logical  logical key of the read
 * @property {string} [stored]  key the answer is kept under (slice or response cache), when kept
 * @property {number} seq  start order within the module
 * @property {boolean} stale  overtaken by `invalidate`, or by a later read that answered first
 */

const SLICE = 'content';
const TAG = 'content';
/** Prefix of the logical keys handed to the response cache of `http`. */
const HTTP_CACHE_PREFIX = 'content:';
const HOUR_MS = 60 * 60 * 1000;
/** Lifetime of an answer the server gives no `Cache-Control` lifetime for. */
const DEFAULT_TTL_MS = HOUR_MS;
/** Longest lifetime taken from a `Cache-Control: max-age` (an absurd one must not pin an entry). */
const MAX_SERVER_TTL_MS = 365 * 24 * HOUR_MS;
/** The dimensions an answer may vary with: `vary` flag, pref / query parameter, request header. */
const SCOPES = Object.freeze([
  Object.freeze({ flag: 'l', pref: 'locale', param: 'locale', header: 'Accept-Language' }),
  Object.freeze({ flag: 'm', pref: 'market', param: 'market', header: 'X-Market' }),
  Object.freeze({ flag: 'c', pref: 'currency', param: '', header: 'X-Currency' }),
]);
/** Entries kept in `content.cache`; beyond it the ones expiring first are dropped. */
const MAX_ENTRIES = 200;
const MAX_LIMIT = 50;
const MAX_QUERY_LENGTH = 200;
const MAX_TRANSIT = 10;

const OFFER_PAGES = Object.freeze(['home', 'results', 'checkout']);
const OFFER_TYPES = Object.freeze(['bank', 'coupon', 'wallet', 'other']);
const TRIP_TYPES = Object.freeze(['one_way', 'round_trip', 'multi_city']);
const CABINS = Object.freeze(['economy', 'premium_economy', 'business', 'first']);
const PLACE_TYPES = Object.freeze(['airport', 'city', 'metro']);
const SEVERITIES = Object.freeze(['info', 'warning', 'critical']);
const VISA_TYPES = Object.freeze([
  'not_required',
  'visa_on_arrival',
  'e_visa',
  'visa_required',
  'unknown',
]);
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PAGE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const MARKET_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/;
const AIRLINE_RE = /^[A-Za-z0-9]{2,3}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_RE = /^-?\d+(\.\d+)?$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const MAX_AGE_RE = /^max-age\s*=\s*"?(\d+)"?$/;
const REGEXP_SPECIALS_RE = /[.*+?^${}()|[\]\\]/g;

/** @type {Readonly<ContentState>} */
const INITIAL = Object.freeze({ cache: Object.freeze({}) });

// ── pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** @param {unknown} v @returns {string|undefined} trimmed non‑empty string */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** @param {unknown} v @returns {number|undefined} finite number */
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** @param {unknown} v @returns {boolean|undefined} */
function bool(v) {
  return typeof v === 'boolean' ? v : undefined;
}

/** @param {unknown} v @returns {boolean} */
function isNil(v) {
  return v === undefined || v === null;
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
 * Throw the `ValidationError` for `issues` (the first message is the error message).
 * @param {ValidationIssue[]} issues
 * @returns {never}
 */
function fail(issues) {
  throw new ValidationError(issues[0].message, { issues });
}

/**
 * An options bag: `undefined` / `null` → `{}`; anything but a plain object is reported.
 * @param {unknown} value
 * @param {string} path
 * @param {ValidationIssue[]} issues
 * @returns {Record<string, any>}
 */
function bag(value, path, issues) {
  if (isNil(value)) return {};
  if (isPlainObject(value)) return value;
  issues.push(issue(path, 'type', `${path} must be an object`));
  return {};
}

/**
 * @param {unknown} v
 * @returns {boolean} whether `v` reads like a `Headers` (`get` and `forEach`)
 */
function isHeadersLike(v) {
  const h = /** @type {any} */ (v);
  return (
    !!h && typeof h === 'object' && typeof h.get === 'function' && typeof h.forEach === 'function'
  );
}

/**
 * The caller's headers as a plain object of their own (a `Headers` is read out, never kept).
 * @param {unknown} headers  nil, a plain object or a `Headers`
 * @returns {Record<string, string>}
 */
function plainHeaders(headers) {
  /** @type {Record<string, string>} */
  const out = {};
  if (isHeadersLike(headers)) {
    /** @type {Headers} */ (headers).forEach((value, name) => {
      out[name] = value;
    });
  } else if (isPlainObject(headers)) {
    for (const [name, value] of Object.entries(headers)) {
      if (!isNil(value)) out[name] = String(value);
    }
  }
  return out;
}

/**
 * Case‑insensitive read of one header.
 * @param {Record<string, string>} headers
 * @param {string} name
 * @returns {string|undefined} its trimmed non‑empty value
 */
function headerOf(headers, name) {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return str(value);
  }
  return undefined;
}

/**
 * `headers` with each of `pinned` set, in place of any header of that name, whatever its case.
 * @param {Record<string, string>} headers
 * @param {Record<string, string>} pinned
 * @returns {Record<string, string>} a new object
 */
function withHeaders(headers, pinned) {
  const out = { ...headers };
  for (const [name, value] of Object.entries(pinned)) {
    const lower = name.toLowerCase();
    for (const key of Object.keys(out)) if (key.toLowerCase() === lower) delete out[key];
    out[name] = value;
  }
  return out;
}

/**
 * The trailing `RequestOpts` of a network function (never mutated). `query`, `headers` and `cache`
 * are checked here, before any request: `cache` is `false`, or `{ ttlMs ≥ 1, key? }`.
 * @param {unknown} opts
 * @returns {RequestOpts}
 * @throws {ValidationError}
 */
function requestOpts(opts) {
  if (isNil(opts)) return {};
  if (!isPlainObject(opts)) fail([issue('opts', 'type', 'opts must be an object')]);
  const o = /** @type {RequestOpts} */ (opts);
  if (!isNil(o.query) && !isPlainObject(o.query)) {
    fail([issue('opts.query', 'type', 'opts.query must be an object')]);
  }
  if (!isNil(o.headers) && !isPlainObject(o.headers) && !isHeadersLike(o.headers)) {
    fail([issue('opts.headers', 'type', 'opts.headers must be an object')]);
  }
  const cache = /** @type {unknown} */ (o.cache);
  if (!isNil(cache) && cache !== false) {
    if (!isPlainObject(cache)) {
      fail([issue('opts.cache', 'type', 'opts.cache must be false or { ttlMs, key? }')]);
    }
    const c = /** @type {Record<string, unknown>} */ (cache);
    if (num(c.ttlMs) === undefined || /** @type {number} */ (c.ttlMs) < 1) {
      fail([issue('opts.cache.ttlMs', 'range', 'opts.cache.ttlMs must be a number of at least 1')]);
    }
    if (!isNil(c.key) && (!str(c.key) || c.key === '__proto__')) {
      fail([issue('opts.cache.key', 'format', 'opts.cache.key must be a non-empty string')]);
    }
  }
  return o;
}

/**
 * A text argument matching `re`; reported (and `undefined`) otherwise.
 * @param {unknown} value
 * @param {RegExp} re
 * @param {string} path
 * @param {string} what  how the message describes the expected value
 * @param {ValidationIssue[]} issues
 * @returns {string|undefined}
 */
function match(value, re, path, what, issues) {
  const text = str(value);
  if (text && re.test(text)) return text;
  issues.push(issue(path, isNil(value) ? 'required' : 'format', `${path} must be ${what}`));
  return undefined;
}

/**
 * An optional text option matching `re`.
 * @param {unknown} value
 * @param {RegExp} re
 * @param {string} path
 * @param {string} what
 * @param {ValidationIssue[]} issues
 * @returns {string|undefined}
 */
function optional(value, re, path, what, issues) {
  return isNil(value) ? undefined : match(value, re, path, what, issues);
}

/**
 * A three‑letter IATA code, upper‑cased; reported (and `undefined`) otherwise.
 * @param {unknown} value
 * @param {string} path
 * @param {ValidationIssue[]} issues
 * @returns {IATA|undefined}
 */
function iataOf(value, path, issues) {
  if (isIata(value)) return /** @type {string} */ (value).trim().toUpperCase();
  issues.push(
    issue(path, isNil(value) ? 'required' : 'iata', `${path} must be a three-letter IATA code`)
  );
  return undefined;
}

/**
 * @param {unknown} value
 * @returns {boolean} whether `value` is a real calendar date written `YYYY-MM-DD`
 */
function isDateStr(value) {
  const m = typeof value === 'string' ? DATE_RE.exec(value) : null;
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * The object without its `undefined` members.
 * @param {Record<string, unknown>} o
 * @returns {Record<string, unknown>}
 */
function defined(o) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(o)) if (value !== undefined) out[key] = value;
  return out;
}

/**
 * Lifetime the server grants an answer: `Cache-Control: max-age` less `Age` (one year at most),
 * `0` for `no-store` / `no-cache` (it cannot be revalidated here), `undefined` when the server says
 * nothing.
 * @param {unknown} headers
 * @returns {number|undefined} ms
 */
function serverTtlMs(headers) {
  const h = /** @type {any} */ (headers);
  if (!h || typeof h.get !== 'function') return undefined;
  const value = h.get('cache-control');
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const directives = value
    .toLowerCase()
    .split(',')
    .map((d) => d.trim());
  if (directives.includes('no-store') || directives.includes('no-cache')) return 0;
  const maxAge = directives.map((d) => MAX_AGE_RE.exec(d)).find(Boolean);
  if (!maxAge) return undefined;
  const age = Number(h.get('age'));
  const seconds = Number(maxAge[1]) - (Number.isFinite(age) && age > 0 ? age : 0);
  return Math.min(Math.max(0, seconds) * 1000, MAX_SERVER_TTL_MS);
}

// ── wire → domain converters (documented members only) ───────────────────────────────────────────

/**
 * A wire amount as `Money`: a plain decimal string is kept as the backend wrote it, a JSON number
 * goes through `utils/money` (exact decimal text at the precision of the currency — never the
 * float's own `0.30000000000000004` or `1e+21`); anything else, or a currency that is not a
 * three‑letter code, is no money.
 * @param {unknown} raw
 * @returns {Money|undefined}
 */
function toMoney(raw) {
  if (!isPlainObject(raw)) return undefined;
  const currency = str(raw.currency);
  if (!currency || !CURRENCY_RE.test(currency)) return undefined;
  if (typeof raw.amount === 'number') {
    try {
      return money(raw.amount, currency);
    } catch {
      return undefined;
    }
  }
  const amount = str(raw.amount);
  return amount && DECIMAL_RE.test(amount)
    ? { amount, currency: currency.toUpperCase() }
    : undefined;
}

/** @param {unknown} raw @returns {string[]|undefined} the non‑empty strings of a list */
function toStrings(raw) {
  return Array.isArray(raw) ? /** @type {string[]} */ (raw.map(str).filter(Boolean)) : undefined;
}

/** @param {unknown} raw @returns {string|undefined} a `YYYY-MM-DD` date */
function toDate(raw) {
  return isDateStr(raw) ? /** @type {string} */ (raw) : undefined;
}

/** @param {readonly string[]} values @returns {(raw: unknown) => string|undefined} */
function oneOf(values) {
  return (raw) => (typeof raw === 'string' && values.includes(raw) ? raw : undefined);
}

/**
 * A converter for a list of records: each entry through `spec`, entries missing a member named in
 * `required` dropped.
 * @param {Record<string, string|Function>} spec
 * @param {string[]} required
 * @returns {(raw: unknown) => Record<string, any>[]|undefined}
 */
function listOf(spec, required) {
  return (raw) =>
    Array.isArray(raw)
      ? raw.map((entry) => shape(entry, spec)).filter((e) => required.every((k) => k in e))
      : undefined;
}

/**
 * Copy the members named in `spec` that have the announced kind (`'string'`, `'number'`,
 * `'boolean'`, `'strings'`, `'money'`, `'date'` or a converter returning `undefined` to drop).
 * @param {unknown} raw
 * @param {Record<string, string|Function>} spec
 * @returns {Record<string, any>}
 */
function shape(raw, spec) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [key, kind] of Object.entries(spec)) {
    const value = raw[key];
    let converted;
    if (typeof kind === 'function') converted = kind(value);
    else if (kind === 'string') converted = str(value);
    else if (kind === 'number') converted = num(value);
    else if (kind === 'boolean') converted = bool(value);
    else if (kind === 'strings') converted = toStrings(value);
    else if (kind === 'money') converted = toMoney(value);
    else if (kind === 'date') converted = toDate(value);
    if (converted !== undefined) out[key] = converted;
  }
  return out;
}

/**
 * The items of a list answer (an array or a `{ items }` page).
 * @param {unknown} data
 * @returns {unknown[]}
 */
function itemsOf(data) {
  if (Array.isArray(data)) return data;
  if (isPlainObject(data) && Array.isArray(data.items)) return data.items;
  return [];
}

/** @param {unknown} raw @returns {{ label: string, url: string }|undefined} */
function toCta(raw) {
  const cta = shape(raw, { label: 'string', url: 'string' });
  return cta.label && cta.url ? /** @type {any} */ (cta) : undefined;
}

/** @param {unknown} raw @returns {string|undefined} an upper‑cased code */
function toCode(raw) {
  const code = str(raw);
  return code ? code.toUpperCase() : undefined;
}

/** @param {unknown} raw @returns {string[]|undefined} upper‑cased codes */
function toCodes(raw) {
  const list = toStrings(raw);
  return list ? list.map((code) => code.toUpperCase()) : undefined;
}

/**
 * An end of a deal: a place object, or a bare code (→ partial place).
 * @param {unknown} raw
 * @returns {Place|undefined}
 */
function toDealPlace(raw) {
  const source = typeof raw === 'string' ? { code: raw } : raw;
  const place = shape(source, {
    code: toCode,
    type: oneOf(PLACE_TYPES),
    name: 'string',
    city: 'string',
    cityCode: toCode,
    country: 'string',
    countryCode: toCode,
    tz: 'string',
    lat: 'number',
    lng: 'number',
  });
  if (!isIata(place.code)) return undefined;
  if (!place.type) place.type = 'airport';
  return /** @type {Place} */ (place);
}

const BANNER = Object.freeze({
  id: 'string',
  slot: 'string',
  title: 'string',
  subtitle: 'string',
  imageUrl: 'string',
  imageAlt: 'string',
  cta: toCta,
  theme: 'string',
  priority: 'number',
  startsAt: 'string',
  endsAt: 'string',
});

const DEAL = Object.freeze({
  id: 'string',
  title: 'string',
  origin: toDealPlace,
  destination: toDealPlace,
  price: 'money',
  originalPrice: 'money',
  departureDate: 'date',
  returnDate: 'date',
  tripType: oneOf(TRIP_TYPES),
  cabin: oneOf(CABINS),
  airline: toCode,
  theme: 'string',
  imageUrl: 'string',
  bookBy: 'string',
});

const PROMO_OFFER = Object.freeze({
  id: 'string',
  title: 'string',
  description: 'string',
  type: oneOf(OFFER_TYPES),
  code: 'string',
  issuer: 'string',
  paymentMethods: 'strings',
  pages: (/** @type {unknown} */ raw) => toStrings(raw)?.filter((p) => OFFER_PAGES.includes(p)),
  discount: (/** @type {unknown} */ raw) => {
    const discount = shape(raw, { percent: 'number', amount: 'money', max: 'money' });
    return Object.keys(discount).length > 0 ? discount : undefined;
  },
  minSpend: 'money',
  validFrom: 'string',
  validUntil: 'string',
  terms: 'strings',
  termsUrl: 'string',
  imageUrl: 'string',
});

const FAQ_ENTRY = Object.freeze({
  id: 'string',
  question: 'string',
  answer: 'string',
  category: 'string',
  tags: 'strings',
  updatedAt: 'string',
});

const SEO = Object.freeze({
  title: 'string',
  description: 'string',
  canonicalUrl: 'string',
  imageUrl: 'string',
  noindex: 'boolean',
});

const DESTINATION = Object.freeze({
  code: toCode,
  name: 'string',
  country: 'string',
  countryCode: toCode,
  summary: 'string',
  html: 'string',
  imageUrl: 'string',
  gallery: 'strings',
  bestTimeToVisit: 'string',
  currency: toCode,
  languages: 'strings',
  tz: 'string',
  highlights: listOf({ title: 'string', description: 'string', imageUrl: 'string' }, ['title']),
  climate: listOf({ month: 'number', highC: 'number', lowC: 'number', rainMm: 'number' }, [
    'month',
  ]),
  airports: toCodes,
  tips: 'strings',
  updatedAt: 'string',
});

const VISA = Object.freeze({
  type: oneOf(VISA_TYPES),
  required: 'boolean',
  maxStayDays: 'number',
  description: 'string',
  applyUrl: 'string',
});

const TRAVEL_REQUIREMENTS = Object.freeze({
  origin: toCode,
  destination: toCode,
  nationality: toCode,
  destinationCountry: toCode,
  transit: listOf({ country: toCode, visaRequired: 'boolean', description: 'string' }, [
    'country',
    'visaRequired',
  ]),
  health: listOf({ type: 'string', title: 'string', required: 'boolean', description: 'string' }, [
    'type',
    'title',
    'required',
  ]),
  documents: listOf(
    {
      type: 'string',
      title: 'string',
      required: 'boolean',
      minValidityMonths: 'number',
      description: 'string',
    },
    ['type', 'title', 'required']
  ),
  summary: 'string',
  disclaimer: 'string',
  source: 'string',
  updatedAt: 'string',
});

const POLICY_SECTION = Object.freeze({ summary: 'string', html: 'string', url: 'string' });
const AIRLINE_CONTACT = Object.freeze({
  phone: 'string',
  email: 'string',
  url: 'string',
  hours: 'string',
});
const AIRLINE_SECTIONS = Object.freeze([
  'baggage',
  'checkIn',
  'infants',
  'pets',
  'specialAssistance',
]);

const AIRPORT_INFO = Object.freeze({
  terminals: listOf({ code: 'string', name: 'string', airlines: toCodes, facilities: 'strings' }, [
    'code',
    'name',
  ]),
  transfers: listOf(
    {
      type: 'string',
      name: 'string',
      description: 'string',
      durationMinutes: 'number',
      price: 'money',
      url: 'string',
    },
    ['type', 'name']
  ),
  lounges: listOf(
    {
      name: 'string',
      terminal: 'string',
      location: 'string',
      access: 'strings',
      hours: 'string',
      amenities: 'strings',
    },
    ['name']
  ),
  tips: 'strings',
});

const ANNOUNCEMENT = Object.freeze({
  id: 'string',
  severity: oneOf(SEVERITIES),
  category: 'string',
  title: 'string',
  message: 'string',
  url: 'string',
  startsAt: 'string',
  endsAt: 'string',
  airports: toCodes,
  airlines: toCodes,
  dismissible: 'boolean',
});

/**
 * @param {unknown} raw
 * @param {string} slot  slot asked for (a banner that names none belongs to it)
 * @returns {Banner|undefined} `undefined` when the record has no id
 */
function toBanner(raw, slot) {
  const banner = shape(raw, BANNER);
  if (!banner.id) return undefined;
  return /** @type {Banner} */ ({
    ...banner,
    slot: banner.slot || slot,
    title: banner.title || '',
  });
}

/**
 * @param {unknown} raw
 * @returns {Deal|undefined} `undefined` without both ends and a price
 */
function toDeal(raw) {
  const deal = shape(raw, DEAL);
  if (!deal.origin || !deal.destination || !deal.price) return undefined;
  if (!deal.id) {
    deal.id = [deal.origin.code, deal.destination.code, deal.departureDate, deal.returnDate]
      .filter(Boolean)
      .join('-');
  }
  return /** @type {Deal} */ (deal);
}

/**
 * @param {unknown} raw
 * @returns {PromoOffer|undefined} `undefined` without an id and a title
 */
function toPromoOffer(raw) {
  const offer = shape(raw, PROMO_OFFER);
  if (!offer.id || !offer.title) return undefined;
  return /** @type {PromoOffer} */ ({
    ...offer,
    type: offer.type || (offer.code ? 'coupon' : 'other'),
    terms: offer.terms || [],
  });
}

/**
 * @param {unknown} raw
 * @returns {FaqEntry|undefined} `undefined` without a question and an answer
 */
function toFaqEntry(raw) {
  const entry = shape(raw, FAQ_ENTRY);
  if (!entry.question || !entry.answer) return undefined;
  return /** @type {FaqEntry} */ ({ ...entry, id: entry.id || entry.question });
}

/**
 * @param {unknown} raw
 * @returns {Announcement|undefined} `undefined` without an id and a title or message
 */
function toAnnouncement(raw) {
  const notice = shape(raw, ANNOUNCEMENT);
  if (!notice.id || !(notice.title || notice.message)) return undefined;
  return /** @type {Announcement} */ ({
    ...notice,
    severity: notice.severity || 'info',
    title: notice.title || notice.message,
    message: notice.message || notice.title,
  });
}

/** @param {Record<string, any>} raw @returns {PolicyDocument} */
function toPolicy(raw) {
  const version = typeof raw.version === 'number' ? String(raw.version) : str(raw.version);
  return {
    version: version || '',
    title: str(raw.title) || '',
    html: str(raw.html) || '',
    updatedAt: str(raw.updatedAt) || null,
  };
}

/** @param {Record<string, any>} raw @returns {ContentPage} */
function toPage(raw) {
  return { title: str(raw.title) || '', html: str(raw.html) || '', seo: shape(raw.seo, SEO) };
}

/**
 * @param {Record<string, any>} raw
 * @param {IATA} code  code asked for
 * @returns {DestinationGuide}
 */
function toDestination(raw, code) {
  const guide = shape(raw, DESTINATION);
  return /** @type {DestinationGuide} */ ({ ...guide, code, name: guide.name || code });
}

/**
 * @param {Record<string, any>} raw
 * @param {{ origin: string, destination: string, nationality: string }} asked
 * @returns {TravelRequirements}
 */
function toTravelRequirements(raw, asked) {
  const rules = shape(raw, TRAVEL_REQUIREMENTS);
  const visa = shape(raw.visa, VISA);
  if (!visa.type) visa.type = 'unknown';
  if (visa.required === undefined) visa.required = visa.type !== 'not_required';
  return /** @type {TravelRequirements} */ ({
    ...rules,
    origin: rules.origin || asked.origin,
    destination: rules.destination || asked.destination,
    nationality: rules.nationality || asked.nationality,
    visa,
    transit: rules.transit || [],
    health: rules.health || [],
    documents: rules.documents || [],
  });
}

/** @param {Record<string, any>} raw @returns {AirlinePolicies} */
function toAirlinePolicies(raw) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const name of AIRLINE_SECTIONS) {
    const section = shape(raw[name], POLICY_SECTION);
    out[name] = Object.keys(section).length > 0 ? section : null;
  }
  const contact = shape(raw.contact, AIRLINE_CONTACT);
  out.contact = Object.keys(contact).length > 0 ? contact : null;
  return /** @type {AirlinePolicies} */ (out);
}

/** @param {Record<string, any>} raw @returns {AirportInfo} */
function toAirportInfo(raw) {
  const info = shape(raw, AIRPORT_INFO);
  return {
    terminals: info.terminals || [],
    transfers: info.transfers || [],
    lounges: info.lounges || [],
    tips: info.tips || [],
  };
}

// ── factory ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Create the `content` module (`client.content`): registers the `content` slice and returns the
 * access‑wrapped API (every function is `'open'` in the default policy).
 * Effects: state `content` (initial).
 * @param {ModuleContext} ctx
 * @returns {ContentApi}
 */
export function createContentModule(ctx) {
  ctx.store.registerSlice(SLICE, { initial: INITIAL });

  let destroyed = false;
  /** The reads on the wire; each leaves the set when its request settles. @type {Set<Flight>} */
  const flights = new Set();
  let started = 0;

  // ── context reads ──

  /** @returns {Record<string, any>} the `prefs` slice (`{}` when it is not registered) */
  function prefs() {
    const value = ctx.store.get('prefs');
    return isPlainObject(value) ? value : {};
  }

  /** @returns {Readonly<Record<string, ContentCacheEntry>>} */
  function entries() {
    const state = /** @type {ContentState|undefined} */ (ctx.store.get(SLICE));
    return state && isPlainObject(state.cache) ? state.cache : INITIAL.cache;
  }

  /**
   * @param {string} key
   * @returns {ContentCacheEntry|undefined} the entry under `key` while it is not expired
   */
  function freshEntry(key) {
    const all = entries();
    if (!Object.prototype.hasOwnProperty.call(all, key)) return undefined;
    const entry = all[key];
    return isPlainObject(entry) && num(entry.expiresAt) !== undefined && entry.expiresAt > ctx.now()
      ? entry
      : undefined;
  }

  // ── cache keys ──

  /**
   * The locale / market / currency one read is sent in, for each dimension it varies with: the
   * query parameter when the read names one, else the caller's own header, else the pref of the
   * client. A pref is pinned as the header of the request, so the request and its key cannot part
   * when the prefs change before the request leaves (the locale interceptor of `http` reads them
   * later, and leaves a header that is already there alone).
   * @param {ReadSpec} spec
   * @param {Record<string, unknown>} query  final query (the caller's extra one included)
   * @param {Record<string, string>} sent  the caller's own headers
   * @returns {ReadScope}
   */
  function scopeOf(spec, query, sent) {
    const p = prefs();
    /** @type {string[]} */
    const parts = [];
    /** @type {Record<string, string>} */
    const headers = {};
    for (const dimension of SCOPES) {
      if (!spec.vary.includes(dimension.flag)) continue;
      const asked = dimension.param ? str(query[dimension.param]) : undefined;
      const own = headerOf(sent, dimension.header);
      const pref = str(p[dimension.pref]);
      if (!asked && !own && pref) headers[dimension.header] = pref;
      parts.push(asked || own || pref || '-');
    }
    return { parts, headers };
  }

  /**
   * Logical key of one read: `<name>[:<id>][:<locale>][:<market>][:<currency>][:<query>]`, the
   * middle segments being its scope; `<query>` is the stable JSON of what is left of the query
   * (omitted when nothing is).
   * @param {ReadSpec} spec
   * @param {Record<string, unknown>} query  final query (the caller's extra one included)
   * @param {ReadScope} scope
   * @returns {string}
   */
  function logicalKey(spec, query, scope) {
    const rest = { ...query };
    const parts = [spec.name];
    if (spec.id) parts.push(spec.id);
    if (spec.idParam) delete rest[spec.idParam];
    for (const dimension of SCOPES) {
      if (dimension.param && spec.vary.includes(dimension.flag)) delete rest[dimension.param];
    }
    parts.push(...scope.parts);
    const identity = stableStringify(defined(rest));
    if (identity !== '{}') parts.push(identity);
    return parts.join(':');
  }

  /**
   * Cache options handed to `http` for a read that is not kept in the slice: `false` when the
   * caller disabled it or the read is fresh by default, the caller's own `{ ttlMs, key }` when it
   * names a key, else the TTL (the caller's, or one hour) under `content:<logical key>`.
   * @param {ReadSpec} spec
   * @param {string} logical  logical key of the read
   * @param {RequestOpts['cache']} given  the caller's `opts.cache`
   * @returns {false|{ ttlMs: number, key: string }}
   */
  function httpCacheOptions(spec, logical, given) {
    if (given === false) return false;
    const custom = isPlainObject(given) ? given : undefined;
    if (!custom && spec.mode !== 'storage') return false;
    return {
      ttlMs: custom ? custom.ttlMs : DEFAULT_TTL_MS,
      key: (custom && str(custom.key)) || `${HTTP_CACHE_PREFIX}${logical}`,
    };
  }

  // ── slice writes ──

  /**
   * Store one answer in `content.cache`; expired entries are dropped on the way and, beyond 200
   * entries, the ones expiring first. Nothing is committed when the entry already holds exactly
   * this (concurrent identical reads share one request, so they would store the same answer
   * twice). Effects: state `content.cache`.
   * @param {string} name  logical name of the read (the action is `content/<name>`)
   * @param {string} key
   * @param {unknown} data  deep‑frozen converted answer
   * @param {number} expiresAt  epoch ms
   */
  function writeEntry(name, key, data, expiresAt) {
    if (destroyed) return;
    const current = freshEntry(key);
    if (current && current.expiresAt === expiresAt && deepEqual(current.data, data)) return;
    const now = ctx.now();
    ctx.store.set(
      SLICE,
      (/** @type {ContentState} */ s) => {
        const previous = s && isPlainObject(s.cache) ? s.cache : {};
        // Only entries that can still be served: a malformed one (no numeric expiry) goes too.
        let kept = Object.entries(previous).filter(
          ([k, entry]) =>
            k !== key &&
            isPlainObject(entry) &&
            num(entry.expiresAt) !== undefined &&
            entry.expiresAt > now
        );
        if (kept.length >= MAX_ENTRIES) {
          kept = kept.sort((a, b) => b[1].expiresAt - a[1].expiresAt).slice(0, MAX_ENTRIES - 1);
        }
        kept.push([key, Object.freeze({ data, expiresAt })]);
        return { ...s, cache: Object.freeze(Object.fromEntries(kept)) };
      },
      { action: `content/${name}` }
    );
  }

  /**
   * Drop the entries whose key satisfies `matches` (no commit when none does).
   * Effects: state `content.cache`.
   * @param {(key: string) => boolean} matches
   * @param {string} action
   */
  function removeEntries(matches, action) {
    const all = entries();
    const keys = Object.keys(all);
    const kept = keys.filter((k) => !matches(k));
    if (kept.length === keys.length) return;
    ctx.store.set(
      SLICE,
      (/** @type {ContentState} */ s) => ({
        ...s,
        cache: Object.freeze(Object.fromEntries(kept.map((k) => [k, all[k]]))),
      }),
      { action }
    );
  }

  // ── network ──

  /**
   * Remove one entry of the response cache of `http`; a failing cache store is logged, never
   * thrown. Effects: storage cache.
   * @param {string} key  logical key of the entry
   */
  function dropResponse(key) {
    try {
      ctx.http.cache.invalidate(key);
    } catch (e) {
      ctx.logger?.debug?.('content: cache invalidation failed', { error: e });
    }
  }

  /**
   * Send the request of one read. `http` shares an in‑flight GET by URL, whatever its headers and
   * whoever may cancel it, so the read asks for a request of its own (`dedupe: false`) when
   * sharing could answer it wrongly: while another read of the same path is on its way in another
   * scope (it would be answered in that one's language, market or currency) or was overtaken by
   * `invalidate` (it would be answered with what was asked before), and whenever the caller passes
   * a `signal` — a shared request dies with the caller that started it, so the abort of one caller
   * would reject the others, and a read started right after an abort would join the dying request.
   * The read is tracked in `flights` until the request settles. Effects: net.
   * @param {Flight} flight
   * @param {RequestOpts} options
   * @returns {Promise<import('../http/client.js').HttpResult<any>>}
   */
  async function send(flight, options) {
    let alone = !isNil(options.signal);
    for (const other of flights) {
      if (other.path === flight.path && (other.scope !== flight.scope || other.stale)) alone = true;
    }
    flights.add(flight);
    try {
      return await ctx.http.get(flight.path, alone ? { ...options, dedupe: false } : options);
    } finally {
      flights.delete(flight);
    }
  }

  /**
   * The answer of `flight` was just kept under `key`: the reads of that key that started earlier
   * and are still on their way would bring an older answer, which must not replace it. An answer
   * shared with the request of another read (`deduped`) overtakes nothing — that read does.
   * @param {Flight} flight
   * @param {string} key
   * @param {import('../http/client.js').HttpResult<any>} res
   */
  function supersede(flight, key, res) {
    if (isPlainObject(res.meta) && res.meta.deduped === true) return;
    for (const other of flights) {
      if (other.seq < flight.seq && other.stored === key) other.stale = true;
    }
  }

  /**
   * One GET of the module: endpoint key → path, the function's query over the caller's extra
   * `opts.query`, the scope headers under the caller's own, tag `content` unless the caller set
   * one. Mode `state`: a fresh entry of `content.cache` answers without a request (unless
   * `opts.cache === false`, which forces a fresh read that replaces the entry); the converted
   * answer is kept for the caller's `opts.cache.ttlMs`, else the lifetime the server grants, else
   * one hour — and never (an older entry is dropped) when the server forbids keeping it. Modes
   * `storage` / `none`: the response cache of `http` under explicit options; that cache takes its
   * lifetime before the answer is known, so an answer the server forbids keeping, or grants less
   * than the default hour for, or that holds no record, is removed from it again. In every mode an
   * answer overtaken by `invalidate`, or by the answer of a later read of the same key, still goes
   * to its caller but is not kept. The caller always receives its own copy.
   * Effects: net · state `content.cache` (mode `state`) · storage cache (other modes).
   * @template T
   * @param {ReadSpec} spec
   * @param {RequestOpts} opts
   * @param {(data: any, res: import('../http/client.js').HttpResult<any>) => T} convert
   * @returns {Promise<T>}
   */
  async function read(spec, opts, convert) {
    const { cache: given, query: extra, headers: sent, ...rest } = opts;
    const query = { ...(isPlainObject(extra) ? extra : {}), ...spec.query };
    const path = ctx.endpoints.get(spec.endpoint, spec.params);
    const custom = isPlainObject(given) ? given : undefined;
    const own = plainHeaders(sent);
    const scope = scopeOf(spec, query, own);
    const logical = logicalKey(spec, query, scope);
    const headers = withHeaders(own, scope.headers);
    const request = { tag: TAG, ...rest, headers, query };
    started += 1;
    /** @type {Flight} */
    const flight = { path, scope: scope.parts.join(':'), logical, seq: started, stale: false };

    if (spec.mode !== 'state') {
      const cacheOpts = httpCacheOptions(spec, logical, given);
      const kept = cacheOpts ? cacheOpts.key : undefined;
      flight.stored = kept;
      const res = await send(flight, { ...request, cache: cacheOpts });
      /** @type {T} */
      let answer;
      try {
        answer = convert(res.data, res);
      } catch (e) {
        if (kept) dropResponse(kept);
        throw e;
      }
      if (cacheOpts && kept && res.fromCache !== true) {
        const granted = serverTtlMs(res.headers);
        const short = !custom && granted !== undefined && granted < cacheOpts.ttlMs;
        if (flight.stale || granted === 0 || short) dropResponse(kept);
        else supersede(flight, kept, res);
      }
      return answer;
    }

    const key = (custom && str(custom.key)) || logical;
    if (given !== false) {
      const hit = freshEntry(key);
      if (hit) return /** @type {T} */ (clone(hit.data));
    }
    flight.stored = key;
    const res = await send(flight, { ...request, cache: false });
    const data = deepFreeze(convert(res.data, res));
    if (!destroyed && !flight.stale) {
      const granted = serverTtlMs(res.headers);
      const ttlMs = granted === 0 ? 0 : custom ? custom.ttlMs : (granted ?? DEFAULT_TTL_MS);
      if (ttlMs > 0) writeEntry(spec.name, key, data, ctx.now() + ttlMs);
      else removeEntries((k) => k === key, `content/${spec.name}`);
      supersede(flight, key, res);
    }
    return clone(data);
  }

  /**
   * The object of a single‑record answer.
   * @param {unknown} data
   * @param {import('../http/client.js').HttpResult<any>} res
   * @param {string} what  `policy terms`, `page about`, …
   * @returns {Record<string, any>}
   * @throws {NotFoundError} when the backend answered without a record
   */
  function record(data, res, what) {
    if (isPlainObject(data)) return data;
    throw new NotFoundError(`Unknown ${what}`, { requestId: res.requestId, details: { what } });
  }

  // ── CMS lists ──

  /**
   * CMS promotional banners of one slot (home hero, results sidebar, checkout, …), in the order of
   * the backend. `market` / `locale` default to the client's (sent as headers); an explicit one is
   * sent as a query parameter. Kept in `content.cache` under `banners:<slot>:<locale>:<market>`.
   * Effects: net `GET /v1/content/banners` · state `content.cache`.
   * @param {string} slot
   * @param {{ market?: string, locale?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Banner[]>}
   * @throws {ValidationError} for a missing / malformed slot or option
   */
  async function banners(slot, options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const id = match(slot, SLUG_RE, 'slot', 'a slot name such as home_hero', issues);
    const o = bag(options, 'options', issues);
    const market = optional(o.market, MARKET_RE, 'options.market', 'a market code', issues);
    const locale = optional(o.locale, LANG_RE, 'options.locale', 'a language tag', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const wanted = /** @type {string} */ (id);
    return read(
      {
        name: 'banners',
        endpoint: 'content.banners',
        query: defined({ slot: wanted, market, locale }),
        id: wanted,
        idParam: 'slot',
        vary: 'lm',
        mode: 'state',
      },
      r,
      (data) =>
        /** @type {Banner[]} */ (
          itemsOf(data)
            .map((b) => toBanner(b, wanted))
            .filter(Boolean)
        )
    );
  }

  /**
   * Fare deals / sale routes with a price and dates, optionally from / to an airport or city and
   * of one theme. Kept in `content.cache` under `deals:<locale>:<market>:<currency>[:<query>]`.
   * Effects: net `GET /v1/content/deals` · state `content.cache`.
   * @param {{ from?: IATA, to?: IATA, limit?: number, theme?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Deal[]>}
   * @throws {ValidationError} for a malformed code, limit (1–50) or theme
   */
  async function deals(options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    const from = isNil(o.from) ? undefined : iataOf(o.from, 'options.from', issues);
    const to = isNil(o.to) ? undefined : iataOf(o.to, 'options.to', issues);
    /** @type {number|undefined} */
    let limit;
    if (!isNil(o.limit)) {
      if (Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= MAX_LIMIT) limit = o.limit;
      else {
        issues.push(
          issue(
            'options.limit',
            'range',
            `options.limit must be an integer between 1 and ${MAX_LIMIT}`,
            { min: 1, max: MAX_LIMIT }
          )
        );
      }
    }
    const theme = optional(o.theme, SLUG_RE, 'options.theme', 'a theme name', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const list = await read(
      {
        name: 'deals',
        endpoint: 'content.deals',
        query: defined({ from, to, limit, theme }),
        vary: 'lmc',
        mode: 'state',
      },
      r,
      (data) => /** @type {Deal[]} */ (itemsOf(data).map(toDeal).filter(Boolean))
    );
    return limit === undefined ? list : list.slice(0, limit);
  }

  /**
   * Bank / coupon offer cards (terms, code, validity) for a page and / or a payment method. Fresh
   * on every call unless `opts.cache` is given.
   * Effects: net `GET /v1/content/offers`.
   * @param {{ page?: 'home'|'results'|'checkout', paymentMethod?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<PromoOffer[]>}
   * @throws {ValidationError} for an unknown page or a malformed payment method
   */
  async function offers(options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    if (!isNil(o.page) && !OFFER_PAGES.includes(o.page)) {
      issues.push(
        issue('options.page', 'enum', `options.page must be one of ${OFFER_PAGES.join(' | ')}`, {
          values: OFFER_PAGES,
        })
      );
    }
    const paymentMethod = optional(
      o.paymentMethod,
      SLUG_RE,
      'options.paymentMethod',
      'a payment method type or id',
      issues
    );
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    return read(
      {
        name: 'offers',
        endpoint: 'content.offers',
        query: defined({ page: isNil(o.page) ? undefined : o.page, paymentMethod }),
        vary: 'lmc',
        mode: 'none',
      },
      r,
      (data) => /** @type {PromoOffer[]} */ (itemsOf(data).map(toPromoOffer).filter(Boolean))
    );
  }

  /**
   * FAQ entries of a category and / or matching a free‑text query (sent as `q`, at most 200
   * characters, inner whitespace collapsed; an empty one is not sent). Fresh on every call unless
   * `opts.cache` is given.
   * Effects: net `GET /v1/content/faq`.
   * @param {{ category?: string, query?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<FaqEntry[]>}
   * @throws {ValidationError} for a malformed category or a non‑string / over‑long query
   */
  async function faq(options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    const category = optional(o.category, SLUG_RE, 'options.category', 'a category name', issues);
    /** @type {string|undefined} */
    let q;
    if (!isNil(o.query)) {
      if (typeof o.query !== 'string') {
        issues.push(issue('options.query', 'type', 'options.query must be a string'));
      } else {
        q = o.query.trim().replace(/\s+/g, ' ') || undefined;
        if (q && q.length > MAX_QUERY_LENGTH) {
          issues.push(
            issue(
              'options.query',
              'max',
              `options.query must be at most ${MAX_QUERY_LENGTH} characters`,
              { max: MAX_QUERY_LENGTH }
            )
          );
        }
      }
    }
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    return read(
      {
        name: 'faq',
        endpoint: 'content.faq',
        query: defined({ category, q }),
        vary: 'lm',
        mode: 'none',
      },
      r,
      (data) => /** @type {FaqEntry[]} */ (itemsOf(data).map(toFaqEntry).filter(Boolean))
    );
  }

  /**
   * Service notices (strikes, weather, system maintenance) of a market (default: the client's).
   * Fresh on every call unless `opts.cache` is given.
   * Effects: net `GET /v1/content/announcements`.
   * @param {{ market?: string }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<Announcement[]>}
   * @throws {ValidationError} for a malformed market
   */
  async function announcements(options = {}, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const o = bag(options, 'options', issues);
    const market = optional(o.market, MARKET_RE, 'options.market', 'a market code', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    return read(
      {
        name: 'announcements',
        endpoint: 'content.announcements',
        query: defined({ market }),
        vary: 'lm',
        mode: 'none',
      },
      r,
      (data) => /** @type {Announcement[]} */ (itemsOf(data).map(toAnnouncement).filter(Boolean))
    );
  }

  // ── CMS records ──

  /**
   * A legal text with its version (recorded by consent capture): `terms`, `privacy`,
   * `cancellation`, `refund`, `cookie` or any key the CMS defines. Kept in `content.cache` under
   * `policy:<key>:<locale>:<market>`.
   * Effects: net `GET /v1/content/policies/{key}` · state `content.cache`.
   * @param {string} key
   * @param {RequestOpts} [opts]
   * @returns {Promise<PolicyDocument>}
   * @throws {ValidationError} for a missing / malformed key
   * @throws {NotFoundError} when the backend has no such policy
   */
  async function policy(key, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const id = match(key, SLUG_RE, 'key', 'a policy key such as terms', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const wanted = /** @type {string} */ (id);
    return read(
      {
        name: 'policy',
        endpoint: 'content.policy',
        params: { key: wanted },
        query: {},
        id: wanted,
        vary: 'lm',
        mode: 'state',
      },
      r,
      (data, res) => toPolicy(record(data, res, `policy ${wanted}`))
    );
  }

  /**
   * A static CMS page (about, help, …) with its SEO metadata. Fresh on every call unless
   * `opts.cache` is given.
   * Effects: net `GET /v1/content/pages/{slug}`.
   * @param {string} slug
   * @param {RequestOpts} [opts]
   * @returns {Promise<ContentPage>}
   * @throws {ValidationError} for a missing / malformed slug
   * @throws {NotFoundError} when the backend has no such page
   */
  async function page(slug, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const id = match(slug, PAGE_SLUG_RE, 'slug', 'a page slug such as about-us', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const wanted = /** @type {string} */ (id);
    return read(
      {
        name: 'page',
        endpoint: 'content.page',
        params: { slug: wanted },
        query: {},
        id: wanted,
        vary: 'lm',
        mode: 'none',
      },
      r,
      (data, res) => toPage(record(data, res, `page ${wanted}`))
    );
  }

  /**
   * The guide of a destination (airport or city code). Fresh on every call unless `opts.cache` is
   * given.
   * Effects: net `GET /v1/content/destinations/{code}`.
   * @param {IATA} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<DestinationGuide>}
   * @throws {ValidationError} for a malformed code
   * @throws {NotFoundError} when the backend has no guide for the code
   */
  async function destination(code, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const id = iataOf(code, 'code', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const wanted = /** @type {string} */ (id);
    return read(
      {
        name: 'destination',
        endpoint: 'content.destination',
        params: { code: wanted },
        query: {},
        id: wanted,
        vary: 'l',
        mode: 'none',
      },
      r,
      (data, res) => toDestination(record(data, res, `destination ${wanted}`), wanted)
    );
  }

  /**
   * Visa / transit / health / document rules relevant to an itinerary (shown before traveler
   * details). Fresh on every call unless `opts.cache` is given.
   * Effects: net `GET /v1/content/travel-requirements`.
   * @param {TravelRequirementsQuery} query
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelRequirements>}
   * @throws {ValidationError} for a missing / malformed code, nationality or date, a return before
   *   the departure, or more than 10 transit countries
   * @throws {NotFoundError} when the backend has no rules for the itinerary
   */
  async function travelRequirements(query, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    if (!isPlainObject(query)) fail([issue('query', 'type', 'query must be an object')]);
    const q = /** @type {Record<string, any>} */ (query);
    const origin = iataOf(q.origin, 'query.origin', issues);
    const dest = iataOf(q.destination, 'query.destination', issues);
    const country = 'an ISO-3166 alpha-2 country code';
    const nationality = match(q.nationality, COUNTRY_RE, 'query.nationality', country, issues);
    const dateIssue = (/** @type {string} */ path, /** @type {unknown} */ value) =>
      issue(path, isNil(value) ? 'required' : 'date', `${path} must be a date written YYYY-MM-DD`);
    if (!isDateStr(q.departureDate)) {
      issues.push(dateIssue('query.departureDate', q.departureDate));
    }
    if (!isNil(q.returnDate)) {
      if (!isDateStr(q.returnDate)) issues.push(dateIssue('query.returnDate', q.returnDate));
      else if (isDateStr(q.departureDate) && q.returnDate < q.departureDate) {
        issues.push(
          issue('query.returnDate', 'range', 'query.returnDate must not be before departureDate')
        );
      }
    }
    /** @type {string|undefined} */
    let transitCountries;
    if (!isNil(q.transitCountries)) {
      const list = q.transitCountries;
      if (!Array.isArray(list) || list.some((c) => typeof c !== 'string' || !COUNTRY_RE.test(c))) {
        issues.push(
          issue(
            'query.transitCountries',
            'format',
            'query.transitCountries must list ISO-3166 alpha-2 country codes'
          )
        );
      } else if (list.length > MAX_TRANSIT) {
        issues.push(
          issue(
            'query.transitCountries',
            'max',
            `query.transitCountries must list at most ${MAX_TRANSIT} countries`,
            { max: MAX_TRANSIT }
          )
        );
      } else if (list.length > 0) {
        transitCountries = Array.from(new Set(list.map((c) => c.toUpperCase()))).join(',');
      }
    }
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const asked = {
      origin: /** @type {string} */ (origin),
      destination: /** @type {string} */ (dest),
      nationality: /** @type {string} */ (nationality).toUpperCase(),
    };
    return read(
      {
        name: 'travelRequirements',
        endpoint: 'content.travelRequirements',
        query: defined({
          ...asked,
          departureDate: q.departureDate,
          returnDate: isNil(q.returnDate) ? undefined : q.returnDate,
          transitCountries,
        }),
        vary: 'l',
        mode: 'none',
      },
      r,
      (data, res) =>
        toTravelRequirements(
          record(data, res, `travel requirements ${asked.origin}-${asked.destination}`),
          asked
        )
    );
  }

  /**
   * Baggage, check‑in, infant, pet, special‑assistance policies and the contact details of an
   * airline. Kept by the response cache of `http` for one hour under
   * `content:airlinePolicies:<CODE>:<locale>` (not kept when the server grants less than that).
   * Effects: net `GET /v1/content/airlines/{code}/policies` · storage cache.
   * @param {string} code  IATA airline code
   * @param {RequestOpts} [opts]
   * @returns {Promise<AirlinePolicies>}
   * @throws {ValidationError} for a malformed code
   * @throws {NotFoundError} when the backend has no policies for the airline
   */
  async function airlinePolicies(code, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const id = match(code, AIRLINE_RE, 'code', 'an IATA airline code', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const wanted = /** @type {string} */ (id).toUpperCase();
    return read(
      {
        name: 'airlinePolicies',
        endpoint: 'content.airlinePolicies',
        params: { code: wanted },
        query: {},
        id: wanted,
        vary: 'l',
        mode: 'storage',
      },
      r,
      (data, res) => toAirlinePolicies(record(data, res, `airline ${wanted}`))
    );
  }

  /**
   * Terminals, ground transfers, lounges and tips of an airport. Fresh on every call unless
   * `opts.cache` is given.
   * Effects: net `GET /v1/content/airports/{code}`.
   * @param {IATA} code
   * @param {RequestOpts} [opts]
   * @returns {Promise<AirportInfo>}
   * @throws {ValidationError} for a malformed code
   * @throws {NotFoundError} when the backend has no information about the airport
   */
  async function airportInfo(code, opts = {}) {
    /** @type {ValidationIssue[]} */
    const issues = [];
    const id = iataOf(code, 'code', issues);
    if (issues.length > 0) fail(issues);
    const r = requestOpts(opts);
    const wanted = /** @type {string} */ (id);
    return read(
      {
        name: 'airportInfo',
        endpoint: 'content.airportInfo',
        params: { code: wanted },
        query: {},
        id: wanted,
        vary: 'lc',
        mode: 'none',
      },
      r,
      (data, res) => toAirportInfo(record(data, res, `airport ${wanted}`))
    );
  }

  // ── cache control ──

  /**
   * Forget cached content: everything without a key, else the entries whose logical key is `key`
   * or starts with `key:` — `'banners'`, `'banners:home_hero'`, `'policy:terms'`,
   * `'airlinePolicies:AI'`, a function name for reads cached through `opts.cache`, or the caller's
   * own `opts.cache.key` (a leading `content:` is accepted). The next read goes to the network,
   * with a request of its own; a read of a forgotten key that is still on its way answers its
   * caller but is not kept (it was asked before the invalidation).
   * Effects: state `content.cache` · storage cache.
   * @param {string} [key]
   * @returns {void}
   * @throws {ValidationError} when `key` is given but is not a non‑empty string
   */
  function invalidate(key) {
    if (isNil(key)) {
      overtake(() => true);
      removeEntries(() => true, 'content/invalidate');
      clearHttpCache(new RegExp(`^${HTTP_CACHE_PREFIX}`));
      return;
    }
    const raw = str(key);
    if (!raw) fail([issue('key', 'format', 'key must be a non-empty string')]);
    const given = /** @type {string} */ (raw);
    const logical = given.startsWith(HTTP_CACHE_PREFIX)
      ? given.slice(HTTP_CACHE_PREFIX.length)
      : given;
    const matches = (/** @type {string} */ k) =>
      k === given || k === logical || k.startsWith(`${logical}:`);
    overtake(matches);
    removeEntries(matches, 'content/invalidate');
    const escaped = logical.replace(REGEXP_SPECIALS_RE, '\\$&');
    clearHttpCache(new RegExp(`^${HTTP_CACHE_PREFIX}${escaped}(:|$)`), given);
  }

  /**
   * Mark the reads on the wire whose logical key, or the key their answer is kept under, satisfies
   * `matches`: what they bring was asked before the invalidation.
   * @param {(key: string) => boolean} matches
   */
  function overtake(matches) {
    for (const flight of flights) {
      if (matches(flight.logical) || (flight.stored !== undefined && matches(flight.stored))) {
        flight.stale = true;
      }
    }
  }

  /**
   * Remove entries of the response cache of `http`; a failing cache store is logged, never thrown.
   * @param {RegExp} pattern  logical keys to drop
   * @param {string} [exact]  one more logical key to drop (a caller's own `opts.cache.key`)
   */
  function clearHttpCache(pattern, exact) {
    try {
      ctx.http.cache.clear(pattern);
    } catch (e) {
      ctx.logger?.debug?.('content: cache invalidation failed', { error: e });
    }
    if (exact) dropResponse(exact);
  }

  // ── lifecycle ──

  /**
   * Stop the module: requests tagged `content` still in flight are aborted (their callers reject
   * with `AbortError{reason:'destroyed'}`) and a late answer no longer writes the store. The module
   * owns no timer and no listener. Idempotent.
   * Effects: net abort tag `content`.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      ctx.http.abort(
        TAG,
        new AbortError('The content module was destroyed', { reason: 'destroyed' })
      );
    } catch (e) {
      ctx.logger?.debug?.('content: abort on destroy failed', { error: e });
    }
  }

  /** @type {ContentApi} */
  const api = {
    banners,
    deals,
    offers,
    faq,
    policy,
    page,
    destination,
    travelRequirements,
    airlinePolicies,
    airportInfo,
    announcements,
    invalidate,
    destroy,
  };
  return ctx.access.wrap('content', api);
}
