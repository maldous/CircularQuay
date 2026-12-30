import assert from 'node:assert/strict';
import test from 'node:test';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';

const storageKey = 'circularquay-motion-language';
const englishNotice = 'Sign-in isn’t connected in this local design preview.';
const arabicNotice = 'تسجيل الدخول غير متصل في معاينة التصميم المحلية هذه.';

test('locale readiness runs now for parsed documents and once for a loading document', async t => {
  browser(t);
  const { onDocumentReady } = await import('./locale.js?locale-presentation=readiness');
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
});

function selectLocale(view, select, value) {
  select.value = value;
  view.event(select, 'change');
}

function assertLocale(view, language, direction, headingText) {
  assert.equal(view.document.documentElement.lang, language);
  assert.equal(view.document.documentElement.dir, direction);
  assert.equal(view.document.querySelector('[data-i18n="title1"]').textContent, headingText);
  assert.equal(view.document.querySelector('[data-i18n="page-only"]').textContent, 'Local annotation');
}

test('locale switches update the notice and a second preview click restarts its dismissal timer', async t => {
  const view = browser(t, {
    html: `
      <main>
        <h1 data-i18n="title1">Initial title</h1><p data-i18n="page-only">Local annotation</p>
        <select id="language" disabled>
          <option value="en">English</option><option value="ar">العربية</option>
          <option value="unsupported">Unrecognized choice</option>
        </select>
        <img class="language-flag" alt="">
        <button id="login" disabled>Sign-in preview</button><p id="login-status" role="status" hidden></p>
      </main>`,
    stored: { [storageKey]: 'ar-AU' },
  });
  const { document } = view;
  const applied = [];
  view.window.addEventListener('localechange', event => applied.push(event.detail.locale));
  await import('./locale.js?locale-presentation=notice');

  const select = document.querySelector('#language');
  const flag = document.querySelector('.language-flag');
  const button = document.querySelector('#login');
  const notice = document.querySelector('#login-status');
  assertLocale(view, 'en', 'ltr', 'Get the right');
  assert.equal(select.value, 'en');
  assert.equal(select.disabled, false);
  assert.equal(select.getAttribute('aria-label'), 'Language');
  assert.equal(new URL(flag.src).pathname, '/assets/flag-en.svg');
  assert.equal(view.data.get(storageKey), 'ar-AU');
  assert.deepEqual(view.writes, []);

  button.click();
  assert.equal(notice.hidden, false);
  assert.equal(notice.textContent, englishNotice);
  await view.advance(4000);
  selectLocale(view, select, 'ar');
  assertLocale(view, 'ar', 'rtl', 'جهّز الأسرار');
  assert.equal(select.getAttribute('aria-label'), 'اللغة');
  assert.equal(new URL(flag.src).pathname, '/assets/flag-ar.svg');
  assert.equal(notice.textContent, arabicNotice);

  button.click();
  assert.equal(notice.textContent, arabicNotice);
  assert.equal(view.timers.size, 1);
  await view.advance(4000);
  assert.equal(notice.hidden, false);
  await view.advance(4000);
  assert.equal(notice.hidden, true);
  assert.equal(view.timers.size, 0);

  view.setStorageBlocked(true);
  selectLocale(view, select, 'unsupported');
  assertLocale(view, 'en', 'ltr', 'Get the right');
  assert.equal(select.value, 'en');
  assert.equal(notice.textContent, arabicNotice);
  assert.equal(notice.hidden, true);
  assert.equal(view.data.get(storageKey), 'ar');

  view.setStorageBlocked(false);
  const preview = flag.parentNode;
  flag.remove();
  notice.remove();
  selectLocale(view, select, 'ar');
  assertLocale(view, 'ar', 'rtl', 'جهّز الأسرار');
  assert.equal(document.querySelector('.language-flag'), null);
  assert.equal(document.querySelector('#login-status'), null);
  preview.append(flag, notice);
  selectLocale(view, select, 'en');
  assert.equal(new URL(flag.src).pathname, '/assets/flag-en.svg');
  assert.equal(select.getAttribute('aria-label'), 'Language');
  assert.equal(notice.hidden, true);
  assert.deepEqual(applied, ['en', 'ar', 'en', 'ar', 'en']);
  assert.deepEqual(view.writes, [[storageKey, 'ar'], [storageKey, 'ar'], [storageKey, 'en']]);
  assert.deepEqual(view.sources, []);
});

