# 07 · Booking & payments: `booking`, `payments`

Scripts: `modules/booking.js`, `modules/payments.js`.
A **booking** is created from a validated itinerary; it then owes money (`pending_payment`) or is held (`on_hold`). A **payment intent** settles that amount through a gateway adapter; the booking is then confirmed/ticketed asynchronously.

---

## 1. `modules/booking.js`

#### `booking.create(itineraryId?, { consents: { terms: string, privacy?: string, fareRules: boolean, marketing? }, metadata?, idempotencyKey? } = {}, opts?) → Promise<Booking>`
Run `itinerary.validate()` and `itinerary.reprice()`, then create the booking (`pending_payment`). Idempotent: the key defaults to a hash of itinerary id + travelers.
Effects: net `POST /itineraries/{id}/price`, `POST /bookings` (with `Idempotency-Key`) · state `booking.current`, `itinerary.status = booked` · storage `booking.lastReference` · emit `booking:created` · telemetry `begin_checkout`.
Throws: `ValidationError`, `PriceChangedError` (unaccepted change), `ItineraryExpiredError`, `OfferUnavailableError`, `BookingError{stage:'create'}`.

#### `booking.holdOptions(itineraryId?, opts?) → Promise<HoldOption[]>`
Book‑now‑pay‑later options. The policy is decided by the backend **per flight** (`Offer.hold`): none, free for a window (e.g. 24 h), or paid for longer; `onExpiry` says whether an unpaid hold is dropped, charged or converted. Resolves `[]` when holding is not allowed.
Effects: net `GET /itineraries/{id}/hold-options` (skipped when `Offer.hold.allowed === false`).

#### `booking.hold(itineraryId?, { holdOptionId, consents, metadata? }, opts?) → Promise<Booking>`
Create an `on_hold` booking with `holdExpiresAt`; a hold fee (if any) is paid via `payments.*`. A timer emits `booking:holdExpiring` (T‑24 h and T‑1 h) and `booking:holdExpired`; after expiry the backend applies the option's `onExpiry`.
Effects: net `POST /bookings` (`mode: 'hold'`) · state `booking.current` · storage · timer · emit `booking:held`, `booking:created`.
Throws: `ApiError{code:'HOLD_NOT_ALLOWED'}` + those of `create`.

#### `booking.get(bookingId, { fresh? } = {}, opts?) → Promise<Booking>` · `booking.current() → Booking|null` · `booking.status() → BookingStatus|null`
Effects: net `GET /bookings/{id}` · state `booking.current`.

#### `booking.resume(opts?) → Promise<Booking|null>`
Reload the last booking reference from storage (used after payment redirects and reloads). Effects: net `GET /bookings/{id}` · state.

#### `booking.finalize(bookingId?, opts?) → Promise<Booking>`
Tell the backend payment is complete when the gateway confirmed client‑side (no‑op when the server already knows); then `waitForTicketing`.
Effects: net `POST /bookings/{id}/confirm` · state · emit `booking:statusChanged`.

#### `booking.waitForTicketing(bookingId?, { timeoutMs? = 120000, intervalMs? } = {}, opts?) → Promise<Booking>`
Poll until `ticketed | confirmed | partially_ticketed | failed` (or stream when available). Resolves on terminal success, rejects on failure.
Effects: net `GET /bookings/{id}` ×n | `GET /bookings/{id}/stream` · state `booking.current`, `booking.polling` · timer · emit `booking:statusChanged`, `booking:confirmed`, `booking:ticketed` | `booking:failed` · telemetry `purchase`.
Throws: `BookingError{stage:'ticketing', suggestedAction}`, `TimeoutError` (status stays `processing`; UI should show "we'll email you").

#### `booking.abandon(bookingId?, opts?) → Promise<void>`
Cancel a `pending_payment` / `on_hold` booking before paying (releases inventory).
Effects: net `POST /bookings/{id}/abandon` · state `booking` reset · storage remove · emit `booking:abandoned`.

#### `booking.retrieve({ reference, lastName, email? }, opts?) → Promise<Booking>`
Guest lookup by PNR / OTA reference + surname; grants a scoped token for servicing that booking.
Effects: net `POST /bookings/retrieve` · state `booking.current`, `trips.byId`, `session.scopedTokens[bookingId]`.
Throws: `NotFoundError`, `RateLimitError`.

