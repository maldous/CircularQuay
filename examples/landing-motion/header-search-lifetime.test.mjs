import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { browser, publicHelpFetcher } from '../../web/coverage-dom-fixture.test.mjs';

const header = readFileSync(new URL('./site-header.html', import.meta.url), 'utf8');

test('the canonical header lifetime preserves a pending search during keyboard focus within the form', async t => {
  const view = browser(t, { html: header });
  const requests = [];
  globalThis.fetch = publicHelpFetcher(requests);
  const input = view.document.getElementById('site-search');
  const form = view.document.querySelector('form.header-search');
  const submit = form.querySelector('button[type="submit"]');
  const popup = view.document.getElementById('site-search-popup');
  const list = view.document.getElementById('site-search-results');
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
  first.mountHeaderSearch();
  first.mountHeaderSearch();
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
  assert.deepEqual(requests, []);

  input.focus();
  input.value = 'TypeScript';
  view.event(input, 'input');
  assert.equal(view.timers.size, 1);
  await view.advance(100);
  await view.until(() => /suggestions available/.test(status.textContent));
  assert.ok(list.children.length > 1);
  assert.equal(input.getAttribute('aria-activedescendant'), list.children[0].id);
  const next = view.event(input, 'keydown', { key: 'ArrowDown' });
  assert.equal(next.defaultPrevented, true);
  const selected = list.children[1];
  assert.equal(input.getAttribute('aria-activedescendant'), selected.id);

  const tab = view.event(input, 'keydown', { key: 'Tab' });
  assert.equal(tab.defaultPrevented, true);
  assert.equal(input.value, selected.querySelector('strong').textContent);
  assert.equal(view.location.href, '');
  view.event(input, 'keydown', { key: 'Enter' });
  assert.match(view.location.href, /^\/(help|explore)#/);
  const paths = requests.map(request => request.path);
  assert.ok(paths.length > 0);
  assert.equal(new Set(paths).size, paths.length);
});

test('the same header mount waits for the form and every required search control', async t => {
  const { mountHeaderSearch } = await import('./header-search.js?staged-header-mount');
  assert.equal(typeof globalThis.document, 'undefined');
  assert.doesNotThrow(mountHeaderSearch);

  const view = browser(t, { html: header });
  const form = view.document.querySelector('form.header-search');
  const input = view.document.getElementById('site-search');
  const popup = view.document.getElementById('site-search-popup');
  const list = view.document.getElementById('site-search-results');
  const status = view.document.getElementById('site-search-status');
  const submit = form.querySelector('button[type="submit"]');

  form.classList.remove('header-search');
  input.remove();
  popup.remove();
  list.remove();
  status.remove();
  const assertInactive = () => {
    mountHeaderSearch();
    assert.equal(form.dataset.searchReady, undefined);
    assert.equal(input.disabled, true);
    assert.equal(submit.disabled, true);
    assert.equal(view.timers.size, 0);
  };

  assertInactive();
  form.classList.add('header-search');
  assertInactive();
  form.append(input);
  assertInactive();
  form.append(popup);
  assertInactive();
  popup.append(list);
  assertInactive();
  popup.append(status);

  mountHeaderSearch();
  assert.equal(form.dataset.searchReady, 'true');
  assert.equal(input.disabled, false);
  assert.equal(submit.disabled, false);
  assert.equal(popup.hidden, true);
  assert.equal(view.timers.size, 0);

  const emptySubmit = view.event(form, 'submit');
  assert.equal(emptySubmit.defaultPrevented, true);
  assert.equal(status.textContent, '');
  assert.equal(view.location.href, '');
});
