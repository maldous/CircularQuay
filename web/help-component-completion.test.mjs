import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { browser, Element, publicHelpFetcher } from './coverage-dom-fixture.test.mjs';
import { helpRelease } from './help-release.js';
import * as contract from './help-contract.js';
import { searchHelp, buildHelpPostings } from './help-search.js';

let sequence = 0;
const load = name => import(new URL(`${name}?owned-component=${++sequence}`, import.meta.url));
const click = (x, node) => x.event(node, 'click', { bubbles: true });
async function ready(x, root) { await x.until(() => /guides;/.test(root.querySelector('.help-status').textContent)); }

function watchDigest(t) {
  let complete = false;
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'digest', async (...args) => {
    const value = await digest(...args);
    complete = true;
    return value;
  });
  return () => complete;
}

test('real help component browses, locally searches, navigates, restores focus and disposes pending work', async t => {
  const x = browser(t); const requests = []; globalThis.fetch = publicHelpFetcher(requests);
  const { mountHelp, openHelp } = await load('help.js'); const root = x.document.querySelector('#app'); let closes = 0;
  const view = mountHelp(root, { close: () => closes++ }); await ready(x, root); view.focus();
  const input = root.querySelector('#help-query'); assert.equal(x.document.activeElement, input);
  const buttons = root.querySelectorAll('[data-topic]'); assert.ok(buttons.length > 10);
  x.event(input, 'keydown', { key: 'ArrowDown' }); assert.equal(x.document.activeElement, buttons[0]);
  for (const key of ['End', 'Home', 'ArrowUp', 'ArrowDown']) x.event(root.querySelector('.help-results'), 'keydown', { target: buttons[0], key });
  x.event(root.querySelector('.help-results'), 'keydown', { target: input, key: 'End' });
  x.event(root.querySelector('.help-results'), 'keydown', { target: buttons[0], key: 'Tab' });
  click(x, buttons[0]); await x.until(() => !!root.querySelector('.help-body'));
  assert.equal(x.document.activeElement, root.querySelector('.help-article')); assert.ok(root.querySelector('.help-page-link'));
  const privateQuery = 'OWNED_QUERY_NOT_SENT'; input.value = privateQuery; x.event(input, 'input'); await x.advance(100); await x.until(() => !!root.querySelector('[data-help-clear]'));
  assert.ok(requests.every(row => !row.path.includes(privateQuery))); click(x, root.querySelector('[data-help-clear]')); await ready(x, root);
  input.value = 'TypeScript'; x.event(input, 'keydown', { key: 'Enter' }); await x.until(() => /matching articles/.test(root.querySelector('.help-status').textContent));
  click(x, root.querySelector('[data-help-close]')); assert.equal(closes, 1);
  input.value = 'pending'; x.event(input, 'input'); view.dispose(); const before = root.innerHTML; await x.advance(500); assert.equal(root.innerHTML, before);
  const opener = x.document.createElement('button'); x.document.body.append(opener); opener.focus(); openHelp('start', opener);
  const dialog = x.document.querySelector('dialog.help-dialog'); assert.equal(dialog.open, true); await x.until(() => !!dialog.querySelector('.help-body'));
  openHelp('policy', opener); await x.until(() => /Policy/i.test(dialog.querySelector('.help-article').textContent));
  click(x, dialog.querySelector('[data-help-close]')); assert.equal(dialog.open, false); assert.equal(x.document.activeElement, opener);
  assert.equal(x.writes.length, 0);
});

test('catalog and article failures are retryable fixed UI states with no workspace mutation', async t => {
  const x = browser(t); const requests = []; let failCatalog = true, failArticle = true;
  globalThis.fetch = publicHelpFetcher(requests, { transform(bytes, path) { if ((failCatalog && path.includes('catalog-')) || (failArticle && path.includes('article-'))) return Buffer.from('INVALID'); return bytes; } });
  const { mountHelp } = await load('help.js'); const root = x.document.querySelector('#app'); const view = mountHelp(root);
  await x.until(() => !!root.querySelector('[data-help-reload]')); assert.equal(root.querySelector('.help-status').getAttribute('role'), 'alert');
  failCatalog = false; click(x, root.querySelector('[data-help-reload]')); await ready(x, root); click(x, root.querySelector('[data-topic]'));
  await x.until(() => !!root.querySelector('[data-help-retry]')); failArticle = false; click(x, root.querySelector('[data-help-retry]')); await x.until(() => !!root.querySelector('.help-body'));
  view.dispose(); assert.equal(x.sources.length, 0); assert.equal(x.writes.length, 0);
});