#### `booking.documents(bookingId?, opts?) → Promise<Document[]>` · `booking.download(bookingId, type: Document['type'], opts?) → Promise<Blob>`
Effects: net `GET /bookings/{id}/documents`, `GET /bookings/{id}/documents/{type}`.

#### `booking.resendConfirmation(bookingId?, { email?, phone?, channel? } = {}, opts?) → Promise<void>`
Effects: net `POST /bookings/{id}/resend`.

#### `booking.calendar(booking?) → { ics: string, links: { google: string, outlook: string, yahoo: string } }`
One VEVENT per segment with PNR, terminal and check‑in reminder. Effects: none.

#### `booking.share(booking?) → { url, text }`
Effects: none.

#### `booking.timeline(bookingId?, opts?) → Promise<{ at, type, detail }[]>`
Created / paid / ticketed / changed / cancelled audit trail. Effects: net `GET /bookings/{id}/timeline`.

#### `booking.failureInfo(booking?) → BookingFailure|null`
Normalised failure with `suggestedAction` (`retry_payment` when money not taken, `search_again` when inventory lost, `wait` when ticketing is queued, `contact_support` when paid but failed). Effects: none.

#### `booking.clear() → void`
Effects: state `booking`, `payment` reset · storage remove · timer clear.

---

## 2. `payments/index.js` (isolated package `@wayfarer/sdk/payments`)

Payments are **not** part of the domain SDK. `createPayments(options)` returns a `PaymentsPort`; the host passes it to `createClient({ payments })`, which attaches it to its http / store / events (`payments.attach`). Domain modules (`booking`, `trips`, `itinerary.lock`) only call the port; with no port installed, those flows stop at `pending_payment` and `booking.failureInfo` reports `suggestedAction:'retry_payment'`. Gateway adapters ship as separate scripts so a bundle only carries the ones imported:

| adapter | script | how it works |
|---|---|---|
| `stripeAdapter({ publishableKey, appearance?, locale? })` | `payments/adapters/stripe.js` | loads Stripe.js, mounts Payment Element / Express Checkout (Apple/Google Pay) against `intent.clientSecret`, `confirm` = `stripe.confirmPayment` with `redirect:'if_required'`, 3‑DS handled by Stripe (`handleAction` = `stripe.handleNextAction`); after a redirect return `handleAction` = `stripe.retrievePaymentIntent` |
| `paypalAdapter({ clientId, currency?, intent?, autoConfirm? })` | `payments/adapters/paypal.js` | loads PayPal JS SDK (once per currency; a second currency gets an SDK under its own namespace), mounts Smart Buttons, with Pay Later / Venmo when eligible (`enable-funding=paylater,venmo`); `createOrder` → `intent.gatewayOrderId`; `onApprove` → `{ orderID, payerID }`, handed over as below |
| `razorpayAdapter({ keyId, theme?, prefill? })` | `payments/adapters/razorpay.js` | loads Checkout.js; `confirm` opens Razorpay Checkout for cards / UPI (collect + intent) / net‑banking / wallets / EMI with `order_id` = `intent.gatewayOrderId`; `handler` → `{ razorpay_payment_id, razorpay_order_id, razorpay_signature }`; dismiss → `cancelled` |

All adapters implement `GatewayAdapter` (00‑types). Adding Adyen / Braintree / PayU later means one more script, no domain change.

**Adapter results.** `confirm` / `handleAction` resolve a `GatewayResult` `{ status, payload? }` and the port acts on it; an adapter never calls the backend. `succeeded | processing | requires_action`: the port posts `payload` as `gatewayPayload` to `POST /payments/{id}/confirm` (`{ status }` when a `confirm` has no payload; a `handleAction` without one is followed by polling). `failed`: the port rejects with `payload.error` — the gateway's own `PaymentError`, never posted — or with one built from `payload.code` / `payload.message` (`payment:failed`). `cancelled` (also an error whose reason is `cancelled`): the customer backed out, the port cancels the intent (`POST /payments/{id}/cancel`, `payment:cancelled`). An adapter rejects only when it could not do its work (script load, vendor exception → `PaymentError{reason:'gateway'}`; bad input → `ValidationError`). `mount(container, opts)` receives the intent as `opts.intent`; `handleAction(action, host)` the intent's client secret as `action.params.clientSecret` and, on a redirect return, the query of the return URL as `action.params.returnParams`.

