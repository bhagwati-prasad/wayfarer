// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripeAdapter } from '../../../src/payments/adapters/stripe.js';
import {
  ConfigError,
  NetworkError,
  PaymentError,
  UnsupportedError,
  ValidationError,
} from '../../../src/errors/index.js';

const SECRET = 'pi_123_secret_abc';
const STRIPE_JS = 'https://js.stripe.com/v3/';

/** A PaymentIntent of the OTA backend, as `payments.createIntent` returns it. */
function intentOf(extra = {}) {
  return {
    id: 'int_1',
    bookingId: 'bkg_1',
    status: 'requires_confirmation',
    amount: { amount: '250.00', currency: 'EUR' },
    method: { type: 'card', gateway: 'stripe' },
    clientSecret: SECRET,
    returnUrl: 'https://ota.example/pay/return',
    createdAt: '2026-01-10T10:00:00+00:00',
    ...extra,
  };
}

/** Fake Stripe.js: the `Stripe` factory, its instance, one Elements group and one element. */
function fakeStripe() {
  const handlers = {};
  const element = {
    on: vi.fn((evt, fn) => {
      handlers[evt] = fn;
      return element;
    }),
    mount: vi.fn(),
    unmount: vi.fn(),
    destroy: vi.fn(),
  };
  const elements = { create: vi.fn(() => element) };
  const stripe = {
    elements: vi.fn(() => elements),
    confirmPayment: vi.fn(async () => ({ paymentIntent: { id: 'pi_123', status: 'succeeded' } })),
    retrievePaymentIntent: vi.fn(async () => ({
      paymentIntent: { id: 'pi_123', status: 'succeeded' },
    })),
    handleNextAction: vi.fn(async () => ({
      paymentIntent: { id: 'pi_123', status: 'succeeded' },
    })),
  };
  const Stripe = vi.fn(() => stripe);
  return { Stripe, stripe, elements, element, fire: (evt, payload) => handlers[evt](payload) };
}

function stripeScripts() {
  return Array.from(document.getElementsByTagName('script'));
}

/** Let pending microtasks (the awaits before a vendor call) run. */
async function tick() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

let container;

beforeEach(() => {
  container = document.createElement('div');
  container.id = 'pay';
  document.body.appendChild(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  container.remove();
  for (const el of stripeScripts()) el.remove();
  delete globalThis.Stripe;
  window.history.replaceState({}, '', '/');
});

describe('payments/adapters/stripe.js factory', () => {
  it('returns a GatewayAdapter named stripe', () => {
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: fakeStripe().Stripe });
    expect(adapter.name).toBe('stripe');
    expect(Object.keys(adapter).sort()).toEqual([
      'confirm',
      'handleAction',
      'load',
      'mount',
      'name',
      'unmount',
    ]);
  });

  it('throws ConfigError without a publishable key', () => {
    for (const bad of [undefined, null, {}, { publishableKey: '' }, { stripe: vi.fn() }]) {
      let caught;
      try {
        stripeAdapter(bad);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect(caught.details.issues[0].path).toBe('publishableKey');
    }
  });

  it('accepts an initialised Stripe instance without a key and never calls a factory', async () => {
    const { stripe, elements } = fakeStripe();
    const adapter = stripeAdapter({ stripe });
    await adapter.load();
    await adapter.mount(container, { intent: intentOf() });
    expect(stripe.elements).toHaveBeenCalledWith({ clientSecret: SECRET });
    expect(elements.create).toHaveBeenCalledWith('payment', {});
    expect(stripeScripts()).toHaveLength(0);
  });

  it('does not touch the vendor until load / mount is called', () => {
    const { Stripe } = fakeStripe();
    stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    expect(Stripe).not.toHaveBeenCalled();
    expect(stripeScripts()).toHaveLength(0);
  });
});

describe('payments/adapters/stripe.js load', () => {
  it('creates the Stripe instance once from the injected global', async () => {
    const { Stripe } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    await expect(adapter.load()).resolves.toBeUndefined();
    await adapter.load();
    await adapter.mount(container, { intent: intentOf() });
    expect(Stripe).toHaveBeenCalledTimes(1);
    expect(Stripe).toHaveBeenCalledWith('pk_test_1');
    expect(stripeScripts()).toHaveLength(0);
  });

  it('passes locale, stripeAccount and apiVersion to Stripe()', async () => {
    const { Stripe } = fakeStripe();
    const adapter = stripeAdapter({
      publishableKey: 'pk_test_1',
      locale: 'fr',
      stripeAccount: 'acct_9',
      apiVersion: '2025-01-01',
      stripe: Stripe,
    });
    await adapter.load();
    expect(Stripe).toHaveBeenCalledWith('pk_test_1', {
      locale: 'fr',
      stripeAccount: 'acct_9',
      apiVersion: '2025-01-01',
    });
  });

  it('loads Stripe.js v3 through a script tag when nothing is injected', async () => {
    const { Stripe } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', nonce: 'n-7' });
    const first = adapter.load();
    const second = adapter.load();
    await Promise.resolve();
    const tags = stripeScripts();
    expect(tags).toHaveLength(1);
    expect(tags[0].getAttribute('src')).toBe(STRIPE_JS);
    expect(tags[0].getAttribute('nonce')).toBe('n-7');
    expect(tags[0].async).toBe(true);

    globalThis.Stripe = Stripe;
    tags[0].dispatchEvent(new Event('load'));
    await first;
    await second;
    expect(Stripe).toHaveBeenCalledTimes(1);
    expect(Stripe).toHaveBeenCalledWith('pk_test_1');
  });

  it('honours scriptUrl, and retries after a failed load', async () => {
    const { Stripe } = fakeStripe();
    const url = 'https://cdn.ota.example/stripe-v3.js';
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', scriptUrl: url });
    const failed = adapter.load();
    await Promise.resolve();
    expect(stripeScripts()[0].getAttribute('src')).toBe(url);
    stripeScripts()[0].dispatchEvent(new Event('error'));
    await expect(failed).rejects.toBeInstanceOf(NetworkError);
    expect(stripeScripts()).toHaveLength(0);

    const retry = adapter.load();
    await Promise.resolve();
    expect(stripeScripts()).toHaveLength(1);
    globalThis.Stripe = Stripe;
    stripeScripts()[0].dispatchEvent(new Event('load'));
    await expect(retry).resolves.toBeUndefined();
  });

  it('rejects with UnsupportedError when there is no document (SSR)', async () => {
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1' });
    vi.stubGlobal('document', undefined);
    await expect(adapter.load()).rejects.toBeInstanceOf(UnsupportedError);
  });

  it('rejects with PaymentError{gateway} when the loaded global is not the Stripe factory', async () => {
    globalThis.Stripe = { not: 'a function' };
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1' });
    const error = await adapter.load().catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.details).toEqual({ gateway: 'stripe' });
    expect(stripeScripts()).toHaveLength(0);
  });

  it('wraps a throwing Stripe() into PaymentError{gateway}', async () => {
    const boom = new Error('Invalid API Key provided');
    const adapter = stripeAdapter({
      publishableKey: 'pk_bad',
      stripe: vi.fn(() => {
        throw boom;
      }),
    });
    const error = await adapter.load().catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.message).toBe('Invalid API Key provided');
    expect(error.cause).toBe(boom);
  });
});

