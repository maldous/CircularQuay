import { helpAssetPaths } from './help/assets.js';
import http from 'node:http';
import { lstat, open, realpath } from 'node:fs/promises';
import { constants, watch } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { brotliCompress, constants as zlibConstants } from 'node:zlib';
import { promisify } from 'node:util';

const compressBrotli = promisify(brotliCompress);

const root = fileURLToPath(new URL('.', import.meta.url));
const shared = new Set(['ui.js', 'presentation.js', 'presentation-entry.js', 'presentation-preferences.js', 'presentation-bootstrap.js', 'style.css', 'logo.png', 'logo-light.svg', 'logo-dark.svg', 'help-launcher.js', 'help-release.js', 'help.js', 'help-store.js', 'help-contract.js', 'help-search.js', 'help-page.js', 'help.html', ...helpAssetPaths]);
const planes = new Set(['local', 'remote']);
const assets = {
  local: new Set(['local/entry.js', 'local/model.js', 'local/workbench.js', 'local/configuration.js', 'local/schema-tools.js', 'local/policy-schema.json', 'local/linux-example.json']),
  remote: new Set(['remote/entry.js', 'remote/model.js']),
};
const types = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.html': 'text/html' };
const listeners = new Set();
const maximumAssetBytes = 4 * 1024 * 1024;
const maximumReloadListeners = 32;

function positiveQuality(parameter) {
  const weight = /^q=(0(?:\.[0-9]{1,3})?|1(?:\.0{1,3})?)$/i.exec(parameter.trim());
  return weight !== null && Number(weight[1]) > 0;
}

export function acceptsBrotliEncoding(header) {
  return String(header || '').split(',').some(encoding => {
    const [coding, ...parameters] = encoding.trim().split(';');
    if (coding.toLowerCase() !== 'br' || parameters.length > 1) return false;
    // No weight means the client accepts the coding at its default quality.
    return parameters.every(positiveQuality);
  });
}

function negotiateImmutableHelp(header) {
  const preferences = new Map();
  for (const entry of String(header || '').split(',')) {
    const coding = entry.trim().split(';', 1)[0].trim().toLowerCase();
    let accepted;
    if (coding === 'br') {
      // A malformed explicit Brotli preference cannot inherit a wildcard.
      accepted = acceptsBrotliEncoding(entry);
    } else {
      const match = /^(?:identity|\*)(?:\s*;\s*q=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?))?$/i.exec(entry.trim());
      if (!match) continue;
      accepted = match[1] === undefined || Number(match[1]) > 0;
    }
    preferences.set(coding, preferences.get(coding) === true || accepted);
  }
  const wildcard = preferences.get('*');
  return {
    brotli: preferences.get('br') ?? wildcard ?? false,
    identity: preferences.get('identity') ?? wildcard ?? true,
  };
}

export function previewContentType(name) {
  return types[extname(name)] || 'application/octet-stream';
}

function isContained(directory, path) {
  const remainder = relative(directory, path);
  return remainder !== '' && remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder);
}

function sameIdentity(expected, actual) {
  // Bigint stats preserve native 64-bit IDs. An unavailable inode cannot prove
  // identity; fail closed instead of treating two placeholder IDs as a match.
  return typeof expected.ino === 'bigint' && expected.ino > 0n &&
    typeof actual.ino === 'bigint' && actual.ino > 0n &&
    expected.dev === actual.dev && expected.ino === actual.ino;
}

function sameFileSnapshot(expected, actual) {
  return actual.isFile() && !actual.isSymbolicLink() && sameIdentity(expected, actual) &&
    expected.size === actual.size && expected.mtimeNs === actual.mtimeNs && expected.ctimeNs === actual.ctimeNs;
}

// Capture path identity separately from reading a descriptor. A snapshot is
// evidence about a named preview asset only at the instant of observation.
export async function capturePreviewAsset(directory, name, allowMissingLeaf = false) {
  const path = resolve(directory, name);
  if (!isContained(directory, path)) return null;
  const parents = [];
  const rootInfo = await lstat(directory, { bigint: true });
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || !sameIdentity(rootInfo, rootInfo)) return null;
  parents.push({ path: directory, info: rootInfo });
  let current = directory;
  let expected;
  const components = name.split('/');
  for (const [index, component] of components.entries()) {
    current = join(current, component);
    let info;
    try {
      info = await lstat(current, { bigint: true });
    } catch (error) {
      // ENOENT permits a plain fallback only if the captured parents still
      // identify the same directories.
      if (allowMissingLeaf && index === components.length - 1 && error.code === 'ENOENT' &&
          await assetParentsMatch(parents)) return null;
      throw error;
    }
    if (info.isSymbolicLink() || !sameIdentity(info, info)) return null;
    if (index < components.length - 1) {
      if (!info.isDirectory()) return null;
      parents.push({ path: current, info });
    } else {
      if (!info.isFile()) return null;
      expected = info;
    }
  }
  const [canonicalDirectory, canonicalPath] = await Promise.all([realpath(directory), realpath(path)]);
  return bindCanonicalLocation({ path, directory, expected, parents }, canonicalDirectory, canonicalPath);
}

