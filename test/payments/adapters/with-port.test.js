// @vitest-environment jsdom
// The three gateway adapters driven through the real payments port (src/payments/index.js) against
// the in-memory backend of src/mock/handlers/payments.js, with fake vendor SDKs injected. These
// tests pin the contract between the two sides — what the port reads off an adapter result and
// what reaches `POST /payments/{id}/confirm` — which neither side's unit tests can see.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http as msw, getResponse } from 'msw';
import { server } from '../../setup.js';
import { createPayments } from '../../../src/payments/index.js';
import { createHandlers } from '../../../src/mock/handlers/payments.js';
import { createTestContext } from '../../helpers/ctx.js';
import { stripeAdapter } from '../../../src/payments/adapters/stripe.js';
import { paypalAdapter } from '../../../src/payments/adapters/paypal.js';
import { razorpayAdapter } from '../../../src/payments/adapters/razorpay.js';
import { ConflictError, NetworkError, PaymentError } from '../../../src/errors/index.js';

const BASE = 'https://api.ota.com';
const BOOKING = 'bkg_1001';

/** @type {Array<{ destroy: () => void }>} */
const cleanup = [];
let container;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  while (cleanup.length) {
    try {
      cleanup.pop().destroy();
    } catch {
      // already destroyed
    }
  }
  container.remove();
});

/** `fetch` answered in process by the handlers registered on the MSW server. */
async function localFetch(input, init) {
  const request = new Request(input, init);
  const response = await getResponse(server.listHandlers(), request);
  if (!response)
    throw new TypeError(`fetch failed: no handler for ${request.method} ${request.url}`);
  return response;
}

/** A booking charged in a currency PayPal takes (the mock offers the PayPal method for it). */
const USD_BOOKING = { amount: { amount: '150.00', currency: 'USD' } };

/**
 * A mock backend (`backend`: its options), a test context and a port attached to it with one real
 * adapter.
 */
function setup(adapter, backend = {}) {
  server.use(...createHandlers(backend));
  const port = createPayments({
    gateways: [adapter],
    returnUrl: 'https://www.ota.com/checkout/return',
    navigate: vi.fn(),
    pollIntervalMs: 5,
  });
  const t = createTestContext({ fetch: localFetch, guest: true, payments: port });
  cleanup.push(t);
  port.attach({
    http: t.http,
    store: t.store,
    events: t.events,
    config: t.config,
    endpoints: t.endpoints,
    auth: t.auth,
    access: t.access,
    storage: t.storage,
    logger: t.ctx.logger,
    timers: t.ctx.timers,
    now: t.ctx.now,
  });
  cleanup.push(port);
  /** Bodies posted to `POST /payments/{id}/confirm` (the mock backend still answers them). */
  const confirms = [];
  server.use(
    msw.post(`${BASE}/v1/payments/:id/confirm`, async ({ request }) => {
      confirms.push(await request.clone().json());
      return undefined;
    })
  );
  return { port, t, confirms, types: () => t.emitted().map((e) => e.type) };
}

/** Rejection of a promise (fails when it resolves). */
async function rejection(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected the promise to reject');
}

