// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import * as primitives from '../../src/ui/primitives.js';
import { expectNoA11yBasics, flush, mountUI } from '../helpers/ui.js';

describe('smoke', () => {
  it('renders everything', async () => {
    const { ui, container } = mountUI({}, { components: primitives.components });
    const m = ui.modal({ title: 'Hello', content: 'World', actions: [{ label: 'OK' }] });
    m.open();
    expectNoA11yBasics(document.body);
    m.close();
    const d = ui.toast('Saved', { type: 'success' });
    ui.toast('Broken', { type: 'error' });
    await flush();
    expectNoA11yBasics(document.body);
    d();
    ui.countdown(container, { until: Date.now() + 5000 });
    ui.tabs(container, {
      items: [
        { id: 'a', label: 'A', content: 'x' },
        { id: 'b', label: 'B', content: 'y' },
      ],
      label: 'T',
    });
    ui.stepper(container, { steps: ['review', 'pay'], current: 'pay', onNavigate: () => {} });
    ui.accordion(container, { items: [{ id: 'a', title: 'A', content: 'x', open: true }] });
    ui.rangeSlider(container, { min: 0, max: 100, value: [10, 90], label: 'Price' });
    ui.pagination(container, { page: 3, pageCount: 10 });
    ui.infiniteScroll(container, { onMore: () => {} });
    ui.loadingOverlay(container, true);
    ui.mount(document.body.appendChild(document.createElement('div')), [
      ui.skeleton('card', 2),
      ui.emptyState({ icon: 'search', title: 'None', text: 'Nothing', action: { label: 'Go' } }),
      ui.errorState(new Error('x'), { retry: () => {} }),
      ui.badge('New', 'success'),
      ui.airlineLogo('AI', { src: 'https://x.test/ai.png' }),
      ui.priceText(
        { amount: '100.00', currency: 'INR' },
        { perPax: true, strike: { amount: '120.00', currency: 'INR' } }
      ),
      ui.durationText(155),
      ui.formField({
        id: 'f1',
        label: 'Name',
        input: ui.h('input', { type: 'text' }),
        hint: 'As on passport',
        error: 'Required',
        required: true,
      }),
      ui.formField({
        id: 'f2',
        label: 'Country',
        input: ui.select({ options: ['IN', 'US'], value: 'IN' }),
      }),
      ui.checkbox({ label: 'Agree', checked: true }),
      ui.radioGroup({ legend: 'Title', options: ['Mr', 'Ms'], value: 'Mr', id: 'rg' }),
      ui.formField({
        id: 'f3',
        label: 'Phone',
        input: ui.phoneInput({
          countries: [{ code: 'IN', dialCode: '+91', name: 'India' }],
          value: '+919876543210',
        }),
      }),
      ui.formField({ id: 'f4', label: 'Code', input: ui.otpInput({ length: 4, value: '12' }) }),
      ui.formField({ id: 'f5', label: 'Birth', input: ui.dateInput({ value: '2026-11-22' }) }),
    ]);
    const btn = container.appendChild(document.createElement('button'));
    btn.textContent = 'Info';
    ui.tooltip(btn, 'Tip');
    const btn2 = container.appendChild(document.createElement('button'));
    btn2.textContent = 'More';
    const p = ui.popover(btn2, 'Content');
    p.show();
    await flush();
    expectNoA11yBasics(document.body);
    expect(document.body.querySelector('.wf-popover__bubble')).not.toBeNull();
  });
});
