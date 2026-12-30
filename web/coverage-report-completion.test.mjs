import test from 'node:test';
import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, symlink, mkdir, open, lstat, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as V from '../sdk/typescript/test/verify-coverage.mjs';

const source = fileURLToPath(new URL('../sdk/typescript/src/index.ts', import.meta.url));
const report = () => ({ [source]: { path: source, statementMap: { s: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } }, fnMap: { f: {} }, branchMap: { b: {} }, s: { s: 1 }, f: { f: 1 }, b: { b: [1, 1] } } });

test('the installed TypeScript SDK lint configuration uses type information and both complexity ceilings', async t => {
  let dependencies;
  try {
    dependencies = await lstat(new URL('../sdk/typescript/node_modules', import.meta.url));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('the dependency-free web suite does not install the TypeScript SDK dev dependencies');
    return;
  }
  assert.ok(dependencies.isDirectory(), 'the SDK dependency path must be a directory');

  const { default: config } = await import('../sdk/typescript/eslint.config.mjs');
  assert.ok(Array.isArray(config));
  const sourceConfig = config.find(entry => entry.files?.includes('src/**/*.ts'));
  assert.ok(sourceConfig, 'the SDK source must have a scoped config');
  assert.equal(sourceConfig.languageOptions.parserOptions.projectService, true);
  assert.equal(sourceConfig.languageOptions.parserOptions.tsconfigRootDir,
    fileURLToPath(new URL('../sdk/typescript', import.meta.url)));
  assert.deepEqual(sourceConfig.rules.complexity, ['error', 10]);
  assert.deepEqual(sourceConfig.rules['sonarjs/cognitive-complexity'], ['error', 10]);
});

test('owned coverage report structure is distinct from the unchanged separate100-percent gate', () => {
  assert.doesNotThrow(() => V.validateReport(report()));
  const zero = report(); zero[source].s.s = 0; assert.doesNotThrow(() => V.validateReport(zero));
  assert.equal(V.normalizeCoveragePath(pathToFileURL(source).href), source);
  assert.equal(V.normalizeCoveragePath(source), source);
});

test('every malformed report/source/map/count boundary refuses rather than treating absent hits as a pass', () => {
  for (const value of [null, [], 1, 'text', {}, { unknown: {} }, { [source]: {}, extra: {} }]) assert.throws(() => V.validateReport(value), /coverage validation failed/);
  for (const value of [null, 1, '', 'relative.ts', 'file://[bad', 'https://example.invalid/index.ts']) assert.throws(() => V.normalizeCoveragePath(value), /source identity is invalid/);
  const changes = [
    value => { value[source] = []; }, value => { value[source].path = source + '.other'; },
    ...['statementMap', 'fnMap', 'branchMap', 's', 'f', 'b'].flatMap(name => [value => { value[source][name] = {}; }, value => { value[source][name] = null; }]),
    value => { value[source].s.s = -1; }, value => { value[source].s.s = 1.5; }, value => { value[source].f.f = Number.MAX_SAFE_INTEGER + 1; },
    value => { value[source].b.b = []; }, value => { value[source].b.b = null; }, value => { value[source].b.b = [Infinity]; },
    value => { value[source].s = { unknown: 1 }; }, value => { value[source].f.other = 1; }, value => { value[source].b = { unknown: [1] }; },
  ];
  for (const mutate of changes) { const value = report(); mutate(value); assert.throws(() => V.validateReport(value), /coverage validation failed/); }
  for (const value of [NaN, Infinity, -1, 0.5, '1', null]) assert.equal(V.isCount(value), false);
  for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) assert.equal(V.isCount(value), true);
  for (const value of [null, [], 1]) assert.equal(V.isRecord(value), false);
  assert.equal(V.isRecord({}), true);
});

test('UTF-8/JSON decoding and exact-key correspondence are independent refusal boundaries', () => {
  assert.equal(V.decodeUTF8(Buffer.from('owned')), 'owned'); assert.throws(() => V.decodeUTF8(Buffer.from([255])), /not UTF-8/);
  assert.deepEqual(V.parseReport('{}'), {}); assert.throws(() => V.parseReport('{bad'), /not valid JSON/);
  assert.doesNotThrow(() => V.requireMatchingKeys([['a', 1]], [['a', 2]], 'owned'));
  assert.throws(() => V.requireMatchingKeys([['a', 1]], [], 'owned'), /do not match/);
  assert.throws(() => V.requireMatchingKeys([['a', 1]], [['b', 2]], 'owned'), /do not match/);
});

