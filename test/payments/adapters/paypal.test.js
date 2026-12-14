// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paypalAdapter } from '../../../src/payments/adapters/paypal.js';
import {
  ConfigError,
  NetworkError,
  PaymentError,
  UnsupportedError,
  ValidationError,
} from '../../../src/errors/index.js';

/** A PaymentIntent of the OTA backend, as `payments.createIntent` returns it. */
function intentOf(extra = {}) {
  return {
    id: 'int_1',
    bookingId: 'bkg_1',
    status: 'requires_confirmation',
    amount: { amount: '250.00', currency: 'EUR' },
    method: { type: 'paypal', gateway: 'paypal' },
    gatewayOrderId: 'ORDER-1',
    createdAt: '2026-01-10T10:00:00+00:00',
    ...extra,
  };
}

/** Fake PayPal JS SDK namespace; `eligible(fundingSource)` decides `isEligible()`. */
function fakePaypal({ eligible = () => true } = {}) {
  const instances = [];
  const paypal = {
    Buttons: vi.fn((options) => {
      const buttons = {
        options,
        isEligible: vi.fn(() => eligible(options.fundingSource)),
        render: vi.fn(() => Promise.resolve()),
        close: vi.fn(() => Promise.resolve()),
      };
      instances.push(buttons);
      return buttons;
    }),
  };
  return { paypal, instances };
}

function scripts() {
  return Array.from(document.getElementsByTagName('script'));
}

/** Let pending microtasks (script injection after an `await`) run. */
async function tick() {
  await Promise.resolve();
  await Promise.resolve();
}

let container;

beforeEach(() => {
  container = document.createElement('div');
  container.id = 'paypal-buttons';
  document.body.appendChild(container);
});

afterEach(() => {
  vi.unstubAllGlobals();
  container.remove();
  for (const el of scripts()) el.remove();
  delete globalThis.paypal;
});

describe('payments/adapters/paypal.js factory', () => {
  it('returns a GatewayAdapter named paypal', () => {
    const adapter = paypalAdapter({ clientId: 'cid' });
    expect(adapter.name).toBe('paypal');
    expect(Object.keys(adapter).sort()).toEqual(['confirm', 'load', 'mount', 'name', 'unmount']);
    expect(scripts()).toHaveLength(0);
  });

  it('throws ConfigError without a client id, unless the SDK is injected', () => {
    for (const bad of [undefined, null, {}, { clientId: '' }]) {
      let caught;
      try {
        paypalAdapter(bad);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      expect(caught.details.issues[0].path).toBe('clientId');
    }
    expect(paypalAdapter({ paypal: fakePaypal().paypal }).name).toBe('paypal');
  });
});

describe('payments/adapters/paypal.js load', () => {
  it('loads the PayPal JS SDK with client-id, currency and the configured query', async () => {
    const { paypal } = fakePaypal();
    const adapter = paypalAdapter({
      clientId: 'cid_123',
      currency: 'eur',
      intent: 'CAPTURE',
      components: ['buttons', 'marks'],
      fundingSources: ['paypal', 'paylater', 'venmo'],
      locale: 'fr_FR',
      merchantId: 'M1',
      nonce: 'n-1',
    });
    const first = adapter.load();
    const second = adapter.load();
    const tags = scripts();
    expect(tags).toHaveLength(1);
    expect(tags[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=EUR&intent=capture&components=buttons,marks&enable-funding=paylater,venmo&locale=fr_FR&merchant-id=M1'
    );
    expect(tags[0].getAttribute('nonce')).toBe('n-1');
    expect(tags[0].getAttribute('data-csp-nonce')).toBe('n-1');

    globalThis.paypal = paypal;
    tags[0].dispatchEvent(new Event('load'));
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(scripts()).toHaveLength(1);
  });

  it('sends only client-id and currency by default', async () => {
    const adapter = paypalAdapter({ clientId: 'cid_123', currency: 'USD' });
    const loading = adapter.load();
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=USD'
    );
    expect(scripts()[0].hasAttribute('data-csp-nonce')).toBe(false);
    globalThis.paypal = fakePaypal().paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await loading;
  });

  it('takes the currency from the intent being mounted when none is configured', async () => {
    const { paypal, instances } = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid_123' });
    const mounting = adapter.mount(container, {
      intent: intentOf({ amount: { amount: '10.00', currency: 'GBP' } }),
    });
    await tick();
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=GBP'
    );
    globalThis.paypal = paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await mounting;
    expect(instances).toHaveLength(1);
  });

  it('honours scriptUrl: appends the query, or uses a complete url verbatim', async () => {
    const custom = paypalAdapter({
      clientId: 'cid_123',
      currency: 'USD',
      scriptUrl: 'https://www.sandbox.paypal.com/sdk/js?debug=true',
    });
    const first = custom.load().catch((e) => e);
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.sandbox.paypal.com/sdk/js?debug=true&client-id=cid_123&currency=USD'
    );
    scripts()[0].dispatchEvent(new Event('error'));
    expect(await first).toBeInstanceOf(NetworkError);

    const complete = 'https://www.paypal.com/sdk/js?client-id=other&currency=AUD';
    const verbatim = paypalAdapter({ clientId: 'cid_123', currency: 'USD', scriptUrl: complete });
    const second = verbatim.load().catch((e) => e);
    expect(scripts()[0].getAttribute('src')).toBe(complete);
    scripts()[0].dispatchEvent(new Event('error'));
    expect(await second).toBeInstanceOf(NetworkError);
  });

  it('retries after a failed load and never loads when the SDK is injected', async () => {
    const adapter = paypalAdapter({ clientId: 'cid_123', currency: 'USD' });
    const failed = adapter.load();
    scripts()[0].dispatchEvent(new Event('error'));
    await expect(failed).rejects.toBeInstanceOf(NetworkError);
    expect(scripts()).toHaveLength(0);

    const retry = adapter.load();
    expect(scripts()).toHaveLength(1);
    globalThis.paypal = fakePaypal().paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await retry;
    scripts()[0].remove();
    delete globalThis.paypal;

    const injected = paypalAdapter({ paypal: fakePaypal().paypal });
    await injected.load();
    expect(scripts()).toHaveLength(0);
  });

  it('rejects with UnsupportedError when there is no document (SSR)', async () => {
    const adapter = paypalAdapter({ clientId: 'cid_123' });
    vi.stubGlobal('document', undefined);
    await expect(adapter.load()).rejects.toBeInstanceOf(UnsupportedError);
  });
});