test('stale/disposed catalog, search and article results cannot replace a newer help view', async t => {
  const x = browser(t); const requests = []; let release; let blocked = true;
  const gate = new Promise(resolve => { release = resolve; });
  globalThis.fetch = publicHelpFetcher(requests, { before: path => blocked && path.includes('article-') ? gate : Promise.resolve() });
  const { mountHelp } = await load('help.js'); const root = x.document.querySelector('#app'); const view = mountHelp(root); await ready(x, root);
  const digestCompleted = watchDigest(t);
  click(x, root.querySelector('[data-topic]'));
  await x.until(() => requests.some(row => row.path.includes('article-')));
  view.dispose(); root.innerHTML = '<p>New independent page</p>'; blocked = false; release();
  await x.until(digestCompleted);
  assert.equal(root.textContent, 'New independent page');
  const abandoned = x.document.createElement('section'); x.document.body.append(abandoned); const next = mountHelp(abandoned, { topic: 'not-in-catalog', standalone: true }); await x.until(() => !!abandoned.querySelector('[data-help-retry]'));
  assert.equal(abandoned.querySelector('.help-page-link'), null); next.dispose();
});

test('shared Help loading keeps the standalone article and overlay links independent', async t => {
  const x = browser(t);
  const requests = [];
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  globalThis.fetch = publicHelpFetcher(requests, {
    before: path => path.includes('article-') ? hold : Promise.resolve(),
  });
  const { mountHelp } = await load('help.js');
  const page = x.document.querySelector('#app');
  const overlay = x.document.createElement('section');
  x.document.body.append(overlay);
  const standalone = mountHelp(page, { topic: 'policy', standalone: true });
  const embedded = mountHelp(overlay, { topic: 'policy' });
  try {
    await x.until(() => [page, overlay].every(root =>
      root.querySelector('.help-article').textContent.includes('Loading article')));
    await x.until(() => requests.some(row => row.path.includes('article-')));
    release();
    await x.until(() => [page, overlay].every(root => root.querySelector('.help-body')));
    assert.equal(requests.filter(row => row.path.includes('article-')).length, 1);
    assert.equal(page.querySelector('.help-page-link'), null);
    assert.equal(overlay.querySelector('.help-page-link').getAttribute('href'), '/help.html#policy');
    const original = page.querySelector('.help-article').innerHTML;
    click(x, overlay.querySelector('[data-topic="start"]'));
    await x.until(() => overlay.querySelector('.help-page-link')?.getAttribute('href') === '/help.html#start');
    assert.equal(page.querySelector('.help-article').innerHTML, original);
    assert.equal(x.document.activeElement, overlay.querySelector('.help-article'));
    assert.deepEqual(x.writes, []);
  } finally {
    release();
    standalone.dispose();
    embedded.dispose();
  }
});

test('a failed search index can be retried without sending the search text', async t => {
  const x = browser(t);
  const requests = [];
  let failIndex = true;
  globalThis.fetch = publicHelpFetcher(requests, {
    transform(bytes, path) {
      return failIndex && path.includes('/search-') ? Buffer.from('INVALID') : bytes;
    },
  });
  const { mountHelp } = await load('help.js');
  const root = x.document.querySelector('#app');
  const view = mountHelp(root);
  await ready(x, root);
  assert.equal(requests.some(row => row.path.includes('/search-')), false);

  const input = root.querySelector('#help-query');
  input.value = 'TypeScript';
  x.event(input, 'keydown', { key: 'Enter' });
  await x.until(() => !!root.querySelector('[data-help-reload]'));
  assert.equal(root.querySelector('.help-status').getAttribute('role'), 'alert');

  failIndex = false;
  click(x, root.querySelector('[data-help-reload]'));
  await x.until(() => /matching articles/.test(root.querySelector('.help-status').textContent));
  assert.ok(root.querySelector('[data-topic]'));
  assert.equal(requests.filter(row => row.path.includes('/search-')).length, 2);
  assert.ok(requests.every(row => !row.path.includes(input.value) && row.options.body === undefined));
  assert.deepEqual(x.writes, []);
  view.dispose();
});

