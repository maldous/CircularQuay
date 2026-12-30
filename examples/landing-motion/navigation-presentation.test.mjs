import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { browser, publicHelpFetcher } from '../../web/coverage-dom-fixture.test.mjs';
import { documentation } from './explore-manifest.js';
import {
  exploreHomeMarkup, groupForDocument, navigationGroups, validateExploreNavigation,
  documentSourceHref, renderSnapshotProvenance,
} from './explore-navigation.js';

const header = readFileSync(new URL('./site-header.html', import.meta.url), 'utf8');
const explore = readFileSync(new URL('./explore.html', import.meta.url), 'utf8');
let page = 0;

function loadPageScript(name) {
  return import(`./${name}.js?navigation-presentation=${++page}`);
}

function visitExplore(view, hash) {
  view.location.hash = hash;
  view.event(view.window, 'hashchange');
}

test('Explore catalog validation distinguishes incomplete outlines from complete snapshots', () => {
  const documents = navigationGroups.flatMap(group => group.documents.map(id => ({ id })));
  const missing = documents.slice(0, -1);
  const unknown = [...missing, { id: 'unknown-archived-document' }];
  assert.doesNotThrow(() => validateExploreNavigation({ documents }));
  assert.throws(() => validateExploreNavigation({}), /^Error: Documentation manifest is empty\.$/);
  assert.throws(() => validateExploreNavigation({ documents: [] }), /^Error: Documentation manifest is empty\.$/);
  assert.throws(() => validateExploreNavigation({ documents: missing }), /^Error: Documentation navigation is incomplete\.$/);
  assert.throws(() => validateExploreNavigation({ documents: unknown }), /^Error: Documentation navigation is incomplete\.$/);
  const duplicate = [...missing, { id: documents[0].id }];
  assert.throws(() => validateExploreNavigation({ documents: duplicate }), /^Error: Documentation navigation is incomplete\.$/);
  assert.doesNotThrow(() => validateExploreNavigation({ documents: [...documents].reverse() }));
});

test('Explore snapshot provenance renders independent linked and local footers', t => {
  const { document, sources } = browser(t);
  const linked = {
    repository: 'https://preview.example.invalid/owned/reader.git/',
    repositoryBranch: 'release/linked-preview',
    sourceFreezeManifestSha256: '0123456789abcdef',
    snapshotDate: '2026-11-12',
  };
  const local = { snapshotSha: 'local-archive-version', snapshotDate: '2026-11-13' };
  const snapshot = catalog => {
    const page = document.createElement('div');
    page.innerHTML = explore;
    renderSnapshotProvenance(catalog, {
      rail: page.querySelector('#rail-revision'),
      revision: page.querySelector('#revision-stamp'),
      link: page.querySelector('#repository-link'),
    });
    return page;
  };
  const linkedPage = snapshot(linked);
  const localPage = snapshot(local);

  const link = linkedPage.querySelector('#repository-link');
  assert.equal(link.getAttribute('href'),
    'https://preview.example.invalid/owned/reader/tree/release%2Flinked-preview');
  assert.equal(link.getAttribute('rel'), 'noreferrer');
  assert.equal(link.querySelector('#revision-stamp').textContent,
    'Local working-tree snapshot 0123456789ab · 2026-11-12');
  assert.equal(documentSourceHref(linked, 'docs/architecture.md'),
    'https://preview.example.invalid/owned/reader/blob/release%2Flinked-preview/docs/architecture.md');
  const legacy = {
    repository: '/example/archived-preview/',
    branch: 'release/previous-preview',
    sourceBranch: 'release/fallback-preview',
  };
  assert.equal(documentSourceHref(legacy, 'docs/architecture.md'),
    'https://github.com/example/archived-preview/blob/release%2Fprevious-preview/docs/architecture.md');

  assert.equal(localPage.querySelector('#repository-link'), null);
  const localStamp = localPage.querySelector('.site-footer #revision-stamp');
  assert.equal(localStamp.closest('[href]'), null);
  assert.equal(localStamp.classList.contains('visually-hidden'), false);
  assert.equal(localStamp.textContent, 'Local working-tree snapshot local-archiv · 2026-11-13');
  assert.equal(localStamp.parentElement.textContent,
    'Repository source unavailable. Local working-tree snapshot local-archiv · 2026-11-13');
  assert.equal(localPage.querySelector('#rail-revision').textContent,
    'Local working-tree snapshot · 2026-11-13 · local-archiv');
  assert.equal(documentSourceHref(local, 'docs/architecture.md'), '');
  assert.deepEqual(sources, []);
});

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

