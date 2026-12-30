import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { assets, handleRequest } from './server.mjs';
import { readSitePage } from './render-site-header.mjs';

class Response extends Writable {
  constructor() { super(); this.chunks = []; }
  _write(chunk, encoding, callback) { this.chunks.push(Buffer.from(chunk)); callback(); }
  writeHead(status, headers) { this.status = status; this.headers = headers; }
}

async function request(url, method = 'GET') {
  const response = new Response();
  const done = once(response, 'finish');
  await handleRequest({ url, method }, response);
  await done;
  return response;
}

test('closed preview refuses an allowlisted directory rather than serving an index or stream', async () => {
  const route = '/coverage-directory';
  assets.set(route, 'client-help');
  try {
    const response = await request(route);
    assert.equal(response.status, 404);
    assert.equal(Buffer.concat(response.chunks).toString(), 'Not Found');
    assert.equal(response.headers['X-Content-Type-Options'], 'nosniff');
  } finally {
    assets.delete(route);
  }
});

test('closed preview reports a removed registered synthetic asset as not found', async () => {
  const route = '/coverage-missing-file';
  assets.set(route, 'client-help/removed-by-fixture.txt');
  try {
    const response = await request(route);
    assert.equal(response.status, 404);
    assert.equal(Buffer.concat(response.chunks).toString(), 'Not Found');
    assert.equal(response.headers['X-Content-Type-Options'], 'nosniff');
  } finally {
    assets.delete(route);
  }
});

test('rendered landing pages preserve the byte length and type for GET and HEAD', async () => {
  const page = await readSitePage('explore.html');
  const get = await request('/explore');
  const head = await request('/explore.html', 'HEAD');
  assert.equal(get.status, 200);
  assert.equal(head.status, 200);
  assert.equal(get.headers['Content-Length'], page.length);
  assert.deepEqual(head.headers, get.headers);
  assert.equal(get.headers['Content-Type'], 'text/html; charset=utf-8');
  assert.deepEqual(Buffer.concat(get.chunks), page);
  assert.equal(head.chunks.length, 0);
});
