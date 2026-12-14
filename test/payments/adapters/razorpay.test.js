// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { razorpayAdapter } from '../../../src/payments/adapters/razorpay.js';
import {
  ConfigError,
  ConflictError,
  NetworkError,
  PaymentError,
  UnsupportedError,
  ValidationError,
} from '../../../src/errors/index.js';

const CHECKOUT_JS = 'https://checkout.razorpay.com/v1/checkout.js';

/** A PaymentIntent of the OTA backend, as `payments.createIntent` returns it. */
function intentOf(extra = {}) {
  return {
    id: 'int_1',
    bookingId: 'bkg_1',
    status: 'requires_confirmation',
    amount: { amount: '12345.50', currency: 'INR' },
    method: { type: 'upi', gateway: 'razorpay' },
    gatewayOrderId: 'order_9',
    createdAt: '2026-01-10T10:00:00+05:30',
    ...extra,
  };
}

/** Fake Checkout.js: the `Razorpay` constructor and every instance it created. */
function fakeRazorpay() {
  const instances = [];
  const Razorpay = vi.fn(function Razorpay(options) {
    this.options = options;
    this.handlers = {};
    this.on = vi.fn((evt, fn) => {
      this.handlers[evt] = fn;
    });
    this.open = vi.fn();
    this.close = vi.fn();
    instances.push(this);
  });
  return { Razorpay, instances };
}

/** `payment.failed` response of Checkout.js. */
function failureOf(error = {}) {
  return {
    error: {
      code: 'BAD_REQUEST_ERROR',
      description: 'Payment failed',
      source: 'bank',
      step: 'payment_authorization',
      reason: 'payment_failed',
      metadata: { order_id: 'order_9', payment_id: 'pay_1' },
      ...error,
    },
  };
}

function scripts() {
  return Array.from(document.getElementsByTagName('script'));
}

/** Let pending microtasks (the `await` before the modal opens) run. */
async function tick() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

let container;

beforeEach(() => {
  container = document.createElement('div');
  container.id = 'rzp';
  document.body.appendChild(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  container.remove();
  for (const el of scripts()) el.remove();
  delete globalThis.Razorpay;
});

describe('payments/adapters/razorpay.js factory', () => {
  it('returns a GatewayAdapter named razorpay', () => {
    const { Razorpay } = fakeRazorpay();
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay });
    expect(adapter.name).toBe('razorpay');
    expect(Object.keys(adapter).sort()).toEqual(['confirm', 'load', 'mount', 'name', 'unmount']);
    expect(Razorpay).not.toHaveBeenCalled();
  });

  it('throws ConfigError without a key id', () => {
    for (const bad of [undefined, null, {}, { keyId: '' }, { Razorpay: vi.fn() }]) {
      let caught;
      try {
        razorpayAdapter(bad);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect(caught.details.issues[0].path).toBe('keyId');
    }
  });
});

describe('payments/adapters/razorpay.js load', () => {
  it('loads Checkout.js through one script tag', async () => {
    const { Razorpay } = fakeRazorpay();
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', nonce: 'n-3' });
    const first = adapter.load();
    const second = adapter.load();
    const tags = scripts();
    expect(tags).toHaveLength(1);
    expect(tags[0].getAttribute('src')).toBe(CHECKOUT_JS);
    expect(tags[0].getAttribute('nonce')).toBe('n-3');
    expect(tags[0].async).toBe(true);

    globalThis.Razorpay = Razorpay;
    tags[0].dispatchEvent(new Event('load'));
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(Razorpay).not.toHaveBeenCalled();
  });

  it('honours scriptUrl, retries after a failed load and never loads when injected', async () => {
    const url = 'https://cdn.ota.example/rzp-checkout.js';
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', scriptUrl: url });
    const failed = adapter.load();
    expect(scripts()[0].getAttribute('src')).toBe(url);
    scripts()[0].dispatchEvent(new Event('error'));
    await expect(failed).rejects.toBeInstanceOf(NetworkError);
    expect(scripts()).toHaveLength(0);

    const retry = adapter.load();
    expect(scripts()).toHaveLength(1);
    globalThis.Razorpay = fakeRazorpay().Razorpay;
    scripts()[0].dispatchEvent(new Event('load'));
    await retry;
    scripts()[0].remove();
    delete globalThis.Razorpay;

    const injected = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay: fakeRazorpay().Razorpay });
    await injected.load();
    expect(scripts()).toHaveLength(0);
  });

  it('rejects with UnsupportedError when there is no document (SSR)', async () => {
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1' });
    vi.stubGlobal('document', undefined);
    await expect(adapter.load()).rejects.toBeInstanceOf(UnsupportedError);
  });
});