describe('payments/adapters/paypal.js mount', () => {
  it('renders the smart button stack with the four callbacks and no fundingSource', async () => {
    const { paypal, instances } = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid', paypal });
    const el = await adapter.mount(container, { intent: intentOf() });

    expect(paypal.Buttons).toHaveBeenCalledTimes(1);
    const [options] = paypal.Buttons.mock.calls[0];
    expect(Object.keys(options).sort()).toEqual([
      'createOrder',
      'onApprove',
      'onCancel',
      'onError',
    ]);
    for (const key of Object.keys(options)) expect(typeof options[key]).toBe('function');
    expect(instances[0].isEligible).toHaveBeenCalledTimes(1);
    expect(instances[0].render).toHaveBeenCalledTimes(1);
    expect(instances[0].render).toHaveBeenCalledWith(container);

    expect(el.el).toBe(container);
    expect(el.isComplete()).toBe(false);
    expect(typeof el.on).toBe('function');
  });

  it('renders one button per eligible funding source and skips the others', async () => {
    const { paypal, instances } = fakePaypal({ eligible: (source) => source !== 'venmo' });
    const adapter = paypalAdapter({
      clientId: 'cid',
      fundingSources: ['paypal', 'paylater', 'venmo'],
      paypal,
    });
    const style = { layout: 'vertical', color: 'gold' };
    await adapter.mount('#paypal-buttons', { intent: intentOf(), style });

    expect(paypal.Buttons).toHaveBeenCalledTimes(3);
    expect(paypal.Buttons.mock.calls.map(([options]) => options.fundingSource)).toEqual([
      'paypal',
      'paylater',
      'venmo',
    ]);
    for (const [options] of paypal.Buttons.mock.calls) {
      expect(Object.keys(options).sort()).toEqual([
        'createOrder',
        'fundingSource',
        'onApprove',
        'onCancel',
        'onError',
        'style',
      ]);
      expect(options.style).toBe(style);
    }
    expect(instances[0].render).toHaveBeenCalledWith(container);
    expect(instances[1].render).toHaveBeenCalledWith(container);
    expect(instances[2].render).not.toHaveBeenCalled();
  });

  it('rejects with PaymentError{method_unavailable} when the funding source is not eligible', async () => {
    const { paypal, instances } = fakePaypal({ eligible: (source) => source === 'paypal' });
    const adapter = paypalAdapter({ clientId: 'cid', fundingSources: ['paypal'], paypal });

    const single = await adapter
      .mount(container, { intent: intentOf(), fundingSource: 'venmo' })
      .catch((e) => e);
    expect(single).toBeInstanceOf(PaymentError);
    expect(single.reason).toBe('method_unavailable');
    expect(single.code).toBe('PAYMENT_METHOD_UNAVAILABLE');
    expect(single.details).toEqual({ gateway: 'paypal', fundingSources: ['venmo'] });
    expect(paypal.Buttons).toHaveBeenCalledTimes(1);
    expect(paypal.Buttons.mock.calls[0][0].fundingSource).toBe('venmo');
    expect(instances[0].render).not.toHaveBeenCalled();

    const several = await adapter
      .mount(container, { intent: intentOf(), fundingSources: ['paylater', 'venmo'] })
      .catch((e) => e);
    expect(several).toBeInstanceOf(PaymentError);
    expect(several.reason).toBe('method_unavailable');
    expect(several.details.fundingSources).toEqual(['paylater', 'venmo']);
  });

  it('rejects when the smart stack itself is not eligible', async () => {
    const { paypal } = fakePaypal({ eligible: () => false });
    const adapter = paypalAdapter({ clientId: 'cid', paypal });
    const error = await adapter.mount(container, { intent: intentOf() }).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('method_unavailable');
  });

  it('rejects with ValidationError for a bad container and ConfigError for an SDK without Buttons', async () => {
    const { paypal } = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid', paypal });
    for (const bad of [null, undefined, '#nope', '!!!', {}]) {
      const error = await adapter.mount(bad, { intent: intentOf() }).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('container');
    }
    expect(paypal.Buttons).not.toHaveBeenCalled();

    const noButtons = paypalAdapter({ clientId: 'cid', paypal: { Marks: vi.fn() } });
    await expect(noButtons.mount(container, { intent: intentOf() })).rejects.toBeInstanceOf(
      ConfigError
    );
  });

  it('wraps a render failure into PaymentError{gateway} and closes what it rendered', async () => {
    const { paypal, instances } = fakePaypal();
    const boom = new Error('Document is ready and element #x does not exist');
    paypal.Buttons.mockImplementationOnce((options) => {
      const buttons = {
        options,
        isEligible: () => true,
        render: vi.fn(() => Promise.reject(boom)),
        close: vi.fn(() => Promise.reject(new Error('close failed'))),
      };
      instances.push(buttons);
      return buttons;
    });
    const adapter = paypalAdapter({ clientId: 'cid', paypal });
    const error = await adapter.mount(container, { intent: intentOf() }).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.cause).toBe(boom);
    expect(instances[0].close).toHaveBeenCalledTimes(1);
  });

  it('fires ready once rendered, also for listeners added afterwards', async () => {
    const { paypal } = fakePaypal({ eligible: (source) => source !== 'venmo' });
    const adapter = paypalAdapter({ clientId: 'cid', fundingSources: ['paypal', 'venmo'], paypal });
    const el = await adapter.mount(container, { intent: intentOf() });
    const onReady = vi.fn();
    const removed = vi.fn();
    el.on('ready', onReady);
    el.on('ready', removed)();
    expect(onReady).not.toHaveBeenCalled();
    await tick();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith({ fundingSources: ['paypal'] });
    expect(removed).not.toHaveBeenCalled();
  });
});