**PayPal / Razorpay hand‑over.** The Razorpay `handler` and a PayPal approval resolve the adapter's `confirm`, which is waiting inside `payments.confirm(id, { element })` or `payments.pay`; the port posts the proof and turns a dismissed checkout into a cancelled intent as above. A PayPal button the host only mounted has no `confirm` waiting: the adapter then calls `payments.confirm(intent.id, { gatewayPayload: { orderID, payerID } })` itself, once (`autoConfirm: false` leaves the approval to a later `payments.confirm(id, { element })`).

#### `createPayments({ gateways?: GatewayAdapter[], returnUrl?, navigate?: (url) => void, storageKey? = 'payment', onPaid?, pollIntervalMs? = 2000, actionHtmlMode?: 'data'|'sandbox'|'srcdoc' = 'data', http?, store?, events? } = {}) → PaymentsPort`
`returnUrl`: where gateways send the customer back (default: the page that creates the intent). `navigate`: performs the full‑page redirect (default `location.assign`; required outside a browser). `storageKey`: prefix of the two storage keys. `onPaid`: the booking step (below). `pollIntervalMs`: delay between two status polls. `actionHtmlMode`: how challenge markup is framed (`handleAction`). With `http`, `store` and `events` the port attaches itself (stand‑alone use: default paths, and in‑memory storage unless a `storage` is given too — nothing then survives a navigation, which the port reports as `persisted: false`).
Effects: none (adapter registry).
Throws: `ConfigError` (invalid option or adapter).

#### `payments.attach({ http, store, events, endpoints?, storage?, access?, logger?, timers?, now?, onPaid? }) → PaymentsPort` · `payments.isAttached() → boolean` · `payments.destroy() → void`
`createClient` calls `attach` with its own parts and `onPaid: (intent) => booking.waitForTicketing(intent.bookingId)`. `storage` is `{ get, set, remove, isAvailable? }` (the SDK storage facade; `isAvailable() === false` — the facade after its fallback to memory — means a write does not outlive the page). Until then every network function rejects with `ConfigError` and the reads report an empty state (the gateway registry, `mount`, `tokenize`, `validateCard` and `cardBrand` work detached). Attaching the same parts again only takes over a given `onPaid`; other parts re‑bind the port. `destroy` — the port calls it on `client:destroyed` — stops pollers and countdowns (pending waits and pipelines reject with `AbortError{reason:'destroyed'}`), removes rendered actions, unmounts gateway elements and aborts the port's requests; the slice and the persisted redirect state stay, and the port can be attached again.
Effects: state (registers `payment`) · listeners `client:destroyed`, `auth:login|logout` (saved instruments leave the slice with their identity) · timer clear · dom.
Throws: `ConfigError` (`http`, `store` or `events` missing).

**The booking step (`onPaid`).** The package knows nothing of bookings: once a payment has succeeded, `pay` / `retry` / `resumeAfterRedirect` call `onPaid(intent) → Booking|Promise<Booking>` — the one of the call (`ui.onPaid`, `{ onPaid }`), else of `createPayments`, else of `attach` — and resolve `booking` with what it resolves (or reject with what it rejects). Without one, `booking` is the store's `booking.current` when that is the booking paid, else `null`.

#### `payments.methods(bookingId?, { fresh? } = {}, opts?) → Promise<PaymentMethod[]>`
Methods available for this booking's amount/currency/market: cards, UPI, net‑banking, wallets, Apple/Google Pay, PayPal, BNPL/EMI, bank transfer, pay‑later, OTA wallet, loyalty points, gift cards, vouchers; each with fees and saved instruments.
Effects: net `GET /bookings/{id}/payment-methods` · state `payment.methods`.

#### `payments.quote(bookingId?, { method: PaymentMethodType, savedMethodId?, credits?, emiPlanId?, currency? }, opts?) → Promise<PaymentQuote>`
Payable total after surcharges, credits and FX for the chosen method (shown on the pay button).
Effects: net `POST /bookings/{id}/payment-quote` · state `payment.quote`.

