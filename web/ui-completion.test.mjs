import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createBrowserPresentation } from './presentation-preferences.js';
import { browser, Element } from './coverage-dom-fixture.test.mjs';
import { start, brandMarkup } from './ui.js';
import { model as localModel } from './local/model.js';
import { model as remoteModel } from './remote/model.js';
import { parseDocument, replacePolicy } from './local/schema-tools.js';

function fixture(t, plane = 'local', options = {}) {
  const x = browser(t, { hash: plane === 'local' ? '#/configuration' : '#/account/overview', ...options });
  globalThis.fetch = async path => { assert.equal(path, '/local/policy-schema.json'); return { ok: true, json: async () => JSON.parse(readFileSync(new URL('./local/policy-schema.json', import.meta.url))) }; };
  const source = plane === 'local' ? localModel : remoteModel; const model = structuredClone(source); const observed = {};
  model.parseDocument = parseDocument; model.replacePolicy = replacePolicy;
  for (const name of ['configuration', 'workbench']) model[name] = (root, state, hooks) => { observed.state = state; observed.hooks = hooks; root.innerHTML = `<main id="main">Owned ${name} delegate</main>`; };
  options.configure?.(model, observed);
  (options.startUI ?? start)(model); const root = x.document.querySelector('#app');
  const node = selector => { const result = x.document.querySelector(selector); assert.ok(result, `actual rendered ${selector}`); return result; };
  const route = value => { x.location.hash = '#/' + value; x.window.dispatchEvent({ type: 'hashchange' }); };
  const action = (name, suffix = '') => x.event(node(`[data-action="${name}"]${suffix}`), 'click', { bubbles: true });
  const change = (selector, value, type = 'change') => { const control = node(selector); control.value = value; x.event(control, type); };
  const submit = selector => x.event(node(selector), 'submit');
  const saved = () => JSON.parse(x.data.get('cq.preview.v1.' + plane));
  x.beforeRestore(() => x.window.dispatchEvent({ type: 'pagehide' }));
  return { ...x, root, model, observed, node, route, action, change, submit, saved, notice: () => node('#notice').textContent };
}

