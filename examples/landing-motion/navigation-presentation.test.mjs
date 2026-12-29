import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { browser, publicHelpFetcher } from '../../web/coverage-dom-fixture.test.mjs';
import { documentation } from './explore-manifest.js';
import { exploreHomeMarkup, groupForDocument } from './explore-navigation.js';

const header = readFileSync(new URL('./site-header.html', import.meta.url), 'utf8');
const explore = readFileSync(new URL('./explore.html', import.meta.url), 'utf8');
let page = 0;

function loadPageScript(name) {
  return import(`./${name}.js?navigation-presentation=${++page}`);
}

test('landing links open featured chapters and the full Explore menu opens topic overviews', async t => {
  const view = browser(t, { html: '<section data-explore-menu></section><div id="topics"></div>' });
  const compact = view.document.querySelector('[data-explore-menu]');
  const full = view.document.querySelector('#topics');
  await loadPageScript('landing-explore');
  full.innerHTML = exploreHomeMarkup();

  assert.equal(compact.querySelector('.explore-topic-menu.is-compact').children.length, 6);
  assert.equal(full.querySelector('nav').getAttribute('aria-label'), 'Explore topics');
  assert.deepEqual(compact.querySelectorAll('a strong').map(title => title.textContent),
    full.querySelectorAll('a strong').map(title => title.textContent));
  assert.equal(compact.querySelector('a').href, '/explore#doc=readme&part=part-1');
  assert.equal(full.querySelector('a').href, '/explore#group=how-it-works');
  assert.equal(compact.querySelector('.topic-description-short').getAttribute('aria-hidden'), 'true');
  assert.equal(groupForDocument('readme').id, 'how-it-works');
  assert.equal(groupForDocument('missing-doc'), null);

  compact.remove();
  await loadPageScript('landing-explore');
  assert.equal(full.querySelectorAll('a').length, 6);
});

test('the Explore reader keeps the latest topic and recovers a missing chapter with focus', async t => {
  const view = browser(t, { html: explore, hash: '' });
  await loadPageScript('explore');
  const shell = view.document.querySelector('#main');
  const content = view.document.querySelector('#document-content');
  const status = view.document.querySelector('#document-status');
  function visit(hash) {
    view.location.hash = hash;
    view.event(view.window, 'hashchange');
  }

  visit('#doc=docs-architecture');
  assert.equal(status.textContent, 'Loading documentation…');
  visit('#group=how-it-works');
  await import('./explore-content/docs-architecture.js');
  await view.drain();
  assert.equal(shell.dataset.view, 'group');
  assert.equal(content.querySelector('h1').textContent, 'How it works');
  assert.equal(status.hidden, true);

  visit('#doc=docs-architecture&part=missing-chapter');
  await view.until(() => status.hidden);
  const heading = content.querySelector('h1');
  const recovery = content.querySelector('.document-recovery');
  assert.equal(shell.dataset.view, 'document');
  assert.equal(heading.textContent, 'Architecture and trust boundaries');
  assert.equal(view.document.activeElement, heading);
  assert.equal(recovery.getAttribute('role'), 'status');
  assert.match(recovery.textContent, /nearest available document/);
  assert.equal(view.document.querySelector('#document-list [aria-current="page"]').textContent, heading.textContent);
  assert.equal(view.document.querySelector('#mobile-topic-link').href, '/explore#group=how-it-works');
  assert.deepEqual(view.sources, []);
});

test('a rejected Explore document cannot replace a newer topic or reader status', async t => {
  const view = browser(t, { html: explore, hash: '' });
  const unavailable = documentation.documents.find(item => item.id === 'docs-product-guide');
  const savedModule = unavailable.module;
  const fallbackModule = './explore-content/docs-architecture.js';
  unavailable.module = fallbackModule;
  view.beforeRestore(() => { unavailable.module = savedModule; });
  await loadPageScript('explore');
  const shell = view.document.querySelector('#main');
  const status = view.document.querySelector('#document-status');
  const content = view.document.querySelector('#document-content');
  function visit(hash) {
    view.location.hash = hash;
    view.event(view.window, 'hashchange');
  }

  visit('#doc=docs-product-guide');
  assert.equal(status.textContent, 'Loading documentation…');
  visit('#group=how-it-works');
  await import(fallbackModule);
  await view.drain();
  assert.equal(shell.dataset.view, 'group');
  assert.equal(content.querySelector('h1').textContent, 'How it works');
  assert.equal(status.hidden, true);
  assert.equal(status.dataset.state, '');

  visit('#doc=docs-product-guide');
  visit('#doc=docs-architecture');
  await view.until(() => status.hidden);
  const heading = content.querySelector('h1');
  assert.equal(heading.textContent, 'Architecture and trust boundaries');
  assert.equal(view.document.activeElement, heading);
  assert.equal(status.dataset.state, '');
  assert.ok(view.document.querySelector('#contents-list a'));

  visit('#doc=docs-product-guide');
  await view.until(() => status.dataset.state === 'error');
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /Choose another document or return to the topic overview/);
  assert.equal(view.document.querySelector('#contents-list a'), null);
});

