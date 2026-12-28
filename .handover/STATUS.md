# Handover: where the SDK build stands

Written 2026-12-28, when work was paused on request. This folder is working material, not part of the
SDK: delete it once the remaining work is finished.

## Verified state at pause

- `npx vitest run`: 76 files, 5,300 tests, all passing.
- `npx eslint .`: clean.
- `npx tsc -p tsconfig.types.json`: clean.
- `node scripts/check-docs.mjs`: passes, but still only checks docs 01 to 03 (04 to 10 are skipped).
- Not run: `npm run build`. `npm run format:check` fails on the hand-formatted docs and three config
  or helper files (known, listed in the findings).

## Done (implemented and adversarially reviewed)

- Docs: `docs/README.md`, `docs/api/00-types.md` to `10-ui.md`, `docs/BACKEND-MAPPING.md`,
  `docs/QUESTIONS.md`, `docs/RESEARCH.md`, `docs/CONTRIBUTING.md`.
- Infrastructure: core (client, config, context, endpoints), http client and interceptors, auth
  session and access gating, store, events, errors, storage, utils.
- Amadeus adapters: common, search, pricing, upsell, availability, orders, plus wire fixtures.
- Domain modules, each with mock handlers, fixtures and tests: places, content, search, filters,
  offers, itinerary, travelers, ancillaries, booking, trips, account, wallet, alerts, support.
- Payments package (`src/payments`), mock payments backend, Stripe / PayPal / Razorpay adapters, and
  one hardening pass (challenge markup isolation, redirect return, minimal persisted state).
- UI foundations: `src/ui/core.js`, `src/ui/primitives.js`, `src/ui/styles/core.css`,
  `src/ui/styles/primitives.css`, `test/helpers/ui.js`, builder contract in CONTRIBUTING section 5.
- Shared mock state: `src/mock/db.js`.

## Not done, in the order it should be picked up

1. **Infrastructure hardening** (`workflows/wf-hardening.workflow.txt`, group `infra`). Open
   problems reported by the module reviewers, in `findings/remaining-http.json` and
   `findings/remaining-core.json`:
   - response cache and in-flight request sharing are keyed by URL only, so one customer's answer
     can be served to the next customer in the same browser, and across locales and currencies;
   - a follower of a shared request is rejected when only the leader's caller aborted;
   - endpoint parameters accept `.` and `..`, which collapses a URL onto another route;
   - idempotency keys are derived from the body alone (identical across customers; uploads share one);
   - response bodies with traveler data are logged at debug level;
   - default access policy does not name the guest-usable and pure functions the modules expose;
   - `auth.setTokens` without a user keeps the previous customer's cached data;
   - client wiring: http identity callback, cache clearing on session change, payments port
     `attach({ timers, now, onPaid })`, the null port imported from `src/payments/port.js`.
2. **Adapter hardening** (same script, group `adapters2`; `findings/remaining-adapters2.json`):
   offer id translation after renumbering, combined offers in the order request, booked bags versus
   catalogue pointers, the GET quick search accepting split-mode round trips, lap infant pairing,
   unknown durations shown as zero.
3. **UI builders** (`workflows/wf-ui-builders.workflow.txt`, groups `shop` and `book`): the twelve
   scripts of `docs/api/10-ui.md` sections 3 to 14, each with its stylesheet partial and jsdom tests.
4. **Integration** (no script written yet):
   - `src/modules/index.js` registers no module yet, so a real client has no `client.search` etc.;
   - `src/mock/handlers/index.js` aggregates nothing; it needs one shared `createMockDb()`;
   - `src/adapters/amadeus/index.js` barrel and the exports of `src/index.js` / `src/umd.js`;
   - move the endpoint keys that modules add at runtime into `src/core/endpoints.js`;
   - move module-local typedefs into `src/types.js` and `docs/api/00-types.md`;
   - `src/ui/index.js` is still a placeholder; assemble `src/ui/styles.css` and emit `dist/styles.css`;
   - extend `scripts/check-docs.mjs` to docs 04 to 10;
   - end-to-end flow tests: split-mode search, combine, itinerary, travelers, seats, booking, payment
     with a required action, ticketing, trips, cancellation; combined mode; guest flow with account
     claim; expired itinerary;
   - the rest of `findings/remaining-modules.json` and the follow-ups in
     `findings/run-hardening-payments2.json`.
5. **Docs sync**: the implementers recorded where code differs from or adds to the docs
   (`findings/deviations-modules.json`, 318 notes; `findings/deviations-payments.json`). Docs 01 and
   04 to 10 plus README sections 5 and 6 need to be brought in line, or the code changed back.
6. **Final pass**: completeness check against the original request, `npm run build`, full verification.

## How to resume

The workflow scripts read their inputs from the session scratch directory
`/tmp/claude-0/s/189576942897/scratchpad/`. If that directory is gone:

1. recreate it and copy `findings/*.json` into it;
2. copy `workflows/checkpoint.sh.txt` to `checkpoint.sh` there (agents commit and push through it);
3. copy each `workflows/*.workflow.txt` to a `.js` file and run it with the group argument named above.

Agents work in one shared checkout. Each owns a fixed list of files, commits through the checkpoint
script, and must not run git commands that touch the index or working tree. Run at most three or
four workflows at once on the four-CPU container. Start the infra hardening only when no other agent
is running tests against `src/http` or `src/core`.

## Decisions taken without asking, to confirm

- 3-D Secure markup sent as raw HTML is framed as a `data:` URL document by default (opaque origin).
  Hosts need `frame-src data:` in their Content-Security-Policy, or set `actionHtmlMode`.
- `toTravelers` no longer sends `associatedAdultId` on `travelers[]`: the Amadeus Traveler definition
  has no such field. The pairing stays on the priced offer.
- A missing duration is reported as 0 (unknown) unless both timestamps carry a UTC offset.
- A held infant needs an adult traveler in both the search and the availability request.