#### `payments.credits.apply(bookingId?, { wallet?: Money|'max', points?: number|'max', giftCardCode?, voucherId? }, opts?) → Promise<PaymentQuote>` · `payments.credits.remove(bookingId?, type, opts?) → Promise<PaymentQuote>` · `payments.credits.applied() → PaymentQuote['credits']`
Split part of the amount to stored value; remainder goes to the primary method.
Effects: net `POST|DELETE /bookings/{id}/credits` · state `payment.credits`, `payment.quote` · emit `wallet:updated` (reserved balance).
Throws: `ApiError{code:'GIFT_CARD_INVALID'|'INSUFFICIENT_BALANCE'|'VOUCHER_NOT_APPLICABLE'}`.

#### `payments.emiPlans(bookingId?, { bin?, bank? }, opts?) → Promise<EmiPlan[]>`
Effects: net `GET /bookings/{id}/emi-plans`.

#### `payments.createIntent(bookingId?, { method: PaymentMethodType, gateway?, savedMethodId?, saveMethod?, emiPlanId?, billingAddress?, returnUrl?, currency?, metadata? }, opts?) → Promise<PaymentIntent>`
Create the server‑side intent for the quoted amount (after credits). Idempotent per booking + method + the amount last quoted: the same call replays the same intent — rejecting with its `PaymentError` once the backend holds it as failed or cancelled (see `retry`) — and a changed amount (credits applied since) creates a new one; `opts.idempotencyKey` overrides the key. Persists the intent id and the round‑trip state (see `handleAction`) so a redirect can be resumed; the event says whether that worked.
Effects: net `POST /bookings/{id}/payments` (with `Idempotency-Key`) · state `payment.intent`, `payment.status` · storage `payment.intent.id`, `payment.returnState` · emit `payment:intentCreated` (`{ intent, persisted?, error? }`: `persisted` for an intent that is still open, `error` the `StorageError` when it is `false`).
Throws: `PaymentError{reason:'method_unavailable'}`, `BookingError` (booking no longer payable).

#### `payments.gateways.register(adapter: GatewayAdapter) → void` · `payments.gateways.get(name) → GatewayAdapter` · `payments.gateways.list() → string[]`
Adapters wrap Stripe / Adyen / Razorpay / Braintree / Checkout.com / Juspay etc.; the SDK never sees raw PANs when the adapter uses hosted fields.
Effects: none (registration); `adapter.load()` may inject a script tag.

#### `payments.mount(intent, container: HTMLElement, { style?, fields? } = {}) → Promise<GatewayElement>`
Mount the gateway's hosted payment element for `intent.method.gateway`: `adapter.mount(container, { intent, clientSecret, amount, currency, returnUrl, locale, payments, ...options })`. Effects: dom · gateway script load.

#### `payments.tokenize(element: GatewayElement, billing?: Address) → Promise<{ token, brand?, last4? }>`
For gateways that tokenize before confirm. Effects: gateway network call (not through `http`).

#### `payments.confirm(intentId?, { token?, element?, vpa?, bankCode?, walletProvider?, upiFlow?: 'collect'|'intent', deviceData?, consent?, gatewayPayload? } = {}, opts?) → Promise<PaymentIntent>`
Submit the instrument. Resolves with status `processing | requires_action | succeeded`. With an `element`, its adapter confirms (or tokenizes) first and the port acts on the result (see *Adapter results*). A confirm moves money, so it is sent once: no `Idempotency-Key` of the SDK's making and no automatic retry (only the caller's own `opts.idempotencyKey` / `opts.retries` allow one; a lost answer is settled by `waitForResult`), a second call for the same intent while one is in flight shares it, and an intent that already succeeded resolves as it is.
Effects: net `POST /payments/{id}/confirm` (and/or gateway `confirm`; `POST /payments/{id}/cancel` when the customer backed out at the gateway) · state `payment.intent` · emit `payment:processing | payment:actionRequired | payment:succeeded` (`payment:failed | payment:cancelled` on rejection).
Throws: `PaymentError`.

