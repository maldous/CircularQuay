import test from 'node:test';
import assert from 'node:assert/strict';
import { browser } from './coverage-dom-fixture.test.mjs';
import { createPresentationPreferences, browserPresentation, resolvePresentation, validatePresentation } from './presentation-preferences.js';

let sequence = 0;
const load = name => import(new URL(`${name}?owned-fixture=${++sequence}`, import.meta.url));

test('the actual bootstrap URL, not anonymous evaluated code, preserves every closed preference/fallback path', async t => {
  const x = browser(t);
  for (const language of [undefined, 'en', 'ar', 'system', 'bad']) for (const theme of [undefined, 'light', 'dark', 'system', 'bad']) {
    x.data.delete('cq.presentation.v1');
    if (language !== undefined || theme !== undefined) x.data.set('cq.presentation.v1', JSON.stringify({ version: 1, ...(language !== undefined ? { language } : {}), ...(theme !== undefined ? { theme } : {}) }));
    await load('presentation-bootstrap.js');
    const valid = ['en', 'ar', 'system', undefined].includes(language) && ['light', 'dark', 'system', undefined].includes(theme);
    assert.equal(x.document.documentElement.lang, valid && language === 'ar' ? 'ar' : 'en');
    assert.equal(x.document.documentElement.dataset.theme, valid && theme !== undefined ? theme : 'system');
  }
  for (const raw of ['{bad', 'null', '[]', '{"version":2}', '{"version":1,"unexpected":true}', ' '.repeat(257)]) { x.data.set('cq.presentation.v1', raw); await load('presentation-bootstrap.js'); assert.equal(x.document.documentElement.dataset.theme, 'system'); }
  x.setStorageBlocked(true); await load('presentation-bootstrap.js'); assert.equal(x.document.documentElement.lang, 'en'); assert.equal(x.writes.length, 0);
});

test('presentation bootstrap honors language priority, explicit choice, and the browser-list bound', async t => {
  const x = browser(t, { languages: [null, 'x'.repeat(101), 'en_US', 'fr-FR', 'ar-EG', 'en-AU'] });
  const root = x.document.documentElement;
  const key = 'cq.presentation.v1';

  await load('presentation-bootstrap.js');
  assert.equal(root.lang, 'ar');
  assert.equal(root.dir, 'rtl');
  assert.equal(root.dataset.theme, 'system');

  x.data.set(key, JSON.stringify({ version: 1, language: 'en', theme: 'dark' }));
  await load('presentation-bootstrap.js');
  assert.equal(root.lang, 'en');
  assert.equal(root.dir, 'ltr');
  assert.equal(root.dataset.theme, 'dark');

  x.data.delete(key);
  x.window.navigator.languages = [...Array(32).fill('fr-FR'), 'ar-EG'];
  await load('presentation-bootstrap.js');
  assert.equal(root.lang, 'en');
  assert.equal(root.dir, 'ltr');
  assert.deepEqual(x.writes, []);
});

test('presentation bootstrap uses English when the browser omits its language list', async t => {
  const key = 'cq.presentation.v1';
  const stored = JSON.stringify({ version: 1, language: 'system', theme: 'dark' });
  const x = browser(t, { stored: { [key]: stored } });
  const root = x.document.documentElement;
  root.lang = 'ar';
  root.dir = 'rtl';
  delete x.window.navigator.languages;

  await load('presentation-bootstrap.js');

  assert.equal(root.lang, 'en');
  assert.equal(root.dir, 'ltr');
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(x.data.get(key), stored);
  assert.deepEqual(x.writes, []);
});

test('all closed preference API branches reject invalid fields while optional storage stays page-local', () => {
  assert.equal(browserPresentation([null, 7, 'x'.repeat(101), 'ar-EG']).language, 'ar');
  const p = createPresentationPreferences(); assert.equal(p.snapshot().persistence, 'memory');
  p.set('theme', 'dark'); assert.equal(p.snapshot().theme, 'dark'); p.clear('theme');
  assert.throws(() => p.clear('private-profile')); assert.throws(() => p.setProfile({ version: 1, language: null }));
  p.setProfile({ version: 1, theme: 'light' }); p.setProfile(); assert.equal(p.snapshot().theme, 'system');
  for (const value of [null, [], { version: 1, language: 'bad' }, { version: 1, theme: 'bad' }]) assert.throws(() => validatePresentation(value));
  assert.equal(resolvePresentation({ profile: { version: 1, theme: 'dark' }, device: { version: 1, language: 'en' } }).themeSource, 'profile');
});