describe('payments/adapters/stripe.js mount', () => {
  it('creates Elements for the client secret and mounts a Payment Element', async () => {
    const { Stripe, stripe, elements, element } = fakeStripe();
    const appearance = { theme: 'stripe' };
    const adapter = stripeAdapter({
      publishableKey: 'pk_test_1',
      appearance,
      locale: 'fr',
      stripe: Stripe,
    });
    const el = await adapter.mount(container, { intent: intentOf() });

    expect(stripe.elements).toHaveBeenCalledTimes(1);
    expect(stripe.elements).toHaveBeenCalledWith({
      clientSecret: SECRET,
      appearance,
      locale: 'fr',
    });
    expect(elements.create).toHaveBeenCalledTimes(1);
    expect(elements.create).toHaveBeenCalledWith('payment', {});
    expect(element.mount).toHaveBeenCalledTimes(1);
    expect(element.mount).toHaveBeenCalledWith(container);
    expect(element.on.mock.calls.map(([evt]) => evt)).toEqual(['ready', 'loaderror', 'change']);

    expect(el.el).toBe(container);
    expect(el.isComplete()).toBe(false);
    expect(typeof el.on).toBe('function');
  });

  it('accepts a selector, mount-level style / locale and Payment Element options', async () => {
    const { Stripe, stripe, elements, element } = fakeStripe();
    const adapter = stripeAdapter({
      publishableKey: 'pk_test_1',
      appearance: { theme: 'stripe' },
      locale: 'fr',
      stripe: Stripe,
    });
    const fields = { billingDetails: { address: 'never' } };
    const el = await adapter.mount('#pay', {
      clientSecret: 'pi_9_secret_z',
      style: { theme: 'night' },
      locale: 'de',
      layout: 'tabs',
      fields,
      elementOptions: { business: { name: 'Wayfarer' }, layout: 'accordion' },
    });
    expect(el.el).toBe(container);
    expect(stripe.elements).toHaveBeenCalledWith({
      clientSecret: 'pi_9_secret_z',
      appearance: { theme: 'night' },
      locale: 'de',
    });
    expect(elements.create).toHaveBeenCalledWith('payment', {
      business: { name: 'Wayfarer' },
      layout: 'tabs',
      fields,
    });
    expect(element.mount).toHaveBeenCalledWith(container);
  });

  it('tracks completeness from the element change event and relays ready / change', async () => {
    const { Stripe, fire } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const el = await adapter.mount(container, { intent: intentOf() });
    const onChange = vi.fn();
    const onReady = vi.fn();
    const off = el.on('change', onChange);
    el.on('ready', onReady);

    fire('ready', { elementType: 'payment' });
    expect(onReady).toHaveBeenCalledWith({});

    fire('change', { complete: false, empty: false, value: { type: 'card' } });
    expect(el.isComplete()).toBe(false);
    expect(onChange).toHaveBeenLastCalledWith({
      complete: false,
      empty: false,
      methodType: 'card',
    });

    fire('change', { complete: true, empty: false, value: { type: 'card' } });
    expect(el.isComplete()).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith({ complete: true, empty: false, methodType: 'card' });

    off();
    fire('change', { complete: false, empty: true, value: { type: 'card' } });
    expect(el.isComplete()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('replays ready to a listener added after the element became ready, until unmount', async () => {
    const { Stripe, fire } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const el = await adapter.mount(container, { intent: intentOf() });
    fire('ready', { elementType: 'payment' });
    const late = vi.fn();
    const removed = vi.fn();
    el.on('ready', late);
    el.on('ready', removed)();
    expect(late).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledWith({});
    expect(removed).not.toHaveBeenCalled();

    adapter.unmount(el);
    const afterUnmount = vi.fn();
    el.on('ready', afterUnmount);
    await Promise.resolve();
    expect(afterUnmount).not.toHaveBeenCalled();
  });

  it('reports an element load error as PaymentError on the error event', async () => {
    const { Stripe, fire } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const el = await adapter.mount(container, { intent: intentOf() });
    const onError = vi.fn();
    el.on('error', onError);
    fire('loaderror', {
      elementType: 'payment',
      error: { type: 'invalid_request_error', message: 'No such payment_intent' },
    });
    expect(onError).toHaveBeenCalledTimes(1);
    const [error] = onError.mock.calls[0];
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.message).toBe('No such payment_intent');
    expect(error.details).toEqual({
      gateway: 'stripe',
      type: 'invalid_request_error',
      paymentIntentId: 'pi_123',
    });
  });

  it('isolates a throwing listener and reports it to the error listeners', async () => {
    const { Stripe, fire } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const el = await adapter.mount(container, { intent: intentOf() });
    const second = vi.fn();
    const onError = vi.fn(() => {
      throw new Error('error listeners may fail too');
    });
    el.on('change', () => {
      throw new Error('host bug');
    });
    el.on('change', second);
    el.on('error', onError);
    expect(() => fire('change', { complete: true })).not.toThrow();
    expect(second).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toBe('host bug');
    expect(el.on('change', 'not a function')).toBeTypeOf('function');
  });

  it('mounts the Express Checkout Element when expressCheckout is set', async () => {
    const { Stripe, stripe, elements, element, fire } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const el = await adapter.mount(container, { intent: intentOf(), expressCheckout: true });
    expect(stripe.elements).toHaveBeenCalledWith({ clientSecret: SECRET });
    expect(elements.create).toHaveBeenCalledWith('expressCheckout', {});
    expect(element.mount).toHaveBeenCalledWith(container);
    expect(element.on.mock.calls.map(([evt]) => evt)).toEqual([
      'ready',
      'loaderror',
      'confirm',
      'cancel',
    ]);

    const onReady = vi.fn();
    const onChange = vi.fn();
    el.on('ready', onReady);
    el.on('change', onChange);
    fire('ready', { availablePaymentMethods: { applePay: true, googlePay: false } });
    expect(onReady).toHaveBeenCalledWith({
      availablePaymentMethods: { applePay: true, googlePay: false },
    });

    expect(el.isComplete()).toBe(false);
    fire('confirm', { expressPaymentType: 'apple_pay', paymentFailed: vi.fn() });
    expect(el.isComplete()).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith({ complete: true, expressPaymentType: 'apple_pay' });

    fire('cancel');
    expect(el.isComplete()).toBe(false);
    expect(onChange).toHaveBeenLastCalledWith({ complete: false });
  });

  it('passes Express Checkout Element options through', async () => {
    const { Stripe, elements } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    await adapter.mount(container, {
      intent: intentOf(),
      expressCheckout: { buttonType: { applePay: 'book', googlePay: 'book' }, buttonHeight: 48 },
    });
    expect(elements.create).toHaveBeenCalledWith('expressCheckout', {
      buttonType: { applePay: 'book', googlePay: 'book' },
      buttonHeight: 48,
    });
  });

  it('rejects with ValidationError for a bad container or a missing client secret', async () => {
    const { Stripe, stripe } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    for (const bad of [null, undefined, '#nope', '!!!', {}, document.createTextNode('x')]) {
      const error = await adapter.mount(bad, { intent: intentOf() }).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('container');
    }
    const noSecret = await adapter
      .mount(container, { intent: intentOf({ clientSecret: undefined }) })
      .catch((e) => e);
    expect(noSecret).toBeInstanceOf(ValidationError);
    expect(noSecret.issues).toEqual([
      {
        path: 'intent.clientSecret',
        code: 'required',
        message: 'the intent has no clientSecret',
      },
    ]);
    expect(Stripe).not.toHaveBeenCalled();
    expect(stripe.elements).not.toHaveBeenCalled();
  });

  it('destroys a half-created element when mounting it fails', async () => {
    const { Stripe, element } = fakeStripe();
    element.mount.mockImplementation(() => {
      throw new Error(`The selector did not match; secret ${SECRET}`);
    });
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const error = await adapter.mount(container, { intent: intentOf() }).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.message).toBe('The selector did not match; secret [redacted]');
    expect(element.destroy).toHaveBeenCalledTimes(1);
  });

  it('wraps a vendor exception while mounting into PaymentError{gateway}', async () => {
    const { Stripe, stripe } = fakeStripe();
    const boom = new Error('Invalid value for elements(): clientSecret');
    stripe.elements.mockImplementation(() => {
      throw boom;
    });
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const error = await adapter.mount(container, { intent: intentOf() }).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.cause).toBe(boom);
    expect(error.details).toEqual({ gateway: 'stripe' });
  });
});