#### `payments.handleAction(intent?, { container?: HTMLElement, onRedirect?: (url, { persisted }) => boolean } = {}) → Promise<PaymentIntent>`
Drive `intent.action`: 3‑DS iframe challenge, full‑page redirect (persists state first), UPI collect polling with countdown (`payment.action.remainingMs`), UPI intent deep link / QR, OTP, native wallet SDK. Then continues to `waitForResult`; after a real navigation it resolves with the still pending intent.
`iframe` / `native_sdk` go to the gateway adapter's `handleAction` when it has one. Otherwise a challenge is framed into `container`: `action.url` (http(s), never a script or `data:` URL) as it is; `action.html` as `actionHtmlMode` says — `'data'`: a `data:` document, whose opaque origin cannot reach the page (its form post carries `Origin: null`) while the issuer page it posts to loads as an ordinary third‑party frame with its own cookies; `'sandbox'`: `srcdoc` sandboxed (`allow-forms allow-scripts allow-popups`, no `allow-same-origin`: the issuer page then has no cookies or storage), for a CSP that cannot allow `data:` frames; `'srcdoc'`: plain `srcdoc`, a frame of the page's own origin that can script the page — only for a host that trusts the backend's markup as its own code. Every frame has a title, `referrerpolicy="no-referrer"` and `allow="payment *; publickey-credentials-get *"`.
CSP: `frame-src` must allow `data:` (mode `'data'` only) and the origins a challenge navigates to (issuer, gateway) — in practice `frame-src data: https:`. A page whose policy blocks the `data:` frame does not leave the customer in front of an empty frame: on the browser's `securitypolicyviolation` report (enforced `frame-src` / `child-src` / `default-src`, blocked `data:`) the port logs a warning and shows the markup as mode `'sandbox'` does — still an opaque origin, but the issuer page then runs without cookies, so such a host should allow `data:` or choose its mode. A `data:` / `srcdoc` document has no policy of its own and inherits the page's: its inline script and form post need `script-src` / `form-action` to allow them, so a page with a strict policy should have the backend send `action.url`. A `data:` document has no base URL either: the markup must name its form target, scripts and images with absolute `https:` URLs (a relative one resolves nowhere; under `srcdoc` it resolved against the page).
The persisted state (`payment.returnState`, 24 h) is the minimum to resume: the intent and booking ids, `payment` (intent without its client secret, status, action), `offers.selection` with the offers of the pick and of the current itinerary, and the chosen `ancillaries` — never the booking or the cart themselves (traveler data), what can be fetched again (search results, methods, saved instruments, quote and credits), secrets or travel documents. `payment:redirecting` carries `persisted` (and the `StorageError` as `error` when the state could not be saved: storage full, private mode, a storage that is memory only) and `onRedirect` gets the same flag, so the host can warn the customer or return `false` to stay; left alone the port navigates anyway (the intent id alone, or the return URL, may still resume it). A UPI intent without a `container` hands over to the UPI app the same way: the state is saved, then `onRedirect(deepLink, { persisted })` may return `false` to keep the SDK from opening the link (no `payment:redirecting`: the page stays and the SDK keeps watching).
Effects: dom (iframe / QR; a `securitypolicyviolation` listener while a `data:` frame is shown) · nav (redirect; `onRedirect` returning `false` suppresses and keeps polling) · storage `payment.returnState` · state `payment.action` · timer · emit `payment:actionRequired`, `payment:redirecting` (`{ intent, url, persisted, error? }`).
Throws: `PaymentError{reason:'requires_action'}` (step cannot be shown), `PaymentError{reason:'expired'}` (action expired), `TimeoutError`.

#### `payments.waitForResult(intentId?, { timeoutMs? = 180000, intervalMs? } = {}, opts?) → Promise<PaymentIntent>`
Poll until terminal, every `intervalMs` (default: `pollIntervalMs`): resolves on `succeeded`, rejects with `PaymentError` on `failed` / `cancelled`. Concurrent waits for one intent share one poller (the interval of the first), each with its own `timeoutMs` and `opts.signal`; a retryable poll error does not end the wait. Effects: net `GET /payments/{id}` ×n · state · timer · emit `payment:succeeded | payment:failed | payment:cancelled`.
Throws: `PaymentError`, `TimeoutError` (after `timeoutMs`; the status stays as it was).