// A resolved location must satisfy containment independently of its lexical name.
export function bindCanonicalLocation(snapshot, canonicalDirectory, canonicalPath) {
  if (!isContained(canonicalDirectory, canonicalPath)) return null;
  return { ...snapshot, canonicalDirectory, canonicalPath };
}

async function assetParentsMatch(parents) {
  for (const parent of parents) {
    const current = await lstat(parent.path, { bigint: true });
    if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(parent.info, current)) return false;
  }
  return true;
}

async function assetPathMatches(trusted) {
  if (!await assetParentsMatch(trusted.parents)) return false;
  const named = await lstat(trusted.path, { bigint: true });
  if (!sameFileSnapshot(trusted.expected, named)) return false;
  const [directory, path] = await Promise.all([realpath(trusted.directory), realpath(trusted.path)]);
  return directory === trusted.canonicalDirectory && path === trusted.canonicalPath && isContained(directory, path);
}

// The Windows implementation depends on the path and file identity checks on
// both sides of the read. It does not have the POSIX no-follow open flag.
export function previewReadFlags(platform) {
  return constants.O_RDONLY | (platform === 'win32' ? 0 : constants.O_NOFOLLOW);
}

async function readTrustedAsset(directory, name, { allowMissingLeaf = false } = {}) {
  const trusted = await capturePreviewAsset(directory, name, allowMissingLeaf);
  if (!trusted) return null;
  const file = await open(trusted.path, previewReadFlags(process.platform));
  try {
    // Wait for both identity checks before closing the descriptor.
    return await readPreviewSnapshot(trusted, file);
  } finally {
    await file.close();
  }
}

// The caller owns the handle. Verify the captured name, parent directories
// and open descriptor on both sides of the bounded read.
export async function readPreviewSnapshot(trusted, file) {
  const opened = await file.stat({ bigint: true });
  // Compare the descriptor to the PRE-open file snapshot before reading any
  // payload. Post-open pathname and fd agreement alone does not prove trust.
  if (!sameFileSnapshot(trusted.expected, opened) || opened.size < 0n || opened.size > BigInt(maximumAssetBytes)) return null;
  if (!await assetPathMatches(trusted)) return null;
  const bytes = await readBoundedAsset(file, Number(opened.size));
  const after = await file.stat({ bigint: true });
  if (!bytes || !sameFileSnapshot(opened, after) || !await assetPathMatches(trusted)) return null;
  return bytes;
}

// This value-level predicate is independently useful at bounded-read adapters.
// Testing malformed numbers does not assert that Node emitted them from fs.read.
export function isValidAssetReadCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export { sameIdentity as matchesAssetIdentityRecord, isContained as isContainedAssetPath };

// Read exactly the snapshot size, allowing one extra byte to detect a length
// mismatch. The caller owns the positional read adapter and its lifetime.
export async function readBoundedAsset(file, expectedSize) {
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > maximumAssetBytes) return null;
  const buffer = Buffer.alloc(Math.min(expectedSize + 1, maximumAssetBytes + 1));
  let read = 0;
  while (read < buffer.length) {
    const result = await file.read(buffer, read, buffer.length - read, read);
    if (!isValidAssetReadCount(result.bytesRead)) return null;
    if (result.bytesRead === 0) break;
    read += result.bytesRead;
  }
  return read === expectedSize ? buffer.subarray(0, read) : null;
}

export function reloadablePath(name) {
  const path = String(name).replaceAll('\\', '/');
  return !path.startsWith('output/') && /\.(?:js|mjs|css|json)$/.test(path);
}

export function requestURL(value) {
  try {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || value.includes('#') || value.includes('?') || /%(?![0-9A-Fa-f]{2})/.test(value)) return null;
    const url = new URL(value, 'http://localhost');
    return url.origin === 'http://localhost' && !url.search ? url : null;
  } catch { return null; }
}

// Each preview owns its encoded-byte cache and shares concurrent encodes.
export function createAssetEncoder(compress = compressBrotli) {
  const encodings = new Map();
  const pendingEncodings = new Map();
  let encodedBytes = 0;
  return async function encodedAsset(bytes) {
    const key = createHash('sha256').update(bytes).digest('hex');
    if (encodings.has(key)) return encodings.get(key);
    if (pendingEncodings.has(key)) return pendingEncodings.get(key);
    if (pendingEncodings.size >= 4) return null;
    const pending = compress(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }).then(encoded => {
      if (encoded.length >= bytes.length) return null;
      while (encodings.size && (encodings.size >= 32 || encodedBytes + encoded.length > 2 * 1024 * 1024)) {
        const first = encodings.keys().next().value;
        encodedBytes -= encodings.get(first).length;
        encodings.delete(first);
      }
      if (encoded.length <= 2 * 1024 * 1024) { encodings.set(key, encoded); encodedBytes += encoded.length; }
      return encoded;
    }).catch(() => null).finally(() => pendingEncodings.delete(key));
    pendingEncodings.set(key, pending);
    return pending;
  };
}