test('a pending search cannot replace a newer browse view', async t => {
  const x = browser(t);
  const requests = [];
  let releaseIndex;
  const indexHold = new Promise(resolve => { releaseIndex = resolve; });
  globalThis.fetch = publicHelpFetcher(requests, {
    before: path => path.includes('/search-') ? indexHold : Promise.resolve(),
  });
  const { mountHelp } = await load('help.js');
  const root = x.document.querySelector('#app');
  const view = mountHelp(root);
  await ready(x, root);
  const input = root.querySelector('#help-query');
  input.focus();
  input.value = 'TypeScript';
  x.event(input, 'keydown', { key: 'Enter' });
  await x.until(() => requests.some(row => row.path.includes('/search-')));
  input.value = '';
  x.event(input, 'keydown', { key: 'Enter' });
  await ready(x, root);
  const browse = root.querySelector('.help-results').innerHTML;

  const digestCompleted = watchDigest(t);
  releaseIndex();
  await x.until(digestCompleted);
  assert.match(root.querySelector('.help-status').textContent, /guides;/);
  assert.equal(root.querySelector('.help-results').innerHTML, browse);
  assert.equal(x.document.activeElement, input);
  view.dispose();
});

test('an older verified article cannot replace a newer selection', async t => {
  const x = browser(t);
  const requests = [];
  let releaseArticle;
  const articleHold = new Promise(resolve => { releaseArticle = resolve; });
  let slowArticle;
  globalThis.fetch = publicHelpFetcher(requests, {
    before: path => path === slowArticle ? articleHold : Promise.resolve(),
  });
  const { mountHelp } = await load('help.js');
  const root = x.document.querySelector('#app');
  const view = mountHelp(root);
  await ready(x, root);
  const [first, second] = root.querySelectorAll('[data-topic]');
  const firstTitle = first.querySelector('strong').textContent;
  const secondTitle = second.querySelector('strong').textContent;
  assert.notEqual(firstTitle, secondTitle);
  const manifest = JSON.parse(await readFile(new URL('./help/generated/manifest.json', import.meta.url)));
  const catalog = JSON.parse(await readFile(new URL('.' + manifest.catalog.path, import.meta.url)));
  slowArticle = catalog.documents.find(item => item.id === first.dataset.topic).article.path;

  click(x, first);
  await x.until(() => requests.some(row => row.path === slowArticle));
  click(x, second);
  const article = root.querySelector('.help-article');
  await x.until(() => article.querySelector('h2')?.textContent === secondTitle);

  const digestCompleted = watchDigest(t);
  releaseArticle();
  await x.until(digestCompleted);
  assert.equal(article.querySelector('h2').textContent, secondTitle);
  assert.equal(first.getAttribute('aria-current'), null);
  assert.equal(second.getAttribute('aria-current'), 'page');
  assert.equal(x.document.activeElement, article);
  view.dispose();
});

test('actual launcher topic/schema keyboard routes use public assets only and retain a single launcher', async t => {
  const x = browser(t, { html: '<button id="trigger" data-help-topic="policy" data-help-schema="/sources/{id}">Context</button>', hash: '#/configuration' }); const requests = []; globalThis.fetch = publicHelpFetcher(requests);
  const launcher = await load('help-launcher.js'); launcher.installHelp(); launcher.installHelp(); assert.equal(x.document.querySelectorAll('#help-launcher').length, 1);
  for (const bad of [null, '', '/private key', '/sources/SECRET', '/a//b', '/a~1b']) assert.equal(await launcher.schemaHelpTopic(bad), null);
  assert.match(await launcher.schemaHelpTopic('/'), /^control-schema--[a-f0-9]{12}$/); assert.match(await launcher.schemaHelpTopic('/sources/{id}'), /^control-schema-sources-id-/);
  const trigger = x.document.querySelector('#trigger'); trigger.focus(); x.event(x.document, 'keydown', { key: 'F1' }); await x.until(() => !!x.document.querySelector('.help-dialog'));
  const dialog = x.document.querySelector('.help-dialog'); assert.equal(dialog.open, true); dialog.close(); trigger.click(); await x.drain(); assert.equal(dialog.open, true); dialog.close();
  x.document.querySelector('#help-launcher').click(); await x.drain(); assert.equal(dialog.open, true); assert.ok(requests.every(row => !row.path.includes('SECRET'))); dialog.close();
});