test('deferred startup applies the latest locale once and a notice-less header needs no timer', async t => {
  const view = browser(t, {
    html: '<main><h1 data-i18n="title1">Initial title</h1><button id="login" disabled>Preview</button></main>',
    stored: { [storageKey]: 'en' },
  });
  const { document } = view;
  const button = document.querySelector('#login');
  const heading = document.querySelector('h1');
  const applied = [];
  view.window.addEventListener('localechange', event => applied.push(event.detail.locale));
  document.readyState = 'loading';
  const { restorePreviewLocale } = await import('./locale.js?locale-presentation=partial-header');

  assert.equal(button.disabled, true);
  assert.equal(heading.textContent, 'Initial title');
  assert.deepEqual(applied, []);
  view.data.set(storageKey, 'ar');
  document.readyState = 'interactive';
  view.event(document, 'DOMContentLoaded');
  assert.equal(button.disabled, false);
  assert.equal(heading.textContent, 'جهّز الأسرار');
  assert.equal(document.documentElement.dir, 'rtl');

  button.click();
  view.data.set(storageKey, 'en');
  view.event(document, 'DOMContentLoaded');
  assert.equal(document.documentElement.lang, 'ar');
  assert.deepEqual(applied, ['ar']);

  restorePreviewLocale();
  assert.equal(heading.textContent, 'Get the right');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(document.documentElement.dir, 'ltr');
  assert.deepEqual(applied, ['ar', 'en']);
  assert.equal(view.timers.size, 0);
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.sources, []);
});

test('restoring locale refreshes preview copy without writing storage or binding controls again', async t => {
  const view = browser(t, {
    html: `<main>
      <h1 data-i18n="title1">Restored heading</h1><p data-i18n="page-only">Local annotation</p>
      <p data-i18n="constructor">Restored annotation</p>
      <select id="language" disabled><option value="en">English</option><option value="ar">العربية</option></select>
      <img class="language-flag" alt="">
      <button id="login" disabled>Sign-in preview</button><p id="login-status" role="status" hidden></p>
    </main>`,
    stored: { [storageKey]: 'en' },
  });
  const { document } = view;
  const applied = [];
  view.window.addEventListener('localechange', event => applied.push(event.detail.locale));
  const { restorePreviewLocale } = await import('./locale.js?locale-presentation=restored-view');
  const select = document.querySelector('#language');
  const container = select.parentNode;
  const heading = document.querySelector('h1');
  const notice = document.querySelector('#login-status');
  document.querySelector('#login').click();
  assert.equal(notice.textContent, englishNotice);

  select.remove();
  heading.textContent = 'Restored heading';
  view.data.set(storageKey, 'ar');
  restorePreviewLocale();
  assertLocale(view, 'ar', 'rtl', 'جهّز الأسرار');
  assert.equal(notice.textContent, arabicNotice);
  assert.equal(document.querySelector('[data-i18n="constructor"]').textContent, 'Restored annotation');

  container.append(select);
  restorePreviewLocale();
  assert.equal(select.value, 'ar');
  assert.equal(select.getAttribute('aria-label'), 'اللغة');
  assert.equal(view.timers.size, 1);

  view.setStorageBlocked(true);
  restorePreviewLocale();
  assertLocale(view, 'en', 'ltr', 'Get the right');
  assert.equal(notice.textContent, englishNotice);
  assert.equal(notice.hidden, false);
  assert.equal(view.data.get(storageKey), 'ar');
  assert.deepEqual(view.writes, []);

  view.setStorageBlocked(false);
  restorePreviewLocale();
  assertLocale(view, 'ar', 'rtl', 'جهّز الأسرار');
  selectLocale(view, select, 'en');
  assertLocale(view, 'en', 'ltr', 'Get the right');
  assert.equal(notice.textContent, englishNotice);
  assert.deepEqual(applied, ['en', 'ar', 'ar', 'en', 'ar', 'en']);
  assert.deepEqual(view.writes, [[storageKey, 'en']]);
  await view.advance(8000);
  assert.equal(notice.hidden, true);
  assert.deepEqual(view.sources, []);
});

test('a replacement preview notice receives the current locale and its own dismissal interval', async t => {
  const view = browser(t, { html: `
    <main><select id="language"><option value="en">English</option><option value="ar">العربية</option></select>
    <button id="login" disabled>Sign-in preview</button><p id="login-status" role="status" hidden></p></main>` });
  const { document } = view;
  await import('./locale.js?locale-presentation=replaced-notice');
  const button = document.querySelector('#login');
  const first = document.querySelector('#login-status');
  button.click();
  assert.equal(first.textContent, englishNotice);
  await view.advance(4000);
  first.remove();
  button.click();
  assert.equal(view.timers.size, 1);

  const latest = document.createElement('p');
  latest.id = 'login-status';
  latest.setAttribute('role', 'status');
  latest.hidden = true;
  document.querySelector('main').append(latest);
  selectLocale(view, document.querySelector('#language'), 'ar');
  assert.equal(latest.hidden, true);

  button.click();
  assert.equal(latest.textContent, arabicNotice);
  assert.equal(latest.hidden, false);
  assert.equal(view.timers.size, 1);
  await view.advance(4000);
  assert.equal(latest.hidden, false);
  await view.advance(4000);
  assert.equal(latest.hidden, true);
  assert.equal(view.timers.size, 0);
  assert.deepEqual(view.sources, []);
});
