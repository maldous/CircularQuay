import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';

const header = readFileSync(new URL('./site-header.html', import.meta.url), 'utf8');

test('the canonical header lifetime preserves a pending search during keyboard focus within the form', async t => {
  const view = browser(t, { html: header });
  const input = view.document.getElementById('site-search');
  const form = view.document.querySelector('form.header-search');
  const submit = form.querySelector('button[type="submit"]');
  const popup = view.document.getElementById('site-search-popup');
  const status = view.document.getElementById('site-search-status');

  assert.equal(input.disabled, true);
  assert.equal(submit.disabled, true);
  const first = await import('./header-search.js');
  assert.equal(input.disabled, false);
  assert.equal(submit.disabled, false);
  assert.equal(form.dataset.searchReady, 'true');

  input.focus();
  input.value = 'Architecture';
  view.event(input, 'input');
  const waiting = [...view.timers.keys()];
  assert.equal(waiting.length, 1);
  assert.equal(await import('./header-search.js'), first);
  assert.deepEqual([...view.timers.keys()], waiting);

  for (const shiftKey of [true, false]) {
    const tab = view.event(input, 'keydown', { key: 'Tab', shiftKey });
    assert.equal(tab.defaultPrevented, undefined);
    assert.equal(input.value, 'Architecture');
  }
  submit.focus();
  view.event(input, 'focusout', { bubbles: true });
  await view.advance(0);
  assert.deepEqual([...view.timers.keys()], waiting);
  assert.equal(view.document.activeElement, submit);

  view.document.body.focus();
  view.event(submit, 'focusout', { bubbles: true });
  await view.advance(0);
  await view.advance(100);
  assert.equal(view.timers.size, 0);
  assert.equal(popup.hidden, true);
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  assert.equal(status.textContent, '');

  input.value = '   ';
  const empty = view.event(form, 'submit');
  assert.equal(empty.defaultPrevented, true);
  assert.equal(view.location.href, '');
});
