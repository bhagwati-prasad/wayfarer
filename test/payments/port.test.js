// Tests for src/payments/port.js: the null PaymentsPort a client runs on without the payments
// package, and the isPaymentsPort duck-type check (the same members core/config.js requires).
import { describe, it, expect, vi } from 'vitest';
import { createNullPaymentsPort, isPaymentsPort } from '../../src/payments/port.js';
import { createPayments } from '../../src/payments/index.js';
import { defineConfig } from '../../src/core/config.js';
import { createTestClient } from '../helpers/ctx.js';
import { SdkError, UnsupportedError } from '../../src/errors/index.js';

describe('createNullPaymentsPort', () => {
  it('rejects every asynchronous operation with UnsupportedError{feature:"payments"}', async () => {
    const p = createNullPaymentsPort();
    const calls = [
      () => p.methods(),
      () => p.methods('bkg_1', { fresh: true }),
      () => p.quote(undefined, { method: 'card' }),
      () => p.credits.apply(undefined, { wallet: 'max' }),
      () => p.credits.remove(undefined, 'ota_wallet'),
      () => p.emiPlans(),
      () => p.createIntent(undefined, { method: 'card' }),
      () => p.mount(),
      () => p.tokenize(),
      () => p.confirm(),
      () => p.handleAction(),
      () => p.waitForResult(),
      () => p.pay(undefined, { method: 'card' }),
      () => p.resumeAfterRedirect(),
      () => p.cancel(),
      () => p.retry(undefined, { method: 'card' }),
      () => p.savedMethods.list(),
      () => p.savedMethods.remove('sm_1'),
      () => p.savedMethods.setDefault('sm_1'),
      () => p.receipt(),
      () => p.refunds(),
    ];
    for (const call of calls) {
      const pending = call();
      expect(pending).toBeInstanceOf(Promise);
      const err = await pending.catch((e) => e);
      expect(err).toBeInstanceOf(UnsupportedError);
      expect(err).toBeInstanceOf(SdkError);
      expect(err.feature).toBe('payments');
      expect(err.code).toBe('UNSUPPORTED');
      expect(err.message).toMatch(/createPayments/);
    }
  });

  it('reports an empty state from the synchronous reads', () => {
    const p = createNullPaymentsPort();
    expect(p.isNull).toBe(true);
    expect(p.intent()).toBeNull();
    expect(p.status()).toBeNull();
    expect(p.quoteState()).toBeNull();
    expect(p.credits.applied()).toEqual([]);
    expect(p.gateways.list()).toEqual([]);
    expect(p.clear()).toBeUndefined();
    expect(p.destroy()).toBeUndefined();
  });

  it('throws UnsupportedError from the synchronous gateway registry writes', () => {
    const p = createNullPaymentsPort();
    for (const call of [
      () => p.gateways.register({ name: 'fake', load: async () => {} }),
      () => p.gateways.get('fake'),
    ]) {
      let err;
      try {
        call();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(UnsupportedError);
      expect(err.feature).toBe('payments');
    }
    expect(p.gateways.list()).toEqual([]);
  });

  it('is frozen and every call returns an independent port and a fresh error', async () => {
    const a = createNullPaymentsPort();
    const b = createNullPaymentsPort();
    expect(a).not.toBe(b);
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.credits)).toBe(true);
    expect(Object.isFrozen(a.savedMethods)).toBe(true);
    expect(Object.isFrozen(a.gateways)).toBe(true);
    expect(() => {
      a.pay = () => {};
    }).toThrow(TypeError);
    const [e1, e2] = await Promise.all([a.pay().catch((e) => e), a.pay().catch((e) => e)]);
    expect(e1).not.toBe(e2);
  });

  it('has no attach(), so a client can never bind it', () => {
    expect(createNullPaymentsPort().attach).toBeUndefined();
  });

  it('exposes the whole PaymentsPort surface', () => {
    const p = createNullPaymentsPort();
    for (const name of [
      'methods',
      'quote',
      'emiPlans',
      'createIntent',
      'mount',
      'tokenize',
      'confirm',
      'handleAction',
      'waitForResult',
      'pay',
      'resumeAfterRedirect',
      'cancel',
      'retry',
      'intent',
      'status',
      'quoteState',
      'receipt',
      'refunds',
      'clear',
    ]) {
      expect(typeof p[name], name).toBe('function');
    }
    expect(Object.keys(p.credits).sort()).toEqual(['applied', 'apply', 'remove']);
    expect(Object.keys(p.savedMethods).sort()).toEqual(['list', 'remove', 'setDefault']);
    expect(Object.keys(p.gateways).sort()).toEqual(['get', 'list', 'register']);
    // The real port exposes at least the same members.
    const real = createPayments();
    for (const name of Object.keys(p).filter((k) => k !== 'isNull')) {
      expect(typeof real[name], name).toBe(typeof p[name]);
    }
  });
});