/** Wait until `check()` holds (the port and the fake vendors talk over a few async hops). */
async function until(check) {
  for (let i = 0; i < 500; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('until: the condition never held');
}

describe('stripeAdapter behind the payments port', () => {
  function fakeStripe() {
    const element = { on: vi.fn(), mount: vi.fn(), destroy: vi.fn() };
    const elements = { create: vi.fn(() => element) };
    const stripe = {
      elements: vi.fn(() => elements),
      confirmPayment: vi.fn(async () => ({
        paymentIntent: { id: 'pi_gw_1', status: 'succeeded' },
      })),
      retrievePaymentIntent: vi.fn(async () => ({
        paymentIntent: { id: 'pi_gw_1', status: 'requires_payment_method' },
      })),
      handleNextAction: vi.fn(async () => ({
        paymentIntent: { id: 'pi_gw_1', status: 'succeeded' },
      })),
    };
    return { stripe, elements, element };
  }

  async function mounted() {
    const fake = fakeStripe();
    const ctx = setup(stripeAdapter({ stripe: fake.stripe }));
    const intent = await ctx.port.createIntent(BOOKING, { method: 'card', gateway: 'stripe' });
    const element = await ctx.port.mount(intent, container);
    return { ...fake, ...ctx, intent, element };
  }

  it('mounts against the client secret and posts the gateway proof after a successful confirm', async () => {
    const { port, stripe, elements, intent, element, confirms } = await mounted();
    expect(intent.method.gateway).toBe('stripe');
    expect(stripe.elements).toHaveBeenCalledWith(
      expect.objectContaining({ clientSecret: intent.clientSecret })
    );

    const done = await port.confirm(intent.id, { element });
    expect(done.status).toBe('succeeded');
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(1);
    expect(stripe.confirmPayment).toHaveBeenCalledWith({
      elements,
      clientSecret: intent.clientSecret,
      // The port's configured return URL reaches Stripe when the intent names none.
      confirmParams: { return_url: intent.returnUrl || 'https://www.ota.com/checkout/return' },
      redirect: 'if_required',
    });
    expect(confirms).toEqual([{ gatewayPayload: { paymentIntentId: 'pi_gw_1' } }]);
  });

  it('keeps the reason and the message of a decline all the way to the caller', async () => {
    const { port, stripe, intent, element, confirms, types } = await mounted();
    stripe.confirmPayment.mockResolvedValueOnce({
      error: {
        type: 'card_error',
        code: 'card_declined',
        decline_code: 'insufficient_funds',
        message: 'Your card has insufficient funds.',
      },
    });
    const error = await rejection(port.confirm(intent.id, { element }));
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('insufficient_funds');
    expect(error.message).toBe('Your card has insufficient funds.');
    expect(port.status()).toBe('failed');
    expect(types()).toContain('payment:failed');
    // A declined payment is never reported to the backend as confirmed.
    expect(confirms).toEqual([]);
  });

  it('maps every failure reason the adapter knows through the port', async () => {
    const cases = [
      [{ type: 'card_error', code: 'expired_card' }, 'expired'],
      [{ type: 'card_error', code: 'card_declined', decline_code: 'fraudulent' }, 'fraud'],
      [{ type: 'card_error', code: 'authentication_required' }, 'authentication_failed'],
      [{ type: 'card_error', code: 'incorrect_cvc' }, 'declined'],
      [
        { type: 'invalid_request_error', code: 'payment_method_not_available' },
        'method_unavailable',
      ],
      [{ type: 'invalid_request_error', code: 'parameter_missing' }, 'gateway'],
    ];
    for (const [stripeError, reason] of cases) {
      const { port, stripe, intent, element } = await mounted();
      stripe.confirmPayment.mockResolvedValueOnce({ error: stripeError });
      const error = await rejection(port.confirm(intent.id, { element }));
      expect(error, JSON.stringify(stripeError)).toBeInstanceOf(PaymentError);
      expect(error.reason, JSON.stringify(stripeError)).toBe(reason);
    }
  });

  it('leaves the payment open when a confirmation ends in a connection error of unknown outcome', async () => {
    const { port, stripe, intent, element, confirms, types } = await mounted();
    stripe.confirmPayment.mockResolvedValueOnce({ error: { type: 'api_connection_error' } });
    const error = await rejection(port.confirm(intent.id, { element }));
    expect(error).toBeInstanceOf(NetworkError);
    // Not failed, not cancelled: the same intent can be confirmed again.
    expect(port.status()).toBe('requires_confirmation');
    expect(types()).not.toContain('payment:failed');
    expect(confirms).toEqual([]);

    const done = await port.confirm(intent.id, { element });
    expect(done.status).toBe('succeeded');
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(2);
    expect(confirms).toHaveLength(1);
  });

  it('hands the intent to mount and the client secret to handleAction, as the adapter expects', async () => {
    const { t, port, stripe, intent, confirms } = await mounted();
    // mount(container, { intent, … }): the Elements group is bound to the secret of that intent.
    expect(stripe.elements).toHaveBeenCalledTimes(1);
    expect(stripe.elements.mock.calls[0][0].clientSecret).toBe(intent.clientSecret);

    // The backend asks for a challenge without repeating the secret in the action.
    const challenged = await port.confirm(intent.id, { token: 'tok_ok' });
    expect(challenged.status).toBe('requires_action');
    expect(challenged.action).toMatchObject({ type: 'iframe' });
    expect(JSON.stringify(challenged.action)).not.toContain(intent.clientSecret);
    confirms.length = 0;

    const done = await port.handleAction(challenged);
    expect(done.status).toBe('succeeded');
    // handleAction(action, host): Stripe drives its own challenge with the secret of the intent.
    expect(stripe.handleNextAction).toHaveBeenCalledTimes(1);
    expect(stripe.handleNextAction).toHaveBeenCalledWith({ clientSecret: intent.clientSecret });
    expect(confirms).toEqual([{ gatewayPayload: { paymentIntentId: 'pi_gw_1' } }]);
    // The secret was added for the adapter only: the action of the event is the backend's.
    const [required] = t.emitted('payment:actionRequired');
    expect(required.payload.action).toEqual(challenged.action);
    expect(required.payload.action.params).not.toHaveProperty('clientSecret');
  });

  it('reads a redirect Stripe.js drove itself: the proof is posted for an intent nobody confirmed', async () => {
    const { port, stripe, intent, confirms, types } = await mounted();
    // stripe.confirmPayment left the page for the bank before the port could post the confirm.
    expect(port.status()).toBe('requires_confirmation');
    const back = (status) =>
      `https://www.ota.com/checkout/return?payment_intent=pi_gw_1&payment_intent_client_secret=${intent.clientSecret}&redirect_status=${status}`;

    // The bank declined, or the page was merely reloaded: Stripe holds no payment. The intent is
    // handed back open, not failed.
    const unpaid = await port.resumeAfterRedirect({ url: back('failed') });
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith(intent.clientSecret);
    expect(unpaid.intent.status).toBe('requires_confirmation');
    expect(unpaid.booking).toBeNull();
    expect(confirms).toEqual([]);
    expect(types()).not.toContain('payment:failed');

    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_gw_1', status: 'succeeded' },
    });
    const paid = await port.resumeAfterRedirect({ url: back('succeeded') });
    expect(paid.intent).toMatchObject({ id: intent.id, status: 'succeeded' });
    expect(confirms).toEqual([{ gatewayPayload: { paymentIntentId: 'pi_gw_1' } }]);
    expect(stripe.confirmPayment).not.toHaveBeenCalled();
    expect(types()).toContain('payment:succeeded');
  });

  it('reports a cancelled gateway intent as a cancellation', async () => {
    const { port, stripe, intent, element, types } = await mounted();
    stripe.confirmPayment.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_gw_1', status: 'canceled' },
    });
    const error = await rejection(port.confirm(intent.id, { element }));
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('cancelled');
    expect(port.status()).toBe('cancelled');
    expect(types()).toContain('payment:cancelled');
    expect(types()).not.toContain('payment:failed');
  });
});