for (const [label, versions, expected] of [
  ['snapshot SHA', { snapshotSha: 'legacy-sha', snapshotHash: 'older-hash', revision: 'older-rev' }, 'legacy-sha'],
  ['snapshot hash', { snapshotHash: 'legacy-hash', revision: 'older-rev' }, 'legacy-hash'],
  ['local snapshot', {}, 'local'],
]) {
  test(`the Explore revision labels display the ${label} fallback`, async t => {
    const view = browser(t, { html: explore, hash: '' });
    const fields = ['sourceFreezeManifestSha256', 'snapshotSha', 'snapshotHash', 'revision'];
    const original = fields.map(name => [name, Object.getOwnPropertyDescriptor(documentation, name)]);
    view.beforeRestore(() => {
      for (const [name, descriptor] of original) {
        if (descriptor) Object.defineProperty(documentation, name, descriptor);
        else delete documentation[name];
      }
    });
    for (const name of fields) delete documentation[name];
    Object.assign(documentation, versions);
    await loadPageScript('explore');

    const snapshotDate = documentation.snapshotDate;
    assert.equal(view.document.querySelector('#revision-stamp').textContent,
      `Local working-tree snapshot ${expected} · ${snapshotDate}`);
    assert.equal(view.document.querySelector('#rail-revision').textContent,
      `Local working-tree snapshot · ${snapshotDate} · ${expected}`);
  });
}

test('the Explore reader retains document display when a topic is empty or loses its attribution', async t => {
  const view = browser(t, { html: explore, hash: '#group=how-it-works' });
  const documentId = 'docs-architecture';
  const topic = groupForDocument(documentId);
  const alternate = groupForDocument('docs-verification');
  const primaryDocuments = topic.documents;
  const alternateDocuments = alternate.documents;
  topic.documents = [];
  alternate.documents = [...alternateDocuments, ...primaryDocuments];
  view.beforeRestore(() => {
    topic.documents = primaryDocuments;
    alternate.documents = alternateDocuments;
  });
  await loadPageScript('explore');

  const shell = view.document.querySelector('#main');
  const content = view.document.querySelector('#document-content');
  const status = view.document.querySelector('#document-status');
  const rail = view.document.querySelector('#document-list');
  const mobile = view.document.querySelector('#mobile-topic-link');
  assert.equal(shell.dataset.view, 'group');
  assert.equal(content.querySelector('h1').textContent, 'How it works');
  assert.equal(content.querySelectorAll('.group-documents a').length, 0);
  assert.match(rail.textContent, /No documents are available in this topic/);

  visitExplore(view, `#doc=${documentId}`);
  await view.until(() => status.hidden);
  assert.equal(mobile.textContent, 'Reference & evidence');
  assert.equal(mobile.href, '/explore#group=reference-and-evidence');
  assert.ok(rail.querySelector('[aria-current="page"]'));

  // An older outline can lose its association while a readable chapter remains.
  alternate.documents = alternate.documents.filter(id => id !== documentId);
  visitExplore(view, `#doc=${documentId}`);
  await view.until(() => status.hidden);
  assert.equal(shell.dataset.view, 'document');
  assert.equal(content.querySelector('h1').textContent, 'Architecture and trust boundaries');
  assert.equal(content.querySelector('.breadcrumbs a[href="/explore#group="]').textContent, 'Documentation');
  assert.equal(mobile.textContent, 'Topic');
  assert.equal(mobile.href, '/explore#group=');
  assert.match(rail.textContent, /No documents are available in this topic/);
  assert.deepEqual(view.sources, []);
});