test('real presentation DOM updates every language/theme/source label while retaining ongoing form values', async t => {
  const x = browser(t, { html: '<form><input id="draft" value="KEEP_OWNED_DRAFT"><select data-presentation-setting="language"><option value=""></option><option value="en"></option><option value="ar"></option><option value="system"></option></select><select data-presentation-setting="theme"><option value=""></option><option value="dark"></option><option value="light"></option><option value="system"></option></select></form>' });
  const module = await load('presentation.js'); const controller = module.installPresentation(); assert.equal(module.installPresentation(), controller);
  const panel = x.document.querySelector('.presentation-panel'); assert.equal(panel.open, true);
  for (const [field, choices] of [['language', ['ar', 'system', 'en', '']], ['theme', ['dark', 'light', 'system', '']]]) for (const value of choices) {
    const input = x.document.querySelector(`[data-presentation-field="${field}"]`); input.value = value; x.event(input, 'change', { bubbles: true });
    assert.equal(x.document.querySelector('#draft').value, 'KEEP_OWNED_DRAFT'); assert.ok(module.presentationOptions(field).includes('selected'));
    assert.equal(x.document.querySelector(`[data-presentation-setting="${field}"]`).value, value);
  }
  controller.setProfile({ version: 1, language: 'ar', theme: 'dark' }); assert.equal(x.document.documentElement.dir, 'rtl');
  controller.set('language', 'system'); controller.setBrowserLanguages([]); assert.match(x.document.querySelector('[data-summary-language]').textContent, /fallback/);
  x.media.matches = true; x.event(x.media, 'change'); assert.ok(x.document.querySelector('[data-summary-theme]').textContent);
  x.location.hash = '#/settings'; x.event(x.window, 'hashchange'); assert.equal(panel.open, false);
  x.location.hash = '#/landing'; x.event(x.window, 'hashchange'); assert.equal(panel.open, true);
  x.window.navigator.languages = ['ar']; x.event(x.window, 'languagechange'); assert.equal(x.document.documentElement.lang, 'ar');
  x.setStorageBlocked(true); controller.set('theme', 'dark'); assert.match(x.document.querySelector('.presentation-message').textContent, /الحفظ|saving/);
  x.setStorageBlocked(false); controller.clear('theme'); assert.equal(controller.snapshot().persistence, 'available');
  x.event(x.document.querySelector('.presentation-controls'), 'change', { target: { dataset: {}, value: '' } });
});

test('languagechange shows accessible English fallback when the language list disappears', async t => {
  const key = 'cq.presentation.v1';
  const stored = JSON.stringify({ version: 1, language: 'system', theme: 'dark' });
  const x = browser(t, { html: '<input id="draft" value="Keep this draft">', languages: ['ar-EG'], stored: { [key]: stored } });
  const root = x.document.documentElement;
  const draft = x.document.querySelector('#draft');
  const { installPresentation } = await load('presentation.js');
  installPresentation();
  const label = x.document.querySelector('[data-summary-language]');
  const message = x.document.querySelector('.presentation-message');
  assert.equal(root.lang, 'ar');
  assert.equal(root.dir, 'rtl');

  delete x.window.navigator.languages;
  x.event(x.window, 'languagechange');

  assert.equal(root.lang, 'en');
  assert.equal(root.dir, 'ltr');
  assert.equal(label.textContent, 'English (fallback)');
  assert.equal(label.lang, 'en');
  assert.equal(message.getAttribute('role'), 'status');
  assert.equal(message.getAttribute('aria-live'), 'polite');
  assert.equal(message.textContent, 'Presentation updated. Current work is unchanged.');

  x.window.navigator.languages = ['ar-EG'];
  x.event(x.window, 'languagechange');
  assert.equal(root.dir, 'rtl');
  assert.equal(label.lang, 'ar');
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(x.document.querySelector('#draft'), draft);
  assert.equal(draft.value, 'Keep this draft');
  assert.equal(x.data.get(key), stored);
  assert.deepEqual(x.writes, []);
});

