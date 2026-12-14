// Runs in Vitest's default `node` environment — no `window`, no `document` — to pin the SSR rule of
// docs/CONTRIBUTING.md §1 for the gateway adapters: importing them and creating adapters touches no
// browser global, and whatever needs a DOM fails with an SdkError at call time, not with a
// ReferenceError.
import { describe, expect, it, vi } from 'vitest';
import { loadScript } from '../../../src/payments/adapters/loader.js';
import { stripeAdapter } from '../../../src/payments/adapters/stripe.js';
import { paypalAdapter } from '../../../src/payments/adapters/paypal.js';
import { razorpayAdapter } from '../../../src/payments/adapters/razorpay.js';
import { UnsupportedError, ValidationError } from '../../../src/errors/index.js';

const INTENT = {
  id: 'int_1',
  bookingId: 'bkg_1',
  status: 'requires_confirmation',
  amount: { amount: '250.00', currency: 'EUR' },
  method: { type: 'card', gateway: 'stripe' },
  clientSecret: 'pi_123_secret_abc',
  createdAt: '2026-01-10T10:00:00+00:00',
};

describe('payments/adapters without a DOM (SSR)', () => {
  it('really runs without browser globals', () => {
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
  });

  it('creates every adapter without loading anything', () => {
    const adapters = [
      stripeAdapter({ publishableKey: 'pk_test_1' }),
      paypalAdapter({ clientId: 'cid' }),
      razorpayAdapter({ keyId: 'rzp_test_1' }),
    ];
    expect(adapters.map((a) => a.name)).toEqual(['stripe', 'paypal', 'razorpay']);
    for (const adapter of adapters) {
      expect(typeof adapter.load).toBe('function');
      expect(typeof adapter.mount).toBe('function');
      expect(typeof adapter.confirm).toBe('function');
      expect(typeof adapter.unmount).toBe('function');
    }
  });

  it('rejects a script load with UnsupportedError instead of touching document', async () => {
    const error = await loadScript('https://vendor.test/sdk.js', { globalName: 'WfNope' }).catch(
      (e) => e
    );
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('script-loader');

    for (const adapter of [
      stripeAdapter({ publishableKey: 'pk_test_1' }),
      paypalAdapter({ clientId: 'cid' }),
      razorpayAdapter({ keyId: 'rzp_test_1' }),
    ]) {
      await expect(adapter.load({}), adapter.name).rejects.toBeInstanceOf(UnsupportedError);
      // The failed load does not stick: the next call asks again (and fails the same way).
      await expect(adapter.load({}), adapter.name).rejects.toBeInstanceOf(UnsupportedError);
    }
  });

  it('rejects mount with ValidationError for a selector nothing can resolve', async () => {
    for (const adapter of [
      stripeAdapter({ publishableKey: 'pk_test_1' }),
      paypalAdapter({ clientId: 'cid' }),
      razorpayAdapter({ keyId: 'rzp_test_1' }),
    ]) {
      const error = await adapter.mount('#pay', { intent: INTENT }).catch((e) => e);
      expect(error, adapter.name).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toBe('container');
    }
  });

  it('fails calls that need the vendor script with an SdkError, after validating their input', async () => {
    const stripe = stripeAdapter({ publishableKey: 'pk_test_1' });
    // No page URL to read a client secret from.
    await expect(stripe.handleAction({ type: 'redirect' })).rejects.toBeInstanceOf(ValidationError);
    await expect(stripe.confirm(INTENT)).rejects.toBeInstanceOf(UnsupportedError);

    const razorpay = razorpayAdapter({ keyId: 'rzp_test_1' });
    await expect(razorpay.confirm({ ...INTENT, amount: undefined })).rejects.toBeInstanceOf(
      ValidationError
    );
    await expect(razorpay.confirm(INTENT)).rejects.toBeInstanceOf(UnsupportedError);
  });

  it('works with injected vendor objects: no location, so Stripe gets no return_url', async () => {
    const vendor = {
      confirmPayment: vi.fn(async () => ({ paymentIntent: { id: 'pi_123', status: 'succeeded' } })),
      retrievePaymentIntent: vi.fn(),
    };
    const adapter = stripeAdapter({ stripe: vendor });
    await expect(adapter.confirm(INTENT)).resolves.toEqual({
      status: 'succeeded',
      payload: { paymentIntentId: 'pi_123' },
    });
    expect(vendor.confirmPayment).toHaveBeenCalledWith({
      clientSecret: INTENT.clientSecret,
      confirmParams: {},
      redirect: 'if_required',
    });

    // A relative return URL cannot be resolved without a page: it is passed on as it is.
    await adapter.confirm({ ...INTENT, returnUrl: '/checkout/return' });
    expect(vendor.confirmPayment.mock.calls[1][0].confirmParams).toEqual({
      return_url: '/checkout/return',
    });
  });
});