async function localHelpLauncher(t, html, { hash = '#/configuration', failFirstImport = false } = {}) {
  const x = browser(t, { html, hash });
  const requests = [];
  globalThis.fetch = publicHelpFetcher(requests);
  // The real viewer retains its dialog and opener. Give each document its own instance.
  const instance = ++sequence;
  const entry = new URL(`./help-launcher.js?owned-launcher=${instance}`, import.meta.url);
  const viewer = new URL(`./help.js?owned-viewer=${instance}`, import.meta.url);
  let attempts = 0;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry.href && specifier === './help.js') {
        attempts++;
        if (failFirstImport && attempts === 1) throw new Error('Synthetic module unavailable');
        return nextResolve(viewer.href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  x.beforeRestore(() => hooks.deregister());

  const { installHelp } = await import(entry.href);
  installHelp();
  return { x, requests, importCount: () => attempts };
}

async function checkHelpDestination(x, selector, action, topic) {
  const opener = x.document.querySelector(selector);
  opener.focus();
  if (action === 'F1') {
    const event = x.event(x.document, 'keydown', { key: 'F1' });
    assert.equal(event.defaultPrevented, true);
  } else {
    opener.click();
  }
  await x.until(() => !!x.document.querySelector('.help-dialog[open] .help-body'));
  const dialog = x.document.querySelector('.help-dialog');
  assert.equal(dialog.querySelector('.help-page-link').href, `/help.html#${topic}`);
  // Only guides appear in the initial browse list. F1 can open a schema article directly.
  if (!topic.startsWith('control-')) {
    const selected = dialog.querySelectorAll('[aria-current="page"]');
    assert.equal(selected.length, 1);
    assert.equal(selected[0].dataset.topic, topic);
    assert.equal(dialog.querySelector('.help-article h2').textContent, selected[0].querySelector('strong').textContent);
  }
  assert.equal(x.document.activeElement, dialog.querySelector('#help-query'));
  dialog.querySelector('[data-help-close]').click();
  assert.equal(dialog.open, false);
  assert.equal(x.document.activeElement, opener);
  assert.deepEqual(x.writes, []);
}

test('help topic fallback opens the start guide after navigating to an unknown page', async t => {
  const { x } = await localHelpLauncher(t);
  await checkHelpDestination(x, '#help-launcher', 'click', 'policy');
  x.location.hash = '#/unlisted';
  await checkHelpDestination(x, '#help-launcher', 'click', 'start');
});

test('help topic fallback keeps the explicit guide when F1 receives an invalid schema hint', async t => {
  const { x } = await localHelpLauncher(t, `
    <button id="field" data-help-topic="support" data-help-schema="/sources/{id}">Field</button>
    <button id="other" data-help-topic="support" data-help-schema="invalid hint">Other</button>`);
  await checkHelpDestination(x, '#field', 'F1', 'control-schema-sources-id-3c194d1c2858');
  await checkHelpDestination(x, '#other', 'F1', 'support');
});

test('help topic fallback uses the page guide when a clicked help topic is empty', async t => {
  const { x } = await localHelpLauncher(t, `
    <button id="support" data-help-topic="support">Support</button>
    <button id="page" data-help-topic="">Page help</button>`);
  await checkHelpDestination(x, '#support', 'click', 'support');
  await checkHelpDestination(x, '#page', 'click', 'policy');
});

test('help topic fallback uses the page guide for F1 on a field without a topic', async t => {
  const { x } = await localHelpLauncher(t, `
    <button id="support" data-help-topic="support">Support</button>
    <input id="draft" value="Keep this draft">`);
  await checkHelpDestination(x, '#support', 'F1', 'support');
  await checkHelpDestination(x, '#draft', 'F1', 'policy');
  assert.equal(x.document.querySelector('#draft').value, 'Keep this draft');
});

test('the local help launcher recovers from an unavailable module and restores focus', async t => {
  const { x, requests, importCount } = await localHelpLauncher(t,
    '<input id="draft" value="Keep this draft">', { hash: '#/landing', failFirstImport: true });
  const launcher = x.document.querySelector('#help-launcher');
  const status = x.document.querySelector('#help-launcher-status');
  const draft = x.document.querySelector('#draft');
  launcher.focus();
  launcher.click();
  await x.until(() => status.textContent.includes('Help could not load'));
  assert.equal(status.getAttribute('role'), 'status');
  assert.match(status.textContent, /Try Help & search again/);
  assert.equal(launcher.disabled, false);
  assert.equal(x.document.querySelector('.help-dialog'), null);
  assert.deepEqual(requests, []);

  launcher.click();
  await x.until(() => !!x.document.querySelector('.help-dialog .help-body'));
  const dialog = x.document.querySelector('.help-dialog');
  assert.equal(importCount(), 2);
  assert.equal(dialog.open, true);
  assert.equal(status.textContent, '');
  assert.equal(launcher.disabled, false);
  dialog.querySelector('[data-help-close]').click();
  assert.equal(dialog.open, false);
  assert.equal(x.document.activeElement, launcher);
  assert.equal(x.document.querySelector('#draft'), draft);
  assert.equal(draft.value, 'Keep this draft');
  assert.deepEqual(x.writes, []);
});

test('standalone help entry binds only validated topics and client-help adapter preserves static fetch options', async t => {
  const x = browser(t, { html: '<main id="help-page"></main>', hash: '#policy' }); const requests = []; globalThis.fetch = publicHelpFetcher(requests);
  const { topicFromHash } = await load('help-page.js');
  const root = x.document.querySelector('#help-page');
  await x.until(() => !!root.querySelector('.help-body'));
  assert.equal(root.lang, 'en');
  assert.equal(root.querySelector('.help-page-link'), null);
  for (const id of ['a', 'cli.config-1', 'a'.repeat(101)]) {
    assert.equal(topicFromHash('#' + id), id);
  }
  for (const hash of ['', '#', '#/policy', '#Start', '#a%20b', '#' + 'a'.repeat(102)]) {
    assert.equal(topicFromHash(hash), '');
  }
  const articleRequests = requests.filter(row => row.path.includes('/article-')).length;
  x.location.hash = '#/policy';
  x.document.body.innerHTML = '<main id="help-page"></main>';
  await load('help-page.js');
  const fallback = x.document.querySelector('#help-page');
  await ready(x, fallback);
  assert.equal(fallback.lang, 'en');
  assert.equal(fallback.querySelector('.help-article h2').textContent, 'Find a guide');
  assert.equal(fallback.querySelector('[aria-current]'), null);
  assert.equal(fallback.querySelector('[data-help-retry]'), null);
  assert.equal(requests.filter(row => row.path.includes('/article-')).length, articleRequests);
  assert.equal(x.document.activeElement, fallback.querySelector('#help-query'));
  const adapter = await import('../examples/landing-motion/client-help/help-catalog.js'); assert.equal(adapter.previewHelpAssetPath(new URL('https://preview.invalid/help/generated/manifest.json')), '/client-help/generated/manifest.json'); assert.equal(adapter.previewHelpAssetPath('/unrelated'), '/unrelated');
  const store = adapter.createPreviewHelpStore(publicHelpFetcher(requests)); assert.ok((await store.catalog()).documents.length > 0); assert.ok(requests.some(row => row.path.startsWith('/client-help/'))); assert.ok(requests.every(row => row.options.credentials === 'same-origin'));
});

test('unterminated code fences retain escaped plain text and keyboard access', async t => {
  browser(t);
  const { helpMarkdown } = await load('help.js');
  assert.equal(helpMarkdown('Example\r\n```js\r\n<script> & "data"'),
    '<p>Example</p><pre tabindex="0"><code>&lt;script&gt; &amp; &quot;data&quot;</code></pre>');
});

test('closing a Help code fence restores normal prose and the next code block remains inert', async t => {
  browser(t);
  const { helpMarkdown } = await load('help.js');
  const source = ['```text', '**<first>**', '```', '', '**Between examples**', '',
    '```text', '<second>&', '```', '', 'After the examples.'].join('\n');
  assert.equal(helpMarkdown(source),
    '<pre tabindex="0"><code>**&lt;first&gt;**</code></pre><p><strong>Between examples</strong></p>' +
    '<pre tabindex="0"><code>&lt;second&gt;&amp;</code></pre><p>After the examples.</p>');
});

test('a truncated sample cannot leave the next Help article in code mode', async t => {
  browser(t);
  const { helpMarkdown } = await load('help.js');
  const fence = '`'.repeat(3);
  const marker = '<pre tabindex="0"><code>';
  const example = [fence, 'a & b', fence, 'Read **this** next.'].join('\n');
  const truncated = [fence, 'a & b', fence, fence, '<unfinished>'].join('\n');
  assert.equal(helpMarkdown(truncated),
    marker + 'a &amp; b</code></pre>' + marker + '&lt;unfinished&gt;</code></pre>');
  assert.equal(helpMarkdown(example), marker + 'a &amp; b</code></pre><p>Read <strong>this</strong> next.</p>');
  assert.equal(helpMarkdown('## Overview'), '<h3>Overview</h3>');
});

test('remaining closed help contract discriminants reject malformed bounded records rather than accept inferred metadata', async () => {
  const manifest = JSON.parse(await readFile(new URL('./help/generated/manifest.json', import.meta.url)));
  const read = async descriptor => JSON.parse(await readFile(new URL('.' + descriptor.path, import.meta.url)));
  const catalog = await read(manifest.catalog); const postings = await read(manifest.search); const item = catalog.documents[0]; const article = await read(item.article);
  const clone = value => structuredClone(value);
  for (const value of [null, [], {}, { ...manifest, unexpected: 1 }, { ...manifest, contentVersion: 'bad' }, { ...manifest, authoringSchemaSha256: '0'.repeat(64) }]) assert.throws(() => contract.validateHelpManifest(value));
  for (const edit of [x => { x.documents = []; }, x => { x.documents[0].audiences = [null]; }, x => { x.documents[0].article.path = x.documents[1].article.path; }, x => { x.documents[0].summary = ''; }]) { const value = clone(catalog); edit(value); assert.throws(() => contract.validateHelpCatalog(value, manifest.contentVersion)); }
  for (const edit of [x => { x.documentIds = ['wrong']; }, x => { x.postings = []; }, x => { x.postings = { '!': [] }; }, x => { x.postings = { valid: [[0]] }; }, x => { x.postings = { valid: [[0, 1], [0, 2]] }; }, x => { x.postings = { valid: [[0, Infinity]] }; }]) { const value = clone(postings); edit(value); assert.throws(() => contract.validateHelpPostings(value, manifest.contentVersion, catalog.documents)); }
  for (const edit of [x => { x.bodyMarkdown = ''; }, x => { x.canonicalRefs = [{ repoPath: '../private', revision: 'a'.repeat(40), sha256: 'a'.repeat(64) }]; }, x => { x.canonicalRefs = [{ repoPath: '/private', revision: 'a'.repeat(40), sha256: 'a'.repeat(64) }]; }, x => { x.canonicalRefs = [{ repoPath: 'safe', revision: 'x', sha256: 'bad' }]; }]) { const value = clone(article); edit(value); assert.throws(() => contract.validateHelpArticle(value, manifest.contentVersion, item.id)); }
  assert.throws(() => contract.validateHelpManifest({ ...manifest, catalog: manifest.search, search: manifest.catalog }),
    /unavailable or incompatible/);
  const mismatchedArticle = clone(catalog);
  [mismatchedArticle.documents[0].article, mismatchedArticle.documents[1].article] =
    [mismatchedArticle.documents[1].article, mismatchedArticle.documents[0].article];
  assert.throws(() => contract.validateHelpCatalog(mismatchedArticle, manifest.contentVersion),
    /unavailable or incompatible/);
  assert.equal(manifest.contentVersion, helpRelease.contentVersion);
});

test('the manifest validator refuses a generated release with an inconsistent source pin', async () => {
  const manifest = JSON.parse(await readFile(new URL('./help/generated/manifest.json', import.meta.url)));
  assert.equal(contract.validateHelpManifest(manifest), manifest);
  const entry = new URL(`./help-contract.js?owned-mismatched-release=${++sequence}`, import.meta.url);
  const release = JSON.stringify({ ...helpRelease, sourceSha256: '0'.repeat(64) });
  const fixture = 'data:text/javascript,' + encodeURIComponent(`export const helpRelease = Object.freeze(${release});`);
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry.href && specifier === './help-release.js') {
        return nextResolve(fixture, context);
      }
      return nextResolve(specifier, context);
    },
  });
  let rejectedRelease;
  try {
    rejectedRelease = await import(entry.href);
  } finally {
    hook.deregister();
  }
  assert.throws(() => rejectedRelease.validateHelpManifest(manifest), /unavailable or incompatible/);
});