test('the Explore reader recovers a stale chapter and follows a present fragment on the same reader', async t => {
  const view = browser(t, { html: explore, hash: '' });
  const item = documentation.documents.find(record => record.id === 'docs-architecture');
  const original = { repository: documentation.repository, parts: item.parts };
  documentation.repository = '/example/owned-preview/';
  view.beforeRestore(() => {
    documentation.repository = original.repository;
    item.parts = original.parts;
  });
  await loadPageScript('explore');
  assert.equal(view.document.querySelector('#repository-link').href,
    'https://github.com/example/owned-preview/tree/feature%2Finitial-implementation');

  const content = view.document.querySelector('#document-content');
  const status = view.document.querySelector('#document-status');
  const article = view.document.querySelector('#article');
  const provenance = () => content.querySelector('.document-provenance a').href;
  const source = 'https://github.com/example/owned-preview/blob/feature%2Finitial-implementation/docs/architecture.md';
  const fragment = 'distinct-authorities';

  documentation.repository = 'https://github.com/example/owned-preview.git/';
  item.parts = [{ ...original.parts[0], id: 'stale-chapter' }, ...original.parts.slice(1)];
  article.scrollTop = 45;
  visitExplore(view, '#doc=docs-architecture&part=stale-chapter&anchor=missing-heading');
  await view.until(() => status.hidden);
  await view.frame(1);
  assert.equal(content.querySelector('h1').textContent, item.title);
  assert.equal(article.scrollTop, 0);
  assert.equal(content.querySelector(`#${fragment}`).scrolledIntoView, undefined);
  assert.equal(provenance(), source);

  documentation.repository = 'example/owned-preview';
  item.parts = original.parts;
  visitExplore(view, `#doc=docs-architecture&part=part-1&anchor=${fragment}`);
  await view.until(() => status.hidden);
  await view.frame(2);
  const heading = content.querySelector('h1');
  assert.equal(heading.textContent, item.title);
  assert.equal(content.querySelector(`#${fragment}`).scrolledIntoView, true);
  assert.equal(view.document.activeElement, heading);
  assert.equal(status.dataset.state, '');
  assert.equal(provenance(), source);

  // A local chapter must not retain a previous snapshot's source attribution.
  delete documentation.repository;
  visitExplore(view, '#doc=docs-verification');
  await view.until(() => status.hidden);
  assert.equal(content.querySelector('h1').textContent, 'Testing and verification');
  assert.equal(content.querySelector('.document-provenance a'), null);
  assert.equal(content.querySelector('.document-provenance').textContent, 'Repository source unavailable for this snapshot.');
  assert.ok(content.querySelector('.part-navigation a'));

  documentation.repository = '/example/owned-preview/';
  visitExplore(view, '#doc=docs-architecture');
  await view.until(() => status.hidden);
  assert.equal(provenance(), source);
  assert.equal(content.querySelectorAll('.document-provenance').length, 1);
  assert.deepEqual(view.sources, []);
});

test('the Explore source link preserves an entity-shaped sequence in the repository path', async t => {
  const view = browser(t, { html: explore, hash: '#doc=docs-architecture' });
  const repository = documentation.repository;
  view.beforeRestore(() => { documentation.repository = repository; });
  const source = 'https://preview.example.invalid/owned/notes&amp;examples';
  documentation.repository = `${source}.git/`;
  await loadPageScript('explore');

  const { document } = view;
  await view.until(() => document.querySelector('#document-status').hidden);
  assert.equal(document.querySelector('#repository-link').getAttribute('href'), `${source}/tree/feature%2Finitial-implementation`);
  assert.equal(document.querySelector('.document-provenance a').getAttribute('href'),
    `${source}/blob/feature%2Finitial-implementation/docs/architecture.md`);
  assert.deepEqual(view.sources, []);
});

