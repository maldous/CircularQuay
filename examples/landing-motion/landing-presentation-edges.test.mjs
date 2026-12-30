import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { browser, publicHelpFetcher } from '../../web/coverage-dom-fixture.test.mjs';
import { createGestureController, isAtDocumentTop, isIgnoredGestureTarget } from './landing-navigation.js';

const header = readFileSync(new URL('./site-header.html', import.meta.url), 'utf8');

test('a header keeps its keyboard affordances through a cancelled search, retry, and completion', async t => {
  const view = browser(t, { html: header + '<button id="outside">Outside</button>' });
  const form = view.document.querySelector('form.header-search');
  const input = view.document.querySelector('#site-search');
  const grid = view.document.querySelector('#site-search-results');
  const status = view.document.querySelector('#site-search-status');
  const requests = [];
  const blocked = Promise.withResolvers();
  view.beforeRestore(async () => { blocked.resolve(); await view.drain(); });
  let unavailable = true;
  globalThis.fetch = publicHelpFetcher(requests, { before: async () => {
    if (unavailable) {
      await blocked.promise;
      throw new Error('Owned temporarily unavailable catalog');
    }
  } });
  await import('./header-search.js?presentation-retry');
  const key = (value, shiftKey = false) => view.event(input, 'keydown', { key: value, shiftKey });
  const type = value => {
    input.value = value;
    view.event(input, 'input');
  };

  type(' ');
  key('ArrowDown');
  assert.equal(status.textContent, '');
  assert.deepEqual(requests, []);

  type('Architecture');
  key('ArrowDown');
  await view.until(() => requests.length === 1);
  assert.equal(status.textContent, 'Searching locally…');
  key('Escape');
  type('TypeScript');
  key('ArrowUp');
  blocked.resolve();
  await view.until(() => status.textContent.startsWith('Search is unavailable'));
  assert.equal(input.value, 'TypeScript');
  assert.equal(grid.hidden, true);
  assert.equal(input.getAttribute('aria-expanded'), 'false');

  unavailable = false;
  key('ArrowDown');
  await view.until(() => status.textContent.endsWith('suggestions available.'));
  assert.ok(grid.children.length > 1);
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  key('ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), grid.children[1].id);
  assert.equal(grid.children[1].getAttribute('aria-selected'), 'true');

  const submit = form.querySelector('button[type="submit"]');
  submit.focus();
  view.event(input, 'focusout', { bubbles: true });
  await view.advance(0);
  assert.equal(input.getAttribute('aria-activedescendant'), grid.children[1].id);

  input.focus();
  assert.equal(key('Tab', true).defaultPrevented, undefined);
  assert.equal(input.value, 'TypeScript');
  assert.equal(key('Tab').defaultPrevented, true);
  assert.equal(input.value, grid.children[1].querySelector('strong').textContent);
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  assert.equal(view.location.href, '');
  assert.ok(requests.every(({ path }) => !path.includes('TypeScript') && !path.includes('Architecture')));
});

test('a static header mounts once and retains an empty state for a search with no matches', async t => {
  const { mountHeaderSearch } = await import('./header-search.js?presentation-remount');
  const view = browser(t, { html: '<main id="before">Notes</main>' + header });
  const form = view.document.querySelector('form.header-search');
  const input = view.document.querySelector('#site-search');
  const field = input.parentNode;
  input.remove();
  mountHeaderSearch();
  assert.equal(form.dataset.searchReady, undefined);
  assert.equal(input.disabled, true);
  assert.equal(view.document.querySelector('#before').textContent, 'Notes');

  field.prepend(input);
  const grid = view.document.querySelector('#site-search-results');
  const status = view.document.querySelector('#site-search-status');
  const requests = [];
  globalThis.fetch = publicHelpFetcher(requests);
  mountHeaderSearch();
  assert.equal(form.dataset.searchReady, 'true');
  assert.equal(input.disabled, false);
  assert.equal(form.querySelector('button[type="submit"]').disabled, false);

  const search = async (query, expected) => {
    input.value = query;
    view.event(input, 'input');
    assert.equal(view.timers.size, 1);
    mountHeaderSearch();
    assert.equal(view.timers.size, 1);
    await view.advance(100);
    await view.until(() => expected.test(status.textContent));
  };
  await search('TypeScript', /suggestions available\.$/);
  const initial = grid.children[0].querySelector('strong').textContent;
  assert.ok(initial);
  view.event(input, 'keydown', { key: 'ArrowUp' });
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  assert.ok([...grid.children].every(row => row.getAttribute('aria-selected') === 'false'));
  assert.equal(view.event(input, 'keydown', { key: 'Tab' }).defaultPrevented, true);
  assert.equal(input.value, initial);
  assert.equal(view.location.href, '');

  await search('zzownedgewithoutmatcheszz', /^No matching/);
  assert.equal(grid.children.length, 0);
  assert.equal(grid.hidden, true);
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  const enter = view.event(input, 'keydown', { key: 'Enter' });
  assert.equal(enter.defaultPrevented, true);
  await view.until(() => status.textContent.startsWith('No matching'));
  assert.equal(view.location.href, '');
  assert.equal(view.document.querySelector('#before').textContent, 'Notes');
  assert.ok(requests.every(({ path }) => !path.includes('zzownedgewithoutmatcheszz')));
});

test('the landing gesture controller respects a scrolled root and a focused search control', t => {
  const view = browser(t, { html: '<main><div id="surface"></div><input id="search"></main>' });
  const root = view.document.documentElement;
  const surface = view.document.querySelector('#surface');
  const input = view.document.querySelector('#search');
  let accepted = 0;
  const timers = view.window;
  const gestures = createGestureController({
    navigate() { accepted++; },
    clearTimer: timers.clearTimeout,
    schedule: timers.setTimeout,
  });
  const wheel = (deltaY, target = surface, ctrlKey = false) => gestures.onWheel({ deltaY, target, ctrlKey });
  const point = clientY => ({ clientX: 0, clientY });
  const swipe = () => {
    gestures.onTouchStart({ target: surface, touches: [point(90)] });
    gestures.onTouchEnd({ changedTouches: [point(15)] });
  };
  assert.equal(isAtDocumentTop(), true);
  root.scrollTop = 1;
  assert.equal(isAtDocumentTop(), false);
  wheel(-90);
  swipe();
  assert.equal(accepted, 0);
  root.scrollTop = 0;
  assert.equal(isAtDocumentTop(), true);
  assert.equal(isAtDocumentTop(1, 0), false);

  input.focus();
  assert.equal(isIgnoredGestureTarget(input), true);
  assert.equal(isIgnoredGestureTarget(surface), false);
  assert.equal(isIgnoredGestureTarget(null), false);
  assert.equal(isIgnoredGestureTarget(new EventTarget()), false);
  wheel(-90, input);
  wheel(-40);
  wheel(12);
  wheel(-45);
  assert.equal(accepted, 0);
  wheel(-35);
  assert.equal(accepted, 1);
  wheel(-90, surface, true);
  swipe();
  wheel(-90);
  assert.equal(accepted, 1);
  assert.equal(view.location.href, '');
});