describe('paypalAdapter behind the payments port', () => {
  function fakePaypal() {
    const paypal = {
      Buttons: vi.fn((options) => ({
        options,
        isEligible: () => true,
        render: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
      })),
    };
    return { paypal, callbacks: () => paypal.Buttons.mock.calls.at(-1)[0] };
  }

  it('submits the approval of a button the host merely mounted through payments.confirm, once', async () => {
    const { paypal, callbacks } = fakePaypal();
    const { port, confirms, types } = setup(paypalAdapter({ paypal }), USD_BOOKING);
    // The PayPal method itself, as the backend lists it for a booking PayPal can charge.
    const methods = await port.methods(BOOKING);
    expect(methods.find((m) => m.type === 'paypal')).toMatchObject({
      gateway: 'paypal',
      available: true,
    });
    const intent = await port.createIntent(BOOKING, { method: 'paypal' });
    expect(intent.method).toEqual({ type: 'paypal', gateway: 'paypal' });
    const element = await port.mount(intent, container);

    // The payer clicks the button and approves; nobody called payments.confirm.
    const orderId = await callbacks().createOrder({}, {});
    // mount got the intent: PayPal is answered with the order the backend created for it.
    expect(intent.gatewayOrderId).toMatch(/^ORDER-/);
    expect(orderId).toBe(intent.gatewayOrderId);
    await callbacks().onApprove({ orderID: orderId, payerID: 'PAYER-1' });

    expect(confirms).toEqual([{ gatewayPayload: { orderID: orderId, payerID: 'PAYER-1' } }]);
    expect(port.status()).toBe('succeeded');
    expect(types()).toContain('payment:succeeded');
    expect(element.isComplete()).toBe(true);

    // A late payments.confirm({ element }) must not post the approval a second time, whether the
    // port answers it with the paid intent or the adapter refuses to hand the approval out again.
    const late = await port.confirm(intent.id, { element }).catch((e) => e);
    if (late instanceof Error) expect(late).toBeInstanceOf(ConflictError);
    else expect(late.status).toBe('succeeded');
    expect(confirms).toHaveLength(1);
    expect(port.status()).toBe('succeeded');
    expect(types()).not.toContain('payment:failed');
    expect(types()).not.toContain('payment:cancelled');
  });

  it('lets the pay pipeline collect the approval and post it exactly once', async () => {
    const { paypal, callbacks } = fakePaypal();
    const { port, confirms } = setup(paypalAdapter({ paypal }), USD_BOOKING);
    const paying = port.pay(BOOKING, { method: 'paypal' }, { container });
    await until(() => paypal.Buttons.mock.calls.length === 1);
    // Let the pipeline reach the adapter's confirm() before the payer acts.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const orderId = await callbacks().createOrder({}, {});
    await callbacks().onApprove({ orderID: orderId, payerID: 'PAYER-2' });

    const result = await paying;
    expect(result.intent.status).toBe('succeeded');
    expect(result.intent.method.type).toBe('paypal');
    expect(orderId).toBe(result.intent.gatewayOrderId);
    expect(confirms).toEqual([{ gatewayPayload: { orderID: orderId, payerID: 'PAYER-2' } }]);
  });

  it('turns a popup the payer closed during pay into a cancelled payment', async () => {
    const { paypal, callbacks } = fakePaypal();
    const { port, confirms, types } = setup(paypalAdapter({ paypal }), USD_BOOKING);
    const paying = port.pay(BOOKING, { method: 'paypal' }, { container });
    const outcome = rejection(paying);
    await until(() => paypal.Buttons.mock.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await callbacks().createOrder({}, {});
    callbacks().onCancel({ orderID: 'ORDER-X' });

    const error = await outcome;
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('cancelled');
    expect(port.status()).toBe('cancelled');
    expect(types()).toContain('payment:cancelled');
    expect(confirms).toEqual([]);
  });
});

describe('razorpayAdapter behind the payments port', () => {
  function fakeRazorpay() {
    const instances = [];
    const Razorpay = vi.fn(function Razorpay(options) {
      this.options = options;
      this.handlers = {};
      this.on = (evt, fn) => {
        this.handlers[evt] = fn;
      };
      this.open = vi.fn();
      this.close = vi.fn();
      instances.push(this);
    });
    return { Razorpay, instances };
  }

  function paying() {
    const fake = fakeRazorpay();
    const ctx = setup(razorpayAdapter({ keyId: 'rzp_test_1', Razorpay: fake.Razorpay }));
    const promise = ctx.port.pay(BOOKING, { method: 'card', gateway: 'razorpay' }, { container });
    return { ...fake, ...ctx, promise };
  }

  it('opens Checkout for the intent and posts the proof of the handler', async () => {
    const { instances, promise, port, confirms } = paying();
    await until(() => instances.length === 1);
    const { options } = instances[0];
    const intent = port.intent();
    // The order comes from the intent as src/types.js types it (`gatewayOrderId`); the amount is
    // in exact paise.
    expect(options.key).toBe('rzp_test_1');
    expect(intent.gatewayOrderId).toBe(`order_${intent.id}`);
    expect(options.order_id).toBe(intent.gatewayOrderId);
    expect(options.currency).toBe(intent.amount.currency);
    expect(options.amount).toBe(Math.round(Number(intent.amount.amount) * 100));
    expect(options.method).toMatchObject({ card: true, upi: false });

    options.handler({
      razorpay_payment_id: 'pay_1',
      razorpay_order_id: options.order_id,
      razorpay_signature: 'sig_1',
    });
    const result = await promise;
    expect(result.intent.status).toBe('succeeded');
    expect(confirms).toEqual([
      {
        gatewayPayload: {
          razorpay_payment_id: 'pay_1',
          razorpay_order_id: options.order_id,
          razorpay_signature: 'sig_1',
        },
      },
    ]);
    expect(instances).toHaveLength(1);
  });

  it('turns a dismissed checkout into a cancelled payment and posts nothing', async () => {
    const { instances, promise, port, confirms, types } = paying();
    const outcome = rejection(promise);
    await until(() => instances.length === 1);
    instances[0].options.modal.ondismiss();
    const error = await outcome;
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('cancelled');
    expect(port.status()).toBe('cancelled');
    expect(types()).toContain('payment:cancelled');
    expect(types()).not.toContain('payment:failed');
    expect(confirms).toEqual([]);
  });

  it('keeps the reason of the attempt that failed inside the checkout', async () => {
    const { instances, promise, port, confirms } = paying();
    const outcome = rejection(promise);
    await until(() => instances.length === 1);
    instances[0].handlers['payment.failed']({
      error: {
        code: 'BAD_REQUEST_ERROR',
        description: 'Your account has insufficient balance.',
        reason: 'insufficient_funds',
        metadata: { payment_id: 'pay_9', order_id: 'order_9' },
      },
    });
    instances[0].options.modal.ondismiss();
    const error = await outcome;
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('insufficient_funds');
    expect(error.message).toBe('Your account has insufficient balance.');
    expect(port.status()).toBe('failed');
    expect(confirms).toEqual([]);
  });
});