describe('payments/adapters/paypal.js createOrder', () => {
  async function callbacksOf(adapterOptions, mountOptions) {
    const { paypal } = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid', paypal, ...adapterOptions });
    const el = await adapter.mount(container, mountOptions);
    return { adapter, el, options: paypal.Buttons.mock.calls[0][0] };
  }

  it('answers PayPal with intent.gatewayOrderId', async () => {
    const createOrder = vi.fn();
    const { options } = await callbacksOf({ createOrder }, { intent: intentOf() });
    await expect(options.createOrder({ paymentSource: 'paypal' }, {})).resolves.toBe('ORDER-1');
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('falls back to intent.action.params.orderId', async () => {
    const intent = intentOf({
      gatewayOrderId: undefined,
      action: { type: 'native_sdk', params: { orderId: 'ORDER-2' } },
    });
    const { options } = await callbacksOf({}, { intent });
    await expect(options.createOrder({}, {})).resolves.toBe('ORDER-2');
  });

  it('calls the createOrder callback when the intent carries no order id', async () => {
    const intent = intentOf({ gatewayOrderId: undefined });
    const adapterLevel = vi.fn(async () => 'ORDER-3');
    const first = await callbacksOf({ createOrder: adapterLevel }, { intent });
    const data = { paymentSource: 'paypal' };
    await expect(first.options.createOrder(data, {})).resolves.toBe('ORDER-3');
    expect(adapterLevel).toHaveBeenCalledTimes(1);
    expect(adapterLevel).toHaveBeenCalledWith(intent, data);

    const mountLevel = vi.fn(() => ({ id: 'ORDER-4' }));
    const second = await callbacksOf(
      { createOrder: adapterLevel },
      { intent, createOrder: mountLevel }
    );
    await expect(second.options.createOrder(undefined, {})).resolves.toBe('ORDER-4');
    expect(mountLevel).toHaveBeenCalledWith(intent, {});
    expect(adapterLevel).toHaveBeenCalledTimes(1);
  });

  it('uses the intent handed to confirm when it is newer than the mounted one', async () => {
    const { adapter, el, options } = await callbacksOf(
      {},
      { intent: intentOf({ gatewayOrderId: undefined }) }
    );
    adapter.confirm(intentOf({ gatewayOrderId: 'ORDER-9' }), el);
    await expect(options.createOrder({}, {})).resolves.toBe('ORDER-9');
  });

  it('throws PaymentError{gateway} when no order id can be produced', async () => {
    const intent = intentOf({ gatewayOrderId: undefined });
    const { options } = await callbacksOf({ createOrder: async () => undefined }, { intent });
    const error = await options.createOrder({}, {}).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.details).toEqual({ gateway: 'paypal' });
  });
});

describe('payments/adapters/paypal.js confirm', () => {
  async function mounted(adapterOptions = {}) {
    const fake = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid', paypal: fake.paypal, ...adapterOptions });
    const el = await adapter.mount(container, { intent: intentOf() });
    return { ...fake, adapter, el, options: fake.paypal.Buttons.mock.calls[0][0] };
  }

  it('resolves processing with orderID and payerID once the payer approved', async () => {
    const { adapter, el, options } = await mounted();
    const onChange = vi.fn();
    el.on('change', onChange);
    const pending = adapter.confirm(intentOf(), el);
    const capture = vi.fn();

    await options.createOrder({}, {});
    await options.onApprove(
      {
        orderID: 'ORDER-1',
        payerID: 'PAYER-1',
        paymentID: 'PAYID-X',
        facilitatorAccessToken: 'A21AA-secret',
      },
      { order: { capture } }
    );

    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' },
    });
    // Capturing is the server's job.
    expect(capture).not.toHaveBeenCalled();
    expect(el.isComplete()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ complete: true });
  });

  it('returns the stored approval to a later confirm, and keeps returning it', async () => {
    const { adapter, el, options } = await mounted();
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    const expected = { status: 'processing', payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' } };
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual(expected);
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual(expected);

    // Nothing PayPal reports afterwards changes an approval.
    options.onCancel({ orderID: 'ORDER-1' });
    options.onError(new Error('late'));
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual(expected);
    expect(el.isComplete()).toBe(true);
  });

  it('omits payerID when PayPal does not report one', async () => {
    const { adapter, el, options } = await mounted();
    await options.onApprove({ orderID: 'ORDER-1' });
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1' },
    });
  });

  it('resolves cancelled when the payer closes the popup, then waits for the next attempt', async () => {
    const { adapter, el, options } = await mounted();
    const onChange = vi.fn();
    el.on('change', onChange);

    const first = adapter.confirm(intentOf(), el);
    await options.createOrder({}, {});
    options.onCancel({ orderID: 'ORDER-1' });
    await expect(first).resolves.toEqual({ status: 'cancelled', payload: { orderID: 'ORDER-1' } });
    expect(el.isComplete()).toBe(false);
    expect(onChange).toHaveBeenLastCalledWith({ complete: false, cancelled: true });

    const second = adapter.confirm(intentOf(), el);
    const settled = vi.fn();
    second.then(settled, settled);
    await tick();
    expect(settled).not.toHaveBeenCalled();

    await options.createOrder({}, {});
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    await expect(second).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' },
    });
  });

  it('resolves a bare cancelled when PayPal gives no order id', async () => {
    const { adapter, el, options } = await mounted();
    options.onCancel();
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual({ status: 'cancelled' });
  });

  it('a new click supersedes a cancel nobody asked about', async () => {
    const { adapter, el, options } = await mounted();
    options.onCancel({ orderID: 'ORDER-1' });
    await options.createOrder({}, {});
    const pending = adapter.confirm(intentOf(), el);
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-2' });
    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1', payerID: 'PAYER-2' },
    });
  });

  it('rejects with PaymentError{gateway} on a PayPal error and emits it', async () => {
    const { adapter, el, options } = await mounted();
    const onError = vi.fn();
    el.on('error', onError);
    const pending = adapter.confirm(intentOf(), el);
    const boom = new Error('Window closed before response');
    options.onError(boom);

    const error = await pending.catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.code).toBe('PAYMENT_GATEWAY_ERROR');
    expect(error.message).toBe('Window closed before response');
    expect(error.cause).toBe(boom);
    expect(error.details).toEqual({ gateway: 'paypal' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error);
    expect(el.isComplete()).toBe(false);

    // The next attempt starts clean.
    const next = adapter.confirm(intentOf(), el);
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    await expect(next).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' },
    });
  });

  it('keeps an error PayPal reported before anyone waited, and passes SDK errors through', async () => {
    // Nobody is waiting: the rejection is stored, not left unhandled.
    const { adapter, el, options } = await mounted();
    options.onError('popup blocked');
    await tick();
    const error = await adapter.confirm(intentOf(), el).catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.message).toBe('PayPal reported an error');
    expect(error.cause).toBe('popup blocked');

    // PayPal hands the error createOrder threw to onError: it reaches confirm() unchanged.
    const second = await mounted({ createOrder: async () => undefined });
    const noOrder = intentOf({ gatewayOrderId: undefined });
    const pending = second.adapter.confirm(noOrder, second.el);
    const thrown = await second.options.createOrder({}, {}).catch((e) => e);
    second.options.onError(thrown);
    await expect(pending).rejects.toBe(thrown);
    expect(thrown).toBeInstanceOf(PaymentError);
  });

  it('isolates a throwing listener and reports it to the error listeners', async () => {
    const { adapter, el, options } = await mounted();
    const second = vi.fn();
    const onError = vi.fn(() => {
      throw new Error('error listeners may fail too');
    });
    el.on('change', () => {
      throw new Error('host bug');
    });
    el.on('change', second);
    el.on('error', onError);
    await expect(
      options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' })
    ).resolves.toBeUndefined();
    expect(second).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toBe('host bug');
    expect(el.on('change', null)).toBeTypeOf('function');
    await expect(adapter.confirm(intentOf(), el)).resolves.toMatchObject({ status: 'processing' });
  });

  it('rejects with ValidationError without the element this adapter mounted', async () => {
    const { adapter } = await mounted();
    for (const bad of [undefined, { el: container, isComplete: () => true, on: () => () => {} }]) {
      const error = await adapter.confirm(intentOf(), bad).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('element');
    }
  });
});