describe('payments/adapters/razorpay.js mount', () => {
  it('returns a lightweight element and opens nothing', async () => {
    const { Razorpay } = fakeRazorpay();
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay });
    const el = await adapter.mount(container, { intent: intentOf() });
    expect(el.el).toBe(container);
    expect(el.isComplete()).toBe(true);
    expect(typeof el.on).toBe('function');
    expect(container.childNodes).toHaveLength(0);
    expect(Razorpay).not.toHaveBeenCalled();

    const onReady = vi.fn();
    el.on('ready', onReady);
    await tick();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith({});

    const bySelector = await adapter.mount('#rzp');
    expect(bySelector.el).toBe(container);
  });

  it('loads Checkout.js while mounting', async () => {
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1' });
    const mounting = adapter.mount(container, { intent: intentOf() });
    expect(scripts()).toHaveLength(1);
    globalThis.Razorpay = fakeRazorpay().Razorpay;
    scripts()[0].dispatchEvent(new Event('load'));
    await expect(mounting).resolves.toMatchObject({ el: container });
  });

  it('rejects with ValidationError for a bad container', async () => {
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay: fakeRazorpay().Razorpay });
    for (const bad of [null, undefined, '#nope', '!!!', {}]) {
      const error = await adapter.mount(bad).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('container');
    }
  });
});