export function createPreview(plane, sourceRoot = root) {
  if (!planes.has(plane)) throw new TypeError('preview plane');
  const directory = resolve(sourceRoot);
  // Cache only encoded public bytes, after each request's trusted file read.
  const encodedAsset = createAssetEncoder();
  return http.createServer(async (request, response) => {
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    };
    const reject = (status) => { response.writeHead(status, headers); response.end(); };
    if (!['GET', 'HEAD'].includes(request.method)) return reject(405);
    const url = requestURL(request.url);
    if (!url) return reject(400);
    if (url.pathname === '/__reload') {
      if (request.method === 'HEAD') {
        response.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream' });
        return response.end();
      }
      if (listeners.size >= maximumReloadListeners) return reject(503);
      response.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      response.write(': development hot reload\n\n');
      listeners.add(response);
      request.on('close', () => listeners.delete(response));
      return;
    }
    const name = url.pathname.slice(1);
    if (!name) {
      response.writeHead(200, { ...headers, 'Content-Type': 'text/html' });
      response.end(`<!doctype html><html lang="en" data-theme="system"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title lang="en">CircularQuay · ${plane === 'local' ? 'Local client' : 'Managed service demo'}</title><link rel="icon" type="image/svg+xml" href="/logo-light.svg"><script src="/presentation-bootstrap.js"></script><link rel="stylesheet" href="/style.css"><link rel="modulepreload" href="/presentation.js"><link rel="modulepreload" href="/presentation-preferences.js"><script type="module" src="/presentation-entry.js"></script></head><body><div id="app"></div><script type="module" src="/${plane}/entry.js"></script></body></html>`);
      return;
    }
    return respondWithPreviewAsset(request, response, {
      directory, plane, name, headers, reject, encodedAsset,
    });
  });
}

async function respondWithPreviewAsset(request, response, {
  directory, plane, name, headers, reject, encodedAsset,
}) {
  // Serving roots are explicit and disjoint: no repository browsing or local-client module on remote.
  if (!shared.has(name) && !assets[plane].has(name)) return reject(404);
  try {
    const immutableHelp = /^help\/generated\/.+-[a-f0-9]{64}\.json$/.test(name);
    const encoding = request.headers['accept-encoding'];
    const helpEncodings = immutableHelp ? negotiateImmutableHelp(encoding) : null;
    const acceptsBrotli = helpEncodings ? helpEncodings.brotli : acceptsBrotliEncoding(encoding);
    if (immutableHelp) headers.Vary = 'Accept-Encoding';
    const compressed = immutableHelp && acceptsBrotli
      ? readTrustedAsset(directory, name + '.br', { allowMissingLeaf: true }) : null;
    let bytes = await compressed;
    if (bytes) headers['Content-Encoding'] = 'br';
    else bytes = await readTrustedAsset(directory, name);
    if (!bytes) return reject(404);
    if (helpEncodings && !headers['Content-Encoding'] && !helpEncodings.identity) return reject(406);
    if (/\.(?:js|css)$/.test(name) && bytes.length >= 1024) {
      headers.Vary = 'Accept-Encoding';
      if (acceptsBrotli) {
        const encoded = await encodedAsset(bytes);
        if (encoded) { bytes = encoded; headers['Content-Encoding'] = 'br'; }
      }
    }
    if (immutableHelp) headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    response.writeHead(200, { ...headers, 'Content-Type': previewContentType(name) });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch { reject(404); }
}

// The direct CLI retains its two fixed loopback ports. Library callers can
// exercise the same watcher/lifecycle against an owned fixture on ephemeral ports.
export function startDevelopmentPreview({ sourceRoot = root, ports = [5180, 5181] } = {}) {
  let reloadTimer;
  const watcher = watch(sourceRoot, { recursive: true }, (_event, name) => {
    if (!reloadablePath(name)) return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      for (const response of listeners) response.write('data: reload\n\n');
    }, 120);
  });
  const servers = [createPreview('remote', sourceRoot), createPreview('local', sourceRoot)];
  servers.forEach((server, index) => server.listen(ports[index], '127.0.0.1', () => {
    console.log(`${index ? 'LOCAL client' : 'Account/operator'} synthetic preview: http://127.0.0.1:${ports[index]}`);
  }));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    listeners.forEach(response => response.end());
    servers.forEach(server => server.close());
    watcher.close();
    clearTimeout(reloadTimer);
  };
  return { servers, watcher, close };
}

export function runDevelopmentPreviewEntry({
  entry = process.argv[1], start = startDevelopmentPreview, signals = process,
} = {}) {
  if (entry !== fileURLToPath(import.meta.url)) return;
  const preview = start();
  signals.on('SIGINT', preview.close);
  signals.on('SIGTERM', preview.close);
}

runDevelopmentPreviewEntry();