test('an environment source shows no invented location in the guided source table', t => {
  const policy = {
    version: 1,
    sources: {
      environment: { type: 'env', resources: ['PREVIEW_LABEL'] },
      account: { type: 'aws-sm', account: 'preview-account', region: 'us-east-1', resources: ['sample'], identity: 'ecs' },
    },
    workloads: { preview: { mode: 'online', bindings: [{ name: 'DISPLAY_LABEL', source: 'environment', resource: 'PREVIEW_LABEL' }] } },
  };
  const x = fixture(t, 'local', { configure(model) { model.policy = policy; } });
  x.observed.hooks.save();
  x.route('sources');
  const rows = x.node('#table-content').querySelectorAll('tbody tr');
  assert.equal(rows.length, 2);
  const columns = row => row.querySelectorAll('td').slice(0, 3).map(cell => cell.textContent);
  assert.deepEqual(columns(rows[0]), ['environment', 'env', '']);
  assert.deepEqual(columns(rows[1]), ['account', 'aws-sm', 'preview-account']);
  assert.deepEqual(rows.map(row => row.querySelector('.badge').textContent), ['not connected', 'not connected']);
  assert.deepEqual(x.saved().policy, policy);
  assert.deepEqual(x.saved().events, []);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('all genuine local routes render the declared synthetic boundary and delegate only local tools', t => {
  const x = fixture(t); const initial = structuredClone(x.observed.state.policy);
  for (const route of ['landing', ...localModel.navigation.Client, 'overview', 'variables', 'not-an-allowed-route']) {
    x.route(route); assert.ok(x.root.textContent.length); assert.equal(x.root.querySelector('script'), null);
    if (['workbench', 'overview', 'variables'].includes(route)) assert.match(x.root.textContent, /Owned workbench/);
  }
  assert.deepEqual(x.observed.state.policy, initial); assert.equal(x.sources.length, 1); assert.equal(x.sources[0].path, '/__reload');
  assert.match(brandMarkup('<synthetic>'), /&lt;synthetic&gt;/);
});

test('local overview and variables links reopen the same workbench and saved context', t => {
  const x = fixture(t);
  x.route('landing');
  assert.equal(x.node('main.demo-entry a.primary').getAttribute('href'), '#/workbench');
  assert.match(x.node('main.demo-entry .hint').textContent, /No login\. No configuration upload/);
  x.route('environments');
  const alternate = x.observed.state.collections.environments.rows.find(row => row.name !== x.observed.state.context);
  assert.ok(alternate);
  x.change('#context', alternate.name);
  const state = x.observed.state;
  const saved = x.saved();
  const writeCount = x.writes.length;

  for (const route of ['workbench', 'overview', 'variables']) {
    x.route(route);
    assert.equal(x.node('#main').textContent, 'Owned workbench delegate');
    assert.equal(x.root.querySelector('.stats'), null);
    assert.equal(x.observed.state, state);
    assert.equal(x.observed.state.context, alternate.name);
  }
  assert.deepEqual(x.saved(), saved);
  assert.equal(x.writes.length, writeCount);
});

test('all account/operator routes retain presentation-only role boundaries and no account credentials', t => {
  const x = fixture(t, 'remote');
  for (const scope of ['Account', 'Operator']) for (const key of remoteModel.navigation[scope]) {
    x.route(scope.toLowerCase() + '/' + key); assert.ok(x.root.textContent.length); assert.match(x.root.textContent, /synthetic|demo|preview/i); assert.equal(x.root.querySelector('input[type=password]'), null);
  }
  x.route('account/overview'); assert.match(x.root.textContent, /No changes yet/); x.action('event'); assert.equal(x.saved().events.length, 1); assert.equal(x.saved().events[0].target, 'customer-1');
  x.route('account/unavailable'); assert.match(x.root.textContent, /Page not found/);
});

test('overview shortcuts lead only to available collection pages', t => {
  const x = fixture(t, 'remote', { configure(model) {
    delete model.collections.billing;
    model.navigation.Operator = model.navigation.Operator.filter(page => page !== 'operations');
  } });
  const shortcuts = () => [...x.node('.quick-links').querySelectorAll('a')].map(link => [
    link.getAttribute('href'), link.textContent.replace(/\s*↗$/, ''),
  ]);
  const account = shortcuts();
  x.route('operator/overview');
  const operator = shortcuts();
  assert.deepEqual({ account, operator }, {
    account: [['#/account/profiles', 'Profiles'], ['#/account/usage', 'Usage & history']],
    operator: [['#/operator/customers', 'Customers'], ['#/operator/grants', 'Access grants & windows']],
  });
  for (const [href, title] of [...account, ...operator]) {
    x.route(href.slice(2));
    assert.equal(x.node('[aria-current="page"]').getAttribute('href'), href);
    assert.equal(x.node('#main h1').textContent, title);
  }
  assert.deepEqual(x.writes, []);
});

test('each declared persona limits local presentation controls without granting server authority', t => {
  const x = fixture(t, 'remote');
  const accountWriters = new Set(['Account owner', 'Enterprise administrator', 'Global administrator']);
  const operatorWriters = { 'Service operator': 'operations', 'Billing specialist': 'billing', 'Product owner': 'customers' };
  for (const persona of remoteModel.personas) {
    for (const [scope, key] of [['account', 'support'], ['operator', 'customers'], ['operator', 'operations'], ['operator', 'billing']]) {
      if (!remoteModel.navigation[scope === 'account' ? 'Account' : 'Operator'].includes(key)) continue;
      x.route(scope + '/' + key); x.change('#persona', persona);
      const permitted = scope === 'account' ? accountWriters.has(persona) || persona === 'Support specialist' : persona === 'Global administrator' || operatorWriters[persona] === key;
      const writable = permitted && !remoteModel.collections[key].readonly;
      assert.equal(Boolean(x.root.querySelector('[data-action=create]')), writable, `${scope}/${key}/${persona}`);
      if (!permitted) assert.match(x.root.textContent, /Read-only|cannot|No server authority/);
    }
  }
});

test('table state, filtering, search, inspection and local export preserve complete records', async t => {
  const x = fixture(t); x.route('environments'); const before = structuredClone(x.observed.state.collections.environments.rows);
  x.change('#view-state', 'loading'); assert.match(x.root.textContent, /Loading synthetic/);
  x.change('#view-state', 'error'); assert.match(x.root.textContent, /saved data is intact/); x.action('retry');
  x.change('#search', 'not-in-records', 'input'); assert.match(x.root.textContent, /No matching records/); x.action('clear');
  x.change('#view-state', 'empty'); assert.match(x.root.textContent, /No matching records/); x.action('clear');
  x.action('inspect'); assert.ok(x.node('#editor').open); assert.equal(x.node('#editor').querySelector('form'), null); x.action('close-dialog');
  x.action('export'); assert.deepEqual(JSON.parse(await x.exports[0].text()), before); await x.advance(1000); assert.equal(x.revoked.length, 1);
  assert.deepEqual(x.observed.state.collections.environments.rows, before);
});

test('the audit preview filters restored records by outcome and its skip link retains the route', t => {
  const storageKey = 'cq.preview.v1.remote';
  const collections = structuredClone(remoteModel.collections);
  const original = collections.audit.rows[0];
  collections.audit.rows = [original, { ...original, id: 'owned-denial', name: 'Owned refusal', outcome: 'denied' }];
  const legacyUsage = { ...collections.usage.rows[0], id: 'owned-legacy-usage', name: 'Owned usage without a state' };
  delete legacyUsage.status;
  collections.usage.rows.push(legacyUsage);
  const saved = JSON.stringify({ collections });
  const x = fixture(t, 'remote', { hash: '#/operator/audit', stored: { [storageKey]: saved } });
  assert.equal(x.node('#table-content tbody').children.length, 2);

  x.change('#filter', 'denied');
  assert.equal(x.node('#table-content tbody').children.length, 1);
  assert.match(x.node('#table-content tbody').textContent, /Owned refusal/);
  x.change('#search', 'unrelated', 'input');
  assert.match(x.node('#table-content').textContent, /No matching records/);
  x.action('clear');
  assert.equal(x.node('#table-content tbody').children.length, 2);

  const skip = x.event(x.node('a.skip'), 'click', { bubbles: true });
  assert.equal(skip.defaultPrevented, true);
  assert.equal(x.document.activeElement, x.node('#main'));
  assert.equal(x.location.hash, '#/operator/audit');

  x.change('#filter', 'denied');
  x.route('account/usage');
  assert.equal(x.node('#filter').value, '');
  assert.equal(x.node('#table-content tbody').children.length, collections.usage.rows.length);
  const legacy = [...x.node('#table-content tbody').children].find(row => row.textContent.includes(legacyUsage.name));
  assert.equal(legacy.querySelector('.badge').textContent, '');
  x.change('#filter', 'denied');
  assert.equal(x.node('#table-content tbody').children.length, 1);
  assert.match(x.node('#table-content tbody').textContent, /Access 0001/);
  assert.equal(x.data.get(storageKey), saved);
  assert.deepEqual(x.writes, []);
});

test('create/edit duplicate refusal/delete confirmation change only browser collection and safe audit metadata', async t => {
  const x = fixture(t); x.route('environments'); const collection = x.observed.state.collections.environments; const count = collection.rows.length;
  x.action('create'); x.node('#record-form [name=name]').value = collection.rows[0].name; x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /already exists/); assert.equal(collection.rows.length, count);
  x.node('#record-form [name=name]').value = 'owned-fixture'; x.submit('#record-form'); await x.drain(); assert.equal(collection.rows.length, count + 1);
  const created = collection.rows.at(-1); x.action('edit', `[data-id="${created.id}"]`); x.node('#record-form [name=name]').value = '<owned-edit>'; x.submit('#record-form'); await x.drain(); assert.equal(collection.rows.at(-1).name, '<owned-edit>'); assert.equal(x.root.querySelector('owned-edit'), null);
  x.action('edit', `[data-id="${created.id}"]`); x.action('delete', `[data-id="${created.id}"]`); x.submit('#confirmation'); await x.drain(); assert.equal(collection.rows.length, count);
  const audit = x.observed.state.events; assert.equal(audit.length, 3); assert.deepEqual(Object.keys(audit[0]).sort(), ['actor', 'id', 'name', 'outcome', 'target', 'time']); assert.ok(!JSON.stringify(audit).includes('owned-edit'));
});

test('unavailable saved preview records cannot open a misleading editor', t => {
  const collections = structuredClone(localModel.collections);
  delete collections.integrations.rows[0].id;
  const key = 'cq.preview.v1.local';
  const saved = JSON.stringify({ collections });
  const x = fixture(t, 'local', { hash: '#/integrations', stored: { [key]: saved } });
  const attempts = [];
  for (const action of ['inspect', 'edit']) {
    x.action(action, '[data-id=""]');
    const dialog = x.node('#editor');
    attempts.push([dialog.open, x.notice()]);
    if (dialog.open) x.action('close-dialog');
  }
  assert.deepEqual(attempts, [
    [false, 'This preview record is unavailable.'],
    [false, 'This preview record is unavailable.'],
  ]);
  assert.equal(x.document.activeElement, x.node('#notice'));

  const record = collections.integrations.rows[1];
  x.action('inspect', `[data-id="${record.id}"]`);
  assert.equal(x.node('#dialog-title').textContent, record.name);
  assert.equal(x.node('#editor').querySelector('form'), null);
  x.action('close-dialog');
  x.action('edit', `[data-id="${record.id}"]`);
  assert.equal(x.node('#record-form [name="name"]').value, record.name);
  x.action('close-dialog');
  x.action('create');
  assert.equal(x.node('#dialog-title').textContent, 'Create a synthetic record');
  assert.equal(x.node('#record-form [name="scope"]').value, '');
  assert.equal(x.data.get(key), saved);
  assert.deepEqual(x.writes, []);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('the support draft editor presents multiline text and Cancel preserves the saved record', t => {
  const summary = 'Owned first line\n<fixture> & second line';
  const x = fixture(t, 'remote', { configure(model) { model.collections.support.rows[0].summary = summary; } });
  x.route('account/support');
  const editor = x.node('#editor');
  const first = x.model.collections.support.rows[0];
  x.action('inspect', `[data-id="${first.id}"]`);
  assert.match(editor.textContent, /<fixture> & second line/);
  assert.equal(editor.querySelector('fixture'), null);
  assert.equal(editor.querySelector('textarea'), null);
  x.action('close-dialog');

  x.action('edit', `[data-id="${first.id}"]`);
  const field = x.node('#record-form textarea[name="summary"]');
  assert.equal(field.value, summary);
  assert.equal(field.getAttribute('maxlength'), '1000');
  assert.equal(field.hasAttribute('required'), true);
  field.value = 'Unsaved diagnostic note';
  x.event(x.node('#record-form .dialog-actions [data-action="close-dialog"]'), 'click', { bubbles: true });
  assert.equal(editor.open, false);

  x.action('create');
  assert.equal(x.node('#record-form textarea[name="summary"]').value, '');
  x.action('close-dialog');
  x.action('edit', `[data-id="${first.id}"]`);
  assert.equal(x.node('#record-form textarea[name="summary"]').value, summary);
  assert.deepEqual(x.writes, []);
});

test('the numeric metadata editor displays bounds and discards an unsaved change on close', t => {
  const x = fixture(t, 'local', { configure(model) {
    model.collections.integrations.rows = [{
      id: 'owned-cli', name: 'CLI', scope: 'Owned local plan', freshness: 12, required: 'optional', status: 'demo',
    }];
  } });
  const saved = structuredClone(x.observed.state);
  x.route('integrations');
  const id = '[data-id="owned-cli"]';
  x.action('edit', id);
  const field = x.node('#record-form [name="freshness"]');
  assert.equal(field.type, 'number');
  assert.equal(field.value, '12');
  assert.equal(field.getAttribute('min'), '0');
  assert.equal(field.getAttribute('max'), '1000000');
  assert.match(field.closest('label').textContent, /Evidence maximum age/);
  field.value = '20';
  x.action('close-dialog');
  x.action('edit', id);
  assert.equal(x.node('#record-form [name="freshness"]').value, '12');
  assert.deepEqual(x.observed.state, saved);
  assert.deepEqual(x.writes, []);
});

test('the local preview preserves zero for numeric metadata', async t => {
  const entry = {
    id: 'owned-cli-age', name: 'CLI', scope: 'Local preview', freshness: 12, required: 'optional', status: 'demo',
  };
  const other = { ...entry, id: 'owned-sdk-age', name: 'Go SDK' };
  const x = fixture(t, 'local', { configure(model) { model.collections.integrations.rows = [entry, other]; } });
  const before = structuredClone(x.observed.state);
  x.route('integrations');
  x.action('edit', '[data-id="owned-cli-age"]');
  const name = x.node('#record-form [name="name"]');
  name.value = other.name;
  x.node('#record-form [name="freshness"]').value = '0';
  x.submit('#record-form');
  await x.drain();
  assert.equal(x.node('#form-error').textContent, 'A record with that name already exists in this context.');
  assert.equal(x.node('#record-form [name="freshness"]').value, '0');
  assert.deepEqual(x.writes, []);

  name.value = entry.name;
  x.submit('#record-form');
  await x.drain();
  assert.equal(x.node('#editor').open, false);
  assert.deepEqual(x.saved().collections.integrations.rows, [{ ...entry, freshness: 0 }, other]);
  assert.deepEqual(x.saved().policy, before.policy);
  assert.equal(x.saved().generation, before.generation);
  x.action('edit', '[data-id="owned-cli-age"]');
  assert.equal(x.node('#record-form [name="freshness"]').value, '0');
});

test('the read-only client signal opens a details view without edit controls', t => {
  const x = fixture(t);
  const before = structuredClone(x.observed.state);
  x.route('telemetry');
  x.action('inspect', '[data-id="signal-1"]');

  const editor = x.node('#editor');
  assert.equal(editor.open, true);
  assert.equal(editor.querySelector('h2').textContent, 'Complete generations');
  assert.deepEqual([...editor.querySelectorAll('.details dd')].map(node => node.textContent), [
    'signal-1', 'Complete generations', '1', 'synthetic',
  ]);
  assert.equal(editor.querySelector('form'), null);
  assert.equal(editor.querySelector('[data-action="edit"]'), null);
  x.action('close-dialog');
  assert.equal(editor.open, false);
  assert.deepEqual(x.observed.state, before);
  assert.deepEqual(x.writes, []);
});

test('the window editor refuses invalid preview deadlines and preserves the draft', async t => {
  const x = fixture(t);
  const saved = structuredClone(x.observed.state);
  x.route('windows');
  x.action('edit', '[data-id="window-1"]');
  const start = x.node('#record-form [name="starts"]');
  const end = x.node('#record-form [name="ends"]');
  assert.equal(start.type, 'datetime-local');
  assert.equal(end.type, 'datetime-local');
  start.value = '2027-01-01T12:00';
  end.value = '2027-01-01T11:00';
  x.submit('#record-form');
  await x.drain();

  const message = x.node('#form-error');
  assert.equal(message.getAttribute('role'), 'alert');
  assert.equal(message.textContent, 'The window end must be after its start.');
  assert.equal(x.node('#editor').open, true);
  assert.equal(start.value, '2027-01-01T12:00');
  assert.equal(end.value, '2027-01-01T11:00');
  assert.deepEqual(x.observed.state, saved);
  assert.deepEqual(x.writes, []);

  // HTML permits extended years beyond the range representable by Date.
  end.value = '999999-01-01T00:00';
  x.submit('#record-form');
  await x.drain();
  assert.equal(message.textContent, 'A finite valid deadline is required.');
  assert.equal(x.node('#editor').open, true);
  assert.equal(start.value, '2027-01-01T12:00');
  assert.equal(end.value, '999999-01-01T00:00');
  assert.deepEqual(x.observed.state, saved);
  assert.deepEqual(x.writes, []);
});

test('local variable/source constraints refuse authority widening, bad names/references and nonfinite expiry', async t => {
  const x = fixture(t); x.route('variables'); // This alias deliberately routes to the workbench.
  assert.match(x.root.textContent, /Owned workbench/);
  x.route('sources'); const source = x.observed.state.collections.sources.rows[0]; x.action('edit', `[data-id="${source.id}"]`);
  const before = structuredClone(x.observed.state.policy); x.node('#record-form [name=name]').value = 'renamed-owned-source'; x.submit('#record-form'); await x.drain();
  assert.ok(x.node('#form-error').textContent); assert.deepEqual(x.observed.state.policy, before);
  x.action('close-dialog'); x.route('inheritance'); x.action('create'); x.node('#record-form [name=name]').value = 'owned-include'; x.node('#record-form [name=sha256]').value = 'NOT-A-PIN'; x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /lowercase SHA-256/);
});

test('the local policy picker opens the file chooser and retains the unsaved draft', t => {
  const x = fixture(t);
  const saved = structuredClone(x.observed.state.policy);
  x.route('policy');
  const draft = x.node('#policy-json');
  draft.value = '{"version":1,"description":"Owned unsaved draft"}';
  x.event(draft, 'input');
  const input = x.node('#policy-import');
  assert.equal(input.type, 'file');
  assert.equal(input.getAttribute('accept'), 'application/json,.json');
  let requests = 0;
  input.addEventListener('click', () => { requests++; });
  x.action('import-policy');
  assert.equal(requests, 1);
  assert.equal(x.node('#policy-json'), draft);
  assert.equal(draft.value, '{"version":1,"description":"Owned unsaved draft"}');
  x.action('import-policy');
  assert.equal(requests, 2);
  assert.equal(x.node('#policy-json'), draft);
  x.action('discard-policy');
  assert.deepEqual(JSON.parse(x.node('#policy-json').value), saved);
  assert.deepEqual(x.observed.state.policy, saved);
  assert.deepEqual(x.writes, []);
});

test('native-policy JSON validation covers every refusal without replacing accepted policy or discarding draft', async t => {
  const x = fixture(t); x.route('policy'); const before = structuredClone(x.observed.state.policy);
  const failures = [
    ['x'.repeat(1048577), /1 MiB/], ['[]', /object with version 1/], ['{"version":2}', /version 1/],
    ['{"version":1,"unexpected":true}', /Unknown root field/], ['{"version":1,"sources":{},"workloads":{}}', /non-empty/],
    [JSON.stringify({ version: 1, sources: { a: {} }, workloads: { a: { mode: 'bad', bindings: [] } } }), /mode and non-empty/],
    [JSON.stringify({ version: 1, sources: { a: {} }, workloads: { a: { mode: 'offline', bindings: [{ name: 'bad-name', source: 'a' }] } } }), /invalid\/duplicate/],
    [JSON.stringify({ version: 1, sources: { a: {} }, workloads: { a: { mode: 'offline', bindings: [{ name: 'A', source: 'a' }, { name: 'a', source: 'a' }] } } }), /invalid\/duplicate/],
    [JSON.stringify({ version: 1, sources: { a: {} }, workloads: { a: { mode: 'offline', bindings: [{ name: 'A', source: 'missing' }] } } }), /missing source/],
    [JSON.stringify({ version: 1, sources: { a: {} }, workloads: { a: { mode: 'online', snapshot: { path: 'owned' }, bindings: [{ name: 'A', source: 'a' }] } } }), /offline snapshot/],
  ];
  for (const [text, expected] of failures) { x.change('#policy-json', text, 'input'); x.action('save-policy'); assert.match(x.node('#policy-result').textContent, expected); assert.deepEqual(x.observed.state.policy, before); }
  x.change('#policy-json', JSON.stringify({ version: 1, composition: { includes: [] } }), 'input'); x.action('validate-policy'); assert.match(x.node('#policy-result').textContent, /Preliminary/); assert.deepEqual(x.observed.state.policy, before);
  x.change('#policy-json', JSON.stringify(before), 'input'); x.action('save-policy'); assert.match(x.node('#policy-result').textContent, /Saved locally/);
  x.action('export-policy'); assert.deepEqual(JSON.parse(await x.exports[0].text()), before);
  x.change('#policy-json', '{bad', 'input'); const unload = x.event(x.window, 'beforeunload'); assert.equal(unload.defaultPrevented, true); x.sources[0].onmessage(); assert.equal(x.location.reloads, 0); assert.match(x.notice(), /export\/save or discard/);
  x.action('discard-policy'); x.sources[0].onmessage(); assert.equal(x.location.reloads, 1);
});

test('preliminary preview checks distinguish omitted local sections from a composition draft', t => {
  const x = fixture(t);
  const saved = structuredClone(x.observed.state.policy);
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error('A preliminary browser check must remain offline.');
  };
  x.route('policy');
  const textarea = x.node('#policy-json');
  const check = (document, status, message) => {
    const text = JSON.stringify(document);
    x.change('#policy-json', text, 'input');
    x.action('validate-policy');
    const result = x.node('#policy-result');
    assert.equal(result.classList.contains(status), true);
    assert.match(result.textContent, message);
    assert.equal(x.node('#policy-json'), textarea);
    assert.equal(textarea.value, text);
    assert.deepEqual(x.observed.state.policy, saved);
  };
  const workload = {
    mode: 'offline',
    bindings: [{ name: 'OWNED_SAMPLE', source: 'owned__fixture', field: 'message' }],
  };
  const composition = {
    conflicts: 'reject',
    includes: [{
      id: 'owned', namespace: 'owned', sha256: 'a'.repeat(64), file: './owned-policy.json',
      base_directory: '.', visibility: 'local',
    }],
  };
  const localSections = /Sources and workloads must be non-empty without composition/;
  check({ version: 1, workloads: { sample: workload } }, 'error', localSections);
  check({ version: 1, sources: saved.sources }, 'error', localSections);
  check({ version: 1, composition }, 'success', /Preliminary JSON\/root\/binding checks passed/);
  check({ version: 1, composition, workloads: { sample: workload } }, 'success', /Full native schema, composition/);
  check({ version: 1, sources: saved.sources, workloads: { sample: workload } }, 'error', /missing source owned__fixture/);
  check(saved, 'success', /Preliminary JSON\/root\/binding checks passed/);
  assert.equal(requests, 0);
  assert.deepEqual(x.writes, []);
});

test('native policy file reads cannot replace a newer edit or update a different route', async t => {
  const x = fixture(t);
  const original = structuredClone(x.observed.state.policy);
  const separate = { ...original, observability: { service_name: 'retained-editor' } };
  x.observed.state.nativeEditor = { original, document: separate };
  x.route('policy');

  const pending = [];
  function choosePolicy() {
    const input = x.node('#policy-import');
    x.event(input, 'change', { target: { files: [{ size: 20, text: () =>
      new Promise((resolve, reject) => pending.push({ resolve, reject })) }] } });
  }
  function policyWith(name) {
    return { ...original, observability: { service_name: name } };
  }

  choosePolicy();
  const edited = JSON.stringify(policyWith('typed-proposal'));
  x.change('#policy-json', edited, 'input');
  pending[0].resolve(JSON.stringify(policyWith('stale-file')));
  await x.drain();
  assert.equal(x.node('#policy-json').value, edited);
  assert.deepEqual(x.observed.state.policy, original);

  choosePolicy();
  choosePolicy();
  const selected = policyWith('selected-file');
  pending[2].resolve(JSON.stringify(selected));
  await x.drain();
  assert.deepEqual(JSON.parse(x.node('#policy-json').value), selected);
  assert.match(x.notice(), /Imported into local draft only/);
  pending[1].reject(new Error('Superseded synthetic read'));
  await x.drain();
  assert.match(x.notice(), /Imported into local draft only/);

  x.action('save-policy');
  assert.deepEqual(x.saved().policy, selected);
  assert.deepEqual(x.saved().nativeEditor.document, separate);
  choosePolicy();
  x.route('settings');
  pending[3].resolve(JSON.stringify(policyWith('late-after-navigation')));
  await x.drain();
  assert.ok(x.root.querySelector('#settings-form'), 'settings remains mounted');
  assert.deepEqual(x.saved().policy, selected);
  x.route('policy');
  assert.deepEqual(JSON.parse(x.node('#policy-json').value), selected);
});

test('file import boundaries, image choices, settings, identity and telemetry never make provider requests', async t => {
  const x = fixture(t); x.route('policy'); const picker = x.node('#policy-import');
  x.event(picker, 'change', { target: { files: [] } }); x.event(picker, 'change', { target: { files: [{ size: 1048577 }] } }); await x.drain(); assert.match(x.notice(), /1 MiB/);
  x.event(picker, 'change', { target: { files: [{ size: 4, text: async () => '{bad' }] } }); await x.drain(); assert.ok(x.node('#notice').className.includes('error'));
  x.route('settings');
  for (const type of ['avatar', 'brand']) {
    x.event(x.node('#' + type + '-file'), 'change', { target: { files: [] } });
    x.event(x.node('#' + type + '-file'), 'change', { target: { files: [{ size: 1, type: 'text/html' }] } }); await x.drain(); assert.match(x.notice(), /PNG, JPEG or WebP/);
    x.event(x.node('#' + type + '-file'), 'change', { target: { files: [{ size: 10, type: 'image/png' }] } }); await x.drain(); assert.match(x.notice(), /no upload/); x.action('remove-' + type);
  }
  x.node('[name=name]').value = 'Owned local profile'; x.node('[name=theme]').value = 'dark'; x.node('[name=language]').value = 'ar'; x.submit('#settings-form'); assert.equal(x.observed.state.settings.name, 'Owned local profile'); assert.equal(x.document.documentElement.dir, 'rtl'); assert.equal(x.observed.state.settings.theme, undefined);
  x.route('identity'); x.node('[name=provider]').value = 'Unsupported provider'; x.node('[name=issuer]').value = 'https://issuer.example.invalid/public-metadata'; x.submit('#identity-form'); assert.equal(x.observed.state.identity, 'unsupported'); x.action('connect-identity'); assert.equal(x.observed.state.identity, 'connecting'); await x.advance(500); assert.equal(x.observed.state.identity, 'unsupported'); x.action('disconnect-identity'); assert.equal(x.observed.state.identity, 'not configured');
  x.route('telemetry'); x.node('[name=collector]').value = 'https://collector.example.invalid'; x.submit('#telemetry-settings'); x.action('simulation'); await x.advance(3000); assert.equal(x.observed.state.events.length, 1); x.document.hidden = true; await x.advance(3000); assert.equal(x.observed.state.events.length, 1); x.document.hidden = false; x.action('simulation'); x.action('reset-signals'); assert.equal(x.timers.size, 0);
});

test('mock identity connection replaces or cancels pending local results without a provider request', async t => {
  const x = fixture(t); x.route('identity');
  const result = x.node('#identity-result');
  result.value = 'error'; x.action('connect-identity');
  result.value = 'demo'; x.action('connect-identity');
  await x.advance(500);
  assert.equal(x.observed.state.identity, 'demo');
  x.action('connect-identity'); assert.equal(x.observed.state.identity, 'connecting');
  x.action('disconnect-identity'); await x.advance(500);
  assert.equal(x.observed.state.identity, 'not configured');
  assert.equal(x.sources.length, 1);
});

test('metering, billing confirmation, revocation and role changes remain bounded synthetic operations', async t => {
  const x = fixture(t, 'remote'); x.route('account/usage'); x.action('retry-meter'); assert.match(x.notice(), /first/);
  const form = x.node('#meter-form'); form.querySelector('[name=profile]').value = remoteModel.collections.profiles.rows[0].id; form.querySelector('[name=type]').value = 'age retrieval'; form.querySelector('[name=result]').value = 'committed'; x.submit('#meter-form'); assert.equal(x.saved().collections.usage.rows[0].units, 1); const count = x.saved().collections.usage.rows.length; x.action('retry-meter'); assert.equal(x.saved().collections.usage.rows.length, count);
  x.route('account/billing'); x.action('plan'); x.submit('#confirmation'); await x.drain(); assert.equal(x.saved().plan, 'Team demo'); x.action('plan'); x.submit('#confirmation'); await x.drain(); assert.equal(x.saved().plan, 'Free demo'); x.action('cancel-plan'); x.submit('#confirmation'); await x.drain(); assert.equal(x.saved().plan, 'Cancelled demo'); x.action('portal'); x.submit('#confirmation'); await x.drain(); assert.match(x.notice(), /real portal requires/);
  x.change('#persona', 'AI agent'); const stale = new Element('button', x.document); stale.dataset.action = 'plan'; x.root.onclick({ target: stale }); assert.match(x.notice(), /cannot change billing/);
  x.route('operator/grants'); x.change('#persona', 'Global administrator'); x.action('edit'); const id = x.node('[data-action=delete]').dataset.id; x.action('delete'); x.submit('#confirmation'); await x.drain(); assert.equal(x.saved().collections.grants.rows.find(row => row.id === id).status, 'revoked');
});

test('fleet selection, migration interruption, generation preservation, audit cap and cleanup are explicit', async t => {
  const x = fixture(t); x.route('fleet'); x.action('fleet-inspect'); assert.match(x.notice(), /Select at least one/); const checkbox = x.node('[data-select]'); checkbox.checked = true; x.event(checkbox, 'change'); x.action('fleet-inspect'); assert.match(x.node('#fleet-result').textContent, /simulated result|unavailable/); x.action('fleet-refresh');
  x.route('workloads'); x.action('activate'); const generation = x.observed.state.generation; x.action('activation-failure'); assert.equal(x.observed.state.generation, generation);
  x.route('migration'); x.action('migration-failure'); assert.equal(x.observed.state.collections.migration.rows[0].status, 'blocked'); for (let index = 0; index < 8; index++) { x.action('migrate'); x.submit('#confirmation'); await x.drain(); } assert.equal(x.observed.state.collections.migration.rows[0].stage, 'reconciled');
  x.observed.state.collections.migration.rows = []; x.route('migration'); x.action('migrate'); assert.match(x.notice(), /Create a local migration plan/);
  x.route('telemetry'); for (let index = 0; index < 105; index++) { x.action('simulation'); await x.advance(3000); x.action('simulation'); } assert.equal(x.observed.state.events.length, 100);
  x.window.dispatchEvent({ type: 'pagehide' }); assert.equal(x.sources[0].closed, true); assert.equal(x.timers.size, 0);
  x.action('reset'); x.submit('#confirmation'); await x.drain(); x.route('configuration'); assert.equal(x.observed.state.events.length, 0); assert.deepEqual(x.observed.state.policy, localModel.policy);
});

test('actual guided source/create/edit/delete and workload edit preserve a full browser-valid policy atomically', async t => {
  const x = fixture(t); x.route('sources'); x.action('create');
  for (const [key, value] of Object.entries({ name: 'owned', type: 'json', location: './owned.json', domain: 'personal', identity: 'none', status: 'not connected' })) x.node('#record-form [name=' + key + ']').value = value;
  x.submit('#record-form'); await x.until(() => !!x.observed.state.policy.sources.owned); assert.deepEqual(x.observed.state.policy.sources.owned, { type: 'json', path: './owned.json' });
  const record = x.observed.state.collections.sources.rows.at(-1); x.action('edit', `[data-id="${record.id}"]`); x.node('#record-form [name=location]').value = './revised.json'; x.submit('#record-form'); await x.until(() => x.observed.state.policy.sources.owned.path === './revised.json');
  x.action('edit', `[data-id="${record.id}"]`); x.action('delete', `[data-id="${record.id}"]`); x.submit('#confirmation'); await x.until(() => !Object.hasOwn(x.observed.state.policy.sources, 'owned'));
  x.route('workloads'); x.action('edit'); x.node('#record-form [name=mode]').value = 'online'; x.submit('#record-form'); await x.until(() => x.observed.state.policy.workloads.studio.mode === 'online'); assert.ok(x.observed.state.policy.workloads.studio.bindings.length > 0);
  x.action('create'); x.node('#record-form [name=name]').value = 'empty-not-admitted'; x.submit('#record-form'); await x.until(() => !!x.node('#form-error').textContent); assert.equal(Object.hasOwn(x.observed.state.policy.workloads, 'empty-not-admitted'), false);
});

test('an unavailable guided schema leaves the form and accepted policy intact', async t => {
  const { start: startUI } = await import('./ui.js?guided-schema-feedback');
  const x = fixture(t, 'local', { startUI });
  const readBundledSchema = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('SYNTHETIC_RESPONSE_DETAIL'); };
  const state = x.observed.state;
  const policy = structuredClone(state.policy);
  const events = structuredClone(state.events);
  const writes = x.writes.length;
  x.route('sources');
  x.action('create');
  const values = { name: 'sample', type: 'json', location: './sample.json', domain: 'personal', identity: 'none', status: 'not connected' };
  for (const [key, value] of Object.entries(values)) {
    x.node(`#record-form [name=${key}]`).value = value;
  }

  x.submit('#record-form');
  await x.until(() => x.root.querySelector('#form-error')?.textContent);

  assert.equal(x.node('#form-error').textContent, 'The bundled policy schema could not be loaded. Guided changes were not saved.');
  assert.equal(x.node('#editor').open, true);
  assert.equal(x.node('#record-form [name=location]').value, './sample.json');
  assert.deepEqual(state.policy, policy);
  assert.deepEqual(state.events, events);
  assert.equal(x.writes.length, writes);

  // Retry the unchanged form with the fixture's bundled schema.
  globalThis.fetch = readBundledSchema;
  x.submit('#record-form');
  await x.until(() => !x.node('#editor').open);
  assert.deepEqual(state.policy.sources.sample, { type: 'json', path: './sample.json' });
  assert.equal(state.collections.sources.rows.filter(row => row.name === 'sample').length, 1);
  assert.equal(state.events.length, events.length + 1);
  assert.equal(state.events[0].name, 'Record created');
});