describe('payments/adapters/stripe.js confirm', () => {
  async function mounted(options = {}, mountOpts = {}) {
    const fake = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: fake.Stripe, ...options });
    const el = await adapter.mount(container, { intent: intentOf(), ...mountOpts });
    return { ...fake, adapter, el };
  }

  it('calls stripe.confirmPayment with the elements, the secret, the return url and redirect if_required', async () => {
    const { adapter, el, stripe, elements } = await mounted();
    const result = await adapter.confirm(intentOf(), el);
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(1);
    expect(stripe.confirmPayment).toHaveBeenCalledWith({
      elements,
      clientSecret: SECRET,
      confirmParams: { return_url: 'https://ota.example/pay/return' },
      redirect: 'if_required',
    });
    expect(stripe.confirmPayment.mock.calls[0][0].elements).toBe(elements);
    expect(result).toEqual({ status: 'succeeded', payload: { paymentIntentId: 'pi_123' } });
  });

  it('maps the PaymentIntent status of the answer', async () => {
    const { adapter, el, stripe } = await mounted();
    const cases = [
      ['succeeded', 'succeeded'],
      ['processing', 'processing'],
      ['requires_capture', 'processing'],
      ['requires_confirmation', 'processing'],
      ['requires_action', 'requires_action'],
      ['requires_source_action', 'requires_action'],
    ];
    for (const [stripeStatus, status] of cases) {
      stripe.confirmPayment.mockResolvedValueOnce({
        paymentIntent: { id: 'pi_123', status: stripeStatus, next_action: { type: 'x' } },
      });
      await expect(adapter.confirm(intentOf(), el)).resolves.toEqual({
        status,
        payload: { paymentIntentId: 'pi_123' },
      });
    }
  });

  it('returns requires_action with the intent id when Stripe leaves an action pending', async () => {
    const { adapter, el, stripe } = await mounted();
    stripe.confirmPayment.mockResolvedValueOnce({
      paymentIntent: {
        id: 'pi_777',
        status: 'requires_action',
        next_action: { type: 'display_bank_transfer_instructions' },
      },
    });
    const result = await adapter.confirm(intentOf(), el);
    expect(result).toEqual({ status: 'requires_action', payload: { paymentIntentId: 'pi_777' } });
  });

  it('returns failed with a mapped PaymentError when the card is declined', async () => {
    const { adapter, el, stripe } = await mounted();
    stripe.confirmPayment.mockResolvedValueOnce({
      error: {
        type: 'card_error',
        code: 'card_declined',
        decline_code: 'generic_decline',
        message: 'Your card was declined.',
        payment_intent: { id: 'pi_123', client_secret: SECRET, status: 'requires_payment_method' },
        payment_method: { id: 'pm_1', card: { brand: 'visa', last4: '0002' } },
      },
    });
    const result = await adapter.confirm(intentOf(), el);
    expect(Object.keys(result)).toEqual(['status', 'payload']);
    expect(Object.keys(result.payload).sort()).toEqual([
      'code',
      'error',
      'message',
      'paymentIntentId',
      'reason',
    ]);
    expect(result.status).toBe('failed');
    expect(result.payload.paymentIntentId).toBe('pi_123');
    // What the payments port reads off a failed payload (it maps the code back to the reason).
    expect(result.payload.code).toBe('PAYMENT_DECLINED');
    expect(result.payload.reason).toBe('declined');
    expect(result.payload.message).toBe('Your card was declined.');
    const { error } = result.payload;
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('declined');
    expect(error.code).toBe('PAYMENT_DECLINED');
    expect(error.message).toBe('Your card was declined.');
    expect(error.retryable).toBe(true);
    expect(error.details).toEqual({
      gateway: 'stripe',
      type: 'card_error',
      code: 'card_declined',
      declineCode: 'generic_decline',
      paymentIntentId: 'pi_123',
    });
    // Nothing of the payment method or the client secret travels with the error.
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/0002|pm_1|secret/);
  });

  it('maps Stripe error codes to PaymentError reasons', async () => {
    const { adapter, el, stripe } = await mounted();
    const cases = [
      [{ type: 'card_error', code: 'card_declined' }, 'declined'],
      [
        { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds' },
        'insufficient_funds',
      ],
      [{ type: 'card_error', code: 'insufficient_funds' }, 'insufficient_funds'],
      [{ type: 'card_error', code: 'authentication_required' }, 'authentication_failed'],
      [
        { type: 'card_error', code: 'card_declined', decline_code: 'authentication_required' },
        'authentication_failed',
      ],
      [
        { type: 'invalid_request_error', code: 'payment_intent_authentication_failure' },
        'authentication_failed',
      ],
      [{ type: 'card_error', code: 'expired_card' }, 'expired'],
      [{ type: 'card_error', code: 'card_declined', decline_code: 'expired_card' }, 'expired'],
      [{ type: 'card_error', code: 'card_declined', decline_code: 'fraudulent' }, 'fraud'],
      [{ type: 'card_error', code: 'card_declined', decline_code: 'stolen_card' }, 'fraud'],
      [{ type: 'card_error', code: 'incorrect_cvc' }, 'declined'],
      [{ type: 'card_error', code: 'some_future_code' }, 'declined'],
      [{ type: 'card_error', code: 'processing_error' }, 'gateway'],
      [
        { type: 'invalid_request_error', code: 'payment_method_not_available' },
        'method_unavailable',
      ],
      [{ type: 'invalid_request_error', code: 'parameter_missing' }, 'gateway'],
      [{ type: 'idempotency_error' }, 'gateway'],
    ];
    for (const [stripeError, reason] of cases) {
      stripe.confirmPayment.mockResolvedValueOnce({ error: stripeError });
      const result = await adapter.confirm(intentOf(), el);
      expect(result.status).toBe('failed');
      expect(result.payload.error).toBeInstanceOf(PaymentError);
      expect(result.payload.error.reason, JSON.stringify(stripeError)).toBe(reason);
      expect(result.payload.error.retryable).toBe(reason !== 'fraud');
      // The plain strings the port reads agree with the error.
      expect(result.payload.reason).toBe(reason);
      expect(result.payload.code).toBe(result.payload.error.code);
      expect(result.payload.code).toMatch(/^PAYMENT_/);
      expect(result.payload.message).toBe('Payment failed');
      // No intent on the error: the id is read from the client secret.
      expect(result.payload.paymentIntentId).toBe('pi_123');
      expect(result.payload.error.message).toBe('Payment failed');
    }
    // A determinate error never triggers a lookup.
    expect(stripe.retrievePaymentIntent).not.toHaveBeenCalled();
  });

  it('reports an error that comes with an already paid intent by that intent, not as a failure', async () => {
    const { adapter, el, stripe } = await mounted();
    const cases = [
      ['succeeded', 'succeeded'],
      ['processing', 'processing'],
      ['requires_capture', 'processing'],
      ['requires_action', 'requires_action'],
    ];
    for (const [stripeStatus, status] of cases) {
      // A second confirmation of an intent the first one already moved.
      stripe.confirmPayment.mockResolvedValueOnce({
        error: {
          type: 'invalid_request_error',
          code: 'payment_intent_unexpected_state',
          message: 'This PaymentIntent has already been confirmed.',
          payment_intent: { id: 'pi_123', status: stripeStatus, client_secret: SECRET },
        },
      });
      await expect(adapter.confirm(intentOf(), el), stripeStatus).resolves.toEqual({
        status,
        payload: { paymentIntentId: 'pi_123' },
      });
    }

    stripe.confirmPayment.mockResolvedValueOnce({
      error: {
        type: 'invalid_request_error',
        code: 'payment_intent_unexpected_state',
        payment_intent: { id: 'pi_123', status: 'canceled' },
      },
    });
    const cancelled = await adapter.confirm(intentOf(), el);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.payload.reason).toBe('cancelled');

    // Still unpaid: the error stands.
    stripe.confirmPayment.mockResolvedValueOnce({
      error: {
        type: 'card_error',
        code: 'card_declined',
        payment_intent: { id: 'pi_123', status: 'requires_payment_method' },
      },
    });
    const declined = await adapter.confirm(intentOf(), el);
    expect(declined.status).toBe('failed');
    expect(declined.payload.reason).toBe('declined');
    expect(stripe.retrievePaymentIntent).not.toHaveBeenCalled();
  });

  it('looks the intent up after a connection / API error instead of guessing that it failed', async () => {
    const { adapter, el, stripe } = await mounted();
    for (const type of ['api_connection_error', 'api_error', 'rate_limit_error']) {
      // The answer got lost, the confirmation did not: Stripe has the intent as paid.
      stripe.confirmPayment.mockResolvedValueOnce({ error: { type, message: 'Network error' } });
      stripe.retrievePaymentIntent.mockResolvedValueOnce({
        paymentIntent: { id: 'pi_123', status: 'succeeded' },
      });
      await expect(adapter.confirm(intentOf(), el), type).resolves.toEqual({
        status: 'succeeded',
        payload: { paymentIntentId: 'pi_123' },
      });
      expect(stripe.retrievePaymentIntent).toHaveBeenLastCalledWith(SECRET);
    }
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledTimes(3);
    // One confirmation per call: nothing was retried.
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(3);

    stripe.confirmPayment.mockResolvedValueOnce({ error: { type: 'api_connection_error' } });
    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'requires_action' },
    });
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual({
      status: 'requires_action',
      payload: { paymentIntentId: 'pi_123' },
    });
  });

  it('rejects with a retryable NetworkError when the outcome of a confirmation stays unknown', async () => {
    const { adapter, el, stripe } = await mounted();
    const untouched = { paymentIntent: { id: 'pi_123', status: 'requires_payment_method' } };

    // Connection lost and the intent did not move: nothing was charged, the payment stays open.
    stripe.confirmPayment.mockResolvedValueOnce({
      error: { type: 'api_connection_error', message: `Failed to fetch ${SECRET}` },
    });
    stripe.retrievePaymentIntent.mockResolvedValueOnce(untouched);
    const offline = await adapter.confirm(intentOf(), el).catch((e) => e);
    expect(offline).toBeInstanceOf(NetworkError);
    expect(offline).not.toBeInstanceOf(PaymentError);
    expect(offline.retryable).toBe(true);
    expect(offline.message).toBe('Failed to fetch [redacted]');
    expect(offline.details).toEqual({
      gateway: 'stripe',
      type: 'api_connection_error',
      paymentIntentId: 'pi_123',
    });

    // The lookup fails too (throwing or answering with an error): still unknown, never `failed`.
    for (const type of ['api_connection_error', 'api_error', 'rate_limit_error']) {
      stripe.confirmPayment.mockResolvedValueOnce({ error: { type } });
      stripe.retrievePaymentIntent.mockRejectedValueOnce(new Error('offline'));
      const thrown = await adapter.confirm(intentOf(), el).catch((e) => e);
      expect(thrown, type).toBeInstanceOf(NetworkError);
      expect(thrown.message).toBe('The payment gateway could not be reached');

      stripe.confirmPayment.mockResolvedValueOnce({ error: { type } });
      stripe.retrievePaymentIntent.mockResolvedValueOnce({ error: { type } });
      await expect(adapter.confirm(intentOf(), el)).rejects.toBeInstanceOf(NetworkError);
    }

    // Stripe answered with a server error and the intent did not move: a gateway failure.
    for (const type of ['api_error', 'rate_limit_error']) {
      stripe.confirmPayment.mockResolvedValueOnce({ error: { type, code: 'constructor' } });
      stripe.retrievePaymentIntent.mockResolvedValueOnce(untouched);
      const result = await adapter.confirm(intentOf(), el);
      expect(result.status).toBe('failed');
      expect(result.payload.reason).toBe('gateway');
      expect(result.payload.code).toBe('PAYMENT_GATEWAY_ERROR');
    }
  });

  it('shares one stripe.confirmPayment between concurrent confirms of the same intent', async () => {
    const { adapter, el, stripe } = await mounted();
    let answer;
    stripe.confirmPayment.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const first = adapter.confirm(intentOf(), el);
    const second = adapter.confirm(intentOf(), el);
    const withoutElement = adapter.confirm(intentOf());
    await tick();
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(1);
    answer({ paymentIntent: { id: 'pi_123', status: 'succeeded' } });
    const expected = { status: 'succeeded', payload: { paymentIntentId: 'pi_123' } };
    await expect(first).resolves.toEqual(expected);
    await expect(second).resolves.toEqual(expected);
    await expect(withoutElement).resolves.toEqual(expected);
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(1);

    // Once it settled, a new call is a new confirmation (the host decided to try again).
    await adapter.confirm(intentOf(), el);
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(2);

    // A rejected confirmation is shared too, and does not block the next one.
    stripe.confirmPayment.mockRejectedValueOnce(new Error('boom'));
    const [a, b] = await Promise.all([
      adapter.confirm(intentOf(), el).catch((e) => e),
      adapter.confirm(intentOf(), el).catch((e) => e),
    ]);
    expect(a).toBeInstanceOf(PaymentError);
    expect(b).toBe(a);
    expect(stripe.confirmPayment).toHaveBeenCalledTimes(3);
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual(expected);
  });

  it('refuses to confirm an intent with an element mounted for another one', async () => {
    const { adapter, el, stripe } = await mounted();
    const error = await adapter
      .confirm(intentOf({ id: 'int_2', clientSecret: 'pi_999_secret_zzz' }), el)
      .catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues).toEqual([
      {
        path: 'element',
        code: 'intent_mismatch',
        message: 'the element was mounted for another payment intent; mount it again for this one',
      },
    ]);
    expect(stripe.confirmPayment).not.toHaveBeenCalled();
  });

  it('keeps the client secret out of error messages', async () => {
    const { adapter, el, stripe } = await mounted();
    stripe.confirmPayment.mockRejectedValueOnce(
      new Error(`IntegrationError: invalid clientSecret. You specified: ${SECRET}.`)
    );
    const thrown = await adapter.confirm(intentOf(), el).catch((e) => e);
    expect(thrown).toBeInstanceOf(PaymentError);
    expect(thrown.message).toBe(
      'IntegrationError: invalid clientSecret. You specified: [redacted].'
    );
    expect(JSON.stringify(thrown)).not.toContain('secret_abc');

    stripe.confirmPayment.mockResolvedValueOnce({
      error: {
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such payment_intent: pi_777_secret_other',
      },
    });
    const failed = await adapter.confirm(intentOf(), el);
    expect(failed.payload.message).toBe('No such payment_intent: [redacted]');
    expect(JSON.stringify(failed)).not.toContain('_secret_');

    // A secret that does not look like Stripe's is redacted as well when it is the one in use.
    const { Stripe, stripe: other } = fakeStripe();
    const odd = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    other.confirmPayment.mockRejectedValueOnce(new Error('bad secret cs_pi_0001'));
    const oddError = await odd.confirm(intentOf({ clientSecret: 'cs_pi_0001' })).catch((e) => e);
    expect(oddError.message).toBe('bad secret [redacted]');
  });

  it('uses the return url of the mount context when the intent names none, made absolute', async () => {
    const { adapter, el, stripe } = await mounted({}, { returnUrl: '/checkout/return?step=pay' });
    await adapter.confirm(intentOf({ returnUrl: undefined }), el);
    expect(stripe.confirmPayment.mock.calls[0][0].confirmParams).toEqual({
      return_url: new URL('/checkout/return?step=pay', window.location.href).href,
    });

    // The intent's own return url wins.
    await adapter.confirm(intentOf(), el);
    expect(stripe.confirmPayment.mock.calls[1][0].confirmParams).toEqual({
      return_url: 'https://ota.example/pay/return',
    });
  });

  it('rejects with ValidationError when Stripe reports incomplete payment details', async () => {
    const { adapter, el, stripe } = await mounted();
    stripe.confirmPayment.mockResolvedValueOnce({
      error: {
        type: 'validation_error',
        code: 'incomplete_number',
        message: 'Your card number is incomplete.',
      },
    });
    const error = await adapter.confirm(intentOf(), el).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues).toEqual([
      { path: 'element', code: 'incomplete_number', message: 'Your card number is incomplete.' },
    ]);
  });

  it('rejects with PaymentError{gateway} when Stripe throws or answers with nothing', async () => {
    const { adapter, el, stripe } = await mounted();
    const boom = new Error('IntegrationError: elements must be mounted');
    stripe.confirmPayment.mockRejectedValueOnce(boom);
    const thrown = await adapter.confirm(intentOf(), el).catch((e) => e);
    expect(thrown).toBeInstanceOf(PaymentError);
    expect(thrown.reason).toBe('gateway');
    expect(thrown.cause).toBe(boom);

    stripe.confirmPayment.mockResolvedValueOnce({});
    const empty = await adapter.confirm(intentOf(), el).catch((e) => e);
    expect(empty).toBeInstanceOf(PaymentError);
    expect(empty.reason).toBe('gateway');
    expect(empty.details).toEqual({ gateway: 'stripe' });
  });

  it('confirms without an element (saved method) and falls back to the page url as return url', async () => {
    const { Stripe, stripe } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    stripe.confirmPayment.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'processing' },
    });
    const result = await adapter.confirm(intentOf({ returnUrl: undefined }));
    expect(stripe.confirmPayment).toHaveBeenCalledWith({
      clientSecret: SECRET,
      confirmParams: { return_url: window.location.href },
      redirect: 'if_required',
    });
    expect(window.location.href).toMatch(/^http/);
    expect(result).toEqual({ status: 'processing', payload: { paymentIntentId: 'pi_123' } });
  });

  it('uses the secret the element was mounted with when the intent carries none', async () => {
    const { adapter, el, stripe, elements } = await mounted();
    await adapter.confirm(intentOf({ clientSecret: undefined }), el);
    expect(stripe.confirmPayment).toHaveBeenCalledWith({
      elements,
      clientSecret: SECRET,
      confirmParams: { return_url: 'https://ota.example/pay/return' },
      redirect: 'if_required',
    });
  });

  it('rejects with ValidationError for a foreign element or a missing secret', async () => {
    const { adapter, stripe } = await mounted();
    const foreign = { el: container, isComplete: () => true, on: () => () => {} };
    const wrongEl = await adapter.confirm(intentOf(), foreign).catch((e) => e);
    expect(wrongEl).toBeInstanceOf(ValidationError);
    expect(wrongEl.issues[0].path).toBe('element');

    const noSecret = await adapter.confirm(intentOf({ clientSecret: undefined })).catch((e) => e);
    expect(noSecret).toBeInstanceOf(ValidationError);
    expect(noSecret.issues[0].path).toBe('intent.clientSecret');
    expect(stripe.confirmPayment).not.toHaveBeenCalled();
  });

  it('tells the open wallet sheet when an Express Checkout confirmation fails', async () => {
    const { adapter, el, stripe, fire } = await mounted({}, { expressCheckout: true });
    const paymentFailed = vi.fn();
    fire('confirm', { expressPaymentType: 'google_pay', paymentFailed });
    stripe.confirmPayment.mockResolvedValueOnce({
      error: { type: 'card_error', code: 'card_declined', message: 'Declined' },
    });
    const failed = await adapter.confirm(intentOf(), el);
    expect(failed.status).toBe('failed');
    expect(paymentFailed).toHaveBeenCalledTimes(1);
    expect(paymentFailed).toHaveBeenCalledWith({ reason: 'fail' });

    const ok = await adapter.confirm(intentOf(), el);
    expect(ok).toEqual({ status: 'succeeded', payload: { paymentIntentId: 'pi_123' } });
    expect(paymentFailed).toHaveBeenCalledTimes(1);
  });
});

