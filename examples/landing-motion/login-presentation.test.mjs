import assert from 'node:assert/strict';
import test from 'node:test';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';

test('the account preview enables display controls once when the document is ready', async t => {
  const view = browser(t, { html: `
    <fieldset class="provider-grid" disabled></fieldset>
    <button type="button" data-mode="create" data-i18n-login="createMode"></button>
    <button type="button" data-mode="reset" data-i18n-login="resetMode"></button>
    <form id="account-form"><fieldset disabled><input id="email"><button id="account-submit"></button></fieldset></form>
    <p id="provider-status" role="status"></p><p id="account-status" role="status"></p>` });
  const { document } = view;
  document.readyState = 'loading';
  const { onDocumentReady } = await import('./login.js?login-presentation=deferred');
  const loading = Object.assign(new EventTarget(), { readyState: 'loading' });
  const ready = Object.assign(new EventTarget(), { readyState: 'interactive' });
  const calls = [];
  onDocumentReady(loading, () => calls.push('loading'));
  assert.deepEqual(calls, []);
  onDocumentReady(ready, () => calls.push('ready'));
  assert.deepEqual(calls, ['ready']);
  loading.dispatchEvent(new Event('DOMContentLoaded'));
  loading.dispatchEvent(new Event('DOMContentLoaded'));
  ready.dispatchEvent(new Event('DOMContentLoaded'));
  assert.deepEqual(calls, ['ready', 'loading']);
  const grid = document.querySelector('.provider-grid');
  const account = document.querySelector('#account-form fieldset');
  const reset = document.querySelector('[data-mode="reset"]');
  const submit = document.querySelector('#account-submit');
  const status = document.querySelector('#account-status');
  assert.equal(grid.disabled, true);
  assert.equal(account.disabled, true);
  assert.equal(submit.textContent, '');

  document.readyState = 'interactive';
  view.event(document, 'DOMContentLoaded');
  assert.equal(grid.disabled, false);
  assert.equal(account.disabled, false);
  assert.equal(submit.textContent, 'Create account');
  reset.click();
  assert.equal(reset.getAttribute('aria-pressed'), 'true');
  assert.equal(submit.textContent, 'Send reset link');

  status.textContent = 'Current preview notice';
  view.event(document, 'DOMContentLoaded');
  assert.equal(status.textContent, 'Current preview notice');
  document.documentElement.lang = 'ar';
  view.event(view.window, 'localechange');
  assert.equal(reset.getAttribute('aria-pressed'), 'true');
  assert.equal(submit.textContent, 'إرسال رابط إعادة التعيين');
  assert.deepEqual(view.sources, []);
  assert.deepEqual(view.writes, []);
});