test('a guided metadata draft recovers when the bundled schema becomes available again', async t => {
  const { start: startUI } = await import('./ui.js?guided-schema-http-retry');
  const savedPath = './synthetic-values.json';
  const draftPath = './owned-draft.json';
  const schema = { properties: {
    sources: { properties: { demo: { properties: { path: { const: savedPath } } } } },
  } };
  let replacements = 0;
  const x = fixture(t, 'local', { startUI, configure(model) {
    model.policy = { version: 1, sources: { demo: { type: 'json', path: savedPath } } };
    model.collections.sources.rows = model.collections.sources.rows.filter(row => row.id === 'source-1');
    model.collections.workloads.rows = [];
    model.replacePolicy = () => {
      replacements++;
      throw new Error('The schema-refused fixture must never replace the policy.');
    };
  } });
  let requests = 0;
  let schemaReads = 0;
  let refusedSchemaReads = 0;
  let failedSchemaReads = 0;
  globalThis.fetch = async path => {
    assert.equal(path, '/local/policy-schema.json');
    requests++;
    if (requests === 1) {
      return { ok: false, json: async () => { refusedSchemaReads++; return schema; } };
    }
    if (requests === 2) {
      return { ok: true, json: async () => {
        failedSchemaReads++;
        throw new Error('Synthetic schema decoding failure');
      } };
    }
    return { ok: true, json: async () => { schemaReads++; return schema; } };
  };
  const state = x.observed.state;
  const saved = structuredClone(state);
  x.route('sources');
  const edit = () => {
    x.action('edit', '[data-id="source-1"]');
    const location = x.node('#record-form [name="location"]');
    location.value = draftPath;
    return location;
  };
  const location = edit();
  const feedback = x.node('#form-error');
  const unavailable = 'The bundled policy schema could not be loaded. Guided changes were not saved.';

  x.submit('#record-form');
  await x.until(() => feedback.textContent);
  assert.equal(feedback.textContent, unavailable);
  assert.equal(requests, 1);
  assert.equal(refusedSchemaReads, 0);
  assert.equal(schemaReads, 0);
  assert.equal(x.node('#editor').open, true);
  assert.equal(location.value, draftPath);
  assert.deepEqual(state, saved);
  assert.deepEqual(x.writes, []);

  x.submit('#record-form');
  assert.equal(requests, 2);
  await x.until(() => failedSchemaReads === 1);
  assert.equal(feedback.textContent, unavailable);
  assert.equal(location.value, draftPath);
  assert.deepEqual(state, saved);
  assert.deepEqual(x.writes, []);

  const schemaRefusal = `Guided change was not saved: /sources/demo/path: must equal "${savedPath}"`;
  x.submit('#record-form');
  assert.equal(requests, 3);
  await x.until(() => feedback.textContent === schemaRefusal);
  assert.equal(x.node('#record-form [name="location"]'), location);
  assert.equal(location.value, draftPath);

  x.action('close-dialog');
  const reopened = edit();
  x.submit('#record-form');
  await x.until(() => x.node('#form-error').textContent === schemaRefusal);
  assert.equal(reopened.value, draftPath);
  assert.equal(x.node('#editor').open, true);
  assert.equal(requests, 3);
  assert.equal(schemaReads, 1);
  assert.equal(refusedSchemaReads, 0);
  assert.equal(failedSchemaReads, 1);
  assert.equal(replacements, 0);
  assert.deepEqual(state, saved);
  assert.deepEqual(x.writes, []);
});