describe('payments/adapters/stripe.js handleAction', () => {
  function adapterWith() {
    const fake = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: fake.Stripe });
    return { ...fake, adapter };
  }

  it('retrieves the PaymentIntent after a redirect return', async () => {
    const { adapter, stripe } = adapterWith();
    const result = await adapter.handleAction(
      { type: 'redirect', params: { clientSecret: SECRET } },
      container
    );
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledTimes(1);
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith(SECRET);
    expect(stripe.handleNextAction).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'succeeded', payload: { paymentIntentId: 'pi_123' } });
  });

  it('reads the client secret from the action url', async () => {
    const { adapter, stripe } = adapterWith();
    await adapter.handleAction({
      type: 'redirect',
      url: 'https://ota.example/pay/return?payment_intent=pi_5&payment_intent_client_secret=pi_5_secret_q&redirect_status=succeeded',
    });
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith('pi_5_secret_q');
  });

  it('reads the client secret from the page url the gateway returned to', async () => {
    const { adapter, stripe } = adapterWith();
    window.history.replaceState(
      {},
      '',
      '/pay/return?payment_intent=pi_8&payment_intent_client_secret=pi_8_secret_r&redirect_status=failed'
    );
    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: {
        id: 'pi_8',
        status: 'requires_payment_method',
        last_payment_error: {
          type: 'invalid_request_error',
          code: 'payment_intent_authentication_failure',
          message: 'We are unable to authenticate your payment method.',
        },
      },
    });
    const result = await adapter.handleAction({ type: 'redirect' });
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith('pi_8_secret_r');
    expect(result.status).toBe('failed');
    expect(result.payload.paymentIntentId).toBe('pi_8');
    expect(result.payload.error).toBeInstanceOf(PaymentError);
    expect(result.payload.error.reason).toBe('authentication_failed');
    expect(result.payload.error.details).toEqual({
      gateway: 'stripe',
      type: 'invalid_request_error',
      code: 'payment_intent_authentication_failure',
      paymentIntentId: 'pi_8',
    });
  });

  it('maps the retrieved status: processing, still requires_action, failed without detail, cancelled', async () => {
    const { adapter, stripe } = adapterWith();
    const action = { type: 'redirect', params: { clientSecret: SECRET } };

    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'processing' },
    });
    await expect(adapter.handleAction(action)).resolves.toEqual({
      status: 'processing',
      payload: { paymentIntentId: 'pi_123' },
    });

    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'requires_action' },
    });
    await expect(adapter.handleAction(action)).resolves.toEqual({
      status: 'requires_action',
      payload: { paymentIntentId: 'pi_123' },
    });

    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'requires_payment_method' },
    });
    const declined = await adapter.handleAction(action);
    expect(declined.status).toBe('failed');
    expect(declined.payload.error.reason).toBe('declined');

    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'canceled' },
    });
    const cancelled = await adapter.handleAction(action);
    // A cancelled intent is a cancellation for the port, not a failed authentication.
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.payload.paymentIntentId).toBe('pi_123');
    expect(cancelled.payload.error).toBeInstanceOf(PaymentError);
    expect(cancelled.payload.error.reason).toBe('cancelled');
    expect(cancelled.payload.code).toBe('PAYMENT_CANCELLED');
    expect(cancelled.payload.reason).toBe('cancelled');
  });

  it('reads the client secret from the return parameters payments.resumeAfterRedirect hands over', async () => {
    const { adapter, stripe } = adapterWith();
    // The page URL says something else: what the port read from the return URL wins.
    window.history.replaceState({}, '', '/elsewhere?payment_intent_client_secret=pi_0_secret_page');
    const result = await adapter.handleAction(
      {
        type: 'iframe',
        url: 'https://hooks.stripe.com/3ds',
        params: {
          returnParams: {
            payment_intent: 'pi_6',
            payment_intent_client_secret: 'pi_6_secret_s',
            redirect_status: 'succeeded',
          },
        },
      },
      null
    );
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledTimes(1);
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith('pi_6_secret_s');
    // A return is read, never driven again.
    expect(stripe.handleNextAction).not.toHaveBeenCalled();
    expect(result.status).toBe('succeeded');

    // The secret the backend put on the action beats whatever a URL carries.
    await adapter.handleAction({
      type: 'redirect',
      params: {
        clientSecret: SECRET,
        returnParams: { payment_intent_client_secret: 'pi_6_secret_s' },
      },
    });
    expect(stripe.retrievePaymentIntent).toHaveBeenLastCalledWith(SECRET);
  });

  it('drives any non-redirect action that carries a client secret with stripe.handleNextAction', async () => {
    const { adapter, stripe } = adapterWith();
    stripe.handleNextAction.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'succeeded' },
    });
    const result = await adapter.handleAction(
      { type: 'iframe', url: 'https://ota.example/3ds', params: { clientSecret: SECRET } },
      container
    );
    expect(stripe.handleNextAction).toHaveBeenCalledTimes(1);
    expect(stripe.handleNextAction).toHaveBeenCalledWith({ clientSecret: SECRET });
    expect(stripe.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'succeeded', payload: { paymentIntentId: 'pi_123' } });

    // The challenge failed: a mapped failure with the strings the port reads.
    stripe.handleNextAction.mockResolvedValueOnce({
      error: {
        type: 'invalid_request_error',
        code: 'payment_intent_authentication_failure',
        message: 'We are unable to authenticate your payment method.',
        payment_intent: { id: 'pi_123', status: 'requires_payment_method' },
      },
    });
    const failed = await adapter.handleAction({
      type: 'native_sdk',
      params: { clientSecret: SECRET },
    });
    expect(failed.status).toBe('failed');
    expect(failed.payload.reason).toBe('authentication_failed');
    expect(failed.payload.code).toBe('PAYMENT_AUTHENTICATION_FAILED');

    // Nothing left to do on an intent that is already paid.
    stripe.handleNextAction.mockResolvedValueOnce({
      error: {
        type: 'invalid_request_error',
        code: 'payment_intent_unexpected_state',
        payment_intent: { id: 'pi_123', status: 'succeeded' },
      },
    });
    await expect(
      adapter.handleAction({ type: 'native_sdk', params: { clientSecret: SECRET } })
    ).resolves.toEqual({ status: 'succeeded', payload: { paymentIntentId: 'pi_123' } });
  });

  it('shows one challenge at a time and looks the intent up when its answer gets lost', async () => {
    const { adapter, stripe } = adapterWith();
    let answer;
    stripe.handleNextAction.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    const action = { type: 'native_sdk', params: { clientSecret: SECRET } };
    const first = adapter.handleAction(action);
    const second = adapter.handleAction(action);
    await tick();
    expect(stripe.handleNextAction).toHaveBeenCalledTimes(1);
    answer({ error: { type: 'api_connection_error' } });
    stripe.retrievePaymentIntent.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'processing' },
    });
    const expected = { status: 'processing', payload: { paymentIntentId: 'pi_123' } };
    await expect(first).resolves.toEqual(expected);
    await expect(second).resolves.toEqual(expected);
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('falls back to retrievePaymentIntent when Stripe.js has no handleNextAction', async () => {
    const { adapter, stripe } = adapterWith();
    delete stripe.handleNextAction;
    await adapter.handleAction({ type: 'native_sdk', params: { clientSecret: SECRET } });
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith(SECRET);
  });

  it('drives a native_sdk action with stripe.handleNextAction', async () => {
    const { adapter, stripe } = adapterWith();
    stripe.handleNextAction.mockResolvedValueOnce({
      paymentIntent: { id: 'pi_123', status: 'processing' },
    });
    const result = await adapter.handleAction({
      type: 'native_sdk',
      params: { client_secret: SECRET },
    });
    expect(stripe.handleNextAction).toHaveBeenCalledTimes(1);
    expect(stripe.handleNextAction).toHaveBeenCalledWith({ clientSecret: SECRET });
    expect(stripe.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 'processing', payload: { paymentIntentId: 'pi_123' } });
  });

  it('rejects with ValidationError without a client secret and PaymentError{gateway} when Stripe throws', async () => {
    const { adapter, stripe } = adapterWith();
    for (const action of [undefined, null, { type: 'redirect' }, { type: 'redirect', url: '/x' }]) {
      const error = await adapter.handleAction(action).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('action.params.clientSecret');
    }
    expect(stripe.retrievePaymentIntent).not.toHaveBeenCalled();

    const boom = new Error('network down');
    stripe.retrievePaymentIntent.mockRejectedValueOnce(boom);
    const error = await adapter
      .handleAction({ type: 'redirect', params: { clientSecret: SECRET } })
      .catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.cause).toBe(boom);
  });
});