test('a revision-only Explore snapshot labels an engineering record without a section summary', async t => {
  const view = browser(t, { html: explore, hash: '#group=reference-and-evidence' });
  const record = documentation.documents.find(item => item.id === 'docs-verification');
  const { sourceFreezeManifestSha256, revision } = documentation;
  const savedParts = record.parts;
  documentation.sourceFreezeManifestSha256 = undefined;
  documentation.revision = 'synthetic-archive-revision';
  record.parts = savedParts.map(({ id, title }) => ({ id, title }));
  view.beforeRestore(() => {
    Object.assign(documentation, { sourceFreezeManifestSha256, revision });
    record.parts = savedParts;
  });
  await loadPageScript('explore');

  const content = view.document.querySelector('#document-content');
  const card = content.querySelector('a[href="#doc=docs-verification&part=part-1"]');
  assert.equal(card.querySelector('strong').textContent, record.title);
  assert.equal(card.querySelector('span').textContent, 'Revision-specific engineering record');
  assert.match(view.document.querySelector('#revision-stamp').textContent, /synthetic-ar/);
  assert.match(view.document.querySelector('#rail-revision').textContent, /synthetic-ar/);

  // The archived outline may omit headings while the readable module retains them.
  record.parts = savedParts;
  view.location.hash = '#doc=docs-verification&part=part-1';
  view.event(view.window, 'hashchange');
  await view.until(() => view.document.querySelector('#document-status').hidden);
  assert.equal(content.querySelector('.record-note a').href, '/explore#doc=docs-sdks&part=part-1');
});

test('partial header pages leave unavailable controls alone and preserve English fallback', async t => {
  const view = browser(t, { html: '<main><p data-i18n="explore">Initial label</p><p data-i18n="local-only">Local label</p></main>',
    stored: { 'circularquay-motion-language': 'unsupported-locale' } });
  const applied = [];
  view.window.addEventListener('localechange', event => applied.push(event.detail.locale));
  view.document.readyState = 'loading';
  await loadPageScript('locale');
  await loadPageScript('header-search');
  assert.deepEqual(applied, []);
  view.event(view.document, 'DOMContentLoaded');
  view.event(view.document, 'DOMContentLoaded');
  assert.deepEqual(applied, ['en']);
  assert.equal(view.document.documentElement.lang, 'en');
  assert.equal(view.document.documentElement.dir, 'ltr');
  assert.equal(view.document.querySelector('[data-i18n="explore"]').textContent, 'Explore');
  assert.equal(view.document.querySelector('[data-i18n="local-only"]').textContent, 'Local label');
  assert.deepEqual(view.writes, []);
});

test('locale changes update visible preview feedback, while hidden feedback stays untouched', async t => {
  const view = browser(t, { html: `${header}<p id="login-status">Preview feedback</p>`, blockedStorage: true });
  const select = view.document.querySelector('#language');
  const status = view.document.querySelector('#login-status');
  const flag = view.document.querySelector('.language-flag');
  const applied = [];
  view.window.addEventListener('localechange', event => applied.push(event.detail.locale));
  await loadPageScript('locale');
  assert.equal(select.getAttribute('aria-label'), 'Language');
  assert.equal(new URL(flag.src).pathname, '/assets/flag-en.svg');
  assert.match(status.textContent, /local design preview/);

  select.value = 'ar';
  view.event(select, 'change');
  assert.equal(view.document.documentElement.dir, 'rtl');
  assert.equal(select.getAttribute('aria-label'), 'اللغة');
  assert.equal(new URL(flag.src).pathname, '/assets/flag-ar.svg');
  assert.match(status.textContent, /معاينة/);
  const priorFeedback = status.textContent;
  status.hidden = true;

  select.value = 'unsupported-locale';
  view.event(select, 'change');
  assert.equal(select.value, 'en');
  assert.equal(view.document.documentElement.dir, 'ltr');
  assert.equal(status.hidden, true);
  assert.equal(status.textContent, priorFeedback);
  assert.deepEqual(applied, ['en', 'ar', 'en']);
  assert.deepEqual(view.writes, []);
});

