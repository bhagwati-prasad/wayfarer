/**
 * Travelers module of the Wayfarer SDK (docs/api/06-itinerary.md §2, docs/BACKEND-MAPPING.md §2.5):
 * the saved traveler profiles of the signed‑in customer (`/v1/me/travelers` CRUD, the default
 * traveler, the documents and loyalty sub‑resources, import from a past booking), the pure helpers
 * the checkout needs (`suggestFor`, `toTraveler`, `validate`, `validateAll`, `paxTypeFor`, `ageAt`),
 * per‑slot form drafts and the option lists of the traveler form (titles, genders, document types,
 * and the cached meal / special‑assistance / loyalty‑programme lookups). It owns the `travelers`
 * slice `{ profiles, loaded, drafts }` plus the memory‑only `draftSecrets` (documents, known‑traveler
 * / redress numbers and discount cards of a draft), so that `drafts` — the only part persisted, to
 * session storage and only when `config.persist.drafts` is on — never carries a travel document.
 * Every request runs under an abort signal of the module: a change of the signed‑in user (or
 * `destroy()`) stops the profile requests whatever tag the caller gave them, and an answer that
 * still arrives is rejected, never stored or handed out. Answers reach the store in the order their
 * requests were issued ("last issued wins" per profile), so a slow list or read never undoes a
 * later change. It must not: reach the network other than through `ctx.http` and the `travelers.*`
 * endpoint keys, let a profile answer into the HTTP cache (it is backed by storage, profiles are
 * PII), import another domain module (siblings are reached through the store, read‑only), keep
 * module‑level mutable state, start timers, log through `console`, persist documents, keep the
 * drafts of a customer who signed out, or throw anything but the classes of `errors/index.js`.
 */

import { AbortError, ApiError, NotFoundError, ValidationError } from '../errors/index.js';
import { combineSignals } from '../utils/async.js';
import { ageAt as ageAtDate, paxTypeForAge, today as todayIn } from '../utils/datetime.js';
import { clone, deepFreeze, isPlainObject, stableStringify } from '../utils/object.js';
import {
  isNameValid,
  schemas,
  travelerMatchesSlot,
  validate as runSchema,
} from '../utils/validation.js';

/** @typedef {import('../types.js').AgeRules} AgeRules */
/** @typedef {import('../types.js').Contact} Contact */
/** @typedef {import('../types.js').DateStr} DateStr */
/** @typedef {import('../types.js').DocumentRule} DocumentRule */
/** @typedef {import('../types.js').LoyaltyAccount} LoyaltyAccount */
/** @typedef {import('../types.js').PassengerSlot} PassengerSlot */
/** @typedef {import('../types.js').PaxType} PaxType */
/** @typedef {import('../types.js').RequestOpts} RequestOpts */
/** @typedef {import('../types.js').TravelDocument} TravelDocument */
/** @typedef {import('../types.js').Traveler} Traveler */
/** @typedef {import('../types.js').TravelerProfile} TravelerProfile */
/** @typedef {import('../types.js').TravelerRequirements} TravelerRequirements */
/** @typedef {import('../types.js').ValidationIssue} ValidationIssue */
/** @typedef {import('../types.js').ValidationResult} ValidationResult */

/**
 * One frequent‑flyer programme of `travelers.loyalty.programmes()`.
 * @typedef {Object} LoyaltyProgramme
 * @property {string} airline  airline code (upper case)
 * @property {string} name     programme name
 * @property {string} pattern  regular expression a membership number must match (`''` = any)
 */

/**
 * One special‑assistance (SSR) code of `travelers.options.assistanceCodes()`.
 * @typedef {Object} AssistanceCode
 * @property {string} code           IATA SSR code, e.g. `WCHR`
 * @property {string} label          display label
 * @property {boolean} requiresNote  the airline needs a free‑text note with the request
 */

/**
 * Second argument of `travelers.validate`.
 * @typedef {Object} TravelerValidationOptions
 * @property {TravelerRequirements|Partial<TravelerRequirements>} [requirements]  `itinerary.requirements()`.
 * @property {Partial<PassengerSlot>} [slot]  Slot the traveler fills (its `type` wins over `traveler.type`).
 * @property {DateStr} [travelDate]  Departure date of the first segment: ages are taken here
 *   unless `requirements.ageRules.refDate` is `'return'`.
 * @property {DateStr} [lastTravelDate]  Departure date of the last segment (defaults to
 *   `travelDate`): documents must still be valid then, and ages are taken here when
 *   `requirements.ageRules.refDate` is `'return'`.
 * @property {boolean} [international]  The itinerary crosses a border.
 */

/**
 * Third argument of `travelers.validateAll`: the options of `validate` with `slots` for `slot`.
 * @typedef {Omit<TravelerValidationOptions, 'slot'> & { slots?: PassengerSlot[] }} TravelersValidationContext
 */

/**
 * Payload of `travelers:changed`.
 * @typedef {Object} TravelersChange
 * @property {'created'|'updated'|'removed'|'documents'|'imported'} reason
 * @property {string} [id]     the profile concerned (absent for an import)
 * @property {string[]} ids    every profile concerned
 */

/**
 * State of the `travelers` slice (docs/README.md §5). `draftSecrets` is an addition of this module:
 * the part of a draft that is never persisted.
 * @typedef {Object} TravelersState
 * @property {ReadonlyArray<TravelerProfile>} profiles
 * @property {boolean} loaded
 * @property {Readonly<Record<string, Partial<Traveler>>>} drafts
 * @property {Readonly<Record<string, Partial<Traveler>>>} draftSecrets
 */

/**
 * Public API of the module (`client.travelers`).
 * @typedef {Object} TravelersApi
 * @property {(options?: { fresh?: boolean }, opts?: RequestOpts) => Promise<TravelerProfile[]>} list
 * @property {(id: string, opts?: RequestOpts) => Promise<TravelerProfile>} get
 * @property {(profile: Partial<Omit<TravelerProfile, 'id'|'updatedAt'>>, opts?: RequestOpts) => Promise<TravelerProfile>} create
 * @property {(id: string, patch: Partial<TravelerProfile>, opts?: RequestOpts) => Promise<TravelerProfile>} update
 * @property {(id: string, opts?: RequestOpts) => Promise<void>} remove
 * @property {(id: string, opts?: RequestOpts) => Promise<void>} setDefault
 * @property {{
 *   add: (travelerId: string, doc: TravelDocument, opts?: RequestOpts) => Promise<TravelerProfile>,
 *   update: (travelerId: string, docId: string, patch: Partial<TravelDocument>, opts?: RequestOpts) => Promise<TravelerProfile>,
 *   remove: (travelerId: string, docId: string, opts?: RequestOpts) => Promise<TravelerProfile>,
 * }} documents
 * @property {{
 *   add: (travelerId: string, account: LoyaltyAccount, opts?: RequestOpts) => Promise<TravelerProfile>,
 *   remove: (travelerId: string, airline: string, opts?: RequestOpts) => Promise<TravelerProfile>,
 *   programmes: (opts?: RequestOpts) => Promise<LoyaltyProgramme[]>,
 * }} loyalty
 * @property {(slot: PassengerSlot, travelDate: DateStr, rules?: Partial<AgeRules>) => TravelerProfile[]} suggestFor
 * @property {(profile: TravelerProfile, slot: PassengerSlot) => Traveler} toTraveler
 * @property {(traveler: Traveler, options?: TravelerValidationOptions) => ValidationResult} validate
 * @property {(travelers: Traveler[], contact: Contact, ctx?: TravelersValidationContext) => ValidationResult} validateAll
 * @property {(dob: DateStr, travelDate: DateStr, rules?: Partial<AgeRules>) => PaxType} paxTypeFor
 * @property {(dob: DateStr, date: DateStr) => number} ageAt
 * @property {{
 *   save: (slotId: string, partial: Partial<Traveler>) => void,
 *   get: (slotId: string) => Partial<Traveler>|undefined,
 *   all: () => Record<string, Partial<Traveler>>,
 *   clear: (slotId?: string) => void,
 * }} drafts
 * @property {(bookingId: string, options?: { select?: string[] }, opts?: RequestOpts) => Promise<TravelerProfile[]>} importFromBooking
 * @property {{
 *   titles: (paxType?: PaxType) => string[],
 *   genders: () => string[],
 *   mealCodes: (airline?: string|RequestOpts, opts?: RequestOpts) => Promise<{ code: string, label: string }[]>,
 *   assistanceCodes: (opts?: RequestOpts) => Promise<AssistanceCode[]>,
 *   documentTypes: (country?: string) => TravelDocument['type'][],
 * }} options
 * @property {() => void} destroy
 */

// ── constants ────────────────────────────────────────────────────────────────────────────────────

const SLICE = 'travelers';
/** Default tag of the profile requests (`/v1/me/travelers…`); a caller's own `opts.tag` wins. */
const TAG = 'travelers';
/** Default tag of the public reference lookups (programmes, SSR, meals). */
const REFERENCE_TAG = 'travelers.reference';
/** How long a reference list is served from memory / the HTTP cache before it is fetched again. */
const REFERENCE_TTL_MS = 24 * 60 * 60 * 1000;

const PAX_TYPES = Object.freeze(['ADT', 'CHD', 'INF', 'INS', 'YTH', 'SRC', 'STU']);
/** Age band of each passenger type: fare‑based adult types (YTH / SRC / STU) are adults by age. */
const AGE_CLASS = Object.freeze({
  ADT: 'ADT',
  YTH: 'ADT',
  SRC: 'ADT',
  STU: 'ADT',
  CHD: 'CHD',
  INF: 'INF',
  INS: 'INF',
});
/** `SENIOR >= 60y` (Amadeus traveler type prose, BACKEND-MAPPING §2.5). */
const SENIOR_MIN_AGE = 60;
/** `loyaltyPrograms` holds at most ten entries per traveler (BACKEND-MAPPING §2.5). */
const MAX_LOYALTY = 10;
/** `cityName`‑like free text of a document (`[a-zA-Z -]{1,35}` on the wire). */
const MAX_PLACE_LENGTH = 35;
const MAX_RELATION_LENGTH = 40;
/** Name length when the requirements give none (the default of `utils/validation.js`). */
const MAX_NAME_LENGTH = 60;

/** Every `TravelDocument['type']` a saved profile may hold. */
const DOCUMENT_TYPES = Object.freeze([
  'passport',
  'national_id',
  'visa',
  'driving_licence',
  'other',
]);
/** What an Amadeus‑backed itinerary accepts (PASSPORT / IDENTITY_CARD / VISA — no driving licence). */
const TRAVEL_DOCUMENT_TYPES = Object.freeze(['passport', 'national_id', 'visa']);
/** Countries that issue no national identity card usable as a travel document. */
const NO_NATIONAL_ID = Object.freeze(['AU', 'CA', 'GB', 'NZ', 'US']);

const GENDERS = Object.freeze(['M', 'F', 'X']);
const GENDER_DETAILS = Object.freeze(['unspecified', 'undisclosed']);
const ADULT_TITLES = Object.freeze(['Mr', 'Mrs', 'Ms', 'Miss', 'Dr']);
const MINOR_TITLES = Object.freeze(['Mstr', 'Miss']);

/** Draft fields that never leave memory (travel documents and document‑like numbers). */
const SECRET_DRAFT_KEYS = Object.freeze([
  'documents',
  'knownTravelerNumber',
  'redressNumber',
  'discountEligibility',
]);
/** Profile fields that have no meaning on a booking traveler. */
const PROFILE_ONLY_KEYS = Object.freeze(['isDefault', 'relation', 'updatedAt', 'createdAt']);
/** Fields the backend owns: never sent in a create / update body. */
const SERVER_KEYS = Object.freeze(['id', 'updatedAt', 'createdAt', 'raw', 'slotId']);
/** Keys that can never name a slot or a field (prototype‑pollution vectors). */
const UNSAFE_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const AIRLINE_RE = /^[A-Za-z0-9]{2}$/;
/**
 * Shape of a meal / assistance code while its reference list is not loaded: a short token (IATA
 * codes are four letters — `WCHR`, `VGML` — but the lists are the backend's), never free text.
 */
