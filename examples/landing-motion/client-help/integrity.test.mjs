import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { readHelpJson, validateHelpArticle, validateHelpCatalog, validateHelpManifest } from './help-contract.js';
import { helpRelease } from './help-release.js';

const directory = new URL('.', import.meta.url);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const localPath = descriptor => new URL(`generated/${descriptor.path.split('/').at(-1)}`, directory);

async function checkedJson(descriptor) {
  const bytes = await readFile(localPath(descriptor));
  assert.equal(bytes.byteLength, descriptor.bytes, `${descriptor.path} byte count`);
  assert.equal(digest(bytes), descriptor.sha256, `${descriptor.path} SHA-256`);
  return JSON.parse(bytes);
}

test('vendored help release retains all manifest-addressed static assets', async () => {
  const manifestBytes = await readFile(new URL('generated/manifest.json', directory));
  assert.equal(manifestBytes.byteLength, helpRelease.manifest.bytes);
  assert.equal(digest(manifestBytes), helpRelease.manifest.sha256);
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.contentVersion, helpRelease.contentVersion);
  const catalog = await checkedJson(manifest.catalog);
  await checkedJson(manifest.search);
  assert.ok(catalog.documents.length > 0);
  for (const document of catalog.documents) {
    const article = await checkedJson(document.article);
    assert.equal(article.id, document.id);
  }
});

test('the landing Help API validates the pinned distribution and refuses a mismatched article selection', async () => {
  const read = async descriptor => {
    const bytes = await readFile(localPath(descriptor));
    const response = new Response(bytes, { headers: { 'Content-Type': 'application/json' } });
    return readHelpJson(response, descriptor);
  };
  const manifest = validateHelpManifest(await read(helpRelease.manifest));
  const catalog = validateHelpCatalog(await read(manifest.catalog), manifest.contentVersion);
  const policy = catalog.documents.find(document => document.id === 'policy');
  assert.ok(policy, 'the pinned catalog includes the policy guide');
  const article = await read(policy.article);
  assert.equal(validateHelpArticle(article, manifest.contentVersion, policy.id).title, policy.title);
  assert.throws(() => validateHelpArticle(article, manifest.contentVersion, 'start'),
    /Help content is unavailable or incompatible/);
});