test('the postings validator enforces its aggregate entry limit across individually valid terms', () => {
  const contentVersion = helpRelease.contentVersion;
  const documents = Array.from({ length: 1000 }, (_, index) => ({ id: `guide-${index}` }));
  const documentIds = documents.map(document => document.id);
  // Share the immutable-by-convention fixture rows across terms to keep the
  // direct in-memory contract test small. Each term still contains 1000 entries.
  const entries = documents.map((_, index) => [index, 1]);
  const postings = Object.fromEntries(documents.map((_, index) => [`term${index}`, entries]));
  const atLimit = { contentVersion, documentIds, postings };
  assert.equal(contract.validateHelpPostings(atLimit, contentVersion, documents), atLimit);
  const beyondLimit = { ...atLimit, postings: { ...postings, overflow: [[0, 1]] } };
  assert.throws(() => contract.validateHelpPostings(beyondLimit, contentVersion, documents),
    /unavailable or incompatible/);
});

test('postings fallback fields, exact/prefix intersections and result caps retain deterministic public ranking', () => {
  const base = { title: 'Owned alpha', summary: '', keywords: [], audiences: [], bodyMarkdown: '' };
  const postings = buildHelpPostings(new Map([[0, base], [1, { ...base, controlFamilies: ['alpha'], title: 'beta' }]]));
  assert.equal(searchHelp(postings, 'alpha', 0).length, 1); assert.equal(searchHelp(postings, 'al').length, 2); assert.deepEqual(searchHelp(postings, 'unknown alpha'), []); assert.deepEqual(searchHelp(postings, '!!!'), []);
  assert.equal(searchHelp(postings, 'alpha', 1000).length, 2); assert.deepEqual(searchHelp({ alpha: [[0, 1]], alphabet: [[0, 5], [1, 1]] }, 'alph').map(row => row.document), [0, 1]);
});