describe('payments/adapters/razorpay.js confirm', () => {
  function adapterWith(options = {}) {
    const fake = fakeRazorpay();
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay: fake.Razorpay, ...options });
    return { ...fake, adapter };
  }

  it('opens Razorpay Checkout with the order, the amount in minor units and the method narrowed', async () => {
    const { adapter, Razorpay, instances } = adapterWith({
      name: 'Acme Travel',
      theme: { color: '#0a7' },
      prefill: { name: 'Asha Rao', email: 'asha@example.com', contact: '+919900000000' },
    });
    const pending = adapter.confirm(intentOf());
    await tick();

    expect(Razorpay).toHaveBeenCalledTimes(1);
    expect(Razorpay.mock.instances).toHaveLength(1);
    const [checkout] = instances;
    expect(checkout.options).toEqual({
      key: 'rzp_test_1',
      order_id: 'order_9',
      amount: 1234550,
      currency: 'INR',
      name: 'Acme Travel',
      prefill: {
        name: 'Asha Rao',
        email: 'asha@example.com',
        contact: '+919900000000',
        method: 'upi',
      },
      theme: { color: '#0a7' },
      method: {
        card: false,
        upi: true,
        netbanking: false,
        wallet: false,
        emi: false,
        paylater: false,
      },
      handler: expect.any(Function),
      modal: { ondismiss: expect.any(Function) },
    });
    expect(Object.keys(checkout.options).sort()).toEqual([
      'amount',
      'currency',
      'handler',
      'key',
      'method',
      'modal',
      'name',
      'order_id',
      'prefill',
      'theme',
    ]);
    expect(checkout.on).toHaveBeenCalledTimes(1);
    expect(checkout.on).toHaveBeenCalledWith('payment.failed', expect.any(Function));
    expect(checkout.open).toHaveBeenCalledTimes(1);
    expect(checkout.open).toHaveBeenCalledWith();

    checkout.options.handler({
      razorpay_payment_id: 'pay_1',
      razorpay_order_id: 'order_9',
      razorpay_signature: 'sig_abc',
    });
    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: {
        razorpay_payment_id: 'pay_1',
        razorpay_order_id: 'order_9',
        razorpay_signature: 'sig_abc',
      },
    });
  });

  it('sends only the mandatory options when nothing else is configured or restrictable', async () => {
    const { adapter, instances } = adapterWith();
    const intent = intentOf({
      gatewayOrderId: undefined,
      method: { type: 'pay_later', gateway: 'razorpay' },
      action: { type: 'native_sdk', params: { orderId: 'order_from_action' } },
      amount: { amount: '5000', currency: 'jpy' },
    });
    adapter.confirm(intent);
    await tick();
    expect(instances[0].options).toEqual({
      key: 'rzp_test_1',
      order_id: 'order_from_action',
      amount: 5000,
      currency: 'JPY',
      handler: expect.any(Function),
      modal: { ondismiss: expect.any(Function) },
    });
  });

  it('narrows Checkout to each restrictable method type', async () => {
    for (const type of ['card', 'upi', 'netbanking', 'wallet', 'emi']) {
      const { adapter, instances } = adapterWith();
      adapter.confirm(intentOf({ method: { type, gateway: 'razorpay' } }));
      await tick();
      const { method, prefill } = instances[0].options;
      expect(Object.keys(method).sort()).toEqual([
        'card',
        'emi',
        'netbanking',
        'paylater',
        'upi',
        'wallet',
      ]);
      expect(Object.keys(method).filter((key) => method[key])).toEqual([type]);
      expect(prefill).toEqual({ method: type });
    }
    const { adapter, instances } = adapterWith();
    adapter.confirm(intentOf({ method: undefined }));
    await tick();
    expect(instances[0].options).not.toHaveProperty('method');
    expect(instances[0].options).not.toHaveProperty('prefill');
  });

  it('converts amounts by the currency exponent', async () => {
    const cases = [
      [{ amount: '1.00', currency: 'INR' }, 100],
      [{ amount: '0.5', currency: 'USD' }, 50],
      [{ amount: '1.234', currency: 'KWD' }, 1234],
      [{ amount: '799', currency: 'JPY' }, 799],
    ];
    for (const [amount, minor] of cases) {
      const { adapter, instances } = adapterWith();
      adapter.confirm(intentOf({ amount }));
      await tick();
      expect(instances[0].options.amount).toBe(minor);
      expect(instances[0].options.currency).toBe(amount.currency);
    }
  });

  it('merges per-mount prefill / theme and passes extra Checkout options through', async () => {
    const { adapter, instances } = adapterWith({
      name: 'Acme Travel',
      theme: { color: '#0a7' },
      prefill: { email: 'default@example.com' },
      checkout: {
        description: 'Flight booking',
        image: 'https://ota.example/logo.png',
        notes: { bookingId: 'bkg_1' },
        key: 'rzp_other',
        amount: 1,
        handler: vi.fn(),
        modal: { confirm_close: true, ondismiss: vi.fn() },
        theme: { hide_topbar: true },
      },
    });
    const el = await adapter.mount(container, {
      prefill: { email: 'asha@example.com', contact: '+919900000000' },
      theme: { backdrop_color: '#000' },
    });
    adapter.confirm(intentOf({ method: { type: 'card', gateway: 'razorpay' } }), el);
    await tick();
    expect(instances[0].options).toEqual({
      description: 'Flight booking',
      image: 'https://ota.example/logo.png',
      notes: { bookingId: 'bkg_1' },
      key: 'rzp_test_1',
      order_id: 'order_9',
      amount: 1234550,
      currency: 'INR',
      name: 'Acme Travel',
      prefill: { email: 'asha@example.com', contact: '+919900000000', method: 'card' },
      theme: { hide_topbar: true, color: '#0a7', backdrop_color: '#000' },
      method: {
        card: true,
        upi: false,
        netbanking: false,
        wallet: false,
        emi: false,
        paylater: false,
      },
      handler: expect.any(Function),
      modal: { confirm_close: true, ondismiss: expect.any(Function) },
    });
  });

  it('resolves cancelled when the payer dismisses the modal', async () => {
    const { adapter, instances } = adapterWith();
    const pending = adapter.confirm(intentOf());
    await tick();
    instances[0].options.modal.ondismiss();
    const result = await pending;
    expect(result).toEqual({ status: 'cancelled' });
    expect(Object.keys(result)).toEqual(['status']);

    // Whatever Checkout reports after the outcome is ignored.
    instances[0].options.handler({ razorpay_payment_id: 'late' });
    instances[0].handlers['payment.failed'](failureOf());
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  });

  it('resolves failed with the mapped PaymentError when the modal is closed after a failed attempt', async () => {
    const { adapter, instances } = adapterWith();
    const el = await adapter.mount(container);
    const onError = vi.fn();
    el.on('error', onError);
    const pending = adapter.confirm(intentOf(), el);
    await tick();
    const [checkout] = instances;

    checkout.handlers['payment.failed'](
      failureOf({ description: 'Your payment was declined by the bank.' })
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect(checkout.close).not.toHaveBeenCalled();
    checkout.options.modal.ondismiss();

    const result = await pending;
    expect(Object.keys(result)).toEqual(['status', 'payload']);
    expect(Object.keys(result.payload).sort()).toEqual([
      'code',
      'error',
      'message',
      'razorpay_order_id',
      'razorpay_payment_id',
      'reason',
    ]);
    expect(result.status).toBe('failed');
    expect(result.payload.razorpay_payment_id).toBe('pay_1');
    expect(result.payload.razorpay_order_id).toBe('order_9');
    // What the payments port reads off a failed payload (it maps the code back to the reason).
    expect(result.payload.code).toBe('PAYMENT_DECLINED');
    expect(result.payload.reason).toBe('declined');
    expect(result.payload.message).toBe('Your payment was declined by the bank.');
    const { error } = result.payload;
    expect(error).toBe(onError.mock.calls[0][0]);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('declined');
    expect(error.code).toBe('PAYMENT_DECLINED');
    expect(error.message).toBe('Your payment was declined by the bank.');
    expect(error.retryable).toBe(true);
    expect(error.details).toEqual({
      gateway: 'razorpay',
      code: 'BAD_REQUEST_ERROR',
      reason: 'payment_failed',
      source: 'bank',
      step: 'payment_authorization',
      paymentId: 'pay_1',
      orderId: 'order_9',
    });
  });

  it('maps payment.failed codes and reasons to PaymentError reasons', async () => {
    const cases = [
      [{ code: 'BAD_REQUEST_ERROR', reason: 'payment_failed' }, 'declined'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'card_declined' }, 'declined'],
      [{ code: 'BAD_REQUEST_ERROR', reason: undefined }, 'declined'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'payment_cancelled' }, 'cancelled'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'insufficient_funds' }, 'insufficient_funds'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'authentication_failed' }, 'authentication_failed'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'incorrect_otp' }, 'authentication_failed'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'incorrect_pin' }, 'authentication_failed'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'card_expired' }, 'expired'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'payment_timed_out' }, 'expired'],
      [{ code: 'BAD_REQUEST_ERROR', reason: 'payment_risk_check_failed' }, 'fraud'],
      [
        { code: 'BAD_REQUEST_ERROR', reason: 'international_transaction_not_allowed' },
        'method_unavailable',
      ],
      [{ code: 'GATEWAY_ERROR', reason: 'bank_technical_error' }, 'gateway'],
      [{ code: 'GATEWAY_ERROR', reason: 'payment_failed' }, 'gateway'],
      [{ code: 'SERVER_ERROR', reason: 'server_error' }, 'gateway'],
      [{ code: 'GATEWAY_ERROR', reason: 'insufficient_funds' }, 'insufficient_funds'],
      [{ code: undefined, reason: 'toString' }, 'declined'],
    ];
    for (const [failure, reason] of cases) {
      const { adapter, instances } = adapterWith();
      const pending = adapter.confirm(intentOf());
      await tick();
      instances[0].handlers['payment.failed'](failureOf(failure));
      instances[0].options.modal.ondismiss();
      const result = await pending;
      // An attempt the payer cancelled is a cancellation for the port, everything else a failure.
      expect(result.status, JSON.stringify(failure)).toBe(
        reason === 'cancelled' ? 'cancelled' : 'failed'
      );
      expect(result.payload.error).toBeInstanceOf(PaymentError);
      expect(result.payload.error.reason, JSON.stringify(failure)).toBe(reason);
      expect(result.payload.error.retryable).toBe(reason !== 'fraud');
      expect(result.payload.reason).toBe(reason);
      expect(result.payload.code).toBe(result.payload.error.code);
      expect(result.payload.code).toMatch(/^PAYMENT_/);
      expect(result.payload.message).toBe(result.payload.error.message);
    }
  });

  it('tolerates a payment.failed without details', async () => {
    const { adapter, instances } = adapterWith();
    const pending = adapter.confirm(intentOf());
    await tick();
    instances[0].handlers['payment.failed'](undefined);
    instances[0].options.modal.ondismiss();
    const result = await pending;
    expect(Object.keys(result.payload)).toEqual(['error', 'code', 'reason', 'message']);
    expect(result.payload.error.reason).toBe('declined');
    expect(result.payload.error.message).toBe('Payment failed');
    expect(result.payload.error.details).toEqual({ gateway: 'razorpay' });
  });

  it('lets the payer retry inside the modal: a later success wins over an earlier failure', async () => {
    const { adapter, instances } = adapterWith();
    const el = await adapter.mount(container);
    const onError = vi.fn();
    el.on('error', onError);
    const pending = adapter.confirm(intentOf(), el);
    await tick();
    instances[0].handlers['payment.failed'](failureOf());
    instances[0].handlers['payment.failed'](failureOf({ reason: 'incorrect_otp' }));
    instances[0].options.handler({
      razorpay_payment_id: 'pay_2',
      razorpay_order_id: 'order_9',
      razorpay_signature: 'sig_2',
    });
    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: {
        razorpay_payment_id: 'pay_2',
        razorpay_order_id: 'order_9',
        razorpay_signature: 'sig_2',
      },
    });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[1][0].reason).toBe('authentication_failed');
  });

  it('settles at once and closes the modal when in-modal retry is switched off', async () => {
    const { adapter, instances } = adapterWith({ checkout: { retry: { enabled: false } } });
    const pending = adapter.confirm(intentOf());
    await tick();
    expect(instances[0].options.retry).toEqual({ enabled: false });
    instances[0].handlers['payment.failed'](failureOf({ code: 'GATEWAY_ERROR' }));
    const result = await pending;
    expect(result.status).toBe('failed');
    expect(result.payload.error.reason).toBe('gateway');
    expect(result.payload.razorpay_payment_id).toBe('pay_1');
    expect(instances[0].close).toHaveBeenCalledTimes(1);
  });

  it('takes the order id from intent.clientSecret when the intent has no other gateway handle', async () => {
    // A PaymentIntent exactly as src/types.js types it: no gatewayOrderId, no action yet.
    const { adapter, instances } = adapterWith();
    const pending = adapter.confirm({
      id: 'pi_0001',
      bookingId: 'bkg_1001',
      status: 'requires_confirmation',
      amount: { amount: '12750.00', currency: 'INR' },
      method: { type: 'card', gateway: 'razorpay' },
      clientSecret: 'order_from_secret',
      createdAt: '2026-03-01T10:00:00Z',
    });
    await tick();
    expect(instances[0].options.order_id).toBe('order_from_secret');
    expect(instances[0].options.amount).toBe(1275000);
    instances[0].options.modal.ondismiss();
    await pending;

    // An explicit order id still wins, also the snake_case spelling on the action.
    for (const [extra, orderId] of [
      [{ clientSecret: 'cs_x' }, 'order_9'],
      [
        {
          gatewayOrderId: undefined,
          clientSecret: 'cs_x',
          action: { type: 'native_sdk', params: { order_id: 'order_snake' } },
        },
        'order_snake',
      ],
    ]) {
      const fresh = adapterWith();
      const waiting = fresh.adapter.confirm(intentOf(extra));
      await tick();
      expect(fresh.instances[0].options.order_id).toBe(orderId);
      fresh.instances[0].options.modal.ondismiss();
      await waiting;
    }
  });

  it('refuses an amount the currency cannot express instead of rounding it', async () => {
    const { adapter, Razorpay } = adapterWith();
    const cases = [
      { amount: '100.999', currency: 'INR' },
      { amount: '100.005', currency: 'INR' },
      { amount: '799.5', currency: 'JPY' },
      { amount: '1.2345', currency: 'KWD' },
      { amount: 10.001, currency: 'USD' },
    ];
    for (const amount of cases) {
      const error = await adapter.confirm(intentOf({ amount })).catch((e) => e);
      expect(error, JSON.stringify(amount)).toBeInstanceOf(ValidationError);
      expect(error.issues).toEqual([
        {
          path: 'intent.amount',
          code: 'precision',
          message: `the intent amount has more decimals than ${amount.currency} allows`,
        },
      ]);
    }
    expect(Razorpay).not.toHaveBeenCalled();

    // Extra zeros are not extra precision.
    const exact = [
      [{ amount: '100.5000', currency: 'INR' }, 10050],
      [{ amount: '0100.50', currency: 'INR' }, 10050],
      [{ amount: '799.00', currency: 'JPY' }, 799],
      [{ amount: 12.5, currency: 'USD' }, 1250],
      [{ amount: '90071992547409.91', currency: 'INR' }, 9007199254740991],
    ];
    for (const [amount, minor] of exact) {
      const fresh = adapterWith();
      const pending = fresh.adapter.confirm(intentOf({ amount }));
      await tick();
      expect(fresh.instances[0].options.amount, JSON.stringify(amount)).toBe(minor);
      fresh.instances[0].options.modal.ondismiss();
      await pending;
    }

    // Beyond what a JS number holds exactly: refused, never truncated.
    const huge = await adapter
      .confirm(intentOf({ amount: { amount: '90071992547409.92', currency: 'INR' } }))
      .catch((e) => e);
    expect(huge).toBeInstanceOf(ValidationError);
    expect(huge.issues[0].path).toBe('intent.amount');
  });

  it('hands on only the proof of the payment, with the order it was opened for', async () => {
    const { adapter, instances } = adapterWith();
    const pending = adapter.confirm(intentOf());
    await tick();
    instances[0].options.handler({
      razorpay_payment_id: 'pay_7',
      razorpay_signature: 'sig_7',
      // Nothing else Checkout may hand back travels on.
      card: { last4: '1111' },
      token: 'token_abc',
    });
    const result = await pending;
    expect(result).toEqual({
      status: 'processing',
      payload: {
        razorpay_payment_id: 'pay_7',
        razorpay_order_id: 'order_9',
        razorpay_signature: 'sig_7',
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/1111|token_abc/);

    // A success Checkout reports without ids is still a success for the server to verify:
    // reporting it as failed would invite a second payment.
    const bare = adapterWith();
    const waiting = bare.adapter.confirm(intentOf());
    await tick();
    bare.instances[0].options.handler(undefined);
    await expect(waiting).resolves.toEqual({
      status: 'processing',
      payload: { razorpay_order_id: 'order_9' },
    });
  });

  it('never opens a second checkout: another intent is refused while one is open', async () => {
    const { adapter, Razorpay, instances } = adapterWith();
    const first = adapter.confirm(intentOf());
    await tick();
    const other = intentOf({ id: 'int_2', gatewayOrderId: 'order_10' });
    const refused = await adapter.confirm(other).catch((e) => e);
    expect(refused).toBeInstanceOf(ConflictError);
    expect(refused.code).toBe('PAYMENT_IN_PROGRESS');
    expect(refused.retryable).toBe(true);
    expect(refused.details).toEqual({ gateway: 'razorpay', intentId: 'int_2', open: 'int_1' });
    expect(Razorpay).toHaveBeenCalledTimes(1);

    // The open checkout is untouched and still delivers its own proof.
    instances[0].options.handler({
      razorpay_payment_id: 'pay_1',
      razorpay_order_id: 'order_9',
      razorpay_signature: 'sig_1',
    });
    await expect(first).resolves.toMatchObject({
      status: 'processing',
      payload: { razorpay_order_id: 'order_9' },
    });

    // Once it closed, the other intent gets its own checkout.
    const second = adapter.confirm(other);
    await tick();
    expect(Razorpay).toHaveBeenCalledTimes(2);
    expect(instances[1].options.order_id).toBe('order_10');
    instances[1].options.modal.ondismiss();
    await expect(second).resolves.toEqual({ status: 'cancelled' });
  });

  it('opens one modal at a time: concurrent confirms share the outcome', async () => {
    const { adapter, Razorpay, instances } = adapterWith();
    const first = adapter.confirm(intentOf());
    const second = adapter.confirm(intentOf());
    expect(second).toBe(first);
    await tick();
    expect(Razorpay).toHaveBeenCalledTimes(1);
    instances[0].options.modal.ondismiss();
    await expect(second).resolves.toEqual({ status: 'cancelled' });

    const third = adapter.confirm(intentOf());
    expect(third).not.toBe(first);
    await tick();
    expect(Razorpay).toHaveBeenCalledTimes(2);
    instances[1].options.handler({
      razorpay_payment_id: 'pay_3',
      razorpay_order_id: 'order_9',
      razorpay_signature: 'sig_3',
    });
    await expect(third).resolves.toMatchObject({ status: 'processing' });
  });

  it('rejects with ValidationError before opening anything when the intent cannot be charged', async () => {
    const { adapter, Razorpay } = adapterWith();
    const cases = [
      [intentOf({ gatewayOrderId: undefined }), 'intent.gatewayOrderId'],
      [undefined, 'intent.gatewayOrderId'],
      [intentOf({ amount: undefined }), 'intent.amount'],
      [intentOf({ amount: { amount: '0', currency: 'INR' } }), 'intent.amount'],
    ];
    for (const [intent, path] of cases) {
      const error = await adapter.confirm(intent).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe(path);
    }
    await expect(
      adapter.confirm(intentOf({ amount: { amount: 'abc', currency: 'INR' } }))
    ).rejects.toBeInstanceOf(ValidationError);

    const foreign = { el: container, isComplete: () => true, on: () => () => {} };
    const wrongEl = await adapter.confirm(intentOf(), foreign).catch((e) => e);
    expect(wrongEl).toBeInstanceOf(ValidationError);
    expect(wrongEl.issues[0].path).toBe('element');
    expect(Razorpay).not.toHaveBeenCalled();
  });

  it('rejects with PaymentError{gateway} when Checkout cannot be opened, and recovers', async () => {
    const boom = new Error('No key passed');
    const Razorpay = vi.fn(function Razorpay() {
      throw boom;
    });
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay });
    const error = await adapter.confirm(intentOf()).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.message).toBe('No key passed');
    expect(error.cause).toBe(boom);
    expect(error.details).toEqual({ gateway: 'razorpay' });

    await expect(adapter.confirm(intentOf())).rejects.toBeInstanceOf(PaymentError);
    expect(Razorpay).toHaveBeenCalledTimes(2);
  });

  it('rejects with PaymentError{gateway} when the loaded global is not the Razorpay constructor', async () => {
    globalThis.Razorpay = { not: 'a constructor' };
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1' });
    const error = await adapter.confirm(intentOf()).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.details).toEqual({ gateway: 'razorpay' });
  });

  it('isolates a throwing error listener of the element', async () => {
    const { adapter, instances } = adapterWith();
    const el = await adapter.mount(container);
    const second = vi.fn();
    el.on('error', () => {
      throw new Error('host bug');
    });
    el.on('error', second);
    el.on('ready', () => {
      throw new Error('ready bug');
    });
    const pending = adapter.confirm(intentOf(), el);
    await tick();
    // The failing ready listener was reported to the error listeners; nothing escaped.
    expect(second).toHaveBeenCalledTimes(1);
    expect(second.mock.calls[0][0].message).toBe('ready bug');
    expect(() => instances[0].handlers['payment.failed'](failureOf())).not.toThrow();
    expect(second).toHaveBeenCalledTimes(2);
    expect(el.on('change', undefined)).toBeTypeOf('function');
    instances[0].options.modal.ondismiss();
    await expect(pending).resolves.toMatchObject({ status: 'failed' });
  });

  it('loads Checkout.js on confirm when it was neither injected nor mounted', async () => {
    const { Razorpay, instances } = fakeRazorpay();
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1' });
    const pending = adapter.confirm(intentOf());
    await tick();
    expect(scripts()).toHaveLength(1);
    globalThis.Razorpay = Razorpay;
    scripts()[0].dispatchEvent(new Event('load'));
    await tick();
    expect(instances).toHaveLength(1);
    instances[0].options.modal.ondismiss();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  });
});