describe('payments/adapters/stripe.js unmount', () => {
  it('destroys the element, drops its listeners and forgets it', async () => {
    const { Stripe, element, fire } = fakeStripe();
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const el = await adapter.mount(container, { intent: intentOf() });
    const onChange = vi.fn();
    el.on('change', onChange);
    fire('change', { complete: true });
    expect(el.isComplete()).toBe(true);

    expect(adapter.unmount(el)).toBeUndefined();
    expect(element.destroy).toHaveBeenCalledTimes(1);
    expect(element.unmount).not.toHaveBeenCalled();
    expect(el.isComplete()).toBe(false);
    fire('change', { complete: true });
    expect(onChange).toHaveBeenCalledTimes(1);

    adapter.unmount(el);
    expect(element.destroy).toHaveBeenCalledTimes(1);
    await expect(adapter.confirm(intentOf(), el)).rejects.toBeInstanceOf(ValidationError);
  });

  it('falls back to element.unmount, ignores unknown elements and vendor errors', async () => {
    const { Stripe, element } = fakeStripe();
    delete element.destroy;
    element.unmount.mockImplementation(() => {
      throw new Error('already gone');
    });
    const adapter = stripeAdapter({ publishableKey: 'pk_test_1', stripe: Stripe });
    const el = await adapter.mount(container, { intent: intentOf() });
    expect(() => adapter.unmount(el)).not.toThrow();
    expect(element.unmount).toHaveBeenCalledTimes(1);
    expect(() => adapter.unmount(undefined)).not.toThrow();
    expect(() => adapter.unmount({ el: container })).not.toThrow();
  });
});