test('stored invalid/blocked state remains memory-local while grant/profile/scope refusals preserve account records', async t => {
  const x = fixture(t, 'remote', { stored: { 'cq.preview.v1.remote': '{bad' }, blockedStorage: true }); assert.match(x.root.textContent, /storage is unavailable/); x.action('event');
  x.setStorageBlocked(false); x.route('account/profiles'); x.action('edit'); const profile = structuredClone(remoteModel.collections.profiles.rows[0]); x.node('#record-form [name=custody]').value = 'HSM'; x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /unavailable/); x.action('close-dialog');
  x.route('operator/grants'); x.change('#persona', 'Global administrator'); x.action('edit'); const current = x.node('#record-form [name=profile]').value; x.node('#record-form [name=profile]').value = 'unknown'; x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /Unknown profile/); x.node('#record-form [name=profile]').value = current; x.node('#record-form [name=tenant]').value = 'different-tenant'; x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /Cross-tenant/); x.action('close-dialog');
  x.route('operator/roles'); x.action('edit'); x.node('#record-form [name=scope]').value = '*'; x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /explicit bounded scope/); assert.equal(profile.custody, remoteModel.collections.profiles.rows[0].custody);
});

test('actual local context and table filter controls preserve saved rows and clear simulated activation', t => {
  const x = fixture(t); x.route('environments');
  const before = structuredClone(x.observed.state.collections.environments.rows);
  const next = before.find(row => row.name !== x.observed.state.context);
  assert.ok(next, 'owned alternate local context');
  x.observed.state.generation = 'synthetic-prior-generation';
  x.change('#context', next.name);
  assert.equal(x.saved().context, next.name);
  assert.equal(x.saved().generation, 'none');
  assert.match(x.notice(), /simulated activation cleared/);
  const status = before[0].status;
  x.change('#filter', status);
  assert.match(x.root.textContent, new RegExp(`${before.filter(row => row.status === status).length} of ${before.length} records`));
  x.change('#filter', '');
  assert.match(x.root.textContent, new RegExp(`${before.length} of ${before.length} records`));
  assert.deepEqual(x.observed.state.collections.environments.rows, before);
});