test('payload transport grammar refuses null bodies, failed HTTP, misleading lengths and malformed evidence without a descriptor', async t => {
  browser(t); const response = (body, headers = {}, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'application/json', ...headers } });
  assert.deepEqual(await contract.readHelpJson(response('{}')), {});
  for (const res of [response(null), response('{}', {}, 404), response('{}', { 'Content-Length': 'NaN' }), response('{}', { 'Content-Length': '4194305' }), response('{}', { 'Content-Type': '' }), response('{')]) await assert.rejects(contract.readHelpJson(res), /unavailable or incompatible/);
  await assert.rejects(contract.readHelpJson(response('{}'), { bytes: 3, sha256: '0'.repeat(64) }), /unavailable or incompatible/);
  for (const value of [null, [], { path: '/help/generated/article-a-' + '0'.repeat(64) + '.json', sha256: '0'.repeat(64), bytes: 0 }, { path: '/help/generated/catalog-' + '0'.repeat(64) + '.json', sha256: '0'.repeat(64), bytes: Number.MAX_SAFE_INTEGER }]) assert.throws(() => contract.validateHelpAsset(value));
});

test('an oversized help stream retains the validation failure even when cancellation rejects', async () => {
  let cancelCalls = 0;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([123, 125, 10])); },
    cancel() { cancelCalls++; throw new Error('owned cancellation failure'); },
  });
  const response = new Response(stream, { headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(contract.readHelpJson(response, { bytes: 2, sha256: '0'.repeat(64) }),
    /unavailable or incompatible/);
  assert.equal(cancelCalls, 1);
  assert.equal(stream.locked, false);
});

