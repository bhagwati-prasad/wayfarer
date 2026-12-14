/**
 * Shared in‑memory state of ONE mock OTA backend (docs/CONTRIBUTING.md §6). Every handlers file
 * (`src/mock/handlers/<module>.js`) accepts `options.db` and falls back to a private
 * `createMockDb()`; when the same db is passed to several files (as `createAllHandlers()` does),
 * a cart created through the itinerary routes can be booked through the booking routes and then
 * shows up in the trips routes. It is a bag of named `Map`s plus an id sequence and a clock —
 * nothing else: no fixtures, no request handling, no module‑level mutable state (the state lives in
 * the object returned by one call). Dev / test only; never imported by `src/index.js`.
 *
 * Collection names are owned by one handlers file each (the owner writes, others may read):
 * `itineraries` (itinerary) · `selections` (ancillaries; key = itinerary id or booking id) ·
 * `bookings` (booking; trips may update `status`) · `travelers` (travelers) · `alerts`,
 * `savedSearches`, `favorites` (alerts) · `tickets` (support) · anything else a file needs, under
 * a name prefixed with its module (`account.sessions`, `wallet.transactions`, …).
 */

/**
 * @typedef {Object} MockDb
 * @property {(name: string) => Map<string, any>} collection  The named collection, created empty on
 *   first use. The same name always returns the same `Map` until `reset()`.
 * @property {(name: string) => boolean} has  Whether the collection exists (was used) already.
 * @property {(prefix: string) => string} nextId  A new id `"<prefix>_<n>"`, unique within this db
 *   and deterministic (`itn_1`, `itn_2`, …; one counter per prefix).
 * @property {() => number} now  Clock of the backend in epoch ms.
 * @property {() => void} reset  Drop every collection and restart every id sequence.
 */

/**
 * Create the state of one mock backend. Effects: none (in‑memory object).
 * @param {{ now?: () => number }} [options]  `now`: clock in epoch ms (default `Date.now`).
 * @returns {MockDb}
 */
export function createMockDb(options = {}) {
  const clock = options && typeof options.now === 'function' ? options.now : () => Date.now();
  /** @type {Map<string, Map<string, any>>} */
  const collections = new Map();
  /** @type {Map<string, number>} */
  const sequences = new Map();

  /** @param {string} name */
  function collection(name) {
    const key = String(name);
    let found = collections.get(key);
    if (!found) {
      found = new Map();
      collections.set(key, found);
    }
    return found;
  }

  /** @param {string} name */
  function has(name) {
    return collections.has(String(name));
  }

  /** @param {string} prefix */
  function nextId(prefix) {
    const key = String(prefix);
    const n = (sequences.get(key) || 0) + 1;
    sequences.set(key, n);
    return `${key}_${n}`;
  }

  function reset() {
    collections.clear();
    sequences.clear();
  }

  return { collection, has, nextId, now: () => clock(), reset };
}

/**
 * Whether `x` looks like a `MockDb` (so a handlers file can accept `options.db` safely).
 * @param {unknown} x
 * @returns {x is MockDb}
 */
export function isMockDb(x) {
  return (
    !!x &&
    typeof x === 'object' &&
    typeof (/** @type {any} */ (x).collection) === 'function' &&
    typeof (/** @type {any} */ (x).nextId) === 'function' &&
    typeof (/** @type {any} */ (x).now) === 'function'
  );
}