test('device locale choices and Automatic in workspace settings keep presentation and the workspace separate', async t => {
  const entry = new URL('./ui.js?owned-settings-presentation', import.meta.url);
  const presentation = new URL('./presentation.js?owned-settings-presentation', import.meta.url);
  // Give this document its own presentation controller, with the original module code.
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry.href && specifier === './presentation.js') {
        return nextResolve(presentation.href, context);
      }
      return nextResolve(specifier, context);
    },
  });
  let startUI;
  try {
    ({ start: startUI } = await import(entry.href));
  } finally {
    hooks.deregister();
  }

  const x = fixture(t, 'local', { startUI, languages: ['ar-EG'], hash: '' });
  assert.match(x.root.textContent, /Environment workbench/);
  assert.equal(x.location.hash, '');
  x.route('configuration');
  x.route('settings');
  const root = x.document.documentElement;
  const key = 'cq.presentation.v1';
  const initialSettings = structuredClone(x.observed.state.settings);
  const initialPolicy = structuredClone(x.observed.state.policy);
  const controls = (language, theme) => {
    x.node('#settings-form [name="language"]').value = language;
    x.node('#settings-form [name="theme"]').value = theme;
    x.submit('#settings-form');
  };
  assert.deepEqual([root.lang, root.dir, root.dataset.theme], ['ar', 'rtl', 'system']);
  assert.equal(x.root.lang, 'en');

  controls('en', 'dark');
  assert.deepEqual([root.lang, root.dir, root.dataset.theme], ['en', 'ltr', 'dark']);
  assert.deepEqual(JSON.parse(x.data.get(key)), { version: 1, language: 'en', theme: 'dark' });
  const restored = () => createBrowserPresentation(x.window, x.window.navigator).preferences.snapshot();
  const savedDevice = restored();
  assert.deepEqual([savedDevice.language, savedDevice.theme], ['en', 'dark']);
  controls('', '');
  assert.deepEqual([root.lang, root.dir, root.dataset.theme], ['ar', 'rtl', 'system']);
  assert.deepEqual(JSON.parse(x.data.get(key)), { version: 1 });
  const automatic = restored();
  assert.deepEqual([automatic.language, automatic.theme], ['ar', 'system']);

  const saved = x.saved();
  assert.deepEqual(saved.settings, initialSettings);
  assert.deepEqual(saved.policy, initialPolicy);
  const draft = x.node('#settings-form [name="name"]');
  draft.value = 'Unsaved visible label';
  draft.focus();
  x.window.navigator.languages = ['en-NZ'];
  x.event(x.window, 'languagechange');
  assert.deepEqual([root.lang, root.dir], ['en', 'ltr']);
  assert.equal(x.document.activeElement, draft);
  assert.equal(x.node('#settings-form [name="name"]'), draft);
  assert.equal(draft.value, 'Unsaved visible label');
  assert.deepEqual(x.saved(), saved);
  assert.deepEqual(JSON.parse(x.data.get(key)), { version: 1 });
});