test('an unexpected initial search setup failure reports the fixed error state without retaining workspace data', async t => {
  const x = browser(t); const original = Element.prototype.setAttribute; let failOnce = true; const logged = [];
  t.mock.method(Element.prototype, 'setAttribute', function(key, value) {
    if (failOnce && key === 'role' && value === 'status' && this.classList.contains('help-status') && this.parentNode) { failOnce = false; throw Error('owned initial status failure'); }
    return original.call(this, key, value);
  });
  t.mock.method(console, 'error', (...args) => logged.push(args));
  globalThis.fetch = publicHelpFetcher([]);
  const { mountHelp } = await load('help.js'); const root = x.document.querySelector('#app'); const view = mountHelp(root);
  await x.until(() => root.querySelector('.help-status').getAttribute('role') === 'alert');
  assert.match(root.querySelector('.help-status').textContent, /could not load/); assert.equal(logged.length, 1); assert.equal(x.writes.length, 0);
  view.dispose();
});

test('owned complementary Help handles F1 without focus and on a nested schema control', async t => {
  const { x, requests, importCount } = await localHelpLauncher(t, `
    <main>Configuration preview<label data-help-schema="/sources/{id}">Source label
      <input id="nested-field" value="Retained local label">
    </label></main>`);
  x.document.activeElement = null;
  assert.equal(x.event(x.document, 'keydown', { key: 'F1' }).defaultPrevented, true);
  await x.until(() => !!x.document.querySelector('.help-dialog[open] .help-body'));
  const dialog = x.document.querySelector('.help-dialog');
  assert.equal(dialog.querySelector('.help-page-link').href, '/help.html#policy');
  assert.equal(x.document.activeElement, dialog.querySelector('#help-query'));
  const before = dialog.querySelector('.help-article').innerHTML;
  assert.notEqual(x.event(x.document, 'keydown', { key: 'F1' }).defaultPrevented, true);
  assert.equal(dialog.querySelector('.help-article').innerHTML, before);
  assert.equal(importCount(), 1);
  dialog.querySelector('[data-help-close]').click();
  assert.equal(dialog.open, false);
  await checkHelpDestination(x, '#nested-field', 'F1', 'control-schema-sources-id-3c194d1c2858');
  assert.equal(x.document.querySelector('#nested-field').value, 'Retained local label');
  assert.equal(importCount(), 1);
  assert.deepEqual(x.writes, []);
  assert.ok(requests.every(row => row.path.startsWith('/help/generated/') || row.path === '/local/policy-schema.json'));
});

