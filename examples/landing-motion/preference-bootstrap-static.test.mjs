import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Script } from 'node:vm';

// This standalone presentation fixture supplies only static document and
// preference records; there are no account, service or browser transports.
const bootstrap = new URL('./preference-bootstrap.js', import.meta.url);
const source = new Script(readFileSync(bootstrap, 'utf8'), { filename: bootstrap.href });

function staticPreferences(theme, language, reducedMotion) {
  const supplied = new Map([
    ['circularquay-motion-theme', theme],
    ['circularquay-motion-language', language],
  ]);
  const before = [...supplied.entries()];
  const reads = [];
  const root = { lang: 'stale', dir: 'auto', dataset: { theme: 'stale', layoutReady: 'true', reducedMotion: 'stale' } };
  source.runInNewContext({
    document: { documentElement: root },
    matchMedia(query) {
      assert.equal(query, '(prefers-reduced-motion: reduce)');
      return { matches: reducedMotion };
    },
    localStorage: {
      getItem(key) { reads.push(key); return supplied.get(key) ?? null; },
      setItem() { assert.fail('Presentation startup must not persist a fallback.'); },
      removeItem() { assert.fail('Presentation startup must not delete a preference.'); },
    },
  });
  assert.deepEqual(reads, before.map(([key]) => key));
  assert.deepEqual([...supplied.entries()], before);
  return root;
}

test('static landing bootstrap falls back from an unknown theme without losing Arabic direction', () => {
  const root = staticPreferences('unsupported-theme', 'ar', true);
  assert.equal(root.dataset.theme, 'light');
  assert.equal(root.dataset.layoutReady, 'false');
  assert.equal(root.dataset.reducedMotion, 'true');
  assert.equal(root.lang, 'ar');
  assert.equal(root.dir, 'rtl');
});

test('static landing bootstrap falls back from an unknown locale without losing the dark theme', () => {
  const root = staticPreferences('dark', 'unsupported-locale', false);
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(root.dataset.layoutReady, 'false');
  assert.equal(root.dataset.reducedMotion, 'false');
  assert.equal(root.lang, 'en');
  assert.equal(root.dir, 'ltr');
});
