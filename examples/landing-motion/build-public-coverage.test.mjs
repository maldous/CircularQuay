import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPublic } from './build-public.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cq-public-canonical-'));
  const external = await mkdtemp(path.join(os.tmpdir(), 'cq-public-source-'));
  t.after(async () => Promise.all([rm(root, { recursive: true, force: true }), rm(external, { recursive: true, force: true })]));
  await writeFile(path.join(root, 'owned.js'), 'export const owned = true;\n');
  const canonical = path.join(external, 'canonical.js');
  await writeFile(canonical, 'export const canonical = true;\n');
  const assets = new Map(Array.from({ length: 902 }, (_, index) => [
    `/coverage-${index}`,
    index === 0 ? 'canonical.js' : 'owned.js',
  ]));
  return {
    root,
    assets,
    canonical,
    canonicalHelpSources: new Map([['canonical.js', canonical]]),
    contentTypes: { '.js': 'text/javascript; charset=utf-8' },
  };
}

test('public export and check mode bind a canonical alias to its pinned source bytes', async t => {
  const graph = await fixture(t);
  assert.match(await buildPublic(graph), /Exported 902 routes and 2 unique public files/);
  assert.equal(await readFile(path.join(graph.root, '.public-dist/canonical.js'), 'utf8'), 'export const canonical = true;\n');
  assert.match(await buildPublic(graph, { check: true }), /Verified 902 routes and 2 unique public files/);

  await writeFile(graph.canonical, 'export const canonical = changed;\n');
  await assert.rejects(buildPublic(graph, { check: true }), /Exported bytes differ for canonical.js/);
});