#### `payments.pay(bookingId?, params: Parameters<createIntent>[1] & Parameters<confirm>[1], ui?: { container?, onRedirect?, onPaid? }) → Promise<{ intent, booking: Booking|null }>`
Convenience pipeline: `quote → createIntent → (mount/tokenize) → confirm → handleAction → waitForResult → onPaid`. With no instrument at all and a `ui.container`, the gateway's own checkout is mounted there to collect one. After a full‑page redirect it resolves `{ intent: requires_action, booking: null }` (continue with `resumeAfterRedirect`). Called again after a failure or a cancellation it replays the same intent (creation is idempotent) and rejects the same way once the backend has closed it: a new attempt is `retry`.
Effects: union of the steps.

#### `payments.resumeAfterRedirect({ url?, timeoutMs?, onPaid? } = {}, opts?) → Promise<{ intent: PaymentIntent, booking: Booking|null, state?: object }|null>`
Call on page load: detects gateway return params (`url`, default: the page URL) / persisted intent id, restores the state saved before the redirect (`state`: the restored slices), fetches the intent, lets the gateway adapter read the return params and continues `waitForResult` (`timeoutMs`), then `onPaid`. The adapter is asked when the intent awaits an action and when the backend never saw it confirmed (the gateway's script left the page first): its proof is posted as `gatewayPayload`; an awaited step it reports as not completed rejects. For an unconfirmed intent only a payment counts (`succeeded`, or `processing` with a payload): one the gateway holds no payment for (failed, cancelled, a step the customer left open) stays open and nothing is posted. `null` when nothing to resume (no network call) or the backend no longer knows the intent; `{ intent, booking: null, state? }` at once for an intent that is still unconfirmed (a reload mid‑checkout) — never for one the gateway holds a payment for: that one is watched until the backend has settled it, also when there was no proof to post or it could not be posted (`TimeoutError` if it never does; the intent id stays persisted), so the customer is not asked to pay twice. Concurrent calls share one run.
Effects: net `GET /payments/{id}` ×n, `POST /payments/{id}/confirm` (gateway proof) · state restore + `payment` · storage consume `payment.returnState` · emit per outcome.
Throws: `PaymentError`, `TimeoutError`.

#### `payments.cancel(intentId?, opts?) → Promise<PaymentIntent>`
Abort an unconfirmed / awaiting‑action intent (e.g. user closes UPI prompt); a pending `waitForResult` of it rejects with `PaymentError{reason:'cancelled'}`. Effects: net `POST /payments/{id}/cancel` · state · storage remove · emit `payment:cancelled`.

#### `payments.retry(bookingId?, params, ui?) → Promise<{ intent, booking: Booking|null }>`
New intent after a failure or a cancellation (same as `pay`, but checks booking still payable, cancels a previous intent that is still open and reuses credits).
Effects: as `pay`, plus net `GET /bookings/{id}/payment-methods`, `POST /payments/{id}/cancel`.
Throws: as `pay`, `BookingError` (no longer payable), `ConflictError{code:'PAYMENT_IN_PROGRESS'}` (a payment is still processing).

#### `payments.intent() → PaymentIntent|null` · `payments.status() → PaymentIntent['status']|null` · `payments.quoteState() → PaymentQuote|null`
Effects: none.

#### `payments.savedMethods.list({ fresh? } = {}, opts?) → Promise<SavedMethod[]>` · `.remove(id, opts?)` · `.setDefault(id, opts?)`
Effects: net `GET|DELETE|POST /me/payment-methods[/{id}]` · state `payment.savedMethods`.

#### `payments.receipt(bookingId?, opts?) → Promise<Document>` · `payments.refunds(bookingId?, opts?) → Promise<Refund[]>`
Effects: net `GET /bookings/{id}/receipt`, `GET /bookings/{id}/refunds` · state `trips.refunds`.

#### `payments.validateCard(card: { number, expMonth, expYear, cvc, name }) → ValidationResult` · `payments.cardBrand(number) → string`
Only for non‑hosted entry (merchant is PCI‑SAQ‑D). Effects: none.

#### `payments.clear() → void`
Reset the payment state; pending waits and pipelines reject with `AbortError{reason:'cleared'}`.
Effects: state `payment` reset · storage remove intent/return state · timer clear · dom (rendered actions removed).