test('fleet table selection toggles only the displayed device count and checkboxes', t => {
  const x = fixture(t);
  const initial = structuredClone(x.observed.state);
  x.route('fleet');
  const status = () => x.node('#fleet-result').closest('.callout').textContent;
  const toggle = (id, checked) => {
    const box = x.node(`[data-select="${id}"]`);
    box.checked = checked;
    x.event(box, 'change');
    assert.equal(x.node(`[data-select="${id}"]`).checked, checked);
  };
  assert.match(status(), /0 explicitly selected devices/);
  toggle('device-1', true);
  assert.match(status(), /1 explicitly selected devices/);
  toggle('device-2', true);
  assert.match(status(), /2 explicitly selected devices/);
  toggle('device-1', false);
  assert.match(status(), /1 explicitly selected devices/);
  assert.equal(x.node('[data-select="device-2"]').checked, true);
  toggle('device-2', false);
  assert.match(status(), /0 explicitly selected devices/);
  assert.deepEqual(x.observed.state, initial);
  assert.deepEqual(x.writes, []);
});

for (const [plane, sibling, hash, defaultModel] of [
  ['local', 'remote', '#/settings', localModel],
  ['remote', 'local', '#/account/settings', remoteModel],
]) {
  test(`resetting the ${plane} preview preserves the other surface and device preferences`, async t => {
    const ownKey = `cq.preview.v1.${plane}`;
    const siblingKey = `cq.preview.v1.${sibling}`;
    const preferenceKey = 'cq.presentation.v1';
    const siblingData = JSON.stringify({ settings: { name: 'Other preview' } });
    const deviceChoices = JSON.stringify({ version: 1, language: 'en', theme: 'dark' });
    const x = fixture(t, plane, { hash, stored: {
      [ownKey]: JSON.stringify({ settings: { ...defaultModel.settings, name: 'Changed preview name' } }),
      [siblingKey]: siblingData,
      [preferenceKey]: deviceChoices,
    } });
    const name = () => x.node('#settings-form [name="name"]').value;
    assert.equal(name(), 'Changed preview name');

    x.action('reset');
    assert.match(x.node('#editor p').textContent, /only this surface.*Language and theme choices.*retained/);
    x.action('close-dialog');
    assert.equal(name(), 'Changed preview name');
    assert.deepEqual(x.writes, []);

    x.action('reset');
    x.node('#confirmation [name="approved"]').checked = true;
    x.submit('#confirmation');
    await x.drain();
    assert.equal(name(), defaultModel.settings.name);
    assert.deepEqual(x.saved().policy, defaultModel.policy ?? {});
    assert.equal(x.data.get(siblingKey), siblingData);
    assert.equal(x.data.get(preferenceKey), deviceChoices);
    assert.deepEqual(x.writes.map(([key]) => key), [ownKey]);
    assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
  });
}

test('remote surface picker changes presentation route only', t => {
  const x = fixture(t, 'remote');
  x.change('#scope', 'Operator');
  assert.equal(x.location.hash, '#/operator/overview');
  x.window.dispatchEvent({ type: 'hashchange' });
  assert.match(x.root.textContent, /OPERATOR CONSOLE/);
  assert.equal(x.root.querySelector('input[type=password]'), null);
  x.change('#scope', 'Account');
  assert.equal(x.location.hash, '#/account/overview');
  x.window.dispatchEvent({ type: 'hashchange' });
  assert.match(x.root.textContent, /YOUR ACCOUNT/);
});

test('local configuration and workbench delegated callbacks retain safe draft lifecycle', t => {
  const x = fixture(t);
  x.observed.hooks.changed(true);
  assert.equal(x.event(x.window, 'beforeunload').defaultPrevented, true);
  x.observed.hooks.changed(false);
  assert.notEqual(x.event(x.window, 'beforeunload').defaultPrevented, true);
  x.observed.hooks.save();
  assert.deepEqual(x.saved().policy, x.observed.state.policy);
  x.route('workbench');
  x.observed.hooks.changed(true);
  assert.equal(x.event(x.window, 'beforeunload').defaultPrevented, true);
  x.observed.hooks.changed(false);
  x.observed.hooks.reset();
  assert.equal(x.location.hash, '#/settings');
});

test('guided tables display source locators and optional workload metadata without contacting providers', t => {
  const policy = {
    version: 1,
    sources: {
      file: { type: 'json', path: './preview.json' },
      endpoint: { type: 'azure', endpoint: 'https://preview.example.invalid', account: 'fixture-account', profile: 'preview-profile', resources: ['sample'], identity: 'managed' },
      project: { type: 'gcp', project: 'fixture-project', account: 'another-account', resources: ['sample'], identity: 'metadata' },
      account: { type: 'aws-sm', account: 'account-label', region: 'example-region', resources: ['sample'], identity: 'ecs' },
    },
    workloads: {
      labels: { mode: 'offline', environment: { LOCAL_LABEL: 'standalone' } },
      preview: { mode: 'offline', environment: { DISPLAY_MODE: 'preview' }, bindings: [{ name: 'FIELD_LABEL', source: 'file', field: 'display-field' }] },
      batch: { mode: 'online', bindings: [{ name: 'RESOURCE_LABEL', source: 'project', resource: 'sample' }, { name: 'DEFAULT_LABEL', source: 'file' }] },
    },
  };
  const x = fixture(t, 'local', { configure(model) { model.policy = policy; } });
  const { state, hooks } = x.observed;
  hooks.save();
  x.route('sources');
  const sourceRows = () => [...x.node('#table-content').querySelectorAll('tbody tr')]
    .map(row => [...row.querySelectorAll('td')].slice(0, 3).map(cell => cell.textContent));
  assert.deepEqual(sourceRows(), [
    ['file', 'json', './preview.json'],
    ['endpoint', 'azure', 'https://preview.example.invalid'],
    ['project', 'gcp', 'fixture-project'],
    ['account', 'aws-sm', 'account-label'],
  ]);
  assert.deepEqual(state.collections.variables.rows.map(({ name, value, source }) => [name, value, source]), [
    ['LOCAL_LABEL', 'standalone', ''],
    ['DISPLAY_MODE', 'preview', ''], ['FIELD_LABEL', 'display-field', 'file'],
    ['RESOURCE_LABEL', 'sample', 'project'], ['DEFAULT_LABEL', '', 'file'],
  ]);
  assert.deepEqual(x.saved().policy, policy);

  state.policy = { version: 1 };
  hooks.save();
  x.route('workloads');
  assert.match(x.node('#table-content').textContent, /No matching records/);
  x.route('sources');
  assert.match(x.node('#table-content').textContent, /No matching records/);
  assert.deepEqual(state.collections.variables.rows, []);
  assert.deepEqual(x.saved().events, []);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('the unconnected preview landing outlines the demo without a login form', t => {
  const x = fixture(t, 'remote', { hash: '#/landing' });
  const content = x.node('.landing main');
  assert.deepEqual([...content.querySelectorAll('.flow h2')].map(node => node.textContent), [
    'Your providers', 'Your local policy', 'Your approved apps',
  ]);
  assert.equal(content.querySelector('.cta').getAttribute('href'), '#/overview');
  assert.equal(x.node('footer a').getAttribute('href'), '#/settings');
  assert.match(x.node('footer').textContent, /No backend connected/);
  assert.equal(content.querySelector('form'), null);
  x.route('account/overview');
  assert.equal(x.root.querySelector('.landing'), null);
  x.route('landing');
  assert.equal(x.node('.landing main').textContent, content.textContent);
  assert.equal(x.node('.landing main').querySelector('form'), null);
  assert.deepEqual(x.writes, []);
});

test('remote landing and synthetic variable validation preserve the declared presentation and bounded refusals', async t => {
  const x = fixture(t, 'remote', { configure(model) {
    model.navigation.Account.push('variables', 'configuration');
    model.collections.variables = structuredClone(localModel.collections.variables);
    model.collections.environments = structuredClone(localModel.collections.environments);
    model.collections.sources = structuredClone(localModel.collections.sources);
  } });
  x.route('landing'); assert.match(x.root.textContent, /LOCAL CONFIGURATION/);
  x.route('account/variables'); x.change('#persona', 'Global administrator');
  const form = () => x.node('#record-form');
  const put = (key, value) => { form().querySelector(`[name=${key}]`).value = value; };
  x.action('create'); put('name', 'invalid-name'); x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /valid environment variable/);
  x.action('close-dialog');
  x.action('create');
  for (const [key, value] of Object.entries({ name: 'OWNED_MISSING_ENVIRONMENT', kind: 'Non-secret literal', value: 'fixture', source: '', environment: 'missing-fixture-environment', origin: 'Environment', expires: '' })) put(key, value);
  x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /Choose an existing local environment/);
  x.action('close-dialog');
  x.action('edit', '[data-id="var-1"]'); put('name', 'RENAMED'); x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /organization value is locked/);
  x.action('close-dialog'); x.action('create'); put('name', 'OWNED'); put('origin', 'Organization locked'); x.submit('#record-form'); await x.drain(); assert.match(x.node('#form-error').textContent, /cannot create an organization lock/);
});

