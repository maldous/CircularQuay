import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { mkdtemp, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { helpAssetPaths } from './help/assets.js';
import { acceptsBrotliEncoding, createAssetEncoder, createPreview, readBoundedAsset, requestURL, reloadablePath, runDevelopmentPreviewEntry } from './server.mjs';

test('preview Brotli preference requires an explicit positive valid weight', () => {
  for (const header of ['br', 'BR; Q=1', 'br;q=0.001', 'br;q=0.50', 'br;q=1.000', 'gzip, br;q=0.1']) {
    assert.equal(acceptsBrotliEncoding(header), true, header);
  }
  for (const header of [undefined, '*', 'gzip', 'br;q=0', 'br;q=0.000', 'br;q=0.', 'br;q=.5',
    'br;q=00.1', 'br;q=0.0001', 'br;q=1.001', 'br;q=1.0000', 'br;q=2',
    'br;q=1;q=1', 'br;level=1', 'br ;q=1', 'br;q= 1']) {
    assert.equal(acceptsBrotliEncoding(header), false, header);
  }
});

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

test('landing public GET renders pages and streams styles while unavailable representations return fixed replies', async t => {
  const landing = await import('../examples/landing-motion/server.mjs');
  const { readFile } = await import('node:fs/promises');
  const call = async input => {
    const response = new Response();
    const finished = new Promise(resolve => response.once('finish', resolve));
    await landing.handleRequest(input, response);
    await finished;
    assert.equal(response.headers['X-Frame-Options'], 'DENY');
    return response;
  };

  const page = await call({ method: 'GET' });
  assert.equal(page.status, 200);
  assert.equal(page.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['Content-Length'], page.body.length);
  assert.match(page.body.toString(), /<title>[^<]*CircularQuay[^<]*<\/title>/);
  assert.doesNotMatch(page.body.toString(), /<!-- cq:site-header -->/);
  const stylesheet = await call({ method: 'GET', url: '/style.css' });
  assert.equal(stylesheet.status, 200);
  assert.equal(stylesheet.headers['Content-Type'], 'text/css; charset=utf-8');
  assert.deepEqual(stylesheet.body, await readFile(path.join(landing.root, 'style.css')));

  const missing = '/owned-missing-preview.js';
  const directory = '/owned-directory-preview';
  const rootAlias = '/owned-root-preview';
  assert.ok(!landing.assets.has(missing) && !landing.assets.has(directory) && !landing.assets.has(rootAlias));
  t.after(() => { landing.assets.delete(missing); landing.assets.delete(directory); landing.assets.delete(rootAlias); });
  landing.assets.set(missing, 'assets/owned-missing-preview.js');
  landing.assets.set(directory, 'assets');
  landing.assets.set(rootAlias, '.');
  const missingGet = await call({ method: 'GET', url: missing });
  const missingHead = await call({ method: 'HEAD', url: missing });
  assert.equal(missingGet.status, 404);
  assert.equal(missingHead.status, missingGet.status);
  assert.deepEqual(missingHead.headers, missingGet.headers);
  assert.equal(missingGet.body.toString(), 'Not Found');
  for (const [input, status, body] of [
    [{ url: '/' }, 405, 'Method Not Allowed'],
    [{ method: 'GET', url: '/?display=preview' }, 400, 'Query strings are not supported'],
    [{ method: 'GET', url: '/%FF' }, 400, 'Bad Request'],
    [{ method: 'GET', url: directory }, 404, 'Not Found'],
    [{ method: 'GET', url: rootAlias }, 403, 'Forbidden'],
  ]) {
    const response = await call(input);
    assert.equal(response.status, status);
    assert.equal(response.body.toString(), body);
  }
});

test('a declared documentation asset without a known MIME type retains exact bytes', async t => {
  const { assets, canonicalHelpSources, documentationAssetEntries, handleRequest } =
    await import('../examples/landing-motion/server.mjs');
  const directory = await owned(t);
  async function fetchAsset(method) {
    const response = new Response();
    const finished = new Promise(resolve => response.once('finish', resolve));
    await handleRequest({ method, url: route }, response);
    await finished;
    return response;
  }
  const bytes = Buffer.from('Owned fixture for a generated documentation figure');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const key = `explore-content/assets/${digest}.webp`;
  const [[route, asset]] = documentationAssetEntries({ publicFiles: [{ path: key }] });
  const file = path.join(directory, 'figure.webp');
  await writeFile(file, bytes);
  assert.equal(assets.has(route), false);
  assert.equal(canonicalHelpSources.has(asset), false);
  assets.set(route, asset);
  canonicalHelpSources.set(asset, file);
  try {
    const get = await fetchAsset('GET');
    const head = await fetchAsset('HEAD');
    assert.equal(get.status, 200);
    assert.equal(head.status, 200);
    assert.equal(get.headers['Content-Type'], 'application/octet-stream');
    assert.equal(get.headers['Content-Length'], bytes.length);
    assert.deepEqual(head.headers, get.headers);
    assert.deepEqual(get.body, bytes);
    assert.equal(head.body.length, 0);

    // A route declaration outlives the file if the generated figure is removed.
    await rm(file);
    const removed = await fetchAsset('GET');
    assert.equal(removed.status, 404);
    assert.equal(removed.body.toString(), 'Not Found');
  } finally {
    canonicalHelpSources.delete(asset);
    assets.delete(route);
  }
});

test('landing public catalog helpers retain declared asset shapes only', async () => {
  const landing = await import('../examples/landing-motion/server.mjs');
  const icon = 'assets/integrations/owned-preview.svg';
  const catalog = asset => ({ groups: [{ items: [{ asset: null }, { asset }] }] });
  const snapshot = file => ({ publicFiles: [{ path: file }] });
  assert.deepEqual(landing.integrationAssetEntries(catalog(icon)), [[`/${icon}`, icon]]);
  assert.throws(() => landing.integrationAssetEntries(catalog('assets/preview.txt')), /Invalid public integration asset path/);
  assert.deepEqual(landing.documentationAssetEntries(snapshot('explore-manifest.js')),
    [['/explore-manifest.js', 'explore-manifest.js']]);
  assert.throws(() => landing.documentationAssetEntries(snapshot('explore-preview.txt')), /Invalid public documentation asset path/);
  assert.deepEqual(landing.helpAssetEntries(['/help/generated/manifest.json']), [
    ['/help/generated/manifest.json', 'client-help/generated/manifest.json'],
    ['/client-help/generated/manifest.json', 'client-help/generated/manifest.json'],
  ]);
  assert.throws(() => landing.helpAssetEntries(['/help/generated/preview.txt']), /Invalid public help asset path/);
});

test('landing export-only import preserves public GET and HEAD representations without creating a listener', async t => {
  const { default: http } = await import('node:http');
  const { fileURLToPath } = await import('node:url');
  const module = new URL('../examples/landing-motion/server.mjs?owned-export-only', import.meta.url);
  const argv = process.argv;
  const previousExport = process.env.CQ_EXPORT_ROUTE_MAP;
  const createServer = t.mock.method(http, 'createServer', () => assert.fail('Export-only import requested a server'));
  let landing;
  try {
    process.argv = [argv[0], fileURLToPath(module)];
    process.env.CQ_EXPORT_ROUTE_MAP = '1';
    landing = await import(module);
  } finally {
    process.argv = argv;
    if (previousExport === undefined) delete process.env.CQ_EXPORT_ROUTE_MAP;
    else process.env.CQ_EXPORT_ROUTE_MAP = previousExport;
  }
  assert.equal(createServer.mock.callCount(), 0);
  assert.equal(landing.assets.get('/explore'), 'explore.html');

  const call = async (method, url) => {
    const response = new Response();
    const finished = new Promise(resolve => response.once('finish', resolve));
    await landing.handleRequest({ method, url }, response);
    await finished;
    assert.equal(response.status, 200);
    return response;
  };
  for (const [url, type] of [['/explore', 'text/html; charset=utf-8'], ['/style.css', 'text/css; charset=utf-8']]) {
    const get = await call('GET', url);
    const head = await call('HEAD', url);
    assert.ok(get.body.length > 0);
    assert.equal(get.headers['Content-Length'], get.body.length);
    assert.equal(get.headers['Content-Type'], type);
    assert.deepEqual(head.headers, get.headers);
    assert.equal(head.body.length, 0);
  }
});

test('landing entry only starts the direct preview and registers both one-shot shutdown handlers', async t => {
  const { default: http } = await import('node:http');
  const { fileURLToPath } = await import('node:url');
  const createServer = t.mock.method(http, 'createServer', () => assert.fail('Fixture requested a real server'));
  const { runLandingPreviewEntry } = await import('../examples/landing-motion/server.mjs');
  const entry = fileURLToPath(new URL('../examples/landing-motion/server.mjs', import.meta.url));
  const otherEntry = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const signals = new EventEmitter();
  const server = Object.freeze({ preview: 'owned in-memory fixture' });
  let starts = 0;
  const stops = [];
  const adapters = {
    signals,
    start() { starts++; return server; },
    stop(fixture, signal) { stops.push([fixture, signal]); },
  };

  runLandingPreviewEntry({ ...adapters, entry: otherEntry, exportOnly: '' });
  runLandingPreviewEntry({ ...adapters, entry, exportOnly: '1' });
  runLandingPreviewEntry({ ...adapters, entry, exportOnly: '0' });
  assert.equal(starts, 0);
  assert.deepEqual(signals.eventNames(), []);

  runLandingPreviewEntry({ ...adapters, entry, exportOnly: '' });
  assert.equal(starts, 1);
  assert.deepEqual(signals.eventNames(), ['SIGINT', 'SIGTERM']);
  assert.ok(signals.emit('SIGINT'));
  assert.ok(signals.emit('SIGTERM'));
  assert.equal(signals.emit('SIGINT'), false);
  assert.equal(signals.emit('SIGTERM'), false);
  assert.deepEqual(stops, [[server, 'SIGINT'], [server, 'SIGTERM']]);
  assert.equal(createServer.mock.callCount(), 0);
});

test('landing default lifecycle delegates loopback setup and graceful close to native adapters', async t => {
  const { default: http } = await import('node:http');
  const { handleRequest, startLandingPreview, stopLandingPreview } = await import('../examples/landing-motion/server.mjs');
  const calls = [];
  let completeClose;
  const timer = { unref() { calls.push(['unref']); } };
  const fakeServer = {
    listen(port, host, ready) { calls.push(['listen', port, host]); ready(); },
    close(complete) { calls.push(['close']); completeClose = complete; },
  };

  let preview;
  try {
    t.mock.method(http, 'createServer', handler => { calls.push(['create', handler]); return fakeServer; });
    t.mock.method(globalThis, 'setTimeout', (_callback, delay) => { calls.push(['schedule', delay]); return timer; });
    t.mock.method(globalThis, 'clearTimeout', handle => { calls.push(['cancel', handle]); });
    t.mock.method(process, 'exit', code => { calls.push(['exit', code]); });
    t.mock.method(process.stdout, 'write', text => { calls.push(['write', text]); return true; });
    preview = startLandingPreview();
    stopLandingPreview(preview, 'offline fixture');
    completeClose();
  } finally {
    t.mock.restoreAll();
  }

  assert.equal(preview, fakeServer);
  assert.deepEqual(calls, [
    ['create', handleRequest], ['listen', 5182, '127.0.0.1'],
    ['write', 'CircularQuay landing-motion preview: http://127.0.0.1:5182/\n'],
    ['schedule', 5000], ['unref'], ['close'],
    ['write', 'Received offline fixture; closing landing-motion preview.\n'],
    ['cancel', timer], ['exit', 0],
  ]);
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

test('owned immutable help uses plain JSON when its optional Brotli variant is absent', async t => {
  const root = await owned(t);
  const asset = helpAssetPaths.find(name => name.startsWith('help/generated/article-'));
  assert.ok(asset);
  const file = path.join(root, asset);
  const plain = Buffer.from(JSON.stringify({ title: 'Owned help without a precompressed copy' }));
  const server = createPreview('local', root);
  t.after(() => server.close());
  const enc = { 'accept-encoding': 'gzip, BR;Q=0.95' };
  assert.equal((await request(server, '/' + asset, 'GET', enc)).res.status, 404);
  await mkdir(path.dirname(file), { recursive: true });
  assert.equal((await request(server, '/' + asset, 'GET', enc)).res.status, 404);
  await writeFile(file, plain);

  const assertPlain = async () => {
    const { res } = await request(server, '/' + asset, 'GET', enc);
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'application/json');
    assert.equal(res.headers['Cache-Control'], 'public, max-age=31536000, immutable');
    assert.equal(res.headers.Vary, 'Accept-Encoding');
    assert.equal(res.headers['Content-Encoding'], undefined);
    assert.deepEqual(res.body, plain);
  };

  await assertPlain();
  const head = await request(server, '/' + asset, 'HEAD', enc);
  assert.equal(head.res.status, 200);
  assert.equal(head.res.headers.Vary, 'Accept-Encoding');
  assert.equal(head.res.headers['Content-Encoding'], undefined);
  assert.equal(head.res.body.length, 0);

  const compressed = brotliCompressSync(plain);
  await writeFile(file + '.br', compressed);
  const encoded = await request(server, '/' + asset, 'GET', enc);
  assert.equal(encoded.res.headers['Content-Encoding'], 'br');
  assert.deepEqual(encoded.res.body, compressed);
  await rm(file + '.br');
  await assertPlain();
});

test('owned stylesheet compression at the size boundary keeps GET and HEAD representations consistent', async t => {
  const root = await owned(t);
  const server = createPreview('local', root);
  t.after(() => server.close());
  const stylesheet = path.join(root, 'style.css');
  const encoding = { 'accept-encoding': 'gzip, br;q=0.75' };
  for (const size of [0, 1023, 1024]) {
    const data = Buffer.alloc(size, 32);
    await writeFile(stylesheet, data);
    const { res: get } = await request(server, '/style.css', 'GET', encoding);
    const { res: head } = await request(server, '/style.css', 'HEAD', encoding);
    assert.equal(get.status, 200);
    assert.equal(get.headers['Content-Type'], 'text/css');
    assert.deepEqual(head.headers, get.headers);
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    if (size === 1024) {
      assert.equal(get.headers.Vary, 'Accept-Encoding');
      assert.equal(get.headers['Content-Encoding'], 'br');
      assert.deepEqual(brotliDecompressSync(get.body), data);
    } else {
      assert.equal(get.headers.Vary, undefined);
      assert.equal(get.headers['Content-Encoding'], undefined);
      assert.deepEqual(get.body, data);
    }
  }
  const { res } = await request(server, '/style.css', 'GET', { 'accept-encoding': '*;q=1, identity;q=0' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Encoding'], undefined);
  assert.deepEqual(res.body, Buffer.alloc(1024, 32));
});

test('owned help fallback honors identity preferences for GET and HEAD', async t => {
  const root = await owned(t);
  const asset = helpAssetPaths.find(name => name.startsWith('help/generated/article-'));
  assert.ok(asset);
  const file = path.join(root, asset);
  await mkdir(path.dirname(file), { recursive: true });
  const plain = Buffer.from('{"title":"Owned negotiated JSON"}');
  const server = createPreview('local', root);
  t.after(() => server.close());
  const url = '/' + asset;

  for (const header of ['br, identity;q=0', 'identity;q=0', 'br;q=0, identity;q=0']) {
    for (const method of ['GET', 'HEAD']) {
      const { res } = await request(server, url, method, { 'accept-encoding': header });
      assert.equal(res.status, 404, `${method} ${header}`);
      assert.equal(res.headers.Vary, 'Accept-Encoding', `${method} ${header}`);
      assert.equal(res.body.length, 0);
    }
  }
  await writeFile(file, plain);
  for (const [header, expected] of [
    ['br, identity;q=0', 406],
    ['br, *;q=0', 406],
    ['br, identity;q=0.000, *;q=0.5', 406],
    ['*;q=1, identity;q=0', 406],
    ['identity;q=0', 406],
    ['br;q=0, identity;q=0', 406],
    ['gzip, *;q=0', 406],
    ['br, *;q=0, identity;q=0.123', 200],
    ['br, identity, *;q=0', 200],
    ['br, *;q=0.75', 200],
    ['br;q=0, identity;q=0.75', 200],
    ['identity;q=0.75, *;q=0', 200],
    ['', 200],
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const { res } = await request(server, url, method, { 'accept-encoding': header });
      assert.equal(res.status, expected, `${method} ${header}`);
      assert.equal(res.headers.Vary, 'Accept-Encoding');
      assert.equal(res.headers['Content-Encoding'], undefined);
      assert.deepEqual(res.body, expected === 200 && method === 'GET' ? plain : Buffer.alloc(0));
    }
  }

  const compressed = brotliCompressSync(plain);
  await writeFile(file + '.br', compressed);
  for (const [header, status, coding] of [
    ['br, identity;q=0', 200, 'br'],
    ['*;q=1, identity;q=0', 200, 'br'],
    ['gzip, *;q=0.5, identity;q=0', 200, 'br'],
    ['br;q=0, *;q=1, identity;q=0', 406],
    ['br;q=invalid, *;q=1, identity;q=0', 406],
    ['br;q=0, *;q=1', 200],
    ['br;q=invalid, *;q=1', 200],
  ]) {
    for (const method of ['GET', 'HEAD']) {
      const { res } = await request(server, url, method, { 'accept-encoding': header });
      assert.equal(res.status, status, `${method} ${header}`);
      assert.equal(res.headers.Vary, 'Accept-Encoding');
      assert.equal(res.headers['Content-Encoding'], coding);
      const expected = coding === 'br' ? compressed : plain;
      assert.deepEqual(res.body, status === 200 && method === 'GET' ? expected : Buffer.alloc(0));
    }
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

test('preview returns unavailable for file entries where it needs directories', async (t) => {
  const root = await owned(t);
  const fileHelp = await owned(t);
  const rootFile = path.join(root, 'preview-root.txt');
  const css = 'body {}';
  await writeFile(rootFile, 'preview root marker');
  await writeFile(path.join(fileHelp, 'help'), 'help directory marker');
  await writeFile(path.join(root, 'style.css'), css);

  const preview = createPreview('local', root);
  const badHelp = createPreview('local', fileHelp);
  const fileRoot = createPreview('local', rootFile);
  t.after(() => {
    preview.close();
    fileRoot.close();
    badHelp.close();
  });

  const stylesheet = (await request(preview, '/style.css')).res;
  assert.equal(stylesheet.status, 200);
  assert.equal(stylesheet.body.toString(), css);

  const article = helpAssetPaths.find((asset) => asset.startsWith('help/generated/article-'));
  assert.ok(article);
  await mkdir(path.join(root, 'help/generated'), { recursive: true });
  await writeFile(path.join(root, article), '{}');
  const presentHelp = (await request(preview, '/' + article)).res;
  assert.equal(presentHelp.status, 200);
  assert.equal(presentHelp.body.toString(), '{}');
  for (const method of ['GET', 'HEAD']) {
    const missingRoot = (await request(fileRoot, '/style.css', method)).res;
    const missingHelp = (await request(badHelp, '/' + article, method)).res;
    assert.equal(missingRoot.status, 404);
    assert.equal(missingHelp.status, 404);
    assert.equal(missingRoot.body.length, 0);
    assert.equal(missingHelp.body.length, 0);
  }
});

test('bounded asset reader returns only a complete exact-size snapshot', async () => {
  function fromBytes(value) {
    const bytes = Buffer.from(value);
    return {
      async read(buffer, offset, length, position) {
        assert.equal(offset, position);
        assert.ok(position + length <= buffer.length);
        const bytesRead = bytes.copy(buffer, offset, position, Math.min(bytes.length, position + Math.min(length, 2)));
        return { bytesRead };
      },
    };
  }

  assert.deepEqual(await readBoundedAsset(fromBytes('abc'), 3), Buffer.from('abc'));
  assert.deepEqual(await readBoundedAsset(fromBytes(''), 0), Buffer.alloc(0));
  assert.equal(await readBoundedAsset(fromBytes('ab'), 3), null);
  assert.equal(await readBoundedAsset(fromBytes('abcd'), 3), null);
});

test('bounded asset reader refuses invalid snapshot sizes and read counts', async () => {
  for (const invalidSize of [-1, 1.5, 4 * 1024 * 1024 + 1]) {
    const unread = { read() { assert.fail('invalid snapshot must be refused before reading'); } };
    assert.equal(await readBoundedAsset(unread, invalidSize), null);
  }

  for (const invalidCount of [-1, 1.5]) {
    const reader = { async read() { return { bytesRead: invalidCount }; } };
    assert.equal(await readBoundedAsset(reader, 3), null);
  }
});

test('preview entry starts only for the exact script and registers both shutdown signals', () => {
  const script = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const otherEntry = fileURLToPath(new URL('./other/server.mjs', import.meta.url));
  const signals = new EventEmitter();
  let starts = 0;
  let shutdowns = 0;
  const close = () => { shutdowns++; };
  const start = () => { starts++; return { close }; };

  runDevelopmentPreviewEntry({ entry: otherEntry, start, signals });
  assert.equal(starts, 0);
  assert.deepEqual(signals.eventNames(), []);

  runDevelopmentPreviewEntry({ entry: script, start, signals });
  assert.equal(starts, 1);
  assert.deepEqual(signals.eventNames(), ['SIGINT', 'SIGTERM']);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    assert.deepEqual(signals.listeners(signal), [close]);
    assert.equal(signals.emit(signal), true);
  }
  assert.equal(shutdowns, 2);
});

test('preview MIME selection treats an unrecognized suffix as binary data', async () => {
  const { previewContentType } = await import('./server.mjs');
  assert.equal(previewContentType('help/manifest.json'), 'application/json');
  assert.equal(previewContentType('preview.custom'), 'application/octet-stream');
});

// Close the real fixture before moving it, including on platforms that lock
// open files. Replay only its prior metadata. Refusal must precede any read.
function priorSnapshotReader(snapshot) {
  return {
    stat: async () => snapshot.expected,
    read: async () => assert.fail('stale preview selection reached the payload reader'),
  };
}

test('preview snapshots retain their original file and directory observations', async t => {
  const { capturePreviewAsset, readPreviewSnapshot } = await import('./server.mjs');
  const { open, rename } = await import('node:fs/promises');
  const root = await owned(t);
  const local = path.join(root, 'local');
  const name = 'local/entry.js';
  const file = path.join(root, name);
  const original = Buffer.from('first sample');
  await writeFile(file, original);
  assert.equal(await capturePreviewAsset(root, '.'), null);
  const snapshot = await capturePreviewAsset(root, name);
  const held = await open(file, 'r');
  try {
    assert.deepEqual(await readPreviewSnapshot(snapshot, held), original);
  } finally {
    await held.close();
  }
  const prior = priorSnapshotReader(snapshot);

  // Each operation is complete before the next observation. No timing assumption.
  await rename(local, path.join(root, 'prior'));
  await mkdir(local);
  await writeFile(file, 'next sample');
  assert.equal(await readPreviewSnapshot(snapshot, prior), null);
  const replacement = await capturePreviewAsset(root, name);
  assert.equal(await readPreviewSnapshot(replacement, prior), null);
});

test('a preview snapshot cannot supply stale bytes from a changed selection', async t => {
  const { capturePreviewAsset, readPreviewSnapshot } = await import('./server.mjs');
  const { open, rename } = await import('node:fs/promises');
  const root = await owned(t);
  const file = path.join(root, 'style.css');
  const original = Buffer.from('body {}');
  await writeFile(file, original);
  const snapshot = await capturePreviewAsset(root, 'style.css');
  const handle = await open(file, 'r');
  try {
    // A short read must be refused even when the named file is intact.
    const short = {
      stat: options => handle.stat(options),
      read: async () => ({ bytesRead: 0 }),
    };
    assert.equal(await readPreviewSnapshot(snapshot, short), null);
    assert.deepEqual(await readPreviewSnapshot(snapshot, handle), original);
  } finally {
    await handle.close();
  }

  await rename(file, path.join(root, 'prior.css'));
  await writeFile(file, 'html {}');
  assert.equal(await readPreviewSnapshot(snapshot, priorSnapshotReader(snapshot)), null);
});

test('preview asset metadata requires a contained canonical location independently of its name', async () => {
  const { bindCanonicalLocation, previewReadFlags } = await import('./server.mjs');
  const { constants } = await import('node:fs');
  const root = path.resolve('owned-preview');
  const snapshot = { directory: root, path: path.join(root, 'style.css') };
  const canonical = path.join(root, 'current.css');
  assert.equal(bindCanonicalLocation(snapshot, root, root), null);
  assert.equal(bindCanonicalLocation(snapshot, root, path.join(root + '-old', 'style.css')), null);
  assert.deepEqual(bindCanonicalLocation(snapshot, root, canonical),
    { ...snapshot, canonicalDirectory: root, canonicalPath: canonical });

  // This tests flag selection only. It does not exercise another OS.
  assert.equal(previewReadFlags('win32'), constants.O_RDONLY);
  for (const platform of ['linux', 'darwin']) {
    assert.equal(previewReadFlags(platform), constants.O_RDONLY | constants.O_NOFOLLOW);
  }
});

test('preview lifecycle coalesces reloads and shuts down both planes with offline adapters', async (t) => {
  const { default: fs } = await import('node:fs');
  const { default: http } = await import('node:http');
  const { syncBuiltinESMExports } = await import('node:module');
  const entry = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const sourceRoot = fileURLToPath(new URL('.', import.meta.url));
  const signals = new EventEmitter();
  const servers = [];
  const subscribers = [];
  const starts = [];
  const closes = [];
  let change;

  const watch = t.mock.method(fs, 'watch', (directory, options, handler) => {
    assert.equal(directory, sourceRoot);
    assert.deepEqual(options, { recursive: true });
    change = handler;
    return { close() { closes.push('watcher'); } };
  });
  t.mock.method(http, 'createServer', (handler) => {
    const index = servers.length;
    const server = {
      listeners(event) {
        assert.equal(event, 'request');
        return [handler];
      },
      listen(port, host, ready) {
        starts.push([port, host]);
        ready();
      },
      close() { closes.push(index); },
    };
    servers.push(server);
    return server;
  });
  const log = t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();

  try {
    runDevelopmentPreviewEntry({ signals });
    assert.equal(watch.mock.callCount(), 0);
    assert.deepEqual(starts, []);
    assert.deepEqual(signals.eventNames(), []);

    runDevelopmentPreviewEntry({ entry, signals });
    assert.equal(watch.mock.callCount(), 1);
    assert.deepEqual(starts, [[5180, '127.0.0.1'], [5181, '127.0.0.1']]);
    assert.deepEqual(log.mock.calls.map(({ arguments: values }) => values), [
      ['Account/operator synthetic preview: http://127.0.0.1:5180'],
      ['LOCAL client synthetic preview: http://127.0.0.1:5181'],
    ]);
    assert.match((await request(servers[0])).res.body.toString(), /Managed service demo/);
    assert.match((await request(servers[1])).res.body.toString(), /Local client/);

    for (const server of servers) subscribers.push(await request(server, '/__reload'));
    const initial = ': development hot reload\n\n';
    const reload = 'data: reload\n\n';
    const bodies = () => subscribers.map(({ res }) => res.body.toString());
    assert.deepEqual(bodies(), [initial, initial]);

    change('change', 'output/ignored.js');
    t.mock.timers.tick(120);
    assert.deepEqual(bodies(), [initial, initial]);

    change('change', 'style.css');
    t.mock.timers.tick(60);
    change('change', 'local/entry.js');
    t.mock.timers.tick(119);
    assert.deepEqual(bodies(), [initial, initial]);
    t.mock.timers.tick(1);
    assert.deepEqual(bodies(), [initial + reload, initial + reload]);

    change('change', 'style.css');
    assert.equal(signals.emit('SIGINT'), true);
    assert.equal(signals.emit('SIGTERM'), true);
    assert.deepEqual(closes, [0, 1, 'watcher']);
    assert.ok(subscribers.every(({ res }) => res.writableEnded));
    t.mock.timers.tick(120);
    assert.deepEqual(bodies(), [initial + reload, initial + reload]);
  } finally {
    for (const { req, res } of subscribers) {
      req.emit('close');
      if (!res.writableEnded) res.end();
    }
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