test('the Explore source link preserves an archived branch for absolute and owner-relative repositories', async t => {
  const view = browser(t, { html: explore, hash: '' });
  const repository = documentation.repository;
  const branch = Object.getOwnPropertyDescriptor(documentation, 'sourceBranch');
  view.beforeRestore(() => {
    documentation.repository = repository;
    if (branch) Object.defineProperty(documentation, 'sourceBranch', branch);
    else delete documentation.sourceBranch;
  });
  documentation.sourceBranch = 'release/offline-preview';
  documentation.repository = 'https://preview.example.invalid/owned/reader.git/';
  await loadPageScript('explore');

  const { document } = view;
  const status = document.querySelector('#document-status');
  const content = document.querySelector('#document-content');
  assert.equal(document.querySelector('#repository-link').getAttribute('href'),
    'https://preview.example.invalid/owned/reader/tree/release%2Foffline-preview');
  visitExplore(view, '#doc=docs-architecture');
  await view.until(() => status.hidden);
  const absolute = content.querySelector('.document-provenance a');
  assert.equal(absolute.getAttribute('href'),
    'https://preview.example.invalid/owned/reader/blob/release%2Foffline-preview/docs/architecture.md');
  assert.equal(absolute.getAttribute('rel'), 'noreferrer');

  documentation.repository = '/example/archived-preview/';
  visitExplore(view, '#doc=docs-verification');
  await view.until(() => status.hidden);
  assert.equal(content.querySelector('h1').textContent, 'Testing and verification');
  assert.equal(content.querySelector('.document-provenance a').getAttribute('href'),
    'https://github.com/example/archived-preview/blob/release%2Foffline-preview/docs/verification.md');
  assert.deepEqual(view.sources, []);
});