test('bounded actual owned-file reads refuse directory/symlink/oversize and preserve exact report bytes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cq-owned-coverage-')); t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'coverage.json'); const text = JSON.stringify(report()); await writeFile(file, text);
  assert.equal(await V.readBounded(file), text);
  const directory = join(root, 'directory'); await mkdir(directory); await assert.rejects(V.readBounded(directory), /not a regular file/);
  const link = join(root, 'link'); await symlink(directory, link, 'junction'); await assert.rejects(V.readBounded(link), /not a regular file/);
  const large = join(root, 'large'); await writeFile(large, Buffer.alloc(4 * 1024 * 1024 + 1)); await assert.rejects(V.readBounded(large), /byte limit/);
  await writeFile(file, Buffer.from([255])); await assert.rejects(V.readBounded(file), /not UTF-8/);
  assert.equal((await lstat(large)).size, 4 * 1024 * 1024 + 1);
});

test('controlled report IO refuses a same-file size change after the read', { concurrency: false }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cq-owned-report-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'coverage.json');
  await writeFile(file, JSON.stringify(report()));

  const probe = await open(file, 'r');
  const handlePrototype = Object.getPrototypeOf(probe);
  await probe.close();
  const originalRead = handlePrototype.read;
  let truncated = false;
  handlePrototype.read = async function (...args) {
    const result = await originalRead.apply(this, args);
    if (!truncated) {
      truncated = true;
      await truncate(file, 0);
    }
    return result;
  };
  try {
    await assert.rejects(V.readBounded(file), /coverage report changed while it was read/);
    assert.equal(truncated, true);
  } finally {
    handlePrototype.read = originalRead;
  }
});

test('held descriptor identity rejects every changed/nonregular/unsafe-integer variant using owned names', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cq-owned-descriptor-')); let ownedHandle; t.after(async () => { await ownedHandle?.close(); await rm(root, { recursive: true, force: true }); });
  const file = join(root, 'profile'); await writeFile(file, 'owned'); const original = await lstat(file); const handle = ownedHandle = await open(file, 'r');
  assert.equal(await V.requireStableReport(file, original, handle).then(value => value.ino), original.ino);
  const info = changes => ({ isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 2, ...changes });
  assert.equal(V.sameRegularFile(info({}), info({})), true);
  for (const changed of [{ isFile: () => false }, { isSymbolicLink: () => true }, { dev: 3 }, { ino: 3 }, { dev: NaN }, { ino: 0.5 }]) {
    assert.equal(V.sameRegularFile(info({}), info(changed)), false);
    assert.equal(V.sameRegularFile(info(changed), info({})), false);
  }
  await assert.rejects(V.requireStableReport(file, original, { stat: async () => ({ ...original, isFile: () => true, isSymbolicLink: () => false, ino: original.ino + 1 }) }), /changed while it was read/);
});

test('readAtMost enforces true4MiB including one sentinel byte and repeated partial reads', async () => {
  const bytes = Buffer.from('owned'); let position = 0;
  const small = { async read(target, offset, count) { const size = Math.min(2, count, bytes.length - position); bytes.copy(target, offset, position, position + size); position += size; return { bytesRead: size }; } };
  assert.deepEqual(await V.readAtMost(small), bytes);
  const limit = 4 * 1024 * 1024;
  assert.equal((await V.readAtMost({ async read(target, offset, count) { const bytesRead = Math.min(count, limit - offset); target.fill(0, offset, offset + bytesRead); return { bytesRead }; } })).length, limit);
  await assert.rejects(V.readAtMost({ async read(target, offset, count) { target.fill(0, offset, offset + count); return { bytesRead: count }; } }), /byte limit/);
});

test('actual CLI main keeps exactly-one-path semantics while imported validation has no side effects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cq-cli-coverage-')); t.after(() => rm(root, { recursive: true, force: true })); const file = join(root, 'coverage.json'); await writeFile(file, JSON.stringify(report()));
  const previous = process.argv;
  try {
    for (const args of [[], [''], [file, 'extra']]) { process.argv = [process.execPath, 'verify-coverage.mjs', ...args]; await assert.rejects(V.main(), /expected one coverage report path/); }
    process.argv = [process.execPath, 'verify-coverage.mjs', file]; await V.main();
    await writeFile(file, '{bad'); await assert.rejects(V.main(), /not valid JSON/);
  } finally { process.argv = previous; }
});