test('owned complementary Help leaves the disposed view untouched when a started search settles', async t => {
  const x = browser(t);
  const requests = [];
  let release;
  const index = new Promise(resolve => { release = resolve; });
  globalThis.fetch = publicHelpFetcher(requests, { before: path => path.includes('/search-') ? index : Promise.resolve() });
  const { mountHelp } = await load('help.js');
  const root = x.document.querySelector('#app');
  const view = mountHelp(root);
  x.beforeRestore(() => { view.dispose(); release(); });
  await ready(x, root);
  const status = root.querySelector('.help-status');
  const results = root.querySelector('.help-results');
  const input = root.querySelector('#help-query');
  input.value = 'TypeScript';
  x.event(input, 'keydown', { key: 'Enter' });
  await x.until(() => requests.some(row => row.path.includes('/search-')));
  assert.equal(status.textContent, 'Searching locally…');
  const retained = results.innerHTML;
  view.dispose();
  root.innerHTML = '<main>Current preview</main>';

  const digestCompleted = watchDigest(t);
  release();
  await x.until(digestCompleted);
  assert.equal(results.innerHTML, retained);
  assert.equal(status.textContent, 'Searching locally…');
  assert.equal(root.textContent, 'Current preview');
  assert.deepEqual(x.writes, []);
});

test('owned complementary Help rejects a well-formed article descriptor in the search role', async () => {
  const read = async uri => JSON.parse(await readFile(new URL(uri, import.meta.url)));
  const manifest = await read('./help/generated/manifest.json');
  const catalog = await read('.' + manifest.catalog.path);
  const article = catalog.documents[0].article;
  assert.equal(contract.validateHelpManifest(manifest), manifest);
  assert.equal(contract.validateHelpAsset(article), article);
  assert.throws(() => contract.validateHelpManifest({ ...manifest, search: article }), /unavailable or incompatible/);
  assert.equal(contract.validateHelpManifest(manifest), manifest);
});
