// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paypalAdapter } from '../../../src/payments/adapters/paypal.js';
import {
  ConfigError,
  ConflictError,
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
  delete globalThis.paypal_GBP;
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

  it('by default sends client-id and currency, and enables Pay Later and Venmo for eligible payers', async () => {
    const adapter = paypalAdapter({ clientId: 'cid_123', currency: 'USD' });
    const loading = adapter.load();
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=USD&enable-funding=paylater,venmo'
    );
    expect(scripts()[0].hasAttribute('data-csp-nonce')).toBe(false);
    expect(scripts()[0].hasAttribute('data-namespace')).toBe(false);
    globalThis.paypal = fakePaypal().paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await loading;
  });

  it('enables nothing extra when the host asks for the PayPal button only', async () => {
    const adapter = paypalAdapter({
      clientId: 'cid_123',
      currency: 'USD',
      fundingSources: 'paypal',
    });
    const loading = adapter.load();
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=USD'
    );
    globalThis.paypal = fakePaypal().paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await loading;
  });

  it('loads the SDK for the currency of the charge, not for the display currency hint', async () => {
    // What payments.mount / load pass: the intent plus the customer's display currency.
    const adapter = paypalAdapter({ clientId: 'cid_123', fundingSources: ['paypal'] });
    const loading = adapter.load({
      intent: intentOf({ amount: { amount: '10.00', currency: 'eur' } }),
      currency: 'INR',
    });
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=EUR'
    );
    globalThis.paypal = fakePaypal().paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await loading;

    // The adapter's own currency beats both; the hint only counts when nothing else is known.
    delete globalThis.paypal;
    for (const el of scripts()) el.remove();
    const configured = paypalAdapter({
      clientId: 'c2',
      currency: 'usd',
      fundingSources: ['paypal'],
    });
    const second = configured.load({ intent: intentOf(), currency: 'INR' }).catch((e) => e);
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=c2&currency=USD'
    );
    scripts()[0].dispatchEvent(new Event('error'));
    expect(await second).toBeInstanceOf(NetworkError);

    const hinted = paypalAdapter({ clientId: 'c3', fundingSources: ['paypal'] });
    const third = hinted.load({ currency: 'aud' }).catch((e) => e);
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=c3&currency=AUD'
    );
    scripts()[0].dispatchEvent(new Event('error'));
    expect(await third).toBeInstanceOf(NetworkError);
  });

  it('loads a second SDK under its own namespace for an intent in another currency', async () => {
    const eur = fakePaypal();
    const gbp = fakePaypal();
    const adapter = paypalAdapter({
      clientId: 'cid_123',
      fundingSources: ['paypal'],
      nonce: 'n-2',
    });
    const first = adapter.mount(container, { intent: intentOf() });
    await tick();
    expect(scripts()).toHaveLength(1);
    globalThis.paypal = eur.paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await first;
    expect(eur.paypal.Buttons).toHaveBeenCalledTimes(1);

    // An SDK only accepts orders in the currency it was loaded for.
    const second = adapter.mount(container, {
      intent: intentOf({ id: 'int_2', amount: { amount: '80.00', currency: 'GBP' } }),
    });
    await tick();
    expect(scripts()).toHaveLength(2);
    expect(scripts()[1].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=GBP'
    );
    expect(scripts()[1].getAttribute('data-namespace')).toBe('paypal_GBP');
    expect(scripts()[1].getAttribute('data-csp-nonce')).toBe('n-2');
    globalThis.paypal_GBP = gbp.paypal;
    scripts()[1].dispatchEvent(new Event('load'));
    await second;
    expect(gbp.paypal.Buttons).toHaveBeenCalledTimes(1);
    expect(eur.paypal.Buttons).toHaveBeenCalledTimes(1);

    // Each currency is loaded once.
    await adapter.mount(container, { intent: intentOf() });
    await adapter.mount(container, {
      intent: intentOf({ id: 'int_3', amount: { amount: '5.00', currency: 'gbp' } }),
    });
    expect(scripts()).toHaveLength(2);
    expect(eur.paypal.Buttons).toHaveBeenCalledTimes(2);
    expect(gbp.paypal.Buttons).toHaveBeenCalledTimes(2);
  });

  it('takes the currency from the intent being mounted when none is configured', async () => {
    const { paypal, instances } = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid_123' });
    const mounting = adapter.mount(container, {
      intent: intentOf({ amount: { amount: '10.00', currency: 'GBP' } }),
    });
    await tick();
    expect(scripts()[0].getAttribute('src')).toBe(
      'https://www.paypal.com/sdk/js?client-id=cid_123&currency=GBP&enable-funding=paylater,venmo'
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
      'https://www.sandbox.paypal.com/sdk/js?debug=true&client-id=cid_123&currency=USD&enable-funding=paylater,venmo'
    );
    scripts()[0].dispatchEvent(new Event('error'));
    expect(await first).toBeInstanceOf(NetworkError);

    const complete = 'https://www.paypal.com/sdk/js?client-id=other&currency=AUD';
    const verbatim = paypalAdapter({ clientId: 'cid_123', currency: 'USD', scriptUrl: complete });
    const second = verbatim.load().catch((e) => e);
    expect(scripts()[0].getAttribute('src')).toBe(complete);
    scripts()[0].dispatchEvent(new Event('error'));
    expect(await second).toBeInstanceOf(NetworkError);

    // A complete url is the one SDK there is, whatever currency an intent names.
    const { paypal } = fakePaypal();
    const loading = verbatim.load({ intent: intentOf() });
    globalThis.paypal = paypal;
    scripts()[0].dispatchEvent(new Event('load'));
    await loading;
    await verbatim.mount(container, {
      intent: intentOf({ amount: { amount: '1.00', currency: 'GBP' } }),
    });
    expect(scripts()).toHaveLength(1);
    expect(scripts()[0].getAttribute('src')).toBe(complete);
    expect(paypal.Buttons).toHaveBeenCalledTimes(1);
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

  it('falls back to intent.clientSecret, the gateway handle a typed PaymentIntent carries', async () => {
    // A PaymentIntent exactly as src/types.js types it: no gatewayOrderId, no action yet.
    const intent = intentOf({ gatewayOrderId: undefined, clientSecret: 'ORDER-FROM-SECRET' });
    const { options } = await callbacksOf({}, { intent });
    await expect(options.createOrder({}, {})).resolves.toBe('ORDER-FROM-SECRET');

    // Anything more explicit wins: the action (also snake_case), then the host's callback.
    const explicit = intentOf({
      gatewayOrderId: undefined,
      clientSecret: 'cs_1',
      action: { type: 'native_sdk', params: { order_id: 'ORDER-SNAKE' } },
    });
    const viaAction = await callbacksOf({}, { intent: explicit });
    await expect(viaAction.options.createOrder({}, {})).resolves.toBe('ORDER-SNAKE');
    const createOrder = vi.fn(async () => 'ORDER-CALLBACK');
    const viaCallback = await callbacksOf({ createOrder }, { intent });
    await expect(viaCallback.options.createOrder({}, {})).resolves.toBe('ORDER-CALLBACK');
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
    const pending = adapter.confirm(intentOf(), el);
    options.onCancel();
    await expect(pending).resolves.toEqual({ status: 'cancelled' });
  });

  it('does not hand a cancel or an error nobody was waiting for to a later confirm', async () => {
    const { adapter, el, options } = await mounted();
    const onChange = vi.fn();
    const onError = vi.fn();
    el.on('change', onChange);
    el.on('error', onError);
    // The payer opened and closed the popup, then PayPal reported an error, before the host asked.
    options.onCancel({ orderID: 'ORDER-1' });
    options.onError(new Error('popup blocked'));
    await tick();
    expect(onChange).toHaveBeenCalledWith({ complete: false, cancelled: true });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(PaymentError);

    // The confirm that comes now is about the payer's next attempt, not about that stale outcome
    // (which would make the port close a payment nobody gave up on).
    const pending = adapter.confirm(intentOf(), el);
    const settled = vi.fn();
    pending.then(settled, settled);
    await tick();
    expect(settled).not.toHaveBeenCalled();

    await options.createOrder({}, {});
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' },
    });
  });

  it('gives every waiting confirm the same outcome', async () => {
    const { adapter, el, options } = await mounted();
    const first = adapter.confirm(intentOf(), el);
    const second = adapter.confirm(intentOf(), el);
    options.onCancel({});
    await expect(first).resolves.toEqual({ status: 'cancelled' });
    await expect(second).resolves.toEqual({ status: 'cancelled' });
  });

  it('keeps an approval for the intent it was given for', async () => {
    const { adapter, el, options } = await mounted();
    await options.createOrder({}, {});
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    expect(el.isComplete()).toBe(true);

    // Another intent on the same buttons needs an approval of its own order.
    const other = intentOf({ id: 'int_2', gatewayOrderId: 'ORDER-2' });
    const pending = adapter.confirm(other, el);
    const settled = vi.fn();
    pending.then(settled, settled);
    await tick();
    expect(settled).not.toHaveBeenCalled();
    expect(el.isComplete()).toBe(false);

    await expect(options.createOrder({}, {})).resolves.toBe('ORDER-2');
    await options.onApprove({ orderID: 'ORDER-2', payerID: 'PAYER-1' });
    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-2', payerID: 'PAYER-1' },
    });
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

  it('passes an SDK error PayPal hands back through unchanged', async () => {
    // PayPal hands the error createOrder threw to onError: it reaches confirm() as it is.
    const { adapter, el, options } = await mounted({ createOrder: async () => undefined });
    const noOrder = intentOf({ gatewayOrderId: undefined });
    const pending = adapter.confirm(noOrder, el);
    const thrown = await options.createOrder({}, {}).catch((e) => e);
    options.onError(thrown);
    await expect(pending).rejects.toBe(thrown);
    expect(thrown).toBeInstanceOf(PaymentError);

    // Without an Error object the fallback message is used and the value kept as cause.
    const next = adapter.confirm(noOrder, el);
    options.onError('popup blocked');
    const error = await next.catch((e) => e);
    expect(error).toBeInstanceOf(PaymentError);
    expect(error.reason).toBe('gateway');
    expect(error.message).toBe('PayPal reported an error');
    expect(error.cause).toBe('popup blocked');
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

describe('payments/adapters/paypal.js onApprove → payments.confirm', () => {
  /** The part of the payments port the adapter calls back; `confirm` settles when the test says so. */
  function fakePort() {
    const calls = [];
    const payments = {
      confirm: vi.fn(
        (intentId, params) =>
          new Promise((resolve, reject) => {
            calls.push({ intentId, params, resolve, reject });
          })
      ),
    };
    return { payments, calls };
  }

  async function mountedWith(mountOptions = {}, adapterOptions = {}) {
    const fake = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid', paypal: fake.paypal, ...adapterOptions });
    const el = await adapter.mount(container, { intent: intentOf(), ...mountOptions });
    return { ...fake, adapter, el, options: fake.paypal.Buttons.mock.calls[0][0] };
  }

  it('submits an approval nobody is waiting for through payments.confirm, exactly once', async () => {
    const { payments, calls } = fakePort();
    const { adapter, el, options } = await mountedWith({ payments });
    const onChange = vi.fn();
    const onError = vi.fn();
    el.on('change', onChange);
    el.on('error', onError);

    // The payer clicks a button the host merely mounted.
    await options.createOrder({}, {});
    const approving = options.onApprove({
      orderID: 'ORDER-1',
      payerID: 'PAYER-1',
      facilitatorAccessToken: 'A21AA-secret',
    });
    expect(payments.confirm).toHaveBeenCalledTimes(1);
    expect(payments.confirm).toHaveBeenCalledWith('int_1', {
      gatewayPayload: { orderID: 'ORDER-1', payerID: 'PAYER-1' },
    });
    expect(JSON.stringify(payments.confirm.mock.calls)).not.toContain('A21AA');
    expect(el.isComplete()).toBe(true);
    expect(onChange.mock.calls).toEqual([[{ complete: true }]]);

    // PayPal keeps its button busy until the backend answered.
    const done = vi.fn();
    approving.then(done);
    await tick();
    expect(done).not.toHaveBeenCalled();

    // While it is on its way, and once it went through, nothing may post it a second time.
    const early = await adapter.confirm(intentOf(), el).catch((e) => e);
    expect(early).toBeInstanceOf(ConflictError);
    expect(early.code).toBe('PAYMENT_IN_PROGRESS');
    expect(early.details).toEqual({
      gateway: 'paypal',
      intentId: 'int_1',
      orderID: 'ORDER-1',
      payerID: 'PAYER-1',
    });
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });

    calls[0].resolve({ id: 'int_1', status: 'succeeded' });
    await expect(approving).resolves.toBeUndefined();
    expect(onChange.mock.calls).toEqual([
      [{ complete: true }],
      [{ complete: true, submitted: true, status: 'succeeded' }],
    ]);
    await expect(adapter.confirm(intentOf(), el)).rejects.toBeInstanceOf(ConflictError);
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    expect(payments.confirm).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('leaves the approval to the payments.confirm that is waiting in confirm()', async () => {
    const { payments } = fakePort();
    const { adapter, el, options } = await mountedWith({ payments });
    // payments.confirm(id, { element }) / payments.pay: the port posts what confirm() resolves with.
    const pending = adapter.confirm(intentOf(), el);
    await options.createOrder({}, {});
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' },
    });
    expect(payments.confirm).not.toHaveBeenCalled();

    // A retry of the port's own post gets the same approval; the payer approving the same order
    // again changes nothing.
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    await expect(adapter.confirm(intentOf(), el)).resolves.toMatchObject({ status: 'processing' });
    expect(payments.confirm).not.toHaveBeenCalled();
  });

  it('emits the error and keeps the approval confirmable when payments.confirm rejects', async () => {
    const { payments, calls } = fakePort();
    const { adapter, el, options } = await mountedWith({ payments });
    const onError = vi.fn();
    const onChange = vi.fn();
    el.on('error', onError);
    el.on('change', onChange);
    const approving = options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    const offline = new NetworkError('Failed to fetch');
    calls[0].reject(offline);
    // onApprove itself never rejects (PayPal would report that as its own error).
    await expect(approving).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(offline);
    expect(onChange.mock.calls).toEqual([[{ complete: true }]]);

    // Not submitted after all: the host can hand it to the port, which posts it.
    await expect(adapter.confirm(intentOf(), el)).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' },
    });
    expect(payments.confirm).toHaveBeenCalledTimes(1);

    // Whatever a port throws reaches the listeners as an SdkError.
    const second = fakePort();
    const other = await mountedWith({ payments: second.payments });
    const errors = vi.fn();
    other.el.on('error', errors);
    const again = other.options.onApprove({ orderID: 'ORDER-1' });
    second.calls[0].reject(new Error('boom'));
    await again;
    expect(errors.mock.calls[0][0]).toBeInstanceOf(PaymentError);
    expect(errors.mock.calls[0][0].message).toBe('boom');
  });

  it('does not submit on its own with autoConfirm false, without a port or without an intent id', async () => {
    const expected = { status: 'processing', payload: { orderID: 'ORDER-1', payerID: 'PAYER-1' } };
    const approval = { orderID: 'ORDER-1', payerID: 'PAYER-1' };

    const perMount = fakePort();
    const a = await mountedWith({ payments: perMount.payments, autoConfirm: false });
    await a.options.onApprove(approval);
    expect(perMount.payments.confirm).not.toHaveBeenCalled();
    await expect(a.adapter.confirm(intentOf(), a.el)).resolves.toEqual(expected);

    const perAdapter = fakePort();
    const b = await mountedWith({ payments: perAdapter.payments }, { autoConfirm: false });
    await b.options.onApprove(approval);
    expect(perAdapter.payments.confirm).not.toHaveBeenCalled();
    // The mount option overrides the adapter's.
    const c = await mountedWith(
      { payments: perAdapter.payments, autoConfirm: true },
      { autoConfirm: false }
    );
    c.options.onApprove(approval);
    expect(perAdapter.payments.confirm).toHaveBeenCalledTimes(1);

    // Used without the payments package: the approval waits for confirm().
    const d = await mountedWith({ payments: { confirm: 'not a function' } });
    await d.options.onApprove(approval);
    await expect(d.adapter.confirm(intentOf(), d.el)).resolves.toEqual(expected);

    const noId = fakePort();
    const e = await mountedWith({ payments: noId.payments, intent: intentOf({ id: undefined }) });
    await e.options.onApprove(approval);
    expect(noId.payments.confirm).not.toHaveBeenCalled();
  });

  it('does not submit on its own for an intent the port is no longer working on', async () => {
    const { payments } = fakePort();
    let current = intentOf({ id: 'int_other' });
    payments.intent = vi.fn(() => current);
    const { adapter, el, options } = await mountedWith({ payments });
    const onChange = vi.fn();
    el.on('change', onChange);
    // Buttons left over from int_1 while the host is paying another intent.
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    expect(payments.confirm).not.toHaveBeenCalled();
    expect(onChange.mock.calls).toEqual([[{ complete: true }]]);
    // The host can still decide to confirm it.
    await expect(adapter.confirm(intentOf(), el)).resolves.toMatchObject({ status: 'processing' });

    // The port's own intent, or a port without one, is submitted.
    for (const now of [intentOf(), null]) {
      current = now;
      const fresh = await mountedWith({ payments });
      fresh.options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    }
    expect(payments.confirm).toHaveBeenCalledTimes(2);
    payments.intent = () => {
      throw new Error('detached');
    };
    const detached = await mountedWith({ payments });
    detached.options.onApprove({ orderID: 'ORDER-1' });
    expect(payments.confirm).toHaveBeenCalledTimes(3);
  });

  it('uses the port handed to load when mount gets none', async () => {
    const { payments, calls } = fakePort();
    const { paypal } = fakePaypal();
    const adapter = paypalAdapter({ clientId: 'cid', paypal });
    await adapter.load({ payments, intent: intentOf() });
    const el = await adapter.mount(container, { intent: intentOf() });
    const options = paypal.Buttons.mock.calls[0][0];
    await options.createOrder({}, {});
    const approving = options.onApprove({ orderID: 'ORDER-1' });
    expect(payments.confirm).toHaveBeenCalledTimes(1);
    expect(payments.confirm).toHaveBeenCalledWith('int_1', {
      gatewayPayload: { orderID: 'ORDER-1' },
    });
    calls[0].resolve({ id: 'int_1', status: 'processing' });
    await approving;
    expect(el.isComplete()).toBe(true);
  });

  it('drops the approval of an order the host has moved on from', async () => {
    const { payments } = fakePort();
    const { adapter, el, options } = await mountedWith({ payments });
    const onChange = vi.fn();
    el.on('change', onChange);
    // The popup is open for the order of int_1 …
    await expect(options.createOrder({}, {})).resolves.toBe('ORDER-1');
    // … when the host starts confirming another intent with the same buttons.
    const pending = adapter.confirm(intentOf({ id: 'int_2', gatewayOrderId: 'ORDER-2' }), el);
    const settled = vi.fn();
    pending.then(settled, settled);
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    await tick();
    // Neither handed to the confirm of int_2 nor submitted for int_1.
    expect(settled).not.toHaveBeenCalled();
    expect(payments.confirm).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(el.isComplete()).toBe(false);

    await expect(options.createOrder({}, {})).resolves.toBe('ORDER-2');
    await options.onApprove({ orderID: 'ORDER-2', payerID: 'PAYER-1' });
    await expect(pending).resolves.toEqual({
      status: 'processing',
      payload: { orderID: 'ORDER-2', payerID: 'PAYER-1' },
    });
    expect(payments.confirm).not.toHaveBeenCalled();
  });

  it('submits nothing once the buttons were unmounted', async () => {
    const { payments, calls } = fakePort();
    const { adapter, el, options } = await mountedWith({ payments });
    const onChange = vi.fn();
    el.on('change', onChange);
    adapter.unmount(el);
    await options.onApprove({ orderID: 'ORDER-1', payerID: 'PAYER-1' });
    options.onError(new Error('late'));
    expect(payments.confirm).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
    expect(el.isComplete()).toBe(false);

    // Unmounted while the adapter's own submission is in flight: its outcome is not announced.
    const second = await mountedWith({ payments });
    const events = vi.fn();
    second.el.on('change', events);
    second.el.on('error', events);
    const approving = second.options.onApprove({ orderID: 'ORDER-1' });
    expect(events.mock.calls).toEqual([[{ complete: true }]]);
    second.adapter.unmount(second.el);
    calls[0].resolve({ id: 'int_1', status: 'succeeded' });
    await approving;
    expect(events).toHaveBeenCalledTimes(1);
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