describe('the null port a client runs on', () => {
  /** Dotted paths of every function of a port (`credits.apply`, `gateways.list`, …). */
  function surface(port, prefix = '') {
    return Object.keys(port).flatMap((key) => {
      const value = port[key];
      if (typeof value === 'function') return [`${prefix}${key}`];
      return value && typeof value === 'object' ? surface(value, `${prefix}${key}.`) : [];
    });
  }

  it('is, member for member, the port of this script (createClient without config.payments)', async () => {
    const client = createTestClient({ isolate: true });
    try {
      const installed = client.payments;
      const reference = createNullPaymentsPort();
      expect(installed.isNull).toBe(true);
      expect(isPaymentsPort(installed)).toBe(true);
      // Everything the client's own null port offers, this one offers too (plus `destroy`).
      const offered = surface(reference);
      for (const path of surface(installed)) expect(offered, path).toContain(path);
      expect(surface(installed).length).toBeGreaterThanOrEqual(offered.length - 1);
      // Same answers: the same rejection for an operation, the same empty reads.
      const [mine, theirs] = await Promise.all([
        reference.pay('bkg_1', { method: 'card' }).catch((e) => e),
        installed.pay('bkg_1', { method: 'card' }).catch((e) => e),
      ]);
      expect(theirs).toBeInstanceOf(UnsupportedError);
      expect([theirs.feature, theirs.code, theirs.message]).toEqual([
        mine.feature,
        mine.code,
        mine.message,
      ]);
      expect(installed.intent()).toBe(reference.intent());
      expect(installed.credits.applied()).toEqual(reference.credits.applied());
      expect(installed.gateways.list()).toEqual(reference.gateways.list());
      expect(() => installed.gateways.get('stripe')).toThrow(UnsupportedError);
    } finally {
      client.destroy();
    }
  });
});

describe('isPaymentsPort', () => {
  it('accepts the null port, the real port and any object with the four core members', () => {
    expect(isPaymentsPort(createNullPaymentsPort())).toBe(true);
    expect(isPaymentsPort(createPayments())).toBe(true);
    expect(isPaymentsPort({ methods() {}, createIntent() {}, confirm() {}, pay() {} })).toBe(true);
    const fn = () => {};
    Object.assign(fn, { methods() {}, createIntent() {}, confirm() {}, pay() {} });
    expect(isPaymentsPort(fn)).toBe(true);
  });

  it('rejects everything else without throwing', () => {
    for (const value of [
      undefined,
      null,
      0,
      1,
      '',
      'stripe',
      true,
      Symbol('p'),
      [],
      {},
      () => {},
      { methods() {}, createIntent() {}, confirm() {} },
      { methods() {}, createIntent() {}, confirm() {}, pay: 'yes' },
      { methods: null, createIntent() {}, confirm() {}, pay() {} },
    ]) {
      expect(isPaymentsPort(value)).toBe(false);
    }
    const hostile = {
      get methods() {
        throw new Error('boom');
      },
    };
    expect(isPaymentsPort(hostile)).toBe(false);
    const proxy = new Proxy(
      {},
      {
        get() {
          throw new TypeError('no');
        },
      }
    );
    expect(isPaymentsPort(proxy)).toBe(false);
  });

  it('agrees with the duck type defineConfig requires of config.payments', () => {
    const candidates = [
      createNullPaymentsPort(),
      createPayments(),
      { methods: vi.fn(), createIntent: vi.fn(), confirm: vi.fn(), pay: vi.fn() },
      { methods: vi.fn(), createIntent: vi.fn(), confirm: vi.fn() },
      { pay: vi.fn() },
    ];
    for (const candidate of candidates) {
      let accepted = true;
      try {
        expect(defineConfig({ payments: candidate }).payments).toBe(candidate);
      } catch {
        accepted = false;
      }
      expect(isPaymentsPort(candidate)).toBe(accepted);
    }
  });
});
