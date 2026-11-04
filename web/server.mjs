import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { watch } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, extname } from 'node:path';

const root = fileURLToPath(new URL('.', import.meta.url));
const shared = new Set(['ui.js', 'style.css', 'logo.png']);
const types = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json' };
const listeners = new Set();

export function createPreview(plane) {
  return http.createServer(async (request, response) => {
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    };
    const reject = (status) => { response.writeHead(status, headers); response.end(); };
    if (!['GET', 'HEAD'].includes(request.method)) return reject(405);
    const url = new URL(request.url, 'http://localhost');
    if (url.search) return reject(400);
    if (url.pathname === '/__reload') {
      response.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      response.write(': development hot reload\n\n');
      listeners.add(response);
      request.on('close', () => listeners.delete(response));
      return;
    }
    const name = url.pathname.slice(1);
    if (!name) {
      response.writeHead(200, { ...headers, 'Content-Type': 'text/html' });
      response.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CircularQuay · ${plane === 'local' ? 'Local client' : 'Managed service demo'}</title><link rel="stylesheet" href="/style.css"></head><body><div id="app"></div><script type="module" src="/${plane}/entry.js"></script></body></html>`);
      return;
    }
    // Serving roots are explicit and disjoint: no repository browsing or local-client module on remote.
    if (!shared.has(name) && !new Set([`${plane}/entry.js`, `${plane}/model.js`, ...(plane === 'local' ? ['local/workbench.js', 'local/configuration.js', 'local/schema-tools.js', 'local/policy-schema.json', 'local/linux-example.json'] : [])]).has(name)) return reject(404);
    try {
      const path = resolve(root, name);
      if (!(await stat(path)).isFile()) return reject(404);
      const bytes = await readFile(path);
      response.writeHead(200, { ...headers, 'Content-Type': types[extname(name)] || 'application/octet-stream' });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    } catch { reject(404); }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let reloadTimer;
  const watcher = watch(root, { recursive: true }, (_event, name) => {
    if (String(name).startsWith('output/') || !/\.(?:js|mjs|css|json)$/.test(String(name))) return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      for (const response of listeners) response.write('data: reload\n\n');
    }, 120);
  });
  const servers = [createPreview('remote'), createPreview('local')];
  servers.forEach((server, index) => server.listen(5180 + index, '127.0.0.1', () => {
    console.log(`${index ? 'LOCAL client' : 'Account/operator'} synthetic preview: http://127.0.0.1:${5180 + index}`);
  }));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    for (const response of listeners) response.end();
    servers.forEach(server => server.close());
    watcher.close();
    clearTimeout(reloadTimer);
  });
}