describe('payments/adapters/paypal.js unmount', () => {
  it('closes every button, resolves a waiting confirm as cancelled and forgets the element', async () => {
    const { paypal, instances } = fakePaypal();
    const adapter = paypalAdapter({
      clientId: 'cid',
      fundingSources: ['paypal', 'paylater'],
      paypal,
    });
    const el = await adapter.mount(container, { intent: intentOf() });
    const onChange = vi.fn();
    el.on('change', onChange);
    const pending = adapter.confirm(intentOf(), el);

    expect(adapter.unmount(el)).toBeUndefined();
    expect(instances[0].close).toHaveBeenCalledTimes(1);
    expect(instances[1].close).toHaveBeenCalledTimes(1);
    await expect(pending).resolves.toEqual({ status: 'cancelled' });

    paypal.Buttons.mock.calls[0][0].onCancel({});
    expect(onChange).not.toHaveBeenCalled();
    adapter.unmount(el);
    expect(instances[0].close).toHaveBeenCalledTimes(1);
    await expect(adapter.confirm(intentOf(), el)).rejects.toBeInstanceOf(ValidationError);
  });

  it('ignores unknown elements and close() failures', async () => {
    const { paypal, instances } = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid', paypal });
    const el = await adapter.mount(container, { intent: intentOf() });
    instances[0].close.mockImplementation(() => {
      throw new Error('zoid destroyed');
    });
    expect(() => adapter.unmount(el)).not.toThrow();
    expect(() => adapter.unmount(undefined)).not.toThrow();
    expect(() => adapter.unmount({ el: container })).not.toThrow();
  });
});