test('presentation announces the browser locale when the startup language list becomes available', async t => {
  const x = browser(t, { html: '<input id="draft" value="Keep this draft">' });
  delete x.window.navigator.languages;
  const draft = x.document.querySelector('#draft');
  draft.focus();
  const { installPresentation } = await load('presentation.js');
  const controller = installPresentation();
  const root = x.document.documentElement;
  const summary = x.document.querySelector('[data-summary-language]');
  assert.equal(root.lang, 'en');
  assert.equal(root.dir, 'ltr');
  assert.equal(summary.textContent, 'English (fallback)');
  assert.equal(controller.snapshot().browserLanguageSource, 'fallback');

  x.window.navigator.languages = ['en-NZ'];
  x.event(x.window, 'languagechange');
  assert.equal(summary.textContent, 'English');
  assert.equal(summary.lang, 'en');
  assert.equal(controller.snapshot().browserLanguageSource, 'browser');
  assert.equal(controller.snapshot().region, 'NZ');
  assert.match(x.document.querySelector('[role="status"]').textContent, /Presentation updated/);
  assert.equal(x.document.activeElement, draft);
  assert.equal(draft.value, 'Keep this draft');
  assert.deepEqual(x.writes, []);
});

test('the system theme label follows device changes and preserves an explicit light choice', async t => {
  const x = browser(t);
  const { installPresentation } = await load('presentation.js');
  installPresentation();
  const theme = x.document.querySelector('#presentation-theme');
  const summary = x.document.querySelector('[data-summary-theme]');
  const source = x.document.querySelector('#presentation-theme-source');
  const status = x.document.querySelector('.presentation-message');
  const selectTheme = value => {
    theme.value = value;
    x.event(theme, 'change', { bubbles: true });
  };

  selectTheme('system');
  assert.equal(summary.textContent, 'Light');
  assert.equal(theme.getAttribute('aria-describedby'), 'presentation-theme-source presentation-rule');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  x.media.matches = true;
  x.event(x.media, 'change');
  assert.equal(summary.textContent, 'Dark');
  assert.equal(source.querySelector('bdi').textContent, 'Dark');
  assert.equal(x.document.documentElement.dataset.theme, 'system');

  selectTheme('light');
  assert.equal(summary.textContent, 'Light');
  assert.equal(x.document.documentElement.dataset.theme, 'light');
  assert.equal(status.textContent, 'Presentation updated. Current work is unchanged.');
  x.media.matches = false;
  x.event(x.media, 'change');
  x.media.matches = true;
  x.event(x.media, 'change');
  assert.equal(source.querySelector('bdi').textContent, 'Light');
  assert.equal(theme.value, 'light');
  assert.equal(x.document.documentElement.dataset.theme, 'light');
});

test('blocked browser storage access and absent optional media API still apply the presentation without transport', async t => {
  const x = browser(t); Object.defineProperty(x.window, 'localStorage', { configurable: true, get() { throw Error('synthetic blocked access'); } }); delete x.window.matchMedia;
  const module = await load('presentation.js'); module.installPresentation(); assert.equal(module.presentationPreferences().snapshot().persistence, 'memory'); assert.equal(module.applyPresentation().language, 'en');
  assert.equal(x.sources.length, 0); assert.equal(x.document.querySelector('.presentation-panel').lang, 'en');
});

test('actual presentation entry installs the independent preference boundary without app or help startup', async t => {
  const x = browser(t); await load('presentation-entry.js'); assert.ok(x.document.querySelector('.presentation-panel')); assert.equal(x.document.querySelector('#help-launcher'), null); assert.equal(x.sources.length, 0);
});