const CODE_RE = /^[A-Za-z0-9_-]{2,10}$/;
const NAME_FILLER_RE = /[\s'’-]/g;

/** @type {Readonly<TravelersState>} */
const INITIAL = deepFreeze({ profiles: [], loaded: false, drafts: {}, draftSecrets: {} });

// ── small helpers ────────────────────────────────────────────────────────────────────────────────

/** @param {object} o @param {string} key @returns {boolean} */
function hasOwn(o, key) {
  return Object.prototype.hasOwnProperty.call(o, key);
}

/** @param {unknown} v @returns {string|undefined} the trimmed string, `undefined` when blank */
function str(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** `true` for `undefined`, `null`, a blank string or an empty array. @param {unknown} v */
function isEmpty(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  return Array.isArray(v) && v.length === 0;
}

/** @param {unknown} v @returns {v is number} */
function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** @param {unknown} v @returns {v is DateStr} a real `YYYY-MM-DD` calendar date */
function isDateStr(v) {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** @param {unknown} v @returns {PaxType|undefined} */
function paxTypeOf(v) {
  return typeof v === 'string' && PAX_TYPES.includes(v) ? /** @type {PaxType} */ (v) : undefined;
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

/** `a` + `b` → `a.b`, `a` + `[0]` → `a[0]`, `a` + `''` → `a`. @param {string} base @param {string} path */
function joinPath(base, path) {
  if (!path) return base;
  if (!base) return path;
  return path.startsWith('[') ? `${base}${path}` : `${base}.${path}`;
}

/** First segment of an issue path (`documents[0].expiry` → `documents`). @param {string} path */
function topKey(path) {
  return String(path).split(/[.[]/)[0];
}

/** Collapse repeated `path` + `code` pairs. @param {ValidationIssue[]} issues @returns {ValidationIssue[]} */
function dedupe(issues) {
  const seen = new Set();
  return issues.filter((it) => {
    const key = `${it.path}\u0000${it.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** @param {ValidationIssue[]} issues @returns {ValidationResult} */
function resultOf(issues) {
  const list = dedupe(issues);
  return { valid: list.length === 0, issues: list };
}

/**
 * A non‑empty identifier argument, trimmed.
 * @param {unknown} value @param {string} name
 * @returns {string}
 * @throws {ValidationError}
 */
function requireId(value, name) {
  const id = str(value);
  if (!id) throw invalid(`${name} is required`, [issue(name, 'required')]);
  return id;
}

/**
 * An optional `YYYY-MM-DD` argument supplied by the program (never user data).
 * @param {unknown} value @param {string} name
 * @returns {DateStr|undefined}
 * @throws {ValidationError} when given and not a calendar date
 */
function optionalDate(value, name) {
  if (value === undefined || value === null || value === '') return undefined;
  if (!isDateStr(value)) {
    throw invalid(`Expected ${name} to be a YYYY-MM-DD date, got "${String(value)}"`, [
      { path: name, code: 'invalid_date', message: `${name} must be a YYYY-MM-DD date` },
    ]);
  }
  return value;
}

/** The backend answered `2xx` with something that is not the documented shape. @param {string} what */
function malformed(what) {
  return new ApiError(`The travelers backend returned a malformed ${what}`, {
    code: 'INVALID_RESPONSE',
    status: 502,
    retryable: false,
  });
}

/** Lower‑cased letters of a name, for comparisons. @param {unknown} v */
function nameKey(v) {
  return typeof v === 'string' ? v.replace(NAME_FILLER_RE, '').toLowerCase() : '';
}

/** Letters a name takes on a ticket (spaces, hyphens and apostrophes are dropped). @param {unknown} v */
function letters(v) {
  return typeof v === 'string' ? v.replace(NAME_FILLER_RE, '').length : 0;
}

// ── profiles (wire → state) ──────────────────────────────────────────────────────────────────────

/**
 * A backend profile as it is kept in the store: a deep‑frozen copy with the list fields coerced to
 * arrays of objects. `null` when `raw` is not a profile (no `id`).
 * @param {unknown} raw
 * @returns {Readonly<TravelerProfile>|null}
 */
function toProfile(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'number' ? String(raw.id) : str(raw.id);
  if (!id) return null;
  /** @type {Record<string, any>} */
  const out = clone(raw);
  out.id = id;
  for (const key of ['documents', 'loyalty', 'discountEligibility']) {
    if (out[key] === undefined) continue;
    if (Array.isArray(out[key])) out[key] = out[key].filter(isPlainObject);
    else delete out[key];
  }
  if (out.assistance !== undefined) {
    if (Array.isArray(out.assistance)) {
      out.assistance = out.assistance.filter((c) => typeof c === 'string' && c.trim() !== '');
    } else delete out.assistance;
  }
  return /** @type {Readonly<TravelerProfile>} */ (deepFreeze(out));
}

/** @param {unknown} data @returns {Readonly<TravelerProfile>} @throws {ApiError} */
function asProfile(data) {
  const profile = toProfile(data);
  if (!profile) throw malformed('traveler profile');
  return profile;
}

/**
 * A profile list out of an array or a `Page` (`{ items }`); rows that are not profiles are skipped.
 * @param {unknown} data
 * @returns {Readonly<TravelerProfile>[]}
 * @throws {ApiError} when `data` is neither
 */
function asProfileList(data) {
  const rows = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.items)
      ? data.items
      : null;
  if (!rows) throw malformed('traveler profile list');
  /** @type {Readonly<TravelerProfile>[]} */
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const profile = toProfile(row);
    if (!profile || seen.has(profile.id)) continue;
    seen.add(profile.id);
    out.push(profile);
  }
  return out;
}

/** The body of a create / update: a deep copy without the server‑owned fields. @param {object} input */
function profileBody(input) {
  /** @type {Record<string, any>} */
  const body = clone(input);
  for (const key of [...SERVER_KEYS, ...UNSAFE_KEYS]) delete body[key];
  return body;
}

// ── validation (pure) ────────────────────────────────────────────────────────────────────────────

/**
 * Reference data and clock a validation run reads; every list is `null` until its lookup ran once.
 * @typedef {Object} ValidationEnv
 * @property {DateStr} today
 * @property {Map<string, { pattern: string, re: RegExp|null }>|null} programmes  by airline code
 * @property {Set<string>|null} assistance  known SSR codes
 * @property {Set<string>|null} meals       known meal codes
 */

/**
 * The requirements a traveler is validated against: the per‑traveler rules of the slot (when the
 * backend sent some) take the place of the per‑type ones, an itinerary without document rules gets
 * a permissive one that also accepts visas, a driving licence is never accepted across a border (a
 * rule left without any type by that falls back to passport / identity card / visa), and — only
 * when no requirements are known at all — an international trip asks for an identity document and
 * the nationality.
 * @param {Record<string, any>|undefined} requirements
 * @param {PaxType|undefined} type
 * @param {Partial<PassengerSlot>|undefined} slot
 * @param {boolean} international
 * @returns {{ requirements: Record<string, any>, documents: DocumentRule[] }}
 */
function effectiveRequirements(requirements, type, slot, international) {
  const known = requirements !== undefined;
  /** @type {Record<string, any>} */
  const out = known ? { ...requirements } : {};
  /** @type {Record<string, any>} */
  const perType = isPlainObject(out.perType) ? { ...out.perType } : {};
  let rules = type && isPlainObject(perType[type]) ? perType[type] : undefined;
  const slotId = slot ? str(slot.id) : undefined;
  if (
    slotId &&
    isPlainObject(out.perTraveler) &&
    hasOwn(out.perTraveler, slotId) &&
    isPlainObject(out.perTraveler[slotId])
  ) {
    rules = out.perTraveler[slotId];
  }
  const fields = rules && Array.isArray(rules.fields) ? rules.fields : [];
  /** @type {DocumentRule[]} */
  let documents =
    rules && Array.isArray(rules.documents) ? rules.documents.filter(isPlainObject) : [];
  if (documents.length === 0) {
    documents = [
      {
        types: /** @type {any} */ ([...(international ? TRAVEL_DOCUMENT_TYPES : DOCUMENT_TYPES)]),
        required: !known && international,
      },
    ];
  } else if (international) {
    documents = documents.map((rule) => {
      const types = (Array.isArray(rule.types) ? rule.types : []).filter(
        (t) => t !== 'driving_licence'
      );
      // No type left would read as "any document": the licence must stay out.
      return {
        ...rule,
        types: /** @type {any} */ (types.length > 0 ? types : [...TRAVEL_DOCUMENT_TYPES]),
      };
    });
  }
  if (type) perType[type] = { fields, documents };
  out.perType = perType;
  if (!known && international) out.apis = true;
  return { requirements: out, documents };
}

/**
 * Characters the name element of a record takes: the letters of the names and title plus, for
 * children and infants, the passenger type code and the date of birth (`(CHD/05FEB18)` → 3 + 7).
 * Compared with `nameRules.maxCombinedLength` (GDS: 59).
 * @param {Record<string, any>} traveler @param {PaxType|undefined} type
 * @returns {number}
 */
function combinedNameLength(traveler, type) {
  const names =
    letters(traveler.lastName) +
    letters(traveler.secondLastName) +
    letters(traveler.firstName) +
    letters(traveler.middleName) +
    letters(traveler.title);
  return names + (type && AGE_CLASS[type] !== 'ADT' ? 10 : 0);
}

/**
 * Checks `schemas.traveler` does not make: second last name, combined name length, the senior age
 * floor, gender detail, document extras and the "identity document, not only a visa" rule, loyalty
 * accounts (count, duplicates, programme pattern), assistance and meal codes.
 * @param {Record<string, any>} t
 * @param {{ type: PaxType|undefined, requirements: Record<string, any>, documents: DocumentRule[], seniorDate: DateStr|undefined }} rules
 * @param {ValidationEnv} env
 * @returns {ValidationIssue[]}
 */
function extraTravelerIssues(t, rules, env) {
  /** @type {ValidationIssue[]} */
  const out = [];
  const { type, requirements } = rules;
  const nameRules = isPlainObject(requirements.nameRules) ? requirements.nameRules : {};
  const maxLength = isFiniteNumber(nameRules.maxLength) ? nameRules.maxLength : MAX_NAME_LENGTH;
  const charset = nameRules.charset === 'any' ? 'any' : 'latin';

  if (!isEmpty(t.secondLastName) && !isNameValid(t.secondLastName, { maxLength, charset })) {
    out.push(issue('secondLastName', 'name'));
  }
  const maxCombined = nameRules.maxCombinedLength;
  if (
    isFiniteNumber(maxCombined) &&
    maxCombined > 0 &&
    typeof t.firstName === 'string' &&
    typeof t.lastName === 'string'
  ) {
    const length = combinedNameLength(t, type);
    if (length > maxCombined) {
      out.push(issue('lastName', 'nameLength', { max: maxCombined, length }));
    }
  }

  if (type === 'SRC' && rules.seniorDate && isDateStr(t.dob)) {
    const age = ageAtDate(t.dob, rules.seniorDate);
    if (age >= 0 && age < SENIOR_MIN_AGE) {
      out.push(
        issue('dob', 'ageForType', {
          expected: 'SRC',
          actual: 'ADT',
          age,
          min: SENIOR_MIN_AGE,
          travelDate: rules.seniorDate,
        })
      );
    }
  }

  if (!isEmpty(t.genderDetail) && !GENDER_DETAILS.includes(t.genderDetail)) {
    out.push(issue('genderDetail', 'enum', { allowed: [...GENDER_DETAILS] }));
  }

  // documents
  const documents = Array.isArray(t.documents) ? t.documents : [];
  const seenDocuments = new Map();
  documents.forEach((doc, i) => {
    if (!isPlainObject(doc)) return;
    const base = `documents[${i}]`;
    for (const key of ['birthCountry', 'validityCountry']) {
      if (
        !isEmpty(doc[key]) &&
        !(typeof doc[key] === 'string' && COUNTRY_RE.test(doc[key].trim()))
      ) {
        out.push(issue(`${base}.${key}`, 'pattern'));
      }
    }
    for (const key of ['issuanceLocation', 'birthPlace']) {
      if (isEmpty(doc[key])) continue;
      if (typeof doc[key] !== 'string') {
        out.push(issue(`${base}.${key}`, 'type', { expected: 'string', actual: typeof doc[key] }));
      } else if (doc[key].trim().length > MAX_PLACE_LENGTH) {
        out.push(issue(`${base}.${key}`, 'maxLength', { max: MAX_PLACE_LENGTH }));
      }
    }
    if (doc.holder !== undefined && doc.holder !== null && typeof doc.holder !== 'boolean') {
      out.push(issue(`${base}.holder`, 'type', { expected: 'boolean', actual: typeof doc.holder }));
    }
    const number = str(doc.number);
    if (number && typeof doc.type === 'string') {
      const key = `${doc.type}|${number.replace(/\s+/g, '').toUpperCase()}`;
      if (seenDocuments.has(key)) {
        out.push(issue(`${base}.number`, 'duplicate', { of: seenDocuments.get(key) }));
      } else seenDocuments.set(key, i);
    }
  });
  if (documents.length > 0) {
    for (const rule of rules.documents) {
      if (rule.required !== true) continue;
      const types = Array.isArray(rule.types) ? rule.types : [];
      const identity = types.filter((x) => x !== 'visa');
      const accepted = identity.length ? identity : types;
      if (accepted.length === 0) continue;
      if (!documents.some((doc) => isPlainObject(doc) && accepted.includes(doc.type))) {
        out.push(issue('documents', 'documentRequired', { types: [...accepted] }));
      }
    }
  }

  // loyalty
  const loyalty = Array.isArray(t.loyalty) ? t.loyalty : [];
  if (loyalty.length > MAX_LOYALTY) out.push(issue('loyalty', 'maxLength', { max: MAX_LOYALTY }));
  const seenAirlines = new Map();
  loyalty.forEach((account, i) => {
    if (!isPlainObject(account)) return;
    const airline = str(account.airline) ? String(account.airline).trim().toUpperCase() : undefined;
    if (!airline) return;
    if (seenAirlines.has(airline)) {
      out.push(issue(`loyalty[${i}].airline`, 'duplicate', { of: seenAirlines.get(airline) }));
    } else seenAirlines.set(airline, i);
    const number = str(account.number);
    const programme = env.programmes ? env.programmes.get(airline) : undefined;
    if (number && programme && programme.re && !matchesProgramme(programme.re, number)) {
      out.push(
        issue(`loyalty[${i}].number`, 'loyaltyNumber', { airline, pattern: programme.pattern })
      );
    }
  });

  // special assistance
  const assistance = Array.isArray(t.assistance) ? t.assistance : [];
  const seenCodes = new Map();
  assistance.forEach((raw, i) => {
    const code = str(raw);
    if (!code) return;
    const upper = code.toUpperCase();
    const known = env.assistance ? env.assistance.has(upper) : CODE_RE.test(code);
    // What was typed is not echoed: it may be free text about the traveler's health.
    if (!known) out.push(issue(`assistance[${i}]`, 'assistanceCode'));
    if (seenCodes.has(upper)) {
      out.push(issue(`assistance[${i}]`, 'duplicate', { of: seenCodes.get(upper) }));
    } else seenCodes.set(upper, i);
  });

  // meal preference
  const meal = str(t.mealPref);
  if (meal) {
    const upper = meal.toUpperCase();
    const known = env.meals ? env.meals.has(upper) : CODE_RE.test(meal);
    if (!known) out.push(issue('mealPref', 'mealCode'));
  }
  return out;
}

/**
 * A membership number against a programme pattern (spaces ignored, upper case tried too).
 * @param {RegExp} re @param {string} number
 * @returns {boolean}
 */
function matchesProgramme(re, number) {
  const compact = number.replace(/\s+/g, '');
  return re.test(compact) || re.test(compact.toUpperCase());
}

/**
 * Every issue of one traveler (paths relative to the traveler). See `validate` of the module.
 * @param {unknown} traveler
 * @param {TravelerValidationOptions|undefined} options
 * @param {ValidationEnv} env
 * @returns {ValidationIssue[]}
 * @throws {ValidationError} for a malformed date option or inconsistent age rules
 */
function travelerIssues(traveler, options, env) {
  const o = isPlainObject(options) ? options : {};
  const requirements = isPlainObject(o.requirements) ? o.requirements : undefined;
  const slot = isPlainObject(o.slot) ? o.slot : undefined;
  const travelDate = optionalDate(o.travelDate, 'travelDate');
  const lastTravelDate = optionalDate(o.lastTravelDate, 'lastTravelDate');
  if (travelDate && lastTravelDate && lastTravelDate < travelDate) {
    throw invalid('lastTravelDate must not be before travelDate', [
      {
        path: 'lastTravelDate',
        code: 'invalid_range',
        message: 'lastTravelDate must not be before travelDate',
      },
    ]);
  }
  // A document must still be valid when the last flight leaves. Ages are taken where the age rules
  // say (`AgeRules.refDate`): at the departure of the trip, or — `'return'` — of its last segment.
  const lastDate = lastTravelDate || travelDate;
  const firstDate = travelDate || lastTravelDate;
  const ageRules =
    requirements && isPlainObject(requirements.ageRules) ? requirements.ageRules : undefined;
  const ageDate = ageRules && ageRules.refDate === 'return' ? lastDate : firstDate;
  const source = isPlainObject(traveler) ? traveler : undefined;
  const type = paxTypeOf(slot && slot.type) || paxTypeOf(source && source.type);
  const effective = effectiveRequirements(requirements, type, slot, o.international === true);

  /** @type {import('../utils/validation.js').ValidationContext} */
  const context = { today: env.today };
  if (lastDate) context.travelDate = lastDate;
  let issues = runSchema(
    schemas.traveler(effective.requirements, type),
    traveler,
    context
  ).issues.slice();
  if (source && type && ageDate && ageDate !== lastDate) {
    // The schema knows one travel date (the documents'): the age check is redone at its own.
    issues = issues.filter((it) => !(it.path === 'dob' && it.code === 'ageForType'));
    if (isDateStr(source.dob) && source.dob <= env.today) {
      for (const it of travelerMatchesSlot(source, { type }, ageRules, ageDate)) {
        issues.push(issue(it.path, it.code, it.params));
      }
    }
  }
  if (source) {
    issues.push(
      ...extraTravelerIssues(
        source,
        {
          type,
          requirements: effective.requirements,
          documents: effective.documents,
          // A senior fare needs the age when the trip starts.
          seniorDate: firstDate,
        },
        env
      )
    );
  }
  return dedupe(issues);
}

/**
 * Assign a slot to every traveler: by `slotId` first, then — for travelers without one — the first
 * free slot of their type in slot order, and at last whatever slot is still free (so a traveler who
 * fits no remaining slot is reported against that slot's type instead of being skipped).
 * @param {unknown[]} travelers @param {PassengerSlot[]|undefined} slots
 * @returns {(PassengerSlot|undefined)[]}
 */
function matchSlots(travelers, slots) {
  /** @type {(PassengerSlot|undefined)[]} */
  const out = travelers.map(() => undefined);
  if (!slots) return out;
  const taken = new Set();
  /** @param {number} i @param {PassengerSlot|undefined} slot */
  const take = (i, slot) => {
    if (!slot) return;
    out[i] = slot;
    taken.add(slot.id);
  };
  travelers.forEach((t, i) => {
    const id = isPlainObject(t) ? str(t.slotId) : undefined;
    if (id)
      take(
        i,
        slots.find((s) => s.id === id)
      );
  });
  const unplaced = (t, i) => !out[i] && isPlainObject(t) && !str(t.slotId);
  travelers.forEach((t, i) => {
    const type = unplaced(t, i) ? paxTypeOf(/** @type {any} */ (t).type) : undefined;
    if (type)
      take(
        i,
        slots.find((s) => !taken.has(s.id) && s.type === type)
      );
  });
  travelers.forEach((t, i) => {
    if (unplaced(t, i))
      take(
        i,
        slots.find((s) => !taken.has(s.id))
      );
  });
  return out;
}

/**
 * Every issue of a traveler list and its contact. See `validateAll` of the module.
 * @param {unknown} travelers @param {unknown} contact
 * @param {TravelersValidationContext|undefined} vctx @param {ValidationEnv} env
 * @returns {ValidationIssue[]}
 */
function allIssues(travelers, contact, vctx, env) {
  const o = isPlainObject(vctx) ? vctx : {};
  const requirements = isPlainObject(o.requirements) ? o.requirements : undefined;
  const slots = Array.isArray(o.slots)
    ? /** @type {PassengerSlot[]} */ (o.slots.filter((s) => isPlainObject(s) && str(s.id)))
    : undefined;
  /** @type {ValidationIssue[]} */
  const issues = [];
  /** @type {unknown[]} */
  let list = [];
  if (Array.isArray(travelers)) list = travelers;
  else if (travelers === undefined || travelers === null)
    issues.push(issue('travelers', 'required'));
  else issues.push(issue('travelers', 'type', { expected: 'array', actual: typeof travelers }));
  if (Array.isArray(travelers) && travelers.length === 0) {
    issues.push(issue('travelers', 'required'));
  }

  const assigned = matchSlots(list, slots);
  list.forEach((t, i) => {
    const own = travelerIssues(
      t,
      {
        requirements,
        slot: assigned[i],
        travelDate: o.travelDate,
        lastTravelDate: o.lastTravelDate,
        international: o.international,
      },
      env
    );
    for (const it of own) issues.push({ ...it, path: joinPath(`travelers[${i}]`, it.path) });
  });

  // every slot filled exactly once
  if (slots) {
    if (list.length > 0 && list.length !== slots.length) {
      issues.push(
        issue('travelers', 'travelerCount', { expected: slots.length, actual: list.length })
      );
    }
    const firstUse = new Map();
    list.forEach((t, i) => {
      const slot = assigned[i];
      if (!slot) {
        if (isPlainObject(t) && str(t.slotId)) {
          issues.push(issue(`travelers[${i}].slotId`, 'unknownSlot', { slotId: t.slotId }));
        }
        return;
      }
      if (firstUse.has(slot.id)) {
        issues.push(issue(`travelers[${i}].slotId`, 'duplicate', { of: firstUse.get(slot.id) }));
      } else firstUse.set(slot.id, i);
    });
  }

  // the same person, document or loyalty account twice
  const people = new Map();
  const papers = new Map();
  const accounts = new Map();
  list.forEach((t, i) => {
    if (!isPlainObject(t)) return;
    const first = nameKey(t.firstName);
    const last = nameKey(t.lastName);
    if (first && last && isDateStr(t.dob)) {
      const key = `${first}|${last}|${t.dob}`;
      if (people.has(key)) {
        issues.push(issue(`travelers[${i}]`, 'duplicateTraveler', { of: people.get(key) }));
      } else people.set(key, i);
    }
    (Array.isArray(t.documents) ? t.documents : []).forEach((doc, j) => {
      const number = isPlainObject(doc) ? str(doc.number) : undefined;
      if (!number || typeof doc.type !== 'string') return;
      const key =
        `${doc.type}|${str(doc.issuingCountry) || ''}|${number.replace(/\s+/g, '')}`.toUpperCase();
      if (papers.has(key) && papers.get(key) !== i) {
        issues.push(
          issue(`travelers[${i}].documents[${j}].number`, 'duplicateDocument', {
            of: papers.get(key),
          })
        );
      } else papers.set(key, i);
    });
    (Array.isArray(t.loyalty) ? t.loyalty : []).forEach((account, j) => {
      const number = isPlainObject(account) ? str(account.number) : undefined;
      const airline = isPlainObject(account) ? str(account.airline) : undefined;
      if (!number || !airline) return;
      const key = `${airline}|${number.replace(/\s+/g, '')}`.toUpperCase();
      if (accounts.has(key) && accounts.get(key) !== i) {
        issues.push(
          issue(`travelers[${i}].loyalty[${j}].number`, 'duplicate', { of: accounts.get(key) })
        );
      } else accounts.set(key, i);
    });
  });

  // adults, lap infants and seats
  const ageRules =
    requirements && isPlainObject(requirements.ageRules) ? requirements.ageRules : {};
  const infantPerAdult =
    isFiniteNumber(ageRules.infantPerAdult) && ageRules.infantPerAdult >= 0
      ? ageRules.infantPerAdult
      : 1;
  const maxPax = isFiniteNumber(ageRules.maxPax) && ageRules.maxPax > 0 ? ageRules.maxPax : 9;
  /** @type {(PaxType|undefined)[]} */
  const types = list.map((t, i) => {
    const slot = assigned[i];
    return paxTypeOf(slot && slot.type) || paxTypeOf(isPlainObject(t) ? t.type : undefined);
  });
  const adults = types.filter((x) => x && AGE_CLASS[x] === 'ADT').length;
  const lapInfants = types.filter((x) => x === 'INF').length;
  const minors = types.filter((x) => x && AGE_CLASS[x] !== 'ADT').length;
  const seated = types.filter((x) => x && x !== 'INF').length;
  if (minors > 0 && adults === 0) issues.push(issue('travelers', 'adultRequired'));
  if (adults > 0 && lapInfants > adults * infantPerAdult) {
    issues.push(
      issue('travelers', 'infantsPerAdult', { max: adults * infantPerAdult, infantPerAdult })
    );
  }
  if (seated > maxPax) issues.push(issue('travelers', 'maxPassengers', { max: maxPax, seated }));
  const perAdult = new Map();
  list.forEach((t, i) => {
    if (!isPlainObject(t) || types[i] !== 'INF') return;
    const adultId = str(t.associatedAdultId);
    if (!adultId) return;
    const adult = list.findIndex(
      (a, j) =>
        isPlainObject(a) &&
        types[j] !== undefined &&
        AGE_CLASS[/** @type {PaxType} */ (types[j])] === 'ADT' &&
        (a.id === adultId || a.slotId === adultId || (assigned[j] && assigned[j].id === adultId))
    );
    if (adult < 0) {
      issues.push(issue(`travelers[${i}].associatedAdultId`, 'associatedAdult', { id: adultId }));
      return;
    }
    const count = (perAdult.get(adult) || 0) + 1;
    perAdult.set(adult, count);
    if (count > infantPerAdult) {
      issues.push(
        issue(`travelers[${i}].associatedAdultId`, 'infantsPerAdult', {
          max: infantPerAdult,
          infantPerAdult,
        })
      );
    }
  });

  // exactly one contact
  let one = contact;
  if (Array.isArray(contact)) {
    if (contact.length === 1) one = contact[0];
    else {
      one = undefined;
      issues.push(issue('contact', 'contactCount', { expected: 1, actual: contact.length }));
    }
  }
  if (!Array.isArray(contact) || contact.length === 1) {
    issues.push(
      ...runSchema(schemas.contact(requirements), one, { path: 'contact', today: env.today }).issues
    );
    if (
      isPlainObject(one) &&
      !isEmpty(one.gst) &&
      requirements &&
      requirements.gstAvailable === false
    ) {
      issues.push(issue('contact.gst', 'notAllowed'));
    }
  }
  return dedupe(issues);
}

/**
 * Issues of a profile handed to `create` (whole profile) or `update` (a patch, validated on top of
 * the cached profile when there is one and reported for the patched fields only). Names (letters
 * of any alphabet), gender, date of birth, documents (any `TravelDocument` type; an unchanged
 * document already on file is not re‑checked for expiry), loyalty, preferences, `relation`,
 * `isDefault`.
 * @param {Record<string, any>} input
 * @param {{ partial: boolean, base?: Readonly<TravelerProfile>, env: ValidationEnv }} how
 * @returns {ValidationIssue[]}
 */
function profileIssues(input, how) {
  const { partial, base, env } = how;
  /** @type {Record<string, any>} */
  const candidate = partial && base ? { ...base, ...input } : { ...input };
  const givenType = candidate.type;
  const type = paxTypeOf(givenType);
  const schemaType = type || 'ADT';
  const probe = type ? candidate : { ...candidate, type: schemaType };
  const requirements = {
    // A saved profile may spell names in any alphabet; the itinerary's own rules apply at checkout.
    nameRules: { maxLength: MAX_NAME_LENGTH, charset: 'any' },
    perType: {
      [schemaType]: { fields: [], documents: [{ types: [...DOCUMENT_TYPES], required: false }] },
    },
  };
  /** @type {ValidationIssue[]} */
  let issues = runSchema(schemas.traveler(requirements, schemaType), probe, {
    today: env.today,
  }).issues.slice();
  if (!type && !isEmpty(givenType)) issues.push(issue('type', 'enum', { allowed: [...PAX_TYPES] }));
  issues.push(
    ...extraTravelerIssues(
      probe,
      {
        type,
        requirements,
        documents: requirements.perType[schemaType].documents,
        seniorDate: undefined,
      },
      env
    )
  );
  if (!isEmpty(candidate.relation)) {
    if (typeof candidate.relation !== 'string') {
      issues.push(
        issue('relation', 'type', { expected: 'string', actual: typeof candidate.relation })
      );
    } else if (candidate.relation.trim().length > MAX_RELATION_LENGTH) {
      issues.push(issue('relation', 'maxLength', { max: MAX_RELATION_LENGTH }));
    }
  }
  if (
    candidate.isDefault !== undefined &&
    candidate.isDefault !== null &&
    typeof candidate.isDefault !== 'boolean'
  ) {
    issues.push(
      issue('isDefault', 'type', { expected: 'boolean', actual: typeof candidate.isDefault })
    );
  }

  // A document that is on file, unchanged, is not rejected for having expired since.
  const before = base && Array.isArray(base.documents) ? base.documents : [];
  issues = issues.filter((it) => {
    if (it.code !== 'future') return true;
    const m = /^documents\[(\d+)\]\.expiry$/.exec(it.path);
    if (!m) return true;
    const doc = Array.isArray(candidate.documents) ? candidate.documents[Number(m[1])] : undefined;
    if (!isPlainObject(doc) || !str(doc.id)) return true;
    return !before.some((d) => d.id === doc.id && d.expiry === doc.expiry);
  });

  if (partial) {
    issues = issues.filter(
      (it) =>
        hasOwn(input, topKey(it.path)) ||
        (it.code === 'nameLength' && (hasOwn(input, 'firstName') || hasOwn(input, 'lastName')))
    );
  }
  return dedupe(issues);
}

/**
 * Issues of one travel document (paths relative to the document): `schemas.document` with every
 * document type allowed, plus the extras of `extraTravelerIssues`. A patch is validated on top of
 * the document on file and reported for the patched fields only.
 * @param {Record<string, any>} input
 * @param {{ partial: boolean, base?: Readonly<TravelDocument>, env: ValidationEnv }} how
 * @returns {ValidationIssue[]}
 */
function documentIssues(input, how) {
  const { partial, base, env } = how;
  const candidate = partial && base ? { ...base, ...input } : { ...input };
  /** @type {ValidationIssue[]} */
  let issues = runSchema(schemas.document({ types: [...DOCUMENT_TYPES] }), candidate, {
    today: env.today,
  }).issues.slice();
  const extras = extraTravelerIssues(
    { documents: [candidate] },
    { type: undefined, requirements: {}, documents: [], seniorDate: undefined },
    env
  );
  for (const it of extras) {
    issues.push({ ...it, path: it.path.replace(/^documents\[0\]\.?/, '') });
  }
  if (partial) issues = issues.filter((it) => hasOwn(input, topKey(it.path)));
  return dedupe(issues);
}

// ── reference rows ───────────────────────────────────────────────────────────────────────────────

/** @param {unknown} data @returns {LoyaltyProgramme[]} @throws {ApiError} */
function asProgrammes(data) {
  if (!Array.isArray(data)) throw malformed('loyalty programme list');
  /** @type {LoyaltyProgramme[]} */
  const out = [];
  for (const row of data) {
    if (!isPlainObject(row)) continue;
    const airline = str(row.airline);
    if (!airline) continue;
    out.push({
      airline: airline.toUpperCase(),
      name: str(row.name) || airline.toUpperCase(),
      pattern: typeof row.pattern === 'string' ? row.pattern : '',
    });
  }
  return out;
}

/** @param {unknown} data @returns {AssistanceCode[]} @throws {ApiError} */
function asAssistanceCodes(data) {
  if (!Array.isArray(data)) throw malformed('special assistance list');
  /** @type {AssistanceCode[]} */
  const out = [];
  for (const row of data) {
    if (!isPlainObject(row)) continue;
    const code = str(row.code);
    if (!code) continue;
    out.push({
      code: code.toUpperCase(),
      label: str(row.label) || code.toUpperCase(),
      requiresNote: row.requiresNote === true,
    });
  }
  return out;
}

/** @param {unknown} data @returns {{ code: string, label: string }[]} @throws {ApiError} */
function asMealCodes(data) {
  if (!Array.isArray(data)) throw malformed('meal list');
  /** @type {{ code: string, label: string }[]} */
  const out = [];
  for (const row of data) {
    if (!isPlainObject(row)) continue;
    const code = str(row.code);
    if (!code) continue;
    out.push({ code: code.toUpperCase(), label: str(row.label) || code.toUpperCase() });
  }
  return out;
}

/**
 * Programme patterns compiled once per list; an unusable backend pattern checks nothing.
 * @param {LoyaltyProgramme[]} programmes
 * @returns {Map<string, { pattern: string, re: RegExp|null }>}
 */
function compileProgrammes(programmes) {
  /** @type {Map<string, { pattern: string, re: RegExp|null }>} */
  const out = new Map();
  for (const p of programmes) {
    let re = null;
    if (p.pattern) {
      try {
        re = new RegExp(p.pattern);
      } catch {
        re = null;
      }
    }
    out.set(p.airline, { pattern: p.pattern, re });
  }
  return out;
}

// ── module factory ───────────────────────────────────────────────────────────────────────────────

/**
 * Create the `travelers` module (`client.travelers`). Registers the `travelers` slice (flagged
 * `secret`, so traveler PII stays out of `store.snapshot()` and devtools payloads; `drafts` is
 * persisted to session storage only when `config.persist.drafts` is on) and listens to
 * `auth:login|logout|expired`: the profiles of a previous user are dropped and their requests
 * aborted, and the drafts go with a sign‑out or when another known user signs in (they survive a
 * guest signing in and an expired session of the same user). The profile functions are guarded
 * under `travelers.<fn>` (`'auth'` by default); the pure helpers, the drafts and the reference
 * lookups stay `'open'` unless the access policy names them explicitly (docs/api/01-core.md §1.1).
 * Effects: state `travelers` (initial / hydrate) · listeners on `ctx.events` until `destroy()`.
 * @param {import('../core/context.js').ModuleContext} ctx
 * @returns {TravelersApi}
 */
export function createTravelersModule(ctx) {
  const persistDrafts = Boolean(
    ctx.config && isPlainObject(ctx.config.persist) && ctx.config.persist.drafts === true
  );
  ctx.store.registerSlice(SLICE, {
    initial: INITIAL,
    secret: true,
    ...(persistDrafts ? { persist: { storage: 'session', pick: ['drafts'] } } : {}),
  });

  let destroyed = false;
  /** Bumped when the signed‑in user changes: an answer of an older generation is never used. */
  let generation = 0;
  /**
   * Abort handles of the module's requests in flight (`profile`: a `/v1/me/travelers…` request,
   * which belongs to the signed‑in user).
   * @type {Set<{ controller: AbortController, profile: boolean }>}
   */
  const inflight = new Set();
  /** Number of the profile request issued last: answers are stored in issue order, not arrival order. */
  let issued = 0;
  /** Issue number of the latest‑issued list in the store: it decided about every profile then. */
  let listAt = 0;
  /**
   * Per profile id, the issue number of the request whose answer wrote — or removed — it after
   * that list was asked for.
   * @type {Map<string, number>}
   */
  const writtenAt = new Map();
  /** The latest‑issued request that said which profile is the default (`''`: none / unknown). */
  let defaultAt = { seq: 0, id: '' };
  /**
   * Reference lists fetched so far, with the locale their labels came in.
   * @type {Map<string, { at: number, locale: string, value: any, compiled?: any }>}
   */
  const memo = new Map();

  // ── session ──

  /** @returns {boolean} */
  function isAuthenticated() {
    return Boolean(
      ctx.auth && typeof ctx.auth.isAuthenticated === 'function' && ctx.auth.isAuthenticated()
    );
  }

  /** The signed‑in user's id (`''` when unknown), `null` when nobody is signed in. */
  function sessionKey() {
    if (!isAuthenticated()) return null;
    const user = typeof ctx.auth.getUser === 'function' ? ctx.auth.getUser() : null;
    return (user && str(user.id)) || '';
  }

  let owner = sessionKey();
  /** The known user who was signed in last: the drafts in the slice were typed in their session. */
  let draftOwner = owner || null;

  /**
   * The session changed. Another user (or nobody) is signed in now: forget the profiles of the
   * previous one and stop their requests. A sign‑out, or the arrival of another known user, also
   * takes the drafts — they hold what the previous customer typed.
   * @param {{ type?: string }} [event]
   */
  function onSessionChange(event) {
    const type = isPlainObject(event) ? event.type : undefined;
    const next = sessionKey();
    const signedOut = type === 'auth:logout';
    // A login whose user is unknown cannot be told from another user's.
    const replaced = signedOut || next !== owner || (next === '' && type === 'auth:login');
    if (!replaced) return;
    const stranger = Boolean(next) && draftOwner !== null && next !== draftOwner;
    owner = next;
    if (signedOut) draftOwner = null;
    else if (next) draftOwner = next;
    generation += 1;
    abortRequests('session_changed', true);
    writtenAt.clear();
    listAt = issued;
    defaultAt = { seq: issued, id: '' };
    const dropDrafts = signedOut || stranger;
    commit((s) => {
      const hadProfiles = s.loaded || s.profiles.length > 0;
      const hadDrafts =
        dropDrafts && Object.keys(s.drafts).length + Object.keys(s.draftSecrets).length > 0;
      if (!hadProfiles && !hadDrafts) return s;
      return {
        ...s,
        profiles: INITIAL.profiles,
        loaded: false,
        ...(hadDrafts ? { drafts: INITIAL.drafts, draftSecrets: INITIAL.draftSecrets } : {}),
      };
    }, 'travelers/session');
  }

  const offSession = ctx.events.on(['auth:login', 'auth:logout', 'auth:expired'], onSessionChange);

  // ── state ──

  /** @returns {TravelersState} the slice, with every member of the expected kind */
  function slice() {
    const s = /** @type {any} */ (ctx.store.get(SLICE));
    if (!isPlainObject(s)) return INITIAL;
    return {
      profiles: Array.isArray(s.profiles) ? s.profiles : INITIAL.profiles,
      loaded: s.loaded === true,
      drafts: isPlainObject(s.drafts) ? s.drafts : INITIAL.drafts,
      draftSecrets: isPlainObject(s.draftSecrets) ? s.draftSecrets : INITIAL.draftSecrets,
    };
  }

  /**
   * @param {(s: TravelersState) => TravelersState} updater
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

  /** @returns {number} the issue number of the profile request that is about to be sent */
  function nextIssue() {
    issued += 1;
    return issued;
  }

  /**
   * Write answered profiles to the store, "last issued wins" per profile: a profile that a
   * later‑issued request already wrote, removed or — a list — did not hold is left as it is, so a
   * slow answer never undoes a newer one. A `whole` answer (the list) replaces everything else and
   * marks the slice loaded. Exactly one profile is the default: the one named by the latest‑issued
   * request that named any (`makeDefault`, else an answered profile flagged `isDefault`).
   * @param {Readonly<TravelerProfile>[]} answered
   * @param {number} seq  issue number of the answered request
   * @param {string} action
   * @param {{ whole?: boolean, makeDefault?: string }} [how]
   */
  function storeProfiles(answered, seq, action, how = {}) {
    const whole = how.whole === true;
    const overtaken = (/** @type {string} */ id) =>
      (writtenAt.has(id) ? /** @type {number} */ (writtenAt.get(id)) : listAt) > seq;
    const applied = answered.filter((p) => !overtaken(p.id));
    if (!whole && !how.makeDefault && applied.length === 0) return;
    const stored = slice().profiles;
    /** @type {Readonly<TravelerProfile>[]} */
    let next;
    if (whole) {
      const byId = new Map(stored.map((p) => [p.id, p]));
      const listed = new Set(answered.map((p) => p.id));
      next = [];
      for (const p of answered) {
        // Written since by a later request: that version stands. Removed since: it stays out.
        const kept = overtaken(p.id) ? byId.get(p.id) : p;
        if (kept) next.push(kept);
      }
      // Saved or read after the list was asked for.
      for (const p of stored) if (!listed.has(p.id) && overtaken(p.id)) next.push(p);
    } else {
      next = stored.slice();
      for (const p of applied) {
        const at = next.findIndex((q) => q.id === p.id);
        if (at >= 0) next[at] = p;
        else next.push(p);
      }
    }
    for (const p of applied) writtenAt.set(p.id, seq);
    if (whole && seq > listAt) {
      // The list speaks for every profile as of `seq`: older marks have done their job.
      listAt = seq;
      for (const [id, at] of writtenAt) if (at <= seq) writtenAt.delete(id);
    }
    if (seq > defaultAt.seq) {
      const claims = applied.filter((p) => p.isDefault === true);
      if (how.makeDefault) defaultAt = { seq, id: how.makeDefault };
      else if (claims.length > 0) defaultAt = { seq, id: claims[claims.length - 1].id };
      else if (whole || applied.some((p) => p.id === defaultAt.id)) defaultAt = { seq, id: '' };
    }
    if (defaultAt.id) {
      const chosen = defaultAt.id;
      next = next.map((p) =>
        (p.isDefault === true) === (p.id === chosen)
          ? p
          : deepFreeze({ ...p, isDefault: p.id === chosen })
      );
    }
    const profiles = Object.freeze(next);
    commit((s) => (whole ? { ...s, profiles, loaded: true } : { ...s, profiles }), action);
  }

  /**
   * A profile is gone on the backend (deleted, or a request for it answered "not found"): drop it
   * from the store and keep the answer of every request issued so far from bringing it back.
   * @param {string} id @param {string} action
   * @returns {boolean} whether the store held it
   */
  function forgetProfile(id, action) {
    const mark = nextIssue();
    writtenAt.set(id, mark);
    if (defaultAt.id === id) defaultAt = { seq: mark, id: '' };
    const held = slice().profiles.some((p) => p.id === id);
    if (held) {
      commit(
        (s) => ({ ...s, profiles: Object.freeze(s.profiles.filter((p) => p.id !== id)) }),
        action
      );
    }
    return held;
  }

  /** @param {string} id @returns {Readonly<TravelerProfile>|undefined} the cached profile */
  function cached(id) {
    return slice().profiles.find((p) => p.id === id);
  }

  /** @param {TravelersChange} payload */
  function emitChanged(payload) {
    ctx.events.emit('travelers:changed', payload);
  }

  // ── plumbing ──

  /** @param {string} reason @returns {AbortError} */
  function aborted(reason) {
    return new AbortError(
      reason === 'destroyed'
        ? 'The travelers module was destroyed'
        : 'The signed-in user changed while the travelers request was running',
      { reason }
    );
  }

  /** @throws {AbortError} once the module is destroyed */
  function alive() {
    if (destroyed) throw aborted('destroyed');
  }

  /**
   * @param {number} gen  the generation a piece of work started in
   * @throws {AbortError} when the module was destroyed or the signed‑in user changed since
   */
  function current(gen) {
    alive();
    if (gen !== generation) throw aborted('session_changed');
  }

  /**
   * Abort the module's requests in flight (only the profile ones with `profileOnly`), each with an
   * `AbortError` of its own carrying `reason`.
   * @param {string} reason @param {boolean} profileOnly
   */
  function abortRequests(reason, profileOnly) {
    for (const entry of Array.from(inflight)) {
      if (profileOnly && !entry.profile) continue;
      inflight.delete(entry);
      try {
        entry.controller.abort(aborted(reason));
      } catch {
        // a listener of the signal failed: the request is aborted all the same
      }
    }
  }

  /**
   * Send one request and hand its outcome back only while it still belongs. The request runs under
   * an abort signal of the module (next to the caller's `opts.signal`), so `destroy()` — and, for a
   * profile request, a change of the signed‑in user — stops it whatever tag it carries, even
   * before it reaches the network (it would otherwise leave with the next user's credentials); an
   * answer or failure that still arrives afterwards is replaced by an `AbortError`.
   * @template T
   * @param {boolean} profile  a `/v1/me/travelers…` request (tied to the signed‑in user)
   * @param {(options: Record<string, unknown>) => Promise<T>} run
   * @param {Record<string, unknown>} options
   * @returns {Promise<T>}
   * @throws {AbortError}
   * @throws {ValidationError} when `options.signal` is not an abort signal
   */
  async function send(profile, run, options) {
    alive();
    const gen = generation;
    const given = /** @type {any} */ (options.signal);
    if (given !== undefined && given !== null && typeof given.aborted !== 'boolean') {
      throw invalid('signal must be an AbortSignal', [
        issue('signal', 'type', { expected: 'AbortSignal' }),
      ]);
    }
    const entry = { controller: new AbortController(), profile };
    const signal = combineSignals(given, entry.controller.signal);
    inflight.add(entry);
    try {
      const res = await run({ ...options, signal });
      if (profile) current(gen);
      else alive();
      return res;
    } catch (e) {
      if (!(e instanceof AbortError)) {
        if (profile) current(gen);
        else alive();
      }
      throw e;
    } finally {
      inflight.delete(entry);
      // Settled: aborting the handle now only releases what the combined signal holds on the
      // caller's (a long‑lived `opts.signal` would otherwise collect one listener per request).
      entry.controller.abort();
    }
  }

  /**
   * Options of one profile request: the module tag, then the caller's `RequestOpts`, then what the
   * call fixes. Never cached, whatever the caller asks: the HTTP cache is backed by storage and a
   * profile is PII.
   * @param {RequestOpts|undefined} opts @param {Record<string, unknown>} [extra]
   * @returns {Record<string, unknown>}
   */
  function profileOpts(opts, extra) {
    const given = isPlainObject(opts) ? opts : {};
    return { tag: TAG, ...given, ...(extra || {}), cache: false };
  }

  /**
   * The failure of a request for one profile, to be rethrown. When the backend says the profile
   * does not exist, the cached copy is dropped first (emit `travelers:changed` when there was one):
   * the store must not keep a profile nobody can read, change or delete.
   * @param {unknown} error @param {string} id
   * @returns {unknown} `error`
   */
  function missing(error, id) {
    if (error instanceof NotFoundError && forgetProfile(id, 'travelers/missing')) {
      emitChanged({ reason: 'removed', id, ids: [id] });
    }
    return error;
  }

  /** @returns {ValidationEnv} today and whatever reference lists were fetched so far */
  function validationEnv() {
    const programmes = memo.get('programmes');
    const assistance = memo.get('assistance');
    /** @type {Set<string>|null} */
    let meals = null;
    if (memo.has('meals:')) {
      meals = new Set();
      for (const [key, entry] of memo) {
        if (key.startsWith('meals:')) for (const m of entry.value) meals.add(m.code);
      }
    }
    return {
      today: todayIn(undefined, ctx.now()),
      programmes: programmes ? programmes.compiled : null,
      assistance: assistance ? assistance.compiled : null,
      meals,
    };
  }

  /**
   * The updated profile out of a sub‑resource answer, stored. When the backend answered with the
   * sub‑resource itself (or nothing) the profile is read back; should that fail, the list is
   * marked not loaded, so that the next `list()` fetches what the store could not be given.
   * @param {unknown} data @param {string} id @param {RequestOpts|undefined} opts
   * @param {number} seq  issue number of the request that changed the sub‑resource
   * @param {string} action
   * @returns {Promise<Readonly<TravelerProfile>>}
   */
  async function settleProfile(data, id, opts, seq, action) {
    const answered = toProfile(data);
    if (answered && answered.id === id) {
      storeProfiles([answered], seq, action);
      return answered;
    }
    const readSeq = nextIssue();
    try {
      const res = await send(
        true,
        (o) => ctx.http.get(ctx.endpoints.get('travelers.get', { id }), o),
        profileOpts(opts)
      );
      const profile = asProfile(res.data);
      storeProfiles([profile], readSeq, action);
      return profile;
    } catch (e) {
      commit((s) => (s.loaded ? { ...s, loaded: false } : s), `${action}/unread`);
      throw e;
    }
  }

  // ── profiles ──

  /**
   * Saved profiles of the signed‑in customer, from the store once loaded (`fresh` refetches).
   * Resolves `[]` without a request when nobody is signed in. A profile saved, changed or removed
   * while the list was on its way keeps its newer state. Effects: net `GET /v1/me/travelers`
   * (first call or `fresh`) · state `travelers.profiles`, `travelers.loaded`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile[]>}
   */
  async function listProfiles(options = {}, opts = {}) {
    alive();
    if (!isAuthenticated()) return [];
    const o = isPlainObject(options) ? options : {};
    const s = slice();
    if (s.loaded && o.fresh !== true) return s.profiles.map((p) => clone(p));
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) => ctx.http.get(ctx.endpoints.get('travelers.list'), ro),
      profileOpts(opts)
    );
    storeProfiles(asProfileList(res.data), seq, 'travelers/list', { whole: true });
    return slice().profiles.map((p) => clone(p));
  }

  /**
   * One saved profile, from the store when it is there. Effects: net `GET /v1/me/travelers/{id}`
   * (miss only) · state `travelers.profiles`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>}
   * @throws {ValidationError} when `id` is empty
   */
  async function get(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const hit = cached(key);
    if (hit) return clone(hit);
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) => ctx.http.get(ctx.endpoints.get('travelers.get', { id: key }), ro),
      profileOpts(opts)
    );
    const profile = asProfile(res.data);
    storeProfiles([profile], seq, 'travelers/get');
    return clone(profile);
  }

  /**
   * Save a new profile. `type` defaults to the passenger type of the date of birth today. The
   * request is sent once (no `Idempotency-Key`, so `http` never retries it) unless the caller
   * passes `opts.idempotencyKey`. Effects: net `POST /v1/me/travelers` · state
   * `travelers.profiles` · emit `travelers:changed`.
   * @param {Partial<Omit<TravelerProfile, 'id'|'updatedAt'>>} profile
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>}
   * @throws {ValidationError} before any request, with one issue per invalid field
   */
  async function create(profile, opts = {}) {
    alive();
    if (!isPlainObject(profile)) {
      throw invalid('profile must be an object', [
        issue('profile', 'type', { expected: 'object' }),
      ]);
    }
    const env = validationEnv();
    const body = profileBody(profile);
    if (isEmpty(body.type) && isDateStr(body.dob) && body.dob <= env.today) {
      body.type = paxTypeForAge(ageAtDate(body.dob, env.today));
    }
    const issues = profileIssues(body, { partial: false, env });
    if (issues.length > 0) throw invalid('The traveler profile is invalid', issues);
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) => ctx.http.post(ctx.endpoints.get('travelers.create'), body, ro),
      profileOpts(opts)
    );
    const created = asProfile(res.data);
    storeProfiles([created], seq, 'travelers/create');
    emitChanged({ reason: 'created', id: created.id, ids: [created.id] });
    return clone(created);
  }

  /**
   * Change fields of a saved profile (`null` clears an optional field). A profile the backend no
   * longer knows is dropped from the store. Effects: net `PATCH /v1/me/travelers/{id}` · state
   * `travelers.profiles` · emit `travelers:changed`.
   * @param {string} id
   * @param {Partial<TravelerProfile>} patch
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>}
   * @throws {ValidationError} before any request: empty `id` / patch, or an invalid patched field
   */
  async function update(id, patch, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    if (!isPlainObject(patch)) {
      throw invalid('patch must be an object', [issue('patch', 'type', { expected: 'object' })]);
    }
    const body = profileBody(patch);
    if (Object.keys(body).length === 0) {
      throw invalid('patch has nothing to change', [issue('patch', 'required')]);
    }
    const issues = profileIssues(body, { partial: true, base: cached(key), env: validationEnv() });
    if (issues.length > 0) throw invalid('The traveler profile is invalid', issues);
    const seq = nextIssue();
    let res;
    try {
      res = await send(
        true,
        (ro) => ctx.http.patch(ctx.endpoints.get('travelers.update', { id: key }), body, ro),
        profileOpts(opts)
      );
    } catch (e) {
      throw missing(e, key);
    }
    const updated = asProfile(res.data);
    storeProfiles([updated], seq, 'travelers/update');
    emitChanged({ reason: 'updated', id: updated.id, ids: [updated.id] });
    return clone(updated);
  }

  /**
   * Delete a saved profile. A profile the backend no longer knows is dropped from the store all
   * the same (the call still rejects with `NotFoundError`). Effects: net
   * `DELETE /v1/me/travelers/{id}` · state `travelers.profiles` · emit `travelers:changed`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function remove(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    try {
      await send(
        true,
        (ro) => ctx.http.delete(ctx.endpoints.get('travelers.remove', { id: key }), ro),
        profileOpts(opts)
      );
    } catch (e) {
      throw missing(e, key);
    }
    forgetProfile(key, 'travelers/remove');
    emitChanged({ reason: 'removed', id: key, ids: [key] });
  }

  /**
   * Make a profile the primary traveler (prefills slot 1): it becomes the only profile flagged
   * `isDefault` in the store, whatever the backend answers (the profile, the list or nothing).
   * Effects: net `POST /v1/me/travelers/{id}/default` · state `travelers.profiles`.
   * @param {string} id
   * @param {RequestOpts} [opts]
   * @returns {Promise<void>}
   * @throws {ValidationError} when `id` is empty
   */
  async function setDefault(id, opts = {}) {
    alive();
    const key = requireId(id, 'id');
    const seq = nextIssue();
    let res;
    try {
      res = await send(
        true,
        (ro) =>
          ctx.http.post(ctx.endpoints.get('travelers.setDefault', { id: key }), undefined, ro),
        profileOpts(opts)
      );
    } catch (e) {
      throw missing(e, key);
    }
    if (Array.isArray(res.data)) {
      storeProfiles(asProfileList(res.data), seq, 'travelers/setDefault', {
        whole: true,
        makeDefault: key,
      });
      return;
    }
    const answered = toProfile(res.data);
    storeProfiles(answered && answered.id === key ? [answered] : [], seq, 'travelers/setDefault', {
      makeDefault: key,
    });
  }

  // ── documents ──

  /**
   * Add a travel document to a saved profile. Effects: net `POST /v1/me/travelers/{id}/documents`
   * (and `GET /v1/me/travelers/{id}` when the answer is not the profile) · state
   * `travelers.profiles` · emit `travelers:changed`.
   * @param {string} travelerId
   * @param {TravelDocument} doc
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>} the updated profile
   * @throws {ValidationError} before any request
   */
  async function addDocument(travelerId, doc, opts = {}) {
    alive();
    const id = requireId(travelerId, 'travelerId');
    if (!isPlainObject(doc)) {
      throw invalid('doc must be an object', [issue('doc', 'type', { expected: 'object' })]);
    }
    const body = profileBody(doc);
    const issues = documentIssues(body, { partial: false, env: validationEnv() });
    if (issues.length > 0) throw invalid('The travel document is invalid', issues);
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) => ctx.http.post(ctx.endpoints.get('travelers.documents.add', { id }), body, ro),
      profileOpts(opts)
    );
    const profile = await settleProfile(res.data, id, opts, seq, 'travelers/documents.add');
    emitChanged({ reason: 'documents', id, ids: [id] });
    return clone(profile);
  }

  /**
   * Change fields of a saved travel document. Effects: net
   * `PATCH /v1/me/travelers/{id}/documents/{docId}` · state `travelers.profiles` · emit
   * `travelers:changed`.
   * @param {string} travelerId
   * @param {string} docId
   * @param {Partial<TravelDocument>} patch
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>} the updated profile
   * @throws {ValidationError} before any request
   */
  async function updateDocument(travelerId, docId, patch, opts = {}) {
    alive();
    const id = requireId(travelerId, 'travelerId');
    const documentId = requireId(docId, 'docId');
    if (!isPlainObject(patch)) {
      throw invalid('patch must be an object', [issue('patch', 'type', { expected: 'object' })]);
    }
    const body = profileBody(patch);
    if (Object.keys(body).length === 0) {
      throw invalid('patch has nothing to change', [issue('patch', 'required')]);
    }
    const profileNow = cached(id);
    const base =
      profileNow && Array.isArray(profileNow.documents)
        ? profileNow.documents.find((d) => d.id === documentId)
        : undefined;
    const issues = documentIssues(body, { partial: true, base, env: validationEnv() });
    if (issues.length > 0) throw invalid('The travel document is invalid', issues);
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) =>
        ctx.http.patch(
          ctx.endpoints.get('travelers.documents.update', { id, docId: documentId }),
          body,
          ro
        ),
      profileOpts(opts)
    );
    const profile = await settleProfile(res.data, id, opts, seq, 'travelers/documents.update');
    emitChanged({ reason: 'documents', id, ids: [id] });
    return clone(profile);
  }

  /**
   * Delete a saved travel document. Effects: net `DELETE /v1/me/travelers/{id}/documents/{docId}`
   * · state `travelers.profiles` · emit `travelers:changed`.
   * @param {string} travelerId
   * @param {string} docId
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>} the updated profile
   * @throws {ValidationError} when an id is empty
   */
  async function removeDocument(travelerId, docId, opts = {}) {
    alive();
    const id = requireId(travelerId, 'travelerId');
    const documentId = requireId(docId, 'docId');
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) =>
        ctx.http.delete(
          ctx.endpoints.get('travelers.documents.remove', { id, docId: documentId }),
          ro
        ),
      profileOpts(opts)
    );
    const profile = await settleProfile(res.data, id, opts, seq, 'travelers/documents.remove');
    emitChanged({ reason: 'documents', id, ids: [id] });
    return clone(profile);
  }

  // ── reference lookups ──

  /** Locale the backend labels reference rows in: `prefs.locale` (what `http` sends), else i18n's. */
  function labelLocale() {
    const prefs =
      typeof ctx.store.hasSlice === 'function' && ctx.store.hasSlice('prefs')
        ? ctx.store.get('prefs')
        : undefined;
    const preferred = isPlainObject(prefs) ? str(prefs.locale) : undefined;
    if (preferred) return preferred;
    return (ctx.i18n && typeof ctx.i18n.getLocale === 'function' && ctx.i18n.getLocale()) || '';
  }

  /**
   * One cached reference list: from memory while fresh and in the current locale, else through
   * `http` with a storage‑backed cache entry (`opts.cache: false` skips both). A call with a query
   * of its own asks for another list: it is cached by `http` under a key of its own and never
   * memoised. An answer that is not a list is taken out of the HTTP cache again, so that a broken
   * response is not served for a day.
   * @param {string} key  memo key
   * @param {string} endpoint  endpoint key
   * @param {Record<string, unknown>|undefined} query
   * @param {(data: unknown) => any[]} parse
   * @param {((rows: any[]) => unknown)|undefined} compile
   * @param {RequestOpts|undefined} opts
   * @returns {Promise<any[]>}
   */
  async function reference(key, endpoint, query, parse, compile, opts) {
    alive();
    const given = isPlainObject(opts) ? opts : {};
    const locale = labelLocale();
    const variant =
      isPlainObject(given.query) && Object.keys(given.query).length > 0
        ? stableStringify(given.query)
        : '';
    const hit = variant ? undefined : memo.get(key);
    if (
      hit &&
      hit.locale === locale &&
      given.cache !== false &&
      ctx.now() - hit.at < REFERENCE_TTL_MS
    ) {
      return clone(hit.value);
    }
    // The HTTP cache keys by method + URL; the labels also depend on the locale.
    const cache =
      given.cache === false
        ? false
        : {
            ttlMs: REFERENCE_TTL_MS,
            key: `travelers.${key}|${locale}${variant ? `|${variant}` : ''}`,
            ...(isPlainObject(given.cache) ? given.cache : {}),
          };
    /** @type {Record<string, unknown>} */
    const options = { tag: REFERENCE_TAG, ...given, cache };
    if (query) options.query = { ...(isPlainObject(given.query) ? given.query : {}), ...query };
    const res = await send(false, (ro) => ctx.http.get(ctx.endpoints.get(endpoint), ro), options);
    let value;
    try {
      value = deepFreeze(parse(res.data));
    } catch (e) {
      if (cache && typeof cache.key === 'string' && cache.key) {
        try {
          ctx.http.cache.invalidate(cache.key);
        } catch {
          // no cache to clean
        }
      }
      throw e;
    }
    if (!variant) {
      memo.set(key, {
        at: ctx.now(),
        locale,
        value,
        compiled: compile ? compile(value) : undefined,
      });
    }
    return clone(value);
  }

  /**
   * Frequent‑flyer programmes with the pattern a membership number must match. Effects: net
   * `GET /v1/loyalty-programmes` (first call, then cached for a day) · storage (HTTP cache).
   * @param {RequestOpts} [opts]
   * @returns {Promise<LoyaltyProgramme[]>}
   */
  function programmes(opts = {}) {
    return reference(
      'programmes',
      'travelers.loyalty.programmes',
      undefined,
      asProgrammes,
      compileProgrammes,
      opts
    );
  }

  /**
   * Special‑assistance (SSR) codes a traveler may request. Effects: net `GET /v1/reference/ssr`
   * (first call, then cached for a day) · storage (HTTP cache).
   * @param {RequestOpts} [opts]
   * @returns {Promise<AssistanceCode[]>}
   */
  function assistanceCodes(opts = {}) {
    return reference(
      'assistance',
      'travelers.options.assistanceCodes',
      undefined,
      asAssistanceCodes,
      (rows) => new Set(rows.map((r) => r.code)),
      opts
    );
  }

  /**
   * Special meal codes, for one airline when given. Effects: net `GET /v1/reference/meals`
   * (first call per airline, then cached for a day) · storage (HTTP cache).
   * @param {string|RequestOpts} [airline]  two‑character airline code (or `opts` when omitted)
   * @param {RequestOpts} [opts]
   * @returns {Promise<{ code: string, label: string }[]>}
   * @throws {ValidationError} when `airline` is not an airline code
   */
  async function mealCodes(airline, opts) {
    let code;
    let options = opts;
    if (isPlainObject(airline)) options = options === undefined ? airline : options;
    else if (!isEmpty(airline)) {
      if (typeof airline !== 'string' || !AIRLINE_RE.test(airline.trim())) {
        throw invalid('airline must be a two-character airline code', [
          issue('airline', 'pattern'),
        ]);
      }
      code = airline.trim().toUpperCase();
    }
    return reference(
      `meals:${code || ''}`,
      'travelers.options.mealCodes',
      code ? { airline: code } : undefined,
      asMealCodes,
      undefined,
      options
    );
  }

  // ── loyalty ──

  /**
   * Add (or replace, per airline) a frequent‑flyer account on a saved profile. The shape and the
   * ten‑account limit are checked first, without any request; the number is then checked against
   * the programme's pattern (the programme list is looked up, cached, on the way; a failed lookup
   * does not block the request). Effects: net `GET /v1/loyalty-programmes` (cached),
   * `POST /v1/me/travelers/{id}/loyalty` · state `travelers.profiles`.
   * @param {string} travelerId
   * @param {LoyaltyAccount} account
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>} the updated profile
   * @throws {ValidationError} before the account is sent
   */
  async function addLoyalty(travelerId, account, opts = {}) {
    alive();
    const id = requireId(travelerId, 'travelerId');
    if (!isPlainObject(account)) {
      throw invalid('account must be an object', [
        issue('account', 'type', { expected: 'object' }),
      ]);
    }
    /** @type {ValidationIssue[]} */
    const issues = [];
    const airline = str(account.airline);
    const number = str(account.number);
    if (!airline) issues.push(issue('airline', 'required'));
    else if (!AIRLINE_RE.test(airline)) issues.push(issue('airline', 'pattern'));
    if (!number) issues.push(issue('number', 'required'));
    else if (number.length < 2) issues.push(issue('number', 'minLength', { min: 2 }));
    else if (number.length > 25) issues.push(issue('number', 'maxLength', { max: 25 }));
    if (!isEmpty(account.programme)) {
      if (typeof account.programme !== 'string') {
        issues.push(
          issue('programme', 'type', { expected: 'string', actual: typeof account.programme })
        );
      } else if (account.programme.trim().length > 60) {
        issues.push(issue('programme', 'maxLength', { max: 60 }));
      }
    }
    if (issues.length > 0) throw invalid('The loyalty account is invalid', issues);
    const code = /** @type {string} */ (airline).toUpperCase();
    const onFile = cached(id);
    const accounts = onFile && Array.isArray(onFile.loyalty) ? onFile.loyalty : [];
    if (
      accounts.length >= MAX_LOYALTY &&
      !accounts.some((a) => String(a.airline).toUpperCase() === code)
    ) {
      throw invalid('The loyalty account is invalid', [
        issue('loyalty', 'maxLength', { max: MAX_LOYALTY }),
      ]);
    }

    const gen = generation;
    const signal = isPlainObject(opts) ? opts.signal : undefined;
    /** @type {LoyaltyProgramme[]} */
    const known = await programmes(signal ? { signal } : {}).catch(() => []);
    // The lookup took a while: the account still has to belong to the user who asked.
    current(gen);
    const programme = known.find((p) => p.airline === code);
    const compiled = memo.get('programmes');
    const rule = compiled && compiled.compiled ? compiled.compiled.get(code) : undefined;
    if (rule && rule.re && !matchesProgramme(rule.re, /** @type {string} */ (number))) {
      throw invalid('The loyalty account is invalid', [
        issue('number', 'loyaltyNumber', { airline: code, pattern: rule.pattern }),
      ]);
    }

    /** @type {LoyaltyAccount} */
    const body = { airline: code, number: /** @type {string} */ (number) };
    const name = str(account.programme) || (programme ? programme.name : undefined);
    if (name) body.programme = name;
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) => ctx.http.post(ctx.endpoints.get('travelers.loyalty.add', { id }), body, ro),
      profileOpts(opts)
    );
    return clone(await settleProfile(res.data, id, opts, seq, 'travelers/loyalty.add'));
  }

  /**
   * Remove the frequent‑flyer account of an airline from a saved profile. Effects: net
   * `DELETE /v1/me/travelers/{id}/loyalty?airline=…` · state `travelers.profiles`.
   * @param {string} travelerId
   * @param {string} airline  two‑character airline code
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile>} the updated profile
   * @throws {ValidationError} when an argument is empty or `airline` is not an airline code
   */
  async function removeLoyalty(travelerId, airline, opts = {}) {
    alive();
    const id = requireId(travelerId, 'travelerId');
    const code = requireId(airline, 'airline').toUpperCase();
    if (!AIRLINE_RE.test(code)) {
      throw invalid('airline must be a two-character airline code', [issue('airline', 'pattern')]);
    }
    const given = isPlainObject(opts) ? opts : {};
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) => ctx.http.delete(ctx.endpoints.get('travelers.loyalty.remove', { id }), ro),
      profileOpts(opts, {
        query: { ...(isPlainObject(given.query) ? given.query : {}), airline: code },
      })
    );
    return clone(await settleProfile(res.data, id, opts, seq, 'travelers/loyalty.remove'));
  }

  // ── import ──

  /**
   * Save the travelers of a past booking as profiles (`select`: ids of the booking's travelers to
   * keep; an empty selection imports nothing and makes no request). Effects: net
   * `POST /v1/me/travelers/import` · state `travelers.profiles` · emit `travelers:changed`.
   * @param {string} bookingId
   * @param {{ select?: string[] }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile[]>} the profiles created or updated
   * @throws {ValidationError} when `bookingId` is empty or `select` is not a list of ids
   */
  async function importFromBooking(bookingId, options = {}, opts = {}) {
    alive();
    const id = requireId(bookingId, 'bookingId');
    const o = isPlainObject(options) ? options : {};
    /** @type {{ bookingId: string, select?: string[] }} */
    const body = { bookingId: id };
    if (o.select !== undefined && o.select !== null) {
      if (!Array.isArray(o.select) || o.select.some((s) => !str(s))) {
        throw invalid('select must be a list of traveler ids', [
          issue('select', 'type', { expected: 'string[]' }),
        ]);
      }
      body.select = [...new Set(o.select.map((s) => s.trim()))];
      if (body.select.length === 0) return [];
    }
    const seq = nextIssue();
    const res = await send(
      true,
      (ro) => ctx.http.post(ctx.endpoints.get('travelers.importFromBooking'), body, ro),
      profileOpts(opts)
    );
    const rows = asProfileList(res.data);
    if (rows.length > 0) {
      storeProfiles(rows, seq, 'travelers/import');
      emitChanged({ reason: 'imported', ids: rows.map((p) => p.id) });
    }
    return rows.map((p) => clone(p));
  }

  // ── pure helpers ──

  /**
   * Completed years between a date of birth and a date. Effects: none.
   * @param {DateStr} dob
   * @param {DateStr} date
   * @returns {number}
   * @throws {ValidationError} when either is not a `YYYY-MM-DD` date
   */
  function ageAt(dob, date) {
    return ageAtDate(dob, date);
  }

  /**
   * Passenger type by age on `travelDate` (pass the date `rules.refDate` names: the departure of
   * the trip, or — `'return'` — of its last segment): under `rules.infantMax` → `INF`, under
   * `rules.childMax` → `CHD`, else `ADT`. Effects: none.
   * @param {DateStr} dob
   * @param {DateStr} travelDate
   * @param {Partial<AgeRules>} [rules]
   * @returns {PaxType}
   * @throws {ValidationError} for a malformed date, a date of birth after `travelDate` or inconsistent bands
   */
  function paxTypeFor(dob, travelDate, rules) {
    return paxTypeForAge(ageAtDate(dob, travelDate), rules);
  }

  /**
   * Profile ids other slots already use: the travelers of the current itinerary, its slot
   * assignments and the drafts of the other slots (read from the store, no sibling call).
   * @param {string|undefined} slotId
   * @returns {Set<string>}
   */
  function usedElsewhere(slotId) {
    /** @type {Set<string>} */
    const used = new Set();
    const itinerary = /** @type {any} */ (
      typeof ctx.store.hasSlice === 'function' && ctx.store.hasSlice('itinerary')
        ? ctx.store.get('itinerary')
        : undefined
    );
    if (isPlainObject(itinerary)) {
      const current = isPlainObject(itinerary.current) ? itinerary.current : {};
      for (const s of Array.isArray(current.slots) ? current.slots : []) {
        if (isPlainObject(s) && s.id !== slotId && str(s.travelerId)) used.add(s.travelerId);
      }
      const lists = [itinerary.travelers, current.travelers];
      for (const travelers of lists) {
        for (const t of Array.isArray(travelers) ? travelers : []) {
          if (isPlainObject(t) && str(t.id) && t.slotId !== slotId) used.add(t.id);
        }
      }
    }
    const { drafts } = slice();
    for (const key of Object.keys(drafts)) {
      const draft = drafts[key];
      if (key !== slotId && isPlainObject(draft) && str(draft.id)) {
        used.add(/** @type {string} */ (draft.id));
      }
    }
    return used;
  }

  /**
   * Saved profiles whose age on `travelDate` fits the slot's passenger type (`SRC` also needs 60
   * years), those no other slot uses first, the default traveler first among equals. Effects: none
   * (reads the store).
   * @param {PassengerSlot} slot
   * @param {DateStr} travelDate  date the age is taken at (the departure of the trip, or of its
   *   last segment when `rules.refDate` is `'return'`)
   * @param {Partial<AgeRules>} [rules]
   * @returns {TravelerProfile[]}
   * @throws {ValidationError} when the slot has no passenger type or `travelDate` is not a date
   */
  function suggestFor(slot, travelDate, rules) {
    const type = isPlainObject(slot) ? paxTypeOf(slot.type) : undefined;
    if (!type) {
      throw invalid('slot must carry a passenger type', [
        issue('slot.type', 'enum', { allowed: [...PAX_TYPES] }),
      ]);
    }
    const on = optionalDate(travelDate, 'travelDate');
    if (!on) throw invalid('travelDate is required', [issue('travelDate', 'required')]);
    const slotId = str(/** @type {any} */ (slot).id);
    const used = usedElsewhere(slotId);
    const band = AGE_CLASS[type];
    const fits = slice().profiles.filter((p) => {
      if (!isDateStr(p.dob)) return false;
      const age = ageAtDate(p.dob, on);
      if (age < 0 || paxTypeForAge(age, rules) !== band) return false;
      return type !== 'SRC' || age >= SENIOR_MIN_AGE;
    });
    const rank = (p) => (used.has(p.id) ? 2 : 0) + (p.isDefault === true ? 0 : 1);
    return fits
      .map((p, i) => ({ p, i }))
      .sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i)
      .map(({ p }) => clone(p));
  }

  /**
   * A booking traveler for `slot` out of a saved profile: a deep copy (documents, loyalty and
   * preferences included) with `slotId` and `type` taken from the slot and the profile‑only fields
   * (`isDefault`, `relation`, `updatedAt`) left out; `id` stays the profile id. Effects: none.
   * @param {TravelerProfile} profile
   * @param {PassengerSlot} slot
   * @returns {Traveler}
   * @throws {ValidationError} when `profile` is not an object or `slot` lacks an id / passenger type
   */
  function toTraveler(profile, slot) {
    if (!isPlainObject(profile)) {
      throw invalid('profile must be a traveler profile', [
        issue('profile', 'type', { expected: 'object' }),
      ]);
    }
    const slotId = isPlainObject(slot) ? str(slot.id) : undefined;
    const type = isPlainObject(slot) ? paxTypeOf(slot.type) : undefined;
    if (!slotId || !type) {
      throw invalid('slot must carry an id and a passenger type', [
        issue(slotId ? 'slot.type' : 'slot.id', slotId ? 'enum' : 'required'),
      ]);
    }
    /** @type {Record<string, any>} */
    const out = clone(profile);
    for (const key of [...PROFILE_ONLY_KEYS, 'raw', 'associatedAdultId']) delete out[key];
    out.slotId = slotId;
    out.type = type;
    return /** @type {Traveler} */ (out);
  }

  /**
   * Full validation of one traveler: names (charset, length, combined length), gender, date of
   * birth and age against the passenger type, nationality, documents (accepted types, number
   * shape, validity `minValidityMonths` past the trip, an identity document — not only a visa —
   * when one is required), loyalty accounts (at most ten, one per airline, the programme's number
   * pattern once `loyalty.programmes()` ran), assistance and meal codes, contact fields, and the
   * backend `FieldRule`s of the type or of the slot (`requirements.perTraveler`). Document validity
   * is taken at the departure date of the last segment (`lastTravelDate`, else `travelDate`). Ages
   * are taken where `requirements.ageRules.refDate` says: at `travelDate` (`'departure'`, the
   * default — what the fare was priced on) or at `lastTravelDate` (`'return'`: an infant or child
   * has to fit its band until the last flight leaves); the senior floor (`SRC` ≥ 60) always at
   * `travelDate`. `international` bars driving licences and — only when no `requirements` are given
   * — asks for an identity document and the nationality. Issue paths are relative to the traveler.
   * Effects: none.
   * @param {Traveler|Partial<Traveler>} traveler
   * @param {TravelerValidationOptions} [options]
   * @returns {ValidationResult}
   * @throws {ValidationError} for malformed program input only (a date option, inconsistent age rules)
   */
  function validate(traveler, options) {
    return resultOf(travelerIssues(traveler, options, validationEnv()));
  }

  /**
   * `validate` for every traveler (paths `travelers[i].…`; slots matched by `slotId`, else by order
   * and type, else by order alone) plus the cross‑traveler checks: one traveler per slot
   * (`travelerCount`, `duplicate`, `unknownSlot`), the same person / document / loyalty account
   * twice (`duplicateTraveler`, `duplicateDocument`, `duplicate`), an adult for minors
   * (`adultRequired`), lap infants per adult (`infantsPerAdult`, `associatedAdult`), seats
   * (`maxPassengers`), and exactly one valid contact (`contact.…`, `contactCount`; `contact.gst`
   * only where GST is available). Effects: none.
   * @param {Traveler[]} travelers
   * @param {Contact} contact
   * @param {TravelersValidationContext} [vctx]
   * @returns {ValidationResult}
   * @throws {ValidationError} for malformed program input only (a date option, inconsistent age rules)
   */
  function validateAll(travelers, contact, vctx) {
    return resultOf(allIssues(travelers, contact, vctx, validationEnv()));
  }

  // ── drafts ──

  /** @param {unknown} slotId @returns {string} @throws {ValidationError} */
  function requireSlotId(slotId) {
    const id = requireId(slotId, 'slotId');
    if (UNSAFE_KEYS.includes(id))
      throw invalid('slotId is not allowed', [issue('slotId', 'pattern')]);
    return id;
  }

  /**
   * Keep the unsaved form state of a slot: `partial` is merged over the slot's draft (`undefined`
   * / `null` values remove a field). Documents, known‑traveler / redress numbers and discount cards
   * stay in memory; the rest is persisted to session storage when `config.persist.drafts` is on.
   * Effects: state `travelers.drafts`, `travelers.draftSecrets` · storage `travelers.drafts` (opt‑in).
   * @param {string} slotId
   * @param {Partial<Traveler>} partial
   * @returns {void}
   * @throws {ValidationError} when `slotId` is empty or `partial` is not an object
   */
  function saveDraft(slotId, partial) {
    const id = requireSlotId(slotId);
    if (!isPlainObject(partial)) {
      throw invalid('partial must be an object', [
        issue('partial', 'type', { expected: 'object' }),
      ]);
    }
    commit((s) => {
      /** @type {Record<string, any>} */
      const merged = {
        ...(hasOwn(s.drafts, id) && isPlainObject(s.drafts[id]) ? s.drafts[id] : {}),
        ...(hasOwn(s.draftSecrets, id) && isPlainObject(s.draftSecrets[id])
          ? s.draftSecrets[id]
          : {}),
      };
      for (const key of Object.keys(partial)) {
        if (UNSAFE_KEYS.includes(key)) continue;
        const value = /** @type {Record<string, any>} */ (partial)[key];
        if (value === undefined || value === null) delete merged[key];
        else merged[key] = clone(value);
      }
      /** @type {Record<string, any>} */
      const open = {};
      /** @type {Record<string, any>} */
      const secret = {};
      for (const key of Object.keys(merged)) {
        (SECRET_DRAFT_KEYS.includes(key) ? secret : open)[key] = merged[key];
      }
      const draftSecrets = { ...s.draftSecrets };
      if (Object.keys(secret).length > 0) draftSecrets[id] = deepFreeze(secret);
      else delete draftSecrets[id];
      return {
        ...s,
        drafts: Object.freeze({ ...s.drafts, [id]: deepFreeze(open) }),
        draftSecrets: Object.freeze(draftSecrets),
      };
    }, 'travelers/drafts.save');
  }

  /**
   * The draft of a slot (a copy, documents included while they are in memory). Effects: none.
   * @param {string} slotId
   * @returns {Partial<Traveler>|undefined}
   */
  function getDraft(slotId) {
    const id = str(slotId);
    if (!id || UNSAFE_KEYS.includes(id)) return undefined;
    const s = slice();
    const open = hasOwn(s.drafts, id) ? s.drafts[id] : undefined;
    const secret = hasOwn(s.draftSecrets, id) ? s.draftSecrets[id] : undefined;
    if (!isPlainObject(open) && !isPlainObject(secret)) return undefined;
    return clone({
      ...(isPlainObject(open) ? open : {}),
      ...(isPlainObject(secret) ? secret : {}),
    });
  }

  /**
   * Every draft by slot id (copies). Effects: none.
   * @returns {Record<string, Partial<Traveler>>}
   */
  function allDrafts() {
    const s = slice();
    /** @type {Record<string, Partial<Traveler>>} */
    const out = {};
    for (const id of new Set([...Object.keys(s.drafts), ...Object.keys(s.draftSecrets)])) {
      const draft = getDraft(id);
      if (draft) out[id] = draft;
    }
    return out;
  }

  /**
   * Drop the draft of a slot, or every draft. Effects: state `travelers.drafts`,
   * `travelers.draftSecrets` · storage `travelers.drafts` (opt‑in).
   * @param {string} [slotId]
   * @returns {void}
   */
  function clearDrafts(slotId) {
    if (slotId === undefined || slotId === null) {
      commit(
        (s) =>
          Object.keys(s.drafts).length === 0 && Object.keys(s.draftSecrets).length === 0
            ? s
            : { ...s, drafts: INITIAL.drafts, draftSecrets: INITIAL.draftSecrets },
        'travelers/drafts.clear'
      );
      return;
    }
    const id = str(slotId);
    if (!id) return;
    commit((s) => {
      if (!hasOwn(s.drafts, id) && !hasOwn(s.draftSecrets, id)) return s;
      const drafts = { ...s.drafts };
      const draftSecrets = { ...s.draftSecrets };
      delete drafts[id];
      delete draftSecrets[id];
      return { ...s, drafts: Object.freeze(drafts), draftSecrets: Object.freeze(draftSecrets) };
    }, 'travelers/drafts.clear');
  }

  // ── option lists ──

  /**
   * Titles offered for a passenger type (every title when omitted). Effects: none.
   * @param {PaxType} [paxType]
   * @returns {string[]}
   */
  function titles(paxType) {
    const type = paxTypeOf(paxType);
    if (!type) return [...new Set([...ADULT_TITLES, ...MINOR_TITLES])];
    return AGE_CLASS[type] === 'ADT' ? [...ADULT_TITLES] : [...MINOR_TITLES];
  }

  /**
   * Gender codes of a `Traveler`. Effects: none.
   * @returns {string[]}
   */
  function genders() {
    return [...GENDERS];
  }

  /**
   * Travel document types to offer: passport, national identity card and visa — never a driving
   * licence (the Amadeus‑backed booking flow has no such document) — without the identity card for
   * an issuing `country` that has none (AU, CA, GB, NZ, US). Effects: none.
   * @param {string} [country]  ISO‑3166 alpha‑2 issuing country
   * @returns {TravelDocument['type'][]}
   */
  function documentTypes(country) {
    const code = str(country) ? String(country).trim().toUpperCase() : '';
    const types = NO_NATIONAL_ID.includes(code)
      ? TRAVEL_DOCUMENT_TYPES.filter((t) => t !== 'national_id')
      : [...TRAVEL_DOCUMENT_TYPES];
    return /** @type {TravelDocument['type'][]} */ (types);
  }

  // ── lifecycle ──

  /**
   * Stop the module: unsubscribe from the session events, abort its own requests in flight
   * (whatever tag they carry) and drop the cached reference lists. Later network calls reject with
   * `AbortError` — without an access check, so nothing is emitted either; nothing is written any
   * more. Effects: net abort (this module's requests) · listeners removed.
   * @returns {void}
   */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (typeof offSession === 'function') offSession();
    abortRequests('destroyed', false);
    memo.clear();
    writtenAt.clear();
  }

  /**
   * A network function that does nothing at all once the module is destroyed: it rejects with
   * `AbortError` before the access guard runs, so a late call emits no `auth:required`.
   * @template {(...args: any[]) => Promise<any>} F
   * @param {F} fn
   * @returns {F}
   */
  function sealed(fn) {
    /** @this {unknown} @param {...any} args */
    function whileAlive(...args) {
      return destroyed ? Promise.reject(aborted('destroyed')) : fn.apply(this, args);
    }
    return /** @type {F} */ (/** @type {unknown} */ (whileAlive));
  }

  // ── access ──

  /**
   * Whether the access policy names `key` itself or one of its groups (`travelers.drafts.*`); the
   * module wildcard `travelers.*` does not count.
   * @param {string} key
   * @returns {boolean}
   */
  function hasExplicitRule(key) {
    const policy = typeof ctx.access.policy === 'function' ? ctx.access.policy() : null;
    const rules = policy && isPlainObject(policy.rules) ? policy.rules : {};
    if (hasOwn(rules, key)) return true;
    const parts = key.split('.');
    for (let i = parts.length - 1; i >= 2; i--) {
      if (hasOwn(rules, `${parts.slice(0, i).join('.')}.*`)) return true;
    }
    return false;
  }

  /**
   * Pure helpers and reference lookups stay `'open'` (docs/api/01-core.md §1.1) although the default
   * policy gates `travelers.*` at `'auth'`: guest checkout needs them. They go through the guard
   * only when the policy has a rule of their own.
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
    list: listProfiles,
    get,
    create,
    update,
    remove,
    setDefault,
    documents: { add: addDocument, update: updateDocument, remove: removeDocument },
    loyalty: { add: addLoyalty, remove: removeLoyalty },
    importFromBooking,
  });

  /**
   * Saved profiles of the signed‑in customer. Requires login: an anonymous caller is rejected by
   * the access guard, while a guest session (guest checkout) resolves `[]` — no request, no
   * `auth:required`. Effects: net `GET /v1/me/travelers` (first call or `fresh`) · state
   * `travelers.profiles`, `travelers.loaded`.
   * @param {{ fresh?: boolean }} [options]
   * @param {RequestOpts} [opts]
   * @returns {Promise<TravelerProfile[]>}
   */
  function list(options, opts) {
    const guest =
      !isAuthenticated() &&
      ctx.auth &&
      typeof ctx.auth.isGuest === 'function' &&
      ctx.auth.isGuest() === true;
    if (guest && ctx.access.levelOf(`${SLICE}.list`) === 'auth') return Promise.resolve([]);
    return gated.list(options, opts);
  }

  return {
    list: sealed(list),
    get: sealed(gated.get),
    create: sealed(gated.create),
    update: sealed(gated.update),
    remove: sealed(gated.remove),
    setDefault: sealed(gated.setDefault),
    documents: {
      add: sealed(gated.documents.add),
      update: sealed(gated.documents.update),
      remove: sealed(gated.documents.remove),
    },
    loyalty: {
      add: sealed(gated.loyalty.add),
      remove: sealed(gated.loyalty.remove),
      programmes: sealed(open('travelers.loyalty.programmes', programmes)),
    },
    importFromBooking: sealed(gated.importFromBooking),
    suggestFor: open('travelers.suggestFor', suggestFor),
    toTraveler: open('travelers.toTraveler', toTraveler),
    validate: open('travelers.validate', validate),
    validateAll: open('travelers.validateAll', validateAll),
    paxTypeFor: open('travelers.paxTypeFor', paxTypeFor),
    ageAt: open('travelers.ageAt', ageAt),
    drafts: {
      save: open('travelers.drafts.save', saveDraft),
      get: open('travelers.drafts.get', getDraft),
      all: open('travelers.drafts.all', allDrafts),
      clear: open('travelers.drafts.clear', clearDrafts),
    },
    options: {
      titles: open('travelers.options.titles', titles),
      genders: open('travelers.options.genders', genders),
      mealCodes: sealed(open('travelers.options.mealCodes', mealCodes)),
      assistanceCodes: sealed(open('travelers.options.assistanceCodes', assistanceCodes)),
      documentTypes: open('travelers.options.documentTypes', documentTypes),
    },
    destroy,
  };
}
