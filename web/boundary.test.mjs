import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPreview } from './server.mjs';

test('remote preview cannot serve client/config/source files or accept configuration uploads', async () => {
  const server = createPreview('remote');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ['/local/model.js', '/local/entry.js', '/local/workbench.js', '/local/configuration.js', '/local/schema-tools.js', '/local/policy-schema.json', '/local/linux-example.json', '/output/playwright/workbench-export.json', '/docs/configuration.md', '/.git/config', '/api/config', '/remote/../local/model.js']) {
      assert.equal((await fetch(base + path)).status, 404, path);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = await fetch(base + '/api/config', { method, body: 'SYNTHETIC_CONFIG_DO_NOT_TRANSPORT' });
      assert.equal(result.status, 405);
    }
    assert.equal((await fetch(base + '/?config=SYNTHETIC')).status, 400);
    const response = await fetch(base + '/');
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(await response.text(), /remote\/entry.js/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('local client is served separately without remote account modules', async () => {
  const server = createPreview('local');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(base + '/remote/model.js')).status, 404);
    assert.equal((await fetch(base + '/local/model.js')).status, 200);
    assert.match(await (await fetch(base + '/')).text(), /local\/entry.js/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