test('synthetic binding selection refuses an unknown source and accepts the declared source ID', async t => {
  const x = fixture(t, 'remote', { configure(model) {
    model.navigation.Account.push('variables');
    model.collections.variables = structuredClone(localModel.collections.variables);
    model.collections.environments = structuredClone(localModel.collections.environments);
    model.collections.sources = structuredClone(localModel.collections.sources);
  } });
  const { variables, sources, environments } = x.model.collections;
  const initialRows = structuredClone(variables.rows);
  const knownSource = sources.rows.at(-1).name;
  x.route('account/variables');
  x.action('create');
  const field = name => x.node(`#record-form [name="${name}"]`);
  for (const [name, value] of Object.entries({
    name: 'OWNED_SOURCE_BINDING', kind: 'Source binding', value: 'fixture-field', source: 'missing-source',
    environment: environments.rows[0].name, origin: 'Environment',
  })) field(name).value = value;

  x.submit('#record-form');
  await x.drain();
  assert.equal(x.node('#form-error').textContent, 'Select an existing local source ID.');
  assert.equal(x.node('#editor').open, true);
  assert.equal(field('value').value, 'fixture-field');
  assert.deepEqual(x.writes, []);

  field('source').value = knownSource;
  x.submit('#record-form');
  await x.drain();
  assert.equal(x.node('#editor').open, false);
  const saved = x.saved();
  const binding = saved.collections.variables.rows.at(-1);
  assert.equal(binding.name, 'OWNED_SOURCE_BINDING');
  assert.equal(binding.source, knownSource);
  assert.deepEqual(saved.collections.variables.rows.slice(0, -1), initialRows);
  assert.deepEqual(saved.collections.sources.rows, sources.rows);
  assert.equal(saved.generation, 'none');
});

