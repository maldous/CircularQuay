import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { mkdtemp, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { helpAssetPaths } from './help/assets.js';
import { createAssetEncoder, createPreview, requestURL, reloadablePath } from './server.mjs';
class Response extends Writable { constructor() { super(); this.chunks = []; } _write(bytes, _encoding, callback) { this.chunks.push(Buffer.from(bytes)); callback(); } writeHead(status, headers) { this.status = status; this.headers = headers; } get body() { return Buffer.concat(this.chunks); } }
async function owned(t) { const root = await mkdtemp(path.join(os.tmpdir(), 'cq-preview-owned-')); t.after(() => rm(root, { recursive: true, force: true })); await mkdir(path.join(root, 'local')); return root; }
async function request(server, url = '/', method = 'GET', headers = {}) { const req = Object.assign(new EventEmitter(), { url, method, headers }); const res = new Response(); await server.listeners('request')[0](req, res); return { req, res }; }

test('preview request syntax and reload filters reject ambiguous values without a network listener', () => {
  for (const value of [null, 7, 'relative', '//outside', '/path\\file', '/path?secret', '/path#fragment', '/bad%z0']) assert.equal(requestURL(value), null);
  assert.equal(requestURL('/ui.js').pathname, '/ui.js'); for (const value of ['output/owned.js', 'README.md', 'own.JS']) assert.equal(reloadablePath(value), false); assert.equal(reloadablePath('local\\owned.json'), true); assert.throws(() => createPreview('unknown'), /preview plane/);
});

test('owned URL parsing refuses invalid or different authorities without a request', () => {
  // URL can normalize an embedded tab before interpreting a leading slash.
  // These are in-memory parser inputs; no hostname is contacted or resolved.
  assert.equal(requestURL('/\t/[owned-asset]'), null);
  assert.equal(requestURL('/\t/owned-preview.invalid'), null);
  assert.equal(requestURL('/assets/owned%20preview.js').pathname, '/assets/owned%20preview.js');
});

test('actual preview request handler serves only selected plane bytes and fixed security headers, including compression grammar', async t => {
  const root = await owned(t); const bytes = Buffer.from('export const synthetic = "' + 'owned'.repeat(1000) + '";'); await writeFile(path.join(root, 'ui.js'), bytes); await writeFile(path.join(root, 'local/entry.js'), 'export {};');
  const local = createPreview('local', root), remote = createPreview('remote', root); t.after(() => { local.close(); remote.close(); });
  for (const header of ['br;q=0', 'br;q=0.000', 'br;q=2', 'br;q=1.1', 'br;q=0.0001', 'br;bad=1', 'br;q=0.5;other=1', 'gzip', 'br;q=.5']) { const { res } = await request(local, '/ui.js', 'GET', { 'accept-encoding': header }); assert.equal(res.status, 200); assert.equal(res.headers['Content-Encoding'], undefined); assert.deepEqual(res.body, bytes); }
  for (const header of ['br', 'BR;Q=1', 'gzip, br;q=0.001', 'br;q=1.000']) { const { res } = await request(local, '/ui.js', 'GET', { 'accept-encoding': header }); assert.equal(res.headers['Content-Encoding'], 'br'); assert.deepEqual(brotliDecompressSync(res.body), bytes); }
  assert.equal((await request(local, '/local/entry.js')).res.status, 200); assert.equal((await request(remote, '/local/entry.js')).res.status, 404); assert.equal((await request(local, '/ui.js', 'HEAD')).res.body.length, 0); assert.equal((await request(local, '/ui.js', 'POST')).res.status, 405); assert.equal((await request(local, '/ui.js?x')).res.status, 400);
  for (const plane of [local, remote]) { const { res } = await request(plane); assert.equal(res.status, 200); assert.match(res.body.toString(), /synthetic|demo|client/); assert.match(res.headers['Content-Security-Policy'], /form-action 'none'/); }
});
test('actual protected owned-file paths reject missing/nonfiles/linked parents/oversize instead of exposing other data', async t => {
  const root = await owned(t); const server = createPreview('local', root); t.after(() => server.close()); assert.equal((await request(server, '/ui.js')).res.status, 404); await mkdir(path.join(root, 'ui.js')); assert.equal((await request(server, '/ui.js')).res.status, 404); await rm(path.join(root, 'ui.js'), { recursive: true });
  await writeFile(path.join(root, 'ui.js'), Buffer.alloc(4 * 1024 * 1024 + 1)); assert.equal((await request(server, '/ui.js')).res.status, 404);
  const other = await owned(t); await writeFile(path.join(other, 'entry.js'), 'OWNED_NOT_EXPOSED'); await rm(path.join(root, 'local'), { recursive: true }); await symlink(other, path.join(root, 'local'), 'junction'); assert.equal((await request(server, '/local/entry.js')).res.status, 404);
});
test('reload SSE bound is exact, HEAD never subscribes and closed originals release capacity', async t => {
  const root = await owned(t); const server = createPreview('local', root); t.after(() => server.close()); const active = [];
  try { assert.equal((await request(server, '/__reload', 'HEAD')).res.status, 200); for (let n = 0; n < 32; n++) { const row = await request(server, '/__reload'); assert.equal(row.res.status, 200); active.push(row); } assert.equal((await request(server, '/__reload')).res.status, 503); active[0].req.emit('close'); active[0].res.end(); const next = await request(server, '/__reload'); assert.equal(next.res.status, 200); active.push(next); }
  finally { for (const row of active) { row.req.emit('close'); row.res.end(); } }
});

test('owned development watcher keeps original two-plane lifecycle, filters output changes and coalesces reloads', async t => {
  const root = await owned(t); const { startDevelopmentPreview } = await import('./server.mjs'); const preview = startDevelopmentPreview({ sourceRoot: root, ports: [0, 0] }); t.after(() => preview.close());
  for (const server of preview.servers) if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  const original = await request(preview.servers[0], '/__reload'); const before = original.res.body.toString();
  preview.watcher.emit('change', 'change', 'output/ignored.js'); preview.watcher.emit('change', 'change', 'README.md');
  preview.watcher.emit('change', 'change', 'owned.js'); preview.watcher.emit('change', 'change', 'local/owned.json');
  await new Promise(resolve => setTimeout(resolve, 170)); assert.equal(original.res.body.toString(), before + 'data: reload\n\n');
  original.req.emit('close'); original.res.end(); preview.close(); preview.close();
});

test('default preview CLI serves both declared loopback ports then closes its real watcher and servers', async t => {
  const { fileURLToPath } = await import('node:url');
  const { runCli, assertCliPassed, previewPreload } = await import('./cli-process-fixture.test.mjs');
  const preload = await previewPreload(t, [5180, 5181]);
  const result = await runCli(fileURLToPath(new URL('./server.mjs', import.meta.url)), [], { cwd: fileURLToPath(new URL('.', import.meta.url)), preload, timeout: 30_000 });
  assertCliPassed(result, 'default development preview CLI');
  assert.match(result.stdout, /Account\/operator synthetic preview: http:\/\/127\.0\.0\.1:5180/);
  assert.match(result.stdout, /LOCAL client synthetic preview: http:\/\/127\.0\.0\.1:5181/);
  assert.match(result.stdout, /Owned default preview served all fixed ports/);
});

test('real landing public paths use native containment on every declared web platform without opening a listener', async () => {
  const landing = await import('../examples/landing-motion/server.mjs');
  for (const [url, expected, body] of [['/style.css', 200, ''], ['/web/help.js', 200, ''], ['/README.md', 404, 'Not Found']]) {
    const response = new Response();
    const finished = new Promise(resolve => response.once('finish', resolve));
    await landing.handleRequest({ method: 'HEAD', url }, response);
    await finished;
    assert.equal(response.status, expected);
    // The direct Writable preserves reply()'s error body; only successful HEAD
    // responses take the handler's empty-body branch.
    assert.deepEqual(response.body, Buffer.from(body));
    assert.equal(response.headers['X-Frame-Options'], 'DENY');
  }
});

test('asset identity component rejects a real owned file replacement without pretending it is an HTTP race', async t => {
  const { lstat, rename } = await import('node:fs/promises');
  const { matchesAssetIdentityRecord, isContainedAssetPath } = await import('./server.mjs');
  const root = await owned(t), file = path.join(root, 'ui.js'), held = path.join(root, 'held-owned.js');
  await writeFile(file, 'owned-original');
  const original = await lstat(file, { bigint: true });
  assert.equal(matchesAssetIdentityRecord(original, original), true);
  await rename(file, held); await writeFile(file, 'owned-replaced');
  const replacement = await lstat(file, { bigint: true });
  assert.equal(original.size, replacement.size);
  assert.equal(matchesAssetIdentityRecord(original, replacement), false);
  assert.equal(await import('node:fs/promises').then(fs => fs.readFile(held, 'utf8')), 'owned-original');
  assert.equal(isContainedAssetPath(root, file), true);
  assert.equal(isContainedAssetPath(root, root), false);
  assert.equal(isContainedAssetPath(root, path.dirname(root)), false);
  assert.equal(isContainedAssetPath(root, root + '-sibling'), false);
});

test('identity and read-count component contracts reject malformed typed values without fabricating native Stats or read results', async () => {
  const { matchesAssetIdentityRecord, isValidAssetReadCount } = await import('./server.mjs');
  // Plain identity DTO fields only, no isFile/stat/read mock and no claim that
  // a native filesystem returned these malformed inode values.
  const record = { dev: 1n, ino: 2n };
  for (const ino of [undefined, 0n, -1n, 2, '2']) {
    assert.equal(matchesAssetIdentityRecord(record, { dev: 1n, ino }), false);
    assert.equal(matchesAssetIdentityRecord({ dev: 1n, ino }, record), false);
  }
  assert.equal(matchesAssetIdentityRecord(record, { dev: 3n, ino: 2n }), false);
  assert.equal(matchesAssetIdentityRecord(record, { dev: 1n, ino: 3n }), false);
  for (const value of [-1, NaN, Infinity, 0.5, '1', 1n, undefined]) assert.equal(isValidAssetReadCount(value), false);
  for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) assert.equal(isValidAssetReadCount(value), true);
});