test('entry detection recognizes the actual verifier through an owned symlink rather than silently skipping validation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cq-coverage-entry-')); t.after(() => rm(root, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL('../sdk/typescript/test/verify-coverage.mjs', import.meta.url));
  const aliasDirectory = join(root, 'test-alias'); await symlink(fileURLToPath(new URL('../sdk/typescript/test/', import.meta.url)), aliasDirectory, 'junction'); const alias = join(aliasDirectory, 'verify-coverage.mjs');
  assert.equal(await V.isMain(entry), true); assert.equal(await V.isMain(alias), true);
  assert.equal(await V.isMain(''), false); assert.equal(await V.isMain(join(root, 'missing')), false);
  assert.equal(await V.isMain(fileURLToPath(import.meta.url)), false);
  await assert.rejects(V.isMain('\0'), { code: 'ERR_INVALID_ARG_VALUE' });

  // Invoking the verifier via a directory alias must still reject incomplete evidence.
  const previous = process.argv;
  const file = join(root, 'coverage.json');
  try {
    process.argv = [process.execPath, alias, file];
    const incomplete = report();
    delete incomplete[source].b.b;
    await writeFile(file, JSON.stringify(incomplete));
    await assert.rejects(V.verifyEntry(), /branch.*must not be empty/);
    await writeFile(file, JSON.stringify(report()));
    await V.verifyEntry();
  } finally {
    process.argv = previous;
  }
});

test('actual owned-report verifier CLI enters its tracked module with success and refusal exit evidence', async t => {
  const { runCli, assertCliPassed } = await import('./cli-process-fixture.test.mjs');
  const root = await mkdtemp(join(tmpdir(), 'cq-owned-cli-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'coverage.json');
  const entry = fileURLToPath(new URL('../sdk/typescript/test/verify-coverage.mjs', import.meta.url));
  await writeFile(file, JSON.stringify(report()));
  const accepted = await runCli(entry, [file], { cwd: root });
  assertCliPassed(accepted, 'owned report CLI');
  assert.equal(accepted.stdout, '');
  for (const args of [[], [file, 'extra']]) {
    const refused = await runCli(entry, args, { cwd: root });
    assert.equal(refused.error, undefined); assert.equal(refused.signal, null); assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /coverage validation failed: expected one coverage report path/);
  }
  await writeFile(file, '{bad');
  const malformed = await runCli(entry, [file], { cwd: root });
  assert.equal(malformed.error, undefined); assert.equal(malformed.signal, null); assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /coverage validation failed: coverage report is not valid JSON/);
});

const sdkEntry = new URL('../sdk/conformance/typescript-mcp.mjs', import.meta.url);
const sdkPaths = Object.freeze({
  CQ_EXECUTABLE: 'inert-executable', CQ_CONFIG: 'inert-config', CQ_STATE_DIRECTORY: 'inert-state',
});
const sdkImports = [
  '@modelcontextprotocol/sdk/client/index.js', '@modelcontextprotocol/sdk/client/stdio.js',
  '@modelcontextprotocol/sdk/types.js', new URL('../sdk/typescript/dist/index.js', import.meta.url).href,
];
const sdkStubKey = 'cq.sdk-conformance.test-dependencies';

// Redirect only this entry's dependency lookups. Leave its source, the
// assertion library, the host environment and unrelated imports untouched.
async function withSyntheticConsumer(dependencies, check) {
  const source = [`const d = globalThis[${JSON.stringify(sdkStubKey)}];`,
    ...Object.keys(dependencies).map(key => `export const ${key} = d.${key};`)].join('\n');
  const stub = `data:text/javascript,${encodeURIComponent(source)}`;
  const allowed = new Set(['node:module', 'node:process', ...sdkImports]);
  assert.equal(Object.hasOwn(globalThis, sdkStubKey), false);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== sdkEntry.href || specifier === 'node:assert/strict') {
        return nextResolve(specifier, context);
      }
      assert.ok(allowed.has(specifier), `unexpected conformance import: ${specifier}`);
      return { url: stub, shortCircuit: true };
    },
  });
  try {
    globalThis[sdkStubKey] = dependencies;
    await check(await import(sdkEntry.href));
  } finally {
    hooks.deregister();
    delete globalThis[sdkStubKey];
  }
}