test('Escape cancels a pending search and a fresh keyboard selection opens one document', async t => {
  const view = browser(t, { html: header });
  const resume = Promise.withResolvers();
  const requests = [];
  view.beforeRestore(async () => {
    resume.resolve();
    await view.drain();
  });
  globalThis.fetch = publicHelpFetcher(requests, { before: () => resume.promise });
  await loadPageScript('header-search');
  await loadPageScript('header-search');
  const input = view.document.querySelector('#site-search');
  const list = view.document.querySelector('#site-search-results');
  const status = view.document.querySelector('#site-search-status');
  const navigations = [];
  Object.defineProperty(view.location, 'href', { set: href => navigations.push(href) });
  const press = (key, shiftKey = false) => view.event(input, 'keydown', { key, shiftKey });

  input.focus();
  input.value = 'TypeScript';
  press('Enter');
  await view.until(() => requests.length > 0);
  assert.equal(status.textContent, 'Searching locally…');
  assert.equal(press('Escape').defaultPrevented, true);
  resume.resolve();
  await view.drain();
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  assert.equal(status.textContent, '');
  assert.deepEqual(navigations, []);

  input.value = 'Architecture';
  press('ArrowDown');
  await view.until(() => [...list.children].some(row => row.textContent.includes('Architecture and trust boundaries')));
  const index = [...list.children].findIndex(row => row.querySelector('strong').textContent === 'Architecture and trust boundaries');
  assert.notEqual(index, -1);
  for (let step = 0; step < index; ++step) press('ArrowDown');
  assert.equal(list.children[index].getAttribute('aria-selected'), 'true');
  assert.equal(input.getAttribute('aria-activedescendant'), list.children[index].id);
  assert.equal(view.document.activeElement, input);
  assert.equal(press('Tab', true).defaultPrevented, undefined);
  assert.equal(input.value, 'Architecture');
  assert.equal(press('Tab').defaultPrevented, true);
  assert.equal(input.value, 'Architecture and trust boundaries');
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  press('Enter');
  assert.deepEqual(navigations, ['/explore#doc=docs-architecture&part=part-1']);
  assert.ok(requests.length > 0);
  assert.ok(requests.every(({ path, options }) => !/TypeScript|Architecture/.test(path) && options.body === undefined));
});

test('standalone navigation and search helpers import without a browser document', async () => {
  assert.equal(typeof globalThis.document, 'undefined');
  const { isAtDocumentTop, isIgnoredGestureTarget } = await loadPageScript('landing-navigation');
  const { documentationSuggestions } = await loadPageScript('header-search');
  assert.equal(isAtDocumentTop(), true);
  assert.equal(isIgnoredGestureTarget({}), false);
  assert.equal(documentationSuggestions('Architecture').some(item => item.id === 'docs-architecture'), true);
});

test('a touch that starts at the top cannot redirect after the reader scrolls away', async t => {
  const view = browser(t);
  const navigations = [];
  view.location.assign = path => navigations.push(path);
  await loadPageScript('landing-navigation');
  const target = view.document.querySelector('#app');
  const start = () => view.event(view.document, 'touchstart', { target, touches: [{ clientX: 10, clientY: 90 }] });
  const end = () => view.event(view.document, 'touchend', { target, changedTouches: [{ clientX: 10, clientY: 10 }] });
  start();
  view.document.documentElement.scrollTop = 15;
  end();
  assert.deepEqual(navigations, []);

  view.document.documentElement.scrollTop = 0;
  start();
  end();
  view.event(view.document, 'wheel', { target, deltaY: -90, deltaX: 0 });
  assert.deepEqual(navigations, ['/explore']);
});
