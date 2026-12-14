// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadScript } from '../../../src/payments/adapters/loader.js';
import {
  NetworkError,
  TimeoutError,
  UnsupportedError,
  ValidationError,
} from '../../../src/errors/index.js';

const URL_A = 'https://vendor.test/sdk.js';
const URL_B = 'https://vendor.test/other.js';

/** Script tags currently in the document for a URL. */
function tags(url) {
  return Array.from(document.getElementsByTagName('script')).filter(
    (el) => el.getAttribute('src') === url
  );
}

/** Simulate the browser finishing a script: define its global, then fire `load`. */
function finish(el, globalName, value) {
  if (globalName) globalThis[globalName] = value;
  el.dispatchEvent(new Event('load'));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const el of Array.from(document.getElementsByTagName('script'))) el.remove();
  delete globalThis.WfVendor;
  delete globalThis.WfOther;
  delete globalThis.wfNs;
});

describe('payments/adapters/loader.js loadScript', () => {
  it('injects one async script tag and resolves with the global it defines', async () => {
    const vendor = { version: 3 };
    const promise = loadScript(URL_A, {
      globalName: 'WfVendor',
      nonce: 'nonce-1',
      attributes: {
        crossorigin: 'anonymous',
        'data-flag': true,
        'data-count': 2,
        'data-off': false,
        'data-none': null,
        'data-missing': undefined,
        src: 'https://evil.test/x.js',
      },
    });
    expect(promise).toBeInstanceOf(Promise);
    const [el] = tags(URL_A);
    expect(tags(URL_A)).toHaveLength(1);
    expect(el.parentNode).toBe(document.head);
    expect(el.async).toBe(true);
    expect(el.getAttribute('src')).toBe(URL_A);
    expect(el.getAttribute('nonce')).toBe('nonce-1');
    expect(el.nonce).toBe('nonce-1');
    expect(el.getAttribute('crossorigin')).toBe('anonymous');
    expect(el.getAttribute('data-flag')).toBe('');
    expect(el.getAttribute('data-count')).toBe('2');
    expect(el.hasAttribute('data-off')).toBe(false);
    expect(el.hasAttribute('data-none')).toBe(false);
    expect(el.hasAttribute('data-missing')).toBe(false);

    finish(el, 'WfVendor', vendor);
    await expect(promise).resolves.toBe(vendor);
    expect(tags(URL_A)).toHaveLength(1);
  });

  it('resolves with undefined when no globalName is given', async () => {
    const promise = loadScript(URL_A);
    finish(tags(URL_A)[0]);
    await expect(promise).resolves.toBeUndefined();
  });

  it('dedupes concurrent loads of the same url into one script tag', async () => {
    const vendor = () => {};
    const first = loadScript(URL_A, { globalName: 'WfVendor' });
    const second = loadScript(URL_A, { globalName: 'WfVendor' });
    const other = loadScript(URL_B, { globalName: 'WfOther' });
    expect(tags(URL_A)).toHaveLength(1);
    expect(tags(URL_B)).toHaveLength(1);

    finish(tags(URL_A)[0], 'WfVendor', vendor);
    await expect(first).resolves.toBe(vendor);
    await expect(second).resolves.toBe(vendor);

    globalThis.WfOther = { other: true };
    tags(URL_B)[0].dispatchEvent(new Event('load'));
    await expect(other).resolves.toBe(globalThis.WfOther);
  });

  it('dedupes repeated loads: a finished url is never injected again', async () => {
    const first = loadScript(URL_A);
    finish(tags(URL_A)[0]);
    await first;

    await expect(loadScript(URL_A)).resolves.toBeUndefined();
    globalThis.WfVendor = { late: true };
    await expect(loadScript(URL_A, { globalName: 'WfVendor' })).resolves.toBe(globalThis.WfVendor);
    expect(tags(URL_A)).toHaveLength(1);
  });

  it('resolves immediately when the global already exists, without touching the document', async () => {
    globalThis.WfVendor = { preloaded: true };
    await expect(loadScript(URL_A, { globalName: 'WfVendor' })).resolves.toBe(globalThis.WfVendor);
    expect(document.getElementsByTagName('script')).toHaveLength(0);

    globalThis.wfNs = { payments: { api: { ok: true } } };
    await expect(loadScript(URL_B, { globalName: 'wfNs.payments.api' })).resolves.toBe(
      globalThis.wfNs.payments.api
    );
    expect(document.getElementsByTagName('script')).toHaveLength(0);
  });

  it('rejects every waiter with NetworkError when the script fails, and allows a fresh retry', async () => {
    const first = loadScript(URL_A, { globalName: 'WfVendor' });
    const second = loadScript(URL_A, { globalName: 'WfVendor' });
    tags(URL_A)[0].dispatchEvent(new Event('error'));

    const error = await first.catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.code).toBe('NETWORK_ERROR');
    expect(error.retryable).toBe(true);
    expect(error.details).toEqual({ url: URL_A });
    expect(error.message).toContain(URL_A);
    await expect(second).rejects.toBe(error);
    expect(tags(URL_A)).toHaveLength(0);

    const vendor = { retried: true };
    const retry = loadScript(URL_A, { globalName: 'WfVendor' });
    expect(tags(URL_A)).toHaveLength(1);
    finish(tags(URL_A)[0], 'WfVendor', vendor);
    await expect(retry).resolves.toBe(vendor);
  });

  it('rejects with a non-retryable NetworkError when the script loads without defining the global', async () => {
    const promise = loadScript(URL_A, { globalName: 'WfVendor' });
    finish(tags(URL_A)[0]);
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.retryable).toBe(false);
    expect(error.details).toEqual({ url: URL_A, globalName: 'WfVendor' });
  });

  it('rejects with TimeoutError after timeoutMs and removes the tag', async () => {
    vi.useFakeTimers();
    const promise = loadScript(URL_A, { globalName: 'WfVendor', timeoutMs: 5000 });
    const settled = vi.fn();
    promise.then(settled, settled);

    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();
    expect(tags(URL_A)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    const error = await promise.catch((e) => e);
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(5000);
    expect(error.details).toEqual({ url: URL_A });
    expect(tags(URL_A)).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out after 30 s by default', async () => {
    vi.useFakeTimers();
    const promise = loadScript(URL_A, { globalName: 'WfVendor' });
    const outcome = promise.catch((e) => e);
    await vi.advanceTimersByTimeAsync(29999);
    expect(tags(URL_A)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(TimeoutError);
    expect(error.timeoutMs).toBe(30000);
  });

  it('clears its timer once the script loaded, and arms none for timeoutMs 0', async () => {
    vi.useFakeTimers();
    const promise = loadScript(URL_A, { timeoutMs: 1000 });
    expect(vi.getTimerCount()).toBe(1);
    finish(tags(URL_A)[0]);
    await promise;
    expect(vi.getTimerCount()).toBe(0);

    const untimed = loadScript(URL_B, { timeoutMs: 0 });
    expect(vi.getTimerCount()).toBe(0);
    finish(tags(URL_B)[0]);
    await untimed;
  });

  it('falls back to the default budget for a timeoutMs that is not a non-negative number', async () => {
    vi.useFakeTimers();
    for (const bad of [null, '30s', '', NaN, -1, {}, true]) {
      const outcome = loadScript(URL_A, { globalName: 'WfVendor', timeoutMs: bad }).catch((e) => e);
      // Not switched off, not shortened: the default 30 s apply.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(29999);
      expect(tags(URL_A)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const error = await outcome;
      expect(error).toBeInstanceOf(TimeoutError);
      expect(error.timeoutMs).toBe(30000);
      expect(tags(URL_A)).toHaveLength(0);
    }
    const untimed = loadScript(URL_A, { timeoutMs: Infinity });
    expect(vi.getTimerCount()).toBe(0);
    finish(tags(URL_A)[0]);
    await untimed;
  });

  it('never runs a vendor script twice: a load that finished is shared by later calls with other options', async () => {
    const vendor = { once: true };
    const first = loadScript(URL_A, { globalName: 'WfVendor', nonce: 'a' });
    const second = loadScript(URL_A, { nonce: 'b', attributes: { 'data-x': '1' }, timeoutMs: 1 });
    expect(tags(URL_A)).toHaveLength(1);
    expect(tags(URL_A)[0].getAttribute('nonce')).toBe('a');
    expect(tags(URL_A)[0].hasAttribute('data-x')).toBe(false);
    finish(tags(URL_A)[0], 'WfVendor', vendor);
    await expect(first).resolves.toBe(vendor);
    await expect(second).resolves.toBeUndefined();
    // The global went away (a host cleaning up): the script is still not injected again.
    delete globalThis.WfVendor;
    const third = await loadScript(URL_A, { globalName: 'WfVendor' }).catch((e) => e);
    expect(third).toBeInstanceOf(NetworkError);
    expect(third.retryable).toBe(false);
    expect(tags(URL_A)).toHaveLength(1);
  });

  it('rejects with UnsupportedError, never throws, when the document refuses the tag', async () => {
    // What a Trusted Types policy does to `script.src = url`.
    const refuse = new TypeError("This document requires 'TrustedScriptURL' assignment.");
    const realCreate = document.createElement.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation((name) => {
      const el = realCreate(name);
      if (name === 'script') {
        Object.defineProperty(el, 'src', {
          set() {
            throw refuse;
          },
        });
      }
      return el;
    });
    let promise;
    expect(() => {
      promise = loadScript(URL_A, { globalName: 'WfVendor', timeoutMs: 1000 });
    }).not.toThrow();
    const error = await promise.catch((e) => e);
    spy.mockRestore();
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('script-loader');
    expect(error.details).toEqual({ url: URL_A });
    expect(error.cause).toBe(refuse);
    expect(document.getElementsByTagName('script')).toHaveLength(0);

    // An attribute name the DOM rejects is reported the same way.
    const bad = await loadScript(URL_A, { attributes: { 'not valid': 'x' } }).catch((e) => e);
    expect(bad).toBeInstanceOf(UnsupportedError);
    expect(document.getElementsByTagName('script')).toHaveLength(0);

    // The tag itself is fine but the document will not take it: no timer, no listener stays behind.
    vi.useFakeTimers();
    const append = vi.spyOn(document.head, 'appendChild').mockImplementation(() => {
      throw new Error('HierarchyRequestError');
    });
    const detached = await loadScript(URL_A, { globalName: 'WfVendor', timeoutMs: 1000 }).catch(
      (e) => e
    );
    append.mockRestore();
    expect(detached).toBeInstanceOf(UnsupportedError);
    expect(detached.cause.message).toBe('HierarchyRequestError');
    expect(vi.getTimerCount()).toBe(0);
    expect(document.getElementsByTagName('script')).toHaveLength(0);
    vi.useRealTimers();

    // Nothing was left behind: the next load starts clean.
    const retry = loadScript(URL_A);
    finish(tags(URL_A)[0]);
    await expect(retry).resolves.toBeUndefined();
  });

  it('rejects with UnsupportedError when there is no document (SSR)', async () => {
    vi.stubGlobal('document', undefined);
    const error = await loadScript(URL_A, { globalName: 'WfVendor' }).catch((e) => e);
    expect(error).toBeInstanceOf(UnsupportedError);
    expect(error.feature).toBe('script-loader');
    expect(error.details).toEqual({ url: URL_A });
  });

  it('still resolves an existing global without a document', async () => {
    vi.stubGlobal('document', undefined);
    globalThis.WfVendor = { ssr: true };
    await expect(loadScript(URL_A, { globalName: 'WfVendor' })).resolves.toBe(globalThis.WfVendor);
  });

  it('rejects with ValidationError for a missing url', async () => {
    for (const bad of [undefined, null, '', '   ', 42]) {
      const error = await loadScript(bad).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues).toEqual([
        { path: 'url', code: 'required', message: 'url must be a non-empty string' },
      ]);
    }
    expect(document.getElementsByTagName('script')).toHaveLength(0);
  });

  it('adopts a script tag the host placed for the same url instead of adding a second one', async () => {
    const hostTag = document.createElement('script');
    hostTag.src = URL_A;
    document.head.appendChild(hostTag);

    const promise = loadScript(URL_A, { globalName: 'WfVendor' });
    expect(tags(URL_A)).toHaveLength(1);
    const vendor = { host: true };
    finish(hostTag, 'WfVendor', vendor);
    await expect(promise).resolves.toBe(vendor);
    expect(tags(URL_A)).toEqual([hostTag]);
  });

  it('leaves a failed host tag alone and injects its own on the next call', async () => {
    const hostTag = document.createElement('script');
    hostTag.src = URL_A;
    document.head.appendChild(hostTag);

    const first = loadScript(URL_A, { globalName: 'WfVendor' });
    hostTag.dispatchEvent(new Event('error'));
    await expect(first).rejects.toBeInstanceOf(NetworkError);
    expect(tags(URL_A)).toEqual([hostTag]);

    const vendor = { own: true };
    const retry = loadScript(URL_A, { globalName: 'WfVendor' });
    expect(tags(URL_A)).toHaveLength(2);
    finish(tags(URL_A)[1], 'WfVendor', vendor);
    await expect(retry).resolves.toBe(vendor);
  });

  it('resolves an adopted host tag at the deadline when its global showed up without events', async () => {
    vi.useFakeTimers();
    const hostTag = document.createElement('script');
    hostTag.src = URL_A;
    document.head.appendChild(hostTag);

    const promise = loadScript(URL_A, { globalName: 'WfVendor', timeoutMs: 2000 });
    globalThis.WfVendor = { silent: true };
    await vi.advanceTimersByTimeAsync(2000);
    await expect(promise).resolves.toBe(globalThis.WfVendor);
  });

  it('matches a host tag written with a relative url', async () => {
    const hostTag = document.createElement('script');
    hostTag.setAttribute('src', '/vendor/sdk.js');
    document.head.appendChild(hostTag);

    const promise = loadScript(new URL('/vendor/sdk.js', document.baseURI).href, {
      globalName: 'WfVendor',
    });
    expect(document.getElementsByTagName('script')).toHaveLength(1);
    const vendor = { relative: true };
    finish(hostTag, 'WfVendor', vendor);
    await expect(promise).resolves.toBe(vendor);
  });

  it('does not adopt a host tag when no globalName lets it observe the load', async () => {
    const hostTag = document.createElement('script');
    hostTag.src = URL_A;
    document.head.appendChild(hostTag);

    const promise = loadScript(URL_A);
    expect(tags(URL_A)).toHaveLength(2);
    finish(tags(URL_A)[1]);
    await expect(promise).resolves.toBeUndefined();
  });
});