function inertSdk(t) {
  let expire = false;
  const events = [];
  const activeTimers = new Set();
  const signal = new AbortController().signal;
  const closed = new Error('synthetic close rejection');
  const disclosure = 'synthetic-only-not-a-credential';
  const schema = Object.freeze({ fixture: 'result schema' });
  const adapter = Object.freeze({ fixture: 'adapter' });
  let session;
  let transport;
  let timer;
  const schedule = t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 30_000);
    timer = { callback };
    activeTimers.add(timer);
    return timer;
  });
  const clear = t.mock.method(globalThis, 'clearTimeout', handle => {
    assert.ok(activeTimers.delete(handle), 'conformance cleared its own outstanding timer');
  });
  const deadline = t.mock.method(AbortSignal, 'timeout', delay => {
    assert.equal(delay, 30_000);
    events.push('deadline');
    return signal;
  });

  class StdioClientTransport {
    constructor(options) {
      assert.deepEqual(options, {
        command: sdkPaths.CQ_EXECUTABLE,
        args: ['--config', sdkPaths.CQ_CONFIG, '--state-dir', sdkPaths.CQ_STATE_DIRECTORY, 'mcp', 'serve', '--transport', 'stdio'],
        env: {},
      });
      transport = this;
    }
  }
  class Client {
    constructor(identity) {
      assert.deepEqual(identity, { name: 'cq-sdk-conformance', version: '1.0.0' });
      session = this;
    }
    async connect(selected) {
      assert.equal(selected, transport);
      events.push('connect');
      if (expire) {
        const callback = timer.callback;
        queueMicrotask(callback);
        await new Promise(() => {});
      }
    }
    async close() {
      events.push('close');
      if (expire) throw closed;
    }
  }
  class CqError extends Error {
    category = 'denied';
  }
  class CqClient {
    constructor(selected) { assert.equal(selected, adapter); }
    async discoverTools(options) {
      assert.deepEqual(options, { signal });
      events.push('discover');
      return ['read_secret', 'get_status', 'list_workloads'].map(name => ({ name }));
    }
    async listWorkloads(options) {
      assert.deepEqual(options, { signal });
      events.push('list');
      return ['demo'];
    }
    async getStatus(workload, options) {
      assert.deepEqual(options, { signal });
      events.push(`status:${workload}`);
      if (workload === 'not-granted') throw new CqError();
      return { workload };
    }
    disclosure() {
      return { async readSecret(workload, key, options) {
        assert.deepEqual([workload, key, options], ['demo', 'DEMO_API_KEY', { signal }]);
        events.push('read inert disclosure');
        return { toString: () => '[redacted]', reveal: () => disclosure };
      } };
    }
  }
  return {
    activeTimers, events,
    expireConnection() { expire = true; },
    restore() { deadline.mock.restore(); clear.mock.restore(); schedule.mock.restore(); },
    dependencies: {
      env: { ...sdkPaths },
      Client, StdioClientTransport, CqClient, CqError, CallToolResultSchema: schema,
      createRequire(url) {
        assert.equal(url.href, new URL('../sdk/typescript/package.json', import.meta.url).href);
        return { resolve(specifier) { assert.ok(sdkImports.slice(0, 3).includes(specifier)); return specifier; } };
      },
      officialMCPAdapter(actualSession, actualSchema) {
        assert.equal(actualSession, session);
        assert.equal(actualSchema, schema);
        return adapter;
      },
    },
  };
}

test('the SDK conformance entry validates inputs, deadlines and denial with an inert consumer', { timeout: 5000 }, async t => {
  const fixture = inertSdk(t);
  try {
    await withSyntheticConsumer(fixture.dependencies, async ({ runConformance }) => {
      assert.deepEqual(fixture.events, ['deadline', 'connect', 'discover', 'list', 'status:demo', 'read inert disclosure', 'status:not-granted', 'close']);
      assert.equal(fixture.activeTimers.size, 0);
      fixture.events.length = 0;

      for (const missing of Object.keys(sdkPaths)) {
        const { env } = fixture.dependencies;
        delete env[missing];
        await assert.rejects(runConformance(), /missing synthetic conformance paths/);
        env[missing] = sdkPaths[missing];
      }
      assert.deepEqual(fixture.events, []);

      fixture.expireConnection();
      await assert.rejects(runConformance(), /conformance timeout: connect/);
      assert.deepEqual(fixture.events, ['deadline', 'connect', 'close']);
      assert.equal(fixture.activeTimers.size, 0);
    });
  } finally {
    fixture.restore();
  }
});