test('concurrent owned encodes and nonbeneficial Brotli retain correct original representation', async t => {
  const root = await owned(t);
  const compressible = Buffer.from('export const synthetic = "' + 'owned'.repeat(4096) + '";');
  await writeFile(path.join(root, 'ui.js'), compressible);
  const server = createPreview('local', root);
  t.after(() => server.close());
  const concurrent = await Promise.all(Array.from({ length: 6 }, () => request(server, '/ui.js', 'GET', { 'accept-encoding': 'br' })));
  for (const { res } of concurrent) {
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Encoding'], 'br');
    assert.deepEqual(brotliDecompressSync(res.body), compressible);
  }
  // A deterministic, high-entropy owned byte fixture exercises the real
  // compressor's nonbeneficial result. No malformed native read or counter.
  const incompressible = Buffer.concat(Array.from({ length: 128 }, (_, index) =>
    createHash('sha256').update('synthetic-owned-' + index).digest()));
  assert.ok(brotliCompressSync(incompressible, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }).length >= incompressible.length);
  await writeFile(path.join(root, 'ui.js'), incompressible);
  const { res } = await request(server, '/ui.js', 'GET', { 'accept-encoding': 'br' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Encoding'], undefined);
  assert.equal(res.headers.Vary, 'Accept-Encoding');
  assert.deepEqual(res.body, incompressible);
});

test('owned compression queue shares pending work and permits retry after rejection', async () => {
  const pending = [];
  const encode = createAssetEncoder((bytes, options) => new Promise((resolve, reject) => {
    pending.push({ bytes, options, resolve, reject });
  }));
  const inputs = ['a', 'b', 'c', 'd', 'e'].map(letter => Buffer.from(letter.repeat(2048)));
  const original = inputs.slice(0, 4).map(encode);
  const rejectedDuplicate = encode(Buffer.from(inputs[0]));
  const successfulDuplicate = encode(Buffer.from(inputs[1]));
  assert.equal(await encode(inputs[4]), null);
  assert.equal(pending.length, 4);

  pending[0].reject(new Error('owned compression refused'));
  for (const item of pending.slice(1)) item.resolve(brotliCompressSync(item.bytes, item.options));
  assert.deepEqual(await Promise.all([original[0], rejectedDuplicate]), [null, null]);
  const successful = await Promise.all(original.slice(1));
  assert.deepEqual(await successfulDuplicate, successful[0]);
  assert.equal(pending.length, 4);
  for (const [index, encoded] of successful.entries()) {
    assert.deepEqual(brotliDecompressSync(encoded), inputs[index + 1]);
  }

  const retry = encode(inputs[0]);
  assert.equal(pending.length, 5);
  const item = pending[4];
  item.resolve(brotliCompressSync(item.bytes, item.options));
  const encoded = await retry;
  assert.deepEqual(brotliDecompressSync(encoded), inputs[0]);
  assert.deepEqual(await encode(inputs[0]), encoded);
  assert.equal(pending.length, 5);
});

function ownedRepresentation(name, variableBytes) {
  const content = createHash('shake256', { outputLength: variableBytes }).update(name).digest();
  return Buffer.concat([content, Buffer.alloc(128 * 1024)]);
}

test('owned asset encoder enforces its encoded-byte cache budget without a server', async () => {
  let calls = 0;
  const encode = createAssetEncoder(async (bytes, options) => {
    calls++;
    return brotliCompressSync(bytes, options);
  });
  const budget = 2 * 1024 * 1024;
  const first = ownedRepresentation('owned first', 1_100_000);
  const second = ownedRepresentation('owned second', 1_100_000);
  const firstEncoded = await encode(first);
  const secondEncoded = await encode(second);
  assert.ok(firstEncoded.length < budget && secondEncoded.length < budget);
  assert.ok(firstEncoded.length + secondEncoded.length > budget);
  assert.deepEqual(await encode(second), secondEncoded);
  assert.equal(calls, 2);
  assert.deepEqual(brotliDecompressSync(await encode(first)), first);
  assert.equal(calls, 3);

  const oversized = ownedRepresentation('owned oversized', budget + 64 * 1024);
  const oversizedEncoded = await encode(oversized);
  assert.ok(oversizedEncoded.length > budget && oversizedEncoded.length < oversized.length);
  assert.deepEqual(brotliDecompressSync(oversizedEncoded), oversized);
  assert.deepEqual(await encode(oversized), oversizedEncoded);
  assert.equal(calls, 5);
});

test('owned precompressed help has the expected bytes and headers without a listener', async t => {
  const root = await owned(t);
  const asset = helpAssetPaths.find(name => name.startsWith('help/generated/article-'));
  assert.ok(asset);
  const file = path.join(root, asset);
  const plain = Buffer.from(JSON.stringify({ title: 'Owned synthetic help' }));
  const compressed = brotliCompressSync(plain);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, plain);
  await writeFile(file + '.br', compressed);
  const server = createPreview('local', root);
  t.after(() => server.close());

  for (const encoding of ['br;q=1.', 'br;q=1.0.0', 'br']) {
    const { res } = await request(server, '/' + asset, 'GET', { 'accept-encoding': encoding });
    const brotli = encoding === 'br';
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'application/json');
    assert.equal(res.headers['Cache-Control'], 'public, max-age=31536000, immutable');
    assert.equal(res.headers.Vary, 'Accept-Encoding');
    assert.equal(res.headers['Content-Encoding'], brotli ? 'br' : undefined);
    assert.deepEqual(res.body, brotli ? compressed : plain);
  }
});

test('bounded encoded cache evicts old owned representations without changing response bytes', async t => {
  const root = await owned(t);
  const server = createPreview('local', root);
  t.after(() => server.close());
  const enc = { 'accept-encoding': 'br' };
  const source = index => Buffer.from('export const owned = "' + String(index).repeat(2048) + '";');
  // More distinct representations than the retained entry bound, always read
  // from the real owned file. Returning to the oldest bytes must remain valid.
  for (const index of [...Array.from({ length: 34 }, (_, i) => i), 0]) {
    const bytes = source(index);
    await writeFile(path.join(root, 'ui.js'), bytes);
    const { res } = await request(server, '/ui.js', 'GET', enc);
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Encoding'], 'br');
    assert.deepEqual(brotliDecompressSync(res.body), bytes);
  }
});
