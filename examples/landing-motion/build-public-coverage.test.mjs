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

test('aliases sharing one public file use stable code-unit ordering in the upload manifest', async t => {
  const graph = await fixture(t);
  const hyphenAlias = '/guide-v1';
  const underscoreAlias = '/guide_v1';
  const file = 'owned.js';
  graph.assets.delete('/coverage-900');
  graph.assets.delete('/coverage-901');
  graph.assets.set(underscoreAlias, file);
  graph.assets.set(hyphenAlias, file);

  await buildPublic(graph);
  const manifestPath = path.join(graph.root, '.local/public-upload-manifest.json');
  const initial = await readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(initial);
  assert.equal(manifest.routeCount, 902);
  assert.equal(manifest.fileCount, 2);
  const exportedFile = manifest.files.find(entry => entry.file === file);
  assert.deepEqual(exportedFile.routes.filter(route => route.startsWith('/guide')), [
    hyphenAlias, underscoreAlias,
  ]);
  assert.deepEqual(manifest.routes.filter(({ route }) => route.startsWith('/guide')).map(({ file }) => file), [
    file, file,
  ]);

  const reversed = new Map([...graph.assets].reverse());
  assert.match(await buildPublic({ ...graph, assets: reversed }, { check: true }), /Verified 902 routes/);
  assert.equal(await readFile(manifestPath, 'utf8'), initial);
});

test('a canonical alias without a destination file leaves the existing export intact', async t => {
  const graph = await fixture(t);
  await buildPublic(graph);
  const manifestPath = path.join(graph.root, '.local/public-upload-manifest.json');
  const exported = path.join(graph.root, '.public-dist/owned.js');
  const manifest = await readFile(manifestPath);
  const bytes = await readFile(exported);

  graph.assets.set('/coverage-1', 'folder/..');
  graph.canonicalHelpSources.set('folder/..', graph.canonical);
  await assert.rejects(buildPublic(graph), /Unsafe export path/);
  await assert.rejects(buildPublic(graph, { check: true }), /Unsafe export path/);
  assert.deepEqual(await readFile(exported), bytes);
  assert.deepEqual(await readFile(manifestPath), manifest);
});
