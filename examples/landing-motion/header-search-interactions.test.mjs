import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { browser, publicHelpFetcher } from '../../web/coverage-dom-fixture.test.mjs';

const header = readFileSync(new URL('./site-header.html', import.meta.url), 'utf8');
let page = 0;
const load = () => import(`./header-search.js?header-page=${++page}`);

test('a partially rendered header stays inactive until all search controls are present', async t => {
  const x = browser(t, { html: header });
  const unmarkedForm = x.document.querySelector('form');
  unmarkedForm.removeAttribute('class');
  await load();
  assert.equal(unmarkedForm.dataset.searchReady, undefined);
  assert.equal(x.document.getElementById('site-search').disabled, true);
  assert.equal(x.document.querySelector('button[type="submit"]').disabled, true);

  for (const id of ['site-search', 'site-search-popup', 'site-search-results', 'site-search-status']) {
    x.document.body.innerHTML = header;
    x.document.getElementById(id).remove();
    await load();
    assert.equal(x.document.querySelector('form').dataset.searchReady, undefined, id);
    assert.equal(x.document.querySelector('button[type="submit"]').hasAttribute('disabled'), true, id);
  }
  x.document.body.innerHTML = header;
  await load();
  assert.equal(x.document.querySelector('form').dataset.searchReady, 'true');
  assert.equal(x.document.querySelector('button[type="submit"]').hasAttribute('disabled'), false);
});

test('a mixed catalog preserves category and destination for each result', async () => {
  const { documentationSuggestions } = await import('./header-search.js');
  const docs = [
    { id: 'intro', title: 'Guide intro', category: 'Start', parts: [{ id: 'intro part', title: 'Guide', headings: [] }] },
    { id: 'pre/view', title: 'Guide preview', parts: [] },
  ];
  const results = documentationSuggestions('guide', docs);
  assert.equal(results.length, 2);
  const intro = results.find(item => item.id === 'intro');
  assert.equal(intro.summary, 'Start');
  assert.equal(intro.href, '/explore#doc=intro&part=intro%20part');
  const preview = results.find(item => item.id === 'pre/view');
  assert.equal(preview.summary, 'Documentation');
  assert.equal(preview.href, '/explore#doc=pre%2Fview&part=part-1');
});

test('duplicate loading leaves a single keyboard handler and respects unselected and completed rows', async t => {
  const x = browser(t, { html: header });
  globalThis.fetch = publicHelpFetcher([]);
  await load();
  await load();
  const input = x.document.getElementById('site-search');
  const grid = x.document.getElementById('site-search-results');
  const press = (key, shiftKey = false) => x.event(input, 'keydown', { key, shiftKey });
  const search = async direction => {
    input.value = 'policy';
    x.event(input, 'input');
    press(direction);
    await x.until(() => grid.children.length > 2);
  };

  await search('ArrowDown');
  press('ArrowDown');
  assert.equal(grid.children[1].getAttribute('aria-selected'), 'true');
  press('ArrowUp');
  const first = grid.children[0];
  first.click();
  const expected = x.location.href;
  assert.match(expected, /^\/(help|explore)#/);
  press('ArrowUp');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  x.location.href = '/before';
  press('Enter');
  assert.equal(x.location.href, expected);

  await search('ArrowUp');
  assert.equal(grid.children[grid.children.length - 1].getAttribute('aria-selected'), 'true');
  press('ArrowDown');
  press('ArrowUp');
  assert.equal(input.getAttribute('aria-activedescendant'), null);
  press('Shift');
  press('Tab', true);
  assert.equal(input.value, 'policy');
  press('Tab');
  assert.equal(input.value, first.querySelector('strong').textContent);
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  x.location.href = '/before';
  x.event(x.document.querySelector('form'), 'submit');
  assert.equal(x.location.href, expected);

  await search('ArrowDown');
  press('ArrowDown');
  const selected = grid.children[1];
  selected.click();
  const second = x.location.href;
  assert.notEqual(second, expected);
  x.location.href = '/before';
  press('Enter');
  assert.equal(x.location.href, second);
  press('Tab');
  x.location.href = '/before';
  assert.equal(input.value, selected.querySelector('strong').textContent);
  press('Enter');
  assert.equal(x.location.href, second);
  press('Escape');
  assert.equal(input.getAttribute('aria-expanded'), 'false');

  x.location.href = '/before';
  input.value = 'TypeScript';
  x.event(input, 'input');
  x.event(x.document.querySelector('form'), 'submit');
  await x.until(() => x.location.href !== '/before');
  assert.match(x.location.href, /^\/(help|explore)#/);
});

test('overlapping requests share a failed load, then only the latest retry navigates', async t => {
  const x = browser(t, { html: header });
  const requests = [];
  const pending = Promise.withResolvers();
  let offline = true;
  globalThis.fetch = publicHelpFetcher(requests, { before: async () => {
    if (offline) {
      await pending.promise;
      throw Error('No connection');
    }
  } });
  await load();
  const input = x.document.getElementById('site-search');
  const form = x.document.querySelector('form');
  const status = x.document.getElementById('site-search-status');
  function submit(query) {
    input.value = query;
    x.event(input, 'input');
    x.event(form, 'submit');
  }
  const navigations = [];
  Object.defineProperty(x.location, 'href', {
    get: () => navigations.at(-1) ?? '/before',
    set: value => navigations.push(value),
  });
  submit('Python');
  submit('policy');
  submit('TypeScript');
  pending.resolve();
  await x.until(() => /unavailable/.test(status.textContent));
  assert.equal(requests.length, 1);
  assert.equal(x.location.href, '/before');
  assert.equal(input.getAttribute('aria-expanded'), 'false');

  offline = false;
  submit('Python');
  submit('TypeScript');
  submit('policy');
  await x.until(() => x.location.href !== '/before');
  const first = x.document.getElementById('site-search-results').children[0];
  const target = x.location.href;
  // The retained catalog ranks the two superseded queries under sdk-python and sdk-ts.
  assert.equal(target, '/help#policy');
  assert.equal(input.value, 'policy');
  assert.deepEqual(navigations, [target]);
  first.click();
  assert.deepEqual(navigations, [target, target]);
});
