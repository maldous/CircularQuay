import assert from 'node:assert/strict';
import test from 'node:test';
import { browser } from '../../web/coverage-dom-fixture.test.mjs';

test('the English theme button follows the system until the visitor chooses a theme', async t => {
  const x = browser(t, { html: '<button id="theme-toggle" disabled></button>' });
  const root = x.document.documentElement;
  const toggle = x.document.querySelector('#theme-toggle');
  root.lang = 'en';
  x.media.matches = true;

  await import('./appearance.js');
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(toggle.getAttribute('aria-label'), 'Switch to light theme');
  assert.deepEqual(x.writes, []);

  x.media.matches = false;
  x.event(x.media, 'change');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(toggle.getAttribute('aria-label'), 'Switch to dark theme');
  assert.equal(root.dataset.theme, undefined);
  assert.deepEqual(x.writes, []);

  toggle.click();
  for (const matches of [true, false]) {
    x.media.matches = matches;
    x.event(x.media, 'change');
    assert.equal(root.dataset.theme, 'dark');
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(toggle.getAttribute('aria-label'), 'Switch to light theme');
  }
  assert.deepEqual(x.writes, [['circularquay-motion-theme', 'dark']]);
});