test('the variable-editor component displays override expiry and existing lock refusals', async t => {
  // Exercise this collection editor in isolation. Neither shipped surface
  // exposes the generic variables form as a navigation destination.
  const x = fixture(t, 'remote', { configure(model) {
    model.navigation.Account.push('variables');
    model.collections.variables = structuredClone(localModel.collections.variables);
    model.collections.environments = structuredClone(localModel.collections.environments);
    model.collections.sources = structuredClone(localModel.collections.sources);
  } });
  const originals = structuredClone(x.model.collections.variables.rows);
  const locked = originals.find(row => row.origin === 'Organization locked');
  const environment = x.model.collections.environments.rows[0].name;
  const now = Date.now();
  const past = new Date(now - 86400000).toISOString();
  const future = new Date(now + 86400000).toISOString();
  const field = name => x.node(`#record-form [name="${name}"]`);
  const submit = async () => { x.submit('#record-form'); await x.drain(); };
  x.route('account/variables');

  x.action('edit', `[data-id="${locked.id}"]`);
  field('origin').value = 'User override';
  field('expires').value = future;
  await submit();
  assert.match(x.node('#form-error').textContent, /This organization value is locked/);
  x.action('delete', `[data-id="${locked.id}"]`);
  assert.equal(x.node('#form-error').textContent, 'An organization-locked value cannot be deleted locally.');
  assert.equal(x.root.querySelector('#confirmation'), null);
  assert.equal(x.node('#editor').open, true);
  assert.deepEqual(x.writes, []);
  x.action('close-dialog');

  x.action('create');
  const fields = { name: 'PREVIEW_OVERRIDE', kind: 'Non-secret literal', value: 'fixture-label',
    source: '', environment, origin: 'User override' };
  for (const [name, value] of Object.entries(fields)) field(name).value = value;
  for (const expiry of ['', past, 'invalid-date']) {
    field('expires').value = expiry;
    await submit();
    assert.equal(x.node('#form-error').textContent, 'User overrides require a future finite expiry.');
    assert.equal(x.node('#editor').open, true);
    assert.equal(field('value').value, fields.value);
    assert.deepEqual(x.writes, []);
  }

  field('expires').value = future;
  await submit();
  assert.equal(x.node('#editor').open, false);
  const saved = x.saved();
  assert.deepEqual(saved.collections.variables.rows.slice(0, -1), originals);
  const { id, ...override } = saved.collections.variables.rows.at(-1);
  assert.ok(id);
  assert.deepEqual(override, { ...fields, expires: future });
  assert.deepEqual(saved.events.map(event => [event.name, event.target]), [['Record created', id]]);
  assert.equal(saved.generation, 'none');
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('profile enrollment creates both synthetic associations and confirmation reports a guided failure', async t => {
  const x = fixture(t, 'remote'); x.route('account/profiles'); x.change('#persona', 'Global administrator');
  const beforeProfiles = remoteModel.collections.profiles.rows.length;
  const beforeAssociations = remoteModel.collections.associations.rows.length;
  x.action('create');
  for (const [key, value] of Object.entries({ name: 'Owned enrollment', environment: 'development', custody: 'Software', mode: 'online', status: 'pending' })) x.node(`#record-form [name=${key}]`).value = value;
  x.submit('#record-form'); await x.drain();
  assert.equal(x.saved().collections.profiles.rows.length, beforeProfiles + 1);
  assert.equal(x.saved().collections.associations.rows.length, beforeAssociations + 2);
  assert.deepEqual(x.saved().collections.associations.rows.slice(-2).map(row => row.kind), ['KMS', 'age']);

  const local = fixture(t, 'local', { configure(model) { model.replacePolicy = () => { throw Error('Owned guided failure'); }; } });
  local.route('sources');
  local.action('edit', '[data-id="source-2"]'); local.action('delete', '[data-id="source-2"]'); local.submit('#confirmation'); await local.drain();
  assert.match(local.notice(), /Owned guided failure/);
});

test('an obsolete support draft cannot submit after the preview becomes read-only', async t => {
  const x = fixture(t, 'remote', { hash: '#/account/support' });
  const row = x.model.collections.support.rows[0];
  const edit = () => {
    x.action('edit', `[data-id="${row.id}"]`);
    return x.node('#record-form');
  };
  const accepted = edit();
  accepted.querySelector('[name="summary"]').value = 'Previously saved fixture note';
  x.event(accepted, 'submit');
  await x.drain();
  const before = x.saved();
  const writeCount = x.writes.length;
  assert.equal(before.collections.support.rows[0].summary, 'Previously saved fixture note');

  const earlierEdit = x.node(`[data-action="edit"][data-id="${row.id}"]`);
  const draft = edit();
  draft.querySelector('[name="summary"]').value = 'Obsolete fixture note';
  x.change('#persona', 'Security auditor');
  assert.equal(draft.isConnected, false);
  assert.equal(x.root.querySelector('[data-action="edit"]'), null);
  assert.match(x.root.textContent, /Read-only for this synthetic presentation/);
  // A pending click still carries the button that was rendered for the old view.
  assert.equal(earlierEdit.isConnected, false);
  x.root.onclick({ target: earlierEdit });
  assert.match(x.notice(), /Read-only synthetic capability/);
  assert.equal(x.root.querySelector('#record-form'), null);
  assert.equal(x.event(draft, 'submit').defaultPrevented, true);
  await x.drain();
  assert.equal(x.writes.length, writeCount);
  assert.deepEqual(x.saved(), before);

  x.action('inspect', `[data-id="${row.id}"]`);
  assert.match(x.node('#editor').textContent, /Previously saved fixture note/);
  assert.doesNotMatch(x.node('#editor').textContent, /Obsolete fixture note/);
  x.action('close-dialog');
  x.change('#persona', 'Account owner');
  const current = edit();
  current.querySelector('[name="summary"]').value = 'Current fixture note';
  x.event(current, 'submit');
  await x.drain();
  assert.equal(x.saved().collections.support.rows[0].summary, 'Current fixture note');
  assert.deepEqual(x.saved().events.map(event => [event.name, event.target]), [['Record updated', row.id], ['Record updated', row.id]]);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('the custody preview reports unavailable stronger modes without saving the draft', async t => {
  const x = fixture(t, 'local');
  const before = structuredClone(x.observed.state);
  x.route('custody');
  x.action('edit', '[data-id="custody-1"]');
  const form = x.node('#record-form');
  const mode = form.querySelector('[name="mode"]');
  for (const unavailable of ['Independent managed KMS required', 'HSM required']) {
    mode.value = unavailable;
    x.submit('#record-form');
    await x.drain();
    assert.equal(x.node('#record-form'), form);
    assert.equal(mode.value, unavailable);
    assert.match(x.node('#form-error').textContent, /Required stronger custody is unavailable/);
    assert.deepEqual(x.observed.state, before);
    assert.deepEqual(x.writes, []);
  }
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('inspecting selected mock devices distinguishes offline rows without a refresh', t => {
  const x = fixture(t);
  const initial = structuredClone(x.observed.state);
  x.route('fleet');
  for (const id of ['device-1', 'device-2']) {
    const checkbox = x.node('[data-select="' + id + '"]');
    checkbox.checked = true;
    x.event(checkbox, 'change');
  }
  x.action('fleet-inspect');
  assert.equal(x.node('#fleet-result').textContent,
    'Studio laptop: simulated result ready · Build machine: unavailable — no dispatch');
  assert.deepEqual(x.saved().collections.fleet, initial.collections.fleet);
  assert.deepEqual(x.saved().policy, initial.policy);
  assert.equal(x.saved().generation, initial.generation);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

for (const [plane, route, column, samples, target] of [
  ['local', 'telemetry', 1, ['1', '2'], 'client-signals'],
  ['remote', 'operator/telemetry', 2, ['15', '32', '49'], 'service-signals'],
]) {
  test('the ' + plane + ' health display updates only while its mock timer is active and visible', async t => {
    const x = fixture(t, plane);
    x.route(route);
    const cells = () => [...x.node('#table-content').querySelectorAll('tbody tr')]
      .map(row => row.querySelectorAll('td')[column].textContent);
    const before = cells();
    x.action('simulation');
    assert.equal(x.node('[data-action="simulation"]').textContent, 'Pause simulation');
    x.document.hidden = true;
    await x.advance(3000);
    assert.deepEqual(cells(), before);
    assert.deepEqual(x.writes, []);

    x.document.hidden = false;
    await x.advance(3000);
    assert.deepEqual(cells(), samples);
    const saved = x.saved();
    assert.deepEqual(saved.events.map(({ name, target }) => [name, target]), [['Synthetic health sample', target]]);
    x.action('simulation');
    assert.equal(x.node('[data-action="simulation"]').textContent, 'Start simulation');
    await x.advance(3000);
    assert.deepEqual(cells(), samples);
    assert.deepEqual(x.saved(), saved);
    assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
  });
}

test('the mock meter renders denied and zero-unit choices alongside a counted sample', t => {
  const x = fixture(t, 'remote');
  x.route('account/usage');
  const initial = structuredClone(remoteModel.collections.profiles.rows);
  const samples = [
    { profile: 'profile-studio', name: 'Studio development', type: 'age retrieval', status: 'committed', units: 1 },
    { profile: 'profile-studio', name: 'Studio development', type: 'local reuse', status: 'committed', units: 0 },
    { profile: 'profile-release', name: 'Release pipeline', type: 'age retrieval', status: 'denied', units: 0 },
  ];
  for (const { profile, name, type, status, units } of samples) {
    const form = x.node('#meter-form');
    form.querySelector('[name="profile"]').value = profile;
    form.querySelector('[name="type"]').value = type;
    form.querySelector('[name="result"]').value = 'committed';
    x.submit('#meter-form');

    const cells = [...x.node('#table-content tbody tr').querySelectorAll('td')];
    assert.deepEqual(cells.slice(1, 5).map(cell => cell.textContent), [name, type, status, String(units)]);
    assert.match(x.notice(), new RegExp('Synthetic ' + status + ': ' + units + ' age fetch unit'));
    assert.deepEqual(x.saved().collections.profiles.rows, initial);
  }
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('an empty profiles preview renders the mock meter outcome as unknown and denied', t => {
  const x = fixture(t, 'remote', {
    configure(model) { model.collections.profiles.rows = []; },
  });
  x.route('account/profiles');
  assert.match(x.node('#table-content').textContent, /No matching records/);
  x.route('account/usage');
  const form = x.node('#meter-form');
  assert.equal(form.querySelector('[name="profile"]').options.length, 0);
  form.querySelector('[name="type"]').value = 'local reuse';
  form.querySelector('[name="result"]').value = 'committed';
  x.submit('#meter-form');
  const cells = [...x.node('#table-content tbody tr').querySelectorAll('td')];
  assert.deepEqual(cells.slice(1, 5).map(cell => cell.textContent), ['unknown', 'local reuse', 'denied', '0']);
  assert.match(x.notice(), /Synthetic denied: 0 age fetch unit/);
  assert.deepEqual(x.saved().collections.profiles.rows, []);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('the unsupported provider preview returns to not configured when the choice is restored', t => {
  const x = fixture(t);
  x.route('identity');
  const timers = x.timers.size;
  for (const [choice, status] of [['Unsupported provider', 'unsupported'], ['Demo OIDC', 'not configured']]) {
    const form = x.node('#identity-form');
    assert.equal(form.querySelector('[name="issuer"]').value, '');
    assert.equal(form.querySelector('[name="client"]').value, '');
    form.querySelector('[name="provider"]').value = choice;
    assert.equal(x.event(form, 'submit').defaultPrevented, true);
    assert.equal(x.node('#identity-status').textContent, status);
    assert.equal(x.node('#identity-form [name="provider"]').value, choice);
    assert.equal(x.saved().identity, status);
    assert.match(x.notice(), /No issuer or account was contacted/);
    assert.equal(x.timers.size, timers);
  }
  assert.deepEqual(x.saved().events, []);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('the source editor refuses removal of the referenced row and lets the other confirmation cancel', t => {
  const x = fixture(t, 'local', { configure(model) {
    const rows = model.collections.sources.rows;
    rows.push({ ...rows[0], id: 'unused-preview', name: 'unused-preview' });
  } });
  const initial = structuredClone(x.observed.state);
  x.route('sources');
  x.action('edit', '[data-id="source-1"]');
  assert.equal(x.node('#dialog-title').textContent, 'demo');
  const form = x.node('#record-form');
  const removal = form.querySelector('[data-action="delete"]');
  assert.equal(removal.textContent, 'Delete');
  for (let attempt = 0; attempt < 2; attempt++) {
    x.event(removal, 'click', { bubbles: true });
    assert.equal(x.node('#editor').open, true);
    assert.equal(x.node('#record-form'), form);
    assert.equal(x.node('#form-error').textContent, 'This source is referenced. Remove or rebind its variables first.');
    assert.equal(x.root.querySelector('#confirmation'), null);
  }
  x.action('close-dialog');
  x.action('edit', '[data-id="unused-preview"]');
  x.action('delete', '[data-id="unused-preview"]');
  assert.equal(x.node('#editor').open, true);
  assert.ok(x.node('#confirmation'));
  x.action('close-dialog');
  assert.equal(x.node('#editor').open, false);
  assert.deepEqual(x.observed.state, initial);
  assert.deepEqual(x.writes, []);
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('the remote overview activity control records a demo event on either overview', t => {
  const x = fixture(t, 'remote');
  for (const [index, route] of ['account/overview', 'operator/overview'].entries()) {
    x.route(route);
    const activity = x.node('[data-action="event"]').closest('article');
    assert.match(activity.textContent, /Small signals\. Clear outcomes\./);
    x.action('event');
    assert.equal(x.node('.activity li strong').textContent, 'Demo event');
    assert.equal(x.node('.activity li span').textContent, 'customer-1');
    assert.deepEqual(x.saved().events.map(({ name, target }) => [name, target]),
      Array.from({ length: index + 1 }, () => ['Demo event', 'customer-1']));
  }
  assert.deepEqual(x.sources.map(source => source.path), ['/__reload']);
});

test('local overview aliases retain saved activity without adding an overview control', t => {
  const events = [{ id: 'owned-sample', name: 'Retained event', target: 'local-workspace' }];
  const stored = { 'cq.preview.v1.local': JSON.stringify({ events }) };
  const x = fixture(t, 'local', { stored });
  for (const route of ['overview', 'variables', 'workbench']) {
    x.route(route);
    assert.equal(x.node('#main').textContent, 'Owned workbench delegate');
    assert.equal(x.root.querySelector('[data-action="event"]'), null);
    assert.deepEqual(x.observed.state.events, events);
  }
  assert.deepEqual(x.writes, []);
});