describe('payments/adapters/razorpay.js unmount', () => {
  it('closes the checkout opened for the element and resolves its confirm as cancelled', async () => {
    const { Razorpay, instances } = fakeRazorpay();
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay });
    const el = await adapter.mount(container);
    const onError = vi.fn();
    el.on('error', onError);
    const pending = adapter.confirm(intentOf(), el);
    await tick();

    expect(adapter.unmount(el)).toBeUndefined();
    expect(instances[0].close).toHaveBeenCalledTimes(1);
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    instances[0].handlers['payment.failed'](failureOf());
    expect(onError).not.toHaveBeenCalled();

    adapter.unmount(el);
    expect(instances[0].close).toHaveBeenCalledTimes(1);
    await expect(adapter.confirm(intentOf(), el)).rejects.toBeInstanceOf(ValidationError);
  });

  it('never opens the modal when the element is unmounted while Checkout.js is loading', async () => {
    const { Razorpay, instances } = fakeRazorpay();
    globalThis.Razorpay = Razorpay;
    const preloaded = razorpayAdapter({ keyId: 'rzp_test_1' });
    const el = await preloaded.mount(container);
    const pending = preloaded.confirm(intentOf(), el);
    preloaded.unmount(el);
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
    expect(instances).toHaveLength(0);
  });

  it('leaves a checkout of another element alone and ignores unknown elements', async () => {
    const { Razorpay, instances } = fakeRazorpay();
    const adapter = razorpayAdapter({ keyId: 'rzp_test_1', Razorpay });
    const el = await adapter.mount(container);
    const other = await adapter.mount(container);
    const pending = adapter.confirm(intentOf(), el);
    await tick();
    adapter.unmount(other);
    expect(() => adapter.unmount(undefined)).not.toThrow();
    expect(() => adapter.unmount({ el: container })).not.toThrow();
    expect(instances[0].close).not.toHaveBeenCalled();
    instances[0].options.modal.ondismiss();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  });
});