test('the Explore reader keeps local navigation when repository information is missing', async t => {
  const view = browser(t, { html: explore, hash: '#doc=docs-architecture' });
  const repository = Object.getOwnPropertyDescriptor(documentation, 'repository');
  view.beforeRestore(() => { Object.defineProperty(documentation, 'repository', repository); });
  delete documentation.repository;
  await loadPageScript('explore');

  const { document } = view;
  const status = document.querySelector('#document-status');
  const content = document.querySelector('#document-content');
  await view.until(() => status.hidden);
  assert.equal(content.querySelector('h1').textContent, 'Architecture and trust boundaries');
  assert.equal(content.querySelector('.document-provenance a')?.getAttribute('href'), undefined);
  assert.equal(content.querySelector('.document-provenance').textContent, 'Repository source unavailable for this snapshot.');
  assert.equal(document.querySelector('#repository-link'), null);
  const stamp = document.querySelector('.site-footer #revision-stamp');
  const expected = `Local working-tree snapshot ${documentation.sourceFreezeManifestSha256.slice(0, 12)} · ${documentation.snapshotDate}`;
  assert.equal(stamp?.textContent, expected);
  assert.equal(stamp.classList.contains('visually-hidden'), false);
  assert.equal(stamp.closest('[href]'), null);
  assert.equal(stamp.parentElement.textContent, `Repository source unavailable. ${expected}`);
  assert.match(document.querySelector('#rail-revision').textContent, /Local working-tree snapshot/);
  assert.equal(document.querySelector('#mobile-topic-link').href, '/explore#group=how-it-works');
  assert.match(content.querySelector('.part-navigation a').href, /^#doc=/);

  visitExplore(view, '');
  assert.equal(content.querySelector('h1').textContent, 'Explore CircularQuay');
  assert.equal(document.querySelector('.site-footer #revision-stamp'), stamp);
  assert.deepEqual(view.sources, []);
});

test('the Explore reader refuses an empty or incomplete documentation manifest', async t => {
  const view = browser(t, { html: explore, hash: '' });
  const documents = documentation.documents;
  const topic = groupForDocument('docs-architecture');
  const topicDocuments = topic.documents;
  view.beforeRestore(() => {
    documentation.documents = documents;
    topic.documents = topicDocuments;
  });

  documentation.documents = [];
  await assert.rejects(loadPageScript('explore'), /Documentation manifest is empty/);
  documentation.documents = documents;
  topic.documents = topicDocuments.map(id => id === 'docs-architecture' ? 'missing-doc' : id);
  await assert.rejects(loadPageScript('explore'), /Documentation navigation is incomplete/);
  assert.equal(view.document.querySelector('#main').dataset.view, undefined);
  assert.deepEqual(view.sources, []);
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

test('loading a bookmarked document fragment preserves keyboard focus until an in-view chapter change', async t => {
  const fragment = 'distinct-authorities';
  const view = browser(t, { html: explore, hash: `#doc=docs-architecture&part=part-1&anchor=${fragment}` });
  const skip = view.document.querySelector('.skip-link');
  const status = view.document.querySelector('#document-status');
  const content = view.document.querySelector('#document-content');
  skip.focus();
  await loadPageScript('explore');
  await view.until(() => status.hidden);
  await view.frame(1);

  assert.equal(content.querySelector('h1').textContent, 'Architecture and trust boundaries');
  assert.equal(content.querySelector(`#${fragment}`).scrolledIntoView, true);
  assert.equal(view.document.activeElement, skip);

  visitExplore(view, '#doc=docs-verification');
  await view.until(() => status.hidden);
  const heading = content.querySelector('h1');
  assert.equal(heading.textContent, 'Testing and verification');
  assert.equal(view.document.activeElement, heading);
  assert.equal(view.document.querySelector('#document-list [aria-current="page"]').textContent, heading.textContent);
  assert.deepEqual(view.sources, []);
});

test('landing wheel navigation yields to scrolled views, editable descendants, and trackpad zoom', async t => {
  const view = browser(t, { html: '<main id="blank"><div contenteditable="true"><span id="editable">Sample label</span></div></main>' });
  const navigations = [];
  view.location.assign = path => navigations.push(path);
  const scrollY = Object.getOwnPropertyDescriptor(globalThis, 'scrollY');
  view.beforeRestore(() => {
    if (scrollY) Object.defineProperty(globalThis, 'scrollY', scrollY);
    else delete globalThis.scrollY;
  });
  Object.defineProperty(globalThis, 'scrollY', { configurable: true, writable: true, value: 16 });
  await loadPageScript('landing-navigation');
  const background = view.document.querySelector('#blank');
  const editable = view.document.querySelector('#editable');
  const wheel = (target, deltaY, ctrlKey = false) => {
    const event = view.event(view.document, 'wheel', { target, deltaY, ctrlKey, defaultPrevented: false });
    assert.equal(event.defaultPrevented, false);
  };

  wheel(background, -90);
  globalThis.scrollY = 0;
  view.document.documentElement.scrollTop = 16;
  wheel(background, -90);
  assert.deepEqual(navigations, []);

  view.document.documentElement.scrollTop = 0;
  wheel(background, -50);
  wheel(editable, -90);
  wheel(background, -25);
  assert.deepEqual(navigations, []);
  wheel(background, -90, true);
  wheel(background, -50);
  assert.deepEqual(navigations, []);
  wheel(background, -23);
  assert.deepEqual(navigations, ['/explore']);
});

test('an already loaded account preview keeps the provider status blank on a language change', async t => {
  const x = browser(t, { html: [
    '<fieldset class="provider-grid" disabled></fieldset>',
    '<form id="account-form"><fieldset disabled><input id="email"><button id="account-submit"></button></fieldset></form>',
    '<p id="provider-status"></p><p id="account-status"></p>',
  ].join('') });
  x.document.readyState = 'complete';
  await loadPageScript('login');
  const email = x.document.querySelector('#email');
  assert.equal(email.getAttribute('aria-label'), 'Email address');
  x.document.documentElement.lang = 'ar';
  x.event(x.window, 'localechange');
  assert.match(email.getAttribute('aria-label'), /البريد/);
  assert.equal(x.document.querySelector('#provider-status').textContent, '');
});
