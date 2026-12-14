// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuilder, h, html, render } from '../../src/ui/core.js';
import { click, flush, mountUI, within } from '../helpers/ui.js';

/** @type {Array<() => void>} */
const cleanups = [];
afterEach(() => {
  while (cleanups.length) /** @type {() => void} */ (cleanups.pop())();
  vi.useRealTimers();
  document.body.replaceChildren();
});

function setup(clientOptions = {}, uiOptions = {}) {
  const mounted = mountUI(clientOptions, uiOptions);
  cleanups.push(mounted.cleanup);
  return mounted;
}

describe('smoke', () => {
  it('renders a builder and reacts to an action', async () => {
    const { ui, container } = setup();
    const handle = createBuilder(ui, 'counter', container, {}, (ctx) => {
      ctx.set({ count: 0 });
      return {
        actions: { inc: () => ctx.set((s) => ({ count: s.count + 1 })) },
        view: (state, actions) =>
          h('button', { type: 'button', onClick: actions.inc }, `Count ${state.count}`),
      };
    });
    click(within(container).getByRole('button', { name: 'Count 0' }));
    await flush();
    expect(within(container).getByRole('button').textContent).toBe('Count 1');
    expect(handle.getState().count).toBe(1);
    render(container, html`<p>${'<b>'}</p>`);
    expect(container.querySelector('p').textContent).toBe('<b>');
  });
});
